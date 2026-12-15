/**
 * Host-side single-call dual-output AI turn compression service (Wave 1).
 *
 * - Reuses `lib/card-summary.js` (`resolveSummaryModelSpec`, `streamLlmText`,
 *   `prepareSummaryInput`, `effectiveSummaryPrompt`, `computePromptHash`) with
 *   a fully static system prompt for prefix-cache hit rate;
 * - Deterministically parses `{ title22, summary200 }` from a single Flash call;
 * - Auto-compression threshold: `AI_PANEL_AUTO_COMPRESS_MIN_CHARS = 400`, while
 *   explicit manual requests (`force: true`) compress any non-empty reply;
 * - High-priority interactive requests bypass batch queues and dedupe in-flight
 *   by `(sessionId, seq, answerHash, promptHash)`;
 * - Per-session batch queue runs at max concurrency 2 and supports cancellation
 *   while preserving all completed SQLite writes.
 */
import crypto from 'node:crypto'
import { readSummary } from './cache.js'
import { hasHostModelCatalog, readHostModelCatalog } from './host-compat.js'
import {
  CARD_SUMMARY_TIMEOUT_MS,
  computeAnswerHash,
  computePromptHash,
  effectiveSummaryPrompt,
  prepareSummaryInput,
  resolveSummaryModelSpec,
  sessionSlotKey,
  streamLlmTextWithRetry,
} from './card-summary.js'
import { DEFAULT_SETTINGS, clampAiSummaryMaxTokens, sanitizeSettings } from '../src/core/settings-schema.js'

export const AI_PANEL_AUTO_COMPRESS_MIN_CHARS = 400
export const AI_PANEL_USER_COMPRESS_MIN_CHARS = 300
export const AI_TURN_TITLE_MAX_CHARS = 30
export const AI_TURN_BATCH_CONCURRENCY = 2

const TRAILING_PUNCT_RE = /[。！？；，、.!?;:：·…\s]+$/u
const LEADING_DECOR_RE = /^[\s#*>`\-•·]+/u
const SENTENCE_END_CHARS = Object.freeze({ '。': 1, '！': 1, '？': 1, '!': 1, '?': 1 })
const BREAK_CHARS = Object.freeze({
  '。': 1,
  '！': 1,
  '？': 1,
  '；': 1,
  '，': 1,
  '、': 1,
  ',': 1,
  ';': 1,
  '.': 1,
  ' ': 1,
})
const OPEN_TO_CLOSE = Object.freeze({
  '（': '）',
  '(': ')',
  '「': '」',
  '『': '』',
  '《': '》',
  '【': '】',
  '[': ']',
})
const CLOSE_BRACKETS = Object.freeze({
  '）': 1,
  ')': 1,
  '」': 1,
  '』': 1,
  '》': 1,
  '】': 1,
  ']': 1,
})

export function normalizeAnswerText(text) {
  return String(text == null ? '' : text)
    .replace(/\r\n?/g, '\n')
    .trim()
}

export function computeTurnAnswerHash(text) {
  return crypto.createHash('sha1').update(normalizeAnswerText(text), 'utf8').digest('hex')
}

function stripInlineMarkdown(line) {
  return String(line || '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^\s{0,3}(?:#{1,6}|>)\s+/u, '')
    .replace(/[ \t]+/g, ' ')
    .trim()
}

function clampTitle22(rawLine) {
  const cleaned = stripInlineMarkdown(rawLine).replace(LEADING_DECOR_RE, '').replace(TRAILING_PUNCT_RE, '').trim()
  if (!cleaned) return ''
  const chars = Array.from(cleaned)
  if (chars.length <= AI_TURN_TITLE_MAX_CHARS) return cleaned

  const limit = AI_TURN_TITLE_MAX_CHARS - 1
  const stack = []
  let bestSentenceEnd = -1
  let bestClauseBreak = -1

  for (let i = 0; i < limit; i += 1) {
    const ch = chars[i]
    if (OPEN_TO_CLOSE[ch]) {
      stack.push({ close: OPEN_TO_CLOSE[ch], index: i })
    } else if (CLOSE_BRACKETS[ch] && stack.length > 0 && stack[stack.length - 1].close === ch) {
      stack.pop()
    }
    if (stack.length === 0) {
      if (SENTENCE_END_CHARS[ch] && i >= 8) {
        bestSentenceEnd = i
      } else if (BREAK_CHARS[ch] && i >= 12) {
        if (!(ch === '.' && i > 0 && i + 1 < chars.length && /\d/.test(chars[i - 1]) && /\d/.test(chars[i + 1]))) {
          bestClauseBreak = i
        }
      }
    }
  }
  if (stack.length === 0 && SENTENCE_END_CHARS[chars[limit]]) {
    bestSentenceEnd = limit
  }

  if (bestSentenceEnd >= 8) {
    const sent = chars.slice(0, bestSentenceEnd).join('').replace(TRAILING_PUNCT_RE, '').trim()
    if (sent) return sent
  }

  if (stack.length > 0) {
    const openIdx = stack[0].index
    if (openIdx >= 8) {
      const before = chars.slice(0, openIdx).join('').replace(TRAILING_PUNCT_RE, '').trim()
      if (before) return before + '…'
    }
  }

  if (bestClauseBreak >= 12) {
    const clause = chars.slice(0, bestClauseBreak).join('').replace(TRAILING_PUNCT_RE, '').trim()
    if (clause) return clause + '…'
  }

  let cut = limit
  if (/[A-Za-z0-9]/.test(chars[limit - 1]) && /[A-Za-z0-9]/.test(chars[limit])) {
    for (let i = limit - 1; i >= 18; i -= 1) {
      if (chars[i] === ' ') {
        cut = i
        break
      }
    }
  }
  const head = chars.slice(0, cut).join('').replace(TRAILING_PUNCT_RE, '').trim()
  return (head || chars.slice(0, limit).join('')) + '…'
}

/**
 * Deterministically split one Flash output into `{ title22, summary200 }`.
 * Never throws or fails on single-paragraph or formatting variations.
 */
export function parseTurnSummaryParts(rawText) {
  const normalized = normalizeAnswerText(rawText)
  if (!normalized) return { title22: '', summary200: '' }

  const rawParagraphs = normalized
    .split(/\n\s*\n+/)
    .map((para) =>
      para
        .split('\n')
        .map((line) => stripInlineMarkdown(line))
        .filter(Boolean)
        .join('\n'),
    )
    .filter(Boolean)

  if (rawParagraphs.length === 0) return { title22: '', summary200: '' }
  const firstLines = rawParagraphs[0].split('\n').filter(Boolean)
  const title22 = clampTitle22(firstLines[0] || rawParagraphs[0])
  const summary200 = rawParagraphs.join('\n\n')
  return { title22, summary200 }
}

export function createAiTurnSummaryService(deps = {}) {
  const store = deps.store
  if (!store) throw new Error('createAiTurnSummaryService: store is required')
  const getLlm = typeof deps.llm === 'function' ? deps.llm : () => deps.llm || null
  const getModelController =
    typeof deps.modelController === 'function' ? deps.modelController : () => deps.modelController || null
  const getSessionController =
    typeof deps.sessionController === 'function' ? deps.sessionController : () => deps.sessionController || null
  const loadSettings =
    typeof deps.readSettings === 'function' ? deps.readSettings : async () => sanitizeSettings(DEFAULT_SETTINGS)
  const readCardSummary = typeof deps.readCardSummary === 'function' ? deps.readCardSummary : readSummary
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now()
  const onLog = typeof deps.onLog === 'function' ? deps.onLog : () => {}
  const onUsage =
    typeof deps.onUsage === 'function'
      ? deps.onUsage
      : typeof store.appendUsageLog === 'function'
        ? (entry) => store.appendUsageLog(entry).catch(() => {})
        : null
  const retryDelayMs =
    typeof deps.retryDelayMs === 'number' && Number.isFinite(deps.retryDelayMs) && deps.retryDelayMs >= 0
      ? Math.floor(deps.retryDelayMs)
      : 600
  const sleep = typeof deps.sleep === 'function' ? deps.sleep : undefined
  const timeoutMs =
    typeof deps.timeoutMs === 'number' && Number.isFinite(deps.timeoutMs) && deps.timeoutMs > 0
      ? Math.floor(deps.timeoutMs)
      : CARD_SUMMARY_TIMEOUT_MS

  let cachedCatalog = null
  let catalogLoadedAt = 0
  let disposed = false
  let batchSeq = 0

  // dedupKey -> Promise<result>
  const inflight = new Map()
  // sessionId -> BatchJobState
  const batchJobs = new Map()

  async function refreshConfig() {
    let settingsAi = DEFAULT_SETTINGS.ai
    try {
      const loaded = sanitizeSettings(await loadSettings())
      settingsAi = Object.assign({}, DEFAULT_SETTINGS.ai, loaded.ai)
    } catch {
      /* keep defaults */
    }

    const fresh = cachedCatalog && now() - catalogLoadedAt < 60000
    if (
      !fresh &&
      hasHostModelCatalog({ modelController: getModelController, sessionController: getSessionController })
    ) {
      try {
        cachedCatalog = await readHostModelCatalog({
          modelController: getModelController,
          sessionController: getSessionController,
        })
        catalogLoadedAt = now()
      } catch {
        /* keep last catalog */
      }
    }

    const prompt = effectiveSummaryPrompt(settingsAi)
    const spec = resolveSummaryModelSpec(settingsAi, cachedCatalog)
    const maxTokens = clampAiSummaryMaxTokens(settingsAi.summaryMaxTokens)
    const promptHash = computePromptHash({
      prompt,
      provider: spec.provider,
      model: spec.model,
      reasoningEffort: spec.reasoningEffort,
      maxTokens,
    })
    const modelId = spec.provider ? `${spec.provider}::${spec.model}` : spec.model || ''
    const catalogReady = Boolean(cachedCatalog || (spec.provider && spec.model))
    const isDefaultAutoConfig =
      !String(settingsAi.summaryModel || '').trim() && !String(settingsAi.summaryPrompt || '').trim()
    return { settingsAi, prompt, spec, maxTokens, promptHash, modelId, catalogReady, isDefaultAutoConfig }
  }

  async function tryReuseCardSummary({
    sessionId,
    seq,
    turn,
    normalizedText,
    answerHash,
    workspaceId,
    singleAssistantBlock,
    config,
  }) {
    if (!singleAssistantBlock || !workspaceId || typeof readCardSummary !== 'function') return null
    const wsId = String(workspaceId).trim()
    if (!wsId) return null
    const expectedCardHash = computeAnswerHash(wsId, normalizedText)
    const candidateSlots = [sessionSlotKey(wsId, sessionId), wsId]
    for (const slot of candidateSlots) {
      let record = null
      try {
        record = await readCardSummary(slot)
      } catch {
        record = null
      }
      if (!record || typeof record !== 'object' || !record.text) continue
      if (String(record.sessionId || '') !== sessionId) continue
      if (Number(record.seq) !== seq) continue
      if (String(record.promptHash || '') !== config.promptHash) continue
      if (String(record.answerHash || '') !== expectedCardHash) continue
      const parsed = parseTurnSummaryParts(record.text)
      if (!parsed.summary200) continue
      await store.upsertSummary({
        sessionId,
        seq,
        turn,
        answerHash,
        promptHash: config.promptHash,
        title22: parsed.title22,
        summary200: parsed.summary200,
        modelId: config.modelId,
      })
      return {
        seq,
        turn,
        answerHash,
        promptHash: config.promptHash,
        title22: parsed.title22,
        summary200: parsed.summary200,
        modelId: config.modelId,
        updatedAt: now(),
        inheritedFrom: null,
        reusedCardSummary: true,
      }
    }
    return null
  }

  async function getSummaries({ sessionId, items }) {
    const sid = String(sessionId || '').trim()
    const list = Array.isArray(items) ? items : []
    const config = await refreshConfig()
    if (!sid || list.length === 0) {
      return {
        ok: true,
        promptHash: config.promptHash,
        catalogReady: config.catalogReady,
        summaries: {},
        hitCount: 0,
        missCount: 0,
      }
    }
    const allowAnyPromptHash = !config.catalogReady || config.isDefaultAutoConfig
    const map = await store.getSummaries({
      sessionId: sid,
      items: list,
      promptHash: config.promptHash,
      allowAnyPromptHash,
    })
    const summaries = {}
    for (const [seq, row] of map.entries()) {
      summaries[String(seq)] = row
    }
    const hitCount = map.size
    const missCount = Math.max(0, list.length - hitCount)
    return {
      ok: true,
      promptHash: config.promptHash,
      catalogReady: config.catalogReady,
      summaries,
      hitCount,
      missCount,
    }
  }

  async function executeCompress({
    sessionId,
    seq,
    turn,
    normalizedText,
    answerHash,
    workspaceId,
    singleAssistantBlock,
    role = 'assistant',
    config,
    externalSignal,
  }) {
    const startedAt = now()

    // 1. Check SQLite (including Fork lineage).
    const cached = await store.getSummaries({
      sessionId,
      items: [{ seq, answerHash }],
      promptHash: config.promptHash,
      allowAnyPromptHash: !config.catalogReady || config.isDefaultAutoConfig,
    })
    if (cached.has(seq)) {
      return { ok: true, status: 'ready', cached: true, summary: cached.get(seq), ms: Math.max(0, now() - startedAt) }
    }

    // 2. Opportunistically reuse M9.3-sum cache for single-block assistant replies.
    if (role !== 'user') {
      const reused = await tryReuseCardSummary({
        sessionId,
        seq,
        turn,
        normalizedText,
        answerHash,
        workspaceId,
        singleAssistantBlock,
        config,
      })
      if (reused) {
        return { ok: true, status: 'ready', cached: true, summary: reused, ms: Math.max(0, now() - startedAt) }
      }
    }

    if (externalSignal && externalSignal.aborted) {
      return { ok: false, status: 'cancelled', code: 'cancelled', ms: Math.max(0, now() - startedAt) }
    }

    // 3. Prepare bounded LLM input (bypass prepareSummaryInput's <=200 short skip for manual force).
    const prepared = prepareSummaryInput(normalizedText)
    const rawUserText = prepared.kind === 'ok' ? prepared.text : normalizedText
    const userText =
      role === 'user' ? '【以下为用户消息原文，请按相同格式提炼核心诉求与关键上下文】\n' + rawUserText : rawUserText

    const llmRes = await streamLlmTextWithRetry({
      llm: getLlm(),
      spec: config.spec,
      systemPrompt: config.prompt,
      userText,
      maxTokens: config.maxTokens,
      purpose: role === 'user' ? 'ai-user-summary' : 'ai-turn-summary',
      timeoutMs,
      externalSignal,
      maxRetries: 1,
      retryDelayMs,
      sleep,
      validateOutput: (text) => {
        const parsed = parseTurnSummaryParts(text)
        if (!parsed.summary200) {
          return { ok: false, code: 'empty-output', detail: '摘要解析结果为空' }
        }
        return { ok: true, value: parsed }
      },
      onUsage,
      usageMeta: {
        kind: role === 'user' ? 'user-summary' : 'turn-summary',
        sessionId,
        workspaceId: workspaceId || '',
        seq,
        turn,
      },
      now,
    })

    if (llmRes.cancelled || (externalSignal && externalSignal.aborted)) {
      return { ok: false, status: 'cancelled', code: 'cancelled', ms: Math.max(0, now() - startedAt) }
    }
    if (!llmRes || !llmRes.ok) {
      const code = (llmRes && llmRes.code) || 'llm-error'
      const diagnostic = (llmRes && llmRes.diagnostic) || null
      const retried = Boolean(llmRes && llmRes.retried)
      onLog({
        event: 'ai-turn-summary',
        sessionId,
        seq,
        status: 'error',
        code,
        category: diagnostic ? diagnostic.category : '',
        retried,
        ms: Math.max(0, now() - startedAt),
      })
      return {
        ok: false,
        status: 'error',
        code,
        diagnostic,
        retried,
        ms: Math.max(0, now() - startedAt),
      }
    }

    const parsed = llmRes.parsed || parseTurnSummaryParts(llmRes.text)
    if (!parsed.summary200) {
      return { ok: false, status: 'error', code: 'empty-output', ms: Math.max(0, now() - startedAt) }
    }

    await store.upsertSummary({
      sessionId,
      seq,
      turn,
      answerHash,
      promptHash: config.promptHash,
      title22: parsed.title22,
      summary200: parsed.summary200,
      modelId: config.modelId,
    })

    const summary = {
      seq,
      turn,
      answerHash,
      promptHash: config.promptHash,
      title22: parsed.title22,
      summary200: parsed.summary200,
      modelId: config.modelId,
      updatedAt: now(),
      inheritedFrom: null,
    }
    const ms = Math.max(0, now() - startedAt)
    onLog({
      event: 'ai-turn-summary',
      sessionId,
      seq,
      status: 'ready',
      retried: Boolean(llmRes.retried),
      ms,
    })
    return {
      ok: true,
      status: 'ready',
      cached: false,
      summary,
      retried: Boolean(llmRes.retried),
      diagnostic: llmRes.diagnostic || null,
      ms,
    }
  }

  async function requestSummary(input = {}, options = {}) {
    if (disposed) return { ok: false, status: 'error', code: 'disposed' }
    const sessionId = String(input.sessionId || '').trim()
    const seq = Number(input.seq)
    const turn = Number.isFinite(Number(input.turn)) && Number(input.turn) > 0 ? Math.floor(Number(input.turn)) : null
    const force = input.force === true
    const role = input.role === 'user' ? 'user' : 'assistant'
    const normalizedText = normalizeAnswerText(input.text)

    if (!sessionId || !Number.isFinite(seq) || seq <= 0) {
      return { ok: false, status: 'error', code: 'bad-request' }
    }
    if (!normalizedText) {
      return { ok: true, status: 'skipped', code: 'empty' }
    }
    const minChars = role === 'user' ? AI_PANEL_USER_COMPRESS_MIN_CHARS : AI_PANEL_AUTO_COMPRESS_MIN_CHARS
    if (!force && Array.from(normalizedText).length <= minChars) {
      return { ok: true, status: 'skipped', code: 'below-threshold' }
    }

    const config = await refreshConfig()
    const answerHash = computeTurnAnswerHash(normalizedText)
    const signalScope = options && options.signal ? 'batch' : 'direct'
    const dedupKey = `${sessionId}|${Math.floor(seq)}|${answerHash}|${config.promptHash}|${signalScope}`
    if (inflight.has(dedupKey)) {
      return inflight.get(dedupKey)
    }

    const promise = executeCompress({
      sessionId,
      seq: Math.floor(seq),
      turn,
      normalizedText,
      answerHash,
      workspaceId: input.workspaceId ? String(input.workspaceId) : '',
      singleAssistantBlock: role !== 'user' && input.singleAssistantBlock === true,
      role,
      config,
      externalSignal: options.signal || null,
    }).finally(() => {
      inflight.delete(dedupKey)
    })

    inflight.set(dedupKey, promise)
    return promise
  }

  function snapshotBatch(job) {
    if (!job) return null
    return {
      ok: true,
      running: job.status === 'running',
      jobId: job.jobId,
      sessionId: job.sessionId,
      total: job.total,
      done: job.done,
      newlyCompressed: job.newlyCompressed || 0,
      failed: job.failed,
      lastDiagnostic: job.lastDiagnostic || null,
      status: job.status,
    }
  }

  function getBatchStatus(sessionId) {
    const sid = String(sessionId || '').trim()
    if (!sid) return null
    return snapshotBatch(batchJobs.get(sid) || null)
  }

  function cancelBatch(sessionId) {
    const sid = String(sessionId || '').trim()
    const job = sid ? batchJobs.get(sid) : null
    if (!job || job.status !== 'running') {
      return { ok: true, cancelled: false, status: snapshotBatch(job || null) }
    }
    job.cancelled = true
    job.status = 'cancelled'
    try {
      job.abortController.abort()
    } catch {
      /* ignore abort errors */
    }
    return { ok: true, cancelled: true, status: snapshotBatch(job) }
  }

  async function startBatch({ sessionId, items }) {
    if (disposed) return { ok: false, error: '摘要服务已释放' }
    const sid = String(sessionId || '').trim()
    if (!sid) return { ok: false, error: '缺少 sessionId' }

    const existing = batchJobs.get(sid)
    if (existing && existing.status === 'running') {
      return snapshotBatch(existing)
    }

    batchSeq += 1
    const job = {
      jobId: `batch-${sid.slice(-6)}-${batchSeq}`,
      sessionId: sid,
      total: 0,
      done: 0,
      newlyCompressed: 0,
      failed: 0,
      lastDiagnostic: null,
      status: 'running',
      cancelled: false,
      abortController: new AbortController(),
    }
    batchJobs.set(sid, job)

    const rawItems = Array.isArray(items) ? items : []
    const config = await refreshConfig()
    if (disposed || job.cancelled || batchJobs.get(sid) !== job) {
      return snapshotBatch(job)
    }
    const candidates = []
    const seenSeq = new Set()
    for (const raw of rawItems) {
      if (!raw || typeof raw !== 'object') continue
      const seq = Number(raw.seq)
      if (!Number.isFinite(seq) || seq <= 0) continue
      const seqInt = Math.floor(seq)
      if (seenSeq.has(seqInt)) continue
      const role = raw.role === 'user' ? 'user' : 'assistant'
      const minChars = role === 'user' ? AI_PANEL_USER_COMPRESS_MIN_CHARS : AI_PANEL_AUTO_COMPRESS_MIN_CHARS
      const normalizedText = normalizeAnswerText(raw.text)
      if (Array.from(normalizedText).length <= minChars) continue
      seenSeq.add(seqInt)
      candidates.push({
        seq: seqInt,
        turn: Number.isFinite(Number(raw.turn)) && Number(raw.turn) > 0 ? Math.floor(Number(raw.turn)) : null,
        text: normalizedText,
        answerHash: computeTurnAnswerHash(normalizedText),
        workspaceId: raw.workspaceId ? String(raw.workspaceId) : '',
        singleAssistantBlock: role !== 'user' && raw.singleAssistantBlock === true,
        role,
      })
    }

    // Filter out items already cached in SQLite (including Fork ancestors).
    const cached =
      candidates.length > 0
        ? await store.getSummaries({
            sessionId: sid,
            items: candidates.map((c) => ({ seq: c.seq, answerHash: c.answerHash })),
            promptHash: config.promptHash,
          })
        : new Map()
    if (disposed || job.cancelled || batchJobs.get(sid) !== job) {
      return snapshotBatch(job)
    }
    const pending = candidates.filter((c) => !cached.has(c.seq))
    job.total = pending.length
    if (pending.length === 0) {
      job.status = 'done'
      return snapshotBatch(job)
    }

    let cursor = 0
    const workerCount = Math.min(AI_TURN_BATCH_CONCURRENCY, pending.length)
    const runWorker = async () => {
      while (!job.cancelled && !disposed) {
        const index = cursor
        cursor += 1
        if (index >= pending.length) break
        const item = pending[index]
        try {
          const res = await requestSummary(
            {
              sessionId: sid,
              seq: item.seq,
              turn: item.turn,
              text: item.text,
              force: false,
              workspaceId: item.workspaceId,
              singleAssistantBlock: item.singleAssistantBlock,
              role: item.role,
            },
            { signal: job.abortController.signal },
          )
          if (job.cancelled || (res && res.status === 'cancelled')) break
          if (res && res.ok && (res.status === 'ready' || res.status === 'skipped')) {
            job.done += 1
            if (res.status === 'ready' && res.cached !== true) {
              job.newlyCompressed += 1
            }
          } else {
            job.failed += 1
            if (res && res.diagnostic) job.lastDiagnostic = res.diagnostic
            else if (res && res.code) job.lastDiagnostic = { code: res.code, message: String(res.code) }
          }
        } catch {
          if (!job.cancelled) job.failed += 1
        }
      }
    }

    Promise.all(Array.from({ length: workerCount }, () => runWorker()))
      .then(() => {
        if (job.status === 'running') {
          job.status = job.cancelled ? 'cancelled' : 'done'
        }
      })
      .catch(() => {
        if (job.status === 'running') {
          job.status = job.cancelled ? 'cancelled' : 'done'
        }
      })

    return snapshotBatch(job)
  }

  function clear() {
    for (const sid of batchJobs.keys()) {
      cancelBatch(sid)
    }
    batchJobs.clear()
  }

  function dispose() {
    disposed = true
    clear()
    inflight.clear()
  }

  return {
    getSummaries,
    requestSummary,
    startBatch,
    getBatchStatus,
    cancelBatch,
    clear,
    dispose,
  }
}

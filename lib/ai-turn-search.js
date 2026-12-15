/**
 * Host-side Stage-2 Flash rerank & zero-hit semantic fallback search service (Wave 1).
 *
 * - Accepts client-provided turn digests + optional local keyword candidates (1..20);
 * - Hard-caps prompt payload to <= 24,000 chars (prioritizing local hits + recent 80 turns);
 * - Enforces strict JSON parsing with anti-hallucination `turn` whitelist validation,
 *   returning Top 1..5 `{ turn, seq, reason }` with `reason <= 36` chars.
 */
import crypto from 'node:crypto'
import { CARD_SUMMARY_TIMEOUT_MS, resolveSummaryModelSpec, streamLlmTextWithRetry } from './card-summary.js'
import { hasHostModelCatalog, readHostModelCatalog } from './host-compat.js'
import { DEFAULT_SETTINGS, sanitizeSettings } from '../src/core/settings-schema.js'

export const AI_TURN_SEARCH_MAX_CHARS = 24000
export const AI_TURN_SEARCH_MAX_RESULTS = 5
export const AI_TURN_SEARCH_REASON_MAX_CHARS = 36
const RECENT_TURNS_LIMIT = 80

const SEARCH_SYSTEM_PROMPT = [
  '你是对话回溯精排引擎。根据用户的搜索意图，从给定的对话轮次列表中挑出最相关的 1 到 5 轮。',
  '严格遵守以下规则：',
  '1. 只允许返回输入中真实存在的 turn 编号，绝不允许编造编号；',
  '2. 按相关度从高到低排序，最多返回 5 条，没有相关轮次则返回空数组；',
  '3. 每条用不超过 36 字的一句话说明匹配理由；',
  '4. 仅输出合法 JSON：{"matches":[{"turn":1,"reason":"匹配理由"}]}，不要输出任何额外文字或解释。',
].join('\n')

function clampChars(text, max) {
  const clean = String(text == null ? '' : text)
    .replace(/\r\n?/g, '\n')
    .replace(/\s+/g, ' ')
    .trim()
  if (!clean) return ''
  const chars = Array.from(clean)
  return chars.length <= max ? clean : chars.slice(0, max).join('')
}

function normalizeDigestList(rawList) {
  if (!Array.isArray(rawList)) return []
  const seen = new Set()
  const out = []
  for (const raw of rawList) {
    if (!raw || typeof raw !== 'object') continue
    const turn = Number(raw.turn)
    const seq = Number(raw.seq)
    if (!Number.isFinite(turn) || turn <= 0) continue
    const turnInt = Math.floor(turn)
    if (seen.has(turnInt)) continue
    seen.add(turnInt)
    out.push({
      turn: turnInt,
      seq: Number.isFinite(seq) && seq > 0 ? Math.floor(seq) : 0,
      userExcerpt: clampChars(raw.userExcerpt || '', 120),
      title22: clampChars(raw.title22 || '', 40),
      summary200: clampChars(raw.summary200 || '', 260),
      fallbackText: clampChars(raw.fallbackText || '', 600),
      changedFiles: Array.isArray(raw.changedFiles)
        ? raw.changedFiles
            .map((f) => clampChars(f, 80))
            .filter(Boolean)
            .slice(0, 8)
        : [],
    })
  }
  out.sort((a, b) => a.turn - b.turn)
  return out
}

function formatDetailedTurn(item) {
  const parts = [`#T${item.turn}`]
  if (item.userExcerpt) parts.push(`问:${item.userExcerpt}`)
  const body = item.summary200 || item.fallbackText || item.title22
  if (body) parts.push(`答:${clampChars(body, 600)}`)
  if (item.changedFiles.length > 0) parts.push(`改:${item.changedFiles.join(', ')}`)
  return parts.join(' | ')
}

function formatCompactIndexTurn(item) {
  const parts = [`#T${item.turn}`]
  if (item.title22) parts.push(item.title22)
  else if (item.summary200) parts.push(clampChars(item.summary200, 60))
  else if (item.fallbackText) parts.push(clampChars(item.fallbackText, 60))
  if (item.changedFiles.length > 0) parts.push(`[${item.changedFiles.slice(0, 3).join(',')}]`)
  return parts.join(' ')
}

function formatFallbackTurn(item) {
  const parts = [`#T${item.turn}`]
  if (item.userExcerpt) parts.push(`问:${clampChars(item.userExcerpt, 80)}`)
  const body = item.summary200 || clampChars(item.fallbackText, 240) || item.title22
  if (body) parts.push(`答:${body}`)
  if (item.changedFiles.length > 0) parts.push(`改:${item.changedFiles.slice(0, 4).join(',')}`)
  return parts.join(' | ')
}

/**
 * Build the bounded <= 24,000-char user payload for Stage-2 Flash search.
 */
export function buildSearchDigestPayload({ query, localCandidateTurns, turnsDigest }) {
  const cleanQuery = clampChars(query, 240)
  const digests = normalizeDigestList(turnsDigest)
  const validTurnsMap = new Map(digests.map((item) => [item.turn, item.seq]))

  const localSet = new Set()
  if (Array.isArray(localCandidateTurns)) {
    for (const rawTurn of localCandidateTurns) {
      const t = Math.floor(Number(rawTurn))
      if (validTurnsMap.has(t) && localSet.size < 20) localSet.add(t)
    }
  }

  const header = `搜索词：${cleanQuery}\n`
  let mode = localSet.size > 0 ? 'rerank' : 'semantic-fallback'
  let body = ''

  if (mode === 'rerank') {
    const candidateLines = []
    const otherLines = []
    for (const item of digests) {
      if (localSet.has(item.turn)) candidateLines.push(formatDetailedTurn(item))
      else otherLines.push(formatCompactIndexTurn(item))
    }
    const recentOthers = otherLines.slice(-RECENT_TURNS_LIMIT)
    const parts = [header, '【本地关键词命中候选】']
    let used = parts.join('\n').length

    for (const line of candidateLines) {
      if (used + line.length + 1 > AI_TURN_SEARCH_MAX_CHARS - 200) break
      parts.push(line)
      used += line.length + 1
    }

    if (recentOthers.length > 0 && used + 40 < AI_TURN_SEARCH_MAX_CHARS) {
      parts.push('【其余轮次标题简表】')
      used += 14
      for (const line of recentOthers) {
        if (used + line.length + 1 > AI_TURN_SEARCH_MAX_CHARS) break
        parts.push(line)
        used += line.length + 1
      }
    }
    body = parts.join('\n')
  } else {
    // 0-hit semantic fallback: prioritize recent 80 turns within 24,000 char ceiling.
    const recent = digests.slice(-RECENT_TURNS_LIMIT)
    const parts = [header, '【当前会话轮次摘要列表】']
    let used = parts.join('\n').length
    const selected = []
    // Walk newest-first to keep recent turns when budget is tight, then restore chronological order.
    for (let i = recent.length - 1; i >= 0; i -= 1) {
      const line = formatFallbackTurn(recent[i])
      if (used + line.length + 1 > AI_TURN_SEARCH_MAX_CHARS) break
      selected.push(line)
      used += line.length + 1
    }
    selected.reverse()
    body = parts.concat(selected).join('\n')
  }

  if (body.length > AI_TURN_SEARCH_MAX_CHARS) {
    body = body.slice(0, AI_TURN_SEARCH_MAX_CHARS)
  }
  return { userText: body, mode, validTurnsMap }
}

function tryExtractJson(rawText) {
  const text = String(rawText == null ? '' : rawText).trim()
  if (!text) return null
  const fenceMatch = text.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const candidates = []
  if (fenceMatch && fenceMatch[1]) candidates.push(fenceMatch[1].trim())
  candidates.push(text)
  const firstBrace = text.indexOf('{')
  const lastBrace = text.lastIndexOf('}')
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidates.push(text.slice(firstBrace, lastBrace + 1))
  }
  const firstBracket = text.indexOf('[')
  const lastBracket = text.lastIndexOf(']')
  if (firstBracket >= 0 && lastBracket > firstBracket) {
    candidates.push(text.slice(firstBracket, lastBracket + 1))
  }

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate)
      if (parsed && typeof parsed === 'object') return parsed
    } catch {
      /* try next candidate */
    }
  }
  return null
}

/**
 * Strictly validate Flash JSON output and verify `turn` whitelist so malformed
 * outputs trigger diagnostic retry instead of poisoning `search_cache`.
 */
export function validateTurnSearchOutput(rawText, validTurnsMap) {
  if (!(validTurnsMap instanceof Map) || validTurnsMap.size === 0) {
    return { ok: true, value: [] }
  }
  const parsed = tryExtractJson(rawText)
  if (!parsed) {
    return { ok: false, code: 'invalid-json', detail: '模型输出不是合法 JSON' }
  }
  const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed.matches) ? parsed.matches : null
  if (!list) {
    return { ok: false, code: 'invalid-json', detail: 'JSON 缺少 matches 数组' }
  }
  const seen = new Set()
  const out = []
  let invalidItems = 0
  for (const item of list) {
    if (out.length >= AI_TURN_SEARCH_MAX_RESULTS) break
    if (!item || typeof item !== 'object') {
      invalidItems += 1
      continue
    }
    const turn = Math.floor(Number(item.turn))
    if (!Number.isFinite(turn) || !validTurnsMap.has(turn)) {
      invalidItems += 1
      continue
    }
    if (seen.has(turn)) continue
    seen.add(turn)
    out.push({
      turn,
      seq: validTurnsMap.get(turn) || 0,
      reason: clampChars(item.reason || '语义相关', AI_TURN_SEARCH_REASON_MAX_CHARS),
    })
  }
  if (list.length > 0 && out.length === 0 && invalidItems > 0) {
    return { ok: false, code: 'invalid-turn-id', detail: '返回的轮次编号不在当前会话范围内' }
  }
  return { ok: true, value: out }
}

/**
 * Tolerantly parse Flash JSON output and validate every `turn` against `validTurnsMap`.
 */
export function parseTurnSearchJson(rawText, validTurnsMap) {
  const checked = validateTurnSearchOutput(rawText, validTurnsMap)
  return checked && checked.ok && Array.isArray(checked.value) ? checked.value : []
}

/**
 * Compute deterministic SHA-256 cache keys for an AI search request so repeat
 * searches against the same loaded turn digests return in 0ms from SQLite.
 */
export function computeSearchCacheKey({ query, localCandidateTurns, turnsDigest }) {
  const cleanQuery = clampChars(query, 240)
  const digests = normalizeDigestList(turnsDigest)
  const validTurns = new Set(digests.map((item) => item.turn))
  const localTurns = Array.isArray(localCandidateTurns)
    ? Array.from(
        new Set(
          localCandidateTurns.map((t) => Math.floor(Number(t))).filter((t) => Number.isFinite(t) && validTurns.has(t)),
        ),
      )
        .sort((a, b) => a - b)
        .slice(0, 20)
    : []
  const queryHash = crypto.createHash('sha256').update(cleanQuery).digest('hex')
  const sigHash = crypto.createHash('sha256')
  sigHash.update('L:' + localTurns.join(',') + '|T:')
  for (const d of digests) {
    sigHash.update(
      `${d.turn}\0${d.seq}\0${d.userExcerpt}\0${d.title22}\0${d.summary200}\0${d.fallbackText}\0${d.changedFiles.join(',')}\x1e`,
    )
  }
  const turnsSig = sigHash.digest('hex')
  return { queryHash, turnsSig }
}

export function createAiTurnSearchService(deps = {}) {
  const store = deps.store || null
  const getLlm = typeof deps.llm === 'function' ? deps.llm : () => deps.llm || null
  const getModelController =
    typeof deps.modelController === 'function' ? deps.modelController : () => deps.modelController || null
  const getSessionController =
    typeof deps.sessionController === 'function' ? deps.sessionController : () => deps.sessionController || null
  const loadSettings =
    typeof deps.readSettings === 'function' ? deps.readSettings : async () => sanitizeSettings(DEFAULT_SETTINGS)
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now()
  const onUsage =
    typeof deps.onUsage === 'function'
      ? deps.onUsage
      : store && typeof store.appendUsageLog === 'function'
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
  const inflight = new Map()

  async function resolveSpec() {
    let settingsAi = DEFAULT_SETTINGS.ai
    try {
      settingsAi = Object.assign({}, DEFAULT_SETTINGS.ai, sanitizeSettings(await loadSettings()).ai)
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
    return resolveSummaryModelSpec(settingsAi, cachedCatalog)
  }

  async function runSearch(input, startedAt, sessionId, query, built, cacheKeys) {
    if (disposed) {
      return { ok: false, mode: 'error', matches: [], code: 'disposed', ms: 0 }
    }
    if (store && sessionId && cacheKeys && input.skipCache !== true && typeof store.getCachedSearch === 'function') {
      try {
        const cached = await store.getCachedSearch({
          sessionId,
          queryHash: cacheKeys.queryHash,
          turnsSig: cacheKeys.turnsSig,
        })
        if (cached && Array.isArray(cached.matches)) {
          const validMatches = []
          const seen = new Set()
          for (const item of cached.matches) {
            if (!item || typeof item !== 'object') continue
            const turn = Math.floor(Number(item.turn))
            if (!Number.isFinite(turn) || !built.validTurnsMap.has(turn) || seen.has(turn)) continue
            seen.add(turn)
            validMatches.push({
              turn,
              seq: built.validTurnsMap.get(turn) || Number(item.seq) || 0,
              reason: clampChars(item.reason || '语义相关', AI_TURN_SEARCH_REASON_MAX_CHARS),
            })
            if (validMatches.length >= AI_TURN_SEARCH_MAX_RESULTS) break
          }
          if (typeof store.recordSearchHistory === 'function') {
            // Fire-and-forget so cache hits return immediately without waiting for DB export.
            Promise.resolve(store.recordSearchHistory({ sessionId, kind: 'ai', query })).catch(() => {})
          }
          return {
            ok: true,
            mode: cached.mode || built.mode,
            matches: validMatches,
            cached: true,
            ms: Math.max(0, now() - startedAt),
          }
        }
      } catch {
        /* cache read failure falls through to live LLM search */
      }
    }

    const spec = await resolveSpec()
    const llmRes = await streamLlmTextWithRetry({
      llm: getLlm(),
      spec,
      systemPrompt: SEARCH_SYSTEM_PROMPT,
      userText: built.userText,
      maxTokens: 400,
      purpose: 'ai-turn-search',
      timeoutMs,
      maxRetries: 1,
      retryDelayMs,
      sleep,
      validateOutput: (text) => validateTurnSearchOutput(text, built.validTurnsMap),
      onUsage,
      usageMeta: {
        kind: 'turn-search',
        sessionId,
      },
      now,
    })

    const ms = Math.max(0, now() - startedAt)
    if (!llmRes || !llmRes.ok) {
      return {
        ok: false,
        mode: built.mode,
        matches: [],
        code: (llmRes && llmRes.code) || 'llm-error',
        diagnostic: (llmRes && llmRes.diagnostic) || null,
        retried: Boolean(llmRes && llmRes.retried),
        ms,
      }
    }
    const matches = Array.isArray(llmRes.parsed) ? llmRes.parsed : parseTurnSearchJson(llmRes.text, built.validTurnsMap)
    if (store && sessionId && cacheKeys) {
      if (typeof store.upsertCachedSearch === 'function') {
        await store
          .upsertCachedSearch({
            sessionId,
            queryHash: cacheKeys.queryHash,
            turnsSig: cacheKeys.turnsSig,
            mode: built.mode,
            matches,
          })
          .catch(() => {})
      }
      if (typeof store.recordSearchHistory === 'function') {
        await store.recordSearchHistory({ sessionId, kind: 'ai', query }).catch(() => {})
      }
    }
    return {
      ok: true,
      mode: built.mode,
      matches,
      cached: false,
      retried: Boolean(llmRes.retried),
      diagnostic: llmRes.diagnostic || null,
      ms,
    }
  }

  async function search(input = {}) {
    if (disposed) {
      return { ok: false, mode: 'error', matches: [], code: 'disposed', ms: 0 }
    }
    const startedAt = now()
    const sessionId = String(input.sessionId || '').trim()
    const query = clampChars(input.query, 240)
    if (!query) {
      return { ok: true, mode: 'empty', matches: [], cached: false, ms: 0 }
    }
    const built = buildSearchDigestPayload({
      query,
      localCandidateTurns: input.localCandidateTurns,
      turnsDigest: input.turnsDigest,
    })
    if (built.validTurnsMap.size === 0) {
      return { ok: true, mode: built.mode, matches: [], cached: false, ms: Math.max(0, now() - startedAt) }
    }

    const cacheKeys =
      store && sessionId
        ? computeSearchCacheKey({
            query,
            localCandidateTurns: input.localCandidateTurns,
            turnsDigest: input.turnsDigest,
          })
        : null

    const dedupKey = `${sessionId || '__no_sid__'}|${cacheKeys ? cacheKeys.queryHash : `${built.mode}:${query}`}|${cacheKeys ? cacheKeys.turnsSig : built.userText.length}|${input.skipCache === true ? '1' : '0'}`
    if (inflight.has(dedupKey)) {
      return inflight.get(dedupKey)
    }
    const promise = runSearch(input, startedAt, sessionId, query, built, cacheKeys).finally(() => {
      if (inflight.get(dedupKey) === promise) inflight.delete(dedupKey)
    })
    inflight.set(dedupKey, promise)
    return promise
  }

  function clear() {
    inflight.clear()
    cachedCatalog = null
    catalogLoadedAt = 0
  }

  function dispose() {
    disposed = true
    clear()
  }

  return { search, clear, dispose }
}

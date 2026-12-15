/**
 * Host-side card AI summary service (M9.3-sum).
 *
 * Responsibilities:
 * - Own the serial (concurrency = 1) summary generation queue with per-workspace
 *   deduplication;
 * - Read the complete untruncated latest completed `assistant/message` body from
 *   `sessionController.events` (excluding user instructions, titles, reasoning
 *   and tool blocks);
 * - Skip replies <= 200 chars (`short`), auto-slice replies > 50,000 chars
 *   (head 15,000 + tail 35,000);
 * - Call `hostCtx.get('llm').stream(...)` directly (no session created, no
 *   tools, never touches session logs), 15s timeout, no automatic retries;
 * - Persist one slot per workspace in `cache/summary/<sha1(wsId)>.json`
 *   (privacy note: this cache tier contains message-derived summary text and is
 *   cleared alongside the rest of `cache/`). Op-logs record only
 *   `{ workspaceId, code, ms }`.
 */
import crypto from 'node:crypto'
import { deleteSummary, listSummaries, readSummary, writeSummary } from './cache.js'
import { touchMapLru } from './bounded-map.js'
import { hasHostModelCatalog, readHostModelCatalog } from './host-compat.js'

const MAX_ENTRIES = 500
import {
  AI_SUMMARY_MAX_TOKENS,
  DEFAULT_CARD_SUMMARY_PROMPT,
  DEFAULT_SETTINGS,
  clampAiSummaryMaxTokens,
  sanitizeSettings,
} from '../src/core/settings-schema.js'

export const CARD_SUMMARY_SHORT_LIMIT = 200
export const CARD_SUMMARY_MAX_INPUT_CHARS = 50000
export const CARD_SUMMARY_HEAD_CHARS = 15000
export const CARD_SUMMARY_TAIL_CHARS = 35000
export const CARD_SUMMARY_TIMEOUT_MS = 15000

const LOWEST_EFFORT_ORDER = Object.freeze(['none', 'off', 'minimal', 'low'])

function sha1(value) {
  return crypto
    .createHash('sha1')
    .update(String(value == null ? '' : value))
    .digest('hex')
}

function eventOf(record) {
  if (!record || typeof record !== 'object') return null
  return record.event && typeof record.event === 'object' ? record.event : record
}

/** Join every `type === 'text'` block of one message without truncation. */
function fullTextFromBlocks(blocks) {
  if (!Array.isArray(blocks)) return ''
  const parts = []
  for (const block of blocks) {
    if (!block || block.type !== 'text' || typeof block.text !== 'string') continue
    if (block.text) parts.push(block.text)
  }
  return parts.join('\n')
}

/**
 * Extract the newest completed `assistant/message` full text (and record `seq`)
 * from `sessionController.events().records`. Ignores user messages, reasoning
 * blocks and tool calls.
 */
export function extractLatestAssistantFullText(records) {
  if (!Array.isArray(records) || records.length === 0) return { text: '', seq: null }
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const record = records[index]
    const event = eventOf(record)
    if (!event || event.type !== 'assistant/message') continue
    const data = event.data && typeof event.data === 'object' ? event.data : null
    if (!data) continue
    const message = data.message && typeof data.message === 'object' ? data.message : null
    const content = message ? message.content : data.content
    const text = fullTextFromBlocks(content).replace(/\r\n?/g, '\n').trim()
    if (!text) continue
    const rawSeq = event.seq !== undefined && event.seq !== null ? event.seq : record.seq
    const seq = typeof rawSeq === 'number' && Number.isFinite(rawSeq) ? rawSeq : null
    return { text, seq }
  }
  return { text: '', seq: null }
}

/**
 * Classify and bound the assistant reply text before calling the LLM:
 * - <= 200 chars: `short` (skip LLM entirely)
 * - 201..50,000 chars: send verbatim
 * - > 50,000 chars: keep head 15,000 + tail 35,000 with an explicit marker
 */
export function prepareSummaryInput(fullText) {
  const normalized = String(fullText == null ? '' : fullText)
    .replace(/\r\n?/g, '\n')
    .trim()
  const chars = normalized.length
  if (chars === 0) return { kind: 'empty', text: '', chars: 0, truncated: false }
  if (chars <= CARD_SUMMARY_SHORT_LIMIT) {
    return { kind: 'short', text: normalized, chars, truncated: false }
  }
  if (chars <= CARD_SUMMARY_MAX_INPUT_CHARS) {
    return { kind: 'ok', text: normalized, chars, truncated: false }
  }
  const head = normalized.slice(0, CARD_SUMMARY_HEAD_CHARS)
  const tail = normalized.slice(-CARD_SUMMARY_TAIL_CHARS)
  return {
    kind: 'ok',
    text: `${head}\n\n[...中间内容过长已省略...]\n\n${tail}`,
    chars,
    truncated: true,
  }
}

function flattenCatalogModels(catalog) {
  const list = []
  const groups = catalog && Array.isArray(catalog.groups) ? catalog.groups : []
  for (const group of groups) {
    if (!group || typeof group !== 'object') continue
    const provider = String(group.id || '')
    const models = Array.isArray(group.models) ? group.models : []
    for (const model of models) {
      if (!model || typeof model !== 'object' || !model.id) continue
      const reasoning = model.reasoning && typeof model.reasoning === 'object' ? model.reasoning : null
      const efforts =
        reasoning && Array.isArray(reasoning.efforts)
          ? reasoning.efforts
              .map((effort) => (typeof effort === 'string' ? effort : effort && effort.id ? String(effort.id) : ''))
              .filter(Boolean)
          : []
      const label =
        typeof model.name === 'string'
          ? model.name
          : model.name && typeof model.name === 'object'
            ? String(model.name.en || model.name.zh || Object.values(model.name)[0] || '')
            : ''
      list.push({
        provider,
        model: String(model.id),
        label,
        efforts,
        defaultEffort: reasoning && typeof reasoning.defaultEffort === 'string' ? reasoning.defaultEffort : '',
      })
    }
  }
  return list
}

function lowestEffortOf(efforts) {
  if (!Array.isArray(efforts) || efforts.length === 0) return ''
  const lowerMap = new Map(efforts.map((id) => [id.toLowerCase(), id]))
  for (const candidate of LOWEST_EFFORT_ORDER) {
    if (lowerMap.has(candidate)) return lowerMap.get(candidate)
  }
  return efforts[0]
}

/**
 * Resolve `{ provider, model, reasoningEffort }` for a summary call:
 * 1. Explicit `settingsAi.summaryModel` (`provider::model` or bare `model`) wins;
 * 2. When empty, select DeepSeek Flash from the catalog if present;
 * 3. Otherwise fall back directly to `catalog.default` (no heuristic guessing);
 * 4. Effort uses explicit `settingsAi.summaryEffort`, else the lowest effort in
 *    the matched model's `reasoning.efforts` list.
 */
export function resolveSummaryModelSpec(settingsAi, catalog) {
  const ai = settingsAi && typeof settingsAi === 'object' ? settingsAi : {}
  const models = flattenCatalogModels(catalog)
  const configuredModel = typeof ai.summaryModel === 'string' ? ai.summaryModel.trim() : ''
  const configuredEffort = typeof ai.summaryEffort === 'string' ? ai.summaryEffort.trim() : ''

  let matched = null
  let provider = ''
  let model = ''

  if (configuredModel) {
    if (configuredModel.includes('::')) {
      const [p, ...rest] = configuredModel.split('::')
      provider = p.trim()
      model = rest.join('::').trim()
      matched = models.find((item) => item.provider === provider && item.model === model) || null
    } else {
      model = configuredModel
      matched = models.find((item) => item.model === model) || null
      provider = matched ? matched.provider : ''
    }
  } else {
    // Default preference: DeepSeek Flash model if mounted in this catalog.
    matched =
      models.find(
        (item) =>
          (item.provider.toLowerCase().includes('deepseek') &&
            (item.model.toLowerCase().includes('flash') || item.label.toLowerCase().includes('flash'))) ||
          /deepseek.*flash/i.test(item.model),
      ) || null

    if (!matched && catalog && catalog.default && typeof catalog.default === 'object') {
      const defProvider = String(catalog.default.provider || '').trim()
      const defModel = String(catalog.default.model || catalog.default.id || '').trim()
      if (defModel) {
        matched =
          models.find((item) => item.model === defModel && (!defProvider || item.provider === defProvider)) || null
        provider = matched ? matched.provider : defProvider
        model = matched ? matched.model : defModel
      }
    }
    if (!matched && !model && models.length > 0) {
      matched = models[0]
    }
    if (matched) {
      provider = matched.provider
      model = matched.model
    }
  }

  let reasoningEffort = ''
  if (configuredEffort) {
    reasoningEffort = configuredEffort
  } else if (matched && matched.efforts.length > 0) {
    reasoningEffort = lowestEffortOf(matched.efforts)
  }

  return { provider, model, reasoningEffort }
}

export function effectiveSummaryPrompt(settingsAi) {
  const raw = settingsAi && typeof settingsAi.summaryPrompt === 'string' ? settingsAi.summaryPrompt.trim() : ''
  return raw || DEFAULT_CARD_SUMMARY_PROMPT
}

export function computeAnswerHash(workspaceId, latestAssistantText) {
  const prefix = String(latestAssistantText == null ? '' : latestAssistantText).slice(0, 4000)
  return sha1(`${String(workspaceId || '')}|${prefix}`)
}

export function computePromptHash({ prompt, provider, model, reasoningEffort, maxTokens }) {
  return sha1(
    [
      String(prompt || ''),
      String(provider || ''),
      String(model || ''),
      String(reasoningEffort || ''),
      String(clampAiSummaryMaxTokens(maxTokens)),
    ].join('|'),
  )
}

export function computeSummaryFingerprint({ sessionId, seq, answerHash, promptHash }) {
  return sha1(
    [String(sessionId || ''), seq === null || seq === undefined ? '' : String(seq), answerHash, promptHash].join('|'),
  )
}

/** Cache slot key for a specific session inside M9.4 workspace preview. */
export function sessionSlotKey(workspaceId, sessionId) {
  return `session|${String(workspaceId || '')}|${String(sessionId || '')}`
}

function firstFiniteInt(...values) {
  for (const val of values) {
    if (val === null || val === undefined || val === '') continue
    const num = Number(val)
    if (Number.isFinite(num) && num >= 0) return Math.floor(num)
  }
  return null
}

/**
 * Extract real provider token counts without fabricating defaults or char estimates.
 * Missing fields strictly stay `null`.
 *
 * Reconciles inclusive `inputTokens`/`promptTokens` (OpenAI / DeepSeek / DSH native,
 * where prompt total includes `cacheReadTokens`) vs already-uncached `uncachedInputTokens`
 * or Anthropic-style split counts so tokens are never double-counted.
 */
export function extractRealLlmUsage(raw) {
  if (!raw || typeof raw !== 'object') {
    return {
      uncachedInputTokens: null,
      cacheReadTokens: null,
      outputTokens: null,
      totalTokens: null,
    }
  }
  const src = raw.tokenUsage && typeof raw.tokenUsage === 'object' ? raw.tokenUsage : raw
  const explicitUncached = firstFiniteInt(src.uncachedInputTokens)
  const rawInput = firstFiniteInt(src.inputTokens, src.promptTokens, src.input)
  const cacheReadTokens = firstFiniteInt(src.cacheReadTokens, src.cachedInputTokens, src.cacheRead)
  const cacheWriteTokens = firstFiniteInt(src.cacheWriteTokens, src.cacheCreationInputTokens, src.cacheWrite)
  const outputTokens = firstFiniteInt(src.outputTokens, src.completionTokens, src.output)
  const explicitTotal = firstFiniteInt(src.totalTokens, src.total)

  let uncachedInputTokens = explicitUncached
  if (uncachedInputTokens === null && rawInput !== null) {
    if (cacheReadTokens !== null && cacheReadTokens > 0) {
      const out = outputTokens || 0
      const cw = cacheWriteTokens || 0
      if (explicitTotal !== null) {
        if (rawInput + out === explicitTotal) {
          uncachedInputTokens = Math.max(0, rawInput - cacheReadTokens - cw)
        } else if (rawInput + cacheReadTokens + cw + out === explicitTotal) {
          uncachedInputTokens = rawInput
        } else if (rawInput >= cacheReadTokens) {
          uncachedInputTokens = Math.max(0, rawInput - cacheReadTokens - cw)
        } else {
          uncachedInputTokens = rawInput
        }
      } else if (rawInput >= cacheReadTokens) {
        uncachedInputTokens = Math.max(0, rawInput - cacheReadTokens - cw)
      } else {
        uncachedInputTokens = rawInput
      }
    } else {
      uncachedInputTokens = rawInput
    }
  }

  const hasAnyBucket =
    uncachedInputTokens !== null || cacheReadTokens !== null || cacheWriteTokens !== null || outputTokens !== null
  const totalTokens =
    explicitTotal !== null
      ? explicitTotal
      : hasAnyBucket
        ? (uncachedInputTokens || 0) + (cacheReadTokens || 0) + (cacheWriteTokens || 0) + (outputTokens || 0)
        : null
  return {
    uncachedInputTokens,
    cacheReadTokens,
    outputTokens,
    totalTokens,
  }
}

function accumulateStreamUsage(prev, chunkRaw) {
  const next = extractRealLlmUsage(chunkRaw)
  const hasNext =
    next.uncachedInputTokens != null ||
    next.cacheReadTokens != null ||
    next.outputTokens != null ||
    next.totalTokens != null
  if (!hasNext) return prev
  if (!prev) return next
  // Never let a trailing 0 or null field clobber a previously reported non-zero count
  // (e.g. Anthropic message_start inputTokens followed by message_delta outputTokens).
  const keepBucket = (a, b) => {
    if (b == null) return a
    if (a == null) return b
    if (b === 0 && a > 0) return a
    return b
  }
  const uncachedInputTokens = keepBucket(prev.uncachedInputTokens, next.uncachedInputTokens)
  const cacheReadTokens = keepBucket(prev.cacheReadTokens, next.cacheReadTokens)
  const outputTokens = keepBucket(prev.outputTokens, next.outputTokens)
  const computedSum =
    uncachedInputTokens != null || cacheReadTokens != null || outputTokens != null
      ? (uncachedInputTokens || 0) + (cacheReadTokens || 0) + (outputTokens || 0)
      : null
  let totalTokens = keepBucket(prev.totalTokens, next.totalTokens)
  if (computedSum !== null && (totalTokens === null || totalTokens < computedSum)) {
    totalTokens = computedSum
  }
  return {
    uncachedInputTokens,
    cacheReadTokens,
    outputTokens,
    totalTokens,
  }
}

export function mergeLlmUsage(a, b) {
  const ua = a && typeof a === 'object' ? a : null
  const ub = b && typeof b === 'object' ? b : null
  const hasA =
    ua &&
    (ua.uncachedInputTokens != null || ua.cacheReadTokens != null || ua.outputTokens != null || ua.totalTokens != null)
  const hasB =
    ub &&
    (ub.uncachedInputTokens != null || ub.cacheReadTokens != null || ub.outputTokens != null || ub.totalTokens != null)
  if (!hasA && !hasB) return null
  if (!hasA) return Object.assign({}, ub)
  if (!hasB) return Object.assign({}, ua)
  const sumOpt = (x, y) => {
    const nx = x == null ? null : Number(x)
    const ny = y == null ? null : Number(y)
    if (nx === null && ny === null) return null
    return (nx || 0) + (ny || 0)
  }
  const uncachedInputTokens = sumOpt(ua.uncachedInputTokens, ub.uncachedInputTokens)
  const cacheReadTokens = sumOpt(ua.cacheReadTokens, ub.cacheReadTokens)
  const outputTokens = sumOpt(ua.outputTokens, ub.outputTokens)
  const explicitTotal = sumOpt(ua.totalTokens, ub.totalTokens)
  const hasBucket = uncachedInputTokens !== null || cacheReadTokens !== null || outputTokens !== null
  return {
    uncachedInputTokens,
    cacheReadTokens,
    outputTokens,
    totalTokens:
      explicitTotal !== null
        ? explicitTotal
        : hasBucket
          ? (uncachedInputTokens || 0) + (cacheReadTokens || 0) + (outputTokens || 0)
          : null,
  }
}

function extractChunkUsage(chunk) {
  if (!chunk || typeof chunk !== 'object') return null
  if (chunk.usage && typeof chunk.usage === 'object') return chunk.usage
  if (chunk.tokenUsage && typeof chunk.tokenUsage === 'object') return chunk.tokenUsage
  if (chunk.message && chunk.message.usage && typeof chunk.message.usage === 'object') return chunk.message.usage
  if (chunk.data && chunk.data.usage && typeof chunk.data.usage === 'object') return chunk.data.usage
  if (chunk.chunk && typeof chunk.chunk === 'object') return extractChunkUsage(chunk.chunk)
  if (chunk.event && typeof chunk.event === 'object') return extractChunkUsage(chunk.event)
  return null
}

function deltaTextFromEvent(event) {
  if (!event || typeof event !== 'object') return ''
  if (event.type === 'text-delta' || event.type === 'text' || event.type === 'output_text') {
    if (typeof event.delta === 'string') return event.delta
    if (typeof event.text === 'string') return event.text
    if (typeof event.content === 'string') return event.content
    if (typeof event.value === 'string') return event.value
  }
  if (event.type === 'content_block_delta' && event.delta && typeof event.delta === 'object') {
    if (typeof event.delta.text === 'string') return event.delta.text
  }
  if (event.chunk && typeof event.chunk === 'object') {
    return deltaTextFromEvent(event.chunk)
  }
  if (event.event && typeof event.event === 'object') {
    return deltaTextFromEvent(event.event)
  }
  if (typeof event.delta === 'string' && !event.type) return event.delta
  return ''
}

function isErrorFinish(event) {
  if (!event || typeof event !== 'object') return null
  if (event.type === 'error') {
    const errObj = event.error && typeof event.error === 'object' ? event.error : null
    const code = String(
      (errObj && errObj.code) ||
        event.code ||
        (typeof event.error === 'string' && event.error) ||
        (errObj && errObj.message) ||
        event.message ||
        'llm-error',
    ).trim()
    const detail = String(
      (errObj && (errObj.message || errObj.statusText)) ||
        event.message ||
        (typeof event.error === 'string' ? event.error : '') ||
        (errObj && errObj.status ? `HTTP ${errObj.status}` : '') ||
        (event.status ? `HTTP ${event.status}` : ''),
    ).trim()
    return { code: code || 'llm-error', detail: detail.slice(0, 240) }
  }
  if (event.type === 'finish') {
    const reason = event.reason && typeof event.reason === 'object' ? event.reason : null
    if (reason && reason.kind === 'error') {
      const errObj = reason.error && typeof reason.error === 'object' ? reason.error : null
      const code = String(
        reason.code || (errObj && errObj.code) || reason.message || (errObj && errObj.message) || 'llm-finish-error',
      ).trim()
      const detail = String(
        reason.message ||
          (errObj && (errObj.message || errObj.statusText)) ||
          (typeof reason.error === 'string' ? reason.error : '') ||
          reason.detail ||
          (reason.status ? `HTTP ${reason.status}` : '') ||
          '',
      ).trim()
      return { code: code || 'llm-finish-error', detail: detail.slice(0, 240) }
    }
  }
  if (event.chunk && typeof event.chunk === 'object') return isErrorFinish(event.chunk)
  if (event.event && typeof event.event === 'object') return isErrorFinish(event.event)
  return null
}

/**
 * Classify an LLM call failure into an actionable diagnostic category and
 * decide whether a single automatic retry is safe and worthwhile.
 */
export function diagnoseLlmFailure({ code = '', detail = '' } = {}) {
  const cleanCode = String(code || '').trim()
  const cleanDetail = String(detail || '')
    .trim()
    .slice(0, 240)
  const hay = `${cleanCode} ${cleanDetail}`.toLowerCase()

  if (cleanCode === 'cancelled' || cleanCode === 'aborted' || hay.includes('user cancelled')) {
    return {
      category: 'cancelled',
      retryable: false,
      label: '已取消',
      code: cleanCode || 'cancelled',
      detail: cleanDetail,
    }
  }
  if (cleanCode === 'llm-unavailable' || hay.includes('llm-unavailable')) {
    return {
      category: 'unavailable',
      retryable: false,
      label: '宿主模型通道未就绪',
      code: cleanCode || 'llm-unavailable',
      detail: cleanDetail,
    }
  }
  if (cleanCode === 'model-unavailable' || hay.includes('model-unavailable')) {
    return {
      category: 'no-model',
      retryable: false,
      label: '未配置可用摘要模型',
      code: cleanCode || 'model-unavailable',
      detail: cleanDetail,
    }
  }
  if (
    /\b(401|403)\b/.test(hay) ||
    hay.includes('unauthorized') ||
    hay.includes('forbidden') ||
    hay.includes('invalid_api_key') ||
    hay.includes('invalid api key') ||
    hay.includes('authentication')
  ) {
    return {
      category: 'auth',
      retryable: false,
      label: '鉴权失败或密钥无效',
      code: cleanCode || 'auth-error',
      detail: cleanDetail,
    }
  }
  if (/\b404\b/.test(hay) || hay.includes('model_not_found') || hay.includes('model not found')) {
    return {
      category: 'no-model',
      retryable: false,
      label: '模型不存在或不可访问',
      code: cleanCode || 'model-not-found',
      detail: cleanDetail,
    }
  }
  // Check explicit transient rate-limit / RPM throttling BEFORE generic billing quota
  // so e.g. "429 RESOURCE_EXHAUSTED: Quota exceeded for requests per minute" retries cleanly.
  if (
    /\b(429|503|529)\b/.test(hay) ||
    hay.includes('rate_limit') ||
    hay.includes('rate limit') ||
    hay.includes('too many requests') ||
    hay.includes('requests per minute') ||
    hay.includes('overloaded') ||
    hay.includes('resource_exhausted') ||
    hay.includes('capacity')
  ) {
    return {
      category: 'rate-limit',
      retryable: true,
      label: '上游限流或服务繁忙',
      code: cleanCode || 'rate-limit',
      detail: cleanDetail,
    }
  }
  if (
    /\b402\b/.test(hay) ||
    hay.includes('insufficient') ||
    hay.includes('quota') ||
    /(?:insufficient|low|zero|no|account)\s+balance|\bbalance\b(?!r)/.test(hay) ||
    hay.includes('billing') ||
    hay.includes('credit') ||
    hay.includes('payment required')
  ) {
    return {
      category: 'quota',
      retryable: false,
      label: '余额或配额不足',
      code: cleanCode || 'quota-exceeded',
      detail: cleanDetail,
    }
  }
  if (
    /\b(400|413|422)\b/.test(hay) ||
    hay.includes('context_length') ||
    hay.includes('maximum context') ||
    hay.includes('token limit') ||
    hay.includes('too many tokens') ||
    hay.includes('payload too large') ||
    hay.includes('unprocessable') ||
    hay.includes('invalid_request') ||
    cleanCode === 'bad-request'
  ) {
    return {
      category: 'input-limit',
      retryable: false,
      label: '输入超限或参数无效',
      code: cleanCode || 'bad-request',
      detail: cleanDetail,
    }
  }
  if (
    hay.includes('content_filter') ||
    hay.includes('safety') ||
    hay.includes('policy violation') ||
    hay.includes('blocked by')
  ) {
    return {
      category: 'safety',
      retryable: false,
      label: '内容触发安全策略限制',
      code: cleanCode || 'content-filter',
      detail: cleanDetail,
    }
  }
  if (
    cleanCode === 'timeout' ||
    hay.includes('timeout') ||
    hay.includes('timed out') ||
    hay.includes('etimedout') ||
    hay.includes('deadline')
  ) {
    return {
      category: 'timeout',
      retryable: true,
      label: '请求超时',
      code: cleanCode || 'timeout',
      detail: cleanDetail,
    }
  }
  if (
    /\b(500|502|504)\b/.test(hay) ||
    hay.includes('network') ||
    hay.includes('econnreset') ||
    hay.includes('econnrefused') ||
    hay.includes('enotfound') ||
    hay.includes('epipe') ||
    hay.includes('socket') ||
    hay.includes('fetch failed') ||
    hay.includes('tls') ||
    hay.includes('ssl') ||
    hay.includes('dns') ||
    hay.includes('bad gateway') ||
    hay.includes('internal server error') ||
    hay.includes('upstream')
  ) {
    return {
      category: 'network',
      retryable: true,
      label: '网络或上游临时异常',
      code: cleanCode || 'network-error',
      detail: cleanDetail,
    }
  }
  if (
    cleanCode === 'invalid-json' ||
    cleanCode === 'format-invalid' ||
    cleanCode === 'invalid-turn-id' ||
    hay.includes('invalid json') ||
    hay.includes('json')
  ) {
    return {
      category: 'format-invalid',
      retryable: true,
      label: '输出未符合预期格式',
      code: cleanCode || 'format-invalid',
      detail: cleanDetail,
    }
  }
  if (cleanCode === 'empty-output' || hay.includes('empty-output')) {
    return {
      category: 'empty-output',
      retryable: true,
      label: '模型返回空内容',
      code: cleanCode || 'empty-output',
      detail: cleanDetail,
    }
  }
  if (
    cleanCode === 'llm-finish-error' ||
    cleanCode === 'llm-error' ||
    cleanCode === 'llm-invalid-stream' ||
    cleanCode === 'llm-throw' ||
    hay.includes('stream') ||
    hay.includes('finish') ||
    hay.includes('premature')
  ) {
    return {
      category: 'stream-interrupted',
      retryable: true,
      label: '模型流式输出异常中断',
      code: cleanCode || 'llm-finish-error',
      detail: cleanDetail,
    }
  }
  return {
    category: 'unknown',
    retryable: true,
    label: '调用异常',
    code: cleanCode || 'llm-error',
    detail: cleanDetail,
  }
}

export function formatDiagnosticMessage(diag, options = {}) {
  const d = diag && typeof diag === 'object' ? diag : diagnoseLlmFailure({})
  const retried = options && options.retried === true
  const recovered = options && options.recovered === true
  if (recovered) return `${d.label}（自动重试后成功）`
  if (retried) return `${d.label}（已自动重试 1 次仍失败）`
  return d.label
}

function emitUsageSafe(onUsage, payload) {
  if (typeof onUsage !== 'function' || !payload) return
  try {
    const res = onUsage(payload)
    if (res && typeof res.catch === 'function') res.catch(() => {})
  } catch {
    /* Usage accounting must never break LLM execution. */
  }
}

/**
 * Shared single-shot Host `llm.stream` invocation used by card summaries,
 * turn summaries, AI search, reply summaries and supervisor briefings.
 * Extracts real provider token usage (missing fields stay `null`) and
 * preserves finish/error details for diagnostic classification.
 */
export async function streamLlmText({
  llm,
  spec,
  systemPrompt,
  userText,
  maxTokens,
  purpose,
  signal,
  onUsage,
  usageMeta,
  now = () => Date.now(),
}) {
  const startedAt = now()
  const meta = usageMeta && typeof usageMeta === 'object' ? usageMeta : null
  const provider = String((spec && spec.provider) || '').trim()
  const model = String((spec && spec.model) || '').trim()
  const reportSingle = (result) => {
    if (typeof onUsage !== 'function') return
    const diag = result.ok ? null : diagnoseLlmFailure({ code: result.code, detail: result.detail })
    emitUsageSafe(onUsage, {
      createdAt: now(),
      kind: (meta && meta.kind) || String(purpose || 'llm-stream'),
      purpose: String(purpose || 'card-summary'),
      sessionId: (meta && meta.sessionId) || '',
      workspaceId: (meta && meta.workspaceId) || '',
      seq: meta && meta.seq !== undefined ? meta.seq : null,
      turn: meta && meta.turn !== undefined ? meta.turn : null,
      provider,
      model,
      usage: result.usage || null,
      durationMs: Math.max(0, now() - startedAt),
      status: result.ok ? 'ok' : 'error',
      errorCode: result.ok ? '' : String(result.code || ''),
      diagCategory: diag ? diag.category : '',
      diagMessage: diag ? formatDiagnosticMessage(diag) : '',
      retried: false,
      attempts: 1,
    })
  }

  if (!llm || typeof llm.stream !== 'function') {
    const res = { ok: false, code: 'llm-unavailable', detail: '', text: '', usage: null }
    reportSingle(res)
    return res
  }
  if (!spec || !spec.model) {
    const res = { ok: false, code: 'model-unavailable', detail: '', text: '', usage: null }
    reportSingle(res)
    return res
  }
  const request = {
    provider: spec.provider || undefined,
    model: spec.model,
    maxTokens: clampAiSummaryMaxTokens(maxTokens || AI_SUMMARY_MAX_TOKENS.default),
    purpose: purpose || 'card-summary',
    messages: [
      { role: 'system', content: [{ type: 'text', text: String(systemPrompt || '') }] },
      { role: 'user', content: [{ type: 'text', text: String(userText || '') }] },
    ],
  }
  if (spec.reasoningEffort) request.reasoningEffort = spec.reasoningEffort

  let output = ''
  let errorCode = null
  let errorDetail = ''
  let usage = null
  try {
    const iterable = await llm.stream(request, signal)
    if (!iterable || typeof iterable[Symbol.asyncIterator] !== 'function') {
      const res = {
        ok: false,
        code: 'llm-invalid-stream',
        detail: 'stream is not async iterable',
        text: '',
        usage: null,
      }
      reportSingle(res)
      return res
    }
    const iterator = iterable[Symbol.asyncIterator]()
    const nextWithAbort = () => {
      if (!signal) return iterator.next()
      if (signal.aborted) {
        return Promise.reject(Object.assign(new Error('aborted'), { reason: signal.reason }))
      }
      return new Promise((resolve, reject) => {
        let settled = false
        const onAbort = () => {
          if (settled) return
          settled = true
          reject(Object.assign(new Error('aborted'), { reason: signal.reason }))
        }
        signal.addEventListener('abort', onAbort, { once: true })
        Promise.resolve(iterator.next()).then(
          (step) => {
            if (settled) return
            settled = true
            signal.removeEventListener('abort', onAbort)
            resolve(step)
          },
          (err) => {
            if (settled) return
            settled = true
            signal.removeEventListener('abort', onAbort)
            reject(err)
          },
        )
      })
    }
    try {
      while (true) {
        const step = await nextWithAbort()
        if (!step || step.done) break
        const chunk = step.value
        if (signal && signal.aborted) {
          errorCode = signal.reason === 'cancelled' ? 'cancelled' : 'timeout'
          errorDetail = signal.reason === 'cancelled' ? 'cancelled' : 'signal aborted'
          break
        }
        const chunkUsage = extractChunkUsage(chunk)
        if (chunkUsage) {
          usage = accumulateStreamUsage(usage, chunkUsage)
        }
        const fail = isErrorFinish(chunk)
        if (fail) {
          errorCode = fail.code
          errorDetail = fail.detail
          break
        }
        const delta = deltaTextFromEvent(chunk)
        if (delta) output += delta
      }
    } finally {
      if ((errorCode || (signal && signal.aborted)) && typeof iterator.return === 'function') {
        await Promise.resolve(iterator.return()).catch(() => {})
      }
    }
  } catch (error) {
    if (signal && signal.aborted) {
      errorCode = signal.reason === 'cancelled' ? 'cancelled' : 'timeout'
      errorDetail = String((error && error.message) || (signal.reason === 'cancelled' ? 'cancelled' : 'aborted')).slice(
        0,
        240,
      )
    } else {
      errorCode = String((error && (error.code || error.status || error.statusCode)) || 'llm-throw')
      errorDetail = String((error && (error.message || (error.cause && error.cause.message))) || error || '').slice(
        0,
        240,
      )
    }
  }
  if (errorCode) {
    const res = { ok: false, code: errorCode, detail: errorDetail, text: '', usage }
    reportSingle(res)
    return res
  }
  const cleaned = output.trim()
  if (!cleaned) {
    const res = { ok: false, code: 'empty-output', detail: '', text: '', usage }
    reportSingle(res)
    return res
  }
  const res = { ok: true, code: 'ok', detail: '', text: cleaned, usage }
  reportSingle(res)
  return res
}

function defaultRetrySleep(ms, signal) {
  const delay = Math.max(0, Math.floor(Number(ms) || 0))
  if (delay <= 0) return Promise.resolve()
  return new Promise((resolve) => {
    if (signal && signal.aborted) {
      resolve()
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort)
      resolve()
    }, delay)
    if (timer && typeof timer.unref === 'function') timer.unref()
    if (signal) signal.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Execute `streamLlmText` with diagnostic classification, optional output
 * validator (e.g. strict JSON verification), 1x safe automatic retry on
 * transient/format failures, and unified real-token usage accounting.
 */
export async function streamLlmTextWithRetry({
  llm,
  spec,
  systemPrompt,
  userText,
  maxTokens,
  purpose,
  timeoutMs = CARD_SUMMARY_TIMEOUT_MS,
  externalSignal = null,
  maxRetries = 1,
  retryDelayMs = 600,
  sleep = defaultRetrySleep,
  validateOutput = null,
  onUsage = null,
  usageMeta = null,
  now = () => Date.now(),
}) {
  const overallStart = now()
  const meta = usageMeta && typeof usageMeta === 'object' ? usageMeta : null
  const provider = String((spec && spec.provider) || '').trim()
  const model = String((spec && spec.model) || '').trim()
  const maxAttempts = 1 + Math.max(0, Math.floor(Number(maxRetries) || 0))

  let combinedUsage = null
  let firstDiag = null
  let lastDiag = null
  let attempts = 0

  const emitLedger = ({ ok, status, errorCode, diagCategory, diagMessage, retried }) => {
    if (typeof onUsage !== 'function') return
    emitUsageSafe(onUsage, {
      createdAt: now(),
      kind: (meta && meta.kind) || String(purpose || 'llm-stream'),
      purpose: String(purpose || 'card-summary'),
      sessionId: (meta && meta.sessionId) || '',
      workspaceId: (meta && meta.workspaceId) || '',
      seq: meta && meta.seq !== undefined ? meta.seq : null,
      turn: meta && meta.turn !== undefined ? meta.turn : null,
      provider,
      model,
      usage: combinedUsage,
      durationMs: Math.max(0, now() - overallStart),
      status: status || (ok ? 'ok' : 'error'),
      errorCode: ok ? '' : String(errorCode || ''),
      diagCategory: String(diagCategory || ''),
      diagMessage: String(diagMessage || ''),
      retried: Boolean(retried),
      attempts: Math.max(1, attempts),
    })
  }

  const returnCancelled = () => {
    const cancelDiag = diagnoseLlmFailure({ code: 'cancelled', detail: '' })
    const message = formatDiagnosticMessage(cancelDiag)
    if (attempts > 0 || combinedUsage !== null) {
      emitLedger({
        ok: false,
        status: 'cancelled',
        errorCode: 'cancelled',
        diagCategory: cancelDiag.category,
        diagMessage: message,
        retried: attempts > 1,
      })
    }
    return {
      ok: false,
      cancelled: true,
      code: 'cancelled',
      detail: '',
      text: '',
      usage: combinedUsage,
      diagnostic: Object.assign({}, cancelDiag, { message }),
      retried: attempts > 1,
      attempts: Math.max(1, attempts),
      ms: Math.max(0, now() - overallStart),
    }
  }

  const safeSleep = async () => {
    try {
      await sleep(retryDelayMs, externalSignal)
    } catch {
      /* Abort or custom sleep rejection is handled on next loop iteration. */
    }
  }

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (externalSignal && externalSignal.aborted) {
      return returnCancelled()
    }

    attempts = attempt
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort('timeout'), timeoutMs)
    if (timer && typeof timer.unref === 'function') timer.unref()
    const onExternalAbort = () => controller.abort('cancelled')
    if (externalSignal) {
      if (externalSignal.aborted) controller.abort('cancelled')
      else externalSignal.addEventListener('abort', onExternalAbort, { once: true })
    }

    let res
    try {
      res = await streamLlmText({
        llm,
        spec,
        systemPrompt,
        userText,
        maxTokens,
        purpose,
        signal: controller.signal,
        now,
      })
    } finally {
      clearTimeout(timer)
      if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort)
    }

    combinedUsage = mergeLlmUsage(combinedUsage, res && res.usage)

    if (externalSignal && externalSignal.aborted) {
      return returnCancelled()
    }

    if (res && res.ok) {
      if (typeof validateOutput === 'function') {
        let checked = null
        try {
          checked = validateOutput(res.text)
        } catch (err) {
          checked = {
            ok: false,
            code: 'format-invalid',
            detail: String((err && err.message) || err || 'validator threw').slice(0, 240),
          }
        }
        if (!checked || checked.ok !== true) {
          const vCode = (checked && checked.code) || 'format-invalid'
          const vDetail = (checked && checked.detail) || ''
          const diag = diagnoseLlmFailure({ code: vCode, detail: vDetail })
          if (!firstDiag) firstDiag = diag
          lastDiag = diag
          if (attempt < maxAttempts && diag.retryable) {
            await safeSleep()
            continue
          }
          const retried = attempt > 1
          const message = formatDiagnosticMessage(diag, { retried })
          emitLedger({
            ok: false,
            status: 'error',
            errorCode: vCode,
            diagCategory: diag.category,
            diagMessage: message,
            retried,
          })
          return {
            ok: false,
            cancelled: false,
            code: vCode,
            detail: vDetail,
            text: res.text,
            usage: combinedUsage,
            diagnostic: Object.assign({}, diag, { message }),
            retried,
            attempts,
            ms: Math.max(0, now() - overallStart),
          }
        }
        const retried = attempt > 1
        const recoveredMsg = retried && firstDiag ? formatDiagnosticMessage(firstDiag, { recovered: true }) : ''
        emitLedger({
          ok: true,
          status: 'ok',
          errorCode: '',
          diagCategory: retried && firstDiag ? firstDiag.category : '',
          diagMessage: recoveredMsg,
          retried,
        })
        return {
          ok: true,
          cancelled: false,
          code: 'ok',
          detail: '',
          text: res.text,
          parsed: checked.value,
          usage: combinedUsage,
          diagnostic: retried && firstDiag ? Object.assign({}, firstDiag, { message: recoveredMsg }) : null,
          retried,
          attempts,
          ms: Math.max(0, now() - overallStart),
        }
      }

      const retried = attempt > 1
      const recoveredMsg = retried && firstDiag ? formatDiagnosticMessage(firstDiag, { recovered: true }) : ''
      emitLedger({
        ok: true,
        status: 'ok',
        errorCode: '',
        diagCategory: retried && firstDiag ? firstDiag.category : '',
        diagMessage: recoveredMsg,
        retried,
      })
      return {
        ok: true,
        cancelled: false,
        code: 'ok',
        detail: '',
        text: res.text,
        usage: combinedUsage,
        diagnostic: retried && firstDiag ? Object.assign({}, firstDiag, { message: recoveredMsg }) : null,
        retried,
        attempts,
        ms: Math.max(0, now() - overallStart),
      }
    }

    const errCode = (res && res.code) || 'llm-error'
    const errDetail = (res && res.detail) || ''
    const diag = diagnoseLlmFailure({ code: errCode, detail: errDetail })
    if (!firstDiag) firstDiag = diag
    lastDiag = diag
    if (attempt < maxAttempts && diag.retryable) {
      await safeSleep()
      continue
    }

    const retried = attempt > 1
    const message = formatDiagnosticMessage(diag, { retried })
    emitLedger({
      ok: false,
      status: 'error',
      errorCode: errCode,
      diagCategory: diag.category,
      diagMessage: message,
      retried,
    })
    return {
      ok: false,
      cancelled: false,
      code: errCode,
      detail: errDetail,
      text: '',
      usage: combinedUsage,
      diagnostic: Object.assign({}, diag, { message }),
      retried,
      attempts,
      ms: Math.max(0, now() - overallStart),
    }
  }

  const finalDiag = lastDiag || diagnoseLlmFailure({ code: 'llm-error' })
  const message = formatDiagnosticMessage(finalDiag, { retried: attempts > 1 })
  return {
    ok: false,
    cancelled: false,
    code: finalDiag.code,
    detail: finalDiag.detail,
    text: '',
    usage: combinedUsage,
    diagnostic: Object.assign({}, finalDiag, { message }),
    retried: attempts > 1,
    attempts,
    ms: Math.max(0, now() - overallStart),
  }
}

/**
 * Host card AI summary service factory. No module-level mutable state.
 */
export function createCardSummaryService(deps = {}) {
  const getLlm = typeof deps.llm === 'function' ? deps.llm : () => deps.llm || null
  const getModelController =
    typeof deps.modelController === 'function' ? deps.modelController : () => deps.modelController || null
  const getSessionController =
    typeof deps.sessionController === 'function' ? deps.sessionController : () => deps.sessionController || null
  const loadSettings =
    typeof deps.readSettings === 'function' ? deps.readSettings : async () => sanitizeSettings(DEFAULT_SETTINGS)
  const resolveWorkspace = typeof deps.resolveWorkspace === 'function' ? deps.resolveWorkspace : () => null
  const resolveSession = typeof deps.resolveSession === 'function' ? deps.resolveSession : null
  const readDiskSummary = typeof deps.readSummary === 'function' ? deps.readSummary : readSummary
  const writeDiskSummary = typeof deps.writeSummary === 'function' ? deps.writeSummary : writeSummary
  const listDiskSummaries = typeof deps.listSummaries === 'function' ? deps.listSummaries : listSummaries
  const deleteDiskSummary = typeof deps.deleteSummary === 'function' ? deps.deleteSummary : deleteSummary
  const onStateChange = typeof deps.onStateChange === 'function' ? deps.onStateChange : () => {}
  const onLog = typeof deps.onLog === 'function' ? deps.onLog : () => {}
  const onUsage = typeof deps.onUsage === 'function' ? deps.onUsage : null
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now()
  const timeoutMs =
    typeof deps.timeoutMs === 'number' && Number.isFinite(deps.timeoutMs) && deps.timeoutMs > 0
      ? Math.floor(deps.timeoutMs)
      : CARD_SUMMARY_TIMEOUT_MS

  // workspaceId -> { status, text, fingerprint, sessionId, seq, answerHash, promptHash, updatedAt }
  const entries = new Map()
  const queue = []
  const queuedIds = new Set()
  let activeJob = null
  let activeSlotKey = null
  let activeSessionId = ''
  let activeAbort = null
  function isProtectedEntry(val, key) {
    return Boolean(
      activeSlotKey === key || (val && (val.status === 'pending' || val.status === 'running')) || queuedIds.has(key),
    )
  }
  function setEntry(key, value) {
    touchMapLru(entries, key, value, MAX_ENTRIES, isProtectedEntry)
  }
  let revisionCounter = 0
  let disposed = false
  let cachedSettingsAi = Object.assign({}, DEFAULT_SETTINGS.ai)
  let cachedCatalog = null
  let catalogLoadedAt = 0

  function bumpRevision() {
    revisionCounter += 1
    try {
      onStateChange(revisionCounter)
    } catch {
      /* Observer errors must not break the summary queue. */
    }
  }

  function safeLog(workspaceId, code, startedAt) {
    try {
      onLog({
        event: 'card-summary',
        workspaceId: String(workspaceId || ''),
        code: String(code || 'unknown'),
        ms: Math.max(0, now() - startedAt),
      })
    } catch {
      /* Logging is best effort. */
    }
  }

  async function refreshSettings() {
    try {
      const loaded = sanitizeSettings(await loadSettings())
      cachedSettingsAi = Object.assign({}, DEFAULT_SETTINGS.ai, loaded.ai)
    } catch {
      /* Keep last known settings. */
    }
    return cachedSettingsAi
  }

  async function refreshCatalog(force = false) {
    const fresh = cachedCatalog && !force && now() - catalogLoadedAt < 60000
    if (fresh) return cachedCatalog
    if (!hasHostModelCatalog({ modelController: getModelController, sessionController: getSessionController })) {
      return cachedCatalog
    }
    try {
      cachedCatalog = await readHostModelCatalog({
        modelController: getModelController,
        sessionController: getSessionController,
      })
      catalogLoadedAt = now()
    } catch {
      /* Catalog fetch failure degrades to configured/default fields. */
    }
    return cachedCatalog
  }

  function currentConfigFingerprint(settingsAi, catalog) {
    const prompt = effectiveSummaryPrompt(settingsAi)
    const spec = resolveSummaryModelSpec(settingsAi, catalog)
    const maxTokens = clampAiSummaryMaxTokens(settingsAi.summaryMaxTokens)
    const promptHash = computePromptHash({
      prompt,
      provider: spec.provider,
      model: spec.model,
      reasoningEffort: spec.reasoningEffort,
      maxTokens,
    })
    return { prompt, spec, maxTokens, promptHash }
  }

  function buildTargetIdentity(workspaceInfo, settingsAi, catalog) {
    const workspaceId = String(workspaceInfo.workspaceId || workspaceInfo.id || '')
    const sessionId = String(workspaceInfo.sessionId || workspaceInfo.latestSessionId || '')
    const seq =
      typeof workspaceInfo.latestAssistantSeq === 'number' && Number.isFinite(workspaceInfo.latestAssistantSeq)
        ? workspaceInfo.latestAssistantSeq
        : null
    const answerHash = computeAnswerHash(workspaceId, workspaceInfo.latestAssistantText || '')
    const config = currentConfigFingerprint(settingsAi, catalog)
    const fingerprint = computeSummaryFingerprint({
      sessionId,
      seq,
      answerHash,
      promptHash: config.promptHash,
    })
    return {
      workspaceId,
      sessionId,
      seq,
      answerHash,
      promptHash: config.promptHash,
      fingerprint,
      config,
    }
  }

  function entryMatches(entry, identity) {
    if (!entry || !identity) return false
    if (entry.sessionId !== identity.sessionId) return false
    if (entry.answerHash !== identity.answerHash) return false
    if (entry.promptHash !== identity.promptHash) return false
    if (identity.seq !== null && entry.seq !== null && entry.seq !== identity.seq) return false
    return true
  }

  /** Preload persisted disk summaries once so restarts render offline instantly. */
  async function start() {
    if (disposed) return
    await refreshSettings()
    await refreshCatalog(false)
    try {
      const diskItems = await listDiskSummaries()
      let loadedAny = false
      for (const item of Array.isArray(diskItems) ? diskItems : []) {
        if (!item || typeof item.workspaceId !== 'string' || !item.workspaceId) continue
        if (typeof item.text !== 'string' || !item.text.trim()) continue
        const key = typeof item.slotKey === 'string' && item.slotKey ? item.slotKey : item.workspaceId
        if (entries.has(key)) continue
        const fingerprint = computeSummaryFingerprint({
          sessionId: item.sessionId || '',
          seq: typeof item.seq === 'number' ? item.seq : null,
          answerHash: item.answerHash || '',
          promptHash: item.promptHash || '',
        })
        setEntry(key, {
          status: 'ready',
          text: item.text.trim(),
          fingerprint,
          sessionId: String(item.sessionId || ''),
          seq: typeof item.seq === 'number' && Number.isFinite(item.seq) ? item.seq : null,
          answerHash: String(item.answerHash || ''),
          promptHash: String(item.promptHash || ''),
          updatedAt: Number(item.updatedAt) || 0,
        })
        loadedAny = true
      }
      if (loadedAny && !disposed) bumpRevision()
    } catch {
      /* Missing or unreadable cache dir starts empty. */
    }
  }

  /**
   * Synchronous read-only view merged into `workspaceCards` payloads.
   * Never performs disk I/O or LLM calls.
   */
  function getCardSummary(workspaceInfo) {
    if (!cachedSettingsAi.summaryEnabled) {
      return { status: 'disabled', text: null, fingerprint: null }
    }
    if (!workspaceInfo || typeof workspaceInfo !== 'object') {
      return { status: 'idle', text: null, fingerprint: null }
    }
    const text = typeof workspaceInfo.latestAssistantText === 'string' ? workspaceInfo.latestAssistantText.trim() : ''
    if (!text) return { status: 'idle', text: null, fingerprint: null }
    const chars =
      typeof workspaceInfo.latestAssistantChars === 'number' && workspaceInfo.latestAssistantChars > 0
        ? workspaceInfo.latestAssistantChars
        : text.length
    if (chars <= CARD_SUMMARY_SHORT_LIMIT) {
      return { status: 'short', text: null, fingerprint: null }
    }
    const identity = buildTargetIdentity(workspaceInfo, cachedSettingsAi, cachedCatalog)
    const entry = entries.get(identity.workspaceId)
    if (entry && entryMatches(entry, identity)) {
      if (entry.status === 'ready') {
        return { status: 'ready', text: entry.text, fingerprint: identity.fingerprint }
      }
      if (entry.status === 'pending' || entry.status === 'failed' || entry.status === 'short') {
        return { status: entry.status, text: null, fingerprint: identity.fingerprint }
      }
    }
    // Also share a matching M9.4 per-session summary if it was already generated.
    if (identity.sessionId) {
      const sessionEntry = entries.get(sessionSlotKey(identity.workspaceId, identity.sessionId))
      if (sessionEntry && entryMatches(sessionEntry, identity) && sessionEntry.status === 'ready') {
        return { status: 'ready', text: sessionEntry.text, fingerprint: identity.fingerprint }
      }
    }
    return { status: 'idle', text: null, fingerprint: identity.fingerprint }
  }

  /**
   * Synchronous read-only view merged into M9.4 `workspacePreview` per-session
   * items. Checks the dedicated session slot first, then shares any matching
   * M9.3 workspace-level summary for the same session reply.
   */
  function getSessionSummary(sessionInfo) {
    if (!cachedSettingsAi.summaryEnabled) {
      return { status: 'disabled', text: null, fingerprint: null }
    }
    if (!sessionInfo || typeof sessionInfo !== 'object') {
      return { status: 'idle', text: null, fingerprint: null }
    }
    const text = typeof sessionInfo.latestAssistantText === 'string' ? sessionInfo.latestAssistantText.trim() : ''
    if (!text) return { status: 'idle', text: null, fingerprint: null }
    const chars =
      typeof sessionInfo.latestAssistantChars === 'number' && sessionInfo.latestAssistantChars > 0
        ? sessionInfo.latestAssistantChars
        : text.length
    if (chars <= CARD_SUMMARY_SHORT_LIMIT) {
      return { status: 'short', text: null, fingerprint: null }
    }
    const identity = buildTargetIdentity(sessionInfo, cachedSettingsAi, cachedCatalog)
    if (!identity.workspaceId || !identity.sessionId) {
      return { status: 'idle', text: null, fingerprint: null }
    }
    const slotKey = sessionSlotKey(identity.workspaceId, identity.sessionId)
    const entry = entries.get(slotKey)
    if (entry && entryMatches(entry, identity)) {
      if (entry.status === 'ready') {
        return { status: 'ready', text: entry.text, fingerprint: identity.fingerprint }
      }
      if (entry.status === 'pending' || entry.status === 'failed' || entry.status === 'short') {
        return { status: entry.status, text: null, fingerprint: identity.fingerprint }
      }
    }
    const workspaceEntry = entries.get(identity.workspaceId)
    if (workspaceEntry && entryMatches(workspaceEntry, identity)) {
      if (workspaceEntry.status === 'ready') {
        return { status: 'ready', text: workspaceEntry.text, fingerprint: identity.fingerprint }
      }
      if (workspaceEntry.status === 'pending') {
        return { status: 'pending', text: null, fingerprint: identity.fingerprint }
      }
    }
    return { status: 'idle', text: null, fingerprint: identity.fingerprint }
  }

  async function loadFullAssistantText(sessionId, fallbackText) {
    const controller = getSessionController()
    if (controller && typeof controller.events === 'function' && sessionId) {
      const abort = new AbortController()
      const timer = setTimeout(() => abort.abort(), 8000)
      if (timer.unref) timer.unref()
      try {
        const page = await controller.events({ address: { kind: 'session', sessionId }, maxMessages: 20 }, abort.signal)
        const records = page && Array.isArray(page.records) ? page.records : []
        const extracted = extractLatestAssistantFullText(records)
        if (extracted.text) return extracted
      } catch {
        /* Fall back to the cached 4000-char prefix if event log fetch fails. */
      } finally {
        clearTimeout(timer)
      }
    }
    return { text: String(fallbackText || '').trim(), seq: null }
  }

  async function callLlmStream(inputText, config, signal, meta) {
    return streamLlmText({
      llm: getLlm(),
      spec: config.spec,
      systemPrompt: config.prompt,
      userText: inputText,
      maxTokens: config.maxTokens,
      purpose: 'card-summary',
      signal,
      onUsage,
      usageMeta: meta || { kind: 'card-summary' },
      now,
    })
  }

  async function executeJob(job) {
    const startedAt = now()
    const { slotKey, workspaceId, identity, fallbackText } = job
    if (disposed) return
    const abort = new AbortController()
    activeAbort = abort
    activeSessionId = String((identity && identity.sessionId) || '')
    const isPurgedAbort = () => disposed || (abort.signal.aborted && abort.signal.reason === 'purged')
    const timer = setTimeout(() => abort.abort('timeout'), timeoutMs)
    if (timer.unref) timer.unref()

    try {
      const extracted = await loadFullAssistantText(identity.sessionId, fallbackText)
      if (isPurgedAbort()) return
      const prepared = prepareSummaryInput(extracted.text || fallbackText)
      if (prepared.kind === 'short' || prepared.kind === 'empty') {
        if (isPurgedAbort()) return
        setEntry(slotKey, {
          status: prepared.kind === 'short' ? 'short' : 'idle',
          text: null,
          fingerprint: identity.fingerprint,
          sessionId: identity.sessionId,
          seq: identity.seq,
          answerHash: identity.answerHash,
          promptHash: identity.promptHash,
          updatedAt: now(),
        })
        safeLog(workspaceId, prepared.kind, startedAt)
        bumpRevision()
        return
      }

      const result = await callLlmStream(prepared.text, identity.config, abort.signal, {
        kind: 'card-summary',
        workspaceId: String(workspaceId || ''),
        sessionId: String(identity.sessionId || ''),
        seq: identity.seq != null ? Number(identity.seq) : null,
      })
      if (isPurgedAbort()) return
      if (!result.ok) {
        setEntry(slotKey, {
          status: 'failed',
          text: null,
          fingerprint: identity.fingerprint,
          sessionId: identity.sessionId,
          seq: identity.seq,
          answerHash: identity.answerHash,
          promptHash: identity.promptHash,
          updatedAt: now(),
        })
        safeLog(workspaceId, result.code, startedAt)
        bumpRevision()
        return
      }

      const record = {
        ...(slotKey !== workspaceId ? { slotKey } : {}),
        workspaceId,
        sessionId: identity.sessionId,
        seq: identity.seq,
        answerHash: identity.answerHash,
        promptHash: identity.promptHash,
        text: result.text,
        updatedAt: now(),
      }
      if (isPurgedAbort()) return
      setEntry(slotKey, {
        status: 'ready',
        text: result.text,
        fingerprint: identity.fingerprint,
        sessionId: identity.sessionId,
        seq: identity.seq,
        answerHash: identity.answerHash,
        promptHash: identity.promptHash,
        updatedAt: record.updatedAt,
      })
      await writeDiskSummary(slotKey, record).catch(() => {})
      if (isPurgedAbort()) {
        entries.delete(slotKey)
        await Promise.resolve(deleteDiskSummary(slotKey)).catch(() => {})
        return
      }
      safeLog(workspaceId, 'ok', startedAt)
      bumpRevision()
    } finally {
      clearTimeout(timer)
      if (activeAbort === abort) {
        activeAbort = null
        activeSessionId = ''
      }
      if (activeAbort === abort) activeAbort = null
    }
  }

  function drainQueue() {
    if (disposed || activeJob || queue.length === 0) return
    const next = queue.shift()
    queuedIds.delete(next.slotKey)
    activeSlotKey = next.slotKey
    activeJob = executeJob(next)
      .catch(() => {})
      .finally(() => {
        activeJob = null
        activeSlotKey = null
        if (!disposed) drainQueue()
      })
  }

  /**
   * Enqueue one workspace (or one specific session in M9.4 preview) for
   * summarization (`auto` from visible viewport or `manual` from user clicking
   * the badge).
   */
  async function requestSummary({ workspaceId, sessionId, mode = 'auto' } = {}) {
    if (disposed) return { status: 'disabled' }
    const id = String(workspaceId || '').trim()
    if (!id) throw new Error('缺少 workspaceId')
    const sid = typeof sessionId === 'string' ? sessionId.trim() : ''
    const slotKey = sid ? sessionSlotKey(id, sid) : id
    const triggerMode = mode === 'manual' ? 'manual' : 'auto'

    const settingsAi = await refreshSettings()
    if (!settingsAi.summaryEnabled) {
      return { status: 'disabled', summary: { status: 'disabled', text: null, fingerprint: null } }
    }
    const catalog = await refreshCatalog(false)

    let resolved = null
    if (sid && resolveSession) {
      resolved = await resolveSession(id, sid)
    } else {
      const wsResolved = await resolveWorkspace(id)
      if (!sid) resolved = wsResolved
      else if (wsResolved && String(wsResolved.latestSessionId || wsResolved.sessionId || '') === sid) {
        resolved = wsResolved
      }
    }
    if (!resolved || typeof resolved !== 'object') {
      return { status: 'idle', summary: { status: 'idle', text: null, fingerprint: null } }
    }
    if (resolved.busy === true) {
      return { status: 'idle', summary: { status: 'idle', text: null, fingerprint: null } }
    }
    const text = typeof resolved.latestAssistantText === 'string' ? resolved.latestAssistantText.trim() : ''
    if (!text) {
      return { status: 'idle', summary: { status: 'idle', text: null, fingerprint: null } }
    }
    const chars =
      typeof resolved.latestAssistantChars === 'number' && resolved.latestAssistantChars > 0
        ? resolved.latestAssistantChars
        : text.length
    if (chars <= CARD_SUMMARY_SHORT_LIMIT) {
      return { status: 'short', summary: { status: 'short', text: null, fingerprint: null } }
    }

    const identity = buildTargetIdentity(resolved, settingsAi, catalog)
    let existing = entries.get(slotKey) || null

    // Lazy disk check if not yet hydrated in memory.
    if (!existing) {
      const disk = await readDiskSummary(slotKey)
      if (disk && typeof disk.text === 'string' && disk.text.trim()) {
        existing = {
          status: 'ready',
          text: disk.text.trim(),
          fingerprint: computeSummaryFingerprint({
            sessionId: disk.sessionId || '',
            seq: typeof disk.seq === 'number' ? disk.seq : null,
            answerHash: disk.answerHash || '',
            promptHash: disk.promptHash || '',
          }),
          sessionId: String(disk.sessionId || ''),
          seq: typeof disk.seq === 'number' && Number.isFinite(disk.seq) ? disk.seq : null,
          answerHash: String(disk.answerHash || ''),
          promptHash: String(disk.promptHash || ''),
          updatedAt: Number(disk.updatedAt) || 0,
        }
        setEntry(slotKey, existing)
      }
    }

    // Reuse an already-ready cross-slot summary (workspace <-> session) when
    // the exact session reply & prompt fingerprint match.
    if (!existing || !entryMatches(existing, identity)) {
      const peerKey = sid ? id : identity.sessionId ? sessionSlotKey(id, identity.sessionId) : ''
      const peer = peerKey ? entries.get(peerKey) : null
      if (peer && entryMatches(peer, identity) && peer.status === 'ready') {
        setEntry(slotKey, Object.assign({}, peer))
        existing = entries.get(slotKey)
      }
    }

    // Re-check live in-memory state after awaiting disk I/O so concurrent callers do not duplicate jobs.
    const latestExisting = entries.get(slotKey) || existing
    if (latestExisting && entryMatches(latestExisting, identity)) {
      if (latestExisting.status === 'ready' && (triggerMode === 'auto' || sid)) {
        return {
          status: 'ready',
          summary: { status: 'ready', text: latestExisting.text, fingerprint: identity.fingerprint },
        }
      }
      if (latestExisting.status === 'pending') {
        return {
          status: 'pending',
          summary: { status: 'pending', text: null, fingerprint: identity.fingerprint },
        }
      }
      if (latestExisting.status === 'failed' && triggerMode === 'auto') {
        // Never auto-retry failed summaries; wait for explicit manual click.
        return {
          status: 'failed',
          summary: { status: 'failed', text: null, fingerprint: identity.fingerprint },
        }
      }
    }

    // Deduplicate queued jobs for the same slot by updating in place.
    setEntry(slotKey, {
      status: 'pending',
      text: null,
      fingerprint: identity.fingerprint,
      sessionId: identity.sessionId,
      seq: identity.seq,
      answerHash: identity.answerHash,
      promptHash: identity.promptHash,
      updatedAt: now(),
    })
    bumpRevision()

    const job = { slotKey, workspaceId: id, identity, fallbackText: text }
    if (queuedIds.has(slotKey)) {
      const index = queue.findIndex((item) => item.slotKey === slotKey)
      if (index >= 0) queue[index] = job
    } else {
      queuedIds.add(slotKey)
      queue.push(job)
    }
    drainQueue()

    return {
      status: 'queued',
      summary: { status: 'pending', text: null, fingerprint: identity.fingerprint },
    }
  }

  /** Update cached settings snapshot immediately after `saveSettings`. */
  function syncSettings(nextSettings) {
    const clean = sanitizeSettings(nextSettings)
    cachedSettingsAi = Object.assign({}, DEFAULT_SETTINGS.ai, clean.ai)
    bumpRevision()
  }

  /** Evict cached card/session summaries (memory + disk, including LRU-evicted disk files) for permanently purged sessions. */
  async function purgeSessions(sessionIds) {
    const idSet = new Set(
      (Array.isArray(sessionIds) ? sessionIds : sessionIds ? [sessionIds] : [])
        .map((id) => String(id || '').trim())
        .filter(Boolean),
    )
    if (idSet.size === 0) return { purgedCount: 0 }
    const keysToDelete = new Set()
    for (const [slotKey, entry] of entries.entries()) {
      const entrySid = entry && entry.sessionId ? String(entry.sessionId).trim() : ''
      const slotSid =
        typeof slotKey === 'string' && slotKey.startsWith('session|') ? slotKey.slice(slotKey.lastIndexOf('|') + 1) : ''
      if ((entrySid && idSet.has(entrySid)) || (slotSid && idSet.has(slotSid))) {
        keysToDelete.add(slotKey)
      }
    }
    // Also scan queued jobs and disk-only files (e.g. evicted by in-memory LRU).
    for (const job of queue) {
      const jSid = job && job.identity && job.identity.sessionId ? String(job.identity.sessionId).trim() : ''
      if (jSid && idSet.has(jSid) && job.slotKey) keysToDelete.add(job.slotKey)
    }
    try {
      const diskItems = await listDiskSummaries()
      for (const item of Array.isArray(diskItems) ? diskItems : []) {
        if (!item || typeof item !== 'object') continue
        const diskSid = item.sessionId ? String(item.sessionId).trim() : ''
        const slotKey =
          typeof item.slotKey === 'string' && item.slotKey
            ? item.slotKey
            : typeof item.workspaceId === 'string' && item.workspaceId
              ? item.workspaceId
              : ''
        const slotSid = slotKey && slotKey.startsWith('session|') ? slotKey.slice(slotKey.lastIndexOf('|') + 1) : ''
        if (slotKey && ((diskSid && idSet.has(diskSid)) || (slotSid && idSet.has(slotSid)))) {
          keysToDelete.add(slotKey)
        }
      }
    } catch {
      /* best effort disk scan */
    }
    for (const key of keysToDelete) {
      entries.delete(key)
      queuedIds.delete(key)
    }
    if (
      activeAbort &&
      ((activeSlotKey && keysToDelete.has(activeSlotKey)) || (activeSessionId && idSet.has(activeSessionId)))
    ) {
      try {
        activeAbort.abort('purged')
      } catch {
        /* ignore */
      }
    }
    if (keysToDelete.size > 0) {
      for (let i = queue.length - 1; i >= 0; i -= 1) {
        if (queue[i] && keysToDelete.has(queue[i].slotKey)) queue.splice(i, 1)
      }
      await Promise.all(Array.from(keysToDelete).map((key) => Promise.resolve(deleteDiskSummary(key)).catch(() => {})))
      bumpRevision()
    }
    return { purgedCount: keysToDelete.size }
  }

  /** Wait until the serial queue drains (used by tests). */
  async function idle() {
    while (activeJob || queue.length > 0) {
      if (activeJob) await activeJob
      else await new Promise((resolve) => setTimeout(resolve, 0))
    }
  }

  function clear() {
    queue.length = 0
    queuedIds.clear()
    entries.clear()
    activeSlotKey = null
    activeSessionId = null
    if (activeAbort) {
      try {
        activeAbort.abort('cancelled')
      } catch {
        /* Best effort. */
      }
      activeAbort = null
    }
    bumpRevision()
  }

  function dispose() {
    disposed = true
    clear()
  }

  return {
    start,
    getCardSummary,
    getSessionSummary,
    requestSummary,
    syncSettings,
    purgeSessions,
    clear,
    revision: () => revisionCounter,
    idle,
    dispose,
  }
}

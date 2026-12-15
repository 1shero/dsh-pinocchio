/**
 * Pure workspace-metrics aggregation (M9.3 backend).
 *
 * This module owns only the statistical definitions. It never touches the
 * filesystem, the Host context or the browser: the Host service builds
 * "session rows" from the real `sessionController` APIs and passes them here.
 * Keeping the rules pure is what makes the archive scope, the completed-only
 * rules and the null-not-zero contract directly testable.
 *
 * Data-source contract (verified against the installed DSH sources):
 *
 * - `tokenUsage` (APIs: `sessionController.list` projections): completed
 *   provider usage totals `{ uncachedInputTokens, outputTokens,
 *   cacheReadTokens, cacheWriteTokens }`. No character estimation is ever
 *   performed here.
 * - `sessionStats` (API: `sessionController.projections`); excluded from list
 *   summaries, so the Host service reads it per session. `turns` counts distinct
 *   turns with at least one closed step; `llmMs` is the summed model wall time
 *   from `step/start` to the assembled `assistant/message`. Both therefore
 *   ignore an in-flight assistant message by construction.
 * - `sessionListMetadata` (list projection): `lastPromptAt` is the exact time
 *   of the newest user message; `updatedAt` from the API is
 *   `max(createdAt, lastPromptAt)`.
 * - `subagentCatalog` (list projection): direct children recorded by the
 *   parent. Child sessions also carry `parentSessionId` / `origin:'subagent'`;
 *   this module counts the union so external children are not lost and local
 *   children are not double-counted.
 * - Archived scope comes from `workspaceController.follow`'s
 *   `archivedSessionIds`, mirrored by the Host half.
 *
 * `sessionStats` / `turnOutline` are summary-excluded, so the Host service
 * supplies them from `sessionController.projections`; when that API is
 * unavailable the aggregate stays `null` instead of guessing.
 *
 * Known limitation (M9.3): forked Sessions share inherited history and there is
 * no dedupe key yet, so the same completed turn/usage can be counted once per
 * fork.
 */

import { normalizeSessionOrigin } from './host-compat.js'

/** Default number of files returned for a card. */
export const DEFAULT_CARD_FILE_LIMIT = 2
/** Upper bound accepted from a card request. */
export const MAX_CARD_FILE_LIMIT = 8
/** Upper bound accepted from a workspace preview request (matches workspace-file-index keep cap). */
export const MAX_PREVIEW_FILE_LIMIT = 32
/** Longest one-line instruction/assistant preview returned to the client. */
export const MAX_PREVIEW_CHARS = 240
/** User instructions keep enough text for the card tooltip. */
export const MAX_USER_PREVIEW_CHARS = 8000
/** Assistant lines stay short because the card shows one line. */
export const MAX_ASSISTANT_PREVIEW_CHARS = 500
/**
 * Opening text (not one-line folded) of the latest completed assistant reply.
 * The card's completed state shows the beginning of the reply, so the
 * line breaks matter; the value is still capped and never contains a stream.
 */
export const MAX_ASSISTANT_TEXT_CHARS = 4000
/** Source cap while joining a message's text blocks before truncation. */
const MAX_ASSISTANT_TEXT_SOURCE_CHARS = 4000
function asFiniteNumber(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}

function asNonNegativeNumber(value) {
  const number = asFiniteNumber(value)
  return number !== null && number >= 0 ? number : null
}

function asText(value) {
  return typeof value === 'string' ? value : ''
}

function firstNumber(...values) {
  for (const value of values) {
    const number = asNonNegativeNumber(value)
    if (number !== null) return number
  }
  return null
}

/**
 * Normalize a workspace/session path so `D:\A`, `d:/a/` and `D:/a` collapse to
 * one key. This is deliberately a display-independent key, not a path used for
 * filesystem access.
 * @param {unknown} value - raw path.
 * @returns {string} normalized lower-case path key.
 */
export function normalizePathKey(value) {
  let key = String(value == null ? '' : value)
    .trim()
    .replace(/\\/g, '/')
  if (!key) return ''
  key = key.replace(/\/+/g, '/')
  while (key.length > 1 && key.endsWith('/')) key = key.slice(0, -1)
  return key.toLowerCase()
}

/**
 * Parse a millisecond timestamp or an ISO string. Invalid values become `null`
 * so a caller never formats `NaN`.
 * @param {unknown} value - timestamp input.
 * @returns {number|null} milliseconds since epoch.
 */
export function toTimestamp(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

/**
 * Collapse whitespace and truncate to one display line.
 * @param {unknown} value - source text.
 * @param {number} [limit] - maximum characters including the ellipsis.
 * @returns {string} single-line preview, or `''`.
 */
export function oneLine(value, limit = MAX_PREVIEW_CHARS) {
  const text = String(value == null ? '' : value)
    .replace(/\s+/g, ' ')
    .trim()
  if (!text) return ''
  const max = Math.max(1, Math.floor(asFiniteNumber(limit) || MAX_PREVIEW_CHARS))
  if (text.length <= max) return text
  return text.slice(0, Math.max(1, max - 1)).trimEnd() + '…'
}

/**
 * Join text content blocks from a DSH message, skipping non-text blocks
 * (reasoning, tool calls, images, files).
 * @param {unknown} blocks - message content array.
 * @param {number} [limit] - source cap before the final one-line fold.
 * @returns {string} joined text.
 */
export function textFromBlocks(blocks, limit = 4000) {
  if (!Array.isArray(blocks)) return ''
  const max = Math.max(1, Math.floor(asFiniteNumber(limit) || 4000))
  let text = ''
  for (const block of blocks) {
    if (!block || block.type !== 'text' || typeof block.text !== 'string') continue
    if (text.length >= max) break
    const chunk = block.text.slice(0, max)
    text = text === '' ? chunk : `${text} ${chunk}`
  }
  return text
}

/**
 * Join text blocks while keeping the author's line breaks. Used only for the
 * completed-reply opening text; the one-line preview still uses
 * `textFromBlocks`.
 * @param {unknown} blocks - message content array.
 * @param {number} [limit] - source cap before the final truncation.
 * @returns {string} joined text.
 */
function rawTextFromBlocks(blocks, limit = MAX_ASSISTANT_TEXT_SOURCE_CHARS) {
  if (!Array.isArray(blocks)) return ''
  const max = Math.max(1, Math.floor(asFiniteNumber(limit) || MAX_ASSISTANT_TEXT_SOURCE_CHARS))
  let text = ''
  for (const block of blocks) {
    if (!block || block.type !== 'text' || typeof block.text !== 'string') continue
    if (text.length >= max) break
    const chunk = block.text.slice(0, Math.max(0, max - text.length))
    if (!chunk) continue
    text = text === '' ? chunk : `${text}\n${chunk}`
  }
  return text
}

/**
 * Take the opening of a text body, keeping newlines. A reply longer than
 * `limit` is cut and marked with an ellipsis; the value never grows past the
 * limit.
 * @param {unknown} value - source text.
 * @param {number} [limit] - maximum characters including the ellipsis.
 * @returns {string} opening text, or `''`.
 */
export function startText(value, limit = MAX_ASSISTANT_TEXT_CHARS) {
  const text = String(value == null ? '' : value)
    .replace(/\r\n?/g, '\n')
    .trim()
  if (!text) return ''
  const max = Math.max(1, Math.floor(asFiniteNumber(limit) || MAX_ASSISTANT_TEXT_CHARS))
  if (text.length <= max) return text
  return text.slice(0, Math.max(1, max - 1)).trimEnd() + '…'
}

/**
 * Extract provider token totals from a `tokenUsage` projection value.
 * Accepts the real projection shape (`uncachedInputTokens`, ...), the raw
 * `TokenUsage` spelling (`inputTokens`, ...), and a total-only payload.
 * @param {unknown} values - projection values object or the usage value itself.
 * @returns {{input:number, output:number, cacheRead:number, cacheWrite:number, total:number}|null}
 */
export function readTokenUsage(values) {
  const raw = values && typeof values === 'object' ? values : null
  if (!raw) return null
  // A projection values object carries the usage under `tokenUsage`; accept a
  // direct usage value as well so tests and future carriers share one reader.
  const source = raw.tokenUsage && typeof raw.tokenUsage === 'object' ? raw.tokenUsage : raw
  const input = firstNumber(source.uncachedInputTokens, source.inputTokens, source.input)
  const output = firstNumber(source.outputTokens, source.output)
  const cacheRead = firstNumber(source.cacheReadTokens, source.cacheRead)
  const cacheWrite = firstNumber(source.cacheWriteTokens, source.cacheWrite)
  const totalOnly = firstNumber(source.totalTokens, source.total)
  const hasBuckets = input !== null || output !== null || cacheRead !== null || cacheWrite !== null
  if (!hasBuckets && totalOnly === null) return null
  const bucketTotal = (input || 0) + (output || 0) + (cacheRead || 0) + (cacheWrite || 0)
  return {
    input: input || 0,
    output: output || 0,
    cacheRead: cacheRead || 0,
    cacheWrite: cacheWrite || 0,
    // The projection's wire value is the sum of its four buckets; prefer that
    // exact composition when any bucket is present.
    total: hasBuckets ? bucketTotal : totalOnly,
  }
}

/**
 * Extract the completed-turn figures from a `sessionStats` projection value.
 * @param {unknown} values - projection values object.
 * @returns {{turns:number, llmMs:number, steps:number}|null}
 */
export function readSessionStats(values) {
  const raw = values && typeof values === 'object' ? values : null
  const stats = raw && raw.sessionStats && typeof raw.sessionStats === 'object' ? raw.sessionStats : null
  if (!stats) return null
  const turns = asNonNegativeNumber(stats.turns)
  const llmMs = asNonNegativeNumber(stats.llmMs)
  if (turns === null || llmMs === null) return null
  return {
    turns,
    llmMs,
    steps: asNonNegativeNumber(stats.steps) || 0,
  }
}

/**
 * Extract the whole-log turn outline. Only `prompt` / `response` previews and
 * the turn/start seq are retained; no message bodies cross this boundary.
 * @param {unknown} values - projection values object.
 * @returns {Array<{turn:number, seq:number, prompt:string, response:string}>|null}
 */
export function readTurnOutline(values) {
  const raw = values && typeof values === 'object' ? values : null
  const entries = raw && Array.isArray(raw.turnOutline) ? raw.turnOutline : null
  if (!entries) return null
  const outline = []
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue
    const seq = asNonNegativeNumber(entry.seq)
    if (seq === null) continue
    outline.push({
      turn: asNonNegativeNumber(entry.turn) || 0,
      seq,
      prompt: asText(entry.prompt),
      response: asText(entry.response),
    })
  }
  return outline
}

/**
 * Extract direct-child identities and parent-assigned display names from the
 * parent's `subagentCatalog`.
 * @param {unknown} values - projection values object.
 * @returns {Array<{id:string, createdAt:number, label:string|null, name:string|null}>}
 */
export function readSubagentCatalog(values) {
  const raw = values && typeof values === 'object' ? values : null
  const rawCatalog = raw ? raw.subagentCatalog : null
  const entries = Array.isArray(rawCatalog)
    ? rawCatalog
    : rawCatalog && typeof rawCatalog === 'object' && Array.isArray(rawCatalog.entries)
      ? rawCatalog.entries
      : null
  if (!entries) return []
  const catalog = []
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue
    const id =
      typeof entry.id === 'string' && entry.id
        ? entry.id
        : typeof entry.childId === 'string' && entry.childId
          ? entry.childId
          : typeof entry.childSessionId === 'string' && entry.childSessionId
            ? entry.childSessionId
            : ''
    if (!id) continue
    const rawLabel =
      typeof entry.label === 'string'
        ? entry.label.trim()
        : typeof entry.description === 'string'
          ? entry.description.trim()
          : ''
    const rawName = typeof entry.name === 'string' ? entry.name.trim() : ''
    catalog.push({
      id,
      createdAt: asNonNegativeNumber(entry.createdAt ?? entry.childCreatedAt) || 0,
      label: rawLabel || null,
      name: rawName || null,
    })
  }
  return catalog
}

/**
 * Read `sessionListMetadata` (newest user prompt time, blank flag).
 * @param {unknown} values - projection values object.
 * @returns {{blank:boolean, lastPromptAt:number|null}|null}
 */
export function readSessionListMetadata(values) {
  const raw = values && typeof values === 'object' ? values : null
  const metadata =
    raw && raw.sessionListMetadata && typeof raw.sessionListMetadata === 'object' ? raw.sessionListMetadata : null
  if (!metadata) return null
  return {
    blank: metadata.blank === true,
    lastPromptAt: asNonNegativeNumber(metadata.lastPromptAt),
  }
}

/**
 * Resolve a session title from the projection aliases the Host list route
 * already accepts.
 * @param {unknown} values - projection values object.
 * @returns {string|null}
 */
export function readProjectionTitle(values) {
  const raw = values && typeof values === 'object' ? values : null
  if (!raw) return null
  for (const key of ['title', 'sessionTitle', 'session/title']) {
    const candidate = raw[key]
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim()
    if (candidate && typeof candidate === 'object' && typeof candidate.title === 'string' && candidate.title.trim()) {
      return candidate.title.trim()
    }
  }
  return null
}

/**
 * Convert one `SessionSummary` from `sessionController.list` into the small row
 * the aggregation reads. Nothing is invented: absent projections stay `null`.
 * @param {object} item - SessionSummary.
 * @returns {object|null}
 */
export function normalizeSessionSummary(item) {
  if (!item || typeof item !== 'object' || typeof item.sessionId !== 'string' || !item.sessionId) return null
  const projections = item.projections && typeof item.projections === 'object' ? item.projections : null
  const values = projections && projections.values && typeof projections.values === 'object' ? projections.values : null
  const metadata = readSessionListMetadata(values)
  const parentSessionId = typeof item.parentSessionId === 'string' && item.parentSessionId ? item.parentSessionId : null
  return {
    sessionId: item.sessionId,
    cwd: typeof item.cwd === 'string' && item.cwd ? item.cwd : null,
    title: readProjectionTitle(values),
    running: item.running === true,
    blank: item.blank === true || Boolean(metadata && metadata.blank),
    updatedAt: asNonNegativeNumber(item.updatedAt) || 0,
    agentAvailable: item.agentAvailable === true,
    parentSessionId,
    origin: normalizeSessionOrigin(item.origin),
    asOfSeq: asNonNegativeNumber(projections && projections.asOfSeq),
    lastPromptAt: metadata ? metadata.lastPromptAt : null,
    tokenUsage: readTokenUsage(values),
    catalog: readSubagentCatalog(values),
    stats: null,
    outline: null,
    firstUserAt: null,
    latestUserText: null,
    latestAssistantLine: null,
    latestAssistantText: null,
    latestAssistantAt: null,
    lastError: false,
    state: null,
    stateAt: 0,
    detailAsOfSeq: null,
  }
}

/**
 * Apply projection values read from `sessionController.projections` to a row.
 * Only the completed-data projections are consumed; `asOfSeq` is the caller's
 * freshness marker.
 * @param {object} row - session row.
 * @param {unknown} values - projection values.
 * @param {number|null} [asOfSeq] - projection watermark.
 * @returns {object} the same row.
 */
export function applyProjections(row, values, asOfSeq = null) {
  if (!row || typeof row !== 'object') return row
  const tokenUsage = readTokenUsage(values)
  if (tokenUsage) row.tokenUsage = tokenUsage
  const stats = readSessionStats(values)
  if (stats) row.stats = stats
  const outline = readTurnOutline(values)
  // Only the latest turn preview is needed by the summary/card fallback; do
  // not retain a whole-session turn array for every cached Session.
  if (outline) row.outline = outline.length > 0 ? [outline[outline.length - 1]] : []
  if (
    values &&
    typeof values === 'object' &&
    values.subagentCatalog &&
    (Array.isArray(values.subagentCatalog) ||
      (typeof values.subagentCatalog === 'object' && Array.isArray(values.subagentCatalog.entries)))
  ) {
    row.catalog = readSubagentCatalog(values)
  }
  const metadata = readSessionListMetadata(values)
  if (metadata && metadata.lastPromptAt !== null) row.lastPromptAt = metadata.lastPromptAt
  if (!row.title) row.title = readProjectionTitle(values)
  const seq = asNonNegativeNumber(asOfSeq)
  if (seq !== null) row.detailAsOfSeq = Math.max(row.detailAsOfSeq || 0, seq)
  return row
}

function eventOf(record) {
  if (!record || typeof record !== 'object') return null
  if (record.type === 'event' && record.event && typeof record.event === 'object') return record.event
  if (typeof record.type === 'string' && typeof record.seq === 'number') return record
  return null
}

function userMessageText(event) {
  if (!event || event.type !== 'user/message') return null
  const data = event.data && typeof event.data === 'object' ? event.data : null
  if (!data) return null
  const sourceKind = data.source && typeof data.source === 'object' ? data.source.kind : null
  // Seeded system prompts / model echoes are not user instructions.
  if (sourceKind && sourceKind !== 'user') return null
  // Keep the user's own paragraphs: the card has several lines and the
  // one-line fold used to add an ellipsis in the middle of longer instructions.
  return textFromBlocks(data.content, MAX_USER_PREVIEW_CHARS).trim()
}

function fullTextLengthFromBlocks(blocks) {
  if (!Array.isArray(blocks)) return 0
  let total = 0
  let count = 0
  for (const block of blocks) {
    if (!block || block.type !== 'text' || typeof block.text !== 'string') continue
    const trimmed = block.text.replace(/\r\n?/g, '\n')
    if (!trimmed) continue
    total += trimmed.length
    count += 1
  }
  return count > 1 ? total + (count - 1) : total
}

function assistantMessagePreview(event) {
  if (!event || event.type !== 'assistant/message') return null
  const data = event.data && typeof event.data === 'object' ? event.data : null
  if (!data) return null
  const message = data.message && typeof data.message === 'object' ? data.message : null
  const content = message ? message.content : data.content
  const body = rawTextFromBlocks(content)
  const chars = fullTextLengthFromBlocks(content)
  return {
    line: oneLine(body, MAX_ASSISTANT_PREVIEW_CHARS),
    text: startText(body, MAX_ASSISTANT_TEXT_CHARS),
    chars,
  }
}

/**
 * Fold one bounded event page into first/last user and assistant facts.
 * `assistant/message` is only logged once its model call has assembled, so an
 * in-flight stream can never contribute here.
 * @param {unknown} records - `sessionController.events().records`.
 * @returns {{firstUserAt:number|null, lastUserAt:number|null,
 *   latestUserText:string|null, latestAssistantLine:string|null,
 *   latestAssistantText:string|null,
 *   latestAssistantAt:number|null, latestAssistantSeq:number|null,
 *   latestAssistantChars:number|null, userMessageCount:number}}
 */
export function summarizeEvents(records) {
  const result = {
    firstUserAt: null,
    lastUserAt: null,
    latestUserText: null,
    latestAssistantLine: null,
    latestAssistantText: null,
    latestAssistantAt: null,
    latestAssistantSeq: null,
    latestAssistantChars: null,
    userMessageCount: 0,
  }
  if (!Array.isArray(records)) return result
  for (const record of records) {
    const event = eventOf(record)
    if (!event) continue
    const time = asNonNegativeNumber(event.time)
    if (time === null) continue
    const userText = userMessageText(event)
    if (userText !== null) {
      result.userMessageCount += 1
      if (result.firstUserAt === null) result.firstUserAt = time
      result.lastUserAt = time
      result.latestUserText = userText
      continue
    }
    const assistant = assistantMessagePreview(event)
    if (assistant !== null) {
      result.latestAssistantAt = time
      if (assistant.text) {
        result.latestAssistantLine = assistant.line
        result.latestAssistantText = assistant.text
        const rawSeq = event.seq !== undefined && event.seq !== null ? event.seq : record && record.seq
        result.latestAssistantSeq = asNonNegativeNumber(rawSeq)
        result.latestAssistantChars = assistant.chars
      }
    }
  }
  return result
}

/**
 * Detect whether the tail of an event page ended in an error state (e.g. a
 * failed turn/session error or an unhandled final tool error without a
 * subsequent non-error assistant completion).
 */
export function detectLastEventError(records) {
  if (!Array.isArray(records) || records.length === 0) return false
  let errored = false
  for (const record of records) {
    const event = eventOf(record)
    if (!event) continue
    if (event.type === 'turn/start' || event.type === 'user/message') {
      errored = false
      continue
    }
    if (event.type === 'turn/error' || event.type === 'error' || event.type === 'session/error') {
      errored = true
      continue
    }
    if (event.type === 'tool/result') {
      const data = event.data && typeof event.data === 'object' ? event.data : {}
      const message = data.message && typeof data.message === 'object' ? data.message : {}
      errored = message.isError === true || Boolean(data.error)
      continue
    }
    if (event.type === 'assistant/message') {
      const data = event.data && typeof event.data === 'object' ? event.data : {}
      const message = data.message && typeof data.message === 'object' ? data.message : {}
      const text = rawTextFromBlocks(message.content || data.content).trim()
      if (text) errored = false
    }
  }
  return errored
}

/**
 * Merge one event page into a row.
 * @param {object} row - session row.
 * @param {unknown} records - event records.
 * @param {{mode?: 'start'|'end'|'both'}} [options] - which edges this page
 *   represents. A page that covers the whole log can use `both`.
 * @returns {object} the same row.
 */
export function applyEventPage(row, records, options = {}) {
  if (!row || typeof row !== 'object') return row
  const mode = options.mode === 'start' || options.mode === 'end' ? options.mode : 'both'
  const summary = summarizeEvents(records)
  if (summary.userMessageCount > 0) {
    if ((mode === 'start' || mode === 'both') && summary.firstUserAt !== null) {
      row.firstUserAt = row.firstUserAt === null ? summary.firstUserAt : Math.min(row.firstUserAt, summary.firstUserAt)
    }
    if (mode === 'end' || mode === 'both') {
      if (summary.lastUserAt !== null) row.lastUserAt = summary.lastUserAt
      if (summary.latestUserText !== null) row.latestUserText = summary.latestUserText
    }
  }
  if ((mode === 'end' || mode === 'both') && summary.latestAssistantLine !== null) {
    row.latestAssistantLine = summary.latestAssistantLine
    row.latestAssistantText = summary.latestAssistantText
    row.latestAssistantAt = summary.latestAssistantAt
    row.latestAssistantSeq = summary.latestAssistantSeq
    row.latestAssistantChars = summary.latestAssistantChars
  }
  if (mode === 'end' || mode === 'both') {
    row.lastError = detectLastEventError(records)
  }
  return row
}

/**
 * Apply one passive `sessionController.state` snapshot. `pendingInput` covers
 * approvals/questions/other interaction; a non-empty queue is also work waiting
 * on the user.
 * @param {object} row - session row.
 * @param {unknown} state - SessionState or null.
 * @param {number} [at] - observation time.
 * @returns {object} the same row.
 */
export function applySessionState(row, state, at = 0) {
  if (!row || typeof row !== 'object') return row
  if (!state || typeof state !== 'object') {
    row.state = null
    row.stateAt = at
    return row
  }
  const pendingInput = Array.isArray(state.pendingInput) ? state.pendingInput : []
  const queue = Array.isArray(state.queue) ? state.queue : []
  row.state = {
    pending: pendingInput.length > 0 || queue.length > 0,
    pendingInput: pendingInput.map((kind) => String(kind)),
    queueLength: queue.length,
    running: state.running === true,
    active: state.active === true,
  }
  row.stateAt = at
  return row
}

/**
 * Whether a row is a native DSH side conversation (`origin: 'side'`, introduced in 0.3.0).
 * @param {object} row - session row.
 * @returns {boolean}
 */
export function isSideConversationSession(row) {
  return Boolean(row && row.origin === 'side')
}

/**
 * Whether a row is a subagent session.
 * @param {object} row - session row.
 * @returns {boolean}
 */
export function isSubagentSession(row) {
  // An explicit native `origin:'subagent'` always wins. Native `side` and
  // `rewind` sessions (DSH 0.3.0+) also carry `parentSessionId`, but they are
  // never subagents. A forked workspace member may also carry `parentSessionId`.
  if (row && row.origin === 'subagent') return true
  if (row && (row.origin === 'side' || row.origin === 'rewind')) return false
  if (row && row.workspaceMember === true) return false
  return Boolean(row && row.parentSessionId)
}

function archivedSet(value) {
  if (value instanceof Set) return value
  const set = new Set()
  for (const id of Array.isArray(value) ? value : []) {
    if (typeof id === 'string' && id) set.add(id)
  }
  return set
}

function idSet(value) {
  if (value instanceof Set) return value
  const set = new Set()
  if (value && typeof value[Symbol.iterator] === 'function' && typeof value !== 'string') {
    for (const id of value) {
      if (typeof id === 'string' && id) set.add(id)
    }
  }
  return set
}

/**
 * Expand an initial set of hidden session IDs (e.g. Sidechat or trashed roots)
 * with every transitive descendant session whose `parentSessionId` points into
 * the hidden set (cycle-safe fixed-point walk).
 */
export function expandHiddenWithDescendants(rows, hiddenSessionIds) {
  const hidden = new Set(idSet(hiddenSessionIds))
  if (hidden.size === 0 || !Array.isArray(rows) || rows.length === 0) return hidden
  let grew = true
  for (let pass = 0; grew && pass <= rows.length; pass += 1) {
    grew = false
    for (const row of rows) {
      if (!row || !row.sessionId || hidden.has(row.sessionId)) continue
      const pid = typeof row.parentSessionId === 'string' ? row.parentSessionId : ''
      if (pid && hidden.has(pid)) {
        hidden.add(row.sessionId)
        grew = true
      }
    }
  }
  return hidden
}

/**
 * Split rows into the archive scope. Hidden sessions (e.g. Sidechat / trashed
 * and any subagent descendants they spawned) are always excluded regardless of
 * `includeArchived`. Only an explicitly archived Session is excluded when
 * `includeArchived` is false; a child Session stays visible when its parent is
 * archived because the child itself may still be an unarchived, usable Session.
 * @param {object[]} rows - session rows for one workspace.
 * @param {{archivedSessionIds?: Iterable<string>|string[], hiddenSessionIds?: Iterable<string>|string[], includeArchived?: boolean}} options
 * @returns {{inScope: object[], ordinary: object[], subagents: object[]}}
 */
export function scopeSessionRows(rows, options = {}) {
  const raw = Array.isArray(rows) ? rows.filter(Boolean) : []
  const initialHidden = idSet(options.hiddenSessionIds)
  for (const row of raw) {
    if (isSideConversationSession(row) && row.workspaceMember !== true && row.sessionId) {
      initialHidden.add(row.sessionId)
    }
  }
  const hidden = expandHiddenWithDescendants(raw, initialHidden)
  const all = hidden.size > 0 ? raw.filter((row) => !hidden.has(row.sessionId)) : raw
  const archived = archivedSet(options.archivedSessionIds)
  const includeArchived = options.includeArchived === true
  const ordinary = all.filter((row) => !isSubagentSession(row))
  const subagents = all.filter((row) => isSubagentSession(row))
  if (includeArchived) return { inScope: all, ordinary, subagents }
  const scopedOrdinary = ordinary.filter((row) => !archived.has(row.sessionId))
  const scopedSubagents = subagents.filter((row) => !archived.has(row.sessionId))
  return {
    inScope: scopedOrdinary.concat(scopedSubagents),
    ordinary: scopedOrdinary,
    subagents: scopedSubagents,
  }
}

/**
 * Direct subagents counted for one workspace: the union of catalog children
 * (including external executions with no local Session) and child Sessions, so
 * a local child recorded in both places counts once.
 * @param {object[]} ordinary - in-scope ordinary parents.
 * @param {object[]} subagents - in-scope child Sessions.
 * @returns {number}
 */
export function countSubagents(ordinary, subagents) {
  const ids = new Set()
  for (const child of Array.isArray(subagents) ? subagents : []) {
    if (child && child.sessionId) ids.add(child.sessionId)
    for (const entry of child && Array.isArray(child.catalog) ? child.catalog : []) {
      if (entry && typeof entry.id === 'string' && entry.id) ids.add(entry.id)
    }
  }
  for (const parent of Array.isArray(ordinary) ? ordinary : []) {
    for (const entry of Array.isArray(parent.catalog) ? parent.catalog : []) {
      if (entry && typeof entry.id === 'string' && entry.id) ids.add(entry.id)
    }
  }
  return ids.size
}

function outlinePrompt(row) {
  const outline = row && Array.isArray(row.outline) ? row.outline : null
  if (!outline || outline.length === 0) return null
  return outline[outline.length - 1].prompt || null
}

function outlineResponse(row) {
  const outline = row && Array.isArray(row.outline) ? row.outline : null
  if (!outline || outline.length === 0) return null
  return outline[outline.length - 1].response || null
}

function workspaceTitle(workspace) {
  const title = workspace && typeof workspace.title === 'string' ? workspace.title.trim() : ''
  if (title) return title
  const source = workspace && typeof workspace.path === 'string' ? workspace.path : ''
  const parts = source.replace(/\\/g, '/').split('/').filter(Boolean)
  return parts.length > 0 ? parts[parts.length - 1] : ''
}

function latestCandidate(ordinary, archived) {
  const candidates = ordinary.filter((row) => {
    if (!row || archived.has(row.sessionId)) return false
    return typeof row.lastPromptAt === 'number' && row.lastPromptAt > 0
  })
  candidates.sort((left, right) => {
    if (right.lastPromptAt !== left.lastPromptAt) return right.lastPromptAt - left.lastPromptAt
    const leftTitle = left.title || ''
    const rightTitle = right.title || ''
    if (leftTitle !== rightTitle) return leftTitle.localeCompare(rightTitle, 'zh')
    return left.sessionId.localeCompare(right.sessionId)
  })
  return candidates.length > 0 ? candidates[0] : null
}

/**
 * Exact completed figures of one normalized Session row.
 *
 * A `blank` Session has no user turn, settlement or model duration yet, so all
 * three figures are exact zeroes. A missing `sessionStats` / `tokenUsage`
 * projection stays `null` (the UI renders `—`, never `0`). Both the workspace
 * aggregate and the per-session statistics row call this function so the
 * blank/missing/valued rule exists once.
 * @param {object} row - normalized session row.
 * @returns {{turnCount:number|null, modelDurationMs:number|null, totalTokens:number|null}}
 */
export function sessionCompletedFigures(row) {
  const source = row && typeof row === 'object' ? row : {}
  const blank = source.blank === true
  const stats =
    source.stats && Number.isFinite(source.stats.turns) && Number.isFinite(source.stats.llmMs) ? source.stats : null
  const tokenTotal = source.tokenUsage && Number.isFinite(source.tokenUsage.total) ? source.tokenUsage.total : null
  return {
    turnCount: blank ? 0 : stats ? stats.turns : null,
    modelDurationMs: blank ? 0 : stats ? stats.llmMs : null,
    totalTokens: blank ? 0 : tokenTotal,
  }
}

/**
 * Prompt timestamps a time span is measured between. `null` when the Session
 * has no user prompt yet; `firstUserAt` stays `null` until the opening event
 * page has been folded, so a caller must never guess it from `lastPromptAt`.
 * @param {object} row - normalized session row.
 * @returns {{firstUserAt:number|null, lastPromptAt:number}|null}
 */
export function sessionTimeSpanBounds(row) {
  const source = row && typeof row === 'object' ? row : {}
  const lastPromptAt = asNonNegativeNumber(source.lastPromptAt)
  if (lastPromptAt === null || lastPromptAt <= 0) return null
  return {
    firstUserAt: asNonNegativeNumber(source.firstUserAt),
    lastPromptAt,
  }
}

/**
 * Time span of one Session between its own first and newest user message.
 * A single prompt (or an unfolded opening page) yields `null`, never `0`.
 * @param {object} row - normalized session row.
 * @returns {number|null}
 */
export function sessionTimeSpanMs(row) {
  const bounds = sessionTimeSpanBounds(row)
  if (!bounds || bounds.firstUserAt === null) return null
  return bounds.lastPromptAt > bounds.firstUserAt ? bounds.lastPromptAt - bounds.firstUserAt : null
}

/**
 * Compute the summary fields for one workspace.
 *
 * Empty workspaces report `0` for counts and completed aggregates because that
 * is exact. A workspace that has sessions but whose per-session API data has
 * not arrived reports `null`; the caller must render `—`, never `0`.
 *
 * @param {object} input
 * @param {{id?:string,path:string,title?:string,updatedAt?:string|number,sessionIds?:string[]}} input.workspace
 * @param {object[]} input.sessions - rows for this workspace.
 * @param {Iterable<string>|string[]} [input.archivedSessionIds]
 * @param {boolean} [input.includeArchived]
 * @param {{fileCount?:number|null,lastMtime?:number|null}|null} [input.fileStats]
 * @param {boolean} [input.sessionsAvailable] - false when the Session API is absent.
 * @returns {object}
 */
export function computeWorkspaceMetrics(input) {
  const source = input && typeof input === 'object' ? input : {}
  const workspace = source.workspace && typeof source.workspace === 'object' ? source.workspace : {}
  const includeArchived = source.includeArchived === true
  const sessionsAvailable = source.sessionsAvailable !== false
  const archived = archivedSet(source.archivedSessionIds)
  const fileStats = source.fileStats && typeof source.fileStats === 'object' ? source.fileStats : null
  const id = String(workspace.id || workspace.workspaceId || workspace.path || '')
  const fileCount =
    fileStats && Number.isFinite(fileStats.fileCount) && fileStats.fileCount >= 0 ? fileStats.fileCount : null
  const path = String(workspace.path || '')

  const scope = sessionsAvailable
    ? scopeSessionRows(source.sessions, {
        archivedSessionIds: archived,
        hiddenSessionIds: source.hiddenSessionIds,
        includeArchived,
      })
    : { inScope: [], ordinary: [], subagents: [] }
  const ordinary = scope.ordinary
  const subagents = scope.subagents
  const inScope = scope.inScope

  const sessionCount = sessionsAvailable ? ordinary.length : null
  const subagentCount = sessionsAvailable ? countSubagents(ordinary, subagents) : null
  const activeSessionCount = sessionsAvailable
    ? ordinary.filter((row) => row.running || row.agentAvailable).length
    : null

  // One per-row figure set drives both sums: the same blank/missing/valued rule
  // the session statistics row uses, never a second interpretation.
  const figures = ordinary.map((row) => sessionCompletedFigures(row))

  let totalTokens = null
  if (sessionsAvailable) {
    totalTokens =
      ordinary.length === 0
        ? 0
        : figures.every((entry) => entry.totalTokens !== null)
          ? figures.reduce((sum, entry) => sum + entry.totalTokens, 0)
          : null
  }

  let turnCount = null
  let modelDurationMs = null
  if (sessionsAvailable) {
    const hasStats = figures.every((entry) => entry.turnCount !== null && entry.modelDurationMs !== null)
    if (ordinary.length === 0) {
      turnCount = 0
      modelDurationMs = 0
    } else if (hasStats) {
      turnCount = figures.reduce((sum, entry) => sum + entry.turnCount, 0)
      modelDurationMs = figures.reduce((sum, entry) => sum + entry.modelDurationMs, 0)
    }
  }

  const latest = sessionsAvailable ? latestCandidate(ordinary, archived) : null
  const latestSession = latest
    ? {
        id: latest.sessionId,
        title: latest.title || null,
        archived: false,
        lastUserAt: latest.lastPromptAt,
      }
    : null
  // A bounded end page can miss the newest user message inside a very long
  // tool loop. When the page's last user time trails `lastPromptAt`, prefer the
  // turn-outline prompt (the current turn's first prompt) over stale page text.
  const pageUserTextCurrent =
    latest &&
    (latest.lastUserAt === null ||
      latest.lastUserAt === undefined ||
      latest.lastPromptAt === null ||
      latest.lastPromptAt === undefined ||
      latest.lastUserAt >= latest.lastPromptAt)
  const latestUserText = latest
    ? (pageUserTextCurrent ? latest.latestUserText : null) || outlinePrompt(latest) || latest.latestUserText || null
    : null
  const latestAssistantLine = latest ? latest.latestAssistantLine || outlineResponse(latest) || null : null
  // The card's completed state shows the beginning of the reply, not the
  // one-line fold. It comes from the same completed `assistant/message` (or the
  // completed turn outline as the bounded-page fallback), never a stream.
  const latestAssistantText = latest ? latest.latestAssistantText || latestAssistantLine || null : null
  const latestAssistantSeq = latest && Number.isFinite(latest.latestAssistantSeq) ? latest.latestAssistantSeq : null
  const latestAssistantChars =
    latest && Number.isFinite(latest.latestAssistantChars) && latest.latestAssistantChars > 0
      ? latest.latestAssistantChars
      : latestAssistantText
        ? latestAssistantText.length
        : null

  const promptedRows = ordinary.filter((row) => typeof row.lastPromptAt === 'number' && row.lastPromptAt > 0)
  let timeSpanMs = null
  if (sessionsAvailable && promptedRows.length > 0) {
    const bounds = promptedRows.map((row) => sessionTimeSpanBounds(row))
    // The workspace span covers the oldest first user message to the newest
    // prompt; it is not the sum of the per-Session spans. Any unscanned opening
    // page leaves it unknown (`null`) rather than measuring a partial range.
    if (bounds.every((entry) => entry.firstUserAt !== null)) {
      const earliest = bounds.reduce((min, entry) => Math.min(min, entry.firstUserAt), Number.POSITIVE_INFINITY)
      const newest = bounds.reduce((max, entry) => Math.max(max, entry.lastPromptAt), 0)
      if (Number.isFinite(earliest) && newest > earliest) timeSpanMs = newest - earliest
    }
  }

  const timestamps = []
  const workspaceAt = toTimestamp(workspace.updatedAt)
  if (workspaceAt !== null) timestamps.push(workspaceAt)
  if (fileStats && Number.isFinite(fileStats.lastMtime) && fileStats.lastMtime > 0) {
    timestamps.push(fileStats.lastMtime)
  }
  for (const row of inScope) {
    if (row && Number.isFinite(row.updatedAt) && row.updatedAt > 0) timestamps.push(row.updatedAt)
  }
  const updatedAt = timestamps.length > 0 ? Math.max(...timestamps) : null

  const busy = sessionsAvailable && inScope.some((row) => row && row.running === true)
  // The session the client must follow to see live assistant frames. It is the
  // running Session, not `latestSession` (the newest *completed user prompt*):
  // a workspace can run a background subagent/older session while the newest
  // prompt belongs to another one.
  const runningSessions = sessionsAvailable
    ? inScope.filter((row) => row && row.running === true).sort(compareSessionRows)
    : []
  // The card title/user text come from `latestSession`; the live stream must
  // follow that same Session whenever it is the one running, otherwise two
  // concurrent Sessions make the AI cell render frames from a different
  // Session's attempt. Only fall back to the sorted-first running Session when
  // `latestSession` is idle.
  const activeSessionId =
    latest && latest.running === true
      ? latest.sessionId
      : runningSessions.length > 0
        ? runningSessions[0].sessionId
        : null
  const pending = sessionsAvailable && inScope.some((row) => row && row.state && row.state.pending === true)
  // `unread` is not a Host fact. The M9.3 UI paints a purely transient green dot
  // from observed busy transitions; `replySeq` remains the monotonic marker for
  // the M9.4 read cursor only.
  const unread = false
  const replySeq = sessionsAvailable
    ? modelDurationMs !== null
      ? modelDurationMs
      : ordinary.length === 0
        ? 0
        : null
    : null

  return {
    id,
    path,
    title: workspaceTitle(workspace),
    updatedAt,
    fileCount,
    sessionCount,
    activeSessionCount,
    subagentCount,
    turnCount,
    totalTokens,
    modelDurationMs,
    timeSpanMs,
    includeArchived,
    // The running Session whose `session/follow` stream feeds the card.
    // `null` whenever the workspace is idle (the UI never follows a non-running
    // Session as a "live" target).
    activeSessionId,
    latestSession,
    latestUserText,
    latestAssistantLine,
    latestAssistantText,
    latestAssistantSeq,
    latestAssistantChars,
    status: { busy, pending, unread, replySeq },
    pending: {
      files: fileCount === null,
      sessions: !sessionsAvailable,
      tokens:
        !sessionsAvailable || ordinary.some((row) => row.blank !== true && !row.tokenUsage && !row.tokenUnavailable),
      turns: !sessionsAvailable || ordinary.some((row) => row.blank !== true && !row.stats && !row.statsUnavailable),
      duration: !sessionsAvailable || ordinary.some((row) => row.blank !== true && !row.stats && !row.statsUnavailable),
      timeSpan:
        !sessionsAvailable || promptedRows.some((row) => !Number.isFinite(row.firstUserAt) && !row.firstUnavailable),
      state:
        sessionsAvailable && inScope.some((row) => (row.running || row.agentAvailable) && !row.state && !row.stateAt),
    },
  }
}

/**
 * Compute every workspace metrics entry in workspace order.
 * @param {object} input
 * @param {object[]} input.workspaces
 * @param {Map<string, object[]>|Record<string, object[]>} input.sessionsByWorkspace
 * @param {Iterable<string>|string[]} [input.archivedSessionIds]
 * @param {boolean} [input.includeArchived]
 * @param {Record<string, object>|Map<string, object>} [input.fileStatsById]
 * @param {boolean} [input.sessionsAvailable]
 * @returns {object[]}
 */
export function computeWorkspaceMetricsList(input) {
  const source = input && typeof input === 'object' ? input : {}
  const workspaces = Array.isArray(source.workspaces) ? source.workspaces : []
  const groups =
    source.sessionsByWorkspace instanceof Map
      ? source.sessionsByWorkspace
      : new Map(Object.entries(source.sessionsByWorkspace || {}))
  const files =
    source.fileStatsById instanceof Map ? source.fileStatsById : new Map(Object.entries(source.fileStatsById || {}))
  const entries = []
  for (const workspace of workspaces) {
    const id = String((workspace && (workspace.id || workspace.workspaceId)) || (workspace && workspace.path) || '')
    entries.push(
      computeWorkspaceMetrics({
        workspace,
        sessions: groups.get(id) || [],
        archivedSessionIds: source.archivedSessionIds,
        includeArchived: source.includeArchived,
        fileStats: files.get(id) || null,
        sessionsAvailable: source.sessionsAvailable,
      }),
    )
  }
  return entries
}

function promptTimestamp(row) {
  const value = asNonNegativeNumber(row && row.lastPromptAt)
  return value === null ? -1 : value
}

function pinnedOrderMap(pinnedSessionIds) {
  const map = new Map()
  if (!pinnedSessionIds) return map
  let index = 0
  for (const raw of pinnedSessionIds) {
    const id = typeof raw === 'string' ? raw.trim() : raw === null || raw === undefined ? '' : String(raw).trim()
    if (!id || map.has(id)) continue
    map.set(id, index)
    index += 1
  }
  return map
}

function pinRank(row, pinOrder) {
  if (!pinOrder || pinOrder.size === 0 || !row || !row.sessionId) return null
  if (isSubagentSession(row)) return null
  return pinOrder.has(row.sessionId) ? pinOrder.get(row.sessionId) : null
}

/** Pinned ordinary sessions first (by Host pin order), then newest `updatedAt` first. */
function compareSessionRows(left, right, pinOrder = null) {
  const leftPin = pinRank(left, pinOrder)
  const rightPin = pinRank(right, pinOrder)
  if (leftPin !== null && rightPin !== null && leftPin !== rightPin) return leftPin - rightPin
  if (leftPin !== null && rightPin === null) return -1
  if (leftPin === null && rightPin !== null) return 1
  const leftUpdated = asNonNegativeNumber(left && left.updatedAt) || 0
  const rightUpdated = asNonNegativeNumber(right && right.updatedAt) || 0
  if (rightUpdated !== leftUpdated) return rightUpdated - leftUpdated
  const leftPrompt = promptTimestamp(left)
  const rightPrompt = promptTimestamp(right)
  if (rightPrompt !== leftPrompt) return rightPrompt - leftPrompt
  return String((left && left.sessionId) || '').localeCompare(String((right && right.sessionId) || ''))
}

/**
 * Build a lookup map of subagent catalog metadata (`label`, `name`, `createdAt`)
 * indexed by child session ID across all parent sessions (ordinary, nested
 * subagents, and archived parents).
 * @param {object[]} sessions - normalized session rows.
 * @returns {Map<string, {id:string, createdAt:number, label:string|null, name:string|null}>}
 */
export function buildSubagentCatalogMap(sessions) {
  const map = new Map()
  for (const row of Array.isArray(sessions) ? sessions : []) {
    if (!row || !Array.isArray(row.catalog)) continue
    for (const entry of row.catalog) {
      if (!entry || typeof entry.id !== 'string' || !entry.id) continue
      const label = typeof entry.label === 'string' && entry.label.trim() ? entry.label.trim() : null
      const name = typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : null
      const createdAt = asNonNegativeNumber(entry.createdAt) || 0
      const existing = map.get(entry.id)
      if (!existing) {
        map.set(entry.id, { id: entry.id, createdAt, label, name })
      } else {
        map.set(entry.id, {
          id: entry.id,
          createdAt:
            existing.createdAt > 0 && createdAt > 0
              ? Math.min(existing.createdAt, createdAt)
              : existing.createdAt || createdAt,
          label: label || existing.label,
          name: name || existing.name,
        })
      }
    }
  }
  return map
}

/**
 * Build the session-level statistics row. Nothing is invented: completed
 * figures come from the `sessionStats` / `tokenUsage` projections and stay
 * `null` until they arrive. A `blank` Session is exact zeroes because it has
 * no user turn, settlement or duration yet.
 * @param {object} row - normalized session row.
 * @param {Set<string>} archived - archived session ids.
 * @param {Set<string>} childSessionIds - direct child Sessions of this row.
 * @param {{id:string, createdAt:number, label:string|null, name:string|null}|null} [catalogEntry]
 * @returns {object}
 */
function buildSessionStatRow(row, archived, childSessionIds, catalogEntry = null, pinOrder = null) {
  const id = row.sessionId
  const parentSessionId = row.parentSessionId || null
  // The completed figures come from the same helper the workspace aggregate
  // uses, so blank zeroes and missing projections can never drift apart.
  const figures = sessionCompletedFigures(row)
  // Direct children: local child Sessions plus the parent's catalog, so an
  // external execution is counted and a local child recorded twice is not.
  const childIds = new Set(childSessionIds || [])
  for (const entry of Array.isArray(row.catalog) ? row.catalog : []) {
    if (entry && typeof entry.id === 'string' && entry.id) childIds.add(entry.id)
  }
  const catalogTitle = isSubagentSession(row) && catalogEntry ? catalogEntry.label || catalogEntry.name || null : null
  const title = catalogTitle || (typeof row.title === 'string' && row.title ? row.title : null)
  const pinnedRank = pinRank(row, pinOrder)
  return {
    id,
    title,
    updatedAt: asNonNegativeNumber(row.updatedAt) || 0,
    // Archive scope is explicit: a child does not inherit its parent's archive
    // flag. The child may still be an unarchived Session on its own.
    archived: archived.has(id),
    pinned: pinnedRank !== null,
    pinnedOrder: pinnedRank,
    parentSessionId,
    // Preserve the service's workspace-membership decision for the client
    // session tree. A first-class workspace Session may have parentSessionId
    // without being a subagent; dropping this marker makes the client classify
    // it as a child again.
    workspaceMember: row.workspaceMember === true,
    origin: normalizeSessionOrigin(row.origin),
    turnCount: figures.turnCount,
    subagentCount: childIds.size,
    totalTokens: figures.totalTokens,
    modelDurationMs: figures.modelDurationMs,
    timeSpanMs: sessionTimeSpanMs(row),
    status: {
      busy: row.running === true,
      pending: Boolean(row.state && row.state.pending === true),
      unread: false,
      replySeq: figures.modelDurationMs,
    },
  }
}

/**
 * Per-workspace session statistics, newest `updatedAt` first. This is the lazy
 * counterpart of the batch workspace summary: the caller passes the rows of
 * ONE workspace, and the same archive scope rules apply (only explicitly
 * archived Sessions are excluded). Subagent child Sessions are included so the
 * caller can group them under their parent; each row's `subagentCount` counts
 * direct children only.
 * @param {object} input
 * @param {object[]} input.sessions - normalized rows for one workspace.
 * @param {Iterable<string>|string[]} [input.archivedSessionIds]
 * @param {boolean} [input.includeArchived]
 * @param {Map<string, {id:string, createdAt:number, label:string|null, name:string|null}>} [input.catalogById]
 * @returns {object[]}
 */
export function buildWorkspaceSessions(input) {
  const source = input && typeof input === 'object' ? input : {}
  const archived = archivedSet(source.archivedSessionIds)
  const pinOrder = pinnedOrderMap(source.pinnedSessionIds)
  const rawInput = Array.isArray(source.sessions) ? source.sessions.filter(Boolean) : []
  const hidden = expandHiddenWithDescendants(rawInput, source.hiddenSessionIds)
  const sessions = hidden.size > 0 ? rawInput.filter((row) => !hidden.has(row.sessionId)) : rawInput
  const catalogById = source.catalogById instanceof Map ? source.catalogById : buildSubagentCatalogMap(sessions)
  const scope = scopeSessionRows(sessions, {
    archivedSessionIds: archived,
    hiddenSessionIds: hidden,
    includeArchived: source.includeArchived === true,
  })
  // Index direct children once so a large workspace stays linear.
  const childrenByParent = new Map()
  for (const row of scope.inScope) {
    if (!row || !row.parentSessionId || !row.sessionId) continue
    let children = childrenByParent.get(row.parentSessionId)
    if (!children) {
      children = new Set()
      childrenByParent.set(row.parentSessionId, children)
    }
    children.add(row.sessionId)
  }
  return scope.inScope
    .slice()
    .sort((left, right) => compareSessionRows(left, right, pinOrder))
    .map((row) =>
      buildSessionStatRow(
        row,
        archived,
        childrenByParent.get(row.sessionId),
        catalogById.get(row.sessionId) || null,
        pinOrder,
      ),
    )
}

/**
 * Group session rows under workspaces. The registry's explicit `sessionIds`
 * membership wins (manual moves, canonical paths); a session without a
 * membership falls back to its normalized cwd so a brand-new Session still
 * appears before the workspace registry indexes it. A session belongs to at
 * most one workspace; unmatched sessions are returned separately.
 * @param {object[]} workspaces
 * @param {object[]} sessions
 * @returns {{groups: Map<string, object[]>, unmatched: object[]}}
 */
export function groupSessionsByWorkspace(workspaces, sessions) {
  const groups = new Map()
  const byPath = new Map()
  const bySessionId = new Map()
  for (const workspace of Array.isArray(workspaces) ? workspaces : []) {
    if (!workspace || !workspace.path) continue
    const id = String(workspace.id || workspace.workspaceId || workspace.path)
    groups.set(id, [])
    const key = normalizePathKey(workspace.path)
    if (key && !byPath.has(key)) byPath.set(key, id)
    for (const sessionId of Array.isArray(workspace.sessionIds) ? workspace.sessionIds : []) {
      if (typeof sessionId === 'string' && sessionId && !bySessionId.has(sessionId)) bySessionId.set(sessionId, id)
    }
  }
  const assignedWorkspace = new Map()
  const pendingUnmatched = []
  const rowById = new Map()
  for (const row of Array.isArray(sessions) ? sessions : []) {
    if (!row || !row.sessionId) continue
    rowById.set(row.sessionId, row)
    // The registry's explicit accounting is authoritative (manual move,
    // canonical path), while `cwd` remains the fallback for a Session the
    // registry has not indexed yet.
    let workspaceId = bySessionId.get(row.sessionId) || null
    const pathKey = row.cwd ? normalizePathKey(row.cwd) : ''
    if (!workspaceId && pathKey && byPath.has(pathKey)) workspaceId = byPath.get(pathKey)
    if (workspaceId && groups.has(workspaceId)) {
      groups.get(workspaceId).push(row)
      assignedWorkspace.set(row.sessionId, workspaceId)
    } else {
      pendingUnmatched.push(row)
    }
  }
  // Propagate workspace membership down nested subagent parent chains (L2/L3…)
  // so a nested subagent whose cwd differs or is absent still joins its
  // ancestor's workspace. Cycle-safe and bounded to depth 16.
  const unmatched = []
  for (const row of pendingUnmatched) {
    let cursor = row.parentSessionId || null
    let workspaceId = null
    const visited = new Set([row.sessionId])
    for (let hop = 0; hop < 16 && cursor; hop += 1) {
      if (visited.has(cursor)) break
      visited.add(cursor)
      if (assignedWorkspace.has(cursor)) {
        workspaceId = assignedWorkspace.get(cursor)
        break
      }
      const parentRow = rowById.get(cursor)
      cursor = parentRow && parentRow.parentSessionId ? parentRow.parentSessionId : null
    }
    if (workspaceId && groups.has(workspaceId)) {
      groups.get(workspaceId).push(row)
      assignedWorkspace.set(row.sessionId, workspaceId)
    } else {
      unmatched.push(row)
    }
  }
  return { groups, unmatched }
}

/**
 * Compute a display-friendly relative path inside a workspace root using `/`
 * separators. Falls back to the file basename when outside or missing root.
 */
export function relativeWorkspacePath(filePath, rootPath) {
  const rawFile = String(filePath == null ? '' : filePath)
    .trim()
    .replace(/\\/g, '/')
  if (!rawFile) return ''
  const rawRoot = String(rootPath == null ? '' : rootPath)
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
  if (rawRoot) {
    const fileLower = rawFile.toLowerCase()
    const rootLower = rawRoot.toLowerCase()
    if (fileLower.startsWith(rootLower + '/')) {
      return rawFile.slice(rawRoot.length + 1)
    }
  }
  const parts = rawFile.split('/').filter(Boolean)
  return parts.length > 0 ? parts[parts.length - 1] : rawFile
}

/**
 * Normalize, deduplicate, sort and limit recent files for the M9.4 workspace
 * preview pane (up to 32 files, keeping relative path from workspace root).
 */
export function rankPreviewFiles(files, rootPath, limit = MAX_PREVIEW_FILE_LIMIT) {
  const max = Math.min(MAX_PREVIEW_FILE_LIMIT, Math.max(1, Math.floor(asFiniteNumber(limit) || MAX_PREVIEW_FILE_LIMIT)))
  const seen = new Set()
  const out = []
  for (const file of Array.isArray(files) ? files : []) {
    if (!file || typeof file !== 'object') continue
    const filePath = typeof file.path === 'string' ? file.path : ''
    if (!filePath) continue
    const key = normalizePathKey(filePath)
    if (!key || seen.has(key)) continue
    seen.add(key)
    const mtime = asNonNegativeNumber(file.mtime) || 0
    const size = asNonNegativeNumber(file.size) || 0
    const name =
      typeof file.name === 'string' && file.name
        ? file.name
        : filePath.replace(/\\/g, '/').split('/').filter(Boolean).pop() || filePath
    const relativePath = relativeWorkspacePath(filePath, rootPath)
    out.push({ path: filePath, name, relativePath, mtime, size })
  }
  out.sort((left, right) => {
    if (right.mtime !== left.mtime) return right.mtime - left.mtime
    return left.name.localeCompare(right.name, 'zh')
  })
  return out.slice(0, max)
}

/**
 * Build the M9.4 workspace preview payload for ONE selected workspace:
 * - up to 32 newest modified regular files (flattened with relative paths);
 * - all in-scope parent and multi-level subagent sessions with their latest
 *   user/assistant previews, error flag, optional Host live snapshot and
 *   cached per-session AI summary.
 */
export function buildWorkspacePreview(input) {
  const source = input && typeof input === 'object' ? input : {}
  const workspace = source.workspace && typeof source.workspace === 'object' ? source.workspace : {}
  const workspaceId = String(workspace.id || workspace.workspaceId || workspace.path || '')
  const workspacePath = String(workspace.path || '')
  const archived = archivedSet(source.archivedSessionIds)
  const pinOrder = pinnedOrderMap(source.pinnedSessionIds)
  const includeArchived = source.includeArchived === true
  const rawInput = Array.isArray(source.sessions) ? source.sessions.filter(Boolean) : []
  const hidden = expandHiddenWithDescendants(rawInput, source.hiddenSessionIds)
  const rawSessions = hidden.size > 0 ? rawInput.filter((row) => !hidden.has(row.sessionId)) : rawInput
  const catalogById = source.catalogById instanceof Map ? source.catalogById : buildSubagentCatalogMap(rawSessions)
  const scope = scopeSessionRows(rawSessions, {
    archivedSessionIds: archived,
    hiddenSessionIds: hidden,
    includeArchived,
  })
  const childrenByParent = new Map()
  for (const row of scope.inScope) {
    if (!row || !row.parentSessionId || !row.sessionId) continue
    let children = childrenByParent.get(row.parentSessionId)
    if (!children) {
      children = new Set()
      childrenByParent.set(row.parentSessionId, children)
    }
    children.add(row.sessionId)
  }
  const summaryForSession = typeof source.summaryForSession === 'function' ? source.summaryForSession : null
  const unhydratedSet =
    source.unhydratedIds instanceof Set
      ? source.unhydratedIds
      : source.unhydratedIds
        ? new Set(source.unhydratedIds)
        : null
  const liveBySessionId =
    source.liveBySessionId instanceof Map
      ? source.liveBySessionId
      : source.liveBySessionId && typeof source.liveBySessionId === 'object'
        ? new Map(Object.entries(source.liveBySessionId))
        : null
  const sessions = scope.inScope
    .slice()
    .sort((left, right) => compareSessionRows(left, right, pinOrder))
    .map((row) => {
      const cat = catalogById.get(row.sessionId) || null
      const base = buildSessionStatRow(row, archived, childrenByParent.get(row.sessionId), cat, pinOrder)
      const pageUserCurrent =
        row.lastUserAt === null ||
        row.lastUserAt === undefined ||
        row.lastPromptAt === null ||
        row.lastPromptAt === undefined ||
        row.lastUserAt >= row.lastPromptAt
      const latestUserText =
        (pageUserCurrent ? row.latestUserText : null) || outlinePrompt(row) || row.latestUserText || null
      const latestAssistantLine = row.latestAssistantLine || outlineResponse(row) || null
      const latestAssistantText = row.latestAssistantText || latestAssistantLine || null
      const latestAssistantSeq = Number.isFinite(row.latestAssistantSeq) ? row.latestAssistantSeq : null
      const latestAssistantChars =
        Number.isFinite(row.latestAssistantChars) && row.latestAssistantChars > 0
          ? row.latestAssistantChars
          : latestAssistantText
            ? latestAssistantText.length
            : null
      const live = liveBySessionId ? liveBySessionId.get(row.sessionId) || null : null
      const item = Object.assign({}, base, {
        subagentLabel: (cat && cat.label) || null,
        subagentName: (cat && cat.name) || null,
        latestUserText,
        latestAssistantLine,
        latestAssistantText,
        latestAssistantSeq,
        latestAssistantChars,
        lastError: row.lastError === true,
        live,
        ...(unhydratedSet ? { hydrated: !unhydratedSet.has(row.sessionId) } : {}),
      })
      if (summaryForSession && !isSubagentSession(row)) {
        const summary = summaryForSession({
          workspaceId,
          sessionId: row.sessionId,
          latestAssistantText,
          latestAssistantSeq,
          latestAssistantChars,
        })
        if (summary) item.summary = summary
      }
      return item
    })
  const fileStats = source.fileStats && typeof source.fileStats === 'object' ? source.fileStats : null
  const filesReady = Boolean(fileStats && fileStats.ready !== false)
  const files = filesReady
    ? rankPreviewFiles(fileStats.files || [], workspacePath, source.limitFiles || MAX_PREVIEW_FILE_LIMIT)
    : []
  return {
    workspaceId,
    path: workspacePath,
    title: workspaceTitle(workspace),
    includeArchived,
    filesReady,
    files,
    sessions,
  }
}

/**
 * Normalize, deduplicate, sort and limit provider files for one card.
 * @param {unknown} files - provider output.
 * @param {number} [limit]
 * @returns {Array<{path:string,name:string,mtime:number,size:number}>}
 */
export function rankCardFiles(files, limit = DEFAULT_CARD_FILE_LIMIT) {
  const max = Math.min(MAX_CARD_FILE_LIMIT, Math.max(1, Math.floor(asFiniteNumber(limit) || DEFAULT_CARD_FILE_LIMIT)))
  const seen = new Set()
  const out = []
  for (const file of Array.isArray(files) ? files : []) {
    if (!file || typeof file !== 'object') continue
    const path = typeof file.path === 'string' ? file.path : ''
    if (!path) continue
    const key = normalizePathKey(path)
    if (!key || seen.has(key)) continue
    seen.add(key)
    const mtime = asNonNegativeNumber(file.mtime) || 0
    const size = asNonNegativeNumber(file.size) || 0
    const name =
      typeof file.name === 'string' && file.name
        ? file.name
        : path.replace(/\\/g, '/').split('/').filter(Boolean).pop() || path
    out.push({ path, name, mtime, size })
  }
  out.sort((left, right) => {
    if (right.mtime !== left.mtime) return right.mtime - left.mtime
    return left.name.localeCompare(right.name, 'zh')
  })
  return out.slice(0, max)
}

/**
 * Build the card payload. Files are supplied by the active provider; the
 * latest session/instruction/assistant line/status come from the same summary
 * computation, not from a second client-side scan.
 * @param {object} input
 * @param {object[]} input.workspaces
 * @param {object[]|Map<string,object>} input.metrics
 * @param {Record<string, object[]>|Map<string, object[]>} [input.filesById]
 * @param {Record<string, object>|Map<string, object>} [input.fileStatsById]
 * @param {string} [input.providerId]
 * @param {number} [input.limitFiles]
 * @param {boolean} [input.includeArchived]
 * @returns {object[]}
 */
export function buildWorkspaceCards(input) {
  const source = input && typeof input === 'object' ? input : {}
  const workspaces = Array.isArray(source.workspaces) ? source.workspaces : []
  const metrics =
    source.metrics instanceof Map
      ? source.metrics
      : new Map((Array.isArray(source.metrics) ? source.metrics : []).map((entry) => [entry.id, entry]))
  const files = source.filesById instanceof Map ? source.filesById : new Map(Object.entries(source.filesById || {}))
  const fileStats =
    source.fileStatsById instanceof Map ? source.fileStatsById : new Map(Object.entries(source.fileStatsById || {}))
  const limitFiles = Math.min(
    MAX_CARD_FILE_LIMIT,
    Math.max(1, Math.floor(asFiniteNumber(source.limitFiles) || DEFAULT_CARD_FILE_LIMIT)),
  )
  const summaryForCard = typeof source.summaryForCard === 'function' ? source.summaryForCard : null
  const cards = []
  for (const workspace of workspaces) {
    const id = String((workspace && (workspace.id || workspace.workspaceId)) || (workspace && workspace.path) || '')
    const metric = metrics.get(id)
    if (!metric) continue
    const stats = fileStats.get(id) || null
    const cardFiles = rankCardFiles(files.get(id) || [], limitFiles)
    const card = {
      id,
      files: cardFiles,
      fileCount: metric.fileCount,
      filesReady: stats ? stats.ready !== false : cardFiles.length > 0,
      provider: source.providerId || 'latest-mtime',
      includeArchived: source.includeArchived === true,
      activeSessionId: metric.activeSessionId || null,
      latestSessionId: metric.latestSession ? metric.latestSession.id : null,
      latestSessionTitle: metric.latestSession ? metric.latestSession.title : null,
      latestUserText: metric.latestUserText,
      latestAssistantLine: metric.latestAssistantLine,
      latestAssistantText: metric.latestAssistantText || null,
      latestAssistantSeq: Number.isFinite(metric.latestAssistantSeq) ? metric.latestAssistantSeq : null,
      latestAssistantChars: Number.isFinite(metric.latestAssistantChars) ? metric.latestAssistantChars : null,
      status: metric.status,
    }
    if (summaryForCard) {
      const summary = summaryForCard(card)
      if (summary) card.summary = summary
    }
    cards.push(card)
  }
  return cards
}

/**
 * Stable fingerprint of every field a client can observe. Only a change in this
 * string advances `revision`; re-requesting identical data keeps the number.
 * @param {object} input
 * @param {object[]} input.workspaces - metrics entries.
 * @param {Iterable<string>|string[]} [input.archivedSessionIds]
 * @param {Record<string, object[]>|Map<string, object[]>} [input.filesById]
 * @returns {string}
 */
export function workspaceFingerprint(input) {
  const source = input && typeof input === 'object' ? input : {}
  const files = source.filesById instanceof Map ? source.filesById : new Map(Object.entries(source.filesById || {}))
  const archived = Array.from(archivedSet(source.archivedSessionIds)).sort()
  const workspaces = (Array.isArray(source.workspaces) ? source.workspaces : []).map((entry) => {
    const fileRows = rankCardFiles(files.get(entry.id) || [], MAX_CARD_FILE_LIMIT).map((file) => [
      file.path,
      file.name,
      file.mtime,
      file.size,
    ])
    return [
      entry.id,
      entry.path,
      entry.title,
      entry.updatedAt,
      entry.activeSessionId,
      entry.fileCount,
      entry.sessionCount,
      entry.activeSessionCount,
      entry.subagentCount,
      entry.turnCount,
      entry.totalTokens,
      entry.modelDurationMs,
      entry.timeSpanMs,
      entry.latestSession ? [entry.latestSession.id, entry.latestSession.title, entry.latestSession.lastUserAt] : null,
      entry.latestUserText,
      entry.latestAssistantLine,
      entry.latestAssistantText,
      entry.status ? [entry.status.busy, entry.status.pending, entry.status.replySeq] : null,
      entry.pending || null,
      // The live pump preview advances independently of every stored statistic.
      // It must change the revision, otherwise the Host's `unchanged` shortcut
      // would keep dropping `workspaces` while the answer/process rows stream.
      entry.live || null,
      fileRows,
    ]
  })
  const summaryRevision = Number.isFinite(source.summaryRevision) ? source.summaryRevision : 0
  return summaryRevision > 0
    ? JSON.stringify({ archived, workspaces, summaryRevision })
    : JSON.stringify({ archived, workspaces })
}

/**
 * Advance a monotonic revision only when the observable fingerprint changed.
 * @param {{revision:number, fingerprint:string}|null} previous
 * @param {string} fingerprint
 * @returns {{revision:number, fingerprint:string}}
 */
export function nextRevision(previous, fingerprint) {
  const current = previous && typeof previous === 'object' ? previous : null
  if (current && current.fingerprint === fingerprint) {
    return { revision: Number.isFinite(current.revision) ? current.revision : 1, fingerprint }
  }
  const base = current && Number.isFinite(current.revision) ? current.revision : 0
  return { revision: base + 1, fingerprint: String(fingerprint == null ? '' : fingerprint) }
}

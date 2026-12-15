/**
 * Pure view-model helpers for the M9.3 workspace supervisor.
 *
 * Everything in this module is a deterministic function of its arguments: no
 * RPC, no DOM, no localStorage. The React view (`workspace-manager-view.js`)
 * and the Node smoke suite both consume it, which keeps the interaction rules
 * (selection, marquee hit test, drag payload, sorting with nulls last,
 * virtualization window) testable without a browser.
 *
 * Data rules that must not be broken here:
 * - Host metrics may be `null` ("no API data yet"); the model keeps `null`
 *   distinct from `0` and formatting is done by `workspace-manager-format.js`.
 * - The green dot is NOT derived from the Host `status.unread`/`replySeq`
 *   fields. It is a purely transient fact computed by the view while the
 *   supervisor is open (`workspace-manager-unread.js`): a workspace turns green
 *   only when its observed `busy true -> false` transition happened while it was
 *   not selected. `statusPoint(row, unread)` therefore takes that boolean.
 * - Statistics never use the streaming assistant text/process rows; only the
 *   card does, and only for the on-screen three-line preview.
 */
import { WORKSPACE_LIST_COLUMNS } from './workspace-manager-columns.js'
import { EMPTY_METRIC, formatFullTime, formatMetricByKey } from './workspace-manager-format.js'
import { PROCESS_LINE_MAX, formatProcessLine } from '../ai/process-rows.js'
import {
  metricNumber,
  metricCellText,
  workspaceName,
  workspacePropertiesFields,
  sessionPropertiesFields,
} from '../core/workspace-props.js'
export { metricNumber, metricCellText, workspaceName, workspacePropertiesFields, sessionPropertiesFields }

/** AI preview lines in one card (process rows and formal answer share it). */
export const CARD_AI_LINES = PROCESS_LINE_MAX

/** Longest streamed assistant text kept for a card (three lines). */
export const LIVE_LINE_MAX = 200

/** Historical compatibility constant; user text is no longer truncated here. */
export const CARD_USER_MAX = 160

/** Longest completed/streamed assistant preview kept for a card. */
export const CARD_AI_MAX = 220

/** Fallbacks that keep empty cards explicit instead of blank. */
export const CARD_SESSION_FALLBACK = '无会话'
export const CARD_USER_FALLBACK = '暂无指令'
export const CARD_AI_FALLBACK = '暂无回复'

/**
 * List columns, in default display order. The user's order/width/visibility
 * live in `workspace-manager-columns.js`; this frozen list only describes the
 * metadata (label / numeric / sort direction) the model needs.
 */
export { WORKSPACE_LIST_COLUMNS } from './workspace-manager-columns.js'

export const WORKSPACE_SORT_KEYS = Object.freeze(
  WORKSPACE_LIST_COLUMNS.filter((column) => column.sortable).map((column) => column.key),
)

export const WORKSPACE_FILTERS = Object.freeze(['all', 'running', 'pending'])

/** Default direction for a sort column; `name` reads better ascending. */
export function defaultSortDir(key) {
  const column = WORKSPACE_LIST_COLUMNS.find((item) => item.key === key)
  return column ? column.defaultDir : 'desc'
}

/**
 * Join the workspace registry projection with the metric/card payloads.
 * Registry order is preserved; when the registry is empty (older Host reply or
 * injected fixture) the metrics carry the identity instead. Rows whose id is
 * missing in the metrics still render with all statistics `null`.
 */
export function joinWorkspaces(registry, metrics, cards) {
  const metricById = new Map()
  for (const entry of Array.isArray(metrics) ? metrics : []) {
    if (!entry || !entry.id) continue
    metricById.set(String(entry.id), entry)
  }
  const cardById = new Map()
  if (cards && typeof cards === 'object') {
    const values = Array.isArray(cards) ? cards : Object.values(cards)
    for (const card of values) {
      if (!card || !card.id) continue
      cardById.set(String(card.id), card)
    }
  }
  const rows = []
  const seen = new Set()
  for (const workspace of Array.isArray(registry) ? registry : []) {
    if (!workspace || !workspace.id) continue
    const id = String(workspace.id)
    if (seen.has(id)) continue
    seen.add(id)
    rows.push({
      id,
      path: String(workspace.path || ''),
      title: String(workspace.title || ''),
      metric: metricById.get(id) || null,
      card: cardById.get(id) || null,
    })
  }
  if (rows.length === 0) {
    for (const [id, metric] of metricById) {
      rows.push({
        id,
        path: String(metric.path || ''),
        title: String(metric.title || ''),
        metric,
        card: cardById.get(id) || null,
      })
    }
  }
  return rows
}

function nameCompare(left, right) {
  const a = workspaceName(left)
  const b = workspaceName(right)
  const order = a.localeCompare(b, 'zh')
  if (order !== 0) return order
  return String((left && left.id) || '').localeCompare(String((right && right.id) || ''))
}

/** Sort value for a column: `name` uses the display title, others the metric. */
export function sortValue(row, key) {
  if (key === 'name') return workspaceName(row)
  return metricNumber(row, key)
}

/**
 * Compare two rows for one column. Null/undefined values ALWAYS sort last,
 * whatever the direction; ties fall back to the display name so the order is
 * stable across polls.
 */
export function compareRows(left, right, key, dir) {
  const descending = dir === 'desc'
  const a = sortValue(left, key)
  const b = sortValue(right, key)
  const aMissing = a === null || a === undefined || a === ''
  const bMissing = b === null || b === undefined || b === ''
  if (aMissing && bMissing) return nameCompare(left, right)
  if (aMissing) return 1
  if (bMissing) return -1
  const column = WORKSPACE_LIST_COLUMNS.find((item) => item.key === key)
  let order
  if (column && column.numeric) {
    order = Number(a) - Number(b)
  } else {
    order = String(a).localeCompare(String(b), 'zh')
  }
  if (order === 0) return nameCompare(left, right)
  return descending ? -order : order
}

/** Stable copy sorted by one column. */
export function sortRows(rows, key, dir) {
  const list = Array.isArray(rows) ? rows.slice() : []
  const sortKey = WORKSPACE_SORT_KEYS.includes(key) ? key : 'updatedAt'
  const direction = dir === 'asc' ? 'asc' : 'desc'
  list.sort((left, right) => compareRows(left, right, sortKey, direction))
  return list
}

/** Case-insensitive match against title, path and id. */
export function matchesQuery(row, query) {
  const needle = String(query == null ? '' : query)
    .trim()
    .toLowerCase()
  if (!needle) return true
  if (!row) return false
  const haystack = [workspaceName(row), row.path, row.id].join('\n').toLowerCase()
  return haystack.includes(needle)
}

/** Status-based filter; workspaces without metrics never match running/pending. */
export function matchesFilter(row, filter) {
  if (!filter || filter === 'all') return true
  const status = row && row.metric && row.metric.status
  if (!status || typeof status !== 'object') return false
  if (filter === 'running') return status.busy === true
  if (filter === 'pending') return status.pending === true
  return true
}

/** Apply the toolbar search and filter, keeping the input order. */
export function filterRows(rows, filter, query) {
  const list = Array.isArray(rows) ? rows : []
  return list.filter((row) => matchesFilter(row, filter) && matchesQuery(row, query))
}

/**
 * Status indicator priority (M9.3 plan 7.5):
 *   pending (orange) > busy (spinner) > unread (green) > none (hidden).
 * `unread` is the view's purely transient busy-transition flag, never the Host
 * `status.unread`/`replySeq` fields. A workspace without metric data shows
 * nothing: no orange dot is ever faked.
 */
export function statusPoint(row, unread) {
  const status = row && row.metric && row.metric.status
  if (!status || typeof status !== 'object') return 'none'
  if (status.pending === true) return 'pending'
  if (status.busy === true) return 'busy'
  if (unread === true) return 'unread'
  return 'none'
}

/** True when the workspace is currently generating (drives the live line). */
export function isBusy(row) {
  const status = row && row.metric && row.metric.status
  return Boolean(status && status.busy === true)
}

/**
 * Follow targets for the visible busy cards: `activeSessionId`, capped to
 * `limit` (2 by default). Workspaces without a running Session are skipped -
 * never fall back to a random `latestSession` when `activeSessionId` exists.
 */
export function liveTargets(rows, limit) {
  const max = limit === undefined || limit === null ? Number.POSITIVE_INFINITY : Math.max(0, Number(limit) || 0)
  const out = []
  if (max === 0) return out
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || !isBusy(row)) continue
    const sessionId = activeSessionId(row)
    if (!sessionId) continue
    out.push({ workspaceId: String(row.id), sessionId })
    if (out.length >= max) break
  }
  return out
}

/**
 * File slots for one card.
 * - `pending`: the Host has no file-index answer yet (`filesReady:false` or the
 *   cards payload has not arrived). The card shows placeholders, never "0 files".
 * - `empty`: the index is ready and the workspace has no ordinary file.
 * - `ready`: up to `limit` files, already ranked by the provider.
 */
export function cardFiles(row, limit) {
  const size = Math.max(1, Math.min(8, Number(limit) || 2))
  const card = row && row.card
  if (!card) return { state: 'pending', files: [] }
  if (card.filesReady === false) return { state: 'pending', files: [] }
  const files = Array.isArray(card.files) ? card.files.filter((file) => file && file.path) : []
  if (files.length === 0) return { state: 'empty', files: [] }
  return { state: 'ready', files: files.slice(0, size) }
}

/** Latest session title for a row; the card is the primary source. */
export function latestSessionTitle(row) {
  const metric = row && row.metric
  if (metric && metric.latestSession && metric.latestSession.title) return String(metric.latestSession.title)
  const card = row && row.card
  if (card && card.latestSessionTitle) return String(card.latestSessionTitle)
  return null
}

/** Latest session id for a row; used as the fallback live target. */
export function latestSessionId(row) {
  const metric = row && row.metric
  if (metric && metric.latestSession && metric.latestSession.id) return String(metric.latestSession.id)
  const card = row && row.card
  if (card && card.latestSessionId) return String(card.latestSessionId)
  return null
}

/**
 * The Session the live `session/follow` stream must target: the *running*
 * Session reported by the Host (`activeSessionId`), not the newest completed
 * user prompt. An older Host that predates `activeSessionId` falls back to
 * `latestSessionId` so the feature degrades instead of disappearing.
 */
export function activeSessionId(row) {
  const metric = row && row.metric
  if (metric && typeof metric.activeSessionId === 'string' && metric.activeSessionId) {
    return String(metric.activeSessionId)
  }
  const card = row && row.card
  if (card && typeof card.activeSessionId === 'string' && card.activeSessionId) {
    return String(card.activeSessionId)
  }
  return latestSessionId(row)
}

/** Single-line trim used for both the stored instruction and streamed text. */
export function singleLine(text, max) {
  const limit = Math.max(1, Number(max) || LIVE_LINE_MAX)
  const collapsed = String(text == null ? '' : text)
    .replace(/\s+/g, ' ')
    .trim()
  if (collapsed.length <= limit) return collapsed
  return collapsed.slice(0, limit - 1) + '…'
}

/**
 * The newest non-empty line of streamed assistant text. Kept as a small helper
 * for diagnostics/tests; the card itself now shows the *beginning* of the reply
 * (see `twoLineStart`) because a three-line preview must not jump to the tail.
 */
export function latestLineOf(text, max) {
  const raw = String(text == null ? '' : text)
  if (!raw) return ''
  const lines = raw.split(/\r?\n/)
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = singleLine(lines[index], max)
    if (line) return line
  }
  return ''
}

/**
 * Legacy compact preview helper for non-card callers. Supervisor cards
 * preserve complete message bodies and do not use this truncating helper.
 */
export function twoLineStart(text, max, lineLimit) {
  const limit = Math.max(1, Number(max) || CARD_AI_MAX)
  const maxLines = Math.max(1, Number(lineLimit) || 2)
  const raw = String(text == null ? '' : text).replace(/\r\n?/g, '\n')
  if (!raw.trim()) return ''
  const lines = []
  for (const line of raw.split('\n')) {
    const value = line.replace(/\s+/g, ' ').trim()
    if (!value) continue
    lines.push(value)
    if (lines.length >= maxLines) break
  }
  const joined = lines.join('\n')
  if (joined.length <= limit) return joined
  return joined.slice(0, limit - 1) + '…'
}

/** True for the two process-row kinds a card may show. */
function isProcessRow(line) {
  return Boolean(line) && (line.kind === 'reasoning' || line.kind === 'tool')
}

/**
 * Compose the busy AI area from process rows and the formal answer.
 *
 * Returns every process row followed by the full answer. Process labels remain
 * compact single lines; the card renders the answer in its own scrollable body.
 */
export function assistantPreviewLines(processRows, answerText) {
  const rows = (Array.isArray(processRows) ? processRows : []).filter(isProcessRow)
  const answer = typeof answerText === 'string' ? answerText : ''
  const lines = []
  const pushRow = (row) => {
    lines.push({
      kind: row.kind,
      label: row.label || '',
      detail: row.detail || '',
      state: row.state || 'running',
      text: formatProcessLine(row),
    })
  }
  for (const row of rows) pushRow(row)
  const text = String(answer).replace(/\r\n?/g, '\n')
  if (text.trim()) lines.push({ kind: 'text', label: '', detail: '', state: 'ok', text })
  return lines
}

/**
 * Effective AI content of one card: `{ text, process }`.
 *
 * The card's own `session/follow` (or the legacy fixture seam) is authoritative
 * and the Host warm-pump row (`metric.live`) only fills an otherwise empty busy
 * card. `metric.live` carries the in-flight attempt of `activeSessionId`, but a
 * follow opened mid-reasoning has no rows yet (its opening snapshot has no
 * `activeAttempt` and no reasoning chunk is replayed), so without the fallback
 * the AI cell stays empty until the step commits. Host content is ignored when
 * the card is not busy, belongs to another Session, or already owns rows/text:
 * mixing the same attempt from two sources would duplicate it.
 *
 * First layer of timestamp arbitration (no attempt id yet): a *settled* local
 * turn that already has the committed answer owns the card unless the Host row
 * is newer (`updatedAt`). A Host row from the previous attempt may still be
 * busy for a metrics tick and must not overwrite the finished answer; only a
 * genuinely newer attempt may take over. The Host must be *proven* newer: only
 * a finite positive local timestamp allows `hostAt > localAt`, so a missing or
 * equal timestamp keeps the local terminal state and no stale Host content
 * leaks back in.
 *
 * Pure: every input is an explicit argument. `localLive` is the `liveMap` entry,
 * `cachedProcess` the last real process rows, `fixtureText` the injected live
 * text, and `busy` defaults to `isBusy(row)`.
 */
export function cardLiveContent(row, options) {
  const settings = options || {}
  const busy = settings.busy === undefined ? isBusy(row) : Boolean(settings.busy)
  const rawLocalLive = settings.localLive && typeof settings.localLive === 'object' ? settings.localLive : null
  const activeSid = activeSessionId(row)
  const localLive =
    rawLocalLive && rawLocalLive.sessionId && activeSid && String(rawLocalLive.sessionId) !== String(activeSid)
      ? null
      : rawLocalLive
  const rawCachedProcess = Array.isArray(settings.cachedProcess) ? settings.cachedProcess : []
  const fixtureText = typeof settings.fixtureText === 'string' ? settings.fixtureText : ''
  const hostLive = hostLiveFor(row, busy)
  const metric = (row && row.metric) || {}
  const localDone = Boolean(localLive && localLive.state === 'done')
  const committed = metric.latestAssistantText || metric.latestAssistantLine
  const localAt = liveUpdatedAt(localLive)
  const hostAt = liveUpdatedAt(hostLive)
  // Only a known local timestamp can prove the Host row is newer. An entry
  // without one (legacy/fixture live state, or a view that has not carried the
  // field yet) keeps the local terminal answer instead of trusting the Host.
  const hostIsNewer = Boolean(hostLive) && localAt > 0 && hostAt > localAt
  const localTerminalWins = localDone && Boolean(committed) && !hostIsNewer
  if (localTerminalWins) {
    // The committed metric already carries the whole answer. Host text/process
    // and the cached rows belong to an older attempt, so do not use any of them.
    return { text: String(committed), process: [] }
  }
  const activeLocalLive = localDone && hostIsNewer ? null : localLive
  const cachedProcess = localDone && hostIsNewer ? [] : rawCachedProcess
  const localText = localLiveTextFor(row, activeLocalLive, fixtureText)
  const localProcess = localLiveProcessFor(activeLocalLive)
  const ownsLocalContent = localLiveOwnsContent(activeLocalLive, cachedProcess, localText)
  const hostProcess = hostProcessRows(hostLive)

  let text = ownsLocalContent ? localText : hostLive && hostLive.text ? String(hostLive.text) : ''
  let process = []
  if (busy) {
    if (localProcess.length > 0) process = localProcess
    else if (!ownsLocalContent && hostProcess.length > 0) process = hostProcess
    else process = cachedProcess
    // A model step can briefly have no process rows between tool steps, and a
    // follow opened mid-reasoning has none at all: fill an otherwise empty busy
    // card from the Host attempt. A completed card never reads this.
    if (hostLive && !process.some(isProcessRow) && !String(text).trim()) {
      text = String(hostLive.text == null ? '' : hostLive.text)
      if (Array.isArray(hostLive.process)) process = hostLive.process
    }
  }
  return {
    text: String(text == null ? '' : text),
    process: Array.isArray(process) ? process : [],
  }
}

/** Numeric live timestamp; missing, non-numeric or non-finite reads as 0. */
function liveUpdatedAt(live) {
  if (!live) return 0
  const value = Number(live.updatedAt)
  return Number.isFinite(value) ? value : 0
}

/** The matching Host warm-pump row for a busy card, else null. */
function hostLiveFor(row, busy) {
  if (!busy) return null
  const live = row && row.metric && row.metric.live
  if (!live || typeof live !== 'object') return null
  const active = activeSessionId(row)
  if (!active || live.sessionId === undefined || live.sessionId === null) return null
  return String(live.sessionId) === String(active) ? live : null
}

function hostProcessRows(hostLive) {
  if (!hostLive || !Array.isArray(hostLive.process)) return []
  return hostLive.process.filter(isProcessRow).map((line) => ({
    kind: line.kind,
    label: String(line.label || ''),
    detail: String(line.detail || ''),
    state: String(line.state || 'running'),
  }))
}

function localLiveTextFor(row, localLive, fixtureText) {
  if (localLive && localLive.text) {
    if (localLive.state === 'done') {
      // Keep the streamed beginning until the committed `latestAssistantText`
      // arrives; otherwise the card blinks empty between stream end and the
      // next metrics revision.
      const metric = (row && row.metric) || {}
      const committed = metric.latestAssistantText || metric.latestAssistantLine
      return committed ? '' : localLive.text
    }
    if (localLive.state === 'streaming' || localLive.state === 'polling') return localLive.text
  }
  return fixtureText
}

function localLiveProcessFor(localLive) {
  if (!localLive || !Array.isArray(localLive.process) || localLive.process.length === 0) return []
  // `waiting` is included: replayed snapshot rows can arrive before the next
  // assistant-stream delta flips the phase back to `streaming`.
  if (localLive.state === 'streaming' || localLive.state === 'polling' || localLive.state === 'waiting') {
    return localLive.process
  }
  return []
}

/** True when this card's own channel already produced visible content. */
function localLiveOwnsContent(localLive, cachedProcess, localText) {
  if (localLive && localLive.text) return true
  // Rows without text still own the cell: mixing Host answer text into a card
  // that already shows its own reasoning/tool rows would duplicate the same
  // attempt from two sources.
  const ownsProcess =
    (localLive && Array.isArray(localLive.process) && localLive.process.some(isProcessRow)) ||
    cachedProcess.some(isProcessRow)
  return Boolean(ownsProcess) || localText !== ''
}

/**
 * Display model of one card (M9.3 plan §7.4, revised):
 *
 *   session title
 *   latest user instruction   (full text in a scrollable body, no `你` tag)
 *   latest AI reply           (full text in a separate scrollable body)
 *   two recent files
 *
 * Presentation only: no statistic is derived from any of these strings.
 */
export function cardModel(row, options) {
  const settings = options || {}
  const metric = row && row.metric
  const busy = settings.busy === undefined ? isBusy(row) : Boolean(settings.busy)
  const localLive = settings.localLive && typeof settings.localLive === 'object' ? settings.localLive : null
  const content = cardLiveContent(row, settings)
  const processRows = Array.isArray(content.process) ? content.process : []
  // Keep both message bodies complete; the card gives each body its own
  // scrolling viewport rather than clipping text to a calculated line count.
  const streamed = String(content.text == null ? '' : content.text).replace(/\r\n?/g, '\n')
  const recentlyCompleted = localLive && localLive.state === 'done' ? streamed : ''
  const completedSource = metric ? metric.latestAssistantText || metric.latestAssistantLine : null
  const completed = String(completedSource == null ? '' : completedSource).replace(/\r\n?/g, '\n')
  // Keep the full backend preview in the DOM; the card body scrolls on overflow.
  const userText = metric && metric.latestUserText ? String(metric.latestUserText).replace(/\r\n?/g, '\n') : ''
  const sessionTitle = latestSessionTitle(row)
  let assistantKind = 'empty'
  let assistantText = CARD_AI_FALLBACK
  let assistantLines = [{ kind: 'text', label: '', detail: '', state: 'empty', text: CARD_AI_FALLBACK }]
  if (busy) {
    const lines = assistantPreviewLines(processRows, streamed)
    if (lines.length) {
      assistantKind = 'streaming'
      assistantLines = lines
      assistantText = lines.map((line) => line.text).join('\n')
    } else {
      // Busy already implies reasoning; do not invent a generic "thinking"
      // line. The status spinner and process rows are the only signal.
      assistantKind = 'empty'
      assistantText = ''
      assistantLines = []
    }
  } else if (recentlyCompleted) {
    // The stream just ended: show its beginning until the committed
    // `latestAssistantText` arrives on the next metrics revision.
    assistantKind = 'assistant'
    assistantText = recentlyCompleted
    assistantLines = [{ kind: 'text', label: '', detail: '', state: 'ok', text: recentlyCompleted }]
  } else if (completed) {
    assistantKind = 'assistant'
    assistantText = completed
    assistantLines = [{ kind: 'text', label: '', detail: '', state: 'ok', text: completed }]
  } else if (streamed) {
    // A stream that just ended, before the next metrics poll carries the
    // completed `latestAssistantText`: show its beginning, never the tail.
    assistantKind = 'assistant'
    assistantText = streamed
    assistantLines = [{ kind: 'text', label: '', detail: '', state: 'ok', text: streamed }]
  }
  return {
    busy,
    sessionTitle: sessionTitle || CARD_SESSION_FALLBACK,
    hasSession: Boolean(sessionTitle),
    userKind: userText ? 'user' : 'empty',
    userText: userText || CARD_USER_FALLBACK,
    hasUserText: Boolean(userText),
    assistantKind,
    assistantText,
    assistantLines,
    hasAssistantText: assistantKind === 'assistant' || assistantKind === 'streaming',
    live: Boolean(streamed) || (busy && assistantLines.some((line) => line.kind !== 'text')),
    files: cardFiles(row, 2),
  }
}

/**
 * Fixed-row virtualization window. `count` is the number of ROWS (for grids the
 * caller converts items to rows first), `scrollTop`/`viewport` are pixels.
 * Always returns at least one row when `count > 0` so a not-yet-measured
 * viewport still paints content instead of a blank panel.
 */
export function virtualWindow(input) {
  const source = input || {}
  const rowHeight = Math.max(1, Number(source.rowHeight) || 1)
  const count = Math.max(0, Math.floor(Number(source.count) || 0))
  if (count === 0) return { start: 0, end: 0, offsetY: 0, totalHeight: 0 }
  const scrollTop = Math.max(0, Number(source.scrollTop) || 0)
  const viewport = Math.max(0, Number(source.viewport) || 0)
  const overscan = Math.max(0, Math.floor(Number(source.overscan) || 0))
  const first = Math.floor(scrollTop / rowHeight)
  const visible = viewport > 0 ? Math.ceil(viewport / rowHeight) + 1 : 1
  const start = Math.max(0, Math.min(count, first - overscan))
  const end = Math.max(start, Math.min(count, first + visible + overscan))
  return { start, end, offsetY: start * rowHeight, totalHeight: count * rowHeight }
}

/** Column count for a fixed-width card grid. */
export function gridColumns(width, itemWidth, gap) {
  const item = Math.max(24, Number(itemWidth) || 96)
  const space = Math.max(0, Number(gap) || 0)
  const total = Math.max(0, Number(width) || 0)
  if (total <= 0) return 1
  return Math.max(1, Math.floor((total + space) / (item + space)))
}

/* ------------------------------------------------------------------ */
/* List tree (workspace rows + lazily loaded session rows)             */
/* ------------------------------------------------------------------ */

const MAX_SESSION_DEPTH = 6

/** Session rows use a prefixed selection key so a Session id can never be
 * mistaken for a workspace id in the shared selection array. Workspace keys
 * stay raw for backward compatibility with the M9.1/M9.3 state record. */
export const SESSION_SELECTION_PREFIX = 'session:'

export function workspaceSelectionKey(id) {
  if (id === undefined || id === null || id === '') return ''
  return String(id)
}

export function sessionSelectionKey(id) {
  if (id === undefined || id === null || id === '') return ''
  return SESSION_SELECTION_PREFIX + String(id)
}

/**
 * Split one shared selection key into its kind and raw id. An unprefixed key is
 * a workspace key (the historical persisted shape).
 */
export function parseSelectionKey(key) {
  const value = key === undefined || key === null ? '' : String(key)
  if (!value) return { kind: '', id: '', key: '' }
  if (value.startsWith(SESSION_SELECTION_PREFIX)) {
    const id = value.slice(SESSION_SELECTION_PREFIX.length)
    return { kind: id ? 'session' : '', id, key: value }
  }
  return { kind: 'workspace', id: value, key: value }
}

/** Split a mixed selection into the two action buckets (pure). */
export function splitSelectionKeys(keys) {
  const workspaceIds = []
  const sessionIds = []
  const seenWorkspace = new Set()
  const seenSession = new Set()
  for (const key of Array.isArray(keys) ? keys : []) {
    const parsed = parseSelectionKey(key)
    if (parsed.kind === 'workspace' && !seenWorkspace.has(parsed.id)) {
      seenWorkspace.add(parsed.id)
      workspaceIds.push(parsed.id)
    } else if (parsed.kind === 'session' && !seenSession.has(parsed.id)) {
      seenSession.add(parsed.id)
      sessionIds.push(parsed.id)
    }
  }
  return { workspaceIds, sessionIds }
}

/** A Session is read-only when it is a subagent child of another Session. */
export function isSubagentSession(session) {
  if (!session || typeof session !== 'object') return false
  // An explicit native subagent marker always wins. Native `side` / `rewind`
  // sessions (DSH 0.3.0+) and forked workspace members may carry
  // parentSessionId without being subagents.
  if (session.origin === 'subagent') return true
  if (session.origin === 'side' || session.origin === 'rewind') return false
  if (session.workspaceMember === true) return false
  return Boolean(session.parentSessionId)
}

/** Selectable only for ordinary (workspace-level) Sessions. */
export function isSelectableSession(session) {
  return Boolean(session && session.id) && !isSubagentSession(session)
}

export function sessionSelectionKeyFor(session) {
  return session && session.id ? sessionSelectionKey(session.id) : ''
}

/** Resolve a session's pin rank: authoritative `pinnedIds` array if supplied, else `session.pinned`/`pinnedOrder`. */
export function sessionPinRank(session, pinnedIds) {
  if (!session || isSubagentSession(session)) return null
  const id = String(session.id || session.sessionId || '')
  if (!id) return null
  if (Array.isArray(pinnedIds)) {
    const idx = pinnedIds.indexOf(id)
    return idx >= 0 ? idx : null
  }
  if (session.pinned === true) {
    const order = Number(session.pinnedOrder)
    return Number.isFinite(order) && order >= 0 ? order : 0
  }
  return null
}

/**
 * Group per-workspace session rows for the List tree: pinned ordinary root
 * sessions first (in Host pin order), then remaining parents with their direct
 * children right after them, recursively. Orphans (a parent outside the
 * requested scope) become roots so no session silently disappears.
 */
export function groupSessionRows(sessions, pinnedIds) {
  const list = (Array.isArray(sessions) ? sessions : []).filter((session) => session && session.id)
  const ids = new Set(list.map((session) => String(session.id)))
  const children = new Map()
  for (const session of list) {
    if (!isSubagentSession(session)) continue
    const parent = session.parentSessionId ? String(session.parentSessionId) : ''
    if (!parent || !ids.has(parent) || parent === String(session.id)) continue
    if (!children.has(parent)) children.set(parent, [])
    children.get(parent).push(session)
  }
  const out = []
  const seen = new Set()
  const walk = (session, depth, rootId) => {
    const id = String(session.id)
    if (seen.has(id) || depth > MAX_SESSION_DEPTH) return
    seen.add(id)
    const root = rootId || id
    const subagent = isSubagentSession(session)
    out.push({
      session,
      depth,
      rootId: root,
      subagent,
      pinned: depth === 0 && !subagent && sessionPinRank(session, pinnedIds) !== null,
      hasChildren: (children.get(id) || []).length > 0,
    })
    for (const child of children.get(id) || []) walk(child, depth + 1, root)
  }
  const roots = []
  for (let index = 0; index < list.length; index += 1) {
    const session = list[index]
    const parent = session.parentSessionId ? String(session.parentSessionId) : ''
    if (isSubagentSession(session) && parent && ids.has(parent) && parent !== String(session.id)) continue
    roots.push({ session, index, pinRank: sessionPinRank(session, pinnedIds) })
  }
  roots.sort((left, right) => {
    if (left.pinRank !== null && right.pinRank !== null && left.pinRank !== right.pinRank) {
      return left.pinRank - right.pinRank
    }
    if (left.pinRank !== null && right.pinRank === null) return -1
    if (left.pinRank === null && right.pinRank !== null) return 1
    return left.index - right.index
  })
  for (const entry of roots) {
    walk(entry.session, 0, String(entry.session.id))
  }
  // Cycles (a corrupt parent link) still render once as a root row.
  for (const session of list) {
    if (seen.has(String(session.id))) continue
    walk(session, 0, String(session.id))
  }
  return out
}

/**
 * Flatten the List into a single ordered row list: one row per workspace plus,
 * when expanded, one row per ordinary Session (and explicit loading/empty/error
 * rows so an expanded workspace always explains itself). A normal Session's
 * child Sessions (subagents) stay collapsed until that Session is expanded;
 * subagent rows are read-only leaves and can never be expanded themselves.
 * Each row carries its height so the virtualizer can account for the expanded
 * session rows.
 */
export function flattenListItems(rows, expandedIds, sessionsById, options) {
  const settings = options || {}
  const workspaceHeight = Math.max(1, Number(settings.workspaceHeight) || 30)
  const sessionHeight = Math.max(1, Number(settings.sessionHeight) || 26)
  const pinnedIds = Array.isArray(settings.pinnedIds) ? settings.pinnedIds : null
  const expanded =
    expandedIds instanceof Set ? expandedIds : new Set((Array.isArray(expandedIds) ? expandedIds : []).map(String))
  const expandedSessions =
    options && options.expandedSessionIds instanceof Set
      ? options.expandedSessionIds
      : new Set((Array.isArray(options && options.expandedSessionIds) ? options.expandedSessionIds : []).map(String))
  const byWorkspace = sessionsById && typeof sessionsById === 'object' ? sessionsById : {}
  const items = []
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || row.id === undefined || row.id === null) continue
    const id = String(row.id)
    const isExpanded = expanded.has(id)
    items.push({
      kind: 'workspace',
      key: 'ws:' + id,
      id,
      row,
      expanded: isExpanded,
      selectable: true,
      height: workspaceHeight,
    })
    if (!isExpanded) continue
    const entry = byWorkspace[id]
    const status = entry && typeof entry === 'object' ? entry.status : 'idle'
    const hasCachedSessions = Boolean(entry && Array.isArray(entry.sessions) && entry.sessions.length > 0)
    const pushNotice = (kind, text) =>
      items.push({
        kind,
        key: kind + ':' + id,
        workspaceId: id,
        text,
        height: sessionHeight,
      })
    if (status === 'error' && !hasCachedSessions) {
      pushNotice('session-error', '会话统计加载失败：' + String((entry && entry.error) || '未知错误'))
      continue
    }
    if (status !== 'ready' && !hasCachedSessions) {
      pushNotice('session-loading', '正在加载会话…')
      continue
    }
    const grouped = groupSessionRows(entry.sessions, pinnedIds)
    if (grouped.length === 0) {
      pushNotice('session-empty', '没有会话')
      continue
    }
    for (const item of grouped) {
      const session = item.session
      const sessionId = String(session.id)
      const subagent = item.subagent
      // Ordinary sessions are the workspace-level rows. Their subagent
      // children are folded by default and only appear when the ordinary
      // Session is expanded. Subagent rows never expose their own children.
      if (subagent && !expandedSessions.has(item.rootId)) continue
      const canExpand = !subagent && item.hasChildren
      items.push({
        kind: 'session',
        key: 'session:' + sessionId,
        workspaceId: id,
        session,
        depth: item.depth,
        rootId: item.rootId,
        subagent,
        pinned: Boolean(item.pinned),
        selectable: !subagent,
        expandable: canExpand,
        expanded: canExpand && expandedSessions.has(sessionId),
        selectionKey: subagent ? null : sessionSelectionKey(sessionId),
        height: sessionHeight,
      })
    }
  }
  return items
}

/** Remove workspace expansion ids whose workspace vanished from the view. */
export function pruneWorkspaceExpansion(expandedIds, rows) {
  const alive = new Set((Array.isArray(rows) ? rows : []).map((row) => String(row && row.id)))
  let changed = false
  const next = new Set()
  for (const id of expandedIds instanceof Set ? expandedIds : Array.isArray(expandedIds) ? expandedIds : []) {
    const key = String(id)
    if (alive.has(key)) next.add(key)
    else changed = true
  }
  return changed ? next : expandedIds
}

/**
 * Remove Session expansion ids that are no longer ordinary Sessions with
 * children in the current session snapshot (filter/archive scope changes,
 * archived rows, vanished Sessions).
 */
export function pruneSessionExpansion(expandedIds, sessionsById) {
  const valid = new Set()
  const byWorkspace = sessionsById && typeof sessionsById === 'object' ? sessionsById : {}
  for (const key of Object.keys(byWorkspace)) {
    const entry = byWorkspace[key]
    if (!entry || entry.status !== 'ready') continue
    for (const item of groupSessionRows(entry.sessions)) {
      if (!item.subagent && item.hasChildren) valid.add(String(item.session.id))
    }
  }
  let changed = false
  const next = new Set()
  for (const id of expandedIds instanceof Set ? expandedIds : Array.isArray(expandedIds) ? expandedIds : []) {
    const value = String(id)
    if (valid.has(value)) next.add(value)
    else changed = true
  }
  return changed ? next : expandedIds
}

/** Drop selected keys that no longer resolve to a visible actionable row. */
export function pruneSelectionKeys(keys, rows, sessionsById) {
  const current = Array.isArray(keys) ? keys.map(String) : []
  const workspaceIds = new Set((Array.isArray(rows) ? rows : []).map((row) => String(row && row.id)))
  const selectableSessions = new Set()
  const pendingSessions = new Set()
  let hasReadySessions = false
  const byWorkspace = sessionsById && typeof sessionsById === 'object' ? sessionsById : {}
  for (const key of Object.keys(byWorkspace)) {
    const entry = byWorkspace[key]
    if (!entry) continue
    if (entry.status !== 'ready') {
      // A forced refresh replaces a ready entry with `loading` while keeping
      // the previous rows. Those Session ids are still in flight, not invalid.
      for (const session of Array.isArray(entry.sessions) ? entry.sessions : []) {
        if (session && session.id) pendingSessions.add(String(session.id))
      }
      continue
    }
    hasReadySessions = true
    // A Session whose workspace is filtered/removed is no longer actionable.
    if (!workspaceIds.has(String(key))) continue
    for (const session of Array.isArray(entry.sessions) ? entry.sessions : []) {
      if (isSelectableSession(session)) selectableSessions.add(String(session.id))
    }
  }
  const out = []
  const seen = new Set()
  let changed = false
  for (const key of current) {
    const parsed = parseSelectionKey(key)
    let keep = false
    if (parsed.kind === 'workspace') keep = workspaceIds.has(parsed.id)
    // A restored Session selection can exist before the lazy workspaceSessions
    // reply; keep it until at least one ready snapshot can prove it invalid.
    else if (parsed.kind === 'session') {
      keep = !hasReadySessions || selectableSessions.has(parsed.id) || pendingSessions.has(parsed.id)
    }
    if (!keep) {
      changed = true
      continue
    }
    if (seen.has(parsed.key)) {
      changed = true
      continue
    }
    seen.add(parsed.key)
    out.push(parsed.key)
  }
  return changed ? out : keys
}

/** The display order of actionable rows for Shift selection. */
export function orderedSelectionKeys(mode, rows, listItems) {
  if (mode === 'list' && Array.isArray(listItems)) {
    const out = []
    for (const item of listItems) {
      if (item.kind === 'workspace') out.push(String(item.id))
      else if (item.kind === 'session' && item.selectable && item.selectionKey) out.push(item.selectionKey)
    }
    return out
  }
  return (Array.isArray(rows) ? rows : []).map((row) => String(row && row.id)).filter(Boolean)
}

/**
 * Convert a viewport pointer position into content coordinates. The marquee
 * must keep this origin while the container scrolls; otherwise every hit above
 * or to the left of the current viewport is lost.
 */
export function contentPoint(clientX, clientY, bounds, scrollLeft, scrollTop) {
  const box = bounds || {}
  return {
    x: (Number(clientX) || 0) - (Number(box.left) || 0) + (Number(scrollLeft) || 0),
    y: (Number(clientY) || 0) - (Number(box.top) || 0) + (Number(scrollTop) || 0),
  }
}

/**
 * Clip the visual marquee rectangle to the content box (and below the sticky
 * header). Returns viewport coordinates plus per-edge border widths so the
 * edges that scrolled out of view disappear instead of painting over the
 * toolbar.
 */
export function clipMarqueeBox(originView, currentView, bounds, topInset) {
  const area = bounds || {}
  const left = Math.min(originView.x, currentView.x)
  const top = Math.min(originView.y, currentView.y)
  const right = Math.max(originView.x, currentView.x)
  const bottom = Math.max(originView.y, currentView.y)
  const minLeft = Number(area.left) || 0
  const minTop = (Number(area.top) || 0) + Math.max(0, Number(topInset) || 0)
  const maxRight = Number.isFinite(Number(area.right)) ? Number(area.right) : minLeft + (Number(area.width) || 0)
  const maxBottom = Number.isFinite(Number(area.bottom)) ? Number(area.bottom) : minTop + (Number(area.height) || 0)
  const clippedLeft = Math.max(left, minLeft)
  const clippedTop = Math.max(top, minTop)
  const clippedRight = Math.min(right, maxRight)
  const clippedBottom = Math.min(bottom, maxBottom)
  return {
    left: clippedLeft,
    top: clippedTop,
    width: Math.max(0, clippedRight - clippedLeft),
    height: Math.max(0, clippedBottom - clippedTop),
    visible: clippedRight > clippedLeft && clippedBottom > clippedTop,
    borderLeft: originView.x < minLeft ? 0 : 1,
    borderRight: originView.x > maxRight ? 0 : 1,
    borderTop: originView.y < minTop ? 0 : 1,
    borderBottom: originView.y > maxBottom ? 0 : 1,
  }
}

/**
 * Virtual window over rows with per-row heights. `tops` lets the renderer place
 * absolute rows without re-summing heights. Always returns at least one row for
 * a non-empty list so a not-yet-measured viewport paints content.
 */
export function virtualRows(items, input) {
  const list = Array.isArray(items) ? items : []
  const source = input || {}
  const count = list.length
  const tops = new Array(count)
  let totalHeight = 0
  for (let index = 0; index < count; index += 1) {
    tops[index] = totalHeight
    totalHeight += Math.max(1, Number(list[index] && list[index].height) || 1)
  }
  if (count === 0) return { start: 0, end: 0, offsetY: 0, totalHeight: 0, tops: [] }
  const scrollTop = Math.max(0, Number(source.scrollTop) || 0)
  const viewport = Math.max(0, Number(source.viewport) || 0)
  const overscan = Math.max(0, Math.floor(Number(source.overscan) || 0))
  let first = 0
  while (first < count - 1 && tops[first] + list[first].height <= scrollTop) first += 1
  let lastExclusive = first + 1
  const bottom = scrollTop + viewport
  while (lastExclusive < count && tops[lastExclusive] < bottom) lastExclusive += 1
  const start = Math.max(0, first - overscan)
  const end = Math.min(count, Math.max(start + 1, lastExclusive + overscan))
  return { start, end, offsetY: tops[start] || 0, totalHeight, tops }
}

/* ------------------------------------------------------------------ */
/* viewport layout: one geometry function for the three centre modes    */
/* ------------------------------------------------------------------ */

/**
 * Rows painted beyond the visible window. List rows are cheap; card/grid cells
 * already carry pre-rendered assistant text, so they over-render fewer rows.
 */
const LIST_OVERSCAN = 8
const GRID_OVERSCAN = 2

/**
 * Virtual layout for the List / Grid / Card centre modes.
 *
 * The caller owns measurement and pixel policy: `viewport` is the measured
 * `{ width, height, scrollTop }` state, `usableWidth`/`usableHeight` its padded
 * geometry, `cardScale` the user's zoom and the `*Width`/`*Height`/`*Gap`
 * fields the panel's WM_* constants. Only the three centre modes exist; an
 * unknown `mode` lays out as Grid.
 *
 * Returns the same shape for every mode so the renderer stays branch-free:
 *   mode, startIndex, endIndex, items, tops, columns, itemWidth, itemHeight,
 *   gap, rowHeight, totalHeight.
 * `tops` is the absolute row offset table in List and `null` in Grid/Card,
 * where `startIndex % columns` and `rowHeight` place each cell.
 *
 * `gridColumns` / `virtualRows` / `virtualWindow` default to this module's
 * helpers and are injectable so the degenerate branches (zero columns, empty
 * window) stay testable without a browser.
 */
export function managerLayout(input) {
  const source = input || {}
  const mode = source.mode === 'list' || source.mode === 'card' ? source.mode : 'grid'
  const rows = Array.isArray(source.rows) ? source.rows : []
  const listItems = Array.isArray(source.listItems) ? source.listItems : []
  const viewport = source.viewport || {}
  const scrollTop = Math.max(0, Number(viewport.scrollTop) || 0)
  const usableWidth = Math.max(0, Number(source.usableWidth) || 0)
  const usableHeight = Math.max(0, Number(source.usableHeight) || 0)
  const cardScale = Number.isFinite(Number(source.cardScale)) ? Number(source.cardScale) : 1
  const measureColumns = typeof source.gridColumns === 'function' ? source.gridColumns : gridColumns
  const measureRowWindow = typeof source.virtualRows === 'function' ? source.virtualRows : virtualRows
  const measureWindow = typeof source.virtualWindow === 'function' ? source.virtualWindow : virtualWindow

  if (mode === 'list') {
    const listRowHeight = Math.max(1, Number(source.listRowHeight) || 1)
    const win = measureRowWindow(listItems, {
      scrollTop,
      viewport: usableHeight,
      overscan: LIST_OVERSCAN,
    })
    return {
      mode,
      startIndex: win.start,
      endIndex: win.end,
      items: listItems.slice(win.start, win.end),
      tops: win.tops,
      columns: 1,
      itemWidth: usableWidth,
      itemHeight: listRowHeight,
      gap: 0,
      rowHeight: listRowHeight,
      totalHeight: win.totalHeight,
    }
  }

  const card = mode === 'card'
  const itemWidth = card
    ? Math.max(0, Number(source.cardWidth) || 0) * cardScale
    : Math.max(0, Number(source.gridItemWidth) || 0)
  const itemHeight = card
    ? Math.max(0, Number(source.cardHeight) || 0) * cardScale
    : Math.max(0, Number(source.gridRowHeight) || 0)
  const gap = card ? Math.max(0, Number(source.cardGap) || 0) : Math.max(0, Number(source.gridGap) || 0)
  const rowHeight = itemHeight + gap
  const columns = measureColumns(usableWidth, itemWidth, gap)
  const rowCount = columns > 0 ? Math.ceil(rows.length / columns) : 0
  const win = measureWindow({
    scrollTop,
    viewport: usableHeight,
    rowHeight,
    count: rowCount,
    overscan: GRID_OVERSCAN,
  })
  // The window is expressed in rows; items are clipped to the real list so the
  // last row never yields past-the-end indices.
  const startIndex = Math.min(rows.length, win.start * columns)
  const endIndex = Math.min(rows.length, win.end * columns)
  return {
    mode,
    startIndex,
    endIndex,
    items: rows.slice(startIndex, endIndex),
    tops: null,
    columns,
    itemWidth,
    itemHeight,
    gap,
    rowHeight,
    totalHeight: win.totalHeight,
  }
}

/* ------------------------------------------------------------------ */
/* selection                                                           */
/* ------------------------------------------------------------------ */

/** Replace the selection with one id. */
export function selectOnly(id) {
  const value = id === undefined || id === null || id === '' ? '' : String(id)
  return value ? { ids: [value], anchor: value } : { ids: [], anchor: null }
}

/** Ctrl-click: toggle one id, keeping the clicked id as the range anchor. */
export function toggleSelection(ids, anchor, id) {
  const value = id === undefined || id === null || id === '' ? '' : String(id)
  const current = Array.isArray(ids) ? ids.map(String) : []
  if (!value) return { ids: current, anchor: anchor === undefined ? null : anchor }
  if (current.includes(value)) {
    const next = current.filter((item) => item !== value)
    return { ids: next, anchor: next.length > 0 ? (next.includes(anchor) ? anchor : next[next.length - 1]) : null }
  }
  return { ids: current.concat([value]), anchor: value }
}

/** Shift-click: select the inclusive range in display order. */
export function rangeSelection(ids, anchor, id, orderedIds) {
  const order = Array.isArray(orderedIds) ? orderedIds.map(String) : []
  const value = id === undefined || id === null || id === '' ? '' : String(id)
  if (!value || order.length === 0) return selectOnly(value)
  const from = order.indexOf(anchor === undefined || anchor === null ? '' : String(anchor))
  const to = order.indexOf(value)
  if (from < 0 || to < 0) return selectOnly(value)
  const low = Math.min(from, to)
  const high = Math.max(from, to)
  return { ids: order.slice(low, high + 1), anchor: order[from] }
}

/** Resolve one item click (plain / ctrl / shift) into the next selection. */
export function selectionAfterClick(selection, id, modifiers, orderedIds) {
  const current = selection || { ids: [], anchor: null }
  const flags = modifiers || {}
  if (flags.shiftKey) return rangeSelection(current.ids, current.anchor, id, orderedIds)
  if (flags.ctrlKey || flags.metaKey) return toggleSelection(current.ids, current.anchor, id)
  return selectOnly(id)
}

/**
 * Ids whose rectangle overlaps the marquee box. Rectangles must already be in
 * viewport coordinates; an edge-touching pair does not count as a hit.
 */
export function selectionFromBox(rects, box) {
  const list = Array.isArray(rects) ? rects : []
  const area = box || {}
  const left = Number(area.left)
  const top = Number(area.top)
  const right = Number(area.right)
  const bottom = Number(area.bottom)
  if (![left, top, right, bottom].every((value) => Number.isFinite(value))) return []
  const hits = []
  for (const rect of list) {
    if (!rect || !rect.id) continue
    if (!(Number(rect.right) > left && Number(rect.left) < right)) continue
    if (!(Number(rect.bottom) > top && Number(rect.top) < bottom)) continue
    hits.push(String(rect.id))
  }
  return hits
}

/* ------------------------------------------------------------------ */
/* drag                                                               */
/* ------------------------------------------------------------------ */

/** The workspace drag reference object (M9.5 will consume this). */
export function workspaceReference(row) {
  if (!row) return null
  const metric = row.metric || {}
  const status = metric.status || null
  return {
    kind: 'workspace',
    id: String(row.id),
    path: String(row.path || metric.path || ''),
    title: workspaceName(row),
    sessionCount:
      typeof metric.sessionCount === 'number' && Number.isFinite(metric.sessionCount) ? metric.sessionCount : null,
    // The workspace's currently running Session (falling back to the newest
    // Session on an older Host). M9.5 may map this onto the AI manager reference.
    activeSessionId: activeSessionId(row),
    busy: Boolean(status && status.busy === true),
  }
}

/**
 * dataTransfer payload for a workspace drag. A single-item drag is also a valid
 * reference object (kind/id/path/title/sessionCount/activeSessionId), while a
 * multi-selection carries every reference plus the count.
 */
export function workspaceDragPayload(rows, ids, anchorId) {
  const wanted = Array.isArray(ids) ? ids.map(String) : []
  const list = Array.isArray(rows) ? rows : []
  const picked = []
  for (const id of wanted) {
    const row = list.find((item) => item && String(item.id) === id)
    if (row) picked.push(workspaceReference(row))
  }
  if (picked.length === 0) return null
  const anchor = anchorId === undefined || anchorId === null ? null : String(anchorId)
  const primary = picked.find((item) => item.id === anchor) || picked[0]
  return {
    kind: 'workspace',
    id: primary.id,
    path: primary.path,
    title: primary.title,
    sessionCount: primary.sessionCount,
    activeSessionId: primary.activeSessionId,
    count: picked.length,
    ids: picked.map((item) => item.id),
    items: picked,
  }
}

/** `text/plain` companion for the drag: one workspace path per line. */
export function workspaceDragText(payload) {
  if (!payload || !Array.isArray(payload.items)) return ''
  return payload.items
    .map((item) => item.path)
    .filter(Boolean)
    .join('\n')
}

/* ------------------------------------------------------------------ */
/* Session references + mixed selection drag payload                  */
/* ------------------------------------------------------------------ */

/** The explicit Session drag reference object. */
export function sessionReference(session, workspaceId) {
  if (!session || !session.id) return null
  const id = String(session.id)
  return {
    kind: 'session',
    sessionId: id,
    id,
    workspaceId: workspaceId === undefined || workspaceId === null ? null : String(workspaceId),
    title: String(session.title || id),
    archived: session.archived === true,
    activeSessionId: session.activeSessionId ? String(session.activeSessionId) : null,
    // Kept on the reference so the action layer can defensively re-check the
    // subagent boundary even if a future caller bypasses the view planner.
    parentSessionId: session.parentSessionId ? String(session.parentSessionId) : null,
    origin: session.origin === 'subagent' ? 'subagent' : null,
    workspaceMember: session.workspaceMember === true,
  }
}

/** Flatten every loaded workspace's sessions into `id -> {session, workspaceId}`. */
export function sessionIndex(sessionsById) {
  const index = new Map()
  const byWorkspace = sessionsById && typeof sessionsById === 'object' ? sessionsById : {}
  for (const workspaceId of Object.keys(byWorkspace)) {
    const entry = byWorkspace[workspaceId]
    if (!entry || entry.status !== 'ready') continue
    for (const session of Array.isArray(entry.sessions) ? entry.sessions : []) {
      if (!session || !session.id || index.has(String(session.id))) continue
      index.set(String(session.id), { session, workspaceId })
    }
  }
  return index
}

/** Build the dataTransfer payload for an arbitrary mixed selection. */
export function selectionDragPayload(rows, sessionsById, keys, anchorKey) {
  const wanted = (Array.isArray(keys) ? keys : []).map(String)
  if (wanted.length === 0) return null
  const workspaceIds = []
  const sessionIds = []
  for (const key of wanted) {
    const parsed = parseSelectionKey(key)
    if (parsed.kind === 'workspace') workspaceIds.push(parsed.id)
    else if (parsed.kind === 'session') sessionIds.push(parsed.id)
  }
  const workspacePayload = workspaceDragPayload(rows, workspaceIds, anchorKey)
  const index = sessionIndex(sessionsById)
  const sessions = []
  for (const sessionId of sessionIds) {
    const found = index.get(sessionId)
    if (!found || isSubagentSession(found.session)) continue
    const reference = sessionReference(found.session, found.workspaceId)
    if (reference) sessions.push(reference)
  }
  const items = (workspacePayload ? workspacePayload.items : []).concat(sessions)
  if (items.length === 0) return null
  const anchor = anchorKey === undefined || anchorKey === null ? '' : String(anchorKey)
  if (sessions.length === 0) return workspacePayload
  if (workspacePayload) {
    return {
      kind: 'mixed',
      count: items.length,
      ids: (workspacePayload.ids || []).concat(sessions.map((item) => item.sessionId)),
      items,
      workspaces: workspacePayload.items,
      sessions,
      workspaceCount: workspacePayload.items.length,
      sessionCount: sessions.length,
    }
  }
  const primary =
    (anchor.startsWith(SESSION_SELECTION_PREFIX)
      ? sessions.find((item) => item.sessionId === anchor.slice(SESSION_SELECTION_PREFIX.length))
      : null) || sessions[0]
  return {
    kind: 'session',
    id: primary.sessionId,
    sessionId: primary.sessionId,
    workspaceId: primary.workspaceId,
    title: primary.title,
    archived: primary.archived,
    activeSessionId: primary.activeSessionId,
    count: sessions.length,
    ids: sessions.map((item) => item.sessionId),
    items: sessions,
  }
}

/** `text/plain` companion for a mixed/session drag. */
export function selectionDragText(payload) {
  if (!payload || !Array.isArray(payload.items)) return ''
  const workspaceText = workspaceDragText(payload)
  if (payload.kind === 'workspace') return workspaceText
  const sessionText = payload.items
    .filter((item) => item && item.kind === 'session')
    .map((item) => item.sessionId)
    .filter(Boolean)
  if (workspaceText) return [workspaceText].concat(sessionText).filter(Boolean).join('\n')
  return sessionText.join('\n')
}

/**
 * Resolve a mixed selection into actionable delete/archive targets. Subagent
 * Sessions never enter either bucket; stale keys are dropped. Workspaces are
 * resolved against the current rows so a filtered-out selection cannot delete a
 * hidden workspace by accident.
 */
export function deleteSelectionPlan(keys, rows, sessionsById) {
  const { workspaceIds, sessionIds } = splitSelectionKeys(keys)
  const workspaceSet = new Set(workspaceIds)
  const workspaces = (Array.isArray(rows) ? rows : []).filter((row) => row && workspaceSet.has(String(row.id)))
  const index = sessionIndex(sessionsById)
  const sessions = []
  for (const sessionId of sessionIds) {
    const found = index.get(sessionId)
    if (!found || isSubagentSession(found.session)) continue
    const reference = sessionReference(found.session, found.workspaceId)
    if (reference) sessions.push(reference)
  }
  return {
    workspaceIds: workspaces.map((row) => String(row.id)),
    workspaces,
    sessionIds: sessions.map((item) => item.sessionId),
    sessions,
  }
}

/* ------------------------------------------------------------------ */
/* data merge                                                          */
/* ------------------------------------------------------------------ */

/**
 * Merge a metrics response into the previous list.
 * `workspaces` is the complete requested set, so an unchanged response keeps the
 * previous list, and a fresh response replaces it (removed workspaces vanish).
 */
export function mergeMetricList(previous, response) {
  const list = Array.isArray(previous) ? previous : []
  if (!response || typeof response !== 'object' || response.unchanged === true) return list
  if (!Array.isArray(response.workspaces)) return list
  return response.workspaces.filter((entry) => entry && typeof entry.id === 'string' && entry.id)
}

/**
 * Merge a cards response into the previous id -> card map. Only the requested
 * ids are replaced, so scrolling back to a card does not refetch it. The map is
 * bounded (`MAX_CARDS`) by insertion order; the oldest card is evicted first.
 */
export const MAX_CARDS = 240

export function mergeCardMap(previous, response, limit) {
  const cap = Math.max(1, Number(limit) || MAX_CARDS)
  const map = previous && typeof previous === 'object' ? Object.assign({}, previous) : {}
  if (!response || typeof response !== 'object' || response.unchanged === true) return map
  const list = Array.isArray(response.cards) ? response.cards : []
  for (const card of list) {
    if (!card || typeof card.id !== 'string' || !card.id) continue
    delete map[card.id]
    map[card.id] = card
  }
  const keys = Object.keys(map)
  if (keys.length > cap) {
    for (const key of keys.slice(0, keys.length - cap)) delete map[key]
  }
  return map
}

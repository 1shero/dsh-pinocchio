// M9.3 workspace supervisor: pure formatting/model/selection/drag helpers, the
// batch data source, the live assistant line channel and the three centre modes
// rendered with a minimal hook runtime (no browser, no Host RPC).
import {
  EMPTY_METRIC,
  formatCountLabel,
  formatDurationMs,
  formatFullTime,
  formatMetricByKey,
  formatMetricCount,
  formatMetricTokens,
  formatRelativeTime,
  formatTimeSpanMs,
  statusLabel,
} from '../src/supervisor/workspace-manager-format.js'
import {
  CARD_AI_FALLBACK,
  CARD_AI_LINES,
  CARD_AI_MAX,
  CARD_SESSION_FALLBACK,
  CARD_USER_FALLBACK,
  MAX_CARDS,
  WORKSPACE_LIST_COLUMNS,
  WORKSPACE_SORT_KEYS,
  activeSessionId,
  assistantPreviewLines,
  cardFiles,
  compareRows,
  defaultSortDir,
  filterRows,
  flattenListItems,
  gridColumns,
  groupSessionRows,
  isBusy,
  isSubagentSession,
  joinWorkspaces,
  latestLineOf,
  latestSessionId,
  latestSessionTitle,
  liveTargets,
  managerLayout,
  matchesQuery,
  mergeCardMap,
  mergeMetricList,
  metricCellText,
  cardLiveContent,
  cardModel,
  rangeSelection,
  selectionAfterClick,
  selectionDragPayload,
  selectionDragText,
  selectionFromBox,
  selectOnly,
  sessionReference,
  sessionSelectionKey,
  singleLine,
  sortRows,
  splitSelectionKeys,
  statusPoint,
  toggleSelection,
  twoLineStart,
  virtualRows,
  virtualWindow,
  workspaceDragPayload,
  workspaceDragText,
  workspaceReference,
} from '../src/supervisor/workspace-manager-model.js'
import {
  clipMarqueeBox,
  contentPoint,
  deleteSelectionPlan,
  orderedSelectionKeys,
  pruneSessionExpansion,
  pruneSelectionKeys,
  pruneWorkspaceExpansion,
} from '../src/supervisor/workspace-manager-model.js'
import {
  COLUMN_MAX_WIDTH,
  COLUMN_MIN_WIDTH,
  WORKSPACE_COLUMNS_KEY,
  columnDef,
  columnMinWidth,
  columnTemplate,
  defaultColumnState,
  isColumnVisible,
  loadColumnState,
  moveColumn,
  resizeColumn,
  sanitizeColumnState,
  saveColumnState,
  toggleColumn,
  visibleColumnKeys,
} from '../src/supervisor/workspace-manager-columns.js'
import { emptyUnreadState, hasTransientUnread, nextUnreadState } from '../src/supervisor/workspace-manager-unread.js'
import {
  WORKSPACE_MANAGER_SEEN_KEY,
  isReplyUnread,
  loadSeenMap,
  markWorkspaceSeen,
  sanitizeSeenMap,
  saveSeenMap,
  seenSeqFor,
} from '../src/supervisor/workspace-manager-seen.js'
import {
  WM_POLL_HIDDEN_MS,
  WM_POLL_VISIBLE_MS,
  createWorkspaceDatasetSource,
} from '../src/supervisor/workspace-manager-data.js'
import {
  LIVE_MAX_STREAMS,
  LIVE_THROTTLE_MS,
  createWorkspaceLiveLines,
} from '../src/supervisor/workspace-manager-realtime.js'
import {
  ASSISTANT_TEXT_MAX,
  eventAssistantText,
  snapshotAssistantText,
  textFromCompactStream,
} from '../src/ai/assistant-text.js'
import {
  PROCESS_DETAIL_MAX,
  attemptAnswer,
  attemptHasContent,
  attemptProcessRows,
  applyProcessEvent,
  applyStreamFrame,
  emptyAttempt,
  formatProcessLine,
  parseCompactAttempt,
  replayAttemptRecords,
  resetAttempt,
} from '../src/ai/process-rows.js'
import {
  WM_CARD_GAP,
  WM_CARD_HEIGHT,
  WM_CARD_WIDTH,
  WM_GRID_GAP,
  WM_GRID_ITEM_WIDTH,
  WM_GRID_ROW_HEIGHT,
  WM_LIST_ROW_HEIGHT,
  WM_LIST_SESSION_ROW_HEIGHT,
  WM_MODE_LABELS,
  createWorkspaceSupervisorView,
} from '../src/supervisor/workspace-manager-view.js'
import { createWorkspaceActions } from '../src/desktop/workspace-actions.js'

let passed = 0
const failures = []
function check(name, condition, detail) {
  if (condition) {
    passed += 1
    return
  }
  failures.push(name + (detail === undefined ? '' : ' — ' + JSON.stringify(detail)))
}

const NOW = 1700000000000
const h = (type, props, ...children) => ({ type, props: props || {}, children: children.flat() })

function memoryStorage(initial) {
  const values = new Map(Object.entries(initial || {}))
  return {
    getItem: (key) => (values.has(key) ? values.get(key) : null),
    setItem: (key, value) => {
      values.set(key, String(value))
    },
    values,
  }
}

/* ------------------------------------------------------------------ */
/* formatting: null is never zero                                      */
/* ------------------------------------------------------------------ */

check('empty-metric', EMPTY_METRIC === '—')
check(
  'count-null',
  formatMetricCount(null) === '—' &&
    formatMetricCount(undefined) === '—' &&
    formatMetricCount('3') === '—' &&
    formatMetricCount(NaN) === '—',
)
check('count-zero-stays-zero', formatMetricCount(0) === '0')
check('count-grouped', formatMetricCount(1234567) === '1,234,567')
check('tokens-null', formatMetricTokens(null) === '—')
check('tokens-zero', formatMetricTokens(0) === '0')
check('tokens-grouped', formatMetricTokens(9876543) === '9,876,543')
check('duration-null', formatDurationMs(null) === '—' && formatTimeSpanMs(undefined) === '—')
check('duration-zero', formatDurationMs(0) === '0ms')
check('duration-ms', formatDurationMs(820) === '820ms')
check('duration-seconds', formatDurationMs(1200) === '1.2s' && formatDurationMs(12000) === '12s')
check('duration-minutes', formatDurationMs(65000) === '1m 05s')
check('duration-hours', formatDurationMs(3 * 3600000 + 5 * 60000) === '3h 5m')
check('span-uses-duration', formatTimeSpanMs(90000) === '1m 30s')

check('relative-null', formatRelativeTime(null, NOW) === '—' && formatRelativeTime(0, NOW) === '—')
check('relative-just-now', formatRelativeTime(NOW - 30000, NOW) === '刚刚')
check('relative-minutes', formatRelativeTime(NOW - 5 * 60000, NOW) === '5 分钟前')
check('relative-hours', formatRelativeTime(NOW - 3 * 3600000, NOW) === '3 小时前')
check('relative-days', formatRelativeTime(NOW - 5 * 86400000, NOW) === '5 天前')
check(
  'relative-date',
  (() => {
    const stamp = new Date(NOW - 90 * 86400000)
    const pad = (part) => String(part).padStart(2, '0')
    const expected = stamp.getFullYear() + '-' + pad(stamp.getMonth() + 1) + '-' + pad(stamp.getDate())
    return formatRelativeTime(NOW - 90 * 86400000, NOW) === expected
  })(),
)
check('full-time-null', formatFullTime(null) === '—')
check('full-time-shape', /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(formatFullTime(NOW)))
check(
  'status-labels',
  statusLabel('pending') === '需处理' &&
    statusLabel('busy') === '运行中' &&
    statusLabel('unread') === '有新回复' &&
    statusLabel('none') === '空闲',
)
check('count-label', formatCountLabel(3) === '3 个工作区')

/* ------------------------------------------------------------------ */
/* List metric cells: one key table + one pending/missing rule         */
/* ------------------------------------------------------------------ */

const metricRow = (metric) => ({ id: 'w', metric })

check(
  'metric-by-key-counts',
  formatMetricByKey('fileCount', 3) === '3' &&
    formatMetricByKey('sessionCount', 12) === '12' &&
    formatMetricByKey('turnCount', 1234) === '1,234' &&
    formatMetricByKey('subagentCount', 2) === '2',
)
check(
  'metric-by-key-tokens-duration-span',
  formatMetricByKey('totalTokens', 9876543) === '9,876,543' &&
    formatMetricByKey('modelDurationMs', 820) === '820ms' &&
    formatMetricByKey('timeSpanMs', 90000) === '1m 30s',
)
check(
  'metric-by-key-missing-and-unknown',
  formatMetricByKey('turnCount', null) === EMPTY_METRIC &&
    formatMetricByKey('turnCount', undefined) === EMPTY_METRIC &&
    formatMetricByKey('notAColumn', 3) === EMPTY_METRIC,
)
// `updatedAt` needs the render clock, so it is view-owned and never formatted
// through the metric table.
check('metric-by-key-updated-at-is-view-owned', formatMetricByKey('updatedAt', NOW) === EMPTY_METRIC)

check(
  'metric-cell-value',
  metricCellText(metricRow({ fileCount: 3, totalTokens: 0 }), 'fileCount') === '3' &&
    metricCellText(metricRow({ totalTokens: 0 }), 'totalTokens') === '0' &&
    metricCellText(metricRow({ modelDurationMs: 1500 }), 'modelDurationMs') === '1.5s',
)
check(
  'metric-cell-pending-wins',
  metricCellText(metricRow({ turnCount: 4, pending: { turns: true } }), 'turnCount') === '…' &&
    metricCellText(metricRow({ fileCount: 0, pending: { files: true } }), 'fileCount') === '…' &&
    metricCellText(metricRow({ pending: { timeSpan: true } }), 'timeSpanMs') === '…',
)
check(
  'metric-cell-pending-other-column',
  metricCellText(metricRow({ fileCount: 3, pending: { turns: true } }), 'fileCount') === '3',
)
check(
  'metric-cell-missing',
  metricCellText(metricRow({}), 'fileCount') === EMPTY_METRIC &&
    metricCellText(metricRow({ fileCount: null }), 'fileCount') === EMPTY_METRIC &&
    metricCellText({ id: 'w' }, 'fileCount') === EMPTY_METRIC &&
    metricCellText(null, 'fileCount') === EMPTY_METRIC,
)
check(
  'metric-cell-updated-at-is-view-owned',
  metricCellText(metricRow({ updatedAt: NOW }), 'updatedAt') === EMPTY_METRIC,
)
// Expanded session rows hand their statistics in through the same carrier.
check(
  'metric-cell-session-carrier',
  metricCellText({ metric: { turnCount: 2, totalTokens: 15, timeSpanMs: 1000 } }, 'turnCount') === '2' &&
    metricCellText({ metric: { turnCount: 2, totalTokens: 15 } }, 'totalTokens') === '15' &&
    metricCellText({ metric: { timeSpanMs: 1000 } }, 'timeSpanMs') === '1.0s' &&
    metricCellText({ metric: { turnCount: null } }, 'turnCount') === EMPTY_METRIC,
)

/* ------------------------------------------------------------------ */
/* rows, sorting, filtering                                            */
/* ------------------------------------------------------------------ */

const METRICS = [
  {
    id: 'w1',
    path: 'D:\\a',
    title: 'Alpha',
    updatedAt: NOW - 60000,
    fileCount: 3,
    sessionCount: 2,
    subagentCount: 1,
    turnCount: 4,
    totalTokens: 1234,
    modelDurationMs: 5000,
    timeSpanMs: 60000,
    latestSession: { id: 's1', title: '会话一' },
    latestUserText: '修一下',
    latestAssistantLine: '已完成',
    latestAssistantText: '已完成\n\n第二段说明',
    status: { busy: false, pending: false, unread: false, replySeq: 5000 },
    pending: {},
  },
  {
    id: 'w2',
    path: 'D:\\b',
    title: 'Beta',
    updatedAt: null,
    fileCount: null,
    sessionCount: 0,
    subagentCount: null,
    turnCount: null,
    totalTokens: null,
    modelDurationMs: null,
    timeSpanMs: null,
    latestSession: null,
    activeSessionId: 's2-live',
    latestUserText: null,
    latestAssistantLine: null,
    status: { busy: true, pending: false, unread: false, replySeq: 7000 },
    pending: { tokens: true },
  },
  {
    id: 'w3',
    path: 'D:\\c',
    title: 'Zulu',
    updatedAt: NOW - 3600000,
    fileCount: 0,
    sessionCount: 0,
    subagentCount: 0,
    turnCount: 0,
    totalTokens: 0,
    modelDurationMs: 0,
    timeSpanMs: null,
    latestSession: { id: 's3', title: '会话三' },
    latestUserText: '继续',
    latestAssistantLine: null,
    status: { busy: false, pending: true, unread: false, replySeq: 9000 },
    pending: {},
  },
]

const CARDS = {
  w1: {
    id: 'w1',
    files: [
      { path: 'D:\\a\\x.txt', name: 'x.txt', mtime: 2, size: 10 },
      { path: 'D:\\a\\y.md', name: 'y.md', mtime: 1, size: 20 },
    ],
    filesReady: true,
    provider: 'latest-mtime',
    latestSessionTitle: '会话一',
    latestUserText: '修一下',
  },
  w2: {
    id: 'w2',
    files: [],
    filesReady: false,
    provider: 'latest-mtime',
    activeSessionId: 's2-live',
    latestSessionTitle: null,
    latestUserText: null,
  },
  w3: {
    id: 'w3',
    files: [],
    filesReady: true,
    provider: 'latest-mtime',
    latestSessionTitle: '会话三',
    latestUserText: '继续',
  },
}

const registry = [
  { id: 'w1', path: 'D:\\a', title: 'Alpha' },
  { id: 'w2', path: 'D:\\b', title: 'Beta' },
  { id: 'w3', path: 'D:\\c', title: 'Zulu' },
]
const rows = joinWorkspaces(registry, METRICS, CARDS)

check(
  'list-columns-order',
  JSON.stringify(WORKSPACE_LIST_COLUMNS.map((column) => column.key)) ===
    JSON.stringify([
      'name',
      'updatedAt',
      'fileCount',
      'sessionCount',
      'turnCount',
      'subagentCount',
      'totalTokens',
      'modelDurationMs',
      'timeSpanMs',
    ]),
)
check('sort-keys-exclude-status', WORKSPACE_SORT_KEYS.length === 9 && !WORKSPACE_SORT_KEYS.includes('status'))
check(
  'default-sort-dir',
  defaultSortDir('name') === 'asc' && defaultSortDir('updatedAt') === 'desc' && defaultSortDir('nope') === 'desc',
)
check('join-rows', rows.length === 3 && rows[0].metric.id === 'w1' && rows[1].card.id === 'w2', rows.length)
check('join-empty-registry-uses-metrics', joinWorkspaces([], METRICS, {})[0].id === 'w1')

const descUpdated = sortRows(rows, 'updatedAt', 'desc').map((row) => row.id)
check('sort-updated-desc-null-last', JSON.stringify(descUpdated) === JSON.stringify(['w1', 'w3', 'w2']), descUpdated)
const ascUpdated = sortRows(rows, 'updatedAt', 'asc').map((row) => row.id)
check('sort-updated-asc-null-still-last', JSON.stringify(ascUpdated) === JSON.stringify(['w3', 'w1', 'w2']), ascUpdated)
const descTokens = sortRows(rows, 'totalTokens', 'desc').map((row) => row.id)
check('sort-tokens-desc', JSON.stringify(descTokens) === JSON.stringify(['w1', 'w3', 'w2']), descTokens)
const nameRows = sortRows(rows, 'name', 'asc').map((row) => row.id)
check('sort-name-asc', JSON.stringify(nameRows) === JSON.stringify(['w1', 'w2', 'w3']), nameRows)
check(
  'sort-tie-by-name',
  (() => {
    const tie = [
      { id: 'b', title: 'Same', metric: { id: 'b', turnCount: 2 } },
      { id: 'a', title: 'Same', metric: { id: 'a', turnCount: 2 } },
    ]
    return (
      sortRows(tie, 'turnCount', 'desc')
        .map((row) => row.id)
        .join(',') === 'a,b'
    )
  })(),
)
check('sort-unknown-key-falls-back', sortRows(rows, 'bogus', 'desc').length === 3)
check('compare-descending-null-last', compareRows(rows[1], rows[0], 'totalTokens', 'desc') > 0)
check(
  'metric-value-null-vs-zero',
  (() => {
    const total = (row) => (row.metric && typeof row.metric.totalTokens === 'number' ? row.metric.totalTokens : null)
    return total(rows[1]) === null && total(rows[2]) === 0
  })(),
)

check('search-title', matchesQuery(rows[0], 'alph') && matchesQuery(rows[0], 'ALPHA'))
check('search-path', matchesQuery(rows[1], 'd:\\b'))
check('search-empty-matches-all', matchesQuery(rows[0], ' ') && matchesQuery(rows[0], null))
check('filter-all', filterRows(rows, 'all', '').length === 3)
check('filter-running', JSON.stringify(filterRows(rows, 'running', '').map((row) => row.id)) === JSON.stringify(['w2']))
check('filter-pending', JSON.stringify(filterRows(rows, 'pending', '').map((row) => row.id)) === JSON.stringify(['w3']))
check(
  'filter-no-metrics-never-matches',
  filterRows([{ id: 'n', path: '', title: 'n', metric: null, card: null }], 'running', '').length === 0,
)

/* ------------------------------------------------------------------ */
/* status priority + transient unread + M9.4 read cursor               */
/* ------------------------------------------------------------------ */

check('status-pending-wins', statusPoint(rows[2], false) === 'pending')
check('status-busy', statusPoint(rows[1], true) === 'busy')
check(
  'status-busy-beats-unread',
  statusPoint(
    {
      metric: { status: { busy: true, pending: false, replySeq: 9 } },
    },
    true,
  ) === 'busy',
)
check('status-unread', statusPoint(rows[0], true) === 'unread')
check('status-unread-is-transient-only', statusPoint(rows[0], false) === 'none')
check(
  'status-unread-not-from-host-fields',
  statusPoint(
    {
      metric: { status: { busy: false, pending: false, unread: true, replySeq: 99999 } },
    },
    false,
  ) === 'none',
)
check(
  'status-reply-seq-null-hidden',
  statusPoint(
    {
      metric: { status: { busy: false, pending: false, replySeq: null } },
    },
    false,
  ) === 'none',
)
check('status-no-metric-hidden', statusPoint({ id: 'x', metric: null }, true) === 'none')
check(
  'status-pending-beats-busy-and-unread',
  statusPoint(
    {
      metric: { status: { busy: true, pending: true, replySeq: 9 } },
    },
    true,
  ) === 'pending',
)

// The transient unread state machine: no persistence, first snapshot is only a
// baseline, selected workspaces never turn green.
{
  const first = nextUnreadState(
    emptyUnreadState(),
    [
      { id: 'w1', busy: false },
      { id: 'w2', busy: true },
    ],
    [],
  )
  check(
    'unread-first-snapshot-no-dot',
    first.unread.length === 0 && first.baseline.w2 === true && first.baseline.w1 === false,
    first,
  )
  const ended = nextUnreadState(
    first,
    [
      { id: 'w1', busy: false },
      { id: 'w2', busy: false },
    ],
    [],
  )
  check(
    'unread-busy-end-marks',
    JSON.stringify(ended.unread) === JSON.stringify(['w2']) &&
      ended.baseline.w2 === false &&
      hasTransientUnread(ended, 'w2'),
    ended,
  )
  const selectedEnd = nextUnreadState(
    first,
    [
      { id: 'w1', busy: false },
      { id: 'w2', busy: false },
    ],
    ['w2'],
  )
  check('unread-selected-busy-end-no-dot', selectedEnd.unread.length === 0, selectedEnd)
  const cleared = nextUnreadState(
    ended,
    [
      { id: 'w1', busy: false },
      { id: 'w2', busy: false },
    ],
    ['w2'],
  )
  check('unread-selecting-clears-dot', cleared.unread.length === 0, cleared)
  const busyAgain = nextUnreadState(
    cleared,
    [
      { id: 'w1', busy: false },
      { id: 'w2', busy: true },
    ],
    [],
  )
  check('unread-new-busy-is-baseline', busyAgain.unread.length === 0 && busyAgain.baseline.w2 === true, busyAgain)
  const stillBusy = nextUnreadState(
    busyAgain,
    [
      { id: 'w1', busy: false },
      { id: 'w2', busy: true },
    ],
    [],
  )
  check('unread-busy-hold-no-dot', stillBusy.unread.length === 0, stillBusy)
  const neverBusy = nextUnreadState(emptyUnreadState(), [{ id: 'w3', busy: false }], [])
  check('unread-history-no-dot', nextUnreadState(neverBusy, [{ id: 'w3', busy: false }], []).unread.length === 0)
  const removedWorkspace = nextUnreadState(ended, [{ id: 'w1', busy: false }], [])
  check('unread-keeps-dots-for-unlisted', hasTransientUnread(removedWorkspace, 'w2'), removedWorkspace)
  check(
    'unread-clear',
    emptyUnreadState().unread.length === 0 && hasTransientUnread(emptyUnreadState(), 'w2') === false,
  )
}

// The M9.4 read-cursor module remains a separate contract: the green dot above
// no longer reads it, but preview integration still uses the same key.
check(
  'seen-sanitize',
  JSON.stringify(sanitizeSeenMap({ a: 5, b: '-2', c: 'x', d: 3.7 })) === JSON.stringify({ a: 5, d: 4 }),
)
check(
  'seen-sanitize-bad-input',
  JSON.stringify(sanitizeSeenMap(null)) === '{}' && JSON.stringify(sanitizeSeenMap([1, 2])) === '{}',
)
const seenStorage = memoryStorage()
check('seen-load-empty', JSON.stringify(loadSeenMap(seenStorage)) === '{}')
check('seen-save-and-load', saveSeenMap(seenStorage, { w1: 42 }) && loadSeenMap(seenStorage).w1 === 42)
check('seen-mark', markWorkspaceSeen(seenStorage, 'w2', 7).w2 === 7 && loadSeenMap(seenStorage).w2 === 7)
check('seen-key', WORKSPACE_MANAGER_SEEN_KEY === 'fm.workspace-manager.seen.v1')
check(
  'seen-reads',
  seenSeqFor({ w1: 5 }, 'w1') === 5 && seenSeqFor({}, 'w1') === null && seenSeqFor({ w1: 'x' }, 'w1') === null,
)
check(
  'seen-broken-storage',
  JSON.stringify(
    loadSeenMap({
      getItem: () => {
        throw new Error('denied')
      },
    }),
  ) === '{}',
)
check(
  'm94-read-rule',
  isReplyUnread({ replySeq: 10 }, null) === true &&
    isReplyUnread({ replySeq: 10 }, 10) === false &&
    isReplyUnread({ replySeq: 10 }, 11) === false &&
    isReplyUnread({ replySeq: null }, null) === false,
)

/* ------------------------------------------------------------------ */
/* card model: session -> user (2 lines) -> AI (2 lines) -> files */
/* ------------------------------------------------------------------ */

check('card-files-ready', cardFiles(rows[0]).state === 'ready' && cardFiles(rows[0]).files.length === 2)
check('card-files-pending', cardFiles(rows[1]).state === 'pending' && cardFiles(rows[1]).files.length === 0)
check('card-files-empty', cardFiles(rows[2]).state === 'empty')
check('card-files-no-card', cardFiles({ id: 'x', metric: null }).state === 'pending')
check(
  'card-files-limit',
  cardFiles({
    card: { files: [1, 2, 3].map((index) => ({ path: 'p' + index, name: 'n' + index })), filesReady: true },
  }).files.length === 2,
)

check('latest-session-title', latestSessionTitle(rows[0]) === '会话一' && latestSessionTitle(rows[1]) === null)
check('latest-session-id', latestSessionId(rows[0]) === 's1' && latestSessionId(rows[1]) === null)
check('active-session-id-running', activeSessionId(rows[1]) === 's2-live', activeSessionId(rows[1]))
check('active-session-id-falls-back-to-latest', activeSessionId(rows[0]) === 's1')
check(
  'active-session-id-card-fallback',
  activeSessionId({ metric: null, card: { activeSessionId: 's-card' } }) === 's-card',
)
check(
  'active-session-id-not-latest',
  (() => {
    const row = { metric: { latestSession: { id: 's-latest' }, activeSessionId: 's-running' } }
    return activeSessionId(row) === 's-running' && latestSessionId(row) === 's-latest'
  })(),
)
check('is-busy', isBusy(rows[1]) === true && isBusy(rows[0]) === false)
check(
  'live-targets-use-active-session',
  JSON.stringify(liveTargets([rows[0], rows[1], rows[2]], 2)) ===
    JSON.stringify([{ workspaceId: 'w2', sessionId: 's2-live' }]),
  liveTargets([rows[0], rows[1], rows[2]], 2),
)
check(
  'live-targets-limit',
  (() => {
    const busy = (id, sessionId) => ({
      id,
      metric: { status: { busy: true }, activeSessionId: sessionId },
    })
    const targets = liveTargets([busy('a', 'sa'), busy('b', 'sb'), busy('c', 'sc')], 2)
    return targets.length === 2 && targets[1].workspaceId === 'b'
  })(),
)
check(
  'live-targets-skip-no-session',
  liveTargets(
    [
      {
        id: 'x',
        metric: { status: { busy: true }, activeSessionId: null, latestSession: null },
      },
    ],
    2,
  ).length === 0,
)

check('two-line-start-first-two', twoLineStart('第一行\n第二行\n第三行') === '第一行\n第二行')
check('three-line-start', twoLineStart('第一行\n第二行\n第三行\n第四行', 1000, 3) === '第一行\n第二行\n第三行')
check('two-line-start-skips-blank-lines', twoLineStart('\n\n开头\n\n细节\n第三行') === '开头\n细节')
check('two-line-start-collapses-spaces', twoLineStart('  a   b  \n c ') === 'a b\nc')
check('two-line-start-caps', twoLineStart('x'.repeat(600)).length === CARD_AI_MAX)
check('two-line-start-empty', twoLineStart('') === '' && twoLineStart(null) === '' && twoLineStart('   ') === '')

const idleModel = cardModel(rows[0], {})
check(
  'workspace-member-fork-is-ordinary',
  isSubagentSession({
    id: 'df-fork',
    parentSessionId: 'df-parent',
    workspaceMember: true,
  }) === false,
)
check(
  'explicit-subagent-stays-subagent',
  isSubagentSession({
    id: 'child',
    parentSessionId: 'df-parent',
    origin: 'subagent',
    workspaceMember: true,
  }) === true,
)
check('card-idle-session', idleModel.sessionTitle === '会话一' && idleModel.hasSession === true, idleModel)
check(
  'card-idle-user-two-lines',
  idleModel.userKind === 'user' && idleModel.userText === '修一下' && idleModel.hasUserText === true,
  idleModel,
)
const longInstruction = Array.from({ length: 12 }, (_, index) => '第' + (index + 1) + '行用户指令内容').join('\n')
const longInstructionModel = cardModel(
  {
    metric: { latestUserText: longInstruction, status: { busy: false } },
  },
  { scale: 2 },
)
check(
  'card-user-model-keeps-full-multiline-source',
  longInstructionModel.userText === longInstruction && longInstructionModel.userText.split('\n').length === 12,
  {
    actualLines: longInstructionModel.userText.split('\n').length,
    text: longInstructionModel.userText,
  },
)
check(
  'card-user-has-no-render-line-clamp',
  !Object.hasOwn(longInstructionModel, 'userLines') && longInstructionModel.userText === longInstruction,
  longInstructionModel,
)
check(
  'card-idle-completed-ai-keeps-all-lines',
  idleModel.assistantKind === 'assistant' && idleModel.assistantText === '已完成\n\n第二段说明',
  idleModel,
)
const busyModel = cardModel(rows[1], {})
check(
  'card-busy-no-generic-fallback',
  busyModel.assistantKind === 'empty' &&
    busyModel.assistantText === '' &&
    busyModel.assistantLines.length === 0 &&
    busyModel.sessionTitle === CARD_SESSION_FALLBACK &&
    busyModel.userKind === 'empty' &&
    busyModel.userText === CARD_USER_FALLBACK,
  busyModel,
)
const liveModel = cardModel(rows[1], { localLive: { state: 'streaming', text: '第一行\n第二行继续\n第三行' } })
check(
  'card-busy-live-three-lines',
  liveModel.assistantKind === 'streaming' &&
    liveModel.assistantText === '第一行\n第二行继续\n第三行' &&
    liveModel.live === true,
  liveModel,
)
const endedRow = {
  id: 'w-ended',
  metric: { status: { busy: false, pending: false }, latestAssistantText: null, latestAssistantLine: null },
}
const endedModel = cardModel(endedRow, {
  localLive: { state: 'done', text: '刚完成的回答\n第二行' },
})
check(
  'card-ended-stream-shows-start',
  endedModel.assistantKind === 'assistant' && endedModel.assistantText === '刚完成的回答\n第二行',
  endedModel,
)
// A committed metric clears the already-`done` streamed text (the view's
// local-live rule and the model agree on the same source).
const endedCommittedModel = cardModel(rows[0], {
  localLive: { state: 'done', text: '刚完成的回答\n第二行' },
})
check(
  'card-ended-stream-yields-to-committed-metric',
  endedCommittedModel.assistantText === '已完成\n\n第二段说明',
  endedCommittedModel,
)
const noAiModel = cardModel(
  {
    metric: { status: { busy: false, pending: false }, latestUserText: '', latestAssistantText: null },
  },
  {},
)
check(
  'card-no-ai-fallback',
  noAiModel.assistantKind === 'empty' && noAiModel.assistantText === CARD_AI_FALLBACK,
  noAiModel,
)
check(
  'card-no-user-fallback',
  noAiModel.userText === CARD_USER_FALLBACK && noAiModel.sessionTitle === CARD_SESSION_FALLBACK,
  noAiModel,
)
check(
  'card-live-not-in-stats',
  (() => {
    // The live text is presentation only: no metric field is derived from it.
    const model = cardModel(rows[1], { localLive: { state: 'streaming', text: 'x'.repeat(500) } })
    return model.assistantText.length === 500 && rows[1].metric.totalTokens === null
  })(),
)

check('single-line', singleLine('  a \n b  ', 200) === 'a b')
check('single-line-truncates', singleLine('abcdef', 4) === 'abc…')
check('latest-line-last-line', latestLineOf('第一行\n第二行\n') === '第二行')
check('latest-line-partial', latestLineOf('第一行\n正在输') === '正在输')
check('latest-line-empty', latestLineOf('') === '' && latestLineOf(null) === '')
check('latest-line-long', latestLineOf('x'.repeat(600)).length === 200)

/* ------------------------------------------------------------------ */
/* virtualization                                                      */
/* ------------------------------------------------------------------ */

const window0 = virtualWindow({ scrollTop: 0, viewport: 300, rowHeight: 30, count: 100, overscan: 2 })
check('virtual-window-first', window0.start === 0 && window0.end === 13 && window0.totalHeight === 3000, window0)
const windowMid = virtualWindow({ scrollTop: 1500, viewport: 300, rowHeight: 30, count: 100, overscan: 2 })
check('virtual-window-middle', windowMid.start === 48 && windowMid.end === 63 && windowMid.offsetY === 1440, windowMid)
const windowEnd = virtualWindow({ scrollTop: 2700, viewport: 300, rowHeight: 30, count: 100, overscan: 2 })
check('virtual-window-end-clamped', windowEnd.end === 100, windowEnd)
check(
  'virtual-window-empty',
  JSON.stringify(virtualWindow({ count: 0, rowHeight: 30 })) ===
    JSON.stringify({ start: 0, end: 0, offsetY: 0, totalHeight: 0 }),
)
check(
  'virtual-window-unmeasured-still-one-row',
  virtualWindow({ scrollTop: 0, viewport: 0, rowHeight: 40, count: 5 }).end >= 1,
)
check(
  'grid-columns',
  gridColumns(300, 120, 12) === 2 &&
    gridColumns(0, 120, 12) === 1 &&
    gridColumns(132, 120, 12) === 1 &&
    gridColumns(264, 120, 12) === 2,
)

/* ------------------------------------------------------------------ */
/* List: session rows + variable-height virtual window                  */
/* ------------------------------------------------------------------ */

const SESSION_ROWS = {
  w1: {
    status: 'ready',
    includeArchived: false,
    sessions: [
      {
        id: 'sp',
        title: '父会话',
        parentSessionId: null,
        updatedAt: NOW - 5000,
        turnCount: 3,
        subagentCount: 1,
        totalTokens: 700,
        modelDurationMs: 900,
        timeSpanMs: 400,
        archived: false,
        status: { busy: false, pending: false, unread: false, replySeq: 900 },
      },
      {
        id: 'sc',
        title: '子智能体',
        parentSessionId: 'sp',
        updatedAt: NOW - 6000,
        turnCount: 1,
        subagentCount: 0,
        totalTokens: 100,
        modelDurationMs: 100,
        timeSpanMs: null,
        archived: false,
        status: { busy: true, pending: false, unread: false, replySeq: 100 },
      },
    ],
  },
  w2: { status: 'loading', includeArchived: false, sessions: [] },
  w3: { status: 'error', includeArchived: false, sessions: [], error: 'sessionController.list 不可用' },
}

{
  const grouped = groupSessionRows(SESSION_ROWS.w1.sessions)
  check(
    'session-rows-parent-child-order',
    grouped.map((item) => item.session.id + ':' + item.depth).join(',') === 'sp:0,sc:1',
    grouped.map((item) => item.session.id + ':' + item.depth),
  )
  check(
    'session-rows-subagent-meta',
    grouped[0].subagent === false &&
      grouped[0].hasChildren === true &&
      grouped[1].subagent === true &&
      grouped[1].rootId === 'sp' &&
      grouped[1].hasChildren === false,
    grouped,
  )
  const orphan = groupSessionRows([{ id: 'x', parentSessionId: 'missing' }])
  check('session-rows-orphan-root', orphan.length === 1 && orphan[0].depth === 0)
  const cycle = groupSessionRows([
    { id: 'a', parentSessionId: 'b' },
    { id: 'b', parentSessionId: 'a' },
  ])
  check(
    'session-rows-cycle-rendered-once',
    cycle.length === 2 && JSON.stringify(cycle.map((item) => item.session.id).sort()) === JSON.stringify(['a', 'b']),
    cycle,
  )
}

{
  const collapsed = flattenListItems(rows, new Set(), SESSION_ROWS, {
    workspaceHeight: 30,
    sessionHeight: WM_LIST_SESSION_ROW_HEIGHT,
  })
  check(
    'flatten-collapsed-only-workspaces',
    collapsed.length === 3 && collapsed.every((item) => item.kind === 'workspace'),
    collapsed.map((item) => item.kind),
  )
  const expanded = flattenListItems(rows, new Set(['w1', 'w2', 'w3']), SESSION_ROWS, {
    workspaceHeight: 30,
    sessionHeight: WM_LIST_SESSION_ROW_HEIGHT,
  })
  // Subagent Sessions are folded by default: expanding a workspace only shows
  // its ordinary (root) Session rows.
  check(
    'flatten-expanded-kinds',
    JSON.stringify(expanded.map((item) => item.kind)) ===
      JSON.stringify(['workspace', 'session', 'workspace', 'session-loading', 'workspace', 'session-error']),
    expanded.map((item) => item.kind),
  )
  check(
    'flatten-expanded-heights',
    expanded.map((item) => item.height).join(',') === [30, 26, 30, 26, 30, 26].join(','),
    expanded.map((item) => item.height),
  )
  check(
    'flatten-subagent-default-folded',
    !expanded.some((item) => item.kind === 'session' && item.session.id === 'sc'),
    expanded.filter((item) => item.kind === 'session').map((item) => item.session.id),
  )
  const rootSession = expanded.find((item) => item.kind === 'session')
  check(
    'flatten-session-root-meta',
    Boolean(rootSession) &&
      rootSession.selectable === true &&
      rootSession.expandable === true &&
      rootSession.expanded === false &&
      rootSession.selectionKey === 'session:sp' &&
      rootSession.depth === 0,
    rootSession,
  )
  const sessionExpanded = flattenListItems(rows, new Set(['w1']), SESSION_ROWS, {
    workspaceHeight: 30,
    sessionHeight: WM_LIST_SESSION_ROW_HEIGHT,
    expandedSessionIds: new Set(['sp']),
  })
  check(
    'flatten-session-expanded-shows-subagent',
    JSON.stringify(sessionExpanded.map((item) => item.kind)) ===
      JSON.stringify(['workspace', 'session', 'session', 'workspace', 'workspace']),
    sessionExpanded.map((item) => item.kind),
  )
  check(
    'flatten-session-expanded-meta',
    (() => {
      const child = sessionExpanded.find((item) => item.kind === 'session' && item.session.id === 'sc')
      return (
        Boolean(child) &&
        child.subagent === true &&
        child.selectable === false &&
        child.expandable === false &&
        child.selectionKey === null &&
        child.depth === 1 &&
        child.rootId === 'sp'
      )
    })(),
    sessionExpanded.filter((item) => item.kind === 'session'),
  )
  check(
    'flatten-session-metrics-visible',
    (() => {
      const session = expanded.find((item) => item.kind === 'session')
      return (
        session.session.turnCount === 3 &&
        session.session.subagentCount === 1 &&
        session.session.totalTokens === 700 &&
        session.session.modelDurationMs === 900 &&
        session.session.timeSpanMs === 400
      )
    })(),
  )
  check('flatten-error-explains', expanded.find((item) => item.kind === 'session-error').text.includes('加载失败'))
}

{
  const items = [
    { height: 30 },
    { height: 26 },
    { height: 26 },
    { height: 30 },
    { height: 26 },
    { height: 30 },
    { height: 26 },
  ]
  const top = virtualRows(items, { scrollTop: 0, viewport: 60, overscan: 0 })
  check('virtual-rows-top', top.start === 0 && top.end === 3 && top.totalHeight === 194 && top.offsetY === 0, top)
  const mid = virtualRows(items, { scrollTop: 100, viewport: 60, overscan: 0 })
  check('virtual-rows-middle', mid.start === 3 && mid.end === 6 && mid.offsetY === 82, mid)
  const tail = virtualRows(items, { scrollTop: 160, viewport: 60, overscan: 2 })
  check('virtual-rows-tail', tail.start === 3 && tail.end === 7, tail)
  check(
    'virtual-rows-empty',
    JSON.stringify(virtualRows([], { scrollTop: 0, viewport: 100 })) ===
      JSON.stringify({ start: 0, end: 0, offsetY: 0, totalHeight: 0, tops: [] }),
  )
  check('virtual-rows-unmeasured-one', virtualRows(items, { scrollTop: 0, viewport: 0 }).end >= 1)
  check('virtual-rows-tops', JSON.stringify(top.tops) === JSON.stringify([0, 30, 56, 82, 112, 138, 168]))
}

/* ------------------------------------------------------------------ */
/* manager layout: one geometry function for the three centre modes    */
/* ------------------------------------------------------------------ */

// The view wires `managerLayout` with its WM_* pixel constants, so the direct
// cases use the same constants and pin the resulting numbers. These are the
// fields the rendered DOM (item styles, scroll spacer, row tops) depends on.
const LAYOUT_METRICS = Object.freeze({
  listRowHeight: WM_LIST_ROW_HEIGHT,
  cardWidth: WM_CARD_WIDTH,
  cardHeight: WM_CARD_HEIGHT,
  cardGap: WM_CARD_GAP,
  gridItemWidth: WM_GRID_ITEM_WIDTH,
  gridRowHeight: WM_GRID_ROW_HEIGHT,
  gridGap: WM_GRID_GAP,
})
const layoutRows = (count) => Array.from({ length: count }, (unused, index) => ({ id: 'w' + index }))

{
  // List: variable-height rows keep an absolute `tops` table and clip to rows.
  const listItems = layoutRows(20).map((row) => ({
    key: row.id,
    kind: 'workspace',
    id: row.id,
    height: WM_LIST_ROW_HEIGHT,
  }))
  const top = managerLayout(
    Object.assign(
      {
        mode: 'list',
        rows: layoutRows(20),
        listItems,
        viewport: { scrollTop: 0 },
        usableWidth: 900,
        usableHeight: 60,
        cardScale: 1,
      },
      LAYOUT_METRICS,
    ),
  )
  check(
    'manager-layout-field-set',
    JSON.stringify(Object.keys(top).sort()) ===
      JSON.stringify([
        'columns',
        'endIndex',
        'gap',
        'itemHeight',
        'itemWidth',
        'items',
        'mode',
        'rowHeight',
        'startIndex',
        'tops',
        'totalHeight',
      ]),
    Object.keys(top),
  )
  check(
    'manager-layout-list-first-window',
    top.mode === 'list' &&
      top.columns === 1 &&
      top.itemWidth === 900 &&
      top.itemHeight === 30 &&
      top.gap === 0 &&
      top.rowHeight === 30 &&
      top.startIndex === 0 &&
      top.endIndex === 10 &&
      top.items.length === 10 &&
      top.items[0].id === 'w0' &&
      top.items[9].id === 'w9' &&
      top.totalHeight === 600,
    top,
  )
  check(
    'manager-layout-list-tops',
    JSON.stringify(top.tops) === JSON.stringify(Array.from({ length: 20 }, (unused, index) => index * 30)),
    top.tops,
  )

  const scrolled = managerLayout(
    Object.assign(
      {
        mode: 'list',
        rows: layoutRows(20),
        listItems,
        viewport: { scrollTop: 300 },
        usableWidth: 900,
        usableHeight: 60,
        cardScale: 1,
      },
      LAYOUT_METRICS,
    ),
  )
  check(
    'manager-layout-list-scrolled-window',
    scrolled.startIndex === 2 &&
      scrolled.endIndex === 20 &&
      scrolled.items.length === 18 &&
      scrolled.items[0].id === 'w2' &&
      scrolled.tops[2] === 60 &&
      scrolled.totalHeight === 600,
    scrolled,
  )

  // A row taller than the viewport must still occupy its real height in `tops`
  // and produce a window that starts inside it.
  const tallItems = layoutRows(40).map((row, index) => ({
    key: row.id,
    kind: 'workspace',
    id: row.id,
    height: index === 20 ? 500 : WM_LIST_ROW_HEIGHT,
  }))
  const tall = managerLayout(
    Object.assign(
      {
        mode: 'list',
        rows: layoutRows(40),
        listItems: tallItems,
        viewport: { scrollTop: 700 },
        usableWidth: 600,
        usableHeight: 100,
        cardScale: 1,
      },
      LAYOUT_METRICS,
    ),
  )
  check(
    'manager-layout-list-tall-row',
    tall.startIndex === 12 &&
      tall.endIndex === 29 &&
      tall.items.length === 17 &&
      tall.items[0].id === 'w12' &&
      tall.tops[12] === 360 &&
      tall.tops[20] === 600 &&
      tall.tops[21] === 1100 &&
      tall.totalHeight === 1670,
    tall,
  )

  // Zero viewport still paints the first rows instead of a blank panel.
  const unmeasured = managerLayout(
    Object.assign(
      {
        mode: 'list',
        rows: layoutRows(20),
        listItems,
        viewport: { scrollTop: 0 },
        usableWidth: 900,
        usableHeight: 0,
        cardScale: 1,
      },
      LAYOUT_METRICS,
    ),
  )
  check(
    'manager-layout-list-zero-viewport',
    unmeasured.startIndex === 0 && unmeasured.endIndex === 9 && unmeasured.items.length === 9,
    unmeasured,
  )
}

{
  // Card geometry scales with `cardScale`; the window is in rows, items in cells.
  const cardLayout = managerLayout(
    Object.assign(
      {
        mode: 'card',
        rows: layoutRows(9),
        listItems: [],
        viewport: { scrollTop: 0 },
        usableWidth: 400,
        usableHeight: 300,
        cardScale: 1.5,
      },
      LAYOUT_METRICS,
    ),
  )
  check(
    'manager-layout-card-shape',
    cardLayout.mode === 'card' &&
      cardLayout.columns === 2 &&
      cardLayout.itemWidth === 180 &&
      cardLayout.itemHeight === 264 &&
      cardLayout.gap === 12 &&
      cardLayout.rowHeight === 276 &&
      cardLayout.startIndex === 0 &&
      cardLayout.endIndex === 9 &&
      cardLayout.items.length === 9 &&
      cardLayout.tops === null &&
      cardLayout.totalHeight === 1380,
    cardLayout,
  )
  const cardScrolled = managerLayout(
    Object.assign(
      {
        mode: 'card',
        rows: layoutRows(9),
        listItems: [],
        viewport: { scrollTop: 828 },
        usableWidth: 400,
        usableHeight: 300,
        cardScale: 1.5,
      },
      LAYOUT_METRICS,
    ),
  )
  check(
    'manager-layout-card-window-clipped',
    cardScrolled.startIndex === 2 &&
      cardScrolled.endIndex === 9 &&
      cardScrolled.items.length === 7 &&
      cardScrolled.items[0].id === 'w2' &&
      cardScrolled.totalHeight === 1380,
    cardScrolled,
  )
  // A missing scale falls back to 1 instead of NaN geometry.
  const unscaled = managerLayout(
    Object.assign(
      {
        mode: 'card',
        rows: layoutRows(3),
        listItems: [],
        viewport: { scrollTop: 0 },
        usableWidth: 260,
        usableHeight: 300,
      },
      LAYOUT_METRICS,
    ),
  )
  check(
    'manager-layout-card-default-scale',
    unscaled.itemWidth === 120 && unscaled.itemHeight === 176 && unscaled.rowHeight === 188 && unscaled.columns === 2,
    unscaled,
  )
}

{
  // Grid ignores `cardScale` and tiles fixed cells.
  const gridLayout = managerLayout(
    Object.assign(
      {
        mode: 'grid',
        rows: layoutRows(7),
        listItems: [],
        viewport: { scrollTop: 0 },
        usableWidth: 900,
        usableHeight: 220,
        cardScale: 1.5,
      },
      LAYOUT_METRICS,
    ),
  )
  check(
    'manager-layout-grid-shape',
    gridLayout.mode === 'grid' &&
      gridLayout.columns === 9 &&
      gridLayout.itemWidth === 96 &&
      gridLayout.itemHeight === 104 &&
      gridLayout.gap === 4 &&
      gridLayout.rowHeight === 108 &&
      gridLayout.startIndex === 0 &&
      gridLayout.endIndex === 7 &&
      gridLayout.items.length === 7 &&
      gridLayout.tops === null &&
      gridLayout.totalHeight === 108,
    gridLayout,
  )
  // Narrow panel: one column, so the total height follows the row count.
  const narrow = managerLayout(
    Object.assign(
      {
        mode: 'grid',
        rows: layoutRows(7),
        listItems: [],
        viewport: { scrollTop: 0 },
        usableWidth: 120,
        usableHeight: 220,
        cardScale: 1,
      },
      LAYOUT_METRICS,
    ),
  )
  check(
    'manager-layout-grid-narrow',
    narrow.columns === 1 &&
      narrow.startIndex === 0 &&
      narrow.endIndex === 6 &&
      narrow.items.length === 6 &&
      narrow.totalHeight === 756,
    narrow,
  )
  const deep = managerLayout(
    Object.assign(
      {
        mode: 'grid',
        rows: layoutRows(100),
        listItems: [],
        viewport: { scrollTop: 1080 },
        usableWidth: 220,
        usableHeight: 220,
        cardScale: 1,
      },
      LAYOUT_METRICS,
    ),
  )
  check(
    'manager-layout-grid-scrolled-clipped',
    deep.columns === 2 &&
      deep.startIndex === 16 &&
      deep.endIndex === 32 &&
      deep.items.length === 16 &&
      deep.items[0].id === 'w16' &&
      deep.totalHeight === 5400,
    deep,
  )
  // Zero width and zero viewport: still one column and at least one painted row.
  const zero = managerLayout(
    Object.assign(
      {
        mode: 'grid',
        rows: layoutRows(100),
        listItems: [],
        viewport: { scrollTop: 0 },
        usableWidth: 0,
        usableHeight: 0,
        cardScale: 1,
      },
      LAYOUT_METRICS,
    ),
  )
  check(
    'manager-layout-grid-zero-viewport',
    zero.columns === 1 &&
      zero.startIndex === 0 &&
      zero.endIndex === 3 &&
      zero.items.length === 3 &&
      zero.totalHeight === 10800,
    zero,
  )
}

{
  // Degenerate window: no columns means no rows, no slice and no height, but the
  // item geometry is still reported (the renderer never reads `tops` then).
  const noColumns = managerLayout(
    Object.assign(
      {
        mode: 'card',
        rows: layoutRows(9),
        listItems: [],
        viewport: { scrollTop: 0 },
        usableWidth: 400,
        usableHeight: 300,
        cardScale: 1.5,
        gridColumns: () => 0,
      },
      LAYOUT_METRICS,
    ),
  )
  check(
    'manager-layout-zero-columns',
    noColumns.columns === 0 &&
      noColumns.startIndex === 0 &&
      noColumns.endIndex === 0 &&
      noColumns.items.length === 0 &&
      noColumns.tops === null &&
      noColumns.totalHeight === 0 &&
      noColumns.itemWidth === 180 &&
      noColumns.itemHeight === 264 &&
      noColumns.rowHeight === 276,
    noColumns,
  )
}

{
  // Both virtual helpers receive the measured panel, not view-local globals.
  const listCalls = []
  const listWired = managerLayout(
    Object.assign(
      {
        mode: 'list',
        rows: layoutRows(20),
        listItems: layoutRows(20).map((row) => ({
          key: row.id,
          kind: 'workspace',
          id: row.id,
          height: WM_LIST_ROW_HEIGHT,
        })),
        viewport: { scrollTop: 90 },
        usableWidth: 700,
        usableHeight: 150,
        cardScale: 1,
        virtualRows: (items, windowInput) => {
          listCalls.push(Object.assign({ count: items.length }, windowInput))
          return { start: 3, end: 5, offsetY: 90, totalHeight: 600, tops: [0] }
        },
      },
      LAYOUT_METRICS,
    ),
  )
  check(
    'manager-layout-list-window-input',
    listCalls.length === 1 &&
      listCalls[0].count === 20 &&
      listCalls[0].scrollTop === 90 &&
      listCalls[0].viewport === 150 &&
      listCalls[0].overscan === 8,
    listCalls,
  )
  check(
    'manager-layout-list-window-result',
    listWired.startIndex === 3 &&
      listWired.endIndex === 5 &&
      listWired.items.length === 2 &&
      listWired.totalHeight === 600 &&
      JSON.stringify(listWired.tops) === JSON.stringify([0]),
    listWired,
  )

  const gridCalls = []
  const gridWired = managerLayout(
    Object.assign(
      {
        mode: 'grid',
        rows: layoutRows(6),
        listItems: [],
        viewport: { scrollTop: 120 },
        usableWidth: 400,
        usableHeight: 200,
        cardScale: 1,
        virtualWindow: (windowInput) => {
          gridCalls.push(windowInput)
          return { start: 1, end: 2, offsetY: 0, totalHeight: 999 }
        },
      },
      LAYOUT_METRICS,
    ),
  )
  check(
    'manager-layout-grid-window-input',
    gridCalls.length === 1 &&
      gridCalls[0].scrollTop === 120 &&
      gridCalls[0].viewport === 200 &&
      gridCalls[0].rowHeight === 108 &&
      gridCalls[0].count === 2 &&
      gridCalls[0].overscan === 2,
    gridCalls,
  )
  check(
    'manager-layout-grid-window-clipped',
    gridWired.columns === 4 &&
      gridWired.startIndex === 4 &&
      gridWired.endIndex === 6 &&
      gridWired.items.length === 2 &&
      gridWired.totalHeight === 999,
    gridWired,
  )
}

/* ------------------------------------------------------------------ */
/* List column configuration: order / width / visibility / persistence  */
/* ------------------------------------------------------------------ */

{
  const defaults = defaultColumnState()
  check(
    'columns-default-order',
    JSON.stringify(defaults.order) ===
      JSON.stringify([
        'name',
        'updatedAt',
        'fileCount',
        'sessionCount',
        'turnCount',
        'subagentCount',
        'totalTokens',
        'modelDurationMs',
        'timeSpanMs',
      ]),
    defaults.order,
  )
  check(
    'columns-default-widths',
    defaults.widths.name === 168 && defaults.widths.totalTokens === 78 && defaults.widths.status === undefined,
  )
  check('columns-default-all-visible', visibleColumnKeys(defaults, 900).length === 9)
  check(
    'columns-narrow-keeps-all-defaults',
    (() => {
      const keys = visibleColumnKeys(defaults, 320)
      return keys.length === 9 && JSON.stringify(keys) === JSON.stringify(defaults.order)
    })(),
    visibleColumnKeys(defaults, 320),
  )
  check(
    'columns-width-never-hides-user-visible',
    (() => {
      const keys = visibleColumnKeys(defaults, 120)
      return (
        keys.length === 9 &&
        keys.includes('sessionCount') &&
        keys.includes('turnCount') &&
        keys.includes('subagentCount') &&
        keys.includes('totalTokens') &&
        keys.includes('modelDurationMs') &&
        keys.includes('timeSpanMs')
      )
    })(),
    visibleColumnKeys(defaults, 120),
  )
  check(
    'columns-min-width-overflows-narrow-panel',
    columnMinWidth(defaults, defaults.order) > 320,
    columnMinWidth(defaults, defaults.order),
  )

  const resized = resizeColumn(defaults, 'totalTokens', 120)
  check('columns-resize', resized.widths.totalTokens === 120 && defaults.widths.totalTokens === 78)
  check('columns-resize-clamps-min', resizeColumn(defaults, 'totalTokens', 1).widths.totalTokens === 60)
  check(
    'columns-resize-clamps-max',
    resizeColumn(defaults, 'totalTokens', 9999).widths.totalTokens === COLUMN_MAX_WIDTH,
  )
  check('columns-resize-unknown-key', resizeColumn(defaults, 'bogus', 100).widths.totalTokens === 78)

  const narrowName = resizeColumn(defaults, 'name', 140)
  check('columns-resize-name-left', narrowName.widths.name === 140 && narrowName.widths.updatedAt === 88)
  const wideName = resizeColumn(defaults, 'name', 300)
  check('columns-resize-name-right', wideName.widths.name === 300 && wideName.widths.updatedAt === 88)
  check('columns-resize-name-min-clamp', resizeColumn(defaults, 'name', 1).widths.name === 110)
  check('columns-resize-name-max-clamp', resizeColumn(defaults, 'name', 9999).widths.name === COLUMN_MAX_WIDTH)

  const moved = moveColumn(defaults, 'timeSpanMs', 'name', 'before')
  check(
    'columns-move-before',
    moved.order[0] === 'timeSpanMs' && moved.order[1] === 'name' && moved.order.length === 9,
    moved.order,
  )
  const movedAfter = moveColumn(defaults, 'name', 'updatedAt', 'after')
  check('columns-move-after', movedAfter.order[0] === 'updatedAt' && movedAfter.order[1] === 'name', movedAfter.order)
  check(
    'columns-move-unknown-noop',
    JSON.stringify(moveColumn(defaults, 'bogus', 'name', 'before').order) === JSON.stringify(defaults.order),
  )

  const hidden = toggleColumn(defaults, 'fileCount')
  check(
    'columns-toggle-hide',
    hidden.hidden.includes('fileCount') &&
      !visibleColumnKeys(hidden, 900).includes('fileCount') &&
      isColumnVisible(hidden, 'fileCount') === false,
  )
  check('columns-toggle-show', !toggleColumn(hidden, 'fileCount').hidden.includes('fileCount'))
  check('columns-critical-not-hideable', toggleColumn(defaults, 'name').hidden.length === 0)
  check(
    'columns-status-column-removed',
    !defaults.order.includes('status') && columnDef('status') === null && !isColumnVisible(defaults, 'status'),
  )

  // Old localStorage records (10 columns including status) still load: the
  // unknown status key is dropped, widths for it are ignored, and all real
  // settings survive.
  const legacy = sanitizeColumnState({
    order: ['status', 'timeSpanMs', 'name', 'updatedAt'],
    widths: { name: 200, timeSpanMs: 90, status: 70, totalTokens: 120 },
    hidden: ['fileCount', 'status'],
  })
  check(
    'columns-legacy-strips-status',
    JSON.stringify(legacy.order.slice(0, 4)) === JSON.stringify(['timeSpanMs', 'name', 'updatedAt', 'fileCount']),
    legacy.order,
  )
  check(
    'columns-legacy-keeps-widths',
    legacy.widths.name === 200 &&
      legacy.widths.timeSpanMs === 90 &&
      legacy.widths.totalTokens === 120 &&
      legacy.widths.status === undefined &&
      JSON.stringify(legacy.hidden) === JSON.stringify(['fileCount']),
    legacy,
  )

  check(
    'columns-sanitize-order',
    (() => {
      const clean = sanitizeColumnState({
        order: ['timeSpanMs', 'timeSpanMs', 'bogus', 'name'],
        widths: { name: 20, totalTokens: 9999, bogus: 50 },
        hidden: ['name', 'fileCount', 'bogus', 'fileCount'],
      })
      return (
        JSON.stringify(clean.order.slice(0, 3)) === JSON.stringify(['timeSpanMs', 'name', 'updatedAt']) &&
        clean.order.length === 9 &&
        clean.widths.name === 110 &&
        clean.widths.totalTokens === COLUMN_MAX_WIDTH &&
        JSON.stringify(clean.hidden) === JSON.stringify(['fileCount'])
      )
    })(),
  )
  check(
    'columns-sanitize-garbage',
    sanitizeColumnState(null).order.length === 9 && JSON.stringify(sanitizeColumnState('nope').hidden) === '[]',
  )

  const template = columnTemplate(defaults, ['name', 'updatedAt', 'timeSpanMs'])
  check('columns-template', template === '168px 88px 78px', template)
  check('columns-template-empty', columnTemplate(defaults, []) === '')
  check(
    'columns-min-width-shared',
    columnMinWidth(defaults, ['name', 'updatedAt', 'timeSpanMs']) === 16 + 168 + 88 + 78,
    columnMinWidth(defaults, ['name', 'updatedAt', 'timeSpanMs']),
  )

  const columnStorage = memoryStorage()
  check('columns-storage-key', WORKSPACE_COLUMNS_KEY === 'fm.workspace-manager.columns.v1')
  check('columns-load-default', JSON.stringify(loadColumnState(columnStorage)) === JSON.stringify(defaults))
  check(
    'columns-save-load',
    saveColumnState(columnStorage, moved) &&
      JSON.stringify(loadColumnState(columnStorage).order) === JSON.stringify(moved.order),
  )
  check(
    'columns-load-broken',
    (() => {
      const broken = memoryStorage({ [WORKSPACE_COLUMNS_KEY]: '{not json' })
      return JSON.stringify(loadColumnState(broken)) === JSON.stringify(defaults)
    })(),
  )
  check(
    'columns-load-denied',
    JSON.stringify(
      loadColumnState({
        getItem: () => {
          throw new Error('denied')
        },
      }),
    ) === JSON.stringify(defaults),
  )
}

/* ------------------------------------------------------------------ */
/* selection + marquee                                                 */
/* ------------------------------------------------------------------ */

check('select-only', JSON.stringify(selectOnly('a')) === JSON.stringify({ ids: ['a'], anchor: 'a' }))
check('select-only-empty', JSON.stringify(selectOnly(null)) === JSON.stringify({ ids: [], anchor: null }))
check(
  'toggle-add',
  JSON.stringify(toggleSelection(['a'], 'a', 'b')) === JSON.stringify({ ids: ['a', 'b'], anchor: 'b' }),
)
check(
  'toggle-remove',
  JSON.stringify(toggleSelection(['a', 'b'], 'b', 'a')) === JSON.stringify({ ids: ['b'], anchor: 'b' }),
)
check(
  'toggle-remove-last',
  JSON.stringify(toggleSelection(['a'], 'a', 'a')) === JSON.stringify({ ids: [], anchor: null }),
)
check(
  'range-selection',
  JSON.stringify(rangeSelection(['b'], 'b', 'd', ['a', 'b', 'c', 'd'])) ===
    JSON.stringify({ ids: ['b', 'c', 'd'], anchor: 'b' }),
)
check(
  'range-selection-backwards',
  JSON.stringify(rangeSelection(['d'], 'd', 'b', ['a', 'b', 'c', 'd'])) ===
    JSON.stringify({ ids: ['b', 'c', 'd'], anchor: 'd' }),
)
check(
  'range-missing-anchor',
  JSON.stringify(rangeSelection(['b'], 'zzz', 'c', ['a', 'b', 'c'])) === JSON.stringify({ ids: ['c'], anchor: 'c' }),
)
check(
  'click-plain',
  JSON.stringify(selectionAfterClick({ ids: ['a'], anchor: 'a' }, 'b', {}, ['a', 'b'])) ===
    JSON.stringify({ ids: ['b'], anchor: 'b' }),
)
check(
  'click-ctrl',
  JSON.stringify(selectionAfterClick({ ids: ['a'], anchor: 'a' }, 'b', { ctrlKey: true }, ['a', 'b'])) ===
    JSON.stringify({ ids: ['a', 'b'], anchor: 'b' }),
)
check(
  'click-shift',
  JSON.stringify(selectionAfterClick({ ids: ['a'], anchor: 'a' }, 'c', { shiftKey: true }, ['a', 'b', 'c'])) ===
    JSON.stringify({ ids: ['a', 'b', 'c'], anchor: 'a' }),
)

const rects = [
  { id: 'a', left: 0, top: 0, right: 50, bottom: 50 },
  { id: 'b', left: 60, top: 0, right: 110, bottom: 50 },
  { id: 'c', left: 0, top: 60, right: 50, bottom: 110 },
]
check(
  'marquee-hits',
  JSON.stringify(selectionFromBox(rects, { left: 40, top: 40, right: 70, bottom: 70 })) ===
    JSON.stringify(['a', 'b', 'c']),
)
check(
  'marquee-single',
  JSON.stringify(selectionFromBox(rects, { left: 10, top: 10, right: 20, bottom: 20 })) === JSON.stringify(['a']),
)
check(
  'marquee-edge-touch-miss',
  JSON.stringify(selectionFromBox(rects, { left: 50, top: 0, right: 60, bottom: 50 })) === JSON.stringify([]),
)
check('marquee-bad-box', selectionFromBox(rects, null).length === 0)

/* ------------------------------------------------------------------ */
/* mixed workspace/session selection + subagent exclusion              */
/* ------------------------------------------------------------------ */

const SP_KEY = sessionSelectionKey('sp')
const SC_KEY = sessionSelectionKey('sc')
check('session-selection-key', sessionSelectionKey('sp') === 'session:sp' && sessionSelectionKey(null) === '')
check(
  'split-selection-keys',
  (() => {
    const split = splitSelectionKeys(['w1', SP_KEY, 'w2', SP_KEY, SC_KEY, '', null])
    return (
      JSON.stringify(split.workspaceIds) === JSON.stringify(['w1', 'w2']) &&
      JSON.stringify(split.sessionIds) === JSON.stringify(['sp', 'sc'])
    )
  })(),
  splitSelectionKeys(['w1', SP_KEY, 'w2', SP_KEY, SC_KEY, '', null]),
)
check(
  'mixed-click-ctrl',
  (() => {
    const next = selectionAfterClick({ ids: ['w1'], anchor: 'w1' }, SP_KEY, { ctrlKey: true }, ['w1', SP_KEY])
    return JSON.stringify(next.ids) === JSON.stringify(['w1', SP_KEY]) && next.anchor === SP_KEY
  })(),
  selectionAfterClick({ ids: ['w1'], anchor: 'w1' }, SP_KEY, { ctrlKey: true }, ['w1', SP_KEY]),
)
check(
  'mixed-click-shift',
  (() => {
    const next = selectionAfterClick({ ids: ['w1'], anchor: 'w1' }, SC_KEY, { shiftKey: true }, ['w1', SP_KEY, SC_KEY])
    return JSON.stringify(next.ids) === JSON.stringify(['w1', SP_KEY, SC_KEY])
  })(),
  selectionAfterClick({ ids: ['w1'], anchor: 'w1' }, SC_KEY, { shiftKey: true }, ['w1', SP_KEY, SC_KEY]),
)
check(
  'ordered-selection-excludes-subagent',
  JSON.stringify(
    orderedSelectionKeys('list', rows, [
      { kind: 'workspace', id: 'w1' },
      { kind: 'session', selectable: true, selectionKey: SP_KEY },
      { kind: 'session', selectable: false, selectionKey: null },
      { kind: 'session', selectable: true, selectionKey: sessionSelectionKey('sx') },
    ]),
  ) === JSON.stringify(['w1', SP_KEY, 'session:sx']),
)
check(
  'ordered-selection-grid',
  JSON.stringify(orderedSelectionKeys('grid', rows, [])) === JSON.stringify(['w1', 'w2', 'w3']),
)

check(
  'delete-plan-mixed',
  (() => {
    const plan = deleteSelectionPlan(['w1', SP_KEY, SC_KEY, 'w-missing'], rows, SESSION_ROWS)
    return (
      JSON.stringify(plan.workspaceIds) === JSON.stringify(['w1']) &&
      JSON.stringify(plan.sessionIds) === JSON.stringify(['sp']) &&
      plan.sessions.length === 1 &&
      plan.sessions[0].workspaceId === 'w1'
    )
  })(),
  deleteSelectionPlan(['w1', SP_KEY, SC_KEY, 'w-missing'], rows, SESSION_ROWS),
)
check(
  'delete-plan-only-subagent-empty',
  (() => {
    const plan = deleteSelectionPlan([SC_KEY], rows, SESSION_ROWS)
    return plan.workspaceIds.length === 0 && plan.sessionIds.length === 0
  })(),
  deleteSelectionPlan([SC_KEY], rows, SESSION_ROWS),
)

check(
  'prune-workspace-expansion',
  (() => {
    const next = pruneWorkspaceExpansion(new Set(['w1', 'gone']), rows)
    return next instanceof Set && next.has('w1') && !next.has('gone') && next.size === 1
  })(),
  pruneWorkspaceExpansion(new Set(['w1', 'gone']), rows),
)
check(
  'prune-session-expansion',
  (() => {
    const next = pruneSessionExpansion(new Set(['sp', 'sc', 'gone']), SESSION_ROWS)
    return next instanceof Set && next.has('sp') && !next.has('sc') && !next.has('gone') && next.size === 1
  })(),
  pruneSessionExpansion(new Set(['sp', 'sc', 'gone']), SESSION_ROWS),
)
check(
  'prune-selection-mixed',
  (() => {
    const next = pruneSelectionKeys(['w1', 'w-missing', SP_KEY, SC_KEY, 'session:gone'], rows, SESSION_ROWS)
    return JSON.stringify(next) === JSON.stringify(['w1', SP_KEY])
  })(),
  pruneSelectionKeys(['w1', 'w-missing', SP_KEY, SC_KEY, 'session:gone'], rows, SESSION_ROWS),
)
check(
  'prune-selection-no-sessions-keeps',
  (() => {
    const next = pruneSelectionKeys([SP_KEY], rows, {})
    return JSON.stringify(next) === JSON.stringify([SP_KEY])
  })(),
  pruneSelectionKeys([SP_KEY], rows, {}),
)
check(
  'prune-selection-loading-session-kept',
  (() => {
    const next = pruneSelectionKeys([SP_KEY], rows, {
      w1: { status: 'loading', sessions: SESSION_ROWS.w1.sessions },
      w2: { status: 'ready', sessions: [] },
    })
    return JSON.stringify(next) === JSON.stringify([SP_KEY])
  })(),
  pruneSelectionKeys([SP_KEY], rows, {
    w1: { status: 'loading', sessions: SESSION_ROWS.w1.sessions },
    w2: { status: 'ready', sessions: [] },
  }),
)

/* ------------------------------------------------------------------ */
/* content-coordinate marquee + clipping                               */
/* ------------------------------------------------------------------ */

check(
  'content-point-scrolled',
  (() => {
    const point = contentPoint(130, 90, { left: 100, top: 50 }, 20, 30)
    return point.x === 50 && point.y === 70
  })(),
  contentPoint(130, 90, { left: 100, top: 50 }, 20, 30),
)
check(
  'marquee-clip-panel-and-header',
  (() => {
    const clip = clipMarqueeBox(
      { x: 120, y: 100 },
      { x: 900, y: 800 },
      { left: 100, top: 80, right: 500, bottom: 420, width: 400, height: 340 },
      28,
    )
    return (
      clip.left === 120 &&
      clip.top === 108 &&
      clip.width === 380 &&
      clip.height === 312 &&
      clip.visible === true &&
      clip.borderRight === 1 &&
      clip.borderBottom === 1
    )
  })(),
  clipMarqueeBox(
    { x: 120, y: 100 },
    { x: 900, y: 800 },
    { left: 100, top: 80, right: 500, bottom: 420, width: 400, height: 340 },
    28,
  ),
)
check(
  'marquee-clip-outside-hidden',
  clipMarqueeBox(
    { x: 900, y: 900 },
    { x: 920, y: 920 },
    { left: 100, top: 80, right: 500, bottom: 420, width: 400, height: 340 },
    0,
  ).visible === false,
)

/* ------------------------------------------------------------------ */
/* drag payload                                                        */
/* ------------------------------------------------------------------ */

const single = workspaceDragPayload(rows, ['w1'], 'w1')
check(
  'drag-payload-kind',
  single.kind === 'workspace' &&
    single.id === 'w1' &&
    single.path === 'D:\\a' &&
    single.title === 'Alpha' &&
    single.sessionCount === 2 &&
    single.activeSessionId === 's1',
  single,
)
check(
  'drag-payload-count',
  single.count === 1 && JSON.stringify(single.ids) === JSON.stringify(['w1']) && single.items.length === 1,
  single,
)
check('drag-payload-text', workspaceDragText(single) === 'D:\\a')
const multi = workspaceDragPayload(rows, ['w1', 'w2'], 'w1')
check(
  'drag-payload-multi',
  multi.count === 2 &&
    multi.items.length === 2 &&
    multi.ids[1] === 'w2' &&
    multi.items[1].sessionCount === 0 &&
    multi.items[1].activeSessionId === 's2-live',
  multi,
)
check('drag-payload-empty', workspaceDragPayload(rows, [], null) === null)
check(
  'drag-reference-fields',
  (() => {
    const reference = workspaceReference(rows[1])
    return (
      reference.kind === 'workspace' &&
      reference.id === 'w2' &&
      reference.path === 'D:\\b' &&
      reference.title === 'Beta' &&
      reference.sessionCount === 0 &&
      reference.activeSessionId === 's2-live' &&
      reference.busy === true
    )
  })(),
)

const SESSION_DRAG_ROWS = {
  w1: {
    status: 'ready',
    sessions: SESSION_ROWS.w1.sessions.map((session) =>
      Object.assign({}, session, {
        activeSessionId: session.id === 'sp' ? 'sp-live' : null,
      }),
    ),
  },
}
const sessionDrag = selectionDragPayload(rows, SESSION_DRAG_ROWS, [SP_KEY], SP_KEY)
check(
  'drag-session-kind',
  Boolean(sessionDrag) &&
    sessionDrag.kind === 'session' &&
    sessionDrag.sessionId === 'sp' &&
    sessionDrag.workspaceId === 'w1' &&
    sessionDrag.title === '父会话' &&
    sessionDrag.archived === false &&
    sessionDrag.activeSessionId === 'sp-live',
  sessionDrag,
)
check(
  'drag-session-items',
  sessionDrag.count === 1 &&
    sessionDrag.items.length === 1 &&
    sessionDrag.items[0].kind === 'session' &&
    sessionDrag.items[0].sessionId === 'sp',
  sessionDrag,
)
check('drag-session-text', selectionDragText(sessionDrag) === 'sp', selectionDragText(sessionDrag))
const mixedDrag = selectionDragPayload(rows, SESSION_DRAG_ROWS, ['w1', SP_KEY, SC_KEY], 'w1')
check(
  'drag-mixed-kind',
  Boolean(mixedDrag) &&
    mixedDrag.kind === 'mixed' &&
    mixedDrag.count === 2 &&
    mixedDrag.workspaceCount === 1 &&
    mixedDrag.sessionCount === 1,
  mixedDrag,
)
check(
  'drag-mixed-items',
  mixedDrag.workspaces.length === 1 &&
    mixedDrag.workspaces[0].kind === 'workspace' &&
    mixedDrag.sessions.length === 1 &&
    mixedDrag.sessions[0].sessionId === 'sp' &&
    mixedDrag.items.map((item) => item.kind).join(',') === 'workspace,session',
  mixedDrag,
)
check('drag-mixed-text', selectionDragText(mixedDrag) === 'D:\\a\nsp', selectionDragText(mixedDrag))
check(
  'drag-subagent-excluded',
  (() => {
    const payload = selectionDragPayload(rows, SESSION_DRAG_ROWS, [SC_KEY], SC_KEY)
    return payload === null
  })(),
)
check(
  'session-reference-shape',
  (() => {
    const reference = sessionReference({ id: 's1', title: 'T', archived: true, activeSessionId: 's1' }, 'w1')
    return (
      reference.kind === 'session' &&
      reference.sessionId === 's1' &&
      reference.id === 's1' &&
      reference.workspaceId === 'w1' &&
      reference.title === 'T' &&
      reference.archived === true &&
      reference.activeSessionId === 's1'
    )
  })(),
)

/* ------------------------------------------------------------------ */
/* data merge                                                          */
/* ------------------------------------------------------------------ */

const merged = mergeMetricList([{ id: 'old' }], { revision: 2, workspaces: METRICS })
check('merge-metrics-replaces', merged.length === 3 && merged[0].id === 'w1')
check('merge-metrics-unchanged-keeps', mergeMetricList(METRICS, { unchanged: true, workspaces: [] }).length === 3)
check('merge-metrics-missing-keeps', mergeMetricList(METRICS, {}).length === 3)
const cardMap = mergeCardMap({}, { cards: [{ id: 'w1' }, { id: 'w2' }] })
check('merge-cards', Object.keys(cardMap).length === 2 && cardMap.w2.id === 'w2')
check('merge-cards-unchanged', Object.keys(mergeCardMap(cardMap, { unchanged: true })).length === 2)
const capped = mergeCardMap(
  {},
  {
    cards: Array.from({ length: MAX_CARDS + 5 }, (_, index) => ({ id: 'c' + index })),
  },
)
check('merge-cards-bounded', Object.keys(capped).length === MAX_CARDS, Object.keys(capped).length)
check(
  'merge-cards-moves-to-end',
  (() => {
    const re = mergeCardMap({ a: { id: 'a' }, b: { id: 'b' } }, { cards: [{ id: 'a' }] })
    return Object.keys(re).join(',') === 'b,a'
  })(),
)

/* ------------------------------------------------------------------ */
/* data source: fixture mode + real RPC intent                         */
/* ------------------------------------------------------------------ */

function fixtureDataset(overrides) {
  return Object.assign(
    {
      metrics: {
        revision: 3,
        includeArchived: false,
        sessionsAvailable: true,
        sessionsError: null,
        workspaces: METRICS,
      },
      cards: { revision: 3, provider: 'latest-mtime', cards: Object.values(CARDS) },
    },
    overrides || {},
  )
}

check('poll-constants', WM_POLL_VISIBLE_MS === 2000 && WM_POLL_HIDDEN_MS === 15000)
{
  const requests = []
  const source = createWorkspaceDatasetSource({
    rpc: null,
    now: () => NOW,
    fixture: fixtureDataset(),
    includeArchived: false,
    wantsCards: true,
    onRequest: (record) => requests.push(record),
  })
  const initial = source.snapshot()
  check(
    'dataset-fixture-initial',
    initial.status === 'ready' && initial.metrics.length === 3 && Object.keys(initial.cards).length === 3,
    {
      status: initial.status,
      metrics: initial.metrics.length,
      cards: Object.keys(initial.cards).length,
    },
  )
  check('dataset-provider', initial.provider === 'latest-mtime')
  source.setCardsScope(['w1', 'w2'])
  check(
    'dataset-scope-records',
    requests.some(
      (record) =>
        record.action === 'workspaceCards' && JSON.stringify(record.payload.ids) === JSON.stringify(['w1', 'w2']),
    ),
    requests,
  )
  const before = requests.length
  source.configure({ includeArchived: true })
  check(
    'dataset-archive-request',
    requests
      .slice(before)
      .some((record) => record.action === 'workspaceMetrics' && record.payload.includeArchived === true),
    requests.slice(before),
  )
  check('dataset-archive-state', source.snapshot().includeArchived === true)
  const pollBefore = requests.filter((record) => record.action === 'workspaceMetrics').length
  await source.refresh()
  const pollAfter = requests.filter((record) => record.action === 'workspaceMetrics').length
  check('dataset-poll-records', pollAfter === pollBefore + 1, { pollBefore, pollAfter })
  check('dataset-poll-delay', [0, WM_POLL_VISIBLE_MS].includes(source.pollDelay()), source.pollDelay())

  let notified = 0
  const unsubscribe = source.subscribe(() => {
    notified += 1
  })
  await source.refresh()
  check('dataset-subscribe', notified > 0)
  unsubscribe()
  source.dispose()
}

{
  // Lazy `workspaceSessions`: one request per expand + archive scope, cached.
  const requests = []
  const source = createWorkspaceDatasetSource({
    rpc: null,
    now: () => NOW,
    fixture: fixtureDataset({
      sessions: {
        w1: {
          revision: 2,
          sessions: SESSION_ROWS.w1.sessions,
        },
      },
    }),
    wantsCards: false,
    onRequest: (record) => requests.push(record),
  })
  check('sessions-fixture-not-prefetched', !source.snapshot().sessions.w1)
  const firstLoad = await source.loadSessions('w1')
  check(
    'sessions-load-request',
    firstLoad.status === 'ready' &&
      firstLoad.sessions.length === 2 &&
      requests.filter((record) => record.action === 'workspaceSessions').length === 1 &&
      requests.find((record) => record.action === 'workspaceSessions').payload.workspaceId === 'w1',
  )
  check(
    'sessions-fixture-applied',
    source.snapshot().sessions.w1 &&
      source.snapshot().sessions.w1.status === 'ready' &&
      source.snapshot().sessions.w1.sessions.length === 2,
  )
  const requestCount = requests.filter((record) => record.action === 'workspaceSessions').length
  await source.loadSessions('w1')
  check(
    'sessions-load-cached',
    requests.filter((record) => record.action === 'workspaceSessions').length === requestCount,
  )
  const unknown = await source.loadSessions('w-no-sessions')
  check('sessions-fixture-empty-default', unknown.status === 'ready' && unknown.sessions.length === 0)
  const beforeForce = requests.filter((record) => record.action === 'workspaceSessions').length
  const forced = await source.loadSessions('w1', { force: true })
  check(
    'sessions-fixture-force-reload',
    forced.status === 'ready' &&
      requests.filter((record) => record.action === 'workspaceSessions').length === beforeForce + 1,
  )
  source.dispose()
}

{
  const calls = []
  const source = createWorkspaceDatasetSource({
    rpc: async (action, payload) => {
      calls.push({ action, payload })
      if (action === 'workspaceSessions') {
        if (payload.workspaceId === 'w-bad') throw new Error('session api down')
        return {
          revision: 9,
          workspaceId: payload.workspaceId,
          includeArchived: payload.includeArchived,
          sessions: SESSION_ROWS.w1.sessions,
        }
      }
      if (action === 'workspaceMetrics') return { revision: 1, workspaces: METRICS }
      return {}
    },
    now: () => NOW,
    wantsCards: false,
  })
  const loaded = await source.loadSessions('w1')
  const call = calls.find((item) => item.action === 'workspaceSessions')
  check(
    'sessions-rpc-request',
    Boolean(call) &&
      call.payload.workspaceId === 'w1' &&
      call.payload.includeArchived === false &&
      call.payload.budgetMs > 0,
    call,
  )
  check(
    'sessions-rpc-reply',
    loaded.status === 'ready' &&
      loaded.revision === 9 &&
      loaded.sessions.length === 2 &&
      source.snapshot().sessions.w1.status === 'ready',
  )
  await source.loadSessions('w1')
  check('sessions-rpc-cached', calls.filter((item) => item.action === 'workspaceSessions').length === 1)
  source.configure({ includeArchived: true })
  await source.refresh()
  await source.loadSessions('w1')
  const archivedCall = calls.filter((item) => item.action === 'workspaceSessions').pop()
  check(
    'sessions-rpc-archive-scope',
    archivedCall.payload.includeArchived === true,
    calls.filter((item) => item.action === 'workspaceSessions'),
  )
  const failed = await source.loadSessions('w-bad')
  check(
    'sessions-rpc-error',
    failed.status === 'error' && failed.sessions.length === 0 && String(failed.error).includes('session api down'),
    failed,
  )
  const failedRequests = calls.filter((item) => item.action === 'workspaceSessions').length
  await source.loadSessions('w-bad')
  check(
    'sessions-rpc-error-cached',
    calls.filter((item) => item.action === 'workspaceSessions').length === failedRequests,
  )
  source.dispose()
}

{
  const errorSource = createWorkspaceDatasetSource({
    rpc: null,
    now: () => NOW,
    fixture: fixtureDataset({ metricsError: 'sessionController.list 不可用' }),
    wantsCards: false,
  })
  const errored = errorSource.snapshot()
  check(
    'dataset-fixture-error',
    errored.status === 'error' && String(errored.error).includes('sessionController'),
    errored,
  )
  errorSource.dispose()
}

{
  const calls = []
  const rpcSource = createWorkspaceDatasetSource({
    rpc: async (action, payload) => {
      calls.push({ action, payload })
      if (action === 'workspaceMetrics') {
        return { revision: 5, includeArchived: false, sessionsAvailable: true, workspaces: METRICS }
      }
      if (action === 'workspaceCards') return { revision: 5, provider: 'latest-mtime', cards: [] }
      return {}
    },
    now: () => NOW,
    wantsCards: true,
  })
  rpcSource.setCardsScope(['w1'])
  await rpcSource.refresh()
  check(
    'rpc-summary-applied',
    rpcSource.snapshot().metrics.length === 3 &&
      rpcSource.snapshot().revision === 5 &&
      rpcSource.snapshot().status === 'ready',
  )
  const metricsCall = calls.find((call) => call.action === 'workspaceMetrics')
  check(
    'rpc-summary-request-shape',
    Boolean(metricsCall) &&
      metricsCall.payload.includeArchived === false &&
      metricsCall.payload.sinceRevision === 0 &&
      metricsCall.payload.budgetMs > 0,
    metricsCall,
  )
  check(
    'rpc-cards-request-shape',
    calls.some(
      (call) =>
        call.action === 'workspaceCards' &&
        call.payload.limitFiles === 2 &&
        JSON.stringify(call.payload.ids) === JSON.stringify(['w1']),
    ),
    calls.filter((call) => call.action === 'workspaceCards'),
  )
  await rpcSource.refresh()
  const summaries = calls.filter((call) => call.action === 'workspaceMetrics')
  check(
    'rpc-since-revision',
    summaries[1].payload.sinceRevision === 5,
    summaries.map((call) => call.payload.sinceRevision),
  )
  rpcSource.dispose()
}

{
  const failing = createWorkspaceDatasetSource({
    rpc: async () => {
      throw new Error('metrics down')
    },
    now: () => NOW,
  })
  await failing.refresh()
  const failedState = failing.snapshot()
  check(
    'rpc-error-keeps-data',
    failedState.status === 'error' && String(failedState.error).includes('metrics down'),
    failedState,
  )
  check('rpc-error-does-not-fake-zero', failedState.metrics.length === 0)
  failing.dispose()
}

/* ------------------------------------------------------------------ */
/* live assistant line channel                                         */
/* ------------------------------------------------------------------ */

{
  let clock = 1000
  const streams = new Map()
  const emitted = []
  const live = createWorkspaceLiveLines({
    openFollow: (options) => {
      const handle = {
        sessionId: options.sessionId,
        options,
        close() {
          handle.closed = true
        },
      }
      streams.set(options.sessionId, handle)
      return handle
    },
    onLine: (workspaceId, update) => emitted.push({ workspaceId, ...update }),
    now: () => clock,
  })

  live.sync([
    { workspaceId: 'w1', sessionId: 's1' },
    { workspaceId: 'w2', sessionId: 's2' },
    { workspaceId: 'w3', sessionId: 's3' },
  ])
  check('live-no-fixed-stream-cap', live.active().length === 3 && live.active().join(',') === 'w1,w2,w3', live.active())
  check(
    'live-connecting-state',
    emitted.some((item) => item.workspaceId === 'w1' && item.state === 'connecting' && item.sessionId === 's1'),
  )
  check('live-follow-targets-session', streams.get('s1').sessionId === 's1' && live.sessionOf('w1') === 's1')

  streams.get('s1').options.onFrames([
    {
      type: 'assistant-stream',
      frame: { type: 'start', turn: 1 },
    },
  ])
  streams.get('s1').options.onFrames([
    {
      type: 'assistant-stream',
      frame: { type: 'chunk', chunk: { type: 'text-delta', text: '第一行\n第二' } },
    },
  ])
  clock = 1200
  streams.get('s1').options.onFrames([
    {
      type: 'assistant-stream',
      frame: { type: 'chunk', chunk: { type: 'text-delta', text: '行继续' } },
    },
  ])
  const texts = emitted.filter((item) => item.workspaceId === 'w1' && item.text)
  check(
    'live-folds-text-deltas',
    texts.length >= 1 &&
      texts[texts.length - 1].text === '第一行\n第二行继续' &&
      texts[texts.length - 1].line === '第二行继续',
    texts.slice(-2),
  )

  // Throttle: a delta within 100ms of the last emit is coalesced, then flushed.
  clock = 1250
  const before = emitted.length
  streams.get('s1').options.onFrames([
    {
      type: 'assistant-stream',
      frame: { type: 'chunk', chunk: { type: 'text-delta', text: '！' } },
    },
  ])
  check('live-throttle-window', emitted.length === before)
  await new Promise((resolve) => setTimeout(resolve, LIVE_THROTTLE_MS + 40))
  const after = emitted.filter((item) => item.workspaceId === 'w1' && item.text)
  check(
    'live-throttle-flush',
    after.length > texts.length && after[after.length - 1].text === '第一行\n第二行继续！',
    after.slice(-2),
  )
  check('live-throttle-constant', LIVE_THROTTLE_MS === 100)

  // A new `start` resets the buffer (next turn, not the previous answer).
  streams.get('s1').options.onFrames([{ type: 'assistant-stream', frame: { type: 'start' } }])
  clock = 1400
  streams.get('s1').options.onFrames([
    {
      type: 'assistant-stream',
      frame: { type: 'chunk', chunk: { type: 'text-delta', text: '新回答' } },
    },
  ])
  check(
    'live-start-resets',
    emitted[emitted.length - 1].text === '新回答' && emitted[emitted.length - 1].state === 'streaming',
    emitted[emitted.length - 1],
  )

  // `end` keeps the completed beginning and never leaves a streaming state.
  streams.get('s1').options.onFrames([{ type: 'assistant-stream', frame: { type: 'end' } }])
  check(
    'live-end-done',
    emitted[emitted.length - 1].state === 'done' &&
      emitted[emitted.length - 1].text === '新回答' &&
      emitted[emitted.length - 1].workspaceId === 'w1',
    emitted[emitted.length - 1],
  )

  // A fallback transport is closed and not retried within the cooldown.
  streams.get('s2').options.onStatus({ state: 'fallback', error: 'boom' })
  check(
    'live-fallback-closes',
    streams.get('s2').closed === true && emitted.some((item) => item.workspaceId === 'w2' && item.state === 'fallback'),
  )
  const activeAfterFallback = live.active()
  live.sync([
    { workspaceId: 'w2', sessionId: 's2' },
    { workspaceId: 'w3', sessionId: 's3' },
  ])
  check('live-fallback-cooldown', !live.active().includes('w2'), {
    activeAfterFallback,
    active: live.active(),
  })
  live.dispose()
  check('live-dispose', live.active().length === 0)
}

// Simulated transport (the S38 `__FM_TEST__` seam): same targets, same frame
// parser, no socket. This is how a browser test proves the live target is the
// running `activeSessionId` and that chunks reach the card.
{
  const emitted = []
  const live = createWorkspaceLiveLines({
    onLine: (workspaceId, update) => emitted.push({ workspaceId, ...update }),
    now: () => 5000,
  })
  live.sync(
    [
      { workspaceId: 'w1', sessionId: 's-run' },
      { workspaceId: 'w2', sessionId: 's-latest-fallback' },
    ],
    { simulated: true },
  )
  check(
    'live-simulated-target',
    live.sessionOf('w1') === 's-run' &&
      live.sessionOf('w2') === 's-latest-fallback' &&
      emitted.some((item) => item.workspaceId === 'w1' && item.simulated === true),
    emitted.slice(0, 2),
  )
  check('live-inject-requires-active-stream', live.inject('missing', []) === false)
  check('live-inject-session-mismatch', live.inject('w1', [], 'other-session') === false)
  const frames = [
    {
      type: 'assistant-stream',
      frame: { type: 'start' },
    },
    {
      type: 'assistant-stream',
      frame: { type: 'chunk', chunk: { type: 'text-delta', text: '流式第一行\n流式第二' } },
    },
  ]
  check('live-inject-accepts-frame', live.inject('w1', frames, 's-run') === true)
  await new Promise((resolve) => setTimeout(resolve, LIVE_THROTTLE_MS + 40))
  const streamed = emitted.filter((item) => item.workspaceId === 'w1' && item.text)
  check(
    'live-inject-chunk-text',
    streamed.length >= 1 && streamed[streamed.length - 1].text === '流式第一行\n流式第二',
    streamed.slice(-1),
  )
  live.inject('w1', [{ type: 'assistant-stream', frame: { type: 'end' } }], 's-run')
  check(
    'live-inject-end-done',
    emitted[emitted.length - 1].state === 'done' && emitted[emitted.length - 1].text === '流式第一行\n流式第二',
    emitted[emitted.length - 1],
  )
  live.dispose()
}

// Assistant text from `session/follow` opening snapshots and durable event
// settlements. The snapshot baseline is the fix for "open the supervisor after
// generation already started": the compact in-flight stream is replayed before
// any new `assistant-stream` chunk arrives.
{
  const compactRecords = [
    { type: 'text-chunks', time0: 1, index: 0, dt: [1], texts: ['第一行\n', '第二行'] },
    { type: 'reasoning-chunks', time0: 2, index: 1, dt: [], texts: ['思考'] },
    { type: 'tool-call-chunks', time0: 3, index: 2, dt: [], id: 't1', args: ['{}'] },
    { type: 'text-chunks', time0: 4, index: 3, dt: [], texts: ['第三段'] },
    { type: 'chunk', time: 5, chunk: { type: 'text-delta', index: 4, text: '第四段' } },
    { type: 'chunk', time: 6, chunk: { type: 'reasoning-delta', index: 5, text: '不要' } },
  ]
  check(
    'assistant-text-compact-stream',
    textFromCompactStream(compactRecords) === '第一行\n第二行\n第三段\n第四段',
    textFromCompactStream(compactRecords),
  )
  check('assistant-text-empty-stream', textFromCompactStream(null) === '' && textFromCompactStream([]) === '')
  check(
    'assistant-text-caps',
    textFromCompactStream(
      [{ type: 'text-chunks', time0: 1, index: 0, dt: [], texts: ['x'.repeat(ASSISTANT_TEXT_MAX + 10)] }],
      32,
    ).length === 32,
  )
  const snapshotFrame = {
    type: 'snapshot',
    assistantStream: {
      revision: 7,
      activeAttempt: {
        attemptId: 'attempt-1',
        startedAfterSeq: 10,
        turn: 1,
        step: 1,
        nextIndex: 2,
        stream: [{ type: 'text-chunks', time0: 1, index: 0, dt: [1], texts: ['打开前已生成\n', '的回复'] }],
      },
    },
  }
  check('assistant-text-snapshot-baseline', snapshotAssistantText(snapshotFrame) === '打开前已生成\n的回复')
  check(
    'assistant-text-snapshot-missing',
    snapshotAssistantText(null) === '' &&
      snapshotAssistantText({ type: 'snapshot' }) === '' &&
      snapshotAssistantText({ type: 'snapshot', assistantStream: { revision: 3 } }) === '',
  )
  check(
    'assistant-text-event-stream',
    eventAssistantText({
      type: 'assistant/message',
      data: { stream: [{ type: 'text-chunks', time0: 1, index: 0, dt: [], texts: ['已完成回复'] }] },
    }) === '已完成回复',
  )
  check(
    'assistant-text-event-message-fallback',
    eventAssistantText({
      type: 'assistant/message',
      data: {
        message: {
          content: [
            { type: 'text', text: '第一段' },
            { type: 'reasoning', text: '思考' },
            { type: 'text', text: '第二段' },
          ],
        },
      },
    }) === '第一段\n第二段',
  )
  check(
    'assistant-text-event-attempt',
    eventAssistantText({
      type: 'assistant/attempt',
      data: { stream: [{ type: 'text-chunks', time0: 1, index: 0, dt: [], texts: ['中断前'] }] },
    }) === '中断前',
  )
  check(
    'assistant-text-event-unrelated',
    eventAssistantText({ type: 'turn/start', data: { turn: 1 } }) === '' && eventAssistantText(null) === '',
  )
}

/* ------------------------------------------------------------------ */
/* compact reasoning/tool process rows (busy card)                */
/* ------------------------------------------------------------------ */

{
  const compact = parseCompactAttempt([
    { type: 'reasoning-chunks', time0: 1, index: 0, dt: [], texts: ['先分析用户需求\n', '再决定'] },
    {
      type: 'tool-call-chunks',
      time0: 2,
      index: 1,
      dt: [],
      id: 'call-1',
      name: 'pwsh',
      args: ['{"command":"npm', ' test"}'],
    },
    { type: 'text-chunks', time0: 3, index: 2, dt: [], texts: ['已定位问题\n', '开始修复'] },
  ])
  const processRows = attemptProcessRows(compact)
  check(
    'process-compact-reasoning',
    processRows.length === 2 &&
      processRows[0].kind === 'reasoning' &&
      processRows[0].label === '思考' &&
      processRows[0].detail === '先分析用户需求' &&
      processRows[0].state === 'running',
    processRows,
  )
  check(
    'process-compact-tool',
    processRows[1].kind === 'tool' &&
      processRows[1].label === '运行命令' &&
      processRows[1].detail === 'npm test' &&
      processRows[1].state === 'running',
    processRows[1],
  )
  check(
    'process-reasoning-running-latest',
    attemptProcessRows(
      parseCompactAttempt([{ type: 'reasoning-chunks', time0: 1, index: 0, dt: [], texts: ['第一段\n\n第二段\n\n'] }]),
    )[0].detail === '第二段',
  )
  check('process-compact-answer', attemptAnswer(compact) === '已定位问题\n开始修复', attemptAnswer(compact))
  check(
    'process-compact-unnamed-tool',
    (() => {
      const rows = attemptProcessRows(
        parseCompactAttempt([
          {
            type: 'tool-call-chunks',
            time0: 1,
            index: 0,
            dt: [],
            id: 'call-unnamed',
            args: ['{"command":"npm run build"}'],
          },
        ]),
      )
      return rows.length === 1 && rows[0].label === '工具调用' && rows[0].detail === 'npm run build'
    })(),
  )
  check(
    'process-native-line-format',
    formatProcessLine(processRows[0]) === '✦ 思考 · 先分析用户需求' &&
      formatProcessLine(processRows[1]) === '▸ 运行命令 · npm test',
    processRows.map(formatProcessLine),
  )
  check(
    'process-compact-detail-cap',
    attemptProcessRows(
      parseCompactAttempt([
        { type: 'reasoning-chunks', time0: 1, index: 0, dt: [], texts: ['x'.repeat(PROCESS_DETAIL_MAX + 40)] },
      ]),
    )[0].detail.length === PROCESS_DETAIL_MAX &&
      attemptProcessRows(
        parseCompactAttempt([
          { type: 'reasoning-chunks', time0: 1, index: 0, dt: [], texts: ['x'.repeat(PROCESS_DETAIL_MAX + 40)] },
        ]),
      )[0].detail.endsWith('…'),
  )

  // assistant-stream deltas: reasoning/text/tool arguments accumulate.
  const streamed = emptyAttempt()
  applyStreamFrame(streamed, { type: 'chunk', chunk: { type: 'reasoning-delta', text: '实时思考\n' } })
  applyStreamFrame(streamed, { type: 'chunk', chunk: { type: 'text-delta', text: '实时回答' } })
  applyStreamFrame(streamed, {
    type: 'chunk',
    chunk: { type: 'tool-call-delta', id: 'call-live', name: 'pwsh', argumentsDelta: '{"command":"git ' },
  })
  applyStreamFrame(streamed, {
    type: 'chunk',
    chunk: { type: 'tool-call-delta', id: 'call-live', name: 'pwsh', argumentsDelta: 'status"}' },
  })
  const streamedRows = attemptProcessRows(streamed)
  check(
    'process-reasoning-delta',
    streamedRows.some((row) => row.kind === 'reasoning' && row.detail === '实时思考'),
    streamedRows,
  )
  check('process-text-delta', attemptAnswer(streamed) === '实时回答', attemptAnswer(streamed))
  check(
    'process-tool-call-delta',
    streamedRows.some((row) => row.kind === 'tool' && row.label === '运行命令' && row.detail === 'git status'),
    streamedRows,
  )
  applyStreamFrame(streamed, { type: 'start' })
  check(
    'process-stream-start-restarts-attempt',
    attemptAnswer(streamed) === '' &&
      !attemptProcessRows(streamed).some((row) => row.kind === 'reasoning') &&
      attemptProcessRows(streamed).some((row) => row.kind === 'tool'),
    attemptProcessRows(streamed),
  )

  // Durable tool/call + tool/result (including an error's first result line).
  const evented = emptyAttempt()
  check(
    'process-tool-call-action',
    applyProcessEvent(evented, {
      type: 'tool/call',
      data: { turn: 1, step: 1, callId: 'call-event', name: 'pwsh', arguments: '{"command":"npm run test:full"}' },
    }).action === 'update',
  )
  check(
    'process-tool-call-row',
    attemptProcessRows(evented).some(
      (row) =>
        row.kind === 'tool' &&
        row.label === '运行命令' &&
        row.detail === 'npm run test:full' &&
        row.state === 'running',
    ),
    attemptProcessRows(evented),
  )
  applyProcessEvent(evented, {
    type: 'tool/result',
    data: {
      turn: 1,
      step: 1,
      message: {
        role: 'tool',
        toolCallId: 'call-event',
        isError: true,
        content: [{ type: 'text', text: 'FAIL first line\nsecond line' }],
      },
    },
  })
  check(
    'process-tool-result-error',
    attemptProcessRows(evented).some(
      (row) => row.kind === 'tool' && row.state === 'error' && row.detail === 'FAIL first line',
    ),
    attemptProcessRows(evented),
  )
  applyProcessEvent(evented, {
    type: 'tool/result',
    data: {
      turn: 1,
      step: 1,
      message: {
        role: 'tool',
        toolCallId: 'call-ghost',
        content: [{ type: 'text', text: 'output one\nmore' }],
      },
    },
  })
  check(
    'process-tool-result-without-call',
    attemptProcessRows(evented).some(
      (row) => row.kind === 'tool' && row.label === '工具调用' && row.detail === 'output one' && row.state === 'ok',
    ),
    attemptProcessRows(evented),
  )

  // A new turn clears reasoning, tool rows and the answer; settlement is an
  // action, not a row: the manager decides whether the card falls back.
  check(
    'process-turn-start-clear',
    applyProcessEvent(evented, {
      type: 'turn/start',
      data: { turn: 2 },
    }).action === 'clear' &&
      attemptProcessRows(evented).length === 0 &&
      attemptAnswer(evented) === '' &&
      attemptHasContent(evented) === false,
    attemptProcessRows(evented),
  )
  check(
    'process-step-message-keeps-rows',
    (() => {
      const state = emptyAttempt()
      applyProcessEvent(state, {
        type: 'tool/call',
        data: { turn: 2, step: 1, callId: 'keep-1', name: 'pwsh', arguments: '{"command":"ls"}' },
      })
      return (
        applyProcessEvent(state, {
          type: 'assistant/message',
          data: { turn: 2, step: 1, message: { role: 'assistant', content: [] }, stream: [] },
        }).action === 'update' && attemptProcessRows(state).length === 1
      )
    })(),
  )
  check(
    'process-turn-end-settles',
    applyProcessEvent(evented, {
      type: 'turn/end',
      data: { turn: 2, reason: { kind: 'stop' } },
    }).action === 'settle',
  )
  resetAttempt(evented)
  check('process-reset-attempt', attemptProcessRows(evented).length === 0 && attemptAnswer(evented) === '')

  // A follow snapshot has no active attempt while a tool runs. Its records
  // still carry the latest assistant step and the following tool/call; the
  // replay is what turns the busy card into `▸ 运行命令 · …` immediately.
  const replayed = replayAttemptRecords([
    { type: 'turn/start', data: { turn: 7 } },
    {
      type: 'assistant/message',
      data: {
        turn: 7,
        step: 1,
        stream: [
          { type: 'reasoning-chunks', time0: 1, index: 0, dt: [], texts: ['先检查'] },
          {
            type: 'tool-call-chunks',
            time0: 2,
            index: 1,
            dt: [],
            id: 'call-live',
            args: ['{"command":"Get-ChildItem"}'],
          },
        ],
      },
    },
    {
      type: 'tool/call',
      data: { turn: 7, step: 1, callId: 'call-live', name: 'pwsh', arguments: '{"command":"Get-ChildItem"}' },
    },
    {
      type: 'tool/result',
      data: {
        turn: 7,
        step: 1,
        message: { role: 'tool', toolCallId: 'call-live', content: [{ type: 'text', text: 'alpha.txt' }] },
      },
    },
  ])
  const replayedRows = attemptProcessRows(replayed)
  check(
    'process-snapshot-replay-tool',
    replayedRows.some(
      (row) => row.kind === 'tool' && row.label === '运行命令' && row.detail === 'Get-ChildItem' && row.state === 'ok',
    ),
    replayedRows,
  )
  check(
    'process-snapshot-replay-reasoning',
    replayedRows.some((row) => row.kind === 'reasoning' && row.label === '思考' && row.detail === '先检查'),
    replayedRows,
  )
  check(
    'process-snapshot-replay-empty',
    attemptProcessRows(replayAttemptRecords([])).length === 0 && attemptHasContent(replayAttemptRecords([])) === false,
  )

  // Cards retain every process row and the full answer; completed cards
  // hide process history while the card text viewport handles overflow.
  const threeRows = assistantPreviewLines(
    [
      { kind: 'tool', label: '读取', detail: 'a1', state: 'ok' },
      { kind: 'tool', label: '运行命令', detail: 'b1', state: 'ok' },
      { kind: 'reasoning', label: '思考', detail: 'c1', state: 'running' },
      { kind: 'tool', label: '运行命令', detail: 'b2', state: 'running' },
    ],
    '答案一\n答案二\n答案三',
    CARD_AI_LINES,
  )
  check(
    'card-process-and-answer-are-not-truncated',
    threeRows.length === 5 &&
      threeRows[0].detail === 'a1' &&
      threeRows[3].detail === 'b2' &&
      threeRows[4].kind === 'text' &&
      threeRows[4].text === '答案一\n答案二\n答案三',
    threeRows,
  )
  check(
    'card-process-without-answer-keeps-all-rows',
    assistantPreviewLines(
      [
        { kind: 'tool', label: '读取', detail: 'a1', state: 'ok' },
        { kind: 'tool', label: '读取', detail: 'a2', state: 'ok' },
        { kind: 'tool', label: '读取', detail: 'a3', state: 'ok' },
        { kind: 'tool', label: '读取', detail: 'a4', state: 'ok' },
      ],
      '',
    )
      .map((line) => line.detail)
      .join(',') === 'a1,a2,a3,a4',
  )

  const busyProcessModel = cardModel(rows[1], {
    localLive: { state: 'streaming', text: '回答开头', process: processRows },
  })
  check(
    'card-busy-process-streaming',
    busyProcessModel.assistantKind === 'streaming' &&
      busyProcessModel.assistantLines.some((line) => line.kind === 'tool') &&
      busyProcessModel.assistantLines.some((line) => line.kind === 'text'),
    busyProcessModel,
  )
  const processOnlyModel = cardModel(rows[1], {
    localLive: { state: 'streaming', text: '', process: processRows },
  })
  check(
    'card-busy-process-without-answer',
    processOnlyModel.assistantKind === 'streaming' &&
      processOnlyModel.assistantLines.length === processRows.length &&
      processOnlyModel.assistantText.includes('✦ 思考'),
    processOnlyModel,
  )
  const completedProcessModel = cardModel(rows[0], {
    localLive: { state: 'streaming', text: '流式回答', process: processRows },
  })
  check(
    'card-completed-hides-process',
    completedProcessModel.assistantLines.every((line) => line.kind === 'text') &&
      completedProcessModel.assistantText === '已完成\n\n第二段说明',
    completedProcessModel,
  )
  const emptyProcessModel = cardModel(rows[1], {})
  check(
    'card-busy-empty-process-no-fallback',
    emptyProcessModel.assistantKind === 'empty' &&
      emptyProcessModel.assistantText === '' &&
      emptyProcessModel.assistantLines.length === 0,
    emptyProcessModel,
  )
}

/* ------------------------------------------------------------------ */
/* card host warm-pump fallback (`metric.live`)                   */
/* ------------------------------------------------------------------ */

{
  // A Session started outside the plugin that is already thinking has no
  // opening `activeAttempt` in `session/follow`, so the card's own live data is
  // empty until the step commits. The Host row carries the in-flight attempt.
  const hostLive = {
    sessionId: 's2-live',
    text: '宿主回答第一行\n第二行',
    process: [
      { kind: 'reasoning', label: '思考', detail: '先检查上下文', state: 'running' },
      { kind: 'tool', label: '运行命令', detail: 'npm test', state: 'ok' },
    ],
    updatedAt: NOW,
  }
  // `cardModel` reads the Host attempt from `row.metric.live`; build a copy so
  // the shared fixture metrics stay untouched.
  const withHostLive = (live, baseRow) => {
    const row = baseRow || rows[1]
    return Object.assign({}, row, { metric: Object.assign({}, row.metric, { live }) })
  }
  const hostModel = cardModel(withHostLive(hostLive), {})
  check(
    'card-host-live-fallback',
    hostModel.assistantKind === 'streaming' &&
      hostModel.assistantLines.length === 3 &&
      hostModel.assistantLines[0].kind === 'reasoning' &&
      hostModel.assistantLines[0].detail === '先检查上下文' &&
      hostModel.assistantLines[1].kind === 'tool' &&
      hostModel.assistantLines[1].detail === 'npm test' &&
      hostModel.assistantLines[2].kind === 'text' &&
      hostModel.assistantLines[2].text === '宿主回答第一行\n第二行' &&
      hostModel.assistantText.includes('宿主回答第一行\n第二行') &&
      hostModel.hasAssistantText === true &&
      hostModel.live === true,
    hostModel,
  )
  const hostTextOnly = cardModel(withHostLive({ sessionId: 's2-live', text: '只有宿主文本' }), {})
  check(
    'card-host-live-text-only',
    hostTextOnly.assistantKind === 'streaming' &&
      hostTextOnly.assistantLines.length === 1 &&
      hostTextOnly.assistantLines[0].kind === 'text' &&
      hostTextOnly.assistantText === '只有宿主文本',
    hostTextOnly,
  )

  // Local values win: a card that already streams its own rows/text never
  // mixes the Host attempt into its preview.
  const localProcess = [{ kind: 'tool', label: '读取', detail: 'local.md', state: 'running' }]
  const localWins = cardModel(withHostLive(hostLive), {
    localLive: { state: 'streaming', text: '本地回答', process: localProcess },
  })
  check(
    'card-host-live-local-wins',
    localWins.assistantLines.length === 2 &&
      localWins.assistantLines[0].detail === 'local.md' &&
      localWins.assistantLines[1].kind === 'text' &&
      localWins.assistantLines[1].text === '本地回答' &&
      !localWins.assistantText.includes('宿主回答'),
    localWins,
  )

  // Stale/mismatched Host data never crosses a card.
  const mismatch = cardModel(withHostLive(Object.assign({}, hostLive, { sessionId: 's-other' })), {})
  check(
    'card-host-live-session-mismatch',
    mismatch.assistantKind === 'empty' &&
      mismatch.assistantLines.length === 0 &&
      mismatch.hasAssistantText === false &&
      mismatch.live === false,
    mismatch,
  )
  check(
    'card-host-live-session-id-required',
    cardModel(withHostLive({ text: 'x', process: [] }), {}).assistantKind === 'empty',
  )
  const idleHost = cardModel(withHostLive(Object.assign({}, hostLive, { sessionId: 's1' }), rows[0]), {})
  check(
    'card-host-live-ignored-when-idle',
    idleHost.assistantKind === 'assistant' &&
      idleHost.assistantText === '已完成\n\n第二段说明' &&
      idleHost.assistantLines.every((line) => line.kind === 'text'),
    idleHost,
  )
}

/* ------------------------------------------------------------------ */
/* cardLiveContent: local-first, Host-fill arbitration is pure         */
/* ------------------------------------------------------------------ */

{
  const busyRow = rows[1]
  const idleRow = rows[0]
  const localProcess = [{ kind: 'tool', label: '读取', detail: 'local.md', state: 'running' }]
  const hostProcess = [
    { kind: 'reasoning', label: '思考', detail: '宿主思考', state: 'running' },
    { kind: 'tool', label: '运行命令', detail: 'npm test', state: 'ok' },
  ]
  const hostLive = { sessionId: 's2-live', text: '宿主回答', process: hostProcess }
  const withHostLive = (live) =>
    Object.assign({}, busyRow, {
      metric: Object.assign({}, busyRow.metric, { live }),
    })

  const localText = cardLiveContent(withHostLive(hostLive), {
    localLive: { state: 'streaming', text: '本地回答' },
  })
  check('card-live-local-text-wins', localText.text === '本地回答' && localText.process.length === 0, localText)

  const localRows = cardLiveContent(withHostLive(hostLive), {
    localLive: { state: 'streaming', text: '', process: localProcess },
  })
  check('card-live-local-process-wins', localRows.text === '' && localRows.process === localProcess, localRows)

  const hostMatched = cardLiveContent(withHostLive(hostLive), {})
  check(
    'card-live-host-session-match',
    hostMatched.text === '宿主回答' &&
      hostMatched.process.length === 2 &&
      hostMatched.process[0].detail === '宿主思考' &&
      hostMatched.process[1].detail === 'npm test',
    hostMatched,
  )

  const hostMismatch = cardLiveContent(withHostLive(Object.assign({}, hostLive, { sessionId: 's-other' })), {})
  check('card-live-host-session-mismatch', hostMismatch.text === '' && hostMismatch.process.length === 0, hostMismatch)

  const hostNoSession = cardLiveContent(withHostLive({ text: '无会话', process: hostProcess }), {})
  check(
    'card-live-host-session-required',
    hostNoSession.text === '' && hostNoSession.process.length === 0,
    hostNoSession,
  )

  const idleHost = cardLiveContent(
    Object.assign({}, idleRow, {
      metric: Object.assign({}, idleRow.metric, { live: Object.assign({}, hostLive, { sessionId: 's1' }) }),
    }),
    {},
  )
  check('card-live-host-ignored-when-idle', idleHost.text === '' && idleHost.process.length === 0, idleHost)

  // The committed metric is the same settled answer: with a local timestamp it
  // wins over the local preview and stale Host rows, so the card never blanks
  // or regresses after the stream ends.
  const doneCommitted = cardLiveContent(idleRow, {
    localLive: { state: 'done', text: '流式收尾', updatedAt: NOW },
  })
  check(
    'card-live-done-committed-keeps-committed-text',
    doneCommitted.text === '已完成\n\n第二段说明' && doneCommitted.process.length === 0,
    doneCommitted,
  )

  const waiting = cardLiveContent(busyRow, {
    localLive: { state: 'waiting', text: '', process: localProcess },
  })
  check('card-live-waiting-keeps-process', waiting.process === localProcess && waiting.text === '', waiting)

  const cached = cardLiveContent(busyRow, { cachedProcess: localProcess })
  check('card-live-cached-process-while-busy', cached.process === localProcess && cached.text === '', cached)
  const cachedIdle = cardLiveContent(idleRow, { cachedProcess: localProcess })
  check('card-live-cached-process-idle-hidden', cachedIdle.process.length === 0, cachedIdle)

  const fixture = cardLiveContent(busyRow, { fixtureText: 'fixture 注入文本' })
  check('card-live-fixture-text', fixture.text === 'fixture 注入文本' && fixture.process.length === 0, fixture)

  const emptyInput = cardLiveContent(null, {})
  check(
    'card-live-empty-input',
    emptyInput.text === '' && Array.isArray(emptyInput.process) && emptyInput.process.length === 0,
    emptyInput,
  )
  const missingOptions = cardLiveContent(busyRow)
  check('card-live-missing-options', missingOptions.text === '' && missingOptions.process.length === 0, missingOptions)
}

{
  const emitted = []
  const live = createWorkspaceLiveLines({
    onLine: (workspaceId, update) => emitted.push({ workspaceId, ...update }),
    now: () => 6000,
  })
  live.sync([{ workspaceId: 'w1', sessionId: 's-run' }], { simulated: true })
  const last = () => emitted[emitted.length - 1]
  const baseline = {
    type: 'snapshot',
    assistantStream: {
      revision: 7,
      activeAttempt: {
        attemptId: 'attempt-1',
        startedAfterSeq: 10,
        turn: 1,
        step: 1,
        nextIndex: 2,
        stream: [{ type: 'text-chunks', time0: 1, index: 0, dt: [1], texts: ['打开前已生成\n', '的回复'] }],
      },
    },
  }
  check('live-snapshot-inject', live.inject('w1', [baseline], 's-run') === true)
  check('live-snapshot-seeds-text', last().state === 'streaming' && last().text === '打开前已生成\n的回复', last())
  live.inject(
    'w1',
    [
      {
        type: 'assistant-stream',
        frame: { type: 'chunk', chunk: { type: 'text-delta', text: '追加' } },
      },
    ],
    's-run',
  )
  await new Promise((resolve) => setTimeout(resolve, LIVE_THROTTLE_MS + 40))
  check('live-snapshot-then-chunk', last().text === '打开前已生成\n的回复追加', last())
  live.inject(
    'w1',
    [
      {
        type: 'event',
        event: { type: 'turn/start', seq: 20, data: { turn: 2 } },
      },
    ],
    's-run',
  )
  check('live-event-turn-start-clears', last().state === 'waiting' && last().text === null, last())
  live.inject(
    'w1',
    [
      {
        type: 'event',
        event: {
          type: 'assistant/message',
          seq: 21,
          data: { stream: [{ type: 'text-chunks', time0: 1, index: 0, dt: [], texts: ['已完成回复'] }] },
        },
      },
    ],
    's-run',
  )
  await new Promise((resolve) => setTimeout(resolve, LIVE_THROTTLE_MS + 40))
  check('live-event-step-message-keeps-streaming', last().state === 'streaming' && last().text === '已完成回复', last())
  live.inject(
    'w1',
    [
      {
        type: 'event',
        event: { type: 'turn/end', seq: 22, data: { turn: 2, reason: { kind: 'stop' } } },
      },
    ],
    's-run',
  )
  check('live-event-turn-end-done', last().state === 'done' && last().text === '已完成回复', last())
  live.inject('w1', [{ type: 'snapshot', assistantStream: { revision: 8 } }], 's-run')
  check('live-snapshot-without-attempt-waits', last().state === 'waiting' && last().text === null, last())
  live.dispose()
}

// Process rows over the same live channel: reasoning/tool updates reach the
// busy card as rows, only the target Session is accepted, and settlement clears
// them so the completed card can fall back to the committed answer.
{
  let clock = 8000
  const emitted = []
  const live = createWorkspaceLiveLines({
    onLine: (workspaceId, update) => emitted.push({ workspaceId, ...update }),
    now: () => clock,
  })
  live.sync([{ workspaceId: 'w1', sessionId: 's-run' }], { simulated: true })
  const last = () => emitted[emitted.length - 1]
  const inject = (frames, sessionId) => {
    clock += 150
    return live.inject('w1', frames, sessionId === undefined ? 's-run' : sessionId)
  }
  const processSnapshot = {
    type: 'snapshot',
    assistantStream: {
      revision: 7,
      activeAttempt: {
        attemptId: 'attempt-process',
        startedAfterSeq: 10,
        turn: 1,
        step: 1,
        nextIndex: 2,
        stream: [
          { type: 'reasoning-chunks', time0: 1, index: 0, dt: [], texts: ['先想一下\n'] },
          {
            type: 'tool-call-chunks',
            time0: 2,
            index: 1,
            dt: [],
            id: 'call-1',
            name: 'pwsh',
            args: ['{"command":"npm test"}'],
          },
          { type: 'text-chunks', time0: 3, index: 2, dt: [], texts: ['回答开头\n'] },
        ],
      },
    },
  }
  check('live-process-snapshot-inject', inject([processSnapshot]) === true)
  check(
    'live-process-snapshot-seeds',
    last().state === 'streaming' &&
      String(last().text).trim() === '回答开头' &&
      last().process.some((row) => row.kind === 'reasoning' && row.detail === '先想一下') &&
      last().process.some((row) => row.kind === 'tool' && row.label === '运行命令' && row.detail === 'npm test'),
    last(),
  )
  const beforeMismatch = last()
  check(
    'live-process-session-target',
    inject(
      [
        {
          type: 'snapshot',
          assistantStream: { revision: 9, activeAttempt: { stream: [{ type: 'text-chunks', texts: ['错误会话'] }] } },
        },
      ],
      'other-session',
    ) === false && last() === beforeMismatch,
  )

  inject([
    { type: 'assistant-stream', frame: { type: 'start' } },
    { type: 'assistant-stream', frame: { type: 'chunk', chunk: { type: 'reasoning-delta', text: '新的推理\n' } } },
  ])
  await new Promise((resolve) => setTimeout(resolve, LIVE_THROTTLE_MS + 20))
  check(
    'live-process-reasoning-delta',
    last().state === 'streaming' &&
      last().text === null &&
      last().process.some((row) => row.kind === 'reasoning' && row.detail === '新的推理'),
    last(),
  )
  inject([{ type: 'assistant-stream', frame: { type: 'chunk', chunk: { type: 'text-delta', text: '新的回答' } } }])
  check('live-process-text-delta', last().text === '新的回答', last())

  inject([
    {
      type: 'event',
      event: {
        type: 'tool/call',
        seq: 11,
        data: { turn: 1, step: 1, callId: 'call-2', name: 'read', arguments: '{"path":"a.md"}' },
      },
    },
  ])
  check(
    'live-process-tool-call',
    last().process.some(
      (row) => row.kind === 'tool' && row.label === '读取' && row.detail === 'a.md' && row.state === 'running',
    ),
    last(),
  )
  inject([
    {
      type: 'event',
      event: {
        type: 'tool/result',
        seq: 12,
        data: {
          turn: 1,
          step: 1,
          message: {
            role: 'tool',
            toolCallId: 'call-2',
            isError: true,
            content: [{ type: 'text', text: 'ENOENT: missing\nmore' }],
          },
        },
      },
    },
  ])
  check(
    'live-process-tool-result',
    last().process.some((row) => row.kind === 'tool' && row.state === 'error' && row.detail === 'ENOENT: missing'),
    last(),
  )

  inject([{ type: 'event', event: { type: 'turn/start', seq: 13, data: { turn: 2 } } }])
  check(
    'live-process-turn-start-clears',
    last().state === 'waiting' && last().text === null && last().process.length === 0,
    last(),
  )
  inject([
    {
      type: 'event',
      event: {
        type: 'tool/call',
        seq: 13,
        data: { turn: 2, step: 1, callId: 'call-keep', name: 'pwsh', arguments: '{"command":"ls"}' },
      },
    },
  ])
  inject([
    {
      type: 'event',
      event: {
        type: 'assistant/message',
        seq: 14,
        data: { stream: [{ type: 'text-chunks', time0: 1, index: 0, dt: [], texts: ['完成回答'] }] },
      },
    },
  ])
  check(
    'live-process-step-message-keeps-rows',
    last().state === 'streaming' && last().text === '完成回答' && last().process.length > 0,
    last(),
  )
  inject([
    {
      type: 'event',
      event: { type: 'turn/end', seq: 15, data: { turn: 2, reason: { kind: 'stop' } } },
    },
  ])
  check(
    'live-process-settlement-clears',
    last().state === 'done' && last().text === '完成回答' && last().process.length === 0,
    last(),
  )
  live.dispose()
}

// A direct transport that reports `fallback` while RPC polling is available is
// announced as `polling`; the card must not stay on `ready` with an empty AI
// cell while `sessionDrain` keeps the same parser fed.
{
  const emitted = []
  const rpcCalls = []
  const handles = new Map()
  const live = createWorkspaceLiveLines({
    openFollow: (options) => {
      const handle = {
        sessionId: options.sessionId,
        options,
        close() {
          handle.closed = true
        },
      }
      handles.set(options.sessionId, handle)
      return handle
    },
    rpc: async (action, payload) => {
      rpcCalls.push({ action, payload })
      return { reset: false, frames: [], cursor: 0 }
    },
    onLine: (workspaceId, update) => emitted.push({ workspaceId, ...update }),
    now: () => 9000,
  })
  live.sync([{ workspaceId: 'w-poll', sessionId: 's-poll' }])
  const handle = handles.get('s-poll')
  check('live-poll-follow-opened', Boolean(handle) && live.sessionOf('w-poll') === 's-poll')
  emitted.length = 0
  handle.options.onStatus({ state: 'fallback', error: 'mux unavailable' })
  const polling = emitted.find((item) => item.workspaceId === 'w-poll' && item.state === 'polling')
  check(
    'live-poll-fallback-notifies-polling',
    Boolean(polling) && polling.sessionId === 's-poll' && polling.process.length === 0,
    emitted,
  )
  check(
    'live-poll-direct-closed',
    handle.closed === true && live.sessionOf('w-poll') === 's-poll' && live.retryPending() === false,
    { closed: handle.closed, active: live.active() },
  )
  check(
    'live-poll-drains-session',
    rpcCalls.some((call) => call.action === 'sessionDrain' && call.payload.sessionId === 's-poll'),
    rpcCalls,
  )
  live.dispose()
}

// A follow that reports `fallback` without a polling transport is closed; the
// same retry timer brings the direct follow back after the cooldown, so the
// card cannot stay on the empty placeholder for the whole turn.
{
  const clock = 50000
  let attempts = 0
  const handles = []
  const live = createWorkspaceLiveLines({
    openFollow: (options) => {
      attempts += 1
      const handle = {
        sessionId: options.sessionId,
        options,
        close() {
          handle.closed = true
        },
      }
      handles.push(handle)
      return handle
    },
    onLine: () => {},
    now: () => clock,
    liveRetryMs: 1000,
  })
  live.sync([{ workspaceId: 'w-fb', sessionId: 's-fb' }])
  handles[0].options.onStatus({ state: 'fallback', error: 'transport down' })
  check(
    'live-retry-armed-after-fallback',
    attempts === 1 && handles[0].closed === true && live.retryPending() === true,
    { attempts, pending: live.retryPending() },
  )
  live.dispose()
  check('live-retry-fallback-dispose-clears', live.retryPending() === false)
}

// A failed follow arms one retry timer per manager: `sync` only runs when the
// visible busy signature changes, so a transient opening failure must retry on
// its own instead of leaving the card blank for the whole turn.
{
  let clock = 30000
  let attempts = 0
  const live = createWorkspaceLiveLines({
    openFollow: () => {
      attempts += 1
      throw new Error('transient follow failure')
    },
    onLine: () => {},
    now: () => clock,
    liveRetryMs: 1000,
  })
  live.sync([{ workspaceId: 'w-fail', sessionId: 's-fail' }])
  check('live-retry-armed-after-failed-open', attempts === 1 && live.retryPending() === true, {
    attempts,
    pending: live.retryPending(),
  })
  live.sync([{ workspaceId: 'w-fail', sessionId: 's-fail' }])
  check('live-retry-cooldown-skips-opener', attempts === 1 && live.retryPending() === true, {
    attempts,
    pending: live.retryPending(),
  })
  live.sync([])
  check('live-retry-cleared-without-target', live.retryPending() === false)
  live.dispose()
  check('live-retry-cleared-on-dispose', live.retryPending() === false)
}

// The retry timer re-invokes the opener once the cooldown elapsed, using the
// last target list (a card that is still busy on the same Session).
{
  let clock = 40000
  let attempts = 0
  const calls = []
  const live = createWorkspaceLiveLines({
    openFollow: (options) => {
      attempts += 1
      calls.push(options.sessionId)
      if (attempts === 1) throw new Error('transient follow failure')
      const handle = {
        sessionId: options.sessionId,
        options,
        close() {
          handle.closed = true
        },
      }
      return handle
    },
    onLine: () => {},
    now: () => clock,
    liveRetryMs: 1000,
  })
  live.sync([{ workspaceId: 'w-retry', sessionId: 's-retry' }])
  // A second sync inside the cooldown must keep the one armed timer.
  live.sync([{ workspaceId: 'w-retry', sessionId: 's-retry' }])
  check('live-retry-single-timer-before-fire', attempts === 1 && live.retryPending() === true, {
    attempts,
    pending: live.retryPending(),
  })
  clock += 1500
  await new Promise((resolve) => setTimeout(resolve, 1200))
  check(
    'live-retry-timer-reopens-follow',
    attempts === 2 &&
      calls.join(',') === 's-retry,s-retry' &&
      live.sessionOf('w-retry') === 's-retry' &&
      live.retryPending() === false,
    { attempts, calls, active: live.active(), pending: live.retryPending() },
  )
  live.dispose()
}

// The cooldown is keyed to the Session that failed: a new turn in the same
// workspace (`s-new`) must open immediately instead of waiting out the old
// session's 30s cooldown.
{
  const clock = 60000
  const calls = []
  const live = createWorkspaceLiveLines({
    openFollow: (options) => {
      calls.push(options.sessionId)
      if (calls.length === 1) throw new Error('s-old follow failed')
      const handle = {
        sessionId: options.sessionId,
        options,
        close() {
          handle.closed = true
        },
      }
      return handle
    },
    onLine: () => {},
    now: () => clock,
    liveRetryMs: 30000,
  })
  live.sync([{ workspaceId: 'w-turn', sessionId: 's-old' }])
  check('live-retry-cooldown-keyed-by-session', calls.join(',') === 's-old' && live.retryPending() === true, {
    calls,
    pending: live.retryPending(),
  })
  live.sync([{ workspaceId: 'w-turn', sessionId: 's-new' }])
  check(
    'live-retry-new-session-opens-immediately',
    calls.join(',') === 's-old,s-new' && live.sessionOf('w-turn') === 's-new' && live.retryPending() === false,
    { calls, active: live.active(), pending: live.retryPending() },
  )
  live.dispose()
}

// A successful follow clears the workspace's failure record: switching back to
// a Session that failed earlier is no longer blocked, and a later failure arms
// a fresh retry.
{
  const clock = 70000
  let attempts = 0
  const calls = []
  const handles = []
  const live = createWorkspaceLiveLines({
    openFollow: (options) => {
      attempts += 1
      calls.push(options.sessionId)
      if (attempts === 1) throw new Error('first failure')
      const handle = {
        sessionId: options.sessionId,
        options,
        close() {
          handle.closed = true
        },
      }
      handles.push(handle)
      return handle
    },
    onLine: () => {},
    now: () => clock,
    liveRetryMs: 1000,
  })
  live.sync([{ workspaceId: 'w-clear', sessionId: 's-a' }])
  check('live-retry-clear-armed', attempts === 1 && live.retryPending() === true)
  // A successful open on another Session clears the stale record.
  live.sync([{ workspaceId: 'w-clear', sessionId: 's-b' }])
  check(
    'live-retry-success-clears-record',
    attempts === 2 && live.sessionOf('w-clear') === 's-b' && live.retryPending() === false,
    { attempts, active: live.active() },
  )
  // Switching back to the previously failed Session is no longer blocked.
  live.sync([{ workspaceId: 'w-clear', sessionId: 's-a' }])
  const laterHandle = handles[handles.length - 1]
  check(
    'live-retry-previous-session-unblocked',
    attempts === 3 && Boolean(laterHandle) && live.sessionOf('w-clear') === 's-a',
    { attempts, active: live.active() },
  )
  // A failure after a successful open must arm the timer again.
  if (laterHandle) laterHandle.options.onStatus({ state: 'fallback', error: 'later failure' })
  check('live-retry-later-failure-rearms', Boolean(laterHandle) && live.retryPending() === true)
  live.dispose()
}

/* ------------------------------------------------------------------ */
/* view: three modes, empty states, callbacks                          */
/* ------------------------------------------------------------------ */

function createFakeReact() {
  let stateIndex = 0
  const state = []
  const refs = []
  return {
    api: {
      useState(initial) {
        const at = stateIndex
        stateIndex += 1
        if (!(at in state)) state[at] = typeof initial === 'function' ? initial() : initial
        return [
          state[at],
          (next) => {
            state[at] = typeof next === 'function' ? next(state[at]) : next
          },
        ]
      },
      useRef(initial) {
        const at = stateIndex
        stateIndex += 1
        if (!(at in refs)) refs[at] = { current: initial }
        return refs[at]
      },
      useMemo(factory) {
        return factory()
      },
      useCallback(factory) {
        return factory
      },
      useEffect(effect) {
        effect()
      },
      useLayoutEffect(effect) {
        effect()
      },
    },
    reset() {
      stateIndex = 0
    },
  }
}

function walk(node, out) {
  if (!node || typeof node !== 'object') return out
  out.push(node)
  for (const child of node.children || []) walk(child, out)
  return out
}

const noop = () => {}

function renderView(overrides, deps) {
  const calls = { selection: [], view: [], query: [], open: [], deleted: [], deletedSelection: [] }
  const props = Object.assign(
    {
      snapshot: {
        info: { workspaceManager: true, workspaceMetrics: true },
        workspaces: registry,
        wmFixture: fixtureDataset({ sessions: { w1: { sessions: SESSION_ROWS.w1.sessions } } }),
      },
      viewMode: 'card',
      sort: 'updatedAt',
      sortDir: 'desc',
      filter: 'all',
      query: '',
      includeArchived: false,
      selectedIds: [],
      anchorId: null,
      wmSeenVersion: 0,
      onSelectionChange: (ids, anchor) => calls.selection.push({ ids, anchor }),
      onQueryChange: (text) => calls.query.push(text),
      onViewChange: (next) => calls.view.push(next),
      onOpen: (row) => calls.open.push(row.id),
      onDeleteSelected: (ids) => calls.deleted.push(ids),
      onDeleteSelection: (plan) => {
        calls.deletedSelection.push(plan)
        return true
      },
    },
    overrides || {},
  )
  const fake = createFakeReact()
  const view = createWorkspaceSupervisorView(
    Object.assign(
      {
        h,
        React: fake.api,
        rpc: null,
        storage: memoryStorage(),
        glyphFor: () => '📄',
        now: () => NOW,
      },
      deps || {},
    ),
  )
  fake.reset()
  const tree = view.SupervisorView(props)
  const nodes = walk(tree, [])
  const result = {
    tree,
    nodes,
    props,
    calls,
    fake,
    view,
    withKey: (key) => nodes.filter((node) => Object.prototype.hasOwnProperty.call(node.props, key)),
    where: (key, value) => nodes.filter((node) => node.props[key] === value),
    byId: (id) => nodes.find((node) => node.props['data-fm-wm-id'] === id),
  }
  /**
   * Re-render with the same fake hook state. This lets the smoke suite exercise
   * the local workspace/Session expansion state without a browser.
   */
  result.rerender = (overrides) => {
    const nextProps = Object.assign({}, props, overrides || {})
    fake.reset()
    const nextTree = view.SupervisorView(nextProps)
    const nextNodes = walk(nextTree, [])
    return {
      tree: nextTree,
      nodes: nextNodes,
      props: nextProps,
      calls,
      fake,
      view,
      withKey: (key) => nextNodes.filter((node) => Object.prototype.hasOwnProperty.call(node.props, key)),
      where: (key, value) => nextNodes.filter((node) => node.props[key] === value),
      byId: (id) => nextNodes.find((node) => node.props['data-fm-wm-id'] === id),
      rerender: result.rerender,
    }
  }
  return result
}

/* card view is the default mode */

const card = renderView()
check(
  'card-default-mode',
  card.nodes.find((node) => node.props['data-fm-wm-supervisor']).props['data-fm-wm-mode'] === 'card',
)
check(
  'card-provider-contract',
  card.nodes.find((node) => node.props['data-fm-wm-supervisor']).props['data-fm-wm-provider'] === 'latest-mtime',
)
const modeNodes = card.withKey('data-fm-wm-mode-btn')
check(
  'mode-labels',
  JSON.stringify(modeNodes.map((node) => node.props['data-fm-wm-mode-btn'])) ===
    JSON.stringify(['grid', 'list', 'card']),
  modeNodes.map((node) => node.props['data-fm-wm-mode-btn']),
)
check(
  'mode-active-card',
  modeNodes.find((node) => node.props['data-fm-wm-mode-btn'] === 'card').props['aria-pressed'] === 'true',
)
modeNodes.find((node) => node.props['data-fm-wm-mode-btn'] === 'list').props.onClick()
check(
  'mode-switch-callback',
  card.calls.view.some((next) => next.viewMode === 'list'),
  card.calls.view,
)
check(
  'mode-labels-constant',
  WM_MODE_LABELS.grid === '网格' && WM_MODE_LABELS.list === '列表' && WM_MODE_LABELS.card === '卡片',
)

const cards = card.where('data-fm-wm-card', '1')
check('cards-rendered', cards.length === 3, cards.length)
check('card-width-constant', cards[0].props.style.width === '120px', cards[0].props.style)
check('card-height-constant', cards[0].props.style.height === '176px', cards[0].props.style)
check(
  'card-file-slots',
  cards.every((card) => {
    const files = card.children.find((node) => node && node.props && node.props['data-fm-wm-card-files'] === '1')
    return Boolean(files) && files.children.length === 2
  }),
  cards.map((card) => card.children.length),
)
const fileSlots = card.withKey('data-fm-wm-card-file')
check(
  'card-file-names',
  fileSlots.length === 6 &&
    fileSlots[0].children[1].children[0] === 'x.txt' &&
    fileSlots[1].children[1].children[0] === 'y.md',
  fileSlots.map((node) => node.children[1].children[0]),
)
const pendingFile = card.where('data-fm-wm-files-state', 'pending')[0]
check(
  'card-files-pending-placeholder',
  Boolean(pendingFile) && pendingFile.children[1].children[0] === '…',
  pendingFile && pendingFile.children[1].children[0],
)
const emptyFile = card.where('data-fm-wm-files-state', 'empty')[0]
check('card-files-empty-slot', Boolean(emptyFile) && emptyFile.children[1].children[0] === '')
const sessionLines = card.where('data-fm-wm-card-session', '1')
check(
  'card-session-title',
  sessionLines.some((node) => node.children[0] === '会话一') &&
    sessionLines.some((node) => node.children[0] === '无会话'),
  sessionLines.map((node) => node.children[0]),
)
const userLines = card.where('data-fm-wm-card-user', '1')
check(
  'card-user-line',
  userLines.some((node) => node.props['data-fm-wm-user-kind'] === 'user' && node.children[0] === '修一下'),
  userLines.map((node) => node.children[0]),
)
check(
  'card-user-empty-fallback',
  userLines.some((node) => node.props['data-fm-wm-user-kind'] === 'empty' && node.children[0] === '暂无指令'),
  userLines.map((node) => node.children[0]),
)
const aiLines = card.where('data-fm-wm-card-ai', '1')
check(
  'card-ai-completed-full-text',
  aiLines.some(
    (node) => node.props['data-fm-wm-line-kind'] === 'assistant' && node.children[0] === '已完成\n\n第二段说明',
  ),
  aiLines.map((node) => node.children[0]),
)
check(
  'card-busy-no-generic-line',
  !aiLines.some((node) => node.props['data-fm-wm-line-kind'] === 'pending'),
  aiLines.map((node) => node.props['data-fm-wm-line-kind']),
)
const workNames = card.where('data-fm-wm-card-workname', '1')
check(
  'card-workspace-name-bottom',
  JSON.stringify(workNames.map((node) => node.children[0])) === JSON.stringify(['Alpha', 'Zulu', 'Beta']),
  workNames.map((node) => node.children[0]),
)
check(
  'card-order-session-user-ai-files-name',
  cards.every((card) => {
    const indexOf = (attr) => card.children.findIndex((node) => node && node.props && node.props[attr])
    const lines = indexOf('data-fm-wm-card-lines')
    const files = indexOf('data-fm-wm-card-files')
    const name = indexOf('data-fm-wm-card-workname')
    return lines >= 0 && files > lines && name > files
  }),
  cards.map((card) =>
    card.children.map(
      (node) =>
        node &&
        node.props &&
        (node.props['data-fm-wm-card-lines']
          ? 'lines'
          : node.props['data-fm-wm-card-files']
            ? 'files'
            : node.props['data-fm-wm-card-workname']
              ? 'name'
              : 'status'),
    ),
  ),
)
check(
  'card-no-tag-labels',
  card.withKey('data-fm-wm-card-line').length === 0 &&
    !card.nodes.some((node) => node.props.className === 'fm-wm-card-tag') &&
    !card.nodes.some((node) => node.children.length === 1 && node.children[0] === '你'),
)
const statusNodes = card.withKey('data-fm-wm-status')
check(
  'card-status-priority',
  JSON.stringify(statusNodes.map((node) => node.props['data-fm-wm-status']).sort()) ===
    JSON.stringify(['busy', 'pending']),
  statusNodes.map((node) => node.props['data-fm-wm-status']),
)
check('card-busy-spinner', card.where('data-fm-wm-spinner', '1').length === 1)
check('card-no-stats-cells', card.withKey('data-fm-wm-cell').length === 0)

// Busy live text injected by the fixture seam (the production channel is real).
const liveView = renderView({
  snapshot: {
    info: { workspaceManager: true, workspaceMetrics: true },
    workspaces: registry,
    wmFixture: fixtureDataset({ liveLines: { w2: '正在生成第一行\n第二行内容' } }),
  },
})
const liveLines = liveView.where('data-fm-wm-card-ai', '1')
check(
  'card-live-line',
  liveLines.some(
    (node) => node.props['data-fm-wm-line-kind'] === 'streaming' && node.children[0] === '正在生成第一行\n第二行内容',
  ),
  liveLines.map((node) => node.props['data-fm-wm-line-kind']),
)

// Host warm-pump fallback: a Session started outside the plugin that is already
// thinking has no opening `activeAttempt`, so the card renders the Host rows and
// answer while its own follow is still empty.
function cardAi(rendered, workspaceId) {
  const card = rendered.byId(workspaceId)
  if (!card) return null
  const ai = walk(card, []).find((node) => node && node.props && node.props['data-fm-wm-card-ai'] === '1')
  if (!ai) return null
  return {
    kind: ai.props['data-fm-wm-line-kind'],
    title: ai.props.title,
    content: ai.children,
    lines: walk(ai, []).filter((node) => node && node.props && node.props['data-fm-wm-card-ai-line']),
  }
}

const hostLiveMetric = Object.assign({}, METRICS[1], {
  live: {
    sessionId: 's2-live',
    text: '宿主回答第一行\n第二行',
    process: [
      { kind: 'reasoning', label: '思考', detail: '先检查上下文', state: 'running' },
      { kind: 'tool', label: '运行命令', detail: 'npm test', state: 'ok' },
    ],
    updatedAt: NOW,
  },
})
function hostLiveView(metric) {
  return renderView({
    snapshot: {
      info: { workspaceManager: true, workspaceMetrics: true },
      workspaces: registry,
      wmFixture: fixtureDataset({
        metrics: { revision: 4, includeArchived: false, workspaces: [METRICS[0], metric, METRICS[2]] },
      }),
    },
  })
}
const hostAi = cardAi(hostLiveView(hostLiveMetric), 'w2')
check(
  'card-host-live-renders-rows-and-text',
  Boolean(hostAi) &&
    hostAi.kind === 'streaming' &&
    hostAi.lines.length === 3 &&
    hostAi.lines.map((node) => node.props['data-fm-wm-card-ai-line']).join(',') === 'reasoning,tool,text' &&
    hostAi.lines.every((node) => String(node.props.className).includes('fm-wm-card-ai-line')) &&
    hostAi.lines[0].children[0].includes('先检查上下文') &&
    hostAi.lines[1].children[0].includes('npm test') &&
    String(hostAi.lines[2].props.className).includes('fm-wm-card-ai-line-text') &&
    hostAi.lines[2].children[0] === '宿主回答第一行\n第二行' &&
    hostAi.title === hostAi.lines.map((node) => node.children[0]).join('\n'),
  hostAi && { kind: hostAi.kind, title: hostAi.title, lines: hostAi.lines.map((node) => node.children[0]) },
)

// The real-world path: the follow exists (created by mount) but is still
// `connecting` with no text/rows, which used to leave the AI cell blank.
const connectingAi = cardAi(hostLiveView(hostLiveMetric).rerender({}), 'w2')
check(
  'card-host-live-renders-while-follow-connecting',
  Boolean(connectingAi) &&
    connectingAi.kind === 'streaming' &&
    connectingAi.lines.length === 3 &&
    connectingAi.lines[2].children[0] === '宿主回答第一行\n第二行',
  connectingAi && { kind: connectingAi.kind, lines: connectingAi.lines.map((node) => node.children[0]) },
)

// Local live text wins: the Host answer is never mixed into a card that streams
// its own.
const localLiveView = renderView({
  snapshot: {
    info: { workspaceManager: true, workspaceMetrics: true },
    workspaces: registry,
    wmFixture: fixtureDataset({
      metrics: { revision: 4, includeArchived: false, workspaces: [METRICS[0], hostLiveMetric, METRICS[2]] },
      liveLines: { w2: '本地流式回答' },
    }),
  },
})
const localAi = cardAi(localLiveView, 'w2')
check(
  'card-host-live-local-wins-in-view',
  Boolean(localAi) &&
    localAi.kind === 'streaming' &&
    localAi.lines.length === 0 &&
    localAi.content[0] === '本地流式回答' &&
    localAi.title === '本地流式回答' &&
    !localAi.title.includes('宿主回答'),
  localAi && { kind: localAi.kind, title: localAi.title, content: localAi.content },
)

// Stale Session / completed card: the Host field is ignored.
const mismatchMetric = Object.assign({}, METRICS[1], {
  live: Object.assign({}, hostLiveMetric.live, { sessionId: 's-other' }),
})
const mismatchAi = cardAi(hostLiveView(mismatchMetric), 'w2')
check(
  'card-host-live-session-mismatch-in-view',
  Boolean(mismatchAi) &&
    mismatchAi.kind === 'empty' &&
    mismatchAi.lines.length === 0 &&
    mismatchAi.title === '' &&
    !String(mismatchAi.title).includes('宿主'),
  mismatchAi && { kind: mismatchAi.kind, title: mismatchAi.title, lines: mismatchAi.lines.length },
)
const idleHostMetric = Object.assign({}, METRICS[0], {
  live: Object.assign({}, hostLiveMetric.live, { sessionId: 's1' }),
})
const idleHostAi = cardAi(hostLiveView(idleHostMetric), 'w1')
check(
  'card-host-live-ignored-when-idle-in-view',
  Boolean(idleHostAi) &&
    idleHostAi.kind === 'assistant' &&
    idleHostAi.title === '已完成\n\n第二段说明' &&
    !idleHostAi.title.includes('宿主回答'),
  idleHostAi && { kind: idleHostAi.kind, title: idleHostAi.title },
)

// Local process rows (and the row cache) own the AI cell even before any text
// arrives: the Host answer must not be mixed into a card that already shows its
// own reasoning/tool rows.
{
  let follow = null
  const localRowView = renderView(
    {
      snapshot: {
        info: { workspaceManager: true, workspaceMetrics: true },
        workspaces: registry,
        wmFixture: fixtureDataset({
          testMux: true,
          metrics: { revision: 4, includeArchived: false, workspaces: [METRICS[0], hostLiveMetric, METRICS[2]] },
        }),
      },
    },
    {
      openFollow: (options) => {
        follow = options
        const handle = { sessionId: options.sessionId, options, close() {} }
        return handle
      },
    },
  )
  check('card-local-row-follow-open', Boolean(follow) && follow.sessionId === 's2-live')
  follow.onFrames([
    {
      type: 'snapshot',
      assistantStream: {
        revision: 2,
        activeAttempt: {
          attemptId: 'attempt-local',
          startedAfterSeq: 1,
          turn: 1,
          step: 1,
          nextIndex: 1,
          stream: [{ type: 'reasoning-chunks', time0: 1, index: 0, dt: [], texts: ['本地推理'] }],
        },
      },
    },
  ])
  const localRowAi = cardAi(localRowView.rerender({}), 'w2')
  check(
    'card-local-row-suppresses-host-text',
    Boolean(localRowAi) &&
      localRowAi.kind === 'streaming' &&
      localRowAi.lines.length === 1 &&
      localRowAi.lines[0].props['data-fm-wm-card-ai-line'] === 'reasoning' &&
      localRowAi.lines[0].children[0].includes('本地推理') &&
      !localRowAi.title.includes('宿主回答'),
    localRowAi && {
      kind: localRowAi.kind,
      title: localRowAi.title,
      lines: localRowAi.lines.map((node) => node.children[0]),
    },
  )
}

// Host text only streams through the shared Markdown port (a lone text row is
// the `fm-wm-card-ai-md` wrapper, not a `fm-wm-card-ai-line-text` div).
{
  const hostTextMetric = Object.assign({}, METRICS[1], {
    live: { sessionId: 's2-live', text: '**宿主文本**', process: [], updatedAt: NOW },
  })
  const markdownView = renderView(
    {
      snapshot: {
        info: { workspaceManager: true, workspaceMetrics: true },
        workspaces: registry,
        wmFixture: fixtureDataset({
          metrics: { revision: 4, includeArchived: false, workspaces: [METRICS[0], hostTextMetric, METRICS[2]] },
        }),
      },
    },
    {
      markdownProvider: {
        renderMarkdown: (text) => h('span', { 'data-fm-md-stub': '1' }, text),
      },
    },
  )
  const markdownAi = cardAi(markdownView, 'w2')
  const markdownWrapper = markdownAi ? markdownAi.content[0] : null
  check(
    'card-host-live-text-uses-markdown-wrapper',
    Boolean(markdownWrapper) &&
      markdownAi.kind === 'streaming' &&
      markdownWrapper.props['data-fm-wm-card-ai-md'] === '1' &&
      String(markdownWrapper.props.className).includes('fm-wm-card-ai-md') &&
      markdownWrapper.children.length === 1 &&
      markdownWrapper.children[0].props['data-fm-md-stub'] === '1' &&
      markdownWrapper.children[0].children[0] === '**宿主文本**',
    markdownAi && {
      kind: markdownAi.kind,
      title: markdownAi.title,
      wrapper: markdownWrapper && markdownWrapper.props.className,
    },
  )
}

// Timestamp arbitration through the real view path: the live entry keeps the
// emission clock, so a committed answer survives a stale Host row but yields to
// a genuinely newer Host attempt (a new attempt must be able to take over).
{
  let clock = NOW
  const hostAttempt = (updatedAt) => ({ sessionId: 's2-live', text: '宿主的新回答', process: [], updatedAt })
  const renderSettled = (hostLive) => {
    let follow = null
    const rendered = renderView(
      {
        snapshot: {
          info: { workspaceManager: true, workspaceMetrics: true },
          workspaces: registry,
          wmFixture: fixtureDataset({
            testMux: true,
            metrics: {
              revision: 4,
              includeArchived: false,
              workspaces: [
                METRICS[0],
                Object.assign({}, METRICS[1], { latestAssistantText: '提交的回答', live: hostLive }),
                METRICS[2],
              ],
            },
          }),
        },
      },
      {
        now: () => clock,
        openFollow: (options) => {
          follow = options
          return { sessionId: options.sessionId, options, close() {} }
        },
      },
    )
    follow.onFrames([
      {
        type: 'snapshot',
        assistantStream: {
          revision: 1,
          activeAttempt: {
            attemptId: 'attempt-arbitrate',
            startedAfterSeq: 1,
            turn: 1,
            step: 1,
            nextIndex: 1,
            stream: [{ type: 'text-chunks', time0: 1, index: 0, dt: [], texts: ['本地收尾'] }],
          },
        },
      },
    ])
    follow.onFrames([{ type: 'assistant-stream', frame: { type: 'end' } }])
    return cardAi(rendered.rerender({}), 'w2')
  }
  const stale = renderSettled(hostAttempt(NOW - 1000))
  check(
    'card-live-arbitrate-stale-host-in-view',
    Boolean(stale) && stale.kind === 'streaming' && stale.title === '提交的回答',
    stale && { kind: stale.kind, title: stale.title },
  )
  const newer = renderSettled(hostAttempt(NOW + 1000))
  check(
    'card-live-arbitrate-newer-host-in-view',
    Boolean(newer) && newer.kind === 'streaming' && newer.title === '宿主的新回答',
    newer && { kind: newer.kind, title: newer.title },
  )
}

// Click / ctrl / shift / double-click reach the shell selection callbacks.
const firstCard = card.where('data-fm-wm-card', '1')[0]
firstCard.props.onPointerDown({ button: 0, ctrlKey: false, metaKey: false, shiftKey: false })
firstCard.props.onClick({ stopPropagation: noop, ctrlKey: false, metaKey: false, shiftKey: false })
check(
  'card-plain-click-selects',
  JSON.stringify(card.calls.selection[0]) === JSON.stringify({ ids: ['w1'], anchor: 'w1' }),
  card.calls.selection,
)
const selectedView = renderView({ selectedIds: ['w1', 'w2'], anchorId: 'w1' })
const selectedCards = selectedView.where('data-fm-wm-card', '1')
selectedCards[0].props.onClick({ stopPropagation: noop, ctrlKey: true, metaKey: false, shiftKey: false })
check(
  'card-ctrl-click-toggles',
  JSON.stringify(selectedView.calls.selection[0]) === JSON.stringify({ ids: ['w2'], anchor: 'w2' }),
  selectedView.calls.selection,
)
selectedCards[2].props.onClick({ stopPropagation: noop, ctrlKey: false, metaKey: false, shiftKey: true })
// Display order is updatedAt desc: w1, w3, w2 (null last).
check(
  'card-shift-click-range',
  JSON.stringify(selectedView.calls.selection[1]) === JSON.stringify({ ids: ['w1', 'w3', 'w2'], anchor: 'w1' }),
  selectedView.calls.selection,
)
selectedCards[0].props.onDoubleClick({ stopPropagation: noop })
check(
  'card-double-click-opens',
  JSON.stringify(selectedView.calls.open) === JSON.stringify(['w1']),
  selectedView.calls.open,
)

// Drag: dataTransfer carries the reference object and the plain-text paths.
{
  let sink = null
  const dragView = renderView(
    { selectedIds: ['w1', 'w2'], anchorId: 'w1' },
    {
      onDragPayload: (payload) => {
        sink = payload
      },
    },
  )
  const writes = {}
  const transfer = {
    effectAllowed: '',
    setData: (type, value) => {
      writes[type] = value
    },
  }
  dragView.where('data-fm-wm-card', '1')[0].props.onDragStart({ dataTransfer: transfer })
  check(
    'drag-start-sink',
    Boolean(sink) && sink.kind === 'workspace' && sink.count === 2 && sink.items.length === 2,
    sink,
  )
  check('drag-start-effect', transfer.effectAllowed === 'copyMove', transfer.effectAllowed)
  check(
    'drag-start-transfer-reference',
    (() => {
      const payload = JSON.parse(writes['application/x-dsh-workspace-reference'] || 'null')
      return (
        Boolean(payload) &&
        payload.kind === 'workspace' &&
        payload.id === 'w1' &&
        payload.path === 'D:\\a' &&
        payload.title === 'Alpha' &&
        payload.sessionCount === 2 &&
        payload.activeSessionId === 's1'
      )
    })(),
    writes,
  )
  check('drag-start-transfer-plain', writes['text/plain'] === 'D:\\a\nD:\\b', writes['text/plain'])
}

// Grid: only the blue folder, its name and the status indicator.
const grid = renderView({ viewMode: 'grid' })
const gridItems = grid.where('data-fm-wm-item', 'grid')
check('grid-items', gridItems.length === 3, gridItems.length)
check(
  'grid-mode-root',
  grid.nodes.find((node) => node.props['data-fm-wm-supervisor']).props['data-fm-wm-mode'] === 'grid',
)
check('grid-has-no-stat-cells', grid.withKey('data-fm-wm-cell').length === 0)
check(
  'grid-names-only',
  JSON.stringify(
    gridItems.map((node) => {
      const name = node.children[node.children.length - 1]
      return name.props.className === 'fm-wm-grid-name' ? name.children[0] : null
    }),
  ) === JSON.stringify(['Alpha', 'Zulu', 'Beta']),
  gridItems.map((node) => node.children.length),
)
check(
  'grid-folder-blue-contract',
  gridItems.every((item) => walk(item, []).some((node) => node.props['data-fm-folder-kind'] === 'workspace')),
)
check('grid-status-count', grid.withKey('data-fm-wm-status').length === 2)

// List: every statistic column, sortable headers, null / pending rendering,
// expander + resizer affordances and the manager-local column config.
const list = renderView({ viewMode: 'list', sort: 'totalTokens', sortDir: 'desc' })
check(
  'manager-legend-removed',
  list.withKey('data-fm-wm-legend').length === 0 && list.withKey('data-fm-wm-folder-sample').length === 0,
)
check('list-header', list.where('data-fm-wm-list-head', '1').length === 1)
check(
  'list-header-template',
  list.nodes.find((node) => node.props['data-fm-wm-list-head'] === '1').props.style.gridTemplateColumns ===
    '168px 88px 58px 58px 66px 66px 78px 78px 78px',
  list.nodes.find((node) => node.props['data-fm-wm-list-head'] === '1').props.style,
)
check(
  'list-header-min-width',
  list.nodes.find((node) => node.props['data-fm-wm-list-head'] === '1').props.style.minWidth.endsWith('px'),
  list.nodes.find((node) => node.props['data-fm-wm-list-head'] === '1').props.style,
)
check(
  'list-header-resizers',
  list.withKey('data-fm-wm-col-resizer').length === 9 &&
    list.withKey('data-fm-wm-col-resizer').every((node) => typeof node.props.onPointerDown === 'function'),
)
check('list-header-expand-all', list.withKey('data-fm-wm-expand-all').length === 1)
check(
  'list-header-column-menu-handler',
  list.withKey('data-fm-wm-list-col').length === 9 &&
    list
      .withKey('data-fm-wm-list-col')
      .every(
        (node) =>
          typeof node.props.onContextMenu === 'function' &&
          typeof node.props.onDragStart === 'function' &&
          typeof node.props.onDrop === 'function',
      ),
)
check(
  'list-status-column-absent',
  list.withKey('data-fm-wm-cell').every((node) => node.props['data-fm-wm-cell'] !== 'status') &&
    !list.withKey('data-fm-wm-list-head').some((node) => JSON.stringify(node.props).includes('status')),
)
check(
  'list-folder-status-overlay',
  (() => {
    const row = list.byId('w3')
    const nameCell = row.children.find((node) => node.props && node.props['data-fm-wm-cell'] === 'name')
    const wrap = walk(nameCell, []).find((node) => node.props && node.props['data-fm-wm-folder-wrap'] === '1')
    const status = wrap && walk(wrap, []).find((node) => node.props && node.props['data-fm-wm-status'])
    return (
      Boolean(wrap && status) &&
      status.props['data-fm-wm-status'] === 'pending' &&
      walk(row, []).every((node) => node.props['data-fm-wm-cell'] !== 'status')
    )
  })(),
)
check('list-no-session-rows-collapsed', list.withKey('data-fm-wm-session-row').length === 0)
const sortButtons = list.withKey('data-fm-wm-sort')
check(
  'list-sort-headers',
  JSON.stringify(sortButtons.map((node) => node.props['data-fm-wm-sort'])) === JSON.stringify(WORKSPACE_SORT_KEYS),
  sortButtons.map((node) => node.props['data-fm-wm-sort']),
)
check(
  'list-active-sort',
  sortButtons.find((node) => node.props['data-fm-wm-sort'] === 'totalTokens').props.className.includes('active'),
)
sortButtons.find((node) => node.props['data-fm-wm-sort'] === 'updatedAt').props.onClick()
check(
  'list-sort-click',
  JSON.stringify(list.calls.view[0]) === JSON.stringify({ sort: 'updatedAt', sortDir: 'desc' }),
  list.calls.view,
)
const rowNodes = list.where('data-fm-wm-row', '1')
check('list-rows-rendered', rowNodes.length === 3, rowNodes.length)
check(
  'list-rows-zebra-stripes',
  JSON.stringify(rowNodes.map((node) => node.props['data-fm-wm-stripe'])) === JSON.stringify(['odd', 'even', 'odd']),
  rowNodes.map((node) => node.props['data-fm-wm-stripe']),
)
{
  const sortView = renderView({ viewMode: 'list', sort: 'totalTokens', sortDir: 'desc' })
  const sortTrigger = sortView.where('data-fm-wm-sort-select', '1')[0]
  check(
    'toolbar-no-standalone-sort-dir-button',
    !sortView.nodes.some((node) => String(node.props.className || '').includes('fm-wm-sort-dir')),
  )
  check(
    'toolbar-sort-trigger-present',
    Boolean(sortTrigger) &&
      sortTrigger.props['data-fm-wm-sort-current'] === 'totalTokens' &&
      sortTrigger.props['data-fm-wm-sort-dir'] === 'desc',
    sortTrigger && sortTrigger.props,
  )
  sortTrigger.props.onClick({ stopPropagation: noop })
  const openedMenuTree = sortView.rerender({ sort: 'totalTokens', sortDir: 'desc' })
  const sortMenu = openedMenuTree.where('data-fm-wm-sort-menu', '1')[0]
  const sortOptions = openedMenuTree.withKey('data-fm-wm-sort-option')
  check(
    'toolbar-sort-menu-opens',
    Boolean(sortMenu) && sortOptions.length === WORKSPACE_SORT_KEYS.length,
    sortOptions.length,
  )
  sortOptions
    .find((node) => node.props['data-fm-wm-sort-option'] === 'totalTokens')
    .props.onClick({
      stopPropagation: noop,
    })
  const afterSameClick = sortView.calls.view[sortView.calls.view.length - 1]
  check(
    'toolbar-sort-menu-same-option-toggles-dir',
    JSON.stringify(afterSameClick) === JSON.stringify({ sort: 'totalTokens', sortDir: 'asc' }),
    afterSameClick,
  )
  const reopenedTrigger = openedMenuTree
    .rerender({ sort: 'totalTokens', sortDir: 'asc' })
    .where('data-fm-wm-sort-select', '1')[0]
  reopenedTrigger.props.onClick({ stopPropagation: noop })
  const reopenedMenu = openedMenuTree.rerender({ sort: 'totalTokens', sortDir: 'asc' })
  reopenedMenu
    .withKey('data-fm-wm-sort-option')
    .find((node) => node.props['data-fm-wm-sort-option'] === 'name')
    .props.onClick({ stopPropagation: noop })
  const afterOtherClick = sortView.calls.view[sortView.calls.view.length - 1]
  check(
    'toolbar-sort-menu-other-option-switches-sort',
    JSON.stringify(afterOtherClick) === JSON.stringify({ sort: 'name', sortDir: 'asc' }),
    afterOtherClick,
  )
}
const rowById = new Map(rowNodes.map((node) => [node.props['data-fm-wm-id'], node]))
function cellOf(rowId, key) {
  const row = rowById.get(rowId)
  return row.children.find((node) => node.props && node.props['data-fm-wm-cell'] === key)
}
function cellText(rowId, key) {
  const cell = cellOf(rowId, key)
  const value = cell ? cell.children[0] : ''
  return typeof value === 'string' ? value : value && value.children ? value.children[0] : ''
}
check('list-cell-name', cellOf('w1', 'name').children[2].children[0] === 'Alpha', cellOf('w1', 'name').children)
check(
  'list-row-expander',
  rowNodes.every((node) => {
    const expander = walk(node, []).find((child) => child.props && child.props['data-fm-wm-expand'])
    return (
      Boolean(expander) && expander.props['aria-expanded'] === 'false' && typeof expander.props.onClick === 'function'
    )
  }),
)
check('list-cell-updated-relative', cellText('w1', 'updatedAt') === '1 分钟前', cellText('w1', 'updatedAt'))
check('list-cell-updated-null', cellText('w2', 'updatedAt') === '—')
check('list-cell-file-count', cellText('w1', 'fileCount') === '3')
check('list-cell-file-count-null', cellText('w2', 'fileCount') === '—')
check('list-cell-session-count-zero', cellText('w2', 'sessionCount') === '0')
check('list-cell-turn-count-null', cellText('w2', 'turnCount') === '—')
check('list-cell-subagent-count', cellText('w1', 'subagentCount') === '1')
check('list-cell-tokens-grouped', cellText('w1', 'totalTokens') === '1,234')
check('list-cell-tokens-pending', cellText('w2', 'totalTokens') === '…')
check('list-cell-tokens-zero', cellText('w3', 'totalTokens') === '0')
check('list-cell-duration-null', cellText('w2', 'modelDurationMs') === '—')
check('list-cell-duration', cellText('w1', 'modelDurationMs') === '5.0s')
check('list-cell-duration-zero', cellText('w3', 'modelDurationMs') === '0ms')
check('list-cell-span-null', cellText('w3', 'timeSpanMs') === '—')
check('list-cell-span', cellText('w1', 'timeSpanMs') === '1m')
check(
  'list-archive-toggle-default-off',
  list.nodes.find((node) => node.props['data-fm-wm-archive-toggle'] === '1').props.checked === false,
)
list.nodes.find((node) => node.props['data-fm-wm-archive-toggle'] === '1').props.onChange()
check(
  'list-archive-toggle-event',
  JSON.stringify(list.calls.view[1]) === JSON.stringify({ includeArchived: true }),
  list.calls.view,
)

// Selection surface: count + one mixed Delete/archive button live inside `.fm-wm-toolbar`
// in an always-mounted fixed-width `.fm-wm-sel-group` so selection never alters toolbar wrapping/height.
const unselectedToolbar = list.nodes.find((node) => node.props['data-fm-wm-toolbar'] === '1')
const unselectedSelGroup = list.nodes.find((node) => node.props['data-fm-wm-sel-group'] === '1')
const unselectedCount = list.nodes.find((node) => node.props['data-fm-wm-selected-count'] === '1')
const unselectedBulk = list.nodes.find((node) => node.props['data-fm-wm-bulk-delete'] === '1')
check(
  'unselected-toolbar-reserves-selection-slot',
  Boolean(unselectedSelGroup && unselectedCount && unselectedBulk) &&
    unselectedCount.children[0] === '已选 0' &&
    unselectedBulk.props.disabled === true,
)
const selectedList = renderView({ viewMode: 'list', selectedIds: ['w1', 'w2'], anchorId: 'w1' })
const selectedToolbar = selectedList.nodes.find((node) => node.props['data-fm-wm-toolbar'] === '1')
check(
  'toolbar-child-count-invariant-on-selection',
  Boolean(unselectedToolbar && selectedToolbar) &&
    unselectedToolbar.children.length === selectedToolbar.children.length,
  {
    unselected: unselectedToolbar && unselectedToolbar.children.length,
    selected: selectedToolbar && selectedToolbar.children.length,
  },
)
check(
  'bulk-count-in-toolbar',
  Boolean(selectedToolbar) &&
    selectedToolbar.children.some((c) => c && c.props && c.props['data-fm-wm-sel-group'] === '1') &&
    selectedList.nodes.find((node) => node.props['data-fm-wm-selected-count'] === '1').children[0] === '已选 2',
)
const bulk = selectedList.nodes.find((node) => node.props['data-fm-wm-bulk-delete'] === '1')
check('bulk-button', Boolean(bulk) && bulk.props.disabled === false && bulk.children[0] === '删除选中 (2)')
bulk.props.onClick()
check(
  'bulk-delete-callback',
  JSON.stringify(selectedList.calls.deletedSelection[0].workspaceIds) === JSON.stringify(['w1', 'w2']),
  selectedList.calls.deletedSelection,
)
const mixedSelectedList = renderView({
  viewMode: 'list',
  selectedIds: ['w1', SP_KEY],
  anchorId: 'w1',
})
const mixedBulk = mixedSelectedList.nodes.find((node) => node.props['data-fm-wm-bulk-delete'] === '1')
check(
  'bulk-mixed-label',
  Boolean(mixedBulk) && mixedBulk.children[0] === '删除/归档选中 (2)',
  mixedBulk && mixedBulk.children[0],
)
mixedBulk.props.onClick()
check(
  'bulk-mixed-plan',
  (() => {
    const plan = mixedSelectedList.calls.deletedSelection[0]
    return (
      plan &&
      JSON.stringify(plan.workspaceIds) === JSON.stringify(['w1']) &&
      JSON.stringify(plan.sessionIds) === JSON.stringify(['sp'])
    )
  })(),
  mixedSelectedList.calls.deletedSelection,
)

// Stateful List tree: workspace expand -> ordinary Session only; ordinary
// Session expand -> subagent rows; subagent rows never select/drag.
{
  const event = (extra) =>
    Object.assign(
      {
        stopPropagation: noop,
        preventDefault: noop,
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
      },
      extra || {},
    )
  const nameTarget = { closest: (selector) => (selector === '.fm-wm-cell-name' ? {} : null) }
  const dragPayloads = []
  const newTransfer = () => {
    const data = {}
    return {
      effectAllowed: '',
      setData: (type, value) => {
        data[type] = String(value)
      },
      getData: (type) => (Object.prototype.hasOwnProperty.call(data, type) ? data[type] : ''),
    }
  }
  const tree = renderView(
    { viewMode: 'list' },
    {
      onDragPayload: (payload) => dragPayloads.push(payload),
    },
  )
  check('view-session-default-collapsed', tree.withKey('data-fm-wm-session-row').length === 0)
  const workspaceExpander = tree.where('data-fm-wm-expand', 'w1')[0]
  workspaceExpander.props.onClick(event())
  // First re-render runs the lazy-load effect; the fixture publishes the
  // session snapshot synchronously, so the second re-render sees the rows.
  tree.rerender()
  const expanded = tree.rerender()
  const rootSessions = expanded.withKey('data-fm-wm-session-row')
  check(
    'view-workspace-expand-shows-ordinary-session',
    rootSessions.length === 1 &&
      rootSessions[0].props['data-fm-wm-session-id'] === 'sp' &&
      rootSessions[0].props['data-fm-wm-session-kind'] === 'ordinary',
    rootSessions.map((node) => node.props),
  )
  check(
    'view-subagent-default-folded',
    !expanded.withKey('data-fm-wm-session-id').some((node) => node.props['data-fm-wm-session-id'] === 'sc'),
  )
  const sessionExpander = expanded.where('data-fm-wm-session-expand', 'sp')[0]
  check(
    'view-ordinary-session-expander',
    Boolean(sessionExpander) && sessionExpander.props['aria-expanded'] === 'false',
  )
  sessionExpander.props.onClick(event())
  const sessionExpanded = tree.rerender()
  const childSessions = sessionExpanded.withKey('data-fm-wm-session-id')
  const child = childSessions.find((node) => node.props['data-fm-wm-session-id'] === 'sc')
  check(
    'view-session-expand-shows-subagent',
    Boolean(child) &&
      child.props['data-fm-wm-session-kind'] === 'subagent' &&
      child.props['data-fm-wm-depth'] === '1' &&
      !child.props['data-fm-wm-hittable'] &&
      !child.props['draggable'] &&
      !child.props['data-fm-wm-selection-key'],
    child && child.props,
  )
  const callsBeforeSubagentClick = sessionExpanded.calls.selection.length
  if (child) child.props.onClick(event({ target: nameTarget }))
  check('view-subagent-click-not-select', sessionExpanded.calls.selection.length === callsBeforeSubagentClick)
  const rootRow = sessionExpanded
    .withKey('data-fm-wm-session-row')
    .find((node) => node.props['data-fm-wm-session-id'] === 'sp')
  rootRow.props.onClick(event({ target: nameTarget }))
  check(
    'view-ordinary-session-click-selects',
    JSON.stringify(sessionExpanded.calls.selection[0]) ===
      JSON.stringify({ ids: ['session:sp'], anchor: 'session:sp' }),
    sessionExpanded.calls.selection,
  )

  // A statistics-cell click must NOT stop propagation; the content handler is
  // what clears the selection (unless the marquee suppressed the click).
  {
    let stopped = false
    const statsTarget = { closest: () => null }
    rootRow.props.onClick({
      target: statsTarget,
      stopPropagation: () => {
        stopped = true
      },
    })
    check('view-session-stats-click-bubbles', stopped === false)
  }

  // Session drag source is the name cell, never the whole row: this is what
  // keeps statistic cells available for marquee start.
  const rootNameCell = walk(rootRow, []).find((node) => node.props['data-fm-wm-session-cell'] === 'name')
  check(
    'view-session-drag-source-name-cell',
    Boolean(rootNameCell) &&
      rootNameCell.props.draggable === true &&
      typeof rootNameCell.props.onDragStart === 'function' &&
      !rootRow.props.draggable &&
      typeof rootRow.props.onDragStart !== 'function',
    rootNameCell && rootNameCell.props,
  )
  const childNameCell = child && walk(child, []).find((node) => node.props['data-fm-wm-session-cell'] === 'name')
  check(
    'view-subagent-name-not-draggable',
    Boolean(childNameCell) &&
      childNameCell.props.draggable !== true &&
      typeof childNameCell.props.onDragStart !== 'function' &&
      !child.props.draggable &&
      typeof child.props.onDragStart !== 'function',
    childNameCell && childNameCell.props,
  )

  // The compact List row keeps the `↳` branch marker and the Session title.
  // The old "子智能体" badge is gone, so the title is the only text carrying
  // that label and no `.fm-wm-session-badge*` pill is rendered for a subagent.
  const childNameNodes = childNameCell ? walk(childNameCell, []) : []
  const childTitle = childNameNodes.find((node) => node.props.className === 'fm-wm-session-title')
  check(
    'view-subagent-name-keeps-branch-and-title',
    Boolean(childTitle) &&
      childTitle.children[0] === '子智能体' &&
      childNameNodes.some((node) => node.props.className === 'fm-wm-session-branch' && node.children[0] === '↳'),
    childTitle && childTitle.children,
  )
  check(
    'view-subagent-name-has-no-subagent-badge',
    Boolean(childTitle) &&
      !childNameNodes.some((node) => String(node.props.className || '').includes('fm-wm-session-badge')) &&
      childNameNodes.filter((node) => node.children.length === 1 && node.children[0] === '子智能体').length === 1,
    childNameNodes.map((node) => node.props.className || node.children[0]),
  )

  // An unselected ordinary Session starts a fresh single selection.
  {
    const unselected = tree.rerender({ selectedIds: [], anchorId: null })
    const row = unselected
      .withKey('data-fm-wm-session-row')
      .find((node) => node.props['data-fm-wm-session-id'] === 'sp')
    const nameCell = walk(row, []).find((node) => node.props['data-fm-wm-session-cell'] === 'name')
    const transfer = newTransfer()
    nameCell.props.onDragStart(event({ target: nameTarget, dataTransfer: transfer }))
    const payload = dragPayloads[dragPayloads.length - 1]
    const selection = unselected.calls.selection[unselected.calls.selection.length - 1]
    check(
      'view-unselected-session-drag-selects-single',
      Boolean(payload) &&
        payload.kind === 'session' &&
        payload.sessionId === 'sp' &&
        payload.count === 1 &&
        JSON.stringify(selection) === JSON.stringify({ ids: ['session:sp'], anchor: 'session:sp' }),
      {
        payload,
        selection,
      },
    )
    check(
      'view-unselected-session-drag-transfer',
      (() => {
        const session = JSON.parse(transfer.getData('application/x-dsh-session-reference') || 'null')
        const selectionPayload = JSON.parse(transfer.getData('application/x-dsh-wm-selection') || 'null')
        return (
          session &&
          session.kind === 'session' &&
          session.sessionId === 'sp' &&
          selectionPayload &&
          selectionPayload.kind === 'session' &&
          transfer.getData('text/plain') === 'sp'
        )
      })(),
      {
        session: transfer.getData('application/x-dsh-session-reference'),
        selection: transfer.getData('application/x-dsh-wm-selection'),
        plain: transfer.getData('text/plain'),
      },
    )
  }

  // A pre-selected ordinary Session drags, and the whole selection is carried.
  {
    const selected = tree.rerender({ selectedIds: ['session:sp'], anchorId: 'session:sp' })
    const row = selected.withKey('data-fm-wm-session-row').find((node) => node.props['data-fm-wm-session-id'] === 'sp')
    const nameCell = walk(row, []).find((node) => node.props['data-fm-wm-session-cell'] === 'name')
    const transfer = newTransfer()
    nameCell.props.onDragStart(event({ target: nameTarget, dataTransfer: transfer }))
    const payload = dragPayloads[dragPayloads.length - 1]
    check(
      'view-selected-session-drag',
      Boolean(payload) &&
        payload.kind === 'session' &&
        payload.sessionId === 'sp' &&
        payload.workspaceId === 'w1' &&
        payload.count === 1,
      payload,
    )
    check(
      'view-selected-session-drag-badge-data',
      payload && payload.title === '父会话' && transfer.getData('text/plain') === 'sp',
      payload && {
        title: payload.title,
        plain: transfer.getData('text/plain'),
      },
    )
  }

  // Mixed workspace + Session: dragging from the Session name cell must carry
  // both reference kinds.
  {
    const mixed = tree.rerender({ selectedIds: ['w1', 'session:sp'], anchorId: 'w1' })
    const row = mixed.withKey('data-fm-wm-session-row').find((node) => node.props['data-fm-wm-session-id'] === 'sp')
    const nameCell = walk(row, []).find((node) => node.props['data-fm-wm-session-cell'] === 'name')
    const transfer = newTransfer()
    nameCell.props.onDragStart(event({ target: nameTarget, dataTransfer: transfer }))
    const payload = dragPayloads[dragPayloads.length - 1]
    const workspace = JSON.parse(transfer.getData('application/x-dsh-workspace-reference') || 'null')
    const session = JSON.parse(transfer.getData('application/x-dsh-session-reference') || 'null')
    check(
      'view-mixed-session-drag-payload',
      Boolean(payload) &&
        payload.kind === 'mixed' &&
        payload.workspaceCount === 1 &&
        payload.sessionCount === 1 &&
        workspace &&
        workspace.kind === 'workspace' &&
        session &&
        session.kind === 'session' &&
        session.items[0].sessionId === 'sp',
      { payload, workspace, session },
    )
  }

  // Subagents never expose a drag handler at all, so no synthetic dragstart can
  // reach the Session payload builder.
  check(
    'view-subagent-drag-blocked',
    Boolean(childNameCell) &&
      typeof childNameCell.props.onDragStart !== 'function' &&
      typeof child.props.onDragStart !== 'function' &&
      dragPayloads.every(
        (payload) => payload.kind !== 'session' || payload.items.every((item) => item.sessionId !== 'sc'),
      ),
  )
}

// Search / filter callbacks.
const search = renderView({ viewMode: 'list', query: 'alp' })
const searchInput = search.where('data-fm-wm-search', '1')[0]
check('search-input-value', searchInput.props.value === 'alp')
searchInput.props.onChange({ target: { value: 'beta' } })
check('search-input-change', JSON.stringify(search.calls.query) === JSON.stringify(['beta']), search.calls.query)
const filterTrigger = search.where('data-fm-wm-filter', '1')[0]
filterTrigger.props.onChange({ target: { value: 'running' } })
check(
  'filter-change',
  JSON.stringify(search.calls.view[0]) === JSON.stringify({ filter: 'running' }),
  search.calls.view,
)
{
  const filterView = renderView({ viewMode: 'list', filter: 'all' })
  const trigger = filterView.where('data-fm-wm-filter', '1')[0]
  check(
    'toolbar-filter-popover-trigger',
    Boolean(trigger) && trigger.type === 'button' && trigger.props['data-fm-wm-filter-current'] === 'all',
    trigger && { type: trigger.type, props: trigger.props },
  )
  trigger.props.onClick({ stopPropagation: noop })
  const openedFilter = filterView.rerender({ filter: 'all' })
  const filterMenu = openedFilter.where('data-fm-wm-filter-menu', '1')[0]
  const filterOptions = openedFilter.withKey('data-fm-wm-filter-option')
  check(
    'toolbar-filter-menu-opens',
    Boolean(filterMenu) && filterOptions.length === 3 && openedFilter.where('data-fm-wm-sort-menu', '1').length === 0,
    filterOptions.length,
  )
  filterOptions
    .find((node) => node.props['data-fm-wm-filter-option'] === 'pending')
    .props.onClick({ stopPropagation: noop })
  const afterPick = filterView.calls.view[filterView.calls.view.length - 1]
  check(
    'toolbar-filter-menu-selects-option',
    JSON.stringify(afterPick) === JSON.stringify({ filter: 'pending' }),
    afterPick,
  )
  const afterClose = filterView.rerender({ filter: 'pending' })
  check('toolbar-filter-menu-closes-after-pick', afterClose.where('data-fm-wm-filter-menu', '1').length === 0)
}

// Empty states: no workspaces / no search result / error.
const emptyNone = renderView({
  snapshot: {
    info: { workspaceMetrics: true },
    workspaces: [],
    wmFixture: { metrics: { workspaces: [] }, cards: { cards: [] } },
  },
  viewMode: 'grid',
})
check(
  'empty-no-workspaces',
  emptyNone.nodes.find((node) => node.props['data-fm-wm-empty'] === 'none').children[0].children[0] === '还没有工作区',
)
const emptySearch = renderView({ viewMode: 'grid', query: 'zzz' })
check(
  'empty-search',
  emptySearch.nodes.find((node) => node.props['data-fm-wm-empty'] === 'search').children[0].children[0] ===
    '没有匹配的工作区',
)
const emptyError = renderView({
  snapshot: {
    info: { workspaceMetrics: true },
    workspaces: [],
    wmFixture: { metricsError: 'metrics down', metrics: { workspaces: [] } },
  },
  viewMode: 'grid',
})
check(
  'empty-error',
  emptyError.nodes.find((node) => node.props['data-fm-wm-empty'] === 'error').children[0].children[0] ===
    '统计加载失败',
)

// Old Host without workspaceMetrics: rows keep `—` plus an explicit note.
const unavailable = renderView({
  snapshot: { info: { workspaceMetrics: false }, workspaces: registry },
  viewMode: 'list',
})
check(
  'old-host-note',
  unavailable.nodes.some((node) => node.props['data-fm-wm-note'] === 'unavailable'),
)
const unavailableCells = unavailable.withKey('data-fm-wm-cell')
check(
  'old-host-stats-dash',
  String(unavailableCells.find((node) => node.props['data-fm-wm-cell'] === 'totalTokens').children[0]) === '—',
)
// Old Host: no statistics RPC is attempted at all.
{
  const requested = []
  const source = createWorkspaceDatasetSource({
    rpc: async (action) => {
      requested.push(action)
      return {}
    },
    available: false,
    now: () => NOW,
    onRequest: (record) => requested.push(record.action),
  })
  await source.refresh()
  check(
    'old-host-no-metrics-rpc',
    source.snapshot().status === 'unavailable' && source.snapshot().metrics.length === 0 && requested.length === 0,
    {
      status: source.snapshot().status,
      requested,
    },
  )
  source.dispose()
}

/* ------------------------------------------------------------------ */
/* workspace actions: one confirmation for a batch, same delete path   */
/* ------------------------------------------------------------------ */

{
  const patched = []
  const tips = []
  const rpcCalls = []
  const reloads = []
  const dialogRegistry = createWorkspaceActions({
    getState: () => ({ windows: [] }),
    patch: (next) => patched.push(next),
    rpc: async (action, payload) => {
      rpcCalls.push({ action, payload })
      return { removed: true }
    },
    baseName: (value) =>
      String(value || '')
        .split(/[\\/]/)
        .pop(),
    samePath: (left, right) => String(left || '').toLowerCase() === String(right || '').toLowerCase(),
    loadWorkspaces: async () => {
      reloads.push(true)
    },
    setTip: (text) => tips.push(text),
    describeError: (error) => String((error && error.message) || error),
    resetWindowAi: () => {},
    focusOrOpenPath: () => {},
  })
  const batch = [
    { id: 'a', path: 'D:\\x\\a', title: 'A' },
    { id: 'b', path: 'D:\\x\\b', title: 'B' },
  ]
  check('batch-delete-returns-true', dialogRegistry.removeWorkspaces(batch) === true)
  const dialog = patched.length === 1 ? patched[0].dialog : null
  check(
    'batch-delete-single-dialog',
    Boolean(dialog) &&
      dialog.kind === 'confirm' &&
      dialog.title === '删除 2 个工作区' &&
      dialog.text.includes('A、B') &&
      dialog.confirmLabel === '删除',
    dialog,
  )
  await dialog.onConfirm()
  check(
    'batch-delete-rpc-per-workspace',
    JSON.stringify(rpcCalls.map((call) => call.payload.workspaceId)) === JSON.stringify(['a', 'b']),
    rpcCalls,
  )
  check('batch-delete-single-refresh', reloads.length === 1, reloads.length)
  check('batch-delete-tip', tips[tips.length - 1] === '已移入回收站：2 个工作区', tips)
  // Single workspace keeps the M9.1 dialog text/behaviour.
  patched.length = 0
  dialogRegistry.removeWorkspaces([{ id: 'c', path: 'D:\\x\\c', title: 'C' }])
  check(
    'single-delete-dialog-unchanged',
    patched.length === 1 && patched[0].dialog.title === '删除工作区' && patched[0].dialog.text.includes('「C」'),
    patched.map((entry) => entry.dialog && entry.dialog.title),
  )
  // Partial failure is reported, successful deletes still refresh.
  rpcCalls.length = 0
  reloads.length = 0
  let confirm = null
  const withCapture = createWorkspaceActions({
    getState: () => ({ windows: [] }),
    patch: (next) => {
      if (next && next.dialog) confirm = next.dialog
    },
    rpc: async (action, payload) => {
      rpcCalls.push(payload.workspaceId)
      if (payload.workspaceId === 'b') throw new Error('host rejected')
      return { removed: true }
    },
    baseName: (value) => String(value || ''),
    samePath: (left, right) => left === right,
    loadWorkspaces: async () => {
      reloads.push(true)
    },
    setTip: (text) => tips.push(text),
    describeError: (error) => String((error && error.message) || error),
    resetWindowAi: () => {},
    focusOrOpenPath: () => {},
  })
  withCapture.removeWorkspaces(batch)
  await confirm.onConfirm()
  check(
    'batch-delete-partial-failure',
    tips[tips.length - 1].includes('1 个失败') && reloads.length === 1,
    tips[tips.length - 1],
  )
}

/* ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ */
/* mixed delete/archive action: workspace delete + session archive      */
/* ------------------------------------------------------------------ */

{
  const patched = []
  const tips = []
  const rpcCalls = []
  const archiveCalls = []
  const reloads = []
  const registry = createWorkspaceActions({
    getState: () => ({ windows: [], archivedIds: [] }),
    patch: (next) => patched.push(next),
    rpc: async (action, payload) => {
      rpcCalls.push({ action, payload })
      if (action === 'workspaceDelete' && payload.workspaceId === 'w-bad') throw new Error('host rejected')
      return { removed: true }
    },
    archiveSession: async (sessionId) => {
      archiveCalls.push(sessionId)
      if (sessionId === 's-bad') throw new Error('archive rejected')
      return { archivedSessionIds: archiveCalls.slice() }
    },
    baseName: (value) =>
      String(value || '')
        .split(/[\\/]/)
        .pop(),
    samePath: (left, right) => String(left || '').toLowerCase() === String(right || '').toLowerCase(),
    loadWorkspaces: async () => {
      reloads.push(true)
    },
    setTip: (text) => tips.push(text),
    describeError: (error) => String((error && error.message) || error),
    resetWindowAi: () => {},
    focusOrOpenPath: () => {},
  })
  const opened = registry.removeSelection({
    workspaces: [{ id: 'w1', path: 'D:\\a', title: 'Alpha' }],
    sessions: [{ sessionId: 'sp', title: '父会话', workspaceId: 'w1' }],
  })
  const dialog = patched.length === 1 ? patched[0].dialog : null
  check(
    'mixed-delete-one-dialog',
    opened === true &&
      Boolean(dialog) &&
      dialog.kind === 'confirm' &&
      dialog.title === '删除 1 个工作区并归档 1 个会话' &&
      dialog.confirmLabel === '删除并归档' &&
      dialog.text.includes('Alpha') &&
      dialog.text.includes('父会话'),
    dialog,
  )
  await dialog.onConfirm()
  check('mixed-delete-archive-payload', JSON.stringify(archiveCalls) === JSON.stringify(['sp']), archiveCalls)
  check(
    'mixed-delete-workspace-payload',
    JSON.stringify(rpcCalls.map((call) => call.payload.workspaceId)) === JSON.stringify(['w1']),
    rpcCalls,
  )
  check(
    'mixed-delete-refresh-tip',
    reloads.length === 1 && tips[tips.length - 1] === '已删除 1 个工作区，已归档 1 个会话',
    { reloads, tips },
  )

  patched.length = 0
  archiveCalls.length = 0
  rpcCalls.length = 0
  reloads.length = 0
  registry.removeSelection({
    sessions: [
      { sessionId: 'sp', title: '父会话' },
      { sessionId: 'sc', title: '子智能体' },
    ],
  })
  const archiveDialog = patched.length === 1 ? patched[0].dialog : null
  check(
    'session-only-archive-dialog',
    Boolean(archiveDialog) &&
      archiveDialog.title === '归档 2 个会话' &&
      archiveDialog.confirmLabel === '归档' &&
      !archiveDialog.text.includes('工作区列表'),
    archiveDialog,
  )
  await archiveDialog.onConfirm()
  check('session-only-archive-calls', JSON.stringify(archiveCalls) === JSON.stringify(['sp', 'sc']), archiveCalls)
  check('session-only-no-workspace-delete', rpcCalls.length === 0 && reloads.length === 0, { rpcCalls, reloads })
  check('session-only-tip', tips[tips.length - 1] === '已归档 2 个会话', tips)

  // A single workspace still routes through the M9.1 single-workspace dialog.
  patched.length = 0
  registry.removeSelection({ workspaces: [{ id: 'w2', path: 'D:\\b', title: 'Beta' }], sessions: [] })
  check('workspace-only-single-dialog', patched.length === 1 && patched[0].dialog.title === '删除工作区', patched)

  // Partial archive failure is reported but successful items still count.
  patched.length = 0
  archiveCalls.length = 0
  tips.length = 0
  registry.removeSelection({
    sessions: [
      { sessionId: 'sp', title: '父会话' },
      { sessionId: 's-bad', title: '坏会话' },
    ],
  })
  await patched[0].dialog.onConfirm()
  check(
    'session-archive-partial-failure',
    tips[tips.length - 1].includes('1 个失败') && tips[tips.length - 1].includes('已归档 1 个会话'),
    tips,
  )

  // The action layer owns the subagent boundary as well: a caller that bypasses
  // the selection planner still cannot archive a parentSessionId/origin child.
  patched.length = 0
  archiveCalls.length = 0
  tips.length = 0
  registry.removeSelection({
    sessions: [
      { sessionId: 'sub-parent', title: '子智能体 A', parentSessionId: 'sp' },
      { sessionId: 'sub-origin', title: '子智能体 B', origin: 'subagent' },
      { sessionId: 'sp', title: '普通父会话' },
    ],
  })
  const filteredDialog = patched.length === 1 ? patched[0].dialog : null
  check(
    'action-filter-subagent-dialog',
    Boolean(filteredDialog) &&
      filteredDialog.title === '归档 1 个会话' &&
      filteredDialog.text.includes('普通父会话') &&
      !filteredDialog.text.includes('子智能体'),
    filteredDialog,
  )
  await filteredDialog.onConfirm()
  check('action-filter-subagent-archive', JSON.stringify(archiveCalls) === JSON.stringify(['sp']), archiveCalls)
  patched.length = 0
  archiveCalls.length = 0
  const subagentOnly = registry.removeSelection({
    sessions: [
      { sessionId: 'sub-parent', title: '子智能体 A', parentSessionId: 'sp' },
      { sessionId: 'sub-origin', title: '子智能体 B', origin: 'subagent' },
    ],
  })
  check(
    'action-filter-subagent-only-noop',
    subagentOnly === false && patched.length === 0 && archiveCalls.length === 0,
    { subagentOnly, patched, archiveCalls },
  )
}

/* ------------------------------------------------------------------ */

if (failures.length > 0) {
  console.error('workspace supervisor smoke: ' + failures.length + ' failed')
  for (const failure of failures) console.error('  FAIL ' + failure)
  process.exit(1)
}
console.log('workspace supervisor smoke: ' + passed + ' checks passed')

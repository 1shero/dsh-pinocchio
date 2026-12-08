// Direct module tests for the workspace-manager pure modules.
//
// These import the source modules directly and run in plain Node: no DOM, no
// React, no network, no storage implementation and no real clock. They
// complement `workspace-supervisor.smoke.mjs` (which drives the same helpers
// through the view/data-source fixtures) by pinning each module's boundary
// rules: invalid persisted JSON, clamp/order/visibility limits, empty
// viewports, Host/local arbitration precedence and the unread/seen transfers.
import {
  COLUMN_MAX_WIDTH,
  COLUMN_MIN_WIDTH,
  WORKSPACE_COLUMN_DEFS,
  WORKSPACE_COLUMN_KEYS,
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
import {
  CARD_AI_FALLBACK,
  CARD_SESSION_FALLBACK,
  CARD_USER_FALLBACK,
  WORKSPACE_SORT_KEYS,
  cardLiveContent,
  cardModel,
  clipMarqueeBox,
  compareRows,
  contentPoint,
  defaultSortDir,
  filterRows,
  flattenListItems,
  gridColumns,
  groupSessionRows,
  isSelectableSession,
  isSubagentSession,
  joinWorkspaces,
  managerLayout,
  matchesFilter,
  matchesQuery,
  metricCellText,
  orderedSelectionKeys,
  parseSelectionKey,
  pruneSelectionKeys,
  pruneSessionExpansion,
  pruneWorkspaceExpansion,
  rangeSelection,
  selectOnly,
  selectionAfterClick,
  selectionFromBox,
  sessionSelectionKey,
  sortRows,
  splitSelectionKeys,
  toggleSelection,
  workspaceName,
} from '../src/supervisor/workspace-manager-model.js'
import { createWorkspaceLiveLines } from '../src/supervisor/workspace-manager-realtime.js'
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
  DEFAULT_SHARES,
  SPLITTER_WIDTH,
  WIDTHS_KEY,
  columnWidths,
  dragColumnPair,
  loadShares,
  normalizeShares,
  parseStoredShares,
  saveShares,
  sharesFromWidths,
} from '../src/supervisor/workspace-manager-widths.js'
import { clampColumnWidth } from '../src/ui/column-resize.js'
import {
  clearUnreadState,
  emptyUnreadState,
  hasTransientUnread,
  nextUnreadState,
} from '../src/supervisor/workspace-manager-unread.js'
import {
  WORKSPACE_MANAGER_SEEN_KEY,
  isReplyUnread,
  loadSeenMap,
  markWorkspaceSeen,
  sanitizeSeenMap,
  saveSeenMap,
  seenSeqFor,
} from '../src/supervisor/workspace-manager-seen.js'

let passed = 0
const failures = []
function check(name, condition, detail) {
  if (condition) {
    passed += 1
    return
  }
  failures.push(name + (detail === undefined ? '' : ' — ' + JSON.stringify(detail)))
}
const eq = (left, right) => JSON.stringify(left) === JSON.stringify(right)
const near = (left, right, epsilon) => Math.abs(left - right) <= (epsilon === undefined ? 1e-9 : epsilon)

/** Minimal localStorage-like double; both operations can be made to throw. */
function memoryStorage(initial, options) {
  const values = new Map(Object.entries(initial || {}))
  const config = options || {}
  return {
    values,
    getItem(key) {
      if (config.throwGet) throw new Error('storage read denied')
      return values.has(key) ? values.get(key) : null
    },
    setItem(key, value) {
      if (config.throwSet) throw new Error('storage write denied')
      values.set(key, String(value))
    },
  }
}

/* ------------------------------------------------------------------ */
/* columns: definitions, sanitising, persistence, order/size/visibility */
/* ------------------------------------------------------------------ */

const defaultColumns = defaultColumnState()

check('columns-defs-frozen', Object.isFrozen(WORKSPACE_COLUMN_DEFS) && WORKSPACE_COLUMN_DEFS.every(Object.isFrozen))
check(
  'columns-keys-match-defs',
  Object.isFrozen(WORKSPACE_COLUMN_KEYS) &&
    eq(
      WORKSPACE_COLUMN_KEYS,
      WORKSPACE_COLUMN_DEFS.map((column) => column.key),
    ),
)
check('columns-keys-unique', new Set(WORKSPACE_COLUMN_KEYS).size === WORKSPACE_COLUMN_KEYS.length)
check(
  'columns-only-name-is-critical',
  eq(
    WORKSPACE_COLUMN_DEFS.filter((column) => column.critical).map((column) => column.key),
    ['name'],
  ),
)
// Fixed bounds: every declared default sits between its own minimum and the
// global maximum, and no per-column minimum drops below the shared floor.
check(
  'columns-def-width-bounds',
  WORKSPACE_COLUMN_DEFS.every(
    (column) =>
      column.minWidth >= COLUMN_MIN_WIDTH && column.minWidth <= column.width && column.width <= COLUMN_MAX_WIDTH,
  ),
  WORKSPACE_COLUMN_DEFS.map((column) => [column.key, column.width, column.minWidth]),
)
check(
  'columns-def-labels',
  WORKSPACE_COLUMN_DEFS.every((column) => typeof column.label === 'string' && column.label),
)
check('columns-def-lookup', columnDef('name') === WORKSPACE_COLUMN_DEFS[0] && columnDef('status') === null)

check('columns-default-order', eq(defaultColumns.order, WORKSPACE_COLUMN_KEYS))
check('columns-default-hidden-empty', Array.isArray(defaultColumns.hidden) && defaultColumns.hidden.length === 0)
check(
  'columns-default-widths',
  eq(defaultColumns.widths, Object.fromEntries(WORKSPACE_COLUMN_DEFS.map((column) => [column.key, column.width]))),
)
check(
  'columns-default-state-is-fresh',
  (() => {
    const first = defaultColumnState()
    first.order.length = 0
    first.widths.name = 1
    first.hidden.push('name')
    const second = defaultColumnState()
    return second.order.length === 9 && second.widths.name === 168 && second.hidden.length === 0
  })(),
)

// Unknown/duplicate order keys are dropped, missing columns are appended in
// their default order, and the input object is not mutated.
const dirtyColumnState = {
  order: ['timeSpanMs', 'bogus', 'name', 'timeSpanMs'],
  widths: { name: 200, bogus: 10 },
  hidden: ['fileCount'],
}
const dirtySnapshot = JSON.stringify(dirtyColumnState)
const sanitizedColumns = sanitizeColumnState(dirtyColumnState)
check(
  'columns-sanitize-order-dedupes-fills',
  eq(sanitizedColumns.order, [
    'timeSpanMs',
    'name',
    'updatedAt',
    'fileCount',
    'sessionCount',
    'turnCount',
    'subagentCount',
    'totalTokens',
    'modelDurationMs',
  ]),
  sanitizedColumns.order,
)
check('columns-sanitize-does-not-mutate-input', JSON.stringify(dirtyColumnState) === dirtySnapshot)
check(
  'columns-sanitize-garbage-defaults',
  [null, undefined, 'garbage', 42, true, []].every((value) => eq(sanitizeColumnState(value), defaultColumns)),
)
check('columns-sanitize-non-array-order', eq(sanitizeColumnState({ order: 'name' }), defaultColumns))
check('columns-sanitize-non-object-widths', eq(sanitizeColumnState({ widths: 'wide' }), defaultColumns))
check('columns-sanitize-non-array-hidden', eq(sanitizeColumnState({ hidden: 'name' }).hidden, []))

// Width clamping: per-column minimum wins over the global one, the maximum is
// global, numeric strings are accepted, and unknown width keys never survive.
const clampedColumns = sanitizeColumnState({
  widths: {
    name: 1,
    updatedAt: 9999,
    fileCount: '70.6',
    turnCount: 0,
    subagentCount: -5,
    totalTokens: 102.4,
    timeSpanMs: 44,
    bogus: 99,
  },
})
check(
  'columns-sanitize-width-minimums',
  clampedColumns.widths.name === 110 &&
    clampedColumns.widths.turnCount === 54 &&
    clampedColumns.widths.subagentCount === 54 &&
    clampedColumns.widths.timeSpanMs === 60,
  clampedColumns.widths,
)
check('columns-sanitize-width-maximum', clampedColumns.widths.updatedAt === COLUMN_MAX_WIDTH, clampedColumns.widths)
check(
  'columns-sanitize-width-rounds-numeric-string',
  clampedColumns.widths.fileCount === 71 && clampedColumns.widths.totalTokens === 102,
  clampedColumns.widths,
)
check(
  'columns-sanitize-width-defaults-for-missing',
  clampedColumns.widths.sessionCount === 58 && clampedColumns.widths.modelDurationMs === 78,
  clampedColumns.widths,
)
check(
  'columns-sanitize-width-drops-unknown-and-completes',
  !Object.prototype.hasOwnProperty.call(clampedColumns.widths, 'bogus') &&
    Object.keys(clampedColumns.widths).length === 9,
)
// `null`/`''` are absent widths, not numeric zero: falling back to the column
// default keeps them out of the minimum clamp.
check(
  'columns-sanitize-width-null-empty-uses-default',
  (() => {
    const widths = sanitizeColumnState({ widths: { name: null, updatedAt: '', fileCount: '   ' } }).widths
    return widths.name === 168 && widths.updatedAt === 88 && widths.fileCount === 58
  })(),
)
check(
  'columns-clamp-width-null-empty-uses-default',
  clampColumnWidth(null, { width: 168, minWidth: 110, maxWidth: 420 }) === 168 &&
    clampColumnWidth('', { width: 168, minWidth: 110, maxWidth: 420 }) === 168 &&
    clampColumnWidth('   ', { width: 168, minWidth: 110, maxWidth: 420 }) === 168 &&
    clampColumnWidth(1, { width: 168, minWidth: 110, maxWidth: 420 }) === 110 &&
    clampColumnWidth('200', { width: 168, minWidth: 110, maxWidth: 420 }) === 200,
)

// A critical column cannot stay hidden; only known optional columns survive.
check(
  'columns-sanitize-hidden',
  eq(sanitizeColumnState({ hidden: ['name', 'fileCount', 'fileCount', 'bogus', 'sessionCount', null, 42] }).hidden, [
    'fileCount',
    'sessionCount',
  ]),
)

check('columns-load-no-storage', eq(loadColumnState(null), defaultColumns) && eq(loadColumnState({}), defaultColumns))
check('columns-load-empty-value', eq(loadColumnState(memoryStorage({ [WORKSPACE_COLUMNS_KEY]: '' })), defaultColumns))
check(
  'columns-load-invalid-json',
  ['{not json', 'null', '[]', '42', '"text"', 'true', '  '].every((raw) =>
    eq(loadColumnState(memoryStorage({ [WORKSPACE_COLUMNS_KEY]: raw })), defaultColumns),
  ),
)
check(
  'columns-load-read-denied',
  eq(
    loadColumnState({
      getItem: () => {
        throw new Error('denied')
      },
    }),
    defaultColumns,
  ),
)
check('columns-load-non-string-value', eq(loadColumnState({ getItem: () => 123 }), defaultColumns))

{
  const partial = loadColumnState(
    memoryStorage({ [WORKSPACE_COLUMNS_KEY]: JSON.stringify({ widths: { name: 200 }, hidden: ['fileCount'] }) }),
  )
  check('columns-load-partial-keeps-default-order', eq(partial.order, WORKSPACE_COLUMN_KEYS))
  check('columns-load-partial-applies-fields', partial.widths.name === 200 && eq(partial.hidden, ['fileCount']))
}

{
  const store = memoryStorage()
  const wrote = saveColumnState(store, {
    order: ['timeSpanMs', 'name'],
    widths: { name: 200, fileCount: 1 },
    hidden: ['fileCount'],
  })
  const stored = JSON.parse(store.getItem(WORKSPACE_COLUMNS_KEY))
  check('columns-save-returns-true-and-writes-key', wrote === true && store.values.has(WORKSPACE_COLUMNS_KEY))
  check(
    'columns-save-sanitizes-before-writing',
    stored.order[0] === 'timeSpanMs' &&
      stored.order[1] === 'name' &&
      stored.widths.name === 200 &&
      stored.widths.fileCount === 48 &&
      eq(stored.hidden, ['fileCount']),
    stored,
  )
  check('columns-save-roundtrip', eq(loadColumnState(store), stored))
}
check(
  'columns-save-failures',
  saveColumnState(memoryStorage({}, { throwSet: true }), defaultColumns) === false &&
    saveColumnState(null, defaultColumns) === false &&
    saveColumnState({}, defaultColumns) === false,
)

check(
  'columns-visible-default-all',
  eq(visibleColumnKeys(defaultColumns, 320), WORKSPACE_COLUMN_KEYS.slice()) &&
    visibleColumnKeys(defaultColumns, 0).length === 9,
)
check(
  'columns-visible-honours-hidden-only',
  eq(
    visibleColumnKeys(sanitizeColumnState({ hidden: ['fileCount', 'name'] })),
    WORKSPACE_COLUMN_KEYS.filter((key) => key !== 'fileCount'),
  ),
)
check('columns-is-visible-default', isColumnVisible(defaultColumns, 'name') === true)
check(
  'columns-is-visible-hidden-critical-unknown',
  isColumnVisible(sanitizeColumnState({ hidden: ['fileCount'] }), 'fileCount') === false &&
    isColumnVisible({ hidden: ['name'] }, 'name') === true &&
    isColumnVisible(defaultColumns, 'status') === false &&
    isColumnVisible(null, 'name') === true,
)

check(
  'columns-template-default-tracks',
  columnTemplate(defaultColumns) === WORKSPACE_COLUMN_DEFS.map((column) => column.width + 'px').join(' '),
  columnTemplate(defaultColumns),
)
check(
  'columns-template-skips-unknown-and-empty',
  columnTemplate(defaultColumns, ['name', 'bogus', 'totalTokens']) === '168px 78px' &&
    columnTemplate(defaultColumns, []) === '',
)
check(
  'columns-template-uses-resized-width',
  columnTemplate(resizeColumn(defaultColumns, 'name', 200), ['name']) === '200px',
)
const defaultMinWidth = 16 + WORKSPACE_COLUMN_DEFS.reduce((total, column) => total + column.width, 0)
check('columns-min-width-default', columnMinWidth(defaultColumns) === defaultMinWidth, columnMinWidth(defaultColumns))
check(
  'columns-min-width-explicit-and-hidden',
  columnMinWidth(defaultColumns, ['name', 'bogus', 'totalTokens']) === 16 + 168 + 78 &&
    columnMinWidth(sanitizeColumnState({ hidden: ['fileCount'] })) === defaultMinWidth - 58 &&
    columnMinWidth(defaultColumns, []) === 16,
)

check(
  'columns-resize-sets-and-immutable',
  resizeColumn(defaultColumns, 'totalTokens', 120).widths.totalTokens === 120 &&
    defaultColumns.widths.totalTokens === 78,
)
check(
  'columns-resize-min-boundary',
  resizeColumn(defaultColumns, 'totalTokens', 59).widths.totalTokens === 60 &&
    resizeColumn(defaultColumns, 'totalTokens', 60).widths.totalTokens === 60,
)
check(
  'columns-resize-max-boundary',
  resizeColumn(defaultColumns, 'totalTokens', 420).widths.totalTokens === 420 &&
    resizeColumn(defaultColumns, 'totalTokens', 421).widths.totalTokens === 420,
)
check(
  'columns-resize-name-fixed-minimum',
  resizeColumn(defaultColumns, 'name', 1).widths.name === 110 &&
    resizeColumn(defaultColumns, 'name', 500).widths.name === COLUMN_MAX_WIDTH,
)
check(
  'columns-resize-rounds-numeric-string',
  resizeColumn(defaultColumns, 'updatedAt', '88.6').widths.updatedAt === 89 &&
    resizeColumn(defaultColumns, 'totalTokens', NaN).widths.totalTokens === 78,
)
check('columns-resize-unknown-key-noop', eq(resizeColumn(defaultColumns, 'status', 100), defaultColumns))

check(
  'columns-move-before-and-after',
  moveColumn(defaultColumns, 'timeSpanMs', 'name', 'before').order[0] === 'timeSpanMs' &&
    moveColumn(defaultColumns, 'timeSpanMs', 'name', 'before').order[1] === 'name' &&
    moveColumn(defaultColumns, 'name', 'timeSpanMs', 'after').order[8] === 'name',
)
check(
  'columns-move-noop-and-immutable',
  eq(moveColumn(defaultColumns, 'name', 'name', 'before'), defaultColumns) &&
    eq(moveColumn(defaultColumns, 'bogus', 'name', 'before'), defaultColumns) &&
    eq(moveColumn(defaultColumns, 'name', 'bogus', 'before'), defaultColumns) &&
    defaultColumns.order[0] === 'name',
)
check(
  'columns-move-unknown-position-defaults-before',
  moveColumn(defaultColumns, 'timeSpanMs', 'name', 'sideways').order[0] === 'timeSpanMs',
)
check(
  'columns-move-keeps-width-and-hidden',
  (() => {
    const state = resizeColumn(toggleColumn(defaultColumns, 'fileCount'), 'fileCount', 100)
    const moved = moveColumn(state, 'fileCount', 'name', 'before')
    return moved.widths.fileCount === 100 && moved.hidden.includes('fileCount')
  })(),
)

const hiddenFileCount = toggleColumn(defaultColumns, 'fileCount')
check(
  'columns-toggle-hide-show',
  hiddenFileCount.hidden.includes('fileCount') &&
    !isColumnVisible(hiddenFileCount, 'fileCount') &&
    !toggleColumn(hiddenFileCount, 'fileCount').hidden.includes('fileCount') &&
    defaultColumns.hidden.length === 0,
)
check(
  'columns-toggle-protected-and-unknown',
  eq(toggleColumn(defaultColumns, 'name'), defaultColumns) && eq(toggleColumn(defaultColumns, 'bogus'), defaultColumns),
)
check(
  'columns-toggle-cleans-duplicate-hidden',
  eq(toggleColumn({ hidden: ['fileCount', 'fileCount'] }, 'sessionCount').hidden, ['fileCount', 'sessionCount']),
)

/* ------------------------------------------------------------------ */
/* format: null/zero separation and rounding boundaries                */
/* ------------------------------------------------------------------ */

const FORMAT_NOW = Date.UTC(2026, 0, 15, 12, 0, 0)

check('format-empty-metric', EMPTY_METRIC === '—')
check(
  'format-count-zero-and-rounding',
  formatMetricCount(0) === '0' &&
    formatMetricCount(-0) === '0' &&
    formatMetricCount(2.49) === '2' &&
    formatMetricCount(2.5) === '3',
)
check('format-count-grouping', formatMetricCount(1234567) === '1,234,567')
check(
  'format-count-non-numbers',
  [NaN, Infinity, -Infinity, '3', null, undefined, {}].every((value) => formatMetricCount(value) === EMPTY_METRIC),
)
check(
  'format-tokens',
  formatMetricTokens(0) === '0' &&
    formatMetricTokens(-0) === '0' &&
    formatMetricTokens(9876543) === '9,876,543' &&
    formatMetricTokens(null) === EMPTY_METRIC,
)
check(
  'format-duration-zero-and-ms',
  formatDurationMs(0) === '0ms' &&
    formatDurationMs(999) === '999ms' &&
    formatDurationMs(-1) === EMPTY_METRIC &&
    formatDurationMs(Infinity) === EMPTY_METRIC,
)
check(
  'format-duration-seconds',
  formatDurationMs(1000) === '1.0s' && formatDurationMs(1500) === '1.5s' && formatDurationMs(10000) === '10s',
)
check(
  'format-duration-minutes-hours',
  formatDurationMs(60000) === '1m' &&
    formatDurationMs(65000) === '1m 05s' &&
    formatDurationMs(3600000) === '1h' &&
    formatDurationMs(3660000) === '1h 1m',
)
// Rounding picks the display unit from the rounded value, so a sub-unit
// overshoot carries into the next unit instead of printing an impossible
// in-unit value ("10.0s", "60s", "59m 60s").
check(
  'format-duration-rollover',
  formatDurationMs(9999) === '10s' &&
    formatDurationMs(999.6) === '1.0s' &&
    formatDurationMs(59999) === '1m' &&
    formatDurationMs(59500) === '1m' &&
    formatDurationMs(3599999) === '1h' &&
    formatDurationMs(3599500) === '1h',
)
check(
  'format-metric-by-key',
  formatMetricByKey('fileCount', 3) === '3' &&
    formatMetricByKey('totalTokens', 0) === '0' &&
    formatMetricByKey('timeSpanMs', 90000) === '1m 30s' &&
    formatMetricByKey('updatedAt', FORMAT_NOW) === EMPTY_METRIC &&
    formatMetricByKey('bogus', 1) === EMPTY_METRIC,
)
check('format-time-span-uses-duration', formatTimeSpanMs(1500) === '1.5s' && formatTimeSpanMs(null) === EMPTY_METRIC)
check(
  'format-relative-boundaries',
  formatRelativeTime(FORMAT_NOW - 59999, FORMAT_NOW) === '刚刚' &&
    formatRelativeTime(FORMAT_NOW - 60000, FORMAT_NOW) === '1 分钟前' &&
    formatRelativeTime(FORMAT_NOW - 3600000, FORMAT_NOW) === '1 小时前' &&
    formatRelativeTime(FORMAT_NOW - 86400000, FORMAT_NOW) === '1 天前',
)
check(
  'format-relative-date-and-future',
  /^\d{4}-\d{2}-\d{2}$/.test(formatRelativeTime(FORMAT_NOW - 31 * 86400000, FORMAT_NOW)) &&
    formatRelativeTime(FORMAT_NOW + 5000, FORMAT_NOW) === '刚刚',
)
check(
  'format-relative-invalid',
  [0, -1, NaN, Infinity, null].every((value) => formatRelativeTime(value, FORMAT_NOW) === EMPTY_METRIC),
)
check(
  'format-full-time-local',
  formatFullTime(new Date(2026, 0, 2, 3, 4, 5).getTime()) === '2026-01-02 03:04' &&
    [0, -1, NaN].every((value) => formatFullTime(value) === EMPTY_METRIC),
)
check(
  'format-status-labels',
  statusLabel('pending') === '需处理' &&
    statusLabel('busy') === '运行中' &&
    statusLabel('unread') === '有新回复' &&
    statusLabel('none') === '空闲' &&
    statusLabel(null) === '空闲',
)
check(
  'format-count-label',
  formatCountLabel(3) === '3 个工作区' &&
    formatCountLabel(-2) === '0 个工作区' &&
    formatCountLabel(2.6) === '3 个工作区' &&
    formatCountLabel(NaN) === '0 个工作区' &&
    formatCountLabel(2, '个会话') === '2 个会话' &&
    formatCountLabel(1, '') === '1 个工作区',
)

/* ------------------------------------------------------------------ */
/* model: join, sort, filter, display name                             */
/* ------------------------------------------------------------------ */

const registry = [
  { id: 'w1', path: 'D:\\a', title: 'Alpha' },
  { id: 'w1', path: 'D:\\duplicate', title: 'Duplicate' },
  { id: 7, path: 'D:\\seven', title: 'Seven' },
  { id: 'w2', path: 'D:\\b', title: '' },
]
const metrics = [
  { id: 'w1', path: 'D:\\a', title: 'Alpha', totalTokens: 0 },
  { id: 'w1', path: 'D:\\a2', title: 'Alpha2', totalTokens: 7 },
  { id: 7, path: 'D:\\seven', title: 'Seven' },
]
const cards = [
  { id: 'w1', latestSessionTitle: 'card-w1' },
  { id: '7', latestSessionTitle: 'card-7' },
]
const joined = joinWorkspaces(registry, metrics, cards)
check(
  'join-rows',
  joined.length === 3 &&
    eq(
      joined.map((row) => row.id),
      ['w1', '7', 'w2'],
    ),
)
check('join-registry-duplicate-first-wins', joined[0].path === 'D:\\a', joined[0])
check('join-metric-duplicate-last-wins', joined[0].metric.title === 'Alpha2', joined[0].metric)
check(
  'join-numeric-id-and-card',
  joined[1].id === '7' && joined[1].metric.id === 7 && joined[1].card.latestSessionTitle === 'card-7',
  joined[1],
)
check('join-missing-metric-null', joined[2].metric === null && joined[2].card === null)
check(
  'join-empty-registry-uses-metrics',
  eq(
    joinWorkspaces([], metrics, cards).map((row) => row.id),
    ['w1', '7'],
  ) && joinWorkspaces([], metrics, cards)[0].card.id === 'w1',
)
check(
  'join-invalid-inputs',
  eq(joinWorkspaces(null, null, null), []) &&
    eq(joinWorkspaces([{ id: '' }], [], null), []) &&
    joinWorkspaces([{ id: 'only' }], 'metrics', null)[0].metric === null,
)
check(
  'join-card-object-map',
  joinWorkspaces([{ id: 'w1', path: '', title: '' }], [], { w1: { id: 'w1', filesReady: true } })[0].card.filesReady ===
    true,
)
check(
  'workspace-name-chain',
  workspaceName({ id: 'x', title: 'Title' }) === 'Title' &&
    workspaceName({ id: 'x', title: '', metric: { title: 'Metric title' } }) === 'Metric title' &&
    workspaceName({ id: 'x', path: 'D:\\work\\alpha', title: '' }) === 'alpha' &&
    workspaceName({ id: 'id-only', title: '' }) === 'id-only' &&
    workspaceName(null) === '',
)
check(
  'workspace-name-trailing-separators',
  workspaceName({ id: 'x', path: 'D:\\work\\alpha\\', title: '' }) === 'alpha' &&
    workspaceName({ id: 'x', path: '/work/alpha/', title: '' }) === 'alpha' &&
    workspaceName({ id: 'x', path: 'D:\\work\\alpha//', title: '' }) === 'alpha' &&
    workspaceName({ id: 'x', path: 'D:\\', title: '' }) === 'D:\\' &&
    workspaceName({ id: 'x', path: '/', title: '' }) === '/',
)

const sortable = [
  { id: 'a', title: 'A', metric: { totalTokens: 5, updatedAt: 5 } },
  { id: 'b', title: 'B', metric: { totalTokens: null, updatedAt: null } },
  { id: 'c', title: 'C', metric: { totalTokens: 0, updatedAt: 1 } },
  { id: 'd', title: 'D' },
]
check(
  'sort-nulls-last-both-directions',
  eq(
    sortRows(sortable, 'totalTokens', 'desc').map((row) => row.id),
    ['a', 'c', 'b', 'd'],
  ) &&
    eq(
      sortRows(sortable, 'totalTokens', 'asc').map((row) => row.id),
      ['c', 'a', 'b', 'd'],
    ),
)
check(
  'sort-unknown-key-and-direction',
  eq(
    sortRows(sortable, 'bogus', 'desc').map((row) => row.id),
    ['a', 'c', 'b', 'd'],
  ) &&
    eq(
      sortRows(sortable, 'totalTokens', 'sideways').map((row) => row.id),
      ['a', 'c', 'b', 'd'],
    ),
)
check(
  'sort-does-not-mutate',
  eq(
    sortable.map((row) => row.id),
    ['a', 'b', 'c', 'd'],
  ),
)
check(
  'sort-ties-by-id',
  eq(
    sortRows(
      [
        { id: 'z', title: 'Same', metric: { turnCount: 2 } },
        { id: 'a', title: 'Same', metric: { turnCount: 2 } },
      ],
      'turnCount',
      'desc',
    ).map((row) => row.id),
    ['a', 'z'],
  ),
)
check(
  'sort-non-numeric-metric-values-are-missing',
  eq(
    sortRows(
      [
        { id: 's', title: 'S', metric: { turnCount: '5' } },
        { id: 'n', title: 'N', metric: { turnCount: 1 } },
      ],
      'turnCount',
      'desc',
    ).map((row) => row.id),
    ['n', 's'],
  ),
)
check(
  'compare-null-last-and-zero-is-value',
  compareRows(sortable[1], sortable[0], 'totalTokens', 'desc') === 1 &&
    compareRows(sortable[0], sortable[1], 'totalTokens', 'desc') === -1 &&
    compareRows(sortable[2], sortable[1], 'totalTokens', 'asc') === -1 &&
    compareRows(sortable[1], sortable[3], 'totalTokens', 'asc') < 0,
)
check('sort-empty', eq(sortRows(null, 'updatedAt', 'desc'), []) && eq(sortRows([], 'name', 'asc'), []))
check(
  'sort-metadata',
  WORKSPACE_SORT_KEYS.length === 9 &&
    WORKSPACE_SORT_KEYS.includes('name') &&
    !WORKSPACE_SORT_KEYS.includes('status') &&
    defaultSortDir('name') === 'asc' &&
    defaultSortDir('totalTokens') === 'desc' &&
    defaultSortDir('bogus') === 'desc',
)

const runningRow = { id: 'r', title: 'Running', path: 'D:\\run', metric: { status: { busy: true, pending: false } } }
const pendingRow = { id: 'p', title: 'Pending', path: 'D:\\pend', metric: { status: { busy: false, pending: true } } }
const idleRow = { id: 'i', title: 'Idle', path: 'D:\\idle', metric: null }
check(
  'filter-status',
  matchesFilter(runningRow, 'running') === true &&
    matchesFilter(pendingRow, 'pending') === true &&
    matchesFilter(runningRow, 'pending') === false &&
    matchesFilter(pendingRow, 'running') === false,
)
check(
  'filter-status-strict-and-missing',
  matchesFilter({ id: 'x', metric: { status: { busy: 1, pending: 'true' } } }, 'running') === false &&
    matchesFilter({ id: 'x' }, 'running') === false &&
    matchesFilter({ id: 'x', metric: { status: null } }, 'pending') === false,
)
check(
  'filter-all-and-empty',
  matchesFilter(runningRow, 'all') === true &&
    matchesFilter(runningRow, '') === true &&
    matchesFilter(null, 'all') === true,
)
check(
  'query-trims-case-and-fields',
  matchesQuery({ id: 'id-42', title: 'Alpha', path: 'D:\\Work\\Beta' }, '  beta  ') === true &&
    matchesQuery({ id: 'id-42', title: 'Alpha', path: '' }, 'ID-42') === true &&
    matchesQuery({ id: 'id-42', title: 'Alpha', path: '' }, 'alpha') === true &&
    matchesQuery({ id: 'id-42', title: 'Alpha', path: '' }, 'missing') === false,
)
check(
  'query-null-row',
  matchesQuery(null, 'x') === false && matchesQuery(null, '') === true && matchesQuery(null, '  ') === true,
)
check(
  'filter-rows-combines-and-keeps-order',
  eq(
    filterRows([runningRow, pendingRow, idleRow], 'all', '').map((row) => row.id),
    ['r', 'p', 'i'],
  ) &&
    eq(
      filterRows([runningRow, pendingRow, idleRow], 'pending', '').map((row) => row.id),
      ['p'],
    ) &&
    eq(filterRows([runningRow, pendingRow], 'running', 'pend'), []) &&
    eq(filterRows(null, 'all', ''), []),
)

/* ------------------------------------------------------------------ */
/* model: metric cell text (pending / missing / zero)                  */
/* ------------------------------------------------------------------ */

const pendingFlags = {
  fileCount: 'files',
  sessionCount: 'sessions',
  turnCount: 'turns',
  subagentCount: 'subagents',
  totalTokens: 'tokens',
  modelDurationMs: 'duration',
  timeSpanMs: 'timeSpan',
}
check(
  'metric-cell-pending-flag-map',
  Object.entries(pendingFlags).every(
    ([key, flag]) => metricCellText({ metric: { pending: { [flag]: true } } }, key) === '…',
  ),
)
check(
  'metric-cell-pending-requires-exact-true',
  metricCellText({ metric: { fileCount: 4, pending: { files: 1 } } }, 'fileCount') === '4' &&
    metricCellText({ metric: { fileCount: 4, pending: { files: 'true' } } }, 'fileCount') === '4' &&
    metricCellText({ metric: { fileCount: 4, pending: { files: false } } }, 'fileCount') === '4',
)
check(
  'metric-cell-pending-wins-over-zero',
  metricCellText({ metric: { turnCount: 0, pending: { turns: true } } }, 'turnCount') === '…' &&
    metricCellText({ metric: { totalTokens: 0 } }, 'totalTokens') === '0' &&
    metricCellText({ metric: { fileCount: 0 } }, 'fileCount') === '0',
)
check(
  'metric-cell-pending-other-column',
  metricCellText({ metric: { fileCount: 3, pending: { turns: true } } }, 'fileCount') === '3',
)
check(
  'metric-cell-missing',
  metricCellText({ metric: {} }, 'fileCount') === EMPTY_METRIC &&
    metricCellText({ id: 'w' }, 'fileCount') === EMPTY_METRIC &&
    metricCellText(null, 'fileCount') === EMPTY_METRIC &&
    metricCellText({ metric: { fileCount: null } }, 'fileCount') === EMPTY_METRIC,
)
check(
  'metric-cell-non-finite-values',
  ['3', false, NaN, Infinity].every(
    (value) => metricCellText({ metric: { fileCount: value } }, 'fileCount') === EMPTY_METRIC,
  ),
)
check(
  'metric-cell-view-owned-and-unknown',
  metricCellText({ metric: { updatedAt: 123, pending: { updatedAt: true } } }, 'updatedAt') === EMPTY_METRIC &&
    metricCellText({ metric: { bogus: 3 } }, 'bogus') === EMPTY_METRIC,
)
check('metric-cell-session-carrier', metricCellText({ metric: { turnCount: 2 } }, 'turnCount') === '2')

/* ------------------------------------------------------------------ */
/* model: List flattening, grouping and expansion pruning              */
/* ------------------------------------------------------------------ */

const SESSION_ROWS = {
  w1: {
    status: 'ready',
    sessions: [
      { id: 'p', title: 'Parent' },
      { id: 'c', title: 'Child', parentSessionId: 'p' },
      { id: 'g', title: 'Grandchild', parentSessionId: 'c' },
    ],
  },
  w2: { status: 'loading', sessions: [] },
  w3: { status: 'error', sessions: [], error: 'boom' },
  w4: { status: 'ready', sessions: [] },
}
const listRows = [{ id: 'w1' }, { id: 'w2' }, { id: 'w3' }, { id: 'w4' }]
check(
  'flatten-collapsed-workspaces',
  (() => {
    const items = flattenListItems(listRows, new Set(), SESSION_ROWS)
    return (
      items.length === 4 &&
      items.every((item) => item.kind === 'workspace' && item.height === 30 && item.expanded === false)
    )
  })(),
)
check(
  'flatten-expanded-notices',
  (() => {
    const items = flattenListItems(listRows, ['w1', 'w2', 'w3', 'w4'], SESSION_ROWS, {
      workspaceHeight: 40,
      sessionHeight: 20,
    })
    return (
      eq(
        items.map((item) => item.kind),
        [
          'workspace',
          'session',
          'workspace',
          'session-loading',
          'workspace',
          'session-error',
          'workspace',
          'session-empty',
        ],
      ) &&
      eq(
        items.map((item) => item.height),
        [40, 20, 40, 20, 40, 20, 40, 20],
      ) &&
      items[1].key === 'session:p' &&
      items[1].selectionKey === 'session:p' &&
      items[3].text === '正在加载会话…' &&
      items[5].text === '会话统计加载失败：boom' &&
      items[7].text === '没有会话'
    )
  })(),
)
check(
  'flatten-subagent-folding-and-expansion',
  (() => {
    const folded = flattenListItems(listRows, ['w1'], SESSION_ROWS)
    const expanded = flattenListItems(listRows, new Set(['w1']), SESSION_ROWS, {
      expandedSessionIds: ['p'],
    })
    const child = expanded.find((item) => item.kind === 'session' && item.session.id === 'c')
    const grandchild = expanded.find((item) => item.kind === 'session' && item.session.id === 'g')
    const parent = expanded.find((item) => item.kind === 'session' && item.session.id === 'p')
    return (
      folded
        .filter((item) => item.kind === 'session')
        .map((item) => item.session.id)
        .join(',') === 'p' &&
      parent.expandable === true &&
      parent.expanded === true &&
      Boolean(child) &&
      child.depth === 1 &&
      child.subagent === true &&
      child.selectable === false &&
      child.selectionKey === null &&
      Boolean(grandchild) &&
      grandchild.depth === 2 &&
      grandchild.subagent === true
    )
  })(),
)
check(
  'flatten-missing-entry-and-error-default',
  (() => {
    const items = flattenListItems(listRows, ['w1', 'w3'], { w3: { status: 'error', sessions: [] } })
    return (
      items[1].kind === 'session-loading' &&
      items[1].text === '正在加载会话…' &&
      items[4].kind === 'session-error' &&
      items[4].text === '会话统计加载失败：未知错误'
    )
  })(),
)
check(
  'flatten-skips-invalid-rows-and-defaults-heights',
  (() => {
    const items = flattenListItems([{ id: undefined }, { id: null }, { id: 0 }], new Set(), null)
    return items.length === 1 && items[0].key === 'ws:0' && items[0].height === 30
  })(),
)
check(
  'group-session-rows-depth-subagent',
  (() => {
    const grouped = groupSessionRows(SESSION_ROWS.w1.sessions)
    return (
      eq(
        grouped.map((item) => item.session.id + ':' + item.depth),
        ['p:0', 'c:1', 'g:2'],
      ) &&
      grouped[0].hasChildren === true &&
      grouped[1].subagent === true &&
      grouped[2].subagent === true
    )
  })(),
)
check(
  'group-session-rows-orphan-self-and-cycle',
  (() => {
    const orphan = groupSessionRows([{ id: 'x', parentSessionId: 'missing' }])
    const selfParent = groupSessionRows([{ id: 's', parentSessionId: 's' }])
    const cycle = groupSessionRows([
      { id: 'a', parentSessionId: 'b' },
      { id: 'b', parentSessionId: 'a' },
    ])
    return (
      orphan.length === 1 &&
      orphan[0].depth === 0 &&
      selfParent.length === 1 &&
      selfParent[0].depth === 0 &&
      cycle.length === 2 &&
      eq(cycle.map((item) => item.session.id).sort(), ['a', 'b'])
    )
  })(),
)
check(
  'subagent-boundary',
  isSubagentSession({ id: 's', parentSessionId: 'p' }) === true &&
    isSubagentSession({ id: 's', parentSessionId: 'p', origin: 'subagent' }) === true &&
    isSubagentSession({ id: 's', parentSessionId: 'p', workspaceMember: true }) === false &&
    isSubagentSession({ id: 's', origin: 'subagent', workspaceMember: true }) === true &&
    isSubagentSession(null) === false &&
    isSelectableSession({ id: 's' }) === true &&
    isSelectableSession({ id: 's', parentSessionId: 'p' }) === false &&
    isSelectableSession({}) === false,
)
check(
  'prune-workspace-expansion',
  (() => {
    const unchanged = new Set(['w1'])
    const changed = pruneWorkspaceExpansion(new Set(['w1', 'gone']), [{ id: 'w1' }])
    const fromArray = pruneWorkspaceExpansion(['w1', 'gone'], [{ id: 'w1' }])
    return (
      pruneWorkspaceExpansion(unchanged, [{ id: 'w1' }]) === unchanged &&
      changed instanceof Set &&
      changed.size === 1 &&
      fromArray instanceof Set &&
      fromArray.size === 1
    )
  })(),
)
check(
  'prune-session-expansion',
  (() => {
    const unchanged = new Set(['p'])
    const changed = pruneSessionExpansion(new Set(['p', 'c', 'gone']), SESSION_ROWS)
    const noReady = pruneSessionExpansion(new Set(['p']), {
      w1: { status: 'loading', sessions: SESSION_ROWS.w1.sessions },
    })
    return (
      pruneSessionExpansion(unchanged, SESSION_ROWS) === unchanged &&
      eq(Array.from(changed), ['p']) &&
      noReady.size === 0
    )
  })(),
)
check(
  'prune-selection-keys',
  (() => {
    const noReady = [sessionSelectionKey('p')]
    const filteredRows = [{ id: 'w2' }]
    const duplicateRows = [{ id: 'w1' }]
    return (
      pruneSelectionKeys(noReady, [{ id: 'w1' }], {}) === noReady &&
      eq(
        pruneSelectionKeys(
          [sessionSelectionKey('p'), sessionSelectionKey('c'), sessionSelectionKey('gone')],
          [{ id: 'w1' }],
          SESSION_ROWS,
        ),
        [sessionSelectionKey('p')],
      ) &&
      eq(pruneSelectionKeys([sessionSelectionKey('p')], filteredRows, SESSION_ROWS), []) &&
      eq(
        pruneSelectionKeys(
          ['w1', 'w1', sessionSelectionKey('p'), sessionSelectionKey('p')],
          duplicateRows,
          SESSION_ROWS,
        ),
        ['w1', sessionSelectionKey('p')],
      )
    )
  })(),
)
check(
  'selection-keys-parse-split',
  eq(parseSelectionKey('session:s1'), { kind: 'session', id: 's1', key: 'session:s1' }) &&
    eq(parseSelectionKey('session:'), { kind: '', id: '', key: 'session:' }) &&
    eq(parseSelectionKey('w1'), { kind: 'workspace', id: 'w1', key: 'w1' }) &&
    eq(parseSelectionKey(null), { kind: '', id: '', key: '' }) &&
    eq(
      splitSelectionKeys([
        'w1',
        sessionSelectionKey('p'),
        'w1',
        sessionSelectionKey('p'),
        sessionSelectionKey('c'),
        '',
        null,
      ]),
      {
        workspaceIds: ['w1'],
        sessionIds: ['p', 'c'],
      },
    ),
)
check(
  'ordered-selection-keys',
  eq(
    orderedSelectionKeys('list', listRows, [
      { kind: 'workspace', id: 'w1' },
      { kind: 'session', selectable: true, selectionKey: sessionSelectionKey('p') },
      { kind: 'session', selectable: false, selectionKey: null },
      { kind: 'session', selectable: true, selectionKey: sessionSelectionKey('g') },
    ]),
    ['w1', sessionSelectionKey('p'), sessionSelectionKey('g')],
  ) &&
    eq(orderedSelectionKeys('grid', listRows, []), ['w1', 'w2', 'w3', 'w4']) &&
    eq(orderedSelectionKeys('list', [{ id: null }, { id: 'x' }], []), []),
)

/* ------------------------------------------------------------------ */
/* model: selection and marquee helpers                                */
/* ------------------------------------------------------------------ */

check(
  'select-only-stringifies-and-empty',
  eq(selectOnly(0), { ids: ['0'], anchor: '0' }) &&
    eq(selectOnly(null), { ids: [], anchor: null }) &&
    eq(selectOnly(''), { ids: [], anchor: null }),
)
check(
  'toggle-selection',
  eq(toggleSelection([], null, 42), { ids: ['42'], anchor: '42' }) &&
    eq(toggleSelection(['a'], 'a', 'b'), { ids: ['a', 'b'], anchor: 'b' }) &&
    eq(toggleSelection(['a', 'b'], 'a', 'a'), { ids: ['b'], anchor: 'b' }) &&
    eq(toggleSelection(['a'], 'a', 'a'), { ids: [], anchor: null }) &&
    eq(toggleSelection([], null, ''), { ids: [], anchor: null }),
)
check(
  'range-selection',
  eq(rangeSelection(['b'], 'b', 'd', ['a', 'b', 'c', 'd']), { ids: ['b', 'c', 'd'], anchor: 'b' }) &&
    eq(rangeSelection(['d'], 'd', 'b', ['a', 'b', 'c', 'd']), { ids: ['b', 'c', 'd'], anchor: 'd' }) &&
    eq(rangeSelection([], null, 'c', []), { ids: ['c'], anchor: 'c' }) &&
    eq(rangeSelection([], 'a', 'x', ['a', 'b']), { ids: ['x'], anchor: 'x' }),
)
check(
  'selection-after-click-modifiers',
  eq(selectionAfterClick({ ids: ['a'], anchor: 'a' }, 'b', {}, ['a', 'b']), { ids: ['b'], anchor: 'b' }) &&
    eq(selectionAfterClick({ ids: ['a'], anchor: 'a' }, 'b', { ctrlKey: true }, ['a', 'b']), {
      ids: ['a', 'b'],
      anchor: 'b',
    }) &&
    eq(selectionAfterClick({ ids: ['a'], anchor: 'a' }, 'b', { metaKey: true }, ['a', 'b']), {
      ids: ['a', 'b'],
      anchor: 'b',
    }) &&
    eq(selectionAfterClick({ ids: ['a'], anchor: 'a' }, 'c', { shiftKey: true }, ['a', 'b', 'c']), {
      ids: ['a', 'b', 'c'],
      anchor: 'a',
    }) &&
    eq(selectionAfterClick({ ids: [], anchor: null }, 'b', { shiftKey: true }, ['a', 'b']), {
      ids: ['b'],
      anchor: 'b',
    }) &&
    eq(selectionAfterClick({ ids: ['a'], anchor: 'a' }, 'b', { altKey: true }, ['a', 'b']), {
      ids: ['b'],
      anchor: 'b',
    }),
)
const marqueeRects = [
  { id: 'a', left: 0, top: 0, right: 20, bottom: 20 },
  { id: 'b', left: 30, top: 0, right: 50, bottom: 20 },
  { id: 'c', left: 0, top: 30, right: 20, bottom: 50 },
]
check(
  'selection-from-box-hits',
  eq(selectionFromBox(marqueeRects, { left: 10, top: 10, right: 40, bottom: 40 }), ['a', 'b', 'c']) &&
    eq(selectionFromBox(marqueeRects, { left: 5, top: 5, right: 15, bottom: 15 }), ['a']) &&
    eq(selectionFromBox(marqueeRects, { left: 20, top: 0, right: 30, bottom: 20 }), []) &&
    eq(selectionFromBox(marqueeRects, null), []) &&
    eq(selectionFromBox(marqueeRects, { left: 0, top: 0, right: NaN, bottom: 20 }), []) &&
    eq(selectionFromBox([{ left: 0, top: 0, right: 20, bottom: 20 }], { left: 0, top: 0, right: 20, bottom: 20 }), []),
)
check(
  'content-point',
  eq(contentPoint(130, 90, { left: 100, top: 50 }, 20, 30), { x: 50, y: 70 }) &&
    eq(contentPoint(10, 20), { x: 10, y: 20 }) &&
    eq(contentPoint(NaN, NaN, null, null, null), { x: 0, y: 0 }),
)
check(
  'marquee-clip-reverse-and-inset',
  (() => {
    const reverse = clipMarqueeBox(
      { x: 100, y: 100 },
      { x: 50, y: 40 },
      { left: 0, top: 0, right: 200, bottom: 200 },
      0,
    )
    const inset = clipMarqueeBox(
      { x: 60, y: 60 },
      { x: 100, y: 100 },
      { left: 50, top: 50, right: 250, bottom: 150 },
      20,
    )
    return (
      eq(reverse, {
        left: 50,
        top: 40,
        width: 50,
        height: 60,
        visible: true,
        borderLeft: 1,
        borderRight: 1,
        borderTop: 1,
        borderBottom: 1,
      }) &&
      inset.left === 60 &&
      inset.top === 70 &&
      inset.width === 40 &&
      inset.height === 30 &&
      inset.visible === true &&
      inset.borderTop === 0 &&
      inset.borderLeft === 1
    )
  })(),
)
check(
  'marquee-clip-outside-and-fallback-bounds',
  (() => {
    const outside = clipMarqueeBox(
      { x: 260, y: 160 },
      { x: 280, y: 180 },
      { left: 50, top: 50, right: 250, bottom: 150 },
      0,
    )
    const fallback = clipMarqueeBox({ x: 10, y: 10 }, { x: 50, y: 50 }, { left: 0, top: 0, width: 100, height: 100 }, 0)
    const aboveLeft = clipMarqueeBox(
      { x: -10, y: -10 },
      { x: -5, y: -5 },
      { left: 0, top: 0, right: 100, bottom: 100 },
      0,
    )
    return (
      outside.visible === false &&
      outside.width === 0 &&
      outside.height === 0 &&
      outside.borderRight === 0 &&
      outside.borderBottom === 0 &&
      fallback.width === 40 &&
      fallback.height === 40 &&
      fallback.visible === true &&
      aboveLeft.visible === false &&
      aboveLeft.borderLeft === 0 &&
      aboveLeft.borderTop === 0
    )
  })(),
)

/* ------------------------------------------------------------------ */
/* model: card content and card model                                 */
/* ------------------------------------------------------------------ */

const hostLiveRow = {
  id: 'w-live',
  metric: {
    activeSessionId: 'session-live',
    status: { busy: true },
    live: {
      sessionId: 'session-live',
      text: 'Host answer',
      process: [
        { kind: 'reasoning', label: 'Think' },
        { kind: 'tool', label: 'Run', detail: 'npm test', state: 'ok' },
        { kind: 'text', text: 'ignored' },
      ],
    },
  },
}
const localProcess = [{ kind: 'tool', label: 'Local tool', detail: 'local.md', state: 'running' }]
const cachedProcess = [{ kind: 'reasoning', label: 'Cached' }]
const withMetric = (row, metric) => Object.assign({}, row, { metric: Object.assign({}, row.metric, metric) })

check(
  'card-live-local-text-wins',
  (() => {
    const content = cardLiveContent(hostLiveRow, { localLive: { state: 'streaming', text: 'Local answer' } })
    return content.text === 'Local answer' && content.process.length === 0
  })(),
)
check(
  'card-live-local-process-wins',
  (() => {
    const content = cardLiveContent(hostLiveRow, { localLive: { state: 'polling', text: '', process: localProcess } })
    return content.text === '' && content.process === localProcess
  })(),
)
check(
  'card-live-local-text-with-cached-process',
  (() => {
    const content = cardLiveContent(hostLiveRow, {
      localLive: { state: 'streaming', text: 'Local answer' },
      cachedProcess,
    })
    return content.text === 'Local answer' && content.process === cachedProcess
  })(),
)
check(
  'card-live-host-fill-and-process-map',
  (() => {
    const content = cardLiveContent(hostLiveRow, {})
    return (
      content.text === 'Host answer' &&
      content.process.length === 2 &&
      content.process[0].kind === 'reasoning' &&
      content.process[0].label === 'Think' &&
      content.process[0].detail === '' &&
      content.process[0].state === 'running' &&
      content.process[1].kind === 'tool' &&
      content.process[1].detail === 'npm test' &&
      content.process[1].state === 'ok'
    )
  })(),
)
check(
  'card-live-host-only-process',
  (() => {
    const content = cardLiveContent(
      withMetric(hostLiveRow, { live: { sessionId: 'session-live', process: [{ kind: 'tool', label: 'Host tool' }] } }),
      {},
    )
    return content.text === '' && content.process.length === 1 && content.process[0].label === 'Host tool'
  })(),
)
check(
  'card-live-host-ignored-when-not-busy',
  (() => {
    const content = cardLiveContent(hostLiveRow, { busy: false })
    return content.text === '' && content.process.length === 0
  })(),
)
check(
  'card-live-busy-override-enables-host',
  (() => {
    const row = {
      id: 'idle',
      metric: {
        activeSessionId: 's',
        status: { busy: false },
        live: { sessionId: 's', text: 'Host override' },
      },
    }
    const content = cardLiveContent(row, { busy: true })
    return content.text === 'Host override' && content.process.length === 0
  })(),
)
check(
  'card-live-host-session-matching',
  (() => {
    const cardMatch = cardLiveContent(
      {
        id: 'card',
        metric: { status: { busy: true }, live: { sessionId: 's-card', text: 'by card' } },
        card: { activeSessionId: 's-card' },
      },
      {},
    )
    const latestMatch = cardLiveContent(
      {
        id: 'latest',
        metric: {
          status: { busy: true },
          latestSession: { id: 's-latest' },
          live: { sessionId: 's-latest', text: 'by latest' },
        },
      },
      {},
    )
    const numericMatch = cardLiveContent(
      {
        id: 'numeric',
        metric: { activeSessionId: '42', status: { busy: true }, live: { sessionId: 42, text: 'numeric' } },
      },
      {},
    )
    return cardMatch.text === 'by card' && latestMatch.text === 'by latest' && numericMatch.text === 'numeric'
  })(),
)
check(
  'card-live-host-session-rejections',
  (() => {
    const mismatch = cardLiveContent(withMetric(hostLiveRow, { activeSessionId: 'other' }), {})
    const noActive = cardLiveContent(
      { id: 'none', metric: { status: { busy: true }, live: { sessionId: 's', text: 'x' } } },
      {},
    )
    const noSessionId = cardLiveContent(
      withMetric(hostLiveRow, { live: { text: 'x', process: [{ kind: 'tool', label: 'T' }] } }),
      {},
    )
    return (
      mismatch.text === '' &&
      mismatch.process.length === 0 &&
      noActive.text === '' &&
      noActive.process.length === 0 &&
      noSessionId.text === '' &&
      noSessionId.process.length === 0
    )
  })(),
)
check(
  'card-live-fixture-text',
  (() => {
    const content = cardLiveContent(hostLiveRow, { fixtureText: 'Fixture answer' })
    const nonString = cardLiveContent(hostLiveRow, { fixtureText: 42 })
    return content.text === 'Fixture answer' && content.process.length === 0 && nonString.text === 'Host answer'
  })(),
)
check(
  'card-live-local-done-transfer',
  (() => {
    const row = { id: 'done', metric: { status: { busy: false }, latestAssistantText: null } }
    const kept = cardLiveContent(row, { localLive: { state: 'done', text: 'Finished answer' } })
    const committed = cardLiveContent(
      { id: 'done', metric: { status: { busy: false }, latestAssistantText: 'Committed answer' } },
      { localLive: { state: 'done', text: 'Finished answer' } },
    )
    // The committed metric is the same answer as the settled stream: the card
    // shows it instead of blanking until the next metrics revision.
    return (
      kept.text === 'Finished answer' &&
      kept.process.length === 0 &&
      committed.text === 'Committed answer' &&
      committed.process.length === 0
    )
  })(),
)
// Timestamp arbitration (first layer, no attempt id): a settled local turn with
// a committed answer keeps the card unless the Host row is newer.
{
  const hostAttempt = (updatedAt) => {
    const live = {
      sessionId: 'session-live',
      text: 'Host answer',
      process: [
        { kind: 'reasoning', label: 'Host think' },
        { kind: 'tool', label: 'Host tool', detail: 'npm test' },
      ],
    }
    if (updatedAt !== undefined) live.updatedAt = updatedAt
    return live
  }
  const hostRow = (live) => ({
    id: 'w-arb',
    metric: {
      activeSessionId: 'session-live',
      status: { busy: true },
      latestAssistantText: 'Committed answer',
      live,
    },
  })
  const localDone = (updatedAt) => {
    const live = { state: 'done', text: 'Finished answer' }
    if (updatedAt !== undefined) live.updatedAt = updatedAt
    return live
  }
  check(
    'card-live-arbitrate-stale-host',
    (() => {
      const content = cardLiveContent(hostRow(hostAttempt(100)), { localLive: localDone(200) })
      return (
        content.text === 'Committed answer' && content.process.length === 0 && !content.text.includes('Host answer')
      )
    })(),
  )
  check(
    'card-live-arbitrate-newer-host-takes-over',
    (() => {
      const content = cardLiveContent(hostRow(hostAttempt(300)), { localLive: localDone(200) })
      return (
        content.text === 'Host answer' &&
        content.process.length === 2 &&
        content.process[0].kind === 'reasoning' &&
        content.process[1].kind === 'tool'
      )
    })(),
  )
  check(
    'card-live-arbitrate-done-without-committed-keeps-local',
    (() => {
      const row = {
        id: 'w-arb',
        metric: {
          activeSessionId: 'session-live',
          status: { busy: true },
          latestAssistantText: null,
          live: hostAttempt(100),
        },
      }
      const content = cardLiveContent(row, { localLive: localDone(200) })
      return content.text === 'Finished answer' && content.process.length === 0
    })(),
  )
  check(
    'card-live-arbitrate-streaming-local-wins',
    (() => {
      const content = cardLiveContent(hostRow(hostAttempt(300)), {
        localLive: { state: 'streaming', text: 'Local answer', updatedAt: 100 },
      })
      return content.text === 'Local answer' && content.process.length === 0
    })(),
  )
  check(
    'card-live-arbitrate-waiting-host-fill',
    (() => {
      const content = cardLiveContent(hostRow(hostAttempt(300)), {
        localLive: { state: 'waiting', text: '', updatedAt: 500 },
      })
      return content.text === 'Host answer' && content.process.length === 2 && content.process[1].detail === 'npm test'
    })(),
  )
  check(
    'card-live-arbitrate-missing-or-equal-timestamp-local-wins',
    (() => {
      const missing = cardLiveContent(hostRow(hostAttempt(undefined)), { localLive: localDone(200) })
      const equal = cardLiveContent(hostRow(hostAttempt(200)), { localLive: localDone(200) })
      const invalid = cardLiveContent(hostRow(hostAttempt('not-a-number')), { localLive: localDone(200) })
      return [missing, equal, invalid].every(
        (content) => content.text === 'Committed answer' && content.process.length === 0,
      )
    })(),
  )
  check(
    'card-live-arbitrate-missing-local-timestamp-local-wins',
    (() => {
      const missing = cardLiveContent(hostRow(hostAttempt(300)), { localLive: localDone(undefined) })
      const invalid = cardLiveContent(hostRow(hostAttempt(300)), {
        localLive: { state: 'done', text: 'Finished answer', updatedAt: 'not-a-number' },
      })
      return [missing, invalid].every((content) => content.text === 'Committed answer' && content.process.length === 0)
    })(),
  )
}
check(
  'card-live-empty-inputs',
  (() => {
    const none = cardLiveContent(null, {})
    const missing = cardLiveContent({ id: 'no-live', metric: { status: { busy: true } } })
    return none.text === '' && none.process.length === 0 && missing.text === '' && missing.process.length === 0
  })(),
)

/* ------------------------------------------------------------------ */
/* realtime: every notification carries its own updatedAt              */
/* ------------------------------------------------------------------ */

{
  let clock = 1000
  const emitted = []
  const live = createWorkspaceLiveLines({
    onLine: (workspaceId, update) => emitted.push({ workspaceId, ...update }),
    now: () => clock,
  })
  live.sync([{ workspaceId: 'w-live', sessionId: 's-live' }], { simulated: true })
  check(
    'notify-connecting-carries-updated-at',
    emitted.length > 0 && emitted.every((item) => item.updatedAt === 1000),
    emitted,
  )
  clock = 2000
  live.inject('w-live', [{ type: 'assistant-stream', frame: { type: 'start' } }])
  clock = 2100
  live.inject('w-live', [
    {
      type: 'assistant-stream',
      frame: { type: 'chunk', chunk: { type: 'text-delta', text: 'Finished answer' } },
    },
  ])
  const streamed = emitted[emitted.length - 1]
  check(
    'notify-streaming-carries-updated-at',
    streamed.state === 'streaming' && streamed.text === 'Finished answer' && streamed.updatedAt === 2100,
    streamed,
  )
  clock = 2200
  live.inject('w-live', [{ type: 'assistant-stream', frame: { type: 'end' } }])
  const settled = emitted[emitted.length - 1]
  check(
    'notify-done-reuses-updated-at',
    settled.state === 'done' &&
      settled.text === 'Finished answer' &&
      settled.updatedAt === 2200 &&
      !Object.hasOwn(settled, 'doneAt'),
    settled,
  )
  check(
    'notify-every-emission-timestamped',
    emitted.every((item) => Number.isFinite(item.updatedAt)),
    emitted,
  )
  live.dispose()
}

check(
  'card-model-fallbacks',
  (() => {
    const model = cardModel(null, {})
    return (
      model.busy === false &&
      model.sessionTitle === CARD_SESSION_FALLBACK &&
      model.hasSession === false &&
      model.userKind === 'empty' &&
      model.userText === CARD_USER_FALLBACK &&
      model.hasUserText === false &&
      model.assistantKind === 'empty' &&
      model.assistantText === CARD_AI_FALLBACK &&
      model.assistantLines.length === 1 &&
      model.hasAssistantText === false &&
      model.live === false &&
      model.files.state === 'pending'
    )
  })(),
)
check(
  'card-model-busy-process-only',
  (() => {
    const model = cardModel(
      { id: 'busy', metric: { status: { busy: true } } },
      { localLive: { state: 'streaming', text: '', process: [{ kind: 'reasoning', label: 'Think', detail: 'step' }] } },
    )
    return (
      model.busy === true &&
      model.assistantKind === 'streaming' &&
      model.assistantLines.length === 1 &&
      model.assistantLines[0].kind === 'reasoning' &&
      model.assistantLines[0].text.includes('Think') &&
      model.assistantText === model.assistantLines[0].text &&
      model.hasAssistantText === true &&
      model.live === true
    )
  })(),
)
check(
  'card-model-busy-empty',
  (() => {
    const model = cardModel({ id: 'busy', metric: { status: { busy: true } } }, {})
    return model.assistantKind === 'empty' && model.assistantText === '' && model.assistantLines.length === 0
  })(),
)
check(
  'card-model-completed-and-normalizes-newlines',
  (() => {
    const model = cardModel({
      id: 'done',
      metric: {
        status: { busy: false },
        latestSession: { title: 'Session title' },
        latestUserText: 'line1\r\nline2',
        latestAssistantText: 'answer1\r\nanswer2',
      },
    })
    return (
      model.sessionTitle === 'Session title' &&
      model.hasSession === true &&
      model.userText === 'line1\nline2' &&
      model.hasUserText === true &&
      model.assistantKind === 'assistant' &&
      model.assistantText === 'answer1\nanswer2' &&
      model.hasAssistantText === true
    )
  })(),
)
check(
  'card-model-files',
  (() => {
    const ready = cardModel({
      id: 'files',
      metric: { status: { busy: false } },
      card: { filesReady: true, files: [{ path: 'a' }, { path: 'b' }, { path: 'c' }] },
    })
    const empty = cardModel({ id: 'empty', metric: { status: { busy: false } }, card: { filesReady: true, files: [] } })
    return ready.files.state === 'ready' && ready.files.files.length === 2 && empty.files.state === 'empty'
  })(),
)

/* ------------------------------------------------------------------ */
/* model: manager layout (list / grid / card, zero viewport)           */
/* ------------------------------------------------------------------ */

const layoutRows = Array.from({ length: 50 }, (unused, index) => ({ id: 'w' + index }))
const listItems = layoutRows.map((row) => ({ kind: 'workspace', id: row.id, height: 20 }))
const listLayout = managerLayout({
  mode: 'list',
  rows: layoutRows,
  listItems,
  viewport: { scrollTop: 400 },
  usableWidth: 300,
  usableHeight: 60,
  listRowHeight: 20,
})
check(
  'manager-layout-list-window',
  listLayout.mode === 'list' &&
    listLayout.startIndex === 12 &&
    listLayout.endIndex === 31 &&
    listLayout.items.length === 19 &&
    listLayout.items[0].id === 'w12' &&
    listLayout.tops[12] === 240 &&
    listLayout.totalHeight === 1000 &&
    listLayout.columns === 1 &&
    listLayout.itemWidth === 300 &&
    listLayout.itemHeight === 20 &&
    listLayout.gap === 0 &&
    listLayout.rowHeight === 20,
  listLayout,
)
check(
  'manager-layout-list-zero-viewport',
  (() => {
    const zero = managerLayout({
      mode: 'list',
      rows: layoutRows,
      listItems,
      viewport: { scrollTop: 0 },
      usableWidth: 0,
      usableHeight: 0,
      listRowHeight: 20,
    })
    return zero.startIndex === 0 && zero.endIndex === 9 && zero.items.length === 9 && zero.itemWidth === 0
  })(),
)
check(
  'manager-layout-list-empty-and-default-heights',
  (() => {
    const empty = managerLayout({ mode: 'list', listItems: [], viewport: {}, usableWidth: 300, usableHeight: 100 })
    const defaults = managerLayout({ mode: 'list', listItems: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] })
    return (
      empty.startIndex === 0 &&
      empty.endIndex === 0 &&
      empty.items.length === 0 &&
      empty.tops.length === 0 &&
      empty.totalHeight === 0 &&
      empty.itemHeight === 1 &&
      defaults.endIndex === 3 &&
      defaults.totalHeight === 3 &&
      defaults.itemHeight === 1
    )
  })(),
)

const gridInput = {
  mode: 'grid',
  rows: Array.from({ length: 7 }, (unused, index) => ({ id: 'g' + index })),
  viewport: { scrollTop: 0 },
  usableWidth: 300,
  usableHeight: 60,
  gridItemWidth: 96,
  gridRowHeight: 104,
  gridGap: 4,
}
const gridLayout = managerLayout(gridInput)
check(
  'manager-layout-grid',
  gridLayout.mode === 'grid' &&
    gridLayout.columns === 3 &&
    gridLayout.startIndex === 0 &&
    gridLayout.endIndex === 7 &&
    gridLayout.items.length === 7 &&
    gridLayout.totalHeight === 324 &&
    gridLayout.itemWidth === 96 &&
    gridLayout.itemHeight === 104 &&
    gridLayout.rowHeight === 108 &&
    gridLayout.gap === 4 &&
    gridLayout.tops === null,
  gridLayout,
)
check(
  'manager-layout-unknown-mode-is-grid',
  (() => {
    const unknown = managerLayout(Object.assign({}, gridInput, { mode: 'table' }))
    return unknown.mode === 'grid' && eq(unknown, gridLayout)
  })(),
)
check(
  'manager-layout-grid-zero-viewport',
  (() => {
    const zero = managerLayout({
      mode: 'grid',
      rows: Array.from({ length: 100 }, (unused, index) => ({ id: 'z' + index })),
      viewport: { scrollTop: 0 },
      usableWidth: 100,
      usableHeight: 0,
      gridItemWidth: 96,
      gridRowHeight: 104,
      gridGap: 4,
    })
    return zero.columns === 1 && zero.startIndex === 0 && zero.endIndex === 3 && zero.totalHeight === 10800
  })(),
)
check(
  'manager-layout-grid-empty-and-negative-width',
  (() => {
    const empty = managerLayout({ mode: 'grid', rows: [], usableWidth: 300, gridItemWidth: 96, gridGap: 4 })
    const negative = managerLayout({ mode: 'grid', rows: [{ id: 'x' }], usableWidth: -20, gridItemWidth: 96 })
    return (
      empty.columns === 3 &&
      empty.startIndex === 0 &&
      empty.endIndex === 0 &&
      empty.items.length === 0 &&
      empty.totalHeight === 0 &&
      negative.columns === 1 &&
      negative.itemWidth === 96
    )
  })(),
)

const cardInput = {
  mode: 'card',
  rows: Array.from({ length: 100 }, (unused, index) => ({ id: 'c' + index })),
  viewport: { scrollTop: 0 },
  usableWidth: 400,
  usableHeight: 0,
  cardWidth: 120,
  cardHeight: 176,
  cardGap: 12,
  cardScale: 1.5,
}
const cardLayout = managerLayout(cardInput)
check(
  'manager-layout-card',
  cardLayout.mode === 'card' &&
    cardLayout.columns === 2 &&
    cardLayout.startIndex === 0 &&
    cardLayout.endIndex === 6 &&
    cardLayout.items.length === 6 &&
    cardLayout.totalHeight === 13800 &&
    cardLayout.itemWidth === 180 &&
    cardLayout.itemHeight === 264 &&
    cardLayout.rowHeight === 276 &&
    cardLayout.gap === 12 &&
    cardLayout.tops === null,
  cardLayout,
)
check(
  'manager-layout-card-scale-and-negative-scroll',
  (() => {
    const stringScale = managerLayout(Object.assign({}, cardInput, { cardScale: '1.5' }))
    const defaultScale = managerLayout(Object.assign({}, cardInput, { cardScale: 'nope', rows: [{ id: 'x' }] }))
    const negativeScroll = managerLayout(Object.assign({}, cardInput, { viewport: { scrollTop: -100 } }))
    return (
      stringScale.itemWidth === 180 &&
      defaultScale.itemWidth === 120 &&
      defaultScale.itemHeight === 176 &&
      negativeScroll.startIndex === 0
    )
  })(),
)
check(
  'manager-layout-card-empty',
  (() => {
    const empty = managerLayout({
      mode: 'card',
      rows: [],
      usableWidth: 400,
      cardWidth: 120,
      cardHeight: 176,
      cardGap: 12,
    })
    return empty.columns === 3 && empty.items.length === 0 && empty.totalHeight === 0 && empty.tops === null
  })(),
)
check(
  'grid-columns-helper',
  gridColumns(0, 96, 4) === 1 &&
    gridColumns(-10, 96, 4) === 1 &&
    gridColumns(300, 96, 4) === 3 &&
    gridColumns(96, 0, 4) === 1 &&
    gridColumns(300, undefined, 4) === 3 &&
    gridColumns(100, 96, -5) === 1,
)

/* ------------------------------------------------------------------ */
/* unread: transient busy true -> false transfer                       */
/* ------------------------------------------------------------------ */

const observations = (...pairs) => pairs.map(([id, busy]) => ({ id, busy }))
const firstUnread = nextUnreadState(emptyUnreadState(), observations(['w1', false], ['w2', true]), [])
check(
  'unread-first-snapshot-baseline-only',
  firstUnread.unread.length === 0 && firstUnread.baseline.w1 === false && firstUnread.baseline.w2 === true,
  firstUnread,
)
const endedUnread = nextUnreadState(firstUnread, observations(['w1', false], ['w2', false]), [])
check(
  'unread-busy-end-marks',
  eq(endedUnread.unread, ['w2']) && endedUnread.baseline.w2 === false && hasTransientUnread(endedUnread, 'w2'),
  endedUnread,
)
check(
  'unread-stable-dot',
  eq(nextUnreadState(endedUnread, observations(['w1', false], ['w2', false]), []).unread, ['w2']),
)
check(
  'unread-selected-end-no-dot',
  nextUnreadState(firstUnread, observations(['w2', false]), ['w2']).unread.length === 0,
)
check(
  'unread-selecting-clears-dot',
  nextUnreadState(endedUnread, [], ['w2']).unread.length === 0 &&
    nextUnreadState(endedUnread, [], new Set(['w2'])).unread.length === 0,
)
check(
  'unread-cleared-dot-not-recreated',
  nextUnreadState(nextUnreadState(endedUnread, [], ['w2']), observations(['w2', false]), []).unread.length === 0,
)
check(
  'unread-second-turn-marks-again',
  (() => {
    const cleared = nextUnreadState(endedUnread, [], ['w2'])
    const busyAgain = nextUnreadState(cleared, observations(['w2', true]), [])
    const endedAgain = nextUnreadState(busyAgain, observations(['w2', false]), [])
    return eq(endedAgain.unread, ['w2'])
  })(),
)
check(
  'unread-baseline-carried-and-transition',
  (() => {
    const carried = nextUnreadState({ baseline: { w9: true }, unread: [] }, [], [])
    const ended = nextUnreadState(carried, observations(['w9', false]), [])
    return carried.baseline.w9 === true && carried.unread.length === 0 && eq(ended.unread, ['w9'])
  })(),
)
check(
  'unread-false-baseline-dropped',
  !Object.prototype.hasOwnProperty.call(
    nextUnreadState({ baseline: { w9: false }, unread: [] }, [], []).baseline,
    'w9',
  ),
)
check(
  'unread-unlisted-dot-kept',
  hasTransientUnread(nextUnreadState(endedUnread, observations(['w1', false]), []), 'w2'),
)
check(
  'unread-numeric-ids',
  (() => {
    const first = nextUnreadState(emptyUnreadState(), [{ id: 7, busy: true }], [])
    const ended = nextUnreadState(first, [{ id: 7, busy: false }], [])
    return eq(ended.unread, ['7']) && hasTransientUnread(ended, 7) === true
  })(),
)
check(
  'unread-ignores-empty-ids-and-non-true-busy',
  (() => {
    const ignored = nextUnreadState(emptyUnreadState(), [{ id: '', busy: true }, { id: null, busy: true }, null], [])
    const stringBusy = nextUnreadState(emptyUnreadState(), [{ id: 's', busy: 'true' }], [])
    return ignored.unread.length === 0 && stringBusy.baseline.s === false
  })(),
)
// A snapshot lists a workspace once. If a caller repeats an id, one snapshot
// order must not be read as a real busy true -> false transition; the last
// entry for that id is the observation.
check(
  'unread-duplicate-observations-do-not-fake-transition',
  (() => {
    const ended = nextUnreadState(emptyUnreadState(), observations(['dup', true], ['dup', false]), [])
    const busy = nextUnreadState(emptyUnreadState(), observations(['dup', false], ['dup', true]), [])
    return eq(ended.unread, []) && ended.baseline.dup === false && eq(busy.unread, []) && busy.baseline.dup === true
  })(),
)
check(
  'unread-tracked-cap',
  (() => {
    const many = nextUnreadState(
      emptyUnreadState(),
      Array.from({ length: 600 }, (unused, index) => ({ id: 'w' + index, busy: false })),
      [],
    )
    return Object.keys(many.baseline).length === 500 && !Object.prototype.hasOwnProperty.call(many.baseline, 'w599')
  })(),
)
check(
  'unread-previous-state-sanitized',
  (() => {
    const state = nextUnreadState({ baseline: { a: 'yes', b: 1, c: true }, unread: [1, '1', null] }, [], [])
    return eq(state.baseline, { c: true }) && eq(state.unread, ['1'])
  })(),
)
check(
  'unread-helpers',
  eq(emptyUnreadState(), { baseline: {}, unread: [] }) &&
    eq(clearUnreadState(), emptyUnreadState()) &&
    hasTransientUnread(null, 'w') === false &&
    hasTransientUnread({ unread: ['w'] }, '') === false &&
    hasTransientUnread({ unread: 'w' }, 'w') === false,
)
check(
  'unread-empty-state-is-fresh',
  (() => {
    const first = emptyUnreadState()
    first.unread.push('x')
    first.baseline.y = true
    return eq(emptyUnreadState(), { baseline: {}, unread: [] })
  })(),
)

/* ------------------------------------------------------------------ */
/* seen: persisted read cursor                                          */
/* ------------------------------------------------------------------ */

check(
  'seen-sanitize',
  eq(sanitizeSeenMap({ a: '5', b: 3.7, c: '0', d: -1, e: 'x', f: 0 }), { b: 4, f: 0 }) &&
    eq(sanitizeSeenMap(null), {}) &&
    eq(sanitizeSeenMap([]), {}) &&
    eq(sanitizeSeenMap('x'), {}),
)
// Only a real number is a cursor: coercing null/true/[]/'' with `Number()`
// would record a fake "read up to 0/1" and hide a reply.
check(
  'seen-sanitize-rejects-coercible-corruption',
  eq(
    sanitizeSeenMap({ n: null, t: true, f: false, a: [], s: '5', e: '', x: 'x', neg: -1, nan: NaN, inf: Infinity }),
    {},
  ) && eq(sanitizeSeenMap({ zero: -0 }), { zero: 0 }),
)
check(
  'seen-sanitize-key-length',
  (() => {
    const map = sanitizeSeenMap({ ['k'.repeat(501)]: 1, ['k'.repeat(500)]: 2 })
    return Object.keys(map).length === 1 && map['k'.repeat(500)] === 2
  })(),
)
check(
  'seen-sanitize-entry-cap',
  (() => {
    const map = sanitizeSeenMap(
      Object.fromEntries(Array.from({ length: 600 }, (unused, index) => ['w' + index, index])),
    )
    return Object.keys(map).length === 500 && !Object.prototype.hasOwnProperty.call(map, 'w599')
  })(),
)
check(
  'seen-load-fallbacks',
  eq(loadSeenMap(null), {}) &&
    eq(loadSeenMap({}), {}) &&
    eq(loadSeenMap(memoryStorage()), {}) &&
    eq(loadSeenMap(memoryStorage({ [WORKSPACE_MANAGER_SEEN_KEY]: '{oops' })), {}) &&
    eq(loadSeenMap(memoryStorage({ [WORKSPACE_MANAGER_SEEN_KEY]: '[]' })), {}) &&
    eq(
      loadSeenMap({
        getItem: () => {
          throw new Error('denied')
        },
      }),
      {},
    ),
)
{
  const store = memoryStorage()
  check('seen-save-returns-true', saveSeenMap(store, { w1: 3, w2: -1 }) === true)
  check('seen-save-sanitizes', eq(JSON.parse(store.getItem(WORKSPACE_MANAGER_SEEN_KEY)), { w1: 3 }))
  check(
    'seen-save-failures',
    saveSeenMap(null, {}) === false &&
      saveSeenMap({}, {}) === false &&
      saveSeenMap(memoryStorage({}, { throwSet: true }), { w: 1 }) === false,
  )
}
check(
  'seen-seq-lookup',
  seenSeqFor({ w: 0 }, 'w') === 0 &&
    seenSeqFor({ w: 5 }, 'w') === 5 &&
    seenSeqFor({}, 'w') === null &&
    seenSeqFor(null, 'w') === null &&
    seenSeqFor({ w: 1 }, '') === null &&
    seenSeqFor({ w: 'x' }, 'w') === null &&
    seenSeqFor({ w: '5' }, 'w') === null &&
    seenSeqFor({ w: null }, 'w') === null &&
    seenSeqFor({ w: true }, 'w') === null &&
    seenSeqFor({ w: [] }, 'w') === null &&
    seenSeqFor({ w: -1 }, 'w') === null &&
    seenSeqFor(Object.create({ w: 5 }), 'w') === null,
)
{
  const store = memoryStorage()
  const marked = markWorkspaceSeen(store, 'w1', 7.6)
  const preserved = markWorkspaceSeen(store, 'w2', 3)
  const rawAfterWrite = store.getItem(WORKSPACE_MANAGER_SEEN_KEY)
  check('seen-mark-rounds-and-persists', marked.w1 === 8 && loadSeenMap(store).w1 === 8)
  check('seen-mark-preserves-other-keys', preserved.w1 === 8 && preserved.w2 === 3)
  check(
    'seen-mark-invalid-input-keeps-map',
    eq(markWorkspaceSeen(store, '', 5), preserved) &&
      !Object.prototype.hasOwnProperty.call(markWorkspaceSeen(store, 'w3', -1), 'w3') &&
      store.getItem(WORKSPACE_MANAGER_SEEN_KEY) === rawAfterWrite,
  )
  check(
    'seen-mark-write-failure-returns-map',
    markWorkspaceSeen(
      {
        getItem: () => null,
        setItem: () => {
          throw new Error('denied')
        },
      },
      'w',
      2,
    ).w === 2,
  )
}
check('seen-key', WORKSPACE_MANAGER_SEEN_KEY === 'fm.workspace-manager.seen.v1')
check(
  'seen-reply-unread-rule',
  isReplyUnread({ replySeq: 10 }, null) === true &&
    isReplyUnread({ replySeq: 10 }, undefined) === true &&
    isReplyUnread({ replySeq: 10 }, 10) === false &&
    isReplyUnread({ replySeq: 10 }, 11) === false &&
    isReplyUnread({ replySeq: 10 }, 9) === true &&
    isReplyUnread({ replySeq: '10' }, '10') === false &&
    isReplyUnread({ replySeq: 10 }, 'x') === true,
)
check(
  'seen-reply-unread-invalid-and-flag',
  isReplyUnread(null, null) === false &&
    isReplyUnread({ replySeq: null }, null) === false &&
    isReplyUnread({ replySeq: 0 }, null) === false &&
    isReplyUnread({ replySeq: -1 }, null) === false &&
    isReplyUnread({ replySeq: NaN }, null) === false &&
    isReplyUnread({ replySeq: Infinity }, null) === false &&
    isReplyUnread({ unread: true, replySeq: null }, null) === true &&
    isReplyUnread({ unread: 1, replySeq: null }, null) === false,
)

/* ------------------------------------------------------------------ */
/* widths: splitter maths edges (the dedicated widths smoke is broader) */
/* ------------------------------------------------------------------ */

check('widths-key-and-splitter', WIDTHS_KEY === 'fm.workspace-manager.widths.v1' && SPLITTER_WIDTH === 6)
check(
  'widths-normalize-string-and-infinite',
  eq(normalizeShares(['1', '2', '1']), [0.25, 0.5, 0.25]) &&
    eq(normalizeShares([Infinity, 1, 1]), DEFAULT_SHARES.slice()),
)
check(
  'widths-parse-whitespace-and-wrong-shape',
  eq(parseStoredShares('  [1,2,1]  '), [0.25, 0.5, 0.25]) &&
    parseStoredShares('   ') === null &&
    parseStoredShares('{"a":1}') === null,
)
check('widths-load-non-string', eq(loadShares({ getItem: () => 123 }), DEFAULT_SHARES.slice()))
check('widths-shares-from-zero-widths', eq(sharesFromWidths([0, 1, 1]), DEFAULT_SHARES.slice()))
{
  const store = memoryStorage()
  const saved = saveShares(store, [1, 1, 1])
  check(
    'widths-save-equal-shares-rounded',
    eq(saved, [0.333333, 0.333333, 0.333333]) && near(loadShares(store)[0], 1 / 3),
    saved,
  )
}
check(
  'widths-columns-fractional-and-negative',
  eq(columnWidths(1200.9), [297, 594, 297]) && eq(columnWidths(-10), [0, 0, 0]),
)
check(
  'widths-columns-equal-shares-constrain',
  eq(columnWidths(1000, [1, 1, 1]), [314, 360, 314]),
  columnWidths(1000, [1, 1, 1]),
)
check(
  'widths-columns-below-mins-and-invalid-options',
  eq(columnWidths(700), [220, 360, 220]) && eq(columnWidths(1200, [1, 2, 1], { mins: 'nope' }), [297, 594, 297]),
)
check(
  'widths-drag-degenerate-and-nan',
  eq(dragColumnPair([100, 100, 100], 0, 50), [100, 100, 100]) &&
    eq(dragColumnPair([297, 594, 297], 0, NaN), [297, 594, 297]),
)
check(
  'widths-drag-right-pair-and-floors',
  eq(dragColumnPair([314, 360, 314], 1, -100), [314, 360, 314]) &&
    eq(dragColumnPair([297.9, 594.2, 297], 0, 0), [297, 594, 297]) &&
    eq(dragColumnPair(null, 0, 10), [220, 360, 220]),
)

if (failures.length > 0) {
  console.error('[workspace-modules] failures: ' + failures.length)
  for (const failure of failures) console.error('  - ' + failure)
  process.exit(1)
}
console.log('[workspace-modules] ' + passed + ' checks passed')

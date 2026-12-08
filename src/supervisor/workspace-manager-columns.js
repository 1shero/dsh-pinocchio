/**
 * List-column configuration for the M9.3 workspace supervisor (M9.3 §6.2).
 *
 * The List header is interactive: drag a column edge to resize it, drag the
 * header cell to reorder columns, right-click the header to show/hide optional
 * columns. All three settings are manager-local UI state and persist in their
 * own localStorage record (`fm.workspace-manager.columns.v1`); they are not
 * part of the shell view state and never touch `panelState`.
 *
 * Every exported function is pure: the React view and the Node smoke suite use
 * the same sanitising/limit/clamping rules, so a corrupted localStorage record
 * can never break the header.
 */
import { clampColumnWidth } from '../ui/column-resize.js'

/** Storage record for column order/width/visibility (manager-local only). */
export const WORKSPACE_COLUMNS_KEY = 'fm.workspace-manager.columns.v1'

/** A drag beyond this many pixels hints at an intentional reorder, not a click. */
export const COLUMN_MIN_WIDTH = 44
export const COLUMN_MAX_WIDTH = 420

/**
 * Column metadata, in the default order. `critical:true` means the column can
 * never be hidden (the name locates the workspace). The M9.3 revision removed
 * the standalone status column: the status point now sits on the folder icon,
 * so old persisted column records may contain a `status` key that sanitising
 * simply drops. Narrow panels never auto-hide data columns; the List scrolls
 * horizontally instead.
 */
export const WORKSPACE_COLUMN_DEFS = Object.freeze([
  Object.freeze({
    key: 'name',
    label: '文件夹',
    numeric: false,
    defaultDir: 'asc',
    sortable: true,
    width: 168,
    minWidth: 110,
    critical: true,
  }),
  Object.freeze({
    key: 'updatedAt',
    label: '最新更新',
    numeric: true,
    defaultDir: 'desc',
    sortable: true,
    width: 88,
    minWidth: 64,
    critical: false,
  }),
  Object.freeze({
    key: 'fileCount',
    label: '文件数',
    numeric: true,
    defaultDir: 'desc',
    sortable: true,
    width: 58,
    minWidth: 48,
    critical: false,
  }),
  Object.freeze({
    key: 'sessionCount',
    label: '会话数',
    numeric: true,
    defaultDir: 'desc',
    sortable: true,
    width: 58,
    minWidth: 48,
    critical: false,
  }),
  Object.freeze({
    key: 'turnCount',
    label: '用户轮数',
    numeric: true,
    defaultDir: 'desc',
    sortable: true,
    width: 66,
    minWidth: 54,
    critical: false,
  }),
  Object.freeze({
    key: 'subagentCount',
    label: '子智能体',
    numeric: true,
    defaultDir: 'desc',
    sortable: true,
    width: 66,
    minWidth: 54,
    critical: false,
  }),
  Object.freeze({
    key: 'totalTokens',
    label: '总 Token',
    numeric: true,
    defaultDir: 'desc',
    sortable: true,
    width: 78,
    minWidth: 60,
    critical: false,
  }),
  Object.freeze({
    key: 'modelDurationMs',
    label: '模型用时',
    numeric: true,
    defaultDir: 'desc',
    sortable: true,
    width: 78,
    minWidth: 60,
    critical: false,
  }),
  Object.freeze({
    key: 'timeSpanMs',
    label: '时间跨度',
    numeric: true,
    defaultDir: 'desc',
    sortable: true,
    width: 78,
    minWidth: 60,
    critical: false,
  }),
])

export const WORKSPACE_COLUMN_KEYS = Object.freeze(WORKSPACE_COLUMN_DEFS.map((column) => column.key))

/** Back-compat name used by the model/sorting layer (`WORKSPACE_SORT_KEYS`). */
export const WORKSPACE_LIST_COLUMNS = WORKSPACE_COLUMN_DEFS

/**
 * Session rows reuse the same grid but only show the per-session statistics:
 * 文件数/会话数 are workspace-level and stay blank in an expanded session row.
 */
export const WORKSPACE_SESSION_COLUMN_KEYS = Object.freeze([
  'name',
  'updatedAt',
  'turnCount',
  'subagentCount',
  'totalTokens',
  'modelDurationMs',
  'timeSpanMs',
])

export function columnDef(key) {
  return WORKSPACE_COLUMN_DEFS.find((column) => column.key === key) || null
}

/** Fresh default state (new objects so callers can mutate their copy). */
export function defaultColumnState() {
  const order = WORKSPACE_COLUMN_KEYS.slice()
  const widths = {}
  for (const column of WORKSPACE_COLUMN_DEFS) widths[column.key] = column.width
  return { order, widths, hidden: [] }
}

/**
 * Sanitize a persisted value: unknown/duplicate keys are dropped, missing
 * columns are appended in their default order, widths are clamped and critical
 * columns can never stay hidden.
 */
export function sanitizeColumnState(value) {
  const source = value && typeof value === 'object' ? value : {}
  const order = []
  for (const key of Array.isArray(source.order) ? source.order : []) {
    if (!WORKSPACE_COLUMN_KEYS.includes(key) || order.includes(key)) continue
    order.push(key)
  }
  for (const key of WORKSPACE_COLUMN_KEYS) {
    if (!order.includes(key)) order.push(key)
  }
  const widths = {}
  const rawWidths = source.widths && typeof source.widths === 'object' ? source.widths : {}
  for (const column of WORKSPACE_COLUMN_DEFS) {
    widths[column.key] = clampColumnWidth(rawWidths[column.key], {
      width: column.width,
      minWidth: Math.max(COLUMN_MIN_WIDTH, column.minWidth),
      maxWidth: COLUMN_MAX_WIDTH,
    })
  }
  const hidden = []
  for (const key of Array.isArray(source.hidden) ? source.hidden : []) {
    const column = columnDef(key)
    if (!column || column.critical || hidden.includes(key)) continue
    hidden.push(key)
  }
  return { order, widths, hidden }
}

/** Read the user's layout; missing/broken storage yields the defaults. */
export function loadColumnState(storage) {
  if (!storage || typeof storage.getItem !== 'function') return defaultColumnState()
  try {
    const raw = storage.getItem(WORKSPACE_COLUMNS_KEY)
    if (!raw) return defaultColumnState()
    return sanitizeColumnState(JSON.parse(raw))
  } catch (error) {
    return defaultColumnState()
  }
}

/** Best-effort write; a storage failure must never break the header. */
export function saveColumnState(storage, state) {
  if (!storage || typeof storage.setItem !== 'function') return false
  try {
    storage.setItem(WORKSPACE_COLUMNS_KEY, JSON.stringify(sanitizeColumnState(state)))
    return true
  } catch (error) {
    return false
  }
}

/**
 * Visible column keys in configured order. Only the user's explicit `hidden`
 * list removes a column; the optional `width` argument is accepted for
 * backward compatibility but never auto-hides data on a narrow panel.
 */
export function visibleColumnKeys(state, width) {
  const clean = sanitizeColumnState(state)
  return clean.order.filter((key) => !clean.hidden.includes(key))
}

/** CSS `grid-template-columns` for the visible columns. */
export function columnTemplate(state, keys) {
  const clean = sanitizeColumnState(state)
  const list = Array.isArray(keys) ? keys : visibleColumnKeys(clean)
  const tracks = []
  for (const key of list) {
    const column = columnDef(key)
    if (!column) continue
    const width = clean.widths[key] || column.width
    // Keep every track at its persisted width, including the name column.
    // A flexible `1fr` name track made the stored width behave as a minimum:
    // dragging the divider left lowered the stored width but the actual track
    // kept filling the leftover space, so the name only appeared to grow.
    tracks.push(width + 'px')
  }
  return tracks.join(' ')
}

/**
 * Minimum content width for the shared header/rows box. Every track uses its
 * persisted width, so this is also the exact grid width. Adding the horizontal
 * padding keeps the sticky header and the data rows at exactly the same width,
 * which is what makes their scroll positions align.
 */
export function columnMinWidth(state, keys) {
  const clean = sanitizeColumnState(state)
  const list = Array.isArray(keys) ? keys : visibleColumnKeys(clean)
  let total = 16
  for (const key of list) {
    const column = columnDef(key)
    if (!column) continue
    total += clean.widths[key] || column.width
  }
  return total
}

/**
 * Resize one column (clamped); returns a new state. This is the same
 * single-column gesture as the file panel List: the dragged column changes,
 * all columns after it shift, and the table total follows.
 */
export function resizeColumn(state, key, width) {
  const clean = sanitizeColumnState(state)
  const column = columnDef(key)
  if (!column) return clean
  return Object.assign({}, clean, {
    widths: Object.assign({}, clean.widths, {
      [key]: clampColumnWidth(width, {
        width: clean.widths[key] || column.width,
        minWidth: Math.max(COLUMN_MIN_WIDTH, column.minWidth),
        maxWidth: COLUMN_MAX_WIDTH,
      }),
    }),
  })
}

/**
 * Move `key` so it sits before/after `targetKey` (drag-and-drop reorder).
 * Unknown keys or a self-drop return the sanitized state unchanged.
 */
export function moveColumn(state, key, targetKey, position) {
  const clean = sanitizeColumnState(state)
  if (!WORKSPACE_COLUMN_KEYS.includes(key) || !WORKSPACE_COLUMN_KEYS.includes(targetKey) || key === targetKey) {
    return clean
  }
  const order = clean.order.filter((item) => item !== key)
  let index = order.indexOf(targetKey)
  if (index < 0) index = order.length
  if (position === 'after') index += 1
  order.splice(index, 0, key)
  return Object.assign({}, clean, { order })
}

/** Show/hide one optional column; critical columns cannot be hidden. */
export function toggleColumn(state, key) {
  const clean = sanitizeColumnState(state)
  const column = columnDef(key)
  if (!column || column.critical) return clean
  const hidden = clean.hidden.includes(key) ? clean.hidden.filter((item) => item !== key) : clean.hidden.concat([key])
  return Object.assign({}, clean, { hidden })
}

/** True when the column is configured visible (narrow auto-hide ignored). */
export function isColumnVisible(state, key) {
  const clean = sanitizeColumnState(state)
  return clean.order.includes(key) && !clean.hidden.includes(key)
}

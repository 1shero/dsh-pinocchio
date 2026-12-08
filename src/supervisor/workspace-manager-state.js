/**
 * Persistent view state for the workspace-manager panel.
 *
 * The manager is a full view switch: when it closes, its React tree is
 * unmounted. Selection, centre mode, sort/filter, the search query and the
 * "include archived" scope must not reset every time the user returns to the
 * desktop, so they are stored in a tiny localStorage record. This is UI state
 * only: workspace/session data and `panelState` are never written here.
 *
 * M9.3 centre modes are Grid / List / Card view; Card view is the default
 * (docs/wiki/M9.3-plan.md §3). Strings from the M9.1 shell (`compact`, `heat`)
 * and sort keys (`recent`, `sessions`) are mapped onto their M9.3 equivalents so
 * a profile written by an older build keeps a sensible view instead of
 * falling back to the default. The pre-card `mini` / `cards` / `detail` view
 * names and the `miniScale` size field migrate to `card` / `cardScale`.
 */
import { WORKSPACE_SORT_KEYS, defaultSortDir } from './workspace-manager-model.js'
export {
  WORKSPACE_MANAGER_THEME_KEY,
  WORKSPACE_MANAGER_THEMES,
  DEFAULT_WORKSPACE_MANAGER_THEME,
  sanitizeWorkspaceManagerTheme,
  loadWorkspaceManagerTheme,
  saveWorkspaceManagerTheme,
} from '../core/wm-theme.js'

export const WORKSPACE_MANAGER_STATE_KEY = 'fm.workspace-manager.state.v1'

/** M9.3 centre modes, in toolbar order. */
export const WORKSPACE_VIEW_MODES = Object.freeze(['grid', 'list', 'card'])

const LEGACY_VIEW_MODES = Object.freeze({
  compact: 'grid',
  heat: 'grid',
  // Pre-card-release names: this build only persists `card`.
  mini: 'card',
  cards: 'card',
  detail: 'card',
})

const FILTERS = Object.freeze(['all', 'running', 'pending'])
const LEGACY_SORTS = Object.freeze({
  recent: 'updatedAt',
  updated: 'updatedAt',
  sessions: 'sessionCount',
  // 'heat' never had a metric column; updatedAt is the closest real ordering.
  heat: 'updatedAt',
})
const MAX_QUERY = 200
const MAX_SELECTED = 500
const MAX_SELECTION = 500

export const DEFAULT_WORKSPACE_MANAGER_STATE = Object.freeze({
  selectedId: null,
  selectedIds: Object.freeze([]),
  viewMode: 'card',
  sort: 'updatedAt',
  sortDir: 'desc',
  filter: 'all',
  query: '',
  includeArchived: false,
  cardScale: 1,
})

function text(value, max) {
  if (value === undefined || value === null) return ''
  return String(value).slice(0, max)
}

function normalizeViewMode(value) {
  if (WORKSPACE_VIEW_MODES.includes(value)) return value
  if (value && LEGACY_VIEW_MODES[value]) return LEGACY_VIEW_MODES[value]
  return DEFAULT_WORKSPACE_MANAGER_STATE.viewMode
}

function normalizeSort(value) {
  if (WORKSPACE_SORT_KEYS.includes(value)) return value
  if (value && LEGACY_SORTS[value]) return LEGACY_SORTS[value]
  return DEFAULT_WORKSPACE_MANAGER_STATE.sort
}

function normalizeSortDir(value, sort) {
  if (value === 'asc' || value === 'desc') return value
  return defaultSortDir(sort)
}

function normalizeCardScale(value) {
  const number = Number(value)
  if (!Number.isFinite(number)) return DEFAULT_WORKSPACE_MANAGER_STATE.cardScale
  return Math.min(2, Math.max(1, Math.round(number * 100) / 100))
}

function normalizeSelectedIds(value) {
  const out = []
  const seen = new Set()
  for (const item of Array.isArray(value) ? value : []) {
    const id = text(item, MAX_SELECTED)
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push(id)
    if (out.length >= MAX_SELECTION) break
  }
  return out
}

/**
 * Sanitize a persisted/injected value. Unknown values fall back to the default
 * so a stale or corrupted localStorage entry can never break the manager.
 * A record written by the pre-card build still carries `miniScale`; it is read
 * as the card size and re-saved under the new `cardScale` name only.
 */
export function sanitizeWorkspaceManagerState(value) {
  const source = value && typeof value === 'object' ? value : {}
  const sort = normalizeSort(source.sort)
  const rawSelectedId =
    source.selectedId === null || source.selectedId === undefined || source.selectedId === ''
      ? null
      : text(source.selectedId, MAX_SELECTED) || null
  let selectedIds = normalizeSelectedIds(source.selectedIds)
  // Older builds only stored one id: keep that selection visible and anchored.
  if (rawSelectedId && !selectedIds.includes(rawSelectedId)) selectedIds = [rawSelectedId].concat(selectedIds)
  const selectedId = rawSelectedId && selectedIds.includes(rawSelectedId) ? rawSelectedId : selectedIds[0] || null
  const rawCardScale = source.cardScale === undefined ? source.miniScale : source.cardScale
  return {
    selectedId,
    selectedIds,
    viewMode: normalizeViewMode(source.viewMode),
    sort,
    sortDir: normalizeSortDir(source.sortDir, sort),
    filter: FILTERS.includes(source.filter) ? source.filter : DEFAULT_WORKSPACE_MANAGER_STATE.filter,
    query: text(source.query, MAX_QUERY),
    includeArchived: source.includeArchived === true,
    cardScale: normalizeCardScale(rawCardScale),
  }
}

/** Read the last manager view. Missing/broken storage yields defaults. */
export function loadWorkspaceManagerState(storage) {
  if (!storage || typeof storage.getItem !== 'function') {
    return sanitizeWorkspaceManagerState(null)
  }
  try {
    const raw = storage.getItem(WORKSPACE_MANAGER_STATE_KEY)
    if (!raw) return sanitizeWorkspaceManagerState(null)
    return sanitizeWorkspaceManagerState(JSON.parse(raw))
  } catch (error) {
    return sanitizeWorkspaceManagerState(null)
  }
}

/** Best-effort write. Storage failures must never break a view switch. */
export function saveWorkspaceManagerState(storage, state) {
  if (!storage || typeof storage.setItem !== 'function') return false
  try {
    storage.setItem(WORKSPACE_MANAGER_STATE_KEY, JSON.stringify(sanitizeWorkspaceManagerState(state)))
    return true
  } catch (error) {
    return false
  }
}

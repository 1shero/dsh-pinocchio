/**
 * Persistent UI preferences for Workspace Schedule (`fm.workspace-manager.schedule-ui.v1`).
 *
 * Kept intentionally separate from `workspace-manager-state.js` so existing
 * `DEFAULT_WORKSPACE_MANAGER_STATE` smoke invariants remain 100% untouched.
 * Zero module-level mutable state.
 */

export const WORKSPACE_SCHEDULE_UI_KEY = 'fm.workspace-manager.schedule-ui.v1'

const VALID_SURFACE_MODES = Object.freeze({ workspaces: 'workspaces', schedule: 'schedule' })
const VALID_SPANS = Object.freeze({ day: 'day', '3day': '3day', week: 'week' })
const VALID_COLOR_MODES = Object.freeze({ phase: 'phase', workspace: 'workspace' })
const VALID_GAPS = Object.freeze({ 15: 15, 30: 30, 60: 60 })
const VALID_SIDE_TABS = Object.freeze({ agenda: 'agenda', filter: 'filter' })
const VALID_SORT_KEYS = Object.freeze({ updatedAt: 'updatedAt', createdAt: 'createdAt', name: 'name' })
const VALID_SORT_DIRS = Object.freeze({ asc: 'asc', desc: 'desc' })
const VALID_WS_SWATCHES = Object.freeze({
  teal: 'teal',
  ochre: 'ochre',
  indigo: 'indigo',
  terracotta: 'terracotta',
  moss: 'moss',
  plum: 'plum',
  umber: 'umber',
  steel: 'steel',
})

const MAX_WS_COLOR_ENTRIES = 200
const MAX_HIDDEN_WS_ENTRIES = 200

export const DEFAULT_WORKSPACE_SCHEDULE_UI = Object.freeze({
  surfaceMode: 'workspaces',
  leftCollapsedByMode: Object.freeze({ workspaces: false, schedule: false }),
  span: '3day',
  colorMode: 'phase',
  gapMinutes: 30,
  showNight: false,
  includeArchived: true,
  hideShortBlocks: false,
  showTurnBadge: false,
  includeSidechat: false,
  includeSubagent: false,
  includeInternal: false,
  sideCollapsed: null,
  sideTab: 'agenda',
  wsSectionCollapsed: false,
  phaseSectionCollapsed: false,
  wsSortKey: 'updatedAt',
  wsSortDir: 'desc',
  wsShowAll: false,
  wsColorMap: Object.freeze({}),
  hiddenWorkspaceIds: Object.freeze([]),
})

function sanitizeHiddenWorkspaceIds(raw) {
  if (!Array.isArray(raw)) return []
  const out = []
  const seen = new Set()
  for (const item of raw) {
    if (out.length >= MAX_HIDDEN_WS_ENTRIES) break
    const clean = String(item || '').trim()
    if (!clean || seen.has(clean)) continue
    seen.add(clean)
    out.push(clean)
  }
  return out
}

function sanitizeWsColorMap(raw) {
  const out = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  let count = 0
  for (const key of Object.keys(raw)) {
    if (count >= MAX_WS_COLOR_ENTRIES) break
    const cleanKey = String(key || '').trim()
    if (!cleanKey) continue
    const val = String(raw[key] || '')
      .trim()
      .toLowerCase()
    if (!Object.hasOwn(VALID_WS_SWATCHES, val)) continue
    out[cleanKey] = VALID_WS_SWATCHES[val]
    count += 1
  }
  return out
}

export function sanitizeWorkspaceScheduleUi(raw) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const leftRaw = src.leftCollapsedByMode && typeof src.leftCollapsedByMode === 'object' ? src.leftCollapsedByMode : {}
  const gapNum = Math.floor(Number(src.gapMinutes) || 0)
  return {
    surfaceMode: Object.hasOwn(VALID_SURFACE_MODES, src.surfaceMode)
      ? VALID_SURFACE_MODES[src.surfaceMode]
      : 'workspaces',
    leftCollapsedByMode: {
      workspaces: leftRaw.workspaces === true,
      schedule: leftRaw.schedule === true,
    },
    span: Object.hasOwn(VALID_SPANS, src.span) ? VALID_SPANS[src.span] : '3day',
    colorMode: Object.hasOwn(VALID_COLOR_MODES, src.colorMode) ? VALID_COLOR_MODES[src.colorMode] : 'phase',
    gapMinutes: Object.hasOwn(VALID_GAPS, gapNum) ? VALID_GAPS[gapNum] : 30,
    showNight: src.showNight === true,
    includeArchived: src.includeArchived !== false,
    hideShortBlocks: src.hideShortBlocks === true,
    showTurnBadge: src.showTurnBadge === true,
    includeSidechat: src.includeSidechat === true,
    includeSubagent: src.includeSubagent === true,
    includeInternal: src.includeInternal === true,
    sideCollapsed: typeof src.sideCollapsed === 'boolean' ? src.sideCollapsed : null,
    sideTab: Object.hasOwn(VALID_SIDE_TABS, src.sideTab) ? VALID_SIDE_TABS[src.sideTab] : 'agenda',
    wsSectionCollapsed: src.wsSectionCollapsed === true,
    phaseSectionCollapsed: src.phaseSectionCollapsed === true,
    wsSortKey: Object.hasOwn(VALID_SORT_KEYS, src.wsSortKey) ? VALID_SORT_KEYS[src.wsSortKey] : 'updatedAt',
    wsSortDir: Object.hasOwn(VALID_SORT_DIRS, src.wsSortDir) ? VALID_SORT_DIRS[src.wsSortDir] : 'desc',
    wsShowAll: src.wsShowAll === true,
    wsColorMap: sanitizeWsColorMap(src.wsColorMap),
    hiddenWorkspaceIds: sanitizeHiddenWorkspaceIds(src.hiddenWorkspaceIds),
  }
}

export function loadWorkspaceScheduleUi(storage) {
  if (!storage || typeof storage.getItem !== 'function') {
    return sanitizeWorkspaceScheduleUi(DEFAULT_WORKSPACE_SCHEDULE_UI)
  }
  try {
    const raw = storage.getItem(WORKSPACE_SCHEDULE_UI_KEY)
    if (!raw) return sanitizeWorkspaceScheduleUi(DEFAULT_WORKSPACE_SCHEDULE_UI)
    return sanitizeWorkspaceScheduleUi(JSON.parse(raw))
  } catch {
    return sanitizeWorkspaceScheduleUi(DEFAULT_WORKSPACE_SCHEDULE_UI)
  }
}

export function saveWorkspaceScheduleUi(storage, ui) {
  const clean = sanitizeWorkspaceScheduleUi(ui)
  if (!storage || typeof storage.setItem !== 'function') return clean
  try {
    storage.setItem(WORKSPACE_SCHEDULE_UI_KEY, JSON.stringify(clean))
  } catch {
    /* Storage quota / private mode is non-fatal. */
  }
  return clean
}

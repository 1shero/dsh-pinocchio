/**
 * Persistent UI preferences for Workspace Schedule (`fm.workspace-manager.schedule-ui.v1`).
 *
 * Kept intentionally separate from `workspace-manager-state.js` so existing
 * `DEFAULT_WORKSPACE_MANAGER_STATE` smoke invariants remain 100% untouched.
 * Zero module-level mutable state.
 */

export const WORKSPACE_SCHEDULE_UI_KEY = 'fm.workspace-manager.schedule-ui.v1'

export const MIN_TRANSPOSED_TABLE_WIDTH = 240
export const MAX_TRANSPOSED_TABLE_WIDTH = 560
export const DEFAULT_TRANSPOSED_TABLE_WIDTH = 400

const VALID_SURFACE_MODES = Object.freeze({ workspaces: 'workspaces', schedule: 'schedule' })
const VALID_SPANS = Object.freeze({ day: 'day', '3day': '3day', week: 'week' })
const VALID_LAYOUT_MODES = Object.freeze({ vertical: 'vertical', transposed: 'transposed' })
const VALID_COLOR_MODES = Object.freeze({ phase: 'phase', workspace: 'workspace' })
const VALID_BLOCK_LABEL_MODES = Object.freeze({ session: 'session', workspace: 'workspace' })
const VALID_GAPS = Object.freeze({ 15: 15, 30: 30, 60: 60 })
const VALID_SIDE_TABS = Object.freeze({ agenda: 'agenda', filter: 'filter' })
const VALID_AGENDA_GRANULARITIES = Object.freeze({ block: 'block', message: 'message' })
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
  coral: 'coral',
  jade: 'jade',
  cyan: 'cyan',
  violet: 'violet',
  amber: 'amber',
  rose: 'rose',
  olive: 'olive',
  slate: 'slate',
})

const MAX_WS_COLOR_ENTRIES = 200
const MAX_HIDDEN_WS_ENTRIES = 200

export const DEFAULT_WORKSPACE_SCHEDULE_UI = Object.freeze({
  surfaceMode: 'workspaces',
  leftCollapsedByMode: Object.freeze({ workspaces: false, schedule: false }),
  span: '3day',
  layoutMode: 'vertical',
  transposedTableWidth: DEFAULT_TRANSPOSED_TABLE_WIDTH,
  hiddenWeekdays: Object.freeze([]),
  colorMode: 'workspace',
  gapMinutes: 30,
  showNight: false,
  includeArchived: true,
  hideShortBlocks: false,
  showMessageBadge: true,
  hideWeekMsgTime: true,
  blockLabelMode: 'session',
  includeSidechat: false,
  includeSubagent: false,
  includeInternal: null,
  sideCollapsed: null,
  sideTab: 'agenda',
  agendaGranularity: 'block',
  wsSectionCollapsed: false,
  phaseSectionCollapsed: false,
  wsSortKey: 'updatedAt',
  wsSortDir: 'desc',
  wsShowAll: false,
  wsColorMap: Object.freeze({}),
  hiddenWorkspaceIds: Object.freeze([]),
})

function sanitizeHiddenWeekdays(raw) {
  if (!Array.isArray(raw)) return []
  const seen = new Set()
  for (const item of raw) {
    const n = typeof item === 'number' ? item : typeof item === 'string' && item.trim() !== '' ? Number(item) : NaN
    if (!Number.isInteger(n) || n < 0 || n > 6) continue
    seen.add(n)
    // Guarantee at least 1 weekday always remains visible in Week view
    if (seen.size >= 6) break
  }
  return Array.from(seen).sort((a, b) => a - b)
}

function sanitizeTransposedTableWidth(raw) {
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_TRANSPOSED_TABLE_WIDTH
  return Math.max(MIN_TRANSPOSED_TABLE_WIDTH, Math.min(MAX_TRANSPOSED_TABLE_WIDTH, Math.round(n)))
}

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

function normalizeWsColorEntry(raw) {
  if (typeof raw !== 'string') return null
  const low = raw.trim().toLowerCase()
  if (Object.hasOwn(VALID_WS_SWATCHES, low)) return VALID_WS_SWATCHES[low]
  const hex = low.startsWith('#') ? low.slice(1) : low
  if (/^[0-9a-f]{6}$/.test(hex)) return `#${hex}`
  if (/^[0-9a-f]{3}$/.test(hex)) return `#${hex[0]}${hex[0]}${hex[1]}${hex[1]}${hex[2]}${hex[2]}`
  return null
}

function sanitizeWsColorMap(raw) {
  const out = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  let count = 0
  for (const key of Object.keys(raw)) {
    if (count >= MAX_WS_COLOR_ENTRIES) break
    const cleanKey = String(key || '').trim()
    if (!cleanKey) continue
    const val = normalizeWsColorEntry(raw[key])
    if (!val) continue
    out[cleanKey] = val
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
    layoutMode: Object.hasOwn(VALID_LAYOUT_MODES, src.layoutMode) ? VALID_LAYOUT_MODES[src.layoutMode] : 'vertical',
    transposedTableWidth: sanitizeTransposedTableWidth(src.transposedTableWidth),
    hiddenWeekdays: sanitizeHiddenWeekdays(src.hiddenWeekdays),
    colorMode: Object.hasOwn(VALID_COLOR_MODES, src.colorMode) ? VALID_COLOR_MODES[src.colorMode] : 'workspace',
    gapMinutes: Object.hasOwn(VALID_GAPS, gapNum) ? VALID_GAPS[gapNum] : 30,
    showNight: src.showNight === true,
    includeArchived: src.includeArchived !== false,
    hideShortBlocks: src.hideShortBlocks === true,
    showMessageBadge: src.showMessageBadge !== false,
    hideWeekMsgTime: src.hideWeekMsgTime !== false,
    blockLabelMode: Object.hasOwn(VALID_BLOCK_LABEL_MODES, src.blockLabelMode)
      ? VALID_BLOCK_LABEL_MODES[src.blockLabelMode]
      : 'session',
    includeSidechat: src.includeSidechat === true,
    includeSubagent: src.includeSubagent === true,
    includeInternal: typeof src.includeInternal === 'boolean' ? src.includeInternal : null,
    sideCollapsed: typeof src.sideCollapsed === 'boolean' ? src.sideCollapsed : null,
    sideTab: Object.hasOwn(VALID_SIDE_TABS, src.sideTab) ? VALID_SIDE_TABS[src.sideTab] : 'agenda',
    agendaGranularity: Object.hasOwn(VALID_AGENDA_GRANULARITIES, src.agendaGranularity)
      ? VALID_AGENDA_GRANULARITIES[src.agendaGranularity]
      : 'block',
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

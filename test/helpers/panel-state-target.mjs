// Target contract for the window / panel / session-unit state (v2).
//
// Two kinds of exports:
//   1. constants + pure reference math — asserted against the production
//      implementation in src/windows/panel-state.js;
//   2. validateSnapshot() — structural validator for
//      `window.__FM_TEST__.workspaceSnapshot()` (canonical v2 shape).
//
// There is no "pending phase" list any more: the target is the implemented
// state (docs/wiki/window-panel-unit-fix.md), so every rule below is a real
// assertion, not a note.

/** Panel ids in the target state (§1). */
export const PANEL_IDS = ['ai', 'files', 'preview']

/** Per-unit minimum widths (§2.5). */
export const UNIT_MIN_WIDTH = Object.freeze({ ai: 320, files: 280, preview: 260 })

/** Comfortable multi-panel default widths. */
export const PANEL_COMFORT_WIDTH = Object.freeze({ ai: 420, files: 420, preview: 610 })

/** Width of one divider between two session units in a panel (§6.1). */
export const UNIT_SPLITTER = 5

/** Width of the divider between two panels. */
export const PANEL_SPLITTER = 4

/** Default ceiling on visible AI units per workspace (§5.4). */
export const MAX_AI_UNITS = 4
export const MIN_AI_UNITS_LIMIT = 1
export const MAX_AI_UNITS_LIMIT = 8

/** Default size of an independent session window (§5.3). */
export const DEFAULT_WINDOW_SIZE = Object.freeze({ w: 760, h: 500 })

/** Snapshot contract version produced by `workspaceSnapshot()`. */
export const SNAPSHOT_VERSION = 2

export function unitMinWidth(kind) {
  const width = UNIT_MIN_WIDTH[kind]
  return Number.isFinite(width) ? width : 0
}

/** Minimum width of one panel: Σ unit minimums + one splitter per gap (§6.2). */
export function panelMinWidth(units, options) {
  const list = Array.isArray(units) ? units : []
  const splitter = options && Number.isFinite(options.splitter) ? Number(options.splitter) : UNIT_SPLITTER
  if (list.length === 0) return 0
  const sum = list.reduce((total, unit) => {
    const own = unit && Number.isFinite(unit.minWidth) ? unit.minWidth : unitMinWidth(unit && unit.kind)
    return total + own
  }, 0)
  return sum + splitter * (list.length - 1)
}

/** Widths -> shares in [0,1] that sum to 1 (single unit is exactly 1). */
export function normalizeShares(units) {
  const list = Array.isArray(units) ? units : []
  if (list.length === 0) return []
  const widths = list.map((unit) => Math.max(0, Number(unit && unit.width) || 0))
  const total = widths.reduce((sum, width) => sum + width, 0)
  if (total <= 0) return list.map(() => 1 / list.length)
  return widths.map((width) => width / total)
}

/**
 * Distribute `panelWidth` over units by their stored widths, never going below
 * each unit's minimum (§6.2). Returns integer widths plus the overflow.
 */
export function rebalanceWidths(units, panelWidth, options) {
  const list = Array.isArray(units) ? units : []
  if (list.length === 0) return { widths: [], minWidth: 0, overflow: 0, sum: 0 }
  const splitter = options && Number.isFinite(options.splitter) ? Number(options.splitter) : UNIT_SPLITTER
  const minWidth = panelMinWidth(list, { splitter })
  const total = Math.max(0, Math.round(Number(panelWidth) || 0))
  const room = Math.max(0, total - splitter * (list.length - 1))
  const shares = normalizeShares(list)
  const widths = shares.map((share, index) =>
    Math.max(Number(list[index].minWidth) || unitMinWidth(list[index].kind), Math.round(room * share)),
  )
  let delta = room - widths.reduce((sum, width) => sum + width, 0)
  let cursor = widths.indexOf(Math.max.apply(null, widths))
  if (cursor < 0) cursor = 0
  if (delta !== 0 && widths.length > 0) {
    const min = Number(list[cursor].minWidth) || unitMinWidth(list[cursor].kind)
    widths[cursor] = Math.max(min, widths[cursor] + delta)
  }
  const sum = widths.reduce((totalWidth, width) => totalWidth + width, 0)
  return { widths, minWidth, overflow: Math.max(0, sum - room), sum }
}

/**
 * Cancel one unit: the panel keeps its width and the remaining units absorb the
 * freed width proportionally to their current widths (§5.2, §6.4).
 */
export function absorbCancelledUnit(units, cancelIndex) {
  const list = Array.isArray(units) ? units : []
  const index =
    typeof cancelIndex === 'string' ? list.findIndex((unit) => unit && unit.id === cancelIndex) : cancelIndex
  if (!(index >= 0) || index >= list.length) return list.map((unit) => ({ ...unit }))
  const removed = list[index]
  const remaining = list.filter((_, position) => position !== index)
  if (remaining.length === 0) return []
  const freed = Math.max(0, Number(removed && removed.width) || 0)
  const total = remaining.reduce((sum, unit) => sum + Math.max(0, Number(unit.width) || 0), 0)
  return remaining.map((unit) => {
    const width = Math.max(0, Number(unit.width) || 0)
    const absorbed = total > 0 ? freed * (width / total) : freed / remaining.length
    return { ...unit, width: Math.round(width + absorbed) }
  })
}

/** May another AI unit be added to this workspace? (§5.4) */
export function canAddAiUnit(visibleCount, maxUnits) {
  const count = Math.max(0, Number(visibleCount) || 0)
  const max = Number.isFinite(Number(maxUnits)) ? Number(maxUnits) : MAX_AI_UNITS
  return max > 0 && count < max
}

/** A new unit copies the active unit's width (§5.1 / §6.4). */
export function newUnitWidth(activeUnit) {
  const width = Number(activeUnit && activeUnit.width)
  return Number.isFinite(width) && width > 0 ? Math.round(width) : UNIT_MIN_WIDTH.ai
}

/**
 * Workspace-level single-in-flight FIFO (§7). Reference only; the runtime uses
 * src/ai/send-queue.js, and the reference is asserted against it.
 */
export function createSendQueue() {
  const pending = []
  let inFlight = null
  let seq = 0
  function enqueue(entry) {
    const next = {
      id: 'q' + (seq += 1),
      sessionId: String((entry && entry.sessionId) || ''),
      text: String((entry && entry.text) || ''),
      at: Date.now(),
    }
    pending.push(next)
    return next
  }
  return {
    enqueue,
    start() {
      if (inFlight) return null
      inFlight = pending.length > 0 ? pending.shift() : null
      return inFlight
    },
    complete() {
      const done = inFlight
      inFlight = null
      return done
    },
    pendingCount: () => pending.length,
    current: () => inFlight,
    busy: () => Boolean(inFlight),
    sessionIds: () => {
      const ids = inFlight && inFlight.sessionId ? [inFlight.sessionId] : []
      for (const item of pending) if (item.sessionId && ids.indexOf(item.sessionId) < 0) ids.push(item.sessionId)
      return ids
    },
  }
}

/**
 * Validate one `workspaceSnapshot()` result (schema v2). An empty `errors`
 * array means the target contract holds; warnings are tolerated notes.
 */
export function validateSnapshot(snapshot) {
  const errors = []
  const warnings = []
  const fail = (message) => errors.push(message)
  const warn = (message) => warnings.push(message)

  if (!snapshot || typeof snapshot !== 'object') {
    return { ok: false, errors: ['snapshot is not an object'], warnings }
  }
  if (snapshot.schema !== 'fm-workspace-snapshot') fail('schema must be fm-workspace-snapshot')
  if (snapshot.version !== SNAPSHOT_VERSION) fail('version must be ' + SNAPSHOT_VERSION)
  if (typeof snapshot.at !== 'number') fail('at must be a number')
  if (typeof snapshot.build !== 'string') fail('build must be a string')
  if (typeof snapshot.measured !== 'boolean') fail('measured must be a boolean')
  if (typeof snapshot.focusId !== 'string') fail('focusId must be a string')
  if (!snapshot.limits || typeof snapshot.limits !== 'object') fail('limits missing')
  else {
    if (!(Number(snapshot.limits.maxAiUnits) > 0)) fail('limits.maxAiUnits must be > 0')
    for (const kind of PANEL_IDS) {
      if (!(Number(snapshot.limits.unitMinWidth && snapshot.limits.unitMinWidth[kind]) > 0)) {
        fail('limits.unitMinWidth.' + kind + ' must be > 0')
      }
    }
  }

  const windows = Array.isArray(snapshot.windows) ? snapshot.windows : null
  if (!windows) fail('windows must be an array')
  const windowIds = new Set()
  const tabsBySession = new Map()
  let aiUnits = 0
  let visibleAiUnits = 0
  let aiPanels = 0
  let tabBars = 0
  let renderedTabs = 0

  for (const win of windows || []) {
    const where = 'window ' + (win && win.id)
    if (!win || typeof win.id !== 'string' || win.id === '') fail(where + ': missing id')
    else if (windowIds.has(win.id)) fail(where + ': duplicate id')
    else windowIds.add(win.id)
    if (typeof win.kind !== 'string') fail(where + ': kind must be a string')
    if (typeof win.workspacePath !== 'string') fail(where + ': workspacePath must be a string')
    if (typeof win.workspaceKey !== 'string') fail(where + ': workspaceKey must be a string')
    if (typeof win.focused !== 'boolean') fail(where + ': focused must be a boolean')
    if (!win.geometry || !(Number(win.geometry.w) >= 0)) fail(where + ': geometry.w must be >= 0')
    if (!win.active || typeof win.active.sessionId !== 'string') fail(where + ': active.sessionId must be a string')
    if (!win.tabs || typeof win.tabs.visible !== 'boolean') fail(where + ': tabs.visible must be a boolean')
    else if (typeof win.tabs.rendered !== 'boolean') fail(where + ': tabs.rendered must be a boolean')
    else {
      if (win.tabs.visible && !(win.tabs.count > 0 || win.tabs.activeSessionId)) {
        fail(where + ': tabs visible without any session')
      }
      if (win.tabs.visible) tabBars += 1
      if (win.tabs.rendered) renderedTabs += 1
      const previous = tabsBySession.get(win.tabs.activeSessionId) || null
      if (previous && previous !== win.tabs.activeSessionId) fail(where + ': inconsistent active session')
    }

    if (!win.panels || typeof win.panels !== 'object') {
      fail(where + ': panels missing')
      continue
    }
    for (const kind of PANEL_IDS) {
      const panel = win.panels[kind]
      const panelWhere = where + ' panel ' + kind
      if (!panel || typeof panel !== 'object') {
        fail(panelWhere + ': missing')
        continue
      }
      if (panel.id !== kind) fail(panelWhere + ': id must be "' + kind + '"')
      if (typeof panel.hidden !== 'boolean') fail(panelWhere + ': hidden must be a boolean')
      if (!(Number(panel.width) >= 0)) fail(panelWhere + ': width must be >= 0')
      if (!(Number(panel.minWidth) >= 0)) fail(panelWhere + ': minWidth must be >= 0')
      if (!['dom', 'state', 'hidden'].includes(panel.widthSource)) fail(panelWhere + ': bad widthSource')
      const units = Array.isArray(panel.units) ? panel.units : null
      if (!units) {
        fail(panelWhere + ': units must be an array')
        continue
      }
      if (panel.unitCount !== units.length) fail(panelWhere + ': unitCount must equal units.length')
      if (
        !panel.hidden &&
        units.length > 0 &&
        panel.minWidth !== panelMinWidth(units, { splitter: snapshot.limits.unitSplitter })
      ) {
        fail(panelWhere + ': minWidth must be Σ unit min + splitters')
      }
      if (kind === 'ai' && !panel.hidden) {
        aiPanels += 1
        visibleAiUnits += units.length
        if (units.length === 0) fail(panelWhere + ': a visible AI panel needs at least one unit')
      }
      if (kind !== 'ai' && units.length > 1) fail(panelWhere + ': only one unit is allowed')
      let unitSum = 0
      for (const unit of units) {
        const unitWhere = panelWhere + ' unit ' + (unit && unit.id)
        if (!unit || typeof unit.id !== 'string' || unit.id === '') fail(unitWhere + ': missing id')
        if (!unit || typeof unit.kind !== 'string') fail(unitWhere + ': kind must be a string')
        if (unit && unit.kind !== kind) fail(unitWhere + ': kind must match its panel')
        if (!(Number(unit.width) >= 0)) fail(unitWhere + ': width must be >= 0')
        if (!(Number(unit.minWidth) > 0)) fail(unitWhere + ': minWidth must be > 0')
        if (!(Number(unit.widthShare) >= 0)) fail(unitWhere + ': widthShare must be >= 0')
        if (unit && unit.hidden !== Boolean(panel.hidden)) fail(unitWhere + ': unit.hidden must mirror panel.hidden')
        if (kind === 'ai') {
          aiUnits += 1
          unitSum += Number(unit.width) || 0
          if (!panel.hidden && unit.width > 0 && unit.width < unit.minWidth) {
            fail(unitWhere + ': width ' + unit.width + ' is below its ' + unit.minWidth + ' minimum')
          }
        }
      }
      if (!panel.hidden && snapshot.measured && panel.width > 0 && panel.widthSource === 'dom') {
        if (kind === 'ai') {
          const delta = Math.abs(panel.width - (unitSum + snapshot.limits.unitSplitter * Math.max(0, units.length - 1)))
          if (units.length > 1 && delta > 1)
            fail(panelWhere + ': measured panel width must equal Σ unit widths + splitters (Δ' + delta + ')')
          if (units.length === 1) {
            const single = Math.abs(panel.width - units[0].width)
            if (single > 1) fail(panelWhere + ': measured width must match its only unit (Δ' + single + ')')
          }
        }
      }
    }
  }

  const workspaces = Array.isArray(snapshot.workspaces) ? snapshot.workspaces : null
  if (!workspaces) fail('workspaces must be an array')
  const activeByWorkspace = new Map()
  for (const workspace of workspaces || []) {
    const where = 'workspace ' + (workspace && workspace.path)
    if (!workspace || typeof workspace.path !== 'string') fail(where + ': missing path')
    if (!Array.isArray(workspace.windows)) fail(where + ': windows must be an array')
    else {
      for (const id of workspace.windows) {
        if (!windowIds.has(id)) fail(where + ': references unknown window ' + id)
      }
      if (workspace.windowCount !== workspace.windows.length) fail(where + ': windowCount must equal windows.length')
    }
    if (typeof workspace.activeAiSessionId !== 'string') fail(where + ': activeAiSessionId must be a string')
    if (!(Number(workspace.maxAiUnits) > 0)) fail(where + ': maxAiUnits must be > 0')
    if (!workspace.sendQueue || typeof workspace.sendQueue !== 'object') fail(where + ': sendQueue missing')
    else {
      if (!(Number(workspace.sendQueue.pending) >= 0)) fail(where + ': sendQueue.pending must be >= 0')
      if (!Array.isArray(workspace.sendQueue.sessionIds)) fail(where + ': sendQueue.sessionIds must be an array')
    }
    if (workspace.visibleAiUnits > workspace.maxAiUnits) {
      fail(where + ': ' + workspace.visibleAiUnits + ' visible AI units exceed the limit of ' + workspace.maxAiUnits)
    }
    activeByWorkspace.set(workspace.activeAiSessionId, workspace)
  }
  for (const win of windows || []) {
    if (!win || !win.active) continue
    if (typeof win.active.sessionId !== 'string') {
      fail('window ' + win.id + ': active.sessionId must be a string')
    }
  }

  const totals = snapshot.totals
  if (!totals || typeof totals !== 'object') fail('totals missing')
  else {
    if (totals.windows !== (windows || []).length) fail('totals.windows must equal windows.length')
    if (totals.workspaces !== (workspaces || []).length) fail('totals.workspaces must equal workspaces.length')
    if (totals.aiUnits !== aiUnits) fail('totals.aiUnits must equal the AI unit count')
    if (totals.visibleAiUnits !== visibleAiUnits) fail('totals.visibleAiUnits must equal the visible AI unit count')
    if (totals.aiPanels !== aiPanels) fail('totals.aiPanels must equal the visible AI panel count')
    if (totals.tabs !== tabBars) fail('totals.tabs must equal the visible tab bar count')
    if (totals.renderedTabs !== renderedTabs) fail('totals.renderedTabs must equal the painted tab bar count')
  }

  const unusedWarn = warn
  void unusedWarn
  return { ok: errors.length === 0, errors, warnings }
}

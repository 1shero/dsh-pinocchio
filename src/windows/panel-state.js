// Canonical workspace -> window -> panel -> session-unit state (target state).
//
// This module is PURE DATA: no DOM access and no module-level mutable state.
// Layout math, comfort widths and resize/toggle rules live in `./panel-layout.js`
// so every consumer shares one authoritative calculation.
//
// Shape:
//   workspace ─┬─ window ─┬─ baseWidth      (user's baseline window width)
//              │          ├─ panels.ai      { hidden, width, preferredWidth, lastWidth, minWidth, units }
//              │          ├─ panels.files   { hidden, width, preferredWidth, lastWidth, minWidth, units }
//              │          └─ panels.preview { hidden, width, preferredWidth, lastWidth, minWidth, units }
//              ├─ activeAiSessionId (per workspace, shared by every window)
//              └─ sendQueue (per workspace, single in-flight FIFO)

import {
  DEFAULT_WINDOW_SIZE,
  MAX_AI_UNITS,
  MAX_AI_UNITS_LIMIT,
  MIN_AI_UNITS_LIMIT,
  PANEL_COMFORT_WIDTH,
  PANEL_IDS,
  PANEL_SPLITTER,
  UNIT_MIN_WIDTH,
  UNIT_SPLITTER,
  WINDOW_MIN,
  computePanelRatioWidths,
  normalizePanelOrderList,
  panelMinForUnits,
  preferredWidthOf,
  solvePanelWidths,
} from './panel-layout.js'

export {
  DEFAULT_WINDOW_SIZE,
  MAX_AI_UNITS,
  MAX_AI_UNITS_LIMIT,
  MIN_AI_UNITS_LIMIT,
  PANEL_COMFORT_WIDTH,
  PANEL_IDS,
  PANEL_SPLITTER,
  UNIT_MIN_WIDTH,
  UNIT_SPLITTER,
  WINDOW_MIN,
  computePanelRatioWidths,
}

/** Canonical state schema version written into `state.panelState`. */
export const PANEL_STATE_VERSION = 2

/**
 * Clicking inside an AI unit switches that window's active session & composer
 * target to the clicked unit.
 */
export const ACTIVATE_AI_ON_PANEL_CLICK = true

function toInt(value, fallback) {
  const number = Number(value)
  return Number.isFinite(number) ? Math.round(number) : fallback || 0
}

function text(value) {
  return value === undefined || value === null ? '' : String(value)
}

function splitterOf(options) {
  const splitter = options && options.splitter
  return Number.isFinite(Number(splitter)) ? Math.max(0, Math.round(Number(splitter))) : UNIT_SPLITTER
}

function unitMin(kind, options) {
  const custom = options && options.unitMinWidth ? options.unitMinWidth[kind] : undefined
  if (Number.isFinite(Number(custom)) && Number(custom) > 0) return Math.round(Number(custom))
  return UNIT_MIN_WIDTH[kind] || 0
}

// ---------------------------------------------------------------------------
// paths / workspace keys
// ---------------------------------------------------------------------------

/**
 * Workspace identity is the folder (case-insensitive on the target host),
 * independent of trailing separators. '' is the degenerate key of windows
 * without a folder (trash).
 */
export function normalizeWorkspaceKey(path) {
  return text(path).replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()
}

/** The workspace a window belongs to: its own folder path. */
function workspaceKeyOfWindow(win) {
  return win ? normalizeWorkspaceKey(win.path) : ''
}

/** Human-readable workspace path stored on the canonical window. */
function workspacePathOfWindow(win) {
  return win ? text(win.path) : ''
}

// ---------------------------------------------------------------------------
// width arithmetic (shared by the state, the runtime, the UI and the tests)
// ---------------------------------------------------------------------------

/** Minimum width of one panel: Σ unit minimums + one splitter per gap (§6.2). */
export function panelMinWidth(units, options) {
  return panelMinForUnits(units, options)
}

/** Widths -> shares that sum to 1 (a single unit is exactly 1). */
export function normalizeShares(units) {
  const list = Array.isArray(units) ? units : []
  if (list.length === 0) return []
  const widths = list.map((unit) => Math.max(0, Number(unit && unit.width) || 0))
  const total = widths.reduce((sum, width) => sum + width, 0)
  if (total <= 0) return list.map(() => 1 / list.length)
  return widths.map((width) => width / total)
}

/**
 * Distribute `panelWidth` over units by their stored widths (normalized into
 * shares), never going below each unit's minimum (§6.2). Returns integer widths
 * plus `overflow` (positive = the panel must grow to fit every minimum).
 */
export function rebalanceWidths(units, panelWidth, options) {
  const list = Array.isArray(units) ? units : []
  if (list.length === 0) return { widths: [], minWidth: 0, overflow: 0, sum: 0 }
  const splitter = splitterOf(options)
  const minWidth = panelMinWidth(list, options)
  const total = Math.max(0, Math.round(Number(panelWidth) || 0))
  const room = Math.max(0, total - splitter * (list.length - 1))
  const allowSqueeze = Boolean(options && options.allowProportionalSqueeze === true)
  const squeezeCap = allowSqueeze ? Math.max(0, Math.floor(room / list.length)) : Infinity
  const floorFor = (index) => {
    const canonical = Number(list[index].minWidth) || unitMin(list[index].kind, options)
    return allowSqueeze ? Math.min(canonical, squeezeCap) : canonical
  }
  const shares = normalizeShares(list)
  const raw = shares.map((share) => room * share)
  const widths = raw.map((width, index) => Math.max(floorFor(index), Math.round(width)))
  // Rounding can leave the sum one or two pixels away from `room`. Give the
  // slack to the widest unit so the rendered widths add up exactly.
  const delta = room - widths.reduce((sum, width) => sum + width, 0)
  let cursor = widths.indexOf(Math.max.apply(null, widths))
  if (cursor < 0) cursor = 0
  if (delta !== 0 && widths.length > 0) {
    widths[cursor] = Math.max(floorFor(cursor), widths[cursor] + delta)
  }
  const sum = widths.reduce((totalWidth, width) => totalWidth + width, 0)
  return { widths, minWidth, overflow: Math.max(0, sum - room), sum }
}

/**
 * Cancel one unit: the panel keeps its width and the remaining units absorb the
 * freed width proportionally to their current widths (§5.2, §6.4). Cancelling
 * the last unit returns an empty list — the caller hides the panel.
 */
export function absorbCancelledUnit(units, cancelId) {
  const list = Array.isArray(units) ? units : []
  const index = typeof cancelId === 'string' ? list.findIndex((unit) => unit && unit.id === cancelId) : cancelId
  if (!(index >= 0) || index >= list.length) return { units: list.map((unit) => ({ ...unit })), removed: null }
  const removed = list[index]
  const remaining = list.filter((_, position) => position !== index)
  if (remaining.length === 0) return { units: [], removed }
  const freed = Math.max(0, Number(removed && removed.width) || 0)
  const total = remaining.reduce((sum, unit) => sum + Math.max(0, Number(unit.width) || 0), 0)
  return {
    units: remaining.map((unit) => {
      const width = Math.max(0, Number(unit.width) || 0)
      const absorbed = total > 0 ? freed * (width / total) : freed / remaining.length
      return { ...unit, width: Math.round(width + absorbed) }
    }),
    removed,
  }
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
  const min = UNIT_MIN_WIDTH.ai
  return Number.isFinite(width) && width > 0 ? Math.round(width) : min
}

// ---------------------------------------------------------------------------
// factories
// ---------------------------------------------------------------------------

/** Default AI column view state carried by one session unit. */
export function emptyAiState() {
  return {
    sessionId: '',
    workspaceId: null,
    folderPath: '',
    following: false,
    cursor: 0,
    conv: null,
    busy: false,
    loading: false,
    error: null,
    model: '',
    effort: '',
    permission: '',
    optionsSynced: false,
    permissionSynced: false,
    pending: [],
    queue: [],
    queueSessionId: null,
    pendingInput: [],
    // Native PendingApproval/PendingQuestion carrier mirrored from uiSession.
    // It is intentionally non-serializable state (the carrier owns `answer()`),
    // so it is never written to a session log or a settings file.
    nativePending: null,
    direct: false,
    directState: 'poll',
    directError: '',
    pendingUserScroll: false,
    idleRounds: 0,
    slashCatalog: null,
    slashCaret: -1,
    slashSeq: 0,
    slashPending: '',
    slashNotified: false,
    sendMode: 'queue',
  }
}

/** One AI session unit. */
export function createAiUnit(input) {
  const options = input || {}
  const width = Math.max(0, toInt(options.width, 0))
  const hidden = Boolean(options.hidden)
  const minWidth = Number.isFinite(Number(options.minWidth)) ? Math.round(Number(options.minWidth)) : UNIT_MIN_WIDTH.ai
  const sessionId = text(options.sessionId)
  // The unit's AI view mirrors the canonical session id; every other field of
  // the view (conversation, pending rows, transport flags) belongs to the unit.
  const ai = Object.assign(emptyAiState(), options.ai || {})
  if (sessionId) ai.sessionId = sessionId
  if (!text(ai.folderPath) && text(options.folderPath)) ai.folderPath = text(options.folderPath)
  return {
    id: text(options.id),
    kind: 'ai',
    sessionId,
    title: text(options.title),
    hostWindowId: text(options.hostWindowId),
    width: hidden ? 0 : width,
    widthShare: hidden ? 0 : Number.isFinite(Number(options.widthShare)) ? Number(options.widthShare) : 0,
    lastWidth: width,
    lastShare: Number.isFinite(Number(options.lastShare)) ? Number(options.lastShare) : 0,
    minWidth,
    hidden,
    ai,
  }
}

/** One file or preview unit (exactly one per window). */
export function createPanelUnit(kind, input) {
  const options = input || {}
  const width = Math.max(0, toInt(options.width, 0))
  const hidden = Boolean(options.hidden)
  return {
    id: text(options.id) || text(options.windowId) + ':' + kind,
    kind,
    width: hidden ? 0 : width,
    widthShare: 1,
    lastWidth: width,
    lastShare: 1,
    minWidth: unitMin(kind, null),
    hidden,
    ...(kind === 'files'
      ? { path: text(options.path), folderPath: text(options.folderPath) }
      : { path: text(options.path), name: text(options.name), previewKind: text(options.previewKind) }),
  }
}

function emptyPanel(id, hidden, minWidth, preferredWidth) {
  const preferred = Math.max(UNIT_MIN_WIDTH[id] || 0, toInt(preferredWidth, PANEL_COMFORT_WIDTH[id] || 0))
  return {
    id,
    hidden,
    width: 0,
    preferredWidth: preferred,
    lastWidth: preferred,
    minWidth,
    units: [],
  }
}

/**
 * Canonical state of one window. New windows open with the file panel only:
 * the AI panel is hidden and has no unit until a session is attached, the
 * preview panel is hidden. Every panel tracks its own `preferredWidth`
 * initialized to `PANEL_COMFORT_WIDTH`.
 */
export function createWindowState(win, options) {
  const settings = options || {}
  const filesVisible = settings.filesVisible !== false
  const windowWidth = Math.max(0, toInt(win && win.w, DEFAULT_WINDOW_SIZE.w))
  const filesWidth = filesVisible ? Math.max(UNIT_MIN_WIDTH.files, toInt(settings.filesWidth, windowWidth)) : 0
  const filesPreferred = Math.max(UNIT_MIN_WIDTH.files, toInt(settings.filesPreferredWidth, PANEL_COMFORT_WIDTH.files))
  const aiUnit = settings.aiUnit || null
  const aiWidth = aiUnit ? Math.max(UNIT_MIN_WIDTH.ai, toInt(aiUnit.width, PANEL_COMFORT_WIDTH.ai)) : 0
  const aiPreferred = aiUnit
    ? aiWidth
    : Math.max(UNIT_MIN_WIDTH.ai, toInt(settings.aiWidth || settings.aiPreferredWidth, PANEL_COMFORT_WIDTH.ai))
  const previewPreferred = Math.max(
    UNIT_MIN_WIDTH.preview,
    toInt(settings.previewWidth || settings.previewPreferredWidth, PANEL_COMFORT_WIDTH.preview),
  )

  const panels = {
    ai: emptyPanel('ai', !aiUnit, 0, aiPreferred),
    files: {
      ...emptyPanel('files', !filesVisible, UNIT_MIN_WIDTH.files, filesPreferred),
      width: filesWidth,
      units: [
        createPanelUnit('files', {
          windowId: text(win && win.id),
          width: filesWidth,
          hidden: !filesVisible,
          path: text(win && win.path),
          folderPath: text(win && win.path),
        }),
      ],
    },
    preview: {
      ...emptyPanel('preview', true, UNIT_MIN_WIDTH.preview, previewPreferred),
      units: [
        createPanelUnit('preview', {
          windowId: text(win && win.id),
          hidden: true,
        }),
      ],
    },
  }
  if (aiUnit) {
    const unit = { ...aiUnit, hostWindowId: text(win && win.id) }
    unit.width = aiWidth
    unit.lastWidth = aiWidth
    unit.widthShare = 1
    unit.lastShare = 1
    unit.hidden = false
    panels.ai = {
      id: 'ai',
      hidden: false,
      width: aiWidth,
      preferredWidth: aiWidth,
      lastWidth: aiWidth,
      minWidth: UNIT_MIN_WIDTH.ai,
      units: [unit],
    }
  }
  const explicitActive =
    settings.activeAiSessionId === null || settings.activeAiSessionId === undefined
      ? null
      : text(settings.activeAiSessionId)
  return {
    id: text(win && win.id),
    kind: text(win && win.kind) || 'folder',
    workspaceKey: workspaceKeyOfWindow(win),
    workspacePath: workspacePathOfWindow(win),
    activeAiSessionId: explicitActive,
    newSessionMode: Boolean(settings.newSessionMode),
    panelOrder: normalizePanelOrder(settings.panelOrder),
    baseWidth: Math.max(WINDOW_MIN.w, toInt(settings.baseWidth, windowWidth || DEFAULT_WINDOW_SIZE.w)),
    geometry: {
      x: toInt(win && win.x, 0),
      y: toInt(win && win.y, 0),
      w: windowWidth,
      h: Math.max(0, toInt(win && win.h, DEFAULT_WINDOW_SIZE.h)),
    },
    panels,
  }
}

/** Panel order is a window-level layout choice; it lives on the canonical window. */
export function normalizePanelOrder(order) {
  return normalizePanelOrderList(order)
}

// ---------------------------------------------------------------------------
// state lookups
// ---------------------------------------------------------------------------

/** Fresh canonical store value. */
export function emptyPanelState() {
  return { version: PANEL_STATE_VERSION, windows: {}, active: {}, queues: {} }
}

export function windowStateOf(state, windowId) {
  const windows = state && state.windows ? state.windows : {}
  return windows[text(windowId)] || null
}

/** The units of one panel (empty array when missing). */
export function panelUnits(panel) {
  return panel && Array.isArray(panel.units) ? panel.units : []
}

/** Visible AI units across every window of a workspace. */
export function visibleAiUnitsOf(state, workspaceKey) {
  const key = text(workspaceKey)
  const units = []
  for (const id of Object.keys(state && state.windows ? state.windows : {})) {
    const win = state.windows[id]
    if (!win || win.workspaceKey !== key) continue
    const panel = win.panels && win.panels.ai
    if (!panel || panel.hidden) continue
    for (const unit of panelUnits(panel)) units.push(unit)
  }
  return units
}

// ---------------------------------------------------------------------------
// panel / unit mutations (pure; the runtime stores the returned state)
// ---------------------------------------------------------------------------

function withPanel(windowState, panelId, panel) {
  return {
    ...windowState,
    panels: { ...windowState.panels, [panelId]: panel },
  }
}

function applySingleUnitPanel(panel, width, options) {
  const unit = panelUnits(panel)[0] || null
  const transient = Boolean(options && options.transient)
  const minWidth = UNIT_MIN_WIDTH[panel.id] || 0
  const safeWidth = Math.max(minWidth, Math.round(Number(width) || 0))
  const prevPreferred = Math.max(
    minWidth,
    toInt(panel.preferredWidth || panel.lastWidth, PANEL_COMFORT_WIDTH[panel.id] || safeWidth),
  )
  const preferredWidth = transient ? prevPreferred : safeWidth
  return {
    ...panel,
    width: safeWidth,
    preferredWidth,
    lastWidth: preferredWidth,
    minWidth,
    units: unit
      ? [
          {
            ...unit,
            width: safeWidth,
            widthShare: 1,
            lastWidth: transient ? unit.lastWidth || safeWidth : safeWidth,
            lastShare: 1,
            hidden: false,
          },
        ]
      : [],
  }
}

/**
 * Set one panel's width (AI: distributes across units by share).
 * Pass `{ transient: true }` when painting constrained/solo layouts so
 * `preferredWidth` (and `lastWidth`) stays intact.
 */
export function setPanelWidth(windowState, panelId, width, options) {
  const panel = windowState && windowState.panels ? windowState.panels[panelId] : null
  if (!panel || panel.hidden) return windowState
  const transient = Boolean(options && options.transient)
  if (panelId !== 'ai') return withPanel(windowState, panelId, applySingleUnitPanel(panel, width, options))
  const units = panelUnits(panel)
  if (units.length === 0) {
    const safeWidth = Math.max(0, Math.round(Number(width) || 0))
    const prevPreferred = Math.max(
      UNIT_MIN_WIDTH.ai,
      toInt(panel.preferredWidth || panel.lastWidth, PANEL_COMFORT_WIDTH.ai),
    )
    const preferredWidth = transient ? prevPreferred : Math.max(UNIT_MIN_WIDTH.ai, safeWidth)
    return withPanel(windowState, 'ai', {
      ...panel,
      width: safeWidth,
      preferredWidth,
      lastWidth: preferredWidth,
      minWidth: 0,
    })
  }
  const minWidth = panelMinWidth(units)
  const target = Math.max(minWidth, Math.round(Number(width) || 0))
  const prevPreferred = Math.max(minWidth, toInt(panel.preferredWidth || panel.lastWidth, PANEL_COMFORT_WIDTH.ai))
  const preferredWidth = transient ? prevPreferred : target
  // When restoring/refitting transiently, rebalance from remembered unit shares
  // (lastWidth) so temporary compression never permanently skews unit ratios.
  const shareSource = transient
    ? units.map((unit) => ({ ...unit, width: Number(unit.lastWidth) > 0 ? unit.lastWidth : unit.width }))
    : units
  const fitted = rebalanceWidths(shareSource, target)
  const room = Math.max(0, target - UNIT_SPLITTER * (units.length - 1))
  const nextUnits = units.map((unit, index) => {
    const share = room > 0 ? fitted.widths[index] / room : 1 / units.length
    return {
      ...unit,
      width: fitted.widths[index],
      widthShare: share,
      lastWidth: transient
        ? Number(unit.lastWidth) > 0
          ? unit.lastWidth
          : fitted.widths[index]
        : fitted.widths[index],
      lastShare: transient ? (Number(unit.lastShare) > 0 ? unit.lastShare : share) : share,
      hidden: false,
    }
  })
  return withPanel(windowState, 'ai', {
    ...panel,
    width: target,
    preferredWidth,
    lastWidth: preferredWidth,
    minWidth,
    units: nextUnits,
  })
}

/** Update multiple visible panel widths in one atomic window-state write. */
export function setPanelWidths(windowState, widthsById, options) {
  if (!windowState || !widthsById || typeof widthsById !== 'object') return windowState
  let next = windowState
  for (const id of PANEL_IDS) {
    if (Object.prototype.hasOwnProperty.call(widthsById, id)) {
      const value = Number(widthsById[id])
      if (Number.isFinite(value) && value > 0) {
        next = setPanelWidth(next, id, value, options)
      }
    }
  }
  return next
}

/** Update the window's solo/baseline width without touching `preferredWidth`. */
export function setWindowBaseWidth(windowState, baseWidth) {
  if (!windowState) return windowState
  const nextBase = Math.max(WINDOW_MIN.w, Math.round(Number(baseWidth) || DEFAULT_WINDOW_SIZE.w))
  if (windowState.baseWidth === nextBase) return windowState
  return { ...windowState, baseWidth: nextBase }
}

/** Hide a panel: freeze its `preferredWidth` so showing it restores the layout. */
export function hidePanel(windowState, panelId) {
  const panel = windowState && windowState.panels ? windowState.panels[panelId] : null
  if (!panel || panel.hidden) return windowState
  const preservedPreferred = preferredWidthOf(windowState, panelId)
  const units = panelUnits(panel).map((unit) => ({
    ...unit,
    lastWidth: unit.lastWidth || unit.width,
    lastShare: unit.lastShare || unit.widthShare,
    width: 0,
    widthShare: 0,
    hidden: true,
  }))
  return withPanel(windowState, panelId, {
    ...panel,
    hidden: true,
    width: 0,
    preferredWidth: preservedPreferred,
    lastWidth: preservedPreferred,
    minWidth: 0,
    units,
  })
}

/** Show a panel; restores `preferredWidth` (or `width` / comfort width fallback). */
export function showPanel(windowState, panelId, width) {
  const panel = windowState && windowState.panels ? windowState.panels[panelId] : null
  if (!panel || !panel.hidden) return windowState
  const storedRaw = Number(panel.preferredWidth) > 0 ? Number(panel.preferredWidth) : Number(panel.lastWidth)
  const fallback = Number(width) > 0 ? Number(width) : PANEL_COMFORT_WIDTH[panelId] || 0
  const chosen = storedRaw > 0 ? storedRaw : fallback
  if (panelId !== 'ai') {
    const target = Math.max(UNIT_MIN_WIDTH[panelId] || 0, toInt(chosen))
    return withPanel(windowState, panelId, applySingleUnitPanel({ ...panel, hidden: false }, target))
  }
  const units = panelUnits(panel)
  if (units.length === 0) {
    const target = Math.max(UNIT_MIN_WIDTH.ai, toInt(chosen, PANEL_COMFORT_WIDTH.ai))
    return withPanel(windowState, 'ai', {
      ...panel,
      hidden: false,
      width: target,
      preferredWidth: target,
      lastWidth: target,
      minWidth: 0,
    })
  }
  const minWidth = panelMinWidth(units)
  const target = Math.max(minWidth, toInt(chosen, minWidth))
  const shareSource = units.map((unit) => ({
    ...unit,
    width: Number(unit.lastWidth) > 0 ? unit.lastWidth : unit.width,
  }))
  const fitted = rebalanceWidths(shareSource, target)
  const room = Math.max(0, target - UNIT_SPLITTER * (units.length - 1))
  return withPanel(windowState, 'ai', {
    ...panel,
    hidden: false,
    width: target,
    preferredWidth: target,
    lastWidth: target,
    minWidth,
    units: units.map((unit, index) => ({
      ...unit,
      width: fitted.widths[index],
      widthShare: room > 0 ? fitted.widths[index] / room : 1 / units.length,
      lastWidth: fitted.widths[index],
      lastShare: room > 0 ? fitted.widths[index] / room : 1 / units.length,
      hidden: false,
    })),
  })
}

/**
 * Append one AI unit. The panel grows by the new unit's width + one splitter
 * (§5.1); existing units keep their widths.
 */
export function addAiUnit(windowState, unit, options) {
  void options
  const panel = windowState && windowState.panels ? windowState.panels.ai : null
  if (!panel) return windowState
  const units = panelUnits(panel)
  const hadUnits = units.length > 0
  if (hadUnits && units.some((entry) => entry.sessionId && entry.sessionId === unit.sessionId)) {
    return windowState
  }
  const width = Math.max(UNIT_MIN_WIDTH.ai, toInt(unit.width || unit.lastWidth, PANEL_COMFORT_WIDTH.ai))
  const nextUnit = {
    ...unit,
    hostWindowId: windowState.id,
    width,
    lastWidth: width,
    widthShare: 0,
    lastShare: 0,
    hidden: false,
    minWidth: UNIT_MIN_WIDTH.ai,
  }
  const nextUnits = units.concat([nextUnit])
  const target = panel.hidden
    ? width
    : hadUnits
      ? Math.max(panel.width, panelMinWidth(units)) + width + UNIT_SPLITTER
      : width
  const room = Math.max(0, target - UNIT_SPLITTER * (nextUnits.length - 1))
  const totalWidth = nextUnits.reduce((sum, entry) => sum + Math.max(0, entry.width), 0) || target
  const next = nextUnits.map((entry) => {
    const own = Math.max(UNIT_MIN_WIDTH.ai, entry.width || 0)
    return {
      ...entry,
      width: own,
      lastWidth: own,
      widthShare: totalWidth > 0 ? own / totalWidth : 1 / nextUnits.length,
      lastShare: totalWidth > 0 ? own / totalWidth : 1 / nextUnits.length,
      hidden: false,
    }
  })
  distributeToRoom(next, room)
  return withPanel(windowState, 'ai', {
    ...panel,
    hidden: false,
    width: target,
    preferredWidth: target,
    lastWidth: target,
    minWidth: panelMinWidth(next),
    units: next,
  })
}

/** Write integer widths that add up to `room` while respecting each minimum. */
function distributeToRoom(units, room) {
  let sum = units.reduce((total, unit) => total + unit.width, 0)
  let guard = 0
  while (sum !== room && units.length > 0 && guard < 200) {
    guard += 1
    const delta = room - sum
    const step = delta > 0 ? 1 : -1
    const index = units
      .map((unit, position) => ({ position, width: unit.width }))
      .filter((entry) => step > 0 || units[entry.position].width + step >= units[entry.position].minWidth)
      .sort((a, b) => (step > 0 ? b.width - a.width : a.width - b.width))[0]
    if (!index) break
    const unit = units[index.position]
    unit.width = Math.max(unit.minWidth, unit.width + step)
    sum += step
  }
  const total = units.reduce((acc, unit) => acc + unit.width, 0)
  for (const unit of units) {
    unit.widthShare = total > 0 ? unit.width / total : 1 / units.length
    unit.lastWidth = unit.width
    unit.lastShare = unit.widthShare
  }
  return units
}

/** Move one unit to another window (independent window pop-out is a MOVE). */
export function moveAiUnit(fromState, toState, unitId) {
  const unit = findUnitInWindowState(fromState, unitId)
  if (!unit) return { from: fromState, to: toState, unit: null }
  const source = removeAiUnit(fromState, unitId)
  const targetPanel = toState.panels.ai
  const width = Math.max(UNIT_MIN_WIDTH.ai, unit.width || unit.lastWidth || PANEL_COMFORT_WIDTH.ai)
  const moved = {
    ...unit,
    hostWindowId: toState.id,
    width,
    lastWidth: width,
    widthShare: 1,
    lastShare: 1,
    hidden: false,
  }
  const nextTarget = {
    ...withPanel(toState, 'ai', {
      ...targetPanel,
      hidden: false,
      width,
      preferredWidth: width,
      lastWidth: width,
      minWidth: UNIT_MIN_WIDTH.ai,
      units: [moved],
    }),
    activeAiSessionId: text(moved.sessionId),
  }
  return { from: source, to: nextTarget, unit: moved }
}

/** Find one AI unit inside one window state. */
export function findUnitInWindowState(windowState, unitId) {
  const wanted = text(unitId)
  for (const unit of panelUnits(windowState && windowState.panels && windowState.panels.ai)) {
    if (unit.id === wanted) return unit
  }
  return null
}

/**
 * Remove one AI unit and let the remaining units absorb its width (§5.2/§6.4).
 * The panel width is preserved unless this was the last unit, in which case the
 * panel is hidden (its `preferredWidth` is remembered for later restore).
 */
export function removeAiUnit(windowState, unitId) {
  const panel = windowState && windowState.panels ? windowState.panels.ai : null
  if (!panel) return windowState
  const units = panelUnits(panel)
  const target = units.find((unit) => unit && unit.id === text(unitId)) || null
  if (!target) return windowState
  const remaining = units.filter((unit) => unit !== target)
  if (remaining.length === 0) {
    const hidden = hidePanel(windowState, 'ai')
    return withPanel(hidden, 'ai', { ...hidden.panels.ai, units: [] })
  }
  const room = Math.max(0, panel.width - UNIT_SPLITTER * (remaining.length - 1))
  const total = remaining.reduce((sum, unit) => sum + Math.max(0, unit.width), 0)
  const freed = Math.max(0, target.width)
  const nextUnits = remaining.map((unit) => {
    const width = Math.max(0, unit.width)
    const absorbed = total > 0 ? freed * (width / total) : freed / remaining.length
    return { ...unit, width: Math.max(UNIT_MIN_WIDTH.ai, Math.round(width + absorbed)) }
  })
  distributeToRoom(nextUnits, room)
  const nextState = withPanel(windowState, 'ai', {
    ...panel,
    preferredWidth: panel.width,
    lastWidth: panel.width,
    minWidth: panelMinWidth(nextUnits),
    units: nextUnits,
  })
  if (
    windowState.activeAiSessionId !== null &&
    windowState.activeAiSessionId !== undefined &&
    text(windowState.activeAiSessionId) === text(target.sessionId)
  ) {
    nextState.activeAiSessionId = text(nextUnits[0] && nextUnits[0].sessionId)
  }
  return nextState
}

/** Replace the whole unit list (used after a view-state switch). */
export function setAiUnits(windowState, units) {
  const panel = windowState && windowState.panels ? windowState.panels.ai : null
  if (!panel) return windowState
  return withPanel(windowState, 'ai', { ...panel, units })
}

// ---------------------------------------------------------------------------
// window-level layout (rendering + resize + splitters)
// ---------------------------------------------------------------------------

function panelVisible(windowState, id) {
  const panel = windowState && windowState.panels ? windowState.panels[id] : null
  if (!panel || panel.hidden) return false
  if (id === 'ai') return panelUnits(panel).length > 0
  return true
}

function panelRenderable(available, id) {
  return !available || typeof available !== 'object' || available[id] !== false
}

/** Which of the three panels this Host can render at all. */
export function panelAvailability(info) {
  const source = info && typeof info === 'object' ? info : null
  return {
    ai: Boolean(source && source.ai !== false),
    files: true,
    preview: Boolean(source && source.preview === true),
  }
}

/**
 * Visible panels in canonical order, minus panels this Host cannot render.
 */
export function visiblePanelOrder(windowState, available) {
  const source = windowState && typeof windowState === 'object' ? windowState : null
  const order =
    source && Array.isArray(source.order)
      ? source.order.slice()
      : normalizePanelOrder(source ? source.panelOrder : null).filter((id) => panelVisible(source, id))
  return order.filter((id) => PANEL_IDS.indexOf(id) >= 0 && panelRenderable(available, id))
}

/** May this visible panel be hidden? */
export function canHideVisiblePanel(windowState, panelId, available) {
  const order = visiblePanelOrder(windowState, available)
  return order.length > 1 && order.indexOf(text(panelId)) >= 0
}

/** Effective rendered widths of one window, delegated to `solvePanelWidths`. */
export function fitPanels(windowState, windowWidth, options) {
  const solved = solvePanelWidths(windowState, windowWidth, options)
  return {
    order: solved.order,
    widths: solved.widths,
    mins: solved.mins,
    splitters: solved.splitters,
    minWidth: solved.minWidth,
    windowWidth: solved.windowWidth,
    overflow: solved.overflow,
    squeezed: Boolean(solved.squeezed),
    filler: solved.filler,
  }
}

/**
 * Minimum window width that keeps every visible unit at its minimum (§6.3).
 */
export function windowMinWidth(windowState, available) {
  const layout = fitPanels(windowState, WINDOW_MIN.w, { available })
  const needed = layout.minWidth + 8
  return Math.max(WINDOW_MIN.w, needed)
}

/**
 * Apply a window width transiently across ALL visible panels (updating rendered
 * `width` from `solvePanelWidths` without altering any panel's `preferredWidth`).
 */
export function applyWindowWidth(windowState, windowWidth, available, extraOptions) {
  const layout = fitPanels(windowState, windowWidth, Object.assign({ available }, extraOptions || null))
  let next = windowState
  for (const id of layout.order) {
    next = setPanelWidth(next, id, layout.widths[id], { transient: true })
  }
  return { state: next, layout }
}

/** Set the panel order of one window. */
export function setPanelOrder(windowState, order) {
  return { ...windowState, panelOrder: normalizePanelOrder(order) }
}

// ---------------------------------------------------------------------------
// workspace registry
// ---------------------------------------------------------------------------

export function queueSummary(queue) {
  const state = queue && typeof queue === 'object' ? queue : null
  const inFlight = state && state.inFlight ? state.inFlight : null
  const pending = state && Array.isArray(state.pending) ? state.pending : []
  const sessionIds = []
  const add = (value) => {
    const id = text(value)
    if (id && sessionIds.indexOf(id) < 0) sessionIds.push(id)
  }
  if (inFlight) add(inFlight.sessionId)
  for (const entry of pending) add(entry && entry.sessionId)
  return {
    inFlight: Boolean(inFlight),
    inFlightId: inFlight ? text(inFlight.id) : '',
    inFlightSessionId: inFlight ? text(inFlight.sessionId) : '',
    pending: pending.length,
    queued: pending.length,
    sessionIds,
  }
}

/**
 * Merge canonical window states into a workspace registry keyed by workspace
 * key. `activeByKey` is the canonical active map; `queues` the canonical queue
 * mirror. Windows are grouped by normalized folder path.
 */
export function buildWorkspaceRegistry(windowStates, options) {
  const settings = options || {}
  const activeByKey = settings.activeByKey && typeof settings.activeByKey === 'object' ? settings.activeByKey : {}
  const queues = settings.queues && typeof settings.queues === 'object' ? settings.queues : {}
  const list = Array.isArray(windowStates) ? windowStates.filter(Boolean) : []
  const registry = {}
  for (const state of list) {
    const key = text(state.workspaceKey)
    let workspace = registry[key]
    if (!workspace) {
      workspace = {
        key,
        path: text(state.workspacePath),
        windows: [],
        windowCount: 0,
        activeAiSessionId: '',
        visibleAiUnits: 0,
        maxAiUnits: Number.isFinite(Number(settings.maxAiUnits)) ? Number(settings.maxAiUnits) : MAX_AI_UNITS,
        sendQueue: queueSummary(queues[key]),
      }
      registry[key] = workspace
    }
    workspace.windows.push(state.id)
    workspace.windowCount += 1
    if (typeof state.activeAiSessionId === 'string' && state.activeAiSessionId) {
      workspace.activeAiSessionId = state.activeAiSessionId
    } else if (state.activeAiSessionId === '' && !workspace.activeAiSessionId) {
      workspace._explicitEmpty = true
    }
    const panel = state.panels && state.panels.ai
    if (panel && !panel.hidden) workspace.visibleAiUnits += panelUnits(panel).length
  }
  for (const key of Object.keys(registry)) {
    const workspace = registry[key]
    if (!workspace.activeAiSessionId && !workspace._explicitEmpty) {
      const stored = activeByKey[key]
      workspace.activeAiSessionId = typeof stored === 'string' ? stored : ''
    }
    delete workspace._explicitEmpty
    workspace.sendQueue = queueSummary(queues[key])
  }
  return registry
}

// ---------------------------------------------------------------------------
// validation (runtime debug assert + Node tests)
// ---------------------------------------------------------------------------

/** Structural check of one canonical state. Returns `{ ok, errors }`. */
export function validatePanelState(state) {
  const errors = []
  const fail = (message) => errors.push(message)
  if (!state || typeof state !== 'object') return { ok: false, errors: ['state is not an object'] }
  if (state.version !== PANEL_STATE_VERSION) fail('version must be ' + PANEL_STATE_VERSION)
  const windows = state.windows && typeof state.windows === 'object' ? state.windows : null
  if (!windows) fail('windows must be an object')
  const active = state.active && typeof state.active === 'object' ? state.active : {}
  const queues = state.queues && typeof state.queues === 'object' ? state.queues : {}
  const windowCount = Object.keys(windows || {}).length
  for (const id of Object.keys(windows || {})) {
    const stateWindow = windows[id]
    const where = 'window ' + id
    if (!stateWindow || stateWindow.id !== id) fail(where + ': id mismatch')
    if (typeof stateWindow.workspaceKey !== 'string') fail(where + ': workspaceKey must be a string')
    if (
      stateWindow.activeAiSessionId !== undefined &&
      stateWindow.activeAiSessionId !== null &&
      typeof stateWindow.activeAiSessionId !== 'string'
    ) {
      fail(where + ': activeAiSessionId must be a string or null')
    }
    if (stateWindow.newSessionMode !== undefined && typeof stateWindow.newSessionMode !== 'boolean') {
      fail(where + ': newSessionMode must be a boolean')
    }
    if (!stateWindow.panels || typeof stateWindow.panels !== 'object') {
      fail(where + ': panels missing')
      continue
    }
    for (const kind of PANEL_IDS) {
      const panel = stateWindow.panels[kind]
      const panelWhere = where + ' panel ' + kind
      if (!panel || panel.id !== kind) {
        fail(panelWhere + ': missing or wrong id')
        continue
      }
      if (typeof panel.hidden !== 'boolean') fail(panelWhere + ': hidden must be a boolean')
      if (!(Number(panel.width) >= 0)) fail(panelWhere + ': width must be >= 0')
      if (!(Number(panel.minWidth) >= 0)) fail(panelWhere + ': minWidth must be >= 0')
      const units = Array.isArray(panel.units) ? panel.units : null
      if (!units) {
        fail(panelWhere + ': units must be an array')
        continue
      }
      if (!panel.hidden && panel.width === 0 && units.length > 0) fail(panelWhere + ': visible panel has zero width')
      if (!panel.hidden && panel.minWidth !== panelMinWidth(units)) {
        fail(panelWhere + ': minWidth must equal Σ unit min + splitters')
      }
      if (kind === 'ai') {
        if (!panel.hidden && units.length === 0) fail(panelWhere + ': visible AI panel needs a unit')
        if (panel.hidden && units.length > 0 && units.some((unit) => !unit.hidden)) {
          fail(panelWhere + ': hidden panel must hide its units')
        }
        if (units.length > 1) {
          const room = Math.max(0, panel.width - UNIT_SPLITTER * (units.length - 1))
          const sum = units.reduce((total, unit) => total + (Number(unit.width) || 0), 0)
          if (!panel.hidden && sum !== room) fail(panelWhere + ': unit widths must add up to the panel inner room')
        }
      } else if (units.length > 1) {
        fail(panelWhere + ': only one unit is allowed for ' + kind)
      }
      const ids = new Set()
      for (const unit of units) {
        const unitWhere = panelWhere + ' unit ' + (unit && unit.id)
        if (!unit || typeof unit.id !== 'string' || unit.id === '') fail(unitWhere + ': missing id')
        else if (ids.has(unit.id)) fail(unitWhere + ': duplicate id')
        else ids.add(unit.id)
        if (unit && unit.kind !== kind) fail(unitWhere + ': kind must match its panel')
        if (!(Number(unit && unit.width) >= 0)) fail(unitWhere + ': width must be >= 0')
        if (!(Number(unit && unit.widthShare) >= 0)) fail(unitWhere + ': widthShare must be >= 0')
        if (!(Number(unit && unit.minWidth) > 0)) fail(unitWhere + ': minWidth must be > 0')
        if (unit && !panel.hidden && !unit.hidden && unit.width > 0 && unit.width < unit.minWidth) {
          fail(unitWhere + ': width below minWidth')
        }
        if (unit && unit.hidden !== Boolean(panel.hidden)) fail(unitWhere + ': unit.hidden must mirror panel.hidden')
      }
    }
  }
  for (const key of Object.keys(active)) {
    if (typeof active[key] !== 'string') fail('active[' + key + '] must be a string')
    if (windowCount > 0 && !Object.keys(windows || {}).some((id) => windows[id].workspaceKey === key)) {
      fail('active[' + key + '] has no window')
    }
  }
  for (const key of Object.keys(queues)) {
    const queue = queues[key]
    if (!queue || typeof queue !== 'object') fail('queues[' + key + '] must be an object')
    else {
      if (queue.inFlight !== null && typeof queue.inFlight !== 'object')
        fail('queues[' + key + '].inFlight must be null or an object')
      if (!Array.isArray(queue.pending)) fail('queues[' + key + '].pending must be an array')
    }
  }
  return { ok: errors.length === 0, errors }
}

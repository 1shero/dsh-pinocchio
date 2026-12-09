// Canonical store for the workspace -> window -> panel -> session-unit panelState.
//
// `state.panelState` is the single source of truth for:
//   - which windows belong to which workspace (derived from the window folder);
//   - each window's panel order, baseWidth and the three panels (ai / files / preview),
//     including their hidden flag, rendered width, preferredWidth and minimum width;
//   - the AI units of every window and their bound sessions + AI view state;
//   - the workspace-level active AI session;
//   - the workspace-level send queue mirror.
//
// No module-level mutable state: the unit index and counters live in this
// instance's closure. The store itself is injected.
import { isPathUnder } from '../core/paths.js'
import {
  ACTIVATE_AI_ON_PANEL_CLICK,
  DEFAULT_WINDOW_SIZE,
  MAX_AI_UNITS,
  PANEL_COMFORT_WIDTH,
  PANEL_SPLITTER,
  PANEL_STATE_VERSION,
  UNIT_MIN_WIDTH,
  UNIT_SPLITTER,
  WINDOW_MIN,
  addAiUnit as addAiUnitState,
  applyWindowWidth as applyWindowWidthState,
  buildWorkspaceRegistry,
  canAddAiUnit,
  createAiUnit,
  createPanelUnit,
  createWindowState,
  emptyAiState,
  emptyPanelState,
  findUnitInWindowState,
  fitPanels,
  hidePanel,
  moveAiUnit as moveAiUnitState,
  normalizePanelOrder,
  normalizeWorkspaceKey,
  panelMinWidth,
  panelUnits,
  queueSummary,
  rebalanceWidths,
  removeAiUnit as removeAiUnitState,
  setAiUnits,
  setPanelOrder as setPanelOrderState,
  setPanelWidth as setPanelWidthState,
  setPanelWidths as setPanelWidthsState,
  setWindowBaseWidth as setWindowBaseWidthState,
  showPanel as showPanelState,
  validatePanelState,
  visibleAiUnitsOf,
  windowMinWidth as windowMinWidthState,
  windowStateOf,
} from './panel-state.js'
import { planPanelToggle } from './panel-layout.js'

function text(value) {
  return value === undefined || value === null ? '' : String(value)
}

function cloneState(panelState) {
  return {
    version: PANEL_STATE_VERSION,
    windows: Object.assign({}, panelState.windows),
    active: Object.assign({}, panelState.active),
    queues: Object.assign({}, panelState.queues),
  }
}

/** Width the AI panel restores to when it was never customized before. */
export function defaultAiWidth() {
  return PANEL_COMFORT_WIDTH.ai
}

/** Width the preview panel restores to when it was never customized before. */
function defaultPreviewWidth() {
  return PANEL_COMFORT_WIDTH.preview
}

/**
 * @param {object} deps
 * @param {() => object} deps.getState
 * @param {(next: object) => void} deps.patch store writer (`{ panelState }`)
 * @param {() => number} [deps.maxAiUnits] live setting (default 4)
 * @param {() => boolean} [deps.previewAvailable] Host preview capability
 * @param {() => object} [deps.availablePanels] `panelAvailability()` map
 * @param {(path: string) => boolean} [deps.isWorkspaceRoot] whether a path is a registered workspace root
 * @param {(path: string) => string} [deps.resolveWorkspaceRoot] resolve nearest ancestor registered workspace root (or fallback path)
 */
export function createPanelRuntime(deps) {
  const getState = typeof deps.getState === 'function' ? deps.getState : () => ({})
  const patch = typeof deps.patch === 'function' ? deps.patch : () => undefined
  const maxAiUnits = typeof deps.maxAiUnits === 'function' ? deps.maxAiUnits : () => MAX_AI_UNITS
  const previewAvailable = typeof deps.previewAvailable === 'function' ? deps.previewAvailable : () => true
  const availablePanels = typeof deps.availablePanels === 'function' ? deps.availablePanels : () => null
  const isWorkspaceRoot = typeof deps.isWorkspaceRoot === 'function' ? deps.isWorkspaceRoot : () => false
  const resolveWorkspaceRoot = typeof deps.resolveWorkspaceRoot === 'function' ? deps.resolveWorkspaceRoot : null
  const onNavPanelClose = typeof deps.onNavPanelClose === 'function' ? deps.onNavPanelClose : null
  const canvasMetricsOf = typeof deps.canvasMetricsOf === 'function' ? deps.canvasMetricsOf : null

  function computePaneMetrics(layout) {
    const widths = { ai: 0, files: 0, preview: 0 }
    const offsets = { ai: 0, files: 0, preview: 0 }
    const order = []
    if (layout && Array.isArray(layout.order) && layout.widths) {
      let cursor = 0
      for (const pid of layout.order) {
        if (!Object.prototype.hasOwnProperty.call(widths, pid)) continue
        const w = Math.max(0, Math.round(Number(layout.widths[pid]) || 0))
        if (order.length > 0) cursor += PANEL_SPLITTER
        offsets[pid] = cursor
        widths[pid] = w
        cursor += w
        order.push(pid)
      }
    }
    return { widths, offsets, order }
  }

  let unitSeq = 0
  let unitIndex = new Map()
  let indexState = null

  function state() {
    return getState() || {}
  }

  function windows() {
    return Array.isArray(state().windows) ? state().windows.filter(Boolean) : []
  }

  function currentState() {
    const value = state().panelState
    return value && typeof value === 'object' && value.windows && value.active && value.queues
      ? value
      : emptyPanelState()
  }

  function reindex(panelState) {
    if (indexState === panelState) return
    const index = new Map()
    for (const windowId of Object.keys(panelState.windows || {})) {
      const stateWindow = panelState.windows[windowId]
      for (const unit of panelUnits(stateWindow.panels && stateWindow.panels.ai)) {
        index.set(unit.id, { unit, windowId })
      }
    }
    unitIndex = index
    indexState = panelState
  }

  function write(next) {
    indexState = null
    patch({ panelState: next })
  }

  function winById(id) {
    const wanted = text(id)
    return windows().find((win) => win && win.id === wanted) || null
  }

  function stateWindow(winId) {
    return windowStateOf(currentState(), winId)
  }

  function unitOf(unitId) {
    const panelState = currentState()
    reindex(panelState)
    return unitIndex.get(text(unitId)) || null
  }

  function allStateWindows() {
    const panelState = currentState()
    const ordered = []
    for (const win of windows()) {
      const mw = panelState.windows[win.id]
      if (mw) ordered.push(mw)
    }
    return ordered
  }

  function activeSessionOf(winId) {
    const mw = stateWindow(winId)
    if (!mw) return ''
    if (mw.activeAiSessionId !== null && mw.activeAiSessionId !== undefined) {
      return text(mw.activeAiSessionId)
    }
    return text(currentState().active[mw.workspaceKey])
  }

  function activeSessionOfKey(key) {
    return text(currentState().active[text(key)])
  }

  function isNewSessionMode(winId) {
    const mw = stateWindow(winId)
    return Boolean(mw && mw.newSessionMode === true)
  }

  function setNewSessionMode(winId, value) {
    const panelState = currentState()
    const id = text(winId)
    const mw = panelState.windows[id]
    if (!mw) return false
    const nextFlag = Boolean(value)
    if (Boolean(mw.newSessionMode) === nextFlag) return false
    const next = cloneState(panelState)
    next.windows[id] = { ...mw, newSessionMode: nextFlag }
    write(next)
    return true
  }

  function setWindowActiveSession(winId, sessionId) {
    const panelState = currentState()
    const id = text(winId)
    const mw = panelState.windows[id]
    if (!mw) return false
    const nextValue = text(sessionId)
    const key = mw.workspaceKey
    const next = cloneState(panelState)
    let changed = false
    const nextNewSessionMode = nextValue ? false : Boolean(mw.newSessionMode)
    if (mw.activeAiSessionId !== nextValue || Boolean(mw.newSessionMode) !== nextNewSessionMode) {
      next.windows[id] = { ...mw, activeAiSessionId: nextValue, newSessionMode: nextNewSessionMode }
      changed = true
    }
    if (key) {
      if (nextValue) {
        if (text(next.active[key]) !== nextValue) {
          next.active[key] = nextValue
          changed = true
        }
      } else {
        const siblingActive = Object.keys(next.windows)
          .map((otherId) => next.windows[otherId])
          .find((other) => other && other.workspaceKey === key && text(other.activeAiSessionId))
        if (siblingActive) {
          const siblingId = text(siblingActive.activeAiSessionId)
          if (text(next.active[key]) !== siblingId) {
            next.active[key] = siblingId
            changed = true
          }
        } else if (Object.prototype.hasOwnProperty.call(next.active, key)) {
          delete next.active[key]
          changed = true
        }
      }
    }
    if (!changed) return false
    write(next)
    return true
  }

  function setActiveSession(key, sessionId) {
    const panelState = currentState()
    const wanted = text(key)
    const nextValue = text(sessionId)
    if (!wanted) return false
    if (panelState.windows[wanted]) return setWindowActiveSession(wanted, nextValue)
    if (text(panelState.active[wanted]) === nextValue) return false
    const next = cloneState(panelState)
    if (nextValue) next.active[wanted] = nextValue
    else delete next.active[wanted]
    write(next)
    return true
  }

  /** Canonical unit currently bound to the workspace active session, if any. */
  function activeUnitOf(winId) {
    const mw = stateWindow(winId)
    if (!mw) return null
    const units = panelUnits(mw.panels.ai)
    if (mw.newSessionMode === true) {
      return units.find((unit) => !text(unit.sessionId)) || units[0] || null
    }
    const sessionId = activeSessionOf(winId)
    if (sessionId) {
      const match = units.find((unit) => unit.sessionId === sessionId) || null
      if (match) return match
    }
    return units[0] || null
  }

  function unitsOfWindow(winId) {
    const mw = stateWindow(winId)
    return mw ? panelUnits(mw.panels.ai).slice() : []
  }

  function unitForSession(winId, sessionId) {
    const wanted = text(sessionId)
    if (!wanted) return null
    return unitsOfWindow(winId).find((unit) => text(unit.sessionId) === wanted) || null
  }

  function allAiUnits() {
    const panelState = currentState()
    const units = []
    for (const win of windows()) {
      const mw = panelState.windows[win.id]
      if (!mw) continue
      for (const unit of panelUnits(mw.panels.ai)) units.push(unit)
    }
    return units
  }

  // -------------------------------------------------------------------------
  // window registration / reconciliation
  // -------------------------------------------------------------------------

  function targetWorkspacePathOf(win, previous) {
    const rawPath = text(win && win.path)
    if (!rawPath) return ''
    if (resolveWorkspaceRoot) {
      return text(resolveWorkspaceRoot(rawPath)) || rawPath
    }
    if (previous && isPathUnder(previous.workspacePath, rawPath)) {
      const nextChildRoot =
        Boolean(isWorkspaceRoot(rawPath)) && normalizeWorkspaceKey(rawPath) !== previous.workspaceKey
      return nextChildRoot ? rawPath : text(previous.workspacePath)
    }
    return rawPath
  }

  function preservePreviewPanel(fresh, previous, win) {
    if (!previous || !previous.panels || !previous.panels.preview) return
    const prev = previous.panels.preview
    const previewPref = preservedPreferred(previous, 'preview', PANEL_COMFORT_WIDTH.preview)
    const previewOpen = !prev.hidden && previewAvailable()
    fresh.panels.preview.hidden = !previewOpen
    fresh.panels.preview.width = previewOpen ? Math.max(UNIT_MIN_WIDTH.preview, Number(prev.width) || previewPref) : 0
    fresh.panels.preview.minWidth = previewOpen ? UNIT_MIN_WIDTH.preview : 0
    fresh.panels.preview.preferredWidth = previewPref
    fresh.panels.preview.lastWidth = Number(prev.lastWidth) || previewPref
    const prevUnits = prev.units
    const keepUnits =
      Boolean(text(win && win.previewPath)) &&
      Array.isArray(prevUnits) &&
      prevUnits.length > 0 &&
      text(prevUnits[0] && prevUnits[0].path) === text(win.previewPath)
    fresh.panels.preview.units = keepUnits ? prevUnits : []
  }

  function preservedPreferred(previous, id, fallback) {
    const panel = previous && previous.panels ? previous.panels[id] : null
    const value = Number((panel && (panel.preferredWidth || panel.lastWidth)) || 0)
    return value > 0 ? Math.max(UNIT_MIN_WIDTH[id] || 0, Math.round(value)) : fallback
  }

  function initialPanelState(win, previous) {
    const wsPath = targetWorkspacePathOf(win, null)
    const aiPreferred = preservedPreferred(previous, 'ai', PANEL_COMFORT_WIDTH.ai)
    const filesPreferred = preservedPreferred(previous, 'files', PANEL_COMFORT_WIDTH.files)
    const previewPreferred = preservedPreferred(previous, 'preview', PANEL_COMFORT_WIDTH.preview)
    const created = createWindowState(Object.assign({}, win, { path: wsPath }), {
      filesWidth: Number(win && win.w) || DEFAULT_WINDOW_SIZE.w,
      baseWidth:
        previous && Number(previous.baseWidth) > 0
          ? previous.baseWidth
          : Math.max(WINDOW_MIN.w, Number(win && win.w) || DEFAULT_WINDOW_SIZE.w),
      aiPreferredWidth: aiPreferred,
      filesPreferredWidth: filesPreferred,
      previewPreferredWidth: previewPreferred,
    })
    if (
      created.panels &&
      created.panels.files &&
      Array.isArray(created.panels.files.units) &&
      created.panels.files.units.length > 0
    ) {
      created.panels.files.units = created.panels.files.units.map((unit) => ({
        ...unit,
        path: text(win && win.path),
        folderPath: text(win && win.path),
      }))
    }
    return created
  }

  /**
   * Bring the canonical store in line with the live window records without ever
   * touching panel visibility, preferred widths or session bindings that the
   * user owns. Idempotent: the store subscriber runs it after every patch.
   */
  function reconcile() {
    const panelState = currentState()
    const next = cloneState(panelState)
    let changed = false
    const seen = new Set()
    const navCloseTransitions = []
    for (const win of windows()) {
      seen.add(win.id)
      let mw = next.windows[win.id]
      if (!mw) {
        if (win.kind === 'trash') {
          const created = createWindowState(win, { filesVisible: false })
          created.panels.ai.hidden = true
          created.panels.ai.units = []
          created.panels.files.hidden = true
          created.panels.files.units = []
          created.panels.preview.hidden = true
          created.panels.preview.units = []
          next.windows[win.id] = created
        } else {
          next.windows[win.id] = initialPanelState(win, null)
        }
        changed = true
        continue
      }
      const nextWsPath = targetWorkspacePathOf(win, mw)
      const key = normalizeWorkspaceKey(nextWsPath)
      if (mw.workspaceKey !== key || mw.workspacePath !== nextWsPath) {
        const sameBranch = Boolean(isWorkspaceRoot(mw.workspacePath)) && isPathUnder(mw.workspacePath, win.path)
        const switchingRegisteredWorkspace = Boolean(isWorkspaceRoot(nextWsPath))
        if (sameBranch || switchingRegisteredWorkspace) {
          const nextRoot = switchingRegisteredWorkspace && key !== mw.workspaceKey
          const fresh = initialPanelState(win, mw)
          fresh.panelOrder = mw.panelOrder
          fresh.baseWidth = mw.baseWidth || fresh.baseWidth
          fresh.panels.ai.hidden = mw.panels.ai.hidden
          fresh.panels.ai.width = mw.panels.ai.width
          fresh.panels.ai.minWidth = mw.panels.ai.minWidth
          fresh.panels.files.hidden = mw.panels.files.hidden
          fresh.panels.files.width = mw.panels.files.width
          fresh.panels.files.minWidth = mw.panels.files.minWidth
          if (mw.panels.files.hidden) {
            fresh.panels.files.units = fresh.panels.files.units.map((unit) => ({ ...unit, width: 0, hidden: true }))
          } else {
            fresh.panels.files.units = fresh.panels.files.units.map((unit) => ({
              ...unit,
              width: mw.panels.files.width,
              hidden: false,
            }))
          }
          preservePreviewPanel(fresh, mw, win)
          if (nextRoot) {
            // Preserve AI units already created/bound for `nextWsPath` (e.g. a
            // newly created session whose workspace just landed in `state.workspaces`),
            // while resetting units owned by another workspace when switching roots.
            const nextUnits = mw.panels.ai.units.map((unit) => {
              const unitFolder = text((unit && unit.ai && unit.ai.folderPath) || (unit && unit.folderPath))
              if (unitFolder && normalizeWorkspaceKey(unitFolder) === key) {
                return Object.assign({}, unit, {
                  path: nextWsPath,
                  folderPath: nextWsPath,
                })
              }
              return Object.assign({}, unit, {
                sessionId: '',
                path: nextWsPath,
                folderPath: nextWsPath,
                ai: Object.assign(emptyAiState(), { folderPath: nextWsPath }),
              })
            })
            fresh.panels.ai.units = nextUnits
            const preservedIds = nextUnits.map((unit) => text(unit && unit.sessionId)).filter(Boolean)
            const prevActive = text(mw.activeAiSessionId)
            const nextActive = prevActive && preservedIds.includes(prevActive) ? prevActive : preservedIds[0] || ''
            fresh.activeAiSessionId = nextActive
            fresh.newSessionMode = false
            if (nextActive) next.active[key] = nextActive
          } else {
            fresh.activeAiSessionId = mw.activeAiSessionId
            fresh.newSessionMode = Boolean(mw.newSessionMode)
            fresh.panels.ai.units = mw.panels.ai.units
            fresh.workspaceKey = mw.workspaceKey
            fresh.workspacePath = key === mw.workspaceKey ? nextWsPath : mw.workspacePath
          }
          next.windows[win.id] = fresh
          changed = true
          continue
        }
        // Moving outside all registered workspaces: AI units belong to the
        // previous workspace and are dropped, while preview panel stays open
        // with its remembered visibility and width preferences.
        const wasAiVisible = Boolean(
          mw && mw.panels && mw.panels.ai && !mw.panels.ai.hidden && panelUnits(mw.panels.ai).length > 0,
        )
        const availNow = availablePanels()
        const prevWinW = Math.max(WINDOW_MIN.w, Number(win.w) || DEFAULT_WINDOW_SIZE.w)
        const prevMetrics = wasAiVisible ? computePaneMetrics(fitPanels(mw, prevWinW, { available: availNow })) : null
        const prevGeo = {
          x: Math.round(Number(win.x) || 0),
          y: Math.round(Number(win.y) || 0),
          w: Math.round(Number(win.w) || DEFAULT_WINDOW_SIZE.w),
          h: Math.round(Number(win.h) || DEFAULT_WINDOW_SIZE.h),
        }
        const fresh = initialPanelState(win, mw)
        fresh.panelOrder = mw.panelOrder
        fresh.baseWidth = mw.baseWidth || prevWinW
        if (mw.panels && mw.panels.files && Number(mw.panels.files.preferredWidth) > 0) {
          fresh.panels.files.preferredWidth = mw.panels.files.preferredWidth
        }
        preservePreviewPanel(fresh, mw, win)

        let targetW = prevWinW
        let nextGeo = prevGeo
        let nextWinPatch = null
        if (wasAiVisible && fresh.panels.ai.hidden && win.maximized !== true && !win.tile) {
          const metrics = canvasMetricsOf ? canvasMetricsOf(win) : { canvasWidth: Infinity, borderX: 2 }
          const aiShownW = prevMetrics && prevMetrics.widths ? Math.max(0, Number(prevMetrics.widths.ai) || 0) : 0
          const survivingW = aiShownW > 0 ? Math.max(WINDOW_MIN.w, prevWinW - aiShownW - PANEL_SPLITTER) : prevWinW
          const mwForPlan = Object.assign({}, mw, {
            baseWidth: Math.min(Number(mw.baseWidth) || prevWinW, survivingW),
            panels: Object.assign({}, mw.panels),
          })
          for (const pid of ['files', 'preview']) {
            const p = mwForPlan.panels[pid]
            const liveW = prevMetrics && prevMetrics.widths ? Number(prevMetrics.widths[pid]) || 0 : 0
            if (p && !p.hidden && liveW > 0) {
              mwForPlan.panels[pid] = Object.assign({}, p, {
                preferredWidth: Math.min(Number(p.preferredWidth) || liveW, liveW),
                lastWidth: Math.min(Number(p.lastWidth) || liveW, liveW),
              })
            }
          }
          const plan = planPanelToggle(mwForPlan, win, 'ai', {
            available: availNow,
            canvasWidth: metrics.canvasWidth,
            borderX: metrics.borderX,
          })
          if (plan && plan.ok && plan.hidden && plan.geometryChanged && plan.geometry) {
            targetW = Math.max(WINDOW_MIN.w, Math.round(plan.geometry.w))
            nextGeo = {
              x: Math.round(plan.geometry.x),
              y: prevGeo.y,
              w: targetW,
              h: prevGeo.h,
            }
            nextWinPatch = {
              x: nextGeo.x,
              w: nextGeo.w,
              panelShift: plan.panelShift || null,
            }
            fresh.baseWidth = Math.min(fresh.baseWidth || targetW, targetW)
            fresh.geometry = { x: nextGeo.x, y: nextGeo.y, w: nextGeo.w, h: nextGeo.h }
          }
        }

        const applied = applyWindowWidthState(fresh, targetW, availNow)
        const nextMw = applied && applied.state ? applied.state : fresh
        next.windows[win.id] = nextMw
        changed = true
        if (wasAiVisible && prevMetrics && nextMw.panels.ai.hidden && onNavPanelClose) {
          const nextMetrics = computePaneMetrics(fitPanels(nextMw, targetW, { available: availNow }))
          navCloseTransitions.push({
            winId: win.id,
            fromGeo: prevGeo,
            toGeo: nextGeo,
            nextWinPatch,
            opts: {
              prevPaneWidths: prevMetrics.widths,
              nextPaneWidths: nextMetrics.widths,
              prevPaneOffsets: prevMetrics.offsets,
              nextPaneOffsets: nextMetrics.offsets,
              prevOrder: prevMetrics.order,
              nextOrder: nextMetrics.order,
              panelOrder:
                Array.isArray(nextMw.panelOrder) && nextMw.panelOrder.length
                  ? nextMw.panelOrder.slice()
                  : ['ai', 'files', 'preview'],
              splitterWidth: PANEL_SPLITTER,
              toggledPanel: 'ai',
              shown: false,
            },
          })
        }
        continue
      }

      const updates = {}
      if (mw.kind !== (text(win.kind) || 'folder')) updates.kind = text(win.kind) || 'folder'
      const width = Math.max(0, Math.round(Number(win.w) || 0))
      if (
        mw.geometry.x !== Math.round(Number(win.x) || 0) ||
        mw.geometry.y !== Math.round(Number(win.y) || 0) ||
        mw.geometry.w !== width ||
        mw.geometry.h !== Math.round(Number(win.h) || 0)
      ) {
        updates.geometry = {
          x: Math.round(Number(win.x) || 0),
          y: Math.round(Number(win.y) || 0),
          w: width,
          h: Math.round(Number(win.h) || 0),
        }
      }

      let working = mw
      let panelsChanged = false
      let filesPanel = working.panels.files
      if (!filesPanel.units.length || text(filesPanel.units[0].path) !== text(win.path)) {
        const visible = !filesPanel.hidden
        const widthNow = visible ? Math.max(UNIT_MIN_WIDTH.files, filesPanel.width || width) : 0
        filesPanel = {
          ...filesPanel,
          width: widthNow,
          units: [
            createPanelUnit('files', {
              id: filesPanel.units[0] ? filesPanel.units[0].id : win.id + ':files',
              windowId: win.id,
              width: widthNow,
              hidden: !visible,
              path: win.path,
              folderPath: win.path,
              title: win.title || win.path,
            }),
          ],
        }
        working = { ...working, panels: { ...working.panels, files: filesPanel } }
        panelsChanged = true
      }

      let previewPanel = working.panels.preview
      if (!previewPanel.units.length) {
        previewPanel = {
          ...previewPanel,
          units: [
            createPanelUnit('preview', {
              windowId: win.id,
              width: previewPanel.hidden ? 0 : previewPanel.width,
              hidden: previewPanel.hidden,
              path: text(win.previewPath),
              name: text(win.previewData && win.previewData.name),
              previewKind: text(win.previewData && win.previewData.kind),
            }),
          ],
        }
        working = { ...working, panels: { ...working.panels, preview: previewPanel } }
        panelsChanged = true
      } else if (text(previewPanel.units[0].path) !== text(win.previewPath)) {
        previewPanel = {
          ...previewPanel,
          units: previewPanel.units.map((unit) => ({
            ...unit,
            path: text(win.previewPath),
            name: text(win.previewData && win.previewData.name),
            previewKind: text(win.previewData && win.previewData.kind),
          })),
        }
        working = { ...working, panels: { ...working.panels, preview: previewPanel } }
        panelsChanged = true
      }

      if (!previewAvailable() && !working.panels.preview.hidden) {
        working = hidePanel(working, 'preview')
        panelsChanged = true
      }

      if (updates.geometry && updates.geometry.w !== mw.geometry.w) {
        const applied = applyWindowWidthState(working, updates.geometry.w, availablePanels())
        if (applied.state !== working) {
          working = applied.state
          panelsChanged = true
        }
      }

      if (panelsChanged || Object.keys(updates).length > 0) {
        next.windows[win.id] = { ...working, ...updates }
        changed = true
      }
    }
    for (const id of Object.keys(next.windows)) {
      if (!seen.has(id)) {
        delete next.windows[id]
        changed = true
      }
    }
    const keys = new Set(Object.values(next.windows).map((mw) => mw.workspaceKey))
    for (const key of Object.keys(next.active)) {
      if (!keys.has(key)) {
        delete next.active[key]
        changed = true
      }
    }
    for (const key of Object.keys(next.queues)) {
      if (!keys.has(key)) {
        delete next.queues[key]
        changed = true
      }
    }
    if (changed) write(next)
    if (navCloseTransitions.length > 0 && onNavPanelClose) {
      for (const tr of navCloseTransitions) {
        onNavPanelClose(tr)
      }
    }
    return changed
  }

  function patchStateWindow(windowId, updater) {
    const panelState = currentState()
    const mw = panelState.windows[text(windowId)]
    if (!mw) return null
    const nextWindow = updater(mw)
    if (!nextWindow || nextWindow === mw) return mw
    const next = cloneState(panelState)
    next.windows[text(windowId)] = nextWindow
    write(next)
    return nextWindow
  }

  /** Replace a canonical window state atomically (used by centralized planners). */
  function commitWindowState(windowId, nextWindowState) {
    if (!nextWindowState) return null
    return patchStateWindow(windowId, () => nextWindowState)
  }

  /** Register a freshly created window immediately (before the next reconcile). */
  function registerWindow(win) {
    if (!win) return null
    const panelState = currentState()
    if (panelState.windows[win.id]) return panelState.windows[win.id]
    const next = cloneState(panelState)
    const created =
      win.kind === 'trash'
        ? (() => {
            const mw = createWindowState(win, { filesVisible: false })
            mw.panels.ai.hidden = true
            mw.panels.ai.units = []
            mw.panels.files.hidden = true
            mw.panels.files.units = []
            mw.panels.preview.hidden = true
            mw.panels.preview.units = []
            return mw
          })()
        : initialPanelState(win, null)
    next.windows[win.id] = created
    write(next)
    return created
  }

  /** Remove a window (app calls this before dropping the record). */
  function unregisterWindow(windowId) {
    const panelState = currentState()
    if (!panelState.windows[text(windowId)]) return false
    const next = cloneState(panelState)
    delete next.windows[text(windowId)]
    const keys = new Set(Object.values(next.windows).map((mw) => mw.workspaceKey))
    for (const key of Object.keys(next.active)) if (!keys.has(key)) delete next.active[key]
    for (const key of Object.keys(next.queues)) if (!keys.has(key)) delete next.queues[key]
    write(next)
    return true
  }

  // -------------------------------------------------------------------------
  // AI unit view / session writes
  // -------------------------------------------------------------------------

  function findUnitHost(unitId) {
    const found = unitOf(unitId)
    return found ? { ...found, window: stateWindow(found.windowId) } : null
  }

  /** Merge one AI view-field patch into a unit (the AiUnitView's write path). */
  function patchAiUnit(unitId, patchAi) {
    if (!patchAi || typeof patchAi !== 'object') return false
    const found = findUnitHost(unitId)
    if (!found) return false
    const unit = found.unit
    const ai = Object.assign({}, unit.ai || emptyAiState(), patchAi)
    const nextUnit = { ...unit, ai }
    if (Object.prototype.hasOwnProperty.call(patchAi, 'sessionId')) {
      nextUnit.sessionId = text(patchAi.sessionId)
      ai.sessionId = nextUnit.sessionId
    }
    const mw = found.window
    const nextUnits = panelUnits(mw.panels.ai).map((entry) => (entry.id === unit.id ? nextUnit : entry))
    patchStateWindow(found.windowId, (current) => ({
      ...current,
      panels: { ...current.panels, ai: { ...current.panels.ai, units: nextUnits } },
    }))
    return true
  }

  /** Rebind one unit to another session and replace its AI view. */
  function setUnitSessionView(unitId, sessionId, aiView) {
    const found = findUnitHost(unitId)
    if (!found) return false
    const unit = found.unit
    const ai = Object.assign({}, aiView || emptyAiState(), { sessionId: text(sessionId) })
    const nextUnit = { ...unit, sessionId: text(sessionId), ai }
    patchStateWindow(found.windowId, (current) => ({
      ...current,
      panels: {
        ...current.panels,
        ai: {
          ...current.panels.ai,
          units: panelUnits(current.panels.ai).map((entry) => (entry.id === unit.id ? nextUnit : entry)),
        },
      },
    }))
    return true
  }

  /** Update canonical unit metadata (title cached from the session roster). */
  function setUnitTitle(unitId, title) {
    const found = findUnitHost(unitId)
    if (!found || text(found.unit.title) === text(title)) return false
    patchStateWindow(found.windowId, (current) => ({
      ...current,
      panels: {
        ...current.panels,
        ai: {
          ...current.panels.ai,
          units: panelUnits(current.panels.ai).map((entry) =>
            entry.id === found.unit.id ? { ...entry, title: text(title) } : entry,
          ),
        },
      },
    }))
    return true
  }

  /** Persist how a concurrent unit grew its host window (used on cancel). */
  function setUnitGrowthMeta(unitId, meta) {
    const found = findUnitHost(unitId)
    if (!found || !meta || typeof meta !== 'object') return false
    const fields = {
      windowGrowth: Math.max(0, Math.round(Number(meta.windowGrowth) || 0)),
      windowBeforeW: Math.max(0, Math.round(Number(meta.windowBeforeW) || 0)),
      panelBeforeW: Math.max(0, Math.round(Number(meta.panelBeforeW) || 0)),
      growEpoch: Math.max(0, Math.round(Number(meta.growEpoch) || 0)),
    }
    patchStateWindow(found.windowId, (current) => ({
      ...current,
      panels: {
        ...current.panels,
        ai: {
          ...current.panels.ai,
          units: panelUnits(current.panels.ai).map((entry) =>
            entry.id === found.unit.id ? { ...entry, ...fields } : entry,
          ),
        },
      },
    }))
    return true
  }

  // -------------------------------------------------------------------------
  // topology: create / switch / cancel / move
  // -------------------------------------------------------------------------

  function newUnitId(winId) {
    unitSeq += 1
    return text(winId) + ':ai-' + unitSeq
  }

  /**
   * Make sure this window contains a unit for `sessionId`. Returns
   * `{ unit, created, rebound }`; when the window has units but none binds the
   * session, the first (primary) unit is rebound — that is the tab-click rule.
   */
  function ensureUnitForSession(winId, sessionId, options) {
    const settings = options || {}
    const wanted = text(sessionId)
    const mw = stateWindow(winId)
    if (!mw) return null
    const units = panelUnits(mw.panels.ai)
    if (wanted) {
      const existing = units.find((unit) => text(unit.sessionId) === wanted) || null
      if (existing) return { unit: existing, created: false, rebound: false }
    } else if (!text(settings.replaceUnitId)) {
      const existingBlank = units.find((unit) => !text(unit.sessionId)) || null
      if (existingBlank) return { unit: existingBlank, created: false, rebound: false }
    }
    if (units.length > 0) {
      const replaceId = text(settings.replaceUnitId)
      const activeId = activeSessionOf(winId)
      const primary =
        (replaceId ? units.find((unit) => unit.id === replaceId) : null) ||
        (activeId ? units.find((unit) => text(unit.sessionId) === activeId) : null) ||
        units[0]
      if (text(primary.sessionId) === wanted) return { unit: primary, created: false, rebound: false }
      const ai = Object.assign(emptyAiState(), settings.ai || {})
      ai.sessionId = wanted
      ai.folderPath = mw.workspacePath
      const nextUnit = {
        ...primary,
        sessionId: wanted,
        title: text(settings.title),
        path: mw.workspacePath,
        folderPath: mw.workspacePath,
        ai,
      }
      patchStateWindow(winId, (current) => ({
        ...current,
        panels: {
          ...current.panels,
          ai: {
            ...current.panels.ai,
            units: panelUnits(current.panels.ai).map((entry) => (entry.id === primary.id ? nextUnit : entry)),
          },
        },
      }))
      return { unit: nextUnit, created: false, rebound: true }
    }
    const panelWidth = Math.max(
      UNIT_MIN_WIDTH.ai,
      Number(mw.panels.ai.preferredWidth || mw.panels.ai.lastWidth) || PANEL_COMFORT_WIDTH.ai,
    )
    const unit = createAiUnit({
      id: newUnitId(winId),
      sessionId: wanted,
      title: text(settings.title),
      width: panelWidth,
      minWidth: UNIT_MIN_WIDTH.ai,
      widthShare: 1,
      lastShare: 1,
      hostWindowId: winId,
      ai: settings.ai || Object.assign(emptyAiState(), { folderPath: mw.workspacePath }),
      hidden: true,
    })
    unit.path = mw.workspacePath
    unit.folderPath = mw.workspacePath
    let nextWindow = setAiUnits(mw, [unit])
    if (!mw.panels.ai.hidden) {
      nextWindow = setPanelWidthState(nextWindow, 'ai', Math.max(panelWidth, mw.panels.ai.width || 0))
    }
    patchStateWindow(winId, () => nextWindow)
    return { unit, created: true, rebound: false }
  }

  /**
   * Add a concurrent AI unit (§5.1). Workspace-level dedupe: a session already
   * visible in ANY window is never added twice. When `options.allowBlank` is
   * true, at most one unsent blank unit (`sessionId === ''`) may be opened in
   * `winId`. Returns `{ ok, reason, unit, windowId, growth }`.
   */
  function addAiUnit(winId, sessionId, options) {
    const settings = options || {}
    const wanted = text(sessionId)
    const allowBlank = Boolean(settings.allowBlank)
    const host = winById(winId)
    const mw = stateWindow(winId)
    if (!host || !mw) return { ok: false, reason: 'no-window' }
    if (!wanted && !allowBlank) return { ok: false, reason: 'no-session' }
    const key = mw.workspaceKey
    const panelState = currentState()
    const everywhere = visibleAiUnitsOf(panelState, key)
    if (wanted) {
      const existing = everywhere.find((unit) => unit.sessionId === wanted) || null
      if (existing) {
        return { ok: false, reason: 'already-visible', unit: existing, windowId: existing.hostWindowId }
      }
    } else {
      const existingBlank = panelUnits(mw.panels.ai).find((unit) => !text(unit.sessionId)) || null
      if (existingBlank) {
        return { ok: false, reason: 'already-blank', unit: existingBlank, windowId: winId }
      }
    }
    if (!canAddAiUnit(everywhere.length, maxAiUnits())) {
      return { ok: false, reason: 'limit', count: everywhere.length, max: maxAiUnits() }
    }
    const activeId = text(panelState.active[key])
    const activeUnit =
      panelUnits(mw.panels.ai).find((unit) => unit.sessionId === activeId) ||
      panelUnits(mw.panels.ai)[panelUnits(mw.panels.ai).length - 1] ||
      null
    const width = Math.max(
      UNIT_MIN_WIDTH.ai,
      Number(activeUnit && (activeUnit.width || activeUnit.lastWidth)) || PANEL_COMFORT_WIDTH.ai,
    )
    const unit = createAiUnit({
      id: newUnitId(winId),
      sessionId: wanted,
      title: text(settings.title),
      width,
      minWidth: UNIT_MIN_WIDTH.ai,
      widthShare: 0,
      lastShare: 0,
      hostWindowId: winId,
      ai: settings.ai || Object.assign(emptyAiState(), { folderPath: mw.workspacePath }),
      hidden: false,
    })
    unit.path = mw.workspacePath
    unit.folderPath = mw.workspacePath
    let nextWindow = mw
    if (mw.panels.ai.hidden) {
      nextWindow = showPanelState(
        nextWindow,
        'ai',
        mw.panels.ai.preferredWidth || mw.panels.ai.lastWidth || PANEL_COMFORT_WIDTH.ai,
      )
    }
    const before = nextWindow.panels.ai.width
    nextWindow = addAiUnitState(nextWindow, unit)
    const growth = Math.max(0, nextWindow.panels.ai.width - before)
    if (!wanted) {
      nextWindow = { ...nextWindow, newSessionMode: true, activeAiSessionId: '' }
    }
    patchStateWindow(winId, () => nextWindow)
    setWindowActiveSession(winId, wanted)
    const stored = findUnitInWindowState(nextWindow, unit.id) || unit
    return { ok: true, reason: 'added', unit: stored, windowId: winId, growth, key }
  }

  /** Remove one AI unit (§5.2). Cancelling the last unit only hides the panel. */
  function removeAiUnit(unitId) {
    const found = findUnitHost(unitId)
    if (!found) return { ok: false, reason: 'not-found' }
    const mw = found.window
    let nextWindow = removeAiUnitState(mw, found.unit.id)
    const remainingUnits = panelUnits(nextWindow.panels.ai)
    let fallbackSession = null
    if (remainingUnits.length > 0) {
      const removedSid = text(found.unit.sessionId)
      const wasActiveBlank = !removedSid && nextWindow.newSessionMode === true
      const wasActiveSession =
        Boolean(removedSid) && text(nextWindow.activeAiSessionId) === removedSid && !nextWindow.newSessionMode
      if (wasActiveBlank || wasActiveSession) {
        const fallback = remainingUnits.find((entry) => text(entry.sessionId)) || remainingUnits[0]
        const fallbackSid = text(fallback && fallback.sessionId)
        nextWindow = {
          ...nextWindow,
          newSessionMode: !fallbackSid,
          activeAiSessionId: fallbackSid,
        }
        fallbackSession = fallbackSid
      }
    }
    patchStateWindow(found.windowId, () => nextWindow)
    if (fallbackSession !== null) {
      setWindowActiveSession(found.windowId, fallbackSession)
    }
    return {
      ok: true,
      unit: found.unit,
      windowId: found.windowId,
      panelHidden: Boolean(nextWindow.panels.ai.hidden),
      remaining: remainingUnits.length,
      switchedToSession: fallbackSession !== null ? fallbackSession : undefined,
      key: mw.workspaceKey,
    }
  }

  /** Move one unit into another window (independent window is a move, §5.3). */
  function moveUnitToWindow(unitId, targetWinId) {
    const found = findUnitHost(unitId)
    const target = stateWindow(targetWinId)
    if (!found || !target) return { ok: false, reason: 'not-found' }
    if (found.windowId === targetWinId) return { ok: false, reason: 'same-window' }
    const panelState = currentState()
    const moved = moveAiUnitState(found.window, target, found.unit.id)
    const next = cloneState(panelState)
    next.windows[found.windowId] = moved.from
    next.windows[targetWinId] = moved.to
    write(next)
    return {
      ok: true,
      unit: moved.unit,
      fromWindowId: found.windowId,
      toWindowId: targetWinId,
      hiddenSource: Boolean(moved.from.panels.ai.hidden),
      remaining: panelUnits(moved.from.panels.ai).length,
    }
  }

  /** Remove all AI units of a window (navigation / independence cleanup). */
  function clearAiUnits(winId) {
    const mw = stateWindow(winId)
    if (!mw) return false
    if (!panelUnits(mw.panels.ai).length && mw.panels.ai.hidden) return false
    let nextWindow = setAiUnits(mw, [])
    nextWindow = hidePanel(nextWindow, 'ai')
    patchStateWindow(winId, () => nextWindow)
    return true
  }

  // -------------------------------------------------------------------------
  // panel visibility / width
  // -------------------------------------------------------------------------

  function showPanel(winId, panelId, options) {
    const mw = stateWindow(winId)
    const host = winById(winId)
    if (!mw || !host) return null
    const id = text(panelId)
    if (id === 'preview' && !previewAvailable()) return { ok: false, reason: 'unavailable' }
    let nextWindow = mw
    if (id === 'ai') {
      let units = panelUnits(nextWindow.panels.ai)
      if (units.length === 0) {
        const key = nextWindow.workspaceKey
        const sessionId = nextWindow.newSessionMode
          ? ''
          : text(currentState().active[key]) || text((options && options.sessionId) || '')
        const ensured = ensureUnitForSession(winId, sessionId, { title: options && options.title })
        nextWindow = stateWindow(winId) || nextWindow
        units = panelUnits(nextWindow.panels.ai)
        if (!units.length && ensured && ensured.unit) units = [ensured.unit]
      }
      const fallback = nextWindow.panels.ai.preferredWidth || nextWindow.panels.ai.lastWidth || defaultAiWidth()
      nextWindow = showPanelState(nextWindow, 'ai', fallback)
      if (panelUnits(nextWindow.panels.ai).length === 0 && units.length > 0) {
        nextWindow = setAiUnits(nextWindow, units)
        nextWindow = showPanelState(nextWindow, 'ai', fallback)
      }
    } else if (id === 'files') {
      nextWindow = showPanelState(
        nextWindow,
        'files',
        Math.max(
          UNIT_MIN_WIDTH.files,
          nextWindow.panels.files.preferredWidth || nextWindow.panels.files.lastWidth || PANEL_COMFORT_WIDTH.files,
        ),
      )
    } else if (id === 'preview') {
      nextWindow = showPanelState(
        nextWindow,
        'preview',
        Math.max(
          UNIT_MIN_WIDTH.preview,
          nextWindow.panels.preview.preferredWidth || nextWindow.panels.preview.lastWidth || defaultPreviewWidth(),
        ),
      )
    } else {
      return { ok: false, reason: 'unknown-panel' }
    }
    patchStateWindow(winId, () => nextWindow)
    return { ok: true, panel: nextWindow.panels[id] }
  }

  function hidePanelById(winId, panelId) {
    const mw = stateWindow(winId)
    if (!mw) return null
    const id = text(panelId)
    if (!mw.panels[id] || mw.panels[id].hidden) return { ok: false, reason: 'already-hidden' }
    const layout = fitPanels(mw, Number((winById(winId) || {}).w) || mw.geometry.w, {
      available: availablePanels(),
    })
    if (layout.order.length <= 1) return { ok: false, reason: 'last-panel' }
    const nextWindow = hidePanel(mw, id)
    patchStateWindow(winId, () => nextWindow)
    return { ok: true, panel: nextWindow.panels[id] }
  }

  function setPanelWidth(winId, panelId, width, options) {
    const mw = stateWindow(winId)
    if (!mw) return null
    const id = text(panelId)
    if (!mw.panels[id] || mw.panels[id].hidden) return null
    const nextWindow = setPanelWidthState(mw, id, width, options)
    if (nextWindow === mw) return mw
    patchStateWindow(winId, () => nextWindow)
    return nextWindow
  }

  function setPanelWidths(winId, widthsById, options) {
    const mw = stateWindow(winId)
    if (!mw) return null
    const nextWindow = setPanelWidthsState(mw, widthsById, options)
    if (nextWindow === mw) return mw
    patchStateWindow(winId, () => nextWindow)
    return nextWindow
  }

  function setWindowBaseWidth(winId, baseWidth) {
    const mw = stateWindow(winId)
    if (!mw) return null
    const nextWindow = setWindowBaseWidthState(mw, baseWidth)
    if (nextWindow === mw) return mw
    patchStateWindow(winId, () => nextWindow)
    return nextWindow
  }

  function setPanelOrder(winId, order) {
    const mw = stateWindow(winId)
    if (!mw) return null
    const nextOrder = normalizePanelOrder(order)
    if (JSON.stringify(nextOrder) === JSON.stringify(mw.panelOrder)) return mw
    const nextWindow = setPanelOrderState(mw, nextOrder)
    patchStateWindow(winId, () => nextWindow)
    return nextWindow
  }

  /**
   * Restore a persisted panelSummary (order, preferred widths, visibility) cleanly
   * through canonical panel actions so open AI panels always have a valid unit.
   */
  function applyPersistedPanelSummary(win) {
    if (!win || !win.id || win.kind === 'trash' || !win.panelSummary) return false
    const summary = win.panelSummary
    if (!stateWindow(win.id)) registerWindow(win)
    const initial = stateWindow(win.id)
    if (!initial || !initial.panels) return false
    if (Array.isArray(summary.order) && summary.order.length > 0) {
      setPanelOrder(win.id, summary.order)
    }
    const desiredWidths = {}
    for (const id of ['ai', 'files', 'preview']) {
      const w = Math.round(Number(summary.widths && summary.widths[id]) || 0)
      if (w > 0) desiredWidths[id] = w
    }
    if (Object.keys(desiredWidths).length > 0) {
      setPanelWidths(win.id, desiredWidths)
    }
    // Show panels that should be visible FIRST (so hiding others never hits 'last-panel').
    for (const id of ['ai', 'files', 'preview']) {
      const shouldHide = Boolean(summary.hidden && summary.hidden[id])
      if (!shouldHide) showPanel(win.id, id)
    }
    for (const id of ['ai', 'files', 'preview']) {
      const shouldHide = Boolean(summary.hidden && summary.hidden[id])
      if (shouldHide) hidePanelById(win.id, id)
    }
    applyWindowWidth(win.id, Math.round(Number(win.w) || 680))
    return true
  }

  /** Effective layout used by the renderer, splitters and the snapshot seam. */
  function layoutOf(winId) {
    const mw = stateWindow(winId)
    if (!mw) return null
    const win = winById(winId)
    const windowWidth = Number(win && win.w) || mw.geometry.w
    const available = availablePanels()
    const allowProportionalSqueeze = Boolean(win && (win.tile || win.maximized === true))
    const layout = fitPanels(mw, windowWidth, { available, allowProportionalSqueeze })
    let aiUnits = []
    if (layout.order.indexOf('ai') >= 0) {
      const units = panelUnits(mw.panels.ai)
      const fitted = rebalanceWidths(units, layout.widths.ai, {
        allowProportionalSqueeze: Boolean(layout.squeezed || allowProportionalSqueeze),
      })
      const room = Math.max(0, layout.widths.ai - UNIT_SPLITTER * Math.max(0, units.length - 1))
      aiUnits = units.map((unit, index) => ({
        id: unit.id,
        sessionId: unit.sessionId,
        width: fitted.widths[index],
        widthShare: room > 0 ? fitted.widths[index] / room : 0,
        minWidth: layout.squeezed ? Math.min(unit.minWidth, fitted.widths[index]) : unit.minWidth,
      }))
    }
    const squeezedFloor = layout.squeezed
      ? Math.min(
          120,
          Math.max(60, Math.floor(Math.max(0, windowWidth - layout.splitters) / Math.max(1, layout.order.length))),
        )
      : 0
    const canonicalAiMin = panelMinWidth(panelUnits(mw.panels.ai))
    return {
      ...layout,
      windowWidth,
      aiUnits,
      previewUnitWidth: layout.order.indexOf('preview') >= 0 ? layout.widths.preview : 0,
      filesUnitWidth: layout.order.indexOf('files') >= 0 ? layout.widths.files : 0,
      minWindowWidth: windowMinWidthState(mw, available),
      previewAvailable: Boolean(previewAvailable()),
      panelMin: {
        ai: layout.squeezed ? Math.min(canonicalAiMin, squeezedFloor) : canonicalAiMin,
        files: layout.squeezed ? squeezedFloor : UNIT_MIN_WIDTH.files,
        preview: layout.squeezed ? squeezedFloor : UNIT_MIN_WIDTH.preview,
      },
      panelHidden: {
        ai: Boolean(mw.panels.ai.hidden),
        files: Boolean(mw.panels.files.hidden),
        preview: Boolean(mw.panels.preview.hidden),
      },
    }
  }

  function minWindowWidth(winId) {
    const mw = stateWindow(winId)
    return mw ? windowMinWidthState(mw, availablePanels()) : null
  }

  /**
   * Apply a window width transiently to all visible panels without overwriting
   * any panel's remembered `preferredWidth`.
   */
  function applyWindowWidth(winId, width) {
    const mw = stateWindow(winId)
    if (!mw) return null
    const win = winById(winId)
    const allowProportionalSqueeze = Boolean(win && (win.tile || win.maximized === true))
    const applied = applyWindowWidthState(mw, width, availablePanels(), { allowProportionalSqueeze })
    if (applied.state !== mw) patchStateWindow(winId, () => applied.state)
    return { layout: applied.layout, overflow: applied.layout.overflow }
  }

  /** Persist the widths produced by dragging the splitter inside the AI panel. */
  function applyUnitWidths(winId, widthsById) {
    const mw = stateWindow(winId)
    if (!mw || mw.panels.ai.hidden) return null
    const panel = mw.panels.ai
    const units = panelUnits(panel)
    if (units.length < 2) return null
    const minTotal = panelMinWidth(units)
    const panelWidth = Math.max(panel.width, minTotal)
    const room = Math.max(0, panelWidth - UNIT_SPLITTER * (units.length - 1))
    let requested = units.map((unit) => {
      const value = Number(widthsById && widthsById[unit.id])
      return Number.isFinite(value) ? Math.max(unit.minWidth, value) : unit.width
    })
    let sum = requested.reduce((total, width) => total + width, 0)
    if (sum > room && sum > 0) {
      requested = requested.map((width) => Math.max(0, Math.round(width * (room / sum))))
      sum = requested.reduce((total, width) => total + width, 0)
    }
    for (const unit of units) {
      const index = units.indexOf(unit)
      requested[index] = Math.max(unit.minWidth, requested[index])
    }
    sum = requested.reduce((total, width) => total + width, 0)
    if (sum !== room) {
      const delta = room - sum
      const widest = requested.indexOf(Math.max.apply(null, requested))
      if (widest >= 0) requested[widest] = Math.max(units[widest].minWidth, requested[widest] + delta)
    }
    const nextUnits = units.map((unit, index) => {
      const width = Math.max(unit.minWidth, Math.round(requested[index]))
      return {
        ...unit,
        width,
        widthShare: room > 0 ? width / room : 0,
        lastWidth: width,
        lastShare: room > 0 ? width / room : 0,
      }
    })
    const nextWindow = {
      ...mw,
      panels: {
        ...mw.panels,
        ai: { ...panel, width: panelWidth, minWidth: minTotal, units: nextUnits },
      },
    }
    patchStateWindow(winId, () => nextWindow)
    return nextWindow
  }

  // -------------------------------------------------------------------------
  // active session
  // -------------------------------------------------------------------------

  function activateSessionForWindow(winId, sessionId, options) {
    const mw = stateWindow(winId)
    if (!mw) return null
    const wanted = text(sessionId)
    if (!wanted) return null
    setWindowActiveSession(winId, wanted)
    const ensured = ensureUnitForSession(winId, wanted, options)
    return { ...ensured, key: mw.workspaceKey }
  }

  function activateUnit(unitId) {
    const found = findUnitHost(unitId)
    if (!found) return false
    if (!ACTIVATE_AI_ON_PANEL_CLICK && !(arguments.length > 1)) {
      return false
    }
    return setWindowActiveSession(found.windowId, found.unit.sessionId)
  }

  // -------------------------------------------------------------------------
  // workspace send queue mirror
  // -------------------------------------------------------------------------

  function setQueue(key, snapshot) {
    const panelState = currentState()
    const wanted = text(key)
    if (!wanted) return
    const next = cloneState(panelState)
    if (snapshot) next.queues[wanted] = snapshot
    else delete next.queues[wanted]
    write(next)
  }

  function queueOf(key) {
    const panelState = currentState()
    return panelState.queues[text(key)] || { inFlight: null, pending: [], updatedAt: 0 }
  }

  function queueSummaryOf(key) {
    return queueSummary(queueOf(key))
  }

  // -------------------------------------------------------------------------
  // read surface
  // -------------------------------------------------------------------------

  function stateSnapshot() {
    const panelState = currentState()
    const ordered = allStateWindows()
    const registry = buildWorkspaceRegistry(ordered, {
      activeByKey: panelState.active,
      queues: panelState.queues,
      maxAiUnits: maxAiUnits(),
    })
    return {
      version: PANEL_STATE_VERSION,
      windows: Object.assign({}, panelState.windows),
      ordered,
      registry,
      active: Object.assign({}, panelState.active),
      queues: Object.assign({}, panelState.queues),
    }
  }

  function inspect() {
    const panelState = currentState()
    const validation = validatePanelState(panelState)
    const mismatches = []
    for (const windowId of Object.keys(panelState.windows || {})) {
      const mw = panelState.windows[windowId]
      for (const unit of panelUnits(mw.panels.ai)) {
        if (unit.hostWindowId && unit.hostWindowId !== windowId) {
          mismatches.push({ windowId, unitId: unit.id, field: 'hostWindowId', value: unit.hostWindowId })
        }
        if (unit.ai && text(unit.ai.sessionId) && text(unit.ai.sessionId) !== text(unit.sessionId)) {
          mismatches.push({ windowId, unitId: unit.id, field: 'ai.sessionId', value: text(unit.ai.sessionId) })
        }
        const win = winById(windowId)
        if (
          win &&
          unit.ai &&
          text(unit.ai.folderPath) &&
          normalizeWorkspaceKey(unit.ai.folderPath) !== mw.workspaceKey
        ) {
          mismatches.push({ windowId, unitId: unit.id, field: 'ai.folderPath', value: text(unit.ai.folderPath) })
        }
      }
    }
    return {
      ok: validation.ok && mismatches.length === 0,
      version: panelState.version,
      windows: Object.keys(panelState.windows || {}),
      active: Object.assign({}, panelState.active),
      errors: validation.errors,
      mismatches,
    }
  }

  return {
    // lifecycle
    reconcile,
    registerWindow,
    unregisterWindow,
    // reads
    panelState: currentState,
    stateWindow,
    unitOf,
    unitsOfWindow,
    unitForSession,
    activeUnitOf,
    activeSessionOf,
    activeSessionOfKey,
    isNewSessionMode,
    setNewSessionMode,
    allAiUnits,
    allStateWindows,
    layoutOf,
    minWindowWidth,
    queueOf,
    queueSummaryOf,
    stateSnapshot,
    registry: () => stateSnapshot().registry,
    inspect,
    // view writes
    patchAiUnit,
    setUnitSessionView,
    setUnitTitle,
    setUnitGrowthMeta,
    // topology
    ensureUnitForSession,
    addAiUnit,
    removeAiUnit,
    moveUnitToWindow,
    clearAiUnits,
    // panels
    showPanel,
    hidePanel: hidePanelById,
    setPanelWidth,
    setPanelWidths,
    setWindowBaseWidth,
    setPanelOrder,
    commitWindowState,
    applyPersistedPanelSummary,
    applyUnitWidths,
    applyWindowWidth,
    setActiveSession,
    setWindowActiveSession,
    activateSessionForWindow,
    activateUnit,
    // queue mirror
    setQueue,
  }
}

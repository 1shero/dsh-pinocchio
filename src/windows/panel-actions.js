// Panel/window layout actions: the single imperative coordinator that wires
// canonical panelState (`panel-runtime.js`), centralized pure geometry/layout
// planning (`panel-layout.js`), and window chrome records (`x/y/w/h`).
import {
  DEFAULT_WINDOW_SIZE,
  PANEL_COMFORT_WIDTH,
  PANEL_SPLITTER,
  UNIT_MIN_WIDTH,
  UNIT_SPLITTER,
  WINDOW_MIN,
  panelMinWidth,
  windowMinWidth,
} from './panel-state.js'
import { planPanelToggle, planWindowGrowthForPanels } from './panel-layout.js'

function text(value) {
  return value === undefined || value === null ? '' : String(value)
}

/**
 * @param {object} deps
 * @param {() => object} deps.getState
 * @param {(next: object) => void} deps.patch
 * @param {(id: string, next: object) => void} deps.patchWindow
 * @param {object} deps.runtime createPanelRuntime() instance
 * @param {(id: string) => object|null} deps.windowById
 * @param {(text: string) => void} [deps.setTip]
 * @param {() => object|null} [deps.availablePanels]
 * @param {(sourceWinId: string, unit: object) => string} [deps.openIndependentWindow]
 * @param {(unit: object, removed: object) => void} [deps.onUnitRemoved]
 * @param {(winId: string, panelId: string) => void} [deps.onPanelShown]
 */
export function createPanelActions(deps) {
  const getState = deps.getState
  const patch = deps.patch
  const patchWindow = deps.patchWindow
  const runtime = deps.runtime
  const windowById = deps.windowById
  const setTip = typeof deps.setTip === 'function' ? deps.setTip : () => undefined
  const availablePanels = typeof deps.availablePanels === 'function' ? deps.availablePanels : () => null
  const openIndependentWindow = typeof deps.openIndependentWindow === 'function' ? deps.openIndependentWindow : () => ''
  const onUnitRemoved = typeof deps.onUnitRemoved === 'function' ? deps.onUnitRemoved : () => undefined
  const onPanelShown = typeof deps.onPanelShown === 'function' ? deps.onPanelShown : () => undefined
  const onAnimateGeometry = typeof deps.onAnimateGeometry === 'function' ? deps.onAnimateGeometry : null
  const bringToFront = typeof deps.bringToFront === 'function' ? deps.bringToFront : null
  const onCloseWindow = typeof deps.onCloseWindow === 'function' ? deps.onCloseWindow : null

  function layoutOf(winId) {
    return runtime.layoutOf(winId)
  }

  /** Measure the desktop canvas width and window border allowance when in DOM. */
  function canvasMetrics(win) {
    if (typeof document === 'undefined' || typeof document.querySelector !== 'function') {
      return { canvasWidth: Infinity, borderX: 2 }
    }
    const canvas = document.querySelector('.fm-canvas')
    const rawCanvasW = canvas ? Math.round(canvas.getBoundingClientRect().width) : 0
    const canvasWidth = rawCanvasW > 0 ? rawCanvasW : Infinity
    let borderX = 2
    if (win && win.id) {
      const escaped = String(win.id).replace(/"/g, '\\"')
      const frame = document.querySelector('.fm-win[data-win-id="' + escaped + '"]')
      if (frame) {
        const measured = Math.round(frame.getBoundingClientRect().width - (Number(win.w) || 0))
        if (Number.isFinite(measured) && measured >= 0 && measured <= 16) borderX = measured
      }
    }
    return { canvasWidth, borderX }
  }

  /** Grow a floating window to at least the minimum width needed by its layout. */
  function ensureWindowMin(winId) {
    const win = windowById(winId)
    if (!win) return null
    if (win.maximized === true || Boolean(win.tile)) return win
    const required = runtime.minWindowWidth(winId)
    if (!(required > 0) || win.w >= required) return win
    patchWindow(winId, { w: required })
    runtime.applyWindowWidth(winId, required)
    return Object.assign({}, win, { w: required })
  }

  /**
   * Toggle one panel using the centralized `planPanelToggle` solver:
   *   - hiding the last visible panel is refused;
   *   - showing absorbs slack above existing panels' `preferredWidth` inward
   *     first, then expands outward on the opened panel's side (left/right),
   *     clamping to the canvas and falling back to proportional compression
   *     without overwriting any panel's `preferredWidth`;
   *   - hiding restores compressed siblings first, then shrinks outward back
   *     towards `baseWidth` / `preferredWidth` and restores `x` if clamped.
   */
  function togglePanel(winId, panelId) {
    const win = windowById(winId)
    let panelState = runtime.stateWindow(winId)
    if (!win || !panelState) return { ok: false, reason: 'no-window' }
    const id = text(panelId)
    const panel = panelState.panels[id]
    if (!panel) return { ok: false, reason: 'unknown-panel' }

    const available = availablePanels()
    if (panel.hidden) {
      if (available && available[id] === false) return { ok: false, reason: 'unavailable' }
      if (id === 'preview') {
        const info = typeof getState === 'function' && getState() ? getState().info : null
        if (info && info.preview === false) return { ok: false, reason: 'unavailable' }
      }
      if (id === 'ai' && (!Array.isArray(panel.units) || panel.units.length === 0)) {
        runtime.ensureUnitForSession(winId, runtime.activeSessionOf(winId))
        panelState = runtime.stateWindow(winId)
        if (!panelState) return { ok: false, reason: 'no-window' }
      }
    }

    const latestWin = windowById(winId) || win
    const metrics = canvasMetrics(latestWin)
    const plan = planPanelToggle(panelState, latestWin, id, {
      available,
      canvasWidth: metrics.canvasWidth,
      borderX: metrics.borderX,
    })
    if (!plan || plan.ok === false) {
      if (plan && plan.reason === 'last-panel') {
        if (id === 'ai' && onCloseWindow) {
          onCloseWindow(winId)
          return { ok: true, hidden: true, windowClosed: true }
        }
        setTip('至少保留一个面板')
      }
      return plan
    }

    const computePaneMetrics = (layout) => {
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

    const prevMetrics = computePaneMetrics(runtime.layoutOf(winId))
    const prevPaneWidths = prevMetrics.widths
    const prevPaneOffsets = prevMetrics.offsets
    const prevOrder = prevMetrics.order

    runtime.commitWindowState(winId, plan.windowState)

    const prevGeo = { x: latestWin.x, y: latestWin.y, w: latestWin.w, h: latestWin.h }
    let nextGeo = prevGeo
    if (latestWin.maximized !== true && !latestWin.tile) {
      const nextPatch = {}
      if (plan.geometryChanged) {
        nextPatch.x = plan.geometry.x
        nextPatch.w = plan.geometry.w
        nextGeo = {
          x: plan.geometry.x,
          y: prevGeo.y,
          w: plan.geometry.w,
          h: prevGeo.h,
        }
      }
      if (JSON.stringify(latestWin.panelShift || null) !== JSON.stringify(plan.panelShift || null)) {
        nextPatch.panelShift = plan.panelShift
      }
      if (Object.keys(nextPatch).length > 0) patchWindow(winId, nextPatch)
    }

    // Compute next pane metrics AFTER patching window geometry so floating
    // width-changing panel toggles measure widths against the new `win.w`.
    const nextMetrics = computePaneMetrics(runtime.layoutOf(winId))
    const nextPaneWidths = nextMetrics.widths
    const nextPaneOffsets = nextMetrics.offsets
    const nextOrder = nextMetrics.order
    const updatedForOrder = runtime.stateWindow(winId)
    const canonicalPanelOrder =
      updatedForOrder && Array.isArray(updatedForOrder.panelOrder) && updatedForOrder.panelOrder.length
        ? updatedForOrder.panelOrder.slice()
        : ['ai', 'files', 'preview']

    if (onAnimateGeometry) {
      onAnimateGeometry(winId, prevGeo, nextGeo, {
        prevPaneWidths,
        nextPaneWidths,
        prevPaneOffsets,
        nextPaneOffsets,
        prevOrder,
        nextOrder,
        panelOrder: canonicalPanelOrder,
        splitterWidth: PANEL_SPLITTER,
        toggledPanel: id,
        shown: !plan.hidden,
      })
    }

    if (!plan.hidden) onPanelShown(winId, id)

    const updatedState = runtime.stateWindow(winId)
    return {
      ok: true,
      hidden: plan.hidden,
      panel: updatedState ? updatedState.panels[id] : plan.windowState.panels[id],
      grown: Boolean(plan.grown),
    }
  }

  /**
   * Shrink the AI panel and host window by the exact width vacated when a
   * concurrent AI unit is cancelled or popped out into its own window.
   */
  function shrinkHostAfterUnitRemoval(winId, options) {
    const win = windowById(winId)
    if (!win) return
    const current = runtime.stateWindow(winId)
    if (!current || current.panels.ai.hidden) {
      runtime.applyWindowWidth(winId, win.w)
      return
    }
    const remainingUnits = Array.isArray(current.panels.ai.units) ? current.panels.ai.units : []
    if (remainingUnits.length === 0) {
      runtime.applyWindowWidth(winId, win.w)
      return
    }
    const beforePanelW = Math.max(0, Math.round(Number(options && options.beforePanelW) || 0))
    const removedUnitW = Math.max(UNIT_MIN_WIDTH.ai, Math.round(Number(options && options.removedUnitW) || 0))
    const anchorSide = options && options.anchorSide === 'left' ? 'left' : 'right'
    const remainingWidths = options && options.remainingWidths ? options.remainingWidths : null

    const shrinkAmount = removedUnitW + UNIT_SPLITTER
    const minPanelAfter = panelMinWidth(remainingUnits)
    const nextPanelW = Math.max(minPanelAfter, beforePanelW > 0 ? beforePanelW - shrinkAmount : minPanelAfter)
    const actualPanelShrink = Math.max(0, beforePanelW - nextPanelW)

    runtime.setPanelWidth(winId, 'ai', nextPanelW)

    let targetWinW = Math.max(1, Math.round(Number(win.w) || DEFAULT_WINDOW_SIZE.w))
    if (win.maximized !== true && actualPanelShrink > 0) {
      const minWinAfter = Math.max(WINDOW_MIN.w, runtime.minWindowWidth(winId))
      targetWinW = Math.max(minWinAfter, targetWinW - actualPanelShrink)
      const deltaW = Math.max(0, Math.round(Number(win.w) || targetWinW) - targetWinW)
      const nextX =
        anchorSide === 'left' ? Math.max(0, Math.round(Number(win.x) || 0) + deltaW) : Math.round(Number(win.x) || 0)
      patchWindow(winId, { x: nextX, w: targetWinW, panelShift: null })
      const currentBase = Number(current.baseWidth) || DEFAULT_WINDOW_SIZE.w
      if (targetWinW < currentBase) runtime.setWindowBaseWidth(winId, targetWinW)
    }

    runtime.applyWindowWidth(winId, targetWinW)
    if (remainingUnits.length >= 2 && remainingWidths) {
      runtime.applyUnitWidths(winId, remainingWidths)
    }
  }

  /**
   * Close one AI session unit (browser-tab semantics):
   *   - >= 2 concurrent units: remove the unit and shrink AI panel & window by
   *     the exact width of the removed unit + its splitter;
   *   - sole displayed unit with other visible panels: hide the AI panel;
   *   - sole displayed unit when AI is the only visible panel: close the window.
   */
  function cancelUnit(unitId) {
    const found = runtime.unitOf(unitId)
    if (!found) {
      setTip('这个会话单元已经不存在')
      return { ok: false, reason: 'not-found' }
    }
    const layout = runtime.layoutOf(found.windowId)
    if (layout && layout.aiUnits.length <= 1) {
      const visiblePanels = Array.isArray(layout.order) ? layout.order : []
      if (visiblePanels.length <= 1 && onCloseWindow) {
        onCloseWindow(found.windowId)
        return { ok: true, unit: found.unit, windowId: found.windowId, windowClosed: true, remaining: 0 }
      }
      const state = typeof getState === 'function' ? getState() : null
      const archivedIds = Array.isArray(state && state.archivedIds) ? state.archivedIds : []
      const closedSid = text(found.unit && found.unit.sessionId)
      if (closedSid && archivedIds.includes(closedSid) && typeof runtime.setWindowActiveSession === 'function') {
        runtime.setWindowActiveSession(found.windowId, '')
      }
      const toggled = togglePanel(found.windowId, 'ai')
      if (toggled && toggled.ok) {
        return {
          ok: true,
          unit: found.unit,
          windowId: found.windowId,
          panelHidden: true,
          windowClosed: Boolean(toggled.windowClosed),
          remaining: 0,
        }
      }
      return toggled || { ok: false, reason: 'last-panel' }
    }
    const anchorSide = layout && layout.order[0] === 'ai' ? 'left' : 'right'
    const beforePanelW = layout ? layout.widths.ai : 0
    const unitEntry = layout ? layout.aiUnits.find((entry) => entry.id === unitId) : null
    const removedUnitW = Math.max(
      UNIT_MIN_WIDTH.ai,
      Math.round((unitEntry && unitEntry.width) || found.unit.width || found.unit.lastWidth || PANEL_COMFORT_WIDTH.ai),
    )
    const remainingWidths = {}
    if (layout) {
      for (const entry of layout.aiUnits) {
        if (entry.id !== unitId) remainingWidths[entry.id] = entry.width
      }
    }
    const removed = runtime.removeAiUnit(unitId)
    if (!removed || removed.ok === false) {
      setTip('这个会话单元已经不存在')
      return removed
    }
    onUnitRemoved(removed.unit, removed)
    shrinkHostAfterUnitRemoval(removed.windowId, {
      beforePanelW,
      removedUnitW,
      anchorSide,
      remainingWidths,
    })
    return removed
  }

  /**
   * Add a concurrent AI unit (§5.1) and grow the host window via the unified
   * slack-absorption + outward-growth + canvas-clamping planner.
   */
  function addConcurrentUnit(winId, sessionId, options) {
    const win = windowById(winId)
    const beforeW = Number(win && win.w) || 0
    const beforeX = Number(win && win.x) || 0
    const beforeLayout = runtime.layoutOf(winId)
    const beforePanel = beforeLayout ? beforeLayout.widths.ai : 0
    const growEpoch = Number(win && win.sizeEpoch) || 0
    const added = runtime.addAiUnit(winId, sessionId, options)
    if (!added || added.ok === false) {
      if (added && added.reason === 'limit') {
        setTip('已达到本工作区 ' + added.max + ' 个可见 AI 单元上限')
      } else if (added && added.reason === 'already-visible') {
        setTip('这个会话已经在工作区中显示')
        if (added.windowId) {
          if (bringToFront) bringToFront(added.windowId)
          else patch({ focusId: added.windowId })
        }
      }
      return added
    }
    const latestWin = windowById(winId)
    const latestState = runtime.stateWindow(winId)
    if (latestWin && latestState) {
      const layoutAfter = runtime.layoutOf(winId)
      const anchorSide = layoutAfter && layoutAfter.order[0] === 'ai' ? 'left' : 'right'
      const metrics = canvasMetrics(latestWin)
      const plan = planWindowGrowthForPanels(latestState, latestWin, anchorSide, {
        available: availablePanels(),
        canvasWidth: metrics.canvasWidth,
        borderX: metrics.borderX,
      })
      if (plan) {
        runtime.commitWindowState(winId, plan.windowState)
        if (latestWin.maximized !== true && (plan.geometry.w !== beforeW || plan.geometry.x !== beforeX)) {
          patchWindow(winId, { x: plan.geometry.x, w: plan.geometry.w })
        }
        runtime.setUnitGrowthMeta(added.unit.id, {
          windowGrowth: Math.max(0, plan.geometry.w - beforeW),
          windowBeforeW: beforeW,
          panelBeforeW: beforePanel,
          growEpoch,
        })
      }
    }
    return added
  }

  /**
   * Pop one AI unit out into its own AI-only window in the same workspace (§5.3).
   */
  function popOutUnit(unitId, options) {
    const found = runtime.unitOf(unitId)
    if (!found) return { ok: false, reason: 'not-found' }
    const sourceId = found.windowId
    const source = windowById(sourceId)
    if (!source) return { ok: false, reason: 'no-window' }
    const sourceLayout = runtime.layoutOf(sourceId)
    const visibleUnits = sourceLayout ? sourceLayout.aiUnits.length : 0
    if (visibleUnits < 2) {
      setTip('面板只有一个会话单元时不能独立')
      return { ok: false, reason: 'single-unit' }
    }
    const layoutUnit = sourceLayout ? sourceLayout.aiUnits.find((entry) => entry.id === unitId) : null
    const sourceAnchorSide = sourceLayout && sourceLayout.order[0] === 'ai' ? 'left' : 'right'
    const beforeSourcePanelW = sourceLayout ? sourceLayout.widths.ai : 0
    const remainingWidths = {}
    if (sourceLayout) {
      for (const entry of sourceLayout.aiUnits) {
        if (entry.id !== unitId) remainingWidths[entry.id] = entry.width
      }
    }
    const targetWidth = Math.max(
      UNIT_MIN_WIDTH.ai,
      Math.round(
        (layoutUnit && layoutUnit.width) || found.unit.width || found.unit.lastWidth || PANEL_COMFORT_WIDTH.ai,
      ),
    )
    const targetHeight = Math.max(WINDOW_MIN.h, Math.round(Number(source.h) || DEFAULT_WINDOW_SIZE.h))
    const targetId = openIndependentWindow(sourceId, found.unit, {
      width: targetWidth,
      height: targetHeight,
      dropPoint: options && options.dropPoint ? options.dropPoint : null,
    })
    if (!targetId) return { ok: false, reason: 'no-window' }
    const moved = runtime.moveUnitToWindow(unitId, targetId)
    if (!moved || moved.ok === false) return moved

    const targetLayout = runtime.layoutOf(targetId)
    if (targetLayout && targetLayout.order.indexOf('files') >= 0) {
      runtime.hidePanel(targetId, 'files')
    }
    if (moved.hiddenSource) {
      const sourceNow = windowById(sourceId)
      if (sourceNow) runtime.applyWindowWidth(sourceId, sourceNow.w)
    } else {
      shrinkHostAfterUnitRemoval(sourceId, {
        beforePanelW: beforeSourcePanelW,
        removedUnitW: targetWidth,
        anchorSide: sourceAnchorSide,
        remainingWidths,
      })
    }
    patchWindow(targetId, {
      w: targetWidth,
      h: targetHeight,
      baseW: 0,
    })
    runtime.setWindowBaseWidth(targetId, targetWidth)
    runtime.setPanelWidth(targetId, 'ai', targetWidth)
    const targetWin = windowById(targetId)
    if (targetWin) runtime.applyWindowWidth(targetId, targetWin.w)
    ensureWindowMin(targetId)
    setTip('已拆分为独立会话窗口')
    return moved
  }

  /**
   * Commit a drag of the splitter between two adjacent panels: the two panels
   * trade width 1:1 and update both panels' `preferredWidth`. All other panels
   * keep their widths.
   */
  function commitPanelSplit(winId, leftPanel, rightPanel, nextLeftWidth, nextRightWidth) {
    const layout = runtime.layoutOf(winId)
    if (!layout) return null
    const left = text(leftPanel)
    const right = text(rightPanel)
    const order = layout.order
    const leftIndex = order.indexOf(left)
    const rightIndex = order.indexOf(right)
    if (leftIndex < 0 || rightIndex < 0 || Math.abs(leftIndex - rightIndex) !== 1) return null
    const leftMin = layout.panelMin[left] || 0
    const rightMin = layout.panelMin[right] || 0
    const layoutTotal = layout.widths[left] + layout.widths[right]
    const hasRight = nextRightWidth !== undefined && nextRightWidth !== null && Number.isFinite(Number(nextRightWidth))
    const measuredTotal = hasRight
      ? Math.round(Number(nextLeftWidth) || 0) + Math.round(Number(nextRightWidth) || 0)
      : layoutTotal
    const total = Math.max(layoutTotal, measuredTotal)
    if (total < leftMin + rightMin) return null

    let nextLeft
    let nextRight
    if (left === 'files' && hasRight) {
      nextRight = Math.max(rightMin, Math.min(total - leftMin, Math.round(Number(nextRightWidth))))
      nextLeft = Math.max(leftMin, total - nextRight)
    } else {
      nextLeft = Math.max(leftMin, Math.min(total - rightMin, Math.round(Number(nextLeftWidth) || 0)))
      nextRight = total - nextLeft
    }

    // Seed all visible panels' preferredWidths from current rendered widths so
    // non-split panels keep their exact screen widths without shifting.
    const nextWidths = {}
    for (const id of order) nextWidths[id] = layout.widths[id]
    if (left === 'files') {
      nextWidths[right] = nextRight
      nextWidths.files =
        total > layoutTotal && layoutTotal >= leftMin + nextRight
          ? Math.max(leftMin, layoutTotal - nextRight)
          : nextLeft
    } else if (right === 'files') {
      nextWidths[left] = nextLeft
      nextWidths.files =
        total > layoutTotal && layoutTotal >= rightMin + nextLeft
          ? Math.max(rightMin, layoutTotal - nextLeft)
          : nextRight
    } else {
      nextWidths[left] = nextLeft
      nextWidths[right] = nextRight
    }

    runtime.setPanelWidths(winId, nextWidths)
    const win = windowById(winId)
    if (win) runtime.applyWindowWidth(winId, win.w)
    return { left, right, leftWidth: nextLeft, rightWidth: nextRight }
  }

  /** Commit a drag of the splitter between two AI units of the same panel. */
  function commitUnitSplit(winId, leftUnitId, rightUnitId, nextLeftWidth) {
    const layout = runtime.layoutOf(winId)
    if (!layout) return null
    const units = layout.aiUnits
    const leftIndex = units.findIndex((unit) => unit.id === text(leftUnitId))
    const rightIndex = units.findIndex((unit) => unit.id === text(rightUnitId))
    if (leftIndex < 0 || rightIndex !== leftIndex + 1) return null
    const left = units[leftIndex]
    const right = units[rightIndex]
    const total = left.width + right.width
    const minimum = UNIT_MIN_WIDTH.ai
    if (total < minimum * 2) return null
    const nextLeft = Math.max(minimum, Math.min(total - minimum, Math.round(Number(nextLeftWidth) || 0)))
    const nextRight = total - nextLeft
    const widths = {}
    for (const unit of units) widths[unit.id] = unit.width
    widths[left.id] = nextLeft
    widths[right.id] = nextRight
    runtime.applyUnitWidths(winId, widths)
    return { left: left.id, right: right.id, leftWidth: nextLeft, rightWidth: nextRight }
  }

  /**
   * Commit a window resize (edge or corner drag):
   *   - Solo panel: updates `baseWidth` and transient rendered `width` without
   *     overwriting the panel's multi-panel `preferredWidth`.
   *   - Multi-panel (>= 2 visible): commits visible panels' `preferredWidth`
   *     from `resizeMeta.widths` (edge cascade or corner proportional scale) and
   *     caps `baseWidth` if the user shrank the window below it.
   */
  function commitWindowResize(winId, geometry, resizeMeta) {
    const win = windowById(winId)
    if (!win) return null
    const isVerticalOnly = Boolean(resizeMeta && (resizeMeta.kind === 'n' || resizeMeta.kind === 's'))
    const next = {
      x: Math.round(Number(geometry && geometry.x) || 0),
      y: Math.round(Number(geometry && geometry.y) || 0),
      w: isVerticalOnly
        ? Math.max(1, Math.round(Number(win.w) || DEFAULT_WINDOW_SIZE.w))
        : Math.max(1, Math.round(Number(geometry && geometry.w) || win.w)),
      h: Math.max(WINDOW_MIN.h, Math.round(Number(geometry && geometry.h) || win.h)),
      panelShift: null,
      tile: isVerticalOnly ? win.tile || null : null,
    }
    if (!isVerticalOnly) {
      const minimum = runtime.minWindowWidth(winId)
      if (next.w < minimum) next.w = minimum
    }
    next.sizeEpoch = (Number(win.sizeEpoch) || 0) + 1
    patchWindow(winId, next)

    const mw = runtime.stateWindow(winId)
    const layout = runtime.layoutOf(winId)
    if (layout && mw) {
      if (layout.order.length >= 2) {
        if (resizeMeta && resizeMeta.widths && typeof resizeMeta.widths === 'object') {
          const visibleWidths = {}
          for (const id of layout.order) {
            const val = Number(resizeMeta.widths[id])
            if (Number.isFinite(val) && val > 0) visibleWidths[id] = val
          }
          if (Object.keys(visibleWidths).length > 0) {
            runtime.setPanelWidths(winId, visibleWidths)
          }
        }
        const currentBase = Number(mw.baseWidth) || DEFAULT_WINDOW_SIZE.w
        if (next.w < currentBase) runtime.setWindowBaseWidth(winId, next.w)
      } else if (layout.order.length === 1) {
        runtime.setWindowBaseWidth(winId, next.w)
      }
    }

    runtime.applyWindowWidth(winId, next.w)
    return next
  }

  /** Split the window width into the visible panels (used by the frame). */
  function panelWidths(winId) {
    return runtime.layoutOf(winId)
  }

  return {
    layoutOf,
    ensureWindowMin,
    togglePanel,
    cancelUnit,
    addConcurrentUnit,
    popOutUnit,
    commitPanelSplit,
    commitUnitSplit,
    commitWindowResize,
    panelWidths,
    panelMinWidth,
    windowMinWidth,
  }
}

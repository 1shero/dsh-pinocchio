// Window drag and edge/corner resize.
//
// Chrome-only state (position/size) still lives on the window record, while
// panel sizing math comes from the centralized pure solver (`panel-layout.js`).
// During a drag the DOM is painted directly and on pointerup a single atomic
// commit flows through `panelActions.commitWindowResize`.
import { guard } from '../core/errors.js'
import { WINDOW_MIN, solveCornerResize, solveEdgeResize } from './panel-layout.js'
import { fitUnitWidths, paintFixedWidth, panelSelector } from './panel-dom.js'
import {
  UNSNAP_DRAG_THRESHOLD,
  clampWindowDragPosition,
  computeTileBounds,
  computeUnsnapBounds,
  detectSnapZone,
} from './window-tiling.js'

const GRIP_CURSORS = {
  nw: 'nwse-resize',
  se: 'nwse-resize',
  ne: 'nesw-resize',
  sw: 'nesw-resize',
  n: 'ns-resize',
  s: 'ns-resize',
  w: 'col-resize',
  e: 'col-resize',
}

/**
 * Pure hit-test: true ONLY when `(clientX, clientY)` sits inside an eligible
 * target folder window's file-panel tab-strip merge zone (never over its AI
 * column, preview column, or file grid body).
 */
export function isPointerInTabMergeZone(node, clientX, clientY) {
  if (!node || typeof node.getBoundingClientRect !== 'function') return false
  if (node.getAttribute && node.getAttribute('data-win-kind') === 'trash') return false
  const hasQuery = typeof node.querySelector === 'function'
  if (hasQuery && node.querySelector('.fm-win-main.fm-files-hidden')) return false
  if (hasQuery && (node.querySelector('.fm-prism-root') || node.querySelector('.fm-prism-workbench'))) return false

  const filePanel = hasQuery ? node.querySelector('.fm-file-panel') : null
  const fileRect =
    filePanel && typeof filePanel.getBoundingClientRect === 'function' ? filePanel.getBoundingClientRect() : null
  if (fileRect && fileRect.width > 0 && fileRect.height > 0) {
    const insideX = clientX >= fileRect.left + 4 && clientX <= fileRect.right - 4
    if (!insideX) return false
    const tabsEl = hasQuery ? node.querySelector('.fm-file-tabs') : null
    const tabsRect =
      tabsEl && typeof tabsEl.getBoundingClientRect === 'function' ? tabsEl.getBoundingClientRect() : null
    if (tabsRect && tabsRect.height >= 24) {
      return clientY >= tabsRect.top - 2 && clientY <= tabsRect.bottom + 4
    }
    // Single-tab window (hidden at height 0 or mid-transition 0 -> 28px): keep the
    // full top 30px reveal strip stable so a stationary cursor never flickers.
    const bottomBound = Math.max(tabsRect && tabsRect.height > 0 ? tabsRect.bottom + 4 : 0, fileRect.top + 30)
    return clientY >= fileRect.top - 4 && clientY <= bottomBound
  }

  // Fallback for synthetic DOM stubs without child `.fm-file-panel`: match the tab-strip band right below the 32px titlebar.
  const winRect = node.getBoundingClientRect()
  if (!winRect || winRect.width <= 0 || winRect.height <= 0) return false
  return (
    clientX >= winRect.left + 6 &&
    clientX <= winRect.right - 6 &&
    clientY >= winRect.top + 24 &&
    clientY <= winRect.top + 62
  )
}

/**
 * @param {object} deps
 * @param {(id: string, patch: object) => void} deps.patchWindow
 * @param {(id: string) => void} deps.bringToFront
 * @param {{show: () => void, hide: () => void}} deps.shield
 * @param {object} deps.runtime canonical panel runtime
 * @param {object} deps.panelActions panel/window action service
 * @param {(id: string) => any} deps.windowById raw window lookup
 */
export function createWindowDrag(deps) {
  const patchWindow = deps.patchWindow
  const bringToFront = deps.bringToFront
  const shield = deps.shield
  const runtime = deps.runtime
  const panelActions = deps.panelActions
  const onSnapPreview = typeof deps.onSnapPreview === 'function' ? deps.onSnapPreview : null
  const onSnapCommit = typeof deps.onSnapCommit === 'function' ? deps.onSnapCommit : null
  const onTabMergePreview = typeof deps.onTabMergePreview === 'function' ? deps.onTabMergePreview : null
  const onTabMergeCommit = typeof deps.onTabMergeCommit === 'function' ? deps.onTabMergeCommit : null
  const onLiveResizeFilesWidth = typeof deps.onLiveResizeFilesWidth === 'function' ? deps.onLiveResizeFilesWidth : null

  /**
   * Detect whether the pointer while dragging a folder window is hovering over
   * another eligible folder window's file-panel tab-strip merge hotzone,
   * respecting foreground window occlusion.
   */
  function detectTabMergeTarget(sourceWinId, clientX, clientY) {
    if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return null
    const frames = Array.from(document.querySelectorAll('.fm-win'))
    // Prefer topmost window by zIndex (later DOM order breaks ties).
    const indexed = frames.map((node, idx) => ({ node, idx, z: Number(node.style && node.style.zIndex) || 0 }))
    indexed.sort((a, b) => b.z - a.z || b.idx - a.idx)
    for (const item of indexed) {
      const node = item.node
      const id = node.getAttribute('data-win-id')
      if (!id || id === sourceWinId || node.classList.contains('is-minimized')) continue
      const rect = node.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) continue
      if (isPointerInTabMergeZone(node, clientX, clientY)) {
        return id
      }
      // Foreground window covering pointer outside its tab-strip hotzone occludes windows beneath it.
      if (clientX >= rect.left && clientX <= rect.right && clientY >= rect.top && clientY <= rect.bottom) {
        return null
      }
    }
    return null
  }

  function raiseFrame(frame) {
    if (!frame || !frame.style) return { prevZIndex: '', raisedZIndex: '' }
    const prevZIndex = frame.style.zIndex || ''
    let max = 0
    if (typeof document !== 'undefined' && typeof document.querySelectorAll === 'function') {
      for (const node of document.querySelectorAll('.fm-win')) {
        const value = Number(node.style.zIndex)
        if (value > max) max = value
      }
    }
    const raisedZIndex = String(max + 1)
    frame.style.zIndex = raisedZIndex
    return { prevZIndex, raisedZIndex }
  }

  function releaseFrame(frame, prevZIndex, raisedZIndex) {
    if (!frame || !frame.style) return
    // Only restore if React has not already committed a new stacking zIndex.
    const restore = () => {
      if (!raisedZIndex || frame.style.zIndex === raisedZIndex) {
        frame.style.zIndex = prevZIndex || ''
      }
    }
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(restore)
    else restore()
  }

  function panelNode(frame, id) {
    const selector = panelSelector(id)
    return frame && selector ? frame.querySelector(selector) : null
  }

  function unitNodes(frame) {
    return frame && typeof frame.querySelectorAll === 'function'
      ? Array.from(frame.querySelectorAll('.fm-ai[data-panel-win-id]'))
      : []
  }

  function paintPanel(frame, id, width) {
    paintFixedWidth(panelNode(frame, id), width)
  }

  /** Resize every AI unit to fill the panel while the window edge/corner is dragged. */
  function fitUnits(frame, panelWidth, initialMeasured) {
    const nodes = unitNodes(frame)
    if (nodes.length === 0) return
    const measured =
      Array.isArray(initialMeasured) && initialMeasured.length === nodes.length
        ? initialMeasured
        : nodes.map((node) => node.getBoundingClientRect().width)
    const widths = fitUnitWidths(measured, panelWidth)
    if (!widths) return
    nodes.forEach((node, index) => paintFixedWidth(node, widths[index]))
  }

  // Title-bar move state
  let moving = null
  // Resize state
  let grip = null

  function canvasRect() {
    const node =
      typeof document !== 'undefined' && typeof document.querySelector === 'function'
        ? document.querySelector('.fm-canvas')
        : null
    if (!node) {
      const iw = typeof window !== 'undefined' && Number(window.innerWidth) > 0 ? window.innerWidth : 1600
      const ih = typeof window !== 'undefined' && Number(window.innerHeight) > 0 ? window.innerHeight : 900
      return { left: 0, top: 0, width: Math.max(0, iw), height: Math.max(0, ih) }
    }
    const rect = node.getBoundingClientRect()
    return {
      left: Number(rect.left) || 0,
      top: Number(rect.top) || 0,
      width: Math.max(0, Number(rect.width) || 0),
      height: Math.max(0, Number(rect.height) || 0),
    }
  }

  function canvasBounds() {
    const rect = canvasRect()
    return { w: rect.width, h: rect.height }
  }

  function finishMove() {
    const state = moving
    if (state) moving = null
    window.removeEventListener('pointermove', onMove, true)
    window.removeEventListener('pointerup', finishMove, true)
    window.removeEventListener('pointercancel', finishMove, true)
    window.removeEventListener('blur', finishMove)
    shield.hide()
    if (onSnapPreview) onSnapPreview(null, null)
    if (onTabMergePreview) onTabMergePreview(null)
    if (!state) return
    if (state.frame && state.frame.style) {
      state.frame.style.transform = ''
      state.frame.style.willChange = ''
      state.frame.style.opacity = ''
    }
    if (state.mergeTargetWinId && onTabMergeCommit) {
      let mergedOk = false
      try {
        mergedOk = onTabMergeCommit(state.win.id, state.mergeTargetWinId) !== false
      } catch {
        mergedOk = false
      }
      if (mergedOk) {
        releaseFrame(state.frame, state.prevZIndex, state.raisedZIndex)
        return
      }
    }
    if (state.activeZone && state.activeBounds && onSnapCommit) {
      const b = state.activeBounds
      const fromVisualGeo = {
        x: Math.round(state.x),
        y: Math.round(state.y),
        w: Math.round(state.w),
        h: Math.round(state.h),
      }
      // Resync imperative DOM style written during unsnap drag so React's style
      // diff never skips properties whose values match the previous tile (e.g. tl -> bl).
      if (state.frame && state.frame.style) {
        if (state.activeZone === 'top') {
          state.frame.style.left = '8px'
          state.frame.style.top = '8px'
          state.frame.style.right = '8px'
          state.frame.style.bottom = '8px'
          state.frame.style.width = 'auto'
          state.frame.style.height = 'auto'
        } else {
          state.frame.style.right = ''
          state.frame.style.bottom = ''
          state.frame.style.left = Math.round(b.x) + 'px'
          state.frame.style.top = Math.round(b.y) + 'px'
          state.frame.style.width = Math.round(b.w) + 'px'
          state.frame.style.height = Math.round(b.h) + 'px'
        }
      }
      const clampedRestore = state.win.restore || {
        x: Math.max(
          0,
          Math.min(
            Math.max(0, Math.round(canvasRect().width - state.w - (Number(state.borderX) || 0))),
            fromVisualGeo.x,
          ),
        ),
        y: Math.max(
          0,
          Math.min(
            Math.max(0, Math.round(canvasRect().height - state.h - (Number(state.borderY) || 0))),
            fromVisualGeo.y,
          ),
        ),
        w: fromVisualGeo.w,
        h: fromVisualGeo.h,
      }
      onSnapCommit(state.win.id, state.activeZone, state.activeBounds, {
        fromVisualGeo,
        preTileRestore: clampedRestore,
      })
    } else if (state.unsnapped) {
      patchWindow(state.win.id, {
        x: Math.round(state.x),
        y: Math.round(state.y),
        w: Math.round(state.w),
        h: Math.round(state.h),
        maximized: false,
        tile: null,
        restore: null,
        panelShift: null,
      })
      runtime.applyWindowWidth(state.win.id, Math.round(state.w))
    } else if (state.x !== state.win.x || state.y !== state.win.y) {
      patchWindow(state.win.id, { x: Math.round(state.x), y: Math.round(state.y), panelShift: null })
    }
    bringToFront(state.win.id)
    releaseFrame(state.frame, state.prevZIndex, state.raisedZIndex)
  }

  function onMove(moveEvent) {
    const state = moving
    if (!state || moveEvent.pointerId !== state.pointer) return
    const win = state.win
    const rect = canvasRect()
    const borderX = Number(state.borderX) || 0
    const borderY = Number(state.borderY) || 0

    // Dragging a maximized or tiled window past threshold unsnaps cleanly under pointer.
    if ((win.maximized === true || Boolean(win.tile)) && !state.unsnapped) {
      const dist = Math.hypot(moveEvent.clientX - state.startClientX, moveEvent.clientY - state.startClientY)
      if (dist <= UNSNAP_DRAG_THRESHOLD) return
      const restored = computeUnsnapBounds(win, moveEvent.clientX, moveEvent.clientY, rect)
      state.unsnapped = true
      state.startX = restored.x
      state.startY = restored.y
      state.w = restored.w
      state.h = restored.h
      state.startClientX = moveEvent.clientX
      state.startClientY = moveEvent.clientY
      if (state.frame && state.frame.style) {
        state.frame.style.right = ''
        state.frame.style.bottom = ''
        state.frame.style.left = restored.x + 'px'
        state.frame.style.top = restored.y + 'px'
        state.frame.style.width = restored.w + 'px'
        state.frame.style.height = restored.h + 'px'
      }
      state.originX = restored.x
      state.originY = restored.y
    }

    const clamped = clampWindowDragPosition(
      state.startX + (moveEvent.clientX - state.startClientX),
      state.startY + (moveEvent.clientY - state.startClientY),
      state.w + borderX,
      state.h + borderY,
      rect,
    )
    const x = clamped.x
    const y = clamped.y
    state.x = x
    state.y = y
    if (state.frame && state.frame.style) {
      state.frame.style.transform = `translate(${x - state.originX}px, ${y - state.originY}px)`
    }

    // Folder window titlebar drag-to-merge onto another folder window's top band (1->1, 1->N, N->1, N->N).
    const sourceFilesHidden = Boolean(
      state.frame &&
      typeof state.frame.querySelector === 'function' &&
      state.frame.querySelector('.fm-win-main.fm-files-hidden'),
    )
    const canTitlebarMerge =
      Boolean(onTabMergeCommit) && win && win.kind !== 'trash' && !win.prismOpen && !sourceFilesHidden
    let mergeTarget = null
    if (canTitlebarMerge) {
      mergeTarget = detectTabMergeTarget(win.id, moveEvent.clientX, moveEvent.clientY)
      if (mergeTarget !== state.mergeTargetWinId) {
        state.mergeTargetWinId = mergeTarget
        if (onTabMergePreview) onTabMergePreview(mergeTarget)
        if (state.frame && state.frame.style) {
          state.frame.style.opacity = mergeTarget ? '0.62' : ''
        }
      }
    }

    // Edge & quarter-corner snap preview (suppressed while hovering a tab merge target).
    if (onSnapPreview) {
      const zone = mergeTarget ? null : detectSnapZone(moveEvent.clientX, moveEvent.clientY, rect)
      if (zone !== state.activeZone) {
        state.activeZone = zone
        state.activeBounds = zone ? computeTileBounds(zone, rect) : null
        onSnapPreview(zone, state.activeBounds)
      }
    }
  }

  /** Start moving a window from its title bar. */
  function onHeadDown(event, win) {
    guard('windows.drag.move', () => {
      if (!event || !win || event.button !== 0) return
      const target = event.target
      if (target && typeof target.closest === 'function' && target.closest('button')) return
      const frame = event.currentTarget.closest('.fm-win')
      const raised = raiseFrame(frame)
      moving = {
        win,
        startX: Math.round(Number(win.x) || 0),
        startY: Math.round(Number(win.y) || 0),
        originX: Math.round(Number(win.x) || 0),
        originY: Math.round(Number(win.y) || 0),
        w: Math.round(Number(win.w) || 680),
        h: Math.round(Number(win.h) || 460),
        startClientX: event.clientX,
        startClientY: event.clientY,
        borderX: frame ? Math.max(0, frame.getBoundingClientRect().width - win.w) : 0,
        borderY: frame ? Math.max(0, frame.getBoundingClientRect().height - win.h) : 0,
        pointer: event.pointerId,
        frame,
        prevZIndex: raised.prevZIndex,
        raisedZIndex: raised.raisedZIndex,
        x: Math.round(Number(win.x) || 0),
        y: Math.round(Number(win.y) || 0),
        unsnapped: false,
        activeZone: null,
        activeBounds: null,
        mergeTargetWinId: null,
      }
      if (frame && frame.style) frame.style.willChange = 'transform'
      shield.show()
      window.addEventListener('pointermove', onMove, true)
      window.addEventListener('pointerup', finishMove, true)
      window.addEventListener('pointercancel', finishMove, true)
      window.addEventListener('blur', finishMove)
      try {
        event.currentTarget.setPointerCapture(event.pointerId)
      } catch (error) {
        /* Capture is best effort. */
      }
    })
  }

  function onGripMove(event) {
    const state = grip
    if (!state || state.pointer !== event.pointerId) return
    const dx = event.clientX - state.x
    const dy = event.clientY - state.y
    const corner = state.corner || 'se'
    const has = (char) => corner.indexOf(char) >= 0
    const minLayoutW = runtime.minWindowWidth(state.winId)
    const canonicalMinW = Math.max(WINDOW_MIN.w, minLayoutW)
    const minW =
      state.win && state.win.tile && state.w < canonicalMinW ? Math.max(WINDOW_MIN.w, state.w) : canonicalMinW
    const bounds = canvasBounds()
    const viewportW = bounds.w
    const viewportH = bounds.h
    const borderX = Number(state.borderX) || 0
    const borderY = Number(state.borderY) || 0

    // Pure vertical resize (top or bottom edge): height and/or top only.
    if (corner === 'n' || corner === 's') {
      let nextH = state.h
      let nextY = state.wy
      if (corner === 's') {
        const maxSHeight = Math.max(WINDOW_MIN.h, viewportH - state.wy - borderY)
        nextH = Math.min(maxSHeight, Math.max(WINDOW_MIN.h, Math.round(state.h + dy)))
      } else {
        const fixedBottom = state.wy + state.h
        const maxNHeight = Math.max(WINDOW_MIN.h, fixedBottom)
        nextH = Math.min(maxNHeight, Math.max(WINDOW_MIN.h, Math.round(state.h - dy)))
        nextY = Math.max(0, fixedBottom - nextH)
        if (nextY === 0 && state.wy > 0) nextH = Math.max(WINDOW_MIN.h, fixedBottom)
      }
      if (state.frame && state.frame.style) {
        if (corner === 'n') state.frame.style.top = nextY + 'px'
        state.frame.style.height = nextH + 'px'
      }
      state.pending = { x: state.wx, y: nextY, w: state.w, h: nextH, panelWidths: null }
      return
    }

    // Pure horizontal resize (left or right edge): stretches/compresses the
    // outermost visible panel on that edge, cascading inward past minimums.
    if (corner === 'w' || corner === 'e') {
      if (state.order.length === 0) return
      const fixedRight = state.wx + state.w
      const maxEdgeWidth = corner === 'w' ? Math.max(minW, fixedRight) : Math.max(minW, viewportW - state.wx - borderX)
      const deltaW = corner === 'w' ? -dx : dx
      const nextW = Math.min(maxEdgeWidth, Math.max(minW, Math.round(state.w + deltaW)))
      const nextX = corner === 'w' ? Math.max(0, fixedRight - nextW) : state.wx
      const solved = solveEdgeResize(state.order, state.panelWidths, state.edgeMin, state.w, nextW, corner)
      if (state.order.indexOf('ai') >= 0) {
        paintPanel(state.frame, 'ai', solved.ai)
        fitUnits(state.frame, solved.ai, state.aiUnitStarts)
      }
      if (state.order.indexOf('preview') >= 0) {
        paintPanel(state.frame, 'preview', solved.preview)
      }
      if (state.frame && state.frame.style) {
        if (corner === 'w') state.frame.style.left = nextX + 'px'
        state.frame.style.width = nextW + 'px'
      }
      if (onLiveResizeFilesWidth && state.order.indexOf('files') >= 0) {
        const nextFilesW = Math.round(Number(solved.files) || 0)
        if (nextFilesW > 0 && nextFilesW !== state.lastFilesWidth) {
          const prevFilesW = state.lastFilesWidth
          state.lastFilesWidth = nextFilesW
          onLiveResizeFilesWidth(state.winId, prevFilesW, nextFilesW)
        }
      }
      state.pending = { x: nextX, y: state.wy, w: nextW, h: state.h, panelWidths: solved }
      return
    }

    // Corner resize (`se`, `sw`, `ne`, `nw`): scales all visible panels
    // proportionally while hiding panels stay untouched.
    let nextW = state.w
    let nextH = state.h
    let nextX = state.wx
    let nextY = state.wy

    if (has('e')) {
      const maxEWidth = Math.max(minW, viewportW - state.wx - borderX)
      nextW = Math.min(maxEWidth, Math.max(minW, Math.round(state.w + dx)))
    } else if (has('w')) {
      const fixedRight = state.wx + state.w
      const maxWWidth = Math.max(minW, fixedRight)
      nextW = Math.min(maxWWidth, Math.max(minW, Math.round(state.w - dx)))
      nextX = Math.max(0, fixedRight - nextW)
    }

    if (has('s')) {
      const maxSHeight = Math.max(WINDOW_MIN.h, viewportH - state.wy - borderY)
      nextH = Math.min(maxSHeight, Math.max(WINDOW_MIN.h, Math.round(state.h + dy)))
    } else if (has('n')) {
      const fixedBottom = state.wy + state.h
      const maxNHeight = Math.max(WINDOW_MIN.h, fixedBottom)
      nextH = Math.min(maxNHeight, Math.max(WINDOW_MIN.h, Math.round(state.h - dy)))
      nextY = Math.max(0, fixedBottom - nextH)
    }

    const solved = solveCornerResize(state.order, state.panelWidths, state.edgeMin, nextW)
    if (state.order.indexOf('ai') >= 0) {
      paintPanel(state.frame, 'ai', solved.ai)
      fitUnits(state.frame, solved.ai, state.aiUnitStarts)
    }
    if (state.order.indexOf('preview') >= 0) {
      paintPanel(state.frame, 'preview', solved.preview)
    }
    if (state.frame && state.frame.style) {
      state.frame.style.left = nextX + 'px'
      state.frame.style.top = nextY + 'px'
      state.frame.style.width = nextW + 'px'
      state.frame.style.height = nextH + 'px'
    }
    if (onLiveResizeFilesWidth && state.order.indexOf('files') >= 0) {
      const nextFilesW = Math.round(Number(solved.files) || 0)
      if (nextFilesW > 0 && nextFilesW !== state.lastFilesWidth) {
        const prevFilesW = state.lastFilesWidth
        state.lastFilesWidth = nextFilesW
        onLiveResizeFilesWidth(state.winId, prevFilesW, nextFilesW)
      }
    }
    state.pending = { x: nextX, y: nextY, w: nextW, h: nextH, panelWidths: solved }
  }

  function finishGrip() {
    const state = grip
    if (state) grip = null
    window.removeEventListener('pointermove', onGripMove, true)
    window.removeEventListener('pointerup', finishGrip, true)
    window.removeEventListener('pointercancel', finishGrip, true)
    window.removeEventListener('blur', finishGrip)
    shield.hide()
    if (!state) return
    if (state.pending) {
      panelActions.commitWindowResize(
        state.winId,
        {
          x: state.pending.x,
          y: state.pending.y,
          w: state.pending.w,
          h: state.pending.h,
        },
        {
          kind: state.corner,
          widths: state.pending.panelWidths,
        },
      )
    }
    bringToFront(state.winId)
    releaseFrame(state.frame, state.prevZIndex, state.raisedZIndex)
  }

  /** Start resizing a window from one of its edge/corner handles. */
  function onGripDown(event, win, corner) {
    guard('windows.drag.resize', () => {
      if (!event || !win) return
      event.stopPropagation()
      if (event.button !== 0 || win.maximized) return
      const frameNode = event.currentTarget.closest('.fm-win')
      const layout = runtime.layoutOf(win.id)
      if (!layout) return
      const panelWidths = { ai: layout.widths.ai, files: layout.widths.files, preview: layout.widths.preview }
      const raised = raiseFrame(frameNode)
      bringToFront(win.id)
      grip = {
        win,
        winId: win.id,
        corner,
        x: event.clientX,
        y: event.clientY,
        w: win.w,
        h: win.h,
        wx: win.x,
        wy: win.y,
        order: layout.order.slice(),
        panelWidths,
        lastFilesWidth: Math.round(Number(layout.widths.files) || 0),
        edgeMin: {
          ai: layout.panelMin.ai,
          files: layout.panelMin.files,
          preview: layout.panelMin.preview,
        },
        frame: frameNode,
        prevZIndex: raised.prevZIndex,
        raisedZIndex: raised.raisedZIndex,
        borderX: frameNode ? Math.max(0, frameNode.getBoundingClientRect().width - win.w) : 0,
        borderY: frameNode ? Math.max(0, frameNode.getBoundingClientRect().height - win.h) : 0,
        pending: null,
        aiUnitStarts: unitNodes(frameNode).map((node) => node.getBoundingClientRect().width),
        pointer: event.pointerId,
      }
      try {
        event.currentTarget.setPointerCapture(event.pointerId)
      } catch (error) {
        /* Capture is best effort. */
      }
      shield.show(GRIP_CURSORS[corner] || 'nwse-resize')
      window.addEventListener('pointermove', onGripMove, true)
      window.addEventListener('pointerup', finishGrip, true)
      window.addEventListener('pointercancel', finishGrip, true)
      window.addEventListener('blur', finishGrip)
    })
  }

  return { onHeadDown, onGripDown }
}

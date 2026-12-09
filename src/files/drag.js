// Drag state for file items, window bodies and the desktop.
//
// Owns the dragged selection, drop highlight, follow-cursor badge and the
// "drop here would be a no-op" rule.
import { guard } from '../core/errors.js'
import { isPathUnder } from '../core/paths.js'
import { surfaceSelection } from './selection.js'

export function createDragService(deps) {
  const getState = deps.getState
  const samePath = deps.samePath
  const dirName = deps.dirName
  const clipboard = deps.clipboard

  let selection = []
  let anchorPath = ''
  let grabOffset = null
  let originSurface = ''
  let toasterDrag = null
  let customDefaultMode = ''
  let customOnDropComplete = null
  let shiftAtStart = false
  let wheelLatched = false
  let dragFromDock = false
  let hoveredFilePanelWinId = ''
  let lastEmittedFilePanelWinId = ''
  let lastClientPos = null
  const dragListeners = new Set()
  const toasterDragListeners = new Set()
  const filePanelHoverListeners = new Set()
  let originFrame = null

  function resolveFilePanelWinIdFromTarget(target) {
    const el = target && typeof target.closest === 'function' ? target : target && target.parentElement
    if (!el || typeof el.closest !== 'function') return ''
    const panel = el.closest('[data-fm-file-panel-win-id]')
    if (panel && typeof panel.getAttribute === 'function') {
      const id = String(panel.getAttribute('data-fm-file-panel-win-id') || '').trim()
      if (id) return id
    }
    const owner = el.closest('[data-fm-owner-win-id]')
    if (owner && typeof owner.getAttribute === 'function') {
      const id = String(owner.getAttribute('data-fm-owner-win-id') || '').trim()
      if (id) return id
    }
    return ''
  }

  function getActiveFilePanelWinId() {
    if (selection.length === 0 || toasterDrag || wheelLatched) return ''
    return hoveredFilePanelWinId
  }

  function isDockSourceDrag() {
    return dragFromDock
  }

  function emitFilePanelHoverIfChanged() {
    const next = getActiveFilePanelWinId()
    if (next === lastEmittedFilePanelWinId) return
    lastEmittedFilePanelWinId = next
    for (const listener of Array.from(filePanelHoverListeners)) {
      try {
        listener(next)
      } catch {
        /* isolate subscriber errors */
      }
    }
  }

  function subscribeFilePanelHover(listener) {
    if (typeof listener !== 'function') return () => {}
    filePanelHoverListeners.add(listener)
    return () => filePanelHoverListeners.delete(listener)
  }

  function emitDragActive(active) {
    for (const listener of Array.from(dragListeners)) {
      try {
        listener(Boolean(active))
      } catch {
        /* isolate subscriber errors */
      }
    }
  }

  function emitToasterDrag(payload) {
    for (const listener of Array.from(toasterDragListeners)) {
      try {
        listener(payload)
      } catch {
        /* isolate subscriber errors */
      }
    }
  }

  function subscribe(listener) {
    if (typeof listener !== 'function') return () => {}
    dragListeners.add(listener)
    return () => dragListeners.delete(listener)
  }

  function subscribeToasterDrag(listener) {
    if (typeof listener !== 'function') return () => {}
    toasterDragListeners.add(listener)
    return () => toasterDragListeners.delete(listener)
  }
  let tipNode = null
  let targetNode = null
  let targetClasses = []
  let desktopTipShown = false
  let badge = null
  let cleanupBound = false
  let badgeMoveHandler = null
  let dragEndHandler = null
  let dropResetHandler = null
  let blurResetHandler = null
  let autoBody = null
  let autoDir = 0
  let autoFrame = 0
  let autoBound = false
  let autoBlurHandler = null
  let autoLeaveHandler = null
  let hoverBound = false

  function updateClientPos(event) {
    if (!event) return
    const x = Number(event.clientX)
    const y = Number(event.clientY)
    if (Number.isFinite(x) && Number.isFinite(y) && (x !== 0 || y !== 0)) {
      lastClientPos = { x, y }
    }
  }

  function getLastClientPos() {
    return lastClientPos ? { x: lastClientPos.x, y: lastClientPos.y } : null
  }

  function onHoverDragEvent(event) {
    updateClientPos(event)
    if (wheelLatched || selection.length === 0 || toasterDrag) return
    hoveredFilePanelWinId = resolveFilePanelWinIdFromTarget(event && event.target)
    emitFilePanelHoverIfChanged()
  }

  function onHoverDragLeave(event) {
    if (wheelLatched || selection.length === 0 || toasterDrag) return
    if (event && !event.relatedTarget) {
      hoveredFilePanelWinId = ''
      emitFilePanelHoverIfChanged()
    }
  }

  function startHoverTracking() {
    if (hoverBound || typeof document === 'undefined') return
    document.addEventListener('dragenter', onHoverDragEvent, true)
    document.addEventListener('dragover', onHoverDragEvent, true)
    document.addEventListener('dragleave', onHoverDragLeave, false)
    hoverBound = true
  }

  function stopHoverTracking() {
    if (!hoverBound || typeof document === 'undefined') return
    document.removeEventListener('dragenter', onHoverDragEvent, true)
    document.removeEventListener('dragover', onHoverDragEvent, true)
    document.removeEventListener('dragleave', onHoverDragLeave, false)
    hoverBound = false
  }

  function leafName(path) {
    const parts = String(path || '').split(/[\\/]/)
    return parts[parts.length - 1] || String(path || '')
  }

  function stopAutoScroll() {
    autoDir = 0
    autoBody = null
    if (autoFrame) {
      cancelAnimationFrame(autoFrame)
      autoFrame = 0
    }
    if (autoBound) {
      document.removeEventListener('dragover', onAutoDragOver, true)
      document.removeEventListener('wheel', onAutoWheel, true)
      if (autoBlurHandler && typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('blur', autoBlurHandler)
      }
      if (autoLeaveHandler && typeof document !== 'undefined')
        document.removeEventListener('dragleave', autoLeaveHandler)
      autoBlurHandler = null
      autoLeaveHandler = null
      autoBound = false
    }
  }

  function autoStep() {
    autoFrame = 0
    if (!autoBody || !autoDir) return
    autoBody.scrollTop += autoDir * 14
    autoFrame = requestAnimationFrame(autoStep)
  }

  function onAutoDragOver(event) {
    if (wheelLatched) {
      autoBody = null
      autoDir = 0
      return
    }
    const target = event.target
    const body = target && typeof target.closest === 'function' ? target.closest('.fm-win-body') : null
    if (!body) {
      autoBody = null
      autoDir = 0
      return
    }
    autoBody = body
    const rect = body.getBoundingClientRect()
    const edge = Math.min(48, Math.max(24, rect.height * 0.1))
    if (event.clientY < rect.top + edge) autoDir = -1
    else if (event.clientY > rect.bottom - edge) autoDir = 1
    else autoDir = 0
    if (autoDir && !autoFrame) autoFrame = requestAnimationFrame(autoStep)
  }

  function onAutoWheel(event) {
    if (wheelLatched) return
    const target = event.target
    const body = target && typeof target.closest === 'function' ? target.closest('.fm-win-body') : null
    if (!body) return
    // While a row is being dragged the wheel scrolls the folder content, not the
    // page; capture phase so row handlers cannot swallow it.
    event.preventDefault()
    event.stopPropagation()
    if (event.deltaY) body.scrollTop += event.deltaY
    if (event.deltaX) body.scrollLeft += event.deltaX
  }

  function startAutoScroll() {
    if (autoBound || typeof document === 'undefined') return
    autoBlurHandler = () => stopAutoScroll()
    autoLeaveHandler = (evt) => {
      if (evt && !evt.relatedTarget) stopAutoScroll()
    }
    document.addEventListener('dragover', onAutoDragOver, true)
    document.addEventListener('wheel', onAutoWheel, { capture: true, passive: false })
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('blur', autoBlurHandler)
    }
    document.addEventListener('dragleave', autoLeaveHandler)
    autoBound = true
  }

  function getSelection() {
    return selection
  }

  function count() {
    return selection.length
  }

  function isEmpty() {
    return selection.length === 0
  }

  function getAnchorPath() {
    return anchorPath
  }

  function getGrabOffset() {
    return grabOffset
  }

  function getOriginSurface() {
    return originSurface
  }

  function getOriginFrame() {
    return originFrame
  }

  /** True when dropping here would be a no-op or would drop a folder into itself/descendant. */
  function blocked(destination, options) {
    if (!destination || selection.length === 0) return true
    if (selection.some((path) => samePath(path, destination) || isPathUnder(path, destination))) {
      return true
    }
    const isCopy = Boolean((options && (options.copy || options.ctrlKey)) || customDefaultMode === 'copy')
    if (isCopy) return false
    return selection.every((path) => samePath(dirName(path), destination))
  }

  function showTipAt(element, label, prefix = '移动到 ') {
    if (!element || typeof element.getBoundingClientRect !== 'function') return
    if (!tipNode) {
      tipNode = document.createElement('div')
      tipNode.className = 'fm-drop-tip'
      document.body.appendChild(tipNode)
    }
    const rect = element.getBoundingClientRect()
    tipNode.textContent = prefix + label
    tipNode.style.display = 'block'
    // Fixed offsets instead of reading the tip's own size: every layout read
    // inside dragover costs a synchronous reflow and made dragging stutter.
    const left = Math.max(8, Math.min(rect.left + 8, window.innerWidth - 240))
    const top = rect.top - 30 >= 0 ? rect.top - 30 : rect.bottom + 6
    tipNode.style.left = left + 'px'
    tipNode.style.top = Math.max(8, top) + 'px'
  }

  function hideTip() {
    if (tipNode) tipNode.style.display = 'none'
  }

  function clearTarget() {
    if (targetNode && targetNode.classList) {
      for (const name of targetClasses) targetNode.classList.remove(name)
    }
    targetNode = null
    targetClasses = []
    desktopTipShown = false
    hideTip()
  }

  /** Only touch the DOM when the highlight actually moves to a new target. */
  function setTarget(element, label, className, prefix) {
    if (wheelLatched) {
      clearTarget()
      return
    }
    if (targetNode === element) return
    clearTarget()
    if (!element) return
    const classes = String(className || '')
      .split(/\s+/)
      .filter(Boolean)
    if (element.classList) {
      for (const name of classes) element.classList.add(name)
    }
    targetNode = element
    targetClasses = classes
    showTipAt(element, label, prefix)
  }

  // A drag shows a badge that follows the cursor: the filename for one item,
  // the count for a multi-selection (the browser ghost only shows one tile).
  function showBadge(size, x, y, customText) {
    if (size < 1 || typeof document === 'undefined') return
    if (!badge) {
      badge = document.createElement('div')
      badge.className = 'fm-drag-badge'
      badge.style.position = 'fixed'
      badge.style.zIndex = '9700'
      badge.style.pointerEvents = 'none'
      document.body.appendChild(badge)
      badgeMoveHandler = (event) => {
        updateClientPos(event)
        if (!badge) return
        badge.style.left = event.clientX + 14 + 'px'
        badge.style.top = event.clientY + 14 + 'px'
      }
      document.addEventListener('dragover', badgeMoveHandler, true)
    }
    badge.textContent = customText || (size > 1 ? '共 ' + size + ' 个文件' : leafName(selection[0]))
    badge.style.left = x + 14 + 'px'
    badge.style.top = y + 14 + 'px'
    badge.style.display = 'block'
  }

  function hideBadge() {
    if (!badge) return
    badge.style.display = 'none'
  }

  /** Clear highlight/badge only: a drop event still needs the selection. */
  function resetVisual() {
    clearTarget()
    hideBadge()
    stopAutoScroll()
  }

  function reset() {
    const wasActive = selection.length > 0
    const wasToaster = Boolean(toasterDrag)
    resetVisual()
    stopHoverTracking()
    selection = []
    anchorPath = ''
    grabOffset = null
    originSurface = ''
    toasterDrag = null
    customDefaultMode = ''
    customOnDropComplete = null
    shiftAtStart = false
    wheelLatched = false
    dragFromDock = false
    lastClientPos = null
    hoveredFilePanelWinId = ''
    emitFilePanelHoverIfChanged()
    if (wasActive) emitDragActive(false)
    if (wasToaster) emitToasterDrag(null)
  }

  function hadShiftAtStart() {
    return shiftAtStart
  }

  function isWheelLatched() {
    return wheelLatched
  }

  function setWheelLatched(latched) {
    const next = Boolean(latched)
    if (wheelLatched === next) return
    wheelLatched = next
    if (wheelLatched) {
      clearTarget()
      autoDir = 0
      autoBody = null
      if (autoFrame) {
        cancelAnimationFrame(autoFrame)
        autoFrame = 0
      }
    }
    emitFilePanelHoverIfChanged()
  }

  function getToasterDrag() {
    return toasterDrag
  }

  function isToasterDragging() {
    return Boolean(toasterDrag && toasterDrag.toasterId)
  }

  function clearToasterDrag() {
    if (!toasterDrag) return
    resetVisual()
    toasterDrag = null
    emitToasterDrag(null)
  }

  function startToasterDrag(event, payload) {
    if (!payload || !payload.toasterId) return
    stopHoverTracking()
    selection = []
    dragFromDock = false
    hoveredFilePanelWinId = ''
    customDefaultMode = ''
    customOnDropComplete = null
    toasterDrag = {
      toasterId: String(payload.toasterId),
      name: String(payload.name || '面包机'),
      icon: String(payload.icon || '🍞'),
      color: String(payload.color || '#f59e0b'),
      fromTopbar: Boolean(payload.fromTopbar),
    }
    bind()
    updateClientPos(event)
    const x = Number(event && event.clientX) || 0
    const y = Number(event && event.clientY) || 0
    showBadge(1, x, y, `${toasterDrag.icon} ${toasterDrag.name}`)
    emitFilePanelHoverIfChanged()
    emitToasterDrag(toasterDrag)
    if (event && event.dataTransfer) {
      // Allow move (in-rail live FLIP reorder), link (watch-folder bind), and copy (topbar pin).
      event.dataTransfer.effectAllowed = 'all'
      try {
        event.dataTransfer.setData('application/x-dsh-toaster', JSON.stringify(toasterDrag))
        event.dataTransfer.setData('text/plain', `toaster:${toasterDrag.toasterId}`)
      } catch {
        /* Some targets reject custom payloads. */
      }
    }
  }

  function bind() {
    if (cleanupBound || typeof document === 'undefined') return
    cleanupBound = true
    dragEndHandler = () => reset()
    // Capture-phase drop cleanup runs before React's onDrop: it must not clear
    // the selection the handler is about to consume.
    dropResetHandler = () => resetVisual()
    blurResetHandler = () => reset()
    document.addEventListener('dragend', dragEndHandler)
    document.addEventListener('drop', dropResetHandler, true)
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('blur', blurResetHandler)
    }
  }

  /** Begin a drag from an item; reads the originating surface's selection (caller ensured it). */
  function start(event, surfaceId) {
    if (toasterDrag) {
      toasterDrag = null
      emitToasterDrag(null)
    }
    customDefaultMode = ''
    customOnDropComplete = null
    shiftAtStart = Boolean(event && event.shiftKey)
    wheelLatched = false
    dragFromDock = false
    selection = surfaceSelection(getState(), surfaceId).slice()
    originSurface = String(surfaceId || '')
    const target = event && event.currentTarget
    const itemEl = target && typeof target.closest === 'function' ? target.closest('.fm-item') || target : target
    const targetPath =
      itemEl && typeof itemEl.getAttribute === 'function'
        ? itemEl.getAttribute('data-fm-flip-key') || itemEl.getAttribute('title') || ''
        : ''
    anchorPath = targetPath || selection[0] || ''
    if (itemEl && typeof itemEl.getBoundingClientRect === 'function') {
      const rect = itemEl.getBoundingClientRect()
      if (rect && rect.width > 0 && rect.height > 0 && Number.isFinite(Number(event.clientX))) {
        grabOffset = {
          x: Number(event.clientX) - Number(rect.left),
          y: Number(event.clientY) - Number(rect.top),
        }
      } else {
        grabOffset = null
      }
    } else {
      grabOffset = null
    }
    originFrame = itemEl && typeof itemEl.closest === 'function' ? itemEl.closest('.fm-win') : null
    hoveredFilePanelWinId =
      resolveFilePanelWinIdFromTarget(itemEl) ||
      resolveFilePanelWinIdFromTarget(event && event.target) ||
      (surfaceId && surfaceId !== 'desktop' && (!itemEl || typeof itemEl.closest !== 'function')
        ? String(surfaceId)
        : '')
    bind()
    updateClientPos(event)
    startAutoScroll()
    if (selection.length > 0) {
      startHoverTracking()
      showBadge(selection.length, event.clientX, event.clientY)
      emitDragActive(true)
      emitFilePanelHoverIfChanged()
    }
    if (event && event.dataTransfer) {
      event.dataTransfer.effectAllowed = 'copyMove'
      try {
        event.dataTransfer.setData('text/plain', selection.join('\n'))
        event.dataTransfer.setData('application/x-dsh-fm-paths', JSON.stringify(selection))
      } catch (error) {
        /* Some targets reject custom payloads. */
      }
    }
  }

  /** Begin a drag carrying explicit paths (used by Toaster output popover & File Dock). */
  function startPaths(event, paths, options) {
    if (toasterDrag) {
      toasterDrag = null
      emitToasterDrag(null)
    }
    const list = Array.isArray(paths) ? paths.filter(Boolean) : []
    selection = list.slice()
    originSurface = ''
    const opts = options && typeof options === 'object' ? options : {}
    customDefaultMode = opts.defaultMode === 'copy' ? 'copy' : opts.defaultMode === 'move' ? 'move' : ''
    customOnDropComplete = typeof opts.onDropComplete === 'function' ? opts.onDropComplete : null
    shiftAtStart = Boolean(event && event.shiftKey)
    wheelLatched = false
    dragFromDock = Boolean(opts.fromDock)
    const target = event && event.currentTarget
    originFrame = target && typeof target.closest === 'function' ? target.closest('.fm-win') : null
    hoveredFilePanelWinId =
      resolveFilePanelWinIdFromTarget(target) || resolveFilePanelWinIdFromTarget(event && event.target)
    bind()
    updateClientPos(event)
    startAutoScroll()
    if (selection.length > 0) {
      startHoverTracking()
      showBadge(selection.length, event.clientX, event.clientY)
      emitDragActive(true)
      emitFilePanelHoverIfChanged()
    }
    if (event && event.dataTransfer) {
      event.dataTransfer.effectAllowed = 'copyMove'
      try {
        event.dataTransfer.setData('text/plain', selection.join('\n'))
        event.dataTransfer.setData('application/x-dsh-fm-paths', JSON.stringify(selection))
      } catch (error) {
        /* Some targets reject custom payloads. */
      }
    }
  }

  /** Drop the current selection into `destination`; returns false for a no-op. */
  function dropInto(destination, event) {
    const mode = event && event.ctrlKey ? 'copy' : customDefaultMode || 'move'
    if (isEmpty() || blocked(destination, { copy: mode === 'copy' })) return false
    const cb = customOnDropComplete
    clipboard.dropPathsOn(selection.slice(), destination, mode, {
      onComplete: cb
        ? (result) => {
            const done = Array.isArray(result && result.done) ? result.done.filter((d) => !d || !d.skipped) : []
            const failed = Array.isArray(result && result.failed) ? result.failed : []
            if (done.length > 0 && failed.length === 0) {
              return cb(destination, mode, result)
            }
          }
        : undefined,
    })
    reset()
    return true
  }

  /** First desktop dragover per drag shows the "move to desktop" tip once. */
  function markDesktopTip() {
    if (desktopTipShown) return false
    desktopTipShown = true
    return true
  }

  function dispose() {
    stopAutoScroll()
    stopHoverTracking()
    if (dragEndHandler) document.removeEventListener('dragend', dragEndHandler)
    if (dropResetHandler) document.removeEventListener('drop', dropResetHandler, true)
    if (blurResetHandler && typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('blur', blurResetHandler)
    }
    if (badgeMoveHandler) document.removeEventListener('dragover', badgeMoveHandler, true)
    dragEndHandler = null
    dropResetHandler = null
    blurResetHandler = null
    badgeMoveHandler = null
    cleanupBound = false
    if (badge && badge.parentNode) badge.parentNode.removeChild(badge)
    if (tipNode && tipNode.parentNode) tipNode.parentNode.removeChild(tipNode)
    badge = null
    tipNode = null
    targetNode = null
  }

  return {
    getSelection,
    getAnchorPath,
    getGrabOffset,
    getOriginSurface,
    getActiveFilePanelWinId,
    getLastClientPos,
    isDockSourceDrag,
    count,
    isEmpty,
    getOriginFrame,
    reset: (...args) => guard('files.drag.reset', () => reset(...args), undefined),
    blocked: (...args) => guard('files.drag.blocked', () => blocked(...args), true),
    setTarget: (...args) => guard('files.drag.target', () => setTarget(...args), undefined),
    clearTarget: (...args) => guard('files.drag.clearTarget', () => clearTarget(...args), undefined),
    showTipAt: (...args) => guard('files.drag.tip', () => showTipAt(...args), undefined),
    hideTip: (...args) => guard('files.drag.hideTip', () => hideTip(...args), undefined),
    showBadge: (...args) => guard('files.drag.badge', () => showBadge(...args), undefined),
    hideBadge: (...args) => guard('files.drag.hideBadge', () => hideBadge(...args), undefined),
    bind: (...args) => guard('files.drag.bind', () => bind(...args), undefined),
    start: (...args) => guard('files.drag.start', () => start(...args), undefined),
    startPaths: (...args) => guard('files.drag.startPaths', () => startPaths(...args), undefined),
    startToasterDrag: (...args) => guard('files.drag.startToaster', () => startToasterDrag(...args), undefined),
    getToasterDrag,
    isToasterDragging,
    clearToasterDrag,
    hadShiftAtStart,
    isWheelLatched,
    setWheelLatched: (...args) => guard('files.drag.wheelLatched', () => setWheelLatched(...args), undefined),
    dropInto: (...args) => guard('files.drag.drop', () => dropInto(...args), false),
    markDesktopTip: (...args) => guard('files.drag.desktopTip', () => markDesktopTip(...args), false),
    dispose() {
      dragListeners.clear()
      toasterDragListeners.clear()
      filePanelHoverListeners.clear()
      dispose()
    },
    subscribe,
    subscribeToasterDrag,
    subscribeFilePanelHover,
  }
}

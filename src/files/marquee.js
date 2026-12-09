// Rubber-band selection inside a window body (blank area only).
//
// The marquee grows in content coordinates so it survives scrolling, and the
// loop also drives edge auto-scroll. The click that follows a marquee is
// suppressed so it does not wipe the selection the drag just made.
import { guard } from '../core/errors.js'

export function createMarquee(deps) {
  const patch = deps.patch
  const setSelection = typeof deps.setSelection === 'function' ? deps.setSelection : null
  const refreshPreviewForSelection = deps.refreshPreviewForSelection
  // A boolean survives long pointer holds; the synthetic click after pointerup
  // must be consumed exactly once regardless of marquee duration.
  let suppressClick = false
  let activeState = null
  function startMarquee(event, getContainer, focusId, layer, getTopInset, options = null) {
    let boxHost = null
    const body = getContainer()
    if (!body) return
    const opts = options && typeof options === 'object' ? options : {}
    const itemSelector = typeof opts.itemSelector === 'string' && opts.itemSelector ? opts.itemSelector : '.fm-item'
    const getPath =
      typeof opts.getPath === 'function'
        ? opts.getPath
        : (item) => item.getAttribute('data-fm-col-row') || item.getAttribute('title') || ''
    const topInset = typeof getTopInset === 'function' ? Math.max(0, Number(getTopInset(body)) || 0) : 0
    const box = document.createElement('div')
    box.className = 'fm-marquee'
    const under = layer === 'under-windows'
    const fmRoot = body.closest ? body.closest('.fm-root') : null
    const isLightAppearance =
      Boolean(fmRoot && fmRoot.getAttribute && fmRoot.getAttribute('data-fm-appearance') === 'light') ||
      Boolean(document.body && document.body.getAttribute('data-fm-appearance') === 'light')
    const isBrightWall = Boolean(fmRoot && fmRoot.getAttribute && fmRoot.getAttribute('data-fm-bright-wall') === '1')
    const lightTint =
      'border:1px solid rgba(0,122,255,.72);background:rgba(0,122,255,.14);box-shadow:inset 0 0 0 .5px rgba(255,255,255,.45);border-radius:3px;pointer-events:none;'
    const darkTint =
      'border:1px solid rgba(255,255,255,.44);background:rgba(255,255,255,.1);box-shadow:inset 0 0 0 .5px rgba(255,255,255,.18);border-radius:3px;pointer-events:none;'
    if (under) {
      // Absolute inside the canvas: earlier in paint order than the windows,
      // so the box stays behind them.
      box.style.cssText = 'position:absolute;' + (isBrightWall ? lightTint : darkTint) + 'z-index:0'
      boxHost = body.closest('.fm-canvas') || body
      boxHost.insertBefore(box, boxHost.firstChild)
    } else {
      box.style.cssText = 'position:fixed;' + (isLightAppearance ? lightTint : darkTint) + 'z-index:600'
      document.body.appendChild(box)
    }

    const origin = { x: event.clientX, y: event.clientY }
    if (activeState && typeof activeState.cancel === 'function') activeState.cancel()

    // The marquee must grow in *content* coordinates: the pointer stays put
    // while the view scrolls, so a viewport-only box loses everything that
    // already scrolled past it.
    const startBounds = body.getBoundingClientRect()
    const originContent = {
      x: origin.x - startBounds.left + body.scrollLeft,
      y: origin.y - startBounds.top + body.scrollTop,
    }

    // Without these the browser starts its own text selection / scroll-chaining
    // and other panels scroll while the pointer leaves this window.
    event.preventDefault()
    const previousSelect = document.body.style.userSelect
    document.body.style.userSelect = 'none'

    let frame = 0
    let last = { x: origin.x, y: origin.y }
    let running = true

    let selectionKey = ''
    const resolveVirtualHits =
      options && typeof options.resolveVirtualHits === 'function' ? options.resolveVirtualHits : null

    const applySelection = (liveBody) => {
      const bounds = liveBody.getBoundingClientRect()
      const currentContent = {
        x: last.x - bounds.left + liveBody.scrollLeft,
        y: last.y - bounds.top + liveBody.scrollTop,
      }
      const boxContent = {
        left: Math.min(originContent.x, currentContent.x),
        right: Math.max(originContent.x, currentContent.x),
        top: Math.min(originContent.y, currentContent.y),
        bottom: Math.max(originContent.y, currentContent.y),
      }
      let hit = []
      if (resolveVirtualHits) {
        const virtualHits = resolveVirtualHits(boxContent, liveBody)
        if (Array.isArray(virtualHits)) hit = virtualHits.filter(Boolean)
      }
      if (hit.length === 0) {
        const nodes = liveBody.querySelectorAll(itemSelector)
        for (const item of nodes) {
          const isRow =
            item.classList && (item.classList.contains('fm-list-item') || item.classList.contains('fm-col-row'))
          let targets = [item]
          if (!isRow && typeof item.querySelector === 'function') {
            const iconEl = item.querySelector('.fm-icon-box')
            const nameEl = item.querySelector('.fm-name')
            const exact = [iconEl, nameEl].filter(Boolean)
            if (exact.length > 0) targets = exact
          }
          let touched = false
          for (const target of targets) {
            const r = target.getBoundingClientRect()
            const itemTop = r.top - bounds.top + liveBody.scrollTop
            const itemBottom = r.bottom - bounds.top + liveBody.scrollTop
            const itemLeft = r.left - bounds.left + liveBody.scrollLeft
            const itemRight = r.right - bounds.left + liveBody.scrollLeft
            if (itemRight < boxContent.left || itemLeft > boxContent.right) continue
            if (itemBottom < boxContent.top || itemTop > boxContent.bottom) continue
            touched = true
            break
          }
          if (!touched) continue
          const path = getPath(item)
          if (path) hit.push(path)
        }
      }
      const key = hit.join('|')
      if (key === selectionKey) return
      selectionKey = key
      const targetId = focusId || 'desktop'
      const nextAnchor = hit.length ? hit[0] : null
      if (setSelection) setSelection(hit, nextAnchor, targetId, { focusId: targetId })
      else patch({ selection: hit, anchor: nextAnchor, focusId: targetId })
      // Marquee selection bypasses the per-item handlers, so sync the preview here.
      refreshPreviewForSelection(targetId)
    }

    // One loop drives both the box and edge auto-scrolling, so holding the
    // pointer still at the edge keeps scrolling instead of one step per move.
    const tick = () => {
      if (!running) return
      // Re-renders replace the body node, so always use the live one.
      const liveBody = getContainer() || body
      const bounds = liveBody.getBoundingClientRect()
      // Visual box in viewport space: the origin scrolls with the content.
      const originViewY = originContent.y - liveBody.scrollTop + bounds.top
      const originViewX = originContent.x - liveBody.scrollLeft + bounds.left
      const left = Math.min(originViewX, last.x)
      const top = Math.min(originViewY, last.y)
      const width = Math.abs(last.x - originViewX)
      const height = Math.abs(last.y - originViewY)
      // Clip the visual box to this window: scrolling can push the origin far
      // outside, and an unclipped box would grow past the window bottom.
      const clippedLeft = Math.max(left, bounds.left)
      // The sticky list header's bottom edge is the content boundary; do not
      // paint the marquee over the header while dragging upward.
      const clippedTop = Math.max(top, bounds.top, bounds.top + topInset)
      const clippedRight = Math.min(left + width, bounds.right)
      const clippedBottom = Math.min(top + height, bounds.bottom)
      const offsetX = under && boxHost ? boxHost.getBoundingClientRect().left : 0
      const offsetY = under && boxHost ? boxHost.getBoundingClientRect().top : 0
      box.style.left = clippedLeft - offsetX + 'px'
      box.style.top = clippedTop - offsetY + 'px'
      box.style.width = Math.max(0, clippedRight - clippedLeft) + 'px'
      box.style.height = Math.max(0, clippedBottom - clippedTop) + 'px'
      box.style.display = clippedRight > clippedLeft && clippedBottom > clippedTop ? 'block' : 'none'
      // Hide the edge that scrolled out of view: the box should look like it
      // runs underneath the content instead of ending at the window border.
      box.style.borderTopWidth = originViewY < bounds.top ? '0px' : '1px'
      box.style.borderBottomWidth = originViewY > bounds.bottom ? '0px' : '1px'
      box.style.borderLeftWidth = originViewX < bounds.left ? '0px' : '1px'
      box.style.borderRightWidth = originViewX > bounds.right ? '0px' : '1px'

      // Same edge band and per-frame step as files/drag.js, so marquee and
      // file-drag auto-scrolling feel identical.
      const edge = Math.min(48, Math.max(24, bounds.height * 0.1))
      if (last.y < bounds.top + edge) {
        liveBody.scrollTop -= 14
      } else if (last.y > bounds.bottom - edge) {
        const max = liveBody.scrollHeight - liveBody.clientHeight
        if (liveBody.scrollTop < max) liveBody.scrollTop += 14
      }

      applySelection(liveBody)
      frame = requestAnimationFrame(tick)
    }

    const onMove = (moveEvent) => {
      moveEvent.preventDefault()
      last = { x: moveEvent.clientX, y: moveEvent.clientY }
      if (Math.abs(last.x - origin.x) > 3 || Math.abs(last.y - origin.y) > 3) suppressClick = true
    }

    const onKeyDown = (keyEvt) => {
      if (keyEvt && keyEvt.key === 'Escape') cleanup(false)
    }

    const cleanup = (markMoved = true) => {
      if (!running) return
      running = false
      if (frame) cancelAnimationFrame(frame)
      frame = 0
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
        window.removeEventListener('pointercancel', onCancel)
        window.removeEventListener('blur', onCancel)
        window.removeEventListener('keydown', onKeyDown, true)
      }
      if (box.parentNode) box.parentNode.removeChild(box)
      document.body.style.userSelect = previousSelect
      if (markMoved && (Math.abs(last.x - origin.x) > 3 || Math.abs(last.y - origin.y) > 3)) suppressClick = true
      activeState = null
    }

    const onUp = () => cleanup(true)
    const onCancel = () => cleanup(false)

    activeState = { box, origin, cancel: onCancel }
    frame = requestAnimationFrame(tick)

    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
      window.addEventListener('pointercancel', onCancel)
      window.addEventListener('blur', onCancel)
      window.addEventListener('keydown', onKeyDown, true)
    }
  }

  /** True (once) when the click finishing a marquee drag must be ignored. */
  function consumeSuppressedClick() {
    if (!suppressClick) return false
    suppressClick = false
    return true
  }

  function dispose() {
    if (activeState && typeof activeState.cancel === 'function') activeState.cancel()
    activeState = null
    suppressClick = false
  }

  return {
    start: (event, getContainer, focusId, layer, getTopInset, options) =>
      guard('files.marquee', () => startMarquee(event, getContainer, focusId, layer, getTopInset, options), undefined),
    consumeSuppressedClick,
    dispose,
  }
}

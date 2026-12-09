// Unified macOS-style zero-width Overlay Scrollbar engine (`src/ui/overlay-scrollbar.js`).
//
// Layer 1 (`ui`): zero module-level mutable state. All DOM slots, timers, and
// listeners belong to the factory instance attached to `.fm-root` by `app.js`
// and are cleanly torn down on `dispose()`.
//
// Design:
// - 0px layout width/height occupancy on Windows Chromium/Electron: native
//   scrollbars on non-<textarea>/<select> elements are hidden while this
//   controller mounts floating pill thumbs on demand and removes them once
//   faded out (0 steady-state DOM overhead).
// - Standard macOS visibility rhythm: reveals on scroll, 18px right/bottom edge
//   hot-zone hover, or direct thumb hover; auto-fades after 900ms idle; stays
//   visible while hovering thumb or dragging.
// - Track stays pointer-events:none so right-edge buttons/splitters/resize
//   grips are never obscured; only the visible thumb accepts drag input and
//   stops propagation so marquee selection never triggers.

export const OVERLAY_SCROLL_IDLE_MS = 900
export const OVERLAY_SCROLL_HOT_ZONE_PX = 18
export const OVERLAY_SCROLL_MIN_THUMB_PX = 28
export const OVERLAY_SCROLL_EDGE_INSET_PX = 3
export const OVERLAY_SCROLL_HIDE_EVENT = 'fm-osb-hide'
export const OVERLAY_SCROLL_SYNC_EVENT = 'fm-osb-sync'
const FADE_CLEANUP_MS = 280
const CORNER_CLEARANCE_PX = 10

export function notifyOverlayScrollbarHide(containerEl) {
  if (!containerEl || typeof containerEl.dispatchEvent !== 'function' || typeof CustomEvent !== 'function') return
  containerEl.dispatchEvent(
    new CustomEvent(OVERLAY_SCROLL_HIDE_EVENT, { bubbles: true, detail: { container: containerEl } }),
  )
}

export function notifyOverlayScrollbarSync(targetEl) {
  if (!targetEl || typeof targetEl.dispatchEvent !== 'function' || typeof CustomEvent !== 'function') return
  targetEl.dispatchEvent(new CustomEvent(OVERLAY_SCROLL_SYNC_EVENT, { bubbles: true, detail: { target: targetEl } }))
}

const EXCLUDED_CLASSES = Object.freeze([
  'fm-ai-flow',
  'fm-tabs',
  'fm-file-tabs-scroll',
  'fm-crumbs',
  'fm-menu',
  'fm-menu-scroll',
  'fm-toast-md',
  'fm-nc-scroll',
  'fm-dock-zone',
  'fm-toaster-zone',
  'fm-toaster-collapsed-lights',
  'fm-toaster-scope-bar',
  'prism-sec-list',
  'fm-wm-card-user',
  'fm-wm-card-ai',
  'fm-wm-pv-session-user',
  'fm-wm-pv-session-ai',
  'fm-osb-host',
  'fm-osb-slot',
  'fm-osb-thumb',
])

function clamp(value, min, max) {
  if (max < min) return min
  return Math.max(min, Math.min(max, value))
}

/**
 * Pure thumb geometry calculator (vertical or horizontal).
 * @param {{scrollPos?:number, scrollSize?:number, clientSize?:number, trackLength?:number, minThumbPx?:number}} input
 * @returns {{visible:boolean, size:number, offset:number}}
 */
export function computeOverlayThumb(input = {}) {
  const scrollSize = Number(input.scrollSize) || 0
  const clientSize = Number(input.clientSize) || 0
  const trackLength = Math.max(0, Number(input.trackLength) || 0)
  if (clientSize < 1 || scrollSize <= clientSize + 1 || trackLength < 8) {
    return { visible: false, size: 0, offset: 0 }
  }
  const minThumb = Math.min(Math.max(12, Number(input.minThumbPx) || OVERLAY_SCROLL_MIN_THUMB_PX), trackLength)
  const rawSize = Math.round((clientSize / scrollSize) * trackLength)
  const size = clamp(rawSize, minThumb, trackLength)
  const maxScroll = Math.max(1, scrollSize - clientSize)
  const ratio = clamp((Number(input.scrollPos) || 0) / maxScroll, 0, 1)
  const offset = Math.round(ratio * Math.max(0, trackLength - size))
  return { visible: true, size, offset }
}

/**
 * Pure pointer hit-test for the right/bottom scrollbar edge hot zone.
 * @param {{clientX:number, clientY:number, rect:{left:number,top:number,right:number,bottom:number}, hasV?:boolean, hasH?:boolean, hotZonePx?:number}} input
 * @returns {{v:boolean, h:boolean}}
 */
export function isEdgeHotZoneHit(input = {}) {
  const rect = input.rect
  if (!rect) return { v: false, h: false }
  const x = Number(input.clientX)
  const y = Number(input.clientY)
  if (!Number.isFinite(x) || !Number.isFinite(y)) return { v: false, h: false }
  const hot = Math.max(8, Number(input.hotZonePx) || OVERLAY_SCROLL_HOT_ZONE_PX)
  const inside = x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom
  if (!inside) return { v: false, h: false }
  const v = Boolean(input.hasV && rect.right - x <= hot)
  const h = Boolean(input.hasH && rect.bottom - y <= hot)
  return { v, h }
}

export function isExcludedScrollbarElement(el) {
  if (!el || el.nodeType !== 1) return true
  const tag = String(el.tagName || '').toUpperCase()
  if (tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'INPUT' || tag === 'HTML' || tag === 'BODY') return true
  if (typeof el.getAttribute === 'function') {
    if (el.getAttribute('data-fm-custom-scroll') === '1' || el.getAttribute('data-fm-no-scrollbar') === '1') {
      return true
    }
  }
  const cl = el.classList
  if (cl) {
    if (cl.contains('fm-root')) return true
    for (let i = 0; i < EXCLUDED_CLASSES.length; i += 1) {
      if (cl.contains(EXCLUDED_CLASSES[i])) return true
    }
  }
  if (typeof el.closest === 'function') {
    if (el.closest('.fm-osb-host,.fm-wm-pv-session-card')) return true
  }
  return false
}

function isScrollableOverflowValue(value) {
  return value === 'auto' || value === 'scroll' || value === 'overlay'
}

function isClippingOverflowValue(value) {
  return value === 'hidden' || value === 'clip' || value === 'auto' || value === 'scroll' || value === 'overlay'
}

export function isHiddenByAncestor(el, rootEl) {
  let cur = el
  let steps = 0
  while (cur && cur.nodeType === 1 && cur !== rootEl && steps < 64) {
    steps += 1
    if (typeof cur.getAttribute === 'function' && cur.getAttribute('aria-hidden') === 'true') {
      return true
    }
    const cl = cur.classList
    if (
      cl &&
      ((cl.contains('fm-bm-drawer') && cl.contains('is-closed')) ||
        (cl.contains('fm-toaster-rail') && (cl.contains('is-closing') || cl.contains('is-collapsed'))) ||
        (cl.contains('fm-sidebar') && cl.contains('is-closing')))
    ) {
      return true
    }
    cur = cur.parentElement
  }
  return false
}

export function detectScrollableAxes(el, rootEl = null) {
  if (isExcludedScrollbarElement(el) || el.isConnected === false || isHiddenByAncestor(el, rootEl)) {
    return { hasV: false, hasH: false }
  }
  const ch = Number(el.clientHeight) || 0
  const cw = Number(el.clientWidth) || 0
  const sh = Number(el.scrollHeight) || 0
  const sw = Number(el.scrollWidth) || 0
  const mayV = ch >= 24 && sh > ch + 1
  const mayH = cw >= 40 && sw > cw + 1
  if (!mayV && !mayH) return { hasV: false, hasH: false }
  if (typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') {
    return { hasV: mayV, hasH: mayH }
  }
  const cs = window.getComputedStyle(el)
  if (!cs || cs.display === 'none' || cs.visibility === 'hidden') return { hasV: false, hasH: false }
  return {
    hasV: mayV && isScrollableOverflowValue(cs.overflowY),
    hasH: mayH && isScrollableOverflowValue(cs.overflowX),
  }
}

export function computeClippedViewportRect(el, rootEl) {
  if (!el || typeof el.getBoundingClientRect !== 'function') {
    return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }
  }
  const base = el.getBoundingClientRect()
  let left = base.left
  let top = base.top
  let right = base.right
  let bottom = base.bottom
  let cur = el.parentElement
  while (cur && cur.nodeType === 1) {
    if (typeof cur.getBoundingClientRect === 'function') {
      let clipX = cur === rootEl
      let clipY = cur === rootEl
      if (!clipX && typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
        const cs = window.getComputedStyle(cur)
        if (cs) {
          clipX = isClippingOverflowValue(cs.overflowX)
          clipY = isClippingOverflowValue(cs.overflowY)
        }
      }
      if (clipX || clipY) {
        const cr = cur.getBoundingClientRect()
        if (clipX) {
          left = Math.max(left, cr.left)
          right = Math.min(right, cr.right)
        }
        if (clipY) {
          top = Math.max(top, cr.top)
          bottom = Math.min(bottom, cr.bottom)
        }
      }
    }
    if (cur === rootEl) break
    cur = cur.parentElement
  }
  return {
    left,
    top,
    right,
    bottom,
    width: Math.max(0, right - left),
    height: Math.max(0, bottom - top),
  }
}

/**
 * Resolve the effective stacking-context z-index of `el` relative to `rootEl`
 * so overlay scrollbars in lower windows stay strictly beneath higher windows,
 * dialogs, and popovers.
 */
export function resolveOverlayZIndex(el, rootEl) {
  let outermostZ = null
  let cur = el
  while (cur && cur.nodeType === 1 && cur !== rootEl) {
    if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
      const cs = window.getComputedStyle(cur)
      if (cs && cs.position !== 'static' && cs.zIndex && cs.zIndex !== 'auto') {
        const parsed = Number(cs.zIndex)
        if (Number.isFinite(parsed)) outermostZ = parsed
      }
    }
    cur = cur.parentElement
  }
  if (outermostZ === null) return 0
  return outermostZ >= 400 ? outermostZ + 1 : outermostZ
}

export function createOverlayScrollbarController(options = {}) {
  const idleMs = Math.max(200, Number(options.idleMs) || OVERLAY_SCROLL_IDLE_MS)
  const hotZonePx = Math.max(8, Number(options.hotZonePx) || OVERLAY_SCROLL_HOT_ZONE_PX)
  const minThumbPx = Math.max(16, Number(options.minThumbPx) || OVERLAY_SCROLL_MIN_THUMB_PX)

  const entries = new Map()
  let rootEl = null
  let hostEl = null
  let attached = false
  let moveRaf = 0
  let lastPointer = null
  let activeDrag = null

  function clearAxisTimers(entry, axis) {
    const idleKey = axis === 'v' ? 'vIdleTimer' : 'hIdleTimer'
    const cleanKey = axis === 'v' ? 'vCleanTimer' : 'hCleanTimer'
    if (entry[idleKey]) {
      clearTimeout(entry[idleKey])
      entry[idleKey] = 0
    }
    if (entry[cleanKey]) {
      clearTimeout(entry[cleanKey])
      entry[cleanKey] = 0
    }
  }

  function removeEntry(el) {
    const entry = entries.get(el)
    if (!entry) return
    clearAxisTimers(entry, 'v')
    clearAxisTimers(entry, 'h')
    if (entry.slot && entry.slot.parentNode) {
      entry.slot.parentNode.removeChild(entry.slot)
    }
    entries.delete(el)
  }

  function scheduleCleanupCheck(entry, axis) {
    const cleanKey = axis === 'v' ? 'vCleanTimer' : 'hCleanTimer'
    if (entry[cleanKey]) clearTimeout(entry[cleanKey])
    entry[cleanKey] = setTimeout(() => {
      entry[cleanKey] = 0
      if (!entry.vVisible && !entry.hVisible && !entry.vDragging && !entry.hDragging) {
        removeEntry(entry.el)
      }
    }, FADE_CLEANUP_MS)
  }

  function armIdleHide(entry, axis) {
    const idleKey = axis === 'v' ? 'vIdleTimer' : 'hIdleTimer'
    const hotKey = axis === 'v' ? 'vHot' : 'hHot'
    const hoverKey = axis === 'v' ? 'vThumbHover' : 'hThumbHover'
    const dragKey = axis === 'v' ? 'vDragging' : 'hDragging'
    const visKey = axis === 'v' ? 'vVisible' : 'hVisible'
    if (entry[idleKey]) {
      clearTimeout(entry[idleKey])
      entry[idleKey] = 0
    }
    if (entry[hotKey] || entry[hoverKey] || entry[dragKey] || !entry[visKey]) return
    entry[idleKey] = setTimeout(() => {
      entry[idleKey] = 0
      if (entry[hotKey] || entry[hoverKey] || entry[dragKey]) return
      entry[visKey] = false
      applyThumbClasses(entry)
      scheduleCleanupCheck(entry, axis)
    }, idleMs)
  }

  function applyThumbClasses(entry) {
    if (entry.vThumb) {
      entry.vThumb.classList.toggle('is-visible', Boolean(entry.vVisible && entry.hasV))
      entry.vThumb.classList.toggle('is-hot', Boolean(entry.vHot || entry.vThumbHover))
      entry.vThumb.classList.toggle('is-dragging', Boolean(entry.vDragging))
    }
    if (entry.hThumb) {
      entry.hThumb.classList.toggle('is-visible', Boolean(entry.hVisible && entry.hasH))
      entry.hThumb.classList.toggle('is-hot', Boolean(entry.hHot || entry.hThumbHover))
      entry.hThumb.classList.toggle('is-dragging', Boolean(entry.hDragging))
    }
  }

  function syncEntry(entry) {
    const el = entry.el
    if (!el || !el.isConnected || !hostEl || isHiddenByAncestor(el, rootEl)) {
      if (entry && (entry.vDragging || entry.hDragging) && activeDrag) {
        activeDrag()
        activeDrag = null
      }
      removeEntry(el)
      return false
    }
    const { hasV, hasH } = detectScrollableAxes(el, rootEl)
    entry.hasV = hasV
    entry.hasH = hasH
    if (!hasV && !hasH) {
      entry.vVisible = false
      entry.hVisible = false
      applyThumbClasses(entry)
      if (!entry.vDragging && !entry.hDragging) removeEntry(el)
      return false
    }
    const rect = computeClippedViewportRect(el, rootEl)
    if (rect.width < 12 || rect.height < 12) {
      entry.vVisible = false
      entry.hVisible = false
      applyThumbClasses(entry)
      return false
    }
    entry.rect = rect
    const slotStyle = entry.slot.style
    slotStyle.left = Math.round(rect.left) + 'px'
    slotStyle.top = Math.round(rect.top) + 'px'
    slotStyle.width = Math.round(rect.width) + 'px'
    slotStyle.height = Math.round(rect.height) + 'px'
    slotStyle.zIndex = String(resolveOverlayZIndex(el, rootEl))

    const gazette = typeof el.closest === 'function' ? el.closest('.gazette-sheet[data-gazette-paper]') : null
    if (gazette) {
      const paper = gazette.getAttribute('data-gazette-paper') || ''
      if (paper) entry.slot.setAttribute('data-gazette-paper', paper)
      else entry.slot.removeAttribute('data-gazette-paper')
    } else if (entry.slot.hasAttribute('data-gazette-paper')) {
      entry.slot.removeAttribute('data-gazette-paper')
    }

    const corner = hasV && hasH ? CORNER_CLEARANCE_PX : 0
    const inset = OVERLAY_SCROLL_EDGE_INSET_PX

    if (hasV) {
      const trackH = Math.max(8, Math.round(rect.height) - inset * 2 - corner)
      const geom = computeOverlayThumb({
        scrollPos: el.scrollTop,
        scrollSize: el.scrollHeight,
        clientSize: el.clientHeight,
        trackLength: trackH,
        minThumbPx,
      })
      entry.vGeom = geom
      entry.vTrackLen = trackH
      entry.vThumb.style.height = geom.size + 'px'
      entry.vThumb.style.transform = `translate3d(0,${inset + geom.offset}px,0)`
    } else {
      entry.vVisible = false
    }

    if (hasH) {
      const trackW = Math.max(8, Math.round(rect.width) - inset * 2 - corner)
      const geom = computeOverlayThumb({
        scrollPos: el.scrollLeft,
        scrollSize: el.scrollWidth,
        clientSize: el.clientWidth,
        trackLength: trackW,
        minThumbPx,
      })
      entry.hGeom = geom
      entry.hTrackLen = trackW
      entry.hThumb.style.width = geom.size + 'px'
      entry.hThumb.style.transform = `translate3d(${inset + geom.offset}px,0,0)`
    } else {
      entry.hVisible = false
    }

    applyThumbClasses(entry)
    return true
  }

  function startThumbDrag(entry, axis, event) {
    if (!event || event.button !== 0) return
    event.preventDefault()
    event.stopPropagation()
    const el = entry.el
    const thumb = axis === 'v' ? entry.vThumb : entry.hThumb
    if (!el || !thumb) return
    syncEntry(entry)
    const geom = axis === 'v' ? entry.vGeom : entry.hGeom
    const trackLen = axis === 'v' ? entry.vTrackLen : entry.hTrackLen
    if (!geom || !geom.visible) return

    const dragKey = axis === 'v' ? 'vDragging' : 'hDragging'
    const visKey = axis === 'v' ? 'vVisible' : 'hVisible'
    clearAxisTimers(entry, axis)
    entry[dragKey] = true
    entry[visKey] = true
    applyThumbClasses(entry)

    const startClient = axis === 'v' ? event.clientY : event.clientX
    const startScroll = axis === 'v' ? el.scrollTop : el.scrollLeft
    const maxScroll = Math.max(1, axis === 'v' ? el.scrollHeight - el.clientHeight : el.scrollWidth - el.clientWidth)
    const travel = Math.max(1, trackLen - geom.size)
    const pointerId = event.pointerId

    if (typeof thumb.setPointerCapture === 'function' && pointerId !== undefined) {
      try {
        thumb.setPointerCapture(pointerId)
      } catch {
        /* ignore synthetic pointer events */
      }
    }

    const onMove = (ev) => {
      if (!el.isConnected) {
        finish()
        return
      }
      const delta = (axis === 'v' ? ev.clientY : ev.clientX) - startClient
      const nextScroll = clamp(startScroll + (delta / travel) * maxScroll, 0, maxScroll)
      if (axis === 'v') el.scrollTop = nextScroll
      else el.scrollLeft = nextScroll
      syncEntry(entry)
    }

    let ended = false
    const finish = () => {
      if (ended) return
      ended = true
      if (activeDrag === finish) activeDrag = null
      window.removeEventListener('pointermove', onMove, true)
      window.removeEventListener('pointerup', finish, true)
      window.removeEventListener('pointercancel', finish, true)
      window.removeEventListener('blur', finish)
      if (typeof thumb.releasePointerCapture === 'function' && pointerId !== undefined) {
        try {
          thumb.releasePointerCapture(pointerId)
        } catch {
          /* ignore */
        }
      }
      entry[dragKey] = false
      applyThumbClasses(entry)
      armIdleHide(entry, axis)
    }

    activeDrag = finish
    window.addEventListener('pointermove', onMove, true)
    window.addEventListener('pointerup', finish, true)
    window.addEventListener('pointercancel', finish, true)
    window.addEventListener('blur', finish)
  }

  function ensureEntry(el) {
    let entry = entries.get(el)
    if (entry) return entry
    if (!hostEl || typeof document === 'undefined') return null
    const slot = document.createElement('div')
    slot.className = 'fm-osb-slot'
    const vThumb = document.createElement('div')
    vThumb.className = 'fm-osb-thumb is-v'
    const vPill = document.createElement('span')
    vPill.className = 'fm-osb-pill'
    vThumb.appendChild(vPill)

    const hThumb = document.createElement('div')
    hThumb.className = 'fm-osb-thumb is-h'
    const hPill = document.createElement('span')
    hPill.className = 'fm-osb-pill'
    hThumb.appendChild(hPill)

    slot.appendChild(vThumb)
    slot.appendChild(hThumb)
    hostEl.appendChild(slot)

    entry = {
      el,
      slot,
      vThumb,
      vPill,
      hThumb,
      hPill,
      hasV: false,
      hasH: false,
      vVisible: false,
      hVisible: false,
      vHot: false,
      hHot: false,
      vThumbHover: false,
      hThumbHover: false,
      vDragging: false,
      hDragging: false,
      vIdleTimer: 0,
      hIdleTimer: 0,
      vCleanTimer: 0,
      hCleanTimer: 0,
      vGeom: null,
      hGeom: null,
      vTrackLen: 0,
      hTrackLen: 0,
      rect: null,
      lastScrollTop: el.scrollTop,
      lastScrollLeft: el.scrollLeft,
    }

    const bindThumbEvents = (thumb, axis) => {
      const hoverKey = axis === 'v' ? 'vThumbHover' : 'hThumbHover'
      const visKey = axis === 'v' ? 'vVisible' : 'hVisible'
      thumb.addEventListener('pointerenter', () => {
        clearAxisTimers(entry, axis)
        entry[hoverKey] = true
        entry[visKey] = true
        applyThumbClasses(entry)
      })
      thumb.addEventListener('pointerleave', () => {
        entry[hoverKey] = false
        applyThumbClasses(entry)
        armIdleHide(entry, axis)
      })
      thumb.addEventListener('pointerdown', (ev) => startThumbDrag(entry, axis, ev))
      thumb.addEventListener('mousedown', (ev) => {
        ev.stopPropagation()
      })
      thumb.addEventListener('click', (ev) => {
        ev.stopPropagation()
      })
    }
    bindThumbEvents(vThumb, 'v')
    bindThumbEvents(hThumb, 'h')

    entries.set(el, entry)
    return entry
  }

  function revealAxis(el, axis, opts = {}) {
    const entry = ensureEntry(el)
    if (!entry) return
    const visKey = axis === 'v' ? 'vVisible' : 'hVisible'
    const hotKey = axis === 'v' ? 'vHot' : 'hHot'
    clearAxisTimers(entry, axis)
    entry[visKey] = true
    if (typeof opts.hot === 'boolean') entry[hotKey] = opts.hot
    if (syncEntry(entry)) {
      armIdleHide(entry, axis)
    }
  }

  function syncAllActive() {
    for (const entry of Array.from(entries.values())) {
      syncEntry(entry)
    }
  }

  function hideWithin(containerEl) {
    for (const el of Array.from(entries.keys())) {
      if (
        !containerEl ||
        el === containerEl ||
        (typeof containerEl.contains === 'function' && containerEl.contains(el))
      ) {
        const entry = entries.get(el)
        if (entry && (entry.vDragging || entry.hDragging) && activeDrag) {
          activeDrag()
          activeDrag = null
        }
        removeEntry(el)
      }
    }
  }

  function onHideRequest(event) {
    const container = (event && event.detail && event.detail.container) || (event && event.target) || null
    hideWithin(container)
  }

  function onSyncRequest() {
    syncAllActive()
  }

  function onScroll(event) {
    const el = event && event.target
    if (!el || el.nodeType !== 1) return
    if (entries.size > 0) {
      for (const entry of Array.from(entries.values())) {
        if (entry.el !== el && typeof el.contains === 'function' && el.contains(entry.el)) {
          syncEntry(entry)
        }
      }
    }
    const { hasV, hasH } = detectScrollableAxes(el, rootEl)
    if (!hasV && !hasH) {
      if (entries.has(el)) removeEntry(el)
      return
    }
    const existing = entries.get(el)
    const prevTop = existing ? existing.lastScrollTop : el.scrollTop
    const prevLeft = existing ? existing.lastScrollLeft : el.scrollLeft
    const vMoved = Math.abs(el.scrollTop - prevTop) > 0.5
    const hMoved = Math.abs(el.scrollLeft - prevLeft) > 0.5
    if (hasV && (vMoved || !hMoved)) revealAxis(el, 'v')
    if (hasH && (hMoved || (!hasV && !vMoved))) revealAxis(el, 'h')
    const after = entries.get(el)
    if (after) {
      after.lastScrollTop = el.scrollTop
      after.lastScrollLeft = el.scrollLeft
    }
  }

  function processPointerMove() {
    moveRaf = 0
    if (!lastPointer || !rootEl) return
    const { clientX, clientY, target } = lastPointer
    const hitV = new Set()
    const hitH = new Set()

    let cur = target && target.nodeType === 1 ? target : null
    while (cur && cur.nodeType === 1 && cur !== rootEl) {
      const { hasV, hasH } = detectScrollableAxes(cur, rootEl)
      if (hasV || hasH) {
        const rect = computeClippedViewportRect(cur, rootEl)
        const hit = isEdgeHotZoneHit({ clientX, clientY, rect, hasV, hasH, hotZonePx })
        if (hit.v) hitV.add(cur)
        if (hit.h) hitH.add(cur)
      }
      cur = cur.parentElement
    }

    for (const el of hitV) revealAxis(el, 'v', { hot: true })
    for (const el of hitH) revealAxis(el, 'h', { hot: true })

    for (const entry of Array.from(entries.values())) {
      if (entry.vHot && !hitV.has(entry.el)) {
        entry.vHot = false
        applyThumbClasses(entry)
        armIdleHide(entry, 'v')
      }
      if (entry.hHot && !hitH.has(entry.el)) {
        entry.hHot = false
        applyThumbClasses(entry)
        armIdleHide(entry, 'h')
      }
      if (entry.vVisible || entry.hVisible) {
        syncEntry(entry)
      }
    }
  }

  function onPointerMove(event) {
    if (!event) return
    lastPointer = { clientX: event.clientX, clientY: event.clientY, target: event.target }
    if (!moveRaf && typeof requestAnimationFrame === 'function') {
      moveRaf = requestAnimationFrame(processPointerMove)
    } else if (typeof requestAnimationFrame !== 'function') {
      processPointerMove()
    }
  }

  function onRootLeave() {
    for (const entry of Array.from(entries.values())) {
      if (entry.vHot) {
        entry.vHot = false
        applyThumbClasses(entry)
        armIdleHide(entry, 'v')
      }
      if (entry.hHot) {
        entry.hHot = false
        applyThumbClasses(entry)
        armIdleHide(entry, 'h')
      }
    }
  }

  function onViewportChange() {
    syncAllActive()
  }

  function attach(root) {
    if (!root || root.nodeType !== 1 || typeof document === 'undefined') return () => {}
    if (attached && rootEl === root) return dispose
    if (attached) dispose()
    rootEl = root
    attached = true
    rootEl.setAttribute('data-fm-overlay-scroll', '1')
    hostEl = document.createElement('div')
    hostEl.className = 'fm-osb-host'
    hostEl.setAttribute('aria-hidden', 'true')
    rootEl.appendChild(hostEl)
    rootEl.addEventListener('scroll', onScroll, { capture: true, passive: true })
    rootEl.addEventListener('pointermove', onPointerMove, { capture: true, passive: true })
    rootEl.addEventListener('pointerleave', onRootLeave, { passive: true })
    rootEl.addEventListener(OVERLAY_SCROLL_HIDE_EVENT, onHideRequest)
    rootEl.addEventListener(OVERLAY_SCROLL_SYNC_EVENT, onSyncRequest)
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('resize', onViewportChange, { passive: true })
    }
    return dispose
  }

  function dispose() {
    if (activeDrag) {
      activeDrag()
      activeDrag = null
    }
    if (moveRaf && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(moveRaf)
      moveRaf = 0
    }
    lastPointer = null
    for (const el of Array.from(entries.keys())) removeEntry(el)
    if (rootEl) {
      rootEl.removeEventListener('scroll', onScroll, { capture: true })
      rootEl.removeEventListener('pointermove', onPointerMove, { capture: true })
      rootEl.removeEventListener('pointerleave', onRootLeave)
      rootEl.removeEventListener(OVERLAY_SCROLL_HIDE_EVENT, onHideRequest)
      rootEl.removeEventListener(OVERLAY_SCROLL_SYNC_EVENT, onSyncRequest)
      if (rootEl.getAttribute('data-fm-overlay-scroll') === '1') {
        rootEl.removeAttribute('data-fm-overlay-scroll')
      }
    }
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('resize', onViewportChange)
    }
    if (hostEl && hostEl.parentNode) hostEl.parentNode.removeChild(hostEl)
    hostEl = null
    rootEl = null
    attached = false
  }

  return {
    attach,
    dispose,
    syncAll: syncAllActive,
    hideWithin,
    activeCount: () => entries.size,
  }
}

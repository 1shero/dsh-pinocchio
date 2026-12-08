/**
 * iOS-style rubber-band elastic overscroll bounce for scrollable containers.
 *
 * Pure Layer-1 UI utility with zero module-level mutable state.
 * Transiently translates the inner wrapper when wheel-scrolling past the scroll
 * boundary, settles after `settleMs`, springs back over `springMs`, and clears
 * `transform` & `transition` completely on finish so Chromium never keeps a
 * stale Backdrop Root around glass surfaces.
 */

const DEFAULT_MAX_BOUNCE = 46
const DEFAULT_SETTLE_MS = 90
const DEFAULT_SPRING_MS = 340

/**
 * Hyperbolic resistance curve matching iOS overscroll damping:
 * starts near 1:1 and asymptotically approaches `±maxBounce`.
 */
export function computeRubberBandOffset(rawDelta, maxBounce = DEFAULT_MAX_BOUNCE) {
  const delta = Number(rawDelta) || 0
  if (delta === 0) return 0
  const max = Math.max(1, Number(maxBounce) || DEFAULT_MAX_BOUNCE)
  const sign = delta > 0 ? 1 : -1
  const abs = Math.abs(delta)
  return sign * max * (1 - 1 / (1 + abs / (max * 2.2)))
}

/**
 * Attach rubber-band overscroll to `container` translating `inner`.
 * Returns a cleanup disposer.
 *
 * @param {HTMLElement|null} container scrollable element
 * @param {HTMLElement|null} inner element to translate transiently
 * @param {{
 *   axis?: 'y'|'x'|'both',
 *   maxBounce?: number,
 *   settleMs?: number,
 *   springMs?: number,
 *   isReducedMotion?: () => boolean,
 * }} [options]
 */
export function attachElasticScroll(container, inner, options = {}) {
  if (!container || !inner || typeof container.addEventListener !== 'function') return () => {}
  const axis = options.axis === 'x' || options.axis === 'both' ? options.axis : 'y'
  const maxBounce = Math.max(8, Number(options.maxBounce) || DEFAULT_MAX_BOUNCE)
  const settleMs = Math.max(30, Number(options.settleMs) || DEFAULT_SETTLE_MS)
  const springMs = Math.max(120, Number(options.springMs) || DEFAULT_SPRING_MS)
  const isReducedMotion = typeof options.isReducedMotion === 'function' ? options.isReducedMotion : () => false

  let rawX = 0
  let rawY = 0
  let pinnedBottom = false
  let pinnedRight = false
  let settleTimer = null
  let clearTimer = null

  function clearTimers() {
    if (settleTimer) {
      clearTimeout(settleTimer)
      settleTimer = null
    }
    if (clearTimer) {
      clearTimeout(clearTimer)
      clearTimer = null
    }
  }

  function restorePinnedEdges() {
    if (pinnedBottom) {
      const maxTop = Math.max(0, (container.scrollHeight || 0) - (container.clientHeight || 0))
      if ((Number(container.scrollTop) || 0) < maxTop) {
        container.scrollTop = maxTop
      }
    }
    if (pinnedRight) {
      const maxLeft = Math.max(0, (container.scrollWidth || 0) - (container.clientWidth || 0))
      if ((Number(container.scrollLeft) || 0) < maxLeft) {
        container.scrollLeft = maxLeft
      }
    }
  }

  function resetImmediate() {
    clearTimers()
    rawX = 0
    rawY = 0
    pinnedBottom = false
    pinnedRight = false
    inner.style.transition = ''
    inner.style.transform = ''
  }

  function scheduleSpringBack() {
    if (settleTimer) clearTimeout(settleTimer)
    settleTimer = setTimeout(() => {
      settleTimer = null
      rawX = 0
      rawY = 0
      inner.style.transition = `transform ${springMs}ms cubic-bezier(.22, 1, .36, 1)`
      inner.style.transform = 'translate3d(0px, 0px, 0px)'
      restorePinnedEdges()
      if (clearTimer) clearTimeout(clearTimer)
      clearTimer = setTimeout(() => {
        clearTimer = null
        inner.style.transition = ''
        inner.style.transform = ''
        restorePinnedEdges()
        pinnedBottom = false
        pinnedRight = false
      }, springMs + 24)
    }, settleMs)
  }

  function onPointerDown() {
    // User grabbed the scrollbar or clicked inside: never fight manual scroll.
    pinnedBottom = false
    pinnedRight = false
  }

  function onWheel(event) {
    if (!event || event.ctrlKey || event.metaKey) return
    if (isReducedMotion()) return

    let applied = false
    const dy = Number(event.deltaY) || 0
    const dx = Number(event.deltaX) || (axis === 'x' && event.shiftKey ? dy : 0)

    if ((axis === 'y' || axis === 'both') && dy !== 0) {
      const maxTop = Math.max(0, (container.scrollHeight || 0) - (container.clientHeight || 0))
      const top = Number(container.scrollTop) || 0
      if ((rawY < 0 && dy < 0) || (rawY > 0 && dy > 0)) {
        rawY = 0
        pinnedBottom = false
        applied = true
      } else {
        const atTop = top <= 0 && dy < 0
        const atBottom = (top >= maxTop - 1 || pinnedBottom) && dy > 0
        if (atTop) {
          pinnedBottom = false
          rawY += -dy * 0.48
          applied = true
        } else if (atBottom) {
          pinnedBottom = true
          rawY += -dy * 0.48
          applied = true
        } else if (rawY !== 0) {
          rawY = 0
          pinnedBottom = false
          applied = true
        }
      }
    }

    if ((axis === 'x' || axis === 'both') && dx !== 0) {
      const maxLeft = Math.max(0, (container.scrollWidth || 0) - (container.clientWidth || 0))
      const left = Number(container.scrollLeft) || 0
      if ((rawX < 0 && dx < 0) || (rawX > 0 && dx > 0)) {
        rawX = 0
        pinnedRight = false
        applied = true
      } else {
        const atLeft = left <= 0 && dx < 0
        const atRight = (left >= maxLeft - 1 || pinnedRight) && dx > 0
        if (atLeft) {
          pinnedRight = false
          rawX += -dx * 0.48
          applied = true
        } else if (atRight) {
          pinnedRight = true
          rawX += -dx * 0.48
          applied = true
        } else if (rawX !== 0) {
          rawX = 0
          pinnedRight = false
          applied = true
        }
      }
    }

    if (!applied) return
    if (clearTimer) {
      clearTimeout(clearTimer)
      clearTimer = null
    }
    const tx = Math.round(computeRubberBandOffset(rawX, maxBounce) * 10) / 10
    const ty = Math.round(computeRubberBandOffset(rawY, maxBounce) * 10) / 10
    inner.style.transition = 'none'
    inner.style.transform = `translate3d(${tx}px, ${ty}px, 0px)`
    scheduleSpringBack()
  }

  container.addEventListener('wheel', onWheel, { passive: true })
  container.addEventListener('pointerdown', onPointerDown, { passive: true })
  return () => {
    container.removeEventListener('wheel', onWheel)
    container.removeEventListener('pointerdown', onPointerDown)
    resetImmediate()
  }
}

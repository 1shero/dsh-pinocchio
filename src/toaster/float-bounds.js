// Pure floating-window bounds clamping and listener-lifecycle helpers for
// Toaster floating windows (Manager & Wizard). Layer 2, zero module state.

/**
 * Clamp floating window bounds against viewport dimensions so headers, footers,
 * and resize grips stay accessible and min/max bounds never invert.
 */
export function clampFloatBounds(rawBounds, limits = {}) {
  const b = rawBounds && typeof rawBounds === 'object' ? rawBounds : {}
  const vw = Math.max(320, Number(limits.vw) || (typeof window !== 'undefined' ? window.innerWidth : 1280) || 1280)
  const vh = Math.max(240, Number(limits.vh) || (typeof window !== 'undefined' ? window.innerHeight : 720) || 720)
  const minW = Math.max(200, Number(limits.minW) || 460)
  const minH = Math.max(180, Number(limits.minH) || 340)
  const margin = Math.max(4, Number(limits.margin) || 8)
  const maxAvailW = Math.max(minW, vw - margin * 2)
  const maxAvailH = Math.max(minH, vh - margin * 2)
  const width = Math.min(maxAvailW, Math.max(minW, Math.round(Number(b.width) || minW)))
  const height = Math.min(maxAvailH, Math.max(minH, Math.round(Number(b.height) || minH)))
  const maxLeft = Math.max(margin, vw - width - margin)
  const maxTop = Math.max(margin, vh - height - margin)
  const left = Math.max(margin, Math.min(maxLeft, Math.round(Number(b.left) || margin)))
  const top = Math.max(margin, Math.min(maxTop, Math.round(Number(b.top) || margin)))
  return { left, top, width, height }
}

/**
 * Attach temporary window pointer drag/resize listeners with full cleanup on
 * pointerup, pointercancel, window blur, or component unmount.
 */
export function attachWindowPointerDrag(activeCleanupRef, onMove, onFinish) {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
    return () => {}
  }
  if (activeCleanupRef && typeof activeCleanupRef.current === 'function') {
    try {
      activeCleanupRef.current()
    } catch {
      /* best effort */
    }
    activeCleanupRef.current = null
  }
  let done = false
  const cleanup = (event) => {
    if (done) return
    done = true
    window.removeEventListener('pointermove', onMove)
    window.removeEventListener('pointerup', onEnd)
    window.removeEventListener('pointercancel', onEnd)
    window.removeEventListener('blur', onEnd)
    if (activeCleanupRef && activeCleanupRef.current === forceStop) {
      activeCleanupRef.current = null
    }
    if (typeof onFinish === 'function') {
      try {
        onFinish(event || null)
      } catch {
        /* best effort */
      }
    }
  }
  const onEnd = (event) => cleanup(event)
  const forceStop = () => {
    if (done) return
    done = true
    window.removeEventListener('pointermove', onMove)
    window.removeEventListener('pointerup', onEnd)
    window.removeEventListener('pointercancel', onEnd)
    window.removeEventListener('blur', onEnd)
  }
  if (activeCleanupRef) activeCleanupRef.current = forceStop
  window.addEventListener('pointermove', onMove)
  window.addEventListener('pointerup', onEnd)
  window.addEventListener('pointercancel', onEnd)
  window.addEventListener('blur', onEnd)
  return forceStop
}

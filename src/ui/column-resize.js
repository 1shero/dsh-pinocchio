// Shared pointer handling for resizable list columns.
//
// Both the file panel List and the workspace supervisor belong to
// `src/ui`-level views, but their columns are owned by different modules. This
// helper owns only the DOM gesture: start from the pressed width, report the
// absolute next width on every move, and clean up the window listeners. Column
// bounds and state stay with the caller.

/** Numeric width, or null when the value is absent/empty (not a real 0). */
function explicitWidth(value) {
  if (value === null || value === undefined) return null
  // `Number('')`/`Number('   ')` are 0, which would clamp an absent persisted
  // width to the column minimum instead of falling back to its default.
  if (typeof value === 'string' && value.trim() === '') return null
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

export function clampColumnWidth(value, options) {
  const settings = options || {}
  const explicit = explicitWidth(value)
  const fallback = explicitWidth(settings.width)
  const base = explicit === null ? fallback : explicit
  const min = Math.max(0, Number(settings.minWidth) || 0)
  const max = Math.max(min, Number(settings.maxWidth) || Number.MAX_SAFE_INTEGER)
  if (base === null) return min
  return Math.max(min, Math.min(max, Math.round(base)))
}

/**
 * Begin a single-column pointer resize.
 *
 * @param {PointerEvent} event pointerdown on the divider
 * @param {{startWidth:number,minWidth?:number,maxWidth?:number,onWidth:(width:number)=>void}} options
 * @returns {() => void} cleanup for the window listeners
 */
export function beginColumnResize(event, options) {
  if (!event || event.button !== 0) return () => {}
  const settings = options || {}
  if (typeof settings.onWidth !== 'function') return () => {}
  event.preventDefault()
  event.stopPropagation()
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return () => {}
  const startX = Number(event.clientX) || 0
  const startWidth = Number(settings.startWidth) || 0
  const onMove = (moveEvent) => {
    const next = startWidth + (Number(moveEvent.clientX) || 0) - startX
    settings.onWidth(clampColumnWidth(next, settings))
  }
  const cleanup = () => {
    window.removeEventListener('pointermove', onMove, true)
    window.removeEventListener('pointerup', cleanup, true)
    window.removeEventListener('pointercancel', cleanup, true)
    window.removeEventListener('blur', cleanup)
  }
  window.addEventListener('pointermove', onMove, true)
  window.addEventListener('pointerup', cleanup, true)
  window.addEventListener('pointercancel', cleanup, true)
  window.addEventListener('blur', cleanup)
  return cleanup
}

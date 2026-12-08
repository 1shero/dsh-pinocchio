/**
 * Window geometry helpers, kept pure so the maximise maths can be unit-tested.
 */

const INSET = 8
const MIN_WIDTH = 320
const MIN_HEIGHT = 240

/**
 * Geometry for a maximized window inside a canvas of the given size.
 * @param {number} width canvas width
 * @param {number} height canvas height
 * @returns {{x: number, y: number, w: number, h: number}}
 */
export function maximizeBounds(width, height) {
  const safeWidth = Number.isFinite(width) ? width : MIN_WIDTH + INSET * 2
  const safeHeight = Number.isFinite(height) ? height : MIN_HEIGHT + INSET * 2
  return {
    x: INSET,
    y: INSET,
    w: Math.max(MIN_WIDTH, safeWidth - INSET * 2),
    h: Math.max(MIN_HEIGHT, safeHeight - INSET * 2),
  }
}

/**
 * Geometry for a centered, full-height, half-maximum-width window inside a
 * canvas of the given size.
 * @param {number} width canvas width
 * @param {number} height canvas height
 * @param {number} [minWidth] optional minimum width floor (e.g. active panel minimum)
 * @returns {{x: number, y: number, w: number, h: number}}
 */
export function centeredHalfWidthBounds(width, height, minWidth) {
  const max = maximizeBounds(width, height)
  const parsedMin = Number(minWidth)
  const floor = Math.max(MIN_WIDTH, Number.isFinite(parsedMin) && parsedMin > 0 ? Math.round(parsedMin) : 0)
  const half = Math.round(max.w / 2)
  const w = floor > max.w ? floor : Math.min(max.w, Math.max(floor, half))
  return {
    x: max.x + Math.max(0, Math.round((max.w - w) / 2)),
    y: max.y,
    w,
    h: max.h,
  }
}

/**
 * Geometry to restore to, falling back to the current bounds when the saved
 * record is incomplete (for example a window maximized before it was resized).
 * @param {{x?: number, y?: number, w?: number, h?: number} | null} saved
 * @param {{x: number, y: number, w: number, h: number}} current
 */
export function restoreBounds(saved, current) {
  const source = saved || {}
  const pick = (key) => (typeof source[key] === 'number' ? source[key] : current[key])
  return { x: pick('x'), y: pick('y'), w: pick('w'), h: pick('h') }
}

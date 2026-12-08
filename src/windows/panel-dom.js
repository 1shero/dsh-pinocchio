// Shared DOM helpers for panel and session-unit widths.
//
// Both the panel splitter (split.js) and the window edge/corner resize
// (window-drag.js) paint the same transient layout while a pointer is down:
// they pin a node's width/minWidth/maxWidth and, for the AI panel, refit every
// session unit to the panel width. Each caller used to carry a private copy of
// that arithmetic; this module is the single source.
//
// Only `fitUnitWidths` is pure arithmetic. `panelSelector` and
// `paintFixedWidth` are thin DOM writes (no state, no listeners): the drag
// state, event wiring and throttling stay in each calling service.
import { UNIT_MIN_WIDTH, UNIT_SPLITTER } from './panel-state.js'

/** Panel id -> column selector inside one `.fm-win` frame. */
const PANEL_SELECTORS = Object.freeze({
  ai: '.fm-ai-panel',
  files: '.fm-file-panel',
  preview: '.fm-preview',
})

/**
 * Selector of one panel column, or null for an id this window does not render.
 * Callers keep their own frame lookup; only the id mapping is shared.
 */
export function panelSelector(id) {
  return Object.prototype.hasOwnProperty.call(PANEL_SELECTORS, id) ? PANEL_SELECTORS[id] : null
}

/**
 * Pin width/minWidth/maxWidth on a node so the drag shows the pending width.
 * The caller commits the canonical width on pointerup; React then re-renders
 * and this inline style is replaced by the canonical layout.
 */
export function paintFixedWidth(node, px) {
  if (!node || !node.style) return
  const css = Math.max(0, Math.round(px)) + 'px'
  node.style.width = css
  node.style.minWidth = css
  node.style.maxWidth = css
}

function integerOption(value, fallback) {
  const number = Number(value)
  return Number.isFinite(number) ? Math.max(0, Math.round(number)) : fallback
}

/**
 * Fit the measured AI-unit widths into `panelWidth`.
 *
 * @param {number[]} measured width of every visible unit, in DOM order
 * @param {number} panelWidth pending AI panel width (including unit splitters)
 * @param {{min?: number, splitter?: number}} [options]
 *   `min` defaults to the AI unit minimum, `splitter` to the unit splitter.
 * @returns {number[] | null} integer widths in the same order as `measured`,
 *   or null when the caller must leave the DOM untouched (no units, or no room
 *   left after the splitters / no positive total).
 *
 * The algorithm is deliberately the exact pre-extraction one:
 *  1. each measured width is clamped up to `min`;
 *  2. each width is scaled by room/total and rounded;
 *  3. the rounding remainder is taken from the END: a positive delta is added
 *     to the last unit in one step, a negative delta is taken back from the
 *     last unit first, unit by unit, never going below `min`.
 */
export function fitUnitWidths(measured, panelWidth, options) {
  const list = Array.isArray(measured) ? measured : []
  if (list.length === 0) return null
  const settings = options || {}
  const min = integerOption(settings.min, UNIT_MIN_WIDTH.ai)
  const splitter = integerOption(settings.splitter, UNIT_SPLITTER)
  const gap = splitter * (list.length - 1)
  const room = Math.max(0, Math.round(Number(panelWidth) || 0) - gap)
  // A rendering measurement is always a number; anything else means "0".
  const current = list.map((width) => Math.max(min, Number(width) || 0))
  const total = current.reduce((sum, width) => sum + width, 0)
  if (room <= 0 || total <= 0) return null
  const widths = current.map((width) => Math.max(min, Math.round(width * (room / total))))
  let delta = room - widths.reduce((sum, width) => sum + width, 0)
  let cursor = widths.length - 1
  while (delta !== 0 && cursor >= 0) {
    if (delta > 0) {
      widths[cursor] += delta
      delta = 0
    } else {
      const take = Math.min(-delta, Math.max(0, widths[cursor] - min))
      widths[cursor] -= take
      delta += take
      cursor -= 1
    }
  }
  return widths
}

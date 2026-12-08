/**
 * Pure column-width maths for the pluggable workspace manager.
 *
 * The manager shell always has three columns (left AI / center workspaces /
 * right preview). The user drags the two splitters; only normalized shares are
 * persisted (`localStorage['fm.workspace-manager.widths.v1']`), never pixel
 * widths, so the same memory survives canvas resizes and page reloads.
 *
 * Everything here is pure so it can be unit-tested without a DOM; the shell
 * passes a storage-like object in (`loadShares`/`saveShares`) and degrades to
 * the 1:2:1 defaults when storage is missing or broken.
 */

export const WIDTHS_KEY = 'fm.workspace-manager.widths.v1'
export const DEFAULT_SHARES = Object.freeze([0.25, 0.5, 0.25])
export const COLUMN_MINS = Object.freeze([220, 360, 220])
export const SPLITTER_WIDTH = 6

const COLUMN_COUNT = 3

/** A usable share vector: exactly three finite, strictly positive numbers. */
function usableShares(value) {
  if (!Array.isArray(value) || value.length !== COLUMN_COUNT) return null
  const numbers = value.map((entry) => Number(entry))
  if (!numbers.every((entry) => Number.isFinite(entry) && entry > 0)) return null
  const sum = numbers.reduce((total, entry) => total + entry, 0)
  if (!(sum > 0)) return null
  return numbers.map((entry) => entry / sum)
}

/**
 * Normalize any 3-number vector to shares summing to 1.
 * Invalid/missing input falls back to the default 1:2:1 shares.
 */
export function normalizeShares(value) {
  const normalized = usableShares(value)
  return normalized ? normalized : DEFAULT_SHARES.slice()
}

/** Parse one localStorage value; `null` when it is missing or malformed. */
export function parseStoredShares(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return null
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    return null
  }
  return usableShares(parsed)
}

/** Read persisted shares, falling back to 1:2:1 on any storage problem. */
export function loadShares(storage) {
  try {
    const raw = storage && typeof storage.getItem === 'function' ? storage.getItem(WIDTHS_KEY) : null
    return parseStoredShares(raw) || DEFAULT_SHARES.slice()
  } catch (error) {
    return DEFAULT_SHARES.slice()
  }
}

/**
 * Persist normalized shares. Returns the stored vector, or `null` when storage
 * is unavailable/throws; the caller keeps using the in-memory shares either way.
 */
export function saveShares(storage, shares) {
  const normalized = normalizeShares(shares).map((share) => Math.round(share * 1e6) / 1e6)
  try {
    if (!storage || typeof storage.setItem !== 'function') return null
    storage.setItem(WIDTHS_KEY, JSON.stringify(normalized))
    return normalized
  } catch (error) {
    return null
  }
}

/** Pixel widths -> normalized shares, for persisting after a drag. */
export function sharesFromWidths(widths) {
  return normalizeShares(widths)
}

/** Round fractional widths so they sum exactly to the available pixels. */
function roundToTotal(values, total) {
  const floors = values.map((value) => Math.floor(value))
  const leftover = total - floors.reduce((sum, value) => sum + value, 0)
  if (leftover <= 0) return floors
  const order = values
    .map((value, index) => ({ index, fraction: value - Math.floor(value) }))
    .sort((a, b) => b.fraction - a.fraction || a.index - b.index)
  for (let step = 0; step < leftover; step += 1) {
    floors[order[step % order.length].index] += 1
  }
  return floors
}

/**
 * Resolve column pixel widths for a canvas.
 *
 * Splitters take fixed space first; the rest is split by shares. Columns clamp
 * to their minimums: when the canvas is too narrow the minimums win (the body
 * clips/scrolls instead of rendering unusable slivers).
 *
 * @param {number} canvasWidth
 * @param {number[]} [shares]
 * @param {{mins?: number[], splitter?: number}} [options]
 * @returns {number[]} [left, center, right]
 */
export function columnWidths(canvasWidth, shares, options) {
  const mins = options && Array.isArray(options.mins) ? options.mins : COLUMN_MINS
  const splitter = options && Number.isFinite(options.splitter) ? options.splitter : SPLITTER_WIDTH
  const total = Math.max(0, Math.floor(Number(canvasWidth) || 0))
  const available = total - splitter * (COLUMN_COUNT - 1)
  if (available <= 0) return [0, 0, 0]
  const minsSum = mins.reduce((sum, value) => sum + value, 0)
  // Narrower than all minimums: keep the minimums, let the shell clip.
  if (available <= minsSum) return mins.slice()
  const normalized = normalizeShares(shares)
  const raw = normalized.map((share) => available * share)
  if (raw.some((width, index) => width < mins[index])) {
    // Constrained: pin the minimums, hand the remaining pixels to the columns
    // that still want more, proportionally to how much they want.
    const slack = raw.map((width, index) => Math.max(0, width - mins[index]))
    const totalSlack = slack.reduce((sum, value) => sum + value, 0)
    const extra = available - minsSum
    const constrained = mins.map(
      (min, index) => min + (totalSlack > 0 ? (extra * slack[index]) / totalSlack : extra / COLUMN_COUNT),
    )
    return roundToTotal(constrained, available).map((width, index) => Math.max(mins[index], width))
  }
  return roundToTotal(raw, available)
}

/**
 * Move one splitter by `deltaX`, keeping the adjacent pair's total constant and
 * both columns above their minimums. Degenerate pairs (already under the two
 * minimums) are left untouched.
 *
 * @param {number[]} widths
 * @param {0|1} splitIndex splitter between column 0|1 or 1|2
 * @param {number} deltaX
 * @param {{mins?: number[]}} [options]
 * @returns {number[]}
 */
export function dragColumnPair(widths, splitIndex, deltaX, options) {
  const mins = options && Array.isArray(options.mins) ? options.mins : COLUMN_MINS
  if (!Array.isArray(widths) || widths.length !== COLUMN_COUNT) return mins.slice()
  if (splitIndex !== 0 && splitIndex !== 1) return widths.slice()
  const next = widths.map((width) => Math.max(0, Math.floor(Number(width) || 0)))
  const pair = next[splitIndex] + next[splitIndex + 1]
  const minLeft = mins[splitIndex]
  const minRight = mins[splitIndex + 1]
  if (pair < minLeft + minRight) return next
  const wanted = next[splitIndex] + (Number(deltaX) || 0)
  const left = Math.max(minLeft, Math.min(wanted, pair - minRight))
  next[splitIndex] = left
  next[splitIndex + 1] = pair - left
  return next
}

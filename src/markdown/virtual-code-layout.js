// Pure layout and width-estimation helpers for VirtualCode (large text & code previews).
//
// Wrapped virtual rows render in normal document flow between top/bottom spacers
// so the browser's own line-breaker governs visual wrapping (never clipping CJK,
// emoji, word boundaries, or punctuation rules). These helpers supply:
//   - CJK / fullwidth / emoji / tab-aware column & pixel estimation for unmounted rows;
//   - O(N) offset prefix-sum merging of measured DOM heights over initial estimates;
//   - binary-search visible window computation with stale-scrollTop clamping;
//   - scroll-anchor capture/restoration across width resizes and wrap toggles.

export const CODE_ROW = 20
export const CODE_OVERSCAN = 10
export const CODE_MAX_LINE = 600
export const CODE_CHAR_WIDTH = 7
export const CODE_WIDE_CHAR_WIDTH = 14
export const CODE_PAD_X = 20
export const CODE_MAX_WRAP_ROWS = 200
export const CODE_MIN_WRAP_CHARS = 4000

/** Split source text into logical lines, stripping CRLF carriage returns. */
export function splitVirtualLines(code) {
  return String(code || '').split(/\r?\n/)
}

function isZeroWidthCodePoint(cp) {
  return (
    cp === 0x000d ||
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x200b && cp <= 0x200f) ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    cp === 0xfeff
  )
}

function isWideCodePoint(cp) {
  if (cp < 0x1100) return false
  return (
    cp <= 0x115f || // Hangul Jamo
    cp === 0x2014 || // EM DASH (——)
    cp === 0x2018 || // LEFT SINGLE QUOTATION MARK (‘)
    cp === 0x2019 || // RIGHT SINGLE QUOTATION MARK (’)
    cp === 0x201c || // LEFT DOUBLE QUOTATION MARK (“)
    cp === 0x201d || // RIGHT DOUBLE QUOTATION MARK (”)
    cp === 0x2026 || // HORIZONTAL ELLIPSIS (……)
    cp === 0x2329 ||
    cp === 0x232a ||
    (cp >= 0x2e80 && cp <= 0x303e) || // CJK Radicals, Symbols & Punctuation (、。「」《》　)
    (cp >= 0x3040 && cp <= 0xa4cf) || // Kana, Bopomofo, CJK Unified Ideographs, Yi
    (cp >= 0xa960 && cp <= 0xa97f) || // Hangul Jamo Extended-A
    (cp >= 0xac00 && cp <= 0xd7a3) || // Hangul Syllables
    (cp >= 0xf900 && cp <= 0xfaff) || // CJK Compatibility Ideographs
    (cp >= 0xfe10 && cp <= 0xfe19) || // Vertical forms
    (cp >= 0xfe30 && cp <= 0xfe6f) || // CJK Compatibility & Small Form Variants
    (cp >= 0xff01 && cp <= 0xff60) || // Fullwidth ASCII & Punctuation (，。！？：；（）)
    (cp >= 0xffe0 && cp <= 0xffe6) || // Fullwidth Currency/Symbols
    (cp >= 0x1b000 && cp <= 0x1b2ff) || // Kana Supplement / Nushu
    (cp >= 0x1f000 && cp <= 0x1faff) || // Emoji & Pictographs
    (cp >= 0x20000 && cp <= 0x3fffd) // CJK Unified Ideographs Extensions B–I
  )
}

/**
 * Display width in narrow monospace columns.
 * Wide CJK / fullwidth / emoji characters count as 2 columns, tabs advance by 4,
 * and CR / combining / zero-width code points contribute 0.
 */
export function displayColumns(line) {
  const text = String(line || '')
  let cols = 0
  for (let i = 0; i < text.length; i += 1) {
    const cp = text.codePointAt(i)
    if (cp > 0xffff) i += 1
    if (cp === 9) {
      cols += 4
    } else if (!isZeroWidthCodePoint(cp)) {
      cols += isWideCodePoint(cp) ? 2 : 1
    }
  }
  return cols
}

/**
 * Estimated rendered pixel width of a single logical line using measured or
 * fallback narrow/wide glyph advances.
 */
export function estimateLineWidthPx(line, asciiWidth = CODE_CHAR_WIDTH, wideWidth = CODE_WIDE_CHAR_WIDTH) {
  const text = String(line || '')
  const narrow = Number.isFinite(asciiWidth) && asciiWidth > 0 ? asciiWidth : CODE_CHAR_WIDTH
  const wide = Number.isFinite(wideWidth) && wideWidth >= narrow ? wideWidth : narrow * 2
  let px = 0
  for (let i = 0; i < text.length; i += 1) {
    const cp = text.codePointAt(i)
    if (cp > 0xffff) i += 1
    if (cp === 9) {
      px += narrow * 4
    } else if (!isZeroWidthCodePoint(cp)) {
      px += isWideCodePoint(cp) ? wide : narrow
    }
  }
  return px
}

/** Maximum characters rendered for a single wrapped row before safety truncation. */
export function maxWrapDisplayChars(cols) {
  const safeCols = Math.max(20, Math.floor(Number(cols) || 20))
  return Math.max(CODE_MIN_WRAP_CHARS, safeCols * CODE_MAX_WRAP_ROWS)
}

/** Estimate height in px for one logical line before its real DOM box is measured. */
export function estimateLineHeight(line, options = {}) {
  const rowHeight = Math.max(12, Number(options.rowHeight) || CODE_ROW)
  if (!options.wrap) return rowHeight
  const contentWidth = Math.max(120, Number(options.contentWidth) || 780)
  const asciiWidth =
    Number.isFinite(options.asciiWidth) && options.asciiWidth > 0 ? options.asciiWidth : CODE_CHAR_WIDTH
  const wideWidth =
    Number.isFinite(options.wideWidth) && options.wideWidth >= asciiWidth ? options.wideWidth : asciiWidth * 2
  const maxWrapRows = Math.max(1, Math.floor(Number(options.maxWrapRows) || CODE_MAX_WRAP_ROWS))
  const text = String(line || '')
  if (!text) return rowHeight
  const lineWidthPx = estimateLineWidthPx(text, asciiWidth, wideWidth)
  const rows = Math.min(maxWrapRows, Math.max(1, Math.ceil(lineWidthPx / contentWidth)))
  return rows * rowHeight
}

/**
 * Build initial per-line height estimates and cumulative offsets for `lines`.
 * Preserves any entries from an optional `measuredHeights` Map.
 */
export function buildVirtualCodeLayout(lines, options = {}) {
  const list = Array.isArray(lines) ? lines : []
  const wrap = Boolean(options.wrap)
  const rowHeight = Math.max(12, Number(options.rowHeight) || CODE_ROW)
  const contentWidth = Math.max(120, Number(options.contentWidth) || 780)
  const asciiWidth =
    Number.isFinite(options.asciiWidth) && options.asciiWidth > 0 ? options.asciiWidth : CODE_CHAR_WIDTH
  const wideWidth =
    Number.isFinite(options.wideWidth) && options.wideWidth >= asciiWidth ? options.wideWidth : asciiWidth * 2
  const cols = Math.max(20, Math.floor(contentWidth / asciiWidth))
  const measured = options.measuredHeights instanceof Map ? options.measuredHeights : null

  const estimatedHeights = new Array(list.length)
  const offsets = new Array(list.length + 1)
  offsets[0] = 0
  let total = 0
  for (let i = 0; i < list.length; i += 1) {
    const est = wrap
      ? estimateLineHeight(list[i], { wrap: true, contentWidth, asciiWidth, wideWidth, rowHeight })
      : rowHeight
    estimatedHeights[i] = est
    const measuredH = wrap && measured ? measured.get(i) : undefined
    const h = Number.isFinite(measuredH) && measuredH >= rowHeight ? measuredH : est
    total += h
    offsets[i + 1] = total
  }
  return {
    lines: list,
    wrap,
    offsets,
    estimatedHeights,
    total,
    cols,
    rowHeight,
    contentWidth,
    asciiWidth,
    wideWidth,
  }
}

/**
 * Fast O(N) prefix-sum rebuild that merges newly measured DOM heights into an
 * existing layout without rescanning line characters.
 */
export function rebuildVirtualCodeOffsets(layout, measuredHeights) {
  const estimatedHeights = Array.isArray(layout && layout.estimatedHeights) ? layout.estimatedHeights : []
  const rowHeight = Math.max(12, Number(layout && layout.rowHeight) || CODE_ROW)
  const wrap = Boolean(layout && layout.wrap)
  const measured = measuredHeights instanceof Map ? measuredHeights : null
  const count = estimatedHeights.length
  const offsets = new Array(count + 1)
  offsets[0] = 0
  let total = 0
  for (let i = 0; i < count; i += 1) {
    const measuredH = wrap && measured ? measured.get(i) : undefined
    const h = Number.isFinite(measuredH) && measuredH >= rowHeight ? measuredH : estimatedHeights[i] || rowHeight
    total += h
    offsets[i + 1] = total
  }
  return Object.assign({}, layout, { offsets, total })
}

export function offsetAtOrAfter(offsets, value) {
  let low = 0
  let high = Math.max(0, offsets.length - 1)
  while (low < high) {
    const mid = (low + high) >> 1
    if (offsets[mid] < value) low = mid + 1
    else high = mid
  }
  return low
}

/**
 * Compute mounted `[start, end)` range intersecting `[scrollTop - overscanPx, scrollTop + viewportHeight + overscanPx]`.
 * Clamps `scrollTop` to `total - viewportHeight` so shrinking wrapped content never leaves an empty viewport.
 */
export function computeVisibleRange(input) {
  const offsets = Array.isArray(input && input.offsets) ? input.offsets : [0]
  const lineCount = Math.max(0, Math.floor(Number(input && input.lineCount) || 0))
  if (lineCount === 0 || offsets.length <= 1) return { start: 0, end: 0 }
  const viewportHeight = Math.max(0, Number(input && input.viewportHeight) || 0)
  const total = Number(offsets[lineCount]) || 0
  const rawTop = Math.max(0, Number(input && input.scrollTop) || 0)
  const effectiveTop = Math.min(rawTop, Math.max(0, total - viewportHeight))
  const overscanPx = Math.max(0, Number(input && input.overscanPx) || 0)
  const first = Math.max(0, offsetAtOrAfter(offsets, Math.max(0, effectiveTop - overscanPx)) - 1)
  const last = Math.min(lineCount, offsetAtOrAfter(offsets, effectiveTop + viewportHeight + overscanPx))
  return { start: Math.min(first, lineCount), end: Math.max(first, last) }
}

/** Capture the top visible logical line and intra-line offset ratio before a resize/reflow. */
export function captureScrollAnchor(offsets, scrollTop) {
  if (!Array.isArray(offsets) || offsets.length <= 1) return { index: 0, ratio: 0 }
  const lineCount = offsets.length - 1
  const top = Math.max(0, Number(scrollTop) || 0)
  if (top <= 0) return { index: 0, ratio: 0 }
  const nextIdx = offsetAtOrAfter(offsets, top)
  const index = Math.max(0, Math.min(lineCount - 1, offsets[nextIdx] > top ? nextIdx - 1 : nextIdx))
  const start = offsets[index] || 0
  const height = Math.max(1, (offsets[index + 1] || start) - start)
  const ratio = Math.max(0, Math.min(1, (top - start) / height))
  return { index, ratio }
}

/** Resolve a previously captured scroll anchor against newly computed offsets. */
export function resolveAnchorScrollTop(offsets, anchor) {
  if (!Array.isArray(offsets) || offsets.length <= 1 || !anchor) return 0
  const lineCount = offsets.length - 1
  const index = Math.max(0, Math.min(lineCount - 1, Math.floor(Number(anchor.index) || 0)))
  const ratio = Math.max(0, Math.min(1, Number(anchor.ratio) || 0))
  const start = offsets[index] || 0
  const height = Math.max(0, (offsets[index + 1] || start) - start)
  return Math.max(0, Math.round(start + ratio * height))
}

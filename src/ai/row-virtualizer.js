// Measured row-window math for the AI transcript.
//
// The transcript keeps every derived row in memory, but only mounts the rows
// around the viewport. Heights are measured from the mounted DOM and cached by
// stable row key; unknown rows use a conservative kind estimate. This is not
// the old fixed-120px virtualizer: a row's real height wins as soon as it has
// been mounted, so variable Markdown/tool rows do not accumulate drift.
//
// The functions are pure: callers own the height cache and the DOM measuring.

export const DEFAULT_ROW_HEIGHT = 80
export const VIRTUAL_OVERSCAN = 4
export const FLOW_VIRTUAL_OVERSCAN = 8
export const VIRTUAL_THRESHOLD = 30
export const MIN_ROW_HEIGHT = 16
export const MIN_THUMB_HEIGHT = 20
export const AI_CONTENT_MAX_WIDTH = 800

/**
 * Effective text-wrapping column width inside `.fm-ai-flow`.
 * Matches the centered `max-width: 800px` reading column so opening/closing a
 * docked drawer on wide panes keeps the column width constant (zero reflow).
 */
export function computeReadingColumnWidth(containerWidth, horizontalPad = 20) {
  const raw = Math.round(Number(containerWidth) || 0)
  if (raw <= 0) return 0
  const pad = Math.max(0, Math.round(Number(horizontalPad) || 0))
  const inner = Math.max(0, raw - pad)
  return inner > 0 ? Math.min(AI_CONTENT_MAX_WIDTH, inner) : Math.min(AI_CONTENT_MAX_WIDTH, raw)
}

const KIND_HEIGHT = Object.freeze({
  user: 60,
  assistant: 120,
  tool: 24,
  context: 24,
  process: 48,
  'tool-group': 24,
  'turn-process': 33,
  'turn-tail': 28,
  'turn-trigger': 46,
  notice: 24,
  pending: 60,
  approval: 120,
  question: 140,
  artifact: 60,
  change: 60,
  'phase-header': 40,
  'phase-footer': 16,
  'phase-seam': 36,
  'phase-collapsed': 160,
  'phase-confirm': 112,
})

/** Estimate before a row has ever been mounted. Always positive and text-aware for long replies. */
export function estimateRowHeight(row) {
  const kind = row && row.kind
  const base = KIND_HEIGHT[kind] || DEFAULT_ROW_HEIGHT
  if (!row || typeof row !== 'object') return base
  if (kind !== 'assistant' && kind !== 'user' && kind !== 'pending') return base
  let text = ''
  if (typeof row.text === 'string' && row.text) {
    text = row.text
  } else if (Array.isArray(row.blocks) && row.blocks.length > 0) {
    for (const block of row.blocks) {
      if (!block || typeof block !== 'object') continue
      if ((block.type === 'text' || block.type === 'reasoning') && typeof block.text === 'string' && block.text) {
        text += (text ? '\n' : '') + block.text
      }
    }
  }
  if (!text) return base
  // Any text >= 2500 chars mathematically guarantees wrappedLines >= 58 -> estimated >= 1204 -> clamped to 1200.
  if (text.length >= 2500) return Math.max(base, 1200)
  let lines = 1
  let chars = 0
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) lines += 1
    else chars += 1
  }
  const wrappedLines = Math.max(lines, Math.ceil(chars / 42) + Math.floor((lines - 1) * 0.7))
  const estimated = Math.round(wrappedLines * 20 + 44)
  return Math.max(base, Math.min(1200, estimated))
}

function finiteHeight(value) {
  const number = Number(value)
  return Number.isFinite(number) && number >= MIN_ROW_HEIGHT ? number : 0
}

/**
 * Geometry of the true-source scrollbar thumb, in viewport pixels.
 *
 * The transcript uses one fixed 5px track next to the flow: the thumb height is
 * the visible share of the real `scrollHeight` (never below `MIN_THUMB_HEIGHT`
 * so it stays draggable), and its offset is the scroll progress across the
 * remaining track. `scrollHeight` already includes the virtual spacers, so the
 * thumb reflects the browser's real scroll range instead of a row count.
 *
 * The result is clamped to the track: a content shrink can leave a stale
 * `scrollTop` for one frame, and the thumb must still stay inside the rail.
 *
 * @param {object} input
 * @param {number} [input.scrollTop] flow scroll offset
 * @param {number} [input.scrollHeight] flow scroll height (spacers included)
 * @param {number} [input.viewportHeight] flow client height (defaults to 360)
 * @returns {{height:number, top:number}} Thumb height and track offset in px.
 */
export function scrollbarThumb(input) {
  const source = input && typeof input === 'object' ? input : {}
  const viewport = Math.max(1, Number(source.viewportHeight) || 360)
  const scrollHeight = Number(source.scrollHeight) || 0
  const scrollTop = Math.max(0, Number(source.scrollTop) || 0)
  const contentHeight = Math.max(viewport, scrollHeight)
  const height = Math.max(MIN_THUMB_HEIGHT, Math.min(viewport, (viewport * viewport) / Math.max(1, contentHeight)))
  const travel = Math.max(0, viewport - height)
  const maxScroll = Math.max(1, scrollHeight - viewport)
  return {
    height,
    top: Math.min(travel, (scrollTop / maxScroll) * travel),
  }
}

/**
 * Compute the mounted range and spacer heights for one scroll position.
 *
 * @param {object} input
 * @param {object[]} input.rows derived rows in order
 * @param {number} input.scrollTop current flow scroll offset
 * @param {number} input.viewportHeight flow client height
 * @param {Map<string, number>|object} [input.heights] measured row heights
 * @param {(row: object) => boolean} [input.isRowHidden] returns true for zero-height hidden rows (e.g. folded turn process)
 * @param {number} [input.threshold] rows above this count are windowed
 * @param {number} [input.overscan] extra rows on each side
 * @param {boolean} [input.forceFull] temporarily mount all rows (paging)
 * @returns {{virtualized:boolean,mounted:{start:number,end:number},spacer:{top:number,bottom:number},totalHeight:number}}
 */
export function computeRowWindow(input) {
  const rows = Array.isArray(input && input.rows) ? input.rows : []
  const count = rows.length
  const viewport = Math.max(1, Number(input && input.viewportHeight) || 360)
  const scrollTop = Math.max(0, Number(input && input.scrollTop) || 0)
  const threshold =
    Number.isInteger(input && input.threshold) && input.threshold >= 0 ? input.threshold : VIRTUAL_THRESHOLD
  const overscan = Number.isInteger(input && input.overscan) && input.overscan >= 0 ? input.overscan : VIRTUAL_OVERSCAN
  const forceFull = Boolean(input && input.forceFull)
  const heights = input && input.heights
  const isRowHidden = typeof (input && input.isRowHidden) === 'function' ? input.isRowHidden : null
  const estimateHeight =
    typeof (input && input.estimateHeight) === 'function' ? input.estimateHeight : estimateRowHeight

  const prefix = new Array(count + 1)
  const hiddenFlags = isRowHidden ? new Array(count) : null
  prefix[0] = 0
  for (let index = 0; index < count; index += 1) {
    const row = rows[index]
    const hidden = Boolean(isRowHidden && isRowHidden(row))
    if (hiddenFlags) hiddenFlags[index] = hidden
    if (hidden) {
      prefix[index + 1] = prefix[index]
      continue
    }
    const key = row && row.key
    const measured =
      heights && typeof heights.get === 'function' && key
        ? finiteHeight(heights.get(key))
        : finiteHeight(heights && key ? heights[key] : 0)
    prefix[index + 1] = prefix[index] + (measured || estimateHeight(row))
  }
  const totalHeight = prefix[count]
  if (forceFull || count <= threshold) {
    return {
      virtualized: false,
      mounted: { start: 0, end: count },
      spacer: { top: 0, bottom: 0 },
      totalHeight,
    }
  }

  // Clamp scrollTop to the current total height so widening the panel (which
  // shrinks tall wrapped rows) never leaves the viewport past totalHeight over
  // an empty top spacer.
  const effectiveTop = Math.min(scrollTop, Math.max(0, totalHeight - viewport))

  // First row that ends after the viewport top.
  let low = 0
  let high = count
  while (low < high) {
    const middle = (low + high) >> 1
    if (prefix[middle + 1] <= effectiveTop) low = middle + 1
    else high = middle
  }
  let start = low
  let before = 0
  while (start > 0 && before < overscan) {
    start -= 1
    if (!hiddenFlags || !hiddenFlags[start]) before += 1
  }
  let end = low
  while (end < count && prefix[end] < effectiveTop + viewport) end += 1
  let after = 0
  while (end < count && after < overscan) {
    if (!hiddenFlags || !hiddenFlags[end]) after += 1
    end += 1
  }
  const pinRowKey = typeof (input && input.pinRowKey) === 'string' ? input.pinRowKey : ''
  if (pinRowKey) {
    for (let i = 0; i < count; i += 1) {
      if (rows[i] && rows[i].key === pinRowKey) {
        let pinStart = i
        let beforePin = 0
        while (pinStart > 0 && beforePin < overscan) {
          pinStart -= 1
          if (!hiddenFlags || !hiddenFlags[pinStart]) beforePin += 1
        }
        let pinEnd = i + 1
        let afterPin = 0
        while (pinEnd < count && afterPin < overscan) {
          if (!hiddenFlags || !hiddenFlags[pinEnd]) afterPin += 1
          pinEnd += 1
        }
        // Never stretch a single contiguous range across hundreds of intervening rows
        // when `pinRowKey` is far from `scrollTop` (e.g., `await-row` or stale scrollTop
        // during a long cross-chapter jump); center the mounted window around the pin instead.
        const maxBridge = Math.max(16, overscan * 2)
        const farBefore = pinEnd + maxBridge < start
        const farAfter = pinStart > end + maxBridge
        if (farBefore || farAfter) {
          start = pinStart
          let fillEnd = i
          const targetBottom = prefix[i] + viewport
          while (fillEnd < count && prefix[fillEnd] < targetBottom) fillEnd += 1
          let fillAfter = 0
          while (fillEnd < count && fillAfter < overscan) {
            if (!hiddenFlags || !hiddenFlags[fillEnd]) fillAfter += 1
            fillEnd += 1
          }
          end = Math.max(pinEnd, fillEnd)
        } else {
          if (pinStart < start) start = pinStart
          if (pinEnd > end) end = pinEnd
        }
        break
      }
    }
  }
  return {
    virtualized: true,
    mounted: { start, end },
    spacer: {
      top: prefix[start],
      bottom: prefix[count] - prefix[end],
    },
    totalHeight,
  }
}

/**
 * Compute the vertical offset and height of a specific row key in the virtual
 * transcript, skipping hidden rows exactly like `computeRowWindow`.
 */
export function rowOffsetByKey(input) {
  const rows = Array.isArray(input && input.rows) ? input.rows : []
  const targetKey = String((input && input.rowKey) || '')
  if (!targetKey || rows.length === 0) return null
  const heights = input && input.heights
  const isRowHidden = typeof (input && input.isRowHidden) === 'function' ? input.isRowHidden : null
  const estimateHeight =
    typeof (input && input.estimateHeight) === 'function' ? input.estimateHeight : estimateRowHeight

  let top = 0
  let matchIndex = -1
  let matchTop = 0
  let matchHeight = 0

  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]
    const hidden = Boolean(isRowHidden && isRowHidden(row))
    const key = row && row.key ? String(row.key) : ''
    let height = 0
    if (!hidden) {
      const measured =
        heights && typeof heights.get === 'function' && key
          ? finiteHeight(heights.get(key))
          : finiteHeight(heights && key ? heights[key] : 0)
      height = measured || estimateHeight(row)
    }
    if (key === targetKey) {
      matchIndex = index
      matchTop = top
      matchHeight = height
    }
    top += height
  }

  if (matchIndex < 0) return null
  return {
    index: matchIndex,
    top: matchTop,
    height: matchHeight,
    totalHeight: top,
  }
}

/**
 * Plan a zero-jank, zero-blank-spacer smooth scroll across a virtualized list:
 * - Short travel (<= 1.5 viewports): direct smooth glide over already-nearby rows.
 * - Long travel (> 1.5 viewports): directional pre-warm teleport to ~0.72 viewport
 *   away from the destination, followed by a crisp ~300ms ease-out glide strictly
 *   over real mounted DOM rows.
 */
export function planSmoothScroll(input) {
  const opts = input && typeof input === 'object' ? input : {}
  const currentTop = Math.max(0, Number(opts.currentTop) || 0)
  const maxScrollTop = Math.max(0, Number(opts.maxScrollTop) || 0)
  const rawTarget = Math.max(0, Number(opts.targetTop) || 0)
  const destTop = maxScrollTop > 0 ? Math.min(maxScrollTop, Math.round(rawTarget)) : Math.round(rawTarget)
  const viewportHeight = Math.max(120, Number(opts.viewportHeight) || 360)
  const reducedMotion = opts.reducedMotion === true
  const dist = Math.abs(destTop - currentTop)
  if (reducedMotion || dist <= 2) {
    return { mode: 'instant', prejumpTop: destTop, destTop, direction: 0, glidePx: 0, durationMs: 0 }
  }
  const direction = destTop > currentTop ? 1 : -1
  const directLimit = Math.max(480, Math.round(viewportHeight * 1.5))
  if (dist <= directLimit) {
    const durationMs = Math.max(180, Math.min(320, Math.round(170 + dist * 0.18)))
    return { mode: 'direct', prejumpTop: null, destTop, direction, glidePx: dist, durationMs }
  }
  const glidePx = Math.min(Math.round(viewportHeight * 0.72), Math.max(220, Math.round(dist * 0.35)))
  const rawPrejump = Math.round(destTop - direction * glidePx)
  const prejumpTop = maxScrollTop > 0 ? Math.max(0, Math.min(maxScrollTop, rawPrejump)) : Math.max(0, rawPrejump)
  return { mode: 'glide', prejumpTop, destTop, direction, glidePx, durationMs: 300 }
}

/**
 * Compute sticky-bar-safe destination `scrollTop` for a mounted target row.
 * Short turns center within the unobstructed region below any sticky chapter bar;
 * tall turns align their top edge cleanly below `safeTop`.
 */
export function computeAlignedScrollTop(input) {
  const opts = input && typeof input === 'object' ? input : {}
  const currentTop = Math.max(0, Number(opts.currentTop) || 0)
  const flowTop = Number(opts.flowTop) || 0
  const flowHeight = Math.max(120, Number(opts.flowHeight) || 360)
  const targetTop = Number(opts.targetTop) || 0
  const targetHeight = Math.max(0, Number(opts.targetHeight) || 0)
  const align = opts.align === 'start' ? 'start' : 'center'
  const safeTop = Math.max(12, Number(opts.safeTop) || 12)
  const maxScrollTop = Math.max(0, Number(opts.maxScrollTop) || 0)
  const relTop = targetTop - flowTop
  let idealRelTop = safeTop
  if (align !== 'start') {
    const usableH = Math.max(40, flowHeight - safeTop - 12)
    idealRelTop = targetHeight <= usableH ? safeTop + (usableH - targetHeight) / 2 : safeTop
  }
  const raw = Math.round(currentTop + relTop - idealRelTop)
  return Math.max(0, Math.min(maxScrollTop, raw))
}

/**
 * Run an interruptible rAF ease-out-quart scroll glide on `flow` over already-mounted rows.
 * Returns a cancellation function that stops the animation without snapping.
 */
export function startSmoothFlowGlide({ flow, startTop, destTop, durationMs, resolveFinalTop, onDone }) {
  const duration = Math.max(160, Math.min(360, Number(durationMs) || 300))
  const events = ['wheel', 'touchstart', 'pointerdown', 'keydown']
  let rafId = 0
  let startedAt = 0
  let stopped = false
  const finish = (interrupted) => {
    if (stopped) return
    stopped = true
    if (rafId && typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
      window.cancelAnimationFrame(rafId)
      rafId = 0
    }
    if (typeof flow.removeEventListener === 'function') {
      for (const ev of events) flow.removeEventListener(ev, abort)
    }
    let finalTop = destTop
    if (!interrupted) {
      if (typeof resolveFinalTop === 'function') finalTop = resolveFinalTop()
      flow.scrollTop = finalTop
    }
    if (typeof onDone === 'function') onDone(interrupted, finalTop)
  }
  const abort = () => finish(true)
  if (typeof flow.addEventListener === 'function') {
    for (const ev of events) flow.addEventListener(ev, abort, { passive: true })
  }
  const step = (ts) => {
    if (stopped) return
    const now = typeof ts === 'number' && ts > 0 ? ts : Date.now()
    if (!startedAt) startedAt = now
    const t = Math.min(1, (now - startedAt) / duration)
    flow.scrollTop = Math.round(startTop + (destTop - startTop) * (1 - Math.pow(1 - t, 4)))
    if (t < 1) rafId = window.requestAnimationFrame(step)
    else finish(false)
  }
  rafId = window.requestAnimationFrame(step)
  return abort
}

// Scheme B Collapse Anchor-Lock, Directional Retracting Veil, and Dynamic Tail Cushion.
//
// Solves motion dizziness & visual anchor loss when collapsing long OR short
// phase chapters, AI replies, and long user messages in the AI waterfall view:
//   1. Pre-paint synchronous anchor-lock (0px flyby, zero smooth-scroll scan).
//   2. Dynamic temporary tail cushion (0px idle dead space; exact deficit injected
//      synchronously only when near bottom, silently reclaimed on upward scroll).
//   3. Directional Retracting Content Veil (up / down / converge, zero backdrop-filter).
//   4. Reduced-motion compliant: skips veil & FLIP while keeping 0px anchor-lock.

export const COLLAPSE_EASE = 'cubic-bezier(.32,.72,0,1)'

export function isReducedMotionActive() {
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    try {
      if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return true
    } catch {
      /* ignore matchMedia stub */
    }
  }
  if (typeof document !== 'undefined' && typeof document.querySelector === 'function') {
    if (document.querySelector('.fm-root[data-fm-reduced-motion="1"]')) return true
  }
  return false
}

function clamp(value, min, max) {
  if (max < min) return min
  return Math.max(min, Math.min(max, value))
}

/**
 * Pure geometry planner for pre-paint collapse anchor positioning.
 *
 * @param {object} input
 * @param {number} [input.flowHeight]
 * @param {number} [input.cardHeight]
 * @param {'sticky-top'|'header-exact'|'message-click'|'safe-top'} [input.anchorMode]
 * @param {number|null} [input.hdrRelTop]
 * @param {number|null} [input.clickRelY]
 * @param {number|null} [input.origTop]
 * @param {number|null} [input.origBottom]
 * @param {number} [input.stickySafeTop]
 * @returns {{desiredRelTop:number, veilDirection:'up'|'down'|'converge', anchorOrigin:'top'|'center'|'bottom'}}
 */
export function computeCollapseAnchorLayout(input = {}) {
  const flowH = Math.max(120, Number(input.flowHeight) || 600)
  const cardH = Math.max(24, Number(input.cardHeight) || 120)
  const mode = input.anchorMode || 'safe-top'
  const stickySafeTop = Math.max(12, Number(input.stickySafeTop) || 12)

  if (mode === 'sticky-top') {
    return {
      desiredRelTop: 6,
      veilDirection: 'up',
      anchorOrigin: 'top',
    }
  }

  if (mode === 'header-exact') {
    const minTop = 6
    const maxTop = Math.max(minTop, flowH - cardH - 16)
    const raw = typeof input.hdrRelTop === 'number' && Number.isFinite(input.hdrRelTop) ? input.hdrRelTop : minTop
    return {
      desiredRelTop: clamp(raw, minTop, maxTop),
      veilDirection: 'up',
      anchorOrigin: 'top',
    }
  }

  const minTop = stickySafeTop
  const maxTop = Math.max(minTop, flowH - cardH - 16)

  if (mode !== 'message-click' || typeof input.clickRelY !== 'number' || !Number.isFinite(input.clickRelY)) {
    return {
      desiredRelTop: Math.min(maxTop, minTop),
      veilDirection: 'up',
      anchorOrigin: 'top',
    }
  }

  const clickRelY = input.clickRelY
  const hasOrig =
    typeof input.origTop === 'number' &&
    Number.isFinite(input.origTop) &&
    typeof input.origBottom === 'number' &&
    Number.isFinite(input.origBottom) &&
    input.origBottom > input.origTop
  const origTop = hasOrig ? input.origTop : null
  const origBottom = hasOrig ? input.origBottom : null
  const origTopVisible = hasOrig && origTop >= minTop - 8
  const origBotVisible = hasOrig && origBottom <= flowH + 24

  // 1) Click near visible top edge of the message -> lock top edge, zip veil up.
  if (origTopVisible && clickRelY - origTop <= Math.max(72, cardH * 0.7)) {
    return {
      desiredRelTop: clamp(origTop, minTop, maxTop),
      veilDirection: 'up',
      anchorOrigin: 'top',
    }
  }

  // 2) Click near visible bottom edge of the message -> lock bottom edge, zip veil down.
  if (origBotVisible && origBottom - clickRelY <= Math.max(96, cardH * 0.85)) {
    const rawTop = origBottom - cardH
    return {
      desiredRelTop: clamp(rawTop, minTop, maxTop),
      veilDirection: 'down',
      anchorOrigin: 'bottom',
    }
  }

  // 3) Mid-message click (long OR short): center card on pointer; if fully visible, keep inside original footprint.
  let rawTop = clickRelY - cardH * 0.5
  let desiredRelTop
  if (origTopVisible && origBotVisible) {
    const footMin = Math.max(minTop, origTop)
    const footMax = Math.min(maxTop, Math.max(origTop, origBottom - cardH))
    desiredRelTop = clamp(rawTop, footMin, footMax)
  } else {
    desiredRelTop = clamp(rawTop, minTop, maxTop)
  }

  let veilDirection = 'converge'
  let anchorOrigin = 'center'
  if (hasOrig && Math.abs(desiredRelTop - origTop) <= 6) {
    veilDirection = 'up'
    anchorOrigin = 'top'
  } else if (hasOrig && Math.abs(desiredRelTop + cardH - origBottom) <= 6) {
    veilDirection = 'down'
    anchorOrigin = 'bottom'
  }
  return {
    desiredRelTop,
    veilDirection,
    anchorOrigin,
  }
}

/**
 * Pure geometry planner for pre-paint expand anchor positioning.
 *
 * Keeps the expanded message / chapter header rock-steady where the user clicked
 * when already inside the comfortable upper reading zone, or aligns its top edge
 * cleanly below `stickySafeTop` with zero main-thread scroll glide.
 *
 * @param {object} input
 * @param {number} [input.flowHeight]
 * @param {number} [input.stickySafeTop]
 * @param {number|null} [input.origTop]
 * @param {'message'|'phase'} [input.kind]
 * @returns {{desiredRelTop:number}}
 */
export function computeExpandAnchorLayout(input = {}) {
  const flowH = Math.max(120, Number(input.flowHeight) || 600)
  const kind = input.kind === 'phase' ? 'phase' : 'message'
  const minTop =
    kind === 'phase' ? Math.max(6, Number(input.stickySafeTop) || 12) : Math.max(12, Number(input.stickySafeTop) || 12)
  const hasOrig = typeof input.origTop === 'number' && Number.isFinite(input.origTop)
  if (!hasOrig) return { desiredRelTop: minTop }
  const upperBand = kind === 'phase' ? Math.min(minTop + 180, flowH * 0.34) : Math.min(minTop + 150, flowH * 0.32)
  if (input.origTop >= minTop - 2 && input.origTop <= upperBand) {
    return { desiredRelTop: Math.max(minTop, Math.round(input.origTop)) }
  }
  return { desiredRelTop: minTop }
}

/**
 * Pure dynamic tail cushion calculator.
 *
 * Injects temporary bottom padding ONLY when the desired pre-paint anchor-lock
 * scrollTop exceeds natural scroll range (preventing the target card from being
 * shoved down / forced to bottom when collapsing the last chapter or message).
 *
 * @param {object} input
 * @param {number} [input.currentScrollTop]
 * @param {number} [input.neededDelta]
 * @param {number} [input.scrollHeight] total scrollHeight including currentCushionPx
 * @param {number} [input.clientHeight]
 * @param {number} [input.currentCushionPx]
 * @returns {{lockedScrollTop:number, nextCushionPx:number}}
 */
export function computeTailCushionPlan(input = {}) {
  const ch = Math.max(0, Number(input.clientHeight) || 0)
  const curCushion = Math.max(0, Number(input.currentCushionPx) || 0)
  const sh = Math.max(0, Number(input.scrollHeight) || 0)
  const naturalScrollHeight = Math.max(0, sh - curCushion)
  const naturalMaxScroll = Math.max(0, naturalScrollHeight - ch)
  const desiredScrollTop = Math.max(
    0,
    Math.round((Number(input.currentScrollTop) || 0) + (Number(input.neededDelta) || 0)),
  )

  if (desiredScrollTop > naturalMaxScroll && ch > 0) {
    const rawDeficit = Math.ceil(desiredScrollTop + ch - naturalScrollHeight)
    const nextCushionPx = Math.max(0, Math.min(Math.ceil(ch), rawDeficit))
    const maxWithCushion = Math.max(0, naturalScrollHeight + nextCushionPx - ch)
    return {
      lockedScrollTop: Math.max(0, Math.min(maxWithCushion, desiredScrollTop)),
      nextCushionPx,
    }
  }

  return {
    lockedScrollTop: Math.max(0, Math.min(naturalMaxScroll, desiredScrollTop)),
    nextCushionPx: 0,
  }
}

/**
 * Pure upward-scroll cushion reclaimer.
 *
 * Silently shrinks temporary tail cushion as the user scrolls up so zero viewport
 * pixels shift and dead bottom whitespace never lingers.
 */
export function reclaimTailCushionOnScroll(input = {}) {
  const curCushion = Math.max(0, Number(input.currentCushionPx) || 0)
  if (curCushion <= 0) return 0
  const scrollTop = Math.max(0, Number(input.scrollTop) || 0)
  if (scrollTop <= 0) return 0
  const ch = Math.max(0, Number(input.clientHeight) || 0)
  const sh = Math.max(0, Number(input.scrollHeight) || 0)
  const naturalScrollHeight = Math.max(0, sh - curCushion)
  const needed = Math.max(0, Math.ceil(scrollTop + ch - naturalScrollHeight))
  return Math.min(curCushion, needed)
}

function sanitizeClonedNode(node) {
  if (!node || node.nodeType !== 1) return node
  if (typeof node.removeAttribute === 'function') {
    node.removeAttribute('id')
    node.removeAttribute('tabindex')
  }
  if (typeof node.querySelectorAll === 'function') {
    node.querySelectorAll('[id]').forEach((el) => el.removeAttribute('id'))
    node.querySelectorAll('video, audio, iframe, script').forEach((el) => {
      if (el.parentNode) el.parentNode.removeChild(el)
    })
  }
  return node
}

function collectVisiblePartsFromItem(el, fr, parts, maxParts) {
  if (!el || parts.length >= maxParts || typeof el.getBoundingClientRect !== 'function') return
  const r = el.getBoundingClientRect()
  if (r.height <= 0 || r.bottom <= fr.top + 2 || r.top >= fr.bottom - 2) return
  // For very tall assistant markdown blocks, clone only the visible block children
  // so 50KB replies never stall the collapse frame.
  const mdBlock =
    r.height > fr.height * 1.15 && typeof el.querySelector === 'function' ? el.querySelector('.fm-ai-md') : null
  if (mdBlock && mdBlock.children && mdBlock.children.length > 1) {
    let added = 0
    for (let i = 0; i < mdBlock.children.length && parts.length < maxParts; i += 1) {
      const child = mdBlock.children[i]
      if (!child || typeof child.getBoundingClientRect !== 'function') continue
      const cr = child.getBoundingClientRect()
      if (cr.height <= 0 || cr.bottom <= fr.top + 2 || cr.top >= fr.bottom - 2) continue
      if (typeof child.cloneNode === 'function') {
        parts.push({ node: sanitizeClonedNode(child.cloneNode(true)), rectTop: cr.top })
        added += 1
      }
    }
    if (added > 0) return
  }
  if (typeof el.cloneNode === 'function') {
    parts.push({ node: sanitizeClonedNode(el.cloneNode(true)), rectTop: r.top })
  }
}

/**
 * Capture the currently visible DOM slice of a collapsing phase or message
 * BEFORE React commits the collapsed state.
 */
export function captureRetractVeilSlice(flowEl, opts = {}) {
  if (!flowEl || typeof flowEl.getBoundingClientRect !== 'function' || typeof flowEl.querySelectorAll !== 'function') {
    return null
  }
  const shell = flowEl.parentElement
  if (!shell || typeof shell.getBoundingClientRect !== 'function') return null
  const fr = flowEl.getBoundingClientRect()
  const sr = shell.getBoundingClientRect()
  const phaseId = opts.phaseId ? String(opts.phaseId) : ''
  const rowKeys = Array.isArray(opts.rowKeys) ? opts.rowKeys.filter(Boolean) : opts.rowKey ? [String(opts.rowKey)] : []

  const candidates = []
  if (phaseId) {
    const escaped = phaseId.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
    flowEl.querySelectorAll(`.fm-ai-vitem[data-phase-owner="${escaped}"][data-phase-frame="body"]`).forEach((el) => {
      if (!el.hidden) candidates.push(el)
    })
  } else if (rowKeys.length > 0) {
    const keySet = new Set(rowKeys)
    flowEl.querySelectorAll('.fm-ai-vitem[data-row-key]').forEach((el) => {
      if (el.hidden) return
      const k = el.getAttribute('data-row-key')
      if (k && keySet.has(k)) candidates.push(el)
    })
  }
  if (candidates.length === 0) return null

  const parts = []
  let minLeft = Infinity
  let maxRight = -Infinity
  let minTop = Infinity
  let maxBot = -Infinity
  for (let i = 0; i < candidates.length; i += 1) {
    const el = candidates[i]
    if (typeof el.getBoundingClientRect !== 'function') continue
    const r = el.getBoundingClientRect()
    if (r.height <= 0 || r.bottom <= fr.top + 2 || r.top >= fr.bottom - 2) continue
    minLeft = Math.min(minLeft, r.left)
    maxRight = Math.max(maxRight, r.right)
    minTop = Math.min(minTop, Math.max(fr.top, r.top))
    maxBot = Math.max(maxBot, Math.min(fr.bottom, r.bottom))
    collectVisiblePartsFromItem(el, fr, parts, 6)
  }
  if (parts.length === 0 || !Number.isFinite(minLeft)) return null
  return {
    left: Math.max(6, Math.round(minLeft - sr.left)),
    width: Math.max(120, Math.round(maxRight - minLeft)),
    top: Math.max(0, Math.round(minTop - sr.top)),
    height: Math.max(56, Math.round(maxBot - minTop)),
    shellTop: sr.top,
    parts,
  }
}

/**
 * Play the directional 240ms Retracting Content Veil inside `.fm-phase-veil-layer`.
 * Pure compositor animation (clip-path + transform + opacity); zero backdrop-filter.
 */
export function playRetractVeil(veilLayerEl, opts = {}) {
  if (
    !veilLayerEl ||
    typeof document === 'undefined' ||
    !opts.slice ||
    !opts.slice.parts ||
    opts.slice.parts.length === 0
  ) {
    return
  }
  const slice = opts.slice
  const targetTop = Number(opts.targetTop) || 0
  const targetBottom = Number(opts.targetBottom) || targetTop + 80
  const direction = opts.direction || 'up'
  const phaseType = opts.phaseType ? String(opts.phaseType) : ''
  const isAlt = opts.isAlt === true

  while (veilLayerEl.firstChild) veilLayerEl.removeChild(veilLayerEl.firstChild)

  const div = document.createElement('div')
  div.className =
    'fm-phase-veil-slice' + (phaseType ? ` is-phase fm-ph-type-${phaseType}` + (isAlt ? ' is-bar-right' : '') : '')
  div.style.left = slice.left + 'px'
  div.style.width = slice.width + 'px'

  const shellH = (veilLayerEl.parentElement && veilLayerEl.parentElement.clientHeight) || 600
  let top = targetBottom + 2
  let height = Math.max(64, Math.min(slice.height, shellH - top - 8))
  let keyframes

  if (direction === 'down') {
    height = Math.max(64, Math.min(slice.height, targetTop - 8))
    top = Math.max(6, targetTop - height - 2)
    keyframes = [
      { clipPath: 'inset(0 0 0 0)', transform: 'translateY(0)', opacity: 0.9 },
      { clipPath: 'inset(100% 0 0 0)', transform: 'translateY(14px)', opacity: 0 },
    ]
  } else if (direction === 'converge') {
    top = Math.max(6, targetTop - 68)
    height = Math.min(Math.max(96, shellH - top - 6), Math.max(128, targetBottom - targetTop + 136))
    keyframes = [
      { clipPath: 'inset(0 0 0 0)', transform: 'scaleY(1)', opacity: 0.88 },
      { clipPath: 'inset(48% 0 48% 0)', transform: 'scaleY(.9)', opacity: 0 },
    ]
  } else {
    keyframes = [
      { clipPath: 'inset(0 0 0 0)', transform: 'translateY(0)', opacity: 0.9 },
      { clipPath: 'inset(0 0 100% 0)', transform: 'translateY(-14px)', opacity: 0 },
    ]
  }

  const firstOffset = Math.min(0, slice.parts[0].rectTop - (slice.shellTop + top))
  div.style.top = Math.round(top) + 'px'
  div.style.height = Math.round(height) + 'px'

  const inner = document.createElement('div')
  inner.className = 'fm-phase-veil-inner'
  inner.style.transform = `translateY(${Math.round(firstOffset)}px)`
  for (let i = 0; i < slice.parts.length; i += 1) {
    const partWrap = document.createElement('div')
    partWrap.className = 'fm-phase-veil-part'
    if (slice.parts[i].node) partWrap.appendChild(slice.parts[i].node)
    inner.appendChild(partWrap)
  }
  div.appendChild(inner)
  veilLayerEl.appendChild(div)

  const cleanup = () => {
    if (div.parentNode) div.parentNode.removeChild(div)
  }
  if (typeof div.animate === 'function') {
    const anim = div.animate(keyframes, { duration: 240, easing: COLLAPSE_EASE, fill: 'forwards' })
    anim.onfinish = cleanup
    anim.oncancel = cleanup
  }
  if (typeof setTimeout === 'function') setTimeout(cleanup, 320)
}

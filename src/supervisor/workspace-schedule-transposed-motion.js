/**
 * Pure-GPU compositor expand/collapse FLIP + Retracting Content Veil engine for
 * Workspace Schedule Transposed View (`src/supervisor/workspace-schedule-transposed-motion.js`).
 *
 * Layer 2 (`supervisor`), zero module-level mutable state:
 * - Collapsed Days and Multi-message Blocks unmount child DOM cleanly;
 * - Strict two-pass Read-Then-Write WAAPI FLIP animates sibling shifts (<= 48 rows);
 * - Scheme B Retracting Content Veil zips collapsed rows smoothly via GPU clip-path + transform;
 * - Full `prefers-reduced-motion` support.
 */

export const TP_MOTION_EASE = 'cubic-bezier(0.32, 0.72, 0, 1)'
export const TP_SHIFT_DURATION_MS = 230
export const TP_REVEAL_DURATION_MS = 200
export const TP_VEIL_DURATION_MS = 220
export const TP_ARRIVAL_DURATION_MS = 200
export const TP_STICKY_HEAD_HEIGHT_PX = 34
export const TP_FLIP_MAX_ITEMS = 48
export const TP_VEIL_MAX_ROWS = 12
export const TP_VIEWPORT_MARGIN_PX = 80

export function isReducedMotionActive() {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches
  } catch {
    return false
  }
}

export function computeMaxGlide(viewportHeight) {
  const safeH = Number.isFinite(viewportHeight) && viewportHeight > 0 ? viewportHeight : 600
  return Math.min(Math.max(Math.round(safeH * 0.55), 180), 320)
}

export function clampFlipDelta(rawDy, maxGlide) {
  if (!Number.isFinite(rawDy) || Math.abs(rawDy) < 1) return 0
  const cap = Number.isFinite(maxGlide) && maxGlide > 0 ? maxGlide : 240
  return Math.max(-cap, Math.min(cap, rawDy))
}

export function computeVeilGeometry(opts) {
  const stickyH = Math.max(0, opts.stickyHeadH)
  const layerH = Math.max(0, opts.shellHeight - stickyH)
  if (layerH < 12) return null
  const top = Math.max(0, Math.round(opts.anchorBottomRelShell - stickyH))
  const availH = layerH - top
  if (availH < 12) return null
  const rawLimit =
    typeof opts.gapHeight === 'number' && Number.isFinite(opts.gapHeight) && opts.gapHeight > 0
      ? Math.min(opts.sliceHeight, opts.gapHeight)
      : opts.sliceHeight
  const height = Math.round(Math.min(rawLimit, opts.maxGlide, availH))
  if (height < 12) return null
  return { top, height }
}

export function computePrePaintScrollTop(opts) {
  const safeTop = Math.max(0, opts.stickyHeadH) + 6
  const safeBottom = Math.max(safeTop + 24, opts.viewportHeight - 10)
  const targetBot = opts.targetRelTop + Math.max(24, opts.targetHeight)
  let delta = 0
  if (opts.targetRelTop < safeTop) {
    delta = opts.targetRelTop - safeTop
  } else if (targetBot > safeBottom) {
    delta = Math.min(opts.targetRelTop - safeTop, targetBot - safeBottom)
  } else {
    return null
  }
  const maxS = Math.max(0, opts.maxScrollTop)
  const next = Math.max(0, Math.min(maxS, Math.round(opts.currentScrollTop + delta)))
  return Math.abs(next - opts.currentScrollTop) >= 1 ? next : null
}

export function escapeAttrValue(value) {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(value)
  return String(value || '').replace(/["\\]/g, '\\$&')
}

function sanitizeClonedRow(clone) {
  if (clone.hasAttribute('id')) clone.removeAttribute('id')
  clone.removeAttribute('data-fm-sched-tp-flip')
  clone.removeAttribute('data-fm-sched-tp-blk-row')
  clone.removeAttribute('data-fm-sched-tp-msg-bid')
  clone.removeAttribute('data-fm-sched-tp-msg-idx')
  clone.querySelectorAll('[id]').forEach((el) => el.removeAttribute('id'))
  return clone
}

export function cancelTrackedAnimations(anims) {
  if (!Array.isArray(anims)) return
  while (anims.length > 0) {
    const anim = anims.pop()
    if (!anim) continue
    anim.onfinish = null
    anim.oncancel = null
    try {
      anim.cancel()
    } catch {
      /* already finished */
    }
  }
}

export function clearRetractVeil(veilLayer, cleanupRef) {
  if (cleanupRef && cleanupRef.current) {
    const fn = cleanupRef.current
    cleanupRef.current = null
    fn()
  }
  if (veilLayer) {
    while (veilLayer.firstChild) veilLayer.removeChild(veilLayer.firstChild)
  }
}

function trackAnimation(anims, anim) {
  if (!anim) return
  anims.push(anim)
  const drop = () => {
    const idx = anims.indexOf(anim)
    if (idx >= 0) anims.splice(idx, 1)
  }
  anim.onfinish = drop
  anim.oncancel = drop
}

function captureVeilSlice(scroller, shellRect, scrollerRect, target) {
  const selector =
    target.kind === 'day'
      ? `[data-fm-sched-tp-day="${escapeAttrValue(target.id)}"] .fm-sched-tp-row`
      : `[data-fm-sched-tp-blk="${escapeAttrValue(target.id)}"] .fm-sched-tp-row.is-msg`
  const candidates = scroller.querySelectorAll(selector)
  if (candidates.length === 0) return null

  const clipTop = scrollerRect.top + TP_STICKY_HEAD_HEIGHT_PX
  const clipBot = scrollerRect.bottom
  const nodes = []
  let minTop = Infinity
  let maxBot = -Infinity
  let firstRowTop = Infinity

  for (let i = 0; i < candidates.length && nodes.length < TP_VEIL_MAX_ROWS; i += 1) {
    const row = candidates[i]
    const r = row.getBoundingClientRect()
    if (r.height <= 0 || r.bottom <= clipTop + 1 || r.top >= clipBot - 1) continue
    if (nodes.length === 0) firstRowTop = r.top
    minTop = Math.min(minTop, Math.max(clipTop, r.top))
    maxBot = Math.max(maxBot, Math.min(clipBot, r.bottom))
    nodes.push(sanitizeClonedRow(row.cloneNode(true)))
  }
  if (nodes.length === 0 || !Number.isFinite(minTop) || !Number.isFinite(firstRowTop)) return null
  const height = Math.round(maxBot - minTop)
  if (height < 12) return null

  return {
    width: scroller.clientWidth || Math.round(scrollerRect.width),
    height,
    firstRowTopRelShell: Math.round(firstRowTop - shellRect.top),
    nodes,
  }
}

export function captureTransposedSnapshot(scroller, shell, opts, activeAnims, veilLayer, veilCleanupRef) {
  cancelTrackedAnimations(activeAnims)
  clearRetractVeil(veilLayer, veilCleanupRef)
  if (isReducedMotionActive() || !scroller || typeof scroller.getBoundingClientRect !== 'function') {
    return null
  }
  const sr = scroller.getBoundingClientRect()
  const shellRect = shell && typeof shell.getBoundingClientRect === 'function' ? shell.getBoundingClientRect() : sr
  const viewH = sr.height || scroller.clientHeight || 600
  const before = new Map()

  const rows = scroller.querySelectorAll('[data-fm-sched-tp-flip]')
  for (let i = 0; i < rows.length; i += 1) {
    const el = rows[i]
    const key = el.getAttribute('data-fm-sched-tp-flip')
    if (!key) continue
    const r = el.getBoundingClientRect()
    if (r.height <= 0) continue
    const relTop = r.top - sr.top
    if (relTop > viewH * 2) break
    if (r.bottom - sr.top < -viewH) continue
    before.set(key, relTop)
  }

  const anchorKey = (opts && opts.anchorKey) || ''
  const anchorOrigTop = anchorKey && before.has(anchorKey) ? (before.get(anchorKey) ?? null) : null
  const veilSlice =
    opts && opts.mode === 'collapse' && opts.veilTarget
      ? captureVeilSlice(scroller, shellRect, sr, opts.veilTarget)
      : null

  return {
    mode: opts.mode,
    anchorKey,
    anchorOrigTop,
    beforeScrollTop: scroller.scrollTop || 0,
    before,
    veilSlice,
  }
}

export function playTransposedMotion(scroller, shell, veilLayer, snapshot, activeAnims, veilCleanupRef) {
  if (!scroller || !snapshot || isReducedMotionActive()) return
  if (typeof scroller.getBoundingClientRect !== 'function') return

  cancelTrackedAnimations(activeAnims)

  // Pass 1 (READ-ONLY)
  const sr = scroller.getBoundingClientRect()
  const shellRect = shell && typeof shell.getBoundingClientRect === 'function' ? shell.getBoundingClientRect() : sr
  const viewH = sr.height || scroller.clientHeight || 600
  const shellH = shellRect.height || (shell && shell.clientHeight) || viewH
  const maxGlide = computeMaxGlide(viewH)

  let anchorAfterTop = null
  let anchorAfterBottomRelShell = null
  if (snapshot.anchorKey) {
    const anchorEl = scroller.querySelector(`[data-fm-sched-tp-flip="${escapeAttrValue(snapshot.anchorKey)}"]`)
    if (anchorEl) {
      const ar = anchorEl.getBoundingClientRect()
      if (ar.height > 0) {
        anchorAfterTop = ar.top - sr.top
        anchorAfterBottomRelShell = ar.bottom - shellRect.top
      }
    }
  }
  const anchorMovedDown =
    snapshot.anchorOrigTop !== null && anchorAfterTop !== null && anchorAfterTop - snapshot.anchorOrigTop > 2
  const scrollDropped = (scroller.scrollTop || 0) < snapshot.beforeScrollTop - 2

  const plans = []
  let firstBelowGap
  let seenTracked = false
  const rows = scroller.querySelectorAll('[data-fm-sched-tp-flip]')
  for (let i = 0; i < rows.length; i += 1) {
    const el = rows[i]
    const key = el.getAttribute('data-fm-sched-tp-flip')
    if (!key) continue
    const prevTop = snapshot.before.get(key)
    if (prevTop !== undefined) seenTracked = true
    if (typeof el.animate !== 'function') continue
    const r = el.getBoundingClientRect()
    if (r.height <= 0) continue
    const nextTop = r.top - sr.top
    const nextBot = r.bottom - sr.top
    if (nextTop > viewH + TP_VIEWPORT_MARGIN_PX) break
    if (nextBot < -TP_VIEWPORT_MARGIN_PX) continue
    if (plans.length >= TP_FLIP_MAX_ITEMS) break

    if (prevTop !== undefined) {
      const rawDy = prevTop - nextTop
      const dy = clampFlipDelta(rawDy, maxGlide)
      if (dy !== 0) {
        plans.push({ el, kind: 'shift', dy })
        if (
          firstBelowGap === undefined &&
          rawDy > 4 &&
          anchorAfterBottomRelShell !== null &&
          r.top - shellRect.top >= anchorAfterBottomRelShell - 2
        ) {
          firstBelowGap = rawDy
        }
      }
    } else if (snapshot.mode === 'expand' || snapshot.mode === 'expand-all') {
      plans.push({ el, kind: 'reveal', dy: 0 })
    } else if (snapshot.mode === 'collapse' || snapshot.mode === 'collapse-all') {
      const dy = (anchorMovedDown || scrollDropped) && !seenTracked ? -maxGlide : maxGlide
      plans.push({ el, kind: 'shift', dy })
    }
  }

  // Pass 2 (WRITE-ONLY)
  for (let i = 0; i < plans.length; i += 1) {
    const p = plans[i]
    if (p.kind === 'shift') {
      const anim = p.el.animate(
        [{ transform: `translate3d(0, ${p.dy.toFixed(1)}px, 0)` }, { transform: 'translate3d(0, 0, 0)' }],
        { duration: TP_SHIFT_DURATION_MS, easing: TP_MOTION_EASE },
      )
      trackAnimation(activeAnims, anim)
    } else {
      const anim = p.el.animate(
        [
          { opacity: 0, transform: 'translate3d(0, -10px, 0)' },
          { opacity: 1, transform: 'translate3d(0, 0, 0)' },
        ],
        { duration: TP_REVEAL_DURATION_MS, easing: TP_MOTION_EASE },
      )
      trackAnimation(activeAnims, anim)
    }
  }

  // Scheme B Retracting Content Veil on single Day/Block collapse
  if (
    snapshot.mode === 'collapse' &&
    snapshot.veilSlice &&
    veilLayer &&
    !anchorMovedDown &&
    anchorAfterBottomRelShell !== null
  ) {
    const geom = computeVeilGeometry({
      anchorBottomRelShell: anchorAfterBottomRelShell,
      stickyHeadH: TP_STICKY_HEAD_HEIGHT_PX,
      shellHeight: shellH,
      sliceHeight: snapshot.veilSlice.height,
      maxGlide,
      gapHeight: firstBelowGap,
    })
    if (geom && typeof document !== 'undefined') {
      const sliceEl = document.createElement('div')
      if (typeof sliceEl.animate === 'function') {
        clearRetractVeil(veilLayer, veilCleanupRef)
        sliceEl.className = 'fm-sched-tp-veil-slice'
        sliceEl.style.top = `${geom.top}px`
        sliceEl.style.width = `${snapshot.veilSlice.width}px`
        sliceEl.style.height = `${geom.height}px`

        const inner = document.createElement('div')
        inner.className = 'fm-sched-tp-veil-inner'
        const veilTopRelShell = TP_STICKY_HEAD_HEIGHT_PX + geom.top
        const firstOffset = Math.round(Math.min(0, snapshot.veilSlice.firstRowTopRelShell - veilTopRelShell))
        if (firstOffset !== 0) {
          inner.style.transform = `translate3d(0, ${firstOffset}px, 0)`
        }
        for (let i = 0; i < snapshot.veilSlice.nodes.length; i += 1) {
          inner.appendChild(snapshot.veilSlice.nodes[i])
        }
        sliceEl.appendChild(inner)
        veilLayer.appendChild(sliceEl)

        let timer = null
        let sliceAnim = null
        let innerAnim = null
        let cleaned = false
        const cleanup = () => {
          if (cleaned) return
          cleaned = true
          if (timer) {
            clearTimeout(timer)
            timer = null
          }
          if (sliceAnim) {
            sliceAnim.onfinish = null
            sliceAnim.oncancel = null
            try {
              sliceAnim.cancel()
            } catch {
              /* ignore */
            }
            sliceAnim = null
          }
          if (innerAnim) {
            try {
              innerAnim.cancel()
            } catch {
              /* ignore */
            }
            innerAnim = null
          }
          if (sliceEl.parentNode) sliceEl.parentNode.removeChild(sliceEl)
          if (veilCleanupRef.current === cleanup) veilCleanupRef.current = null
        }
        veilCleanupRef.current = cleanup
        sliceAnim = sliceEl.animate(
          [
            { clipPath: 'inset(0 0 0 0)', opacity: 0.96 },
            { clipPath: 'inset(0 0 100% 0)', opacity: 0 },
          ],
          { duration: TP_VEIL_DURATION_MS, easing: TP_MOTION_EASE, fill: 'forwards' },
        )
        if (typeof inner.animate === 'function') {
          innerAnim = inner.animate(
            [
              { transform: `translate3d(0, ${firstOffset}px, 0)` },
              { transform: `translate3d(0, ${firstOffset - 8}px, 0)` },
            ],
            { duration: TP_VEIL_DURATION_MS, easing: TP_MOTION_EASE, fill: 'forwards' },
          )
        }
        sliceAnim.onfinish = cleanup
        sliceAnim.oncancel = cleanup
        timer = setTimeout(cleanup, TP_VEIL_DURATION_MS + 100)
      }
    }
  }
}

export function playTransposedArrivalGlide(scroller, direction, activeAnims) {
  if (!scroller || isReducedMotionActive() || typeof scroller.getBoundingClientRect !== 'function') return
  cancelTrackedAnimations(activeAnims)

  const dir = direction < 0 ? -1 : 1
  const shiftY = dir * 36
  const sr = scroller.getBoundingClientRect()
  const viewH = sr.height || scroller.clientHeight || 600

  const targets = []
  const rows = scroller.querySelectorAll('[data-fm-sched-tp-flip]')
  for (let i = 0; i < rows.length && targets.length < TP_FLIP_MAX_ITEMS; i += 1) {
    const el = rows[i]
    if (typeof el.animate !== 'function') continue
    const r = el.getBoundingClientRect()
    if (r.height <= 0) continue
    const relTop = r.top - sr.top
    const relBot = r.bottom - sr.top
    if (relTop > viewH + 60) break
    if (relBot < -40) continue
    targets.push(el)
  }

  for (let i = 0; i < targets.length; i += 1) {
    const anim = targets[i].animate(
      [
        { opacity: 0.78, transform: `translate3d(0, ${shiftY}px, 0)` },
        { opacity: 1, transform: 'translate3d(0, 0, 0)' },
      ],
      { duration: TP_ARRIVAL_DURATION_MS, easing: TP_MOTION_EASE },
    )
    trackAnimation(activeAnims, anim)
  }
}

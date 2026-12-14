/**
 * Waterfall Scheme B pre-paint collapse anchor-lock, seamless sticky chapter
 * header DOM sync, and expand/structural FLIP controller
 * (`src/ai/phase-sticky-collapse.js`).
 * Layer 2 (`ai`): zero module-level mutable state.
 */
import {
  COLLAPSE_EASE,
  computeCollapseAnchorLayout,
  computeExpandAnchorLayout,
  computeTailCushionPlan,
  isReducedMotionActive,
  playRetractVeil,
  reclaimTailCushionOnScroll,
} from './collapse-anchor.js'

function activeTransformTranslateY(el) {
  if (
    !el ||
    typeof el.getAnimations !== 'function' ||
    el.getAnimations().length === 0 ||
    typeof window === 'undefined' ||
    typeof window.getComputedStyle !== 'function'
  ) {
    return 0
  }
  const tr = window.getComputedStyle(el).transform
  const m = /^matrix\([^,]+,[^,]+,[^,]+,[^,]+,[^,]+,\s*([-\d.e]+)\)$/i.exec(String(tr || '').trim())
  return m ? Number(m[1]) || 0 : 0
}

/**
 * Compute an element's untransformed layout top relative to `flow`'s top edge.
 * Immune to active GPU WAAPI `translateY` / `scaleY` animations so anchor guards
 * and sticky-header checks never misread an in-flight FLIP transform as layout drift.
 */
export function layoutRelTop(el, flow) {
  if (!el || !flow) return null
  if (typeof el.offsetTop === 'number' && Number.isFinite(el.offsetTop)) {
    if (el.offsetParent === flow) {
      return el.offsetTop - (Number(flow.scrollTop) || 0)
    }
    if (el.offsetParent && el.offsetParent === flow.offsetParent && typeof flow.offsetTop === 'number') {
      return el.offsetTop - flow.offsetTop - (Number(flow.clientTop) || 0) - (Number(flow.scrollTop) || 0)
    }
  }
  if (typeof el.getBoundingClientRect === 'function' && typeof flow.getBoundingClientRect === 'function') {
    const rect = el.getBoundingClientRect()
    const fRect = flow.getBoundingClientRect()
    if (!rect || !fRect || !Number.isFinite(rect.top) || !Number.isFinite(fRect.top)) return null
    return rect.top - fRect.top - activeTransformTranslateY(el)
  }
  return null
}

/**
 * Compute an element's untransformed layout bottom relative to `flow`'s top edge.
 * Immune to active GPU WAAPI transforms and tolerant of partial rect stubs (`{ bottom }`).
 */
export function layoutRelBottom(el, flow) {
  if (!el || !flow) return null
  const hasOffsetLayout =
    typeof el.offsetTop === 'number' &&
    Number.isFinite(el.offsetTop) &&
    typeof el.offsetHeight === 'number' &&
    Number.isFinite(el.offsetHeight) &&
    el.offsetHeight > 0 &&
    (el.offsetParent === flow ||
      (el.offsetParent && el.offsetParent === flow.offsetParent && typeof flow.offsetTop === 'number'))
  if (hasOffsetLayout) {
    const top = layoutRelTop(el, flow)
    if (top !== null) return top + el.offsetHeight
  }
  if (typeof el.getBoundingClientRect === 'function' && typeof flow.getBoundingClientRect === 'function') {
    const rect = el.getBoundingClientRect()
    const fRect = flow.getBoundingClientRect()
    if (!rect || !fRect || !Number.isFinite(fRect.top)) return null
    const ty = activeTransformTranslateY(el)
    if (Number.isFinite(rect.bottom)) return rect.bottom - fRect.top - ty
    if (Number.isFinite(rect.top) && Number.isFinite(rect.height)) return rect.top + rect.height - fRect.top - ty
  }
  return null
}

/**
 * Determine whether collapsing a phase chapter should lock at `header-exact`
 * (when its real header is currently visible inside the flow viewport) or
 * `sticky-top` (when collapsing from the sticky bar or scrolled past header).
 */
export function resolvePhaseCollapseAnchor(flow, phaseId, isStickyTarget) {
  let anchorMode = 'sticky-top'
  let hdrRelTop = 6
  if (
    !isStickyTarget &&
    flow &&
    typeof flow.querySelector === 'function' &&
    typeof flow.getBoundingClientRect === 'function'
  ) {
    const hdrEl = flow.querySelector('[data-row-key="phase-header:' + phaseId + '"]')
    if (hdrEl && typeof hdrEl.getBoundingClientRect === 'function') {
      const fr = flow.getBoundingClientRect()
      const relTop = hdrEl.getBoundingClientRect().top - fr.top
      if (relTop >= 4 && relTop <= fr.height - 48) {
        anchorMode = 'header-exact'
        hdrRelTop = relTop
      }
    }
  }
  return { anchorMode, hdrRelTop }
}

/** Snapshot visible `.fm-ai-vitem[data-row-key]` top offsets before an expand or structural transition. */
export function captureWaterfallFlipSnapshot(flow, mode, phaseId = '') {
  if (isReducedMotionActive()) {
    return null
  }
  if (!flow || typeof flow.querySelectorAll !== 'function' || typeof flow.getBoundingClientRect !== 'function') {
    return null
  }
  const fr = flow.getBoundingClientRect()
  const before = new Map()
  flow.querySelectorAll('.fm-ai-vitem[data-row-key]').forEach((el) => {
    if (el.hidden || typeof el.getBoundingClientRect !== 'function') return
    const k = el.getAttribute('data-row-key')
    if (!k) return
    const r = el.getBoundingClientRect()
    if (r.height > 0) before.set(k, r.top - fr.top)
  })
  return { before, flowH: fr.height || flow.clientHeight || 600, mode, phaseId }
}

/**
 * Execute Scheme B pre-paint synchronous anchor-lock + dynamic tail cushion +
 * sticky-bar handoff + anchor guard + in-place card morph + sibling reflow + retracting veil.
 */
export function runCollapseAnchorLock(req, flow, sessionId, ctx) {
  const {
    tailCushionPxRef,
    applyCushion,
    lockAtRef,
    stickyStateRef,
    stickyMountedRef,
    stickySlotRef,
    setStickyPhase,
    syncStickyRef,
    clearGuard,
    armGuard,
    scrollMemory,
    scrollKeyRef,
    setScrollInfo,
    highlight,
    veilLayerRef,
  } = ctx
  if (!flow || typeof flow.querySelector !== 'function' || typeof flow.getBoundingClientRect !== 'function') {
    return { ok: false, reason: 'no-flow' }
  }
  const pinnedKey = req.targetRowKey
  const escaped = pinnedKey.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
  const targetEl = flow.querySelector(`.fm-ai-vitem[data-row-key="${escaped}"]`)
  if (!targetEl || targetEl.hidden || typeof targetEl.getBoundingClientRect !== 'function') {
    return { ok: false, reason: targetEl ? 'target-hidden' : 'target-not-found', pinnedKey }
  }

  // Step 1: Pre-paint synchronous anchor-lock (0px flyby, runs even under reduced-motion!).
  const frAfter = flow.getBoundingClientRect()
  const trBefore = targetEl.getBoundingClientRect()
  const flowH = frAfter.height || flow.clientHeight || req.flowH || 600
  const cardH = trBefore.height || 120
  const layout = computeCollapseAnchorLayout({
    flowHeight: flowH,
    cardHeight: cardH,
    anchorMode: req.anchorMode,
    hdrRelTop: req.hdrRelTop,
    clickRelY: req.clickRelY,
    origTop: req.origTop,
    origBottom: req.origBottom,
    stickySafeTop: req.stickySafeTop,
  })
  const neededDelta = trBefore.top - frAfter.top - layout.desiredRelTop
  const cushionPlan = computeTailCushionPlan({
    currentScrollTop: flow.scrollTop || 0,
    neededDelta,
    scrollHeight: flow.scrollHeight || 0,
    clientHeight: flow.clientHeight || flowH,
    currentCushionPx: tailCushionPxRef.current,
  })
  applyCushion(cushionPlan.nextCushionPx)
  flow.scrollTop = cushionPlan.lockedScrollTop
  lockAtRef.current = Date.now()

  // Step 2: 0px seamless sticky-bar handoff BEFORE the browser paints!
  if (req.ownerPhaseId && stickyStateRef.current && stickyStateRef.current.phaseId === req.ownerPhaseId) {
    if (stickySlotRef.current && stickySlotRef.current.style) stickySlotRef.current.style.display = 'none'
    flow.style.clipPath = ''
    stickyStateRef.current = { phaseId: null, isAlt: false }
    stickyMountedRef.current = { phaseId: null, isAlt: false }
    setStickyPhase(null)
  }
  if (typeof syncStickyRef.current === 'function') {
    syncStickyRef.current()
  }

  const trLocked = targetEl.getBoundingClientRect()
  const actualRelTop = trLocked.top - frAfter.top
  const actualRelBot = trLocked.bottom - frAfter.top
  const guardOffset = Math.abs(actualRelTop - layout.desiredRelTop) <= 1 ? layout.desiredRelTop : actualRelTop
  clearGuard()
  armGuard(flow, sessionId, {
    key: pinnedKey,
    offset: guardOffset,
    allowTailCushion: true,
    expiresAt: Date.now() + 700,
  })

  if (scrollMemory && scrollKeyRef.current) {
    scrollMemory.set(scrollKeyRef.current, { top: cushionPlan.lockedScrollTop, pinned: false })
  }
  const lockedScrollH = flow.scrollHeight || 0
  setScrollInfo((prev) => {
    const nextH = lockedScrollH || prev.scrollHeight
    if (prev.top === cushionPlan.lockedScrollTop && prev.scrollHeight === nextH) return prev
    return Object.assign({}, prev, { top: cushionPlan.lockedScrollTop, scrollHeight: nextH })
  })

  highlight(pinnedKey)

  if (isReducedMotionActive()) {
    return {
      ok: true,
      reducedMotion: true,
      pinnedKey,
      desiredRelTop: layout.desiredRelTop,
      neededDelta,
      lockedScrollTop: cushionPlan.lockedScrollTop,
      nextCushionPx: cushionPlan.nextCushionPx,
      actualRelTop,
      actualRelBot,
      veilDirection: layout.veilDirection,
      hasVeil: false,
      flowClipPath: flow.style ? flow.style.clipPath || '' : '',
    }
  }

  // Step 3: Target card in-place morph (phase header stays rock-steady!).
  if (req.ownerPhaseId) {
    const bodyEl =
      typeof targetEl.querySelector === 'function' ? targetEl.querySelector('.fm-phase-collapsed-body') : null
    if (bodyEl && typeof bodyEl.animate === 'function') {
      bodyEl.animate(
        [
          { opacity: 0, transform: 'translateY(-8px)' },
          { opacity: 1, transform: 'translateY(0)' },
        ],
        { duration: 240, easing: COLLAPSE_EASE },
      )
    }
  } else if (typeof targetEl.animate === 'function') {
    const isPhaseBody = Boolean(targetEl.classList && targetEl.classList.contains('is-phase-body'))
    const morphEl =
      isPhaseBody && typeof targetEl.querySelector === 'function'
        ? targetEl.querySelector('.fm-ai-compact-bubble,.fm-ai-user-compact-bubble,.fm-ai-user-folded-bubble') ||
          targetEl.firstElementChild ||
          targetEl
        : targetEl
    if (morphEl && typeof morphEl.animate === 'function') {
      if (morphEl.style) morphEl.style.transformOrigin = 'center ' + layout.anchorOrigin
      morphEl.animate(
        [
          { opacity: 0.76, transform: 'scaleY(1.06)' },
          { opacity: 1, transform: 'scaleY(1)' },
        ],
        { duration: 240, easing: COLLAPSE_EASE },
      )
    }
  }

  // Step 4: Clamped directional sibling reflow (补位动效) — strict read-then-write
  // two-pass batch so `el.animate()` never invalidates layout before subsequent reads.
  const glideDist = 110
  if (typeof flow.querySelectorAll === 'function') {
    const halfGlide = Math.round(glideDist * 0.7)
    const siblingPlans = []
    flow.querySelectorAll('.fm-ai-vitem[data-row-key]').forEach((el) => {
      if (el.hidden || typeof el.animate !== 'function' || typeof el.getBoundingClientRect !== 'function') return
      const k = el.getAttribute('data-row-key') || ''
      if (k === pinnedKey) return
      const r = el.getBoundingClientRect()
      if (r.height <= 0) return
      const relTop = r.top - frAfter.top
      const relBot = r.bottom - frAfter.top
      if (relBot < -80 || relTop > flowH + 80) return
      if (layout.veilDirection === 'down') {
        if (relBot <= actualRelTop + 6) {
          siblingPlans.push({
            el,
            frames: [
              { opacity: 0.5, transform: `translateY(-${glideDist}px)` },
              { opacity: 1, transform: 'translateY(0)' },
            ],
            duration: 270,
          })
        }
      } else if (layout.veilDirection === 'converge') {
        if (relBot <= actualRelTop + 6) {
          siblingPlans.push({
            el,
            frames: [
              { opacity: 0.55, transform: `translateY(-${halfGlide}px)` },
              { opacity: 1, transform: 'translateY(0)' },
            ],
            duration: 260,
          })
        } else if (relTop >= actualRelBot - 6) {
          siblingPlans.push({
            el,
            frames: [
              { opacity: 0.55, transform: `translateY(${halfGlide}px)` },
              { opacity: 1, transform: 'translateY(0)' },
            ],
            duration: 260,
          })
        }
      } else if (relTop >= actualRelBot - 6) {
        siblingPlans.push({
          el,
          frames: [
            { opacity: 0.45, transform: `translateY(${glideDist}px)` },
            { opacity: 1, transform: 'translateY(0)' },
          ],
          duration: 280,
        })
      }
    })
    for (let i = 0; i < siblingPlans.length; i += 1) {
      const plan = siblingPlans[i]
      plan.el.animate(plan.frames, { duration: plan.duration, easing: COLLAPSE_EASE })
    }
  }

  // Step 5: Directional 240ms Retracting Content Veil (zero backdrop-filter).
  let playedVeil = false
  if (req.veilSlice && veilLayerRef.current) {
    playedVeil = true
    playRetractVeil(veilLayerRef.current, {
      slice: req.veilSlice,
      targetTop: actualRelTop,
      targetBottom: actualRelBot,
      direction: layout.veilDirection,
      phaseType: req.phaseType,
      isAlt: req.isAlt,
    })
  }
  return {
    ok: true,
    reducedMotion: false,
    pinnedKey,
    desiredRelTop: layout.desiredRelTop,
    neededDelta,
    lockedScrollTop: cushionPlan.lockedScrollTop,
    nextCushionPx: cushionPlan.nextCushionPx,
    actualRelTop,
    actualRelBot,
    veilDirection: layout.veilDirection,
    hasVeil: playedVeil,
    flowClipPath: flow.style ? flow.style.clipPath || '' : '',
  }
}

/**
 * Execute Scheme 2 pre-paint synchronous expand anchor-lock + sticky-bar sync +
 * 700ms anchor guard + pure GPU FLIP/reveal for expanding compacted/folded
 * messages and collapsed phase chapters (zero main-thread `scrollTop` rAF loop).
 */
export function runExpandAnchorLock(req, flow, sessionId, ctx) {
  const {
    tailCushionPxRef,
    applyCushion,
    stickySlotRef,
    syncStickyRef,
    clearGuard,
    armGuard,
    scrollMemory,
    scrollKeyRef,
    setScrollInfo,
    highlight,
  } = ctx
  if (!flow || typeof flow.querySelector !== 'function' || typeof flow.getBoundingClientRect !== 'function') {
    return { ok: false, reason: 'no-flow' }
  }
  const pinnedKey = String((req && req.targetRowKey) || '')
  if (!pinnedKey) return { ok: false, reason: 'no-target-key' }
  const escaped = pinnedKey.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
  const targetEl = flow.querySelector(`.fm-ai-vitem[data-row-key="${escaped}"]`)
  if (!targetEl || targetEl.hidden || typeof targetEl.getBoundingClientRect !== 'function') {
    return { ok: false, reason: targetEl ? 'target-hidden' : 'target-not-found', pinnedKey }
  }

  // Step 1: Pre-paint synchronous anchor-lock (runs even under reduced-motion!).
  if (typeof targetEl.getAnimations === 'function') {
    targetEl.getAnimations().forEach((anim) => anim.cancel())
  }
  const frAfter = flow.getBoundingClientRect()
  const trBefore = targetEl.getBoundingClientRect()
  const flowH = frAfter.height || flow.clientHeight || (req && req.flowH) || 600
  const kind = req && req.kind === 'phase' ? 'phase' : 'message'
  const layout = computeExpandAnchorLayout({
    flowHeight: flowH,
    stickySafeTop: req ? req.stickySafeTop : 12,
    origTop: req ? req.origTop : null,
    kind,
  })
  const beforeRelTop = layoutRelTop(targetEl, flow)
  const neededDelta = (beforeRelTop !== null ? beforeRelTop : trBefore.top - frAfter.top) - layout.desiredRelTop
  const maxScroll = Math.max(0, (flow.scrollHeight || 0) - (flow.clientHeight || flowH))
  let lockedScrollTop = Math.max(0, Math.min(maxScroll, Math.round((flow.scrollTop || 0) + neededDelta)))
  flow.scrollTop = lockedScrollTop

  // Step 2: Synchronize sticky chapter bar BEFORE paint, and ensure message top clears any active sticky bar.
  if (typeof syncStickyRef.current === 'function') {
    syncStickyRef.current()
  }
  let trLocked = targetEl.getBoundingClientRect()
  let actualRelTop = layoutRelTop(targetEl, flow)
  if (actualRelTop === null) actualRelTop = trLocked.top - frAfter.top
  if (kind === 'message' && stickySlotRef && stickySlotRef.current) {
    const slotEl = stickySlotRef.current
    const slotVisible = slotEl.style && slotEl.style.display !== 'none'
    const slotH =
      slotVisible && typeof slotEl.getBoundingClientRect === 'function'
        ? Math.max(0, Math.round(slotEl.getBoundingClientRect().height || 0))
        : 0
    const liveSafeTop = slotH > 0 ? slotH + 14 : 12
    if (actualRelTop < liveSafeTop - 1) {
      const nudge = actualRelTop - liveSafeTop
      lockedScrollTop = Math.max(0, Math.min(maxScroll, Math.round((flow.scrollTop || 0) + nudge)))
      flow.scrollTop = lockedScrollTop
      if (typeof syncStickyRef.current === 'function') syncStickyRef.current()
      trLocked = targetEl.getBoundingClientRect()
      actualRelTop = layoutRelTop(targetEl, flow)
      if (actualRelTop === null) actualRelTop = trLocked.top - frAfter.top
    }
  }

  // Step 2b: Reclaim any excess temporary tail cushion now that expanded content grew.
  if (tailCushionPxRef && typeof applyCushion === 'function' && tailCushionPxRef.current > 0) {
    const nextCushion = reclaimTailCushionOnScroll({
      scrollTop: lockedScrollTop,
      scrollHeight: flow.scrollHeight || 0,
      clientHeight: flow.clientHeight || flowH,
      currentCushionPx: tailCushionPxRef.current,
    })
    if (nextCushion !== tailCushionPxRef.current) {
      applyCushion(nextCushion)
    }
  }

  // Step 3: Arm 700ms anchor guard so Render-2 height measurements & async Shiki highlighting
  // never drift the expanded top edge (cancels immediately on wheel/touch/key).
  const guardOffset = Math.abs(actualRelTop - layout.desiredRelTop) <= 1 ? layout.desiredRelTop : actualRelTop
  clearGuard()
  armGuard(flow, sessionId, {
    key: pinnedKey,
    offset: guardOffset,
    allowTailCushion: false,
    expiresAt: Date.now() + 700,
  })

  if (scrollMemory && scrollKeyRef.current) {
    scrollMemory.set(scrollKeyRef.current, { top: lockedScrollTop, pinned: false })
  }
  const lockedScrollH = flow.scrollHeight || 0
  setScrollInfo((prev) => {
    const nextH = lockedScrollH || prev.scrollHeight
    if (prev.top === lockedScrollTop && prev.scrollHeight === nextH) return prev
    return Object.assign({}, prev, { top: lockedScrollTop, scrollHeight: nextH })
  })

  if (req && req.highlight === true && typeof highlight === 'function') {
    highlight(pinnedKey)
  }

  if (isReducedMotionActive()) {
    return {
      ok: true,
      reducedMotion: true,
      pinnedKey,
      desiredRelTop: layout.desiredRelTop,
      neededDelta,
      lockedScrollTop,
      actualRelTop,
      flowClipPath: flow.style ? flow.style.clipPath || '' : '',
    }
  }

  // Step 4: Pure GPU compositor reveal / FLIP (zero main-thread scroll loop).
  const beforeMap = req && req.before instanceof Map ? req.before : new Map()
  if (kind === 'phase') {
    playWaterfallExpandFlip(flow, {
      before: beforeMap,
      flowH,
      mode: (req && req.mode) || 'expand',
      phaseId: (req && req.phaseId) || '',
    })
  } else {
    const maxGlide = Math.min(Math.max(flowH * 0.55, 220), 360)
    const revealSet =
      req && req.revealRowKeys instanceof Set
        ? req.revealRowKeys
        : Array.isArray(req && req.revealRowKeys)
          ? new Set(req.revealRowKeys)
          : new Set([pinnedKey])
    revealSet.add(pinnedKey)
    const prevAnchorTop =
      typeof (req && req.origTop) === 'number' && Number.isFinite(req.origTop)
        ? req.origTop
        : beforeMap.has(pinnedKey)
          ? beforeMap.get(pinnedKey)
          : req && req.sourceRowKey && beforeMap.has(req.sourceRowKey)
            ? beforeMap.get(req.sourceRowKey)
            : null
    const rawAnchorDy = prevAnchorTop !== null ? prevAnchorTop - actualRelTop : 0
    const clampedAnchorDy = Math.max(-maxGlide, Math.min(maxGlide, rawAnchorDy))

    if (typeof flow.querySelectorAll === 'function') {
      flow.querySelectorAll('.fm-ai-vitem[data-row-key]').forEach((el) => {
        if (el.hidden || typeof el.getBoundingClientRect !== 'function') return
        const k = el.getAttribute('data-row-key') || ''
        if (!k) return
        const r = el.getBoundingClientRect()
        if (r.height <= 0) return
        const layoutTop = layoutRelTop(el, flow)
        const nextTop = layoutTop !== null ? layoutTop : r.top - frAfter.top
        const nextBot = nextTop + (Number(el.offsetHeight) || r.height)
        if (nextBot < -80 || nextTop > flowH + 80) return

        if (revealSet.has(k)) {
          const isPhaseBody = Boolean(el.classList && el.classList.contains('is-phase-body'))
          const morphEl =
            isPhaseBody && typeof el.querySelector === 'function'
              ? el.querySelector('.fm-ai-row') || el.firstElementChild || el
              : el
          if (morphEl && typeof morphEl.animate === 'function') {
            if (typeof morphEl.getAnimations === 'function') {
              morphEl.getAnimations().forEach((anim) => anim.cancel())
            }
            if (Math.abs(clampedAnchorDy) >= 4) {
              const slideY = Math.round(clampedAnchorDy * 0.35)
              morphEl.animate(
                [
                  { opacity: 0.74, transform: `translateY(${slideY}px)` },
                  { opacity: 1, transform: 'translateY(0)' },
                ],
                { duration: 220, easing: COLLAPSE_EASE },
              )
            } else {
              morphEl.animate(
                [
                  { opacity: 0.68, transform: 'translateY(-6px)' },
                  { opacity: 1, transform: 'translateY(0)' },
                ],
                { duration: 200, easing: COLLAPSE_EASE },
              )
            }
          }
          return
        }

        if (typeof el.animate !== 'function') return
        const prevTop = beforeMap.get(k)
        if (prevTop === undefined) return
        const rawDy = prevTop - nextTop
        if (Math.abs(rawDy) < 2) return
        const dy = Math.max(-maxGlide, Math.min(maxGlide, rawDy))
        if (typeof el.getAnimations === 'function') {
          el.getAnimations().forEach((anim) => anim.cancel())
        }
        el.animate([{ transform: `translateY(${dy.toFixed(1)}px)` }, { transform: 'translateY(0)' }], {
          duration: 240,
          easing: COLLAPSE_EASE,
        })
      })
    }
  }

  return {
    ok: true,
    reducedMotion: false,
    pinnedKey,
    desiredRelTop: layout.desiredRelTop,
    neededDelta,
    lockedScrollTop,
    actualRelTop,
    flowClipPath: flow.style ? flow.style.clipPath || '' : '',
  }
}

/**
 * Play a crisp pure-GPU directional arrival glide on currently visible `.fm-ai-vitem`
 * rows after a far chapter/bookmark/timeline jump locks `flow.scrollTop` synchronously
 * before paint. Zero `scrollTop` rAF mutations, zero `scroll` events, zero React churn.
 * Returns a cancellation callback to abort animations immediately on user interaction.
 */
export function playWaterfallJumpArrival(flow, direction = 1) {
  if (isReducedMotionActive() || !flow || typeof flow.querySelectorAll !== 'function') {
    return () => {}
  }
  const dir = Number(direction) < 0 ? -1 : 1
  const flowH =
    Number(flow.clientHeight) ||
    (typeof flow.getBoundingClientRect === 'function' ? flow.getBoundingClientRect().height : 0) ||
    600
  const shiftY = dir * 64
  // Pass 1 (READ-ONLY): measure untransformed layout positions without mutating
  // animations so Blink never flushes synchronous style/layout per visible row.
  const targets = []
  flow.querySelectorAll('.fm-ai-vitem[data-row-key]').forEach((el) => {
    if (!el || el.hidden || typeof el.animate !== 'function') return
    const topRel = layoutRelTop(el, flow)
    const botRel = layoutRelBottom(el, flow)
    if (topRel === null || botRel === null) return
    if (botRel < -40 || topRel > flowH + 80) return
    targets.push(el)
  })
  // Pass 2 (WRITE-ONLY): cancel prior animations & start GPU compositor glide.
  const anims = []
  for (let i = 0; i < targets.length; i += 1) {
    const el = targets[i]
    if (typeof el.getAnimations === 'function') {
      el.getAnimations().forEach((a) => a.cancel())
    }
    const anim = el.animate(
      [
        { opacity: 0.72, transform: `translateY(${shiftY}px)` },
        { opacity: 1, transform: 'translateY(0)' },
      ],
      { duration: 220, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
    )
    if (anim) anims.push(anim)
  }
  return () => {
    for (let i = 0; i < anims.length; i += 1) {
      try {
        anims[i].cancel()
      } catch {
        /* already finished */
      }
    }
    anims.length = 0
  }
}

/** Play Apple HIG waterfall expand / structural FLIP reveal (collapses run via `runCollapseAnchorLock`). */
export function playWaterfallExpandFlip(flow, pending) {
  if (
    !flow ||
    !pending ||
    typeof flow.querySelectorAll !== 'function' ||
    typeof flow.getBoundingClientRect !== 'function'
  ) {
    return
  }
  const items = []
  flow.querySelectorAll('.fm-ai-vitem[data-row-key]').forEach((el) => {
    if (!el || el.hidden || typeof el.animate !== 'function' || typeof el.getBoundingClientRect !== 'function') return
    if (typeof el.getAnimations === 'function') {
      el.getAnimations().forEach((anim) => anim.cancel())
    }
    items.push(el)
  })
  const fr = flow.getBoundingClientRect()
  const flowH = fr.height || pending.flowH || 600
  const maxGlide = Math.min(Math.max(flowH * 0.9, 360), 680)
  // Pass 1 (READ-ONLY): measure every item before calling `el.animate()`.
  const plans = []
  for (let i = 0; i < items.length; i += 1) {
    const el = items[i]
    const k = el.getAttribute('data-row-key') || ''
    let prevTop = pending.before.get(k)
    if (prevTop === undefined && k.startsWith('phase-header:')) {
      prevTop = pending.before.get('phase-collapsed:' + k.slice(13))
    } else if (prevTop === undefined && k.startsWith('phase-collapsed:')) {
      prevTop = pending.before.get('phase-header:' + k.slice(16))
    }
    const r = el.getBoundingClientRect()
    if (r.height <= 0) continue
    const nextTop = r.top - fr.top
    if (prevTop !== undefined) {
      const outOld = prevTop < -flowH * 0.6 || prevTop > flowH * 1.6
      const outNew = nextTop < -flowH * 0.6 || nextTop > flowH * 1.6
      if (outOld && outNew) continue
      const rawDy = prevTop - nextTop
      if (Math.abs(rawDy) < 1) continue
      const dy = Math.max(-maxGlide, Math.min(maxGlide, rawDy))
      plans.push({
        el,
        frames: [{ transform: `translateY(${dy.toFixed(1)}px)` }, { transform: 'translateY(0)' }],
        duration: 280,
      })
      continue
    }
    const role = el.getAttribute('data-phase-frame') || ''
    const owner = el.getAttribute('data-phase-owner') || ''
    if (
      (pending.mode === 'expand' || pending.mode === 'expand-all') &&
      (role === 'body' || role === 'footer') &&
      (pending.mode === 'expand-all' || owner === pending.phaseId)
    ) {
      if (nextTop < flowH + 220 && r.bottom - fr.top > -160) {
        plans.push({
          el,
          frames: [
            { opacity: 0, transform: 'translateY(-14px)' },
            { opacity: 1, transform: 'translateY(0)' },
          ],
          duration: 260,
        })
      }
    }
  }
  // Pass 2 (WRITE-ONLY): apply WAAPI animations without triggering layout.
  for (let i = 0; i < plans.length; i += 1) {
    const plan = plans[i]
    plan.el.animate(plan.frames, { duration: plan.duration, easing: COLLAPSE_EASE })
  }
}

/**
 * Bind seamless rounded-top sticky chapter header + dynamic clip-path zero-bleed
 * onto `.fm-ai-flow`. Returns an effect cleanup function (or undefined).
 */
export function bindWaterfallStickyHeader(
  flow,
  enabled,
  timelineMode,
  rows,
  mounted,
  refs,
  setStickyPhase,
  opts = null,
) {
  const [stickySlotRef, stickyStateRef, stickyMountedRef, syncStickyRef] = refs
  const baseLeft = Number(opts && opts.baseLeftPx) > 0 ? Math.round(Number(opts.baseLeftPx)) : 10
  const onSync = opts && typeof opts.onSync === 'function' ? opts.onSync : null
  const hideSlot = () => {
    const slot = stickySlotRef.current
    if (slot && slot.style) slot.style.display = 'none'
    if (flow && flow.style && flow.style.clipPath) flow.style.clipPath = ''
  }
  const clearSticky = (unmount = true) => {
    hideSlot()
    stickyStateRef.current = { phaseId: null, isAlt: false }
    if (unmount && stickyMountedRef.current.phaseId !== null) {
      stickyMountedRef.current = { phaseId: null, isAlt: false }
      setStickyPhase(null)
    }
  }
  if (timelineMode || !flow || typeof window === 'undefined') {
    clearSticky(true)
    return undefined
  }
  const footIndexById = new Map()
  const expandedChapters = []
  if (enabled) {
    for (let i = 0; i < rows.length; i += 1) {
      const r = rows[i]
      if (r && r.kind === 'phase-footer' && r.phase && r.phase.phaseId) footIndexById.set(r.phase.phaseId, i)
    }
    for (let i = 0; i < rows.length; i += 1) {
      const r = rows[i]
      if (r && r.kind === 'phase-header' && r.phase && r.phase.phaseId) {
        expandedChapters.push({
          phase: r.phase,
          isAlt: Boolean(r.isAlt),
          headIdx: i,
          footIdx: footIndexById.has(r.phase.phaseId) ? footIndexById.get(r.phase.phaseId) : i,
        })
      }
    }
  }
  if (!enabled || expandedChapters.length === 0) {
    const syncEmpty = () => {
      clearSticky(true)
      if (onSync) onSync()
    }
    syncStickyRef.current = syncEmpty
    syncEmpty()
    if (!onSync) {
      return () => {
        syncStickyRef.current = null
      }
    }
    let rafEmpty = 0
    const scheduleEmpty = () => {
      if (rafEmpty) return
      rafEmpty = window.requestAnimationFrame(() => {
        rafEmpty = 0
        syncEmpty()
      })
    }
    flow.addEventListener('scroll', scheduleEmpty, { passive: true })
    window.addEventListener('resize', scheduleEmpty, { passive: true })
    return () => {
      syncStickyRef.current = null
      if (rafEmpty) window.cancelAnimationFrame(rafEmpty)
      flow.removeEventListener('scroll', scheduleEmpty)
      window.removeEventListener('resize', scheduleEmpty)
    }
  }
  const PIN_TOP = 6
  const PREWARM_DIST = 220
  const BOTTOM_RADIUS = 14
  const readMountedRange = () => {
    const m = mounted && typeof mounted === 'object' && 'current' in mounted ? mounted.current : mounted
    return {
      start: Number(m && m.start) || 0,
      end: Number(m && m.end) || 0,
    }
  }
  const ensureMounted = (phase, isAlt) => {
    if (
      stickyMountedRef.current.phaseId !== phase.phaseId ||
      stickyMountedRef.current.isAlt !== isAlt ||
      stickyMountedRef.current.phase !== phase
    ) {
      stickyMountedRef.current = { phaseId: phase.phaseId, isAlt, phase }
      setStickyPhase({ phase, isAlt })
    }
  }
  const syncStickyCore = () => {
    const shell = flow.parentElement
    const slot = stickySlotRef.current
    if (!shell) return
    const { start: mountedStart, end: mountedEnd } = readMountedRange()
    const fr = flow.getBoundingClientRect()
    const sr = shell.getBoundingClientRect()
    let hit = null
    let warm = null
    for (let c = 0; c < expandedChapters.length; c += 1) {
      const ch = expandedChapters[c]
      const pid = ch.phase.phaseId
      const hdrEl = flow.querySelector('[data-row-key="phase-header:' + pid + '"]')
      const ftrEl = flow.querySelector('[data-row-key="phase-footer:' + pid + '"]')
      const hdrLayoutTop = hdrEl ? layoutRelTop(hdrEl, flow) : null
      const topRel = hdrLayoutTop !== null ? hdrLayoutTop : ch.headIdx < mountedStart ? -1000 : 99999
      const ftrLayoutBot = ftrEl ? layoutRelBottom(ftrEl, flow) : null
      const bottomRel = ftrLayoutBot !== null ? ftrLayoutBot : ch.footIdx >= mountedEnd ? 99999 : -1000
      if (topRel <= PIN_TOP && bottomRel > BOTTOM_RADIUS) {
        hit = { phase: ch.phase, isAlt: ch.isAlt, bottomRel }
        break
      }
      if (!warm && topRel > PIN_TOP && topRel <= PIN_TOP + PREWARM_DIST && bottomRel > BOTTOM_RADIUS) {
        warm = { phase: ch.phase, isAlt: ch.isAlt }
      }
    }
    if (!hit) {
      if (warm) {
        clearSticky(false)
        ensureMounted(warm.phase, warm.isAlt)
      } else {
        clearSticky(true)
      }
      return
    }
    stickyStateRef.current = { phaseId: hit.phase.phaseId, isAlt: hit.isAlt, phase: hit.phase }
    ensureMounted(hit.phase, hit.isAlt)
    const barEl = slot ? slot.firstElementChild : null
    if (!slot || !barEl || barEl.getAttribute('data-phase-sticky') !== hit.phase.phaseId) {
      // Wait for React commit + useLayoutEffect before clipping `flow` so the real header
      // never disappears for a frame while `.fm-phase-sticky-bar` is mounting.
      hideSlot()
      return
    }
    // Keep slot aligned to `.fm-ai-flow`'s CSS box edges without JS fractional pixel width drift.
    const scrollbarR = Math.max(0, (flow.offsetWidth || 0) - (flow.clientWidth || 0))
    const edgeDeltaL = Math.abs(fr.left - sr.left) > 0.5 ? Math.round(fr.left - sr.left) : 0
    const edgeDeltaR = Math.abs(sr.right - fr.right) > 0.5 ? Math.round(sr.right - fr.right) : 0
    const nextLeft = edgeDeltaL || baseLeft !== 10 ? baseLeft + edgeDeltaL + 'px' : ''
    const nextRight = scrollbarR || edgeDeltaR ? 10 + scrollbarR + edgeDeltaR + 'px' : ''
    if (slot.style.left !== nextLeft) slot.style.left = nextLeft
    if (slot.style.right !== nextRight) slot.style.right = nextRight
    if (slot.style.width !== '') slot.style.width = ''
    if (slot.style.display !== '') slot.style.display = ''
    const barRect = typeof barEl.getBoundingClientRect === 'function' ? barEl.getBoundingClientRect() : null
    const realH = barRect && barRect.height > 0 ? barRect.height : barEl.offsetHeight ? barEl.offsetHeight : 40
    const realBottom = PIN_TOP + realH
    const pushOffset = Math.min(0, hit.bottomRel - (realBottom + BOTTOM_RADIUS))
    const clipTop = Math.max(0, realBottom + pushOffset - 0.5)
    const nextTransform = pushOffset < 0 ? 'translateY(' + pushOffset + 'px)' : ''
    const nextClip = 'inset(' + clipTop + 'px 0 0 0)'
    if (barEl.style.transform !== nextTransform) barEl.style.transform = nextTransform
    if (flow.style.clipPath !== nextClip) flow.style.clipPath = nextClip
  }
  const syncSticky = () => {
    syncStickyCore()
    if (onSync) onSync()
  }
  let rafId = 0
  const scheduleSync = () => {
    if (rafId) return
    rafId = window.requestAnimationFrame(() => {
      rafId = 0
      syncSticky()
    })
  }
  syncStickyRef.current = syncSticky
  syncSticky()
  flow.addEventListener('scroll', syncSticky, { passive: true })
  window.addEventListener('resize', scheduleSync, { passive: true })
  let ro = null
  if (typeof ResizeObserver === 'function') {
    ro = new ResizeObserver(scheduleSync)
    ro.observe(flow)
  }
  return () => {
    syncStickyRef.current = null
    if (rafId) window.cancelAnimationFrame(rafId)
    if (ro) ro.disconnect()
    flow.removeEventListener('scroll', syncSticky)
    window.removeEventListener('resize', scheduleSync)
  }
}

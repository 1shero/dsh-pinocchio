/**
 * Waterfall Scheme B pre-paint collapse anchor-lock, seamless sticky chapter
 * header DOM sync, and expand/structural FLIP controller
 * (`src/ai/phase-sticky-collapse.js`).
 * Layer 2 (`ai`): zero module-level mutable state.
 */
import {
  COLLAPSE_EASE,
  computeCollapseAnchorLayout,
  computeTailCushionPlan,
  isReducedMotionActive,
  playRetractVeil,
} from './collapse-anchor.js'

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
  null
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
  setScrollInfo((prev) =>
    Object.assign({}, prev, {
      top: cushionPlan.lockedScrollTop,
      scrollHeight: flow.scrollHeight || prev.scrollHeight,
    }),
  )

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

  // Step 4: Clamped directional sibling reflow (补位动效).
  const glideDist = 110
  if (typeof flow.querySelectorAll === 'function') {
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
          el.animate(
            [
              { opacity: 0.5, transform: `translateY(-${glideDist}px)` },
              { opacity: 1, transform: 'translateY(0)' },
            ],
            { duration: 270, easing: COLLAPSE_EASE },
          )
        }
      } else if (layout.veilDirection === 'converge') {
        const halfGlide = Math.round(glideDist * 0.7)
        if (relBot <= actualRelTop + 6) {
          el.animate(
            [
              { opacity: 0.55, transform: `translateY(-${halfGlide}px)` },
              { opacity: 1, transform: 'translateY(0)' },
            ],
            { duration: 260, easing: COLLAPSE_EASE },
          )
        } else if (relTop >= actualRelBot - 6) {
          el.animate(
            [
              { opacity: 0.55, transform: `translateY(${halfGlide}px)` },
              { opacity: 1, transform: 'translateY(0)' },
            ],
            { duration: 260, easing: COLLAPSE_EASE },
          )
        }
      } else if (relTop >= actualRelBot - 6) {
        el.animate(
          [
            { opacity: 0.45, transform: `translateY(${glideDist}px)` },
            { opacity: 1, transform: 'translateY(0)' },
          ],
          { duration: 280, easing: COLLAPSE_EASE },
        )
      }
    })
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
  const fr = flow.getBoundingClientRect()
  const flowH = fr.height || pending.flowH || 600
  const maxGlide = Math.min(Math.max(flowH * 0.9, 360), 680)
  flow.querySelectorAll('.fm-ai-vitem[data-row-key]').forEach((el) => {
    if (el.hidden || typeof el.animate !== 'function' || typeof el.getBoundingClientRect !== 'function') return
    if (typeof el.getAnimations === 'function') {
      el.getAnimations().forEach((anim) => anim.cancel())
    }
    const k = el.getAttribute('data-row-key') || ''
    let prevTop = pending.before.get(k)
    if (prevTop === undefined && k.startsWith('phase-header:')) {
      prevTop = pending.before.get('phase-collapsed:' + k.slice(13))
    } else if (prevTop === undefined && k.startsWith('phase-collapsed:')) {
      prevTop = pending.before.get('phase-header:' + k.slice(16))
    }
    const r = el.getBoundingClientRect()
    if (r.height <= 0) return
    const nextTop = r.top - fr.top
    if (prevTop !== undefined) {
      const outOld = prevTop < -flowH * 0.6 || prevTop > flowH * 1.6
      const outNew = nextTop < -flowH * 0.6 || nextTop > flowH * 1.6
      if (outOld && outNew) return
      const rawDy = prevTop - nextTop
      if (Math.abs(rawDy) < 1) return
      const dy = Math.max(-maxGlide, Math.min(maxGlide, rawDy))
      el.animate([{ transform: `translateY(${dy.toFixed(1)}px)` }, { transform: 'translateY(0)' }], {
        duration: 280,
        easing: COLLAPSE_EASE,
      })
      return
    }
    const role = el.getAttribute('data-phase-frame') || ''
    const owner = el.getAttribute('data-phase-owner') || ''
    if (
      (pending.mode === 'expand' || pending.mode === 'expand-all') &&
      (role === 'body' || role === 'footer') &&
      (pending.mode === 'expand-all' || owner === pending.phaseId)
    ) {
      if (nextTop < flowH + 220 && r.bottom - fr.top > -160) {
        el.animate(
          [
            { opacity: 0, transform: 'translateY(-14px)' },
            { opacity: 1, transform: 'translateY(0)' },
          ],
          { duration: 260, easing: COLLAPSE_EASE },
        )
      }
    }
  })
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
  const mountedStart = mounted.start
  const mountedEnd = mounted.end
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
    const fr = flow.getBoundingClientRect()
    const sr = shell.getBoundingClientRect()
    let hit = null
    let warm = null
    for (let c = 0; c < expandedChapters.length; c += 1) {
      const ch = expandedChapters[c]
      const pid = ch.phase.phaseId
      const hdrEl = flow.querySelector('[data-row-key="phase-header:' + pid + '"]')
      const ftrEl = flow.querySelector('[data-row-key="phase-footer:' + pid + '"]')
      const topRel = hdrEl ? hdrEl.getBoundingClientRect().top - fr.top : ch.headIdx < mountedStart ? -1000 : 99999
      const bottomRel = ftrEl ? ftrEl.getBoundingClientRect().bottom - fr.top : ch.footIdx >= mountedEnd ? 99999 : -1000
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
    slot.style.left = edgeDeltaL || baseLeft !== 10 ? baseLeft + edgeDeltaL + 'px' : ''
    slot.style.right = scrollbarR || edgeDeltaR ? 10 + scrollbarR + edgeDeltaR + 'px' : ''
    slot.style.width = ''
    slot.style.display = ''
    const barRect = typeof barEl.getBoundingClientRect === 'function' ? barEl.getBoundingClientRect() : null
    const realH = barRect && barRect.height > 0 ? barRect.height : barEl.offsetHeight ? barEl.offsetHeight : 40
    const realBottom = PIN_TOP + realH
    const pushOffset = Math.min(0, hit.bottomRel - (realBottom + BOTTOM_RADIUS))
    const clipTop = Math.max(0, realBottom + pushOffset - 0.5)
    barEl.style.transform = pushOffset < 0 ? 'translateY(' + pushOffset + 'px)' : ''
    flow.style.clipPath = 'inset(' + clipTop + 'px 0 0 0)'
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

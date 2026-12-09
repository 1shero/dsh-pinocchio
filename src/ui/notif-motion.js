// Reusable WAAPI enter / exit / FLIP motion hook for vertical notification lists
// (`.fm-file-ops` live stack and `.fm-nc-scroll` macOS Notification Center stream).
//
// Layer 1 (ui): zero module-level mutable state, safe no-op in Node SSR/tests.

function prefersReducedMotion() {
  try {
    if (
      typeof document !== 'undefined' &&
      typeof document.querySelector === 'function' &&
      document.querySelector('.fm-root[data-fm-reduced-motion="1"]')
    ) {
      return true
    }
    return (
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
    )
  } catch {
    return false
  }
}

function canAnimate(el) {
  return Boolean(el && typeof el.animate === 'function' && typeof window !== 'undefined')
}

/**
 * Animate keyed children inside a vertical flex container via Web Animations API:
 * - New keys enter cleanly (`slide-left-live`, `slide-left-nc`, `cascade-down`, `fade-in`, `none`);
 * - Removed keys detach a transient visual clone pinned at the old Y offset so React's DOM
 *   stays conflict-free while the clone glides out (`slide-right`, symmetrical `fold-up`, or `instant`);
 * - Surviving siblings whose Y position changed glide smoothly via WAAPI FLIP without flickering.
 */
export function useNotifListMotion({
  React,
  containerRef,
  keys,
  itemKeyAttr = 'data-fm-motion-key',
  getEnterSpec,
  getExitSpec,
  enabled = true,
  deps = [],
}) {
  const useLayout =
    React && typeof React.useLayoutEffect === 'function'
      ? React.useLayoutEffect
      : React && typeof React.useEffect === 'function'
        ? React.useEffect
        : null
  const useRefFn = React && typeof React.useRef === 'function' ? React.useRef : null
  if (!useLayout || !useRefFn) return

  const prevRef = useRefFn(null)
  const mountedRef = useRefFn(false)
  const prevEnabledRef = useRefFn(false)

  useLayout(() => {
    const container = containerRef && containerRef.current
    if (!container || typeof container.getBoundingClientRect !== 'function') {
      prevRef.current = null
      mountedRef.current = false
      return
    }

    const reduced = prefersReducedMotion()
    const scrollTop = container.scrollTop || 0
    const containerRect = container.getBoundingClientRect()

    // Collect current live DOM nodes indexed by key (skipping transient exit clones)
    const currentMap = new Map()
    const currentTops = new Map()
    const currentWidths = new Map()
    const currentMeta = new Map()

    for (const child of Array.from(container.children || [])) {
      if (!child || typeof child.getAttribute !== 'function') continue
      if (child.getAttribute('data-fm-exit-clone') === '1') continue
      const k = child.getAttribute(itemKeyAttr)
      if (!k) continue
      const rect = child.getBoundingClientRect()
      currentMap.set(k, child)
      currentTops.set(k, rect.top - containerRect.top + scrollTop)
      currentWidths.set(k, rect.width)
      currentMeta.set(k, {
        groupKey: child.getAttribute('data-fm-group-key') || '',
        groupIdx: child.getAttribute('data-fm-group-idx') || '',
      })
    }

    const prev = prevRef.current
    const shouldRun = Boolean(enabled && prevEnabledRef.current && mountedRef.current && prev && !reduced)

    if (shouldRun) {
      // 1. Spawn transient exit clones for removed keys
      for (const [k, snap] of prev.entries()) {
        if (currentMap.has(k)) continue
        const exitSpecRaw = typeof getExitSpec === 'function' ? getExitSpec(k, snap.meta, prev) : 'slide-right'
        const mode = typeof exitSpecRaw === 'string' ? exitSpecRaw : (exitSpecRaw && exitSpecRaw.mode) || 'slide-right'
        if (mode === 'instant' || !snap.clone || !canAnimate(snap.clone)) continue

        const clone = snap.clone
        clone.setAttribute('data-fm-exit-clone', '1')
        clone.removeAttribute(itemKeyAttr)
        clone.style.position = 'absolute'
        clone.style.top = `${snap.top}px`
        clone.style.left = '0px'
        clone.style.width = `${snap.width}px`
        clone.style.pointerEvents = 'none'
        clone.style.margin = '0'
        clone.style.zIndex = mode === 'fold-up' ? '0' : '1'
        container.appendChild(clone)

        let anim = null
        if (mode === 'fold-up') {
          const targetTop =
            exitSpecRaw && typeof exitSpecRaw === 'object' && typeof exitSpecRaw.targetTop === 'number'
              ? exitSpecRaw.targetTop
              : null
          const delayMs =
            exitSpecRaw && typeof exitSpecRaw === 'object' && typeof exitSpecRaw.delayMs === 'number'
              ? exitSpecRaw.delayMs
              : 0
          const travelY = targetTop !== null ? Math.min(Math.max(snap.top - targetTop, 36), 160) : 48
          anim = clone.animate(
            [
              { opacity: 1, transform: 'translateY(0) scale(1)', offset: 0 },
              {
                opacity: 0.78,
                transform: `translateY(-${Math.round(travelY * 0.65)}px) scale(0.96)`,
                offset: 0.62,
              },
              { opacity: 0, transform: `translateY(-${travelY}px) scale(0.93)`, offset: 1 },
            ],
            {
              duration: 280,
              delay: delayMs,
              easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
              fill: 'forwards',
            },
          )
        } else {
          anim = clone.animate(
            [
              { opacity: 1, transform: 'translateX(0)' },
              { opacity: 0, transform: 'translateX(calc(100% + 28px))' },
            ],
            { duration: 240, easing: 'cubic-bezier(0.32, 0.72, 0, 1)', fill: 'forwards' },
          )
        }
        if (anim) {
          anim.onfinish = () => {
            if (clone.parentNode === container) container.removeChild(clone)
          }
          anim.oncancel = () => {
            if (clone.parentNode === container) container.removeChild(clone)
          }
        }
      }

      // 2. FLIP kept items whose vertical position shifted
      for (const [k, el] of currentMap.entries()) {
        const snap = prev.get(k)
        if (!snap || !canAnimate(el)) continue
        if (el._fmFlipAnim) {
          el._fmFlipAnim.cancel()
          el._fmFlipAnim = null
        }
        const settledRect = el.getBoundingClientRect()
        const newTop = settledRect.top - containerRect.top + scrollTop
        const deltaY = snap.top - newTop
        if (Math.abs(deltaY) > 1) {
          const anim = el.animate([{ transform: `translateY(${deltaY}px)` }, { transform: 'translateY(0)' }], {
            duration: 280,
            easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
          })
          el._fmFlipAnim = anim
          anim.onfinish = () => {
            if (el._fmFlipAnim === anim) el._fmFlipAnim = null
          }
        }
      }

      // 3. Enter animations for genuinely new keys
      for (const [k, el] of currentMap.entries()) {
        if (prev.has(k) || !canAnimate(el)) continue
        const specRaw = typeof getEnterSpec === 'function' ? getEnterSpec(k, currentMeta.get(k)) : 'slide-left-live'
        const mode = typeof specRaw === 'string' ? specRaw : (specRaw && specRaw.mode) || 'none'
        const delayMs =
          specRaw && typeof specRaw === 'object' && typeof specRaw.delayMs === 'number' ? specRaw.delayMs : 0
        if (mode === 'slide-left-live') {
          el.animate(
            [
              { opacity: 0, transform: 'translateX(calc(100% + 24px))' },
              { opacity: 1, transform: 'translateX(0)' },
            ],
            { duration: 280, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
          )
        } else if (mode === 'slide-left-nc') {
          el.animate(
            [
              { opacity: 0, transform: 'translateX(48px)' },
              { opacity: 1, transform: 'translateX(0)' },
            ],
            { duration: 280, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
          )
        } else if (mode === 'cascade-down') {
          el.animate(
            [
              { opacity: 0, transform: 'translateY(-36px) scale(0.95)' },
              { opacity: 1, transform: 'translateY(0) scale(1)' },
            ],
            {
              duration: 280,
              delay: delayMs,
              easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
              fill: 'backwards',
            },
          )
        } else if (mode === 'fade-in') {
          el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 160, easing: 'ease-out' })
        }
      }
    }

    // Snapshot current nodes for next commit (store lightweight DOM clone for smooth exit)
    const nextSnapshots = new Map()
    for (const [k, el] of currentMap.entries()) {
      let clone = null
      try {
        if (typeof el.cloneNode === 'function') clone = el.cloneNode(true)
      } catch {
        clone = null
      }
      nextSnapshots.set(k, {
        top: currentTops.get(k) ?? 0,
        width: currentWidths.get(k) ?? 0,
        meta: currentMeta.get(k) || {},
        clone,
      })
    }
    prevRef.current = nextSnapshots
    mountedRef.current = true
    prevEnabledRef.current = Boolean(enabled)
  }, [enabled, Array.isArray(keys) ? keys.join('\u0000') : '', ...deps])
}

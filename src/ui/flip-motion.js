// Shared FLIP position-change motion engine for sessions (List / Preview / Tabs)
// and file panels (Grid / List / Desktop).
//
// Layer 1 (ui): imports nothing from Layer 2/3 and holds zero module-level
// mutable state (`check-module-state.mjs`). All per-instance measurement state
// lives in React refs inside `useFlipList`.

export const FLIP_DURATION_MS = 220
export const FLIP_EASING = 'cubic-bezier(0.2, 0.8, 0.2, 1)'
export const FLIP_MAX_ITEMS = 60
export const FLIP_ENTER_CLASS = 'fm-flip-enter'
export const FLIP_ENTER_MS = 420
export const FLIP_MAX_ENTER_ITEMS = 12

function prefersReducedMotion() {
  try {
    if (typeof document !== 'undefined' && typeof document.querySelector === 'function') {
      if (document.querySelector('.fm-root[data-fm-reduced-motion="1"]')) return true
    }
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
    return Boolean(window.matchMedia('(prefers-reduced-motion: reduce)').matches)
  } catch (error) {
    return false
  }
}

function asMap(rects) {
  if (rects instanceof Map) return rects
  const map = new Map()
  if (rects && typeof rects === 'object') {
    for (const [key, value] of Object.entries(rects)) {
      if (key && value && typeof value === 'object') map.set(key, value)
    }
  }
  return map
}

/**
 * Pure guardrail deciding whether a render should skip FLIP animation.
 * Any directory/workspace switch, view-mode switch, filter/query/sort change,
 * container resize, active scroll, or reduced-motion setting suppresses FLIP so
 * the whole viewport never flies around unexpectedly.
 */
export function shouldSkipFlip(input) {
  const source = input && typeof input === 'object' ? input : {}
  if (source.disabled === true) return true
  if (source.reducedMotion === true) return true
  if (source.scrollChanged === true) return true
  if (source.recentScroll === true) return true
  if (!Number.isFinite(Number(source.prevCount)) || Number(source.prevCount) <= 0) return true
  if (String(source.prevContextKey || '') !== String(source.nextContextKey || '')) return true
  return false
}

/**
 * Compute per-key FLIP inversion deltas (`dx`, `dy`) and newly entered keys
 * between two rect snapshots (container-content-relative coordinates).
 */
export function computeFlipDeltas(prevRects, nextRects, options) {
  const opts = options && typeof options === 'object' ? options : {}
  const axis = opts.axis === 'x' || opts.axis === 'y' ? opts.axis : 'both'
  const threshold = Number.isFinite(Number(opts.threshold)) ? Math.max(0.5, Number(opts.threshold)) : 1
  const maxItems = Number.isFinite(Number(opts.maxItems))
    ? Math.max(1, Math.floor(Number(opts.maxItems)))
    : FLIP_MAX_ITEMS
  const prevMap = asMap(prevRects)
  const nextMap = asMap(nextRects)

  const moves = []
  const entered = []

  for (const [key, next] of nextMap) {
    if (!next || next.visible === false) continue
    const prev = prevMap.get(key)
    if (!prev) {
      entered.push(key)
      continue
    }
    const rawDx = Number(prev.left) - Number(next.left)
    const rawDy = Number(prev.top) - Number(next.top)
    const dx = axis === 'y' || !Number.isFinite(rawDx) ? 0 : rawDx
    const dy = axis === 'x' || !Number.isFinite(rawDy) ? 0 : rawDy
    if (Math.abs(dx) < threshold && Math.abs(dy) < threshold) continue
    moves.push({
      key,
      dx: Math.round(dx * 100) / 100,
      dy: Math.round(dy * 100) / 100,
    })
    if (moves.length >= maxItems) break
  }

  return {
    moves,
    entered: entered.slice(0, maxItems),
  }
}

function measureItems(container, scrollNode, itemSelector, keyAttr) {
  const rects = new Map()
  const nodes = new Map()
  if (!container || typeof container.querySelectorAll !== 'function') {
    return { rects, nodes, scrollTop: 0, scrollLeft: 0 }
  }
  const host = scrollNode || container
  const hostRect = typeof host.getBoundingClientRect === 'function' ? host.getBoundingClientRect() : null
  if (!hostRect || (hostRect.width <= 0 && hostRect.height <= 0)) {
    return { rects, nodes, scrollTop: Number(host.scrollTop) || 0, scrollLeft: Number(host.scrollLeft) || 0 }
  }
  const scrollTop = Number(host.scrollTop) || 0
  const scrollLeft = Number(host.scrollLeft) || 0
  const margin = 120
  const list = container.querySelectorAll(itemSelector)
  for (const node of list) {
    if (!node || typeof node.getAttribute !== 'function' || typeof node.getBoundingClientRect !== 'function') continue
    const key = node.getAttribute(keyAttr)
    if (!key) continue
    const rect = node.getBoundingClientRect()
    if (rect.width <= 0 && rect.height <= 0) continue
    const visible =
      rect.bottom >= hostRect.top - margin &&
      rect.top <= hostRect.bottom + margin &&
      rect.right >= hostRect.left - margin &&
      rect.left <= hostRect.right + margin
    rects.set(key, {
      left: rect.left - hostRect.left + scrollLeft,
      top: rect.top - hostRect.top + scrollTop,
      width: rect.width,
      height: rect.height,
      visible,
    })
    nodes.set(key, node)
  }
  return { rects, nodes, scrollTop, scrollLeft }
}

/**
 * React hook applying smooth FLIP transitions to reorder/shift/insert changes
 * inside any container whose items carry `[data-fm-flip-key]`.
 */
export function useFlipList(options) {
  const opts = options && typeof options === 'object' ? options : {}
  const React = opts.React
  if (!React || typeof React.useRef !== 'function') return

  const useIsoLayoutEffect =
    typeof window !== 'undefined' && typeof React.useLayoutEffect === 'function'
      ? React.useLayoutEffect
      : React.useEffect

  const containerRef = opts.containerRef
  const scrollRef = opts.scrollRef || containerRef
  const itemSelector = opts.itemSelector || '[data-fm-flip-key]'
  const keyAttr = opts.keyAttr || 'data-fm-flip-key'
  const orderSignature = String(opts.orderSignature || '')
  const contextKey = String(opts.contextKey || '')
  const axis = opts.axis === 'x' || opts.axis === 'y' ? opts.axis : 'both'
  const disabled = Boolean(opts.disabled)
  const animateEnter = opts.animateEnter !== false
  const durationMs = Number.isFinite(Number(opts.durationMs)) ? Math.max(40, Number(opts.durationMs)) : FLIP_DURATION_MS
  const maxItems = Number.isFinite(Number(opts.maxItems)) ? Math.max(1, Number(opts.maxItems)) : FLIP_MAX_ITEMS
  const maxEnterItems = Number.isFinite(Number(opts.maxEnterItems))
    ? Math.max(1, Math.floor(Number(opts.maxEnterItems)))
    : FLIP_MAX_ENTER_ITEMS

  const prevRectsRef = React.useRef(new Map())
  const prevContextRef = React.useRef(contextKey)
  const prevScrollRef = React.useRef({ top: 0, left: 0 })
  const lastScrollAtRef = React.useRef(0)
  const scrollTimerRef = React.useRef(0)
  const cleanupsRef = React.useRef(new Set())

  const clearActiveAnimations = () => {
    for (const cleanup of Array.from(cleanupsRef.current)) {
      try {
        cleanup()
      } catch (error) {
        /* Best-effort animation teardown. */
      }
    }
    cleanupsRef.current.clear()
  }

  // Keep prevRects synchronized when the user finishes scrolling (e.g. virtualized
  // lists or horizontally scrolled tracks), without triggering FLIP animations.
  React.useEffect(() => {
    const scrollNode = scrollRef && scrollRef.current
    if (!scrollNode || typeof scrollNode.addEventListener !== 'function') return undefined
    const onScroll = () => {
      lastScrollAtRef.current = Date.now()
      prevScrollRef.current = {
        top: Number(scrollNode.scrollTop) || 0,
        left: Number(scrollNode.scrollLeft) || 0,
      }
      if (scrollTimerRef.current) clearTimeout(scrollTimerRef.current)
      scrollTimerRef.current = setTimeout(() => {
        scrollTimerRef.current = 0
        const container = containerRef && containerRef.current
        const host = (scrollRef && scrollRef.current) || container
        if (!container || !host) return
        const snap = measureItems(container, host, itemSelector, keyAttr)
        prevRectsRef.current = snap.rects
        prevScrollRef.current = { top: snap.scrollTop, left: snap.scrollLeft }
      }, 90)
    }
    scrollNode.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      scrollNode.removeEventListener('scroll', onScroll)
      if (scrollTimerRef.current) {
        clearTimeout(scrollTimerRef.current)
        scrollTimerRef.current = 0
      }
    }
  }, [containerRef, scrollRef, itemSelector, keyAttr, contextKey])

  // Clean up all timers/styles on unmount.
  React.useEffect(
    () => () => {
      clearActiveAnimations()
      if (scrollTimerRef.current) {
        clearTimeout(scrollTimerRef.current)
        scrollTimerRef.current = 0
      }
    },
    [],
  )

  useIsoLayoutEffect(() => {
    const container = containerRef && containerRef.current
    const scrollNode = (scrollRef && scrollRef.current) || container
    if (!container) {
      prevRectsRef.current = new Map()
      prevContextRef.current = contextKey
      return
    }

    // Cancel any in-flight inline transforms before measuring final target layout.
    clearActiveAnimations()

    const measured = measureItems(container, scrollNode, itemSelector, keyAttr)
    const prevRects = prevRectsRef.current
    const prevContext = prevContextRef.current
    const prevScroll = prevScrollRef.current
    const scrollChanged =
      Math.abs(measured.scrollTop - prevScroll.top) > 2 || Math.abs(measured.scrollLeft - prevScroll.left) > 2
    const recentScroll = lastScrollAtRef.current > 0 && Date.now() - lastScrollAtRef.current < 100

    const skip = shouldSkipFlip({
      prevContextKey: prevContext,
      nextContextKey: contextKey,
      disabled,
      reducedMotion: prefersReducedMotion(),
      prevCount: prevRects.size,
      scrollChanged,
      recentScroll,
    })

    prevRectsRef.current = measured.rects
    prevContextRef.current = contextKey
    prevScrollRef.current = { top: measured.scrollTop, left: measured.scrollLeft }

    if (skip || measured.rects.size === 0) return

    const deltas = computeFlipDeltas(prevRects, measured.rects, { axis, maxItems })

    if (deltas.moves.length > 0) {
      const cssFallbackNodes = []
      for (const move of deltas.moves) {
        const node = measured.nodes.get(move.key)
        if (!node) continue
        if (typeof node.animate === 'function') {
          try {
            const anim = node.animate(
              [
                { transform: 'translate3d(' + move.dx + 'px, ' + move.dy + 'px, 0)' },
                { transform: 'translate3d(0, 0, 0)' },
              ],
              { duration: durationMs, easing: FLIP_EASING },
            )
            let done = false
            const finishAnim = () => {
              if (done) return
              done = true
              try {
                if (anim && typeof anim.cancel === 'function') anim.cancel()
              } catch {
                /* ignore cancel error */
              }
              cleanupsRef.current.delete(finishAnim)
            }
            cleanupsRef.current.add(finishAnim)
            if (anim) {
              anim.onfinish = () => {
                done = true
                cleanupsRef.current.delete(finishAnim)
              }
              anim.oncancel = () => {
                done = true
                cleanupsRef.current.delete(finishAnim)
              }
            }
            continue
          } catch {
            /* Fall back to CSS transition below. */
          }
        }
        if (!node.style) continue
        node.style.transition = 'none'
        node.style.transform = 'translate3d(' + move.dx + 'px, ' + move.dy + 'px, 0)'
        node.style.willChange = 'transform'
        cssFallbackNodes.push(node)
      }
      if (cssFallbackNodes.length > 0) {
        // Single forced reflow commits the inverted start positions before playing.
        if (typeof container.getBoundingClientRect === 'function') container.getBoundingClientRect()
        for (const node of cssFallbackNodes) {
          let done = false
          let timer = 0
          const finish = () => {
            if (done) return
            done = true
            if (timer) clearTimeout(timer)
            if (typeof node.removeEventListener === 'function') {
              node.removeEventListener('transitionend', onEnd)
            }
            if (node.style) {
              node.style.transition = ''
              node.style.transform = ''
              node.style.willChange = ''
            }
            cleanupsRef.current.delete(finish)
          }
          const onEnd = (event) => {
            if (event && event.target !== node) return
            if (event && event.propertyName && event.propertyName !== 'transform') return
            finish()
          }
          cleanupsRef.current.add(finish)
          if (typeof node.addEventListener === 'function') {
            node.addEventListener('transitionend', onEnd)
          }
          timer = setTimeout(finish, durationMs + 80)
          node.style.transition = 'transform ' + durationMs + 'ms ' + FLIP_EASING
          node.style.transform = 'translate3d(0, 0, 0)'
        }
      }
    }

    if (animateEnter && deltas.entered.length > 0 && deltas.entered.length <= maxEnterItems) {
      for (const key of deltas.entered) {
        const node = measured.nodes.get(key)
        if (!node || !node.classList) continue
        node.classList.remove(FLIP_ENTER_CLASS)
        if (typeof node.getBoundingClientRect === 'function') node.getBoundingClientRect()
        node.classList.add(FLIP_ENTER_CLASS)
        let done = false
        let timer = 0
        const finishEnter = () => {
          if (done) return
          done = true
          if (timer) clearTimeout(timer)
          if (node.classList) node.classList.remove(FLIP_ENTER_CLASS)
          cleanupsRef.current.delete(finishEnter)
        }
        cleanupsRef.current.add(finishEnter)
        timer = setTimeout(finishEnter, FLIP_ENTER_MS)
      }
    }
  }, [orderSignature, contextKey, disabled])
}

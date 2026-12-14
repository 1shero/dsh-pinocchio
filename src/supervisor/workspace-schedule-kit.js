/**
 * Shared SVG icons & zero-re-render motion helpers for Workspace Manager & Schedule
 * (`src/supervisor/workspace-schedule-kit.js`).
 *
 * Layer 2 (`supervisor`), zero module-level mutable state, zero external imports:
 * - `renderScheduleIcon(h, name, size)`: unified 1.9px stroke SVG icon set aligned 1:1 with the prototype;
 * - `useSlidingThumb(React, containerRef, thumbRef, activeKey, layoutDep)`: real DOM-measured
 *   spring sliding glass pill (`translate3d` + `width`) with zero initial fly-in & SSR/test fallback;
 * - `animToggleClass(prefix, animState)`: alternates `-a` / `-b` animation classes by sequence so
 *   repeated directional flips always replay cleanly without forced reflow or DOM unmounting.
 */

export function renderScheduleIcon(h, name, size = 13) {
  const baseProps = {
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: name === 'check' ? 2.6 : 1.9,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': 'true',
    'data-fm-sched-icon': name,
  }

  switch (name) {
    case 'grid':
      return h(
        'svg',
        baseProps,
        h('rect', { x: 3, y: 3, width: 7, height: 7, rx: 1.4 }),
        h('rect', { x: 14, y: 3, width: 7, height: 7, rx: 1.4 }),
        h('rect', { x: 3, y: 14, width: 7, height: 7, rx: 1.4 }),
        h('rect', { x: 14, y: 14, width: 7, height: 7, rx: 1.4 }),
      )
    case 'calendar':
      return h(
        'svg',
        baseProps,
        h('rect', { x: 3, y: 4, width: 18, height: 18, rx: 2 }),
        h('line', { x1: 16, y1: 2, x2: 16, y2: 6 }),
        h('line', { x1: 8, y1: 2, x2: 8, y2: 6 }),
        h('line', { x1: 3, y1: 10, x2: 21, y2: 10 }),
      )
    case 'sidebar':
      return h(
        'svg',
        baseProps,
        h('rect', { x: 3, y: 3, width: 18, height: 18, rx: 2 }),
        h('line', { x1: 9, y1: 3, x2: 9, y2: 21 }),
      )
    case 'prev':
      return h('svg', baseProps, h('polyline', { points: '15 18 9 12 15 6' }))
    case 'next':
      return h('svg', baseProps, h('polyline', { points: '9 18 15 12 9 6' }))
    case 'search':
      return h(
        'svg',
        baseProps,
        h('circle', { cx: 11, cy: 11, r: 7 }),
        h('line', { x1: 21, y1: 21, x2: 16.65, y2: 16.65 }),
      )
    case 'sliders':
      return h(
        'svg',
        baseProps,
        h('line', { x1: 4, y1: 21, x2: 4, y2: 14 }),
        h('line', { x1: 4, y1: 10, x2: 4, y2: 3 }),
        h('line', { x1: 12, y1: 21, x2: 12, y2: 12 }),
        h('line', { x1: 12, y1: 8, x2: 12, y2: 3 }),
        h('line', { x1: 20, y1: 21, x2: 20, y2: 16 }),
        h('line', { x1: 20, y1: 12, x2: 20, y2: 3 }),
        h('line', { x1: 1, y1: 14, x2: 7, y2: 14 }),
        h('line', { x1: 9, y1: 8, x2: 15, y2: 8 }),
        h('line', { x1: 17, y1: 16, x2: 23, y2: 16 }),
      )
    case 'sort':
      return h(
        'svg',
        baseProps,
        h('path', { d: 'M11 5h10' }),
        h('path', { d: 'M11 9h7' }),
        h('path', { d: 'M11 13h4' }),
        h('path', { d: 'M3 17l3 3 3-3' }),
        h('path', { d: 'M6 18V4' }),
      )
    case 'list':
      return h(
        'svg',
        baseProps,
        h('line', { x1: 8, y1: 6, x2: 21, y2: 6 }),
        h('line', { x1: 8, y1: 12, x2: 21, y2: 12 }),
        h('line', { x1: 8, y1: 18, x2: 21, y2: 18 }),
        h('circle', { cx: 3.5, cy: 6, r: 1, fill: 'currentColor' }),
        h('circle', { cx: 3.5, cy: 12, r: 1, fill: 'currentColor' }),
        h('circle', { cx: 3.5, cy: 18, r: 1, fill: 'currentColor' }),
      )
    case 'filter':
      return h('svg', baseProps, h('polygon', { points: '22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3' }))
    case 'check':
      return h('svg', baseProps, h('polyline', { points: '20 6 9 17 4 12' }))
    case 'jump':
      return h(
        'svg',
        baseProps,
        h('path', { d: 'M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6' }),
        h('polyline', { points: '15 3 21 3 21 9' }),
        h('line', { x1: 10, y1: 14, x2: 21, y2: 3 }),
      )
    case 'archive':
      return h(
        'svg',
        baseProps,
        h('polyline', { points: '21 8 21 21 3 21 3 8' }),
        h('rect', { x: 1, y: 3, width: 22, height: 5, rx: 1 }),
        h('line', { x1: 10, y1: 12, x2: 14, y2: 12 }),
      )
    case 'spark':
      return h('svg', baseProps, h('path', { d: 'M12 3l1.9 5.3L19 10l-5.1 1.7L12 17l-1.9-5.3L5 10l5.1-1.7L12 3z' }))
    case 'quote':
      return h('svg', baseProps, h('path', { d: 'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z' }))
    default:
      return null
  }
}

export function useSlidingThumb(React, containerRef, thumbRef, activeKey, layoutDep = '') {
  const useIsoLayoutEffect = typeof React.useLayoutEffect === 'function' ? React.useLayoutEffect : React.useEffect
  const positionedRef = React.useRef(false)
  const lastKeyRef = React.useRef(activeKey)
  const lastGeoRef = React.useRef({ left: -1, width: -1 })
  const animatingUntilRef = React.useRef(0)

  const syncThumb = (animate) => {
    const seg = containerRef && containerRef.current
    const thumb = thumbRef && thumbRef.current
    if (!seg || !thumb || typeof seg.querySelector !== 'function') return false
    const active = seg.querySelector('button.on')
    if (!active || !(active.offsetWidth > 0)) return false
    const left = active.offsetLeft
    const width = active.offsetWidth
    if (positionedRef.current && lastGeoRef.current.left === left && lastGeoRef.current.width === width) {
      if (seg.classList && typeof seg.classList.add === 'function') seg.classList.add('has-thumb')
      return true
    }
    if (!animate) {
      thumb.style.transition = 'none'
      thumb.style.width = `${width}px`
      thumb.style.transform = `translate3d(${left}px,0,0)`
      thumb.style.opacity = '1'
      if (seg.classList && typeof seg.classList.add === 'function') seg.classList.add('has-thumb')
      // Flush layout once so clearing inline transition does not animate from initial position.
      void thumb.offsetWidth
      thumb.style.transition = ''
    } else {
      thumb.style.transition = ''
      thumb.style.width = `${width}px`
      thumb.style.transform = `translate3d(${left}px,0,0)`
      thumb.style.opacity = '1'
      if (seg.classList && typeof seg.classList.add === 'function') seg.classList.add('has-thumb')
    }
    lastGeoRef.current = { left, width }
    positionedRef.current = true
    return true
  }

  // Effect 1: measure & glide on `activeKey` changes (never recreates ResizeObserver on key switch).
  useIsoLayoutEffect(() => {
    const seg = containerRef && containerRef.current
    const thumb = thumbRef && thumbRef.current
    if (!seg || !thumb) {
      positionedRef.current = false
      lastGeoRef.current = { left: -1, width: -1 }
      animatingUntilRef.current = 0
      return undefined
    }
    const shouldAnimate = positionedRef.current && lastKeyRef.current !== activeKey
    lastKeyRef.current = activeKey
    if (shouldAnimate) {
      animatingUntilRef.current = Date.now() + 260
    }
    syncThumb(shouldAnimate)
    return undefined
  }, [activeKey, layoutDep])

  // Effect 2: persistent ResizeObserver bound only to mount / `layoutDep` so W3C spec's immediate
  // pre-paint observe() callback never fires `transition: none` and cancels an activeKey slide.
  useIsoLayoutEffect(() => {
    const seg = containerRef && containerRef.current
    if (!seg) return undefined
    let skippedInitial = false
    const onResize = () => {
      if (!positionedRef.current) {
        syncThumb(false)
        return
      }
      if (!skippedInitial) {
        skippedInitial = true
        return
      }
      // Preserve in-flight transition if font-weight bolding shifts container width during a switch.
      syncThumb(Date.now() < animatingUntilRef.current)
    }
    if (typeof ResizeObserver === 'function') {
      const ro = new ResizeObserver(onResize)
      ro.observe(seg)
      return () => ro.disconnect()
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('resize', onResize)
      return () => window.removeEventListener('resize', onResize)
    }
    return undefined
  }, [layoutDep])
}

export function animToggleClass(prefix, animState) {
  if (!animState || !animState.dir || !animState.seq) return ''
  return `${prefix}-${animState.dir}-${animState.seq % 2 === 0 ? 'a' : 'b'}`
}

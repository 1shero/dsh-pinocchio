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
    case 'transpose':
      return h(
        'svg',
        baseProps,
        h('rect', { x: 3.5, y: 4, width: 17, height: 16, rx: 2.2 }),
        h('path', { d: 'M9.5 4v16' }),
        h('path', { d: 'M12.5 9h5M12.5 13h3.5M12.5 17h4.2' }),
      )
    case 'blocks':
      return h(
        'svg',
        Object.assign({}, baseProps, { strokeWidth: 1.7 }),
        h('rect', { x: 4, y: 4.5, width: 16, height: 6, rx: 1.5 }),
        h('rect', { x: 4, y: 13.5, width: 16, height: 6, rx: 1.5 }),
      )
    case 'messages':
      return h(
        'svg',
        Object.assign({}, baseProps, { strokeWidth: 1.8 }),
        h('path', { d: 'M4 6h16M4 12h16M4 18h11' }),
        h('circle', { cx: 19, cy: 18, r: 1.5, fill: 'currentColor', stroke: 'none' }),
      )
    case 'settings':
      return h(
        'svg',
        baseProps,
        h('circle', { cx: 12, cy: 12, r: 3 }),
        h('path', {
          d: 'M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.08a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.08a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z',
        }),
      )
    case 'file':
      return h(
        'svg',
        baseProps,
        h('path', { d: 'M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z' }),
        h('polyline', { points: '14 3 14 8 19 8' }),
      )
    case 'copy':
      return h(
        'svg',
        baseProps,
        h('rect', { x: 9, y: 9, width: 11, height: 11, rx: 2 }),
        h('path', { d: 'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1' }),
      )
    case 'close':
      return h(
        'svg',
        baseProps,
        h('line', { x1: 18, y1: 6, x2: 6, y2: 18 }),
        h('line', { x1: 6, y1: 6, x2: 18, y2: 18 }),
      )
    case 'plus':
      return h(
        'svg',
        baseProps,
        h('line', { x1: 12, y1: 5, x2: 12, y2: 19 }),
        h('line', { x1: 5, y1: 12, x2: 19, y2: 12 }),
      )
    case 'trash':
      return h(
        'svg',
        baseProps,
        h('polyline', { points: '3 6 5 6 21 6' }),
        h('path', {
          d: 'M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2M19 6l-1 14a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 6 20L5 6',
        }),
      )
    case 'refresh':
      return h(
        'svg',
        baseProps,
        h('path', { d: 'M21 12a9 9 0 1 1-2.64-6.36' }),
        h('polyline', { points: '21 3 21 9 15 9' }),
      )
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

/**
 * Pure-CSS GPU vertical cross-fade hover-swap label (zero React re-renders, zero layout shift).
 */
export function renderSwapLabel(h, pair, className, style) {
  if (!pair || !pair.canSwap) {
    return h('span', { className, style }, (pair && pair.primary) || '')
  }
  return h(
    'span',
    { className: `${className} fm-sched-swap-lbl`, style },
    h('span', { className: 'fm-sched-swap-primary' }, pair.primary),
    h('span', { className: 'fm-sched-swap-alt', 'aria-hidden': 'true' }, pair.alternate),
  )
}

/**
 * Detect whether the schedule stage is currently rendered in light theme (`dark` | `light`).
 */
export function detectScheduleColorTheme(el) {
  if (el && typeof el.closest === 'function') {
    const appHost = el.closest('[data-fm-appearance]')
    if (appHost && typeof appHost.getAttribute === 'function') {
      const app = appHost.getAttribute('data-fm-appearance')
      if (app === 'light') return 'light'
      if (app === 'dark') return 'dark'
    }
    if (el.closest('[data-fm-color-scheme="light"], .fm-light, [data-theme="light"]')) return 'light'
    if (el.closest('[data-fm-color-scheme="dark"], .fm-dark, [data-theme="dark"]')) return 'dark'
  }
  if (typeof document !== 'undefined') {
    const fmRoot =
      typeof document.querySelector === 'function' ? document.querySelector('.fm-root[data-fm-appearance]') : null
    if (fmRoot && typeof fmRoot.getAttribute === 'function') {
      const app = fmRoot.getAttribute('data-fm-appearance')
      if (app === 'light') return 'light'
      if (app === 'dark') return 'dark'
    }
    const root = document.documentElement
    const body = document.body
    const rootApp = root && typeof root.getAttribute === 'function' ? root.getAttribute('data-fm-appearance') : ''
    const bodyApp = body && typeof body.getAttribute === 'function' ? body.getAttribute('data-fm-appearance') : ''
    if (bodyApp === 'light' || rootApp === 'light') return 'light'
    if (bodyApp === 'dark' || rootApp === 'dark') return 'dark'
    if (
      (root &&
        (root.classList.contains('fm-light') ||
          root.classList.contains('light') ||
          root.getAttribute('data-theme') === 'light')) ||
      (body &&
        (body.classList.contains('fm-light') ||
          body.classList.contains('light') ||
          body.getAttribute('data-theme') === 'light'))
    ) {
      return 'light'
    }
  }
  return 'dark'
}

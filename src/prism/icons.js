/**
 * Apple SF-style monochrome 16px SVG icons + cached equilateral Prism spectrum
 * icon renderer for M9.8 Prism toolbar, folder badges & modals.
 * Pure stateless render helpers; zero module-level mutable state.
 */
import { PRISM_TRIANGLE_PTS, prismDispersionPointAt } from './prism-icon-cache.js'
import { mergeContiguousSpectrumBands, sortLensesByVisibleSpectrum } from './state.js'

/**
 * Render the 60° equilateral Prism + continuous visible-spectrum dispersed icon.
 * Uses the instance-scoped offscreen HiDPI PNG bitmap cache when available,
 * falling back cleanly to a deterministic inline SVG (e.g. Node unit tests).
 */
export function renderPrismSpectrumIcon(h, options = {}) {
  const opts = options && typeof options === 'object' ? options : {}
  const cache = opts.cache || null
  const variant = opts.variant === 'badge' ? 'badge' : 'toolbar'
  const theme = opts.theme === 'glass' ? 'glass' : 'solid'
  const appearance = opts.appearance === 'light' ? 'light' : 'dark'
  const isLight = appearance === 'light'
  const width = Math.max(12, Math.round(Number(opts.width) || 20))
  const height = Math.max(10, Math.round(Number(opts.height) || 15))
  const sorted = sortLensesByVisibleSpectrum(opts.lenses || [])
  const extraClass = opts.className ? ` ${opts.className}` : ''

  if (cache && typeof cache.get === 'function') {
    const sprite = cache.get({ variant, theme, appearance, width, height, lenses: sorted })
    if (sprite && sprite.url) {
      return h('span', {
        className: 'prism-icon-sprite' + extraClass,
        'data-prism-icon-cached': '1',
        'data-prism-spectrum-count': String(sorted.length),
        'aria-hidden': 'true',
        style: {
          width: `${sprite.displayW}px`,
          height: `${sprite.displayH}px`,
          margin: `-${sprite.pad}px`,
          backgroundImage: `url('${sprite.url}')`,
        },
      })
    }
  }

  // Deterministic stateless SVG fallback (exact same 60° equilateral & downward-only dispersion geometry)
  const { ax, ay, bx, by, cx, cy, inHitY } = PRISM_TRIANGLE_PTS
  const inT = (inHitY - ay) / (by - ay)
  const inHitX = +(ax + (bx - ax) * inT).toFixed(2)
  const groups = mergeContiguousSpectrumBands(sorted)

  const bandNodes = []
  for (let gIdx = 0; gIdx < groups.length; gIdx += 1) {
    const grp = groups[gIdx]
    const topPt = prismDispersionPointAt(grp.start)
    const botPt = prismDispersionPointAt(grp.end)
    for (let i = 0; i < grp.items.length; i += 1) {
      const item = grp.items[i]
      const iTop = prismDispersionPointAt(item.start)
      const iBot = prismDispersionPointAt(item.end)
      const pts = `${(iTop.hx - 0.1).toFixed(2)},${iTop.hy.toFixed(2)} ${iTop.ex.toFixed(2)},${iTop.ey.toFixed(2)} ${iBot.ex.toFixed(2)},${iBot.ey.toFixed(2)} ${(iBot.hx - 0.1).toFixed(2)},${iBot.hy.toFixed(2)}`
      bandNodes.push(
        h('polygon', {
          key: `band-${gIdx}-${i}`,
          points: pts,
          fill: item.color,
          fillOpacity: 0.85,
          'data-prism-ray-color': item.color,
        }),
      )
    }
    // Internal dispersion fan inside prism body
    bandNodes.push(
      h('polygon', {
        key: `fan-${gIdx}`,
        points: `${inHitX},${inHitY} ${topPt.hx.toFixed(2)},${topPt.hy.toFixed(2)} ${botPt.hx.toFixed(2)},${botPt.hy.toFixed(2)}`,
        fill: isLight ? '#1e293b' : '#ffffff',
        fillOpacity: isLight ? 0.14 : 0.22,
      }),
    )
  }

  return h(
    'svg',
    {
      width,
      height,
      viewBox: '0 0 20 15',
      fill: 'none',
      'aria-hidden': 'true',
      className: 'prism-icon-svg' + extraClass,
      'data-prism-spectrum-count': String(sorted.length),
    },
    h('line', {
      x1: 0.6,
      y1: inHitY,
      x2: inHitX,
      y2: inHitY,
      stroke: isLight ? 'rgba(30,41,59,0.85)' : 'rgba(255,255,255,0.9)',
      strokeWidth: 1.2,
      strokeLinecap: 'round',
    }),
    ...bandNodes,
    h('path', {
      d: `M${ax} ${ay} L${cx} ${cy} L${bx} ${by} Z`,
      fill: isLight
        ? 'rgba(241,245,249,0.75)'
        : theme === 'glass'
          ? 'rgba(255,255,255,0.18)'
          : 'rgba(255,255,255,0.13)',
      stroke: isLight ? 'rgba(15,23,42,0.86)' : 'rgba(241,245,249,0.92)',
      strokeWidth: 1.25,
      strokeLinejoin: 'round',
    }),
  )
}

export function renderPrismRefreshIcon(h, spinning = false) {
  return h(
    'svg',
    {
      width: 15,
      height: 15,
      viewBox: '0 0 16 16',
      fill: 'none',
      'aria-hidden': 'true',
      className: spinning ? 'prism-svg-spin' : undefined,
    },
    h('path', {
      d: 'M13.2 8a5.2 5.2 0 1 1-1.52-3.68L13.5 6.1',
      stroke: 'currentColor',
      strokeWidth: 1.5,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
    }),
    h('path', {
      d: 'M13.6 2.8v3.3h-3.3',
      stroke: 'currentColor',
      strokeWidth: 1.5,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
    }),
  )
}

export function renderPrismTreeIcon(h) {
  return h(
    'svg',
    {
      width: 15,
      height: 15,
      viewBox: '0 0 16 16',
      fill: 'none',
      'aria-hidden': 'true',
    },
    h('path', {
      d: 'M3 3.5h10M6.5 8H13M6.5 12.5H13',
      stroke: 'currentColor',
      strokeWidth: 1.5,
      strokeLinecap: 'round',
    }),
    h('path', {
      d: 'M3.2 3.5v9M3.2 8h1.5M3.2 12.5h1.5',
      stroke: 'currentColor',
      strokeWidth: 1.35,
      strokeLinecap: 'round',
    }),
  )
}

export function renderPrismSettingsIcon(h) {
  return h(
    'svg',
    {
      width: 15,
      height: 15,
      viewBox: '0 0 16 16',
      fill: 'none',
      'aria-hidden': 'true',
    },
    h('path', {
      d: 'M2.2 4.2h1.5M6.7 4.2h7.1M2.2 8h7.1M12.3 8h1.5M2.2 11.8h3.1M8.3 11.8h5.5',
      stroke: 'currentColor',
      strokeWidth: 1.45,
      strokeLinecap: 'round',
    }),
    h('circle', {
      cx: 5.2,
      cy: 4.2,
      r: 1.5,
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.45,
    }),
    h('circle', {
      cx: 10.8,
      cy: 8,
      r: 1.5,
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.45,
    }),
    h('circle', {
      cx: 6.8,
      cy: 11.8,
      r: 1.5,
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.45,
    }),
  )
}

export function renderPrismDiagIcon(h) {
  return h(
    'svg',
    {
      width: 14,
      height: 14,
      viewBox: '0 0 16 16',
      fill: 'none',
      'aria-hidden': 'true',
    },
    h('path', {
      d: 'M1.8 8.4h2.5l1.6-4.1 2.4 7.4 1.9-4.5 1.4 1.2h2.6',
      stroke: 'currentColor',
      strokeWidth: 1.5,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
    }),
  )
}

export function renderPrismMarkIcon(h) {
  return h(
    'svg',
    {
      width: 14,
      height: 14,
      viewBox: '0 0 16 16',
      fill: 'none',
      'aria-hidden': 'true',
    },
    h('path', {
      d: 'M8 2.1L14 13.2H2L8 2.1Z',
      stroke: 'currentColor',
      strokeWidth: 1.5,
      strokeLinejoin: 'round',
    }),
    h('path', {
      d: 'M8 2.1v11.1',
      stroke: 'currentColor',
      strokeWidth: 1.15,
      opacity: 0.55,
    }),
  )
}

export function renderPrismChevronIcon(h, expanded = false) {
  return h(
    'svg',
    {
      width: 12,
      height: 12,
      viewBox: '0 0 16 16',
      fill: 'none',
      'aria-hidden': 'true',
      className: expanded ? 'prism-chevron-svg is-open' : 'prism-chevron-svg',
    },
    h('path', {
      d: 'M4 6l4 4 4-4',
      stroke: 'currentColor',
      strokeWidth: 1.7,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
    }),
  )
}

export function renderPrismMinimizeIcon(h) {
  return h(
    'svg',
    {
      width: 12,
      height: 12,
      viewBox: '0 0 16 16',
      fill: 'none',
      'aria-hidden': 'true',
    },
    h('path', {
      d: 'M3.2 8h9.6',
      stroke: 'currentColor',
      strokeWidth: 1.7,
      strokeLinecap: 'round',
    }),
  )
}

export function renderPrismCloseIcon(h) {
  return h(
    'svg',
    {
      width: 12,
      height: 12,
      viewBox: '0 0 16 16',
      fill: 'none',
      'aria-hidden': 'true',
    },
    h('path', {
      d: 'M4 4l8 8M12 4l-8 8',
      stroke: 'currentColor',
      strokeWidth: 1.65,
      strokeLinecap: 'round',
    }),
  )
}

export function renderPrismProgressRingIcon(h, percent = 0, done = false) {
  const pct = done ? 100 : Math.max(4, Math.min(100, Number(percent) || 0))
  const r = 5.5
  const c = 2 * Math.PI * r
  const offset = c * (1 - pct / 100)
  return h(
    'svg',
    {
      width: 15,
      height: 15,
      viewBox: '0 0 16 16',
      fill: 'none',
      'aria-hidden': 'true',
      className: done ? 'prism-ring-svg is-done' : 'prism-ring-svg',
    },
    h('circle', {
      cx: 8,
      cy: 8,
      r,
      stroke: 'currentColor',
      strokeOpacity: 0.22,
      strokeWidth: 2,
    }),
    h('circle', {
      cx: 8,
      cy: 8,
      r,
      stroke: done ? 'var(--fm-green, #30d158)' : 'var(--fm-accent, #0a84ff)',
      strokeWidth: 2,
      strokeLinecap: 'round',
      strokeDasharray: c.toFixed(2),
      strokeDashoffset: offset.toFixed(2),
      transform: 'rotate(-90 8 8)',
    }),
    done
      ? h('path', {
          d: 'M5.6 8.2l1.6 1.6 3.2-3.4',
          stroke: 'var(--fm-green, #30d158)',
          strokeWidth: 1.5,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        })
      : null,
  )
}

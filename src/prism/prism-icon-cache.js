/**
 * Offscreen HiDPI bitmap cache for the equilateral Prism + continuous dispersed
 * spectrum icon (modeled after `src/supervisor/led-sprite-cache.js`).
 *
 * Geometry & Optics (20x15 virtual canvas):
 * - Strict 60° equilateral triangle (`A(7.7, 2.45)`, `B(2.6, 11.28)`, `C(12.8, 11.28)`)
 *   with subtle Apple-style rounded vertices (`r = 0.7`), crystal sheen & bevel stroke
 * - Horizontal white incident ray entering left slope AB (`dy = 0`)
 * - Strictly downward-angled Snell/Cauchy dispersion exiting right slope AC (`ey > hy` for all `u ∈ [0, 1]`)
 * - Fixed physical wavelength intervals `[bandStart, bandEnd] ∈ [0, 1]` (Top Red -> Bottom Violet),
 *   merging adjacent active lenses seamlessly into one continuous spectral wedge while preserving
 *   true angular separation for non-adjacent wavelengths
 * - `variant: 'badge'` pre-bakes dark contrast drop-shadow directly into the cached PNG bitmap
 *
 * Zero module-level mutable state; every cache instance is owned by `app.js` or tests.
 */
import {
  hexToRgbTuple,
  mergeContiguousSpectrumBands,
  resolveSpectrumBand,
  sortLensesByVisibleSpectrum,
} from './state.js'

// Strict 60° equilateral triangle in 20x15 coordinates (side L = 10.2, height H = 8.833)
export const PRISM_TRIANGLE_PTS = Object.freeze({
  ax: 7.7,
  ay: 2.45,
  bx: 2.6,
  by: 11.28,
  cx: 12.8,
  cy: 11.28,
  inHitY: 6.65,
})

/** Map normalized dispersion coordinate `u ∈ [0, 1]` to right-face exit & far-right end points. */
export function prismDispersionPointAt(u) {
  const { ax, ay, cx, cy } = PRISM_TRIANGLE_PTS
  const clamped = Math.max(0, Math.min(1, Number(u) || 0))
  const faceT = 0.44 + clamped * 0.34
  const hx = ax + (cx - ax) * faceT
  const hy = ay + (cy - ay) * faceT
  const ex = 19.35
  const ey = 7.45 + clamped * 6.25 // Strictly downward-right (`ey > hy` for every `u ∈ [0, 1]`)
  return { hx, hy, ex, ey }
}

function normalizeQuery(query, defaultDpr) {
  const opts = query && typeof query === 'object' ? query : {}
  const variant = opts.variant === 'badge' ? 'badge' : 'toolbar'
  const theme = opts.theme === 'glass' ? 'glass' : 'solid'
  const appearance = opts.appearance === 'light' ? 'light' : 'dark'
  const width = Math.max(12, Math.round(Number(opts.width) || 20))
  const height = Math.max(10, Math.round(Number(opts.height) || 15))
  const rawDpr = opts.dpr !== undefined ? Number(opts.dpr) : Number(defaultDpr)
  const dpr = Number.isFinite(rawDpr) && rawDpr > 0 ? Math.min(4, Math.round(rawDpr * 100) / 100) : 1
  const sorted = sortLensesByVisibleSpectrum(opts.lenses || [])
  const bandKey = sorted
    .map((l) => {
      const b = resolveSpectrumBand(l)
      return `${String((l && l.color) || '').toLowerCase()}@${b.start.toFixed(2)}-${b.end.toFixed(2)}`
    })
    .join(',')
  return { variant, theme, appearance, width, height, dpr, lenses: sorted, bandKey: bandKey || 'none' }
}

/** Deterministic cache key for a Prism spectrum bitmap. */
export function prismIconCacheKey(query) {
  const spec = normalizeQuery(query, 1)
  return `${spec.variant}|${spec.theme}|${spec.appearance}|${spec.width}x${spec.height}|${spec.dpr}|${spec.bandKey}`
}

function drawRoundedEquilateralPrism(ctx, r) {
  const { ax, ay, bx, by, cx, cy } = PRISM_TRIANGLE_PTS
  const pts = [
    [ax, ay],
    [cx, cy],
    [bx, by],
  ]
  ctx.beginPath()
  for (let i = 0; i < 3; i += 1) {
    const pPrev = pts[(i + 2) % 3]
    const pCurr = pts[i]
    const pNext = pts[(i + 1) % 3]
    const midX = (pPrev[0] + pCurr[0]) / 2
    const midY = (pPrev[1] + pCurr[1]) / 2
    if (i === 0) ctx.moveTo(midX, midY)
    ctx.arcTo(pCurr[0], pCurr[1], pNext[0], pNext[1], r)
  }
  ctx.closePath()
}

function renderPrismBitmap(doc, spec) {
  if (!doc || typeof doc.createElement !== 'function') return null
  const { variant, theme, appearance, width, height, dpr, lenses } = spec
  const isLight = appearance === 'light'
  const pad = variant === 'badge' ? 3 : 1
  const totalW = width + pad * 2
  const totalH = height + pad * 2

  const canvas = doc.createElement('canvas')
  if (!canvas || typeof canvas.getContext !== 'function') return null
  canvas.width = Math.max(1, Math.round(totalW * dpr))
  canvas.height = Math.max(1, Math.round(totalH * dpr))
  const ctx = canvas.getContext('2d')
  if (!ctx) return null

  const bandCanvas = doc.createElement('canvas')
  let bctx = null
  if (bandCanvas && typeof bandCanvas.getContext === 'function') {
    bandCanvas.width = canvas.width
    bandCanvas.height = canvas.height
    bctx = bandCanvas.getContext('2d')
  }

  const { ax, ay, bx, by, cx, cy, inHitY } = PRISM_TRIANGLE_PTS
  const inT = (inHitY - ay) / (by - ay)
  const inHitX = ax + (bx - ax) * inT
  const sx = width / 20
  const sy = height / 15
  const groups = mergeContiguousSpectrumBands(lenses)

  ctx.save()
  ctx.scale(dpr, dpr)
  ctx.translate(pad, pad)
  ctx.scale(sx, sy)

  if (variant === 'badge') {
    ctx.shadowColor = isLight ? 'rgba(15, 23, 42, 0.34)' : 'rgba(0, 0, 0, 0.88)'
    ctx.shadowBlur = isLight ? 2.2 : 2.6
    ctx.shadowOffsetX = 0
    ctx.shadowOffsetY = 1
  }

  // 1) Horizontal Incident Beam (white in dark mode, crisp slate-indigo in light mode)
  const incGrad = ctx.createLinearGradient(0.6, inHitY, inHitX, inHitY)
  if (isLight) {
    incGrad.addColorStop(0, 'rgba(71, 85, 105, 0.28)')
    incGrad.addColorStop(1, 'rgba(30, 41, 59, 0.88)')
  } else {
    incGrad.addColorStop(0, 'rgba(248, 250, 252, 0.28)')
    incGrad.addColorStop(1, 'rgba(255, 255, 255, 0.94)')
  }
  ctx.beginPath()
  ctx.moveTo(0.6, inHitY)
  ctx.lineTo(inHitX, inHitY)
  ctx.strokeStyle = incGrad
  ctx.lineWidth = 1.25
  ctx.lineCap = 'round'
  ctx.stroke()

  // 2) Continuous Dispersed Spectral Wedge Bands
  if (bctx && groups.length > 0) {
    for (const grp of groups) {
      const topPt = prismDispersionPointAt(grp.start)
      const botPt = prismDispersionPointAt(grp.end)

      bctx.save()
      bctx.setTransform(1, 0, 0, 1, 0, 0)
      bctx.clearRect(0, 0, bandCanvas.width, bandCanvas.height)
      bctx.scale(dpr, dpr)
      bctx.translate(pad, pad)
      bctx.scale(sx, sy)

      bctx.beginPath()
      bctx.moveTo(topPt.hx - 0.15, topPt.hy)
      bctx.lineTo(topPt.ex, topPt.ey)
      bctx.lineTo(botPt.ex, botPt.ey)
      bctx.lineTo(botPt.hx - 0.15, botPt.hy)
      bctx.closePath()
      bctx.clip()

      const specGrad = bctx.createLinearGradient(17.6, topPt.ey, 17.6, botPt.ey)
      const span = Math.max(0.001, grp.end - grp.start)
      if (grp.items.length === 1) {
        const [rr, gg, bb] = hexToRgbTuple(grp.items[0].color)
        specGrad.addColorStop(0, `rgba(${rr}, ${gg}, ${bb}, 0.88)`)
        specGrad.addColorStop(0.5, grp.items[0].color)
        specGrad.addColorStop(1, `rgba(${rr}, ${gg}, ${bb}, 0.88)`)
      } else {
        for (const item of grp.items) {
          const centerStop = ((item.start + item.end) / 2 - grp.start) / span
          specGrad.addColorStop(Math.max(0, Math.min(1, centerStop)), item.color)
        }
      }
      bctx.fillStyle = specGrad
      bctx.fillRect(topPt.hx - 0.5, Math.min(topPt.hy, topPt.ey) - 1, 20, Math.max(botPt.ey, botPt.hy) + 2)

      // Longitudinal optical feathering
      bctx.globalCompositeOperation = 'destination-in'
      const fadeGrad = bctx.createLinearGradient(topPt.hx, topPt.hy, 19.35, (topPt.ey + botPt.ey) / 2)
      fadeGrad.addColorStop(0, 'rgba(255, 255, 255, 0.96)')
      fadeGrad.addColorStop(0.68, 'rgba(255, 255, 255, 0.82)')
      fadeGrad.addColorStop(1, 'rgba(255, 255, 255, 0.14)')
      bctx.fillStyle = fadeGrad
      bctx.fillRect(0, 0, 21, 16)
      bctx.restore()

      ctx.save()
      ctx.setTransform(1, 0, 0, 1, 0, 0)
      ctx.drawImage(bandCanvas, 0, 0)
      ctx.restore()
    }
  }

  // 3) Apple-style Crystal Equilateral Prism Body & Internal Dispersion Fan
  ctx.save()
  drawRoundedEquilateralPrism(ctx, 0.7)
  const bodyGrad = ctx.createLinearGradient(bx, ay, cx, cy)
  if (isLight) {
    bodyGrad.addColorStop(0, variant === 'badge' ? 'rgba(255, 255, 255, 0.90)' : 'rgba(255, 255, 255, 0.78)')
    bodyGrad.addColorStop(0.55, 'rgba(219, 234, 254, 0.54)')
    bodyGrad.addColorStop(1, 'rgba(191, 219, 254, 0.34)')
  } else {
    bodyGrad.addColorStop(0, theme === 'glass' ? 'rgba(255, 255, 255, 0.30)' : 'rgba(255, 255, 255, 0.22)')
    bodyGrad.addColorStop(0.5, 'rgba(186, 230, 253, 0.10)')
    bodyGrad.addColorStop(1, 'rgba(255, 255, 255, 0.03)')
  }
  ctx.fillStyle = bodyGrad
  ctx.fill()

  ctx.clip()
  ctx.beginPath()
  ctx.moveTo(ax, ay)
  ctx.lineTo(bx, by)
  ctx.lineTo((bx + cx) / 2, by)
  ctx.closePath()
  ctx.fillStyle = isLight ? 'rgba(255, 255, 255, 0.42)' : 'rgba(255, 255, 255, 0.07)'
  ctx.fill()

  if (groups.length === 0) {
    ctx.beginPath()
    ctx.moveTo(inHitX, inHitY)
    ctx.lineTo(10.35, 7.12)
    ctx.strokeStyle = isLight ? 'rgba(51, 65, 85, 0.36)' : 'rgba(255, 255, 255, 0.24)'
    ctx.lineWidth = 0.85
    ctx.stroke()
  } else {
    for (const grp of groups) {
      const topPt = prismDispersionPointAt(grp.start)
      const botPt = prismDispersionPointAt(grp.end)
      const fanGrad = ctx.createLinearGradient(inHitX, inHitY, botPt.hx, botPt.hy)
      if (isLight) {
        fanGrad.addColorStop(0, 'rgba(30, 41, 59, 0.16)')
        fanGrad.addColorStop(1, 'rgba(0, 122, 255, 0.20)')
      } else {
        fanGrad.addColorStop(0, 'rgba(255, 255, 255, 0.44)')
        fanGrad.addColorStop(1, 'rgba(255, 255, 255, 0.13)')
      }
      ctx.beginPath()
      ctx.moveTo(inHitX, inHitY)
      ctx.lineTo(topPt.hx, topPt.hy)
      ctx.lineTo(botPt.hx, botPt.hy)
      ctx.closePath()
      ctx.fillStyle = fanGrad
      ctx.fill()
    }
  }
  ctx.restore()

  // Crisp crystal bevel outline
  drawRoundedEquilateralPrism(ctx, 0.7)
  const edgeGrad = ctx.createLinearGradient(bx, ay, cx, cy)
  if (isLight) {
    edgeGrad.addColorStop(0, 'rgba(15, 23, 42, 0.88)')
    edgeGrad.addColorStop(0.58, 'rgba(51, 65, 85, 0.82)')
    edgeGrad.addColorStop(1, 'rgba(71, 85, 105, 0.76)')
  } else {
    edgeGrad.addColorStop(0, 'rgba(255, 255, 255, 0.96)')
    edgeGrad.addColorStop(0.58, 'rgba(226, 232, 240, 0.82)')
    edgeGrad.addColorStop(1, 'rgba(186, 198, 218, 0.72)')
  }
  ctx.strokeStyle = edgeGrad
  ctx.lineWidth = isLight ? 1.3 : 1.25
  ctx.lineJoin = 'round'
  ctx.stroke()

  ctx.restore()

  const url = typeof canvas.toDataURL === 'function' ? canvas.toDataURL('image/png') : null
  if (!url) return null

  return {
    key: `${variant}|${theme}|${appearance}|${width}x${height}|${dpr}|${spec.bandKey}`,
    url,
    displayW: totalW,
    displayH: totalH,
    pad,
  }
}

/**
 * Create an instance-scoped LRU bitmap cache for Prism spectrum icons.
 *
 * @param {{ doc?: Document|null, dpr?: number, maxEntries?: number }} [deps]
 */
export function createPrismIconCache(deps) {
  const options = deps && typeof deps === 'object' ? deps : {}
  const maxEntries = Math.max(8, Math.round(Number(options.maxEntries) || 64))
  const entries = new Map()
  let hits = 0
  let misses = 0

  function resolveDoc() {
    if (options.doc !== undefined) return options.doc
    try {
      return typeof document === 'undefined' ? null : document
    } catch {
      return null
    }
  }

  function resolveDpr() {
    if (options.dpr !== undefined) return options.dpr
    try {
      return typeof window !== 'undefined' && Number(window.devicePixelRatio) > 0 ? window.devicePixelRatio : 1
    } catch {
      return 1
    }
  }

  function get(query) {
    const spec = normalizeQuery(query, resolveDpr())
    const key = `${spec.variant}|${spec.theme}|${spec.appearance}|${spec.width}x${spec.height}|${spec.dpr}|${spec.bandKey}`
    if (entries.has(key)) {
      hits += 1
      const cached = entries.get(key)
      entries.delete(key)
      entries.set(key, cached)
      return cached
    }
    misses += 1
    const rendered = renderPrismBitmap(resolveDoc(), spec)
    if (!rendered) return null
    if (entries.size >= maxEntries) {
      const oldestKey = entries.keys().next().value
      if (oldestKey !== undefined) entries.delete(oldestKey)
    }
    entries.set(key, rendered)
    return rendered
  }

  return {
    get,
    size: () => entries.size,
    stats: () => ({ hits, misses, entries: entries.size }),
    clear: () => {
      entries.clear()
      hits = 0
      misses = 0
    },
  }
}

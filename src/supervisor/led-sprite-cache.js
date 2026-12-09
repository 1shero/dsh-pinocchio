/**
 * Offscreen bitmap sprite cache for subagent capsule LEDs.
 *
 * Pre-renders all 8 LED states × 2 frames (ON / OFF) into one PNG data-URI
 * sprite sheet per `(theme, width, height, dpr, glowBlur, glowAlpha)`. While
 * window size, theme and backdrop remain unchanged, LEDs render from the cached
 * sprite sheet instead of re-rasterizing gradients and outer shadows.
 *
 * Zero module-level mutable state; every cache instance is owned by a
 * `createWorkspacePreview` instance.
 */

export const LED_SPRITE_STATES = Object.freeze([
  'idle',
  'thinking',
  'output',
  'tool',
  'code',
  'pending',
  'running',
  'error',
])

export const LED_GLOW_DEFAULTS = Object.freeze({ blur: 11, alpha: 1 })

const LED_PALETTE = Object.freeze({
  thinking: Object.freeze({ top: '#93c5fd', mid: '#3b82f6', bot: '#1d4ed8', glow: [59, 130, 246] }),
  output: Object.freeze({ top: '#fef3c7', mid: '#fcd38d', bot: '#f59e0b', glow: [245, 158, 11] }),
  tool: Object.freeze({ top: '#ecfccb', mid: '#a3e635', bot: '#65a30d', glow: [132, 204, 22] }),
  code: Object.freeze({ top: '#f3e8ff', mid: '#c084fc', bot: '#7e22ce', glow: [168, 85, 247] }),
  pending: Object.freeze({ top: '#fefce8', mid: '#fde047', bot: '#eab308', glow: [253, 224, 71] }),
  running: Object.freeze({ top: '#bfdbfe', mid: '#60a5fa', bot: '#2563eb', glow: [96, 165, 250] }),
  error: Object.freeze({ top: '#fecaca', mid: '#ef4444', bot: '#991b1b', glow: [239, 68, 68] }),
})

const ROW_OF = Object.freeze(
  LED_SPRITE_STATES.reduce((acc, state, index) => {
    acc[state] = index
    return acc
  }, {}),
)

function normalizeSpec(options) {
  const opts = options && typeof options === 'object' ? options : {}
  const theme = opts.theme === 'solid' ? 'solid' : 'glass'
  const appearance = opts.appearance === 'light' ? 'light' : 'dark'
  const width = Math.max(4, Math.round(Number(opts.width) || 7))
  const height = Math.max(8, Math.round(Number(opts.height) || 14))
  const rawDpr = Number(opts.dpr)
  const dpr = Number.isFinite(rawDpr) && rawDpr > 0 ? Math.min(4, Math.round(rawDpr * 100) / 100) : 1
  const rawBlur = opts.glowBlur === undefined ? LED_GLOW_DEFAULTS.blur : Number(opts.glowBlur)
  const glowBlur = Number.isFinite(rawBlur) && rawBlur >= 0 ? Math.round(rawBlur * 10) / 10 : LED_GLOW_DEFAULTS.blur
  const rawAlpha = opts.glowAlpha === undefined ? LED_GLOW_DEFAULTS.alpha : Number(opts.glowAlpha)
  const glowAlpha =
    Number.isFinite(rawAlpha) && rawAlpha >= 0 ? Math.min(1, Math.round(rawAlpha * 100) / 100) : LED_GLOW_DEFAULTS.alpha
  return { theme, appearance, width, height, dpr, glowBlur, glowAlpha }
}

/** Deterministic cache key for a capsule LED sprite sheet. */
export function ledSpriteCacheKey(options) {
  const spec = normalizeSpec(options)
  return `${spec.theme}|${spec.appearance}|${spec.width}x${spec.height}|${spec.dpr}|${spec.glowBlur}|${spec.glowAlpha}`
}

function capsulePath(ctx, x, y, w, h, r) {
  const radius = Math.min(r, w / 2, h / 2)
  ctx.beginPath()
  ctx.moveTo(x + radius, y)
  ctx.lineTo(x + w - radius, y)
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius)
  ctx.lineTo(x + w, y + h - radius)
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h)
  ctx.lineTo(x + radius, y + h)
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius)
  ctx.lineTo(x, y + radius)
  ctx.quadraticCurveTo(x, y, x + radius, y)
  ctx.closePath()
}

function drawCapsuleFrame(ctx, cx, cy, spec, state, isOn) {
  const s = spec.dpr
  const w = spec.width * s
  const h = spec.height * s
  const x = cx - w / 2
  const y = cy - h / 2
  const pad = (spec.width <= 5 ? 1 : 1.5) * s
  const bw = Math.max(1 * s, w - pad * 2)
  const bh = Math.max(2 * s, h - pad * 2)
  const bx = x + pad
  const by = y + pad
  const radius = Math.max(w, h)

  const isLight = spec.appearance === 'light'

  // Recessed socket base (light anodized bezel in Light mode, dark recessed socket in Dark mode).
  ctx.save()
  capsulePath(ctx, x, y, w, h, radius)
  ctx.fillStyle = isLight
    ? spec.theme === 'glass'
      ? 'rgba(15,23,42,0.11)'
      : 'rgba(15,23,42,0.14)'
    : spec.theme === 'glass'
      ? 'rgba(14,18,28,0.22)'
      : 'rgba(10,12,16,0.52)'
  ctx.fill()
  ctx.lineWidth = Math.max(0.75, s)
  ctx.strokeStyle = isLight
    ? 'rgba(15,23,42,0.18)'
    : spec.theme === 'glass'
      ? 'rgba(255,255,255,0.12)'
      : 'rgba(255,255,255,0.06)'
  ctx.stroke()
  ctx.restore()

  // Bulb body (+ pure outer diffusion when active and ON).
  ctx.save()
  if (!isOn) ctx.globalAlpha = 0.2

  if (state === 'idle') {
    ctx.globalAlpha = (isOn ? 1 : 0.2) * (isLight ? 0.85 : spec.theme === 'glass' ? 0.86 : 0.7)
    const g = ctx.createLinearGradient(0, by, 0, by + bh)
    if (isLight) {
      if (spec.theme === 'glass') {
        g.addColorStop(0, 'rgba(148,163,184,0.72)')
        g.addColorStop(0.58, 'rgba(100,116,139,0.58)')
        g.addColorStop(1, 'rgba(71,85,105,0.5)')
      } else {
        g.addColorStop(0, '#b4bcc8')
        g.addColorStop(0.58, '#8d96a6')
        g.addColorStop(1, '#707a8a')
      }
    } else if (spec.theme === 'glass') {
      g.addColorStop(0, 'rgba(218,224,236,0.34)')
      g.addColorStop(0.6, 'rgba(164,172,188,0.22)')
      g.addColorStop(1, 'rgba(120,128,144,0.18)')
    } else {
      g.addColorStop(0, '#7c7c86')
      g.addColorStop(0.58, '#52525c')
      g.addColorStop(1, '#36363d')
    }
    capsulePath(ctx, bx, by, bw, bh, Math.max(bw, bh))
    ctx.fillStyle = g
    ctx.fill()
    ctx.restore()
    return
  }

  const pal = LED_PALETTE[state] || LED_PALETTE.thinking
  if (isOn && spec.glowBlur > 0 && spec.glowAlpha > 0) {
    const effectiveGlowAlpha = isLight ? Math.round(spec.glowAlpha * 72) / 100 : spec.glowAlpha
    ctx.shadowBlur = spec.glowBlur * s
    ctx.shadowColor = `rgba(${pal.glow[0]},${pal.glow[1]},${pal.glow[2]},${effectiveGlowAlpha})`
    ctx.shadowOffsetX = 0
    ctx.shadowOffsetY = 0
  }

  const grad = ctx.createLinearGradient(0, by, 0, by + bh)
  grad.addColorStop(0, pal.top)
  grad.addColorStop(0.52, pal.mid)
  grad.addColorStop(1, pal.bot)
  capsulePath(ctx, bx, by, bw, bh, Math.max(bw, bh))
  ctx.fillStyle = grad
  ctx.fill()

  // Sleek vertical specular highlight (only on active non-idle bulbs).
  ctx.shadowBlur = 0
  ctx.shadowColor = 'transparent'
  const rx = bx + bw * 0.22
  const ry = by + bh * 0.09
  const rw = Math.max(0.8 * s, bw * 0.24)
  const rh = Math.max(1.5 * s, bh * 0.42)
  const refGrad = ctx.createLinearGradient(0, ry, 0, ry + rh)
  refGrad.addColorStop(0, 'rgba(255,255,255,0.46)')
  refGrad.addColorStop(1, 'rgba(255,255,255,0.04)')
  capsulePath(ctx, rx, ry, rw, rh, Math.max(rw, rh))
  ctx.fillStyle = refGrad
  ctx.fill()
  ctx.restore()
}

function renderSpriteSheet(doc, spec) {
  if (!doc || typeof doc.createElement !== 'function') return null
  const canvas = doc.createElement('canvas')
  if (!canvas || typeof canvas.getContext !== 'function') return null
  const ctx = canvas.getContext('2d')
  if (!ctx) return null

  const pad = Math.max(14, Math.ceil(spec.glowBlur * 1.6))
  const cellW = spec.width + pad * 2
  const cellH = spec.height + pad * 2
  const sheetW = cellW * 2
  const sheetH = cellH * LED_SPRITE_STATES.length

  canvas.width = Math.max(1, Math.round(sheetW * spec.dpr))
  canvas.height = Math.max(1, Math.round(sheetH * spec.dpr))
  if (typeof ctx.clearRect === 'function') {
    ctx.clearRect(0, 0, canvas.width, canvas.height)
  }

  for (let row = 0; row < LED_SPRITE_STATES.length; row += 1) {
    const state = LED_SPRITE_STATES[row]
    const cy = (row * cellH + cellH / 2) * spec.dpr
    drawCapsuleFrame(ctx, (cellW / 2) * spec.dpr, cy, spec, state, true)
    drawCapsuleFrame(ctx, (cellW + cellW / 2) * spec.dpr, cy, spec, state, false)
  }

  const url = typeof canvas.toDataURL === 'function' ? canvas.toDataURL('image/png') : null
  canvas.width = 0
  canvas.height = 0
  if (!url) return null

  return {
    key: ledSpriteCacheKey(spec),
    theme: spec.theme,
    appearance: spec.appearance,
    width: spec.width,
    height: spec.height,
    dpr: spec.dpr,
    pad,
    cellW,
    cellH,
    sheetW,
    sheetH,
    url,
    rowOf: ROW_OF,
  }
}

/**
 * Create an instance-scoped LRU sprite cache for workspace LED capsules.
 *
 * @param {{ doc?: Document|null, dpr?: number, maxEntries?: number }} [deps]
 */
export function createLedSpriteCache(deps) {
  const options = deps && typeof deps === 'object' ? deps : {}
  const maxEntries = Math.max(4, Math.round(Number(options.maxEntries) || 24))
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

  function get(query) {
    const spec = normalizeSpec(
      Object.assign({}, query || {}, {
        dpr:
          query && query.dpr !== undefined
            ? query.dpr
            : options.dpr !== undefined
              ? options.dpr
              : typeof window !== 'undefined' && Number(window.devicePixelRatio) > 0
                ? window.devicePixelRatio
                : 1,
      }),
    )
    const key = ledSpriteCacheKey(spec)
    if (entries.has(key)) {
      hits += 1
      const cached = entries.get(key)
      entries.delete(key)
      entries.set(key, cached)
      return cached
    }
    misses += 1
    const sprite = renderSpriteSheet(resolveDoc(), spec)
    if (!sprite) return null
    if (entries.size >= maxEntries) {
      const oldestKey = entries.keys().next().value
      if (oldestKey !== undefined) entries.delete(oldestKey)
    }
    entries.set(key, sprite)
    return sprite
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

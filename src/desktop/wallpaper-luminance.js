// Wallpaper brightness sampling (preset lookup + 24x24 offscreen canvas)
// and lazy CSS chunk lifecycle controller (`theme-light` & `ui-overlays`).
// Layer 2 module: zero module-level mutable state.
import { isBrightRgb } from '../core/appearance-state.js'

const PRESET_RGB = Object.freeze([
  Object.freeze([24, 46, 82]), // preset 0: 午夜星湾
  Object.freeze([18, 52, 62]), // preset 1: 极光松林
  Object.freeze([48, 30, 68]), // preset 2: 落日暮霞
  Object.freeze([220, 232, 248]), // preset 3: 清晨晴空
  Object.freeze([238, 224, 230]), // preset 4: 霞光云海
  Object.freeze([224, 244, 242]), // preset 5: 冰川薄荷
])

/** Check whether a built-in gradient wallpaper preset is visually bright. */
export function presetWallpaperIsBright(presetIndex, dimPercent = 0) {
  const rgb = PRESET_RGB[Number(presetIndex) || 0] || PRESET_RGB[0]
  return isBrightRgb(rgb[0], rgb[1], rgb[2], dimPercent)
}

/**
 * Sample a custom wallpaper URL via a 24x24 offscreen canvas to determine
 * whether desktop labels need bright-wallpaper auto-contrast.
 * Safely resolves to `false` in Node or when image decoding/canvas fails.
 */
export function sampleWallpaperLuminance(url, dimPercent = 0) {
  if (!url || typeof document === 'undefined' || typeof Image === 'undefined') {
    return Promise.resolve(false)
  }
  return new Promise((resolve) => {
    const img = new Image()
    img.crossOrigin = 'anonymous'
    const done = (value) => {
      img.onload = null
      img.onerror = null
      resolve(Boolean(value))
    }
    img.onload = () => {
      try {
        const canvas = document.createElement('canvas')
        canvas.width = 24
        canvas.height = 24
        const ctx = canvas.getContext('2d')
        if (!ctx) return done(false)
        ctx.drawImage(img, 0, 0, 24, 24)
        const data = ctx.getImageData(0, 0, 24, 24).data
        let r = 0
        let g = 0
        let b = 0
        const count = data.length / 4
        if (!(count > 0)) return done(false)
        for (let i = 0; i < data.length; i += 4) {
          r += data[i]
          g += data[i + 1]
          b += data[i + 2]
        }
        done(isBrightRgb(r / count, g / count, b / count, dimPercent))
      } catch {
        done(false)
      }
    }
    img.onerror = () => done(false)
    img.src = String(url)
  })
}

/**
 * Factory-scoped controller managing lazy `theme-light` and `ui-overlays` CSS chunks.
 * Guarantees Light Mode CSS mounts on demand and unmounts cleanly on return to Dark Mode,
 * while tolerating transient chunk fetch failures without unhandled rejections.
 */
export function createThemeChunkController(deps) {
  const loadChunk = typeof (deps && deps.loadChunk) === 'function' ? deps.loadChunk : async () => null
  const mountChunkStyle = typeof (deps && deps.mountChunkStyle) === 'function' ? deps.mountChunkStyle : () => {}
  const unmountChunkStyle = typeof (deps && deps.unmountChunkStyle) === 'function' ? deps.unmountChunkStyle : () => {}

  let lightSeq = 0
  let overlaysMounted = false
  let overlaysPromise = null

  async function syncAppearance(effectiveAppearance) {
    lightSeq += 1
    const seq = lightSeq
    if (effectiveAppearance !== 'light') {
      unmountChunkStyle('theme-light')
      return { ok: true, mounted: false }
    }
    try {
      const mod = await loadChunk('theme-light')
      if (seq !== lightSeq) return { ok: true, stale: true }
      const css = mod && typeof mod.LIGHT_THEME_CSS === 'string' ? mod.LIGHT_THEME_CSS : ''
      if (css) mountChunkStyle('theme-light', css)
      return { ok: Boolean(css), mounted: Boolean(css) }
    } catch (error) {
      return { ok: false, mounted: false, error: String((error && error.message) || error || 'load failed') }
    }
  }

  async function ensureOverlaysCss() {
    if (overlaysMounted) return { ok: true, mounted: true }
    if (overlaysPromise) return overlaysPromise
    overlaysPromise = Promise.resolve()
      .then(() => loadChunk('ui-overlays'))
      .then((mod) => {
        const css = mod && typeof mod.OVERLAYS_CSS === 'string' ? mod.OVERLAYS_CSS : ''
        if (css) {
          mountChunkStyle('ui-overlays', css)
          overlaysMounted = true
          return { ok: true, mounted: true }
        }
        return { ok: false, mounted: false }
      })
      .catch((error) => ({
        ok: false,
        mounted: false,
        error: String((error && error.message) || error || 'load failed'),
      }))
      .finally(() => {
        overlaysPromise = null
      })
    return overlaysPromise
  }

  function reset() {
    lightSeq += 1
    overlaysMounted = false
    overlaysPromise = null
  }

  return { syncAppearance, ensureOverlaysCss, reset }
}

// Pure wallpaper preset definitions, localStorage first-paint mirror and CSS
// presentation calculation. Zero module-level mutable state.
import {
  WALLPAPER_DIM,
  WALLPAPER_PRESET_COUNT,
  clampWallpaperDim,
  clampWallpaperPreset,
  sanitizeWallpaperId,
  sanitizeWallpaperSetting,
} from '../core/settings-schema.js'

export const WALLPAPER_STORAGE_KEY = 'fm.wallpaper.v1'
export const LEGACY_WALLPAPER_KEY = 'dsh-file-manager.wallpaper'
export const WALLPAPER_MAX_BYTES = 20 * 1024 * 1024
export const WALLPAPER_ACCEPT =
  'image/png,image/jpeg,image/webp,image/gif,image/bmp,image/avif,.png,.jpg,.jpeg,.webp,.gif,.bmp,.avif'
export const WALLPAPER_ROUTE_PREFIX = '/api/pinocchio/wallpaper?id='

export const WALLPAPER_PRESETS = Object.freeze([
  Object.freeze({
    index: 0,
    id: 'preset-0',
    name: '深海蓝',
    cssClass: 'fm-wall-0',
    background: 'radial-gradient(1200px 720px at 18% -10%,#2f558f 0%,#16233a 55%,#0b1220 100%)',
  }),
  Object.freeze({
    index: 1,
    id: 'preset-1',
    name: '极夜青',
    cssClass: 'fm-wall-1',
    background: 'linear-gradient(140deg,#10233b 0%,#1f4062 45%,#0a1120 100%)',
  }),
  Object.freeze({
    index: 2,
    id: 'preset-2',
    name: '星云紫',
    cssClass: 'fm-wall-2',
    background: 'radial-gradient(900px 620px at 82% 6%,#57305f 0%,#251a34 58%,#110d1b 100%)',
  }),
])

/** Build the authenticated Host GET URL for a stored custom wallpaper id. */
export function wallpaperUrlFor(id) {
  const safe = sanitizeWallpaperId(id)
  return safe ? WALLPAPER_ROUTE_PREFIX + encodeURIComponent(safe) : ''
}

/**
 * Load the synchronous first-paint wallpaper mirror from localStorage.
 * Migrates the legacy integer `dsh-file-manager.wallpaper` key when the v1 key
 * is absent.
 */
export function loadWallpaperMirror(storage) {
  if (!storage || typeof storage.getItem !== 'function') {
    return sanitizeWallpaperSetting(null)
  }
  try {
    const raw = storage.getItem(WALLPAPER_STORAGE_KEY)
    if (raw) return sanitizeWallpaperSetting(JSON.parse(raw))
  } catch {
    /* Fall through to legacy migration. */
  }
  try {
    const legacy = storage.getItem(LEGACY_WALLPAPER_KEY)
    if (legacy !== null && legacy !== '') {
      const num = Number(legacy)
      if (Number.isFinite(num) && num >= 0) {
        return sanitizeWallpaperSetting({
          kind: 'preset',
          preset: Math.floor(num) % WALLPAPER_PRESET_COUNT,
          customId: '',
          dim: WALLPAPER_DIM.default,
        })
      }
    }
  } catch {
    /* Storage is optional. */
  }
  return sanitizeWallpaperSetting(null)
}

/** Persist the wallpaper mirror to localStorage (best-effort). */
export function saveWallpaperMirror(storage, config) {
  if (!storage || typeof storage.setItem !== 'function') return false
  const clean = sanitizeWallpaperSetting(config)
  try {
    storage.setItem(WALLPAPER_STORAGE_KEY, JSON.stringify(clean))
    if (clean.kind === 'preset') {
      storage.setItem(LEGACY_WALLPAPER_KEY, String(clean.preset))
    }
    return true
  } catch {
    return false
  }
}

/**
 * Compute `.fm-root` wallpaper class and inline background style.
 *
 * Background dimming is applied via CSS layered `background-image` directly on
 * `.fm-root` so no extra DOM overlay interferes with glass `backdrop-filter`
 * sampling (pitfalls #23/#24).
 */
export function wallpaperRootPresentation(rawConfig, customItems, listLoaded) {
  const config = sanitizeWallpaperSetting(rawConfig)
  const dim = clampWallpaperDim(config.dim)
  const alpha = dim > 0 ? (dim / 100).toFixed(2) : ''
  const scrim = alpha ? 'linear-gradient(rgba(0,0,0,' + alpha + '),rgba(0,0,0,' + alpha + '))' : ''

  const list = Array.isArray(customItems) ? customItems : []
  const customMatched =
    config.kind === 'custom' && config.customId
      ? !listLoaded || list.some((item) => item && item.id === config.customId)
      : false

  if (customMatched) {
    const found = list.find((item) => item && item.id === config.customId)
    const url = (found && found.url) || wallpaperUrlFor(config.customId)
    const bgImage = scrim ? scrim + ', url("' + url + '")' : 'url("' + url + '")'
    return {
      activeKind: 'custom',
      activePreset: config.preset,
      activeCustomId: config.customId,
      dim,
      wallClass: 'fm-wall-custom',
      style: {
        backgroundColor: '#0b1220',
        backgroundImage: bgImage,
        backgroundSize: 'cover',
        backgroundPosition: 'center center',
        backgroundRepeat: 'no-repeat',
      },
    }
  }

  const presetIndex = clampWallpaperPreset(config.preset)
  const preset = WALLPAPER_PRESETS[presetIndex] || WALLPAPER_PRESETS[0]
  return {
    activeKind: 'preset',
    activePreset: presetIndex,
    activeCustomId: '',
    dim,
    wallClass: preset.cssClass,
    style: scrim ? { backgroundImage: scrim + ', ' + preset.background } : undefined,
  }
}

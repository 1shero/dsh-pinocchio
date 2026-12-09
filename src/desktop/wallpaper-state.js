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
    name: '午夜星湾',
    cssClass: 'fm-wall-0',
    background:
      'radial-gradient(1150px 760px at 16% 10%,rgba(56,118,214,.62) 0%,rgba(28,58,118,.34) 42%,transparent 72%),radial-gradient(920px 680px at 86% 24%,rgba(20,164,178,.42) 0%,rgba(16,74,104,.22) 48%,transparent 76%),radial-gradient(960px 620px at 56% 96%,rgba(109,62,186,.34) 0%,transparent 72%),linear-gradient(155deg,#0d172e 0%,#091122 52%,#060a14 100%)',
  }),
  Object.freeze({
    index: 1,
    id: 'preset-1',
    name: '极光松林',
    cssClass: 'fm-wall-1',
    background:
      'radial-gradient(1100px 680px at 22% 16%,rgba(34,197,168,.44) 0%,rgba(15,118,110,.26) 44%,transparent 74%),radial-gradient(960px 640px at 80% 12%,rgba(59,130,246,.38) 0%,rgba(29,78,138,.18) 48%,transparent 76%),radial-gradient(1040px 620px at 52% 94%,rgba(16,88,96,.38) 0%,transparent 74%),linear-gradient(160deg,#0a1d24 0%,#08141c 50%,#050b10 100%)',
  }),
  Object.freeze({
    index: 2,
    id: 'preset-2',
    name: '落日暮霞',
    cssClass: 'fm-wall-2',
    background:
      'radial-gradient(980px 640px at 78% 18%,rgba(236,72,153,.46) 0%,rgba(147,51,234,.28) 44%,transparent 74%),radial-gradient(920px 620px at 18% 76%,rgba(249,115,22,.34) 0%,rgba(190,24,93,.2) 45%,transparent 74%),radial-gradient(1060px 680px at 28% 8%,rgba(79,70,229,.42) 0%,transparent 72%),linear-gradient(150deg,#1a1030 0%,#130b24 54%,#0a0714 100%)',
  }),
  Object.freeze({
    index: 3,
    id: 'preset-3',
    name: '清晨晴空',
    cssClass: 'fm-wall-3',
    background:
      'radial-gradient(960px 620px at 14% 12%,rgba(255,255,255,.92) 0%,rgba(224,242,254,.68) 42%,transparent 74%),radial-gradient(880px 620px at 86% 18%,rgba(186,230,253,.86) 0%,rgba(147,197,253,.46) 46%,transparent 76%),radial-gradient(1100px 600px at 52% 96%,rgba(165,180,252,.7) 0%,rgba(196,181,253,.36) 52%,transparent 78%),linear-gradient(155deg,#e0f2fe 0%,#dbeafe 44%,#ede9fe 78%,#f5f3ff 100%)',
  }),
  Object.freeze({
    index: 4,
    id: 'preset-4',
    name: '霞光云海',
    cssClass: 'fm-wall-4',
    background:
      'radial-gradient(920px 580px at 18% 16%,rgba(255,237,213,.94) 0%,rgba(254,215,170,.58) 44%,transparent 74%),radial-gradient(860px 560px at 84% 22%,rgba(251,207,232,.78) 0%,rgba(244,114,182,.26) 48%,transparent 76%),radial-gradient(980px 620px at 56% 88%,rgba(147,197,253,.76) 0%,rgba(56,189,248,.38) 48%,transparent 78%),linear-gradient(145deg,#fff7ed 0%,#fce7f3 44%,#dbeafe 100%)',
  }),
  Object.freeze({
    index: 5,
    id: 'preset-5',
    name: '冰川薄荷',
    cssClass: 'fm-wall-5',
    background:
      'radial-gradient(920px 640px at 22% 14%,rgba(236,253,245,.95) 0%,rgba(167,243,208,.56) 45%,transparent 75%),radial-gradient(860px 600px at 82% 82%,rgba(186,230,253,.88) 0%,rgba(103,232,249,.42) 48%,transparent 76%),linear-gradient(160deg,#f0fdf4 0%,#e0f2fe 52%,#e0e7ff 100%)',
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

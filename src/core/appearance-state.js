/**
 * Pure Layer-0 desktop appearance, reduced-motion, window-persistence and
 * wallpaper brightness helpers. Zero DOM access, zero module-level mutable state.
 */

export const APPEARANCE_KEY = 'fm.appearance.v1'
export const APPEARANCE_MODES = Object.freeze(['dark', 'light', 'system'])
export const DEFAULT_APPEARANCE_MODE = 'dark'

export const REDUCED_MOTION_KEY = 'fm.reduced-motion.v1'
export const REDUCED_MOTION_MODES = Object.freeze(['auto', 'on', 'off'])
export const DEFAULT_REDUCED_MOTION_MODE = 'auto'

export const PERSIST_WINDOWS_KEY = 'fm.persist-windows.v1'

export const GRID_ZOOM_DESKTOP_KEY = 'fm.grid-zoom.desktop.v1'
export const GRID_ZOOM_WINDOW_KEY = 'fm.grid-zoom.window.v1'
export const DEFAULT_GRID_ZOOM_IDX = 1
export const GRID_ZOOM_LEVELS = Object.freeze([
  Object.freeze({ idx: 0, ico: 44, cellW: 78, cellH: 88, label: '紧凑' }),
  Object.freeze({ idx: 1, ico: 56, cellW: 94, cellH: 102, label: '标准' }),
  Object.freeze({ idx: 2, ico: 72, cellW: 112, cellH: 120, label: '大图标' }),
  Object.freeze({ idx: 3, ico: 96, cellW: 136, cellH: 146, label: '超大' }),
])

/** Coerce any persisted value to a supported appearance mode. */
export function sanitizeAppearanceMode(value) {
  return value === 'light' || value === 'system' ? value : DEFAULT_APPEARANCE_MODE
}

export function loadAppearanceMode(storage) {
  if (!storage || typeof storage.getItem !== 'function') return DEFAULT_APPEARANCE_MODE
  try {
    return sanitizeAppearanceMode(storage.getItem(APPEARANCE_KEY))
  } catch {
    return DEFAULT_APPEARANCE_MODE
  }
}

export function saveAppearanceMode(storage, mode) {
  if (!storage || typeof storage.setItem !== 'function') return false
  try {
    storage.setItem(APPEARANCE_KEY, sanitizeAppearanceMode(mode))
    return true
  } catch {
    return false
  }
}

/** Resolve 'dark' | 'light' from the configured mode and OS light preference. */
export function resolveEffectiveAppearance(mode, osPrefersLight = false) {
  const safe = sanitizeAppearanceMode(mode)
  if (safe === 'system') return osPrefersLight === true ? 'light' : 'dark'
  return safe
}

/** Coerce any persisted value to a supported reduced-motion mode. */
export function sanitizeReducedMotionMode(value) {
  if (value === true || value === 'on' || value === '1') return 'on'
  if (value === false || value === 'off' || value === '0') return 'off'
  return DEFAULT_REDUCED_MOTION_MODE
}

export function loadReducedMotionMode(storage) {
  if (!storage || typeof storage.getItem !== 'function') return DEFAULT_REDUCED_MOTION_MODE
  try {
    const raw = storage.getItem(REDUCED_MOTION_KEY)
    if (raw === null || raw === '') return DEFAULT_REDUCED_MOTION_MODE
    return sanitizeReducedMotionMode(raw)
  } catch {
    return DEFAULT_REDUCED_MOTION_MODE
  }
}

export function saveReducedMotionMode(storage, mode) {
  if (!storage || typeof storage.setItem !== 'function') return false
  try {
    storage.setItem(REDUCED_MOTION_KEY, sanitizeReducedMotionMode(mode))
    return true
  } catch {
    return false
  }
}

/** Resolve whether motion should be reduced given user preference and OS setting. */
export function resolveReducedMotion(mode, osPrefersReduced = false) {
  const safe = sanitizeReducedMotionMode(mode)
  if (safe === 'on') return true
  if (safe === 'off') return false
  return osPrefersReduced === true
}

/** Whether window layout persistence across reloads is enabled (default true). */
export function loadPersistWindows(storage) {
  if (!storage || typeof storage.getItem !== 'function') return true
  try {
    const raw = storage.getItem(PERSIST_WINDOWS_KEY)
    if (raw === null || raw === '') return true
    return raw !== '0' && raw !== 'false'
  } catch {
    return true
  }
}

export function savePersistWindows(storage, enabled) {
  if (!storage || typeof storage.setItem !== 'function') return false
  try {
    storage.setItem(PERSIST_WINDOWS_KEY, enabled === false ? '0' : '1')
    return true
  } catch {
    return false
  }
}

/**
 * Determine whether an average RGB wallpaper sample (after applying optional
 * dimming overlay percentage 0..60) is visually bright using Rec.709 luminance.
 */
export function isBrightRgb(r, g, b, dimPercent = 0) {
  const nr = Number(r)
  const ng = Number(g)
  const nb = Number(b)
  if (!Number.isFinite(nr) || !Number.isFinite(ng) || !Number.isFinite(nb)) return false
  const rawDim = Number(dimPercent)
  const dim = Number.isFinite(rawDim) ? Math.max(0, Math.min(60, rawDim)) : 0
  const scale = 1 - dim / 100
  const lum = (0.2126 * nr + 0.7152 * ng + 0.0722 * nb) * scale
  return lum >= 168
}

/** Clamp a grid zoom level index into [0, GRID_ZOOM_LEVELS.length - 1]. */
export function sanitizeGridZoomIdx(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return DEFAULT_GRID_ZOOM_IDX
  return Math.max(0, Math.min(GRID_ZOOM_LEVELS.length - 1, Math.round(n)))
}

export function loadGridZoomIdx(storage, key = GRID_ZOOM_WINDOW_KEY) {
  if (!storage || typeof storage.getItem !== 'function') return DEFAULT_GRID_ZOOM_IDX
  try {
    const raw = storage.getItem(key)
    if (raw === null || raw === '') return DEFAULT_GRID_ZOOM_IDX
    return sanitizeGridZoomIdx(raw)
  } catch {
    return DEFAULT_GRID_ZOOM_IDX
  }
}

export function saveGridZoomIdx(storage, key, idx) {
  if (!storage || typeof storage.setItem !== 'function') return false
  try {
    storage.setItem(key, String(sanitizeGridZoomIdx(idx)))
    return true
  } catch {
    return false
  }
}

export function gridZoomMetrics(idx) {
  return GRID_ZOOM_LEVELS[sanitizeGridZoomIdx(idx)]
}

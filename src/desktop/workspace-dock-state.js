// Pure persistence and geometry helpers for the floating/docked workspace dock.
// Zero module-level mutable state; no DOM or React dependencies.

export const WORKSPACE_DOCK_KEY = 'fm.workspace-dock.v1'
export const WORKSPACE_DOCK_WIDTH = 264
export const WORKSPACE_DOCK_MIN_HEIGHT = 120
export const WORKSPACE_DOCK_MAX_HEIGHT = 560
export const WORKSPACE_DOCK_DEFAULT_HEIGHT = 220
export const WORKSPACE_DOCK_MARGIN = 12

export const DEFAULT_WORKSPACE_DOCK = Object.freeze({
  x: null,
  y: null,
  height: WORKSPACE_DOCK_DEFAULT_HEIGHT,
  open: true,
  paths: true,
  docked: false,
})

/** Clamp dock height into the supported [120, 560] px range. */
export function clampDockHeight(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return WORKSPACE_DOCK_DEFAULT_HEIGHT
  return Math.max(WORKSPACE_DOCK_MIN_HEIGHT, Math.min(WORKSPACE_DOCK_MAX_HEIGHT, Math.round(value)))
}

/** Normalize persisted workspace dock preferences, falling back on corrupt fields. */
export function sanitizeWorkspaceDockState(raw) {
  const source = raw && typeof raw === 'object' ? raw : {}
  const hasX = typeof source.x === 'number' && Number.isFinite(source.x) && source.x >= 0
  const hasY = typeof source.y === 'number' && Number.isFinite(source.y) && source.y >= 0
  return {
    x: hasX && hasY ? Math.round(source.x) : null,
    y: hasX && hasY ? Math.round(source.y) : null,
    height: clampDockHeight(source.height),
    open: source.open !== false,
    paths: source.paths !== false,
    docked: source.docked === true,
  }
}

/** Load dock state from localStorage; missing or corrupt entries yield defaults. */
export function loadWorkspaceDockState(storage) {
  if (!storage || typeof storage.getItem !== 'function') return Object.assign({}, DEFAULT_WORKSPACE_DOCK)
  try {
    const raw = storage.getItem(WORKSPACE_DOCK_KEY)
    if (!raw) return Object.assign({}, DEFAULT_WORKSPACE_DOCK)
    return sanitizeWorkspaceDockState(JSON.parse(raw))
  } catch {
    return Object.assign({}, DEFAULT_WORKSPACE_DOCK)
  }
}

/** Best-effort write of workspace dock preferences to localStorage. */
export function saveWorkspaceDockState(storage, next) {
  if (!storage || typeof storage.setItem !== 'function') return false
  try {
    const clean = sanitizeWorkspaceDockState(next)
    storage.setItem(WORKSPACE_DOCK_KEY, JSON.stringify(clean))
    return true
  } catch {
    return false
  }
}

/** Keep a floating dock position completely inside the desktop canvas bounds. */
export function clampDockPosition(x, y, bounds) {
  const box = bounds && typeof bounds === 'object' ? bounds : {}
  const canvasWidth = Math.max(0, Number(box.canvasWidth) || 0)
  const canvasHeight = Math.max(0, Number(box.canvasHeight) || 0)
  const width = Math.max(0, Number(box.width) || WORKSPACE_DOCK_WIDTH)
  const height = Math.max(0, Number(box.height) || 0)
  const maxX = Math.max(0, Math.round(canvasWidth - width))
  const maxY = Math.max(0, Math.round(canvasHeight - height))
  const rawX = Number.isFinite(Number(x)) ? Math.round(Number(x)) : 0
  const rawY = Number.isFinite(Number(y)) ? Math.round(Number(y)) : 0
  return {
    x: Math.max(0, Math.min(maxX, rawX)),
    y: Math.max(0, Math.min(maxY, rawY)),
  }
}

/**
 * Resize the dock from its top edge while keeping its bottom edge anchored.
 * Returns `{ top, height }`, clamped both to `[minHeight, maxHeight]` and `top >= 0`.
 */
export function resizeDockFromTop(params) {
  const p = params && typeof params === 'object' ? params : {}
  const startY = Number(p.startY) || 0
  const startTop = Math.max(0, Number(p.startTop) || 0)
  const startHeight = clampDockHeight(Number(p.startHeight))
  const clientY = Number(p.clientY) || 0
  const minHeight = Number(p.minHeight) || WORKSPACE_DOCK_MIN_HEIGHT
  const maxHeight = Number(p.maxHeight) || WORKSPACE_DOCK_MAX_HEIGHT
  const bottomEdge = startTop + startHeight
  const effectiveMax = Math.max(minHeight, Math.min(maxHeight, bottomEdge))
  const desiredHeight = Math.round(startHeight + (startY - clientY))
  const height = Math.max(minHeight, Math.min(effectiveMax, desiredHeight))
  const top = Math.max(0, Math.round(bottomEdge - height))
  return { top, height }
}

/**
 * Resize the dock from its bottom edge while keeping its top edge anchored.
 * Returns `{ top, height }`, clamped both to `[minHeight, maxHeight]` and canvas bottom.
 */
export function resizeDockFromBottom(params) {
  const p = params && typeof params === 'object' ? params : {}
  const startY = Number(p.startY) || 0
  const startTop = Math.max(0, Number(p.startTop) || 0)
  const startHeight = clampDockHeight(Number(p.startHeight))
  const clientY = Number(p.clientY) || 0
  const minHeight = Number(p.minHeight) || WORKSPACE_DOCK_MIN_HEIGHT
  const maxHeight = Number(p.maxHeight) || WORKSPACE_DOCK_MAX_HEIGHT
  const canvasHeight = Number(p.canvasHeight)
  const available =
    Number.isFinite(canvasHeight) && canvasHeight > 0
      ? Math.max(minHeight, Math.floor(canvasHeight - startTop))
      : maxHeight
  const effectiveMax = Math.max(minHeight, Math.min(maxHeight, available))
  const desiredHeight = Math.round(startHeight + (clientY - startY))
  const height = Math.max(minHeight, Math.min(effectiveMax, desiredHeight))
  return { top: Math.round(startTop), height }
}

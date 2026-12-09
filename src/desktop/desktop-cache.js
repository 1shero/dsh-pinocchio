/**
 * Serializable desktop/window view snapshot for the workspace-manager switch.
 *
 * Opening the manager unmounts the desktop icon grid, every file window and the
 * floating workspace panel. The live store keeps the canonical `panelState` and
 * the window records (sessions/AI units are not destroyed), but the list content
 * and preview payloads of those windows are deliberately detached so the
 * manager is a real view switch rather than an opaque overlay.
 *
 * This module owns the part that survives a remount: a small, whitelisted JSON
 * snapshot written to localStorage under `fm.desktop-cache.v1`.
 *
 * What is cached:
 *   - desktop path, focus, selection/anchor;
 *   - per-window chrome: id/kind/path/title/geometry, view + sort, navigation
 *     history, maximized/restore geometry, independent/parent, preview path.
 *
 * What is NOT cached (and why):
 *   - `entries`, `previewData`, `previewPdfUrl`: potentially large payloads and
 *     object URLs. The cached window keeps `path`/`previewPath`, and the app
 *     reloads the directory and preview through the normal RPC on restore;
 *   - composer/drafts, error text and panel/AI state: they stay in the live
 *     store; `panelState` is never part of the snapshot.
 */
import { topStackedWindow } from '../windows/window-stack.js'
import { isValidTileZone } from '../windows/window-tiling.js'
import { sanitizePersistedTabs, syncActiveTabFromWindow } from '../files/tabs-state.js'

export const DESKTOP_CACHE_KEY = 'fm.desktop-cache.v1'
export const DESKTOP_CACHE_VERSION = 1
export const DESKTOP_CACHE_RELOAD = Object.freeze(['entries', 'preview'])

const DESKTOP_CACHE_MAX_HISTORY = 200

function cacheText(value) {
  return value === undefined || value === null ? '' : String(value)
}

function cacheInt(value) {
  const number = Number(value)
  return Number.isFinite(number) ? Math.round(number) : 0
}

function cacheBool(value) {
  return value === true
}

function cacheStringList(value) {
  if (!Array.isArray(value)) return []
  return value.filter((item) => typeof item === 'string' && item.length > 0).slice(0, DESKTOP_CACHE_MAX_HISTORY)
}

function cacheGeometry(value) {
  if (!value || typeof value !== 'object') return null
  return {
    x: cacheInt(value.x),
    y: cacheInt(value.y),
    w: Math.max(0, cacheInt(value.w)),
    h: Math.max(0, cacheInt(value.h)),
  }
}

function cacheWindowParent(value) {
  if (value === undefined || value === null || value === '') return null
  return String(value)
}

function cacheTileZone(value) {
  return isValidTileZone(value) ? value : null
}

function cachePanelSummary(value) {
  if (!value || typeof value !== 'object') return null
  const rawOrder = Array.isArray(value.order) ? value.order : ['ai', 'files', 'preview']
  const order = []
  for (const id of rawOrder) {
    if ((id === 'ai' || id === 'files' || id === 'preview') && order.indexOf(id) < 0) order.push(id)
  }
  for (const id of ['ai', 'files', 'preview']) if (order.indexOf(id) < 0) order.push(id)
  const rawHidden = value.hidden && typeof value.hidden === 'object' ? value.hidden : {}
  const rawWidths = value.widths && typeof value.widths === 'object' ? value.widths : {}
  return {
    order,
    hidden: {
      ai: rawHidden.ai !== false,
      files: rawHidden.files === true,
      preview: rawHidden.preview !== false,
    },
    widths: {
      ai: Math.max(0, cacheInt(rawWidths.ai)),
      files: Math.max(0, cacheInt(rawWidths.files)),
      preview: Math.max(0, cacheInt(rawWidths.preview)),
    },
  }
}

/** Clamp a persisted window's geometry cleanly into a post-refresh viewport. */
export function clampWindowToCanvas(win, canvasRect) {
  if (!win || typeof win !== 'object') return { x: 40, y: 40, w: 680, h: 460 }
  const cw = Math.round(Number(canvasRect && (canvasRect.width || canvasRect.w)) || 0)
  const ch = Math.round(Number(canvasRect && (canvasRect.height || canvasRect.h)) || 0)
  const rawW = Math.max(360, cacheInt(win.w) || 680)
  const rawH = Math.max(220, cacheInt(win.h) || 460)
  if (!(cw > 0) || !(ch > 0)) {
    return { x: Math.max(0, cacheInt(win.x)), y: Math.max(0, cacheInt(win.y)), w: rawW, h: rawH }
  }
  const w = Math.min(Math.max(360, cw - 16), rawW)
  const h = Math.min(Math.max(220, ch - 16), rawH)
  const x = Math.max(0, Math.min(Math.max(0, cw - w), cacheInt(win.x)))
  const y = Math.max(0, Math.min(Math.max(0, ch - h), cacheInt(win.y)))
  return { x, y, w, h }
}

function cacheColumnWidths(value) {
  if (!value || typeof value !== 'object') return null
  const out = {}
  let count = 0
  for (const key of Object.keys(value)) {
    if (count >= 32) break
    const w = cacheInt(value[key])
    if (w >= 140 && w <= 380) {
      out[key] = w
      count += 1
    }
  }
  return count > 0 ? out : null
}

/**
 * Whitelisted chrome of one window record. No entries/preview/composer/panel
 * payloads can leak in, which is asserted by the Node smoke test.
 */
export function snapshotWindow(win, panelSummaryOverride) {
  if (!win || typeof win !== 'object' || !win.id) return null
  const path = cacheText(win.path)
  const summary = cachePanelSummary(panelSummaryOverride || win.panelSummary)
  const viewMode = win.viewMode === 'list' ? 'list' : win.viewMode === 'column' ? 'column' : 'grid'
  const base = {
    id: String(win.id),
    kind: win.kind === 'trash' ? 'trash' : 'folder',
    path,
    title: cacheText(win.title),
    x: cacheInt(win.x),
    y: cacheInt(win.y),
    w: Math.max(0, cacheInt(win.w)),
    h: Math.max(0, cacheInt(win.h)),
    viewMode,
    sortKey: cacheText(win.sortKey) || 'name',
    sortDir: win.sortDir === 'desc' ? 'desc' : 'asc',
    dirsFirst: win.dirsFirst !== false,
    dirsFirstPinned: cacheBool(win.dirsFirstPinned),
    independent: cacheBool(win.independent),
    parent: cacheWindowParent(win.parent),
    maximized: cacheBool(win.maximized),
    minimized: cacheBool(win.minimized),
    tile: cacheTileZone(win.tile),
    sidebarExpanded: cacheBool(win.sidebarExpanded),
    restore: cacheGeometry(win.restore),
    sizeEpoch: Math.max(0, cacheInt(win.sizeEpoch)),
    history: cacheStringList(win.history),
    historyIndex: Math.max(0, cacheInt(win.historyIndex)),
    previewPath: cacheText(win.previewPath),
    previewWrap: cacheBool(win.previewWrap),
    zOrder: Math.max(0, cacheInt(win.zOrder)),
    selection: cacheStringList(win.selection),
    anchor: cacheText(win.anchor),
  }
  if (Array.isArray(win.tabs) && win.tabs.length > 0) {
    const syncedWin = syncActiveTabFromWindow(win)
    const cleanTabs = sanitizePersistedTabs(syncedWin.tabs, base)
    base.tabs = cleanTabs
    base.activeTabId = cleanTabs.some((t) => t.id === syncedWin.activeTabId)
      ? String(syncedWin.activeTabId)
      : cleanTabs[0].id
  }
  const colWidths = cacheColumnWidths(win.columnWidths)
  if (colWidths) base.columnWidths = colWidths
  if (summary) base.panelSummary = summary
  return base
}

/** Build the localStorage snapshot from the live store. Pure. */
export function captureDesktopSnapshot(state, options) {
  const source = state && typeof state === 'object' ? state : {}
  const summaries =
    options && options.panelSummaries && typeof options.panelSummaries === 'object' ? options.panelSummaries : null
  const windows = []
  for (const win of Array.isArray(source.windows) ? source.windows : []) {
    const item = snapshotWindow(win, summaries && win ? summaries[win.id] : null)
    if (item) windows.push(item)
  }
  const desktop = source.desktop && typeof source.desktop === 'object' ? source.desktop : {}
  const info = source.info && typeof source.info === 'object' ? source.info : {}
  const now = Number(options && options.now)
  const focusId = cacheText(source.focusId) || 'desktop'
  const desktopSelection = Array.isArray(source.desktopSelection)
    ? cacheStringList(source.desktopSelection)
    : focusId === 'desktop'
      ? cacheStringList(source.selection)
      : []
  const desktopAnchor = Object.prototype.hasOwnProperty.call(source, 'desktopAnchor')
    ? cacheText(source.desktopAnchor)
    : focusId === 'desktop'
      ? cacheText(source.anchor)
      : ''
  return {
    version: DESKTOP_CACHE_VERSION,
    savedAt: Number.isFinite(now) ? now : Date.now(),
    desktopPath: cacheText(desktop.path) || cacheText(info.desktop),
    focusId,
    selection: cacheStringList(source.selection),
    anchor: cacheText(source.anchor),
    desktopSelection,
    desktopAnchor,
    windows,
    reload: DESKTOP_CACHE_RELOAD.slice(),
  }
}

function sanitizeSnapshot(raw) {
  if (!raw || typeof raw !== 'object' || raw.version !== DESKTOP_CACHE_VERSION) return null
  const windows = []
  for (const item of Array.isArray(raw.windows) ? raw.windows : []) {
    if (!item || typeof item !== 'object' || !item.id) continue
    const normalized = snapshotWindow(item)
    if (normalized) windows.push(normalized)
  }
  const focusId = cacheText(raw.focusId) || 'desktop'
  const selection = cacheStringList(raw.selection)
  const anchor = cacheText(raw.anchor)
  return {
    version: DESKTOP_CACHE_VERSION,
    savedAt: cacheInt(raw.savedAt),
    desktopPath: cacheText(raw.desktopPath),
    focusId,
    selection,
    anchor,
    desktopSelection: Array.isArray(raw.desktopSelection)
      ? cacheStringList(raw.desktopSelection)
      : focusId === 'desktop'
        ? selection.slice()
        : [],
    desktopAnchor: Object.prototype.hasOwnProperty.call(raw, 'desktopAnchor')
      ? cacheText(raw.desktopAnchor)
      : focusId === 'desktop'
        ? anchor
        : '',
    windows,
    reload: DESKTOP_CACHE_RELOAD.slice(),
  }
}

/** Write the snapshot; returns the stored JSON length (0 when unavailable). */
export function saveDesktopSnapshot(storage, snapshot) {
  if (!storage || typeof storage.setItem !== 'function' || !snapshot) return 0
  try {
    const value = JSON.stringify(sanitizeSnapshot(snapshot) || snapshot)
    storage.setItem(DESKTOP_CACHE_KEY, value)
    return value.length
  } catch (error) {
    return 0
  }
}

/** Read a validated snapshot; missing/corrupt/foreign versions yield null. */
export function readDesktopSnapshot(storage) {
  if (!storage || typeof storage.getItem !== 'function') return null
  try {
    const raw = storage.getItem(DESKTOP_CACHE_KEY)
    if (!raw) return null
    return sanitizeSnapshot(JSON.parse(raw))
  } catch (error) {
    return null
  }
}

export function clearDesktopSnapshot(storage) {
  if (!storage || typeof storage.removeItem !== 'function') return false
  try {
    storage.removeItem(DESKTOP_CACHE_KEY)
    return true
  } catch (error) {
    return false
  }
}

/**
 * Detach the expensive, reloadable window content for manager mode. Chrome,
 * history, preview path and composer stay on the live record; only the list and
 * preview payloads are dropped. The original array/records are not mutated.
 */
export function detachWindowContent(windows) {
  const source = Array.isArray(windows) ? windows : []
  return source.map((win) => {
    if (!win || typeof win !== 'object') return win
    return Object.assign({}, win, {
      entries: null,
      previewData: null,
      previewError: '',
      previewLoading: false,
      previewPdfUrl: '',
    })
  })
}

function cacheNeedsContentReload(win) {
  return Boolean(win) && !Array.isArray(win.entries)
}

function cacheBaseWindow(cached, canvasRect) {
  const geo = canvasRect && !cached.maximized ? clampWindowToCanvas(cached, canvasRect) : cached
  const clampedChanged =
    Boolean(canvasRect && !cached.maximized) &&
    (geo.x !== cached.x || geo.y !== cached.y || geo.w !== cached.w || geo.h !== cached.h)
  const out = {
    id: cached.id,
    kind: cached.kind,
    path: cached.path,
    title: cached.title,
    x: geo.x,
    y: geo.y,
    w: geo.w,
    h: geo.h,
    entries: null,
    error: null,
    input: '',
    previewPath: cached.previewPath,
    previewData: null,
    previewError: '',
    previewLoading: false,
    previewPdfUrl: '',
    previewWrap: cached.previewWrap,
    viewMode: cached.viewMode,
    sortKey: cached.sortKey,
    sortDir: cached.sortDir,
    dirsFirst: cached.dirsFirst,
    dirsFirstPinned: cached.dirsFirstPinned,
    independent: cached.independent,
    parent: cached.parent,
    maximized: cached.maximized,
    minimized: cached.minimized === true,
    tile: clampedChanged ? null : cacheTileZone(cached.tile),
    sidebarExpanded: cached.sidebarExpanded === true,
    restore: cached.restore,
    sizeEpoch: cached.sizeEpoch,
    history: cached.history,
    historyIndex: cached.historyIndex,
    zOrder: cached.zOrder,
    selection: cached.selection,
    anchor: cached.anchor || null,
    expandedDirs: [],
    columnTrail: [],
    columnWidths: cached.columnWidths ? Object.assign({}, cached.columnWidths) : {},
  }
  if (Array.isArray(cached.tabs) && cached.tabs.length > 0) {
    out.tabs = cached.tabs.map((t) =>
      Object.assign({}, t, { entries: null, loaded: false, expandedDirs: [], columnTrail: [], columnWidths: {} }),
    )
    out.activeTabId = cached.activeTabId || out.tabs[0].id
  }
  if (cached.panelSummary) out.panelSummary = cached.panelSummary
  return out
}

/**
 * Merge the cached chrome over the live records and list the windows whose
 * content must be reloaded. When the live record is gone (for example a window
 * closed/crashed while the manager was open, or on a cold-start reload) the
 * cached chrome alone recreates the window. Live windows opened while the
 * manager was open are appended.
 */
export function restoreDesktopState(state, snapshot, options) {
  const opts = options && typeof options === 'object' ? options : {}
  const skipMinimizedReload = opts.skipMinimizedReload === true
  const canvasRect = opts.canvasRect || null
  const source = state && typeof state === 'object' ? state : {}
  const live = Array.isArray(source.windows) ? source.windows.filter((win) => win && win.id) : []
  const liveById = new Map(live.map((win) => [win.id, win]))
  const cached = snapshot && Array.isArray(snapshot.windows) ? snapshot.windows : null
  const windows = []
  const seen = new Set()
  const reload = []
  const markReload = (win) => {
    if (!win || !cacheNeedsContentReload(win)) return
    if (skipMinimizedReload && win.minimized === true) return
    if (reload.some((item) => item.id === win.id)) return
    reload.push({ id: win.id, kind: win.kind, path: cacheText(win.path) })
  }

  if (cached) {
    for (const item of cached) {
      if (!item || !item.id || seen.has(item.id)) continue
      const current = liveById.get(item.id) || null
      const merged = current ? Object.assign({}, current, item) : cacheBaseWindow(item, canvasRect)
      windows.push(merged)
      seen.add(item.id)
      markReload(merged)
    }
  }
  for (const win of live) {
    if (seen.has(win.id)) continue
    windows.push(win)
    seen.add(win.id)
    markReload(win)
  }

  const ids = new Set(windows.filter((w) => w && w.minimized !== true).map((win) => win.id))
  const wantedFocus = cacheText(snapshot && snapshot.focusId) || cacheText(source.focusId)
  const topWin = topStackedWindow(windows)
  const fallbackFocus = topWin ? topWin.id : 'desktop'
  const focusId = wantedFocus === 'desktop' || ids.has(wantedFocus) ? wantedFocus : fallbackFocus
  const rawSelection = snapshot && Array.isArray(snapshot.selection) ? snapshot.selection : source.selection
  const selection = cacheStringList(rawSelection)
  const rawAnchor =
    snapshot && Object.prototype.hasOwnProperty.call(snapshot, 'anchor') ? snapshot.anchor : source.anchor
  const anchor = cacheText(rawAnchor)
  const rawDesktopSelection =
    snapshot && Array.isArray(snapshot.desktopSelection)
      ? snapshot.desktopSelection
      : Array.isArray(source.desktopSelection)
        ? source.desktopSelection
        : focusId === 'desktop'
          ? selection
          : []
  const rawDesktopAnchor =
    snapshot && Object.prototype.hasOwnProperty.call(snapshot, 'desktopAnchor')
      ? snapshot.desktopAnchor
      : Object.prototype.hasOwnProperty.call(source, 'desktopAnchor')
        ? source.desktopAnchor
        : focusId === 'desktop'
          ? anchor
          : ''

  return {
    applied: Boolean(snapshot),
    desktopPath: cacheText(snapshot && snapshot.desktopPath),
    windows,
    reload,
    focusId,
    selection,
    anchor,
    desktopSelection: cacheStringList(rawDesktopSelection),
    desktopAnchor: cacheText(rawDesktopAnchor) || null,
  }
}

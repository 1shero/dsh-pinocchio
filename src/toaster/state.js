// Pure client-side view-model helpers for M9.7 Toaster & File Dock (Unified v3).
// Zero module-level mutable state.

export const TOASTER_COLOR_PRESETS = Object.freeze([
  '#f59e0b',
  '#38bdf8',
  '#34d399',
  '#a78bfa',
  '#fb7185',
  '#22d3ee',
  '#fb923c',
  '#94a3b8',
])

export const TOASTER_ICON_PRESETS = Object.freeze([
  '📄',
  '📝',
  '📚',
  '🔬',
  '🌐',
  '🎞️',
  '📊',
  '🧠',
  '⚡',
  '🔧',
  '🍞',
  '✨',
  '🔔',
  '☀️',
  '📡',
  '🔍',
])

export const STATUS_DOT_META = Object.freeze({
  pending: Object.freeze({ color: '#fde047', label: '待审批' }),
  thinking: Object.freeze({ color: '#3b82f6', label: '正在思考' }),
  output: Object.freeze({ color: '#f59e0b', label: '正在输出' }),
  tool: Object.freeze({ color: '#a3e635', label: '调用工具' }),
  code: Object.freeze({ color: '#c084fc', label: '执行代码' }),
  running: Object.freeze({ color: '#60a5fa', label: '运行中' }),
  done: Object.freeze({ color: 'rgba(148,163,184,0.45)', label: '空闲' }),
  error: Object.freeze({ color: '#ef4444', label: '失败' }),
  tripped: Object.freeze({ color: '#ef4444', label: '已熔断' }),
  paused: Object.freeze({ color: 'rgba(148,163,184,0.45)', label: '已暂停' }),
  idle: Object.freeze({ color: 'rgba(148,163,184,0.45)', label: '空闲' }),
})

/**
 * 7-state circular LED palette & blink cadence synced 1:1 with
 * `src/supervisor/led-sprite-cache.js` and `src/supervisor/workspace-preview-model.js`.
 */
export const TOASTER_LED_SPECS = Object.freeze({
  pending: Object.freeze({ color: '#fde047', glow: 'rgba(253,224,71,0.75)', blink: 'solid', label: '待审批' }),
  thinking: Object.freeze({ color: '#3b82f6', glow: 'rgba(59,130,246,0.8)', blink: 'fast', label: '正在思考' }),
  output: Object.freeze({ color: '#f59e0b', glow: 'rgba(245,158,11,0.8)', blink: 'fast', label: '正在输出' }),
  tool: Object.freeze({ color: '#a3e635', glow: 'rgba(132,204,22,0.8)', blink: 'pulse', label: '调用工具' }),
  code: Object.freeze({ color: '#c084fc', glow: 'rgba(168,85,247,0.8)', blink: 'pulse', label: '执行代码' }),
  running: Object.freeze({ color: '#60a5fa', glow: 'rgba(96,165,250,0.75)', blink: 'solid', label: '运行中' }),
  error: Object.freeze({ color: '#ef4444', glow: 'rgba(239,68,68,0.82)', blink: 'solid', label: '执行失败' }),
  idle: Object.freeze({ color: 'rgba(148,163,184,0.45)', glow: 'none', blink: 'solid', label: '空闲' }),
})

const VALID_ACTIVE_LEDS = Object.freeze({
  thinking: true,
  output: true,
  tool: true,
  code: true,
  running: true,
})

/**
 * Single source of truth for card/topbar/popover LED state and status copy.
 * Strict priority: pending > running (with inline 失败 M if errors coexist) >
 * tripped / error (NEVER masked by unread) > interrupted > paused > idle.
 */
export function resolveToasterLedAndStatus(toaster, summary = null, liveActivity = '') {
  const t = toaster && typeof toaster === 'object' ? toaster : {}
  const s = summary && typeof summary === 'object' ? summary : {}
  const pending = Number(s.pending) || 0
  const running = Number(s.running) || 0
  const queued = Number(s.queued) || 0
  const remaining = Number(s.remaining) || running + queued + pending
  const errorJobs = Number(s.errorJobs) || 0
  const interruptedJobs = Number(s.interruptedJobs) || 0
  const queuedBatches = Number(s.queuedBatches) || 0
  const tripped = Boolean(s.tripped || s.status === 'tripped' || s.watchStatus === 'tripped')
  const paused = Boolean(s.status === 'paused' || s.schedulePaused || s.watchStatus === 'paused')

  if (pending > 0) {
    return {
      ledState: 'pending',
      statusText: `待审批 ${pending}`,
      statusTone: 'pending',
    }
  }
  if (running > 0 || queued > 0 || remaining > 0) {
    const activeCount = running + queued || remaining
    const ledState = liveActivity && VALID_ACTIVE_LEDS[liveActivity] ? liveActivity : 'running'
    let text = `处理中 ${activeCount}`
    if (errorJobs > 0) text += ` · 失败 ${errorJobs}`
    else if (queuedBatches > 0) text += ` · 排${queuedBatches}批`
    return {
      ledState,
      statusText: text,
      statusTone: 'active',
    }
  }
  if (tripped) {
    return { ledState: 'error', statusText: '已熔断', statusTone: 'error' }
  }
  if (errorJobs > 0) {
    return { ledState: 'error', statusText: `失败 ${errorJobs} 项`, statusTone: 'error' }
  }
  if (interruptedJobs > 0) {
    return { ledState: 'error', statusText: `中断 ${interruptedJobs} 项`, statusTone: 'error' }
  }
  if (paused) {
    return { ledState: 'idle', statusText: '已暂停', statusTone: 'idle' }
  }
  const delivery = t.deliveryMode || 'file'
  const totalOut = Number(s.totalOutputs !== undefined ? s.totalOutputs : s.totalTrayOutputs) || 0
  const totalNotif = Number(s.totalNotifications) || 0
  if (delivery === 'notification') {
    return {
      ledState: 'idle',
      statusText: totalNotif > 0 ? `通知 ${totalNotif} 条` : t.inputMode === 'event' ? '待触发' : '空闲',
      statusTone: 'idle',
    }
  }
  if (totalOut > 0) {
    return { ledState: 'idle', statusText: `已有 ${totalOut} 份`, statusTone: 'idle' }
  }
  return {
    ledState: 'idle',
    statusText: t.inputMode === 'event' ? '待触发' : t.batchMode === 'merged' ? '合并处理' : '拖入文件',
    statusTone: 'idle',
  }
}

/**
 * Smart 4-slot desktop topbar capsule selector:
 * 1. Pinned (`topbarPinned === true && !archived`) cards always take front slots (`ephemeral: false`).
 * 2. Remaining slots auto-fill with non-rail (`!railPinned && !topbarPinned`) cards that have active work,
 *    errors, unread outputs/notifications, or recent activity (`lastActivityAt > dismissedTopbarAt`),
 *    sorted newest-first (`ephemeral: true`).
 * 3. Excess items spill into `overflow`.
 */
export function selectTopbarCapsules(toasters, activeSummary = null, maxInline = TOPBAR_MAX_INLINE) {
  const limit = Math.max(1, Math.floor(Number(maxInline) || TOPBAR_MAX_INLINE))
  const byToaster =
    activeSummary && activeSummary.byToaster && typeof activeSummary.byToaster === 'object'
      ? activeSummary.byToaster
      : {}
  const active = (Array.isArray(toasters) ? toasters : []).filter(
    (t) => t && !t.archived && !isSurfaceHidden(t, 'topbar'),
  )

  const pinned = []
  const ephemeralCandidates = []
  for (const t of active) {
    const isTopbarPinned = t.topbarPinned === true || t.scope === 'topbar'
    if (isTopbarPinned) {
      pinned.push({ toaster: t, ephemeral: false })
      continue
    }
    const isRailPinned = t.railPinned !== undefined ? Boolean(t.railPinned) : Boolean(t.pinned)
    if (isRailPinned) continue
    const s = byToaster[t.id] || {}
    const hasPending = (Number(s.pending) || 0) > 0
    const isBusy = (Number(s.remaining) || 0) > 0 || (Number(s.running) || 0) > 0 || hasPending
    const hasErr = (Number(s.errorJobs) || 0) > 0 || Boolean(s.tripped)
    const hasUnread = (Number(s.unreadTotal) || 0) > 0 || (Number(s.unreadOutputs) || 0) > 0
    const lastAt = Math.max(Number(t.lastActivityAt) || 0, Number(s.lastActivityAt) || 0)
    const dismissedAt = Math.max(Number(t.dismissedTopbarAt) || 0, Number(s.dismissedTopbarAt) || 0)
    if (hasPending || ((isBusy || hasErr || hasUnread) && (dismissedAt <= 0 || lastAt > dismissedAt))) {
      ephemeralCandidates.push({ toaster: t, ephemeral: true, sortTs: lastAt, isBusy })
    }
  }

  ephemeralCandidates.sort((a, b) => (b.sortTs || 0) - (a.sortTs || 0))
  const combined = pinned.concat(ephemeralCandidates.map(({ toaster, ephemeral }) => ({ toaster, ephemeral })))
  return {
    all: combined,
    inline: combined.slice(0, limit),
    overflow: combined.slice(limit),
  }
}

/** True when a file-mode toaster accepts at least one of the dragged paths (event-mode cards always return false). */
export function cardMatchesExtensions(toaster, paths = []) {
  if (!toaster || toaster.inputMode === 'event') return false
  const exts = toaster.fileFilter && Array.isArray(toaster.fileFilter.extensions) ? toaster.fileFilter.extensions : []
  if (exts.length === 0) return true
  const list = Array.isArray(paths) ? paths : []
  if (list.length === 0) return true
  const allowed = new Set(
    exts
      .map((e) => {
        const clean = String(e || '')
          .trim()
          .toLowerCase()
        if (!clean) return ''
        return clean.startsWith('.') ? clean : '.' + clean
      })
      .filter(Boolean),
  )
  if (allowed.size === 0) return true
  for (const raw of list) {
    const s = String(raw || '').trim()
    if (!s) continue
    // Trailing slash explicitly denotes a directory; allow drop so Host expands files inside.
    if (/[\\/]$/.test(s)) return true
    const cleanPath = s.replace(/[\\/]+$/, '')
    const base = cleanPath.split(/[\\/]/).pop() || ''
    const dotIdx = base.lastIndexOf('.')
    // Extensionless names / dotfiles may be directories during synchronous dragover; allow drop so Host filters.
    if (dotIdx <= 0) return true
    const ext = base.slice(dotIdx).toLowerCase()
    if (allowed.has(ext)) return true
  }
  return false
}

/**
 * Check whether a single file (known non-directory) is accepted by a toaster's
 * inputMode + fileFilter.extensions. Unlike `cardMatchesExtensions` (which lets
 * extensionless directory paths pass when dragging mixed selections), an
 * extensionless file does NOT match a toaster restricted to specific extensions.
 */
export function toasterAcceptsFilePath(toaster, filePath) {
  if (!toaster || toaster.inputMode === 'event') return false
  const exts = toaster.fileFilter && Array.isArray(toaster.fileFilter.extensions) ? toaster.fileFilter.extensions : []
  const allowed = new Set(
    exts
      .map((e) => {
        const clean = String(e || '')
          .trim()
          .toLowerCase()
        if (!clean) return ''
        return clean.startsWith('.') ? clean : '.' + clean
      })
      .filter(Boolean),
  )
  if (allowed.size === 0) return true
  const s = String(filePath || '').trim()
  if (!s) return false
  const base = s.split(/[\\/]/).pop() || ''
  const dotIdx = base.lastIndexOf('.')
  if (dotIdx <= 0) return false
  const ext = base.slice(dotIdx).toLowerCase()
  return allowed.has(ext)
}

/** Resolve the currently dragged toaster object from app state and/or drag service. */
export function resolveDraggedToaster(state, drag) {
  const toasterState = state && state.toaster ? state.toaster : null
  const list = toasterState
    ? Array.isArray(toasterState.toasters)
      ? toasterState.toasters
      : Array.isArray(toasterState.instances)
        ? toasterState.instances
        : []
    : []
  let activeId = state && state.draggingToasterId ? String(state.draggingToasterId) : ''
  if (!activeId && drag && typeof drag.getToasterDrag === 'function') {
    const payload = drag.getToasterDrag()
    if (payload && payload.toasterId) activeId = String(payload.toasterId)
  }
  if (!activeId) return null
  return list.find((item) => item && String(item.id) === activeId) || null
}

export const TOPBAR_MAX_INLINE = 4
export const RAIL_MIN_WIDTH = 56
export const DOCK_REORDER_COOLDOWN_MS = 280

/** Prevent FLIP mid-transition hit-test oscillation during a single Dock drag reorder. */
export function shouldAcceptDockSwap(input) {
  const src = input && typeof input === 'object' ? input : {}
  const targetId = String(src.targetId || '')
  if (!targetId) return false
  const nowTs = Number(src.now) || 0
  const lastAt = Number(src.lastSwapAt) || 0
  const cooldown = Number.isFinite(Number(src.cooldownMs)) ? Number(src.cooldownMs) : DOCK_REORDER_COOLDOWN_MS
  if (lastAt > 0 && nowTs - lastAt < cooldown) return false
  return true
}

export function clampRailColumns(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return 1
  return Math.max(1, Math.min(3, Math.floor(n)))
}

/** v5 Scheme 3 Apple narrow Icon Dock widths per column preset (56 / 98 / 140px). */
export function railWidthForColumns(columns) {
  const cols = clampRailColumns(columns)
  if (cols === 1) return 56
  if (cols === 2) return 98
  return 140
}

export function normalizeRailSide(value) {
  return value === 'left' ? 'left' : 'right'
}

const LIGHT_ACCENT_INK_MAP = Object.freeze({
  '#f59e0b': '#b45309',
  '#38bdf8': '#0369a1',
  '#34d399': '#047857',
  '#a78bfa': '#6d28d9',
  '#fb7185': '#be123c',
  '#22d3ee': '#0e7490',
  '#fb923c': '#c2410c',
  '#94a3b8': '#475569',
})

function parseHexColor(hex) {
  const raw = String(hex || '#f59e0b')
    .replace('#', '')
    .trim()
  const full =
    raw.length === 3
      ? raw[0] + raw[0] + raw[1] + raw[1] + raw[2] + raw[2]
      : /^[0-9a-fA-F]{6}$/.test(raw)
        ? raw
        : 'f59e0b'
  const lower = full.toLowerCase()
  return {
    hex: '#' + lower,
    r: parseInt(lower.slice(0, 2), 16),
    g: parseInt(lower.slice(2, 4), 16),
    b: parseInt(lower.slice(4, 6), 16),
  }
}

function toHexByte(n) {
  return Math.max(0, Math.min(255, Math.round(n)))
    .toString(16)
    .padStart(2, '0')
}

export function hexToRgba(hex, alpha) {
  const { r, g, b } = parseHexColor(hex)
  return `rgba(${r},${g},${b},${alpha})`
}

function srgbChannelToLinear(byte) {
  const c = byte / 255
  return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)
}

/**
 * Return high-contrast accent ink for linear SVG icons on dark vs light surfaces.
 * Maps the 8 preset colors directly in Light Mode and auto-darkens bright or saturated
 * custom hexes via WCAG 2.1 linearized luminance so pastels (#fef08a) and vivid reds
 * (#ff4d4d) both maintain >= 4.5:1 contrast on white.
 */
export function toasterAccentInk(hex, isLight = false) {
  const parsed = parseHexColor(hex)
  if (!isLight) return parsed.hex
  const mapped = LIGHT_ACCENT_INK_MAP[parsed.hex]
  if (mapped) return mapped
  const relLum =
    0.2126 * srgbChannelToLinear(parsed.r) +
    0.7152 * srgbChannelToLinear(parsed.g) +
    0.0722 * srgbChannelToLinear(parsed.b)
  if (relLum <= 0.175) return parsed.hex
  const scale = Math.min(0.78, Math.pow(0.095 / Math.max(0.001, relLum), 1 / 2.2))
  return '#' + toHexByte(parsed.r * scale) + toHexByte(parsed.g * scale) + toHexByte(parsed.b * scale)
}

/** 4-state adaptive Apple squircle fill for Toaster icon tiles (no per-card backdrop-filter). */
export function squircleBackground(hex, opts = {}) {
  const isLight = Boolean(opts && opts.isLight)
  const isGlass = Boolean(opts && opts.isGlass)
  if (isLight) {
    if (isGlass) {
      return `linear-gradient(155deg, ${hexToRgba(hex, 0.22)} 0%, ${hexToRgba(hex, 0.08)} 100%), rgba(255,255,255,.68)`
    }
    return `linear-gradient(155deg, ${hexToRgba(hex, 0.2)} 0%, ${hexToRgba(hex, 0.08)} 100%), #ffffff`
  }
  return `linear-gradient(155deg, ${hexToRgba(hex, 0.28)} 0%, ${hexToRgba(hex, 0.11)} 100%), rgba(255,255,255,.055)`
}

/** Translucent tinted background synced to the toaster's custom accent color (4-state aware). */
export function cardTintBackground(hex, isGlass, isLight = false) {
  if (isLight) {
    if (isGlass) {
      return `linear-gradient(160deg, ${hexToRgba(hex, 0.14)} 0%, ${hexToRgba(hex, 0.05)} 100%), rgba(255,255,255,.72)`
    }
    return `linear-gradient(160deg, ${hexToRgba(hex, 0.12)} 0%, ${hexToRgba(hex, 0.04)} 100%), #ffffff`
  }
  if (isGlass) {
    return `linear-gradient(160deg, ${hexToRgba(hex, 0.24)} 0%, ${hexToRgba(hex, 0.11)} 100%), rgba(36,42,58,.32)`
  }
  return `linear-gradient(160deg, ${hexToRgba(hex, 0.28)} 0%, ${hexToRgba(hex, 0.13)} 100%), rgba(32,35,46,.46)`
}

/** Pure array reorder moving `fromId` to the position of `toId`. */
export function reorderIds(ids, fromId, toId) {
  const list = Array.isArray(ids) ? ids.slice() : []
  if (!fromId || !toId || fromId === toId) return list
  const fromIdx = list.indexOf(fromId)
  const toIdx = list.indexOf(toId)
  if (fromIdx < 0 || toIdx < 0) return list
  list.splice(fromIdx, 1)
  list.splice(toIdx, 0, fromId)
  return list
}

/**
 * Canonical lowercase forward-slash workspace/directory key matching Host
 * `lib/toaster-store.js` (`normalizeWorkspaceKey` / `normalizeSlashPath`).
 */
export function normalizeToasterKey(value) {
  const raw = String(value == null ? '' : value).trim()
  if (!raw) return ''
  const slashed = raw.replace(/\\/g, '/')
  const unc = slashed.startsWith('//')
  let normalized = unc ? '//' + slashed.slice(2).replace(/\/+/g, '/') : slashed.replace(/\/+/g, '/')
  if (/^[a-zA-Z]:$/.test(normalized)) return normalized.toLowerCase() + '/'
  if (normalized === '/') return '/'
  if (unc) {
    const parts = normalized.slice(2).split('/').filter(Boolean)
    if (parts.length <= 2) {
      normalized = '//' + parts.join('/')
    } else {
      normalized = normalized.replace(/\/+$/, '')
    }
    return normalized.toLowerCase()
  }
  while (normalized.length > 1 && normalized.endsWith('/')) {
    if (/^[a-zA-Z]:\/$/.test(normalized)) break
    normalized = normalized.slice(0, -1)
  }
  return normalized.toLowerCase()
}

export function leafDirLabel(rawPath) {
  const clean = String(rawPath || '')
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
  if (!clean) return '全局'
  const parts = clean.split('/').filter(Boolean)
  return parts[parts.length - 1] || clean
}

/** Resolve an array bucket from a Host `byWorkspace` map regardless of slash direction. */
export function lookupWorkspaceBucket(map, rawKey) {
  if (!map || typeof map !== 'object' || !rawKey) return null
  if (Array.isArray(map[rawKey])) return map[rawKey]
  const norm = normalizeToasterKey(rawKey)
  if (!norm) return null
  if (Array.isArray(map[norm])) return map[norm]
  for (const [k, v] of Object.entries(map)) {
    if (Array.isArray(v) && normalizeToasterKey(k) === norm) return v
  }
  return null
}

export function hasAutoSchedule(inst) {
  if (!inst || inst.inputMode !== 'event') return false
  const trig = inst.trigger && typeof inst.trigger === 'object' ? inst.trigger : null
  if (!trig) return false
  return trig.kind === 'daily-open' || trig.kind === 'interval' || Boolean(trig.dailyOnOpen)
}

export function isSurfaceHidden(inst, surface) {
  if (!inst || typeof inst !== 'object') return false
  if (inst.stashed) return true
  const h = inst.hiddenSurfaces
  return Boolean(h && typeof h === 'object' && h[surface] === true)
}

export function hasAnyHiddenSurface(inst) {
  if (!inst || typeof inst !== 'object') return false
  if (inst.stashed) return true
  const h = inst.hiddenSurfaces
  if (!h || typeof h !== 'object') return false
  if ((inst.scope === 'workspace' || inst.scope === 'global') && h.rail) return true
  if ((inst.scope === 'topbar' || inst.topbarPinned) && h.topbar) return true
  if (inst.scope === 'folder' && h.folder) return true
  return false
}

/**
 * Partition visible side-rail toasters for a workspace into:
 * - `pinned`: globally pinned toasters (`pinned === true`)
 * - `workspace`: toasters placed in `placements.byWorkspace[workspaceKey]`
 * Also stays backward-compatible with legacy v2 scoped objects.
 */
export function visibleToastersForWorkspace(toasters, placements, workspaceKey) {
  const list = Array.isArray(toasters) ? toasters.filter((t) => t && !t.archived && !isSurfaceHidden(t, 'rail')) : []
  const normWs = normalizeToasterKey(workspaceKey)
  const byId = new Map(list.map((t) => [t.id, t]))
  const pinned = list.filter((t) => {
    if (typeof t.scope === 'string' && t.scope) return t.scope === 'global'
    return t.railPinned !== undefined ? Boolean(t.railPinned) : Boolean(t.pinned)
  })
  const pinnedIds = new Set(pinned.map((t) => t.id))
  const byWs =
    placements && placements.byWorkspace && typeof placements.byWorkspace === 'object' ? placements.byWorkspace : {}
  const placedIds = lookupWorkspaceBucket(byWs, workspaceKey) || []
  const workspace = []
  const seenWsIds = new Set()
  for (const id of placedIds) {
    if (pinnedIds.has(id) || seenWsIds.has(id)) continue
    const found = byId.get(id)
    if (found && (!found.scope || found.scope === 'workspace')) {
      seenWsIds.add(id)
      workspace.push(found)
    }
  }
  if (normWs) {
    for (const t of list) {
      if (!t || pinnedIds.has(t.id) || seenWsIds.has(t.id)) continue
      if (t.scope === 'workspace' && normalizeToasterKey(t.workspaceKey) === normWs) {
        seenWsIds.add(t.id)
        workspace.push(t)
      }
    }
  }
  return { pinned, workspace, allVisible: pinned.concat(workspace) }
}

/** Partition topbar-pinned toasters into inline capsules (max 4) + overflow dropdown. */
export function topbarToasters(toasters, maxInline = TOPBAR_MAX_INLINE) {
  const limit = Math.max(1, Math.floor(Number(maxInline) || TOPBAR_MAX_INLINE))
  const list = (Array.isArray(toasters) ? toasters : []).filter(
    (t) => t && !t.archived && !isSurfaceHidden(t, 'topbar') && (t.topbarPinned === true || t.scope === 'topbar'),
  )
  return {
    all: list,
    primary: list.slice(0, limit),
    overflow: list.slice(limit),
  }
}

function toEnrichedWatcherEntry(toaster, route) {
  return {
    id: route.id,
    routeId: route.id,
    toasterId: toaster.id,
    name: toaster.name,
    icon: toaster.icon,
    color: toaster.color,
    topbarPinned: Boolean(toaster.topbarPinned),
    outputMode: route.outputMode || 'tray',
    storeDir: route.storeDir || '',
    watch: route,
    route,
    toaster,
  }
}

/** Build a normalized folderKey -> enriched watcher route entries lookup map for folder badges. */
export function folderWatchersIndex(toasters) {
  const map = Object.create(null)
  for (const t of Array.isArray(toasters) ? toasters : []) {
    if (!t || t.archived || isSurfaceHidden(t, 'folder')) continue
    if (Array.isArray(t.watchRoutes) && t.watchRoutes.length > 0) {
      for (const route of t.watchRoutes) {
        if (!route || route.hidden || !route.folderPath) continue
        const key = normalizeToasterKey(route.folderKey || route.folderPath)
        if (!key) continue
        if (!map[key]) map[key] = []
        map[key].push(toEnrichedWatcherEntry(t, route))
      }
      continue
    }
    if (t.scope === 'folder' && t.watch && t.watch.folderPath) {
      const key = normalizeToasterKey(t.watch.folderKey || t.watch.folderPath)
      if (!key) continue
      if (!map[key]) map[key] = []
      map[key].push(
        Object.assign({}, t, {
          routeId: t.id,
          toasterId: t.id,
        }),
      )
    }
  }
  return map
}

/** Return all active/visible folder watcher routes bound to `folderPath`. */
export function folderWatchersForPath(toasters, folderPath) {
  const key = normalizeToasterKey(folderPath)
  if (!key) return []
  const idx = folderWatchersIndex(toasters)
  return Array.isArray(idx[key]) ? idx[key] : []
}

export function instanceScopeLabel(inst) {
  if (!inst || typeof inst !== 'object') return '面包机'
  if (inst.scope === 'global' || inst.pinned) return '全局侧栏'
  if (inst.scope === 'topbar' || inst.topbarPinned) return '顶部菜单栏'
  if (inst.scope === 'folder') return '文件夹监听'
  const routeCount = Array.isArray(inst.watchRoutes) ? inst.watchRoutes.filter((r) => r && !r.hidden).length : 0
  if (routeCount > 0) return `监听 ${routeCount} 个目录`
  return '工作区'
}

/**
 * Return unified global Dock items (deduplicated case-insensitively).
 * Tolerates legacy `{ workspace, byWorkspace }` snapshots by folding them into the unified list.
 */
export function combinedDockItems(dockData, _showGlobalOnly, dockKey) {
  const globalItems = Array.isArray(dockData && dockData.global)
    ? dockData.global.map((item) => Object.assign({}, item, { scope: 'global' }))
    : []
  const byWs =
    dockData && dockData.byWorkspace && typeof dockData.byWorkspace === 'object' ? dockData.byWorkspace : null
  const normDockKey = normalizeToasterKey(dockKey)
  const normFallbackKey = normalizeToasterKey(dockData && dockData.workspaceKey)
  const rawWs =
    byWs && normDockKey
      ? lookupWorkspaceBucket(byWs, normDockKey) || []
      : !byWs &&
          Array.isArray(dockData && dockData.workspace) &&
          (!normDockKey || !normFallbackKey || normFallbackKey === normDockKey)
        ? dockData.workspace
        : []
  const legacyItems = rawWs.map((item) => Object.assign({}, item, { scope: 'global' }))
  const seen = new Set()
  const out = []
  for (const item of globalItems.concat(legacyItems)) {
    const key = normalizeToasterKey(item && item.path)
    if (!key || seen.has(key)) continue
    seen.add(key)
    out.push(Object.assign({}, item, { scope: 'global' }))
  }
  return out
}

/**
 * Return up to `limit` (default 7) most recently unpinned Dock history entries
 * that still exist and are not currently pinned in the Dock.
 */
export function dockHistoryItems(dockData, limit = 7) {
  const active = combinedDockItems(dockData)
  const activeKeys = new Set(active.map((item) => normalizeToasterKey(item && item.path)).filter(Boolean))
  const raw = Array.isArray(dockData && dockData.history) ? dockData.history : []
  const seen = new Set()
  const out = []
  const maxItems = Math.max(1, Math.floor(Number(limit) || 7))
  for (const item of raw) {
    if (!item || !item.path || item.exists === false) continue
    const key = normalizeToasterKey(item.path)
    if (!key || activeKeys.has(key) || seen.has(key)) continue
    seen.add(key)
    out.push(item)
    if (out.length >= maxItems) break
  }
  return out
}

/** Compute SVG progress ring dashoffset for a toaster summary. */
export function progressRingMetrics(summary, radius = 14) {
  const circumference = 2 * Math.PI * radius
  const total = Number(summary && summary.totalInActive) || 0
  const done = Number(summary && summary.doneInActive) || 0
  const running = Number(summary && summary.running) || 0
  let fraction = 0
  if (total > 0) {
    fraction = Math.max(running > 0 ? 0.08 : 0, Math.min(1, done / total))
  }
  return {
    radius,
    circumference,
    fraction,
    dashOffset: circumference * (1 - fraction),
  }
}

/**
 * True when an output/batch/notification belongs to `scopeKey` (either exact workspace match,
 * exact route folder match, or a watched folder located inside that workspace).
 */
export function recordMatchesScope(record, rawScopeKey) {
  const scopeKey = normalizeToasterKey(rawScopeKey)
  if (!scopeKey || scopeKey === 'all') return true
  if (!record || typeof record !== 'object') return false
  const wsKey = normalizeToasterKey(record.workspaceKey || record.workspacePath || '')
  const routeKey = normalizeToasterKey(record.routeFolderPath || '')
  const scopePrefix = scopeKey.endsWith('/') ? scopeKey : scopeKey + '/'
  if (routeKey && (routeKey === scopeKey || routeKey.startsWith(scopePrefix))) return true
  if (wsKey && (wsKey === scopeKey || wsKey.startsWith(scopePrefix))) return true
  return false
}

/**
 * Collect distinct workspace & watch-folder filter chips for Topbar Popover and Manager All-Outputs tab.
 */
export function collectPathFilterOptions(toasterId, batches, notifications = [], toaster = null) {
  const byKey = new Map()
  const addScope = (rawPath, kind) => {
    const key = normalizeToasterKey(rawPath)
    if (!key) return
    const prev = byKey.get(key)
    if (prev) {
      prev.count += 1
      if (kind === 'route') prev.kind = 'route'
    } else {
      byKey.set(key, {
        key,
        path: String(rawPath || ''),
        label: leafDirLabel(rawPath),
        kind: kind || 'workspace',
        count: 1,
      })
    }
  }

  for (const route of Array.isArray(toaster && toaster.watchRoutes) ? toaster.watchRoutes : []) {
    if (route && !route.hidden && route.folderPath) {
      const key = normalizeToasterKey(route.folderKey || route.folderPath)
      if (key && !byKey.has(key)) {
        byKey.set(key, {
          key,
          path: route.folderPath,
          label: leafDirLabel(route.folderPath),
          kind: 'route',
          count: 0,
        })
      }
    }
  }

  let totalItems = 0
  for (const batch of Array.isArray(batches) ? batches : []) {
    if (!batch || batch.toasterId !== toasterId) continue
    for (const job of Array.isArray(batch.jobs) ? batch.jobs : []) {
      for (const out of Array.isArray(job && job.outputs) ? job.outputs : []) {
        if (!out || out.status === 'trashed' || out.status === 'moved' || out.status === 'dismissed') continue
        totalItems += 1
        if (batch.routeFolderPath || out.routeFolderPath) {
          addScope(out.routeFolderPath || batch.routeFolderPath, 'route')
        } else if (batch.workspacePath || batch.workspaceKey) {
          addScope(batch.workspacePath || batch.workspaceKey, 'workspace')
        }
      }
    }
  }

  for (const notif of Array.isArray(notifications) ? notifications : []) {
    if (!notif || notif.toasterId !== toasterId) continue
    totalItems += 1
    if (notif.routeFolderPath) addScope(notif.routeFolderPath, 'route')
    else if (notif.workspacePath || notif.workspaceKey) addScope(notif.workspacePath || notif.workspaceKey, 'workspace')
  }

  return [{ key: 'all', path: '', label: '全部', kind: 'all', count: totalItems }].concat(Array.from(byKey.values()))
}

/**
 * Group tray outputs, active/pending/interrupted/error jobs, and notification
 * summaries for one toaster's popover or manager tab.
 * Supports optional `options.scopeKey` filtering (Scheme A for Rail + Path filter for Topbar/Manager).
 */
export function buildPopoverModel(toasterId, batches, notifications = [], options = {}) {
  const scopeKey = options && options.scopeKey ? normalizeToasterKey(options.scopeKey) : ''
  const filterActive = Boolean(scopeKey && scopeKey !== 'all')
  const allBatches = Array.isArray(batches) ? batches.filter((b) => b && b.toasterId === toasterId) : []
  const allNotifs = (Array.isArray(notifications) ? notifications : []).filter((n) => n && n.toasterId === toasterId)

  const isLiveOutput = (o) => Boolean(o && o.status !== 'trashed' && o.status !== 'moved' && o.status !== 'dismissed')
  let unfilteredTrayCount = 0
  for (const b of allBatches) {
    for (const j of Array.isArray(b.jobs) ? b.jobs : []) {
      for (const o of Array.isArray(j && j.outputs) ? j.outputs : []) {
        if (isLiveOutput(o)) unfilteredTrayCount += 1
      }
    }
  }

  const list = filterActive ? allBatches.filter((b) => recordMatchesScope(b, scopeKey)) : allBatches
  const pendingJobs = []
  const activeJobs = []
  const interruptedJobs = []
  const errorJobs = []
  const cancelledJobs = []
  const folderMap = new Map()
  const looseOutputs = []
  const folderGroups = []

  for (const batch of list) {
    for (const job of Array.isArray(batch.jobs) ? batch.jobs : []) {
      if (!job) continue
      if (job.status === 'pending') {
        pendingJobs.push(Object.assign({}, job, { batchCreatedAt: batch.createdAt }))
      } else if (job.status === 'running' || job.status === 'queued') {
        activeJobs.push(Object.assign({}, job, { batchCreatedAt: batch.createdAt }))
      } else if (job.status === 'interrupted') {
        interruptedJobs.push(Object.assign({}, job, { batchCreatedAt: batch.createdAt }))
      } else if (job.status === 'error') {
        errorJobs.push(Object.assign({}, job, { batchCreatedAt: batch.createdAt }))
      } else if (job.status === 'cancelled') {
        cancelledJobs.push(Object.assign({}, job, { batchCreatedAt: batch.createdAt }))
      }
      for (const out of Array.isArray(job.outputs) ? job.outputs : []) {
        if (!isLiveOutput(out)) continue
        if (out.folderGroupId && out.folderName) {
          let grp = folderMap.get(out.folderGroupId)
          if (!grp) {
            grp = {
              id: out.folderGroupId,
              folderName: out.folderName,
              batchId: batch.id,
              createdAt: out.createdAt || batch.createdAt || 0,
              outputs: [],
            }
            folderMap.set(out.folderGroupId, grp)
            folderGroups.push(grp)
          }
          grp.outputs.push(out)
        } else {
          looseOutputs.push(out)
        }
      }
    }
  }

  const notifList = filterActive
    ? allNotifs.filter((n) => {
        // Global/event notifications with empty workspaceKey remain visible everywhere.
        if (!n.workspaceKey && !n.routeFolderPath) return true
        return recordMatchesScope(n, scopeKey)
      })
    : allNotifs
  const unreadNotifications = notifList.filter((n) => !n.read).length
  const totalTrayOutputs = looseOutputs.length + folderGroups.reduce((acc, g) => acc + g.outputs.length, 0)

  return {
    pendingJobs,
    activeJobs,
    interruptedJobs,
    errorJobs,
    cancelledJobs,
    folderGroups,
    looseOutputs,
    totalTrayOutputs,
    unfilteredTrayCount,
    notifications: notifList,
    unfilteredNotificationCount: allNotifs.length,
    unreadNotifications,
  }
}

/** Synthesize a crisp toaster-pop "ding!" using Web Audio API (no external audio assets). */
export function playToasterChime(sharedCtxRef = null) {
  let ownCtx = false
  let ctx = null
  try {
    if (typeof window === 'undefined') return false
    const AudioCtx = window.AudioContext || window.webkitAudioContext
    if (!AudioCtx) return false
    if (sharedCtxRef && sharedCtxRef.current && sharedCtxRef.current.state !== 'closed') {
      ctx = sharedCtxRef.current
    } else {
      ctx = new AudioCtx()
      if (sharedCtxRef) sharedCtxRef.current = ctx
      else ownCtx = true
    }
    if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
      Promise.resolve(ctx.resume()).catch(() => {})
    }
    const now = ctx.currentTime
    const gain = ctx.createGain()
    gain.gain.setValueAtTime(0.001, now)
    gain.gain.exponentialRampToValueAtTime(0.14, now + 0.015)
    gain.gain.exponentialRampToValueAtTime(0.0008, now + 0.58)
    gain.connect(ctx.destination)

    const osc1 = ctx.createOscillator()
    osc1.type = 'sine'
    osc1.frequency.setValueAtTime(1174.66, now)
    osc1.connect(gain)
    osc1.start(now)
    osc1.stop(now + 0.6)

    const osc2 = ctx.createOscillator()
    osc2.type = 'triangle'
    osc2.frequency.setValueAtTime(1760, now + 0.03)
    const gain2 = ctx.createGain()
    gain2.gain.setValueAtTime(0.001, now + 0.03)
    gain2.gain.exponentialRampToValueAtTime(0.06, now + 0.05)
    gain2.gain.exponentialRampToValueAtTime(0.0005, now + 0.45)
    osc2.connect(gain2)
    gain2.connect(ctx.destination)
    osc2.start(now + 0.03)
    osc2.stop(now + 0.48)

    if (ownCtx) {
      setTimeout(() => {
        try {
          if (ctx && typeof ctx.close === 'function') {
            Promise.resolve(ctx.close()).catch(() => {})
          }
        } catch {
          /* ignore */
        }
      }, 800)
    }
    return true
  } catch {
    if (ownCtx && ctx && typeof ctx.close === 'function') {
      try {
        Promise.resolve(ctx.close()).catch(() => {})
      } catch {
        /* ignore */
      }
    }
    return false
  }
}

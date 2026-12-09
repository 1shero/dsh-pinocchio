// Root-mounted Morph A Toaster Popover (v4):
// - Card-matched translucent tint over frosted glass, neutral hairline border, drag-out pass-through.
// - Header: 7-state circular LED, clickable title opening outputDir, Topbar pushpin SVG toggle,
//   header List/Grid toggle, settings gear & close.
// - Running: streams ONLY oldest unfinished running job (3 lines via live-stream engine) with
//   collapsible concurrent strip for on-demand stream switching.
// - Outputs: real disk directory via `listFolder` (with graceful batch fallback), single-click
//   subfolder drill-down, single-click immediate preview, marquee multi-select, NO 收纳/归纳,
//   NO persistent path/count bar, pure SVG back & retry icons, compact grid without time.
// Zero module-level mutable state.
import { formatBytes } from '../core/format.js'
import { createInteractiveCard, createNativePendingCard } from '../ai/interactive-card.js'
import { folderGlyphSvg } from '../files/workspace-folders.js'
import { gridViewSvg, listViewSvg } from '../ui/chrome-icons.js'
import { renderToasterGlyph } from './icons.js'
import {
  TOASTER_LED_SPECS,
  buildPopoverModel,
  hasAutoSchedule,
  resolveToasterLedAndStatus,
  squircleBackground,
  toasterAccentInk,
} from './state.js'

export const POPOVER_VIEW_STORAGE_KEY = 'dsh.fm.toaster.popoverView'
const POPOVER_DEFAULT_WIDTH = 368

function defaultStorage() {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    return null
  }
}

export function loadPopoverViewMode(storage = defaultStorage()) {
  if (!storage || typeof storage.getItem !== 'function') return 'list'
  try {
    return storage.getItem(POPOVER_VIEW_STORAGE_KEY) === 'grid' ? 'grid' : 'list'
  } catch {
    return 'list'
  }
}

export function savePopoverViewMode(mode, storage = defaultStorage()) {
  if (!storage || typeof storage.setItem !== 'function') return
  try {
    storage.setItem(POPOVER_VIEW_STORAGE_KEY, mode === 'grid' ? 'grid' : 'list')
  } catch {
    /* storage is optional */
  }
}

export function buildPopoverDisplayItems(model, activeFolderGroupId) {
  const groups = Array.isArray(model && model.folderGroups) ? model.folderGroups : []
  const loose = Array.isArray(model && model.looseOutputs) ? model.looseOutputs : []
  const activeGroup = activeFolderGroupId
    ? groups.find((g) => g && String(g.id) === String(activeFolderGroupId)) || null
    : null

  if (activeGroup) {
    const items = (Array.isArray(activeGroup.outputs) ? activeGroup.outputs : []).map((out) => ({
      kind: 'file',
      key: 'file:' + out.id,
      id: out.id,
      name: out.name,
      path: out.path,
      dir: false,
      size: Number(out.size) || 0,
      mtimeMs: Number(out.createdAt) || 0,
      sourceFolder: out.sourceFolder || '',
      isNew: Boolean(out.isNew),
      out,
      outputs: [out],
    }))
    return { activeGroup, items }
  }

  const folderItems = groups.map((group) => {
    const outs = Array.isArray(group.outputs) ? group.outputs : []
    const totalSize = outs.reduce((sum, o) => sum + (Number(o && o.size) || 0), 0)
    return {
      kind: 'folder',
      key: 'group:' + group.id,
      id: group.id,
      name: group.folderName,
      path: '',
      dir: true,
      count: outs.length,
      size: totalSize,
      group,
      outputs: outs,
    }
  })

  const fileItems = loose.map((out) => ({
    kind: 'file',
    key: 'file:' + out.id,
    id: out.id,
    name: out.name,
    path: out.path,
    dir: false,
    size: Number(out.size) || 0,
    mtimeMs: Number(out.createdAt) || 0,
    sourceFolder: out.sourceFolder || '',
    isNew: Boolean(out.isNew),
    out,
    outputs: [out],
  }))

  return { activeGroup: null, items: folderItems.concat(fileItems) }
}

function mapDiskEntriesToDisplayItems(entries, toasterId) {
  return (Array.isArray(entries) ? entries : [])
    .filter((entry) => entry && entry.name && entry.path)
    .map((entry) => {
      const isDir = Boolean(entry.isDir)
      const syntheticOut = {
        id: entry.id || '',
        toasterId: toasterId || '',
        name: entry.name,
        path: entry.path,
        size: Number(entry.size) || 0,
        createdAt: Number(entry.mtimeMs) || 0,
        sourceFolder: entry.sourceFolder || '',
        customRouteDir: entry.customRouteDir || '',
        customRouteDirName: entry.customRouteDirName || '',
        isNew: Boolean(entry.isNew),
      }
      return {
        kind: isDir ? 'folder' : 'file',
        key: (isDir ? 'dir:' : 'file:') + (entry.relPath || entry.path),
        id: entry.id || entry.relPath || entry.path,
        name: entry.name,
        path: entry.path,
        relPath: entry.relPath || entry.name,
        dir: isDir,
        count: Number(entry.childCount) || 0,
        size: Number(entry.size) || 0,
        mtimeMs: Number(entry.mtimeMs) || 0,
        sourceFolder: entry.sourceFolder || '',
        customRouteDir: entry.customRouteDir || '',
        customRouteDirName: entry.customRouteDirName || '',
        isNew: Boolean(entry.isNew),
        fromDisk: true,
        out: syntheticOut,
        outputs: [syntheticOut],
      }
    })
}

export function resolveSelectedOutputs(items, selectedKeys) {
  const wanted = new Set(Array.isArray(selectedKeys) ? selectedKeys : [])
  if (wanted.size === 0) return []
  const seen = new Set()
  const out = []
  for (const item of Array.isArray(items) ? items : []) {
    if (!item || !wanted.has(item.key)) continue
    for (const o of Array.isArray(item.outputs) ? item.outputs : []) {
      const dedupKey = (o && (o.id || o.path)) || ''
      if (!dedupKey || seen.has(dedupKey)) continue
      seen.add(dedupKey)
      out.push(o)
    }
  }
  return out
}

export function resolveMergedSessionTarget(sessionId, promotedMap) {
  const sid = String(sessionId || '').trim()
  if (!sid) return ''
  const rec = promotedMap && typeof promotedMap === 'object' ? promotedMap[sid] : null
  const target = rec && (rec.targetSessionId || rec.sessionId) ? String(rec.targetSessionId || rec.sessionId) : ''
  return target || sid
}

export function buildPopoverContextMenuItems({
  selectedItems,
  selectedOutputs,
  toasterId,
  win,
  toasterClient,
  onEnterFolder,
  onAfterMutate,
}) {
  const items = Array.isArray(selectedItems) ? selectedItems.filter(Boolean) : []
  const outputs = Array.isArray(selectedOutputs) ? selectedOutputs.filter(Boolean) : []
  if (items.length === 0) return []

  const outputIds = outputs.map((o) => o.id).filter((id) => id && !String(id).startsWith('disk-'))
  const paths = outputs.map((o) => o.path).filter(Boolean)
  const trashSelected = () => {
    if ((outputIds.length === 0 && paths.length === 0) || !toasterClient) return
    Promise.resolve(toasterClient.handleOutputs({ op: 'trash', toasterId, outputIds, paths }, win)).then(() => {
      if (typeof onAfterMutate === 'function') onAfterMutate()
    })
  }

  if (items.length > 1) {
    const count = Math.max(items.length, outputs.length)
    return [{ id: 'toaster.trashSelected', label: `删除选中 (${count})`, onClick: trashSelected }]
  }

  const single = items[0]
  if (single.kind === 'folder') {
    return [
      {
        id: 'toaster.openFolder',
        label: '打开文件夹',
        onClick: () => {
          if (typeof onEnterFolder === 'function') onEnterFolder(single)
        },
      },
      { separator: true },
      {
        id: 'toaster.trashFolder',
        label: '删除',
        onClick: () => {
          const req = toasterClient
            ? single.fromDisk && single.path
              ? toasterClient.handleOutputs({ op: 'trash', toasterId, paths: [single.path] }, win)
              : toasterClient.handleOutputs({ op: 'trash', toasterId, folderGroupId: single.id, outputIds, paths }, win)
            : null
          Promise.resolve(req).then(() => {
            if (typeof onAfterMutate === 'function') onAfterMutate()
          })
        },
      },
    ]
  }

  const out = single.out || { path: single.path, name: single.name }
  return [
    {
      id: 'toaster.preview',
      label: '预览',
      onClick: () => {
        if (toasterClient && typeof toasterClient.previewOutput === 'function') {
          toasterClient.previewOutput(out, win)
        }
      },
    },
    {
      id: 'toaster.openExternal',
      label: '系统程序打开',
      onClick: () => {
        if (toasterClient && typeof toasterClient.openExternal === 'function') {
          toasterClient.openExternal(out.path)
        }
      },
    },
    { separator: true },
    { id: 'toaster.trash', label: '删除', onClick: trashSelected },
  ]
}

function describePendingInput(pendingInput) {
  if (!pendingInput || typeof pendingInput !== 'object') return '等待人工审批或确认'
  const tool = pendingInput.toolName || pendingInput.tool || pendingInput.name || ''
  const title = pendingInput.title || pendingInput.question || pendingInput.summary || ''
  if (tool && title) return `${tool}：${title}`
  if (tool) return `请求工具权限：${tool}`
  if (title) return String(title)
  if (
    pendingInput.kind === 'question' ||
    (Array.isArray(pendingInput.kinds) && pendingInput.kinds.includes('question'))
  ) {
    return '等待回答问题'
  }
  return '等待审批确认'
}

function isEditableElement(node) {
  if (!node || typeof node !== 'object') return false
  const tag = String(node.tagName || '').toUpperCase()
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || Boolean(node.isContentEditable)
}

function formatRelativeAge(ts) {
  const n = Number(ts) || 0
  if (n <= 0) return ''
  const diffSec = Math.max(0, Math.floor((Date.now() - n) / 1000))
  if (diffSec < 60) return '刚刚'
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return `${diffMin}分钟前`
  const diffHr = Math.floor(diffMin / 60)
  if (diffHr < 24) return `${diffHr}小时前`
  const diffDay = Math.floor(diffHr / 24)
  if (diffDay === 1) return '昨天'
  if (diffDay < 30) return `${diffDay}天前`
  return new Date(n).toLocaleDateString()
}

function renderPushpinSvg(h, active) {
  return h(
    'svg',
    {
      width: 13,
      height: 13,
      viewBox: '0 0 24 24',
      fill: active ? 'currentColor' : 'none',
      stroke: 'currentColor',
      strokeWidth: 2,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': true,
    },
    h('path', { d: 'M12 17v5' }),
    h('path', {
      d: 'M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z',
    }),
  )
}

function renderBackArrowSvg(h) {
  return h(
    'svg',
    {
      width: 14,
      height: 14,
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 2.2,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': true,
    },
    h('line', { x1: 19, y1: 12, x2: 5, y2: 12 }),
    h('polyline', { points: '12 19 5 12 12 5' }),
  )
}

function renderRetrySvg(h) {
  return h(
    'svg',
    {
      width: 13,
      height: 13,
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 2.1,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': true,
    },
    h('path', { d: 'M21 12a9 9 0 1 1-2.64-6.36' }),
    h('polyline', { points: '21 3 21 9 15 9' }),
  )
}

function renderTrashSvg(h) {
  return h(
    'svg',
    {
      width: 13,
      height: 13,
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.9,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': true,
    },
    h('polyline', { points: '3 6 5 6 21 6' }),
    h('path', { d: 'M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2' }),
    h('path', { d: 'M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6' }),
    h('line', { x1: 10, y1: 11, x2: 10, y2: 17 }),
    h('line', { x1: 14, y1: 11, x2: 14, y2: 17 }),
  )
}

function renderLedDot(h, ledState, sizePx = 8) {
  if (!ledState || ledState === 'idle') return null
  const spec = TOASTER_LED_SPECS[ledState]
  if (!spec) return null
  const animCls = spec.blink === 'fast' ? ' is-fast' : spec.blink === 'pulse' ? ' is-pulse' : ''
  const shadow =
    spec.glow && spec.glow !== 'none'
      ? `0 0 0 1.5px var(--fm-pop-cutout, rgba(20,22,30,.72)), 0 0 8px ${spec.glow}`
      : '0 0 0 1.5px var(--fm-pop-cutout, rgba(20,22,30,.72))'
  return h('span', {
    className: 'fm-toaster-led' + animCls,
    title: spec.label,
    'data-fm-toaster-led': ledState,
    style: {
      width: sizePx + 'px',
      height: sizePx + 'px',
      background: spec.color,
      boxShadow: shadow,
    },
  })
}

function snippetLines(text) {
  const raw = String(text || '').trim()
  if (!raw) return []
  return raw
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(-3)
    .map((line) => ({ kind: 'output', icon: '✎', text: line }))
}

export function createToasterPopover(deps) {
  const h = deps.h
  const React = deps.React
  const getState = typeof deps.getState === 'function' ? deps.getState : () => ({})
  const patch = typeof deps.patch === 'function' ? deps.patch : null
  const setTip = typeof deps.setTip === 'function' ? deps.setTip : () => {}
  const rpc = typeof deps.rpc === 'function' ? deps.rpc : null
  const toasterClient = deps.toasterClient
  const liveStream = deps.liveStream || null
  const icons = deps.icons || null
  const glyphFor = typeof deps.glyphFor === 'function' ? deps.glyphFor : null
  const storage = deps.storage === undefined ? defaultStorage() : deps.storage
  const onOpenMenu = typeof deps.onOpenMenu === 'function' ? deps.onOpenMenu : null
  const getMarkdownProvider =
    typeof deps.getMarkdownProvider === 'function'
      ? deps.getMarkdownProvider
      : deps.markdownProvider
        ? () => deps.markdownProvider
        : () => null
  const onOpenFileLink = typeof deps.onOpenFileLink === 'function' ? deps.onOpenFileLink : null

  const InteractiveCard = createInteractiveCard({ h, React, setTip })
  const NativePendingCard = createNativePendingCard({ h, React, InteractiveCard })

  function ToasterPopover(props) {
    const toaster = props.toaster
    const summary = props.summary || {}
    const batches = props.batches || []
    const notifications = Array.isArray(props.notifications)
      ? props.notifications
      : Array.isArray(getState().toaster && getState().toaster.notifications)
        ? getState().toaster.notifications
        : []
    const anchorRect = props.anchorRect || null
    const side = props.side === 'left' ? 'left' : 'right'
    const focusPending = Boolean(props.focusPending)
    const preferDownward = Boolean(props.preferDownward)
    const initialTab = props.initialTab || ''
    const win = props.win || null
    const onClose = props.onClose

    const state = getState()
    const isGlass = Boolean(state && state.wmTheme === 'glass')
    const isLight = Boolean(state && state.effectiveAppearance === 'light')
    const stateRevision = Number(state && state.toaster && state.toaster.revision) || 0
    const globalNativePending = Array.isArray(state && state.globalNativePending) ? state.globalNativePending : []

    const initialScopeKey = String((props && props.initialScopeKey) || '').trim()
    const model = toaster
      ? buildPopoverModel(toaster.id, batches, notifications, { scopeKey: initialScopeKey || 'all' })
      : {
          pendingJobs: [],
          activeJobs: [],
          interruptedJobs: [],
          errorJobs: [],
          cancelledJobs: [],
          folderGroups: [],
          looseOutputs: [],
          totalTrayOutputs: 0,
          unfilteredTrayCount: 0,
          notifications: [],
          unfilteredNotificationCount: 0,
          unreadNotifications: 0,
        }

    const deliveryMode = (toaster && toaster.deliveryMode) || 'file'
    const isFileOnly = deliveryMode === 'file'
    const isNotifOnly = deliveryMode === 'notification'
    const isHybrid = deliveryMode === 'hybrid'
    const defaultBodyTab = isNotifOnly
      ? 'notifications'
      : isFileOnly
        ? 'outputs'
        : initialTab === 'notifications' || initialTab === 'outputs'
          ? initialTab
          : model.totalTrayOutputs === 0 && model.notifications.length > 0
            ? 'notifications'
            : 'outputs'

    const popRef = React.useRef(null)
    const pendingSecRef = React.useRef(null)
    const viewportRef = React.useRef(null)
    const wrappedCarriersRef = React.useRef(new WeakMap())
    const suppressBlankClickRef = React.useRef(false)
    const draggingOutTimerRef = React.useRef(0)
    const isDraggingOutRef = React.useRef(false)
    const marqueeAbortRef = React.useRef(null)

    const [bodyTab, setBodyTab] = React.useState(() => defaultBodyTab)
    const [viewMode, setViewMode] = React.useState(() => loadPopoverViewMode(storage))
    const [subPath, setSubPath] = React.useState('')
    const [activeFolderGroupId, setActiveFolderGroupId] = React.useState(null)
    const [selectedKeys, setSelectedKeys] = React.useState([])
    const [anchorKey, setAnchorKey] = React.useState(null)
    const [draggingOut, setDraggingOut] = React.useState(false)
    const [expandedQueue, setExpandedQueue] = React.useState(false)
    const [focusedJobId, setFocusedJobId] = React.useState(null)
    const [folderListing, setFolderListing] = React.useState(() => ({
      loaded: false,
      rootDir: '',
      entries: [],
      isDynamic: false,
      key: '',
      error: '',
    }))
    const [folderRefreshSeq, setFolderRefreshSeq] = React.useState(0)
    const [, setStreamTick] = React.useState(0)
    const [coords, setCoords] = React.useState(() => {
      const vw = typeof window !== 'undefined' ? window.innerWidth : 1280
      const vh = typeof window !== 'undefined' ? window.innerHeight : 720
      const rect = anchorRect || { left: vw - POPOVER_DEFAULT_WIDTH, right: vw - 24, top: vh - 260, bottom: vh - 200 }
      const roomAbove = rect.top - 12
      const roomBelow = vh - rect.bottom - 12
      const openUpward = preferDownward
        ? roomBelow < 180 && roomAbove > roomBelow
        : roomAbove >= 260 || (roomAbove >= 190 && roomAbove >= roomBelow)
      const desiredLeft = side === 'left' ? rect.left : rect.right - POPOVER_DEFAULT_WIDTH
      return {
        left: Math.max(12, Math.min(desiredLeft, vw - POPOVER_DEFAULT_WIDTH - 12)),
        top: openUpward ? Math.max(12, rect.top - 260) : Math.min(vh - 220, rect.bottom + 8),
        direction: openUpward ? 'up' : 'down',
      }
    })

    // Subscribe to live-stream updates & clean up ad-hoc focus on close / unmount / card switch.
    React.useEffect(() => {
      if (!liveStream || (props && props.closing)) return undefined
      const unsub = liveStream.subscribe(() => setStreamTick((n) => (n + 1) % 100000))
      return () => {
        unsub()
        if (toaster && toaster.id) liveStream.clearFocus(toaster.id)
      }
    }, [liveStream, toaster && toaster.id, Boolean(props && props.closing)])

    const currentListingKey = String((toaster && toaster.id) || '') + '|' + String(subPath || '')

    // Reset per-card navigation when switching target toaster.
    React.useEffect(() => {
      setSubPath('')
      setActiveFolderGroupId(null)
      setSelectedKeys([])
      setAnchorKey(null)
      setExpandedQueue(false)
      setFocusedJobId(null)
      setBodyTab(defaultBodyTab)
      setFolderListing({ loaded: false, rootDir: '', entries: [], isDynamic: false, key: '', error: '' })
    }, [toaster && toaster.id])

    // Fetch real output folder entries from Host via `listFolder`.
    React.useEffect(() => {
      if (props && props.closing) return undefined
      if (!toaster || !toaster.id || isNotifOnly) return undefined
      if (!toasterClient || typeof toasterClient.listFolder !== 'function') return undefined
      let alive = true
      setFolderListing((prev) =>
        prev.key === currentListingKey
          ? prev
          : { loaded: false, rootDir: '', entries: [], isDynamic: false, key: currentListingKey, error: '' },
      )
      Promise.resolve(toasterClient.listFolder(toaster.id, subPath, 80, win))
        .then((res) => {
          if (!alive) return
          if (res && res.ok && Array.isArray(res.entries)) {
            setFolderListing({
              loaded: true,
              rootDir: String(res.rootDir || ''),
              entries: res.entries,
              isDynamic: Boolean(res.isDynamic),
              key: currentListingKey,
              error: '',
            })
          } else if (res && res.ok === false) {
            setFolderListing({
              loaded: true,
              rootDir: '',
              entries: [],
              isDynamic: false,
              key: currentListingKey,
              error: String(res.error || '目录不存在或无法读取'),
            })
          }
        })
        .catch(() => {})
      return () => {
        alive = false
      }
    }, [
      toaster && toaster.id,
      subPath,
      currentListingKey,
      stateRevision,
      model.totalTrayOutputs,
      folderRefreshSeq,
      isNotifOnly,
      Boolean(props && props.closing),
    ])

    // Compute visible items: prefer real disk listing when loaded for current path;
    // gracefully fall back to buildPopoverModel outputs so mocked unit clients still render.
    const listingMatchesCurrent = folderListing.loaded && folderListing.key === currentListingKey
    const useDiskListing =
      listingMatchesCurrent &&
      (Boolean(folderListing.error) ||
        Boolean(folderListing.rootDir) ||
        folderListing.entries.length > 0 ||
        Boolean(subPath) ||
        model.totalTrayOutputs === 0)
    const fallbackView = buildPopoverDisplayItems(model, activeFolderGroupId)
    const activeGroup = useDiskListing ? null : fallbackView.activeGroup
    const visibleItems = useDiskListing
      ? mapDiskEntriesToDisplayItems(folderListing.entries, toaster && toaster.id)
      : fallbackView.items

    const visibleKeySet = new Set(visibleItems.map((item) => item.key))
    const cleanSelectedKeys = selectedKeys.filter((k) => visibleKeySet.has(k))
    const selectedKeySet = new Set(cleanSelectedKeys)
    const selectedItems = visibleItems.filter((item) => selectedKeySet.has(item.key))
    const selectedOutputs = resolveSelectedOutputs(visibleItems, cleanSelectedKeys)

    const inSubfolder = Boolean(subPath || activeGroup)
    const subFolderLabel = subPath
      ? subPath.split('/').filter(Boolean).pop() || subPath
      : activeGroup
        ? activeGroup.folderName
        : ''

    // Running vs queued split (oldest first)
    const runningJobs = model.activeJobs
      .filter((j) => j && j.status === 'running')
      .slice()
      .sort((a, b) => (Number(a.startedAt || a.createdAt) || 0) - (Number(b.startedAt || b.createdAt) || 0))
    const queuedJobs = model.activeJobs
      .filter((j) => j && j.status === 'queued')
      .slice()
      .sort((a, b) => (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0))
    const oldestRunning = runningJobs[0] || null
    const focusedJob = (focusedJobId && runningJobs.find((j) => j.id === focusedJobId)) || oldestRunning
    const otherRunning = focusedJob ? runningJobs.filter((j) => j.id !== focusedJob.id) : []
    const otherConcurrentCount = otherRunning.length + queuedJobs.length

    const liveRef = React.useRef({})
    liveRef.current = {
      toaster,
      win,
      visibleItems,
      cleanSelectedKeys,
      selectedOutputs,
      subPath,
      activeGroup,
      onClose,
    }

    React.useEffect(() => {
      if (activeFolderGroupId && !activeGroup && !useDiskListing) {
        setActiveFolderGroupId(null)
        setSelectedKeys([])
        setAnchorKey(null)
      }
    }, [activeFolderGroupId, activeGroup, useDiskListing])

    React.useEffect(() => {
      setSelectedKeys((prev) => {
        if (!Array.isArray(prev) || prev.length === 0) return prev
        const next = prev.filter((k) => visibleKeySet.has(k))
        return next.length === prev.length ? prev : next
      })
      setAnchorKey((prev) => (prev && !visibleKeySet.has(prev) ? null : prev))
    }, [visibleItems.map((it) => it.key).join('|')])

    React.useEffect(() => {
      if (!liveStream || !toaster || !toaster.id || !focusedJob) return
      if (oldestRunning && focusedJob.id === oldestRunning.id) return
      if (focusedJob.sessionId) {
        liveStream.focusJob(toaster.id, focusedJob.id, focusedJob.sessionId)
      }
    }, [
      liveStream,
      toaster && toaster.id,
      focusedJob && focusedJob.id,
      focusedJob && focusedJob.sessionId,
      oldestRunning && oldestRunning.id,
    ])

    const useLayout = React && typeof React.useLayoutEffect === 'function' ? React.useLayoutEffect : React.useEffect
    useLayout(() => {
      if (props && props.closing) return undefined
      const computeAndApply = () => {
        if (!popRef.current || typeof popRef.current.getBoundingClientRect !== 'function') return
        const vw = typeof window !== 'undefined' ? window.innerWidth : 1280
        const vh = typeof window !== 'undefined' ? window.innerHeight : 720
        const popRect = popRef.current.getBoundingClientRect()
        // Prefer untransformed layout box (`offsetWidth`/`offsetHeight`) so CSS `scale(.94)` during
        // enter/exit animations never distorts upward Rail popover vertical positioning.
        const rawW = Number(popRef.current.offsetWidth) > 0 ? Number(popRef.current.offsetWidth) : popRect.width || 0
        const rawH = Number(popRef.current.offsetHeight) > 0 ? Number(popRef.current.offsetHeight) : popRect.height || 0
        const popW = Math.max(rawW, POPOVER_DEFAULT_WIDTH)
        const popH = Math.max(rawH, 140)
        const rect = anchorRect || { left: vw - popW - 16, right: vw - 16, top: vh - 48, bottom: vh - 48 }
        const roomAbove = rect.top - 12
        const roomBelow = vh - rect.bottom - 12
        const openUpward = preferDownward
          ? roomBelow < popH + 8 && roomAbove > roomBelow
          : roomAbove >= popH + 8 || (roomAbove >= 200 && roomAbove >= roomBelow)
        const desiredLeft = side === 'left' ? rect.left : rect.right - popW
        const left = Math.max(12, Math.min(desiredLeft, vw - popW - 12))
        const top = openUpward
          ? Math.max(12, Math.min(rect.top - popH - 8, vh - popH - 12))
          : Math.max(12, Math.min(rect.bottom + 8, vh - popH - 12))
        setCoords((prev) =>
          prev.left === left && prev.top === top && prev.direction === (openUpward ? 'up' : 'down')
            ? prev
            : { left, top, direction: openUpward ? 'up' : 'down' },
        )
      }
      computeAndApply()
      if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener('resize', computeAndApply)
        return () => window.removeEventListener('resize', computeAndApply)
      }
      return undefined
    }, [
      anchorRect,
      side,
      preferDownward,
      bodyTab,
      viewMode,
      subPath,
      activeFolderGroupId,
      expandedQueue,
      batches.length,
      toaster && toaster.id,
      globalNativePending.length,
      model.pendingJobs.length,
      model.activeJobs.length,
      model.errorJobs.length,
      visibleItems.length,
      model.notifications.length,
      Boolean(props && props.closing),
    ])

    React.useEffect(() => {
      if (focusPending && pendingSecRef.current && typeof pendingSecRef.current.scrollIntoView === 'function') {
        try {
          pendingSecRef.current.scrollIntoView({ block: 'nearest' })
        } catch {
          /* ignore */
        }
      }
    }, [focusPending, toaster && toaster.id])

    function navigateUp() {
      if (subPath) {
        const parts = subPath.split('/').filter(Boolean)
        parts.pop()
        setSubPath(parts.join('/'))
        setSelectedKeys([])
        setAnchorKey(null)
        return
      }
      if (activeGroup) {
        setActiveFolderGroupId(null)
        setSelectedKeys([])
        setAnchorKey(null)
      }
    }

    function performTrashOutputs(outputsList) {
      const list = Array.isArray(outputsList) ? outputsList.filter(Boolean) : []
      if (list.length === 0 || !toaster || !toasterClient) return
      const outputIds = list.map((o) => o.id).filter((id) => id && !String(id).startsWith('disk-'))
      const paths = list.map((o) => o.path).filter(Boolean)
      Promise.resolve(toasterClient.handleOutputs({ op: 'trash', toasterId: toaster.id, outputIds, paths }, win)).then(
        () => setFolderRefreshSeq((n) => n + 1),
      )
      setSelectedKeys([])
      setAnchorKey(null)
    }

    React.useEffect(() => {
      if (typeof document === 'undefined' || (props && props.closing)) return undefined
      const onDown = (event) => {
        const target = event && event.target
        if (popRef.current && popRef.current.contains && popRef.current.contains(target)) return
        if (
          target &&
          typeof target.closest === 'function' &&
          target.closest('[data-toaster-card-trigger], .fm-menu, [role="dialog"], [aria-modal="true"]')
        ) {
          return
        }
        if (onClose) onClose()
      }
      const onKey = (event) => {
        if (!event) return
        const live = liveRef.current
        const curState = getState()
        if (curState && curState.dialog) return
        if (isEditableElement(event.target)) return

        if (event.key === 'Escape') {
          if (curState && curState.menu) return
          event.stopPropagation()
          event.preventDefault()
          if (live.cleanSelectedKeys && live.cleanSelectedKeys.length > 0) {
            setSelectedKeys([])
            setAnchorKey(null)
            return
          }
          if (live.subPath || live.activeGroup) {
            if (live.subPath) {
              const parts = live.subPath.split('/').filter(Boolean)
              parts.pop()
              setSubPath(parts.join('/'))
            } else {
              setActiveFolderGroupId(null)
            }
            setSelectedKeys([])
            setAnchorKey(null)
            return
          }
          if (live.onClose) live.onClose()
          return
        }

        if ((event.ctrlKey || event.metaKey) && !event.altKey && String(event.key || '').toLowerCase() === 'a') {
          if (live.visibleItems && live.visibleItems.length > 0) {
            event.preventDefault()
            event.stopPropagation()
            const allKeys = live.visibleItems.map((it) => it.key)
            setSelectedKeys(allKeys)
            setAnchorKey(allKeys[0] || null)
          }
          return
        }

        if (event.key === 'Delete') {
          if (live.selectedOutputs && live.selectedOutputs.length > 0 && live.toaster && toasterClient) {
            event.preventDefault()
            event.stopPropagation()
            const outputIds = live.selectedOutputs
              .map((o) => o.id)
              .filter((id) => id && !String(id).startsWith('disk-'))
            const paths = live.selectedOutputs.map((o) => o.path).filter(Boolean)
            if (outputIds.length > 0 || paths.length > 0) {
              Promise.resolve(
                toasterClient.handleOutputs({ op: 'trash', toasterId: live.toaster.id, outputIds, paths }, live.win),
              ).then(() => setFolderRefreshSeq((n) => n + 1))
              setSelectedKeys([])
              setAnchorKey(null)
            }
          }
          return
        }

        if (event.key === 'Backspace' && (live.subPath || live.activeGroup)) {
          event.preventDefault()
          event.stopPropagation()
          if (live.subPath) {
            const parts = live.subPath.split('/').filter(Boolean)
            parts.pop()
            setSubPath(parts.join('/'))
          } else {
            setActiveFolderGroupId(null)
          }
          setSelectedKeys([])
          setAnchorKey(null)
        }
      }
      const clearDragOutVisual = () => {
        isDraggingOutRef.current = false
        if (draggingOutTimerRef.current) {
          clearTimeout(draggingOutTimerRef.current)
          draggingOutTimerRef.current = 0
        }
        setDraggingOut(false)
      }
      document.addEventListener('pointerdown', onDown, true)
      document.addEventListener('keydown', onKey, true)
      document.addEventListener('dragend', clearDragOutVisual, true)
      document.addEventListener('drop', clearDragOutVisual, true)
      if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener('blur', clearDragOutVisual)
      }
      return () => {
        document.removeEventListener('pointerdown', onDown, true)
        document.removeEventListener('keydown', onKey, true)
        document.removeEventListener('dragend', clearDragOutVisual, true)
        document.removeEventListener('drop', clearDragOutVisual, true)
        if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
          window.removeEventListener('blur', clearDragOutVisual)
        }
        if (draggingOutTimerRef.current) {
          clearTimeout(draggingOutTimerRef.current)
          draggingOutTimerRef.current = 0
        }
        if (typeof marqueeAbortRef.current === 'function') {
          marqueeAbortRef.current()
          marqueeAbortRef.current = null
        }
      }
    }, [onClose, Boolean(props && props.closing)])

    if (!toaster) return null
    const liveActivity = liveStream ? liveStream.getCardActivity(toaster.id) : ''
    const resolved = resolveToasterLedAndStatus(toaster, summary, liveActivity)
    const accent = toaster.color || '#f59e0b'
    const rawOpenDir = folderListing.rootDir || toaster.outputDir || ''
    const hasPlaceholderOpenDir = /\{\{(?:source_dir|parent_dir|workspace_dir)\}\}/i.test(rawOpenDir)
    const effectiveOpenDir = hasPlaceholderOpenDir ? '' : rawOpenDir

    function changeViewMode(nextMode) {
      const normalized = nextMode === 'grid' ? 'grid' : 'list'
      setViewMode(normalized)
      savePopoverViewMode(normalized, storage)
    }

    function clearSelection() {
      setSelectedKeys([])
      setAnchorKey(null)
    }

    function enterFolderItem(item) {
      if (!item || item.isDynamic) return
      if (item.fromDisk && item.relPath) {
        setSubPath(item.relPath)
      } else {
        setActiveFolderGroupId(item.id)
      }
      setSelectedKeys([])
      setAnchorKey(null)
    }

    function previewItemImmediately(item) {
      if (!item || item.kind !== 'file') return
      const targetOut = item.out || (item.path ? { path: item.path, name: item.name } : null)
      if (!targetOut || !targetOut.path) return
      if (toasterClient && typeof toasterClient.previewOutput === 'function') {
        toasterClient.previewOutput(targetOut, win)
      }
    }

    function applyItemSelection(event, item, fromPointerDown = false) {
      const key = item.key
      const additive = Boolean(event && (event.ctrlKey || event.metaKey))
      const range = Boolean(event && event.shiftKey)

      if (range && anchorKey) {
        const idxA = visibleItems.findIndex((it) => it.key === anchorKey)
        const idxB = visibleItems.findIndex((it) => it.key === key)
        if (idxA >= 0 && idxB >= 0) {
          const lo = Math.min(idxA, idxB)
          const hi = Math.max(idxA, idxB)
          const slice = visibleItems.slice(lo, hi + 1).map((it) => it.key)
          setSelectedKeys(slice)
          return
        }
      }
      if (additive) {
        const exists = selectedKeySet.has(key)
        const next = exists ? cleanSelectedKeys.filter((k) => k !== key) : cleanSelectedKeys.concat([key])
        setSelectedKeys(next)
        setAnchorKey(key)
        if (!exists && next.length === 1 && item.kind === 'file') previewItemImmediately(item)
        return
      }
      if (fromPointerDown && selectedKeySet.has(key) && cleanSelectedKeys.length > 1) {
        return
      }
      setSelectedKeys([key])
      setAnchorKey(key)
      if (!fromPointerDown && item.kind === 'file') previewItemImmediately(item)
    }

    function startPopoverMarquee(event) {
      if (!event || event.button !== 0) return
      const body = viewportRef.current
      if (!body || typeof document === 'undefined' || typeof window === 'undefined') return
      const origin = { x: event.clientX, y: event.clientY }
      const startBounds = body.getBoundingClientRect()
      const originContent = {
        x: origin.x - startBounds.left + body.scrollLeft,
        y: origin.y - startBounds.top + body.scrollTop,
      }
      const baseKeys = event.ctrlKey || event.metaKey || event.shiftKey ? cleanSelectedKeys.slice() : []

      event.preventDefault()
      event.stopPropagation()

      const box = document.createElement('div')
      box.className = 'fm-marquee'
      box.style.cssText =
        'position:fixed;border:1px solid var(--dsw-alias-brand-primary,#58a6ff);background:rgba(64,128,255,.16);border-radius:4px;pointer-events:none;z-index:9680;display:none'
      document.body.appendChild(box)

      const previousSelect = document.body.style.userSelect
      document.body.style.userSelect = 'none'

      let frame = 0
      let last = { x: origin.x, y: origin.y }
      let running = true
      let moved = false
      let lastKeySig = ''

      const updateHitSelection = (liveBody) => {
        const bounds = liveBody.getBoundingClientRect()
        const currContent = {
          x: last.x - bounds.left + liveBody.scrollLeft,
          y: last.y - bounds.top + liveBody.scrollTop,
        }
        const rect = {
          left: Math.min(originContent.x, currContent.x),
          right: Math.max(originContent.x, currContent.x),
          top: Math.min(originContent.y, currContent.y),
          bottom: Math.max(originContent.y, currContent.y),
        }
        const hit = baseKeys.slice()
        const seen = new Set(hit)
        const nodes = liveBody.querySelectorAll('[data-fm-toaster-item-key]')
        for (const node of nodes) {
          const r = node.getBoundingClientRect()
          const itemTop = r.top - bounds.top + liveBody.scrollTop
          const itemBottom = r.bottom - bounds.top + liveBody.scrollTop
          const itemLeft = r.left - bounds.left + liveBody.scrollLeft
          const itemRight = r.right - bounds.left + liveBody.scrollLeft
          if (itemRight < rect.left || itemLeft > rect.right) continue
          if (itemBottom < rect.top || itemTop > rect.bottom) continue
          const key = node.getAttribute('data-fm-toaster-item-key') || ''
          if (key && !seen.has(key)) {
            seen.add(key)
            hit.push(key)
          }
        }
        const sig = hit.join('|')
        if (sig === lastKeySig) return
        lastKeySig = sig
        setSelectedKeys(hit)
        setAnchorKey(hit[0] || null)
      }

      const tick = () => {
        if (!running) return
        const liveBody = viewportRef.current || body
        const bounds = liveBody.getBoundingClientRect()
        const originViewX = originContent.x - liveBody.scrollLeft + bounds.left
        const originViewY = originContent.y - liveBody.scrollTop + bounds.top
        const left = Math.min(originViewX, last.x)
        const top = Math.min(originViewY, last.y)
        const right = Math.max(originViewX, last.x)
        const bottom = Math.max(originViewY, last.y)
        const cLeft = Math.max(left, bounds.left)
        const cTop = Math.max(top, bounds.top)
        const cRight = Math.min(right, bounds.right)
        const cBottom = Math.min(bottom, bounds.bottom)
        box.style.left = cLeft + 'px'
        box.style.top = cTop + 'px'
        box.style.width = Math.max(0, cRight - cLeft) + 'px'
        box.style.height = Math.max(0, cBottom - cTop) + 'px'
        box.style.display = moved && cRight > cLeft && cBottom > cTop ? 'block' : 'none'

        const edge = 28
        if (moved && last.y < bounds.top + edge) {
          liveBody.scrollTop -= 12
        } else if (moved && last.y > bounds.bottom - edge) {
          const max = liveBody.scrollHeight - liveBody.clientHeight
          if (liveBody.scrollTop < max) liveBody.scrollTop += 12
        }
        if (moved) updateHitSelection(liveBody)
        frame = requestAnimationFrame(tick)
      }

      const onMove = (moveEvent) => {
        moveEvent.preventDefault()
        last = { x: moveEvent.clientX, y: moveEvent.clientY }
        if (Math.abs(last.x - origin.x) > 3 || Math.abs(last.y - origin.y) > 3) {
          moved = true
          suppressBlankClickRef.current = true
        }
      }

      const onUp = () => {
        if (!running) return
        running = false
        if (frame) cancelAnimationFrame(frame)
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
        window.removeEventListener('pointercancel', onUp)
        window.removeEventListener('blur', onUp)
        if (marqueeAbortRef.current === forceAbort) marqueeAbortRef.current = null
        if (box.parentNode) box.parentNode.removeChild(box)
        document.body.style.userSelect = previousSelect
        if (!moved && baseKeys.length === 0) {
          clearSelection()
        }
      }
      const forceAbort = () => {
        if (!running) return
        running = false
        if (frame) cancelAnimationFrame(frame)
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
        window.removeEventListener('pointercancel', onUp)
        window.removeEventListener('blur', onUp)
        if (box.parentNode) box.parentNode.removeChild(box)
        document.body.style.userSelect = previousSelect
      }
      marqueeAbortRef.current = forceAbort

      frame = requestAnimationFrame(tick)
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp, { once: true })
      window.addEventListener('pointercancel', onUp, { once: true })
      window.addEventListener('blur', onUp, { once: true })
    }

    function openItemContextMenu(event, item) {
      event.preventDefault()
      event.stopPropagation()
      let nextKeys = cleanSelectedKeys
      if (!selectedKeySet.has(item.key)) {
        nextKeys = [item.key]
        setSelectedKeys(nextKeys)
        setAnchorKey(item.key)
      }
      const nextSet = new Set(nextKeys)
      const nextSelectedItems = visibleItems.filter((it) => nextSet.has(it.key))
      const nextSelectedOutputs = resolveSelectedOutputs(visibleItems, nextKeys)
      const menuItems = buildPopoverContextMenuItems({
        selectedItems: nextSelectedItems,
        selectedOutputs: nextSelectedOutputs,
        toasterId: toaster.id,
        win,
        toasterClient,
        onEnterFolder: enterFolderItem,
        onAfterMutate: () => {
          clearSelection()
          setFolderRefreshSeq((n) => n + 1)
        },
      })
      if (menuItems.length === 0) return
      const payload = {
        x: event.clientX || 0,
        y: event.clientY || 0,
        items: menuItems,
        targetKind: 'toaster-output',
        surfaceKind: 'toaster-popover',
      }
      if (onOpenMenu) onOpenMenu(payload)
      if (patch) patch({ menu: payload })
    }

    function startItemDrag(event, item) {
      event.stopPropagation()
      const useKeys = selectedKeySet.has(item.key) ? cleanSelectedKeys : [item.key]
      if (!selectedKeySet.has(item.key)) {
        setSelectedKeys([item.key])
        setAnchorKey(item.key)
      }
      const outputs = resolveSelectedOutputs(visibleItems, useKeys)
      if (outputs.length === 0 || !toasterClient) return
      if (typeof toasterClient.startOutputsDrag === 'function') {
        toasterClient.startOutputsDrag(event, outputs, toaster.id, win)
      } else if (item.kind === 'folder' && typeof toasterClient.startFolderGroupDrag === 'function') {
        toasterClient.startFolderGroupDrag(event, item.group, toaster.id, win)
      } else if (item.kind === 'file' && typeof toasterClient.startOutputDrag === 'function') {
        toasterClient.startOutputDrag(event, item.out, win)
      }
      isDraggingOutRef.current = true
      if (draggingOutTimerRef.current) clearTimeout(draggingOutTimerRef.current)
      draggingOutTimerRef.current = setTimeout(() => {
        draggingOutTimerRef.current = 0
        if (isDraggingOutRef.current) setDraggingOut(true)
      }, 0)
    }

    function attachFileIcon(node, out) {
      if (!node || !out || !icons || typeof icons.attachIcon !== 'function') return
      icons.attachIcon(node, { path: out.path, name: out.name, dir: false, size: out.size || 0 })
    }

    function renderItemGlyph(item, isList) {
      const cls = isList ? 'fm-toaster-list-icon' : 'fm-toaster-tile-icon'
      if (item.kind === 'folder') {
        return h(
          'span',
          { className: cls, 'aria-hidden': true },
          folderGlyphSvg(h, { workspace: false, compact: isList }),
        )
      }
      const fallbackGlyph = glyphFor ? glyphFor({ name: item.name, dir: false }) : '📄'
      return h(
        'span',
        {
          className: cls,
          'aria-hidden': true,
          ref: (node) => attachFileIcon(node, item.out),
        },
        fallbackGlyph,
      )
    }

    function renderDisplayItem(item) {
      const selected = selectedKeySet.has(item.key)
      const isList = viewMode === 'list'
      const isDir = item.kind === 'folder'
      const age = formatRelativeAge(item.mtimeMs)
      const listMetaParts = []
      if (isDir) {
        listMetaParts.push(`${item.count || 0} 项`)
        listMetaParts.push('单击进入')
      } else {
        if (age) listMetaParts.push(age)
        if (item.size > 0) listMetaParts.push(formatBytes(item.size))
        if (item.customRouteDirName) listMetaParts.push(`📁 ${item.customRouteDirName}`)
        else if (item.sourceFolder) listMetaParts.push(`来自 ${item.sourceFolder}`)
      }
      const listMeta = listMetaParts.join(' · ')
      const tooltip = isDir
        ? `${item.name}（${item.count || 0} 项）· 单击进入子目录 · Ctrl/Shift 多选`
        : `${item.name}${item.size > 0 ? '（' + formatBytes(item.size) + '）' : ''}${age ? ' · ' + age : ''} · 单击原位预览 · 双击打开 · 拖拽移出`

      const commonHandlers = {
        onPointerDown: (event) => {
          if (event.button !== 0) return
          if (
            event.target &&
            typeof event.target.closest === 'function' &&
            event.target.closest('[data-fm-toaster-del-item]')
          ) {
            event.stopPropagation()
            return
          }
          event.stopPropagation()
          if (event.ctrlKey || event.metaKey || event.shiftKey) return
          if (isDir) return
          applyItemSelection(event, item, true)
        },
        onClick: (event) => {
          event.stopPropagation()
          if (
            event.target &&
            typeof event.target.closest === 'function' &&
            event.target.closest('[data-fm-toaster-del-item]')
          ) {
            return
          }
          if (event.ctrlKey || event.metaKey || event.shiftKey) {
            applyItemSelection(event, item, false)
            return
          }
          if (isDir) {
            enterFolderItem(item)
            return
          }
          if (cleanSelectedKeys.length > 1 && selectedKeySet.has(item.key)) {
            applyItemSelection(event, item, false)
          } else if (!selectedKeySet.has(item.key)) {
            applyItemSelection(event, item, false)
          } else {
            previewItemImmediately(item)
          }
        },
        onDoubleClick: (event) => {
          event.stopPropagation()
          if (isDir) {
            enterFolderItem(item)
          } else if (toasterClient && typeof toasterClient.openExternal === 'function' && item.path) {
            toasterClient.openExternal(item.path)
          }
        },
        onContextMenu: (event) => openItemContextMenu(event, item),
      }

      if (isList) {
        return h(
          'div',
          Object.assign(
            {
              key: item.key,
              className: 'fm-toaster-list-row' + (selected ? ' is-selected' : ''),
              'data-fm-toaster-item-key': item.key,
              'data-fm-toaster-item-kind': item.kind,
              'data-fm-toaster-selected': selected ? '1' : '0',
              draggable: true,
              onDragStart: (event) => startItemDrag(event, item),
              title: tooltip,
            },
            commonHandlers,
          ),
          h(
            'div',
            { className: 'fm-toaster-list-main' },
            h(
              'div',
              { className: 'fm-toaster-file-name-cell' },
              renderItemGlyph(item, true),
              h('span', { className: 'fm-toaster-out-name' }, item.name),
              item.isNew ? h('span', { className: 'fm-toaster-new-badge' }, '新') : null,
            ),
            listMeta ? h('div', { className: 'fm-toaster-out-meta' }, listMeta) : null,
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'fm-toaster-row-del-btn',
              'data-fm-toaster-del-item': item.key,
              title: '移入回收站',
              'aria-label': '移入回收站',
              onClick: (event) => {
                event.stopPropagation()
                performTrashOutputs(item.outputs || [item.out])
              },
            },
            '×',
          ),
        )
      }

      // Compact Grid View: NO time shown, smaller 2-line name, clean marquee gaps around tiles.
      return h(
        'div',
        Object.assign(
          {
            key: item.key,
            className: 'fm-toaster-tile' + (selected ? ' is-selected' : ''),
            'data-fm-toaster-item-key': item.key,
            'data-fm-toaster-item-kind': item.kind,
            'data-fm-toaster-selected': selected ? '1' : '0',
            draggable: true,
            onDragStart: (event) => startItemDrag(event, item),
            title: tooltip,
          },
          commonHandlers,
        ),
        renderItemGlyph(item, false),
        h('div', { className: 'fm-toaster-tile-name' }, item.name),
      )
    }

    function findNativePendingForSession(sessionId) {
      if (!sessionId) return null
      return globalNativePending.find((item) => item && item.sessionId === sessionId && item.carrier) || null
    }

    function wrapCarrier(item) {
      const carrier = item && item.carrier
      if (!carrier || typeof carrier.answer !== 'function') return carrier
      const cached = wrappedCarriersRef.current.get(carrier)
      if (cached && cached.key === item.key) return cached.wrapped
      const wrapped = Object.create(carrier)
      if (typeof carrier.getSnapshot === 'function') {
        wrapped.getSnapshot = () => carrier.getSnapshot()
      }
      wrapped.answer = async (value) => {
        const result = await carrier.answer(value)
        if (rpc) {
          try {
            Promise.resolve(
              rpc('report', {
                event: 'toaster-pending-response',
                toasterId: toaster.id,
                sessionId: item.sessionId,
                kind: item.kind,
              }),
            ).catch(() => {})
          } catch {
            /* best effort */
          }
        }
        if (toasterClient && typeof toasterClient.refresh === 'function') {
          toasterClient.refresh({ force: true }).catch(() => {})
        }
        return result
      }
      wrappedCarriersRef.current.set(carrier, { key: item.key, wrapped })
      return wrapped
    }

    const totalRunningCount = model.activeJobs.length + model.pendingJobs.length
    const hasSelection = selectedOutputs.length > 0
    const visibleRoutes = (Array.isArray(toaster.watchRoutes) ? toaster.watchRoutes : []).filter(
      (r) => r && !r.hidden && r.folderPath,
    )
    const trippedRoute = visibleRoutes.find((r) => r.tripped) || null
    const autoScheduled = hasAutoSchedule(toaster)
    const schedulePaused = Boolean(autoScheduled && toaster.trigger && toaster.trigger.paused)
    const scheduleLabel = !autoScheduled
      ? ''
      : toaster.trigger && toaster.trigger.kind === 'interval' && Number(toaster.trigger.intervalMinutes) > 0
        ? `每 ${toaster.trigger.intervalMinutes} 分钟定时运行`
        : '每日首次打开自动运行'
    const mdProvider = getMarkdownProvider()
    const notifCwd = (win && win.path) || ''
    const effectiveTab = isNotifOnly
      ? 'notifications'
      : isFileOnly
        ? 'outputs'
        : bodyTab === 'notifications'
          ? 'notifications'
          : 'outputs'

    // Build 3-line stream lines for the focused running job
    const focusedStreamState = focusedJob && liveStream ? liveStream.getJobStream(focusedJob.id) : null
    const focusedLines = (() => {
      if (!focusedJob) return []
      if (focusedStreamState && Array.isArray(focusedStreamState.lines) && focusedStreamState.lines.length > 0) {
        return focusedStreamState.lines.slice(-3)
      }
      const fromJob = snippetLines(focusedJob.liveSnippet)
      if (fromJob.length > 0) return fromJob
      if (focusedJob === oldestRunning) {
        const fromSum = snippetLines(summary.liveSnippet)
        if (fromSum.length > 0) return fromSum
      }
      return [{ kind: 'thinking', icon: '✦', text: `正在处理 ${focusedJob.label || '任务'}…` }]
    })()
    const focusedActivity = (focusedStreamState && focusedStreamState.activity) || liveActivity || 'running'
    const focusedElapsedSec =
      focusedJob && Number(focusedJob.startedAt || focusedJob.createdAt) > 0
        ? Math.max(0, Math.round((Date.now() - Number(focusedJob.startedAt || focusedJob.createdAt)) / 1000))
        : 0

    return h(
      'div',
      {
        ref: popRef,
        className:
          'fm-toaster-popover' +
          (draggingOut ? ' is-dragging-out' : '') +
          (props && props.closing ? ' is-closing' : ''),
        'data-direction': coords.direction,
        'data-side': side,
        'data-fm-toaster-view-mode': viewMode,
        'data-fm-toaster-tab': effectiveTab,
        style: {
          left: coords.left + 'px',
          top: coords.top + 'px',
        },
        onPointerDown: (event) => event.stopPropagation(),
        onClick: (event) => event.stopPropagation(),
        onContextMenu: (event) => {
          event.preventDefault()
          event.stopPropagation()
        },
      },
      // Header: Squircle SVG + Clickable Title (opens outputDir) + Active-only LED | Actions
      h(
        'div',
        { className: 'fm-toaster-pop-head' },
        h(
          'div',
          { className: 'fm-toaster-pop-head-left' },
          h(
            'button',
            {
              type: 'button',
              className: 'fm-toaster-pop-title-btn',
              'data-fm-toaster-title-open-dir': '1',
              title: effectiveOpenDir ? `点击在主文件窗口打开产出目录（${effectiveOpenDir}）` : '点击打开产出目录',
              onClick: (event) => {
                event.stopPropagation()
                if (!effectiveOpenDir) {
                  if (typeof setTip === 'function') setTip('该动态目录面包机尚无已落地文件，产出后即可点击直达')
                  return
                }
                if (toasterClient && typeof toasterClient.openFolder === 'function') {
                  toasterClient.openFolder(effectiveOpenDir, win)
                }
              },
            },
            h(
              'span',
              {
                className: 'fm-toaster-pop-ico-sq',
                style: {
                  background: squircleBackground(accent, { isGlass, isLight }),
                  color: toasterAccentInk(accent, isLight),
                },
              },
              renderToasterGlyph(h, toaster.icon, { size: 13 }),
            ),
            h('strong', { className: 'fm-toaster-pop-title' }, toaster.name),
          ),
          renderLedDot(h, resolved.ledState, 7),
        ),
        h(
          'div',
          { className: 'fm-toaster-pop-head-right' },
          effectiveTab === 'outputs' && hasSelection
            ? h(
                'span',
                {
                  className: 'fm-toaster-pop-sel-pill',
                  'data-fm-toaster-count': '1',
                },
                `已选 ${cleanSelectedKeys.length}`,
              )
            : null,
          effectiveTab === 'outputs' && hasSelection
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'fm-toaster-pop-icon-btn is-trash-danger',
                  'data-fm-toaster-trash-selected': '1',
                  title: `删除选中 (${cleanSelectedKeys.length})`,
                  'aria-label': `删除选中 (${cleanSelectedKeys.length})`,
                  onClick: (event) => {
                    event.stopPropagation()
                    performTrashOutputs(selectedOutputs)
                  },
                },
                renderTrashSvg(h),
              )
            : null,
          toaster.inputMode === 'event'
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'fm-toaster-mini-btn primary',
                  'data-fm-toaster-run-event': '1',
                  title: '立即运行一次事件任务',
                  onClick: () => toasterClient.runEventToaster(toaster.id, win),
                },
                '▶ 运行',
              )
            : null,
          h(
            'button',
            {
              type: 'button',
              className: 'fm-toaster-pop-icon-btn' + (toaster.topbarPinned ? ' is-pinned' : ''),
              'data-fm-toaster-pin-topbar': '1',
              title: toaster.topbarPinned ? '已固定在桌面顶栏（点击取消）' : '固定到桌面顶栏',
              'aria-label': '固定到桌面顶栏',
              onClick: (event) => {
                event.stopPropagation()
                if (toasterClient && typeof toasterClient.updatePlacement === 'function') {
                  toasterClient.updatePlacement(
                    { op: toaster.topbarPinned ? 'unpinTopbar' : 'pinTopbar', toasterId: toaster.id },
                    win,
                  )
                }
              },
            },
            renderPushpinSvg(h, Boolean(toaster.topbarPinned)),
          ),
          effectiveTab === 'outputs'
            ? h(
                'div',
                { className: 'fm-toaster-view-seg', role: 'group', 'aria-label': '产物视图切换' },
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'fm-toaster-view-btn' + (viewMode === 'list' ? ' active' : ''),
                    'data-fm-toaster-view': 'list',
                    title: '列表视图',
                    onClick: () => changeViewMode('list'),
                  },
                  listViewSvg(h, { size: 12 }),
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'fm-toaster-view-btn' + (viewMode === 'grid' ? ' active' : ''),
                    'data-fm-toaster-view': 'grid',
                    title: '平铺视图',
                    onClick: () => changeViewMode('grid'),
                  },
                  gridViewSvg(h, { size: 12 }),
                ),
              )
            : null,
          h(
            'button',
            {
              type: 'button',
              className: 'fm-toaster-pop-icon-btn',
              title: '设置与文件夹监听',
              'aria-label': '设置',
              onClick: () => {
                if (onClose) onClose()
                toasterClient.openManager({ tab: 'config', selectedId: toaster.id })
              },
            },
            '⚙',
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'fm-toaster-pop-icon-btn',
              title: '关闭',
              'aria-label': '关闭',
              onClick: () => {
                if (onClose) onClose()
              },
            },
            '×',
          ),
        ),
      ),
      h(
        'div',
        { className: 'fm-toaster-pop-body' },
        // Tripped watch route alert bar (only shown on circuit-breaker trip)
        trippedRoute
          ? h(
              'div',
              { className: 'fm-toaster-watch-bar is-tripped', 'data-fm-toaster-watch-bar': '1' },
              h(
                'div',
                { className: 'fm-toaster-watch-info', title: trippedRoute.folderPath },
                h('span', { className: 'fm-toaster-watch-path' }, '📁 ' + trippedRoute.folderPath),
                trippedRoute.pausedReason
                  ? h('span', { className: 'fm-toaster-watch-reason' }, trippedRoute.pausedReason)
                  : null,
              ),
              h(
                'div',
                { className: 'fm-toaster-watch-actions' },
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'fm-toaster-mini-btn primary',
                    onClick: () =>
                      toasterClient.watchOp({ op: 'resume', toasterId: toaster.id, routeId: trippedRoute.id }, win),
                  },
                  '恢复监听',
                ),
              ),
            )
          : null,
        // Auto-schedule bar for event toasters
        autoScheduled
          ? h(
              'div',
              {
                className: 'fm-toaster-watch-bar' + (schedulePaused ? ' is-paused' : ''),
                'data-fm-toaster-schedule-bar': '1',
              },
              h(
                'div',
                { className: 'fm-toaster-watch-info' },
                h(
                  'span',
                  { className: 'fm-toaster-watch-path' },
                  '⏰ ' + scheduleLabel + (schedulePaused ? '（已暂停）' : '（自动运行中）'),
                ),
              ),
              h(
                'div',
                { className: 'fm-toaster-watch-actions' },
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'fm-toaster-mini-btn' + (schedulePaused ? ' primary' : ''),
                    'data-fm-toaster-schedule-toggle': '1',
                    onClick: () =>
                      toasterClient.control(
                        { op: schedulePaused ? 'resumeSchedule' : 'pauseSchedule', toasterId: toaster.id },
                        win,
                      ),
                  },
                  schedulePaused ? '恢复自动运行' : '暂停自动运行',
                ),
              ),
            )
          : null,
        // Pending Approvals Section
        model.pendingJobs.length > 0
          ? h(
              'div',
              {
                ref: pendingSecRef,
                className: 'fm-toaster-pop-sec fm-toaster-pending-sec' + (focusPending ? ' is-focused' : ''),
              },
              h(
                'div',
                { className: 'fm-toaster-pop-sec-head' },
                h('span', { className: 'fm-toaster-pending-title' }, '待人工审批（' + model.pendingJobs.length + '）'),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'fm-toaster-mini-btn danger',
                    onClick: () => toasterClient.control({ op: 'stopToaster', toasterId: toaster.id }, win),
                  },
                  '■ 全部停止',
                ),
              ),
              h(
                'div',
                { className: 'fm-toaster-pending-list' },
                model.pendingJobs.map((job) => {
                  const live = findNativePendingForSession(job.sessionId)
                  return h(
                    'div',
                    { key: job.id, className: 'fm-toaster-pending-item' },
                    h(
                      'div',
                      { className: 'fm-toaster-pending-item-head' },
                      renderLedDot(h, 'pending', 7),
                      h('span', { className: 'fm-toaster-job-name', title: job.label }, job.label),
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'fm-toaster-mini-btn',
                          title: '取消此任务',
                          onClick: () => toasterClient.control({ op: 'cancelJob', jobId: job.id }, win),
                        },
                        '×',
                      ),
                    ),
                    live && live.carrier
                      ? h(NativePendingCard, {
                          key: live.key || job.id,
                          pending: wrapCarrier(live),
                        })
                      : h(
                          'div',
                          { className: 'fm-toaster-pending-fallback' },
                          h('div', { className: 'fm-toaster-pending-desc' }, describePendingInput(job.pendingInput)),
                          job.sessionId && toasterClient && typeof toasterClient.openHostSessionFallback === 'function'
                            ? h(
                                'button',
                                {
                                  type: 'button',
                                  className: 'fm-toaster-mini-btn warn',
                                  'data-fm-toaster-host-fallback': job.sessionId,
                                  onClick: () => toasterClient.openHostSessionFallback(job.sessionId),
                                },
                                '在宿主中打开处理',
                              )
                            : null,
                        ),
                  )
                }),
              ),
            )
          : null,
        // Running Section: Oldest (or user-focused) 3-line stream + collapsible concurrent strip
        focusedJob
          ? h(
              'div',
              { className: 'fm-toaster-stream-card', 'data-fm-toaster-running-sec': '1' },
              h(
                'div',
                { className: 'fm-toaster-stream-head' },
                h(
                  'div',
                  { className: 'fm-toaster-stream-title' },
                  renderLedDot(h, focusedActivity, 8),
                  h('span', { className: 'fm-toaster-job-name', title: focusedJob.label }, focusedJob.label),
                  focusedJob === oldestRunning && otherConcurrentCount > 0
                    ? h('span', { className: 'fm-toaster-oldest-tag' }, '队列最旧')
                    : null,
                ),
                h(
                  'div',
                  { className: 'fm-toaster-stream-actions' },
                  focusedElapsedSec > 0
                    ? h('span', { className: 'fm-toaster-stream-sec' }, focusedElapsedSec + 's')
                    : null,
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'fm-toaster-mini-btn danger',
                      'data-fm-toaster-stop-all': '1',
                      onClick: () => toasterClient.control({ op: 'stopToaster', toasterId: toaster.id }, win),
                    },
                    '■ 全部停止',
                  ),
                ),
              ),
              h(
                'div',
                { className: 'fm-toaster-stream-box', 'data-fm-toaster-stream-box': '1' },
                focusedLines.map((line, idx) =>
                  h(
                    'div',
                    {
                      key: idx + '-' + line.text,
                      className: 'fm-toaster-stream-line' + (idx === focusedLines.length - 1 ? ' is-latest' : ''),
                    },
                    h('span', { className: 'fm-toaster-stream-ico' }, line.icon || '·'),
                    h('span', { className: 'fm-toaster-stream-txt' }, line.text),
                  ),
                ),
              ),
              otherConcurrentCount > 0
                ? h(
                    'div',
                    { className: 'fm-toaster-concurrent-wrap' },
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'fm-toaster-concurrent-toggle',
                        'data-fm-toaster-toggle-queue': '1',
                        onClick: () => {
                          const nextOpen = !expandedQueue
                          setExpandedQueue(nextOpen)
                          if (!nextOpen) {
                            setFocusedJobId(null)
                            if (liveStream) liveStream.clearFocus(toaster.id)
                          }
                        },
                      },
                      h(
                        'span',
                        null,
                        otherRunning.length > 0
                          ? `${expandedQueue ? '▾' : '▸'} 另有 ${otherRunning.length} 项并发处理中${queuedJobs.length > 0 ? ' · ' + queuedJobs.length + ' 项排队' : ''}`
                          : `${expandedQueue ? '▾' : '▸'} 另有 ${queuedJobs.length} 项排队等待`,
                      ),
                      otherRunning.length > 0
                        ? h('span', { className: 'fm-toaster-concurrent-hint' }, '按需切换流式')
                        : null,
                    ),
                    expandedQueue
                      ? h(
                          'div',
                          { className: 'fm-toaster-concurrent-list' },
                          otherRunning.map((job) => {
                            const jElapsed =
                              Number(job.startedAt || job.createdAt) > 0
                                ? Math.max(0, Math.round((Date.now() - Number(job.startedAt || job.createdAt)) / 1000))
                                : 0
                            return h(
                              'div',
                              {
                                key: job.id,
                                className: 'fm-toaster-concurrent-row is-running',
                                'data-fm-toaster-focus-job': job.id,
                                onClick: () => {
                                  setFocusedJobId(job.id)
                                  if (liveStream && job.sessionId) {
                                    liveStream.focusJob(toaster.id, job.id, job.sessionId)
                                  }
                                },
                              },
                              renderLedDot(h, 'running', 7),
                              h('span', { className: 'fm-toaster-job-name', title: job.label }, job.label),
                              h(
                                'span',
                                { className: 'fm-toaster-concurrent-switch' },
                                jElapsed > 0 ? `看流式 · ${jElapsed}s` : '看 3 行流式',
                              ),
                              h(
                                'button',
                                {
                                  type: 'button',
                                  className: 'fm-toaster-mini-btn',
                                  title: '取消此项',
                                  onClick: (ev) => {
                                    ev.stopPropagation()
                                    toasterClient.control({ op: 'cancelJob', jobId: job.id }, win)
                                  },
                                },
                                '×',
                              ),
                            )
                          }),
                          queuedJobs.map((job) =>
                            h(
                              'div',
                              { key: job.id, className: 'fm-toaster-concurrent-row is-queued' },
                              h('span', { className: 'fm-toaster-job-name', title: job.label }, '◌ ' + job.label),
                              h('span', { className: 'fm-toaster-job-tag' }, '排队中'),
                              h(
                                'button',
                                {
                                  type: 'button',
                                  className: 'fm-toaster-mini-btn',
                                  title: '取消此项',
                                  onClick: (ev) => {
                                    ev.stopPropagation()
                                    toasterClient.control({ op: 'cancelJob', jobId: job.id }, win)
                                  },
                                },
                                '×',
                              ),
                            ),
                          ),
                        )
                      : null,
                  )
                : null,
            )
          : queuedJobs.length > 0
            ? h(
                'div',
                { className: 'fm-toaster-pop-sec' },
                h(
                  'div',
                  { className: 'fm-toaster-pop-sec-head' },
                  h('span', null, '排队等待中（' + queuedJobs.length + '）'),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'fm-toaster-mini-btn danger',
                      onClick: () => toasterClient.control({ op: 'stopToaster', toasterId: toaster.id }, win),
                    },
                    '■ 全部停止',
                  ),
                ),
                h(
                  'div',
                  { className: 'fm-toaster-job-list' },
                  queuedJobs.slice(0, 6).map((job) =>
                    h(
                      'div',
                      { key: job.id, className: 'fm-toaster-job-row is-queued' },
                      h('span', { className: 'fm-toaster-job-name', title: job.label }, '◌ ' + job.label),
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'fm-toaster-mini-btn',
                          title: '取消此项',
                          onClick: () => toasterClient.control({ op: 'cancelJob', jobId: job.id }, win),
                        },
                        '×',
                      ),
                    ),
                  ),
                ),
              )
            : null,
        // Interrupted Jobs (crash recovery; NO temp-session buttons)
        model.interruptedJobs.length > 0
          ? h(
              'div',
              { className: 'fm-toaster-pop-sec' },
              h(
                'div',
                { className: 'fm-toaster-pop-sec-head' },
                h('span', null, '重启中断（' + model.interruptedJobs.length + '）'),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'fm-toaster-mini-btn primary',
                    onClick: () => toasterClient.control({ op: 'resumeInterrupted', toasterId: toaster.id }, win),
                  },
                  '继续运行',
                ),
              ),
              h(
                'div',
                { className: 'fm-toaster-job-list' },
                model.interruptedJobs
                  .slice(0, 6)
                  .map((job) =>
                    h(
                      'div',
                      { key: job.id, className: 'fm-toaster-job-row is-interrupted' },
                      renderLedDot(h, 'pending', 7),
                      h(
                        'div',
                        { className: 'fm-toaster-job-main' },
                        h('span', { className: 'fm-toaster-job-name', title: job.error || job.label }, job.label),
                      ),
                    ),
                  ),
              ),
            )
          : null,
        // Failed Jobs: full reason + SVG retry icon + dismiss × + 清空失败
        model.errorJobs.length > 0
          ? h(
              'div',
              { className: 'fm-toaster-err-sec', 'data-fm-toaster-error-sec': '1' },
              h(
                'div',
                { className: 'fm-toaster-pop-sec-head' },
                h('span', { className: 'fm-toaster-err-title' }, '失败任务（' + model.errorJobs.length + '）'),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'fm-toaster-mini-btn',
                    'data-fm-toaster-clear-errors': '1',
                    onClick: () => {
                      if (toasterClient && typeof toasterClient.clearErrors === 'function') {
                        toasterClient.clearErrors(toaster.id, win)
                      } else if (toasterClient) {
                        toasterClient.control({ op: 'clearErrors', toasterId: toaster.id }, win)
                      }
                    },
                  },
                  '清空失败',
                ),
              ),
              h(
                'div',
                { className: 'fm-toaster-err-list' },
                model.errorJobs.slice(0, 8).map((job) =>
                  h(
                    'div',
                    { key: job.id, className: 'fm-toaster-err-card' },
                    h(
                      'div',
                      { className: 'fm-toaster-err-row' },
                      h('span', { className: 'fm-toaster-job-name', title: job.label }, job.label),
                      h(
                        'div',
                        { className: 'fm-toaster-err-actions' },
                        h(
                          'button',
                          {
                            type: 'button',
                            className: 'fm-toaster-pop-icon-btn',
                            'data-fm-toaster-retry-job': job.id,
                            title: '重试',
                            'aria-label': '重试',
                            onClick: () => toasterClient.control({ op: 'retryJob', jobId: job.id }, win),
                          },
                          renderRetrySvg(h),
                        ),
                        h(
                          'button',
                          {
                            type: 'button',
                            className: 'fm-toaster-pop-icon-btn is-danger',
                            'data-fm-toaster-dismiss-job': job.id,
                            title: '忽略',
                            'aria-label': '忽略',
                            onClick: () => {
                              if (toasterClient && typeof toasterClient.dismissJob === 'function') {
                                toasterClient.dismissJob(toaster.id, job.id, win)
                              } else if (toasterClient) {
                                toasterClient.control({ op: 'dismissJob', toasterId: toaster.id, jobId: job.id }, win)
                              }
                            },
                          },
                          '×',
                        ),
                      ),
                    ),
                    job.error ? h('div', { className: 'fm-toaster-err-reason' }, job.error) : null,
                  ),
                ),
              ),
            )
          : null,
        // Hybrid mode body tab switcher
        isHybrid
          ? h(
              'div',
              { className: 'fm-toaster-pop-tabs', 'data-fm-toaster-pop-tabs': '1' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'fm-toaster-tab-btn' + (effectiveTab === 'outputs' ? ' active' : ''),
                  'data-fm-toaster-tab-btn': 'outputs',
                  onClick: () => setBodyTab('outputs'),
                },
                `📁 产物 (${visibleItems.length})`,
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'fm-toaster-tab-btn' + (effectiveTab === 'notifications' ? ' active' : ''),
                  'data-fm-toaster-tab-btn': 'notifications',
                  onClick: () => setBodyTab('notifications'),
                },
                `🔔 通知 (${model.notifications.length})`,
              ),
            )
          : null,
        // Body: Notifications OR Real Output Folder
        effectiveTab === 'notifications'
          ? h(
              'div',
              { className: 'fm-toaster-pop-sec fm-toaster-pop-notifs', 'data-fm-toaster-notifs': '1' },
              h(
                'div',
                { className: 'fm-toaster-pop-toolbar' },
                h('span', { className: 'fm-toaster-pop-count' }, `通知摘要（${model.notifications.length} 条）`),
                model.notifications.length > 0
                  ? h(
                      'button',
                      {
                        type: 'button',
                        className: 'fm-toaster-mini-btn',
                        onClick: () =>
                          toasterClient.handleOutputs({ op: 'clearNotifications', toasterId: toaster.id }, win),
                      },
                      '清空通知',
                    )
                  : null,
              ),
              model.notifications.length === 0
                ? h(
                    'div',
                    { className: 'fm-toaster-pop-empty' },
                    totalRunningCount > 0
                      ? '正在后台执行中，有新动态时会在此推送摘要…'
                      : '暂无通知摘要（无更新时自动静默）',
                  )
                : h(
                    'div',
                    { className: 'fm-toaster-notif-list' },
                    model.notifications.map((notif) =>
                      h(
                        'div',
                        {
                          key: notif.id,
                          className:
                            'fm-toaster-notif-card' +
                            (notif.level === 'error' ? ' is-error' : notif.level === 'warn' ? ' is-warn' : ''),
                        },
                        h(
                          'div',
                          { className: 'fm-toaster-notif-head' },
                          h('strong', { className: 'fm-toaster-notif-title' }, notif.title || toaster.name),
                          notif.createdAt
                            ? h(
                                'span',
                                { className: 'fm-toaster-notif-time' },
                                new Date(notif.createdAt).toLocaleString(),
                              )
                            : null,
                          h(
                            'button',
                            {
                              type: 'button',
                              className: 'fm-toaster-mini-btn',
                              title: '删除此条通知',
                              onClick: () =>
                                toasterClient.handleOutputs(
                                  { op: 'deleteNotification', notificationId: notif.id },
                                  win,
                                ),
                            },
                            '×',
                          ),
                        ),
                        mdProvider && typeof mdProvider.renderMarkdown === 'function'
                          ? h(
                              'div',
                              { className: 'fm-toaster-notif-body fm-ai-md', 'data-fm-toaster-notif-md': '1' },
                              mdProvider.renderMarkdown(notif.body || '', {
                                sessionId: 'toaster-notif:' + toaster.id,
                                messageId: notif.id || 'n',
                                blockIndex: 0,
                                cwd: notifCwd,
                                onOpenFile: onOpenFileLink
                                  ? (filePath, line) => onOpenFileLink(filePath, line, win)
                                  : undefined,
                              }),
                            )
                          : h('div', { className: 'fm-toaster-notif-body is-plain' }, notif.body || ''),
                        Array.isArray(notif.outputs) && notif.outputs.length > 0
                          ? h(
                              'div',
                              { className: 'fm-toaster-notif-foot' },
                              notif.outputs.slice(0, 3).map((out) =>
                                h(
                                  'button',
                                  {
                                    key: out.id || out.path,
                                    type: 'button',
                                    className: 'fm-toaster-mini-btn',
                                    onClick: () => toasterClient.previewOutput(out, win),
                                  },
                                  '📄 ' + (out.name || '产物'),
                                ),
                              ),
                            )
                          : null,
                      ),
                    ),
                  ),
            )
          : h(
              'div',
              { className: 'fm-toaster-pop-sec fm-toaster-pop-outputs' },
              // Conditional slim subfolder breadcrumb bar ONLY when inside a subfolder (selection lives in fixed-height header to prevent marquee layout oscillation)
              inSubfolder
                ? h(
                    'div',
                    { className: 'fm-toaster-pop-cond-bar', 'data-fm-toaster-toolbar': '1' },
                    h(
                      'div',
                      { className: 'fm-toaster-pop-tb-group' },
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'fm-toaster-pop-icon-btn',
                          'data-fm-toaster-back': '1',
                          title: '返回上一层 (Backspace / Esc)',
                          'aria-label': '返回上一层',
                          onClick: navigateUp,
                        },
                        renderBackArrowSvg(h),
                      ),
                      h('span', { className: 'fm-toaster-pop-folder-crumb', title: subFolderLabel }, subFolderLabel),
                    ),
                  )
                : null,
              visibleItems.length === 0
                ? h(
                    'div',
                    { className: 'fm-toaster-pop-empty' },
                    folderListing.error
                      ? [
                          h(
                            'div',
                            { key: 'err', style: { color: '#fca5a5', marginBottom: '6px' } },
                            '⚠️ ' + folderListing.error,
                          ),
                          subPath
                            ? h(
                                'button',
                                {
                                  key: 'up',
                                  type: 'button',
                                  className: 'fm-toaster-mini-btn',
                                  onClick: navigateUp,
                                },
                                '返回上级目录',
                              )
                            : null,
                        ]
                      : totalRunningCount > 0
                        ? '正在后台处理中，完成后产物会直接落入此目录…'
                        : '暂无文件 · 拖入文件到此卡片开始处理',
                  )
                : h(
                    'div',
                    {
                      ref: viewportRef,
                      className: 'fm-toaster-out-viewport' + (viewMode === 'grid' ? ' is-grid' : ' is-list'),
                      'data-fm-toaster-viewport': '1',
                      onPointerDown: (event) => {
                        if (event.button !== 0) return
                        if (
                          event.target &&
                          typeof event.target.closest === 'function' &&
                          event.target.closest('[data-fm-toaster-item-key]')
                        ) {
                          return
                        }
                        startPopoverMarquee(event)
                      },
                      onClick: (event) => {
                        event.stopPropagation()
                        if (suppressBlankClickRef.current) {
                          suppressBlankClickRef.current = false
                          return
                        }
                        clearSelection()
                      },
                    },
                    h(
                      'div',
                      { className: viewMode === 'grid' ? 'fm-toaster-out-grid' : 'fm-toaster-list' },
                      visibleItems.map(renderDisplayItem),
                    ),
                  ),
            ),
      ),
    )
  }

  return { ToasterPopover }
}

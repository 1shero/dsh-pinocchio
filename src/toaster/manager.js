// Streamlined Non-Modal Floating Toaster Management Console (v4):
// - Left sidebar: sole `＋ 新建面包机` button, search, card-tinted fixed-34px list rows
//   (NO leading color dot), `📡N` watch indicator, hover-reveal / active-pinned ★ (rail) & 📌 (topbar)
//   SVG toggle buttons immediately after name.
// - Right pane: NO Display-Position section, NO All-Outputs tab (keeps 🔔 通知记录 tab for
//   notification/hybrid cards), tactile clickable Output Folder path button (NO ↗, NO separate open button)
//   + `更改目录…`, single-line compact Watch Routes ([small switch] + [📁 src] → [📂 dst] + [⚙ menu],
//   NO status badges, NO ↗), collapsible `进阶设置` & `卡片开发`, and Safe Delete Confirmation Modal.
// Zero module-level mutable state.
import { attachWindowPointerDrag, clampFloatBounds } from './float-bounds.js'
import { renderToasterGlyph } from './icons.js'
import {
  WIZARD_MODEL_TIERS,
  WIZARD_PROMPT_TEMPLATES,
  applyModelTier,
  draftToToasterPayload,
  inferModelTier,
} from './presets.js'
import {
  TOASTER_COLOR_PRESETS,
  TOASTER_ICON_PRESETS,
  TOASTER_LED_SPECS,
  buildPopoverModel,
  clampRailColumns,
  hasAutoSchedule,
  normalizeRailSide,
  normalizeToasterKey,
  resolveToasterLedAndStatus,
  squircleBackground,
  toasterAccentInk,
} from './state.js'

function toEditDraft(toaster) {
  const t = toaster && typeof toaster === 'object' ? toaster : {}
  const trig = t.trigger && typeof t.trigger === 'object' ? t.trigger : {}
  const filter = t.fileFilter && typeof t.fileFilter === 'object' ? t.fileFilter : {}
  const code = t.code && typeof t.code === 'object' ? t.code : {}
  const railPin = t.railPinned !== undefined ? Boolean(t.railPinned) : Boolean(t.pinned)
  return {
    id: t.id || '',
    name: t.name || '未命名面包机',
    icon: t.icon || '🍞',
    color: t.color || '#f59e0b',
    description: t.description || '',
    inputMode: t.inputMode === 'event' ? 'event' : 'file',
    modelTier: inferModelTier(t),
    engine: t.engine || 'agent',
    model: t.model || '',
    effort: t.effort || '',
    permission: t.permission || '',
    useSourceWorkspaceCwd: Boolean(t.useSourceWorkspaceCwd),
    prompt: t.prompt || '',
    code: {
      mode:
        code.mode === 'script-only' || code.mode === 'pre-script' || code.mode === 'post-script' ? code.mode : 'none',
      runtime: code.runtime === 'python' || code.runtime === 'pwsh' ? code.runtime : 'node',
      entry: typeof code.entry === 'string' ? code.entry : '',
      script: typeof code.script === 'string' ? code.script : '',
    },
    deliveryMode: t.deliveryMode || 'file',
    outputMode: 'store',
    outputDir: t.outputDir || t.storeDir || '',
    managedOutputDir: Boolean(t.managedOutputDir),
    storeDir: t.outputDir || t.storeDir || '',
    toastEnabled: t.toastEnabled !== false,
    muted: Boolean(t.muted),
    batchMode: t.batchMode || 'per-file',
    extensionsText: Array.isArray(filter.extensions) ? filter.extensions.join(', ') : '',
    excludeGlobs: Array.isArray(filter.excludeGlobs) ? filter.excludeGlobs.slice() : [],
    maxSizeMb:
      Number.isFinite(Number(filter.maxSizeMb)) && Number(filter.maxSizeMb) > 0 ? Number(filter.maxSizeMb) : 100,
    outputFilenameTemplate: t.outputFilenameTemplate || '{{stem}}.summary.md',
    mergedFilenameTemplate: t.mergedFilenameTemplate || '{{folder_or_toaster}}_{{date}}.summary.md',
    trigger: {
      kind: trig.kind || 'manual',
      dailyOnOpen: Boolean(trig.dailyOnOpen),
      intervalMinutes: Number(trig.intervalMinutes) || 60,
      cooldownMinutes: Number.isFinite(Number(trig.cooldownMinutes)) ? Number(trig.cooldownMinutes) : 15,
      paused: Boolean(trig.paused),
    },
    railPinned: railPin,
    pinned: railPin,
    topbarPinned: Boolean(t.topbarPinned),
  }
}

function renderStarSvg(h, active) {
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
    h('polygon', {
      points: '12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2',
    }),
  )
}

function renderPinSvg(h, active) {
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

function formatTestStreamLines(liveTestStream, testRun, testBusy) {
  if (!testBusy) return []
  if (liveTestStream && Array.isArray(liveTestStream.lines) && liveTestStream.lines.length > 0) {
    const out = liveTestStream.lines
      .slice(-3)
      .map((item) =>
        item && typeof item === 'object'
          ? { icon: String(item.icon || '·'), text: String(item.text || '') }
          : { icon: '·', text: String(item || '') },
      )
      .filter((item) => item.text)
    if (out.length > 0) return out
  }
  if (testRun && testRun.liveSnippet) {
    const out = String(testRun.liveSnippet)
      .replace(/\r\n?/g, '\n')
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(-3)
      .map((text) => ({ icon: '✎', text }))
    if (out.length > 0) return out
  }
  return [{ icon: '✦', text: '正在隔离沙箱中试运行…' }]
}

function renderLedDot(h, ledState, sizePx = 7) {
  if (!ledState || ledState === 'idle') return null
  const spec = TOASTER_LED_SPECS[ledState]
  if (!spec) return null
  const animCls = spec.blink === 'fast' ? ' is-fast' : spec.blink === 'pulse' ? ' is-pulse' : ''
  const shadow =
    spec.glow && spec.glow !== 'none'
      ? `0 0 0 1.5px var(--fm-rail-cutout, rgba(20,22,30,.8)), 0 0 7px ${spec.glow}`
      : '0 0 0 1.5px var(--fm-rail-cutout, rgba(20,22,30,.8))'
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

function renderFloatCloseDot(h, onClose) {
  return h(
    'div',
    { className: 'fm-traffic-lights is-single', role: 'group', 'aria-label': '窗口控制' },
    h(
      'button',
      {
        type: 'button',
        className: 'fm-tl-btn is-close',
        title: '关闭',
        'aria-label': '关闭',
        onClick: (event) => {
          event.stopPropagation()
          onClose()
        },
      },
      h(
        'svg',
        {
          className: 'fm-tl-glyph',
          width: 7,
          height: 7,
          viewBox: '0 0 10 10',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.75,
          strokeLinecap: 'round',
          'aria-hidden': 'true',
        },
        h('path', { d: 'M2.3 2.3l5.4 5.4M7.7 2.3l-5.4 5.4' }),
      ),
    ),
  )
}

function initialManagerBounds() {
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1280
  const vh = typeof window !== 'undefined' ? window.innerHeight : 760
  const width = Math.min(796, Math.max(560, vw - 48))
  const height = Math.min(596, Math.max(420, vh - 84))
  const left = Math.max(16, Math.round((vw - width) / 2))
  const top = Math.max(44, Math.round((vh - height) / 2))
  return { left, top, width, height }
}

export function createToasterManager(deps) {
  const h = deps.h
  const React = deps.React
  const getState = deps.getState
  const toasterClient = deps.toasterClient
  const liveStream = deps.liveStream || null
  const drag = deps.drag || null
  const focusedWindow = typeof deps.focusedWindow === 'function' ? deps.focusedWindow : () => null
  const getMarkdownProvider = typeof deps.getMarkdownProvider === 'function' ? deps.getMarkdownProvider : () => null
  const onOpenFileLink = typeof deps.onOpenFileLink === 'function' ? deps.onOpenFileLink : null

  function ToasterManagerModal(props) {
    const modal = props.modal || {}
    const state = getState()
    const isGlass = state.wmTheme === 'glass'
    const isLight = state.effectiveAppearance === 'light'
    const toasterState = state.toaster || {}
    const toasters = Array.isArray(toasterState.toasters) ? toasterState.toasters : []
    const placements = toasterState.placements || {
      byWorkspace: {},
      railPrefs: { columns: 1, side: 'right', collapsed: false, splitRatio: 0.62, soundMuted: false },
    }
    const summaryMap = (toasterState.activeSummary && toasterState.activeSummary.byToaster) || {}
    const batches = Array.isArray(toasterState.batches) ? toasterState.batches : []
    const notifications = Array.isArray(toasterState.notifications) ? toasterState.notifications : []
    const testRun = toasterState.testRun || null
    const wsKey = normalizeToasterKey(modal.workspaceKey || '')

    const activeToasters = toasters.filter((t) => t && !t.archived)

    const [bounds, setBounds] = React.useState(initialManagerBounds)
    const [search, setSearch] = React.useState('')
    const [selectedId, setSelectedId] = React.useState(() => {
      if (modal.selectedId && activeToasters.some((t) => t.id === modal.selectedId)) return modal.selectedId
      return (activeToasters[0] && activeToasters[0].id) || ''
    })
    const [rightTab, setRightTab] = React.useState(() => (modal.tab === 'notifications' ? 'notifications' : 'config'))
    const [showIconPicker, setShowIconPicker] = React.useState(false)
    const [showColorPicker, setShowColorPicker] = React.useState(false)
    const [advancedOpen, setAdvancedOpen] = React.useState(false)
    const [cardDevOpen, setCardDevOpen] = React.useState(false)
    const [pickingKey, setPickingKey] = React.useState('')
    const [dirty, setDirty] = React.useState(false)
    const [saving, setSaving] = React.useState(false)

    // Watch route inline add + gear dropdown state
    const [addingRoute, setAddingRoute] = React.useState(false)
    const [newRouteFolder, setNewRouteFolder] = React.useState('')
    const [newRouteOutputDir, setNewRouteOutputDir] = React.useState('')
    const [newRouteWatchMode, setNewRouteWatchMode] = React.useState('incremental')
    const [routeError, setRouteError] = React.useState('')
    const [openRouteMenuId, setOpenRouteMenuId] = React.useState('')

    // Safe delete confirmation modal state
    const [deleteTarget, setDeleteTarget] = React.useState(null) // toaster object
    const [deleteTrashManaged, setDeleteTrashManaged] = React.useState(false)

    // Inline test run in Advanced drawer
    const [advTestPath, setAdvTestPath] = React.useState('')
    const [advTestDragOver, setAdvTestDragOver] = React.useState(false)

    const selectedToaster = activeToasters.find((t) => t.id === selectedId) || activeToasters[0] || null
    const [draft, setDraft] = React.useState(() => (selectedToaster ? toEditDraft(selectedToaster) : null))
    const [, setStreamTick] = React.useState(0)
    // Keep new hooks after existing slots so unit-test slot indices (e.g. slot 6 = advancedOpen) stay invariant.
    const [reloadingConfigs, setReloadingConfigs] = React.useState(false)
    const [reloadFeedback, setReloadFeedback] = React.useState(null)
    const prevSelectedIdRef = React.useRef(selectedToaster ? selectedToaster.id : '')
    const selectedIdRef = React.useRef(selectedToaster ? selectedToaster.id : '')
    selectedIdRef.current = selectedToaster ? selectedToaster.id : ''
    const editGenRef = React.useRef(0)
    const floatDragCleanupRef = React.useRef(null)
    const localTestPendingRef = React.useRef(false)
    const [deleting, setDeleting] = React.useState(false)

    React.useEffect(() => {
      if (!liveStream) return undefined
      return liveStream.subscribe(() => setStreamTick((n) => (n + 1) % 100000))
    }, [liveStream])

    React.useEffect(() => {
      return () => {
        if (typeof floatDragCleanupRef.current === 'function') {
          floatDragCleanupRef.current()
          floatDragCleanupRef.current = null
        }
        toasterClient.cleanupTestRun({ force: true }).catch(() => {})
      }
    }, [])

    React.useEffect(() => {
      if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined
      const onResize = () => setBounds((prev) => clampFloatBounds(prev, { minW: 540, minH: 380 }))
      window.addEventListener('resize', onResize)
      return () => window.removeEventListener('resize', onResize)
    }, [])

    React.useEffect(() => {
      if (modal.selectedId && activeToasters.some((t) => t.id === modal.selectedId)) {
        setSelectedId(modal.selectedId)
      }
    }, [modal.selectedId, activeToasters.length])

    React.useEffect(() => {
      const nextId = selectedToaster ? selectedToaster.id : ''
      if (prevSelectedIdRef.current === nextId) return
      prevSelectedIdRef.current = nextId
      if (!selectedToaster) {
        setDraft(null)
        setDirty(false)
        return
      }
      setDraft(toEditDraft(selectedToaster))
      setDirty(false)
      setShowIconPicker(false)
      setShowColorPicker(false)
      setAddingRoute(false)
      setOpenRouteMenuId('')
      setRouteError('')
      setRightTab('config')
      toasterClient.cleanupTestRun().catch(() => {})
    }, [selectedToaster && selectedToaster.id])

    React.useEffect(() => {
      if (!openRouteMenuId || typeof document === 'undefined') return undefined
      const onDown = (event) => {
        const target = event && event.target
        if (target && typeof target.closest === 'function' && target.closest('[data-fm-route-menu-wrap]')) return
        setOpenRouteMenuId('')
      }
      document.addEventListener('pointerdown', onDown, true)
      return () => document.removeEventListener('pointerdown', onDown, true)
    }, [openRouteMenuId])

    function confirmDiscardDirty(actionLabel) {
      if (!dirty) return true
      if (typeof window !== 'undefined' && typeof window.confirm === 'function') {
        return window.confirm(`当前面包机有未保存的修改，确定放弃并${actionLabel}吗？`)
      }
      return true
    }

    function requestCloseManager() {
      if (!confirmDiscardDirty('关闭')) return
      toasterClient.closeManager()
    }

    React.useEffect(() => {
      if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return undefined
      const onKey = (event) => {
        if (!event || event.key !== 'Escape') return
        const st = getState()
        if (!st || st.dialog || st.menu || st.toasterPopover || st.toasterWizard) return
        event.preventDefault()
        event.stopPropagation()
        if (deleteTarget) {
          closeDeleteModal()
        } else if (openRouteMenuId) {
          setOpenRouteMenuId('')
        } else {
          requestCloseManager()
        }
      }
      document.addEventListener('keydown', onKey, true)
      return () => document.removeEventListener('keydown', onKey, true)
    }, [Boolean(deleteTarget), deleting, openRouteMenuId, dirty])

    async function browseDirectory(key, title, initialPath, onPicked) {
      if (pickingKey || typeof toasterClient.pickDirectory !== 'function') return
      const targetId = selectedToaster ? selectedToaster.id : ''
      setPickingKey(key)
      try {
        const res = await toasterClient.pickDirectory({ title, initialPath }, focusedWindow())
        if (
          res &&
          res.ok &&
          !res.cancelled &&
          res.path &&
          typeof onPicked === 'function' &&
          (!targetId || selectedIdRef.current === targetId)
        ) {
          onPicked(res.path)
        }
      } finally {
        setPickingKey('')
      }
    }

    function startFloatDrag(event) {
      if (!event || event.button !== 0) return
      if (
        event.target &&
        typeof event.target.closest === 'function' &&
        event.target.closest('button, input, select, textarea')
      ) {
        return
      }
      event.preventDefault()
      event.stopPropagation()
      const startX = event.clientX
      const startY = event.clientY
      const origLeft = bounds.left
      const origTop = bounds.top
      const onMove = (e) => {
        setBounds((prev) =>
          clampFloatBounds(
            Object.assign({}, prev, { left: origLeft + (e.clientX - startX), top: origTop + (e.clientY - startY) }),
            { minW: 540, minH: 380 },
          ),
        )
      }
      attachWindowPointerDrag(floatDragCleanupRef, onMove)
    }

    function startFloatResize(event) {
      if (!event || event.button !== 0) return
      event.preventDefault()
      event.stopPropagation()
      const startX = event.clientX
      const startY = event.clientY
      const origW = bounds.width
      const origH = bounds.height
      const onMove = (e) => {
        setBounds((prev) =>
          clampFloatBounds(
            Object.assign({}, prev, { width: origW + (e.clientX - startX), height: origH + (e.clientY - startY) }),
            { minW: 540, minH: 380 },
          ),
        )
      }
      attachWindowPointerDrag(floatDragCleanupRef, onMove)
    }

    function updateDraft(patchOrFn) {
      editGenRef.current += 1
      if ((getState().toaster && getState().toaster.testRun) || localTestPendingRef.current) {
        toasterClient.cleanupTestRun({ force: true }).catch(() => {})
      }
      setDraft((prev) => {
        if (!prev) return prev
        return typeof patchOrFn === 'function' ? patchOrFn(prev) : Object.assign({}, prev, patchOrFn)
      })
      setDirty(true)
    }

    async function saveDraft() {
      if (!draft || !selectedToaster || saving) return
      setSaving(true)
      try {
        await toasterClient.cleanupTestRun({ force: true })
        const built = draftToToasterPayload(draft)
        const latestToaster = activeToasters.find((t) => t.id === selectedToaster.id) || selectedToaster
        built.railPinned = latestToaster.railPinned !== undefined ? Boolean(latestToaster.railPinned) : built.railPinned
        built.pinned = latestToaster.pinned !== undefined ? Boolean(latestToaster.pinned) : built.pinned
        built.topbarPinned = Boolean(latestToaster.topbarPinned)
        if (built.trigger && latestToaster.trigger && latestToaster.trigger.paused !== undefined) {
          built.trigger.paused = Boolean(latestToaster.trigger.paused)
        }
        const payload = Object.assign(built, { id: selectedToaster.id })
        const res = await toasterClient.saveToaster({ op: 'upsert', toaster: payload }, focusedWindow())
        if (res && res.ok) {
          if (res.toaster && selectedIdRef.current === selectedToaster.id) {
            setDraft(toEditDraft(res.toaster))
          }
          setDirty(false)
        }
      } finally {
        setSaving(false)
      }
    }

    async function saveQuickField(patchFields) {
      if (!selectedToaster) {
        updateDraft(patchFields)
        return
      }
      const targetId = selectedToaster.id
      const wasDirty = dirty
      const prevSnap = toEditDraft(selectedToaster)
      updateDraft(patchFields)
      if (!wasDirty) {
        const expectedGen = editGenRef.current
        const res = await toasterClient.saveToaster(
          { op: 'upsert', toaster: Object.assign({ id: targetId }, patchFields) },
          focusedWindow(),
        )
        if (selectedIdRef.current !== targetId || editGenRef.current !== expectedGen) return
        if (res && res.ok) {
          if (res.toaster) setDraft(toEditDraft(res.toaster))
          setDirty(false)
        } else {
          setDraft(prevSnap)
          setDirty(false)
        }
      }
    }

    async function runManagerTest(paths) {
      if (localTestPendingRef.current || !draft) return
      const tr = getState().toaster && getState().toaster.testRun
      if (tr && (tr.status === 'running' || tr.status === 'pending')) return
      localTestPendingRef.current = true
      try {
        await toasterClient.startTestRun(draftToToasterPayload(draft), paths, focusedWindow())
      } finally {
        localTestPendingRef.current = false
      }
    }

    async function submitNewRoute() {
      if (!selectedToaster) return
      const folderPath = newRouteFolder.trim()
      if (!folderPath) {
        setRouteError('请选择要监听的文件夹路径')
        return
      }
      setRouteError('')
      const customOut = newRouteOutputDir.trim()
      const res = await toasterClient.watchOp(
        {
          op: 'bind',
          toasterId: selectedToaster.id,
          folderPath,
          watchMode: newRouteWatchMode,
          outputMode: 'store',
          outputDir: customOut,
          storeDir: customOut,
          silentError: true,
        },
        focusedWindow(),
      )
      if (!res || !res.ok) {
        setRouteError((res && res.error) || '绑定文件夹监听路由失败')
        return
      }
      setAddingRoute(false)
      setNewRouteFolder('')
      setNewRouteOutputDir('')
      setRouteError('')
    }

    function openCreateWizard() {
      if (!confirmDiscardDirty('打开新建向导')) return
      toasterClient.closeManager()
      toasterClient.openWizard({
        workspaceKey: wsKey,
        workspacePath:
          focusedWindow() && typeof toasterClient.resolveWorkspacePath === 'function'
            ? toasterClient.resolveWorkspacePath(focusedWindow())
            : '',
        returnToManager: true,
      })
    }

    function closeDeleteModal() {
      if (deleting) return
      setDeleteTarget(null)
      setDeleteTrashManaged(false)
    }

    function openPathInWindow(dirPath) {
      const clean = String(dirPath || '').trim()
      if (!clean) return
      if (toasterClient && typeof toasterClient.openFolder === 'function') {
        toasterClient.openFolder(clean, focusedWindow())
      }
    }

    async function confirmDeleteToaster() {
      if (!deleteTarget || deleting) return
      const target = deleteTarget
      const trashManaged = Boolean(target.managedOutputDir && deleteTrashManaged)
      setDeleting(true)
      try {
        const res = await toasterClient.saveToaster(
          { op: 'removeToaster', id: target.id, trashManagedDir: trashManaged },
          focusedWindow(),
        )
        if (res && res.ok) {
          setDeleteTarget(null)
          setDeleteTrashManaged(false)
          const nextRemaining = activeToasters.filter((t) => t.id !== target.id)
          if (selectedId === target.id) {
            setSelectedId((nextRemaining[0] && nextRemaining[0].id) || '')
          }
        }
      } finally {
        setDeleting(false)
      }
    }

    const q = search.trim().toLowerCase()
    const visibleList = activeToasters.filter((t) => {
      if (!q) return true
      return (t.name || '').toLowerCase().includes(q) || (t.description || '').toLowerCase().includes(q)
    })

    const columns = clampRailColumns(placements.railPrefs && placements.railPrefs.columns)
    const side = normalizeRailSide(placements.railPrefs && placements.railPrefs.side)
    const mdProvider = getMarkdownProvider()
    const curWin = focusedWindow()
    const wsPath =
      curWin && typeof toasterClient.resolveWorkspacePath === 'function'
        ? toasterClient.resolveWorkspacePath(curWin)
        : (curWin && curWin.path) || ''
    const routes =
      selectedToaster && Array.isArray(selectedToaster.watchRoutes)
        ? selectedToaster.watchRoutes.filter((r) => r && !r.hidden)
        : []
    const autoSched = Boolean(selectedToaster && hasAutoSchedule(selectedToaster))
    const schedPaused = Boolean(autoSched && selectedToaster.trigger && selectedToaster.trigger.paused)

    const deliveryMode = (draft && draft.deliveryMode) || (selectedToaster && selectedToaster.deliveryMode) || 'file'
    const isNotifOnly = deliveryMode === 'notification'
    const isFileOnly = deliveryMode === 'file'
    const showFileSection = !isNotifOnly
    const showNotifSection = !isFileOnly

    const outModel = selectedToaster
      ? buildPopoverModel(selectedToaster.id, batches, notifications, { scopeKey: 'all' })
      : null
    const effectiveCardDir = (draft && draft.outputDir) || (selectedToaster && selectedToaster.outputDir) || ''

    function renderNotificationsTab() {
      if (!selectedToaster || !outModel) return null
      return h(
        'div',
        { className: 'fm-toaster-mgr-section-stack', 'data-fm-mgr-notif-section': '1' },
        h(
          'div',
          { className: 'fm-toaster-mgr-sec' },
          h(
            'div',
            { className: 'fm-toaster-mgr-sec-head-bar' },
            h('strong', null, `🔔 通知记录 (${outModel.notifications.length})`),
            outModel.notifications.length > 0
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: 'fm-toaster-mini-btn',
                    onClick: () =>
                      toasterClient.handleOutputs({ op: 'clearNotifications', toasterId: selectedToaster.id }, curWin),
                  },
                  '清空通知',
                )
              : null,
          ),
          h(
            'div',
            { className: 'fm-toaster-mgr-sec-body' },
            outModel.notifications.length === 0
              ? h('div', { className: 'fm-toaster-compact-empty' }, '暂无通知记录')
              : h(
                  'div',
                  { className: 'fm-toaster-notif-list fm-toaster-scroll-box' },
                  outModel.notifications.map((notif) =>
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
                        h('strong', { className: 'fm-toaster-notif-title' }, notif.title || selectedToaster.name),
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
                            onClick: () =>
                              toasterClient.handleOutputs(
                                { op: 'deleteNotification', notificationId: notif.id },
                                curWin,
                              ),
                          },
                          '×',
                        ),
                      ),
                      mdProvider && typeof mdProvider.renderMarkdown === 'function'
                        ? h(
                            'div',
                            { className: 'fm-toaster-notif-body fm-ai-md' },
                            mdProvider.renderMarkdown(notif.body || '', {
                              sessionId: 'toaster-mgr-notif:' + selectedToaster.id,
                              messageId: notif.id || 'n',
                              blockIndex: 0,
                              cwd: (curWin && curWin.path) || '',
                              onOpenFile: onOpenFileLink
                                ? (filePath, line) => onOpenFileLink(filePath, line, curWin)
                                : undefined,
                            }),
                          )
                        : h('div', { className: 'fm-toaster-notif-body is-plain' }, notif.body || ''),
                    ),
                  ),
                ),
          ),
        ),
      )
    }

    function renderConfigSections() {
      if (!selectedToaster || !draft) return null
      return h(
        'div',
        { className: 'fm-toaster-mgr-section-stack', 'data-fm-mgr-tab-panel': 'routes' },
        // Section 1: Output Folder (Tactile clickable path button; NO ↗, NO separate open button!)
        showFileSection
          ? h(
              'div',
              { className: 'fm-toaster-mgr-sec', 'data-fm-mgr-output-sec': '1' },
              h(
                'div',
                { className: 'fm-toaster-mgr-sec-head-bar' },
                h('strong', null, '📁 产出文件夹（即托盘目录）'),
                h(
                  'span',
                  { className: 'fm-toaster-scope-pill' },
                  draft.managedOutputDir ? '默认托管于面包机工作区' : '自定义目录',
                ),
              ),
              h(
                'div',
                { className: 'fm-toaster-mgr-sec-body' },
                h(
                  'div',
                  { className: 'fm-toaster-path-pick-row' },
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'fm-toaster-path-btn',
                      'data-fm-mgr-open-output': '1',
                      title: effectiveCardDir ? `点击直接在主文件窗口打开：${effectiveCardDir}` : '尚未设置产出目录',
                      onClick: () => openPathInWindow(effectiveCardDir),
                    },
                    h('span', { className: 'fm-toaster-path-ico' }, '📁'),
                    h('span', { className: 'fm-toaster-path-text' }, effectiveCardDir || '默认面包机工作区目录'),
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'fm-toaster-browse-btn',
                      disabled: pickingKey === 'output-dir',
                      'data-fm-mgr-browse-output': '1',
                      onClick: () =>
                        browseDirectory('output-dir', '更改面包机产出文件夹', effectiveCardDir || wsPath, (picked) => {
                          saveQuickField({ outputDir: picked, storeDir: picked, managedOutputDir: false })
                        }),
                    },
                    pickingKey === 'output-dir' ? '选择中…' : '更改目录…',
                  ),
                ),
              ),
            )
          : null,

        // Event trigger section (event mode)
        selectedToaster.inputMode === 'event'
          ? h(
              'div',
              { className: 'fm-toaster-mgr-sec' },
              h(
                'div',
                { className: 'fm-toaster-mgr-sec-head-bar' },
                h('strong', null, '⚡ 事件自动触发'),
                h(
                  'div',
                  { className: 'fm-toaster-watch-actions' },
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'fm-toaster-mini-btn primary',
                      onClick: () => toasterClient.runEventToaster(selectedToaster.id, curWin),
                    },
                    '▶ 立即运行',
                  ),
                  autoSched
                    ? h(
                        'button',
                        {
                          type: 'button',
                          className: 'fm-toaster-mini-btn' + (schedPaused ? ' primary' : ''),
                          onClick: () =>
                            toasterClient.control(
                              { op: schedPaused ? 'resumeSchedule' : 'pauseSchedule', toasterId: selectedToaster.id },
                              curWin,
                            ),
                        },
                        schedPaused ? '▶ 恢复定时' : '⏸ 暂停定时',
                      )
                    : null,
                ),
              ),
              h(
                'div',
                { className: 'fm-toaster-mgr-sec-body' },
                h(
                  'div',
                  { className: 'fm-toaster-wiz-hint' },
                  autoSched
                    ? selectedToaster.trigger.kind === 'interval'
                      ? `每 ${selectedToaster.trigger.intervalMinutes} 分钟自动运行`
                      : '每日首次打开桌面自动运行'
                    : '仅手动点击触发（可在下方「进阶设置」调整定时周期）',
                ),
              ),
            )
          : null,

        // Section 2: Watch Routes (Single-line compact rows: small switch + source btn → output btn + ⚙ gear menu!)
        selectedToaster.inputMode !== 'event'
          ? h(
              'div',
              { className: 'fm-toaster-mgr-sec is-overflow-visible', 'data-fm-mgr-watch-routes': '1' },
              h(
                'div',
                { className: 'fm-toaster-mgr-sec-head-bar' },
                h('strong', null, `🗺️ 文件夹监听 (${routes.length})`),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'fm-toaster-mini-btn primary',
                    'data-fm-mgr-add-route': '1',
                    onClick: () => {
                      setAddingRoute((v) => !v)
                      setRouteError('')
                    },
                  },
                  addingRoute ? '收起' : '＋ 添加监听',
                ),
              ),
              h(
                'div',
                { className: 'fm-toaster-mgr-sec-body' },
                addingRoute
                  ? h(
                      'div',
                      { className: 'fm-toaster-route-form' },
                      h(
                        'div',
                        { className: 'fm-toaster-path-pick-row' },
                        h('input', {
                          className: 'fm-dialog-input',
                          'data-fm-route-folder-input': '1',
                          value: newRouteFolder,
                          placeholder: '选择要监听的源文件夹…',
                          onChange: (event) => {
                            setNewRouteFolder(event.target.value)
                            setRouteError('')
                          },
                        }),
                        h(
                          'button',
                          {
                            type: 'button',
                            className: 'fm-toaster-browse-btn',
                            disabled: pickingKey === 'route-src',
                            'data-fm-route-browse-src': '1',
                            onClick: () =>
                              browseDirectory('route-src', '选择要监听的文件夹', newRouteFolder || wsPath, (p) => {
                                setNewRouteFolder(p)
                                setRouteError('')
                              }),
                          },
                          pickingKey === 'route-src' ? '打开中…' : '📁 浏览…',
                        ),
                      ),
                      showFileSection
                        ? h(
                            'div',
                            { className: 'fm-toaster-path-pick-row' },
                            h('input', {
                              className: 'fm-dialog-input',
                              value: newRouteOutputDir,
                              placeholder: '输出目录（留空则跟随上方默认产出目录）…',
                              onChange: (event) => {
                                setNewRouteOutputDir(event.target.value)
                                setRouteError('')
                              },
                            }),
                            h(
                              'button',
                              {
                                type: 'button',
                                className: 'fm-toaster-browse-btn',
                                disabled: pickingKey === 'route-dst',
                                onClick: () =>
                                  browseDirectory(
                                    'route-dst',
                                    '选择此监听路由的输出文件夹',
                                    newRouteOutputDir || newRouteFolder || wsPath,
                                    (p) => {
                                      setNewRouteOutputDir(p)
                                      setRouteError('')
                                    },
                                  ),
                              },
                              pickingKey === 'route-dst' ? '打开中…' : '📂 浏览…',
                            ),
                          )
                        : null,
                      h(
                        'div',
                        { className: 'fm-toaster-ed-row' },
                        h(
                          'select',
                          {
                            className: 'fm-dialog-input',
                            value: newRouteWatchMode,
                            onChange: (event) => setNewRouteWatchMode(event.target.value),
                          },
                          h('option', { value: 'incremental' }, '仅监听后续新增'),
                          h('option', { value: 'backfill' }, '立即补跑存量并监听'),
                        ),
                        h(
                          'button',
                          {
                            type: 'button',
                            className: 'fm-toaster-mini-btn primary',
                            'data-fm-route-submit': '1',
                            onClick: submitNewRoute,
                          },
                          '校验并绑定',
                        ),
                      ),
                      routeError ? h('div', { className: 'fm-toaster-watch-error' }, '⚠️ ' + routeError) : null,
                    )
                  : null,
                routes.length === 0
                  ? h(
                      'div',
                      { className: 'fm-toaster-compact-empty' },
                      '尚未绑定监听目录（可点右上角添加，或把侧栏卡片直接拖到文件夹上）',
                    )
                  : h(
                      'div',
                      { className: 'fm-toaster-route-list' },
                      routes.map((route) => {
                        const enabledOn = Boolean(route.enabled && !route.tripped)
                        const customOut = String(
                          route.outputDir || (route.outputMode === 'store' ? route.storeDir : '') || '',
                        ).trim()
                        const effOut = customOut || effectiveCardDir
                        const isCustomOut = Boolean(customOut)
                        const menuOpen = openRouteMenuId === route.id
                        return h(
                          'div',
                          { key: route.id, className: 'fm-toaster-route-line-wrap', 'data-fm-route-id': route.id },
                          h(
                            'div',
                            {
                              className:
                                'fm-toaster-route-line' +
                                (route.tripped ? ' is-tripped' : enabledOn ? '' : ' is-paused'),
                            },
                            // Small toggle switch (NO checkbox, NO status badges!)
                            h(
                              'button',
                              {
                                type: 'button',
                                role: 'switch',
                                'aria-checked': enabledOn ? 'true' : 'false',
                                'data-fm-route-toggle': route.id,
                                className: 'fm-toaster-switch-sm' + (enabledOn ? ' is-on' : ''),
                                title: enabledOn ? '已开启监听（点击暂停）' : '已暂停监听（点击恢复）',
                                onClick: () =>
                                  toasterClient.watchOp(
                                    {
                                      op: enabledOn ? 'pause' : 'resume',
                                      toasterId: selectedToaster.id,
                                      routeId: route.id,
                                    },
                                    curWin,
                                  ),
                              },
                              h('span', { className: 'fm-toaster-switch-thumb' }),
                            ),
                            // Source path button (NO ↗!)
                            h(
                              'button',
                              {
                                type: 'button',
                                className: 'fm-toaster-path-btn is-route',
                                'data-fm-route-open-src': route.id,
                                title: `点击打开监听源目录：${route.folderPath}`,
                                onClick: () => openPathInWindow(route.folderPath),
                              },
                              h('span', { className: 'fm-toaster-path-ico' }, '📁'),
                              h('span', { className: 'fm-toaster-path-text' }, route.folderPath),
                            ),
                            h('span', { className: 'fm-toaster-route-arrow', 'aria-hidden': true }, '→'),
                            // Output path button (NO ↗!)
                            showFileSection
                              ? h(
                                  'button',
                                  {
                                    type: 'button',
                                    className: 'fm-toaster-path-btn is-route',
                                    'data-fm-route-open-dst': route.id,
                                    title: `点击打开输出目录：${effOut}${!isCustomOut ? '（跟随卡片默认）' : ''}`,
                                    onClick: () => openPathInWindow(effOut),
                                  },
                                  h('span', { className: 'fm-toaster-path-ico' }, '📂'),
                                  h('span', { className: 'fm-toaster-path-text' }, effOut || '默认产出目录'),
                                  !isCustomOut ? h('span', { className: 'fm-toaster-default-tag' }, '默认') : null,
                                )
                              : h('span', { className: 'fm-toaster-route-notif-tag' }, '🔔 通知'),
                            // Gear menu button (backfill / change or reset output path / remove)
                            h(
                              'div',
                              { className: 'fm-toaster-route-menu-wrap', 'data-fm-route-menu-wrap': '1' },
                              h(
                                'button',
                                {
                                  type: 'button',
                                  className: 'fm-toaster-pop-icon-btn' + (menuOpen ? ' is-pinned' : ''),
                                  'data-fm-route-gear': route.id,
                                  title: '监听路由操作',
                                  'aria-label': '监听路由操作',
                                  onClick: (event) => {
                                    event.stopPropagation()
                                    setOpenRouteMenuId(menuOpen ? '' : route.id)
                                  },
                                },
                                '⚙',
                              ),
                              menuOpen
                                ? h(
                                    'div',
                                    { className: 'fm-toaster-route-menu', 'data-fm-route-menu': route.id },
                                    h(
                                      'button',
                                      {
                                        type: 'button',
                                        className: 'fm-toaster-route-menu-item',
                                        onClick: () => {
                                          setOpenRouteMenuId('')
                                          toasterClient.watchOp(
                                            { op: 'backfill', toasterId: selectedToaster.id, routeId: route.id },
                                            curWin,
                                          )
                                        },
                                      },
                                      '⚡ 补跑存量文件',
                                    ),
                                    showFileSection
                                      ? h(
                                          'button',
                                          {
                                            type: 'button',
                                            className: 'fm-toaster-route-menu-item',
                                            onClick: () => {
                                              setOpenRouteMenuId('')
                                              browseDirectory(
                                                'route-out-' + route.id,
                                                '选择此监听路由的自定义输出目录',
                                                effOut || route.folderPath || wsPath,
                                                (picked) => {
                                                  toasterClient.watchOp(
                                                    {
                                                      op: 'updateRoute',
                                                      toasterId: selectedToaster.id,
                                                      routeId: route.id,
                                                      outputMode: 'store',
                                                      outputDir: picked,
                                                      storeDir: picked,
                                                    },
                                                    curWin,
                                                  )
                                                },
                                              )
                                            },
                                          },
                                          '📂 更改输出路径…',
                                        )
                                      : null,
                                    showFileSection && isCustomOut
                                      ? h(
                                          'button',
                                          {
                                            type: 'button',
                                            className: 'fm-toaster-route-menu-item',
                                            onClick: () => {
                                              setOpenRouteMenuId('')
                                              toasterClient.watchOp(
                                                {
                                                  op: 'updateRoute',
                                                  toasterId: selectedToaster.id,
                                                  routeId: route.id,
                                                  outputMode: 'store',
                                                  outputDir: '',
                                                  storeDir: '',
                                                },
                                                curWin,
                                              )
                                            },
                                          },
                                          '↩ 恢复默认路径',
                                        )
                                      : null,
                                    h('div', { className: 'fm-toaster-route-menu-sep' }),
                                    h(
                                      'button',
                                      {
                                        type: 'button',
                                        className: 'fm-toaster-route-menu-item is-danger',
                                        onClick: () => {
                                          setOpenRouteMenuId('')
                                          toasterClient.watchOp(
                                            { op: 'removeRoute', toasterId: selectedToaster.id, routeId: route.id },
                                            curWin,
                                          )
                                        },
                                      },
                                      '✕ 移除监听',
                                    ),
                                  )
                                : null,
                            ),
                          ),
                          (route.tripped || !route.enabled) &&
                            route.pausedReason &&
                            route.pausedReason !== '用户手动暂停'
                            ? h(
                                'div',
                                {
                                  className: 'fm-toaster-route-trip-msg',
                                  style: { display: 'flex', alignItems: 'center', gap: '6px' },
                                },
                                h('span', null, '⚠️ ' + route.pausedReason),
                                route.tripped
                                  ? h(
                                      'button',
                                      {
                                        type: 'button',
                                        className: 'fm-toaster-mini-btn primary',
                                        onClick: () =>
                                          toasterClient.watchOp(
                                            { op: 'resume', toasterId: selectedToaster.id, routeId: route.id },
                                            curWin,
                                          ),
                                      },
                                      '↻ 重置熔断',
                                    )
                                  : null,
                              )
                            : null,
                        )
                      }),
                    ),
              ),
            )
          : null,
      )
    }

    function renderAdvancedDrawer() {
      if (!selectedToaster || !draft) return null
      const testBusy = Boolean(testRun && (testRun.status === 'running' || testRun.status === 'pending'))
      const liveTestStream = liveStream && testRun && testRun.jobId ? liveStream.getJobStream(testRun.jobId) : null
      const liveTestAct = liveStream && testBusy ? liveStream.getCardActivity('__test_run__') : ''
      const testLed = testBusy ? liveTestAct || 'thinking' : testRun && testRun.status === 'error' ? 'error' : 'idle'
      const testStreamLines = formatTestStreamLines(liveTestStream, testRun, testBusy)
      const matchingTpls = WIZARD_PROMPT_TEMPLATES.filter((t) => t.inputMode === draft.inputMode)
      const testOutputs = showFileSection && Array.isArray(testRun && testRun.outputs) ? testRun.outputs : []
      const testNotif = showNotifSection && testRun && testRun.notification ? testRun.notification : null

      return h(
        'div',
        { className: 'fm-toaster-wiz-collapse', 'data-fm-mgr-advanced': '1' },
        h(
          'button',
          {
            type: 'button',
            className: 'fm-toaster-wiz-collapse-btn',
            'data-fm-mgr-advanced-toggle': '1',
            onClick: () => setAdvancedOpen((v) => !v),
          },
          (advancedOpen ? '▾ ' : '▸ ') + '⚙️ 进阶设置（提示词 / 模型档位 / 过滤规则 / 试运行）',
        ),
        advancedOpen
          ? h(
              'div',
              { className: 'fm-toaster-wiz-collapse-body', 'data-fm-mgr-advanced-body': '1' },
              h(
                'div',
                { className: 'fm-toaster-wiz-cards-3' },
                WIZARD_MODEL_TIERS.map((tier) =>
                  h(
                    'button',
                    {
                      key: tier.id,
                      type: 'button',
                      className: 'fm-toaster-wiz-tier' + (draft.modelTier === tier.id ? ' is-selected' : ''),
                      onClick: () => updateDraft((prev) => applyModelTier(prev, tier.id)),
                    },
                    h(
                      'div',
                      { className: 'fm-toaster-wiz-tier-head' },
                      h('span', null, tier.icon),
                      h('strong', null, tier.title),
                    ),
                  ),
                ),
              ),
              h(
                'div',
                { className: 'fm-toaster-field' },
                h('span', { className: 'fm-balance-field-label' }, '任务指令（提示词）· 点选模板可填入'),
                h(
                  'div',
                  { className: 'fm-toaster-wiz-chips' },
                  matchingTpls.map((tpl) =>
                    h(
                      'button',
                      {
                        key: tpl.id,
                        type: 'button',
                        className: 'fm-toaster-wiz-chip',
                        onClick: () => updateDraft({ prompt: tpl.prompt }),
                      },
                      `${tpl.icon} ${tpl.name}`,
                    ),
                  ),
                ),
                h('textarea', {
                  className: 'fm-dialog-input fm-toaster-prompt-area',
                  'data-fm-mgr-prompt-input': '1',
                  value: draft.prompt,
                  onChange: (event) => updateDraft({ prompt: event.target.value }),
                }),
              ),
              h(
                'div',
                { className: 'fm-toaster-ed-row' },
                h(
                  'label',
                  { className: 'fm-toaster-field', style: { flex: '1 1 0' } },
                  h('span', { className: 'fm-balance-field-label' }, '交付形式'),
                  h(
                    'select',
                    {
                      className: 'fm-dialog-input',
                      value: draft.deliveryMode,
                      onChange: (event) => updateDraft({ deliveryMode: event.target.value }),
                    },
                    h('option', { value: 'file' }, '仅输出文件'),
                    h('option', { value: 'notification' }, '仅发送通知'),
                    h('option', { value: 'hybrid' }, '文件 + 通知'),
                  ),
                ),
                h(
                  'label',
                  { className: 'fm-toaster-field', style: { flex: '1 1 0' } },
                  h('span', { className: 'fm-balance-field-label' }, '指定模型（留空自动）'),
                  h('input', {
                    className: 'fm-dialog-input',
                    value: draft.model,
                    placeholder: '留空自动使用 Flash',
                    onChange: (event) => updateDraft({ model: event.target.value }),
                  }),
                ),
              ),
              draft.inputMode === 'file'
                ? h(
                    'div',
                    { className: 'fm-toaster-ed-row' },
                    h(
                      'label',
                      { className: 'fm-toaster-field', style: { flex: '1 1 0' } },
                      h('span', { className: 'fm-balance-field-label' }, '批量方式'),
                      h(
                        'select',
                        {
                          className: 'fm-dialog-input',
                          value: draft.batchMode,
                          onChange: (event) => updateDraft({ batchMode: event.target.value }),
                        },
                        h('option', { value: 'per-file' }, '逐文件处理'),
                        h('option', { value: 'merged' }, '合并分析'),
                      ),
                    ),
                    h(
                      'label',
                      { className: 'fm-toaster-field', style: { flex: '1.2 1 0' } },
                      h('span', { className: 'fm-balance-field-label' }, '后缀过滤'),
                      h('input', {
                        className: 'fm-dialog-input',
                        value: draft.extensionsText,
                        placeholder: '.pdf, .md, .txt',
                        onChange: (event) => updateDraft({ extensionsText: event.target.value }),
                      }),
                    ),
                    showFileSection
                      ? h(
                          'label',
                          { className: 'fm-toaster-field', style: { flex: '1.2 1 0' } },
                          h('span', { className: 'fm-balance-field-label' }, '输出文件名模板'),
                          h('input', {
                            className: 'fm-dialog-input',
                            value: draft.outputFilenameTemplate,
                            onChange: (event) => updateDraft({ outputFilenameTemplate: event.target.value }),
                          }),
                        )
                      : null,
                  )
                : h(
                    'div',
                    { className: 'fm-toaster-ed-row' },
                    h(
                      'label',
                      { className: 'fm-toaster-field', style: { flex: '1 1 0' } },
                      h('span', { className: 'fm-balance-field-label' }, '事件触发方式'),
                      h(
                        'select',
                        {
                          className: 'fm-dialog-input',
                          value: (draft.trigger && draft.trigger.kind) || 'manual',
                          onChange: (event) =>
                            updateDraft((prev) => ({
                              ...prev,
                              trigger: Object.assign({}, prev.trigger, {
                                kind: event.target.value,
                                dailyOnOpen: event.target.value === 'daily-open',
                              }),
                            })),
                        },
                        h('option', { value: 'manual' }, '仅手动点击'),
                        h('option', { value: 'daily-open' }, '每日首次打开'),
                        h('option', { value: 'interval' }, '定时间隔'),
                      ),
                    ),
                    draft.trigger && draft.trigger.kind === 'interval'
                      ? h(
                          'label',
                          { className: 'fm-toaster-field', style: { width: '110px' } },
                          h('span', { className: 'fm-balance-field-label' }, '间隔（分钟）'),
                          h('input', {
                            type: 'number',
                            min: '5',
                            className: 'fm-dialog-input',
                            value: String((draft.trigger && draft.trigger.intervalMinutes) ?? ''),
                            onChange: (event) =>
                              updateDraft((prev) => ({
                                ...prev,
                                trigger: Object.assign({}, prev.trigger, {
                                  intervalMinutes: event.target.value,
                                }),
                              })),
                            onBlur: (event) =>
                              updateDraft((prev) => ({
                                ...prev,
                                trigger: Object.assign({}, prev.trigger, {
                                  intervalMinutes: Math.max(5, Number(event.target.value) || 60),
                                }),
                              })),
                          }),
                        )
                      : null,
                  ),
              h(
                'div',
                { className: 'fm-toaster-wiz-switch-row' },
                h(
                  'label',
                  { className: 'fm-balance-check-row' },
                  h('input', {
                    type: 'checkbox',
                    checked: draft.toastEnabled !== false,
                    onChange: (event) => updateDraft({ toastEnabled: event.target.checked }),
                  }),
                  '弹出桌面提示',
                ),
                h(
                  'label',
                  { className: 'fm-balance-check-row' },
                  h('input', {
                    type: 'checkbox',
                    checked: Boolean(draft.muted),
                    onChange: (event) => updateDraft({ muted: event.target.checked }),
                  }),
                  '静音提示音',
                ),
              ),
              // Interactive drag-droppable Live Test Run box
              h(
                'div',
                { className: 'fm-toaster-wiz-testbox' },
                h(
                  'div',
                  { className: 'fm-toaster-wiz-testbox-head' },
                  h('strong', null, '🧪 试运行（可直接从工作区拖文件进来）'),
                  h('span', { className: 'fm-toaster-wiz-test-note' }, '改设置或关闭时自动彻底删除'),
                ),
                h(
                  'div',
                  { className: 'fm-toaster-wiz-test-row' },
                  h(
                    'div',
                    { className: 'fm-toaster-wiz-preview-col' },
                    h(
                      'div',
                      { className: 'fm-toaster-wiz-mini-rail' },
                      h(
                        'div',
                        {
                          className:
                            'fm-toaster-card fm-toaster-wiz-live-card' +
                            (testBusy ? ' is-busy' : '') +
                            (advTestDragOver ? ' is-drop-over' : ''),
                          'data-fm-mgr-test-card': '1',
                          style: {
                            background: squircleBackground(draft.color || '#f59e0b', { isGlass, isLight }),
                            color: toasterAccentInk(draft.color || '#f59e0b', isLight),
                          },
                          onDragEnter: (event) => {
                            if (draft.inputMode === 'event' || !drag || drag.isEmpty()) return
                            event.preventDefault()
                            event.stopPropagation()
                            setAdvTestDragOver(true)
                          },
                          onDragOver: (event) => {
                            if (draft.inputMode === 'event' || !drag || drag.isEmpty()) return
                            event.preventDefault()
                            event.stopPropagation()
                            if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
                            if (!advTestDragOver) setAdvTestDragOver(true)
                          },
                          onDragLeave: (event) => {
                            const related = event.relatedTarget
                            if (related && event.currentTarget && event.currentTarget.contains(related)) return
                            setAdvTestDragOver(false)
                          },
                          onDrop: (event) => {
                            if (testBusy || localTestPendingRef.current) return
                            if (draft.inputMode === 'event' || !drag || drag.isEmpty()) return
                            event.preventDefault()
                            event.stopPropagation()
                            setAdvTestDragOver(false)
                            const dropped = drag.getSelection().slice()
                            if (typeof drag.reset === 'function') drag.reset()
                            else drag.hideTip()
                            if (dropped.length > 0) {
                              runManagerTest(dropped)
                            }
                          },
                        },
                        renderToasterGlyph(h, draft.icon, { size: 17, className: 'fm-toaster-card-svg' }),
                        testLed !== 'idle'
                          ? h('div', { className: 'fm-toaster-card-led-corner' }, renderLedDot(h, testLed, 8))
                          : null,
                      ),
                    ),
                    h('div', { className: 'fm-toaster-wiz-preview-name' }, draft.name),
                    draft.inputMode === 'event'
                      ? h(
                          'button',
                          {
                            type: 'button',
                            className: 'fm-toaster-mini-btn primary',
                            disabled: testBusy || localTestPendingRef.current,
                            onClick: () => runManagerTest([]),
                          },
                          testBusy ? '运行中…' : '▶ 试运行',
                        )
                      : h('div', { className: 'fm-toaster-wiz-scale-note' }, testBusy ? '处理中…' : '拖入测试文件'),
                  ),
                  h(
                    'div',
                    { className: 'fm-toaster-wiz-test-detail' },
                    draft.inputMode === 'file'
                      ? h(
                          'div',
                          { className: 'fm-toaster-wiz-test-path-row' },
                          h('input', {
                            className: 'fm-dialog-input',
                            value: advTestPath,
                            placeholder: '或输入测试文件路径…',
                            onChange: (event) => setAdvTestPath(event.target.value),
                          }),
                          h(
                            'button',
                            {
                              type: 'button',
                              className: 'fm-toaster-mini-btn primary',
                              disabled: testBusy || localTestPendingRef.current || !advTestPath.trim(),
                              onClick: () => runManagerTest([advTestPath.trim()]),
                            },
                            testBusy ? '运行中…' : '试运行',
                          ),
                        )
                      : null,
                    testStreamLines.length > 0
                      ? h(
                          'div',
                          { className: 'fm-toaster-stream-box' },
                          testStreamLines.map((line, i) =>
                            h(
                              'div',
                              {
                                key: i + '-' + line.text,
                                className:
                                  'fm-toaster-stream-line' + (i === testStreamLines.length - 1 ? ' is-latest' : ''),
                              },
                              h('span', { className: 'fm-toaster-stream-ico' }, line.icon || '·'),
                              h('span', { className: 'fm-toaster-stream-txt' }, line.text),
                            ),
                          ),
                        )
                      : null,
                    testRun && testRun.error
                      ? h('div', { className: 'fm-toaster-watch-error' }, '⚠️ ' + testRun.error)
                      : null,
                    testOutputs.length > 0
                      ? h(
                          'div',
                          { className: 'fm-toaster-wiz-test-outputs' },
                          testOutputs.map((out) =>
                            h(
                              'div',
                              { key: out.id, className: 'fm-toaster-wiz-test-out-row' },
                              h('span', { className: 'fm-toaster-out-name' }, '📄 ' + out.name),
                              h(
                                'button',
                                {
                                  type: 'button',
                                  className: 'fm-toaster-mini-btn primary',
                                  onClick: () => toasterClient.previewOutput(out, curWin),
                                },
                                '预览',
                              ),
                            ),
                          ),
                        )
                      : null,
                    testNotif
                      ? h(
                          'div',
                          { className: 'fm-toaster-notif-card' },
                          h('strong', { className: 'fm-toaster-notif-title' }, testNotif.title),
                          mdProvider && typeof mdProvider.renderMarkdown === 'function'
                            ? h(
                                'div',
                                { className: 'fm-toaster-notif-body fm-ai-md' },
                                mdProvider.renderMarkdown(testNotif.body || '', {
                                  sessionId: 'toaster-mgr-test',
                                  messageId: testNotif.id || 't',
                                  blockIndex: 0,
                                  cwd: (curWin && curWin.path) || '',
                                  onOpenFile: onOpenFileLink
                                    ? (filePath, line) => onOpenFileLink(filePath, line, curWin)
                                    : undefined,
                                }),
                              )
                            : h('div', { className: 'fm-toaster-notif-body is-plain' }, testNotif.body),
                        )
                      : null,
                  ),
                ),
              ),
            )
          : null,
      )
    }

    async function handleReloadConfigs() {
      if (reloadingConfigs || !confirmDiscardDirty('重扫磁盘配置')) return
      const curWin = focusedWindow()
      setReloadingConfigs(true)
      try {
        const res =
          typeof toasterClient.reloadConfigs === 'function'
            ? await toasterClient.reloadConfigs(curWin)
            : typeof toasterClient.control === 'function'
              ? await toasterClient.control({ op: 'reloadConfigs' }, curWin)
              : null
        if (!res) {
          setReloadFeedback({ ok: false, error: '重扫配置未响应或失败', warnings: [] })
          return
        }
        if (!res.ok) {
          setReloadFeedback({
            ok: false,
            error: res.error || '重扫配置失败',
            warnings: Array.isArray(res.warnings) ? res.warnings : [],
          })
          return
        }
        const nextList = Array.isArray(res.toasters) ? res.toasters.filter((t) => t && !t.archived) : []
        const refreshedTarget =
          nextList.find((t) => t.id === (selectedToaster ? selectedToaster.id : selectedId)) || nextList[0] || null
        if (refreshedTarget) {
          setSelectedId(refreshedTarget.id)
          prevSelectedIdRef.current = refreshedTarget.id
          setDraft(toEditDraft(refreshedTarget))
          setDirty(false)
        } else {
          setSelectedId('')
          prevSelectedIdRef.current = ''
          setDraft(null)
          setDirty(false)
        }
        setReloadFeedback({
          ok: true,
          count: Number(res.count) || nextList.length,
          warnings: Array.isArray(res.warnings) ? res.warnings : [],
        })
      } finally {
        setReloadingConfigs(false)
      }
    }

    function renderCardDevDrawer() {
      const curWin = focusedWindow()
      const cfgPath = (selectedToaster && selectedToaster.configPath) || ''
      const cfgDir = (selectedToaster && selectedToaster.configDir) || ''
      const cfgRoot = String(toasterState.toastersRoot || '')
      const codeCfg = (selectedToaster && selectedToaster.code) || {}
      const codeEntry = String(codeCfg.entry || '').trim()
      const codeEntryPath = (selectedToaster && selectedToaster.codeEntryPath) || ''
      const warnings = (reloadFeedback && Array.isArray(reloadFeedback.warnings) && reloadFeedback.warnings) || []

      return h(
        'div',
        { className: 'fm-toaster-wiz-collapse', 'data-fm-mgr-card-dev': '1' },
        h(
          'button',
          {
            type: 'button',
            className: 'fm-toaster-wiz-collapse-btn',
            'data-fm-mgr-card-dev-toggle': '1',
            onClick: () => setCardDevOpen((v) => !v),
          },
          (cardDevOpen ? '▾ ' : '▸ ') + '🛠️ 卡片开发（配置文件与扩展位）',
        ),
        cardDevOpen
          ? h(
              'div',
              { className: 'fm-toaster-wiz-collapse-body' },
              h(
                'div',
                { className: 'fm-toaster-dev-row' },
                h('span', { className: 'fm-toaster-dev-label' }, '设定文件'),
                cfgPath
                  ? h(
                      'button',
                      {
                        type: 'button',
                        className: 'fm-toaster-path-btn',
                        'data-fm-mgr-open-config': '1',
                        title: `打开单卡配置文件：${cfgPath}`,
                        onClick: () => {
                          if (typeof toasterClient.openExternal === 'function') toasterClient.openExternal(cfgPath)
                        },
                      },
                      h('span', { className: 'fm-toaster-path-ico' }, '📄'),
                      h('span', { className: 'fm-toaster-path-text' }, cfgPath),
                    )
                  : h('span', { className: 'fm-toaster-dev-meta' }, '保存后自动生成单卡 toaster.json'),
                cfgDir
                  ? h(
                      'button',
                      {
                        type: 'button',
                        className: 'fm-toaster-mini-btn',
                        'data-fm-mgr-open-config-dir': '1',
                        title: `打开卡片目录：${cfgDir}`,
                        onClick: () => toasterClient.openFolder(cfgDir, curWin),
                      },
                      '📂 目录',
                    )
                  : null,
              ),
              h(
                'div',
                { className: 'fm-toaster-dev-row' },
                h('span', { className: 'fm-toaster-dev-label' }, '配置操作'),
                cfgRoot
                  ? h(
                      'button',
                      {
                        type: 'button',
                        className: 'fm-toaster-mini-btn',
                        'data-fm-mgr-open-configs-root': '1',
                        title: `打开全部面包机配置目录：${cfgRoot}`,
                        onClick: () => toasterClient.openFolder(cfgRoot, curWin),
                      },
                      '📁 打开全部配置根目录',
                    )
                  : null,
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'fm-toaster-mini-btn',
                    'data-fm-mgr-dev-reload': '1',
                    disabled: reloadingConfigs,
                    title: '重新遍历磁盘单卡配置并同步监听路由',
                    onClick: handleReloadConfigs,
                  },
                  reloadingConfigs ? '重扫中…' : '↻ 重扫磁盘配置',
                ),
              ),
              h(
                'div',
                { className: 'fm-toaster-dev-row', 'data-fm-mgr-code-info': '1' },
                h('span', { className: 'fm-toaster-dev-label' }, '代码接口'),
                codeEntry
                  ? [
                      h(
                        'span',
                        { key: 'badge', className: 'fm-toaster-dev-badge' },
                        `${codeCfg.mode || 'none'} · ${codeCfg.runtime || 'node'}`,
                      ),
                      codeEntryPath
                        ? h(
                            'button',
                            {
                              key: 'btn',
                              type: 'button',
                              className: 'fm-toaster-path-btn',
                              'data-fm-mgr-open-code-entry': '1',
                              title: `打开自定义代码入口：${codeEntryPath}`,
                              onClick: () => {
                                if (typeof toasterClient.openExternal === 'function') {
                                  toasterClient.openExternal(codeEntryPath)
                                }
                              },
                            },
                            h('span', { className: 'fm-toaster-path-ico' }, '🧩'),
                            h('span', { className: 'fm-toaster-path-text' }, codeEntry),
                          )
                        : h(
                            'span',
                            { key: 'invalid', className: 'fm-toaster-dev-meta is-warn' },
                            `入口路径无效或越界：${codeEntry}`,
                          ),
                    ]
                  : h(
                      'span',
                      { className: 'fm-toaster-dev-meta' },
                      '已预留 code.entry 扩展位（相对当前卡片目录），代码执行引擎待后续开放。',
                    ),
              ),
              reloadFeedback && !reloadFeedback.ok
                ? h('div', { className: 'fm-toaster-dev-warn is-err' }, '⚠️ ' + reloadFeedback.error)
                : null,
              warnings.length > 0
                ? h(
                    'div',
                    { className: 'fm-toaster-dev-warn', 'data-fm-mgr-reload-warnings': '1' },
                    `⚠️ 重扫跳过 ${warnings.length} 个异常目录：` +
                      warnings.map((w) => `${w.dirName || w.id || '?'}(${w.code || 'WARN'})`).join('、'),
                  )
                : null,
            )
          : null,
      )
    }

    function renderDeleteModal() {
      if (!deleteTarget) return null
      const managed = Boolean(deleteTarget.managedOutputDir)
      const delSum = summaryMap[deleteTarget.id] || {}
      const delBusy = Number(delSum.remaining) || 0
      const delRoutes = Array.isArray(deleteTarget.watchRoutes) ? deleteTarget.watchRoutes.length : 0
      return h(
        'div',
        {
          className: 'fm-toaster-del-modal-overlay',
          'data-fm-mgr-delete-modal': '1',
          onClick: closeDeleteModal,
        },
        h(
          'div',
          {
            className: 'fm-toaster-del-modal-card',
            onClick: (event) => event.stopPropagation(),
          },
          h(
            'strong',
            { className: 'fm-toaster-del-modal-title' },
            `移除面包机「${deleteTarget.icon || '🍞'} ${deleteTarget.name}」`,
          ),
          h(
            'div',
            { className: 'fm-toaster-del-modal-copy' },
            '移除后将停止该卡片的监听与任务',
            delBusy > 0 ? `（当前仍有 ${delBusy} 个运行/排队任务）` : '',
            delRoutes > 0 ? `（绑定了 ${delRoutes} 条监听路由将被解除）` : '',
            '。',
            h('strong', null, '默认不会删除磁盘上的任何产出文件'),
            deleteTarget.outputDir ? `（产出目录：${deleteTarget.outputDir}）。` : '。',
          ),
          managed
            ? h(
                'label',
                { className: 'fm-toaster-del-check-box' },
                h('input', {
                  type: 'checkbox',
                  'data-fm-mgr-delete-trash-check': '1',
                  checked: Boolean(deleteTrashManaged),
                  disabled: deleting,
                  onChange: (event) => setDeleteTrashManaged(Boolean(event.target.checked)),
                }),
                h('span', null, '同时将该卡片的默认托管目录移入回收站（默认不勾选，可在回收站还原）'),
              )
            : h(
                'div',
                { className: 'fm-toaster-del-shield' },
                '🛡️ 该卡片指向你的自定义目录，移除卡片永不触碰该目录中的文件。',
              ),
          h(
            'div',
            { className: 'fm-toaster-del-modal-foot' },
            h(
              'button',
              {
                type: 'button',
                className: 'fm-dialog-btn',
                disabled: deleting,
                onClick: closeDeleteModal,
              },
              '取消',
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'fm-dialog-btn fm-toaster-btn-danger',
                'data-fm-mgr-delete-confirm': '1',
                disabled: deleting,
                onClick: confirmDeleteToaster,
              },
              deleting ? '移除中…' : '确认移除',
            ),
          ),
        ),
      )
    }

    return h(
      'div',
      {
        className: 'fm-toaster-float-win fm-toaster-mgr-win',
        role: 'dialog',
        'aria-modal': 'false',
        'data-fm-toaster-manager': '1',
        'data-fm-toaster-floating': '1',
        style: {
          left: bounds.left + 'px',
          top: bounds.top + 'px',
          width: bounds.width + 'px',
          height: bounds.height + 'px',
        },
        onPointerDown: (event) => event.stopPropagation(),
        onClick: (event) => event.stopPropagation(),
        onKeyDown: (event) => {
          if (event.key === 'Escape') {
            event.stopPropagation()
            if (deleteTarget) {
              closeDeleteModal()
            } else if (openRouteMenuId) {
              setOpenRouteMenuId('')
            } else {
              requestCloseManager()
            }
          }
        },
      },
      // Draggable Title Bar
      h(
        'div',
        {
          className: 'fm-toaster-float-head fm-toaster-mgr-head',
          'data-fm-float-drag-handle': '1',
          onPointerDown: startFloatDrag,
        },
        renderFloatCloseDot(h, requestCloseManager),
        h('strong', null, '面包机管理控制台'),
        h(
          'div',
          { className: 'fm-toaster-mgr-cols' },
          h('span', { className: 'fm-balance-field-label' }, '侧栏'),
          [1, 2, 3].map((n) =>
            h(
              'button',
              {
                key: n,
                type: 'button',
                className: 'fm-toaster-mini-btn' + (columns === n ? ' primary' : ''),
                onClick: () => toasterClient.updatePlacement({ op: 'railPrefs', columns: n }, curWin),
              },
              n + '列',
            ),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'fm-toaster-mini-btn',
              onClick: () =>
                toasterClient.updatePlacement({ op: 'railPrefs', side: side === 'left' ? 'right' : 'left' }, curWin),
            },
            side === 'left' ? '左侧' : '右侧',
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'fm-toaster-mini-btn',
              'data-fm-mgr-reload-configs': '1',
              disabled: reloadingConfigs,
              title: '重新扫描磁盘单卡配置（外部修改 toaster.json 后无需重启）',
              onClick: handleReloadConfigs,
            },
            reloadingConfigs ? '重扫中…' : '↻ 重扫配置',
          ),
        ),
      ),
      reloadFeedback &&
        (!reloadFeedback.ok || (Array.isArray(reloadFeedback.warnings) && reloadFeedback.warnings.length > 0))
        ? h(
            'div',
            {
              className: 'fm-toaster-dev-warn' + (!reloadFeedback.ok ? ' is-err' : ''),
              'data-fm-mgr-reload-banner': '1',
              style: {
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '8px',
                marginTop: '6px',
              },
            },
            h(
              'span',
              null,
              !reloadFeedback.ok
                ? '⚠️ ' + (reloadFeedback.error || '重扫配置失败')
                : `⚠️ 重扫跳过 ${reloadFeedback.warnings.length} 个异常目录：` +
                    reloadFeedback.warnings.map((w) => `${w.dirName || w.id || '?'}(${w.code || 'WARN'})`).join('、'),
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'fm-toaster-mini-btn',
                onClick: () => setReloadFeedback(null),
              },
              '×',
            ),
          )
        : null,
      // Main Flex Body
      h(
        'div',
        { className: 'fm-toaster-mgr-body' },
        // Left Sidebar: Sole ＋ 新建面包机 button + search + card-tinted uniform 34px rows w/ ★ & 📌
        h(
          'div',
          { className: 'fm-toaster-mgr-left' },
          h(
            'button',
            {
              type: 'button',
              className: 'fm-dialog-btn primary',
              style: { width: '100%' },
              'data-fm-mgr-create-wizard': '1',
              onClick: openCreateWizard,
            },
            '＋ 新建面包机',
          ),
          h('input', {
            className: 'fm-dialog-input fm-toaster-mgr-search',
            value: search,
            placeholder: '搜索面包机…',
            onChange: (event) => setSearch(event.target.value),
          }),
          h(
            'div',
            { className: 'fm-toaster-mgr-list' },
            visibleList.length === 0
              ? h('div', { className: 'fm-toaster-compact-empty' }, '暂无匹配面包机')
              : visibleList.map((t) => {
                  const sum = summaryMap[t.id] || {}
                  const resolved = resolveToasterLedAndStatus(t, sum, '')
                  const routeCount = Array.isArray(t.watchRoutes)
                    ? t.watchRoutes.filter((r) => r && !r.hidden).length
                    : 0
                  const isRailPinned = t.railPinned !== undefined ? Boolean(t.railPinned) : Boolean(t.pinned)
                  const isTopPinned = Boolean(t.topbarPinned)
                  const isActive = Boolean(selectedToaster && selectedToaster.id === t.id)
                  const accent = t.color || '#f59e0b'
                  return h(
                    'div',
                    {
                      key: t.id,
                      className: 'fm-toaster-mgr-card-row' + (isActive ? ' active' : ''),
                      'data-fm-mgr-item': t.id,
                      onClick: () => {
                        if (t.id !== selectedId && !confirmDiscardDirty('切换面包机')) return
                        setSelectedId(t.id)
                      },
                    },
                    h(
                      'span',
                      {
                        className: 'fm-toaster-mgr-ico-sq',
                        style: {
                          background: squircleBackground(accent, { isGlass, isLight }),
                          color: toasterAccentInk(accent, isLight),
                        },
                      },
                      renderToasterGlyph(h, t.icon, { size: 13 }),
                    ),
                    h('span', { className: 'fm-toaster-mgr-name', title: t.name }, t.name),
                    routeCount > 0
                      ? h(
                          'span',
                          {
                            className: 'fm-toaster-mgr-watch-tag',
                            'data-fm-mgr-watch-count': String(routeCount),
                            title: `已绑定 ${routeCount} 个文件夹监听`,
                          },
                          `📡${routeCount}`,
                        )
                      : null,
                    h(
                      'div',
                      { className: 'fm-toaster-mgr-row-actions' },
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'fm-toaster-mgr-pin-btn is-star' + (isRailPinned ? ' is-on' : ''),
                          'data-fm-mgr-star': t.id,
                          title: isRailPinned ? '已常驻侧栏（点击取消）' : '设为常驻侧栏',
                          'aria-label': '常驻侧栏',
                          onClick: (event) => {
                            event.stopPropagation()
                            if (typeof toasterClient.setRailPinned === 'function') {
                              toasterClient.setRailPinned(t.id, !isRailPinned, curWin)
                            } else {
                              toasterClient.updatePlacement(
                                { op: isRailPinned ? 'unpinRail' : 'pinRail', toasterId: t.id },
                                curWin,
                              )
                            }
                          },
                        },
                        renderStarSvg(h, isRailPinned),
                      ),
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'fm-toaster-mgr-pin-btn is-pin' + (isTopPinned ? ' is-on' : ''),
                          'data-fm-mgr-pin': t.id,
                          title: isTopPinned ? '已固定桌面顶栏（点击取消）' : '固定到桌面顶栏',
                          'aria-label': '固定桌面顶栏',
                          onClick: (event) => {
                            event.stopPropagation()
                            toasterClient.updatePlacement(
                              { op: isTopPinned ? 'unpinTopbar' : 'pinTopbar', toasterId: t.id },
                              curWin,
                            )
                          },
                        },
                        renderPinSvg(h, isTopPinned),
                      ),
                    ),
                    resolved.ledState !== 'idle' ? renderLedDot(h, resolved.ledState, 7) : null,
                  )
                }),
          ),
        ),
        // Right Operational Column (NO Display Positions, NO All-Outputs tab!)
        h(
          'div',
          { className: 'fm-toaster-mgr-right-col' },
          !selectedToaster || !draft
            ? h(
                'div',
                { className: 'fm-toaster-compact-empty', style: { margin: 'auto' } },
                '请选择左侧面包机，或点击「＋ 新建面包机」',
              )
            : [
                h(
                  'div',
                  { key: 'scroll', className: 'fm-toaster-mgr-right-scroll', 'data-fm-mgr-scroll': '1' },
                  // Hero Identity Strip
                  h(
                    'div',
                    { className: 'fm-toaster-mgr-hero' },
                    h(
                      'div',
                      { className: 'fm-toaster-wiz-identity' },
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'fm-toaster-wiz-icon-btn',
                          title: '切换图标',
                          style: {
                            background: squircleBackground(draft.color || '#f59e0b', { isGlass, isLight }),
                            color: toasterAccentInk(draft.color || '#f59e0b', isLight),
                          },
                          onClick: () => {
                            setShowColorPicker(false)
                            setShowIconPicker((v) => !v)
                          },
                        },
                        renderToasterGlyph(h, draft.icon, { size: 17 }),
                      ),
                      h('input', {
                        className: 'fm-dialog-input fm-toaster-wiz-name-input',
                        value: draft.name,
                        placeholder: '面包机名称',
                        onChange: (event) => updateDraft({ name: event.target.value }),
                      }),
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'fm-toaster-color-trigger' + (showColorPicker ? ' is-open' : ''),
                          'data-fm-mgr-color-btn': '1',
                          'aria-expanded': showColorPicker ? 'true' : 'false',
                          title: `卡片外观颜色 (${draft.color})`,
                          onClick: () => {
                            setShowIconPicker(false)
                            setShowColorPicker((v) => !v)
                          },
                        },
                        h('span', { className: 'fm-toaster-color-trigger-dot', style: { background: draft.color } }),
                        h('span', null, '颜色'),
                        h('span', { className: 'fm-toaster-color-trigger-chev' }, showColorPicker ? '▴' : '▾'),
                      ),
                    ),
                    showIconPicker
                      ? h(
                          'div',
                          { className: 'fm-toaster-wiz-icon-grid' },
                          TOASTER_ICON_PRESETS.map((ico) =>
                            h(
                              'button',
                              {
                                key: ico,
                                type: 'button',
                                className: 'fm-toaster-wiz-icon-opt' + (draft.icon === ico ? ' active' : ''),
                                style:
                                  draft.icon === ico
                                    ? { color: toasterAccentInk(draft.color || '#f59e0b', isLight) }
                                    : undefined,
                                onClick: () => {
                                  updateDraft({ icon: ico })
                                  setShowIconPicker(false)
                                },
                              },
                              renderToasterGlyph(h, ico, { size: 15 }),
                            ),
                          ),
                        )
                      : null,
                    showColorPicker
                      ? h(
                          'div',
                          { className: 'fm-toaster-color-popover', 'data-fm-mgr-color-popover': '1' },
                          h(
                            'div',
                            { className: 'fm-toaster-color-row' },
                            TOASTER_COLOR_PRESETS.map((hex) =>
                              h('button', {
                                key: hex,
                                type: 'button',
                                className: 'fm-toaster-color-dot' + (draft.color === hex ? ' active' : ''),
                                style: { background: hex },
                                title: hex,
                                onClick: () => {
                                  saveQuickField({ color: hex })
                                  setShowColorPicker(false)
                                },
                              }),
                            ),
                            h(
                              'label',
                              { className: 'fm-toaster-custom-color-chip', title: '自由拾取自定义颜色' },
                              h('input', {
                                type: 'color',
                                className: 'fm-toaster-color-picker',
                                value: draft.color,
                                onChange: (event) => updateDraft({ color: event.target.value }),
                              }),
                              h('span', null, '自定义'),
                            ),
                          ),
                        )
                      : null,
                  ),
                  // Optional Notifications Tab ONLY for notification / hybrid cards (NO All-Outputs tab!)
                  showNotifSection
                    ? h(
                        'div',
                        { className: 'fm-toaster-mgr-tabs' },
                        h(
                          'button',
                          {
                            type: 'button',
                            className: 'fm-toaster-tab-btn' + (rightTab !== 'notifications' ? ' active' : ''),
                            'data-fm-mgr-tab': 'config',
                            onClick: () => setRightTab('config'),
                          },
                          '⚙️ 配置与监听',
                        ),
                        h(
                          'button',
                          {
                            type: 'button',
                            className: 'fm-toaster-tab-btn' + (rightTab === 'notifications' ? ' active' : ''),
                            'data-fm-mgr-tab': 'notifications',
                            onClick: () => setRightTab('notifications'),
                          },
                          `🔔 通知记录 (${outModel ? outModel.notifications.length : 0})`,
                        ),
                      )
                    : null,
                  showNotifSection && rightTab === 'notifications' ? renderNotificationsTab() : renderConfigSections(),
                  renderAdvancedDrawer(),
                  renderCardDevDrawer(),
                ),
                // Pinned Footer
                h(
                  'div',
                  { key: 'foot', className: 'fm-toaster-mgr-foot' },
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'fm-dialog-btn primary',
                      disabled: saving || !dirty,
                      'data-fm-mgr-save': '1',
                      onClick: saveDraft,
                    },
                    saving ? '保存中…' : dirty ? '保存修改' : '已保存',
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'fm-dialog-btn',
                      onClick: () =>
                        toasterClient.saveToaster(
                          { op: 'duplicate', id: selectedToaster.id, workspaceKey: wsKey },
                          curWin,
                        ),
                    },
                    '复制面包机',
                  ),
                  h('span', { className: 'fm-spacer' }),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'fm-dialog-btn fm-toaster-btn-danger',
                      'data-fm-mgr-remove': selectedToaster.id,
                      onClick: () => {
                        setDeleteTrashManaged(false)
                        setDeleteTarget(selectedToaster)
                      },
                    },
                    '移除面包机',
                  ),
                ),
              ],
        ),
      ),
      renderDeleteModal(),
      h('div', {
        className: 'fm-toaster-float-resize',
        title: '拖动调整窗口大小',
        onPointerDown: startFloatResize,
      }),
    )
  }

  return { ToasterManagerModal }
}

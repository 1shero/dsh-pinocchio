// A file window: title bar menus, navigation, body, AI units, preview and grips.
import { PANEL_DEFS } from './panel-defs.js'
import { PANEL_IDS, UNIT_MIN_WIDTH, panelAvailability, visiblePanelOrder } from './panel-state.js'
import { aiOfWindow } from './window-ai.js'
import { isPointerInTabMergeZone } from './window-drag.js'
import { evaluateNarrowRailTransition, tileZoneShortLabel } from './window-tiling.js'
import { baseName, canNavigateUp, dirName, isRootPath, samePath } from '../core/paths.js'
import { nextFileSortDir } from '../files/file-info.js'
import { GRID_ZOOM_LEVELS, gridZoomMetrics } from '../core/appearance-state.js'
import { aiModelCompactSvg, trafficCloseSvg, trafficMaximizeSvg, trafficMinimizeSvg } from '../ui/chrome-icons.js'
import { attachElasticScroll } from '../ui/elastic-scroll.js'
import { createDshPrimitives } from '../ai/dsh-primitives.js'
import { createComposerBar } from '../ai/composer-bar.js'
import { createQueueDock } from '../ai/queue-dock.js'
import { normalizeListWidths, resizeListWidth } from '../files/list-columns.js'
import {
  buildSidebarSections,
  compressBreadcrumbSegments,
  formatBreadcrumbStatusMeta,
  renderSidebarIconSvg,
  renderStarSvg,
  splitPathBreadcrumbs,
} from '../files/breadcrumbs.js'
import { buildColumnChain } from '../files/column-state.js'
import { flattenListTree } from '../files/list-tree.js'
import { collectDroppedFileItems, isExternalFileDrag } from '../files/external-drop.js'
import { applySidebarPrefsToSections } from '../files/sidebar-prefs.js'
import { computeGridColumns, filterWindowEntries } from '../files/keyboard-nav.js'
import { computeVirtualSlice } from '../files/virtual-window.js'
import {
  renderPrismProgressRingIcon,
  renderPrismSettingsIcon,
  renderPrismSpectrumIcon,
  renderPrismTreeIcon,
} from '../prism/icons.js'
import {
  DEFAULT_BRIEFING_LENS,
  isDriveRootClientPath,
  normalizePrismClientKey,
  resolveAppliedLensesForPath,
  resolveToolbarPrismTarget,
  sortLensesByVisibleSpectrum,
} from '../prism/state.js'
import { useFlipList } from '../ui/flip-motion.js'
import { notifyOverlayScrollbarHide, notifyOverlayScrollbarSync } from '../ui/overlay-scrollbar.js'
import { usePresence } from '../ui/presence.js'

export function approxChromeTextPx(text) {
  const str = String(text || '')
  let px = 0
  for (let i = 0; i < str.length; i += 1) {
    px += str.charCodeAt(i) > 255 ? 11.5 : 6.8
  }
  return px
}

export function shouldCollapseTitlebarAi({
  headWidth = 0,
  hasAi = false,
  hasEffort = false,
  modelLabel = '',
  effortLabel = '',
  permLabel = '',
  title = '',
  panelToggleCount = 3,
  hasTileTag = false,
} = {}) {
  const w = Number(headWidth) || 0
  if (!hasAi || !(w > 0)) return false
  const pillW = (label, minW) => Math.min(118, Math.max(minW, Math.ceil(20 + approxChromeTextPx(label))))
  const leftExpanded =
    74 + pillW(modelLabel, 48) + (hasEffort ? pillW(effortLabel, 38) + 6 : 0) + pillW(permLabel, 48) + 6
  const rightW = Math.max(1, Number(panelToggleCount) || 0) * 30 + (hasTileTag ? 42 : 0)
  const titleTarget = Math.min(156, Math.max(76, Math.ceil(approxChromeTextPx(title) + 12)))
  const minComfort = leftExpanded + titleTarget + rightW + 52
  const minSymmetry = hasEffort ? 560 : 500
  return w < Math.max(minComfort, minSymmetry)
}

export function buildCompactAiMenuItems({ effortLabel, permLabel, effortItems, permissionItems, modelItems } = {}) {
  const items = []
  if (effortLabel && Array.isArray(effortItems) && effortItems.length > 0) {
    items.push({
      id: 'ai.compact.effort',
      label: '思考强度（' + effortLabel + '）',
      children: effortItems,
    })
  }
  if (Array.isArray(permissionItems) && permissionItems.length > 0) {
    items.push({
      id: 'ai.compact.permission',
      label: '权限（' + (permLabel || '默认') + '）',
      children: permissionItems,
    })
  }
  if (items.length > 0 && Array.isArray(modelItems) && modelItems.length > 0) {
    items.push({ separator: true })
  }
  return items.concat(Array.isArray(modelItems) ? modelItems : [])
}

export function computeToolbarResponsive({
  toolbarWidth = 0,
  prismEnabled = false,
  prismOpen = false,
  hasMultiUnit = false,
} = {}) {
  const w = Number(toolbarWidth) || 0
  if (!(w > 0)) return { prismIconOnly: false, compactViewControls: false }
  const extra = hasMultiUnit ? 32 : 0
  const stage1 = prismEnabled ? (prismOpen ? 460 : 525) + extra : 0
  const stage2 = !prismOpen ? (prismEnabled ? 465 : 420) + extra : 0
  return {
    prismIconOnly: Boolean(prismEnabled && w < stage1),
    compactViewControls: Boolean(!prismOpen && w < stage2),
  }
}

export function createWindowFrame(deps) {
  const h = deps.h
  const React = deps.React
  const getState = deps.getState
  const patch = deps.patch
  const patchWindow = deps.patchWindow
  const patchWindowAi = deps.patchWindowAi
  const runtime = deps.runtime
  const panelActions = deps.panelActions
  const windowById = deps.windowById
  const t = deps.t
  const bodyNodes = deps.bodyNodes
  const inputNodes = deps.inputNodes
  const scrollMemory = deps.scrollMemory
  const textCommands = deps.textCommands
  const contextMenu = deps.contextMenu || null
  const loadTrash = deps.loadTrash
  const menus = deps.menus
  const bringToFront = deps.bringToFront
  const drag = deps.drag
  const shield = deps.shield || null
  const windowDrag = deps.windowDrag
  const aiOptions = deps.aiOptions
  const canStep = deps.canStep
  const stepHistory = deps.stepHistory
  const jumpHistoryIndex = typeof deps.jumpHistoryIndex === 'function' ? deps.jumpHistoryIndex : null
  const navigateWindow = deps.navigateWindow
  const openWindow = typeof deps.openWindow === 'function' ? deps.openWindow : null
  const loadWindow = deps.loadWindow
  const togglePreview = deps.togglePreview
  const minimizeWindow = typeof deps.minimizeWindow === 'function' ? deps.minimizeWindow : null
  const toggleMaximize = deps.toggleMaximize
  const closeWindow = deps.closeWindow
  const onAutoCollapseToaster = typeof deps.onAutoCollapseToaster === 'function' ? deps.onAutoCollapseToaster : null
  const trashBody = deps.trashBody
  const aiUnitView = deps.aiUnitView
  const phaseClient = deps.phaseClient || null
  const startSplit = deps.startSplit
  const marquee = deps.marquee
  const mutations = deps.mutations
  const selection = deps.selection
  const entryItem = deps.entryItem
  const fileList = deps.fileList
  const columnView = deps.columnView || null
  const tabActions = deps.tabActions || null
  const columnActions = deps.columnActions || null
  const listTreeActions = deps.listTreeActions || null
  const gridZoomActions = deps.gridZoomActions || null
  const onExternalDrop = typeof deps.onExternalDrop === 'function' ? deps.onExternalDrop : null
  const isReducedMotion = typeof deps.isReducedMotion === 'function' ? deps.isReducedMotion : () => false
  const previewPanel = deps.previewPanel
  const toasterRail = deps.toasterRail || null
  const prismCanvas = deps.prismCanvas || null
  const prismClient = deps.prismClient || null
  const prismIconCache = deps.prismIconCache || null
  const sessionTabs = deps.sessionTabs
  const icons = deps.icons
  const references = deps.references
  const viewState = deps.viewState
  const setTip = deps.setTip
  const setWindowInput = deps.setWindowInput
  const submitWindowInput = deps.submitWindowInput
  const activateWindowUnit = typeof deps.activateWindowUnit === 'function' ? deps.activateWindowUnit : null
  const stopWindow = typeof deps.stopWindow === 'function' ? deps.stopWindow : null
  const withdrawQueued = typeof deps.withdrawQueued === 'function' ? deps.withdrawQueued : null
  const sendQueuedNow = typeof deps.sendQueuedNow === 'function' ? deps.sendQueuedNow : null
  const editQueued = typeof deps.editQueued === 'function' ? deps.editQueued : null
  const sidechatUi = deps.sidechatUi || null
  const heldUi = deps.heldUi || null
  const getHeldCapsuleProps = typeof deps.getHeldCapsuleProps === 'function' ? deps.getHeldCapsuleProps : null
  const onStashHeld = typeof deps.onStashHeld === 'function' ? deps.onStashHeld : null
  const onOpenSidechatBubble = typeof deps.onOpenSidechatBubble === 'function' ? deps.onOpenSidechatBubble : null
  const onOpenSidechatHistoryMenu =
    typeof deps.onOpenSidechatHistoryMenu === 'function' ? deps.onOpenSidechatHistoryMenu : null
  const onSearchRecursive = typeof deps.onSearchRecursive === 'function' ? deps.onSearchRecursive : null
  const onCancelSearch = typeof deps.onCancelSearch === 'function' ? deps.onCancelSearch : null
  const onSpringOpenFolder = typeof deps.onSpringOpenFolder === 'function' ? deps.onSpringOpenFolder : null
  const copyText = typeof deps.copyText === 'function' ? deps.copyText : null
  const workspaceFolders = deps.workspaceFolders || null
  const workspaceActions = deps.workspaceActions || null
  const onToggleSidebarCollapse =
    typeof deps.onToggleSidebarCollapse === 'function' ? deps.onToggleSidebarCollapse : null
  const onSetAllSidebarCollapsed =
    typeof deps.onSetAllSidebarCollapsed === 'function' ? deps.onSetAllSidebarCollapsed : null
  const onToggleSidebarStar = typeof deps.onToggleSidebarStar === 'function' ? deps.onToggleSidebarStar : null
  const primitives = deps.primitives || createDshPrimitives({ h, React, uiPrimitives: deps.uiPrimitives })
  const queueDock = createQueueDock({ h, React, primitives, uiPrimitives: deps.uiPrimitives })
  const useLayoutEffectSafe =
    React && typeof React.useLayoutEffect === 'function'
      ? React.useLayoutEffect
      : React && typeof React.useEffect === 'function'
        ? React.useEffect
        : null
  // Image attachments are optional wiring: a frame assembled by tests or an
  // older app.js simply shows no picker.
  const addAttachments = typeof deps.addAttachments === 'function' ? deps.addAttachments : null
  const removeAttachment = typeof deps.removeAttachment === 'function' ? deps.removeAttachment : null
  // `@` path mentions. Optional so a frame assembled without the composer
  // (tests, older wiring) simply never shows a menu.
  const mentionView = typeof deps.mentionView === 'function' ? deps.mentionView : () => null
  const mentionCaret = typeof deps.mentionCaret === 'function' ? deps.mentionCaret : () => null
  const mentionKeyDown = typeof deps.mentionKeyDown === 'function' ? deps.mentionKeyDown : () => ({ handled: false })
  const mentionAccept = typeof deps.mentionAccept === 'function' ? deps.mentionAccept : () => null
  const mentionDrill = typeof deps.mentionDrill === 'function' ? deps.mentionDrill : () => null
  const mentionClose = typeof deps.mentionClose === 'function' ? deps.mentionClose : () => undefined
  // `/` skills and slash commands. Optional for the same reason as mentions:
  // a frame assembled without the composer simply never shows the palette.
  const slashView = typeof deps.slashView === 'function' ? deps.slashView : () => null
  const slashCaret = typeof deps.slashCaret === 'function' ? deps.slashCaret : () => null
  const slashKeyDown = typeof deps.slashKeyDown === 'function' ? deps.slashKeyDown : () => ({ handled: false })
  const slashAccept = typeof deps.slashAccept === 'function' ? deps.slashAccept : () => null
  const slashClose = typeof deps.slashClose === 'function' ? deps.slashClose : () => undefined
  const slashCatalog = typeof deps.slashCatalog === 'function' ? deps.slashCatalog : () => null
  const slashTriggerItem = typeof deps.slashTriggerItem === 'function' ? deps.slashTriggerItem : () => null
  const composerBarApi = createComposerBar({
    h,
    React,
    getState,
    inputNodes,
    drag,
    icons,
    references,
    viewState,
    setTip,
    setWindowInput,
    submitWindowInput,
    onStashHeld,
    stopWindow,
    addAttachments,
    removeAttachment,
    withdrawQueued,
    sendQueuedNow,
    editQueued,
    mentionView,
    mentionCaret,
    mentionKeyDown,
    mentionAccept,
    mentionDrill,
    mentionClose,
    slashView,
    slashCaret,
    slashKeyDown,
    slashAccept,
    slashClose,
    slashCatalog,
    slashTriggerItem,
    primitives,
    queueDock,
  })
  function WindowFrame(props) {
    const win = props.win
    const renderSlot = typeof props.renderSlot === 'function' ? props.renderSlot : deps.renderSlot
    const panelDrag = React.useRef(null)
    const panelDragAt = React.useRef(0)
    const sidebarBtnRef = React.useRef(null)
    const locPopRef = React.useRef(null)
    const winHeadRef = React.useRef(null)
    const fileToolbarRef = React.useRef(null)
    const viewCompactBtnRef = React.useRef(null)
    const viewZoomPopRef = React.useRef(null)
    const tabsScrollRef = React.useRef(null)
    const pathInputRef = React.useRef(null)
    const searchInputRef = React.useRef(null)
    const virtRafRef = React.useRef(0)
    const fileBodyInnerRef = React.useRef(null)
    const tabHoverTimerRef = React.useRef(0)
    const tabHoverIdRef = React.useRef('')
    const tabDragCleanupRef = React.useRef(null)
    const crumbSpringTimerRef = React.useRef(0)
    const crumbSpringPathRef = React.useRef('')
    const zoomHudTimerRef = React.useRef(0)
    const prevVirtualizedRef = React.useRef(false)
    const [locPopOpen, setLocPopOpen] = React.useState(false)
    const [locPopPos, setLocPopPos] = React.useState({ left: 12, top: 76 })
    const [viewZoomPopOpen, setViewZoomPopOpen] = React.useState(false)
    const [viewZoomPopPos, setViewZoomPopPos] = React.useState({ left: 12, top: 76 })
    const [measuredHeadW, setMeasuredHeadW] = React.useState(0)
    const [measuredToolbarW, setMeasuredToolbarW] = React.useState(0)
    const [zoomHudText, setZoomHudText] = React.useState('')
    const [activeColIdx, setActiveColIdx] = React.useState(0)
    const pathDrafts = viewState && viewState.pathDrafts ? viewState.pathDrafts : null
    const winScrollKey = (modeOverride) => {
      const m = modeOverride || (win.viewMode === 'list' ? 'list' : win.viewMode === 'column' ? 'column' : 'grid')
      return String(win.id || '') + '|' + String(win.activeTabId || '') + '|' + m + '|' + String(win.path || '')
    }
    const readSavedFileScrollTop = (modeOverride) => {
      if (!scrollMemory || !win || !win.id) return 0
      const saved = scrollMemory.get(winScrollKey(modeOverride)) || scrollMemory.get(win.id + '|' + win.path)
      const top = saved && typeof saved === 'object' ? Number(saved.top) : Number(saved)
      return Number.isFinite(top) && top > 0 ? top : 0
    }
    const [pathDraft, setPathDraft] = React.useState(() =>
      win.editingPath && pathDrafts && pathDrafts.has(win.id) ? String(pathDrafts.get(win.id)) : String(win.path || ''),
    )
    const [bodySize, setBodySize] = React.useState({ width: 380, height: 360 })
    const [virtScrollTop, setVirtScrollTop] = React.useState(() => readSavedFileScrollTop())
    const [openingAnim, setOpeningAnim] = React.useState(
      () => !win.minimized && Number(win.openedAt) > 0 && Date.now() - Number(win.openedAt) < 500,
    )

    // Clear the macOS window open spring & glass backing immediately once finished
    // so zero persistent transform or opaque backing remains on `.fm-win`.
    React.useEffect(() => {
      if (!openingAnim) return undefined
      const timer = setTimeout(() => setOpeningAnim(false), 220)
      if (timer && typeof timer.unref === 'function') timer.unref()
      return () => clearTimeout(timer)
    }, [openingAnim])

    // Dismiss right-click quick-location popover on outside click or Escape.
    React.useEffect(() => {
      if (!locPopOpen || typeof document === 'undefined') return undefined
      const onPointerDown = (event) => {
        const target = event && event.target
        if (locPopRef.current && locPopRef.current.contains(target)) return
        if (sidebarBtnRef.current && sidebarBtnRef.current.contains(target)) return
        setLocPopOpen(false)
      }
      const onKeyDown = (event) => {
        if (event && event.key === 'Escape') setLocPopOpen(false)
      }
      document.addEventListener('pointerdown', onPointerDown, true)
      document.addEventListener('keydown', onKeyDown, true)
      return () => {
        document.removeEventListener('pointerdown', onPointerDown, true)
        document.removeEventListener('keydown', onKeyDown, true)
      }
    }, [locPopOpen])

    // Dismiss compact view + icon-size bubble on outside pointerdown or Escape.
    React.useEffect(() => {
      if (!viewZoomPopOpen || typeof document === 'undefined') return undefined
      const onPointerDown = (event) => {
        const target = event && event.target
        if (viewZoomPopRef.current && viewZoomPopRef.current.contains(target)) return
        if (viewCompactBtnRef.current && viewCompactBtnRef.current.contains(target)) return
        setViewZoomPopOpen(false)
      }
      const onKeyDown = (event) => {
        if (event && event.key === 'Escape') {
          event.stopPropagation()
          setViewZoomPopOpen(false)
        }
      }
      document.addEventListener('pointerdown', onPointerDown, true)
      document.addEventListener('keydown', onKeyDown, true)
      return () => {
        document.removeEventListener('pointerdown', onPointerDown, true)
        document.removeEventListener('keydown', onKeyDown, true)
      }
    }, [viewZoomPopOpen])

    // Track live titlebar & file toolbar widths for responsive narrow-width degradation.
    React.useEffect(() => {
      if (typeof ResizeObserver === 'undefined') return undefined
      const syncHead = () => {
        const el = winHeadRef.current
        if (!el) return
        const w = Math.round(el.clientWidth || 0)
        if (w > 0) setMeasuredHeadW((prev) => (Math.abs(prev - w) >= 2 ? w : prev))
      }
      const syncToolbar = () => {
        const el = fileToolbarRef.current
        if (!el) return
        const w = Math.round(el.clientWidth || 0)
        if (w > 0) setMeasuredToolbarW((prev) => (Math.abs(prev - w) >= 2 ? w : prev))
      }
      syncHead()
      syncToolbar()
      const ro = new ResizeObserver(() => {
        syncHead()
        syncToolbar()
      })
      if (winHeadRef.current) ro.observe(winHeadRef.current)
      if (fileToolbarRef.current) ro.observe(fileToolbarRef.current)
      return () => ro.disconnect()
    }, [win.id, win.maximized, win.kind])

    // Keep the active or newly added file tab scrolled into view inside the tab scroller.
    const fileTabCountForScroll = Array.isArray(win.tabs) ? win.tabs.length : 0
    React.useEffect(() => {
      const scroller = tabsScrollRef.current
      if (!scroller || !win.activeTabId || typeof scroller.querySelector !== 'function') return
      const activeEl = scroller.querySelector('[data-fm-file-tab="' + win.activeTabId + '"]')
      if (activeEl && typeof activeEl.scrollIntoView === 'function') {
        try {
          activeEl.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' })
        } catch {
          /* ignore in headless DOM */
        }
      }
    }, [win.activeTabId, fileTabCountForScroll])

    // Sync inline path input when entering path-edit mode (click bar or Ctrl+Shift+G),
    // and exit cleanly on any pointerdown outside the input (including file-panel blank space
    // where marquee pointerdown calls preventDefault() and would otherwise block blur).
    React.useEffect(() => {
      if (!win.editingPath) {
        if (pathDrafts) pathDrafts.delete(win.id)
        return undefined
      }
      const nextDraft = pathDrafts && pathDrafts.has(win.id) ? String(pathDrafts.get(win.id)) : String(win.path || '')
      setPathDraft(nextDraft)
      const input = pathInputRef.current
      if (input && typeof input.focus === 'function') {
        input.focus()
        if (typeof input.select === 'function' && !(pathDrafts && pathDrafts.has(win.id))) input.select()
      }
      if (typeof document === 'undefined') return undefined
      const onPointerDown = (event) => {
        const target = event && event.target
        if (pathInputRef.current && pathInputRef.current.contains(target)) return
        if (pathDrafts) pathDrafts.delete(win.id)
        patchWindow(win.id, { editingPath: false })
      }
      document.addEventListener('pointerdown', onPointerDown, true)
      return () => document.removeEventListener('pointerdown', onPointerDown, true)
    }, [win.editingPath, win.path])

    const fileBodyRef = React.useRef(null)

    React.useEffect(() => {
      return () => {
        if (tabHoverTimerRef.current) clearTimeout(tabHoverTimerRef.current)
        if (tabDragCleanupRef.current) {
          tabDragCleanupRef.current()
          tabDragCleanupRef.current = null
        }
        if (crumbSpringTimerRef.current) clearTimeout(crumbSpringTimerRef.current)
        if (zoomHudTimerRef.current) clearTimeout(zoomHudTimerRef.current)
      }
    }, [])

    function flashZoomHud(label) {
      setZoomHudText(label)
      if (zoomHudTimerRef.current) clearTimeout(zoomHudTimerRef.current)
      zoomHudTimerRef.current = setTimeout(() => {
        zoomHudTimerRef.current = 0
        setZoomHudText('')
      }, 1200)
    }

    const isTrash = win.kind === 'trash'
    const entries = win.entries || []
    const viewMode = win.viewMode === 'list' ? 'list' : win.viewMode === 'column' ? 'column' : 'grid'
    const winZoomIdx =
      gridZoomActions && typeof gridZoomActions.getZoomIdx === 'function' ? gridZoomActions.getZoomIdx('window') : 1
    const winZoom = gridZoomMetrics(winZoomIdx)
    const sortKey = win.sortKey || 'name'
    const sortDir = win.sortDir === 'desc' ? 'desc' : 'asc'
    const dirsFirst = win.dirsFirst !== false
    const dirsFirstPinned = Boolean(win.dirsFirstPinned)
    // Canonical layout: one read for panel order/visibility/widths/minimums.
    const panelState = runtime.stateWindow(win.id)
    const layout = runtime.layoutOf(win.id)
    const info = getState().info
    // The optional AI component can be disabled in the plugin manager. Missing
    // capability means an older Host that predates the flag; explicit false hides
    // every AI affordance and leaves a pure file/preview window.
    const available = panelAvailability(info)
    const aiEnabled = available.ai
    const mountedWorkspacePath = String((panelState && panelState.workspacePath) || win.path || '')
    const isDriveRoot = Boolean(!isTrash && isRootPath(mountedWorkspacePath))
    const showAiSessionChrome = Boolean(!isTrash && aiEnabled && !isDriveRoot)
    const fullState = getState()
    const isGlassTheme = Boolean(fullState && fullState.wmTheme === 'glass')
    const prismEnabled = Boolean(!isTrash && info && info.prism === true && prismCanvas)
    const prismOpen = Boolean(prismEnabled && win.prismOpen === true)
    const filesPanelWidth = Math.round(Number(layout && layout.widths && layout.widths.files) || 0)
    const prevNarrowRef = React.useRef(false)
    const narrowOverlay = Boolean(!isTrash && !prismOpen && filesPanelWidth > 0 && filesPanelWidth < 380)

    React.useEffect(() => {
      if (isTrash || prismOpen || !(filesPanelWidth > 0)) return
      const transition = evaluateNarrowRailTransition(prevNarrowRef.current, filesPanelWidth)
      prevNarrowRef.current = transition.isNarrow
      if (transition.shouldAutoCollapse) {
        if (win.sidebarExpanded) patchWindow(win.id, { sidebarExpanded: false })
        if (onAutoCollapseToaster) onAutoCollapseToaster(win)
      }
    }, [win.id, isTrash, prismOpen, filesPanelWidth])
    const prismStateRoot = (fullState && fullState.prism) || {}
    const prismSlice = prismStateRoot.byWindow || {}
    const prismWinState = prismSlice[win.id] || {}
    const winPathKey = normalizePrismClientKey(win.path)
    const rawPrismWinData = prismWinState.data || null
    const prismWinDataKey = rawPrismWinData
      ? normalizePrismClientKey(rawPrismWinData.pathKey || rawPrismWinData.rootPath || '')
      : ''
    const prismWinDataMatchesPath = Boolean(
      rawPrismWinData && winPathKey && prismWinDataKey && prismWinDataKey === winPathKey,
    )
    const prismWinData = prismWinDataMatchesPath ? rawPrismWinData : null
    const prismBlockedReason = prismWinDataMatchesPath || !rawPrismWinData ? prismWinState.blockedReason : ''
    const prismRegistry = prismCanvas && prismCanvas.lensRegistry ? prismCanvas.lensRegistry : null
    const prismToolbarTarget = prismEnabled
      ? resolveToolbarPrismTarget(win.path, prismStateRoot, prismRegistry)
      : { isInherited: false, targetPath: win.path || '', lenses: [], ownConfigured: false }
    const ownPrismConfigured = Boolean(
      prismToolbarTarget.ownConfigured ||
      (prismWinData && (prismWinData.config || prismWinData.cachedBriefing)) ||
      (prismClient && typeof prismClient.isConfiguredPath === 'function' && prismClient.isConfiguredPath(win.path)),
    )
    const inheritedPrismParent = Boolean(
      !ownPrismConfigured && prismToolbarTarget.isInherited && prismToolbarTarget.targetPath,
    )
    const prismConfigured = Boolean(ownPrismConfigured || inheritedPrismParent)
    const prismAppliedLenses =
      ownPrismConfigured && !prismToolbarTarget.ownConfigured
        ? [(prismRegistry && prismRegistry.get('briefing')) || DEFAULT_BRIEFING_LENS]
        : prismToolbarTarget.lenses.length > 0
          ? prismToolbarTarget.lenses
          : prismConfigured
            ? [(prismRegistry && prismRegistry.get('briefing')) || DEFAULT_BRIEFING_LENS]
            : []
    const prismAllLenses = prismRegistry ? sortLensesByVisibleSpectrum(prismRegistry.list()) : [DEFAULT_BRIEFING_LENS]
    const activePrismLensId = win.prismLens || (prismAllLenses[0] && prismAllLenses[0].id) || 'briefing'
    const activePrismProgress =
      fullState &&
      fullState.prismProgress &&
      fullState.prismProgress.winId === win.id &&
      fullState.prismProgress.open === true &&
      (!fullState.prismProgress.path || normalizePrismClientKey(fullState.prismProgress.path) === winPathKey)
        ? fullState.prismProgress
        : null
    const showMinimizedPrismRing = Boolean(prismOpen && activePrismProgress && activePrismProgress.minimized)
    // The one source of "which panels are on screen": canonical visible order,
    // minus panels this Host cannot render. Panel order itself is untouched.
    const visibleOrder = layout ? visiblePanelOrder(layout, available) : []
    const fileUnitCount =
      panelState && panelState.panels.files && Array.isArray(panelState.panels.files.units)
        ? panelState.panels.files.units.length
        : 0
    const previewUnitCount =
      panelState && panelState.panels.preview && Array.isArray(panelState.panels.preview.units)
        ? panelState.panels.preview.units.length
        : 0
    // Buttons and CSS order use the canonical panel order, including hidden
    // panels. Deriving this from the visible layout order made the toggle row
    // reorder itself whenever a panel was shown or hidden.
    const panelOrder =
      panelState && Array.isArray(panelState.panelOrder) && panelState.panelOrder.length
        ? panelState.panelOrder.slice()
        : layout
          ? layout.order.slice()
          : PANEL_IDS.slice()
    const aiVisible = visibleOrder.indexOf('ai') >= 0
    const filesVisible = visibleOrder.indexOf('files') >= 0
    const previewVisible = visibleOrder.indexOf('preview') >= 0
    const visiblePaneCount = visibleOrder.length
    const canHidePane = visiblePaneCount > 1
    const soloPane = visiblePaneCount === 1
    const noFiles = !filesVisible
    const panelOrderValue = (id) => panelOrder.indexOf(id) * 2
    // Composer/header view: window record + active-session AI view projection.
    const view = windowById(win.id) || win
    const aiView = aiOfWindow(view)
    const units = runtime.unitsOfWindow(win.id)
    const activeUnit = runtime.activeUnitOf(win.id)
    const composerState = view.composer || { attachments: [], references: [] }
    const showHidden = Boolean(fullState && fullState.showHidden)
    const searchQuery = String(win.searchQuery || '')
    const searchRecursive = Boolean(win.searchRecursive)
    const searchType = win.searchType || 'all'
    const isRecursiveSearch = Boolean(!isTrash && searchRecursive && searchQuery.trim())
    const visibleRaw = isTrash
      ? entries
      : isRecursiveSearch && Array.isArray(win.searchResults)
        ? filterWindowEntries(win.searchResults, { showHidden, query: '', typeFilter: searchType })
        : filterWindowEntries(entries, { showHidden, query: searchQuery, typeFilter: searchType })
    const ordered = isTrash ? entries : fileList.sortEntries(visibleRaw, sortKey, sortDir, dirsFirst)
    const dirEntriesCache = (fullState && fullState.dirEntriesCache) || {}
    const expandedDirs = Array.isArray(win.expandedDirs) ? win.expandedDirs : []
    const searchActiveEarly = Boolean(
      !isTrash && !prismOpen && (searchQuery.trim() || searchType !== 'all' || searchRecursive),
    )
    const effectiveViewMode = viewMode === 'column' && searchActiveEarly ? 'list' : viewMode
    const listTreeRows =
      !isTrash && effectiveViewMode === 'list' && !searchActiveEarly
        ? flattenListTree(ordered, expandedDirs, dirEntriesCache, (list) =>
            fileList.sortEntries(
              filterWindowEntries(list, { showHidden, query: '', typeFilter: searchType }),
              sortKey,
              sortDir,
              dirsFirst,
            ),
          )
        : null
    const flatOrderedEntries = listTreeRows ? listTreeRows.map((row) => row.entry) : ordered
    const gridCols = computeGridColumns(bodySize.width, winZoom.cellW, 4)
    const virtTotalCount = listTreeRows ? listTreeRows.length : ordered.length
    const virtSlice =
      isTrash || effectiveViewMode === 'column'
        ? { virtualized: false, totalHeight: 0, offsetY: 0, startIndex: 0, endIndex: virtTotalCount }
        : computeVirtualSlice({
            totalCount: virtTotalCount,
            viewMode: effectiveViewMode,
            scrollTop: virtScrollTop,
            viewportHeight: bodySize.height,
            cols: gridCols,
            rowHeight: effectiveViewMode === 'grid' ? winZoom.cellH + 6 : undefined,
          })

    React.useEffect(() => {
      const scroller = fileBodyRef.current
      const inner = fileBodyInnerRef.current
      if (!scroller || !inner) return undefined
      return attachElasticScroll(scroller, inner, {
        axis: 'y',
        isReducedMotion,
      })
    }, [win.id, win.activeTabId, effectiveViewMode, win.kind, prismOpen, filesVisible])

    const prevBodySizeRef = React.useRef({ width: 0, height: 0 })
    React.useEffect(() => {
      const node = fileBodyRef.current
      if (!node) return undefined
      const measure = () => {
        const nextW = Number(node.clientWidth) || 380
        const nextH = Number(node.clientHeight) || 360
        const prevMeasured = prevBodySizeRef.current
        const resized = prevMeasured.width > 0 && (prevMeasured.width !== nextW || prevMeasured.height !== nextH)
        prevBodySizeRef.current = { width: nextW, height: nextH }
        setBodySize((prev) =>
          prev && prev.width === nextW && prev.height === nextH ? prev : { width: nextW, height: nextH },
        )
        if (resized) notifyOverlayScrollbarSync(node)
      }
      measure()
      if (typeof ResizeObserver === 'undefined') return undefined
      const observer = new ResizeObserver(measure)
      observer.observe(node)
      return () => observer.disconnect()
    }, [
      win.id,
      win.activeTabId,
      win.path,
      effectiveViewMode,
      win.sidebarExpanded,
      prismOpen,
      filesVisible,
      win.w,
      win.h,
    ])

    React.useEffect(() => {
      const savedFileScrollTop = readSavedFileScrollTop(effectiveViewMode)
      setVirtScrollTop(savedFileScrollTop)
      return () => {
        if (virtRafRef.current && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(virtRafRef.current)
          virtRafRef.current = 0
        }
      }
    }, [win.id, win.activeTabId, win.path, effectiveViewMode])

    React.useEffect(() => {
      const node = bodyNodes.get(win.id)
      const transitioning = Boolean(virtSlice.virtualized && !prevVirtualizedRef.current)
      prevVirtualizedRef.current = Boolean(virtSlice.virtualized)
      if (!node) return
      if (transitioning && node.scrollTop > 0) {
        setVirtScrollTop(node.scrollTop)
      }
      const saved = scrollMemory.get(winScrollKey(effectiveViewMode)) || scrollMemory.get(win.id + '|' + win.path)
      if (saved === undefined || saved === null) return
      const top = typeof saved === 'number' ? saved : Number(saved.top)
      const left = typeof saved === 'number' ? null : Number(saved.left)
      if (Number.isFinite(top) && Math.abs(node.scrollTop - top) > 1) {
        node.scrollTop = top
      }
      if (left !== null && Number.isFinite(left) && Math.abs(node.scrollLeft - left) > 1) {
        node.scrollLeft = left
      }
    }, [win.id, win.activeTabId, win.path, effectiveViewMode, prismOpen, filesVisible, virtSlice.virtualized])

    const visibleOrderedForFlip = virtSlice.virtualized
      ? flatOrderedEntries.slice(virtSlice.startIndex, virtSlice.endIndex)
      : flatOrderedEntries
    const fileOrderSignature = isTrash
      ? ''
      : sortKey +
        ':' +
        sortDir +
        ':' +
        (dirsFirst ? '1' : '0') +
        '|' +
        visibleOrderedForFlip.map((entry) => String((entry && entry.path) || '')).join('|')
    const fileFlipContextKey =
      String(win.id || '') +
      '|' +
      String(win.path || '') +
      '|' +
      effectiveViewMode +
      '|' +
      (effectiveViewMode === 'grid' ? String(gridCols) : '1') +
      '|' +
      (virtSlice.virtualized ? virtSlice.startIndex + ':' + virtSlice.endIndex : 'all') +
      '|' +
      (openingAnim ? 'o1' : 'o0')
    useFlipList({
      React,
      containerRef: fileBodyRef,
      orderSignature: fileOrderSignature,
      contextKey: fileFlipContextKey,
      axis: effectiveViewMode === 'list' ? 'y' : 'both',
      maxEnterItems: virtSlice.virtualized ? 48 : 16,
      disabled: isTrash || prismOpen || !filesVisible || win.entries === null || Boolean(getState().renaming),
    })
    const locPopPres = usePresence(React, Boolean(locPopOpen), 125)
    const effectiveHeadWidth =
      measuredHeadW > 0 ? measuredHeadW : !win.maximized && Number(win.w) > 0 ? Math.round(Number(win.w)) : 0
    const compactComposer = Boolean(effectiveHeadWidth > 0 && effectiveHeadWidth < 560)
    const activeAiForComposer = (activeUnit && activeUnit.ai) || aiView || {}
    const activeSessionIdForComposer = String(activeAiForComposer.sessionId || '')
    const archivedIdsForComposer = Array.isArray(getState().archivedIds) ? getState().archivedIds : []
    const isArchivedForComposer = Boolean(
      activeSessionIdForComposer && archivedIdsForComposer.includes(activeSessionIdForComposer),
    )
    const phaseChaptersEnabledForComposer = !(
      getState().settings &&
      getState().settings.ai &&
      getState().settings.ai.panelPhaseChaptersEnabled === false
    )
    const phaseIncFloatingBtn =
      showAiSessionChrome &&
      aiVisible &&
      Boolean(activeSessionIdForComposer) &&
      phaseChaptersEnabledForComposer &&
      phaseClient &&
      sidechatUi &&
      typeof sidechatUi.PhaseIncrementalButton === 'function'
        ? h(sidechatUi.PhaseIncrementalButton, {
            key: 'phase-inc-btn',
            activeSessionId: activeSessionIdForComposer,
            workspaceId: win.workspaceId || '',
            phaseClient,
            enabled: phaseChaptersEnabledForComposer,
          })
        : null
    const sidechatBtnNode =
      showAiSessionChrome &&
      aiVisible &&
      Boolean(activeSessionIdForComposer) &&
      sidechatUi &&
      typeof sidechatUi.SidechatEntryButton === 'function'
        ? h(sidechatUi.SidechatEntryButton, {
            key: 'sidechat-btn',
            activeSessionId: activeSessionIdForComposer,
            isArchivedSession: isArchivedForComposer,
            onOpenBubble: (anchorRect) => {
              if (!onOpenSidechatBubble || !activeSessionIdForComposer) return
              onOpenSidechatBubble({
                winId: win.id,
                sessionId: activeSessionIdForComposer,
                seq: 0,
                turn: 0,
                anchorRect,
              })
            },
            onOpenHistoryMenu: (anchorRect, event) => {
              if (!onOpenSidechatHistoryMenu) return
              onOpenSidechatHistoryMenu({
                winId: win.id,
                parentSessionId: activeSessionIdForComposer,
                anchorRect,
                x: event ? event.clientX : undefined,
                y: event ? event.clientY : undefined,
              })
            },
          })
        : null
    const heldCapsule =
      showAiSessionChrome && heldUi && typeof heldUi.HeldEntryButton === 'function' && getHeldCapsuleProps
        ? getHeldCapsuleProps({
            win,
            activeSessionId: activeSessionIdForComposer,
            isArchived: isArchivedForComposer,
            inputText: String(view.input || ''),
            composerState,
          })
        : null
    const heldBtnNode = heldCapsule ? h(heldUi.HeldEntryButton, Object.assign({ key: 'held-btn' }, heldCapsule)) : null
    const sidechatFloatingNodes = [phaseIncFloatingBtn, sidechatBtnNode, heldBtnNode].filter(Boolean)
    const sidechatFloatingEntry = sidechatFloatingNodes.length > 0 ? sidechatFloatingNodes : null
    const composerBar = composerBarApi.useComposerBar({
      enabled: showAiSessionChrome,
      targetId: win.id,
      targetUnitId: (activeUnit && activeUnit.id) || win.id,
      targetPath: win.path || '',
      activeSessionId: activeSessionIdForComposer,
      isArchivedSession: isArchivedForComposer,
      inputText: String(view.input || ''),
      composerState,
      activeAi: activeAiForComposer,
      compactComposer,
      widthKey: win.w,
      floatingEntry: sidechatFloatingEntry,
      hasSessionTabs: showAiSessionChrome,
      onStashHeld,
    })
    const effectiveToolbarWidth = measuredToolbarW > 0 ? measuredToolbarW : filesPanelWidth
    const toolbarResponsive = computeToolbarResponsive({
      toolbarWidth: effectiveToolbarWidth,
      prismEnabled,
      prismOpen,
      hasMultiUnit: fileUnitCount > 1,
    })
    const viewZoomPopActive = Boolean(
      !isTrash && !prismOpen && toolbarResponsive.compactViewControls && viewZoomPopOpen,
    )
    const viewZoomPopPres = usePresence(React, viewZoomPopActive, 125)
    React.useEffect(() => {
      if (viewZoomPopOpen && (!toolbarResponsive.compactViewControls || prismOpen || isTrash)) {
        setViewZoomPopOpen(false)
      }
    }, [viewZoomPopOpen, toolbarResponsive.compactViewControls, prismOpen, isTrash])
    const sidebarOpenNow = Boolean(!isTrash && !prismOpen && win.sidebarExpanded)
    const sidebarPres = usePresence(React, sidebarOpenNow, 155)
    const sidebarInitialOpenRef = React.useRef(sidebarOpenNow)
    if (!sidebarOpenNow) sidebarInitialOpenRef.current = false
    const prevSidebarStateRef = React.useRef({
      closing: Boolean(sidebarPres.closing),
      expanded: Boolean(win.sidebarExpanded),
    })
    if (React && typeof React.useLayoutEffect === 'function') {
      React.useLayoutEffect(() => {
        const curClosing = Boolean(sidebarPres.closing)
        const curExpanded = Boolean(win.sidebarExpanded)
        const prev = prevSidebarStateRef.current
        if (prev.closing === curClosing && prev.expanded === curExpanded) return
        prevSidebarStateRef.current = { closing: curClosing, expanded: curExpanded }
        const bodyEl = fileBodyRef.current
        if (!bodyEl) return
        const stageEl =
          (typeof bodyEl.closest === 'function' && bodyEl.closest('.fm-file-stage')) || bodyEl.parentElement || bodyEl
        notifyOverlayScrollbarHide(stageEl)
      }, [sidebarPres.closing, Boolean(win.sidebarExpanded)])
    }

    function togglePane(id) {
      if (isTrash) return
      if (id === 'preview' && typeof togglePreview === 'function') {
        togglePreview(win.id)
        return
      }
      panelActions.togglePanel(win.id, id)
    }

    function reorderPane(from, to) {
      if (!from || !to || from === to) return
      const current = (panelState ? panelState.panelOrder : panelOrder).slice()
      const fromIndex = current.indexOf(from)
      const toIndex = current.indexOf(to)
      if (fromIndex < 0 || toIndex < 0) return
      // Swap occupied slots: dragging the leftmost button onto the rightmost keeps
      // the middle panel in the middle instead of shifting it to the end.
      const moved = current[fromIndex]
      current[fromIndex] = current[toIndex]
      current[toIndex] = moved
      runtime.setPanelOrder(win.id, current)
    }

    /** Smart OS drop / clipboard paste handler for AI panel & composer. */
    function handleAiExternalDropOrPaste(filesInput, isArchivedSession, isPaste) {
      return composerBar.handleExternalDropOrPaste(filesInput, isArchivedSession, isPaste)
    }

    /**
     * One AI panel = its session units + their splitters. Widths and minimums come
     * from the canonical layout; the panel never renders a group/child wrapper.
     * The panel content is also a DSH child slot so another Client plugin can
     * replace the unit composition without replacing the window/panel chrome.
     */
    function renderAiPanel(order) {
      if (!aiEnabled || !layout || layout.order.indexOf('ai') < 0) return null
      const activeAiHere = (activeUnit && activeUnit.ai) || aiView || {}
      const activeSidHere = activeAiHere.sessionId || ''
      const archivedHere = Boolean(
        activeSidHere && Array.isArray(getState().archivedIds) && getState().archivedIds.includes(activeSidHere),
      )
      const unitWidths = layout.aiUnits || []
      const visibleUnits = units.filter((unit) => unitWidths.some((entry) => entry.id === unit.id))
      if (visibleUnits.length === 0) return null
      const widthOf = (unit) => {
        const measured = unitWidths.find((entry) => entry.id === unit.id)
        return measured ? measured.width : unit.width
      }
      const renderUnit = (unit) =>
        h(aiUnitView.AiUnitView, {
          key: unit.id,
          win: unit,
          composerId: win.id,
          order: 0,
          panelWidth: widthOf(unit),
          mathReady: Number(fullState && fullState._mathReady) || 0,
          isActiveUnit: visibleUnits.length >= 2 && Boolean(activeUnit && activeUnit.id === unit.id),
          isPrimaryUnit: visibleUnits.length < 2 || Boolean(activeUnit && activeUnit.id === unit.id),
          onActivateUnit:
            visibleUnits.length >= 2 && activateWindowUnit ? () => activateWindowUnit(win.id, unit.id) : undefined,
          // Independent window only when the panel has at least two units (§5.3).
          onPopOut: visibleUnits.length >= 2 ? () => panelActions.popOutUnit(unit.id) : undefined,
          onCloseUnit: visibleUnits.length >= 2 ? () => panelActions.cancelUnit(unit.id) : undefined,
        })
      const pieces = []
      for (let index = 0; index < visibleUnits.length; index += 1) {
        const unit = visibleUnits[index]
        if (index > 0 && startSplit && typeof startSplit.startUnitSplit === 'function') {
          const leftId = visibleUnits[index - 1].id
          pieces.push(
            h('div', {
              key: 'unit-split-' + unit.id,
              className: 'fm-unit-split',
              'data-unit-split': leftId + '|' + unit.id,
              onPointerDown: (event) => startSplit.startUnitSplit(event, win.id, leftId, unit.id),
            }),
          )
        }
        pieces.push(renderUnit(unit))
      }
      const content =
        typeof renderSlot === 'function'
          ? renderSlot(
              'pinocchio.ai',
              {
                kind: 'ai',
                view: {
                  win,
                  panel: panelState && panelState.panels ? panelState.panels.ai : null,
                  units: visibleUnits,
                  layout,
                  width: layout.widths.ai,
                  order,
                },
                panelActions,
                renderUnit,
              },
              { fallback: pieces },
            )
          : pieces
      return h(
        'div',
        {
          key: 'ai',
          className: 'fm-ai-panel',
          'data-panel': 'ai',
          style: {
            order,
            width: layout.widths.ai + 'px',
            minWidth: layout.widths.ai + 'px',
            maxWidth: layout.widths.ai + 'px',
          },
          onDragOver: (event) => {
            if (archivedHere || isDriveRoot) return
            const hasInternal = Boolean(drag && !drag.isEmpty())
            const isExt = isExternalFileDrag(event, hasInternal)
            if (!hasInternal && !isExt) return
            event.preventDefault()
            event.stopPropagation()
            if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
            if (hasInternal && drag) drag.setTarget(event.currentTarget, '问 AI', 'fm-drop-cmd')
            else if (event.currentTarget) event.currentTarget.classList.add('fm-drop-cmd')
          },
          onDragLeave: (event) => {
            const related = event && event.relatedTarget
            if (related && event.currentTarget && event.currentTarget.contains(related)) return
            if (event.currentTarget) event.currentTarget.classList.remove('fm-drop-cmd')
            if (drag) drag.clearTarget()
          },
          onDrop: (event) => {
            if (event.currentTarget) event.currentTarget.classList.remove('fm-drop-cmd')
            if (drag) drag.clearTarget()
            if (isDriveRoot) return
            const hasInternal = Boolean(drag && !drag.isEmpty())
            if (hasInternal) {
              event.preventDefault()
              event.stopPropagation()
              if (archivedHere) {
                setTip('已归档会话无法发消息')
                return
              }
              const paths = drag.getSelection().slice()
              references.add(win.id, paths)
              viewState.focusInput(win.id)
              setTip('已引用 ' + paths.length + ' 个文件')
              return
            }
            if (isExternalFileDrag(event, false)) {
              event.preventDefault()
              event.stopPropagation()
              const files = event.dataTransfer && event.dataTransfer.files ? Array.from(event.dataTransfer.files) : []
              handleAiExternalDropOrPaste(files, archivedHere, false).catch(() => {})
            }
          },
        },
        content,
      )
    }

    function renderPreviewPanel(order) {
      if (!layout || layout.order.indexOf('preview') < 0) return null
      if (!(getState().info && getState().info.preview)) return null
      const previewView = Object.assign({}, win, {
        previewOn: true,
        previewW: layout.widths.preview,
      })
      const onCancel = previewUnitCount > 1 ? () => panelActions.togglePanel(win.id, 'preview') : undefined
      const fallback = h(previewPanel.PreviewPanel, {
        win: previewView,
        order,
        panelWidth: layout.widths.preview,
        wrap: win.previewWrap,
        onCancel,
      })
      const content =
        typeof renderSlot === 'function'
          ? renderSlot(
              'pinocchio.preview',
              {
                kind: 'preview',
                view: {
                  win: previewView,
                  panel: panelState && panelState.panels ? panelState.panels.preview : null,
                  unit:
                    panelState && panelState.panels && panelState.panels.preview
                      ? panelState.panels.preview.units[0] || null
                      : null,
                  layout,
                  width: layout.widths.preview,
                  order,
                  onCancel,
                },
                panelActions,
              },
              { fallback },
            )
          : fallback
      const wrapped =
        typeof previewPanel.isPreviewWrapped === 'function'
          ? previewPanel.isPreviewWrapped(previewView, win.previewWrap)
          : false
      return h(
        'div',
        {
          key: 'preview',
          className: 'fm-preview' + (wrapped ? ' fm-preview-wrap' : ''),
          'data-panel': 'preview',
          style: {
            order,
            width: layout.widths.preview + 'px',
            minWidth: layout.widths.preview + 'px',
            maxWidth: layout.widths.preview + 'px',
          },
        },
        content,
      )
    }

    function renderPanel(id, order) {
      if (id === 'ai') return renderAiPanel(order)
      if (id === 'preview') return renderPreviewPanel(order)
      if (id === 'files') return renderFilePanel(order)
      return null
    }

    function panelButton(def) {
      const id = def.id
      if (id === 'ai' && !aiEnabled) return null
      if (id === 'preview' && !(getState().info && getState().info.preview)) return null
      const visible = Boolean(layout && layout.order.indexOf(id) >= 0)
      const disabled = visible && !canHidePane && id !== 'ai'
      return h(
        'button',
        {
          key: id,
          type: 'button',
          draggable: true,
          className: 'fm-icon-btn fm-panel-toggle' + (visible ? ' active' : ''),
          'data-fm-panel-toggle': id,
          title: t(def.titleKey),
          'aria-pressed': visible,
          disabled,
          onDragStart: (event) => {
            panelDrag.current = id
            panelDragAt.current = Date.now()
            if (event.dataTransfer) {
              event.dataTransfer.effectAllowed = 'move'
              event.dataTransfer.setData('text/plain', id)
            }
          },
          onDragOver: (event) => {
            if (!panelDrag.current || panelDrag.current === id) return
            event.preventDefault()
            event.dataTransfer.dropEffect = 'move'
          },
          onDrop: (event) => {
            event.preventDefault()
            event.stopPropagation()
            const from = panelDrag.current
            panelDrag.current = null
            reorderPane(from, id)
          },
          onDragEnd: () => {
            panelDrag.current = null
          },
          onClick: () => {
            if (Date.now() - panelDragAt.current < 80) return
            togglePane(id)
          },
        },
        def.icon(visible),
      )
    }

    function setSort(key, disableDirsFirst) {
      const nextDir = nextFileSortDir(sortKey, sortDir, key)
      const next = { sortKey: key, sortDir: nextDir }
      // Sorting from a list column means "just sort by this column"; turn the
      // default directories-first grouping off until the user re-enables it.
      if (disableDirsFirst) next.dirsFirst = false
      patchWindow(win.id, next)
    }

    function sortMenuItems() {
      const items = fileList.sortOptions.map((option) => ({
        label:
          (sortKey === option.key ? '✓ ' : '') +
          t(option.labelKey) +
          (sortKey === option.key ? (sortDir === 'desc' ? ' ↓' : ' ↑') : ''),
        onClick: () => setSort(option.key),
      }))
      items.push({ separator: true })
      items.push({
        label: (dirsFirst ? '✓ ' : '') + t('dirsFirst'),
        onClick: () =>
          patchWindow(win.id, {
            dirsFirst: !dirsFirst,
            // Re-enabling it is an explicit choice for this folder: keep list-header
            // sorting from silently turning it off again until the folder changes.
            dirsFirstPinned: !dirsFirst,
          }),
      })
      return items
    }

    function windowSelection() {
      if (typeof selection.getSelection === 'function') return selection.getSelection(win.id) || []
      if (Array.isArray(win.selection)) return win.selection
      return getState().selection || []
    }

    function selectedPath(path) {
      return windowSelection().some((p) => samePath(p, path))
    }

    function renamingFor(path) {
      const r = getState().renaming
      return r && samePath(r.path, path) ? r : null
    }

    function selectEntry(event, item) {
      const anchor = typeof selection.getAnchor === 'function' ? selection.getAnchor(win.id) : getState().anchor
      if (event.shiftKey && anchor) selection.selectRangeTo(item.path, flatOrderedEntries, win.id)
      else if (event.ctrlKey || event.metaKey) selection.toggleSelected(item.path, win.id)
      else selection.selectOnly(item.path, win.id)
    }

    function openEntry(item) {
      menus.openEntry(item, win)
    }

    function menuEntry(event, item) {
      if (contextMenu && typeof contextMenu.openAt === 'function') {
        const currentSel = windowSelection().slice()
        const items = currentSel.includes(item.path) ? currentSel : [item.path]
        contextMenu.openAt(event, {
          target: { kind: item.dir ? 'folder' : 'file', entry: item },
          surface: { kind: 'files-panel', windowId: win.id, window: win, viewMode },
          selection: { mode: items.length > 1 ? 'multi' : 'single', count: items.length, items },
        })
        return
      }
      patch({
        menu: { x: event.clientX, y: event.clientY, items: menus.entryMenuItems(item, win) },
      })
    }

    /** Start a marquee from the body or from a list row's non-name cells. */
    function startMarquee(event) {
      const row = event && event.currentTarget
      const fallback = row && typeof row.closest === 'function' ? row.closest('.fm-win-body') : null
      marquee.start(
        event,
        () => bodyNodes.get(win.id) || fallback,
        win.id,
        undefined,
        (body) => {
          const head = body && body.querySelector ? body.querySelector('.fm-list-head') : null
          return head ? head.getBoundingClientRect().height : 0
        },
      )
    }

    function onBodyMenu(event) {
      event.preventDefault()
      event.stopPropagation()
      if (contextMenu && typeof contextMenu.openAt === 'function') {
        contextMenu.openAt(event, {
          target: { kind: 'blank', directory: isTrash ? '' : win.path },
          surface: { kind: isTrash ? 'trash-window' : 'files-panel', windowId: win.id, window: win, viewMode },
        })
        return
      }
      // Fallback when mounted without unified registry (older unit tests).
      const field = textCommands.textFieldOf(event.target, event)
      if (field) {
        patch({ menu: { x: event.clientX, y: event.clientY, items: textCommands.textMenuItems(field) } })
        return
      }
      if (isTrash) {
        patch({
          menu: {
            x: event.clientX,
            y: event.clientY,
            items: [
              { label: t('emptyTrash'), onClick: mutations.emptyTrash },
              { label: t('refresh'), onClick: () => loadTrash(win.id) },
            ],
          },
        })
        return
      }
      patch({ menu: { x: event.clientX, y: event.clientY, items: menus.blankMenuItems(win.path) } })
    }

    function openHeadMenu(event, items) {
      event.stopPropagation()
      const rect = event.currentTarget.getBoundingClientRect()
      patch({ menu: { x: Math.round(rect.left), y: Math.round(rect.bottom + 4), items } })
    }

    const selectedPaths =
      selection && typeof selection.getSelection === 'function'
        ? selection.getSelection(win.id)
        : getState().focusId === win.id
          ? getState().selection || []
          : []
    const selectedCount = Array.isArray(selectedPaths) ? selectedPaths.length : 0
    const hasFileSelection = selectedCount > 0
    const canGoUp = !isTrash && canNavigateUp(win.path, win.parent)
    const isFocusedSurface = Boolean(fullState && fullState.focusId === win.id)
    const hasAnyFocus = Boolean(fullState && fullState.focusId)
    const rawSidebarSections = !isTrash
      ? buildSidebarSections(fullState && fullState.info, fullState && fullState.workspaces)
      : []
    const sidebarSections = applySidebarPrefsToSections(rawSidebarSections, fullState && fullState.sidebarPrefs)
    const sidebarExpanded = Boolean(!isTrash && !prismOpen && win.sidebarExpanded)
    const searchActive = Boolean(
      !isTrash && !prismOpen && (searchQuery.trim() || searchType !== 'all' || searchRecursive),
    )

    function copyPathWithTip(targetPath) {
      if (!copyText || !targetPath) return
      Promise.resolve(copyText(targetPath))
        .then((ok) => setTip(ok === false ? '复制路径失败' : '已复制路径'))
        .catch(() => setTip('复制路径失败'))
    }

    function workspaceRecordForPath(targetPath) {
      if (!targetPath) return null
      if (workspaceFolders && typeof workspaceFolders.workspaceForEntry === 'function') {
        const found = workspaceFolders.workspaceForEntry({ dir: true, path: targetPath })
        if (found) return found
      }
      const wsList = fullState && Array.isArray(fullState.workspaces) ? fullState.workspaces : []
      return wsList.find((ws) => ws && ws.path && samePath(ws.path, targetPath)) || null
    }

    function openSidebarItemMenu(event, item, sec) {
      if (event) {
        if (typeof event.preventDefault === 'function') event.preventDefault()
        if (typeof event.stopPropagation === 'function') event.stopPropagation()
      }
      setLocPopOpen(false)
      const wsRecord = workspaceRecordForPath(item.path)
      const isDrive = Boolean((sec && sec.id === 'drives') || isDriveRootClientPath(item.path))
      const sessionId = win.ai && win.ai.sessionId ? win.ai.sessionId : ''
      const items = [
        {
          id: 'sb.open',
          label: '打开',
          onClick: () => navigateWindow(win.id, item.path),
        },
      ]
      if (openWindow) {
        items.push({
          id: 'sb.open-new',
          label: '在新窗口中打开',
          onClick: () => openWindow(item.path),
        })
      }
      items.push({ separator: true })
      if (onToggleSidebarStar) {
        items.push({
          id: 'sb.star',
          label: item.starred ? '取消收藏' : '收藏',
          onClick: () => onToggleSidebarStar(item.path),
        })
      }
      if (copyText) {
        items.push({
          id: 'sb.copy-path',
          label: '复制路径',
          onClick: () => copyPathWithTip(item.path),
        })
      }
      const sysItems = []
      if (menus && typeof menus.openDirectoryInFileManager === 'function') {
        sysItems.push({
          id: 'sb.reveal-os',
          label: '在系统文件管理器中显示',
          onClick: () => menus.openDirectoryInFileManager(item.path, sessionId),
        })
      }
      if (menus && typeof menus.openTerminalHere === 'function') {
        sysItems.push({
          id: 'sb.terminal',
          label: '在此处打开 PowerShell',
          onClick: () => menus.openTerminalHere(item.path),
        })
      }
      if (sysItems.length > 0) {
        items.push({ separator: true }, ...sysItems)
      }
      if (wsRecord && workspaceActions) {
        const wsMenu = []
        if (typeof workspaceActions.promptRenameWorkspace === 'function') {
          wsMenu.push({
            id: 'sb.ws-rename',
            label: '重命名工作区',
            onClick: () => workspaceActions.promptRenameWorkspace(wsRecord),
          })
        }
        if (typeof workspaceActions.removeWorkspace === 'function') {
          wsMenu.push({
            id: 'sb.ws-delete',
            label: '删除工作区',
            onClick: () => workspaceActions.removeWorkspace(wsRecord),
          })
        }
        if (wsMenu.length > 0) items.push({ separator: true }, ...wsMenu)
      } else if (
        !wsRecord &&
        !isDrive &&
        workspaceActions &&
        typeof workspaceActions.createWorkspaceAtPath === 'function'
      ) {
        items.push(
          { separator: true },
          {
            id: 'sb.ws-create',
            label: '设为工作区',
            onClick: () => workspaceActions.createWorkspaceAtPath(item.path),
          },
        )
      }
      patch({
        menu: {
          x: Number(event && event.clientX) || 12,
          y: Number(event && event.clientY) || 72,
          items,
          surfaceKind: 'window-sidebar',
        },
      })
    }

    function openSidebarBlankMenu(event) {
      if (event) {
        if (typeof event.preventDefault === 'function') event.preventDefault()
        if (typeof event.stopPropagation === 'function') event.stopPropagation()
      }
      const sectionIds = sidebarSections.map((s) => s.id)
      const items = []
      if (onSetAllSidebarCollapsed) {
        items.push(
          {
            id: 'sb.expand-all',
            label: '展开全部分组',
            onClick: () => onSetAllSidebarCollapsed(false, sectionIds),
          },
          {
            id: 'sb.collapse-all',
            label: '折叠全部分组（仅保留收藏）',
            onClick: () => onSetAllSidebarCollapsed(true, sectionIds),
          },
          { separator: true },
        )
      }
      items.push({
        id: 'sb.hide',
        label: '收起侧栏',
        onClick: () => patchWindow(win.id, { sidebarExpanded: false }),
      })
      patch({
        menu: {
          x: Number(event && event.clientX) || 12,
          y: Number(event && event.clientY) || 72,
          items,
          surfaceKind: 'window-sidebar',
        },
      })
    }

    function openHistoryMenu(event, delta) {
      if (event) {
        if (typeof event.preventDefault === 'function') event.preventDefault()
        if (typeof event.stopPropagation === 'function') event.stopPropagation()
      }
      const stack = Array.isArray(win.history) ? win.history : []
      const curIdx = typeof win.historyIndex === 'number' ? win.historyIndex : stack.length - 1
      const indices = []
      if (delta < 0) {
        for (let i = curIdx - 1; i >= 0; i -= 1) indices.push(i)
      } else {
        for (let i = curIdx + 1; i < stack.length; i += 1) indices.push(i)
      }
      if (indices.length === 0) {
        patch({ menu: null })
        return
      }
      const items = indices.map((idx) => {
        const targetPath = String(stack[idx] || '')
        const rawLabel = baseName(targetPath) || targetPath
        const cleanLabel = rawLabel.length > 1 ? rawLabel.replace(/[\\/]+$/, '') : rawLabel
        return {
          id: 'hist.' + idx,
          label: cleanLabel,
          attrs: { title: targetPath },
          onClick: () => {
            if (jumpHistoryIndex) jumpHistoryIndex(win.id, idx)
            else navigateWindow(win.id, targetPath, { record: false })
          },
        }
      })
      const rect =
        event && event.currentTarget && typeof event.currentTarget.getBoundingClientRect === 'function'
          ? event.currentTarget.getBoundingClientRect()
          : { left: Number(event && event.clientX) || 12, bottom: Number(event && event.clientY) || 64 }
      patch({
        menu: {
          x: Math.round(rect.left),
          y: Math.round(rect.bottom + 4),
          items,
          surfaceKind: 'window-toolbar',
        },
      })
    }

    function isTextControlTarget(target) {
      if (!target) return false
      const tag = String(target.tagName || '').toUpperCase()
      return tag === 'INPUT' || tag === 'TEXTAREA' || Boolean(target.isContentEditable)
    }

    function suppressContextMenu(event) {
      if (event && isTextControlTarget(event.target)) return
      if (event) {
        if (typeof event.preventDefault === 'function') event.preventDefault()
        if (typeof event.stopPropagation === 'function') event.stopPropagation()
      }
      patch({ menu: null })
    }

    function openFileTabMenu(event, tab, tabsList) {
      if (event) {
        if (typeof event.preventDefault === 'function') event.preventDefault()
        if (typeof event.stopPropagation === 'function') event.stopPropagation()
      }
      if (!tab) {
        patch({ menu: null })
        return
      }
      const list = Array.isArray(tabsList) ? tabsList : []
      const items = [
        {
          id: 'file-tab.close',
          label: '关闭标签页',
          kbd: 'Ctrl+W',
          disabled: !tabActions || typeof tabActions.closeTab !== 'function',
          onClick: () => {
            if (tabActions && typeof tabActions.closeTab === 'function') tabActions.closeTab(win.id, tab.id)
          },
        },
        {
          id: 'file-tab.close-others',
          label: '关闭其他标签页',
          disabled:
            list.length <= 1 ||
            !tabActions ||
            (typeof tabActions.closeOtherTabs !== 'function' && typeof tabActions.closeTab !== 'function'),
          onClick: () => {
            if (!tabActions) return
            if (typeof tabActions.closeOtherTabs === 'function') {
              tabActions.closeOtherTabs(win.id, tab.id)
              return
            }
            if (typeof tabActions.closeTab === 'function') {
              for (const entry of list) {
                if (entry && entry.id !== tab.id) tabActions.closeTab(win.id, entry.id)
              }
            }
          },
        },
      ]
      const canTearOff = Boolean(list.length > 1 && tabActions && typeof tabActions.tearOffTab === 'function')
      const canFallbackOpen = Boolean(
        list.length > 1 && openWindow && tab.path && tabActions && typeof tabActions.closeTab === 'function',
      )
      if (canTearOff || canFallbackOpen || (openWindow && tab.path)) {
        items.push(
          { separator: true },
          {
            id: 'file-tab.open-new-window',
            label: '在新窗口打开',
            disabled: !canTearOff && !canFallbackOpen,
            onClick: () => {
              if (tabActions && typeof tabActions.tearOffTab === 'function') {
                tabActions.tearOffTab(win.id, tab.id)
                return
              }
              if (openWindow && tab.path) {
                openWindow(tab.path)
                if (tabActions && typeof tabActions.closeTab === 'function') tabActions.closeTab(win.id, tab.id)
              }
            },
          },
        )
      }
      patch({
        menu: {
          x: Number(event && event.clientX) || 16,
          y: Number(event && event.clientY) || 56,
          items,
          surfaceKind: 'window-tabs',
        },
      })
    }

    function openBreadcrumbSegMenu(event, seg) {
      if (event) {
        if (typeof event.preventDefault === 'function') event.preventDefault()
        if (typeof event.stopPropagation === 'function') event.stopPropagation()
      }
      const sessionId = win.ai && win.ai.sessionId ? win.ai.sessionId : ''
      const items = []
      if (openWindow) {
        items.push({
          id: 'crumb.open-new',
          label: '在新窗口中打开',
          onClick: () => openWindow(seg.path),
        })
      }
      if (copyText) {
        items.push({
          id: 'crumb.copy-path',
          label: '复制路径',
          onClick: () => copyPathWithTip(seg.path),
        })
      }
      const sysItems = []
      if (menus && typeof menus.openDirectoryInFileManager === 'function') {
        sysItems.push({
          id: 'crumb.reveal-os',
          label: '在系统文件管理器中显示',
          onClick: () => menus.openDirectoryInFileManager(seg.path, sessionId),
        })
      }
      if (menus && typeof menus.openTerminalHere === 'function') {
        sysItems.push({
          id: 'crumb.terminal',
          label: '在此处打开 PowerShell',
          onClick: () => menus.openTerminalHere(seg.path),
        })
      }
      if (sysItems.length > 0) {
        if (items.length > 0) items.push({ separator: true })
        items.push(...sysItems)
      }
      if (items.length === 0) return
      patch({
        menu: {
          x: Number(event && event.clientX) || 16,
          y: Number(event && event.clientY) || 72,
          items,
          surfaceKind: 'window-breadcrumb',
        },
      })
    }

    function openBreadcrumbBlankMenu(event) {
      if (event && isTextControlTarget(event.target)) return
      if (event) {
        if (typeof event.preventDefault === 'function') event.preventDefault()
        if (typeof event.stopPropagation === 'function') event.stopPropagation()
      }
      const items = [
        {
          id: 'crumb.edit-path',
          label: '编辑路径',
          kbd: 'Ctrl+Shift+G',
          onClick: () => patchWindow(win.id, { editingPath: true }),
        },
      ]
      if (copyText && win.path) {
        items.push({
          id: 'crumb.copy-current',
          label: '复制当前路径',
          onClick: () => copyPathWithTip(win.path),
        })
      }
      patch({
        menu: {
          x: Number(event && event.clientX) || 16,
          y: Number(event && event.clientY) || 72,
          items,
          surfaceKind: 'window-breadcrumb',
        },
      })
    }

    function handleSidebarDropProps(targetPath, label) {
      const clearCrumbSpring = () => {
        if (crumbSpringTimerRef.current) {
          clearTimeout(crumbSpringTimerRef.current)
          crumbSpringTimerRef.current = 0
        }
        crumbSpringPathRef.current = ''
      }
      return {
        onDragEnter: (event) => {
          const hasInternal = Boolean(drag && !drag.isEmpty())
          const isExt = isExternalFileDrag(event, hasInternal)
          if (!isExt && (!hasInternal || drag.blocked(targetPath))) return
          event.preventDefault()
          event.stopPropagation()
          if (isExt) {
            if (event.currentTarget) event.currentTarget.classList.add('fm-drop')
          } else {
            drag.setTarget(event.currentTarget, label, 'fm-drop')
          }
        },
        onDragOver: (event) => {
          const hasInternal = Boolean(drag && !drag.isEmpty())
          const isExt = isExternalFileDrag(event, hasInternal)
          if (!isExt && (!hasInternal || drag.blocked(targetPath))) return
          event.preventDefault()
          event.stopPropagation()
          if (event.dataTransfer) event.dataTransfer.dropEffect = isExt || event.ctrlKey ? 'copy' : 'move'
          if (isExt) {
            if (event.currentTarget) event.currentTarget.classList.add('fm-drop')
          } else {
            drag.setTarget(event.currentTarget, label, 'fm-drop')
          }
          // 750ms spring-loaded navigation on sidebar / breadcrumb folders.
          if (!samePath(targetPath, win.path) && crumbSpringPathRef.current !== targetPath) {
            clearCrumbSpring()
            crumbSpringPathRef.current = targetPath
            crumbSpringTimerRef.current = setTimeout(() => {
              if (crumbSpringPathRef.current !== targetPath) return
              clearCrumbSpring()
              if (onSpringOpenFolder) onSpringOpenFolder(win.id, { path: targetPath, dir: true }, { fromNav: true })
              else navigateWindow(win.id, targetPath)
            }, 750)
          }
        },
        onDragLeave: (event) => {
          const related = event && event.relatedTarget
          if (related && event.currentTarget && event.currentTarget.contains(related)) return
          if (crumbSpringPathRef.current === targetPath) clearCrumbSpring()
          if (event.currentTarget) event.currentTarget.classList.remove('fm-drop')
          if (drag && typeof drag.clearTarget === 'function') drag.clearTarget()
        },
        onDrop: (event) => {
          clearCrumbSpring()
          if (event.currentTarget) event.currentTarget.classList.remove('fm-drop')
          if (drag && typeof drag.hideTip === 'function') drag.hideTip()
          const hasInternal = Boolean(drag && !drag.isEmpty())
          if (isExternalFileDrag(event, hasInternal) && onExternalDrop) {
            event.preventDefault()
            event.stopPropagation()
            onExternalDrop(targetPath, event)
            return
          }
          if (!hasInternal || drag.blocked(targetPath)) return
          event.preventDefault()
          event.stopPropagation()
          drag.dropInto(targetPath, event)
        },
      }
    }

    function renderLocationSections(forPopover) {
      return sidebarSections.map((sec) =>
        h(
          'div',
          { key: sec.id, className: 'fm-sb-sec' + (sec.collapsed ? ' is-collapsed' : '') },
          h(
            'button',
            {
              type: 'button',
              className: 'fm-sb-title-btn',
              'data-fm-sb-sec-toggle': sec.id,
              title: sec.collapsed
                ? '展开「' + sec.title + '」分组'
                : '折叠「' + sec.title + '」分组（已收藏项保留显示）',
              onClick: (event) => {
                if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
                if (onToggleSidebarCollapse) onToggleSidebarCollapse(sec.id)
              },
            },
            h('span', { className: 'fm-sb-chev', 'aria-hidden': true }, sec.collapsed ? '▸' : '▾'),
            h('span', { className: 'fm-sb-title-text' }, sec.title),
            sec.collapsed && sec.hiddenCount > 0
              ? h('span', { className: 'fm-sb-hidden-count' }, '+' + sec.hiddenCount)
              : null,
          ),
          sec.items.map((item) => {
            const active = samePath(win.path, item.path)
            return h(
              'div',
              Object.assign(
                {
                  key: item.id,
                  role: 'button',
                  tabIndex: 0,
                  className: 'fm-sb-item' + (active ? ' active' : '') + (item.starred ? ' is-starred' : ''),
                  'data-fm-sb-path': item.path,
                  title: item.path,
                  onClick: (event) => {
                    if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
                    if (forPopover) setLocPopOpen(false)
                    if (forPopover) setLocPopOpen(false)
                    else if (narrowOverlay && win.sidebarExpanded) patchWindow(win.id, { sidebarExpanded: false })
                    navigateWindow(win.id, item.path)
                  },
                  onKeyDown: (event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault()
                      if (forPopover) setLocPopOpen(false)
                      else if (narrowOverlay && win.sidebarExpanded) patchWindow(win.id, { sidebarExpanded: false })
                      navigateWindow(win.id, item.path)
                    }
                  },
                  onContextMenu: (event) => openSidebarItemMenu(event, item, sec),
                },
                forPopover ? {} : handleSidebarDropProps(item.path, item.label),
              ),
              h(
                'span',
                { className: 'fm-sb-ico-slot' },
                h('span', { className: 'fm-sb-ico', 'aria-hidden': true }, renderSidebarIconSvg(h, item.icon)),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'fm-sb-star-btn' + (item.starred ? ' is-starred' : ''),
                    'data-fm-sb-star': '1',
                    title: item.starred ? '取消收藏' : '收藏（分组折叠时保留显示）',
                    'aria-label': item.starred ? '取消收藏 ' + item.label : '收藏 ' + item.label,
                    onClick: (event) => {
                      if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
                      if (onToggleSidebarStar) onToggleSidebarStar(item.path)
                    },
                  },
                  renderStarSvg(h, Boolean(item.starred), 12),
                ),
              ),
              h('span', { className: 'fm-sb-label' }, item.label),
            )
          }),
        ),
      )
    }

    const viewModeChoices = [
      { id: 'grid', icon: 'grid', title: t('gridView'), glyph: '▦' },
      { id: 'list', icon: 'list', title: t('listView'), glyph: '☷' },
      { id: 'column', icon: 'column', title: '分栏视图', glyph: '▥' },
    ]
    const activeViewChoice = viewModeChoices.find((it) => it.id === viewMode) || viewModeChoices[0]

    const fileToolbar = h(
      'div',
      {
        ref: fileToolbarRef,
        className: 'fm-file-toolbar',
        'data-fm-toolbar-compact': toolbarResponsive.compactViewControls
          ? '2'
          : toolbarResponsive.prismIconOnly
            ? '1'
            : '0',
        onContextMenu: suppressContextMenu,
      },
      !isTrash
        ? h(
            'button',
            {
              ref: sidebarBtnRef,
              type: 'button',
              className: 'fm-icon-btn' + (sidebarExpanded ? ' active' : ''),
              'data-fm-icon': 'sidebar',
              'data-fm-sidebar-btn': '1',
              title: '左键固定/收起侧栏 · 右键快速位置菜单',
              onClick: (event) => {
                if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
                setLocPopOpen(false)
                const nextExpanded = !win.sidebarExpanded
                patchWindow(win.id, { sidebarExpanded: nextExpanded })
                if (narrowOverlay && nextExpanded && filesPanelWidth < 320 && onAutoCollapseToaster) {
                  onAutoCollapseToaster(win)
                }
              },
              onContextMenu: (event) => {
                if (event) {
                  if (typeof event.preventDefault === 'function') event.preventDefault()
                  if (typeof event.stopPropagation === 'function') event.stopPropagation()
                }
                const rect =
                  sidebarBtnRef.current && typeof sidebarBtnRef.current.getBoundingClientRect === 'function'
                    ? sidebarBtnRef.current.getBoundingClientRect()
                    : { left: 12, bottom: 72 }
                const vw = typeof window !== 'undefined' && window.innerWidth ? window.innerWidth : 1280
                const vh = typeof window !== 'undefined' && window.innerHeight ? window.innerHeight : 720
                setLocPopPos({
                  left: Math.max(8, Math.min(Math.round(rect.left), vw - 208)),
                  top: Math.max(8, Math.min(Math.round(rect.bottom + 5), vh - 260)),
                })
                setLocPopOpen((prev) => !prev)
              },
            },
            '◧',
          )
        : null,
      h(
        'button',
        {
          type: 'button',
          className: 'fm-icon-btn',
          'data-fm-icon': 'back',
          title: '后退（右键查看历史队列）',
          disabled: !canStep(win.history, win.historyIndex, -1),
          onClick: () => stepHistory(win.id, -1),
          onContextMenu: (event) => openHistoryMenu(event, -1),
        },
        '←',
      ),
      h(
        'button',
        {
          type: 'button',
          className: 'fm-icon-btn',
          'data-fm-icon': 'forward',
          title: '前进（右键查看历史队列）',
          disabled: !canStep(win.history, win.historyIndex, 1),
          onClick: () => stepHistory(win.id, 1),
          onContextMenu: (event) => openHistoryMenu(event, 1),
        },
        '→',
      ),
      h(
        'button',
        {
          type: 'button',
          className: 'fm-icon-btn',
          'data-fm-icon': 'up',
          title: t('up'),
          disabled: !canGoUp,
          onClick: () => {
            if (!canGoUp) return
            navigateWindow(win.id, win.parent || dirName(win.path))
          },
        },
        '↑',
      ),
      h('span', { className: 'fm-head-sep', 'aria-hidden': true }),
      prismOpen
        ? h(
            'div',
            { className: 'fm-prism-spectra', 'data-fm-prism-spectra': '1' },
            prismAllLenses.map((lens) =>
              h(
                'button',
                {
                  key: lens.id,
                  type: 'button',
                  className: 'prism-spectrum-tab' + (activePrismLensId === lens.id ? ' active' : ''),
                  'data-prism-lens-tab': lens.id,
                  style: { '--lens-rgb': lens.rgb || '251, 113, 133' },
                  onClick: () => patchWindow(win.id, { prismLens: lens.id }),
                },
                lens.title,
              ),
            ),
          )
        : [
            toolbarResponsive.compactViewControls
              ? h(
                  'button',
                  {
                    key: 'view-compact-btn',
                    ref: viewCompactBtnRef,
                    type: 'button',
                    className: 'fm-icon-btn fm-view-compact-btn' + (viewZoomPopActive ? ' active' : ''),
                    'data-fm-icon': activeViewChoice.icon,
                    'data-fm-view-compact-btn': '1',
                    'aria-haspopup': 'dialog',
                    'aria-expanded': viewZoomPopActive ? 'true' : 'false',
                    title:
                      '视图与图标大小（' +
                      activeViewChoice.title +
                      (viewMode === 'grid' && gridZoomActions ? ' · ' + winZoom.label : '') +
                      '）',
                    onClick: (event) => {
                      event.stopPropagation()
                      const rect =
                        viewCompactBtnRef.current &&
                        typeof viewCompactBtnRef.current.getBoundingClientRect === 'function'
                          ? viewCompactBtnRef.current.getBoundingClientRect()
                          : { left: 12, bottom: 72 }
                      const vw = typeof window !== 'undefined' && window.innerWidth ? window.innerWidth : 1280
                      const vh = typeof window !== 'undefined' && window.innerHeight ? window.innerHeight : 720
                      setViewZoomPopPos({
                        left: Math.max(8, Math.min(Math.round(rect.left - 8), vw - 232)),
                        top: Math.max(8, Math.min(Math.round(rect.bottom + 6), vh - 108)),
                      })
                      setViewZoomPopOpen((prev) => !prev)
                    },
                  },
                  activeViewChoice.glyph,
                )
              : h(
                  'div',
                  {
                    key: 'view-seg',
                    className: 'fm-view-seg',
                    role: 'group',
                    'aria-label': '视图切换',
                  },
                  viewModeChoices.map((item) =>
                    h(
                      'button',
                      {
                        key: item.id,
                        type: 'button',
                        className: 'fm-icon-btn fm-view-seg-btn' + (viewMode === item.id ? ' active' : ''),
                        'data-fm-icon': item.icon,
                        'data-fm-view-mode': item.id,
                        'aria-pressed': viewMode === item.id ? 'true' : 'false',
                        title: item.title,
                        onClick: (event) => {
                          event.stopPropagation()
                          patchWindow(win.id, { viewMode: item.id })
                        },
                      },
                      item.glyph,
                    ),
                  ),
                ),
            !toolbarResponsive.compactViewControls && viewMode === 'grid' && gridZoomActions
              ? h(
                  'button',
                  {
                    key: 'zoom-btn',
                    type: 'button',
                    className: 'fm-zoom-btn',
                    'data-fm-zoom-btn': '1',
                    title: `图标大小：${winZoom.label} (Ctrl+滚轮 / Ctrl+± / Ctrl+0)`,
                    onClick: (event) => {
                      event.stopPropagation()
                      openHeadMenu(
                        event,
                        GRID_ZOOM_LEVELS.map((lvl) => ({
                          id: 'win.zoom.' + lvl.idx,
                          label: (winZoomIdx === lvl.idx ? '✓ ' : '') + `${lvl.label} (${lvl.ico}px)`,
                          checked: winZoomIdx === lvl.idx,
                          onClick: () => {
                            gridZoomActions.setZoomIdx('window', lvl.idx)
                            flashZoomHud(`${lvl.label} (${lvl.ico}px)`)
                          },
                        })),
                      )
                    },
                  },
                  winZoom.label,
                )
              : null,
            h(
              'button',
              {
                key: 'sort-btn',
                type: 'button',
                className: 'fm-icon-btn',
                'data-fm-icon': 'sort',
                title: t('sortBy'),
                onClick: (event) => openHeadMenu(event, sortMenuItems()),
              },
              '⇅',
            ),
            h('span', { key: 'sel-sep', className: 'fm-head-sep', 'aria-hidden': true }),
            // Compact delete button stays next to sort; selection count lives in the breadcrumb bar.
            h(
              'div',
              {
                key: 'sel-group',
                className: 'fm-file-sel-group' + (hasFileSelection ? ' is-active' : ''),
                'data-fm-file-sel-group': '1',
              },
              h(
                'button',
                {
                  type: 'button',
                  className: 'fm-icon-btn fm-file-danger',
                  'data-fm-icon': 'trash',
                  'data-fm-file-delete': '1',
                  disabled: !hasFileSelection,
                  'aria-disabled': !hasFileSelection ? 'true' : 'false',
                  title: hasFileSelection ? '删除所选到回收站 (' + selectedCount + ' 项)' : '未选择条目',
                  onClick: (event) => {
                    if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
                    if (hasFileSelection && mutations && typeof mutations.trashSelection === 'function') {
                      mutations.trashSelection(win.id)
                    }
                  },
                },
                '删除',
              ),
            ),
            !isTrash
              ? h(
                  'div',
                  { key: 'search-wrap', className: 'fm-search-wrap' + (searchQuery ? ' is-open' : '') },
                  h('input', {
                    ref: searchInputRef,
                    type: 'text',
                    className: 'fm-search-input',
                    'data-fm-search-input': '1',
                    placeholder: '搜索… (Ctrl+F)',
                    value: searchQuery,
                    onClick: (event) => event.stopPropagation(),
                    onChange: (event) => {
                      const nextQ = event.target.value
                      patchWindow(win.id, { searchQuery: nextQ })
                      if (win.searchRecursive && onSearchRecursive) onSearchRecursive(win.id, nextQ)
                    },
                    onKeyDown: (event) => {
                      event.stopPropagation()
                      if (event.key === 'Escape') {
                        if (onCancelSearch) onCancelSearch(win.id)
                        patchWindow(win.id, {
                          searchQuery: '',
                          searchRecursive: false,
                          searchType: 'all',
                          searchResults: null,
                          searchLoading: false,
                        })
                        if (event.currentTarget && typeof event.currentTarget.blur === 'function')
                          event.currentTarget.blur()
                      }
                    },
                  }),
                  searchQuery
                    ? h(
                        'button',
                        {
                          type: 'button',
                          className: 'fm-search-clear',
                          title: '清除搜索',
                          onClick: (event) => {
                            event.stopPropagation()
                            if (onCancelSearch) onCancelSearch(win.id)
                            patchWindow(win.id, {
                              searchQuery: '',
                              searchRecursive: false,
                              searchType: 'all',
                              searchResults: null,
                              searchLoading: false,
                            })
                          },
                        },
                        '×',
                      )
                    : null,
                )
              : null,
          ],
      prismEnabled
        ? h(
            'div',
            { className: 'fm-toolbar-ext' },
            showMinimizedPrismRing
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: 'fm-toolbar-prism-btn is-ring',
                    'data-prism-action': 'restore-progress',
                    title:
                      activePrismProgress.status === 'done'
                        ? '简报生成完成 — 点击展开进度浮窗'
                        : `简报生成中 ${Math.round(Number(activePrismProgress.percent) || 0)}% — 点击展开进度浮窗`,
                    'aria-label':
                      activePrismProgress.status === 'done'
                        ? '简报生成完成，展开进度浮窗'
                        : `简报生成中 ${Math.round(Number(activePrismProgress.percent) || 0)}%，展开进度浮窗`,
                    onClick: () => prismClient && prismClient.restoreProgress && prismClient.restoreProgress(),
                  },
                  renderPrismProgressRingIcon(h, activePrismProgress.percent, activePrismProgress.status === 'done'),
                )
              : null,
            prismOpen
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: 'fm-toolbar-prism-btn',
                    'data-prism-action': 'preflight',
                    title: '预检树与阅读范围',
                    'aria-label': '预检树与阅读范围',
                    disabled: Boolean(prismBlockedReason),
                    onClick: () => prismClient && prismClient.openPreflight(win.id),
                  },
                  renderPrismTreeIcon(h),
                )
              : null,
            prismOpen
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: 'fm-toolbar-prism-btn',
                    'data-prism-action': 'settings',
                    title: '当前目录棱镜设置与账本',
                    'aria-label': '当前目录棱镜设置与账本',
                    onClick: () => prismClient && prismClient.openSettings(win.id, 'runtime'),
                  },
                  renderPrismSettingsIcon(h),
                )
              : null,
            (() => {
              const prismDisabledAtRoot = Boolean(!prismOpen && isDriveRootClientPath(win.path))
              return h(
                'button',
                {
                  type: 'button',
                  className:
                    'fm-prism-toggle' +
                    (prismOpen ? ' active' : '') +
                    (prismDisabledAtRoot ? ' is-disabled' : '') +
                    (toolbarResponsive.prismIconOnly ? ' is-icon-only' : '') +
                    (prismAppliedLenses.length === 0 ? ' is-no-spectrum' : ''),
                  'data-fm-prism-toggle': '1',
                  'data-fm-prism-inherited': inheritedPrismParent && !prismOpen ? '1' : undefined,
                  'data-fm-prism-icon-only': toolbarResponsive.prismIconOnly ? '1' : undefined,
                  'aria-pressed': prismOpen ? 'true' : 'false',
                  'aria-disabled': prismDisabledAtRoot ? 'true' : undefined,
                  'aria-label': toolbarResponsive.prismIconOnly ? '棱镜' : undefined,
                  disabled: prismDisabledAtRoot,
                  title: prismDisabledAtRoot
                    ? '根目录暂不支持开启棱镜，请进入子文件夹后再试'
                    : prismOpen
                      ? '退出棱镜并切回文件视图（右键查看历史与全局设置）'
                      : inheritedPrismParent
                        ? `打开上级棱镜目录「${baseName(prismToolbarTarget.targetPath)}」（点击返回上级并开启棱镜；右键可为当前子目录单独开启）`
                        : '开启棱镜目录简报视图（右键查看历史与全局设置）',
                  onClick: () => {
                    if (prismDisabledAtRoot) return
                    if (prismClient) prismClient.togglePrism(win.id)
                  },
                  onContextMenu: (event) => {
                    if (event) {
                      if (typeof event.preventDefault === 'function') event.preventDefault()
                      if (typeof event.stopPropagation === 'function') event.stopPropagation()
                    }
                    if (prismClient && typeof prismClient.openToggleContextMenu === 'function') {
                      prismClient.openToggleContextMenu(event, win.id)
                    }
                  },
                },
                renderPrismSpectrumIcon(h, {
                  cache: prismIconCache,
                  lenses: prismAppliedLenses,
                  variant: 'toolbar',
                  theme: isGlassTheme ? 'glass' : 'solid',
                  appearance: fullState && fullState.effectiveAppearance === 'light' ? 'light' : 'dark',
                  width: 20,
                  height: 15,
                }),
                toolbarResponsive.prismIconOnly ? null : h('span', null, '棱镜'),
              )
            })(),
          )
        : null,
      // Single-unit panel: no cancel affordance; use the panel toggle instead.
      fileUnitCount > 1
        ? h(
            'button',
            {
              type: 'button',
              className: 'fm-icon-btn',
              'data-fm-icon': 'close',
              style: prismEnabled ? undefined : { marginLeft: 'auto' },
              title: '取消会话',
              onClick: (event) => {
                event.stopPropagation()
                panelActions.togglePanel(win.id, 'files')
              },
            },
            '×',
          )
        : null,
    )

    function startTabPointerDrag(event, tab, tabIdx, tabsList) {
      if (!tabActions || !event || event.button !== 0) return
      if (event.target && typeof event.target.closest === 'function' && event.target.closest('.fm-file-tab-close')) {
        return
      }
      if (tabDragCleanupRef.current) {
        tabDragCleanupRef.current()
        tabDragCleanupRef.current = null
      }
      const startX = event.clientX
      const startY = event.clientY
      const stripEl =
        event.currentTarget && event.currentTarget.closest ? event.currentTarget.closest('.fm-file-tabs') : null
      let dragging = false
      let ghostEl = null
      let currentMergeWinId = null
      let lastInsertIdx = tabIdx
      let closed = false

      function cleanupGhost() {
        if (ghostEl && ghostEl.parentNode) ghostEl.parentNode.removeChild(ghostEl)
        ghostEl = null
      }

      function removeListenersAndUi() {
        if (closed) return
        closed = true
        window.removeEventListener('pointermove', onMove, true)
        window.removeEventListener('pointerup', onEnd, true)
        window.removeEventListener('pointercancel', onCancel, true)
        window.removeEventListener('blur', onCancel)
        if (tabDragCleanupRef.current === onCancel) tabDragCleanupRef.current = null
        if (shield && typeof shield.hide === 'function') shield.hide()
        cleanupGhost()
        if (typeof tabActions.setMergeTarget === 'function') tabActions.setMergeTarget(null)
      }

      function findMergeWin(cx, cy) {
        if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return null
        const frames = Array.from(document.querySelectorAll('.fm-win'))
        const indexed = frames.map((node, idx) => ({ node, idx, z: Number(node.style && node.style.zIndex) || 0 }))
        indexed.sort((a, b) => b.z - a.z || b.idx - a.idx)
        for (const item of indexed) {
          const node = item.node
          const id = node.getAttribute('data-win-id')
          if (!id || id === win.id || node.classList.contains('is-minimized')) continue
          const rect = node.getBoundingClientRect()
          if (rect.width <= 0 || rect.height <= 0) continue
          if (isPointerInTabMergeZone(node, cx, cy)) {
            return id
          }
          if (cx >= rect.left && cx <= rect.right && cy >= rect.top && cy <= rect.bottom) {
            return null
          }
        }
        return null
      }

      function computeReorderIndex(cx) {
        if (!stripEl || typeof stripEl.querySelectorAll !== 'function') return tabIdx
        const pills = Array.from(stripEl.querySelectorAll('.fm-file-tab'))
        for (let i = 0; i < pills.length; i += 1) {
          const r = pills[i].getBoundingClientRect()
          if (cx < r.left + r.width / 2) return i
        }
        return Math.max(0, pills.length - 1)
      }

      const onMove = (moveEvt) => {
        const dist = Math.hypot(moveEvt.clientX - startX, moveEvt.clientY - startY)
        if (!dragging && dist < 5) return
        if (!dragging) {
          dragging = true
          if (shield && typeof shield.show === 'function') shield.show()
          if (typeof document !== 'undefined' && document.body) {
            ghostEl = document.createElement('div')
            ghostEl.className = 'fm-tab-ghost'
            ghostEl.textContent = tab.title || baseName(tab.path) || '标签页'
            document.body.appendChild(ghostEl)
          }
        }
        const cx = moveEvt.clientX
        const cy = moveEvt.clientY
        const mergeWin = findMergeWin(cx, cy)
        if (mergeWin !== currentMergeWinId) {
          currentMergeWinId = mergeWin
          if (typeof tabActions.setMergeTarget === 'function') tabActions.setMergeTarget(mergeWin)
        }
        const stripRect = stripEl ? stripEl.getBoundingClientRect() : null
        const outsideStrip =
          !mergeWin &&
          stripRect &&
          (cy < stripRect.top - 36 ||
            cy > stripRect.bottom + 36 ||
            cx < stripRect.left - 36 ||
            cx > stripRect.right + 36)
        if (ghostEl) {
          ghostEl.style.left = Math.round(cx + 12) + 'px'
          ghostEl.style.top = Math.round(cy + 10) + 'px'
          const label = tab.title || baseName(tab.path) || '标签页'
          ghostEl.textContent = mergeWin
            ? `合并「${label}」到窗口`
            : outsideStrip && tabsList.length >= 2
              ? `拆出「${label}」为新窗口`
              : label
        }
        if (!mergeWin && !outsideStrip) {
          lastInsertIdx = computeReorderIndex(cx)
        }
      }

      const onCancel = () => {
        dragging = false
        removeListenersAndUi()
      }

      const onEnd = (endEvt) => {
        const wasDragging = dragging
        removeListenersAndUi()
        if (!wasDragging) return

        const cx = endEvt ? endEvt.clientX : startX
        const cy = endEvt ? endEvt.clientY : startY
        const mergeWin = findMergeWin(cx, cy)
        if (mergeWin && typeof tabActions.moveTabBetweenWindows === 'function') {
          tabActions.moveTabBetweenWindows(win.id, tab.id, mergeWin)
          return
        }
        const stripRect = stripEl ? stripEl.getBoundingClientRect() : null
        const outsideStrip =
          stripRect &&
          (cy < stripRect.top - 36 ||
            cy > stripRect.bottom + 36 ||
            cx < stripRect.left - 36 ||
            cx > stripRect.right + 36)
        if (outsideStrip && tabsList.length >= 2 && typeof tabActions.tearOffTab === 'function') {
          tabActions.tearOffTab(win.id, tab.id, cx, cy)
          return
        }
        if (lastInsertIdx !== tabIdx && typeof tabActions.reorderTabs === 'function') {
          tabActions.reorderTabs(win.id, tab.id, lastInsertIdx)
        }
      }

      tabDragCleanupRef.current = onCancel
      window.addEventListener('pointermove', onMove, true)
      window.addEventListener('pointerup', onEnd, true)
      window.addEventListener('pointercancel', onCancel, true)
      window.addEventListener('blur', onCancel)
    }

    function renderFilePanel(order) {
      const showToasterRail = Boolean(!isTrash && toasterRail && info && info.toaster === true)
      const showSidebar = Boolean(sidebarExpanded && sidebarSections.length > 0)
      const tabsList =
        !isTrash && Array.isArray(win.tabs) && win.tabs.length > 0
          ? win.tabs
          : !isTrash
            ? [{ id: win.activeTabId || 'ftab-single', title: win.title || baseName(win.path), path: win.path }]
            : []
      const activeTabId = win.activeTabId || (tabsList[0] && tabsList[0].id) || ''
      const isMergeTarget = Boolean(!isTrash && fullState && fullState.tabMergeTargetWinId === win.id)
      const showTabStrip = !isTrash && (tabsList.length >= 2 || isMergeTarget)

      const clearTabHover = () => {
        if (tabHoverTimerRef.current) {
          clearTimeout(tabHoverTimerRef.current)
          tabHoverTimerRef.current = 0
        }
        tabHoverIdRef.current = ''
      }

      const fileTabsBar = !isTrash
        ? h(
            'div',
            {
              className:
                'fm-file-tabs' + (showTabStrip ? ' is-open' : ' is-hidden') + (isMergeTarget ? ' is-merge-reveal' : ''),
              'data-fm-file-tabs': '1',
              'data-fm-tab-count': String(tabsList.length),
              onContextMenu: suppressContextMenu,
              onDoubleClick: (event) => {
                if (event.target === event.currentTarget && tabActions && typeof tabActions.openTab === 'function') {
                  tabActions.openTab(win.id, win.path)
                }
              },
            },
            h(
              'div',
              {
                ref: tabsScrollRef,
                className: 'fm-file-tabs-scroll',
                'data-fm-file-tabs-scroll': '1',
                onWheel: (event) => {
                  const scroller = tabsScrollRef.current
                  if (!scroller || !event) return
                  const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY
                  if (!delta) return
                  if (scroller.scrollWidth > scroller.clientWidth + 1) {
                    if (typeof event.preventDefault === 'function') event.preventDefault()
                    if (typeof event.stopPropagation === 'function') event.stopPropagation()
                    scroller.scrollLeft += delta
                  }
                },
                onDoubleClick: (event) => {
                  if (event.target === event.currentTarget && tabActions && typeof tabActions.openTab === 'function') {
                    tabActions.openTab(win.id, win.path)
                  }
                },
              },
              tabsList.map((tab, idx) => {
                const isActiveTab = tab.id === activeTabId
                const tabTitle = tab.title || baseName(tab.path) || tab.path || '文件'
                return h(
                  'div',
                  {
                    key: tab.id,
                    role: 'tab',
                    'aria-selected': isActiveTab ? 'true' : 'false',
                    className: 'fm-file-tab' + (isActiveTab ? ' active' : ''),
                    'data-fm-file-tab': tab.id,
                    title: tab.path || tabTitle,
                    onContextMenu: (event) => openFileTabMenu(event, tab, tabsList),
                    onPointerDown: (event) => {
                      if (event.button === 1 && tabActions && typeof tabActions.closeTab === 'function') {
                        event.preventDefault()
                        event.stopPropagation()
                        tabActions.closeTab(win.id, tab.id)
                        return
                      }
                      startTabPointerDrag(event, tab, idx, tabsList)
                    },
                    onClick: (event) => {
                      event.stopPropagation()
                      if (!isActiveTab && tabActions && typeof tabActions.switchTab === 'function') {
                        tabActions.switchTab(win.id, tab.id)
                      }
                    },
                    onDragOver: (event) => {
                      const hasInternal = Boolean(drag && !drag.isEmpty())
                      const isExt = isExternalFileDrag(event, hasInternal)
                      if (!hasInternal && !isExt) return
                      if (!isExt && (!tab.path || drag.blocked(tab.path))) {
                        if (event.currentTarget) event.currentTarget.classList.remove('fm-drop')
                        return
                      }
                      event.preventDefault()
                      event.stopPropagation()
                      if (event.dataTransfer) event.dataTransfer.dropEffect = isExt || event.ctrlKey ? 'copy' : 'move'
                      if (event.currentTarget) event.currentTarget.classList.add('fm-drop')
                      // 500ms spring switch to inactive tab while dragging files over it.
                      if (!isActiveTab && tabHoverIdRef.current !== tab.id) {
                        clearTabHover()
                        tabHoverIdRef.current = tab.id
                        tabHoverTimerRef.current = setTimeout(() => {
                          if (tabHoverIdRef.current !== tab.id) return
                          clearTabHover()
                          if (tabActions && typeof tabActions.switchTab === 'function') {
                            tabActions.switchTab(win.id, tab.id)
                          }
                        }, 500)
                      }
                    },
                    onDragLeave: (event) => {
                      const related = event && event.relatedTarget
                      if (related && event.currentTarget && event.currentTarget.contains(related)) return
                      if (event.currentTarget) event.currentTarget.classList.remove('fm-drop')
                      if (tabHoverIdRef.current === tab.id) clearTabHover()
                    },
                    onDrop: (event) => {
                      clearTabHover()
                      if (event.currentTarget) event.currentTarget.classList.remove('fm-drop')
                      const hasInternal = Boolean(drag && !drag.isEmpty())
                      if (isExternalFileDrag(event, hasInternal) && onExternalDrop && tab.path) {
                        event.preventDefault()
                        event.stopPropagation()
                        onExternalDrop(tab.path, event)
                        return
                      }
                      if (!hasInternal || !tab.path || drag.blocked(tab.path)) return
                      event.preventDefault()
                      event.stopPropagation()
                      drag.dropInto(tab.path, event)
                    },
                  },
                  h('span', { className: 'fm-file-tab-title' }, tabTitle),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'fm-file-tab-close',
                      title: '关闭标签页 (Ctrl+W)',
                      'aria-label': '关闭标签页 ' + tabTitle,
                      onClick: (event) => {
                        event.stopPropagation()
                        if (tabActions && typeof tabActions.closeTab === 'function') {
                          tabActions.closeTab(win.id, tab.id)
                        }
                      },
                    },
                    '×',
                  ),
                )
              }),
              isMergeTarget ? h('span', { className: 'fm-file-tab-merge-hint' }, '+ 释放以合并标签页') : null,
            ),
            tabActions
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: 'fm-file-tab-add',
                    'data-fm-file-tab-add': '1',
                    title: '新建标签页 (Ctrl+T)',
                    'aria-label': '新建标签页',
                    onClick: (event) => {
                      event.stopPropagation()
                      tabActions.openTab(win.id, win.path)
                    },
                  },
                  '+',
                )
              : null,
          )
        : null

      const columnChain =
        !isTrash && effectiveViewMode === 'column' && columnView
          ? buildColumnChain(
              win.path,
              Array.isArray(win.columnTrail) ? win.columnTrail : [],
              Object.assign({}, dirEntriesCache, { [win.path]: visibleRaw }),
              (list) =>
                fileList.sortEntries(
                  filterWindowEntries(list, { showHidden, query: '', typeFilter: searchType }),
                  sortKey,
                  sortDir,
                  dirsFirst,
                ),
            )
          : []
      const breadcrumbs = !isTrash && !prismOpen ? splitPathBreadcrumbs(win.path) : []
      const crumbPlan = compressBreadcrumbSegments(breadcrumbs, {
        maxVisible: filesPanelWidth > 0 && filesPanelWidth < 520 ? 3 : 4,
        charBudget: Math.max(24, Math.floor((filesPanelWidth || 480) / 11)),
      })
      let selectedBytes = 0
      if (hasFileSelection) {
        const bytesPool = flatOrderedEntries.slice()
        for (const colObj of columnChain) {
          if (colObj && Array.isArray(colObj.entries)) bytesPool.push(...colObj.entries)
        }
        const seenSizePaths = []
        for (const item of bytesPool) {
          if (!item || item.dir || !item.path) continue
          if (!selectedPaths.some((sp) => samePath(sp, item.path))) continue
          if (seenSizePaths.some((sp) => samePath(sp, item.path))) continue
          seenSizePaths.push(item.path)
          selectedBytes += Number(item.size) || 0
        }
      }
      const activeColObj =
        effectiveViewMode === 'column' && columnChain.length > 0
          ? columnChain[Math.min(Math.max(0, Number(activeColIdx) || 0), columnChain.length - 1)]
          : null
      const statusTotalCount = activeColObj
        ? activeColObj.entries.length
        : listTreeRows
          ? listTreeRows.length
          : ordered.length
      const diskInfo = fullState && fullState.diskSpaceByWin ? fullState.diskSpaceByWin[win.id] : null
      const crumbCompact = Boolean((filesPanelWidth > 0 && filesPanelWidth < 480) || crumbPlan.isCompressed)
      const statusMeta = formatBreadcrumbStatusMeta({
        totalCount: statusTotalCount,
        selectedCount,
        selectedBytes,
        freeBytes: diskInfo ? diskInfo.freeBytes : null,
        compact: crumbCompact,
      })

      const renderCrumbButton = (seg, isLast, keyPrefix) =>
        h(
          'button',
          Object.assign(
            {
              key: keyPrefix + '-' + seg.path,
              type: 'button',
              className: 'fm-crumb' + (isLast ? ' is-last' : ''),
              title: seg.path,
              onClick: (event) => {
                event.stopPropagation()
                if (!samePath(seg.path, win.path)) navigateWindow(win.id, seg.path)
              },
              onContextMenu: (event) => openBreadcrumbSegMenu(event, seg),
            },
            handleSidebarDropProps(seg.path, seg.label),
          ),
          seg.label,
        )

      const breadcrumbBar =
        !isTrash && !prismOpen
          ? h(
              'div',
              {
                className: 'fm-breadcrumb-bar',
                'data-fm-breadcrumb-bar': '1',
                onContextMenu: openBreadcrumbBlankMenu,
              },
              win.editingPath
                ? h('input', {
                    ref: pathInputRef,
                    type: 'text',
                    className: 'fm-path-edit',
                    'data-fm-path-edit': '1',
                    value: pathDraft,
                    onClick: (event) => event.stopPropagation(),
                    onChange: (event) => {
                      const nextVal = event.target.value
                      if (pathDrafts) pathDrafts.set(win.id, nextVal)
                      setPathDraft(nextVal)
                    },
                    onBlur: () => {
                      if (pathDrafts) pathDrafts.delete(win.id)
                      patchWindow(win.id, { editingPath: false })
                    },
                    onKeyDown: (event) => {
                      event.stopPropagation()
                      if (event.key === 'Enter') {
                        const target = String(pathDraft || '').trim()
                        if (pathDrafts) pathDrafts.delete(win.id)
                        patchWindow(win.id, { editingPath: false })
                        if (target && !samePath(target, win.path)) navigateWindow(win.id, target)
                      } else if (event.key === 'Escape') {
                        if (pathDrafts) pathDrafts.delete(win.id)
                        patchWindow(win.id, { editingPath: false })
                      }
                    },
                  })
                : h(
                    'div',
                    {
                      className: 'fm-crumbs',
                      title: '点击空白处或按 Ctrl+Shift+G 输入路径',
                      onClick: (event) => {
                        if (event && event.target === event.currentTarget) {
                          patchWindow(win.id, { editingPath: true })
                        }
                      },
                    },
                    crumbPlan.head.map((seg, idx) => [
                      idx > 0 ? h('span', { key: 'hsep-' + idx, className: 'fm-crumb-sep' }, '›') : null,
                      renderCrumbButton(
                        seg,
                        !crumbPlan.isCompressed && idx === crumbPlan.head.length - 1,
                        'hseg-' + idx,
                      ),
                    ]),
                    crumbPlan.isCompressed
                      ? [
                          h('span', { key: 'csep-more', className: 'fm-crumb-sep' }, '›'),
                          h(
                            'button',
                            {
                              key: 'crumb-more',
                              type: 'button',
                              className: 'fm-crumb fm-crumb-more',
                              'data-fm-crumb-more': '1',
                              title: '展开隐藏的路径层级',
                              onClick: (event) => {
                                event.stopPropagation()
                                openHeadMenu(
                                  event,
                                  crumbPlan.collapsed.map((seg, idx) => ({
                                    id: 'crumb.collapsed.' + idx,
                                    label: seg.label,
                                    attrs: { title: seg.path },
                                    onClick: () => navigateWindow(win.id, seg.path),
                                  })),
                                )
                              },
                            },
                            '…',
                          ),
                        ]
                      : null,
                    crumbPlan.tail.map((seg, idx) => [
                      h('span', { key: 'tsep-' + idx, className: 'fm-crumb-sep' }, '›'),
                      renderCrumbButton(seg, idx === crumbPlan.tail.length - 1, 'tseg-' + idx),
                    ]),
                  ),
              h(
                'div',
                { className: 'fm-crumb-meta' },
                h(
                  'span',
                  {
                    className: 'fm-crumb-count' + (hasFileSelection ? ' is-has-selection' : ''),
                    'data-fm-file-selected-count': '1',
                    'data-fm-status-compact': statusMeta.compact ? '1' : '0',
                    title: statusMeta.tooltip,
                  },
                  statusMeta.text,
                ),
                win.watchPing
                  ? h('span', {
                      className: 'fm-watch-dot is-ping',
                      title: '目录已自动刷新',
                    })
                  : null,
              ),
            )
          : null

      const searchStrip = searchActive
        ? h(
            'div',
            {
              className: 'fm-search-strip',
              'data-fm-search-strip': '1',
              onContextMenu: (event) => {
                if (event) {
                  if (typeof event.preventDefault === 'function') event.preventDefault()
                  if (typeof event.stopPropagation === 'function') event.stopPropagation()
                }
                patch({ menu: null })
              },
            },
            h(
              'button',
              {
                type: 'button',
                className: 'fm-mini-pill' + (!searchRecursive ? ' active' : ''),
                onClick: () => {
                  if (onCancelSearch) onCancelSearch(win.id)
                  patchWindow(win.id, { searchRecursive: false, searchResults: null, searchLoading: false })
                },
              },
              '当前目录',
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'fm-mini-pill' + (searchRecursive ? ' active' : ''),
                onClick: () => {
                  patchWindow(win.id, { searchRecursive: true })
                  if (onSearchRecursive && searchQuery.trim()) onSearchRecursive(win.id, searchQuery)
                },
              },
              '含子目录',
            ),
            h('span', { className: 'fm-head-sep', 'aria-hidden': true }),
            [
              { id: 'all', label: '全部' },
              { id: 'doc', label: '文档' },
              { id: 'code', label: '代码' },
              { id: 'img', label: '图片' },
            ].map((chip) =>
              h(
                'button',
                {
                  key: chip.id,
                  type: 'button',
                  className: 'fm-mini-pill' + (searchType === chip.id ? ' active' : ''),
                  onClick: () => patchWindow(win.id, { searchType: chip.id }),
                },
                chip.label,
              ),
            ),
            h('span', { className: 'fm-spacer' }),
            h('span', null, win.searchLoading ? '搜索中…' : ordered.length + ' 项匹配'),
          )
        : null

      const springOpen = isTrash
        ? undefined
        : (surfaceId, targetEntry, opts) => {
            const targetPath = typeof targetEntry === 'string' ? targetEntry : targetEntry && targetEntry.path
            if (!targetPath) return
            if (onSpringOpenFolder) onSpringOpenFolder(win.id, targetEntry, opts)
            else navigateWindow(win.id, targetPath)
          }
      const gridVisibleEntries = virtSlice.virtualized
        ? ordered.slice(virtSlice.startIndex, virtSlice.endIndex)
        : ordered
      const renderGridEntry = (entry) =>
        h(entryItem.EntryItem, {
          key: entry.path,
          entry,
          surfaceId: win.id,
          selected: selectedPath(entry.path),
          renaming: renamingFor(entry.path),
          onSelect: selectEntry,
          onOpen: openEntry,
          onMenu: menuEntry,
          onSpringOpenFolder: springOpen,
          onExternalDrop,
        })

      const gridZoomStyle =
        !isTrash && effectiveViewMode === 'grid'
          ? {
              '--fm-cell-w': winZoom.cellW + 'px',
              '--fm-cell-h': winZoom.cellH + 'px',
              '--fm-ico-box': winZoom.ico + 'px',
            }
          : undefined

      const fileBodyNode = prismOpen
        ? h(prismCanvas.PrismCanvas, { key: 'prism-canvas', win })
        : !isTrash && effectiveViewMode === 'column' && columnView
          ? h(columnView.ColumnView, {
              key: 'column-view',
              columns: columnChain,
              columnWidths: win.columnWidths || {},
              activeColIdx,
              surfaceId: win.id,
              isSelected: selectedPath,
              renamingFor,
              onRenameChange: (targetPath, value) => patch({ renaming: { path: targetPath, value } }),
              onCommitRename: () => mutations.commitRename().catch(() => {}),
              onCancelRename: () => mutations.cancelRename(),
              isReducedMotion,
              onSelectEntry: (event, entry, colIdx, colEntries) => {
                setActiveColIdx(colIdx)
                if (columnActions && typeof columnActions.selectEntry === 'function') {
                  columnActions.selectEntry(win.id, entry, colIdx, {
                    ctrlKey: Boolean(event && event.ctrlKey),
                    metaKey: Boolean(event && event.metaKey),
                    shiftKey: Boolean(event && event.shiftKey),
                    colEntries,
                  })
                } else {
                  selectEntry(event, entry)
                }
              },
              onActivateColumn: (colIdx) => {
                setActiveColIdx(colIdx)
                if (getState().focusId !== win.id) {
                  if (typeof selection.focusSurface === 'function') selection.focusSurface(win.id)
                  else patch({ focusId: win.id })
                }
              },
              onOpenEntry: (entry, colIdx) => {
                if (columnActions && typeof columnActions.openEntry === 'function') {
                  columnActions.openEntry(win.id, entry, colIdx)
                } else {
                  openEntry(entry)
                }
              },
              onMenuEntry: (event, entry) => menuEntry(event, entry),
              onColumnBlankClick: (colIdx) => {
                setActiveColIdx(colIdx)
                selection.clearSelection(win.id)
              },
              onColumnBlankMenu: (event, dirPath) => {
                if (contextMenu && typeof contextMenu.openAt === 'function') {
                  event.preventDefault()
                  event.stopPropagation()
                  contextMenu.openAt(event, {
                    target: { kind: 'blank', directory: dirPath },
                    surface: { kind: 'files-panel', windowId: win.id, window: win, viewMode },
                  })
                }
              },
              onResizeColumn: (colIdx, width) => {
                const nextWidths = Object.assign({}, win.columnWidths || {}, { [String(colIdx)]: width })
                patchWindow(win.id, { columnWidths: nextWidths })
              },
              onSpringExpandColumn: (entry, colIdx) => {
                if (columnActions && typeof columnActions.selectEntry === 'function') {
                  columnActions.selectEntry(win.id, entry, colIdx, { spring: true })
                }
              },
              onExternalDrop,
            })
          : h(
              'div',
              {
                key: 'file-body',
                className:
                  'fm-win-body' +
                  (effectiveViewMode === 'list' && !isTrash ? ' fm-win-body-list' : '') +
                  (!isTrash && effectiveViewMode !== 'list' && virtSlice.virtualized ? ' is-virtualized' : ''),
                style: gridZoomStyle,
                onWheel:
                  !isTrash && effectiveViewMode === 'grid' && gridZoomActions
                    ? (event) => {
                        if (!event.ctrlKey && !event.metaKey) return
                        event.preventDefault()
                        event.stopPropagation()
                        const delta = event.deltaY < 0 ? 1 : -1
                        const nextLvl = gridZoomActions.stepZoom('window', delta)
                        if (nextLvl) flashZoomHud(`${nextLvl.label} (${nextLvl.ico}px)`)
                      }
                    : undefined,
                onClick: () => {
                  // A finished marquee drag also produces a click; do not let it
                  // wipe the selection it just made.
                  if (marquee.consumeSuppressedClick()) return
                  if (narrowOverlay) {
                    if (win.sidebarExpanded) patchWindow(win.id, { sidebarExpanded: false })
                    if (onAutoCollapseToaster) onAutoCollapseToaster(win)
                  }
                  // Clicking blank space also ends an in-progress rename.
                  if (getState().renaming) mutations.commitRename().catch(() => {})
                  selection.clearSelection(win.id)
                },
                onContextMenu: onBodyMenu,
                onPointerDown: (event) => {
                  if (event.button !== 0) return
                  const target = event.target
                  const isBlankHit =
                    target === event.currentTarget ||
                    (target &&
                      target.classList &&
                      (target.classList.contains('fm-virt-spacer') ||
                        target.classList.contains('fm-virt-layer') ||
                        target.classList.contains('fm-body-clip') ||
                        target.classList.contains('fm-body-elastic')))
                  if (!isBlankHit) return
                  startMarquee(event)
                },
                ref: (node) => {
                  fileBodyRef.current = node || null
                  if (node) bodyNodes.set(win.id, node)
                  else bodyNodes.delete(win.id)
                },
                onScroll: (event) => {
                  const top = event.currentTarget.scrollTop
                  const left = event.currentTarget.scrollLeft
                  scrollMemory.set(winScrollKey(effectiveViewMode), { top, left })
                  if (virtSlice.virtualized) {
                    if (typeof requestAnimationFrame === 'function') {
                      if (virtRafRef.current) cancelAnimationFrame(virtRafRef.current)
                      virtRafRef.current = requestAnimationFrame(() => {
                        virtRafRef.current = 0
                        setVirtScrollTop(top)
                      })
                    } else {
                      setVirtScrollTop(top)
                    }
                  }
                },
                onDragEnter: (event) => {
                  const hasInternal = Boolean(drag && !drag.isEmpty())
                  const isExt = isExternalFileDrag(event, hasInternal)
                  if (!isExt && (!hasInternal || drag.blocked(win.path))) {
                    drag.clearTarget()
                    return
                  }
                  event.preventDefault()
                  if (isExt) {
                    if (event.currentTarget) event.currentTarget.classList.add('fm-drop-target')
                  } else {
                    drag.setTarget(event.currentTarget, win.title || win.path, 'fm-drop-target')
                  }
                },
                onDragOver: (event) => {
                  const hasInternal = Boolean(drag && !drag.isEmpty())
                  const isExt = isExternalFileDrag(event, hasInternal)
                  if (!isExt && (!hasInternal || drag.blocked(win.path))) {
                    drag.clearTarget()
                    return
                  }
                  event.preventDefault()
                  event.dataTransfer.dropEffect = isExt || event.ctrlKey ? 'copy' : 'move'
                  if (isExt) {
                    if (event.currentTarget) event.currentTarget.classList.add('fm-drop-target')
                  } else {
                    drag.setTarget(event.currentTarget, win.title || win.path, 'fm-drop-target')
                  }
                },
                onDragLeave: (event) => {
                  const related = event.relatedTarget
                  if (related && event.currentTarget && event.currentTarget.contains(related)) return
                  if (event.currentTarget) event.currentTarget.classList.remove('fm-drop-target')
                  drag.clearTarget()
                },
                onDrop: (event) => {
                  if (event.currentTarget) event.currentTarget.classList.remove('fm-drop-target')
                  drag.hideTip()
                  const hasInternal = Boolean(drag && !drag.isEmpty())
                  if (isExternalFileDrag(event, hasInternal) && onExternalDrop && !isTrash) {
                    event.preventDefault()
                    event.stopPropagation()
                    onExternalDrop(win.path, event)
                    return
                  }
                  if (!hasInternal || drag.blocked(win.path)) return
                  event.preventDefault()
                  event.stopPropagation()
                  drag.dropInto(win.path, event)
                },
              },
              h(
                'div',
                {
                  className: 'fm-body-clip' + (effectiveViewMode === 'list' && !isTrash ? ' is-list' : ''),
                },
                h(
                  'div',
                  {
                    ref: fileBodyInnerRef,
                    className:
                      'fm-body-elastic' +
                      (effectiveViewMode === 'list' && !isTrash ? ' is-list' : ' is-grid') +
                      (virtSlice.virtualized ? ' is-virtualized' : ''),
                  },
                  win.error ? h('div', { className: 'fm-note' }, win.error) : null,
                  win.entries === null ? h('div', { className: 'fm-note' }, t('loading')) : null,
                  win.entries !== null && ordered.length === 0
                    ? h('div', { className: 'fm-note' }, searchActive ? '没有匹配的文件' : t('empty'))
                    : null,
                  !isTrash && effectiveViewMode === 'list'
                    ? h(fileList.ListView, {
                        win,
                        surfaceId: win.id,
                        entries: ordered,
                        treeRows: listTreeRows,
                        onToggleExpand:
                          listTreeActions && typeof listTreeActions.toggleExpand === 'function'
                            ? (dirPath) => listTreeActions.toggleExpand(win.id, dirPath)
                            : undefined,
                        onExternalDrop,
                        virtualSlice: virtSlice,
                        sortKey,
                        sortDir,
                        labelOf: t,
                        onSort: (key) => setSort(key, !dirsFirstPinned),
                        isSelected: selectedPath,
                        renamingFor,
                        onSelect: selectEntry,
                        onOpen: openEntry,
                        onMenu: menuEntry,
                        onMarquee: startMarquee,
                        onSpringOpenFolder: springOpen,
                        columnWidths: normalizeListWidths(win.listWidths),
                        onColumnResize: (key, width) =>
                          patchWindow(win.id, {
                            listWidths: resizeListWidth(win.listWidths, key, width),
                          }),
                      })
                    : virtSlice.virtualized
                      ? h(
                          'div',
                          {
                            key: 'virt-grid-spacer',
                            className: 'fm-virt-spacer',
                            style: { height: virtSlice.totalHeight + 16 + 'px' },
                          },
                          h(
                            'div',
                            {
                              key: 'virt-grid-layer',
                              className: 'fm-virt-layer fm-virt-grid-layer',
                              style: {
                                transform: 'translate3d(0,' + (virtSlice.offsetY + 8) + 'px,0)',
                                gridTemplateColumns:
                                  'repeat(' + Math.max(1, virtSlice.cols || gridCols) + ', minmax(0, 1fr))',
                              },
                            },
                            gridVisibleEntries.map(renderGridEntry),
                          ),
                        )
                      : gridVisibleEntries.map(renderGridEntry),
                ),
              ),
            )
      const toasterState = getState().toaster
      const toasterSide =
        toasterState &&
        toasterState.placements &&
        toasterState.placements.railPrefs &&
        toasterState.placements.railPrefs.side === 'left'
          ? 'left'
          : 'right'
      const sidebarMounted = Boolean(
        sidebarPres.mounted && !isTrash && (!prismOpen || sidebarPres.closing) && sidebarSections.length > 0,
      )
      const sidebarNode = sidebarMounted
        ? h(
            'aside',
            {
              key: 'finder-sidebar',
              className:
                'fm-sidebar' +
                (narrowOverlay ? ' is-overlay' : '') +
                (sidebarPres.closing ? ' is-closing' : sidebarInitialOpenRef.current ? ' is-initial-open' : ''),
              'data-fm-sidebar': '1',
              'data-fm-sidebar-overlay': narrowOverlay ? '1' : undefined,
              onContextMenu: openSidebarBlankMenu,
            },
            narrowOverlay ? h('span', { className: 'fm-overlay-pill-tag' }, '窄窗浮层') : null,
            renderLocationSections(false),
          )
        : null
      const typeaheadHud =
        isFocusedSurface && fullState && fullState.typeahead && !isTrash && !prismOpen
          ? h('div', { key: 'typeahead-hud', className: 'fm-typeahead-hud' }, '定位：' + fullState.typeahead)
          : null
      const onBeforeExpandToasterRail = () => {
        if (narrowOverlay && filesPanelWidth < 320 && win.sidebarExpanded) {
          patchWindow(win.id, { sidebarExpanded: false })
        }
      }
      const zoomHudNode =
        zoomHudText && !isTrash && !prismOpen
          ? h('div', { key: 'zoom-hud', className: 'fm-zoom-hud', role: 'status' }, zoomHudText)
          : null
      const needsStage = sidebarMounted || showToasterRail || Boolean(typeaheadHud) || Boolean(zoomHudNode)
      return h(
        'div',
        {
          key: 'files',
          className: 'fm-file-panel',
          'data-fm-file-panel-win-id': win.id,
          style: {
            order,
            flex: '1 1 auto',
            minWidth: (layout && layout.squeezed ? 120 : UNIT_MIN_WIDTH.files) + 'px',
          },
        },
        fileTabsBar,
        fileToolbar,
        breadcrumbBar,
        searchStrip,
        needsStage
          ? h(
              'div',
              { className: 'fm-file-stage' + (showToasterRail && toasterSide === 'left' ? ' is-rail-left' : '') },
              sidebarNode,
              showToasterRail && toasterSide === 'left'
                ? h(toasterRail.ToasterRail, {
                    key: 'toaster-rail',
                    win,
                    narrowOverlay,
                    narrowCollapsed: Boolean(narrowOverlay && win.toasterRailNarrowCollapsed),
                    onNarrowCollapsedChange: (next) =>
                      patchWindow(win.id, { toasterRailNarrowCollapsed: Boolean(next) }),
                    onBeforeExpand: onBeforeExpandToasterRail,
                  })
                : null,
              fileBodyNode,
              showToasterRail && toasterSide !== 'left'
                ? h(toasterRail.ToasterRail, {
                    key: 'toaster-rail',
                    win,
                    narrowOverlay,
                    narrowCollapsed: Boolean(narrowOverlay && win.toasterRailNarrowCollapsed),
                    onNarrowCollapsedChange: (next) =>
                      patchWindow(win.id, { toasterRailNarrowCollapsed: Boolean(next) }),
                    onBeforeExpand: onBeforeExpandToasterRail,
                  })
                : null,
              typeaheadHud,
              zoomHudNode,
            )
          : fileBodyNode,
        locPopPres.mounted && sidebarSections.length > 0
          ? h(
              'div',
              {
                key: 'loc-pop',
                ref: locPopRef,
                className: 'fm-loc-pop' + (locPopPres.closing ? ' is-closing' : ''),
                role: 'menu',
                'data-fm-loc-pop': '1',
                style: { left: locPopPos.left + 'px', top: locPopPos.top + 'px' },
                onPointerDown: (event) => event.stopPropagation(),
                onClick: (event) => event.stopPropagation(),
                onContextMenu: (event) => {
                  if (event) {
                    if (typeof event.preventDefault === 'function') event.preventDefault()
                    if (typeof event.stopPropagation === 'function') event.stopPropagation()
                  }
                },
              },
              renderLocationSections(true),
            )
          : null,
        viewZoomPopPres.mounted
          ? h(
              'div',
              {
                key: 'view-zoom-pop',
                ref: viewZoomPopRef,
                className: 'fm-view-zoom-pop' + (viewZoomPopPres.closing ? ' is-closing' : ''),
                role: 'dialog',
                'aria-label': '视图与图标大小',
                'data-fm-view-zoom-pop': '1',
                style: { left: viewZoomPopPos.left + 'px', top: viewZoomPopPos.top + 'px' },
                onPointerDown: (event) => event.stopPropagation(),
                onClick: (event) => event.stopPropagation(),
                onContextMenu: (event) => {
                  if (event) {
                    if (typeof event.preventDefault === 'function') event.preventDefault()
                    if (typeof event.stopPropagation === 'function') event.stopPropagation()
                  }
                },
              },
              h(
                'div',
                { className: 'fm-view-zoom-pop-row' },
                h(
                  'div',
                  { className: 'fm-view-seg fm-view-zoom-seg', role: 'group', 'aria-label': '视图切换' },
                  viewModeChoices.map((item) =>
                    h(
                      'button',
                      {
                        key: item.id,
                        type: 'button',
                        className: 'fm-icon-btn fm-view-seg-btn' + (viewMode === item.id ? ' active' : ''),
                        'data-fm-icon': item.icon,
                        'data-fm-view-mode': item.id,
                        'aria-pressed': viewMode === item.id ? 'true' : 'false',
                        title: item.title,
                        onClick: (event) => {
                          event.stopPropagation()
                          patchWindow(win.id, { viewMode: item.id })
                        },
                      },
                      item.glyph,
                    ),
                  ),
                ),
              ),
              gridZoomActions ? h('div', { className: 'fm-view-zoom-pop-sep', 'aria-hidden': true }) : null,
              gridZoomActions
                ? h(
                    'div',
                    {
                      className: 'fm-view-zoom-pills' + (viewMode !== 'grid' ? ' is-disabled' : ''),
                      role: 'group',
                      'aria-label': '图标大小',
                      'data-fm-view-zoom-pills': '1',
                    },
                    GRID_ZOOM_LEVELS.map((lvl) =>
                      h(
                        'button',
                        {
                          key: lvl.idx,
                          type: 'button',
                          className: 'fm-view-zoom-pill' + (winZoomIdx === lvl.idx ? ' active' : ''),
                          'data-fm-zoom-level': String(lvl.idx),
                          disabled: viewMode !== 'grid',
                          'aria-pressed': viewMode === 'grid' && winZoomIdx === lvl.idx ? 'true' : 'false',
                          title: viewMode === 'grid' ? `${lvl.label} (${lvl.ico}px)` : '仅图标视图可调整图标大小',
                          onClick: (event) => {
                            event.stopPropagation()
                            if (viewMode !== 'grid') return
                            gridZoomActions.setZoomIdx('window', lvl.idx)
                            flashZoomHud(`${lvl.label} (${lvl.ico}px)`)
                          },
                        },
                        lvl.label,
                      ),
                    ),
                  )
                : null,
            )
          : null,
      )
    }

    const splitNodes = visibleOrder.slice(0, -1).map((left, index) => {
      const right = visibleOrder[index + 1]
      return h('div', {
        key: 'split-' + left + '-' + right,
        className: 'fm-split',
        'data-fm-split': left + '-' + right,
        style: { order: (panelOrderValue(left) + panelOrderValue(right)) / 2 },
        onContextMenu: suppressContextMenu,
        onPointerDown: (event) => startSplit.startPanelSplit(event, win.id, left, right),
      })
    })

    const frameStyle = win.maximized
      ? { left: '8px', top: '8px', right: '8px', bottom: '8px', width: 'auto', height: 'auto' }
      : {
          left: Math.round(Number(win.x) || 0) + 'px',
          top: Math.round(Number(win.y) || 0) + 'px',
          width: Math.round(Number(win.w) || 680) + 'px',
          height: Math.round(Number(win.h) || 460) + 'px',
        }
    if (Number.isFinite(Number(props.zIndex)) && Number(props.zIndex) > 0) {
      frameStyle.zIndex = Number(props.zIndex)
    }
    const tileBadgeText = win.tile && !win.maximized ? tileZoneShortLabel(win.tile) : ''

    return h(
      'div',
      {
        className:
          'fm-win' +
          (isFocusedSurface ? ' is-focused-surface' : hasAnyFocus ? ' is-inactive-surface' : '') +
          (win.minimized === true ? ' is-minimized' : '') +
          (openingAnim && win.minimized !== true ? ' anim-open is-flight-animating' : ''),
        onAnimationEnd: openingAnim
          ? (event) => {
              if (event && event.target === event.currentTarget) setOpeningAnim(false)
            }
          : undefined,
        'data-win-id': win.id,
        'data-win-kind': win.kind || 'folder',
        'data-win-tile': win.tile || undefined,
        // A maximized window is pinned to all four edges: the browser keeps it
        // fitted when the canvas shrinks (sidebar opened), with no JS measuring.
        style: frameStyle,
        onPointerDown: () => {
          bringToFront(win.id)
          // A click is proof the pointer is over this window. Without this a newly
          // opened window that appears under the cursor can keep the previous
          // window's hoverId, and a paste (pointer-first target) lands there.
          if (getState().hoverId !== win.id) patch({ hoverId: win.id })
        },
        onPointerEnter: () => {
          if (getState().hoverId !== win.id) patch({ hoverId: win.id })
        },
        onPointerLeave: () => {
          if (getState().hoverId === win.id) patch({ hoverId: null })
        },
      },
      (() => {
        const aiViewForHead =
          win && win.attachingSession && (!aiView || !aiView.sessionId)
            ? Object.assign({}, aiView || {}, { attachingSession: true })
            : aiView
        const effectiveHeadModel = showAiSessionChrome ? aiOptions.effectiveModelValue(aiViewForHead) : ''
        const modelLabel = showAiSessionChrome
          ? effectiveHeadModel || !(aiOptions.isHydratingModel && aiOptions.isHydratingModel(aiViewForHead))
            ? aiOptions.modelLabelOf(effectiveHeadModel)
            : ''
          : ''
        const effortLabel = showAiSessionChrome ? aiOptions.effortLabelOf(aiViewForHead) : ''
        const permLabel = showAiSessionChrome ? aiOptions.permissionLabelOf(aiViewForHead) : ''
        const hasVisibleHeadAi = Boolean(modelLabel || effortLabel || permLabel)
        const compactHeadAi = shouldCollapseTitlebarAi({
          headWidth: effectiveHeadWidth,
          hasAi: showAiSessionChrome && hasVisibleHeadAi,
          hasEffort: Boolean(effortLabel),
          modelLabel,
          effortLabel,
          permLabel,
          title: win.title || win.path || '',
          panelToggleCount: isTrash ? 0 : panelOrder.length,
          hasTileTag: Boolean(tileBadgeText),
        })
        const compactAiTooltip = [modelLabel, effortLabel, permLabel].filter(Boolean).join(' · ')
        return h(
          'div',
          {
            ref: winHeadRef,
            className: 'fm-win-head',
            'data-fm-head-compact': compactHeadAi ? '1' : undefined,
            // The drag installs its own window-level listeners, so no per-element
            // pointermove/up handlers are needed here.
            onPointerDown: (event) => windowDrag.onHeadDown(event, win),
            onDoubleClick: (event) => {
              if (event.target && typeof event.target.closest === 'function' && event.target.closest('button')) return
              toggleMaximize(win.id)
            },
            onContextMenu: suppressContextMenu,
          },
          h(
            'div',
            { className: 'fm-head-left' },
            h(
              'div',
              { className: 'fm-traffic-lights', role: 'group', 'aria-label': '窗口控制' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'fm-tl-btn is-close',
                  'data-fm-win-close': '1',
                  title: t('close'),
                  'aria-label': t('close'),
                  onClick: (event) => {
                    if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
                    closeWindow(win.id)
                  },
                },
                trafficCloseSvg(h),
              ),
              minimizeWindow
                ? h(
                    'button',
                    {
                      type: 'button',
                      className: 'fm-tl-btn is-min',
                      'data-fm-win-minimize': '1',
                      title: '最小化至顶栏左上角',
                      'aria-label': '最小化至顶栏左上角',
                      onClick: (event) => {
                        if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
                        minimizeWindow(win.id)
                      },
                    },
                    trafficMinimizeSvg(h),
                  )
                : null,
              h(
                'button',
                {
                  type: 'button',
                  className: 'fm-tl-btn is-max',
                  'data-fm-win-maximize': '1',
                  title: win.maximized ? '还原' : '最大化',
                  'aria-label': win.maximized ? '还原' : '最大化',
                  onClick: (event) => {
                    if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
                    toggleMaximize(win.id)
                  },
                },
                trafficMaximizeSvg(h, Boolean(win.maximized)),
              ),
            ),
            !showAiSessionChrome || !hasVisibleHeadAi
              ? null
              : h('span', { className: 'fm-head-sep', 'aria-hidden': true }),
            !showAiSessionChrome || !hasVisibleHeadAi
              ? null
              : compactHeadAi
                ? h(
                    'button',
                    {
                      type: 'button',
                      className: 'fm-head-btn fm-head-model-compact',
                      'data-fm-head-model-compact': '1',
                      title: compactAiTooltip || '模型、思考强度与权限',
                      'aria-label': compactAiTooltip || '模型、思考强度与权限',
                      onClick: (event) =>
                        openHeadMenu(
                          event,
                          buildCompactAiMenuItems({
                            effortLabel,
                            permLabel,
                            effortItems: effortLabel ? aiOptions.effortMenuItems(win.id) : [],
                            permissionItems: aiOptions.permissionMenuItems(win.id),
                            modelItems: aiOptions.modelMenuItems(win.id),
                          }),
                        ),
                    },
                    aiModelCompactSvg(h, { size: 13 }),
                  )
                : [
                    modelLabel
                      ? h(
                          'button',
                          {
                            key: 'head-model',
                            type: 'button',
                            className: 'fm-head-btn',
                            title: '模型',
                            onClick: (event) => openHeadMenu(event, aiOptions.modelMenuItems(win.id)),
                          },
                          modelLabel,
                        )
                      : null,
                    effortLabel
                      ? h(
                          'button',
                          {
                            key: 'head-effort',
                            type: 'button',
                            className: 'fm-head-btn',
                            title: '推理等级',
                            onClick: (event) => openHeadMenu(event, aiOptions.effortMenuItems(win.id)),
                          },
                          effortLabel,
                        )
                      : null,
                    permLabel
                      ? h(
                          'button',
                          {
                            key: 'head-perm',
                            type: 'button',
                            className: 'fm-head-btn',
                            title: '权限（沙箱范围）',
                            onClick: (event) => openHeadMenu(event, aiOptions.permissionMenuItems(win.id)),
                          },
                          permLabel,
                        )
                      : null,
                  ],
          ),
          h('span', { className: 'fm-win-title', title: win.title || win.path }, win.title || win.path),
          h(
            'div',
            { className: 'fm-head-right' },
            isTrash
              ? null
              : h(
                  'div',
                  { className: 'fm-panel-toggles' },
                  panelOrder.map((id) => {
                    const def = PANEL_DEFS.find((entry) => entry.id === id)
                    return def ? panelButton(def) : null
                  }),
                ),
            tileBadgeText ? h('span', { className: 'fm-win-tile-tag' }, tileBadgeText) : null,
          ),
        )
      })(),
      isTrash
        ? h(trashBody.TrashBody, { win })
        : h(
            'div',
            {
              className:
                'fm-win-main' +
                (noFiles ? ' fm-files-hidden' : '') +
                (aiVisible ? '' : ' fm-no-ai') +
                (soloPane ? ' fm-solo' : ''),
            },
            visibleOrder.map((id) => renderPanel(id, panelOrderValue(id))),
            splitNodes,
          ),
      showAiSessionChrome ? h(sessionTabs.SessionTabs, { win }) : null,
      ...(showAiSessionChrome ? composerBar.nodes : []),
      isTrash || win.maximized
        ? null
        : [
            // Top-edge grip sits in the 5px upper rim above the 22px header
            // buttons inside the 36px title bar, leaving buttons unblocked.
            h('div', {
              key: 'nw',
              className: 'fm-win-grip fm-grip-nw',
              onContextMenu: suppressContextMenu,
              onPointerDown: (event) => windowDrag.onGripDown(event, win, 'nw'),
            }),
            h('div', {
              key: 'ne',
              className: 'fm-win-grip fm-grip-ne',
              onContextMenu: suppressContextMenu,
              onPointerDown: (event) => windowDrag.onGripDown(event, win, 'ne'),
            }),
            h('div', {
              key: 'n',
              className: 'fm-win-grip fm-grip-n',
              onContextMenu: suppressContextMenu,
              onPointerDown: (event) => windowDrag.onGripDown(event, win, 'n'),
            }),
            h('div', {
              key: 'sw',
              className: 'fm-win-grip fm-grip-sw',
              onContextMenu: suppressContextMenu,
              onPointerDown: (event) => windowDrag.onGripDown(event, win, 'sw'),
            }),
            h('div', {
              key: 'se',
              className: 'fm-win-grip fm-grip-se',
              onContextMenu: suppressContextMenu,
              onPointerDown: (event) => windowDrag.onGripDown(event, win, 'se'),
            }),
            h('div', {
              key: 'w',
              className: 'fm-win-grip fm-grip-w',
              onContextMenu: suppressContextMenu,
              onPointerDown: (event) => windowDrag.onGripDown(event, win, 'w'),
            }),
            h('div', {
              key: 'e',
              className: 'fm-win-grip fm-grip-e',
              onContextMenu: suppressContextMenu,
              onPointerDown: (event) => windowDrag.onGripDown(event, win, 'e'),
            }),
            h('div', {
              key: 's',
              className: 'fm-win-grip fm-grip-s',
              onContextMenu: suppressContextMenu,
              onPointerDown: (event) => windowDrag.onGripDown(event, win, 's'),
            }),
          ],
    )
  }

  return { WindowFrame }
}

// The desktop shell: wallpaper, top bar, drives, icon grid, windows, workspace dock.
import { dirName, samePath } from '../core/paths.js'
import { gridZoomMetrics } from '../core/appearance-state.js'
import { isExternalFileDrag } from '../files/external-drop.js'
import {
  brandLogoSvg,
  driveSvg,
  fileTypeMiniSvg,
  folderMiniSvg,
  networkDriveSvg,
  removableDriveSvg,
  stackChevronSvg,
  trashSvg,
  workspaceManagerSvg,
} from '../ui/chrome-icons.js'
import { buildDesktopStacks } from './desktop-stacks.js'
import { useFlipList } from '../ui/flip-motion.js'
import { usePresence, usePresenceQueue } from '../ui/presence.js'
import { createFileOpOverlay } from '../ui/file-op-toast.js'
import { createOverlayScrollbarController } from '../ui/overlay-scrollbar.js'
import { mergePendingInboxItems } from '../core/pending-inbox.js'
import { isHiddenDotfile } from '../files/keyboard-nav.js'
import { computeWindowZIndices } from '../windows/window-stack.js'
import {
  DEFAULT_DESKTOP_LAYOUT,
  desktopGridCapacity,
  pointToDesktopCell,
  resolveDesktopGrid,
} from './desktop-layout-state.js'
import { wallpaperRootPresentation } from './wallpaper-state.js'
import { createBookmarkSpineCalloutHost, renderBookmarkSpineCallout } from '../ai/bookmark-drawer.js'

export function createDesktop(deps) {
  const h = deps.h
  const React = deps.React
  const useStore = deps.useStore
  const getState = deps.getState
  const patch = deps.patch
  const trace = deps.trace
  const boot = deps.boot
  const t = deps.t
  const setTip = typeof deps.setTip === 'function' ? deps.setTip : () => {}
  const textCommands = deps.textCommands
  const menus = deps.menus
  const contextMenu = deps.contextMenu || null
  const ErrorBoundary = typeof deps.ErrorBoundary === 'function' ? deps.ErrorBoundary : null
  const WALLPAPERS = deps.WALLPAPERS
  const SHARED_CSS = deps.SHARED_CSS
  const DESKTOP_CSS = deps.DESKTOP_CSS
  const TOAST_CSS = deps.TOAST_CSS
  const DROP_CSS = deps.DROP_CSS
  const toggleDebug = deps.toggleDebug
  const cycleWallpaper = deps.cycleWallpaper
  const wallpaperPanel = deps.wallpaperPanel || null
  const copyText = typeof deps.copyText === 'function' ? deps.copyText : () => Promise.resolve(false)
  const balanceWidget = deps.balanceWidget || null
  const closeDesktop = deps.closeDesktop
  const openTrashWindow = deps.openTrashWindow
  const openWindow = deps.openWindow
  const restoreMinimizedWindow = typeof deps.restoreMinimizedWindow === 'function' ? deps.restoreMinimizedWindow : null
  const closeWindow = typeof deps.closeWindow === 'function' ? deps.closeWindow : null
  const toggleControlCenter = typeof deps.toggleControlCenter === 'function' ? deps.toggleControlCenter : null
  const controlCenterUi = deps.controlCenterUi || null
  const onOpenOverlay = typeof deps.onOpenOverlay === 'function' ? deps.onOpenOverlay : null
  const marquee = deps.marquee
  const drag = deps.drag
  const mutations = deps.mutations
  const selection = deps.selection
  const icons = deps.icons || null
  const glyphFor = typeof deps.glyphFor === 'function' ? deps.glyphFor : null
  const entryItem = deps.entryItem
  const windowFrame = deps.windowFrame
  const workspacePanel = deps.workspacePanel
  const workspaceManager = deps.workspaceManager
  const toggleWorkspaceManager = deps.toggleWorkspaceManager
  const toggleWorkspaceManagerTheme = deps.toggleWorkspaceManagerTheme
  const uiDialogs = deps.uiDialogs
  const phaseOverlayHost = deps.phaseOverlayHost || null
  const spineCalloutStore = deps.spineCalloutStore || null
  const spineCalloutHost = spineCalloutStore
    ? createBookmarkSpineCalloutHost({ h, React, store: spineCalloutStore })
    : null
  const toasterTopbar = deps.toasterTopbar || null
  const toasterPopover = deps.toasterPopover || null
  const onCloseToasterPopover = typeof deps.onCloseToasterPopover === 'function' ? deps.onCloseToasterPopover : null
  const toasterManager = deps.toasterManager || null
  const toasterWizard = deps.toasterWizard || null
  const toasterWheel = deps.toasterWheel || null
  const prismPreflightModal = deps.prismPreflightModal || null
  const prismPitchModal = deps.prismPitchModal || null
  const prismProgressModal = deps.prismProgressModal || null
  const prismSettingsModal = deps.prismSettingsModal || null
  const aiUsageLedgerModal = deps.aiUsageLedgerModal || null
  const sidechatFloatLayer = deps.sidechatFloatLayer || null
  const sidechatBubbleUi = deps.sidechatBubbleUi || null
  const sidechatActions = deps.sidechatActions || null
  const heldPopoverUi = deps.heldPopoverUi || null
  const upstreamBoardFloatLayer = deps.upstreamBoardFloatLayer || null
  const upstreamDiagModal = deps.upstreamDiagModal || null
  const upstreamSelectionBar = deps.upstreamSelectionBar || null
  const upstreamClient = deps.upstreamClient || null
  const notificationCenterUi = deps.notificationCenterUi || null
  const onCancelFileOp = typeof deps.onCancelFileOp === 'function' ? deps.onCancelFileOp : null
  const onDismissFileOp = typeof deps.onDismissFileOp === 'function' ? deps.onDismissFileOp : null
  const onExternalDrop = typeof deps.onExternalDrop === 'function' ? deps.onExternalDrop : null
  const gridZoomActions = deps.gridZoomActions || null
  const onActivateFileOp = typeof deps.onActivateFileOp === 'function' ? deps.onActivateFileOp : null
  const onHoverPauseNotif = typeof deps.onHoverPauseNotif === 'function' ? deps.onHoverPauseNotif : null
  const onCanvasResize = typeof deps.onCanvasResize === 'function' ? deps.onCanvasResize : null
  const onDesktopActivate = typeof deps.onDesktopActivate === 'function' ? deps.onDesktopActivate : null
  const onMoveDesktopItems = typeof deps.onMoveDesktopItems === 'function' ? deps.onMoveDesktopItems : null
  const onPrepareExternalDesktopDrop =
    typeof deps.onPrepareExternalDesktopDrop === 'function' ? deps.onPrepareExternalDesktopDrop : null
  const useStateSafe = React && typeof React.useState === 'function' ? React.useState : null
  const useEffectSafe = React && typeof React.useEffect === 'function' ? React.useEffect : null
  const getMarkdownProvider =
    typeof deps.getMarkdownProvider === 'function'
      ? deps.getMarkdownProvider
      : deps.markdownProvider
        ? () => deps.markdownProvider
        : () => null
  const onOpenFileLink = typeof deps.onOpenFileLink === 'function' ? deps.onOpenFileLink : null
  const fileOpOverlay = deps.fileOpOverlay || createFileOpOverlay({ h, React, getMarkdownProvider, onOpenFileLink })
  const overlayScrollCtrl = createOverlayScrollbarController()
  function Desktop(props) {
    const snapshot = useStore()
    const rootElRef = React.useRef(null)
    const panelLogRef = React.useRef(false)
    const canvasRef = React.useRef(null)
    const desktopGridRef = React.useRef(null)
    const desktopScrollRef = React.useRef({ top: 0, left: 0 })
    const prevManagerOpenRef = React.useRef(false)
    const wmEnterTimerRef = React.useRef(0)
    const lastSnapBoundsRef = React.useRef(null)
    const stackOriginRef = React.useRef(null)
    const stackCollapseTimerRef = React.useRef(0)
    const stackCollapsingCatRef = React.useRef(null)
    const [gridSize, setGridSize] = useStateSafe
      ? useStateSafe({ width: 0, height: 0 })
      : [{ width: 0, height: 0 }, () => {}]
    const [dropCell, setDropCell] = useStateSafe ? useStateSafe(null) : [null, () => {}]
    const [minPopOpen, setMinPopOpen] = useStateSafe ? useStateSafe(false) : [false, () => {}]
    const [expandedStackCat, setExpandedStackCat] = useStateSafe ? useStateSafe(null) : [null, () => {}]
    const [clockTick, setClockTick] = useStateSafe ? useStateSafe(0) : [0, () => {}]
    const [wmEnteringState, setWmEnteringState] = useStateSafe ? useStateSafe(false) : [false, () => {}]

    if (useEffectSafe) {
      useEffectSafe(() => {
        if (typeof window === 'undefined' || typeof window.setInterval !== 'function') return undefined
        const timer = window.setInterval(() => setClockTick((v) => v + 1), 15000)
        if (timer && typeof timer.unref === 'function') timer.unref()
        return () => window.clearInterval(timer)
      }, [])
    }
    void clockTick

    const managerEnabled = Boolean(snapshot.info && snapshot.info.workspaceManager === true)
    const managerOpen = managerEnabled && Boolean(snapshot.managerOpen)
    const wmPres = usePresence(React, managerOpen, 230)
    const canAnimateWm = typeof window !== 'undefined' && Boolean(useStateSafe && useEffectSafe)
    const reducedWmMotion =
      Boolean(snapshot.effectiveReducedMotion) ||
      (typeof window !== 'undefined' &&
        typeof window.matchMedia === 'function' &&
        (() => {
          try {
            return window.matchMedia('(prefers-reduced-motion: reduce)').matches
          } catch {
            return false
          }
        })())
    const justEnteredWm = canAnimateWm && managerOpen && !prevManagerOpenRef.current && !reducedWmMotion
    const wmEntering = Boolean(canAnimateWm && managerOpen && !reducedWmMotion && (wmEnteringState || justEnteredWm))
    const showDesktopCanvas = !wmPres.mounted || wmPres.closing || wmEntering

    if (useEffectSafe) {
      useEffectSafe(() => {
        if (wmEnterTimerRef.current) {
          clearTimeout(wmEnterTimerRef.current)
          wmEnterTimerRef.current = 0
        }
        const wasOpen = prevManagerOpenRef.current
        prevManagerOpenRef.current = managerOpen
        if (!canAnimateWm || !managerOpen || wasOpen || reducedWmMotion) {
          if (wmEnteringState) setWmEnteringState(false)
          return undefined
        }
        setWmEnteringState(true)
        wmEnterTimerRef.current = setTimeout(() => {
          wmEnterTimerRef.current = 0
          setWmEnteringState(false)
        }, 240)
        return () => {
          if (wmEnterTimerRef.current) {
            clearTimeout(wmEnterTimerRef.current)
            wmEnterTimerRef.current = 0
          }
        }
      }, [managerOpen, reducedWmMotion])

      useEffectSafe(() => {
        if (!showDesktopCanvas) return
        const node = desktopGridRef.current
        const saved = desktopScrollRef.current
        if (!node || !saved) return
        if (saved.top > 0 && Math.abs(node.scrollTop - saved.top) > 1) node.scrollTop = saved.top
        if (saved.left > 0 && Math.abs(node.scrollLeft - saved.left) > 1) node.scrollLeft = saved.left
      }, [showDesktopCanvas])
    }
    const menuPres = usePresence(React, Boolean(snapshot.menu), 135, snapshot.menu)
    const minimizedWinsTop = (Array.isArray(snapshot.windows) ? snapshot.windows : []).filter(
      (win) => win && win.minimized === true,
    )
    const overflowMinimizedTop = minimizedWinsTop.slice(3)
    const minPopPres = usePresence(
      React,
      Boolean(minPopOpen && overflowMinimizedTop.length > 0),
      135,
      overflowMinimizedTop,
    )
    const resolvedToasterPop = (() => {
      const pop = snapshot.toasterPopover
      if (!toasterPopover || !pop || !pop.toasterId) return null
      const tState = snapshot.toaster || {}
      const targetList = Array.isArray(tState.instances)
        ? tState.instances
        : Array.isArray(tState.toasters)
          ? tState.toasters
          : []
      const targetToaster = targetList.find((item) => item && item.id === pop.toasterId)
      if (!targetToaster) return null
      const summary =
        (tState.activeSummary && tState.activeSummary.byToaster && tState.activeSummary.byToaster[pop.toasterId]) || {}
      const targetWin = (Array.isArray(snapshot.windows) ? snapshot.windows : []).find((w) => w && w.id === pop.winId)
      return { pop, targetToaster, summary, tState, targetWin: targetWin || null }
    })()
    const activeToasterPopKey = resolvedToasterPop
      ? resolvedToasterPop.pop.toasterId +
        '|' +
        (resolvedToasterPop.pop.fromTopbar ? 'tb' : resolvedToasterPop.pop.winId || 'rail') +
        '|' +
        (resolvedToasterPop.pop.side || 'right')
      : ''
    const toasterPopItems = usePresenceQueue(React, activeToasterPopKey, resolvedToasterPop, 145)

    if (useEffectSafe) {
      useEffectSafe(() => {
        patch({ active: true })
        if (onDesktopActivate) onDesktopActivate()
        // Leaving the desktop closes the manager overlay; ordinary windows are not
        // touched and their geometry survives in the store.
        return () => {
          if (spineCalloutStore && typeof spineCalloutStore.clear === 'function') spineCalloutStore.clear()
          patch({
            active: false,
            managerOpen: false,
            notifCenterOpen: false,
            toasterPopover: null,
            toasterManager: null,
            toasterWizard: null,
          })
        }
      }, [])

      useEffectSafe(() => {
        if (!onCanvasResize || !canvasRef.current) return undefined
        onCanvasResize()
        if (typeof ResizeObserver === 'undefined') return undefined
        const observer = new ResizeObserver(() => {
          onCanvasResize()
        })
        observer.observe(canvasRef.current)
        return () => observer.disconnect()
      }, [])

      useEffectSafe(() => {
        if (panelLogRef.current) return
        panelLogRef.current = true
        try {
          trace('panel-props', { keys: Object.keys(props || {}) })
        } catch (error) {
          /* Diagnostics only. */
        }
      }, [])

      useEffectSafe(() => {
        const el = rootElRef.current
        if (!el) return undefined
        return overlayScrollCtrl.attach(el)
      }, [])

      useEffectSafe(() => {
        if (!snapshot.info && !snapshot.loading && !snapshot.error) boot()
      }, [snapshot.info, snapshot.loading, snapshot.error])

      useEffectSafe(() => {
        if (typeof document === 'undefined' || !document.body) return undefined
        const body = document.body
        const appMode = snapshot.effectiveAppearance === 'light' ? 'light' : 'dark'
        const prev = body.getAttribute('data-fm-appearance')
        body.setAttribute('data-fm-appearance', appMode)
        return () => {
          if (prev === null) body.removeAttribute('data-fm-appearance')
          else body.setAttribute('data-fm-appearance', prev)
        }
      }, [snapshot.effectiveAppearance])

      useEffectSafe(() => {
        const node = desktopGridRef.current
        if (!node || !showDesktopCanvas) return undefined
        const measure = () => {
          const nextW = Number(node.clientWidth) || 0
          const nextH = Number(node.clientHeight) || 0
          setGridSize((prev) =>
            prev && prev.width === nextW && prev.height === nextH ? prev : { width: nextW, height: nextH },
          )
        }
        measure()
        if (typeof ResizeObserver === 'undefined') return undefined
        const observer = new ResizeObserver(measure)
        observer.observe(node)
        return () => observer.disconnect()
      }, [showDesktopCanvas])

      useEffectSafe(() => {
        if (!drag || typeof drag.subscribe !== 'function') return undefined
        return drag.subscribe((active) => {
          if (!active) setDropCell(null)
        })
      }, [])
    }

    const rawDesktopEntries = snapshot.desktop ? snapshot.desktop.entries : []
    const desktopEntries =
      snapshot.showHidden === true
        ? rawDesktopEntries
        : rawDesktopEntries.filter((entry) => entry && !isHiddenDotfile(entry.name))
    const drives = snapshot.info ? snapshot.info.drives : []
    const basePath = snapshot.desktop ? snapshot.desktop.path : ''
    // Optional workspace-manager component: absent/disabled means no entry, no
    // manager and no manager slot; the plain desktop is unaffected. While it is
    // open the desktop icon grid, windows and floating workspace panel are not
    // rendered at all (a real React unmount, not a hidden overlay). The manager
    // transition hook in app.js snapshots/restores their view state.
    const balanceEnabled = Boolean(snapshot.info && snapshot.info.balance === true)
    const toasterEnabled = Boolean(snapshot.info && snapshot.info.toaster === true)
    const desktopLayout = snapshot.desktopLayout || DEFAULT_DESKTOP_LAYOUT
    const stacksEnabled = Boolean(desktopLayout && desktopLayout.stacksEnabled)
    const desktopZoom = gridZoomMetrics(
      gridZoomActions && typeof gridZoomActions.getZoomIdx === 'function'
        ? gridZoomActions.getZoomIdx('desktop')
        : snapshot.desktopZoomIdx,
    )
    const capacity = desktopGridCapacity(gridSize.width, gridSize.height, desktopZoom)
    const gridPlan = resolveDesktopGrid(desktopEntries, desktopLayout, capacity)
    const ordered = gridPlan.orderedEntries
    const stackPlan = stacksEnabled ? buildDesktopStacks(ordered, expandedStackCat) : null
    const useLayoutEffectSafe =
      React && typeof React.useLayoutEffect === 'function' ? React.useLayoutEffect : useEffectSafe

    function collapseExpandedStack() {
      if (!expandedStackCat) return
      const activeCat = expandedStackCat
      if (stackCollapseTimerRef.current) {
        clearTimeout(stackCollapseTimerRef.current)
        stackCollapseTimerRef.current = 0
      }
      const grid = desktopGridRef.current
      if (
        snapshot.effectiveReducedMotion ||
        !grid ||
        typeof grid.querySelectorAll !== 'function' ||
        typeof document === 'undefined'
      ) {
        stackCollapsingCatRef.current = null
        setExpandedStackCat(null)
        return
      }
      const head = grid.querySelector('.fm-stack-open-head')
      const children = Array.from(grid.querySelectorAll('.fm-item.is-stack-child'))
      if (!head || children.length === 0 || typeof head.getBoundingClientRect !== 'function') {
        stackCollapsingCatRef.current = null
        setExpandedStackCat(null)
        return
      }
      const origin = head.getBoundingClientRect()
      stackCollapsingCatRef.current = activeCat
      try {
        if (typeof head.animate === 'function') {
          head.animate(
            [
              { transform: 'scale(1)', opacity: 1 },
              { transform: 'scale(0.9)', opacity: 0.35 },
            ],
            { duration: 155, easing: 'cubic-bezier(0.32, 0.72, 0, 1)', fill: 'forwards' },
          )
        }
        const totalCount = children.length
        for (let i = 0; i < totalCount; i += 1) {
          const el = children[i]
          if (!el || typeof el.getBoundingClientRect !== 'function' || typeof el.animate !== 'function') continue
          const rect = el.getBoundingClientRect()
          const dx = Math.round(origin.left - rect.left)
          const dy = Math.round(origin.top - rect.top)
          el.animate(
            [
              { transform: 'translate(0px, 0px) scale(1)', opacity: 1 },
              { transform: `translate(${dx}px, ${dy}px) scale(0.48)`, opacity: 0 },
            ],
            {
              duration: 165,
              delay: Math.min((totalCount - 1 - i) * 4, 60),
              easing: 'cubic-bezier(0.32, 0.72, 0, 1)',
              fill: 'forwards',
            },
          )
        }
      } catch {
        /* Animation is progressive enhancement. */
      }
      stackCollapseTimerRef.current = setTimeout(() => {
        stackCollapseTimerRef.current = 0
        setExpandedStackCat(null)
      }, 175)
      if (stackCollapseTimerRef.current && typeof stackCollapseTimerRef.current.unref === 'function') {
        stackCollapseTimerRef.current.unref()
      }
    }

    if (useEffectSafe) {
      useEffectSafe(() => {
        if (expandedStackCat && (!stacksEnabled || !stackPlan || stackPlan.activeExpanded !== expandedStackCat)) {
          setExpandedStackCat(null)
        }
      }, [expandedStackCat, stacksEnabled, stackPlan ? stackPlan.activeExpanded : null])

      useEffectSafe(() => {
        if (!expandedStackCat || typeof document === 'undefined' || typeof document.addEventListener !== 'function') {
          return undefined
        }
        const onKeyDown = (event) => {
          if (!event || event.key !== 'Escape') return
          const st = getState()
          if (
            !st ||
            st.menu ||
            st.dialog ||
            st.renaming ||
            st.controlCenterOpen ||
            st.notifCenterOpen ||
            st.toasterPopover ||
            st.toasterManager ||
            st.toasterWizard
          ) {
            return
          }
          if (st.focusId && st.focusId !== 'desktop') return
          collapseExpandedStack()
        }
        document.addEventListener('keydown', onKeyDown)
        return () => document.removeEventListener('keydown', onKeyDown)
      }, [expandedStackCat])

      useEffectSafe(
        () => () => {
          if (stackCollapseTimerRef.current) {
            clearTimeout(stackCollapseTimerRef.current)
            stackCollapseTimerRef.current = 0
          }
        },
        [],
      )
    }

    if (useLayoutEffectSafe) {
      useLayoutEffectSafe(() => {
        const grid = desktopGridRef.current
        if (!grid || snapshot.effectiveReducedMotion || typeof grid.querySelectorAll !== 'function') return
        if (expandedStackCat) {
          const origin = stackOriginRef.current
          stackOriginRef.current = null
          const head = grid.querySelector('.fm-stack-open-head')
          const children = Array.from(grid.querySelectorAll('.fm-item.is-stack-child'))
          const anchorRect =
            origin || (head && typeof head.getBoundingClientRect === 'function' ? head.getBoundingClientRect() : null)
          try {
            if (head && typeof head.animate === 'function') {
              head.animate(
                [
                  { transform: 'scale(0.86)', opacity: 0.4 },
                  { transform: 'scale(1)', opacity: 1 },
                ],
                { duration: 200, easing: 'cubic-bezier(0.22, 1, 0.36, 1)', fill: 'backwards' },
              )
            }
            if (anchorRect) {
              const totalCount = children.length
              for (let i = 0; i < totalCount; i += 1) {
                const el = children[i]
                if (!el || typeof el.getBoundingClientRect !== 'function' || typeof el.animate !== 'function') continue
                const rect = el.getBoundingClientRect()
                const dx = Math.round(anchorRect.left - rect.left)
                const dy = Math.round(anchorRect.top - rect.top)
                el.animate(
                  [
                    { transform: `translate(${dx}px, ${dy}px) scale(0.52)`, opacity: 0 },
                    { transform: 'translate(0px, 0px) scale(1)', opacity: 1 },
                  ],
                  {
                    duration: 220,
                    delay: Math.min(i * 9, 150),
                    easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
                    fill: 'backwards',
                  },
                )
              }
            }
          } catch {
            /* Progressive enhancement. */
          }
          return
        }
        const collapsedCat = stackCollapsingCatRef.current
        if (collapsedCat) {
          stackCollapsingCatRef.current = null
          try {
            const escaped = String(collapsedCat).replace(/"/g, '\\"')
            const card = grid.querySelector('.fm-stack-item[data-fm-stack-cat="' + escaped + '"]')
            if (card && typeof card.animate === 'function') {
              card.animate(
                [
                  { transform: 'scale(1.07)', opacity: 0.85 },
                  { transform: 'scale(1)', opacity: 1 },
                ],
                { duration: 180, easing: 'cubic-bezier(0.22, 1, 0.36, 1)', fill: 'backwards' },
              )
            }
          } catch {
            /* Progressive enhancement. */
          }
        }
      }, [expandedStackCat, stacksEnabled, snapshot.effectiveReducedMotion])
    }
    const desktopOrderSignature = stackPlan
      ? 'stacks:' + String(stackPlan.activeExpanded || '') + '|' + stackPlan.nodes.map((node) => node.key).join('|')
      : gridPlan.items
          .map((item) => String((item.entry && item.entry.path) || '') + '@' + item.col + ',' + item.row)
          .join('|')

    useFlipList({
      React,
      containerRef: desktopGridRef,
      orderSignature: desktopOrderSignature,
      contextKey:
        String(basePath || '') +
        '|' +
        (managerOpen ? 'm' : 'd') +
        '|' +
        capacity.cols +
        'x' +
        capacity.rows +
        '|z' +
        desktopZoom.idx +
        '|' +
        (stacksEnabled ? 's' : 'g'),
      axis: 'both',
      disabled:
        managerOpen || !snapshot.desktop || Boolean(snapshot.renaming) || Boolean(snapshot.effectiveReducedMotion),
    })

    function desktopCanvas() {
      const zIndices = computeWindowZIndices(snapshot.windows)
      const desktopSel = Array.isArray(snapshot.desktopSelection)
        ? snapshot.desktopSelection
        : !snapshot.focusId || snapshot.focusId === 'desktop'
          ? snapshot.selection || []
          : []
      return [
        h(
          'div',
          {
            key: 'desktop-drives',
            className: 'fm-drives',
            onContextMenu: suppressContextMenu,
          },
          h(
            'div',
            {
              className: 'fm-drive',
              'data-fm-trash-btn': '1',
              title: '打开回收站 · 可将文件或会话拖放到此处移入回收站',
              onClick: (event) => {
                event.stopPropagation()
                openTrashWindow()
              },
              onContextMenu: suppressContextMenu,
              onDragEnter: (event) => {
                if (!drag || drag.isEmpty()) return
                if (typeof drag.isToasterDragging === 'function' && drag.isToasterDragging()) return
                event.preventDefault()
                event.stopPropagation()
                if (typeof drag.setTarget === 'function') {
                  drag.setTarget(event.currentTarget, t('trash'), 'fm-drop fm-trash-drop-target', '移入 ')
                }
              },
              onDragOver: (event) => {
                if (!drag || drag.isEmpty()) return
                if (typeof drag.isToasterDragging === 'function' && drag.isToasterDragging()) return
                event.preventDefault()
                event.stopPropagation()
                if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
                if (typeof drag.setTarget === 'function') {
                  drag.setTarget(event.currentTarget, t('trash'), 'fm-drop fm-trash-drop-target', '移入 ')
                }
              },
              onDragLeave: (event) => {
                const related = event && event.relatedTarget
                if (
                  related &&
                  event.currentTarget &&
                  typeof event.currentTarget.contains === 'function' &&
                  event.currentTarget.contains(related)
                ) {
                  return
                }
                if (drag && typeof drag.clearTarget === 'function') drag.clearTarget()
              },
              onDrop: (event) => {
                if (drag && typeof drag.clearTarget === 'function') drag.clearTarget()
                if (drag && typeof drag.hideTip === 'function') drag.hideTip()
                if (!drag || drag.isEmpty()) return
                if (typeof drag.isToasterDragging === 'function' && drag.isToasterDragging()) return
                event.preventDefault()
                event.stopPropagation()
                const paths = typeof drag.getSelection === 'function' ? drag.getSelection().slice() : []
                if (typeof drag.reset === 'function') drag.reset()
                if (paths.length === 0 || !mutations) return
                if (typeof mutations.trashPaths === 'function') mutations.trashPaths(paths)
                else if (typeof mutations.trashSelection === 'function') mutations.trashSelection()
              },
            },
            trashSvg(h, { full: Boolean(snapshot.trashHasItems), size: 14 }),
            h('span', null, t('trash')),
          ),
          drives.map((drive) => {
            const dtype = String((drive && drive.driveType) || '').toLowerCase()
            const iconNode =
              dtype === 'network'
                ? networkDriveSvg(h, { size: 14 })
                : dtype === 'removable'
                  ? removableDriveSvg(h, { size: 14 })
                  : driveSvg(h, { size: 14 })
            const tip = drive.label ? drive.label + ' (' + drive.name + ')' : drive.name
            return h(
              'div',
              {
                key: drive.path,
                className: 'fm-drive',
                title: tip,
                onClick: (event) => {
                  event.stopPropagation()
                  openWindow(drive.path)
                },
                onContextMenu: (event) => openDriveMenu(event, drive),
              },
              iconNode,
              h('span', null, drive.name),
            )
          }),
        ),
        h(
          'div',
          {
            key: 'desktop-grid',
            className: 'fm-grid',
            'data-fm-surface-focus': !snapshot.focusId || snapshot.focusId === 'desktop' ? 'focused' : 'inactive',
            style: {
              '--fm-cell-w': desktopZoom.cellW + 'px',
              '--fm-cell-h': desktopZoom.cellH + 'px',
              '--fm-ico-box': desktopZoom.ico + 'px',
              gridAutoColumns: desktopZoom.cellW + 'px',
              gridAutoRows: desktopZoom.cellH + 'px',
            },
            ref: desktopGridRef,
            onWheel: gridZoomActions
              ? (event) => {
                  if (!event.ctrlKey && !event.metaKey) return
                  event.preventDefault()
                  event.stopPropagation()
                  const delta = event.deltaY < 0 ? 1 : -1
                  gridZoomActions.stepZoom('desktop', delta)
                }
              : undefined,
            onScroll: (event) => {
              if (event && event.currentTarget) {
                desktopScrollRef.current = {
                  top: Number(event.currentTarget.scrollTop) || 0,
                  left: Number(event.currentTarget.scrollLeft) || 0,
                }
              }
            },
            onPointerDown: () => {
              if (getState().focusId !== 'desktop') {
                if (typeof selection.focusSurface === 'function') selection.focusSurface('desktop')
                else patch({ focusId: 'desktop' })
              }
            },
            onPointerEnter: () => {
              if (getState().hoverId !== 'desktop') patch({ hoverId: 'desktop' })
            },
            onPointerLeave: () => {
              if (getState().hoverId === 'desktop') patch({ hoverId: null })
            },
            onClick: () => {
              patch({ menu: null })
              // A finished marquee also emits a click; keep its selection and any expanded stack.
              if (marquee.consumeSuppressedClick()) return
              if (getState().renaming) mutations.commitRename().catch(() => {})
              selection.clearSelection('desktop')
            },
            onContextMenu: onDesktopMenu,
          },
          snapshot.loading ? h('div', { key: 'loading', className: 'fm-note fm-light' }, t('loading')) : null,
          snapshot.error ? h('div', { key: 'error', className: 'fm-note fm-light' }, snapshot.error) : null,
          stackPlan
            ? stackPlan.nodes.map((node, idx) => {
                const flow = desktopLayout.flow === 'horizontal' ? 'horizontal' : 'vertical'
                const cols = Math.max(1, capacity.cols || 10)
                const rows = Math.max(1, capacity.rows || 6)
                const col = flow === 'horizontal' ? idx % cols : Math.floor(idx / rows)
                const row = flow === 'horizontal' ? Math.floor(idx / cols) : idx % rows
                const cellStyle = { gridColumnStart: col + 1, gridRowStart: row + 1 }
                if (node.kind === 'stack') {
                  const firstItem = Array.isArray(node.items) && node.items.length > 0 ? node.items[0] : null
                  const leadVisual =
                    firstItem && icons && typeof icons.attachIcon === 'function'
                      ? h(
                          'span',
                          {
                            key: 'lead-' + firstItem.path,
                            className: 'fm-glyph fm-stack-lead-glyph',
                            ref: (el) => {
                              icons.attachIcon(el, firstItem)
                            },
                          },
                          glyphFor ? glyphFor(firstItem) : fileTypeMiniSvg(h, node.category, 20),
                        )
                      : fileTypeMiniSvg(h, node.category, 20)
                  return h(
                    'div',
                    {
                      key: node.key,
                      className: 'fm-stack-item',
                      'data-fm-flip-key': node.key,
                      'data-fm-stack-cat': node.category,
                      style: cellStyle,
                      title: `${node.label}叠放（${node.items.length} 项）· 单击原地展开`,
                      onClick: (event) => {
                        event.stopPropagation()
                        if (marquee.consumeSuppressedClick()) return
                        if (
                          event &&
                          event.currentTarget &&
                          typeof event.currentTarget.getBoundingClientRect === 'function'
                        ) {
                          const r = event.currentTarget.getBoundingClientRect()
                          stackOriginRef.current = { left: r.left, top: r.top, width: r.width, height: r.height }
                        }
                        setExpandedStackCat(node.category)
                      },
                    },
                    h(
                      'div',
                      { className: 'fm-stack-pile' },
                      h('span', { className: 'fm-stack-card c-back', 'aria-hidden': 'true' }),
                      h('span', { className: 'fm-stack-card c-mid', 'aria-hidden': 'true' }),
                      h('span', { className: 'fm-stack-card c-front', 'aria-hidden': 'true' }, leadVisual),
                      h('span', { className: 'fm-stack-count' }, String(node.items.length)),
                    ),
                    h('span', { className: 'fm-name' }, node.label),
                  )
                }
                if (node.kind === 'stack-header') {
                  return h(
                    'button',
                    {
                      key: node.key,
                      type: 'button',
                      className: 'fm-stack-open-head',
                      'data-fm-flip-key': node.key,
                      'data-fm-stack-head': node.category,
                      style: cellStyle,
                      title: `收起「${node.label}」叠放`,
                      onClick: (event) => {
                        event.stopPropagation()
                        collapseExpandedStack()
                      },
                    },
                    stackChevronSvg(h, { size: 16 }),
                    h('span', { className: 'fm-stack-open-tag' }, node.label),
                    h('span', { className: 'fm-stack-open-sub' }, `${node.items.length} 项 · 收起`),
                  )
                }
                const entry = node.entry
                return h(entryItem.EntryItem, {
                  key: entry.path,
                  entry,
                  surfaceId: 'desktop',
                  selected: desktopSel.indexOf(entry.path) >= 0,
                  stackChild: Boolean(node.stackCategory),
                  renaming: snapshot.renaming && snapshot.renaming.path === entry.path ? snapshot.renaming : null,
                  style: cellStyle,
                  onSelect: (event, picked) => {
                    if (getState().focusId !== 'desktop') {
                      if (typeof selection.focusSurface === 'function') selection.focusSurface('desktop')
                      else patch({ focusId: 'desktop' })
                    }
                    const anchor =
                      typeof selection.getAnchor === 'function' ? selection.getAnchor('desktop') : getState().anchor
                    if (event.shiftKey && anchor) selection.selectRangeTo(picked.path, ordered, 'desktop')
                    else if (event.ctrlKey || event.metaKey) selection.toggleSelected(picked.path, 'desktop')
                    else selection.selectOnly(picked.path, 'desktop')
                  },
                  onOpen: (picked) => {
                    if (getState().focusId !== 'desktop') {
                      if (typeof selection.focusSurface === 'function') selection.focusSurface('desktop')
                      else patch({ focusId: 'desktop' })
                    }
                    menus.openEntry(picked, { kind: 'desktop' })
                  },
                  onMenu: (event, picked) => {
                    if (getState().focusId !== 'desktop') {
                      if (typeof selection.focusSurface === 'function') selection.focusSurface('desktop')
                      else patch({ focusId: 'desktop' })
                    }
                    if (contextMenu && typeof contextMenu.openAt === 'function') {
                      const currentSel = (
                        typeof selection.getSelection === 'function'
                          ? selection.getSelection('desktop')
                          : getState().selection || []
                      ).slice()
                      const items = currentSel.includes(picked.path) ? currentSel : [picked.path]
                      contextMenu.openAt(event, {
                        target: { kind: picked.dir ? 'folder' : 'file', entry: picked },
                        surface: { kind: 'desktop' },
                        selection: { mode: items.length > 1 ? 'multi' : 'single', count: items.length, items },
                      })
                      return
                    }
                    patch({
                      menu: {
                        x: event.clientX,
                        y: event.clientY,
                        items: menus.entryMenuItems(picked, { kind: 'desktop' }),
                      },
                    })
                  },
                })
              })
            : gridPlan.items.map((item) => {
                const entry = item.entry
                return h(entryItem.EntryItem, {
                  key: entry.path,
                  entry,
                  surfaceId: 'desktop',
                  selected: desktopSel.indexOf(entry.path) >= 0,
                  renaming: snapshot.renaming && snapshot.renaming.path === entry.path ? snapshot.renaming : null,
                  style: {
                    gridColumnStart: item.col + 1,
                    gridRowStart: item.row + 1,
                  },
                  onSelect: (event, picked) => {
                    if (getState().focusId !== 'desktop') {
                      if (typeof selection.focusSurface === 'function') selection.focusSurface('desktop')
                      else patch({ focusId: 'desktop' })
                    }
                    const anchor =
                      typeof selection.getAnchor === 'function' ? selection.getAnchor('desktop') : getState().anchor
                    if (event.shiftKey && anchor) selection.selectRangeTo(picked.path, ordered, 'desktop')
                    else if (event.ctrlKey || event.metaKey) selection.toggleSelected(picked.path, 'desktop')
                    else selection.selectOnly(picked.path, 'desktop')
                  },
                  onOpen: (picked) => {
                    if (getState().focusId !== 'desktop') {
                      if (typeof selection.focusSurface === 'function') selection.focusSurface('desktop')
                      else patch({ focusId: 'desktop' })
                    }
                    menus.openEntry(picked, { kind: 'desktop' })
                  },
                  onMenu: (event, picked) => {
                    if (getState().focusId !== 'desktop') {
                      if (typeof selection.focusSurface === 'function') selection.focusSurface('desktop')
                      else patch({ focusId: 'desktop' })
                    }
                    if (contextMenu && typeof contextMenu.openAt === 'function') {
                      const currentSel = (
                        typeof selection.getSelection === 'function'
                          ? selection.getSelection('desktop')
                          : getState().selection || []
                      ).slice()
                      const items = currentSel.includes(picked.path) ? currentSel : [picked.path]
                      contextMenu.openAt(event, {
                        target: { kind: picked.dir ? 'folder' : 'file', entry: picked },
                        surface: { kind: 'desktop' },
                        selection: { mode: items.length > 1 ? 'multi' : 'single', count: items.length, items },
                      })
                      return
                    }
                    patch({
                      menu: {
                        x: event.clientX,
                        y: event.clientY,
                        items: menus.entryMenuItems(picked, { kind: 'desktop' }),
                      },
                    })
                  },
                })
              }),
          dropCell
            ? h('div', {
                key: 'desktop-drop-cell',
                className: 'fm-desktop-drop-cell',
                'data-fm-drop-col': String(dropCell.col),
                'data-fm-drop-row': String(dropCell.row),
                style: {
                  gridColumnStart: dropCell.col + 1,
                  gridRowStart: dropCell.row + 1,
                },
                'aria-hidden': true,
              })
            : null,
          (!snapshot.focusId || snapshot.focusId === 'desktop') && snapshot.typeahead
            ? h('div', { key: 'desktop-typeahead-hud', className: 'fm-typeahead-hud' }, '定位：' + snapshot.typeahead)
            : null,
          snapshot.desktopZoomHud
            ? h('div', { key: 'desktop-zoom-hud', className: 'fm-zoom-hud', role: 'status' }, snapshot.desktopZoomHud)
            : null,
        ),
        snapshot.windows.map((win) =>
          h(windowFrame.WindowFrame, {
            key: win.id,
            win,
            zIndex: zIndices.get(win.id),
            renderSlot: props.renderSlot,
          }),
        ),
        (() => {
          const snap = snapshot.snapPreview || null
          const b = snap && snap.bounds ? snap.bounds : null
          if (b) lastSnapBoundsRef.current = b
          const renderBounds = b || lastSnapBoundsRef.current
          return h(
            'div',
            {
              key: 'snap-preview',
              className: 'fm-snap-preview' + (b ? ' is-visible' : ''),
              'data-fm-snap-preview': snap && snap.zone ? snap.zone : undefined,
              style: renderBounds
                ? {
                    left: renderBounds.x + 'px',
                    top: renderBounds.y + 'px',
                    width: renderBounds.w + 'px',
                    height: renderBounds.h + 'px',
                  }
                : undefined,
              'aria-hidden': 'true',
            },
            b && b.label ? h('span', { className: 'fm-snap-label' }, b.label) : null,
          )
        })(),
        h(workspacePanel.WorkspacePanel, {
          key: 'workspace-panel',
          workspaces: snapshot.workspaces,
          open: snapshot.wsOpen,
          height: snapshot.wsHeight,
          paths: snapshot.wsPaths,
          x: snapshot.wsX,
          y: snapshot.wsY,
          docked: snapshot.wsDocked,
        }),
      ]
    }

    function onDesktopMenu(event) {
      if (
        event.target &&
        typeof event.target.closest === 'function' &&
        event.target.closest(
          '.fm-balance-wrap, .fm-balance-popover, .fm-balance-bubble, .fm-toaster-topbar, .fm-toaster-overflow-pop, .fm-folder-toaster-badges, .fm-folder-prism-badge, .fm-wallpaper-wrap, .fm-wallpaper-popover, .fm-ws-topbar-wrap, .fm-ws-popover, .fm-loc-pop, .fm-view-zoom-pop, .fm-menu, .fm-file-ops, .fm-sidechat-bubble, .fm-sidechat-menu, .fm-upstream-sel-bar, .fm-upstream-diag-backdrop, .fm-preview-upstream-pop, .fm-phase-ctx-menu, .fm-phase-rationale-pop, .fm-ai-usage-popover, .fm-delivered-menu, [data-fm-wm-col-menu]',
        )
      ) {
        return
      }
      if (
        event.currentTarget &&
        typeof event.currentTarget.contains === 'function' &&
        event.target &&
        !event.currentTarget.contains(event.target)
      ) {
        return
      }
      event.preventDefault()
      const inOverlay = Boolean(
        event.target &&
        typeof event.target.closest === 'function' &&
        event.target.closest('.fm-dialog, [role="dialog"], [aria-modal="true"], .fm-ai-lightbox-backdrop'),
      )
      if (contextMenu && typeof contextMenu.openAt === 'function') {
        if (inOverlay) {
          const resolved = contextMenu.resolveContext(event)
          if (
            !resolved ||
            (resolved.target.kind !== 'text-editable' &&
              resolved.target.kind !== 'text-selection' &&
              resolved.target.kind !== 'image')
          ) {
            patch({ menu: null })
            return
          }
          contextMenu.openAt(event, { target: resolved.target, surface: resolved.surface })
          return
        }
        contextMenu.openAt(event, { directory: basePath })
        return
      }
      if (inOverlay) return
      const field = textCommands.textFieldOf(event.target, event)
      if (field) {
        patch({ menu: { x: event.clientX, y: event.clientY, items: textCommands.textMenuItems(field) } })
        return
      }
      let selected = ''
      try {
        const range = window.getSelection ? window.getSelection() : null
        selected = range && !range.isCollapsed ? String(range.toString() || '').trim() : ''
      } catch (error) {
        selected = ''
      }
      const inAi = Boolean(event.target && typeof event.target.closest === 'function' && event.target.closest('.fm-ai'))
      if (selected && inAi) {
        patch({
          menu: {
            x: event.clientX,
            y: event.clientY,
            items: [
              {
                label: t('copy'),
                onClick: () => {
                  copyText(selected)
                },
              },
            ],
          },
        })
        return
      }
      if (inAi) {
        patch({ menu: null })
        return
      }
      patch({ menu: { x: event.clientX, y: event.clientY, items: menus.blankMenuItems(basePath, { desktop: true }) } })
    }

    const wallpaperConfig = snapshot.wallpaperConfig || {
      kind: 'preset',
      preset: (Number(snapshot.wallpaper) || 0) % (WALLPAPERS || 6),
      customId: '',
      dim: 0,
    }
    const wallpaperView = wallpaperRootPresentation(
      wallpaperConfig,
      snapshot.customWallpapers,
      Boolean(snapshot.customWallpapersLoaded),
    )

    function currentDragPaths() {
      return drag && typeof drag.getSelection === 'function' ? drag.getSelection() : []
    }

    function isInternalDesktopDrag() {
      if (!basePath) return false
      const paths = currentDragPaths()
      if (!Array.isArray(paths) || paths.length === 0) return false
      return paths.every((itemPath) => samePath(dirName(itemPath), basePath))
    }

    function computeDropCell(event, useGrabOffset) {
      const gridNode = desktopGridRef.current
      const rect =
        gridNode && typeof gridNode.getBoundingClientRect === 'function'
          ? gridNode.getBoundingClientRect()
          : event && event.currentTarget && typeof event.currentTarget.getBoundingClientRect === 'function'
            ? event.currentTarget.getBoundingClientRect()
            : { left: 0, top: 0 }
      const scrollLeft = gridNode ? Number(gridNode.scrollLeft) || 0 : 0
      const scrollTop = gridNode ? Number(gridNode.scrollTop) || 0 : 0
      const grabOffset = useGrabOffset && drag && typeof drag.getGrabOffset === 'function' ? drag.getGrabOffset() : null
      return pointToDesktopCell(
        event && event.clientX,
        event && event.clientY,
        rect,
        scrollLeft,
        scrollTop,
        grabOffset,
        desktopZoom,
      )
    }

    const livePendingItems = notificationCenterUi
      ? mergePendingInboxItems({
          nativeEntries: snapshot.globalNativePending || [],
          hostItems: [],
          workspaces: snapshot.workspaces || [],
          sessions: snapshot.sessions || [],
        }).map((item) => Object.assign({ snoozeKey: item.id }, item))
      : []

    const prismProgressNode =
      prismProgressModal && snapshot.prismProgress && snapshot.prismProgress.open && !snapshot.prismProgress.minimized
        ? h(prismProgressModal.PrismProgressModal, { key: 'prism-progress-modal', inline: true })
        : null

    const minimizedWins = (Array.isArray(snapshot.windows) ? snapshot.windows : []).filter(
      (win) => win && win.minimized === true,
    )
    const inlineMinimized = minimizedWins.slice(0, 3)
    const overflowMinimized = minimizedWins.slice(3)

    function suppressContextMenu(event) {
      if (event) {
        if (typeof event.preventDefault === 'function') event.preventDefault()
        if (typeof event.stopPropagation === 'function') event.stopPropagation()
      }
      patch({ menu: null })
    }

    function copyPathWithTip(targetPath) {
      Promise.resolve(copyText(targetPath))
        .then((ok) => {
          setTip(ok === false ? '复制路径失败' : '已复制路径')
        })
        .catch(() => setTip('复制路径失败'))
    }

    function openDriveMenu(event, drive) {
      if (event) {
        if (typeof event.preventDefault === 'function') event.preventDefault()
        if (typeof event.stopPropagation === 'function') event.stopPropagation()
      }
      if (!drive || !drive.path) {
        patch({ menu: null })
        return
      }
      const items = [
        {
          id: 'drive.open',
          label: (t && t('openFile')) || '打开',
          onClick: () => {
            if (openWindow) openWindow(drive.path)
          },
        },
      ]
      if (copyText) {
        items.push({
          id: 'drive.copy-path',
          label: '复制路径',
          onClick: () => copyPathWithTip(drive.path),
        })
      }
      const sysItems = []
      if (menus && typeof menus.openDirectoryInFileManager === 'function') {
        sysItems.push({
          id: 'drive.reveal-os',
          label: '在系统文件管理器中显示',
          onClick: () => menus.openDirectoryInFileManager(drive.path, ''),
        })
      }
      if (menus && typeof menus.openTerminalHere === 'function') {
        sysItems.push({
          id: 'drive.terminal',
          label: '在此处打开 PowerShell',
          onClick: () => menus.openTerminalHere(drive.path),
        })
      }
      if (sysItems.length > 0) items.push({ separator: true }, ...sysItems)
      patch({
        menu: {
          x: Number(event && event.clientX) || 12,
          y: Number(event && event.clientY) || 40,
          items,
          surfaceKind: 'desktop-drives',
        },
      })
    }

    function openMinCapMenu(event, win) {
      if (!event || !win) return
      event.preventDefault()
      event.stopPropagation()
      const rect =
        event.currentTarget && typeof event.currentTarget.getBoundingClientRect === 'function'
          ? event.currentTarget.getBoundingClientRect()
          : null
      patch({
        menu: {
          x: event.clientX,
          y: event.clientY,
          items: [
            {
              label: '还原窗口',
              onClick: () => {
                if (restoreMinimizedWindow) restoreMinimizedWindow(win.id, rect)
              },
            },
            {
              label: '关闭窗口',
              onClick: () => {
                if (closeWindow) closeWindow(win.id)
              },
            },
          ],
        },
      })
    }

    const effectiveAppearance = snapshot.effectiveAppearance === 'light' ? 'light' : 'dark'
    const effectiveReducedMotion = Boolean(snapshot.effectiveReducedMotion)
    const brightWallpaper = Boolean(snapshot.brightWallpaper)

    return h(
      'div',
      {
        ref: rootElRef,
        className: 'fm-root ' + wallpaperView.wallClass,
        style: wallpaperView.style,
        'data-fm-theme': snapshot.wmTheme === 'glass' ? 'glass' : 'solid',
        'data-fm-appearance': effectiveAppearance,
        'data-fm-reduced-motion': effectiveReducedMotion ? '1' : '0',
        'data-fm-bright-wall': brightWallpaper ? '1' : '0',
        // Notifications and floating progress live at the root so window overflow cannot clip them.
        onClick: () => {
          if (minPopOpen) setMinPopOpen(false)
          const next = {}
          let changed = false
          if (snapshot.menu) {
            next.menu = null
            changed = true
          }
          if (snapshot.controlCenterOpen) {
            next.controlCenterOpen = false
            changed = true
          }
          if (changed) patch(next)
        },
        onContextMenu: onDesktopMenu,
      },
      h('style', { key: 'style' }, SHARED_CSS + DESKTOP_CSS + TOAST_CSS + DROP_CSS),
      h(
        'div',
        {
          className: 'fm-topbar',
          onPointerEnter: () => {
            if (onOpenOverlay) onOpenOverlay()
          },
          onDragOver: (event) => {
            if (!drag || typeof drag.isToasterDragging !== 'function' || !drag.isToasterDragging()) return
            event.preventDefault()
            if (event.dataTransfer) event.dataTransfer.dropEffect = 'link'
          },
          onDrop: (event) => {
            if (!drag || typeof drag.isToasterDragging !== 'function' || !drag.isToasterDragging()) return
            event.preventDefault()
            event.stopPropagation()
            const dragged = drag.getToasterDrag()
            drag.clearToasterDrag()
            if (dragged && dragged.toasterId && deps.onPinToasterToTopbar) {
              deps.onPinToasterToTopbar(dragged.toasterId)
            }
          },
          onContextMenu: suppressContextMenu,
        },
        h(
          'button',
          {
            type: 'button',
            className: 'fm-brand fm-brand-btn' + (snapshot.controlCenterOpen ? ' fm-on' : ''),
            'data-fm-control-center-toggle': '1',
            'aria-expanded': snapshot.controlCenterOpen ? 'true' : 'false',
            'aria-label': '控制中心',
            title: '控制中心（外观、材质、壁纸、窗口持久化、缓存、减弱动态效果、退出桌面）',
            onClick: (event) => {
              event.stopPropagation()
              if (toggleControlCenter) toggleControlCenter()
              else patch({ controlCenterOpen: !snapshot.controlCenterOpen, notifCenterOpen: false })
            },
          },
          brandLogoSvg(h, { size: 17 }),
        ),
        workspacePanel && typeof workspacePanel.WorkspaceTopbarButton === 'function'
          ? h(workspacePanel.WorkspaceTopbarButton, {
              key: 'workspace-topbar',
              workspaces: snapshot.workspaces,
              docked: snapshot.wsDocked,
              managerOpen,
              paths: snapshot.wsPaths,
              height: snapshot.wsHeight,
            })
          : null,
        minimizedWins.length > 0 ? h('span', { className: 'fm-topbar-sep', 'aria-hidden': 'true' }) : null,
        h(
          'div',
          { className: 'fm-min-tray', 'data-fm-min-tray': '1' },
          inlineMinimized.map((win) =>
            h(
              'button',
              {
                key: 'min-' + win.id,
                type: 'button',
                className: 'fm-min-cap',
                'data-fm-min-cap': win.id,
                title: `还原：${win.title || win.path || t('trash')}（右键可关闭）`,
                onClick: (event) => {
                  event.stopPropagation()
                  const rect =
                    event.currentTarget && typeof event.currentTarget.getBoundingClientRect === 'function'
                      ? event.currentTarget.getBoundingClientRect()
                      : null
                  if (restoreMinimizedWindow) restoreMinimizedWindow(win.id, rect)
                },
                onContextMenu: (event) => openMinCapMenu(event, win),
              },
              win.kind === 'trash'
                ? trashSvg(h, { full: Boolean(snapshot.trashHasItems), size: 12 })
                : folderMiniSvg(h, { size: 12 }),
              h('span', { className: 'fm-min-cap-label' }, win.title || win.path || t('trash')),
            ),
          ),
          overflowMinimized.length > 0
            ? h(
                'div',
                { className: 'fm-min-more-wrap' },
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'fm-min-more',
                    'data-fm-min-overflow': '1',
                    'aria-expanded': minPopOpen ? 'true' : 'false',
                    title: `还有 ${overflowMinimized.length} 个已最小化窗口`,
                    onClick: (event) => {
                      event.stopPropagation()
                      setMinPopOpen((prev) => !prev)
                    },
                  },
                  '+' + overflowMinimized.length,
                ),
                minPopPres.mounted
                  ? h(
                      'div',
                      {
                        className: 'fm-min-overflow-pop' + (minPopPres.closing ? ' is-closing' : ''),
                        role: 'menu',
                        onClick: (event) => event.stopPropagation(),
                      },
                      (Array.isArray(minPopPres.value) ? minPopPres.value : overflowMinimized).map((win) =>
                        h(
                          'button',
                          {
                            key: 'min-more-' + win.id,
                            type: 'button',
                            className: 'fm-min-overflow-row',
                            onClick: (event) => {
                              event.stopPropagation()
                              const rect =
                                event.currentTarget && typeof event.currentTarget.getBoundingClientRect === 'function'
                                  ? event.currentTarget.getBoundingClientRect()
                                  : null
                              setMinPopOpen(false)
                              if (restoreMinimizedWindow) restoreMinimizedWindow(win.id, rect)
                            },
                            onContextMenu: (event) => {
                              setMinPopOpen(false)
                              openMinCapMenu(event, win)
                            },
                          },
                          win.kind === 'trash'
                            ? trashSvg(h, { full: Boolean(snapshot.trashHasItems), size: 12 })
                            : folderMiniSvg(h, { size: 12 }),
                          h('span', { className: 'fm-min-overflow-title' }, win.title || win.path || t('trash')),
                        ),
                      ),
                    )
                  : null,
              )
            : null,
        ),
        h('span', { className: 'fm-spacer' }),
        snapshot.error
          ? h(
              'button',
              {
                type: 'button',
                className: 'fm-bar-btn fm-retry',
                onClick: (event) => {
                  event.stopPropagation()
                  patch({ error: null })
                },
              },
              '重试',
            )
          : null,
        toasterEnabled && toasterTopbar
          ? h(toasterTopbar.ToasterTopbar, { key: 'toaster-topbar', enabled: toasterEnabled })
          : null,
        balanceEnabled && balanceWidget
          ? h(
              'div',
              {
                key: 'balance-host',
                onPointerDown: () => {
                  if (onOpenOverlay) onOpenOverlay()
                },
                onClick: () => {
                  if (onOpenOverlay) onOpenOverlay()
                },
                onKeyDown: () => {
                  if (onOpenOverlay) onOpenOverlay()
                },
              },
              h(balanceWidget.BalanceWidget, {
                key: 'balance-widget',
                enabled: balanceEnabled,
                active: snapshot.active !== false,
              }),
            )
          : null,
        managerEnabled
          ? h(
              'button',
              {
                type: 'button',
                className: 'fm-bar-btn' + (managerOpen ? ' fm-on' : ''),
                'data-fm-workspace-manager-entry': '1',
                title: '在工作区管理器和桌面之间切换',
                onClick: (event) => {
                  event.stopPropagation()
                  toggleWorkspaceManager()
                },
              },
              workspaceManagerSvg(h, { size: 13 }),
              h('span', null, '工作区管理'),
            )
          : null,
        notificationCenterUi && typeof notificationCenterUi.NotificationCenterButton === 'function'
          ? h(notificationCenterUi.NotificationCenterButton, {
              key: 'notif-center-btn',
              open: Boolean(snapshot.notifCenterOpen),
              pendingItems: livePendingItems,
              toasterNotifications: (snapshot.toaster && snapshot.toaster.notifications) || [],
              aiReplyNotifications: snapshot.aiReplyNotifications || [],
              prismProgress: snapshot.prismProgress || null,
              gazetteNotices: snapshot.gazetteNotices || [],
            })
          : null,
      ),
      h(
        'div',
        {
          className: 'fm-canvas' + (wmEntering ? ' is-wm-entering' : wmPres.closing ? ' is-wm-returning' : ''),
          ref: canvasRef,
          onPointerDown: (event) => {
            if (event.button !== 0) return
            // Ignore React-bubbled portal events (e.g. ImageLightbox / dialogs on document.body).
            if (
              event.currentTarget &&
              typeof event.currentTarget.contains === 'function' &&
              event.target &&
              !event.currentTarget.contains(event.target)
            ) {
              return
            }
            // Blank desktop only: pressing an icon, drive bar, window or modal must keep its
            // own behaviour.
            if (
              event.target &&
              event.target.closest &&
              event.target.closest(
                '.fm-item, .fm-stack-item, .fm-stack-open-head, .fm-win, .fm-wm, .fm-drives, .fm-ws, .fm-toaster-float-win, .fm-sidechat-float, .fm-sidechat-bubble, .fm-sidechat-menu, .fm-upstream-float, .fm-upstream-sel-bar, .fm-upstream-diag-backdrop, .fm-preview-upstream-pop, .fm-nc-col, .fm-file-ops, [role="dialog"], [aria-modal="true"], .fm-ai-lightbox-backdrop',
              )
            )
              return
            const canvas = event.currentTarget
            marquee.start(event, () => document.querySelector('.fm-grid') || canvas, null, 'under-windows')
          },
          onDragOverCapture: (event) => {
            if (drag && typeof drag.isToasterDragging === 'function' && drag.isToasterDragging()) {
              if (dropCell) setDropCell(null)
              return
            }
            const target = event && event.target
            if (
              target &&
              typeof target.closest === 'function' &&
              target.closest(
                '.fm-win, .fm-wm, .fm-toaster-float-win, .fm-sidechat-float, .fm-sidechat-bubble, .fm-sidechat-menu, .fm-upstream-float, .fm-upstream-sel-bar, .fm-upstream-diag-backdrop, .fm-drives, .fm-ws',
              )
            ) {
              if (dropCell) setDropCell(null)
              return
            }
            const dirItem =
              target && typeof target.closest === 'function' ? target.closest('.fm-item[data-fm-dir="1"]') : null
            if (dirItem && typeof dirItem.getAttribute === 'function') {
              const dirPath = dirItem.getAttribute('data-fm-flip-key') || dirItem.getAttribute('title') || ''
              if (dirPath && drag && typeof drag.blocked === 'function' && !drag.blocked(dirPath)) {
                if (dropCell) setDropCell(null)
              }
            }
          },
          onDragOver: (event) => {
            if (drag && typeof drag.isToasterDragging === 'function' && drag.isToasterDragging()) return
            const hasInternal = Boolean(drag && !drag.isEmpty())
            const isExt = isExternalFileDrag(event, hasInternal)
            if (!hasInternal && !isExt) return
            // Windows, floating toaster windows, drive bar and workspace dock handle their own drops.
            if (
              event.target &&
              event.target.closest &&
              event.target.closest(
                '.fm-win, .fm-wm, .fm-toaster-float-win, .fm-sidechat-float, .fm-sidechat-bubble, .fm-sidechat-menu, .fm-upstream-float, .fm-upstream-sel-bar, .fm-upstream-diag-backdrop, .fm-drives, .fm-ws, .fm-nc-col, .fm-file-ops',
              )
            )
              return
            event.preventDefault()
            if (isExt) {
              if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
              return
            }
            const internal = isInternalDesktopDrag()
            const nextCell = computeDropCell(event, internal)
            if (!dropCell || dropCell.col !== nextCell.col || dropCell.row !== nextCell.row) {
              setDropCell(nextCell)
            }
            if (internal) {
              if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
              if (typeof drag.hideTip === 'function') drag.hideTip()
              return
            }
            if (typeof drag.markDesktopTip === 'function' && drag.markDesktopTip()) {
              drag.showTipAt(drag.getOriginFrame() || event.currentTarget, '桌面')
            }
          },
          onDragLeave: (event) => {
            const related = event && event.relatedTarget
            if (
              related &&
              event.currentTarget &&
              typeof event.currentTarget.contains === 'function' &&
              event.currentTarget.contains(related)
            ) {
              return
            }
            setDropCell(null)
            if (drag && typeof drag.hideTip === 'function') drag.hideTip()
          },
          onDrop: (event) => {
            setDropCell(null)
            if (drag && typeof drag.hideTip === 'function') drag.hideTip()
            if (!basePath) return
            // Windows, manager view, floating toaster windows, drive bar and workspace dock are not desktop drop targets.
            if (
              event.target &&
              event.target.closest &&
              event.target.closest(
                '.fm-win, .fm-wm, .fm-toaster-float-win, .fm-sidechat-float, .fm-sidechat-bubble, .fm-sidechat-menu, .fm-upstream-float, .fm-upstream-sel-bar, .fm-upstream-diag-backdrop, .fm-drives, .fm-ws, .fm-nc-col, .fm-file-ops',
              )
            )
              return
            const hasInternal = Boolean(drag && !drag.isEmpty())
            if (isExternalFileDrag(event, hasInternal) && onExternalDrop) {
              event.preventDefault()
              event.stopPropagation()
              onExternalDrop(basePath, event)
              return
            }
            if (!hasInternal) return
            event.preventDefault()
            event.stopPropagation()
            const internal = isInternalDesktopDrag()
            if (internal && onMoveDesktopItems) {
              const cell = computeDropCell(event, true)
              const paths = currentDragPaths().slice()
              const anchorPath =
                typeof drag.getAnchorPath === 'function' ? drag.getAnchorPath() || paths[0] || '' : paths[0] || ''
              onMoveDesktopItems({
                paths,
                anchorPath,
                targetCol: cell.col,
                targetRow: cell.row,
                gridSize: capacity,
              })
              if (typeof drag.reset === 'function') drag.reset()
              return
            }
            if (onPrepareExternalDesktopDrop) {
              const cell = computeDropCell(event, false)
              onPrepareExternalDesktopDrop({
                paths: currentDragPaths().slice(),
                targetCol: cell.col,
                targetRow: cell.row,
                gridSize: capacity,
              })
            }
            drag.dropInto(basePath, event)
          },
        },
        showDesktopCanvas ? desktopCanvas() : null,
        wmPres.mounted
          ? h(workspaceManager.WorkspaceManager, {
              key: 'workspace-manager',
              snapshot,
              renderSlot: props.renderSlot,
              closing: wmPres.closing,
            })
          : null,
      ),
      fileOpOverlay
        ? h(fileOpOverlay.FileOpOverlay, {
            key: 'file-ops',
            jobs: snapshot.fileOps || [],
            toasts: snapshot.toasts || [],
            notifCenterOpen: Boolean(snapshot.notifCenterOpen),
            floatingPendingItems: livePendingItems,
            snoozedPendingKeys: snapshot.snoozedPendingKeys || [],
            renderFloatingPending:
              notificationCenterUi && typeof notificationCenterUi.FloatingPendingCard === 'function'
                ? (item) => h(notificationCenterUi.FloatingPendingCard, { key: item.id, item })
                : null,
            prismProgressNode,
            onCancel: onCancelFileOp,
            onActivate: onActivateFileOp,
            onDismiss:
              onDismissFileOp ||
              ((uid) => {
                patch({
                  fileOps: (getState().fileOps || []).filter((item) => !item || item.jobId !== uid),
                  toasts: (getState().toasts || []).filter((item) => !item || item.id !== uid),
                })
              }),
            onHoverPause: onHoverPauseNotif,
            keepMounted: Boolean(notificationCenterUi),
          })
        : null,
      controlCenterUi && typeof controlCenterUi.ControlCenterPopover === 'function'
        ? h(controlCenterUi.ControlCenterPopover, {
            key: 'control-center-popover',
            open: Boolean(snapshot.controlCenterOpen),
            appearance: snapshot.appearance || 'dark',
            effectiveAppearance,
            wmTheme: snapshot.wmTheme === 'glass' ? 'glass' : 'solid',
            wallpaperConfig,
            brightWallpaper,
            persistWindows: snapshot.persistWindows !== false,
            cacheStats: snapshot.cacheStats || null,
            cacheClearing: Boolean(snapshot.cacheClearing),
            effectiveReducedMotion,
            debug: Boolean(snapshot.debug),
          })
        : null,
      wallpaperPanel && typeof wallpaperPanel.WallpaperControl === 'function'
        ? h(wallpaperPanel.WallpaperControl, {
            key: 'wallpaper-control',
            open: Boolean(snapshot.wallpaperPanelOpen),
            hideTrigger: true,
            config: wallpaperConfig,
            customItems: snapshot.customWallpapers || [],
          })
        : null,
      notificationCenterUi && typeof notificationCenterUi.NotificationCenterDrawer === 'function'
        ? h(notificationCenterUi.NotificationCenterDrawer, {
            key: 'notif-center-drawer',
            open: Boolean(snapshot.notifCenterOpen),
            snapshot,
          })
        : null,
      sidechatFloatLayer && Array.isArray(snapshot.sidechatFloats) && snapshot.sidechatFloats.length > 0
        ? h(sidechatFloatLayer.SidechatFloatLayer, {
            key: 'sidechat-floats',
            floats: snapshot.sidechatFloats,
            isGlass: snapshot.wmTheme === 'glass',
            isLight: effectiveAppearance === 'light',
            hidden: Boolean(managerOpen),
          })
        : null,
      !managerOpen && sidechatBubbleUi && snapshot.sidechatBubble
        ? h(sidechatBubbleUi.SidechatBubble, {
            key: 'sidechat-bubble',
            bubble: snapshot.sidechatBubble,
            isGlass: snapshot.wmTheme === 'glass',
            isLight: effectiveAppearance === 'light',
            onSubmit: sidechatActions && sidechatActions.submitBubble,
            onSelectHistory: sidechatActions && sidechatActions.selectBubbleHistory,
            onClose: sidechatActions && sidechatActions.closeBubble,
          })
        : null,
      !managerOpen && sidechatBubbleUi && snapshot.sidechatHistoryMenu
        ? h(sidechatBubbleUi.SidechatHistoryPopover, {
            key: 'sidechat-history-menu',
            menu: Object.assign({}, snapshot.sidechatHistoryMenu, {
              openSessionIds: (snapshot.sidechatFloats || []).map((f) => f && f.sessionId).filter(Boolean),
            }),
            isGlass: snapshot.wmTheme === 'glass',
            isLight: effectiveAppearance === 'light',
            onToggleScope: sidechatActions && sidechatActions.toggleHistoryScope,
            onSelectSession: sidechatActions && sidechatActions.selectHistoryRow,
            onDeleteSingle: sidechatActions && sidechatActions.deleteSingle,
            onDeleteAll: sidechatActions && sidechatActions.confirmDeleteAll,
            onClose: sidechatActions && sidechatActions.closeHistoryMenu,
          })
        : null,
      !managerOpen && heldPopoverUi && snapshot.heldPopover
        ? h(heldPopoverUi.HeldPopoverHost, {
            key: 'held-popover',
            popover: snapshot.heldPopover,
            items: snapshot.heldMessages,
            undo: snapshot.heldUndo,
          })
        : null,
      !managerOpen && heldPopoverUi && !snapshot.heldPopover && snapshot.heldUndo
        ? h(heldPopoverUi.HeldUndoToastHost, {
            key: 'held-undo-toast',
            undo: snapshot.heldUndo,
          })
        : null,
      menuPres.mounted && menuPres.value
        ? h(uiDialogs.ContextMenu, {
            menu: menuPres.value,
            actions: menuPres.value.items || [],
            closing: menuPres.closing,
          })
        : null,
      snapshot.phaseOverlay && snapshot.phaseOverlay.phase && phaseOverlayHost
        ? h(phaseOverlayHost.PhaseOverlayHost, {
            key: 'phase-overlay',
            overlay: snapshot.phaseOverlay,
            onChange: (next) => patch({ phaseOverlay: next }),
            onClose: () => patch({ phaseOverlay: null }),
          })
        : null,
      spineCalloutHost
        ? h(spineCalloutHost.BookmarkSpineCalloutHost, { key: 'spine-callout-host', hidden: Boolean(managerOpen) })
        : !managerOpen && snapshot.spineCallout
          ? renderBookmarkSpineCallout(h, snapshot.spineCallout)
          : null,
      snapshot.dialog ? h(uiDialogs.DialogHost, { dialog: snapshot.dialog }) : null,
      toasterPopItems.length > 0 && toasterPopover
        ? toasterPopItems.map((entry) => {
            const { pop, targetToaster, summary, tState, targetWin } = entry.value
            return h(toasterPopover.ToasterPopover, {
              key: entry.instanceKey,
              toaster: targetToaster,
              summary,
              batches: tState.batches || [],
              notifications: tState.notifications || [],
              anchorRect: pop.anchorRect || null,
              side: pop.side || 'right',
              preferDownward: Boolean(pop.preferDownward),
              initialTab: pop.initialTab || '',
              fromTopbar: Boolean(pop.fromTopbar),
              workspaceKey: pop.workspaceKey || '',
              initialScopeKey: pop.initialScopeKey || '',
              focusPending: Boolean(pop.focusPending),
              win: targetWin || null,
              closing: entry.closing,
              onClose: onCloseToasterPopover || (() => patch({ toasterPopover: null })),
            })
          })
        : null,
      toasterManager && snapshot.toasterManager && snapshot.toasterManager.open
        ? h(toasterManager.ToasterManagerModal, { modal: snapshot.toasterManager })
        : null,
      toasterWizard && snapshot.toasterWizard && snapshot.toasterWizard.open
        ? h(toasterWizard.ToasterWizardModal, { modal: snapshot.toasterWizard })
        : null,
      toasterWheel
        ? h(toasterWheel.ToasterWheel, {
            key: 'toaster-wheel',
            enabled: Boolean(snapshot.info && snapshot.info.toaster === true),
          })
        : null,
      prismPreflightModal && snapshot.prismPreflight && snapshot.prismPreflight.open
        ? h(prismPreflightModal.PrismPreflightModal, { key: 'prism-preflight-modal' })
        : null,
      prismPitchModal && snapshot.prismPitch && snapshot.prismPitch.open
        ? h(prismPitchModal.GazettePitchModal, { key: 'prism-pitch-modal' })
        : null,
      prismSettingsModal && snapshot.prismSettings && snapshot.prismSettings.open
        ? h(prismSettingsModal.PrismSettingsModal, { key: 'prism-settings-modal' })
        : null,
      Boolean(snapshot.info && snapshot.info.upstream) &&
        upstreamBoardFloatLayer &&
        Array.isArray(snapshot.upstreamFloats) &&
        snapshot.upstreamFloats.length > 0
        ? h(upstreamBoardFloatLayer.UpstreamBoardFloatLayer, {
            key: 'upstream-board-floats',
            floats: snapshot.upstreamFloats,
            isGlass: snapshot.wmTheme === 'glass',
            isLight: effectiveAppearance === 'light',
            hidden: Boolean(managerOpen),
          })
        : null,
      Boolean(snapshot.info && snapshot.info.upstream) &&
        !managerOpen &&
        upstreamSelectionBar &&
        snapshot.upstreamSelectionBar
        ? h(upstreamSelectionBar.UpstreamSelectionBar, {
            key: 'upstream-selection-bar',
            bar: snapshot.upstreamSelectionBar,
            onStartTrace: (anchor, originPrompt) => {
              patch({ upstreamSelectionBar: null })
              if (upstreamClient) {
                upstreamClient
                  .startBoard(Object.assign({}, anchor, { originPrompt: originPrompt || '' }))
                  .catch(() => {})
              }
            },
            onClose: () => patch({ upstreamSelectionBar: null }),
          })
        : null,
      Boolean(snapshot.info && snapshot.info.upstream) &&
        upstreamDiagModal &&
        snapshot.upstreamDiag &&
        snapshot.upstreamDiag.open
        ? h(upstreamDiagModal.UpstreamDiagModal, {
            key: 'upstream-diag-modal',
            diag: snapshot.upstreamDiag,
          })
        : null,
      aiUsageLedgerModal && snapshot.aiUsageLedger && snapshot.aiUsageLedger.open
        ? h(aiUsageLedgerModal.AiUsageLedgerModal, {
            key: 'ai-usage-ledger-modal',
            initialKind: snapshot.aiUsageLedger.initialKind || 'all',
          })
        : null,
    )
  }

  if (!ErrorBoundary) {
    return { Desktop }
  }
  function GuardedDesktop(props) {
    return h(ErrorBoundary, { scope: 'desktop-root' }, h(Desktop, props))
  }
  return { Desktop: GuardedDesktop }
}

// Unified Collapsible Toaster & File Dock Rail (v5 — Apple Scheme 3 Narrow Icon Dock):
// - Narrow icon-first dock (`56 / 98 / 140px` for 1/2/3 cols, `24px` collapsed) with 36x36 Apple squircles
//   and monochrome linear SVGs, zero per-card backdrop-filter, active-only circular LEDs (zero gray dot on idle),
//   and 11px frosted-glass (`7.5px` scaled) unread badges.
// - Top setting row: 1-col shows 3 ghost SVG buttons (grid/gear/collapse); 2/3-col adds muted `面包机` title;
//   file drag morphs the setting row in-place into amber `⊞` All-Cards hover drop slot (220ms).
// - Lower File Dock: 1-col header directly exposes linear SVG History (`🕒`) & Sort (`⇅`) buttons (no text label),
//   morphing into blue `📌` Pin-to-Dock drop slot during file drag; 34x34 icon-only tiles show a 5px blue pin dot
//   (shifted to bottom-left when a top-left Prism badge is present) + 14x14 top-right hover `×` unpin button.
// - Passive frosted hover callout pill (`pointer-events: none`) & 1-col drag floating compatible name tags.
// Zero module-level mutable state.
import { createWorkspaceFolders } from '../files/workspace-folders.js'
import { resolveAppliedLensesForPath } from '../prism/state.js'
import { useFlipList } from '../ui/flip-motion.js'
import { notifyOverlayScrollbarHide } from '../ui/overlay-scrollbar.js'
import { usePresence } from '../ui/presence.js'
import { attachWindowPointerDrag } from './float-bounds.js'
import { renderWatchedFolderGlyph } from './folder-badges.js'
import { renderToasterChromeSvg, renderToasterGlyph } from './icons.js'
import {
  DOCK_REORDER_COOLDOWN_MS,
  TOASTER_LED_SPECS,
  cardMatchesExtensions,
  clampRailColumns,
  combinedDockItems,
  dockHistoryItems,
  folderWatchersForPath,
  hasAutoSchedule,
  isSurfaceHidden,
  leafDirLabel,
  normalizeRailSide,
  railWidthForColumns,
  reorderIds,
  resolveDraggedToaster,
  resolveToasterLedAndStatus,
  shouldAcceptDockSwap,
  squircleBackground,
  toasterAccentInk,
  toasterAcceptsFilePath,
} from './state.js'

function renderLedDot(h, ledState, sizePx = 8) {
  if (!ledState || ledState === 'idle') return null
  const spec = TOASTER_LED_SPECS[ledState]
  if (!spec) return null
  const animCls = spec.blink === 'fast' ? ' is-fast' : spec.blink === 'pulse' ? ' is-pulse' : ''
  const shadow =
    spec.glow && spec.glow !== 'none'
      ? `0 0 0 2px var(--fm-rail-cutout, rgba(20,22,30,.88)), 0 0 7px ${spec.glow}`
      : '0 0 0 2px var(--fm-rail-cutout, rgba(20,22,30,.88))'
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

/**
 * Shared live FLIP drag-to-reorder hook reused by both Toaster cards (always enabled)
 * and File Dock tiles (toggled via sortMode). Enforces swap cooldown, optional partition
 * rules (`canSwap`), smooth FLIP animation via `useFlipList`, and commit/cancel cleanup.
 */
function useLiveFlipReorder(opts) {
  const React = opts.React
  const baseItems = Array.isArray(opts.items) ? opts.items : []
  const containerRef = opts.containerRef
  const enabled = opts.enabled !== false
  const canSwap = typeof opts.canSwap === 'function' ? opts.canSwap : () => true
  const onCommit = typeof opts.onCommit === 'function' ? opts.onCommit : () => {}

  const [draggingId, setDraggingId] = React.useState('')
  const [previewOrderIds, setPreviewOrderIds] = React.useState(null)
  const draggingIdRef = React.useRef('')
  const previewOrderRef = React.useRef(null)
  const initialOrderRef = React.useRef(null)
  const lastSwapAtRef = React.useRef(0)
  const lastSwapTargetRef = React.useRef('')

  const orderedItems = React.useMemo
    ? React.useMemo(() => {
        if (!Array.isArray(previewOrderIds) || previewOrderIds.length === 0) return baseItems
        const byId = new Map(baseItems.map((item) => [item.id, item]))
        const out = []
        for (const id of previewOrderIds) {
          const found = byId.get(id)
          if (found) {
            out.push(found)
            byId.delete(id)
          }
        }
        for (const rest of byId.values()) out.push(rest)
        return out
      }, [baseItems, previewOrderIds])
    : baseItems

  const orderSignature = orderedItems.map((item) => item.id).join('|')

  useFlipList({
    React,
    containerRef,
    orderSignature,
    contextKey: String(opts.contextKey || ''),
    axis: 'both',
    disabled: Boolean(opts.disabledFlip),
  })

  function reset() {
    draggingIdRef.current = ''
    setDraggingId('')
    setPreviewOrderIds(null)
    previewOrderRef.current = null
    initialOrderRef.current = null
    lastSwapAtRef.current = 0
    lastSwapTargetRef.current = ''
  }

  function start(id) {
    if (!enabled || !id) return
    const initialIds = baseItems.map((it) => it.id)
    lastSwapAtRef.current = 0
    lastSwapTargetRef.current = ''
    draggingIdRef.current = id
    initialOrderRef.current = initialIds
    previewOrderRef.current = initialIds
    setDraggingId(id)
    setPreviewOrderIds(initialIds)
  }

  function dragOverTarget(targetId) {
    const activeId = draggingIdRef.current || draggingId
    if (!enabled || !activeId || !targetId || activeId === targetId) return false
    const byId = new Map(baseItems.map((it) => [it.id, it]))
    const fromItem = byId.get(activeId)
    const toItem = byId.get(targetId)
    if (!fromItem || !toItem || !canSwap(fromItem, toItem)) return false
    const nowTs = Date.now()
    if (
      !shouldAcceptDockSwap({
        now: nowTs,
        lastSwapAt: lastSwapAtRef.current,
        lastTargetId: lastSwapTargetRef.current,
        targetId,
        cooldownMs: DOCK_REORDER_COOLDOWN_MS,
      })
    ) {
      return true
    }
    const currentIds = previewOrderRef.current || baseItems.map((it) => it.id)
    const nextIds = reorderIds(currentIds, activeId, targetId)
    if (nextIds.join('|') !== currentIds.join('|')) {
      lastSwapAtRef.current = nowTs
      lastSwapTargetRef.current = targetId
      previewOrderRef.current = nextIds
      setPreviewOrderIds(nextIds)
    }
    return true
  }

  function commit(fallbackTargetId) {
    const activeId = draggingIdRef.current || draggingId
    if (!activeId) return false
    const initial = initialOrderRef.current || baseItems.map((it) => it.id)
    let nextIds = previewOrderRef.current || initial
    if (fallbackTargetId && fallbackTargetId !== activeId && nextIds.join('|') === initial.join('|')) {
      const byId = new Map(baseItems.map((it) => [it.id, it]))
      const fromItem = byId.get(activeId)
      const toItem = byId.get(fallbackTargetId)
      if (fromItem && toItem && canSwap(fromItem, toItem)) {
        nextIds = reorderIds(nextIds, activeId, fallbackTargetId)
      }
    }
    const changed = Array.isArray(nextIds) && nextIds.length > 0 && nextIds.join('|') !== initial.join('|')
    reset()
    if (changed) onCommit(nextIds)
    return true
  }

  return {
    draggingId,
    isDragging: () => Boolean(draggingIdRef.current || draggingId),
    items: orderedItems,
    start,
    dragOverTarget,
    commit,
    cancel: reset,
  }
}

export function createToasterRail(deps) {
  const h = deps.h
  const React = deps.React
  const createPortal = typeof deps.createPortal === 'function' ? deps.createPortal : null
  const getState = deps.getState
  const patch = deps.patch
  const drag = deps.drag
  const icons = deps.icons
  const toasterClient = deps.toasterClient
  const liveStream = deps.liveStream || null
  const prismIconCache = deps.prismIconCache || null
  const prismLensRegistry = deps.prismLensRegistry || null
  const prismClient = deps.prismClient || null
  const workspaceFolders =
    deps.workspaceFolders && typeof deps.workspaceFolders.rootForEntry === 'function'
      ? deps.workspaceFolders
      : createWorkspaceFolders({ getState })

  function ToasterRail(props) {
    const win = props.win
    const state = getState()
    const isGlass = state.wmTheme === 'glass'
    const isLight = state.effectiveAppearance === 'light'
    const toasterState = state.toaster || {}
    const railPrefs = (toasterState.placements && toasterState.placements.railPrefs) || {
      columns: 1,
      side: 'right',
      collapsed: false,
      splitRatio: 0.62,
      soundMuted: false,
    }
    const columns = clampRailColumns(railPrefs.columns)
    const side = normalizeRailSide(railPrefs.side)
    const isOverlay = Boolean(props && props.narrowOverlay)
    const collapsed = Boolean(railPrefs.collapsed) || Boolean(isOverlay && props && props.narrowCollapsed)
    const wsKey = toasterClient.resolveWorkspaceKey(win)
    const dockKey = typeof toasterClient.resolveDockKey === 'function' ? toasterClient.resolveDockKey(win) : wsKey
    const openPop = state.toasterPopover || null

    // Keep slots 0..9 aligned with existing unit-test hooks (`slot 3 = windowDragging`, `slot 6 = allCardsOpen`).
    const [dragOverToasterId, setDragOverToasterId] = React.useState('')
    const [pinDropOver, setPinDropOver] = React.useState(false)
    const [folderDropOverId, setFolderDropOverId] = React.useState('')
    const [windowDragging, setWindowDragging] = React.useState(false)
    const [sortMode, setSortMode] = React.useState(false)
    const [splitRatio, setSplitRatio] = React.useState(() => Number(railPrefs.splitRatio) || 0.62)
    const [allCardsOpen, setAllCardsOpen] = React.useState(false)
    const [allCardsCoords, setAllCardsCoords] = React.useState({ left: 16, top: 48 })
    const [allCardsHeadOver, setAllCardsHeadOver] = React.useState(false)
    const [, setStreamTick] = React.useState(0)
    const allCardsPres = usePresence(React, allCardsOpen && !collapsed, 135)
    const expandedPres = usePresence(React, !collapsed, 155)
    const [hoverCallout, setHoverCallout] = React.useState(null)
    const railInitialOpenRef = React.useRef(!collapsed)
    const railHasExpandedRef = React.useRef(!collapsed)
    if (collapsed) railInitialOpenRef.current = false
    else railHasExpandedRef.current = true

    const railRef = React.useRef(null)
    const toasterGridRef = React.useRef(null)
    const dockGridRef = React.useRef(null)
    const allDrawerRef = React.useRef(null)
    const hoverExpandTimerRef = React.useRef(0)
    const allCardsHoverTimerRef = React.useRef(0)
    const dragDoneTimerRef = React.useRef(0)
    const allCardsAutoOpenedRef = React.useRef(false)
    const winIdRef = React.useRef(String((win && win.id) || ''))
    winIdRef.current = String((win && win.id) || '')
    const splitCleanupRef = React.useRef(null)
    const prevStreamSigRef = React.useRef('')
    const railCardsRef = React.useRef([])
    const prevRailLayoutSigRef = React.useRef(`${collapsed ? 1 : 0}|${columns}|${side}`)
    const hideStageScrollbars = () => {
      const railEl = railRef.current
      if (!railEl) return
      const stageEl =
        (typeof railEl.closest === 'function' && railEl.closest('.fm-file-stage')) || railEl.parentElement || railEl
      notifyOverlayScrollbarHide(stageEl)
    }
    if (React && typeof React.useLayoutEffect === 'function') {
      React.useLayoutEffect(() => {
        const nextSig = `${collapsed ? 1 : 0}|${columns}|${side}`
        if (prevRailLayoutSigRef.current === nextSig) return
        prevRailLayoutSigRef.current = nextSig
        hideStageScrollbars()
      }, [collapsed, columns, side])
    }

    const toasters = Array.isArray(toasterState.toasters) ? toasterState.toasters : []
    const allActiveToasters = toasters
      .filter((t) => t && !t.archived && !isSurfaceHidden(t, 'rail'))
      .slice()
      .sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0))
    const isCardRailPinned = (t) => (t && t.railPinned !== undefined ? Boolean(t.railPinned) : Boolean(t && t.pinned))
    const baseRailCards = allActiveToasters.filter(isCardRailPinned)
    const hiddenCards = allActiveToasters.filter((t) => !isCardRailPinned(t))

    const summaryMap = (toasterState.activeSummary && toasterState.activeSummary.byToaster) || {}
    const baseDockItems = combinedDockItems(toasterState.dock, true, dockKey)
    const dockHistory = dockHistoryItems(toasterState.dock, 7)

    // Shared live FLIP drag-reorder reused by Toaster cards (always on) and Dock tiles (sortMode)
    const cardReorder = useLiveFlipReorder({
      React,
      items: baseRailCards,
      containerRef: toasterGridRef,
      contextKey: String(columns) + '|' + String(side),
      enabled: true,
      disabledFlip: collapsed || baseRailCards.length === 0,
      onCommit: (nextRailIds) => {
        const fullOrder = nextRailIds.concat(hiddenCards.map((t) => t.id))
        if (typeof toasterClient.reorderRail === 'function') {
          toasterClient.reorderRail(fullOrder, win)
        } else {
          toasterClient.updatePlacement({ op: 'reorder', orderedIds: fullOrder }, win)
        }
      },
    })
    const railCards = cardReorder.items
    railCardsRef.current = railCards
    const draggingCardId = cardReorder.draggingId

    const dockColumns = Math.max(1, Math.min(columns, Math.max(1, baseDockItems.length)))
    const dockReorder = useLiveFlipReorder({
      React,
      items: baseDockItems,
      containerRef: dockGridRef,
      contextKey: String(dockKey || '') + '|' + String(dockColumns) + '|' + String(side),
      enabled: sortMode,
      disabledFlip: collapsed || baseDockItems.length === 0,
      canSwap: (fromItem, toItem) => Boolean(fromItem && fromItem.pinned) === Boolean(toItem && toItem.pinned),
      onCommit: (nextIds) => {
        toasterClient.dockOp({ op: 'reorder', orderIds: nextIds }, win)
      },
    })
    const dockItems = dockReorder.items
    const draggingDockId = dockReorder.draggingId

    React.useEffect(() => {
      toasterClient.refresh({ workspaceKey: wsKey }).catch(() => {})
    }, [wsKey])

    React.useEffect(() => {
      if (!liveStream) return undefined
      const computeSig = () =>
        railCardsRef.current.map((c) => `${c.id}:${liveStream.getCardActivity(c.id) || ''}`).join('|')
      prevStreamSigRef.current = computeSig()
      return liveStream.subscribe(() => {
        const nextSig = computeSig()
        if (nextSig === prevStreamSigRef.current) return
        prevStreamSigRef.current = nextSig
        setStreamTick((n) => (n + 1) % 100000)
      })
    }, [liveStream])

    React.useEffect(
      () => () => {
        if (typeof splitCleanupRef.current === 'function') {
          splitCleanupRef.current()
          splitCleanupRef.current = null
        }
      },
      [],
    )

    React.useEffect(() => {
      if (Number.isFinite(Number(railPrefs.splitRatio))) {
        setSplitRatio(Number(railPrefs.splitRatio))
      }
    }, [railPrefs.splitRatio])

    React.useEffect(() => {
      const isMyFilePanelDragActive = () => {
        if (!drag || drag.isEmpty()) return false
        if (typeof drag.isToasterDragging === 'function' && drag.isToasterDragging()) return false
        if (typeof drag.isWheelLatched === 'function' && drag.isWheelLatched()) return false
        if (typeof drag.getActiveFilePanelWinId === 'function') {
          return Boolean(winIdRef.current) && drag.getActiveFilePanelWinId() === winIdRef.current
        }
        return true
      }
      const clearDragState = () => {
        setWindowDragging(false)
        setDragOverToasterId('')
        setPinDropOver(false)
        setFolderDropOverId('')
        setAllCardsHeadOver(false)
        setHoverCallout(null)
        cardReorder.cancel()
        dockReorder.cancel()
        if (hoverExpandTimerRef.current) {
          clearTimeout(hoverExpandTimerRef.current)
          hoverExpandTimerRef.current = 0
        }
        if (allCardsHoverTimerRef.current) {
          clearTimeout(allCardsHoverTimerRef.current)
          allCardsHoverTimerRef.current = 0
        }
        if (allCardsAutoOpenedRef.current) {
          allCardsAutoOpenedRef.current = false
          setAllCardsOpen(false)
        }
      }
      const scheduleDragDone = () => {
        if (dragDoneTimerRef.current) clearTimeout(dragDoneTimerRef.current)
        dragDoneTimerRef.current = setTimeout(() => {
          dragDoneTimerRef.current = 0
          clearDragState()
        }, 0)
      }
      const syncActiveState = () => {
        if (isMyFilePanelDragActive()) {
          if (dragDoneTimerRef.current) {
            clearTimeout(dragDoneTimerRef.current)
            dragDoneTimerRef.current = 0
          }
          setWindowDragging(true)
        } else if (drag && !drag.isEmpty()) {
          clearDragState()
        } else {
          scheduleDragDone()
        }
      }
      if (isMyFilePanelDragActive()) setWindowDragging(true)
      const hasScopedHover = Boolean(drag && typeof drag.subscribeFilePanelHover === 'function')
      const unsubHover = hasScopedHover ? drag.subscribeFilePanelHover(syncActiveState) : () => {}
      const unsub =
        drag && typeof drag.subscribe === 'function'
          ? drag.subscribe((active) => {
              if (!active) {
                scheduleDragDone()
              } else if (!hasScopedHover) {
                syncActiveState()
              }
            })
          : () => {}
      if (typeof document === 'undefined') {
        return () => {
          unsubHover()
          unsub()
        }
      }
      const onBubbleDragStart = () => {
        if (isMyFilePanelDragActive()) {
          if (dragDoneTimerRef.current) {
            clearTimeout(dragDoneTimerRef.current)
            dragDoneTimerRef.current = 0
          }
          setWindowDragging(true)
        }
      }
      document.addEventListener('dragstart', onBubbleDragStart, false)
      document.addEventListener('dragend', scheduleDragDone, false)
      document.addEventListener('drop', scheduleDragDone, false)
      return () => {
        unsubHover()
        unsub()
        document.removeEventListener('dragstart', onBubbleDragStart, false)
        document.removeEventListener('dragend', scheduleDragDone, false)
        document.removeEventListener('drop', scheduleDragDone, false)
        if (hoverExpandTimerRef.current) clearTimeout(hoverExpandTimerRef.current)
        if (allCardsHoverTimerRef.current) clearTimeout(allCardsHoverTimerRef.current)
        if (dragDoneTimerRef.current) clearTimeout(dragDoneTimerRef.current)
      }
    }, [])

    React.useEffect(() => {
      if (!allCardsOpen || typeof document === 'undefined') return undefined
      const onDown = (event) => {
        const target = event && event.target
        if (allDrawerRef.current && allDrawerRef.current.contains && allDrawerRef.current.contains(target)) return
        if (target && typeof target.closest === 'function' && target.closest('[data-fm-toaster-all-cards-trigger]')) {
          return
        }
        allCardsAutoOpenedRef.current = false
        setAllCardsOpen(false)
      }
      const onKey = (event) => {
        if (event && event.key === 'Escape') {
          event.stopPropagation()
          allCardsAutoOpenedRef.current = false
          setAllCardsOpen(false)
        }
      }
      document.addEventListener('pointerdown', onDown, true)
      document.addEventListener('keydown', onKey, true)
      return () => {
        document.removeEventListener('pointerdown', onDown, true)
        document.removeEventListener('keydown', onKey, true)
      }
    }, [allCardsOpen])

    const isDockSourceDrag = Boolean(drag && typeof drag.isDockSourceDrag === 'function' && drag.isDockSourceDrag())
    const isFileDragActive = Boolean(
      windowDragging &&
      !draggingDockId &&
      !draggingCardId &&
      drag &&
      !drag.isEmpty() &&
      !(typeof drag.isToasterDragging === 'function' && drag.isToasterDragging()) &&
      !(typeof drag.isWheelLatched === 'function' && drag.isWheelLatched()),
    )
    const activeDragPaths = isFileDragActive ? drag.getSelection() : []

    const showDockSection =
      dockItems.length > 0 || dockHistory.length > 0 || (windowDragging && !draggingCardId && !isDockSourceDrag)
    const showPinDropHeader = Boolean(windowDragging && !draggingDockId && !draggingCardId && !isDockSourceDrag)

    function computeAllDrawerCoords() {
      const vw = typeof window !== 'undefined' ? window.innerWidth : 1280
      const vh = typeof window !== 'undefined' ? window.innerHeight : 720
      const drawerW = Math.min(460, vw - 24)
      const rect =
        railRef.current && typeof railRef.current.getBoundingClientRect === 'function'
          ? railRef.current.getBoundingClientRect()
          : null
      if (!rect) return { left: Math.max(12, vw - drawerW - 148), top: 48 }
      const left =
        side === 'left' ? Math.min(vw - drawerW - 12, rect.right + 10) : Math.max(12, rect.left - drawerW - 10)
      const top = Math.max(12, Math.min(vh - 260, Math.round(rect.top)))
      return { left, top }
    }

    function openAllCardsDrawer(options) {
      allCardsAutoOpenedRef.current = Boolean(options && options.autoFromDrag)
      setAllCardsCoords(computeAllDrawerCoords())
      setAllCardsOpen(true)
    }

    function openRailSettingsMenu(event) {
      event.stopPropagation()
      const rect = event.currentTarget.getBoundingClientRect()
      const items = [
        {
          label: '侧栏列数：1 列',
          checked: columns === 1,
          onClick: () => {
            hideStageScrollbars()
            toasterClient.updatePlacement({ op: 'railPrefs', columns: 1 }, win)
          },
        },
        {
          label: '侧栏列数：2 列',
          checked: columns === 2,
          onClick: () => {
            hideStageScrollbars()
            toasterClient.updatePlacement({ op: 'railPrefs', columns: 2 }, win)
          },
        },
        {
          label: '侧栏列数：3 列',
          checked: columns === 3,
          onClick: () => {
            hideStageScrollbars()
            toasterClient.updatePlacement({ op: 'railPrefs', columns: 3 }, win)
          },
        },
        { separator: true },
        {
          label: '位置：文件面板右侧',
          checked: side === 'right',
          onClick: () => {
            hideStageScrollbars()
            toasterClient.updatePlacement({ op: 'railPrefs', side: 'right' }, win)
          },
        },
        {
          label: '位置：文件面板左侧',
          checked: side === 'left',
          onClick: () => {
            hideStageScrollbars()
            toasterClient.updatePlacement({ op: 'railPrefs', side: 'left' }, win)
          },
        },
        { separator: true },
        {
          label: '完成提示音静音',
          checked: Boolean(railPrefs.soundMuted),
          onClick: () => toasterClient.updatePlacement({ op: 'railPrefs', soundMuted: !railPrefs.soundMuted }, win),
        },
        { separator: true },
        {
          label: '打开面包机管理控制台…',
          onClick: () => toasterClient.openManager({ workspaceKey: wsKey }),
        },
      ]
      patch({ menu: { x: Math.round(rect.left), y: Math.round(rect.bottom + 4), items } })
    }

    function openToasterCardMenu(event, toaster, summary) {
      event.preventDefault()
      event.stopPropagation()
      const items = []
      if (toaster.inputMode === 'event') {
        items.push({
          label: '▶ 立即运行',
          onClick: () => toasterClient.runEventToaster(toaster.id, win),
        })
        if (hasAutoSchedule(toaster)) {
          const schedPaused = Boolean(toaster.trigger && toaster.trigger.paused)
          items.push({
            label: schedPaused ? '▶ 恢复自动运行' : '⏸ 暂停自动运行',
            onClick: () =>
              toasterClient.control(
                { op: schedPaused ? 'resumeSchedule' : 'pauseSchedule', toasterId: toaster.id },
                win,
              ),
          })
        }
      }
      if (summary && summary.remaining > 0) {
        items.push({
          label: '■ 停止全部任务',
          onClick: () => toasterClient.control({ op: 'stopToaster', toasterId: toaster.id }, win),
        })
      }
      if (toaster.outputDir && typeof toasterClient.openFolder === 'function') {
        items.push({
          label: '📁 打开产出文件夹',
          onClick: () => toasterClient.openFolder(toaster.outputDir, win),
        })
      }
      items.push(
        {
          label: isCardRailPinned(toaster) ? '☆ 移出侧栏常驻' : '★ 设为侧栏常驻',
          onClick: () => {
            if (typeof toasterClient.setRailPinned === 'function') {
              toasterClient.setRailPinned(toaster.id, !isCardRailPinned(toaster), win)
            } else {
              toasterClient.updatePlacement(
                { op: isCardRailPinned(toaster) ? 'unpinRail' : 'pinRail', toasterId: toaster.id },
                win,
              )
            }
          },
        },
        {
          label: toaster.topbarPinned ? '取消桌面顶栏固定' : '📌 固定到桌面顶栏',
          onClick: () =>
            toasterClient.updatePlacement(
              { op: toaster.topbarPinned ? 'unpinTopbar' : 'pinTopbar', toasterId: toaster.id },
              win,
            ),
        },
        { separator: true },
        {
          label: '管理设置与监听…',
          onClick: () => toasterClient.openManager({ tab: 'config', selectedId: toaster.id, workspaceKey: wsKey }),
        },
        {
          label: '复制面包机',
          onClick: () => toasterClient.saveToaster({ op: 'duplicate', id: toaster.id, workspaceKey: wsKey }, win),
        },
      )
      patch({ menu: { x: event.clientX, y: event.clientY, items } })
    }

    function openDockItemMenu(event, item) {
      event.preventDefault()
      event.stopPropagation()
      const items = [
        {
          label: item.dir ? '打开目录' : '原位预览',
          onClick: () => toasterClient.openDockedItem(item, win),
        },
      ]
      if (!item.dir && item.exists) {
        items.push({
          label: '系统程序打开',
          onClick: () => toasterClient.openDockedItem(item, win, { external: true }),
        })
      }
      if (state.info && state.info.ai !== false) {
        items.push({
          label: '加入 AI 引用',
          onClick: () => toasterClient.addDockItemToAi(item, win),
        })
      }
      items.push(
        { separator: true },
        {
          label: item.pinned ? '取消置顶' : '📌 置顶固定',
          onClick: () => toasterClient.dockOp({ op: 'togglePin', id: item.id, path: item.path }, win),
        },
        {
          label: '取消停放',
          onClick: () => toasterClient.dockOp({ op: 'unpin', id: item.id, path: item.path, scope: 'global' }, win),
        },
      )
      patch({ menu: { x: event.clientX, y: event.clientY, items } })
    }

    function openDockHistoryMenu(event) {
      event.preventDefault()
      event.stopPropagation()
      const rect =
        event.currentTarget && typeof event.currentTarget.getBoundingClientRect === 'function'
          ? event.currentTarget.getBoundingClientRect()
          : { left: event.clientX || 0, bottom: event.clientY || 0 }
      const items = []
      if (dockHistory.length === 0) {
        items.push({ label: '暂无最近停放记录', disabled: true })
      } else {
        for (const entry of dockHistory) {
          const icon = entry.dir ? '📁' : '📄'
          const parentPath = String(entry.path || '').replace(/[\\/][^\\/]+$/, '')
          const parentHint = parentPath ? leafDirLabel(parentPath) : ''
          const suffix = parentHint && parentHint !== entry.name ? ` · ${parentHint}` : ''
          items.push({
            label: `${icon} ${entry.name}${suffix}`,
            onClick: () =>
              toasterClient.dockOp({ op: 'pin', paths: [entry.path], dir: Boolean(entry.dir), scope: 'global' }, win),
          })
        }
        items.push(
          { separator: true },
          {
            label: '清空历史记录',
            onClick: () => toasterClient.dockOp({ op: 'clearHistory' }, win),
          },
        )
      }
      patch({ menu: { x: Math.round(rect.left), y: Math.round(rect.bottom + 4), items } })
    }

    function startHorizontalSplit(event) {
      event.preventDefault()
      event.stopPropagation()
      const rail = railRef.current
      if (!rail) return
      const rect = rail.getBoundingClientRect()
      if (rect.height <= 120) return
      let latest = splitRatio
      const onMove = (moveEvent) => {
        const ratio = Math.max(0.25, Math.min(0.82, (moveEvent.clientY - rect.top) / rect.height))
        latest = ratio
        setSplitRatio(ratio)
      }
      attachWindowPointerDrag(splitCleanupRef, onMove, () => {
        toasterClient.updatePlacement({ op: 'railPrefs', splitRatio: latest }, win)
      })
    }

    function canCardAcceptFileDrop(toaster) {
      if (!toaster || toaster.inputMode === 'event') return false
      if (!drag || drag.isEmpty()) return false
      if (typeof drag.isToasterDragging === 'function' && drag.isToasterDragging()) return false
      const paths = drag.getSelection()
      return paths.length > 0 && cardMatchesExtensions(toaster, paths)
    }

    function showHoverCallout(event, payload) {
      if (isFileDragActive || allCardsOpen) return
      const target = event && event.currentTarget
      const rect = target && typeof target.getBoundingClientRect === 'function' ? target.getBoundingClientRect() : null
      if (!rect) return
      const vw = typeof window !== 'undefined' ? window.innerWidth : 1280
      const vh = typeof window !== 'undefined' ? window.innerHeight : 720
      const railRect =
        railRef.current && typeof railRef.current.getBoundingClientRect === 'function'
          ? railRef.current.getBoundingClientRect()
          : rect
      const y = Math.max(24, Math.min(vh - 24, Math.round(rect.top + rect.height / 2)))
      const pillEstW = 268
      const spaceLeft = railRect.left - 10
      const spaceRight = vw - railRect.right - 10
      let anchorSide = side
      if (side === 'right' && spaceLeft < pillEstW && spaceRight > spaceLeft) anchorSide = 'left'
      else if (side === 'left' && spaceRight < pillEstW && spaceLeft > spaceRight) anchorSide = 'right'
      const xAnchor =
        anchorSide === 'left'
          ? Math.max(8, Math.min(vw - 24, Math.round(railRect.right + 10)))
          : Math.max(8, Math.min(vw - 24, Math.round(vw - railRect.left + 10)))
      setHoverCallout(Object.assign({}, payload, { y, xAnchor, side: anchorSide }))
    }

    function hideHoverCallout() {
      setHoverCallout(null)
    }

    function portalToRoot(node) {
      if (!node || !createPortal || typeof document === 'undefined' || typeof document.querySelector !== 'function') {
        return node
      }
      const rootEl = document.querySelector('.fm-root')
      return rootEl ? createPortal(node, rootEl) : node
    }

    function renderHoverCallout() {
      if (!hoverCallout || isFileDragActive || allCardsOpen) return null
      const posStyle =
        hoverCallout.side === 'left'
          ? { top: hoverCallout.y + 'px', left: hoverCallout.xAnchor + 'px' }
          : { top: hoverCallout.y + 'px', right: hoverCallout.xAnchor + 'px' }
      return h(
        'div',
        {
          className: 'fm-toaster-hover-callout' + (hoverCallout.side === 'left' ? ' is-left' : ''),
          'data-fm-toaster-hover-callout': '1',
          style: posStyle,
        },
        hoverCallout.ledState && hoverCallout.ledState !== 'idle' ? renderLedDot(h, hoverCallout.ledState, 6) : null,
        h('strong', { className: 'fm-toaster-callout-name' }, hoverCallout.title),
        hoverCallout.meta ? h('span', { className: 'fm-toaster-callout-meta' }, hoverCallout.meta) : null,
      )
    }

    function renderDragFloatingTags() {
      if (!(columns === 1 && isFileDragActive && !collapsed && !allCardsOpen && railCards.length > 0)) return null
      const compatible = railCards.filter((c) => cardMatchesExtensions(c, activeDragPaths))
      if (compatible.length === 0) return null
      const vw = typeof window !== 'undefined' ? window.innerWidth : 1280
      const railRect =
        railRef.current && typeof railRef.current.getBoundingClientRect === 'function'
          ? railRef.current.getBoundingClientRect()
          : null
      const gridEl = toasterGridRef.current
      const useFixedAnchors = Boolean(railRect && gridEl && typeof gridEl.querySelectorAll === 'function')
      if (useFixedAnchors) {
        const tagEstW = 180
        const spaceLeft = railRect.left - 10
        const spaceRight = vw - railRect.right - 10
        let tagSide = side
        if (side === 'right' && spaceLeft < tagEstW && spaceRight > spaceLeft) tagSide = 'left'
        else if (side === 'left' && spaceRight < tagEstW && spaceLeft > spaceRight) tagSide = 'right'
        const horizStyle =
          tagSide === 'left'
            ? { left: Math.max(8, Math.min(vw - 24, Math.round(railRect.right + 10))) + 'px' }
            : { right: Math.max(8, Math.min(vw - 24, Math.round(vw - railRect.left + 10))) + 'px' }
        const elById = new Map()
        for (const node of gridEl.querySelectorAll('[data-toaster-id]')) {
          const id = node && typeof node.getAttribute === 'function' ? node.getAttribute('data-toaster-id') : ''
          if (id) elById.set(id, node)
        }
        const tags = []
        for (const card of compatible) {
          const el = elById.get(String(card.id)) || null
          const cardRect = el && typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null
          if (!cardRect || cardRect.bottom < railRect.top || cardRect.top > railRect.bottom) continue
          const isOver = dragOverToasterId === card.id
          tags.push(
            h(
              'div',
              {
                key: card.id,
                className: 'fm-toaster-drag-tag' + (isOver ? ' is-over' : ''),
                style: Object.assign({ top: Math.round(cardRect.top + cardRect.height / 2) + 'px' }, horizStyle),
              },
              h('span', {
                className: 'fm-toaster-drag-tag-dot',
                style: { background: toasterAccentInk(card.color || '#f59e0b', isLight) },
              }),
              h('span', { className: 'fm-toaster-drag-tag-label' }, card.name),
            ),
          )
        }
        return h('div', { className: 'fm-toaster-drag-tags is-fixed', 'data-fm-toaster-drag-tags': '1' }, tags)
      }
      return h(
        'div',
        {
          className: 'fm-toaster-drag-tags is-side-' + side,
          'data-fm-toaster-drag-tags': '1',
        },
        compatible.map((card) =>
          h(
            'div',
            {
              key: card.id,
              className: 'fm-toaster-drag-tag' + (dragOverToasterId === card.id ? ' is-over' : ''),
            },
            h('span', {
              className: 'fm-toaster-drag-tag-dot',
              style: { background: toasterAccentInk(card.color || '#f59e0b', isLight) },
            }),
            h('span', { className: 'fm-toaster-drag-tag-label' }, card.name),
          ),
        ),
      )
    }

    if (!expandedPres.mounted) {
      const activeLights = []
      for (const toaster of railCards) {
        const sum = summaryMap[toaster.id] || {}
        const liveAct = liveStream ? liveStream.getCardActivity(toaster.id) : ''
        const resolved = resolveToasterLedAndStatus(toaster, sum, liveAct)
        if (!resolved.ledState || resolved.ledState === 'idle') continue
        const spec = TOASTER_LED_SPECS[resolved.ledState]
        if (!spec) continue
        const animCls = spec.blink === 'fast' ? ' is-fast' : spec.blink === 'pulse' ? ' is-pulse' : ''
        activeLights.push(
          h('button', {
            key: toaster.id,
            type: 'button',
            className: 'fm-toaster-light is-lit' + animCls,
            'data-fm-toaster-led': resolved.ledState,
            title: `${toaster.name} · ${resolved.statusText}`,
            style: {
              background: spec.color,
              boxShadow: spec.glow && spec.glow !== 'none' ? `0 0 8px ${spec.glow}` : 'none',
            },
            onMouseEnter: (event) =>
              showHoverCallout(event, {
                title: toaster.name,
                meta: resolved.statusText,
                ledState: resolved.ledState,
              }),
            onMouseLeave: hideHoverCallout,
            onClick: () => {
              hideHoverCallout()
              hideStageScrollbars()
              if (typeof props.onBeforeExpand === 'function') props.onBeforeExpand(win)
              if (isOverlay && !railPrefs.collapsed && typeof props.onNarrowCollapsedChange === 'function') {
                props.onNarrowCollapsedChange(false)
              } else {
                if (typeof props.onNarrowCollapsedChange === 'function') props.onNarrowCollapsedChange(false)
                toasterClient.updatePlacement({ op: 'railPrefs', collapsed: false }, win)
              }
            },
          }),
        )
      }
      const collapsedHoverNode = portalToRoot(renderHoverCallout())
      const useBrowserFragment = typeof window !== 'undefined' && Boolean(React && React.Fragment)
      const collapsedRailNode = h(
        'div',
        {
          ref: railRef,
          className:
            'fm-toaster-rail is-collapsed' +
            (side === 'left' ? ' is-left' : '') +
            (railHasExpandedRef.current ? ' is-just-collapsed' : ''),
          'data-toaster-rail': 'collapsed',
          'data-side': side,
          onDragEnter: (event) => {
            if (drag.isEmpty()) return
            event.preventDefault()
            if (!hoverExpandTimerRef.current) {
              hoverExpandTimerRef.current = setTimeout(() => {
                hoverExpandTimerRef.current = 0
                hideStageScrollbars()
                toasterClient.updatePlacement({ op: 'railPrefs', collapsed: false }, win)
              }, 300)
            }
          },
          onDragOver: (event) => {
            if (drag.isEmpty()) return
            event.preventDefault()
          },
          onDragLeave: (event) => {
            const related = event.relatedTarget
            if (related && event.currentTarget && event.currentTarget.contains(related)) return
            if (hoverExpandTimerRef.current) {
              clearTimeout(hoverExpandTimerRef.current)
              hoverExpandTimerRef.current = 0
            }
          },
        },
        h(
          'button',
          {
            type: 'button',
            className: 'fm-toaster-collapse-btn',
            title: '展开面包机与停放区',
            onClick: () => {
              hideHoverCallout()
              hideStageScrollbars()
              if (typeof props.onBeforeExpand === 'function') props.onBeforeExpand(win)
              if (isOverlay && !railPrefs.collapsed && typeof props.onNarrowCollapsedChange === 'function') {
                props.onNarrowCollapsedChange(false)
              } else {
                if (typeof props.onNarrowCollapsedChange === 'function') props.onNarrowCollapsedChange(false)
                toasterClient.updatePlacement({ op: 'railPrefs', collapsed: false }, win)
              }
            },
          },
          renderToasterChromeSvg(h, side === 'left' ? 'chevRight' : 'chevLeft', { size: 12 }),
        ),
        h('div', { className: 'fm-toaster-collapsed-lights' }, activeLights),
        useBrowserFragment ? null : collapsedHoverNode,
      )
      return useBrowserFragment ? h(React.Fragment, null, collapsedRailNode, collapsedHoverNode) : collapsedRailNode
    }

    function openCardPopover(event, toaster, focusPending) {
      event.stopPropagation()
      hideHoverCallout()
      allCardsAutoOpenedRef.current = false
      setAllCardsOpen(false)
      const cardEl =
        event.currentTarget && typeof event.currentTarget.closest === 'function'
          ? event.currentTarget.closest('.fm-toaster-card') || event.currentTarget
          : event.currentTarget
      const rawRect =
        cardEl && typeof cardEl.getBoundingClientRect === 'function' ? cardEl.getBoundingClientRect() : null
      const anchorRect = rawRect
        ? { left: rawRect.left, right: rawRect.right, top: rawRect.top, bottom: rawRect.bottom }
        : null
      const winId = win && win.id ? win.id : ''
      const isToggleClose = Boolean(
        openPop && !openPop.fromTopbar && openPop.toasterId === toaster.id && openPop.winId === winId,
      )
      if (!isToggleClose) {
        toasterClient.handleOutputs({ op: 'markSeen', toasterId: toaster.id }, win)
      }
      if (typeof toasterClient.openPopover === 'function') {
        toasterClient.openPopover({
          toasterId: toaster.id,
          winId,
          anchorRect,
          side,
          workspaceKey: wsKey,
          fromTopbar: false,
          focusPending: Boolean(focusPending),
        })
      }
    }

    function renderToasterCard(toaster) {
      const sum = summaryMap[toaster.id] || {}
      const liveAct = liveStream ? liveStream.getCardActivity(toaster.id) : ''
      const resolved = resolveToasterLedAndStatus(toaster, sum, liveAct)
      const accent = toaster.color || '#f59e0b'
      const isBusy = (Number(sum.remaining) || 0) > 0
      const isPending = resolved.ledState === 'pending'
      const isDim = isFileDragActive && !cardMatchesExtensions(toaster, activeDragPaths)
      const isOver = dragOverToasterId === toaster.id && !isDim
      const isReordering = draggingCardId === toaster.id
      const isOpen = Boolean(
        openPop &&
        !openPop.fromTopbar &&
        openPop.toasterId === toaster.id &&
        openPop.winId === (win && win.id ? win.id : ''),
      )
      const unreadCount = Number(sum.unreadTotal != null ? sum.unreadTotal : sum.unreadOutputs) || 0
      const hasActiveWatch =
        Array.isArray(toaster.watchRoutes) && toaster.watchRoutes.some((r) => r && !r.hidden && r.enabled)
      const exts =
        toaster.fileFilter && Array.isArray(toaster.fileFilter.extensions) ? toaster.fileFilter.extensions : []
      const calloutParts = [resolved.statusText]
      if (hasActiveWatch) calloutParts.push('监听中')
      if (exts.length > 0) calloutParts.push(exts.slice(0, 3).join(' '))
      else if (toaster.inputMode === 'event') calloutParts.push('事件触发')
      const calloutMeta = calloutParts.join(' · ')
      const badgeLabel = unreadCount > 99 ? '99+' : String(unreadCount)
      const ledNode = renderLedDot(h, resolved.ledState, 8)

      return h(
        'div',
        {
          key: toaster.id,
          'data-fm-flip-key': toaster.id,
          role: 'button',
          tabIndex: 0,
          'aria-label': `${toaster.name} · ${resolved.statusText}`,
          className:
            'fm-toaster-card' +
            (isBusy ? ' is-busy' : '') +
            (isPending ? ' is-pending' : '') +
            (isDim ? ' is-dimmed' : '') +
            (isOver ? ' is-drop-over' : '') +
            (isReordering ? ' is-reordering' : '') +
            (isOpen ? ' is-open' : ''),
          'data-toaster-id': toaster.id,
          'data-toaster-card-trigger': '1',
          draggable: true,
          title:
            `${toaster.name} · ${calloutMeta}` +
            (toaster.inputMode === 'event'
              ? '\n点击展开浮窗 · 右键立即运行 · 拖拽可排序'
              : '\n点击展开产物与进度 · 拖入文件处理 · 拖拽可排序或绑定监听'),
          style: {
            background: squircleBackground(accent, { isGlass, isLight }),
            color: toasterAccentInk(accent, isLight),
          },
          onMouseEnter: (event) =>
            showHoverCallout(event, {
              title: toaster.name,
              meta: calloutMeta,
              ledState: resolved.ledState,
            }),
          onMouseLeave: hideHoverCallout,
          onKeyDown: (event) => {
            if (event && (event.key === 'Enter' || event.key === ' ')) {
              event.preventDefault()
              openCardPopover(event, toaster, isPending)
            }
          },
          onDragStart: (event) => {
            event.stopPropagation()
            hideHoverCallout()
            cardReorder.start(toaster.id)
            if (drag && typeof drag.startToasterDrag === 'function') {
              drag.startToasterDrag(event, {
                toasterId: toaster.id,
                name: toaster.name,
                icon: toaster.icon || '🍞',
                color: accent,
              })
            }
          },
          onDragEnd: () => {
            cardReorder.cancel()
          },
          onClick: (event) => openCardPopover(event, toaster, isPending),
          onContextMenu: (event) => {
            hideHoverCallout()
            openToasterCardMenu(event, toaster, sum)
          },
          onDragEnter: (event) => {
            if (cardReorder.isDragging()) {
              event.preventDefault()
              event.stopPropagation()
              cardReorder.dragOverTarget(toaster.id)
              return
            }
            if (!canCardAcceptFileDrop(toaster)) return
            event.preventDefault()
            event.stopPropagation()
            setDragOverToasterId(toaster.id)
          },
          onDragOver: (event) => {
            if (cardReorder.isDragging()) {
              event.preventDefault()
              event.stopPropagation()
              if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
              cardReorder.dragOverTarget(toaster.id)
              return
            }
            if (!canCardAcceptFileDrop(toaster)) return
            event.preventDefault()
            event.stopPropagation()
            if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
            if (dragOverToasterId !== toaster.id) setDragOverToasterId(toaster.id)
          },
          onDragLeave: (event) => {
            const related = event.relatedTarget
            if (related && event.currentTarget && event.currentTarget.contains(related)) return
            if (dragOverToasterId === toaster.id) setDragOverToasterId('')
          },
          onDrop: (event) => {
            if (cardReorder.isDragging()) {
              event.preventDefault()
              event.stopPropagation()
              cardReorder.commit(toaster.id)
              if (drag && typeof drag.clearToasterDrag === 'function') drag.clearToasterDrag()
              return
            }
            if (!canCardAcceptFileDrop(toaster)) return
            event.preventDefault()
            event.stopPropagation()
            setDragOverToasterId('')
            const dropped = drag.getSelection().slice()
            if (typeof drag.reset === 'function') drag.reset()
            else drag.hideTip()
            if (dropped.length > 0) {
              toasterClient.handleDropOnToaster(toaster.id, dropped, win)
            }
          },
        },
        renderToasterGlyph(h, toaster.icon, { size: 17, className: 'fm-toaster-card-svg' }),
        ledNode ? h('div', { className: 'fm-toaster-card-led-corner' }, ledNode) : null,
        unreadCount > 0
          ? h(
              'span',
              {
                className: 'fm-toaster-badge' + (unreadCount >= 10 ? ' is-wide' : ''),
                'data-fm-toaster-badge': String(unreadCount),
              },
              h('span', { className: 'fm-toaster-badge-num' }, badgeLabel),
            )
          : null,
      )
    }

    function renderAllCardsDrawer() {
      if (!allCardsPres.mounted) return null
      return h(
        'div',
        {
          ref: allDrawerRef,
          className: 'fm-toaster-all-drawer' + (allCardsPres.closing ? ' is-closing' : ''),
          'data-fm-toaster-all-drawer': '1',
          'data-fm-owner-win-id': (win && win.id) || undefined,
          style: { left: allCardsCoords.left + 'px', top: allCardsCoords.top + 'px' },
          onClick: (event) => event.stopPropagation(),
        },
        h(
          'div',
          { className: 'fm-toaster-all-drawer-head' },
          h('strong', null, `全部面包机卡片 (${allActiveToasters.length})`),
          h(
            'span',
            { className: 'fm-toaster-all-drawer-note' },
            isFileDragActive ? '松手立即投料处理' : '点 ★/☆ 切换是否常驻侧栏',
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'fm-toaster-head-btn',
              title: '关闭',
              onClick: () => {
                allCardsAutoOpenedRef.current = false
                setAllCardsOpen(false)
              },
            },
            '×',
          ),
        ),
        h(
          'div',
          { className: 'fm-toaster-all-drawer-grid' },
          allActiveToasters.map((card) => {
            const sum = summaryMap[card.id] || {}
            const liveAct = liveStream ? liveStream.getCardActivity(card.id) : ''
            const resolved = resolveToasterLedAndStatus(card, sum, liveAct)
            const pinned = isCardRailPinned(card)
            const isDim = isFileDragActive && !cardMatchesExtensions(card, activeDragPaths)
            const isOver = dragOverToasterId === 'grid:' + card.id && !isDim
            const exts = card.fileFilter && Array.isArray(card.fileFilter.extensions) ? card.fileFilter.extensions : []
            const accent = card.color || '#f59e0b'
            return h(
              'div',
              {
                key: card.id,
                className: 'fm-toaster-all-card' + (isDim ? ' is-dimmed' : '') + (isOver ? ' is-drop-over' : ''),
                'data-fm-all-card': card.id,
                'data-toaster-card-trigger': '1',
                onClick: (event) => openCardPopover(event, card, resolved.ledState === 'pending'),
                onDragEnter: (event) => {
                  if (!canCardAcceptFileDrop(card)) return
                  event.preventDefault()
                  event.stopPropagation()
                  setDragOverToasterId('grid:' + card.id)
                },
                onDragOver: (event) => {
                  if (!canCardAcceptFileDrop(card)) return
                  event.preventDefault()
                  event.stopPropagation()
                  if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
                  if (dragOverToasterId !== 'grid:' + card.id) setDragOverToasterId('grid:' + card.id)
                },
                onDragLeave: (event) => {
                  const related = event.relatedTarget
                  if (related && event.currentTarget && event.currentTarget.contains(related)) return
                  if (dragOverToasterId === 'grid:' + card.id) setDragOverToasterId('')
                },
                onDrop: (event) => {
                  if (!canCardAcceptFileDrop(card)) return
                  event.preventDefault()
                  event.stopPropagation()
                  setDragOverToasterId('')
                  allCardsAutoOpenedRef.current = false
                  setAllCardsOpen(false)
                  const dropped = drag.getSelection().slice()
                  if (typeof drag.reset === 'function') drag.reset()
                  else drag.hideTip()
                  if (dropped.length > 0) toasterClient.handleDropOnToaster(card.id, dropped, win)
                },
              },
              h(
                'div',
                { className: 'fm-toaster-all-card-top' },
                h(
                  'span',
                  {
                    className: 'fm-toaster-all-card-ico',
                    style: {
                      background: squircleBackground(accent, { isGlass, isLight }),
                      color: toasterAccentInk(accent, isLight),
                    },
                  },
                  renderToasterGlyph(h, card.icon, { size: 13 }),
                ),
                renderLedDot(h, resolved.ledState, 7),
                h('span', { className: 'fm-toaster-all-card-name', title: card.name }, card.name),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'fm-toaster-all-pin-btn' + (pinned ? ' is-pinned' : ''),
                    'data-fm-all-pin-toggle': card.id,
                    title: pinned ? '从侧栏移除常驻' : '设为侧栏常驻',
                    onClick: (event) => {
                      event.stopPropagation()
                      if (typeof toasterClient.setRailPinned === 'function') {
                        toasterClient.setRailPinned(card.id, !pinned, win)
                      } else {
                        toasterClient.updatePlacement({ op: pinned ? 'unpinRail' : 'pinRail', toasterId: card.id }, win)
                      }
                    },
                  },
                  pinned ? '★ 侧栏' : '☆ 侧栏',
                ),
              ),
              h(
                'div',
                { className: 'fm-toaster-all-card-desc' },
                card.description || (card.prompt ? String(card.prompt).split('\n')[0] : resolved.statusText),
              ),
              h(
                'div',
                { className: 'fm-toaster-all-card-meta' },
                h('span', { className: 'fm-toaster-all-card-dir' }, leafDirLabel(card.outputDir)),
                exts.length > 0
                  ? h('span', { className: 'fm-toaster-all-card-exts' }, exts.slice(0, 3).join(' '))
                  : card.inputMode === 'event'
                    ? h('span', { className: 'fm-toaster-all-card-exts' }, '事件')
                    : null,
              ),
            )
          }),
        ),
      )
    }

    function renderDockPinDropHeadSlot() {
      return h(
        'div',
        {
          className: 'fm-head-drop-slot' + (pinDropOver ? ' is-over' : ''),
          'data-fm-dock-pin-drop': '1',
          title: '松手固定到停放区',
          onDragEnter: (event) => {
            if (drag.isEmpty() || draggingDockId || draggingCardId) return
            event.preventDefault()
            event.stopPropagation()
            setPinDropOver(true)
          },
          onDragOver: (event) => {
            if (drag.isEmpty() || draggingDockId || draggingCardId) return
            event.preventDefault()
            event.stopPropagation()
            if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
            if (!pinDropOver) setPinDropOver(true)
          },
          onDragLeave: (event) => {
            const related = event.relatedTarget
            if (related && event.currentTarget && event.currentTarget.contains(related)) return
            setPinDropOver(false)
          },
          onDrop: (event) => {
            event.preventDefault()
            event.stopPropagation()
            setPinDropOver(false)
            if (draggingDockId || draggingCardId) return
            const dropped = drag.getSelection().slice()
            if (typeof drag.reset === 'function') drag.reset()
            else {
              drag.hideTip()
              drag.hideBadge()
            }
            setWindowDragging(false)
            if (dropped.length > 0) {
              toasterClient.dockOp({ op: 'pin', paths: dropped, scope: 'global' }, win)
            }
          },
        },
        renderToasterChromeSvg(h, 'pin', { size: 11.5 }),
        columns > 1 ? h('span', null, columns === 2 ? '固定停放' : '固定到停放区') : null,
      )
    }

    const showAllCardsDragHeader = Boolean(isFileDragActive && allActiveToasters.length > 0)
    const railW = railWidthForColumns(columns)
    const useExpandedFragment = !isOverlay && typeof window !== 'undefined' && Boolean(React && React.Fragment)
    const inlineNodeOverlays = !isOverlay && !useExpandedFragment
    const allCardsDrawerNode = portalToRoot(renderAllCardsDrawer())
    const dragTagsNode = portalToRoot(renderDragFloatingTags())
    const hoverCalloutNode = portalToRoot(renderHoverCallout())

    const expandedRailNode = h(
      'div',
      {
        ref: railRef,
        className:
          'fm-toaster-rail' +
          (side === 'left' ? ' is-left' : '') +
          (isOverlay ? ' is-overlay' : '') +
          (expandedPres.closing ? ' is-closing' : railInitialOpenRef.current ? ' is-initial-open' : ''),
        'data-toaster-rail': 'expanded',
        'data-columns': String(columns),
        'data-side': side,
        style: { width: railW + 'px', flex: `0 0 ${railW}px`, '--fm-rail-w': railW + 'px' },
      },
      // Top setting row: 1-col shows 3 ghost SVG buttons (grid/gear/collapse); 2/3-col adds muted title;
      // file drag morphs in-place into amber All-Cards hover drop slot.
      showAllCardsDragHeader
        ? h(
            'div',
            { className: 'fm-toaster-rail-head is-drag-slot' },
            h(
              'div',
              {
                className: 'fm-head-drop-slot is-toaster-slot' + (allCardsHeadOver || allCardsOpen ? ' is-over' : ''),
                'data-fm-toaster-all-cards-trigger': '1',
                title: '拖文件悬停此处展开全部面包机卡片',
                onDragEnter: (event) => {
                  event.preventDefault()
                  event.stopPropagation()
                  setAllCardsHeadOver(true)
                  if (!allCardsHoverTimerRef.current && !allCardsOpen) {
                    allCardsHoverTimerRef.current = setTimeout(() => {
                      allCardsHoverTimerRef.current = 0
                      openAllCardsDrawer({ autoFromDrag: true })
                    }, 220)
                  }
                },
                onDragOver: (event) => {
                  event.preventDefault()
                  event.stopPropagation()
                  if (!allCardsHeadOver) setAllCardsHeadOver(true)
                },
                onDragLeave: (event) => {
                  const related = event.relatedTarget
                  if (related && event.currentTarget && event.currentTarget.contains(related)) return
                  setAllCardsHeadOver(false)
                  if (allCardsHoverTimerRef.current) {
                    clearTimeout(allCardsHoverTimerRef.current)
                    allCardsHoverTimerRef.current = 0
                  }
                },
              },
              renderToasterChromeSvg(h, 'grid', { size: 11.5 }),
              columns > 1 ? h('span', null, columns === 2 ? '全部卡片' : '悬停展开全部卡片') : null,
            ),
          )
        : h(
            'div',
            { className: 'fm-toaster-rail-head' + (columns === 1 ? ' is-single-col' : '') },
            columns > 1 ? h('span', { className: 'fm-toaster-rail-title' }, '面包机') : null,
            allActiveToasters.length > 0
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: 'fm-toaster-head-btn' + (allCardsOpen ? ' is-active' : ''),
                    'data-fm-toaster-all-cards-trigger': '1',
                    title: `全部面包机卡片（${allActiveToasters.length}）`,
                    onClick: (event) => {
                      event.stopPropagation()
                      hideHoverCallout()
                      if (allCardsOpen) {
                        allCardsAutoOpenedRef.current = false
                        setAllCardsOpen(false)
                      } else {
                        openAllCardsDrawer({ autoFromDrag: false })
                      }
                    },
                  },
                  renderToasterChromeSvg(h, 'grid', { size: 11.5 }),
                )
              : null,
            h(
              'button',
              {
                type: 'button',
                className: 'fm-toaster-head-btn',
                title: '侧栏设置与面包机管理控制台',
                onClick: (event) => {
                  hideHoverCallout()
                  openRailSettingsMenu(event)
                },
              },
              renderToasterChromeSvg(h, 'gear', { size: 11.5 }),
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'fm-toaster-head-btn',
                title: '收起侧栏',
                onClick: () => {
                  hideHoverCallout()
                  hideStageScrollbars()
                  allCardsAutoOpenedRef.current = false
                  setAllCardsOpen(false)
                  if (isOverlay && typeof props.onNarrowCollapsedChange === 'function') {
                    props.onNarrowCollapsedChange(true)
                  } else {
                    toasterClient.updatePlacement({ op: 'railPrefs', collapsed: true }, win)
                  }
                },
              },
              renderToasterChromeSvg(h, side === 'left' ? 'chevLeft' : 'chevRight', { size: 11.5 }),
            ),
          ),
      h(
        'div',
        {
          className: 'fm-toaster-zone',
          style: showDockSection ? { flex: `${Math.round(splitRatio * 100)} 1 0%` } : { flex: '1 1 auto' },
          onScroll: hideHoverCallout,
          onDragOver: (event) => {
            if (!cardReorder.isDragging()) return
            event.preventDefault()
            event.stopPropagation()
            if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
          },
          onDrop: (event) => {
            if (!cardReorder.isDragging()) return
            event.preventDefault()
            event.stopPropagation()
            cardReorder.commit()
            if (drag && typeof drag.clearToasterDrag === 'function') drag.clearToasterDrag()
          },
        },
        railCards.length === 0
          ? h(
              'button',
              {
                type: 'button',
                className: 'fm-toaster-empty-btn',
                title: '打开面包机管理控制台添加卡片',
                onClick: () => toasterClient.openManager({ workspaceKey: wsKey }),
              },
              columns === 1 ? renderToasterChromeSvg(h, 'gear', { size: 14 }) : '管理台添加卡片',
            )
          : h(
              'div',
              {
                ref: toasterGridRef,
                className: 'fm-toaster-grid',
                style: { gridTemplateColumns: `repeat(${columns}, 36px)` },
              },
              railCards.map(renderToasterCard),
            ),
      ),
      inlineNodeOverlays ? allCardsDrawerNode : null,
      inlineNodeOverlays ? dragTagsNode : null,
      inlineNodeOverlays ? hoverCalloutNode : null,
      showDockSection
        ? h('div', {
            className: 'fm-toaster-hsplit',
            title: '拖动调整面包机与停放区高度',
            onPointerDown: startHorizontalSplit,
          })
        : null,
      showDockSection
        ? h(
            'div',
            {
              className: 'fm-dock-zone' + (sortMode ? ' is-sort-mode' : ''),
              'data-fm-dock-sort-mode': sortMode ? '1' : '0',
              style:
                dockItems.length === 0 ? { flex: '0 0 36px' } : { flex: `${Math.round((1 - splitRatio) * 100)} 1 0%` },
              onScroll: hideHoverCallout,
              onDragEnter: (event) => {
                if (dockItems.length === 0 && !draggingDockId && !draggingCardId && drag && !drag.isEmpty()) {
                  event.preventDefault()
                  event.stopPropagation()
                  setPinDropOver(true)
                }
              },
              onDragOver: (event) => {
                if (sortMode && draggingDockId) {
                  event.preventDefault()
                  event.stopPropagation()
                  if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
                  return
                }
                if (dockItems.length === 0 && !draggingDockId && !draggingCardId && drag && !drag.isEmpty()) {
                  event.preventDefault()
                  event.stopPropagation()
                  if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
                  if (!pinDropOver) setPinDropOver(true)
                }
              },
              onDragLeave: (event) => {
                if (dockItems.length !== 0) return
                const related = event.relatedTarget
                if (related && event.currentTarget && event.currentTarget.contains(related)) return
                setPinDropOver(false)
              },
              onDrop: (event) => {
                if (sortMode && draggingDockId) {
                  event.preventDefault()
                  event.stopPropagation()
                  dockReorder.commit()
                  return
                }
                if (dockItems.length === 0 && !draggingDockId && !draggingCardId && drag && !drag.isEmpty()) {
                  event.preventDefault()
                  event.stopPropagation()
                  setPinDropOver(false)
                  const dropped = drag.getSelection().slice()
                  if (typeof drag.reset === 'function') drag.reset()
                  else {
                    drag.hideTip()
                    drag.hideBadge()
                  }
                  setWindowDragging(false)
                  if (dropped.length > 0) {
                    toasterClient.dockOp({ op: 'pin', paths: dropped, scope: 'global' }, win)
                  }
                }
              },
            },
            h(
              'div',
              { className: 'fm-dock-head' + (columns === 1 ? ' is-single-col' : '') },
              showPinDropHeader
                ? renderDockPinDropHeadSlot()
                : h(
                    React.Fragment || 'div',
                    null,
                    columns > 1 ? h('span', { className: 'fm-dock-title' }, '停放区') : null,
                    h(
                      'div',
                      { className: 'fm-dock-head-actions' },
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'fm-dock-hist-btn' + (dockHistory.length > 0 ? ' has-items' : ''),
                          'data-fm-dock-history-btn': '1',
                          title:
                            dockHistory.length > 0
                              ? `最近停放历史（${dockHistory.length} 项可恢复）`
                              : '最近停放历史（暂无记录）',
                          onClick: (event) => {
                            hideHoverCallout()
                            openDockHistoryMenu(event)
                          },
                        },
                        renderToasterChromeSvg(h, 'clock', { size: 11.5 }),
                      ),
                      dockItems.length > 0
                        ? h(
                            'button',
                            {
                              type: 'button',
                              className: 'fm-dock-sort-btn' + (sortMode ? ' active' : ''),
                              'data-fm-dock-sort-toggle': '1',
                              title: sortMode ? '点击退出排序模式' : '开启拖拽排序模式',
                              'aria-label': sortMode ? '退出排序模式' : '开启拖拽排序模式',
                              onClick: (event) => {
                                event.stopPropagation()
                                hideHoverCallout()
                                setSortMode((v) => !v)
                                dockReorder.cancel()
                              },
                            },
                            renderToasterChromeSvg(h, sortMode ? 'check' : 'sort', { size: 11.5 }),
                          )
                        : null,
                    ),
                  ),
            ),
            dockItems.length > 0
              ? h(
                  'div',
                  {
                    ref: dockGridRef,
                    className: 'fm-dock-grid',
                    style: { gridTemplateColumns: `repeat(${dockColumns}, 34px)` },
                  },
                  dockItems.map((item) => {
                    const draggedToaster = resolveDraggedToaster(state, drag)
                    const canAcceptFiles = Boolean(!sortMode && item.dir && item.exists)
                    const isDockFile = Boolean(!item.dir && item.exists)
                    const canToasterDropOnFile = Boolean(
                      !sortMode && isDockFile && draggedToaster && toasterAcceptsFilePath(draggedToaster, item.path),
                    )
                    const isToasterDim = Boolean(
                      isDockFile && draggedToaster && !toasterAcceptsFilePath(draggedToaster, item.path),
                    )
                    const isFolderOver = folderDropOverId === item.id
                    const dockWatchers = item.dir ? folderWatchersForPath(toasters, item.path) : []
                    const dockRoot = item.dir ? workspaceFolders.rootForEntry(item) : null
                    const dockPrismLenses =
                      item.dir && state && state.info && state.info.prism === true
                        ? resolveAppliedLensesForPath(item.path, state.prism, prismLensRegistry)
                        : []
                    const dockCalloutMeta = item.exists
                      ? item.pinned
                        ? '已置顶 · ' + (item.dir ? '单击进入目录' : '单击预览')
                        : item.dir
                          ? '停放文件夹 · 单击进入'
                          : '停放区 · 单击预览'
                      : '原文件已移动或不存在'
                    return h(
                      'div',
                      {
                        key: item.id,
                        'data-fm-flip-key': item.id,
                        'data-fm-dock-item': item.id,
                        'data-fm-dock-dir': item.dir ? '1' : '0',
                        'data-fm-dock-pinned': item.pinned ? '1' : '0',
                        'data-fm-toaster-dim': isToasterDim ? '1' : undefined,
                        'aria-label': item.name,
                        className:
                          'fm-dock-tile' +
                          (item.exists ? '' : ' is-missing') +
                          (item.pinned ? ' is-pinned' : '') +
                          (sortMode ? ' is-sortable' : '') +
                          (draggingDockId === item.id ? ' is-reordering' : '') +
                          (isFolderOver ? ' is-folder-drop-over' : '') +
                          (isToasterDim ? ' is-toaster-dim' : ''),
                        draggable: item.exists,
                        title:
                          (item.exists ? item.path : '原文件不存在：' + item.path) +
                          (item.pinned ? '\n已置顶固定（右键可取消置顶）' : '') +
                          (sortMode
                            ? '\n拖拽磁贴可调整顺序'
                            : item.dir
                              ? '\n单击进入目录 · 可直接拖入文件移入此文件夹'
                              : '\n单击预览/打开 · 拖出复制或引用'),
                        onMouseEnter: (event) =>
                          showHoverCallout(event, {
                            title: item.name,
                            meta: dockCalloutMeta,
                            ledState: 'idle',
                          }),
                        onMouseLeave: hideHoverCallout,
                        onClick: (event) => {
                          event.stopPropagation()
                          hideHoverCallout()
                          if (sortMode) return
                          if (!item.dir && event && Number(event.detail) >= 2) return
                          toasterClient.openDockedItem(item, win)
                        },
                        onDoubleClick: (event) => {
                          event.stopPropagation()
                          hideHoverCallout()
                          if (sortMode) return
                          toasterClient.openDockedItem(item, win, { external: true })
                        },
                        onContextMenu: (event) => {
                          hideHoverCallout()
                          openDockItemMenu(event, item)
                        },
                        onDragStart: (event) => {
                          event.stopPropagation()
                          hideHoverCallout()
                          if (sortMode) {
                            dockReorder.start(item.id)
                            if (event.dataTransfer) {
                              event.dataTransfer.effectAllowed = 'move'
                              try {
                                event.dataTransfer.setData('text/plain', 'dock-sort:' + item.id)
                              } catch {
                                /* optional */
                              }
                            }
                          } else {
                            toasterClient.startDockItemDrag(event, item)
                          }
                        },
                        onDragEnd: () => {
                          if (sortMode) dockReorder.cancel()
                        },
                        onDragEnter: (event) => {
                          if (sortMode && dockReorder.isDragging()) {
                            event.preventDefault()
                            event.stopPropagation()
                            dockReorder.dragOverTarget(item.id)
                            return
                          }
                          if (drag && typeof drag.isToasterDragging === 'function' && drag.isToasterDragging()) {
                            if (canAcceptFiles) {
                              event.preventDefault()
                              event.stopPropagation()
                              setFolderDropOverId(item.id)
                              return
                            }
                            if (canToasterDropOnFile) {
                              event.preventDefault()
                              event.stopPropagation()
                              setFolderDropOverId(item.id)
                              if (typeof drag.showTipAt === 'function') {
                                drag.showTipAt(
                                  event.currentTarget,
                                  item.name,
                                  '用「' + ((draggedToaster && draggedToaster.name) || '面包机') + '」处理：',
                                )
                              }
                            }
                            return
                          }
                          if (!canAcceptFiles) return
                          if (dockReorder.isDragging() || !drag || drag.isEmpty() || drag.blocked(item.path)) return
                          event.preventDefault()
                          event.stopPropagation()
                          setFolderDropOverId(item.id)
                          drag.showTipAt(
                            event.currentTarget,
                            item.name,
                            event.ctrlKey || isDockSourceDrag ? '复制到 ' : '移动到 ',
                          )
                        },
                        onDragOver: (event) => {
                          if (sortMode && dockReorder.isDragging()) {
                            event.preventDefault()
                            event.stopPropagation()
                            if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
                            dockReorder.dragOverTarget(item.id)
                            return
                          }
                          if (drag && typeof drag.isToasterDragging === 'function' && drag.isToasterDragging()) {
                            if (canAcceptFiles) {
                              event.preventDefault()
                              event.stopPropagation()
                              if (event.dataTransfer) event.dataTransfer.dropEffect = 'link'
                              if (folderDropOverId !== item.id) setFolderDropOverId(item.id)
                              return
                            }
                            if (canToasterDropOnFile) {
                              event.preventDefault()
                              event.stopPropagation()
                              if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
                              if (folderDropOverId !== item.id) setFolderDropOverId(item.id)
                            }
                            return
                          }
                          if (!canAcceptFiles) return
                          if (dockReorder.isDragging() || !drag || drag.isEmpty() || drag.blocked(item.path)) return
                          event.preventDefault()
                          event.stopPropagation()
                          if (event.dataTransfer) {
                            event.dataTransfer.dropEffect = event.ctrlKey || isDockSourceDrag ? 'copy' : 'move'
                          }
                          if (folderDropOverId !== item.id) setFolderDropOverId(item.id)
                        },
                        onDragLeave: (event) => {
                          const related = event.relatedTarget
                          if (related && event.currentTarget && event.currentTarget.contains(related)) return
                          if (folderDropOverId === item.id) {
                            setFolderDropOverId('')
                            if (drag && typeof drag.hideTip === 'function') drag.hideTip()
                          }
                        },
                        onDrop: (event) => {
                          if (sortMode && dockReorder.isDragging()) {
                            event.preventDefault()
                            event.stopPropagation()
                            dockReorder.commit(item.id)
                            return
                          }
                          if (drag && typeof drag.isToasterDragging === 'function' && drag.isToasterDragging()) {
                            if (canAcceptFiles) {
                              setFolderDropOverId('')
                              event.preventDefault()
                              event.stopPropagation()
                              const dragged = drag.getToasterDrag()
                              drag.clearToasterDrag()
                              if (dragged && dragged.toasterId) {
                                toasterClient.openWatchBindDialog(dragged.toasterId, item.path, win)
                              }
                              return
                            }
                            if (canToasterDropOnFile) {
                              setFolderDropOverId('')
                              event.preventDefault()
                              event.stopPropagation()
                              const dragged = drag.getToasterDrag()
                              drag.clearToasterDrag()
                              if (typeof drag.hideTip === 'function') drag.hideTip()
                              if (dragged && dragged.toasterId) {
                                toasterClient.handleDropOnToaster(dragged.toasterId, [item.path], win)
                              }
                            }
                            return
                          }
                          if (!canAcceptFiles) return
                          setFolderDropOverId('')
                          if (!drag || drag.isEmpty() || drag.blocked(item.path)) return
                          event.preventDefault()
                          event.stopPropagation()
                          drag.hideTip()
                          drag.dropInto(item.path, event)
                        },
                      },
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'fm-dock-close',
                          title: '取消停放',
                          'aria-label': '取消停放',
                          onClick: (event) => {
                            event.stopPropagation()
                            hideHoverCallout()
                            toasterClient.dockOp({ op: 'unpin', id: item.id, path: item.path, scope: 'global' }, win)
                          },
                        },
                        '×',
                      ),
                      h(
                        'div',
                        { className: 'fm-dock-tile-icon' },
                        item.dir
                          ? renderWatchedFolderGlyph({
                              h,
                              entry: item,
                              workspaceRoot: dockRoot,
                              workspaceFolders,
                              watchers: dockWatchers,
                              summaryMap,
                              compact: true,
                              showBadges: dockWatchers.length > 0,
                              onWatchClick: (event) =>
                                toasterClient.openFolderWatchersMenu(event, item, dockWatchers, win),
                              prismLenses: dockPrismLenses,
                              prismIconCache,
                              prismTheme: isGlass ? 'glass' : 'solid',
                              prismAppearance: isLight ? 'light' : 'dark',
                              prismBadgeDock: true,
                              showPrismBadge: dockPrismLenses.length > 0,
                              onPrismClick: () =>
                                prismClient &&
                                typeof prismClient.openFolderInPrism === 'function' &&
                                prismClient.openFolderInPrism(item.path, { surfaceId: win.id, win }),
                              onPrismContextMenu: (event) =>
                                prismClient &&
                                typeof prismClient.openBadgeContextMenu === 'function' &&
                                prismClient.openBadgeContextMenu(event, item, { surfaceId: win.id, win }),
                            })
                          : item.exists && icons && typeof icons.paintChipIcon === 'function'
                            ? h('span', {
                                key: 'chip-' + item.path,
                                className: 'fm-dock-chip-slot',
                                ref: (node) => {
                                  if (!node) return
                                  const chipKey = String(item.path || '') + '|' + String(item.dir ? 1 : 0)
                                  if (node.__fmChipKey === chipKey) return
                                  node.__fmChipKey = chipKey
                                  icons.paintChipIcon(node, item)
                                },
                              })
                            : renderToasterGlyph(h, 'doc', { size: 17 }),
                      ),
                    )
                  }),
                )
              : null,
          )
        : null,
    )

    if (isOverlay) {
      return h(
        'div',
        { className: 'fm-toaster-overlay-host', 'data-fm-toaster-overlay-host': '1' },
        expandedRailNode,
        allCardsDrawerNode,
        dragTagsNode,
        hoverCalloutNode,
      )
    }
    if (useExpandedFragment) {
      return h(React.Fragment, null, expandedRailNode, allCardsDrawerNode, dragTagsNode, hoverCalloutNode)
    }
    return expandedRailNode
  }

  return { ToasterRail }
}

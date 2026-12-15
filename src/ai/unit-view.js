// One AI unit's view inside an AI panel. A panel may render several unit views,
// one per session unit; this component is not the panel itself.
import { chronologicalRows, deriveRows, rowHasText, toolArguments } from './rows.js'
import { createRowCache } from './row-cache.js'
import { createStableRowHandlers, reconcileRows } from './row-memo.js'
import { pendingRowKey } from './pending.js'
import { createDshPrimitives } from './dsh-primitives.js'
import { approvalOutcome, legacyAnswerBatch, normalizeAnswers } from './interactive.js'
import { createInteractiveCard, createNativePendingCard } from './interactive-card.js'
import { infoCircleSvg } from '../ui/chrome-icons.js'
import { usePresence } from '../ui/presence.js'
import {
  OVERLAY_SCROLL_HOT_ZONE_PX,
  OVERLAY_SCROLL_IDLE_MS,
  notifyOverlayScrollbarHide,
  notifyOverlayScrollbarSync,
} from '../ui/overlay-scrollbar.js'
import { isRootPath } from '../core/paths.js'
import {
  BOOKMARK_DRAWER_DEFAULT_W,
  clampBookmarkDrawerWidth,
  createBookmarkSpine,
  resolveBookmarkDrawerLayout,
  resolveReadingAnchor,
  sameSpineCallout,
} from './bookmark-drawer.js'
import { projectionBadges } from './projection-badges.js'
import {
  FLOW_VIRTUAL_OVERSCAN,
  MIN_ROW_HEIGHT,
  computeAlignedScrollTop,
  computeReadingColumnWidth,
  computeRowWindow,
  estimateRowHeight,
  planSmoothScroll,
  rowOffsetByKey,
  scrollbarThumb,
  startSmoothFlowGlide,
} from './row-virtualizer.js'
import { applyTurnTails } from './native-rows.js'
import {
  AUTO_COMPRESS_MIN_CHARS,
  USER_AUTO_FOLD_CHARS,
  collectCompactMessageImages,
  extractTimelineTurns,
  normalizeTurnText,
  resolveTurnCompactPlan,
  truncateUserPreview,
  turnAnswerHash,
} from './turn-summary-client.js'
import { decorateRowsWithPhaseChapters } from './rows-view.js'
import { PHASE_TYPES } from './phase-editor.js'
import {
  captureRetractVeilSlice,
  computeTailCushionPlan,
  isReducedMotionActive,
  reclaimTailCushionOnScroll,
} from './collapse-anchor.js'
import {
  bindWaterfallStickyHeader,
  captureWaterfallFlipSnapshot,
  layoutRelBottom,
  layoutRelTop,
  playWaterfallExpandFlip,
  playWaterfallJumpArrival,
  runCollapseAnchorLock,
  runExpandAnchorLock,
} from './phase-sticky-collapse.js'
import {
  bindPhaseUnitHandlers,
  buildLoadedTurnAnchors,
  expandPhaseInCollapseState,
  findCollapsedOwnerPhase,
  reconcilePhasesLoadedWithMinSeq,
  startTimelineHistoryAutoSync,
} from './phase-unit-controller.js'
import {
  foldedTurnSet,
  groupTurnProcesses,
  isTurnProcessHidden,
  rehomeFoldedTurnTails,
  resolveActiveTurn,
  runningTailState,
  turnEndTime,
  turnProcessOpen,
  turnStartTime,
} from './turn-fold.js'

export { createInteractiveCard, createNativePendingCard }

export async function executePaginatedTurnJump({
  targetTurn,
  targetSeq,
  getState,
  loadEarlier,
  scrollToMatch,
  onFallbackOldest,
  maxPages = 20,
  waitMs = 40,
} = {}) {
  const wt = targetTurn > 0 ? targetTurn | 0 : 0,
    ws = targetSeq > 0 ? targetSeq | 0 : 0
  if ((!wt && !ws) || !getState) return false
  const each = (s, fn) => fn(s?.timelineTurns, 'anchorKey') || fn(s?.visibleDerivedRows, 'key')
  const mk = (h, k, dt, ds) => h && { key: h[k], turn: +h.turn || dt, seq: +h.seq || ds }
  const pick = (a, k) =>
    mk(
      a &&
        ((ws && a.find((x) => x?.[k] && (+x.seq === ws || (x.startSeq > 0 && x.endSeq >= ws && x.startSeq <= ws)))) ||
          (wt && a.find((x) => x?.[k] && +x.turn === wt))),
      k,
      wt,
      ws,
    )
  const wait = () => waitMs > 0 && new Promise((r) => setTimeout(r, waitMs))
  let s = getState(),
    m
  for (let w = 0; w < 80 && s?.seeding && !each(s, (a) => a?.length); w++) {
    await wait()
    s = getState()
  }
  if ((m = each(s, pick))) return (scrollToMatch?.(m), true)
  for (let p = 0, po = +s?.oldestSeq || 0; p < maxPages && s?.hasMore && loadEarlier; p++) {
    await loadEarlier()
    await wait()
    s = getState()
    if ((m = each(s, pick))) return (scrollToMatch?.(m), true)
    const no = +s?.oldestSeq || 0
    if (po && no >= po) break
    if (no) po = no
  }
  onFallbackOldest?.(
    each(s, (a, k) =>
      mk(
        a?.find((i) => i?.[k]),
        k,
        0,
        0,
      ),
    ) || null,
  )
  return false
}

// A stable empty list keeps the row-cache key from changing on every render
// when a window has no conversation (or no optimistic rows) yet.
const EMPTY_ROWS = Object.freeze([])
const EMPTY_PENDING = Object.freeze([])
// Delay revealing the AI panel's custom scrollbar after opening or switching
// sessions until height/width measurements settle, preventing the thumb from
// visibly shrinking from long to short while long transcripts finish layout.
const SCROLLBAR_SETTLE_MS = 280
const SCROLLBAR_MAX_WAIT_MS = 900

export function createAiUnitView(deps) {
  const h = deps.h
  const React = deps.React
  const EMPTY_SET = Object.freeze(new Set())
  const rowsView = deps.rowsView
  const primitives =
    (rowsView && rowsView.primitives) ||
    deps.primitives ||
    createDshPrimitives({ h, React, uiPrimitives: deps.uiPrimitives })
  const renderMarkdown = rowsView && typeof rowsView.renderMarkdown === 'function' ? rowsView.renderMarkdown : null
  const flowNodes = deps.flowNodes
  const scrollMemory = deps.scrollMemory || null
  const setFlowPinned = typeof deps.setFlowPinned === 'function' ? deps.setFlowPinned : null
  const isFlowPinned = typeof deps.isFlowPinned === 'function' ? deps.isFlowPinned : null
  const setPagingAnchorKey = typeof deps.setPagingAnchorKey === 'function' ? deps.setPagingAnchorKey : null
  const getPagingAnchorKey = typeof deps.getPagingAnchorKey === 'function' ? deps.getPagingAnchorKey : null
  const getPagingAnchor = typeof deps.getPagingAnchor === 'function' ? deps.getPagingAnchor : null
  const markPagingAnchorApplied =
    typeof deps.markPagingAnchorApplied === 'function' ? deps.markPagingAnchorApplied : null
  const subscribePagingAnchor = typeof deps.subscribePagingAnchor === 'function' ? deps.subscribePagingAnchor : null
  const setGlobalSpineCallout = typeof deps.setSpineCallout === 'function' ? deps.setSpineCallout : null
  const getDragSelection = deps.getDragSelection
  const setDropTarget = deps.setDropTarget
  const clearDropTarget = deps.clearDropTarget
  const hideDropTip = deps.hideDropTip
  const references = deps.references
  const focusWindowInput = deps.focusWindowInput
  const setTip = deps.setTip
  const baseName = deps.baseName
  const loadEarlier = deps.loadEarlier
  const forkAtMessage = deps.forkAtMessage
  const openInHost = deps.openInHost
  const previewFile = typeof deps.previewFile === 'function' ? deps.previewFile : null
  const previewTurnDiff = typeof deps.previewTurnDiff === 'function' ? deps.previewTurnDiff : null
  const previewTurnCommitDiff = typeof deps.previewTurnCommitDiff === 'function' ? deps.previewTurnCommitDiff : null
  const showInFiles = typeof deps.showInFiles === 'function' ? deps.showInFiles : null
  const stopWindow = deps.stopWindow
  const scrollToEnd = deps.scrollToEnd || null
  const withdrawQueued = deps.withdrawQueued || null
  const sendQueuedNow = deps.sendQueuedNow || null
  const rpc = deps.rpc || null
  const patchWindowAi = deps.patchWindowAi || null
  const turnSummaryClient = deps.turnSummaryClient || null
  const phaseClient = deps.phaseClient || null
  const setGlobalPhaseOverlay = typeof deps.setPhaseOverlay === 'function' ? deps.setPhaseOverlay : null
  const registerTurnJumper = typeof deps.registerTurnJumper === 'function' ? deps.registerTurnJumper : null
  const getSettings = typeof deps.getSettings === 'function' ? deps.getSettings : null
  const saveAiSettings = typeof deps.saveAiSettings === 'function' ? deps.saveAiSettings : null
  const onOpenUsageLedger = typeof deps.onOpenUsageLedger === 'function' ? deps.onOpenUsageLedger : null
  const compactDiag = deps.compactDiag || null
  const ErrorBoundary = typeof deps.ErrorBoundary === 'function' ? deps.ErrorBoundary : null
  const defaultOnSidechat = typeof deps.onSidechat === 'function' ? deps.onSidechat : null
  const onNativePendingAnswered =
    typeof deps.onNativePendingAnswered === 'function' ? deps.onNativePendingAnswered : null
  // The approval/question card is built by the exported factory above so the
  // Node test can mount the same component with a minimal React stub.
  const InteractiveCard = createInteractiveCard({ h, React, setTip })
  const NativePendingCard = createNativePendingCard({ h, React, InteractiveCard })
  const TimelineView = typeof deps.TimelineView === 'function' ? deps.TimelineView : () => null
  const prewarmOverlayChunk = typeof deps.prewarmOverlayChunk === 'function' ? deps.prewarmOverlayChunk : null
  const TurnSearchBar = typeof deps.TurnSearchBar === 'function' ? deps.TurnSearchBar : () => null
  const PhaseOrganizeModal = typeof deps.PhaseOrganizeModal === 'function' ? deps.PhaseOrganizeModal : null
  const shield = deps.shield || null
  const { BookmarkSpine } = createBookmarkSpine({ h, React })

  function iconSvg(size, strokeWidth, ...children) {
    return h(
      'svg',
      {
        width: size,
        height: size,
        viewBox: '0 0 16 16',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
      },
      ...children,
    )
  }

  function renderFoldAllPhasesIcon(allCollapsed) {
    return iconSvg(
      14,
      1.45,
      h('path', { d: 'M3 3h10' }),
      h('path', { d: 'M3 13h10' }),
      allCollapsed
        ? h('path', { d: 'M5.5 7.2 8 4.8l2.5 2.4M5.5 8.8 8 11.2l2.5-2.4' })
        : h('path', { d: 'M5.5 5.2 8 7.5l2.5-2.3M5.5 10.8 8 8.5l2.5 2.3' }),
    )
  }

  function renderTimelineIcon() {
    return iconSvg(
      14,
      1.45,
      h('line', { x1: 3.8, y1: 3.5, x2: 3.8, y2: 12.5, strokeWidth: 1.1, opacity: 0.55 }),
      h('circle', { cx: 3.8, cy: 3.6, r: 1.35, fill: 'currentColor', stroke: 'none' }),
      h('circle', { cx: 3.8, cy: 8, r: 1.35, fill: 'currentColor', stroke: 'none' }),
      h('circle', { cx: 3.8, cy: 12.4, r: 1.35, fill: 'currentColor', stroke: 'none' }),
      h('path', { d: 'M7.2 3.6h6' }),
      h('path', { d: 'M7.2 8h4.6' }),
      h('path', { d: 'M7.2 12.4h6' }),
    )
  }

  function renderSearchIcon() {
    return iconSvg(14, 1.5, h('circle', { cx: 7, cy: 7, r: 4.2 }), h('path', { d: 'M10.2 10.2L13.4 13.4' }))
  }

  function renderGearIcon() {
    return iconSvg(
      14,
      1.4,
      h('circle', { cx: 8, cy: 8, r: 2.3 }),
      h('path', {
        d: 'M13.2 8a5.2 5.2 0 0 0-.08-.9l1.4-1.08-1.35-2.34-1.66.66a5.1 5.1 0 0 0-1.56-.9L9.7 1.7H6.3l-.25 1.74a5.1 5.1 0 0 0-1.56.9l-1.66-.66-1.35 2.34 1.4 1.08a5.2 5.2 0 0 0 0 1.8l-1.4 1.08 1.35 2.34 1.66-.66a5.1 5.1 0 0 0 1.56.9l.25 1.74h3.4l.25-1.74a5.1 5.1 0 0 0 1.56-.9l1.66.66 1.35-2.34-1.4-1.08c.05-.3.08-.6.08-.9Z',
      }),
    )
  }

  // The Node smoke tests may use a React stub without `useMemo`/
  // `useCallback`. The choice is fixed when the column factory is created, so a
  // real React renderer always sees the same hook calls; without the hooks the
  // component still renders and the row cache recycles the derived list.
  const useMemoSafe =
    React && typeof React.useMemo === 'function'
      ? (factory, deps) => React.useMemo(factory, deps)
      : (factory) => factory()
  const useCallbackSafe =
    React && typeof React.useCallback === 'function' ? (fn, deps) => React.useCallback(fn, deps) : (fn) => fn
  const useLayoutEffectSafe =
    React && typeof React.useLayoutEffect === 'function'
      ? React.useLayoutEffect
      : React && typeof React.useEffect === 'function'
        ? React.useEffect
        : null
  const useEffectSafe = React && typeof React.useEffect === 'function' ? React.useEffect : null

  // Per-session measured row height cache (LRU capped at 24 sessions) so closing/reopening
  // the AI panel or switching tabs starts Render 1 with real measured heights instead of
  // falling back to estimates and causing 1-2 frame virtualizer scroll drift.
  const MAX_PERSISTED_HEIGHT_SESSIONS = 24
  const persistedHeightsBySession = new Map()
  function readPersistedHeights(sid, width) {
    if (!sid) return new Map()
    const entry = persistedHeightsBySession.get(sid)
    if (!entry || !(entry.map instanceof Map)) return new Map()
    persistedHeightsBySession.delete(sid)
    persistedHeightsBySession.set(sid, entry)
    if (width > 0 && entry.width > 0 && entry.width !== width) {
      const ratio = entry.width / width
      const scaled = new Map()
      for (const [k, v] of entry.map.entries()) {
        scaled.set(k, Math.max(MIN_ROW_HEIGHT, Math.round(v * ratio)))
      }
      return scaled
    }
    return new Map(entry.map)
  }
  function rememberPersistedHeights(sid, width, map) {
    if (!sid || !(map instanceof Map) || map.size === 0) return
    persistedHeightsBySession.delete(sid)
    persistedHeightsBySession.set(sid, { width: Number(width) || 0, map: new Map(map) })
    while (persistedHeightsBySession.size > MAX_PERSISTED_HEIGHT_SESSIONS) {
      const oldest = persistedHeightsBySession.keys().next().value
      if (oldest === undefined) break
      persistedHeightsBySession.delete(oldest)
    }
  }
  function captureFlowAnchor(node) {
    if (!node || typeof node.querySelectorAll !== 'function' || typeof node.getBoundingClientRect !== 'function') {
      return null
    }
    const flowRect = node.getBoundingClientRect()
    if (!flowRect || !Number.isFinite(flowRect.top)) return null
    let fallbackPhase = null
    for (const item of node.querySelectorAll('.fm-ai-vitem[data-row-key]')) {
      const kind = item ? item.getAttribute('data-row-kind') || '' : ''
      if (!item || item.hidden || kind === 'turn-process') continue
      const rect = item.getBoundingClientRect()
      if (!rect || rect.height <= 0 || rect.bottom <= flowRect.top + 1) continue
      const key = item.getAttribute('data-row-key')
      if (!key) continue
      const candidate = { anchorKey: key, anchorOffset: Math.round((rect.top - flowRect.top) * 10) / 10 }
      if (kind === 'phase-header' || kind === 'phase-footer' || kind === 'phase-seam') {
        if (!fallbackPhase) fallbackPhase = candidate
        continue
      }
      return candidate
    }
    return fallbackPhase
  }

  function AiUnitView(props) {
    const win = props.win
    const pureFloatMode = props.pureFloatMode === true
    const hideWindowChrome = props.hideWindowChrome === true || pureFloatMode
    const forkAtSeq =
      Number.isFinite(Number(props.forkAtSeq)) && Number(props.forkAtSeq) > 0 ? Math.floor(Number(props.forkAtSeq)) : 0
    const onSidechatProp = typeof props.onSidechat === 'function' ? props.onSidechat : defaultOnSidechat
    const onBringToMainProp = typeof props.onBringToMain === 'function' ? props.onBringToMain : null
    const effectiveLoadEarlier = typeof props.onLoadEarlier === 'function' ? props.onLoadEarlier : loadEarlier
    const onPopOut = !hideWindowChrome && typeof props.onPopOut === 'function' ? props.onPopOut : null
    const onCloseUnit = !hideWindowChrome && typeof props.onCloseUnit === 'function' ? props.onCloseUnit : null
    const mathReady = Number(props.mathReady) || 0
    const ai = win.ai || {}
    const conv = ai.conv || null
    const rows = conv && Array.isArray(conv.rows) ? conv.rows : EMPTY_ROWS
    // The conversation reducer appends to `conv.rows` in place, so the array
    // reference alone is not a render signal. Include its length or a committed
    // assistant reply will not reach `deriveRows` until a tab switch remounts
    // this column (the live reasoning tail has its own element and stays visible).
    const rowCount = rows.length
    const orderedRows = useMemoSafe(() => chronologicalRows(rows), [rows, rowCount])
    const sessionId = conv ? conv.sessionId : null
    const effectiveFolderPath = String((ai && ai.folderPath) || (win && (win.folderPath || win.path)) || '')
    const isDriveRootColdStart = Boolean(!sessionId && !pureFloatMode && isRootPath(effectiveFolderPath))
    const [inheritedFoldState, setInheritedFoldState] = React.useState({
      sessionId: null,
      forkAtSeq: 0,
      expanded: false,
    })
    const inheritedExpanded = Boolean(
      inheritedFoldState.sessionId === sessionId &&
      inheritedFoldState.forkAtSeq === forkAtSeq &&
      inheritedFoldState.expanded === true,
    )
    const toggleInheritedContext = () => {
      setInheritedFoldState((prev) => {
        const same = prev.sessionId === sessionId && prev.forkAtSeq === forkAtSeq
        return { sessionId, forkAtSeq, expanded: same ? !prev.expanded : true }
      })
    }
    const nativePending =
      ai.nativePending &&
      typeof ai.nativePending === 'object' &&
      (!ai.nativePending.sessionId || !sessionId || String(ai.nativePending.sessionId) === String(sessionId))
        ? ai.nativePending
        : null
    const dragSelection = getDragSelection()
    const [scrollInfo, setScrollInfo] = React.useState({ top: 0, height: 0, scrollHeight: 0, width: 0 })
    const scrollInfoRef = React.useRef(scrollInfo)
    scrollInfoRef.current = scrollInfo
    // Whole-turn fold overrides are per session. A session switch discards the
    // map by comparing the stored sessionId instead of resetting in an effect.
    const [turnFold, setTurnFold] = React.useState({ sessionId: null, turns: {} })
    const [, bumpDisclosureTick] = React.useState(0)
    const [measureEpoch, setMeasureEpoch] = React.useState(0)
    const measureBurstRef = React.useRef({ count: 0, rafId: 0 })
    const [pagingFull, setPagingFull] = React.useState(false)
    const pagingRef = React.useRef(false)
    const pagingTimerRef = React.useRef(null)
    const anchorGuardRef = React.useRef(null)
    const activeSessionRef = React.useRef(sessionId)
    activeSessionRef.current = sessionId
    const [scrollbarReadyToken, setScrollbarReadyToken] = React.useState('')
    // Local AI panel view state (never persisted into `state.panelState`).
    const aiSettings = (getSettings && getSettings() && getSettings().ai) || {}
    const autoPrecompressPref = aiSettings.panelAutoPrecompress !== false
    const phaseChaptersEnabledPref = aiSettings.panelPhaseChaptersEnabled !== false
    const timelineBookmarkDrawerPref = aiSettings.panelTimelineBookmarkDrawer !== false
    const aiSearchEnabledPref = aiSettings.panelAiSearchEnabled !== false
    const foldLongUserPref = aiSettings.panelFoldLongUserMessages !== false
    const doubleClickCompactPref = aiSettings.panelDoubleClickCompact !== false
    const [compactModeState, setCompactModeState] = React.useState({
      sessionId: null,
      override: null,
    })
    const [timelineMode, setTimelineModeRaw] = React.useState(false)
    const [workspaceWidth, setWorkspaceWidth] = React.useState(0)
    const [drawerWidth, setDrawerWidth] = React.useState(BOOKMARK_DRAWER_DEFAULT_W)
    const [drawerEditMode, setDrawerEditMode] = React.useState(false)
    const [autoCloseOnJump, setAutoCloseOnJump] = React.useState(false)
    const [spineHydratingId, setSpineHydratingId] = React.useState('')
    const [spineHoverState, setSpineHoverState] = React.useState(null)
    const spineHoverRef = React.useRef(null)
    const [, bumpPagingAnchorTick] = React.useState(0)
    const [readingAnchor, setReadingAnchor] = React.useState({ activePhaseId: '', activeTurn: 0 })
    const readingAnchorRef = React.useRef(readingAnchor)
    readingAnchorRef.current = readingAnchor
    const [drawerSplitDragging, setDrawerSplitDragging] = React.useState(false)
    const drawerSplitDraggingRef = React.useRef(false)
    const drawerElRef = React.useRef(null)
    const flowShellRef = React.useRef(null)
    const drawerModeRef = React.useRef('')
    const drawerWarmSessionRef = React.useRef('')
    const drawerAnimatingRef = React.useRef(false)
    const drawerAnimTimerRef = React.useRef(null)
    const activeDrawerAnimsRef = React.useRef([])
    const flowHorizPadRef = React.useRef(20)
    const flowUpdateRef = React.useRef(null)
    const dockMotionRef = React.useRef({ mode: '', visible: false, baseline: null })
    const workspaceRef = React.useRef(null)
    const prevDrawerLayoutModeRef = React.useRef('')
    const splitterCleanupRef = React.useRef(null)
    const cancelActiveDrawerAnims = () => {
      if (activeDrawerAnimsRef.current.length === 0) return
      for (const anim of activeDrawerAnimsRef.current) {
        try {
          if (anim && typeof anim.cancel === 'function') anim.cancel()
        } catch {}
      }
      activeDrawerAnimsRef.current = []
    }
    const captureDockBaseline = () => {
      const flow = flowNodes.get(win.id)
      if (!flow || typeof flow.getBoundingClientRect !== 'function') return null
      const fr = flow.getBoundingClientRect()
      const shellEl = flowShellRef.current
      const shellRect =
        shellEl && typeof shellEl.getBoundingClientRect === 'function' ? shellEl.getBoundingClientRect() : null
      const drawerEl = drawerElRef.current
      const drawerRect =
        drawerEl && typeof drawerEl.getBoundingClientRect === 'function' ? drawerEl.getBoundingClientRect() : null
      let itemLeft = null
      let itemWidth = 0
      if (typeof flow.querySelectorAll === 'function') {
        for (const item of flow.querySelectorAll('.fm-ai-vitem[data-row-key]')) {
          if (!item || item.hidden) continue
          const r = item.getBoundingClientRect()
          if (r && r.height > 0 && r.bottom >= fr.top - 4 && r.top <= fr.bottom + 4) {
            itemLeft = r.left
            itemWidth = r.width
            break
          }
        }
      }
      const gap = (Number(flow.scrollHeight) || 0) - (Number(flow.scrollTop) || 0) - (Number(flow.clientHeight) || 0)
      const pinned = Boolean(isFlowPinned && isFlowPinned(win.id) && gap <= 24)
      return {
        anchor: pinned ? null : captureFlowAnchor(flow),
        itemLeft,
        itemWidth,
        flowShellLeft: shellRect ? shellRect.left : fr.left,
        drawerWidth: drawerRect && drawerRect.width > 0 ? drawerRect.width : 0,
      }
    }
    const setTimelineMode = (next) => {
      dockMotionRef.current.baseline = drawerModeRef.current === 'docked' ? captureDockBaseline() : null
      setTimelineModeRaw((prev) => {
        const resolved = typeof next === 'function' ? Boolean(next(prev)) : Boolean(next)
        if (!resolved && drawerElRef.current) notifyOverlayScrollbarHide(drawerElRef.current)
        return resolved
      })
    }
    const sessionPhasesRef = React.useRef([])
    const timelineTurnsRef = React.useRef([])
    const [searchOpen, setSearchOpen] = React.useState(false)
    const [settingsOpen, setSettingsOpen] = React.useState(false)
    const [compactOverrides, setCompactOverrides] = React.useState({
      sessionId: null,
      expanded: new Set(),
      forced: new Set(),
    })
    const [userFoldOverrides, setUserFoldOverrides] = React.useState({
      sessionId: null,
      expanded: new Set(),
      folded: new Set(),
      forced: new Set(),
    })
    const [returnJumpState, setReturnJumpState] = React.useState({
      sessionId: null,
      active: false,
      returnScrollTop: 0,
      returnPinned: false,
      returnRowKey: '',
      startedAt: 0,
    })
    const [returnJumpCheckTick, bumpReturnJumpCheckTick] = React.useState(0)
    const [smoothPinKey, setSmoothPinKey] = React.useState('')
    const smoothPinTimerRef = React.useRef(null)
    const smoothGlideStopRef = React.useRef(null)
    const jumpArrivalCancelRef = React.useRef(null)
    const smoothGlidingRef = React.useRef(false)
    const cancelSmoothGlide = (releasePin = false) => {
      const wasGliding = smoothGlidingRef.current
      smoothGlidingRef.current = false
      if (typeof jumpArrivalCancelRef.current === 'function') {
        const stopArrival = jumpArrivalCancelRef.current
        jumpArrivalCancelRef.current = null
        stopArrival()
      }
      if (typeof smoothGlideStopRef.current === 'function') {
        const stop = smoothGlideStopRef.current
        smoothGlideStopRef.current = null
        stop()
      }
      if (smoothPinTimerRef.current) {
        clearTimeout(smoothPinTimerRef.current)
        smoothPinTimerRef.current = null
      }
      if (releasePin) setSmoothPinKey('')
      if (wasGliding && releasePin) {
        if (typeof flowUpdateRef.current === 'function') flowUpdateRef.current()
        if (typeof syncStickyRef.current === 'function') syncStickyRef.current()
      }
    }
    React.useEffect(() => () => cancelSmoothGlide(false), [])
    const [changedMetaTick, bumpChangedMetaTick] = React.useState(0)
    const [summaryTick, bumpSummaryTick] = React.useState(0)
    const [phaseTick, bumpPhaseTick] = React.useState(0)
    // Wave 1.5 local UI state (never persisted into `state.panelState`).
    const [collapsedPhasesState, setCollapsedPhasesState] = React.useState({
      sessionId: null,
      allCollapsed: false,
      overrides: new Set(),
    })
    const [timelineSyncState, setTimelineSyncState] = React.useState({
      sessionId: null,
      syncing: false,
      capped: false,
      failed: false,
      retryToken: 0,
    })
    const nearTopLoadRef = React.useRef(null)
    const convHasMoreRef = React.useRef(false)
    const convEarliestSeqRef = React.useRef(Infinity)
    const decoratedFlowRowsRef = React.useRef([])
    const scrollToRowKeyRef = React.useRef(null)
    const effectiveCollapsedPhaseIdsRef = React.useRef(EMPTY_SET)
    const [inlineConfirmState, setInlineConfirmState] = React.useState({
      sessionId: null,
      confirm: null,
    })
    const [organizeModal, setOrganizeModal] = React.useState(null)
    const setPhaseOverlay = setGlobalPhaseOverlay || (() => {})
    const [stickyPhase, setStickyPhase] = React.useState(null)
    const stickySlotRef = React.useRef(null)
    const stickyStateRef = React.useRef({ phaseId: null, isAlt: false })
    const stickyMountedRef = React.useRef({ phaseId: null, isAlt: false })
    const syncStickyRef = React.useRef(null)
    const veilLayerRef = React.useRef(null)
    const tailCushionElRef = React.useRef(null)
    const tailCushionPxRef = React.useRef(0)
    const [tailCushionPx, setTailCushionPxState] = React.useState(0)
    const collapseAnchorRef = React.useRef(null)
    const [collapseAnchorTick, bumpCollapseAnchorTick] = React.useState(0)
    const expandAnchorRef = React.useRef(null)
    const [expandAnchorTick, bumpExpandAnchorTick] = React.useState(0)
    const mountedRangeRef = React.useRef({ start: 0, end: 0 })
    const syncReadingAnchorRef = React.useRef(null)
    const decoratedFlowRowByKeyRef = React.useRef(new Map())
    const answerHashCacheRef = React.useRef({ sessionId: null, map: new Map() })
    if (answerHashCacheRef.current.sessionId !== sessionId) {
      answerHashCacheRef.current = { sessionId, map: new Map() }
    }
    const answerHashCache = answerHashCacheRef.current.map
    const spineHandlersRef = React.useRef(null)
    const stableSpineHandlers = useMemoSafe(
      () => ({
        onHoverChange: (next) => spineHandlersRef.current && spineHandlersRef.current.onHoverChange(next),
        onOpenDrawer: () => spineHandlersRef.current && spineHandlersRef.current.onOpenDrawer(),
        onJumpChapter: (ph) => spineHandlersRef.current && spineHandlersRef.current.onJumpChapter(ph),
        onJumpOngoing: () => spineHandlersRef.current && spineHandlersRef.current.onJumpOngoing(),
      }),
      [],
    )
    const timelineHandlersRef = React.useRef(null)
    const stableTimelineHandlers = useMemoSafe(
      () => ({
        onIncrementalCheck: () => timelineHandlersRef.current && timelineHandlersRef.current.onIncrementalCheck(),
        onOpenOrganize: () => timelineHandlersRef.current && timelineHandlersRef.current.onOpenOrganize(),
        onCancelOrganize: () => timelineHandlersRef.current && timelineHandlersRef.current.onCancelOrganize(),
        onOpenResegment: () => timelineHandlersRef.current && timelineHandlersRef.current.onOpenResegment(),
        onPhaseContextMenu: (d) => timelineHandlersRef.current && timelineHandlersRef.current.onPhaseContextMenu(d),
        onShowPhaseRationale: (d) => timelineHandlersRef.current && timelineHandlersRef.current.onShowPhaseRationale(d),
        onLoadEarlierChapter: (ph) =>
          timelineHandlersRef.current && timelineHandlersRef.current.onLoadEarlierChapter(ph),
        onSelectChapter: (ph) => timelineHandlersRef.current && timelineHandlersRef.current.onSelectChapter(ph),
        onCommitEdit: (p) => timelineHandlersRef.current && timelineHandlersRef.current.onCommitEdit(p),
        onLoadEarlier: () => timelineHandlersRef.current && timelineHandlersRef.current.onLoadEarlier(),
        onResumeHistorySync: () => timelineHandlersRef.current && timelineHandlersRef.current.onResumeHistorySync(),
        onSelectTurnDrawer: (t) => timelineHandlersRef.current && timelineHandlersRef.current.onSelectTurn(t, true),
        onSelectTurnFull: (t) => timelineHandlersRef.current && timelineHandlersRef.current.onSelectTurn(t, false),
        onToggleAutoCloseOnJump: (n) =>
          timelineHandlersRef.current && timelineHandlersRef.current.onToggleAutoCloseOnJump(n),
        onEditModeChange: (e) => timelineHandlersRef.current && timelineHandlersRef.current.onEditModeChange(e),
        onClose: () => timelineHandlersRef.current && timelineHandlersRef.current.onClose(),
      }),
      [],
    )
    const lastCollapseLockAtRef = React.useRef(0)
    const prevTailRowLenRef = React.useRef(rows.length)
    const applyTailCushionPx = (px) => {
      const next = Math.max(0, Math.round(Number(px) || 0))
      tailCushionPxRef.current = next
      const el = tailCushionElRef.current
      if (el && el.style) {
        if (next > 0) {
          el.style.display = 'block'
          el.style.height = next + 'px'
        } else {
          el.style.display = 'none'
          el.style.height = '0px'
        }
      }
      setTailCushionPxState((prev) => (prev === next ? prev : next))
    }
    const waterfallFlipRef = React.useRef(null)
    const compactDiagMetaRef = React.useRef(null)
    const compactDiagWatchdogRef = React.useRef([])
    const clearCompactDiagWatchdog = () => {
      const handles = compactDiagWatchdogRef.current
      if (!Array.isArray(handles) || handles.length === 0) return
      compactDiagWatchdogRef.current = []
      for (const item of handles) {
        if (!item) continue
        try {
          if (item.kind === 'raf' && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(item.id)
          else if (item.kind === 'timer' && typeof clearTimeout === 'function') clearTimeout(item.id)
        } catch {
          /* ignore */
        }
      }
    }
    const scheduleCompactDiagWatchdog = (tag, targetRowKey) => {
      if (!compactDiag) return
      clearCompactDiagWatchdog()
      const snap = (phase) => {
        const meta = Object.assign(
          { phase: `${tag}:${phase}`, targetRowKey: targetRowKey || '' },
          compactDiagMetaRef.current || {},
        )
        compactDiag.captureFlowSnapshot(flowNodes.get(win.id), meta)
      }
      // Run post-animation verification after the 240ms GPU transition settles
      // so watchdog DOM/getComputedStyle probes never force layout mid-animation.
      if (typeof setTimeout === 'function') {
        const t2 = setTimeout(() => snap('post-420ms'), 380)
        compactDiagWatchdogRef.current.push({ kind: 'timer', id: t2 })
      }
    }
    const [compressToast, setCompressToast] = React.useState(null)
    const [diagToast, setDiagToast] = React.useState(null)
    const diagToastTimerRef = React.useRef(null)
    const compressToastRef = React.useRef({ sessionId: null, count: 0, lastAt: 0, hideTimer: null })
    const changedMetaRef = React.useRef({ sessionId: null, map: new Map() })
    if (changedMetaRef.current.sessionId !== sessionId) {
      changedMetaRef.current = { sessionId, map: new Map() }
    }
    const clearAnchorGuard = () => {
      const cur = anchorGuardRef.current
      if (!cur) return
      anchorGuardRef.current = null
      if (typeof cur.detach === 'function') cur.detach()
    }
    const clearPagingGuard = () => {
      if (pagingTimerRef.current) {
        clearTimeout(pagingTimerRef.current)
        pagingTimerRef.current = null
      }
      pagingRef.current = false
      setPagingFull(false)
    }
    if (useEffectSafe) {
      useEffectSafe(() => {
        clearPagingGuard()
        if (anchorGuardRef.current && anchorGuardRef.current.sessionId !== sessionId) {
          clearAnchorGuard()
        }
        return () => {
          clearPagingGuard()
          clearAnchorGuard()
        }
      }, [sessionId])
    }
    if (useEffectSafe && turnSummaryClient && typeof turnSummaryClient.subscribe === 'function') {
      useEffectSafe(() => turnSummaryClient.subscribe(() => bumpSummaryTick((v) => v + 1)), [turnSummaryClient])
    }
    if (useEffectSafe && phaseClient && typeof phaseClient.subscribe === 'function') {
      useEffectSafe(() => phaseClient.subscribe(() => bumpPhaseTick((v) => v + 1)), [phaseClient])
    }
    if (useEffectSafe && turnSummaryClient && typeof turnSummaryClient.subscribeCompressEvents === 'function') {
      useEffectSafe(() => {
        return turnSummaryClient.subscribeCompressEvents((ev) => {
          if (!ev || !sessionId || ev.sessionId !== sessionId) return
          if (ev.kind === 'error') {
            const msg = String(ev.message || '精简失败')
            if (diagToastTimerRef.current) clearTimeout(diagToastTimerRef.current)
            setDiagToast({ text: '精简失败：' + msg, seq: Date.now() })
            if (typeof setTimeout === 'function') {
              diagToastTimerRef.current = setTimeout(() => {
                diagToastTimerRef.current = null
                setDiagToast(null)
              }, 4200)
            }
            return
          }
          const delta = Math.max(0, Math.floor(Number(ev.count) || 0))
          if (delta <= 0) return
          const nowMs = Date.now()
          const st = compressToastRef.current
          const withinWindow = st.sessionId === sessionId && st.count > 0 && nowMs - st.lastAt <= 1200
          const nextCount = withinWindow ? st.count + delta : delta
          st.sessionId = sessionId
          st.count = nextCount
          st.lastAt = nowMs
          if (st.hideTimer) clearTimeout(st.hideTimer)
          setCompressToast({ count: nextCount, seq: nowMs })
          if (typeof setTimeout === 'function') {
            st.hideTimer = setTimeout(() => {
              st.hideTimer = null
              st.count = 0
              setCompressToast(null)
            }, 2500)
          }
        })
      }, [turnSummaryClient, sessionId])
    }
    if (useEffectSafe) {
      useEffectSafe(() => {
        setCompressToast(null)
        setDiagToast(null)
        setReturnJumpState({
          sessionId,
          active: false,
          returnScrollTop: 0,
          returnPinned: false,
          returnRowKey: '',
          startedAt: 0,
        })
        cancelSmoothGlide(true)
        applyTailCushionPx(0)
        collapseAnchorRef.current = null
        expandAnchorRef.current = null
        if (diagToastTimerRef.current) {
          clearTimeout(diagToastTimerRef.current)
          diagToastTimerRef.current = null
        }
        return () => {
          const st = compressToastRef.current
          if (st.hideTimer) {
            clearTimeout(st.hideTimer)
            st.hideTimer = null
          }
          st.count = 0
          if (diagToastTimerRef.current) {
            clearTimeout(diagToastTimerRef.current)
            diagToastTimerRef.current = null
          }
          clearCompactDiagWatchdog()
          clearVscrollIdle()
          if (typeof thumbDragCleanupRef.current === 'function') {
            thumbDragCleanupRef.current()
          }
          vscrollStateRef.current.visible = false
          vscrollStateRef.current.hot = false
          vscrollStateRef.current.thumbHover = false
          vscrollStateRef.current.dragging = false
          syncVscrollClasses()
          cancelSmoothGlide(false)
        }
      }, [sessionId])
    }
    // Share compact mode & per-turn expand/collapse overrides across all windows viewing the same sessionId.
    const sharedViewState =
      sessionId && turnSummaryClient && typeof turnSummaryClient.getViewState === 'function'
        ? turnSummaryClient.getViewState(sessionId)
        : null
    const compactMode =
      sharedViewState && typeof sharedViewState.compactModeOverride === 'boolean'
        ? sharedViewState.compactModeOverride
        : compactModeState.sessionId === sessionId && typeof compactModeState.override === 'boolean'
          ? compactModeState.override
          : true
    const effectiveExpandedSeqs = sharedViewState
      ? sharedViewState.expandedSeqs
      : compactOverrides.sessionId === sessionId
        ? compactOverrides.expanded
        : EMPTY_SET
    const effectiveForcedSeqs = sharedViewState
      ? sharedViewState.forcedCompactSeqs
      : compactOverrides.sessionId === sessionId
        ? compactOverrides.forced
        : EMPTY_SET
    const effectiveUserExpandedSeqs = sharedViewState
      ? sharedViewState.userExpandedSeqs
      : userFoldOverrides.sessionId === sessionId
        ? userFoldOverrides.expanded
        : EMPTY_SET
    const effectiveUserFoldedSeqs = sharedViewState
      ? sharedViewState.userFoldedSeqs
      : userFoldOverrides.sessionId === sessionId
        ? userFoldOverrides.folded
        : EMPTY_SET
    const effectiveUserForcedSeqs = sharedViewState
      ? sharedViewState.userForcedCompactSeqs
      : userFoldOverrides.sessionId === sessionId
        ? userFoldOverrides.forced
        : EMPTY_SET
    const setSessionCompactMode = (next) => {
      if (sessionId && turnSummaryClient && typeof turnSummaryClient.setCompactMode === 'function') {
        turnSummaryClient.setCompactMode(sessionId, next)
      } else {
        setCompactModeState({ sessionId, override: next })
      }
    }
    const [jumpHighlightKey, setJumpHighlightKey] = React.useState('')
    const [pendingJumpState, setPendingJumpState] = React.useState({
      rowKey: '',
      targetTop: 0,
      align: 'center',
      smooth: false,
      token: 0,
      attempts: 0,
    })
    const pendingJumpRef = React.useRef({
      rowKey: '',
      targetTop: 0,
      align: 'center',
      smooth: false,
      token: 0,
      attempts: 0,
    })
    const updatePendingJump = (next) => {
      pendingJumpRef.current = next
      setPendingJumpState(next)
    }
    const prepareCollapseAnchor = (opts = {}) => {
      const targetRowKey = String(opts.targetRowKey || '')
      if (!targetRowKey) return
      const flow = flowNodes.get(win.id)
      const ownerPhaseId = opts.ownerPhaseId ? String(opts.ownerPhaseId) : ''
      const rowKeys = Array.isArray(opts.rowKeys)
        ? opts.rowKeys.filter(Boolean)
        : opts.rowKey
          ? [String(opts.rowKey)]
          : []
      let stickySafeTop = ownerPhaseId ? 6 : 12
      if (!ownerPhaseId && stickyStateRef.current && stickyStateRef.current.phaseId && stickySlotRef.current) {
        const barEl = stickySlotRef.current.firstElementChild
        const barH = barEl && barEl.offsetHeight ? barEl.offsetHeight : 38
        stickySafeTop = 6 + barH + 8
      }
      let fr = null
      let clickRelY = null
      let origTop = null
      let origBottom = null
      if (flow && typeof flow.getBoundingClientRect === 'function') {
        fr = flow.getBoundingClientRect()
        if (typeof opts.clickClientY === 'number' && Number.isFinite(opts.clickClientY)) {
          clickRelY = opts.clickClientY - fr.top
        }
        if (!ownerPhaseId && rowKeys.length > 0 && typeof flow.querySelectorAll === 'function') {
          const keySet = new Set(rowKeys)
          let minT = Infinity
          let maxB = -Infinity
          flow.querySelectorAll('.fm-ai-vitem[data-row-key]').forEach((el) => {
            if (el.hidden || typeof el.getBoundingClientRect !== 'function') return
            const k = el.getAttribute('data-row-key')
            if (!k || !keySet.has(k)) return
            const r = el.getBoundingClientRect()
            if (r.height <= 0) return
            minT = Math.min(minT, r.top - fr.top)
            maxB = Math.max(maxB, r.bottom - fr.top)
          })
          if (Number.isFinite(minT) && Number.isFinite(maxB) && maxB > minT) {
            origTop = minT
            origBottom = maxB
          }
        }
      }
      const veilSlice =
        flow && !isReducedMotionActive()
          ? captureRetractVeilSlice(flow, ownerPhaseId ? { phaseId: ownerPhaseId } : { rowKeys })
          : null
      waterfallFlipRef.current = null
      expandAnchorRef.current = null
      clearAnchorGuard()
      if (pendingJumpRef.current && pendingJumpRef.current.rowKey) {
        updatePendingJump({
          rowKey: '',
          targetTop: 0,
          align: 'center',
          smooth: false,
          token: pendingJumpRef.current.token + 1,
          attempts: 0,
        })
      }
      if (setFlowPinned) setFlowPinned(win.id, false)
      initialBottomRef.current.settled = true
      initialBottomRef.current.restoredSaved = true
      hasSavedUnpinnedScrollRef.current = true
      cancelSmoothGlide(false)
      setSmoothPinKey(targetRowKey)
      collapseAnchorRef.current = {
        targetRowKey,
        anchorMode: opts.anchorMode || (ownerPhaseId ? 'sticky-top' : 'safe-top'),
        ownerPhaseId,
        phaseType: opts.phaseType ? String(opts.phaseType) : '',
        isAlt: opts.isAlt === true,
        hdrRelTop: typeof opts.hdrRelTop === 'number' && Number.isFinite(opts.hdrRelTop) ? opts.hdrRelTop : null,
        clickRelY,
        origTop,
        origBottom,
        stickySafeTop,
        veilSlice,
        flowH: fr && fr.height ? fr.height : flow && flow.clientHeight ? flow.clientHeight : 600,
      }
      if (compactDiag) {
        compactDiag.mark('prepare-collapse-anchor', {
          targetRowKey,
          anchorMode: collapseAnchorRef.current.anchorMode,
          ownerPhaseId,
          rowKeysCount: rowKeys.length,
          clickRelY,
          origTop,
          origBottom,
          stickySafeTop,
          hasVeilSlice: Boolean(veilSlice),
          veilParts: veilSlice && Array.isArray(veilSlice.parts) ? veilSlice.parts.length : 0,
          flowH: collapseAnchorRef.current.flowH,
        })
      }
      bumpCollapseAnchorTick((t) => t + 1)
    }
    const prepareExpandAnchor = (opts = {}) => {
      const targetRowKey = String(opts.targetRowKey || '')
      if (!targetRowKey) return
      const sourceRowKey = String(opts.sourceRowKey || targetRowKey)
      const kind = opts.kind === 'phase' ? 'phase' : 'message'
      const mode = opts.mode || (kind === 'phase' ? 'expand' : 'message')
      const phaseId = opts.phaseId ? String(opts.phaseId) : ''
      const flow = flowNodes.get(win.id)
      let stickySafeTop = 12
      if (kind !== 'phase' && stickyStateRef.current && stickyStateRef.current.phaseId && stickySlotRef.current) {
        const slotEl = stickySlotRef.current
        const slotVisible = !slotEl.style || slotEl.style.display !== 'none'
        const barEl = slotVisible ? slotEl.firstElementChild : null
        const barH = barEl && barEl.offsetHeight ? barEl.offsetHeight : 38
        if (slotVisible) stickySafeTop = 6 + barH + 8
      }
      let fr = null
      let origTop = null
      if (flow && typeof flow.getBoundingClientRect === 'function') {
        fr = flow.getBoundingClientRect()
        if (typeof flow.querySelector === 'function') {
          const esc = sourceRowKey.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
          const srcEl = flow.querySelector(`.fm-ai-vitem[data-row-key="${esc}"]`)
          if (srcEl && !srcEl.hidden && typeof srcEl.getBoundingClientRect === 'function') {
            const sr = srcEl.getBoundingClientRect()
            if (sr && sr.height > 0) origTop = sr.top - fr.top
          }
        }
      }
      const snap = captureWaterfallFlipSnapshot(flow, mode, phaseId)
      collapseAnchorRef.current = null
      waterfallFlipRef.current = null
      clearAnchorGuard()
      if (pendingJumpRef.current && pendingJumpRef.current.rowKey) {
        updatePendingJump({
          rowKey: '',
          targetTop: 0,
          align: 'center',
          smooth: false,
          token: pendingJumpRef.current.token + 1,
          attempts: 0,
        })
      }
      if (setFlowPinned) setFlowPinned(win.id, false, { holdMs: 1200 })
      initialBottomRef.current.settled = true
      initialBottomRef.current.restoredSaved = true
      hasSavedUnpinnedScrollRef.current = true
      cancelSmoothGlide(false)
      setSmoothPinKey(targetRowKey)
      expandAnchorRef.current = {
        targetRowKey,
        sourceRowKey,
        kind,
        mode,
        phaseId,
        revealRowKeys: Array.isArray(opts.revealRowKeys) ? opts.revealRowKeys.filter(Boolean) : null,
        origTop,
        stickySafeTop,
        before: snap ? snap.before : null,
        flowH: fr && fr.height ? fr.height : flow && flow.clientHeight ? flow.clientHeight : 600,
        highlight: opts.highlight === true,
      }
      if (compactDiag) {
        compactDiag.mark('prepare-expand-anchor', {
          targetRowKey,
          sourceRowKey,
          kind,
          mode,
          origTop,
          stickySafeTop,
          flowH: expandAnchorRef.current.flowH,
        })
      }
      bumpExpandAnchorTick((t) => t + 1)
    }
    const prevCompactModesRef = React.useRef({ sessionId: null, modes: new Map() })
    const jumpTimerRef = React.useRef(null)
    const turnJumpSnapRef = React.useRef(null)
    const settingsMenuRef = React.useRef(null)
    const prevBusyRef = React.useRef({ sessionId: null, busy: false })
    const scrollbarWaitRef = React.useRef({ token: '', since: 0 })
    const userScrolledTokenRef = React.useRef('')
    const scrollbarSessionTokenRef = React.useRef('')
    const vscrollElRef = React.useRef(null)
    const vscrollStateRef = React.useRef({
      visible: false,
      hot: false,
      thumbHover: false,
      dragging: false,
      idleTimer: 0,
    })
    const syncVscrollClasses = () => {
      const el = vscrollElRef.current
      if (!el || !el.classList) return
      const st = vscrollStateRef.current
      el.classList.toggle('is-visible', Boolean(st.visible))
      el.classList.toggle('is-hot', Boolean(st.hot || st.thumbHover))
      el.classList.toggle('is-dragging', Boolean(st.dragging))
    }
    const clearVscrollIdle = () => {
      const st = vscrollStateRef.current
      if (st.idleTimer) {
        clearTimeout(st.idleTimer)
        st.idleTimer = 0
      }
    }
    const armVscrollIdle = () => {
      const st = vscrollStateRef.current
      clearVscrollIdle()
      if (st.hot || st.thumbHover || st.dragging || !st.visible || typeof setTimeout !== 'function') return
      st.idleTimer = setTimeout(() => {
        st.idleTimer = 0
        if (st.hot || st.thumbHover || st.dragging) return
        st.visible = false
        syncVscrollClasses()
      }, OVERLAY_SCROLL_IDLE_MS)
    }
    const revealVscroll = (opts = null) => {
      const st = vscrollStateRef.current
      clearVscrollIdle()
      st.visible = true
      if (opts && typeof opts.hot === 'boolean') st.hot = opts.hot
      syncVscrollClasses()
      armVscrollIdle()
    }
    const heightsRef = React.useRef({ sessionId: null, width: 0, map: new Map() })
    const processMountRef = React.useRef({
      sessionId: null,
      nextId: 1,
      byFirst: new Map(),
      byLast: new Map(),
      rowKeyByMount: new Map(),
    })
    const disclosureStateRef = React.useRef({
      sessionId: null,
      openGroups: new Set(),
      openReasoning: new Set(),
      liveReasoningOpenTurn: 0,
      seenReasoningAtLiveOpen: null,
    })
    // Row heights depend on the effective reading-column width (capped at 800px),
    // not raw outer pane width, so opening/closing a docked drawer on wide panes
    // keeps `effectiveWidthKey` constant and avoids height-cache invalidation.
    const initialFlowHorizPad =
      (timelineBookmarkDrawerPref && !hideWindowChrome && !pureFloatMode && sessionId && !timelineMode ? 22 : 10) + 10
    if (flowHorizPadRef.current === 20 && initialFlowHorizPad !== 20) flowHorizPadRef.current = initialFlowHorizPad
    const panelWidthKey = computeReadingColumnWidth(props.panelWidth, flowHorizPadRef.current)
    const effectiveWidthKey = scrollInfo.width > 0 ? scrollInfo.width : panelWidthKey
    const frameRef = React.useRef(0)
    const restoreRafRef = React.useRef(0)
    const aiLoadingRef = React.useRef(false)
    aiLoadingRef.current = Boolean(ai.loading)
    const hasLoadedRowsRef = React.useRef(false)
    const hasEarlierHistoryRef = React.useRef(false)
    const savedRestorePlanRef = React.useRef({
      key: '',
      anchorKey: '',
      anchorOffset: 0,
      anchorInRows: false,
      targetTop: 0,
    })
    const flowScrollKey = 'ai|' + win.id + '|' + String(sessionId || '')
    const flowScrollKeyRef = React.useRef('')
    // Track initial bottom positioning per window+session so entering an AI
    // panel or loading a session mounts the bottom rows immediately and snaps
    // scrollTop synchronously before the first paint (zero top-to-bottom jump).
    const initialBottomRef = React.useRef({
      key: '',
      seq: 0,
      settled: false,
      restoredSaved: false,
      pinSynced: false,
      hadRows: false,
    })
    if (initialBottomRef.current.key !== flowScrollKey) {
      // Flush the outgoing session's live scroll position synchronously BEFORE
      // React mutates the reused `.fm-ai-flow` DOM for the incoming session, and
      // cancel any stale rAF / anchor guard / smooth glide queued by the outgoing session.
      if (frameRef.current && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(frameRef.current)
        frameRef.current = 0
      }
      if (restoreRafRef.current && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(restoreRafRef.current)
        restoreRafRef.current = 0
      }
      clearAnchorGuard()
      cancelSmoothGlide(false)
      if (pendingJumpRef.current && pendingJumpRef.current.rowKey) {
        pendingJumpRef.current = {
          rowKey: '',
          targetTop: 0,
          align: 'center',
          smooth: false,
          token: pendingJumpRef.current.token + 1,
          attempts: 0,
        }
      }
      const prevInit = initialBottomRef.current
      if (
        prevInit.key &&
        scrollMemory &&
        prevInit.pinSynced &&
        prevInit.settled &&
        prevInit.restoredSaved &&
        prevInit.hadRows
      ) {
        const oldFlow = flowNodes.get(win.id)
        if (oldFlow && oldFlow.isConnected !== false && (Number(oldFlow.scrollHeight) || 0) > 0) {
          const gap =
            (Number(oldFlow.scrollHeight) || 0) - (Number(oldFlow.scrollTop) || 0) - (Number(oldFlow.clientHeight) || 0)
          const pinned = isFlowPinned ? isFlowPinned(win.id) : gap <= 24
          const isPinnedNow = Boolean(pinned && gap <= 24)
          const anchor = isPinnedNow ? null : captureFlowAnchor(oldFlow)
          scrollMemory.set(prevInit.key, {
            top: Number(oldFlow.scrollTop) || 0,
            pinned: isPinnedNow,
            ...(anchor ? anchor : {}),
          })
        }
      }
      savedRestorePlanRef.current = {
        key: '',
        anchorKey: '',
        anchorOffset: 0,
        anchorInRows: false,
        targetTop: 0,
      }
      const incomingSaved = scrollMemory && flowScrollKey ? scrollMemory.get(flowScrollKey) : null
      const incomingHasSavedUnpinned = Boolean(
        incomingSaved &&
        typeof incomingSaved === 'object' &&
        !incomingSaved.pinned &&
        Number.isFinite(Number(incomingSaved.top)) &&
        Number(incomingSaved.top) >= 0,
      )
      initialBottomRef.current = {
        key: flowScrollKey,
        seq: prevInit.seq + 1,
        settled: incomingHasSavedUnpinned,
        restoredSaved: !incomingHasSavedUnpinned,
        pinSynced: false,
        hadRows: false,
      }
    }
    flowScrollKeyRef.current = flowScrollKey
    const savedScrollAtRender = scrollMemory && flowScrollKey ? scrollMemory.get(flowScrollKey) : null
    const hasSavedUnpinnedScroll = Boolean(
      savedScrollAtRender &&
      typeof savedScrollAtRender === 'object' &&
      !savedScrollAtRender.pinned &&
      Number.isFinite(Number(savedScrollAtRender.top)) &&
      Number(savedScrollAtRender.top) >= 0,
    )
    const hasSavedUnpinnedScrollRef = React.useRef(false)
    hasSavedUnpinnedScrollRef.current = hasSavedUnpinnedScroll
    const scrollbarSessionToken = flowScrollKey + '#' + initialBottomRef.current.seq
    scrollbarSessionTokenRef.current = scrollbarSessionToken
    // Row memo state: the last reconciled list (identity reuse) and the latest
    // callback closures. Both persist across renders; see row-memo.js.
    const rowMemoRef = React.useRef({ sessionId: null, rows: [] })
    const decoratedRowMemoRef = React.useRef({ sessionId: null, rows: [] })
    const thumbDragCleanupRef = React.useRef(null)
    const rowHandlersRef = React.useRef(null)
    // Per-window derived-row cache; see row-cache.js. Created lazily like the
    // other refs so a remount starts from a clean cache.
    const rowCacheRef = React.useRef(null)
    const rowHandlers = useMemoSafe(() => createStableRowHandlers(() => rowHandlersRef.current), [])
    const sessionIdRef = React.useRef('')
    sessionIdRef.current = sessionId
    const armAnchorGuard = (node, sid, spec, onExtraInteract) => {
      if (!node || !sid || !spec || !spec.key || typeof node.addEventListener !== 'function') return
      clearAnchorGuard()
      const onInteract = () => {
        clearAnchorGuard()
        if (typeof onExtraInteract === 'function') onExtraInteract()
      }
      node.addEventListener('wheel', onInteract, { passive: true })
      node.addEventListener('touchstart', onInteract, { passive: true })
      node.addEventListener('keydown', onInteract, { passive: true })
      anchorGuardRef.current = Object.assign({ sessionId: sid }, spec, {
        detach: () => {
          node.removeEventListener('wheel', onInteract)
          node.removeEventListener('touchstart', onInteract)
          node.removeEventListener('keydown', onInteract)
        },
      })
    }
    const armRestoreAnchor = (node, sid, saved) => {
      if (!node || !sid || !saved || !saved.anchorKey || !Number.isFinite(Number(saved.anchorOffset))) return
      armAnchorGuard(
        node,
        sid,
        {
          key: String(saved.anchorKey),
          offset: Number(saved.anchorOffset),
          expiresAt: Date.now() + 900,
        },
        () => {
          if (restoreRafRef.current && typeof cancelAnimationFrame === 'function') {
            cancelAnimationFrame(restoreRafRef.current)
            restoreRafRef.current = 0
          }
        },
      )
    }
    const bindFlow = useCallbackSafe(
      (node) => {
        if (!node) {
          flowUpdateRef.current = null
          if (frameRef.current && typeof cancelAnimationFrame === 'function') {
            cancelAnimationFrame(frameRef.current)
            frameRef.current = 0
          }
          if (restoreRafRef.current && typeof cancelAnimationFrame === 'function') {
            cancelAnimationFrame(restoreRafRef.current)
            restoreRafRef.current = 0
          }
          const old = flowNodes.get(win.id)
          if (
            old &&
            scrollMemory &&
            flowScrollKeyRef.current &&
            initialBottomRef.current.key === flowScrollKeyRef.current &&
            initialBottomRef.current.pinSynced &&
            initialBottomRef.current.settled &&
            initialBottomRef.current.restoredSaved &&
            initialBottomRef.current.hadRows
          ) {
            const gap = (Number(old.scrollHeight) || 0) - (Number(old.scrollTop) || 0) - (Number(old.clientHeight) || 0)
            const pinned = isFlowPinned ? isFlowPinned(win.id) : gap <= 24
            const isPinnedNow = Boolean(pinned && gap <= 24)
            const anchor = isPinnedNow ? null : captureFlowAnchor(old)
            scrollMemory.set(flowScrollKeyRef.current, {
              top: Number(old.scrollTop) || 0,
              pinned: isPinnedNow,
              ...(anchor ? anchor : {}),
            })
          }
          if (old && old.__fmScrollObserver) {
            old.__fmScrollObserver.disconnect()
            old.__fmScrollObserver = null
          }
          if (old && old.__fmContentObserver) {
            old.__fmContentObserver.disconnect()
            old.__fmContentObserver = null
          }
          if (old && typeof old.__fmVscrollCleanup === 'function') {
            old.__fmVscrollCleanup()
            old.__fmVscrollCleanup = null
          }
          if (old) old.__fmScrollBound = false
          flowNodes.delete(win.id)
          return
        }
        flowNodes.set(win.id, node)
        if (node.__fmScrollBound) return
        node.__fmScrollBound = true
        const pendingJump = pendingJumpRef.current
        const savedScroll = scrollMemory && flowScrollKeyRef.current ? scrollMemory.get(flowScrollKeyRef.current) : null
        if (pendingJump && pendingJump.rowKey) {
          const targetTop = Math.max(0, Number(pendingJump.targetTop) || 0)
          if (setFlowPinned) setFlowPinned(win.id, false, { holdMs: 1200 })
          node.scrollTop = targetTop
          initialBottomRef.current.settled = true
          initialBottomRef.current.restoredSaved = true
        } else if (
          savedScroll &&
          typeof savedScroll === 'object' &&
          !savedScroll.pinned &&
          Number.isFinite(Number(savedScroll.top)) &&
          Number(savedScroll.top) >= 0
        ) {
          const targetTop = Number(savedScroll.top)
          if (setFlowPinned) setFlowPinned(win.id, false, { holdMs: 1200 })
          initialBottomRef.current.pinSynced = true
          const plan =
            savedRestorePlanRef.current && savedRestorePlanRef.current.key === flowScrollKeyRef.current
              ? savedRestorePlanRef.current
              : null
          const awaitingEarlierAnchor = Boolean(
            plan && plan.anchorKey && !plan.anchorInRows && hasEarlierHistoryRef.current,
          )
          if (!aiLoadingRef.current && hasLoadedRowsRef.current && !awaitingEarlierAnchor) {
            node.scrollTop = plan && plan.anchorInRows ? plan.targetTop : targetTop
            // Leave `restoredSaved = false` when `useLayoutEffectSafe` is available so the
            // synchronous pre-paint layout pass refines `node.scrollTop` against the live
            // DOM rect of `anchorKey` and arms `armRestoreAnchor`.
            if (!useLayoutEffectSafe) {
              armRestoreAnchor(node, sessionIdRef.current, savedScroll)
              initialBottomRef.current.restoredSaved = true
            }
          }
        } else {
          if (setFlowPinned) setFlowPinned(win.id, true, { holdMs: 1200 })
          initialBottomRef.current.pinSynced = true
          if ((Number(node.scrollHeight) || 0) > (Number(node.clientHeight) || 0)) {
            node.scrollTop = node.scrollHeight
          }
        }
        const update = () => {
          frameRef.current = 0
          if (drawerSplitDraggingRef.current || drawerAnimatingRef.current || smoothGlidingRef.current) return
          const hasPendingJump = Boolean(pendingJumpRef.current && pendingJumpRef.current.rowKey)
          const pendingPrepend = getPagingAnchor ? getPagingAnchor(win.id) : null
          const hasPendingUnpinnedPrepend = Boolean(
            pendingPrepend && pendingPrepend.key && !pendingPrepend.applied && !pendingPrepend.wasPinned,
          )
          const keepPinned =
            !hasPendingJump &&
            !hasPendingUnpinnedPrepend &&
            !pagingRef.current &&
            !(hasSavedUnpinnedScrollRef.current && !initialBottomRef.current.restoredSaved) &&
            (!initialBottomRef.current.settled || Boolean(isFlowPinned && isFlowPinned(win.id)))
          if (keepPinned && (Number(node.scrollHeight) || 0) > (Number(node.clientHeight) || 0) + 1) {
            const gapNow =
              (Number(node.scrollHeight) || 0) - (Number(node.scrollTop) || 0) - (Number(node.clientHeight) || 0)
            if (gapNow > 1) {
              node.scrollTop = node.scrollHeight
            }
          }
          const nextTop = node.scrollTop
          const nextHeight = node.clientHeight
          let nextScrollHeight = node.scrollHeight
          const nextWidth = computeReadingColumnWidth(node.clientWidth, flowHorizPadRef.current)
          if (tailCushionPxRef.current > 0 && Date.now() - lastCollapseLockAtRef.current > 120) {
            const reclaimed = reclaimTailCushionOnScroll({
              scrollTop: nextTop,
              scrollHeight: nextScrollHeight,
              clientHeight: nextHeight,
              currentCushionPx: tailCushionPxRef.current,
            })
            if (reclaimed !== tailCushionPxRef.current) {
              applyTailCushionPx(reclaimed)
              nextScrollHeight = node.scrollHeight
            }
          }
          if (
            scrollMemory &&
            flowScrollKeyRef.current &&
            nextScrollHeight > 0 &&
            initialBottomRef.current.key === flowScrollKeyRef.current &&
            initialBottomRef.current.pinSynced &&
            initialBottomRef.current.settled &&
            initialBottomRef.current.restoredSaved &&
            !aiLoadingRef.current &&
            hasLoadedRowsRef.current
          ) {
            const gap = nextScrollHeight - nextTop - nextHeight
            const pinned = isFlowPinned ? isFlowPinned(win.id) : gap <= 24
            const isPinnedNow = Boolean(pinned && gap <= 24)
            const anchor = isPinnedNow ? null : captureFlowAnchor(node)
            scrollMemory.set(flowScrollKeyRef.current, {
              top: nextTop,
              pinned: isPinnedNow,
              ...(anchor ? anchor : {}),
            })
          }
          if (nextTop <= 180 && typeof nearTopLoadRef.current === 'function') {
            nearTopLoadRef.current()
          }
          const nextInfo = { top: nextTop, height: nextHeight, scrollHeight: nextScrollHeight, width: nextWidth }
          scrollInfoRef.current = nextInfo
          setScrollInfo((previous) => {
            if (
              previous.top === nextTop &&
              previous.height === nextHeight &&
              previous.scrollHeight === nextScrollHeight &&
              previous.width === nextWidth
            ) {
              return previous
            }
            return nextInfo
          })
        }
        const onScroll = (ev) => {
          if (ev && ev.type === 'scroll') revealVscroll()
          if (frameRef.current) return
          frameRef.current = requestAnimationFrame(update)
        }
        const onUserScrollIntent = (event) => {
          revealVscroll()
          if ((event && event.type === 'wheel' && event.deltaY < 0) || (event && event.type === 'touchmove')) {
            initialBottomRef.current.settled = true
            initialBottomRef.current.restoredSaved = true
          } else if (event && event.type === 'wheel' && event.deltaY > 0) {
            initialBottomRef.current.restoredSaved = true
          }
          clearAnchorGuard()
          cancelSmoothGlide(true)
          if (restoreRafRef.current && typeof cancelAnimationFrame === 'function') {
            cancelAnimationFrame(restoreRafRef.current)
            restoreRafRef.current = 0
          }
          const token = scrollbarSessionTokenRef.current
          if (!token || userScrolledTokenRef.current === token) return
          userScrolledTokenRef.current = token
          setScrollbarReadyToken(token)
        }
        const onFlowPointerMove = (ev) => {
          if (!ev || typeof node.getBoundingClientRect !== 'function') return
          const r = node.getBoundingClientRect()
          const inHot =
            ev.clientX >= r.left &&
            ev.clientX <= r.right &&
            ev.clientY >= r.top &&
            ev.clientY <= r.bottom &&
            r.right - ev.clientX <= OVERLAY_SCROLL_HOT_ZONE_PX
          if (inHot) {
            revealVscroll({ hot: true })
          } else if (vscrollStateRef.current.hot) {
            vscrollStateRef.current.hot = false
            syncVscrollClasses()
            armVscrollIdle()
          }
        }
        const onFlowPointerLeave = () => {
          if (vscrollStateRef.current.hot) {
            vscrollStateRef.current.hot = false
            syncVscrollClasses()
            armVscrollIdle()
          }
        }
        const shellParent = node.parentElement
        const hotHost =
          shellParent &&
          typeof shellParent.addEventListener === 'function' &&
          shellParent.classList &&
          typeof shellParent.classList.contains === 'function' &&
          shellParent.classList.contains('fm-ai-flow-shell')
            ? shellParent
            : node
        node.addEventListener('scroll', onScroll, { passive: true })
        node.addEventListener('wheel', onUserScrollIntent, { passive: true })
        node.addEventListener('touchmove', onUserScrollIntent, { passive: true })
        hotHost.addEventListener('pointermove', onFlowPointerMove, { passive: true })
        hotHost.addEventListener('pointerleave', onFlowPointerLeave, { passive: true })
        node.__fmVscrollCleanup = () => {
          if (typeof node.removeEventListener === 'function') {
            node.removeEventListener('scroll', onScroll)
            node.removeEventListener('wheel', onUserScrollIntent)
            node.removeEventListener('touchmove', onUserScrollIntent)
          }
          if (typeof hotHost.removeEventListener === 'function') {
            hotHost.removeEventListener('pointermove', onFlowPointerMove)
            hotHost.removeEventListener('pointerleave', onFlowPointerLeave)
          }
        }
        if (typeof ResizeObserver !== 'undefined') {
          const observer = new ResizeObserver(update)
          observer.observe(node)
          node.__fmScrollObserver = observer
        }
        // scrollHeight changes when rows/streaming Markdown grow without a
        // scroll event; the true-source thumb needs those updates.
        if (typeof MutationObserver !== 'undefined') {
          const contentObserver = new MutationObserver(onScroll)
          contentObserver.observe(node, { childList: true, subtree: true, characterData: true })
          node.__fmContentObserver = contentObserver
        }
        flowUpdateRef.current = update
        update()
      },
      [win.id],
    )
    // Any assistant reply with text can be a fork point: the host takes atSeq and
    // rejects the ones that cannot be branched.
    const branchable = (row) => Boolean(row) && row.kind === 'assistant' && rowHasText(row) && (row.seq || 0) > 0
    const live = conv && conv.live
    // Turn number the transcript is currently running. Comes from the parsed
    // turn/start frame, the live assistant-stream turn, or the highest committed
    // row; 0 means "no evidence" and keeps whole-turn folding fail-closed.
    const activeTurn = resolveActiveTurn(conv, rows)
    // Pure normalization: absent/empty projections leave the matching badge
    // out entirely instead of rendering `undefined` or a fabricated TODO.
    const projection = projectionBadges(conv)
    // Model/permission are interactive controls in the window header
    // (`ed7fc5c`). Repeating them as read-only badges would duplicate the same
    // state and could disagree with the selected control, so the AI header only
    // keeps non-interactive status: TODO and goal.
    const statusBadges = projection.badges.filter((badge) => badge.key !== 'model' && badge.key !== 'permission')
    // Optimistic rows live in `ai.pending`, keyed by requestId. The echo
    // removes the entry; the transcript row then comes from the session log,
    // so the same message is never rendered twice.
    const pendingList = Array.isArray(ai.pending) ? ai.pending : EMPTY_PENDING
    const pendingRows = pendingList.filter((entry) => {
      if (!entry || !entry.requestId) return false
      if (entry.sessionId) return entry.sessionId === sessionId
      // A send made before the session existed attaches the id a moment later.
      return !sessionId && Boolean(ai.busy)
    })
    // Only `conv.rows`, `ai.pending` and `ai.busy` (or paused waiting for
    // permission/question input) can change the derived model. Live stream text
    // is not observed here, so a streaming chunk reuses every committed row.
    const waitingForInput = Boolean(ai.nativePending) || (Array.isArray(ai.pendingInput) && ai.pendingInput.length > 0)
    const turnProcessBusy = Boolean(ai.busy || waitingForInput)
    if (!rowCacheRef.current) rowCacheRef.current = createRowCache()
    const rowCache = rowCacheRef.current
    const rowRevision = rowCache.observe({
      sessionId,
      rows,
      pending: pendingList,
      busy: turnProcessBusy,
      activeTurn,
    })
    // `deriveRows` copies every row on every call. Recycle unchanged rows so
    // the memoized ConversationRow components keep their props and a streaming
    // chunk only renders the rows that actually changed. Both passes stay
    // inside the memo: a live-only render must not walk the transcript at all.
    const computeRows = () => {
      const pendingInput = pendingRows.map((entry) =>
        Object.assign({}, entry, {
          kind: 'pending',
          key: entry.key || pendingRowKey(entry.requestId),
          text: entry.text,
        }),
      )
      // Align with native DSH standard mode: live process steps group into one
      // shimmering ProcessRow (no nested ToolGroupRow chrome).
      const nextDerivedRows = deriveRows(orderedRows.concat(pendingInput), {
        busy: turnProcessBusy,
        activeTurn,
        foldLiveProcess: true,
        toolGroupThreshold: 0,
      })
      // Whole-turn control rows are derived after the plain row model. Every
      // original row stays in the list; folding hides members in the column so
      // `.fm-ai-vitem` counts and the virtual-window math keep their meaning.
      const turnModel = groupTurnProcesses(nextDerivedRows, {
        busy: ai.busy,
        waitingForInput,
        activeTurn,
      })
      if (rowMemoRef.current.sessionId !== sessionId) rowMemoRef.current = { sessionId, rows: [] }
      const reconciled = reconcileRows(rowMemoRef.current.rows, turnModel.rows)
      rowMemoRef.current.rows = reconciled
      return reconciled
    }
    const derivedRows = useMemoSafe(() => rowCache.resolve(rowRevision, computeRows), [rowRevision])
    hasLoadedRowsRef.current = derivedRows.length > 0
    if (heightsRef.current.sessionId !== sessionId) {
      if (heightsRef.current.sessionId && heightsRef.current.map.size > 0) {
        rememberPersistedHeights(heightsRef.current.sessionId, heightsRef.current.width, heightsRef.current.map)
      }
      heightsRef.current = {
        sessionId,
        width: effectiveWidthKey,
        map: readPersistedHeights(sessionId, effectiveWidthKey),
      }
    } else if (effectiveWidthKey > 0 && heightsRef.current.width !== effectiveWidthKey) {
      // Scale existing measurements across width changes instead of wiping to
      // defaults so spacers do not collapse or leave the scrollport blank
      // before layout measurement commits.
      const prevWidth = heightsRef.current.width
      const nextMap = new Map()
      if (prevWidth > 0) {
        const ratio = prevWidth / effectiveWidthKey
        for (const [key, height] of heightsRef.current.map.entries()) {
          nextMap.set(key, Math.max(MIN_ROW_HEIGHT, Math.round(height * ratio)))
        }
      }
      heightsRef.current = { sessionId, width: effectiveWidthKey, map: nextMap }
    }
    if (processMountRef.current.sessionId !== sessionId) {
      processMountRef.current = {
        sessionId,
        nextId: 1,
        byFirst: new Map(),
        byLast: new Map(),
        rowKeyByMount: new Map(),
      }
    }
    if (disclosureStateRef.current.sessionId !== sessionId) {
      disclosureStateRef.current = {
        sessionId,
        openGroups: new Set(),
        openReasoning: new Set(),
        liveReasoningOpenTurn: 0,
        seenReasoningAtLiveOpen: null,
      }
    }
    const pm = processMountRef.current
    const ds = disclosureStateRef.current
    const hasReasoningBlock = (r) =>
      Boolean(
        r &&
        r.kind === 'assistant' &&
        Array.isArray(r.blocks) &&
        r.blocks.some((b) => b && b.type === 'reasoning' && String(b.text || '')),
      )
    const resolveMountId = (row) => {
      if (!row || (row.kind !== 'process' && row.kind !== 'tool-group')) return row ? row.key : ''
      const firstK = String(row.firstMemberKey || (Array.isArray(row.memberKeys) && row.memberKeys[0]) || row.key)
      const lastK = String(row.lastMemberKey || row.key)
      let mountId = pm.byFirst.get(firstK) || pm.byLast.get(firstK) || pm.byLast.get(lastK)
      if (!mountId) mountId = 'proc-mount:' + pm.nextId++
      pm.byFirst.set(firstK, mountId)
      pm.byLast.set(lastK, mountId)
      const prevRowKey = pm.rowKeyByMount.get(mountId)
      if (prevRowKey && prevRowKey !== row.key) {
        const prevH = heightsRef.current.map.get(prevRowKey)
        if (prevH && !heightsRef.current.map.has(row.key)) {
          heightsRef.current.map.set(row.key, prevH)
        }
      }
      pm.rowKeyByMount.set(mountId, row.key)
      return mountId
    }
    if (ds.liveReasoningOpenTurn > 0 && !(live && live.reasoning)) {
      for (let i = derivedRows.length - 1; i >= 0; i -= 1) {
        const row = derivedRows[i]
        if (!row || Number(row.turn) !== ds.liveReasoningOpenTurn) continue
        if (row.kind === 'process' || row.kind === 'tool-group') {
          const match = (row.rows || []).find(
            (member) =>
              hasReasoningBlock(member) && !(ds.seenReasoningAtLiveOpen && ds.seenReasoningAtLiveOpen.has(member.key)),
          )
          if (match) {
            const mId = resolveMountId(row)
            ds.openGroups.add(mId)
            ds.openReasoning.add(match.key)
            ds.liveReasoningOpenTurn = 0
            ds.seenReasoningAtLiveOpen = null
            break
          }
        } else if (hasReasoningBlock(row) && !(ds.seenReasoningAtLiveOpen && ds.seenReasoningAtLiveOpen.has(row.key))) {
          ds.openReasoning.add(row.key)
          ds.liveReasoningOpenTurn = 0
          ds.seenReasoningAtLiveOpen = null
          break
        }
      }
    }
    // Turn-level control rows carry the default state; only foldable closed
    // Turns can be collapsed, and a user override (or an expanded process/reasoning
    // block in that turn) persists across `turn/end` and never outlives its session.
    const rawFoldOverrides = turnFold.sessionId === sessionId ? turnFold.turns : {}
    const effectiveFoldOverrides = Object.assign({}, rawFoldOverrides)
    for (const row of derivedRows) {
      if (!row) continue
      if (row.kind === 'process' || row.kind === 'tool-group') {
        const mId = resolveMountId(row)
        if (row.turn > 0 && ds.openGroups.has(mId) && effectiveFoldOverrides[row.turn] === undefined) {
          effectiveFoldOverrides[row.turn] = true
        }
      } else if (
        row.turn > 0 &&
        hasReasoningBlock(row) &&
        ds.openReasoning.has(row.key) &&
        effectiveFoldOverrides[row.turn] === undefined
      ) {
        effectiveFoldOverrides[row.turn] = true
      }
    }
    if (ds.liveReasoningOpenTurn > 0 && effectiveFoldOverrides[ds.liveReasoningOpenTurn] === undefined) {
      effectiveFoldOverrides[ds.liveReasoningOpenTurn] = true
    }
    const turnBars = derivedRows.filter((row) => row.kind === 'turn-process')
    const foldedTurns = foldedTurnSet(turnBars, effectiveFoldOverrides)
    const foldKey = Array.from(foldedTurns)
      .sort((a, b) => a - b)
      .join(',')
    const compactOverrideSig =
      (compactMode ? '1' : '0') +
      (foldLongUserPref ? '1' : '0') +
      '|' +
      Array.from(effectiveExpandedSeqs)
        .sort((a, b) => a - b)
        .join(',') +
      '|' +
      Array.from(effectiveForcedSeqs)
        .sort((a, b) => a - b)
        .join(',') +
      '|' +
      Array.from(effectiveUserExpandedSeqs)
        .sort((a, b) => a - b)
        .join(',') +
      '|' +
      Array.from(effectiveUserFoldedSeqs)
        .sort((a, b) => a - b)
        .join(',') +
      '|' +
      Array.from(effectiveUserForcedSeqs)
        .sort((a, b) => a - b)
        .join(',')
    const enforceAnchorGuard = (flow) => {
      const hasPendingJump = Boolean(pendingJumpRef.current && pendingJumpRef.current.rowKey)
      const guard = anchorGuardRef.current
      if (!flow || hasPendingJump || pagingRef.current || !guard || guard.sessionId !== sessionId) return false
      if (Date.now() > guard.expiresAt) {
        clearAnchorGuard()
        return false
      }
      const items = flow.querySelectorAll('.fm-ai-vitem[data-row-key]')
      let anchorEl = null
      for (const entry of items) {
        if (entry && entry.getAttribute('data-row-key') === guard.key) {
          anchorEl = entry
          break
        }
      }
      if (!anchorEl || anchorEl.hidden) return false
      const anchorH =
        Number(anchorEl.offsetHeight) ||
        (typeof anchorEl.getBoundingClientRect === 'function' ? anchorEl.getBoundingClientRect().height : 0)
      if (anchorH <= 0) return false
      let delta = 0
      if (Number.isFinite(guard.offset)) {
        const relTop = layoutRelTop(anchorEl, flow)
        if (relTop === null) return false
        delta = relTop - guard.offset
      } else {
        delta = anchorEl.getBoundingClientRect().top - guard.top
      }
      if (Math.abs(delta) <= 0.5) return false
      if (setFlowPinned) setFlowPinned(win.id, false, { holdMs: 1200 })
      if (guard.allowTailCushion) {
        const plan = computeTailCushionPlan({
          currentScrollTop: flow.scrollTop || 0,
          neededDelta: delta,
          scrollHeight: flow.scrollHeight || 0,
          clientHeight: flow.clientHeight || 600,
          currentCushionPx: tailCushionPxRef.current,
        })
        applyTailCushionPx(plan.nextCushionPx)
        flow.scrollTop = plan.lockedScrollTop
        lastCollapseLockAtRef.current = Date.now()
      } else {
        flow.scrollTop += delta
      }
      if (typeof syncStickyRef.current === 'function') syncStickyRef.current()
      return true
    }
    if (useLayoutEffectSafe) {
      useLayoutEffectSafe(() => {
        const flow = flowNodes.get(win.id)
        if (!flow) return
        const map = heightsRef.current.map
        let changed = false
        for (const item of flow.querySelectorAll('.fm-ai-vitem[data-row-key]')) {
          if (item.hidden) continue
          const key = item.getAttribute('data-row-key')
          const height = Number(item.offsetHeight) || item.getBoundingClientRect().height
          if (!key || height < 1) continue
          const previous = map.get(key)
          if (!previous || Math.abs(previous - height) > 1) {
            map.set(key, height)
            changed = true
          }
        }
        if (changed && sessionId) {
          rememberPersistedHeights(
            sessionId,
            computeReadingColumnWidth(flow.clientWidth, flowHorizPadRef.current) || effectiveWidthKey,
            map,
          )
        }
        if (!initialBottomRef.current.pinSynced) {
          initialBottomRef.current.pinSynced = true
          if (setFlowPinned) {
            if (hasSavedUnpinnedScroll) {
              setFlowPinned(win.id, false, { holdMs: 1200 })
            } else {
              setFlowPinned(win.id, true, { holdMs: 1200 })
            }
          }
        }
        if (!ai.loading && derivedRows.length > 0) {
          initialBottomRef.current.hadRows = true
        }
        let justSettled = false
        const hasPendingJump = Boolean(pendingJumpRef.current && pendingJumpRef.current.rowKey)
        const pendingPrepend = getPagingAnchor && win.id ? getPagingAnchor(win.id) : null
        const activePrependAnchor =
          pendingPrepend &&
          pendingPrepend.key &&
          !pendingPrepend.applied &&
          (!pendingPrepend.sessionId || pendingPrepend.sessionId === sessionId)
            ? pendingPrepend
            : null
        if (!hasPendingJump && !pagingRef.current) {
          if (!initialBottomRef.current.restoredSaved && hasSavedUnpinnedScroll) {
            const canRestoreNow = !ai.loading && derivedRows.length > 0 && (flow.clientHeight || 0) > 0
            if (canRestoreNow) {
              const plan =
                savedRestorePlanRef.current && savedRestorePlanRef.current.key === flowScrollKey
                  ? savedRestorePlanRef.current
                  : null
              if (plan && plan.anchorKey && !plan.anchorInRows && hasEarlierHistoryRef.current) {
                // Target anchor belongs to earlier unloaded history (e.g. session was evicted
                // from convCache): hold unpinned without clobbering scrollMemory until background
                // preload delivers the anchor row into `decoratedFlowRows`.
                if (setFlowPinned) setFlowPinned(win.id, false, { holdMs: 1500 })
                if (activePrependAnchor && markPagingAnchorApplied) {
                  markPagingAnchorApplied(win.id, activePrependAnchor, { superseded: true })
                }
              } else {
                const targetTop =
                  plan && plan.anchorInRows ? plan.targetTop : Math.max(0, Number(savedScrollAtRender.top) || 0)
                if (setFlowPinned) setFlowPinned(win.id, false, { holdMs: 1200 })
                flow.scrollTop = targetTop
                if (
                  plan &&
                  plan.anchorKey &&
                  typeof flow.querySelectorAll === 'function' &&
                  typeof flow.getBoundingClientRect === 'function'
                ) {
                  const flowTop = flow.getBoundingClientRect().top
                  for (const item of flow.querySelectorAll('.fm-ai-vitem[data-row-key]')) {
                    if (!item || item.hidden || item.getAttribute('data-row-key') !== plan.anchorKey) continue
                    const rect = item.getBoundingClientRect()
                    if (rect && rect.height > 0) {
                      const delta = rect.top - flowTop - plan.anchorOffset
                      if (Math.abs(delta) > 0.5) flow.scrollTop += delta
                    }
                    break
                  }
                }
                armRestoreAnchor(flow, sessionId, savedScrollAtRender)
                if (activePrependAnchor && markPagingAnchorApplied) {
                  markPagingAnchorApplied(win.id, activePrependAnchor, { superseded: true })
                }
                initialBottomRef.current.restoredSaved = true
                justSettled = true
              }
            }
          } else if (activePrependAnchor) {
            const pinnedNow = Boolean(
              !(hasSavedUnpinnedScroll && !initialBottomRef.current.restoredSaved) &&
              isFlowPinned &&
              isFlowPinned(win.id),
            )
            if (activePrependAnchor.wasPinned && pinnedNow) {
              if ((flow.scrollHeight || 0) - (flow.scrollTop || 0) - (flow.clientHeight || 0) > 1) {
                flow.scrollTop = flow.scrollHeight
              }
              if (markPagingAnchorApplied) markPagingAnchorApplied(win.id, activePrependAnchor)
            } else {
              // Synchronously compensate `flow.scrollTop` BEFORE browser paint so prepending
              // older history never flashes Turn 1 or loses the offset if the user is wheeling.
              const selector = activePrependAnchor.segment === false ? '[data-row-key]' : '.fm-ai-vitem[data-row-key]'
              let anchorEl = null
              if (typeof flow.querySelectorAll === 'function') {
                for (const entry of flow.querySelectorAll(selector)) {
                  if (entry && entry.getAttribute('data-row-key') === activePrependAnchor.key) {
                    anchorEl = entry
                    break
                  }
                }
              }
              const flowTop = typeof flow.getBoundingClientRect === 'function' ? flow.getBoundingClientRect().top : 0
              let appliedDelta = false
              if (anchorEl && typeof anchorEl.getBoundingClientRect === 'function') {
                const rect = anchorEl.getBoundingClientRect()
                if (rect && rect.height > 0) {
                  const expectedOffset = Number.isFinite(activePrependAnchor.offset)
                    ? activePrependAnchor.offset
                    : Number.isFinite(activePrependAnchor.top)
                      ? activePrependAnchor.top - flowTop
                      : 0
                  const delta = rect.top - flowTop - expectedOffset
                  if (Math.abs(delta) > 0.5) {
                    if (setFlowPinned) setFlowPinned(win.id, false, { holdMs: 1800 })
                    flow.scrollTop += delta
                  }
                  appliedDelta = true
                }
              }
              if (!appliedDelta && activePrependAnchor.prevScrollHeight > 0) {
                const heightDelta = (Number(flow.scrollHeight) || 0) - activePrependAnchor.prevScrollHeight
                if (heightDelta > 1) {
                  if (setFlowPinned) setFlowPinned(win.id, false, { holdMs: 1800 })
                  flow.scrollTop = Math.max(0, activePrependAnchor.prevScrollTop + heightDelta)
                }
              }
              if (markPagingAnchorApplied) markPagingAnchorApplied(win.id, activePrependAnchor)
            }
          } else if (!initialBottomRef.current.settled) {
            if (isFlowPinned && !isFlowPinned(win.id)) {
              initialBottomRef.current.settled = true
              justSettled = true
            } else if (
              !ai.loading &&
              (derivedRows.length > 0 || (flow.scrollHeight || 0) > (flow.clientHeight || 0) + 1)
            ) {
              if (setFlowPinned) setFlowPinned(win.id, true, { holdMs: 1200 })
              flow.scrollTop = flow.scrollHeight
              if (!changed && (flow.clientHeight || 0) > 0) {
                initialBottomRef.current.settled = true
                justSettled = true
              }
            }
          } else if (
            !(hasSavedUnpinnedScroll && !initialBottomRef.current.restoredSaved) &&
            isFlowPinned &&
            isFlowPinned(win.id) &&
            (flow.scrollHeight || 0) - (flow.scrollTop || 0) - (flow.clientHeight || 0) > 1
          ) {
            flow.scrollTop = flow.scrollHeight
          }
        }
        enforceAnchorGuard(flow)
        const pendingPrePaintAnchor = Boolean(collapseAnchorRef.current || expandAnchorRef.current)
        if (!pendingPrePaintAnchor && !hasPendingJump) {
          const nextTop = flow.scrollTop
          const nextHeight = flow.clientHeight
          const nextScrollHeight = flow.scrollHeight
          const nextWidth = computeReadingColumnWidth(flow.clientWidth, flowHorizPadRef.current)
          const prevInfo = scrollInfoRef.current
          const sameTopNow =
            prevInfo && (prevInfo.top === nextTop || (nextTop > 0 && Math.abs(prevInfo.top - nextTop) <= 1))
          const sameScrollNow = Boolean(
            prevInfo &&
            sameTopNow &&
            Math.abs(prevInfo.height - nextHeight) <= 1 &&
            Math.abs(prevInfo.scrollHeight - nextScrollHeight) <= 1 &&
            (nextWidth <= 0 || prevInfo.width === nextWidth),
          )
          if (!sameScrollNow) {
            const nextInfo = {
              top: nextTop,
              height: nextHeight,
              scrollHeight: nextScrollHeight,
              width: nextWidth > 0 ? nextWidth : prevInfo ? prevInfo.width : 0,
            }
            scrollInfoRef.current = nextInfo
            setScrollInfo((previous) => {
              const sameTop = previous.top === nextTop || (nextTop > 0 && Math.abs(previous.top - nextTop) <= 1)
              if (
                sameTop &&
                Math.abs(previous.height - nextHeight) <= 1 &&
                Math.abs(previous.scrollHeight - nextScrollHeight) <= 1 &&
                (nextWidth <= 0 || previous.width === nextWidth)
              ) {
                return previous
              }
              return nextInfo
            })
          }
        }
        if (changed || justSettled) {
          const burst = measureBurstRef.current
          if (burst.count < 8) {
            burst.count += 1
            if (!burst.rafId && typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
              burst.rafId = window.requestAnimationFrame(() => {
                burst.rafId = 0
                burst.count = 0
              })
            }
            setMeasureEpoch((value) => value + 1)
          } else if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
            if (burst.rafId) window.cancelAnimationFrame(burst.rafId)
            burst.rafId = window.requestAnimationFrame(() => {
              burst.rafId = 0
              burst.count = 0
              setMeasureEpoch((value) => value + 1)
            })
          }
        }
      }, [
        derivedRows,
        conv && conv.presentedVersion,
        measureEpoch,
        summaryTick,
        changedMetaTick,
        compactOverrideSig,
        Boolean(timelineMode && !(timelineBookmarkDrawerPref && !hideWindowChrome && !pureFloatMode && sessionId)),
        win.id,
        flowScrollKey,
        Boolean(ai.loading),
        Boolean(conv && conv.hasMore),
        Boolean(conv && conv.historyExhausted),
        effectiveWidthKey,
        scrollInfo.top,
        scrollInfo.height,
        foldKey,
        smoothPinKey,
        phaseTick,
        Boolean(!pureFloatMode && phaseChaptersEnabledPref),
        collapsedPhasesState,
      ])
    }
    const toggleTurnProcess = (turn, open) => {
      setTurnFold((previous) => {
        const turns = previous.sessionId === sessionId ? Object.assign({}, previous.turns) : {}
        turns[turn] = open === true
        return { sessionId, turns }
      })
    }
    const requestEarlier = () => {
      if (pagingFull || !effectiveLoadEarlier) return
      // Unpin BEFORE prepending older rows: in auto-compact mode a short
      // transcript often starts pinned (`gap <= 24`), and leaving it pinned
      // causes layout/MutationObserver passes to snap straight back to bottom.
      initialBottomRef.current.settled = true
      initialBottomRef.current.restoredSaved = true
      hasSavedUnpinnedScrollRef.current = true
      if (setFlowPinned) setFlowPinned(win.id, false, { holdMs: 2500 })
      const flowNow = flowNodes.get(win.id)
      // Capture visible anchor row across async hydration / compaction height shrinks.
      clearAnchorGuard()
      if (flowNow && sessionId) {
        const flowTop = typeof flowNow.getBoundingClientRect === 'function' ? flowNow.getBoundingClientRect().top : 0
        for (const item of flowNow.querySelectorAll('.fm-ai-vitem[data-row-key]')) {
          if (item.hidden || item.getAttribute('data-row-kind') === 'turn-process') continue
          const rect = item.getBoundingClientRect()
          if (rect.height <= 0 || rect.bottom <= flowTop + 1) continue
          const anchorKey = item.getAttribute('data-row-key')
          if (anchorKey) {
            armAnchorGuard(flowNow, sessionId, {
              key: anchorKey,
              top: rect.top,
              expiresAt: Date.now() + 4500,
            })
          }
          break
        }
      }
      if (scrollMemory && flowScrollKeyRef.current) {
        scrollMemory.set(flowScrollKeyRef.current, {
          top: flowNow ? Math.max(0, Number(flowNow.scrollTop) || 0) : Math.max(0, Number(scrollInfo.top) || 0),
          pinned: false,
        })
      }
      // Full mount for the duration of the prepend: the semantic anchor row
      // must exist even when the new page is far outside the virtual window.
      const reqSessionId = sessionId
      pagingRef.current = true
      setPagingFull(true)
      return Promise.resolve(effectiveLoadEarlier(win.id))
        .finally(() => {
          if (pagingTimerRef.current) clearTimeout(pagingTimerRef.current)
          pagingTimerRef.current = setTimeout(() => {
            pagingTimerRef.current = null
            if (activeSessionRef.current === reqSessionId) {
              pagingRef.current = false
              setPagingFull(false)
            }
          }, 1500)
        })
        .catch(() => {})
    }
    // The running tail is derived from the same committed rows, but its clock
    // lives inside RunningTail. A completed Turn has `busy: false`, so this can
    // never leave a duplicate running row behind an answer.
    const runningTail = runningTailState({ conv, rows, busy: ai.busy, activeTurn })
    // Turn tails are a view-level derivation, not a `deriveRows` kind: the tail
    // is mounted inside its anchor row's `.fm-ai-vitem`, so the virtual-window
    // item count and the count-based scrollbar stay exactly as before. Each
    // tagged turn gets one tail with copy/fork/usage/time and ChangedFiles.
    // `turn-process` control rows are transparent to the run (native-rows.js);
    // only the real process rows extend the anchor.
    const sessionCwd = (conv && conv.header && conv.header.cwd) || win.path || ''
    const presentedVersion = conv ? Number(conv.presentedVersion) || 0 : 0
    const turnTails = useMemoSafe(
      () =>
        applyTurnTails(derivedRows, {
          source: rows,
          changes: conv ? conv.changes : null,
          presented: conv ? conv.presented : null,
        }),
      [derivedRows, rows, conv && conv.changes, conv && conv.presented, presentedVersion],
    )
    // Unique session deliverable/mutated paths for inline-code file mentions
    // (mirrors native `producedFileMentions` in ui-deliverables).
    const mentionPaths = useMemoSafe(() => {
      const unique = new Set()
      for (const tail of turnTails.tails || []) {
        for (const file of tail.presented || []) {
          if (file && typeof file.path === 'string' && file.path.trim()) unique.add(file.path)
        }
      }
      for (const row of rows) {
        if (!row || row.kind !== 'tool' || row.status !== 'ok') continue
        if (row.name !== 'write' && row.name !== 'edit') continue
        const args = toolArguments(row)
        const target =
          typeof args.file_path === 'string' ? args.file_path : typeof args.path === 'string' ? args.path : ''
        if (target.trim()) unique.add(target.trim())
      }
      return Array.from(unique)
    }, [turnTails.tails, rows, rowCount])
    // A collapsed Turn hides its process vitems, and the P0 anchor can be one
    // of them (a trailing tool row). The pure re-home rule (turn-fold.js) moves
    // such a tail onto the last visible row of the same run, so the tail still
    // lives inside a `.fm-ai-vitem`: the virtual-window item count and spacer
    // math stay unchanged.
    const tailMounts = rehomeFoldedTurnTails(turnTails.tails, derivedRows, foldedTurns)
    const removeDerivedRow = (row) => {
      if (!patchWindowAi) return
      const conv = ai.conv
      if (!conv || !Array.isArray(conv.rows)) return
      const next = conv.rows.filter((entry) => entry.key !== row.key)
      if (next.length === conv.rows.length) return
      patchWindowAi(win.id, { conv: Object.assign({}, conv, { rows: next }) })
    }
    const operationFailed = (value) => {
      if (!value || typeof value !== 'object') return false
      return (
        value.ok === false ||
        value.available === false ||
        value.status === 'blocked' ||
        value.status === 'unavailable' ||
        value.status === 'invalid' ||
        value.status === 'error'
      )
    }
    const onApproval = (row, decision) => {
      const mapped = approvalOutcome(decision)
      if (!mapped.ok) {
        setTip(mapped.reason || mapped.code || '审批决定不可用')
        return
      }
      // Approvals are answered by the native pending card at the bottom of the
      // panel (the same page's native UI owns the Cordis waterfall). A
      // historical approval row has no host RPC, so never fake a success.
      setTip('请在底部原生审批卡片中处理这次审批')
    }
    const onAnswer = (row, answers) => {
      const eventId = row.eventId || (row.question && row.question.eventId)
      if (!sessionId || !eventId) return
      const normalized = normalizeAnswers(legacyAnswerBatch(answers))
      if (!normalized.ok) {
        setTip(normalized.reason || normalized.code || '回答格式不正确')
        return
      }
      // Continued (timed-out) questions have a real Host answer action; open
      // questions are answered by the native pending card's carrier `answer()`.
      if (!rpc) return
      rpc('questionAnswer', { sessionId, eventId, answers: normalized.answers })
        .then((value) => {
          if (operationFailed(value)) throw new Error((value && (value.reason || value.code)) || '提问通道不可用')
          removeDerivedRow(row)
        })
        .catch((error) => setTip(String((error && error.message) || error || '回答失败')))
    }
    // Memoized rows must never see a new callback prop. These stable wrappers
    // read the closures from this render, so behavior is unchanged while their
    // identity stays fixed for the lifetime of the column.
    const resolveFileTarget = (fileOrPath) => {
      const raw =
        fileOrPath && typeof fileOrPath === 'object' ? String(fileOrPath.path || '') : String(fileOrPath || '')
      const trimmed = raw.trim()
      if (!trimmed) return ''
      if (!sessionCwd || /^(?:[a-z]:[\\/]|[\\/])/i.test(trimmed)) return trimmed
      const sep = sessionCwd.indexOf('\\') >= 0 ? '\\' : '/'
      return sessionCwd.replace(/[\\/]+$/, '') + sep + trimmed.replace(/^(?:\.?[\\/])+/, '')
    }
    const callNativePresentRoute = async (fileOrPath, action) => {
      if (
        !fileOrPath ||
        typeof fileOrPath !== 'object' ||
        !(Number(fileOrPath.seq) > 0) ||
        !sessionId ||
        typeof fetch !== 'function'
      ) {
        return false
      }
      try {
        const params = new URLSearchParams({
          sessionId: String(sessionId),
          seq: String(fileOrPath.seq),
          index: String(Number.isFinite(Number(fileOrPath.index)) ? Number(fileOrPath.index) : 0),
        })
        if (action === 'reveal') params.set('action', 'reveal')
        const res = await fetch('api/present.open?' + params.toString(), {
          method: 'POST',
          credentials: 'same-origin',
        })
        return Boolean(res && res.ok)
      } catch {
        return false
      }
    }
    const previewDeliverableFile = (fileOrPath) => {
      const target = resolveFileTarget(fileOrPath)
      if (!target) return
      if (previewFile) {
        Promise.resolve(previewFile(win.id, target)).catch((error) => {
          if (typeof setTip === 'function') setTip(String((error && error.message) || error || '无法预览文件'))
        })
        return
      }
      if (!rpc) return
      rpc('openFile', { sessionId, path: target, cwd: sessionCwd }).catch((error) => {
        if (typeof setTip === 'function') setTip(String((error && error.message) || error || '无法打开文件'))
      })
    }
    const openDeliverableFile = (fileOrPath) => {
      const target = resolveFileTarget(fileOrPath)
      if (!target) return
      callNativePresentRoute(fileOrPath, 'open')
        .then((handled) => {
          if (handled || !rpc) return undefined
          return rpc('openFile', { sessionId, path: target, cwd: sessionCwd })
        })
        .catch((error) => {
          if (typeof setTip === 'function') setTip(String((error && error.message) || error || '无法打开文件'))
        })
    }
    const revealDeliverableFile = (fileOrPath) => {
      const target = resolveFileTarget(fileOrPath)
      if (!target) return
      callNativePresentRoute(fileOrPath, 'reveal')
        .then((handled) => {
          if (handled || !rpc) return undefined
          return rpc('openFile', { sessionId, path: target, cwd: sessionCwd, action: 'reveal' })
        })
        .catch((error) => {
          if (typeof setTip === 'function')
            setTip(String((error && error.message) || error || '无法在文件管理器中显示'))
        })
    }
    const showDeliverableInFiles = (fileOrPath) => {
      const target = resolveFileTarget(fileOrPath)
      if (!target) return
      if (showInFiles) {
        Promise.resolve(
          showInFiles({ path: target, name: baseName(target), dir: false }, sessionCwd ? { path: sessionCwd } : null),
        ).catch((error) => {
          if (typeof setTip === 'function') setTip(String((error && error.message) || error || '无法在文件视图显示'))
        })
        return
      }
      revealDeliverableFile(fileOrPath)
    }
    const resolveFileMention = (value) => {
      const token = String(value || '').trim()
      if (!token || mentionPaths.length === 0) return null
      const matches = mentionPaths.filter((candidate) => {
        if (candidate === token) return true
        const clean = candidate.replace(/[\\/]+$/, '')
        const slash = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'))
        const name = slash >= 0 ? clean.slice(slash + 1) : clean
        return name === token
      })
      return matches.length === 1 ? { path: matches[0] } : null
    }
    rowHandlersRef.current = {
      onApproval,
      onAnswer,
      onTurnToggle: toggleTurnProcess,
      onProcessOpenChange: (mountId, _turn, nextOpen) => {
        const had = ds.openGroups.has(mountId)
        if (Boolean(nextOpen) === had) return
        if (nextOpen) ds.openGroups.add(mountId)
        else ds.openGroups.delete(mountId)
        bumpDisclosureTick((v) => v + 1)
      },
      onReasoningOpenChange: (rowKey, _turn, nextOpen) => {
        const key = String(rowKey || '')
        if (!key) return
        const had = ds.openReasoning.has(key)
        if (Boolean(nextOpen) === had) return
        if (nextOpen) ds.openReasoning.add(key)
        else ds.openReasoning.delete(key)
        bumpDisclosureTick((v) => v + 1)
      },
      onPreviewFile: previewDeliverableFile,
      onPreviewDiff: (payload) => {
        if (previewTurnDiff && payload && payload.filePath) {
          Promise.resolve(
            previewTurnDiff(win.id, {
              sessionId: payload.sessionId || sessionId,
              seq: payload.seq || 0,
              turn: payload.turn || 0,
              startSeq: Number(payload.startSeq) || 0,
              endSeq: Number(payload.endSeq) || 0,
              turns: Array.isArray(payload.turns) ? payload.turns : undefined,
              chapterTitle: typeof payload.chapterTitle === 'string' ? payload.chapterTitle : '',
              filePath: resolveFileTarget(payload.filePath),
              rawPath: payload.filePath,
              cwd: payload.cwd || sessionCwd,
              commit: payload.commit || '',
            }),
          ).catch((error) => {
            if (typeof setTip === 'function') setTip(String((error && error.message) || error || '无法打开差异预览'))
          })
          return
        }
        if (payload && payload.filePath) previewDeliverableFile(payload.filePath)
      },
      onPreviewCommitDiff: (payload) => {
        if (previewTurnCommitDiff && payload && (payload.commit || (payload.fromCommit && payload.toCommit))) {
          Promise.resolve(
            previewTurnCommitDiff(win.id, {
              sessionId: payload.sessionId || sessionId,
              seq: payload.seq || 0,
              turn: payload.turn || 0,
              commit: payload.commit || payload.toCommit || '',
              fromCommit: payload.fromCommit || '',
              toCommit: payload.toCommit || '',
              shortSha: payload.shortSha || '',
              subject: payload.subject || '',
              cwd: payload.cwd || sessionCwd,
            }),
          ).catch((error) => {
            if (typeof setTip === 'function') setTip(String((error && error.message) || error || '无法打开提交差异'))
          })
        }
      },
      onChangedMeta: (turnNum, meta) => {
        const key = Number(turnNum) || 0
        if (!key || !meta) return
        const prev = changedMetaRef.current.map.get(key)
        if (
          prev &&
          prev.total === meta.total &&
          prev.added === meta.added &&
          prev.deleted === meta.deleted &&
          JSON.stringify(prev.files) === JSON.stringify(meta.files)
        ) {
          return
        }
        changedMetaRef.current.map.set(key, meta)
        bumpChangedMetaTick((v) => v + 1)
      },
      onToggleDoubleClickCompact: () => {
        if (saveAiSettings) saveAiSettings({ panelDoubleClickCompact: !doubleClickCompactPref })
      },
      onExpandAllCompact: () => {
        applyTailCushionPx(0)
        setSessionCompactMode(false)
      },
      onCollapseAllCompact: () => {
        setSessionCompactMode(true)
      },
      onToggleUserFold: (payload) => {
        if (!payload || !sessionId) return
        const seq = Number(payload.seq) || 0
        if (seq <= 0) return
        const wantFolded = payload.folded === true
        const targetRowKey = String(payload.rowKey || 'seq:' + seq)
        if (compactDiag) {
          compactDiag.startToggle({
            kind: 'user-fold',
            sessionId,
            winId: win.id,
            seq,
            wantFolded,
            targetRowKey,
            trigger: payload.trigger || '',
            clientY: payload.clientY,
          })
          scheduleCompactDiagWatchdog(wantFolded ? 'user-fold' : 'user-unfold', targetRowKey)
        }
        heightsRef.current.map.delete(targetRowKey)
        if (wantFolded) {
          const hasClickY = typeof payload.clientY === 'number' && Number.isFinite(payload.clientY)
          prepareCollapseAnchor({
            targetRowKey,
            anchorMode: hasClickY ? 'message-click' : 'safe-top',
            rowKeys: [targetRowKey],
            clickClientY: hasClickY ? payload.clientY : null,
          })
          if (turnSummaryClient && typeof turnSummaryClient.setUserMessageFolded === 'function') {
            turnSummaryClient.setUserMessageFolded(sessionId, seq)
          } else {
            setUserFoldOverrides((prev) => {
              const nextExp = new Set(prev.sessionId === sessionId ? prev.expanded : [])
              const nextFold = new Set(prev.sessionId === sessionId ? prev.folded : [])
              const nextForced = new Set(prev.sessionId === sessionId ? prev.forced : [])
              nextFold.add(seq)
              nextExp.delete(seq)
              nextForced.delete(seq)
              return { sessionId, expanded: nextExp, folded: nextFold, forced: nextForced }
            })
          }
          return
        }
        applyTailCushionPx(0)
        prepareExpandAnchor({
          targetRowKey,
          sourceRowKey: targetRowKey,
          kind: 'message',
          mode: 'message',
        })
        if (turnSummaryClient && typeof turnSummaryClient.setUserMessageExpanded === 'function') {
          turnSummaryClient.setUserMessageExpanded(sessionId, seq)
        } else {
          setUserFoldOverrides((prev) => {
            const nextExp = new Set(prev.sessionId === sessionId ? prev.expanded : [])
            const nextFold = new Set(prev.sessionId === sessionId ? prev.folded : [])
            const nextForced = new Set(prev.sessionId === sessionId ? prev.forced : [])
            nextExp.add(seq)
            nextFold.delete(seq)
            nextForced.delete(seq)
            return { sessionId, expanded: nextExp, folded: nextFold, forced: nextForced }
          })
        }
      },
      onToggleCompact: (payload) => {
        if (!payload || !sessionId) return
        const seq = Number(payload.seq) || 0
        const text = normalizeTurnText(payload.text)
        if (seq <= 0 || (!text && !payload.expandOnly)) return
        const hash = text ? turnAnswerHash(text, answerHashCache) : ''
        const entry = hash && turnSummaryClient ? turnSummaryClient.getEntry(sessionId, seq, hash) : null
        const hasCache = Boolean(entry && entry.status === 'ready' && entry.summary200)
        if (compactDiag) {
          compactDiag.startToggle({
            kind: 'compact',
            sessionId,
            winId: win.id,
            seq,
            role: payload.role || 'assistant',
            expandOnly: Boolean(payload.expandOnly),
            hasCache,
            entryStatus: entry ? entry.status : 'none',
            trigger: payload.trigger || '',
            clientY: payload.clientY,
            textLen: text.length,
            anchorKey: payload.anchorKey || '',
            rowKey: payload.rowKey || '',
          })
        }

        if (payload.role === 'user') {
          const targetRowKey = String(payload.rowKey || 'seq:' + seq)
          heightsRef.current.map.delete(targetRowKey)
          const currentlyCompact = Boolean(hasCache && effectiveUserForcedSeqs.has(seq))
          if (currentlyCompact || payload.expandOnly) {
            if (compactDiag) {
              compactDiag.mark('toggle-user-expand', {
                seq,
                targetRowKey,
                currentlyCompact,
                expandOnly: Boolean(payload.expandOnly),
              })
              scheduleCompactDiagWatchdog('user-expand', targetRowKey)
            }
            applyTailCushionPx(0)
            prepareExpandAnchor({
              targetRowKey,
              sourceRowKey: targetRowKey,
              kind: 'message',
              mode: 'message',
            })
            if (turnSummaryClient && typeof turnSummaryClient.setUserMessageExpanded === 'function') {
              turnSummaryClient.setUserMessageExpanded(sessionId, seq)
            } else {
              setUserFoldOverrides((prev) => {
                const nextExp = new Set(prev.sessionId === sessionId ? prev.expanded : [])
                const nextFold = new Set(prev.sessionId === sessionId ? prev.folded : [])
                const nextForced = new Set(prev.sessionId === sessionId ? prev.forced : [])
                nextExp.add(seq)
                nextFold.delete(seq)
                nextForced.delete(seq)
                return { sessionId, expanded: nextExp, folded: nextFold, forced: nextForced }
              })
            }
            return
          }
          const hasClickY = typeof payload.clientY === 'number' && Number.isFinite(payload.clientY)
          if (compactDiag) {
            compactDiag.mark('toggle-user-collapse', { seq, targetRowKey, hasCache, hasClickY })
            scheduleCompactDiagWatchdog('user-collapse', targetRowKey)
          }
          prepareCollapseAnchor({
            targetRowKey,
            anchorMode: hasClickY ? 'message-click' : 'safe-top',
            rowKeys: [targetRowKey],
            clickClientY: hasClickY ? payload.clientY : null,
          })
          if (turnSummaryClient && typeof turnSummaryClient.setUserMessageForcedCompact === 'function') {
            turnSummaryClient.setUserMessageForcedCompact(sessionId, seq)
          } else {
            setUserFoldOverrides((prev) => {
              const nextExp = new Set(prev.sessionId === sessionId ? prev.expanded : [])
              const nextFold = new Set(prev.sessionId === sessionId ? prev.folded : [])
              const nextForced = new Set(prev.sessionId === sessionId ? prev.forced : [])
              nextForced.add(seq)
              nextExp.delete(seq)
              nextFold.delete(seq)
              return { sessionId, expanded: nextExp, folded: nextFold, forced: nextForced }
            })
          }
          if (!hasCache && turnSummaryClient) {
            turnSummaryClient
              .requestOne({
                sessionId,
                seq,
                turn: 0,
                text,
                force: true,
                workspaceId: win.workspaceId || '',
                singleAssistantBlock: false,
                role: 'user',
              })
              .catch(() => {})
          }
          return
        }

        const currentExpanded = effectiveExpandedSeqs.has(seq)
        const currentForced = effectiveForcedSeqs.has(seq)
        const isLong = text.length > AUTO_COMPRESS_MIN_CHARS
        const isLatest = Boolean(latestResponseTail && Number(latestResponseTail.seq) === seq)
        const activeCompactMode = pureFloatMode ? Boolean(forkAtSeq > 0 && inheritedExpanded) : compactMode
        const currentlyCompact = Boolean(
          hasCache && (currentForced || (activeCompactMode && !isLatest && isLong && !currentExpanded)),
        )
        const matchingTail = (turnTails.tails || []).find((t) => t && Number(t.seq) === seq) || null
        const compactAnchorKey = String(
          payload.anchorKey ||
            (matchingTail && (matchingTail.lastTextAnchorKey || matchingTail.anchorKey)) ||
            'seq:' + seq,
        )
        const expandStartKey = String(
          payload.firstMemberKey ||
            (matchingTail && Array.isArray(matchingTail.memberKeys) && matchingTail.memberKeys[0]) ||
            compactAnchorKey,
        )
        heightsRef.current.map.delete(compactAnchorKey)
        heightsRef.current.map.delete(expandStartKey)
        if (matchingTail && Array.isArray(matchingTail.memberKeys)) {
          for (const mk of matchingTail.memberKeys) heightsRef.current.map.delete(mk)
        }

        if (currentlyCompact || payload.expandOnly) {
          if (compactDiag) {
            compactDiag.mark('toggle-assistant-expand', {
              seq,
              compactAnchorKey,
              expandStartKey,
              currentlyCompact,
              expandOnly: Boolean(payload.expandOnly),
              memberCount: matchingTail && Array.isArray(matchingTail.memberKeys) ? matchingTail.memberKeys.length : 0,
            })
            scheduleCompactDiagWatchdog('assistant-expand', expandStartKey)
          }
          applyTailCushionPx(0)
          prepareExpandAnchor({
            targetRowKey: expandStartKey,
            sourceRowKey: compactAnchorKey,
            revealRowKeys:
              matchingTail && Array.isArray(matchingTail.memberKeys) && matchingTail.memberKeys.length > 0
                ? matchingTail.memberKeys
                : [expandStartKey],
            kind: 'message',
            mode: 'message',
          })
          if (turnSummaryClient && typeof turnSummaryClient.setTurnExpanded === 'function') {
            turnSummaryClient.setTurnExpanded(sessionId, seq)
          } else {
            setCompactOverrides((prev) => {
              const nextExpanded = new Set(prev.sessionId === sessionId ? prev.expanded : [])
              const nextForced = new Set(prev.sessionId === sessionId ? prev.forced : [])
              nextExpanded.add(seq)
              nextForced.delete(seq)
              return { sessionId, expanded: nextExpanded, forced: nextForced }
            })
          }
          return
        }

        // Switch to compact via Scheme B pre-paint anchor-lock (and trigger Flash if uncached).
        const collapseRowKeys =
          matchingTail && Array.isArray(matchingTail.memberKeys) && matchingTail.memberKeys.length > 0
            ? matchingTail.memberKeys
            : [compactAnchorKey]
        const hasClickY = typeof payload.clientY === 'number' && Number.isFinite(payload.clientY)
        if (compactDiag) {
          compactDiag.mark('toggle-assistant-collapse', {
            seq,
            compactAnchorKey,
            hasCache,
            hasClickY,
            rowKeysCount: collapseRowKeys.length,
          })
          scheduleCompactDiagWatchdog('assistant-collapse', compactAnchorKey)
        }
        prepareCollapseAnchor({
          targetRowKey: compactAnchorKey,
          anchorMode: hasClickY ? 'message-click' : 'safe-top',
          rowKeys: collapseRowKeys,
          clickClientY: hasClickY ? payload.clientY : null,
        })
        if (turnSummaryClient && typeof turnSummaryClient.setTurnForcedCompact === 'function') {
          turnSummaryClient.setTurnForcedCompact(sessionId, seq)
        } else {
          setCompactOverrides((prev) => {
            const nextExpanded = new Set(prev.sessionId === sessionId ? prev.expanded : [])
            const nextForced = new Set(prev.sessionId === sessionId ? prev.forced : [])
            nextExpanded.delete(seq)
            nextForced.add(seq)
            return { sessionId, expanded: nextExpanded, forced: nextForced }
          })
        }
        if (!hasCache && turnSummaryClient) {
          turnSummaryClient
            .requestOne({
              sessionId,
              seq,
              turn: payload.turn || 0,
              text,
              force: true,
              workspaceId: win.workspaceId || '',
              singleAssistantBlock: payload.singleAssistantBlock === true,
            })
            .catch(() => {})
        }
      },
      onOpenFile: openDeliverableFile,
      onRevealFile: revealDeliverableFile,
      onShowInFiles: showDeliverableInFiles,
      resolveFileMention,
      onFork: (seq) => {
        forkAtMessage(win.id, sessionId, seq).catch(() => {})
      },
      onSidechat: (payload) => {
        if (!onSidechatProp || !sessionId) return
        const detail = payload && typeof payload === 'object' ? payload : {}
        onSidechatProp({
          winId: props.composerId || win.id,
          sessionId,
          seq: Number(detail.seq) || 0,
          turn: Number(detail.turn) || 0,
          anchorRect: detail.anchorRect || null,
        })
      },
      onBringToMain: (rawText) => {
        if (onBringToMainProp) onBringToMainProp(rawText)
      },
    }
    // The composer is window-level; session actions still address this unit.
    const composerId = props.composerId || win.id
    // Native TurnTailNodeView: keep actions always visible on the latest completed
    // turn when the transcript ends with an assistant reply.
    const latestVisibleRow = (() => {
      for (let i = derivedRows.length - 1; i >= 0; i -= 1) {
        const candidate = derivedRows[i]
        if (!candidate || candidate.kind === 'turn-process' || isTurnProcessHidden(candidate, foldedTurns)) continue
        return candidate
      }
      return null
    })()
    const latestResponseTail =
      !ai.busy && latestVisibleRow && latestVisibleRow.kind === 'assistant' && rowHasText(latestVisibleRow)
        ? tailMounts.get(latestVisibleRow.key) || null
        : null
    const latestResponseTailKey = latestResponseTail ? latestResponseTail.key : ''
    let latestUserRowKey = ''
    let latestUserRowSeq = 0
    for (let i = derivedRows.length - 1; i >= 0; i -= 1) {
      const candidate = derivedRows[i]
      if (candidate && candidate.kind === 'user') {
        latestUserRowKey = String(candidate.key || '')
        latestUserRowSeq = Number(candidate.seq) || 0
        break
      }
    }
    const getSummaryForSession = (seq, hash) =>
      sessionId && turnSummaryClient ? turnSummaryClient.getEntry(sessionId, seq, hash) : null
    // Inherited-context partition for Sidechat floats (`forkAtSeq > 0`):
    // rows with `seq <= forkAtSeq` default-collapse behind a single top divider bar;
    // expanding renders inherited rows using zero-cost SQLite compact summaries (via `session_forks`).
    const inheritedPartition = useMemoSafe(() => {
      if (!(forkAtSeq > 0) || derivedRows.length === 0) {
        return { inheritedKeys: new Set(), inheritedTurns: 0, hasInherited: false }
      }
      const rowMaxSeq = (row, depth = 0) => {
        if (!row || depth > 5) return 0
        let max = Number(row.seq) > 0 ? Number(row.seq) : 0
        if (Array.isArray(row.rows) && row.rows.length > 0) {
          for (const child of row.rows) {
            const s = rowMaxSeq(child, depth + 1)
            if (s > max) max = s
          }
        }
        return max
      }
      const inheritedKeys = new Set()
      const inheritedTurnNums = new Set()
      let inheritedUserCount = 0
      let lastInheritedIdx = -1
      for (let idx = 0; idx < derivedRows.length; idx += 1) {
        const row = derivedRows[idx]
        if (!row || !row.key) continue
        const s = rowMaxSeq(row, 0)
        if (s > 0 && s <= forkAtSeq) {
          inheritedKeys.add(row.key)
          lastInheritedIdx = idx
          if (Number(row.turn) > 0) inheritedTurnNums.add(Number(row.turn))
          if (row.kind === 'user') inheritedUserCount += 1
        }
      }
      // Second pass: fold ALL rows belonging to an inherited turn (including tool,
      // process, tool-group, turn-process, change, notice without direct `.seq`),
      // plus any unturned zero-seq row preceding the last inherited row index.
      for (let idx = 0; idx < derivedRows.length; idx += 1) {
        const row = derivedRows[idx]
        if (!row || !row.key || inheritedKeys.has(row.key)) continue
        const turnNum = Number(row.turn) || 0
        if (turnNum > 0 && inheritedTurnNums.has(turnNum)) {
          inheritedKeys.add(row.key)
          if (idx > lastInheritedIdx) lastInheritedIdx = idx
          continue
        }
        const s = rowMaxSeq(row, 0)
        if (s === 0 && turnNum === 0 && idx < lastInheritedIdx) {
          inheritedKeys.add(row.key)
        }
      }
      // Safety valve: never hide 100% of rows behind the inherited fold bar
      // (e.g. if a migrated/renumbered session carries a stale forkAtSeq >= maxSeq),
      // otherwise the Sidechat float body would appear completely blank.
      if (inheritedKeys.size >= derivedRows.length) {
        return { inheritedKeys: new Set(), inheritedTurns: 0, hasInherited: false }
      }
      const inheritedTurns = inheritedTurnNums.size || inheritedUserCount || (inheritedKeys.size > 0 ? 1 : 0)
      return { inheritedKeys, inheritedTurns, hasInherited: inheritedKeys.size > 0 }
    }, [forkAtSeq, derivedRows])
    const effectiveCompactMode = pureFloatMode
      ? Boolean(inheritedPartition.hasInherited && inheritedExpanded)
      : compactMode
    const effectiveFloatExpandedSeqs = useMemoSafe(() => {
      if (!pureFloatMode) return effectiveExpandedSeqs
      const next = new Set(effectiveExpandedSeqs)
      for (const tail of turnTails.tails || []) {
        const s = Number(tail && tail.seq) || 0
        if (s > 0 && (forkAtSeq <= 0 || s > forkAtSeq)) next.add(s)
      }
      return next
    }, [pureFloatMode, forkAtSeq, effectiveExpandedSeqs, turnTails])
    const compactPlan = useMemoSafe(
      () =>
        resolveTurnCompactPlan({
          turnTails,
          tailMounts,
          compactMode: effectiveCompactMode,
          latestTailKey: latestResponseTailKey,
          expandedSeqs: effectiveFloatExpandedSeqs,
          forcedCompactSeqs: effectiveForcedSeqs,
          getSummary: getSummaryForSession,
          hashCache: answerHashCache,
        }),
      [
        turnTails,
        tailMounts,
        effectiveCompactMode,
        latestResponseTailKey,
        effectiveFloatExpandedSeqs,
        effectiveForcedSeqs,
        sessionId,
        summaryTick,
      ],
    )
    const tailByMemberKey = useMemoSafe(() => {
      const map = new Map()
      for (const tail of turnTails.tails || []) {
        if (!tail) continue
        if (Array.isArray(tail.memberKeys)) {
          for (const mk of tail.memberKeys) {
            if (mk) map.set(mk, tail)
          }
        }
        const ak = tail.lastTextAnchorKey || tail.anchorKey
        if (ak && !map.has(ak)) map.set(ak, tail)
      }
      return map
    }, [turnTails])
    // Compute long user message (>300 chars) 0-Token fold / cached-compact plan (latest user message
    // stays expanded by default unless explicitly folded or compressed).
    const { userDisplayByKey, longUserHydrateItems } = useMemoSafe(() => {
      const displayMap = new Map()
      const hydrateList = []
      for (const row of derivedRows) {
        if (!row || row.kind !== 'user' || !row.key) continue
        const normalized = normalizeTurnText(row.text)
        if (!normalized) continue
        const previewInfo = truncateUserPreview(normalized, USER_AUTO_FOLD_CHARS)
        if (!previewInfo.truncated) continue
        const seq = Number(row.seq) || 0
        const hash = seq > 0 ? turnAnswerHash(normalized, answerHashCache) : ''
        if (seq > 0 && hash) {
          hydrateList.push({ seq, answerHash: hash, text: normalized, rowKey: row.key })
        }
        const entry = seq > 0 && hash ? getSummaryForSession(seq, hash) : null
        const hasCache = Boolean(entry && entry.status === 'ready' && entry.summary200)
        const isLoading = Boolean(entry && entry.status === 'loading')
        const isLatestUser = row.key === latestUserRowKey
        const isForcedCompact = seq > 0 && effectiveUserForcedSeqs.has(seq)
        const isExpanded = seq > 0 && effectiveUserExpandedSeqs.has(seq)
        const isManuallyFolded = seq > 0 && effectiveUserFoldedSeqs.has(seq)

        let mode = 'full'
        if (isForcedCompact) {
          mode = hasCache ? 'compact' : isLoading ? 'loading' : 'full'
        } else if (isExpanded) {
          mode = 'full'
        } else if (isManuallyFolded) {
          mode = 'folded'
        } else if (!isLatestUser) {
          const isPostForkInFloat = pureFloatMode && (forkAtSeq <= 0 || seq <= 0 || seq > forkAtSeq)
          if (!isPostForkInFloat && effectiveCompactMode && hasCache && seq > 0) {
            mode = 'compact'
          } else if (!isPostForkInFloat && foldLongUserPref) {
            mode = 'folded'
          }
        }

        displayMap.set(row.key, {
          mode,
          previewText: previewInfo.preview,
          totalChars: previewInfo.totalChars,
          compactSummary: mode === 'compact' ? entry : null,
          compactLoading: mode === 'loading',
          compactState: {
            active: mode === 'compact',
            status: entry ? entry.status : 'idle',
            error: (entry && entry.error) || '',
            hasCache,
          },
        })
      }
      return {
        userDisplayByKey: displayMap,
        longUserHydrateItems: hydrateList,
      }
    }, [
      derivedRows,
      latestUserRowKey,
      compactMode,
      effectiveCompactMode,
      foldLongUserPref,
      pureFloatMode,
      forkAtSeq,
      effectiveUserExpandedSeqs,
      effectiveUserFoldedSeqs,
      effectiveUserForcedSeqs,
      sessionId,
      summaryTick,
    ])
    // Drop stale measured heights whenever any row flips between compact/folded/loading/full
    // so computeRowWindow never leaves the viewport over an oversized blank spacer.
    if (prevCompactModesRef.current.sessionId !== sessionId) {
      prevCompactModesRef.current = { sessionId, modes: new Map() }
    }
    const prevModes = prevCompactModesRef.current.modes
    const nextModes = new Map()
    for (const key of compactPlan.compactByAnchorKey.keys()) nextModes.set(key, 'compact')
    for (const key of compactPlan.loadingByAnchorKey.keys()) {
      if (!nextModes.has(key)) nextModes.set(key, 'loading')
    }
    for (const [key, info] of userDisplayByKey.entries()) {
      if (info.mode !== 'full') nextModes.set(key, 'user:' + info.mode)
    }
    for (const [key, mode] of nextModes.entries()) {
      if (prevModes.get(key) !== mode) heightsRef.current.map.delete(key)
    }
    for (const key of prevModes.keys()) {
      if (!nextModes.has(key)) heightsRef.current.map.delete(key)
    }
    prevCompactModesRef.current.modes = nextModes

    // Stable per-row image descriptor lists for compacted assistant turns (including
    // hidden earlier assistant blocks in the same turn) and compacted user messages.
    const compactImagesByKey = useMemoSafe(() => {
      const map = new Map()
      const rowByKey = new Map()
      for (const r of derivedRows) {
        if (r && r.key) rowByKey.set(r.key, r)
      }
      for (const tail of turnTails.tails || []) {
        if (!tail) continue
        const anchorKey = tail.lastTextAnchorKey || tail.anchorKey || ''
        if (!anchorKey) continue
        const memberRows =
          Array.isArray(tail.memberKeys) && tail.memberKeys.length > 0
            ? tail.memberKeys.map((k) => rowByKey.get(k)).filter(Boolean)
            : rowByKey.has(anchorKey)
              ? [rowByKey.get(anchorKey)]
              : []
        const imgs = collectCompactMessageImages({ rows: memberRows, text: tail.text || '' })
        if (imgs.length > 0) map.set(anchorKey, imgs)
      }
      for (const r of derivedRows) {
        if (!r || !r.key || map.has(r.key)) continue
        if (r.kind === 'user' || (r.kind === 'assistant' && !turnTails.members.has(r.key))) {
          const imgs = collectCompactMessageImages({ rows: [r] })
          if (imgs.length > 0) map.set(r.key, imgs)
        }
      }
      return map
    }, [derivedRows, turnTails])

    const estimateRowHeightForCompact = (row) => {
      if (row && row.key) {
        if (compactPlan.compactByAnchorKey.has(row.key)) {
          return compactImagesByKey.has(row.key) ? 186 : 112
        }
        if (compactPlan.loadingByAnchorKey.has(row.key)) return 92
        const userInfo = userDisplayByKey.get(row.key)
        if (userInfo && userInfo.mode !== 'full') {
          return userInfo.mode === 'compact' && compactImagesByKey.has(row.key) ? 186 : 116
        }
      }
      return estimateRowHeight(row)
    }
    const isRowHiddenCombined = (row) =>
      isTurnProcessHidden(row, foldedTurns) || Boolean(row && row.key && compactPlan.hiddenMemberKeys.has(row.key))
    // Wave 1.5 Phase Chapters state (derived from phaseClient + local UI state).
    const phaseSessionState =
      !pureFloatMode && sessionId && phaseClient && typeof phaseClient.getSessionState === 'function'
        ? phaseClient.getSessionState(sessionId)
        : null
    const rawSessionPhases =
      phaseSessionState && Array.isArray(phaseSessionState.phases) && phaseSessionState.phases.length > 0
        ? phaseSessionState.phases
        : EMPTY_ROWS
    const liveDerivedMinSeq = useMemoSafe(() => {
      let min = Infinity
      for (const r of derivedRows) {
        if (!r || r.kind === 'pending') continue
        const s = Number(r.seq) || (r.kind === 'turn-tail' ? Number(r.forkSeq) : 0) || 0
        if (s > 0 && s < min) min = s
        if (Array.isArray(r.rows)) {
          for (const c of r.rows) {
            const cs = Number(c && c.seq) || 0
            if (cs > 0 && cs < min) min = cs
          }
        }
      }
      return min
    }, [derivedRows])
    const sessionPhases = useMemoSafe(
      () => reconcilePhasesLoadedWithMinSeq(rawSessionPhases, liveDerivedMinSeq),
      [rawSessionPhases, liveDerivedMinSeq],
    )
    const staleLegacyPhaseCount = Number(phaseSessionState && phaseSessionState.staleLegacyCount) || 0
    const sessionOrganizeJob = (phaseSessionState && phaseSessionState.organizeJob) || null
    const effectivePhaseChaptersEnabled = Boolean(!pureFloatMode && phaseChaptersEnabledPref)
    const convHasEarlierHint = Boolean(
      conv &&
      !conv.historyExhausted &&
      (conv.hasMore ||
        (Number(conv.earliestSeq) > 1 &&
          effectivePhaseChaptersEnabled &&
          sessionPhases.some((p) => p && p.loaded === false))),
    )
    const timelineTurns = useMemoSafe(
      () =>
        extractTimelineTurns({
          derivedRows,
          turnTails,
          getSummary: getSummaryForSession,
          changedMeta: changedMetaRef.current.map,
          phases: effectivePhaseChaptersEnabled ? sessionPhases : null,
          hasEarlierHistory: convHasEarlierHint,
          hashCache: answerHashCache,
        }),
      [
        derivedRows,
        turnTails,
        sessionId,
        summaryTick,
        changedMetaTick,
        effectivePhaseChaptersEnabled,
        sessionPhases,
        phaseTick,
        convHasEarlierHint,
      ],
    )
    const uncompressedLongItems = timelineTurns
      .filter((t) => t.isLong && !t.hasCache && t.seq > 0)
      .map((t) => ({
        seq: t.seq,
        turn: t.turn,
        text: t.fullText,
        answerHash: t.answerHash,
        workspaceId: win.workspaceId || '',
        singleAssistantBlock: t.singleAssistantBlock,
        role: 'assistant',
      }))
    let hasCompactShowing = compactPlan.compactByAnchorKey.size > 0
    let hasCachedExpandableToCompact = false
    for (const st of compactPlan.stateByTailKey.values()) {
      if (st && st.hasCache && !st.active && st.isLong && !st.isLatest) {
        hasCachedExpandableToCompact = true
        break
      }
    }
    if (!hasCompactShowing || !hasCachedExpandableToCompact) {
      for (const uInfo of userDisplayByKey.values()) {
        if (!uInfo) continue
        if (uInfo.mode === 'compact') hasCompactShowing = true
        if (uInfo.compactState && uInfo.compactState.hasCache && uInfo.mode !== 'compact') {
          hasCachedExpandableToCompact = true
        }
      }
    }
    const canContextExpandAllCompact = Boolean(!pureFloatMode && sessionId && turnSummaryClient && hasCompactShowing)
    const canContextCollapseAllCompact = Boolean(
      !pureFloatMode && sessionId && turnSummaryClient && hasCachedExpandableToCompact,
    )
    const batchState = sessionId && turnSummaryClient ? turnSummaryClient.getBatch(sessionId) : null
    const batchRunning = Boolean(batchState && batchState.running)
    // Measured window: only rows around the viewport stay mounted. Heights are
    // cached by stable row key; the full derived model stays in memory for
    // scrolling, paging and session switching. Paging temporarily mounts all
    // rows so the semantic prepend anchor always exists.
    const viewport = scrollInfo.height || 360
    const pendingJumpActive = Boolean(pendingJumpRef.current && pendingJumpRef.current.rowKey)
    const pendingJumpVirtualTop = pendingJumpActive
      ? pendingJumpRef.current.stage === 'await-row'
        ? null
        : pendingJumpRef.current.stage === 'prewarm' && Number.isFinite(pendingJumpRef.current.prejumpTop)
          ? Math.max(0, Number(pendingJumpRef.current.prejumpTop) || 0)
          : pendingJumpRef.current.smooth !== true
            ? Math.max(0, Number(pendingJumpRef.current.targetTop) || 0)
            : null
      : null
    const effectiveRowScrollTop =
      pendingJumpVirtualTop !== null
        ? pendingJumpVirtualTop
        : !initialBottomRef.current.settled
          ? Number.MAX_SAFE_INTEGER
          : hasSavedUnpinnedScroll &&
              (!initialBottomRef.current.restoredSaved || (scrollInfo.top === 0 && scrollInfo.scrollHeight === 0))
            ? Number(savedScrollAtRender.top)
            : scrollInfo.top
    const updateSpineCallout = (next) => {
      const normalized = next && next.tick ? Object.assign({ winId: win.id }, next) : null
      if (sameSpineCallout(spineHoverRef.current, normalized)) return
      spineHoverRef.current = normalized
      if (setGlobalSpineCallout) {
        setGlobalSpineCallout((prev) => {
          if (normalized) return normalized
          return prev && prev.winId === win.id ? null : prev
        })
      } else {
        setSpineHoverState(normalized)
      }
    }
    if (useEffectSafe && subscribePagingAnchor) {
      useEffectSafe(
        () =>
          subscribePagingAnchor((wid) => {
            if (wid === win.id) bumpPagingAnchorTick((v) => v + 1)
          }),
        [subscribePagingAnchor, win.id],
      )
    }
    const pagingAnchor = getPagingAnchor ? getPagingAnchor(win.id) : null
    const sessionPagingAnchor =
      pagingAnchor && (!pagingAnchor.sessionId || pagingAnchor.sessionId === sessionId) ? pagingAnchor : null
    const pagingAnchorKey =
      (sessionPagingAnchor && sessionPagingAnchor.key) ||
      (!pagingAnchor && getPagingAnchorKey ? getPagingAnchorKey(win.id) : '')
    const bottomPinnedForWindow = Boolean(
      !(hasSavedUnpinnedScroll && !initialBottomRef.current.restoredSaved) &&
      (!initialBottomRef.current.settled || (isFlowPinned && isFlowPinned(win.id))),
    )
    const activeRestoreGuard =
      anchorGuardRef.current &&
      anchorGuardRef.current.sessionId === sessionId &&
      anchorGuardRef.current.key &&
      !anchorGuardRef.current.allowTailCushion &&
      Date.now() <= anchorGuardRef.current.expiresAt
        ? anchorGuardRef.current
        : null
    const savedAnchorKey =
      hasSavedUnpinnedScroll && !initialBottomRef.current.restoredSaved && savedScrollAtRender.anchorKey
        ? String(savedScrollAtRender.anchorKey)
        : ''
    const pendingPrePaintAnchor = collapseAnchorRef.current || expandAnchorRef.current
    const activePinRowKey =
      (pendingPrePaintAnchor ? pendingPrePaintAnchor.targetRowKey : '') ||
      smoothPinKey ||
      (pendingJumpActive ? pendingJumpRef.current.rowKey : '') ||
      savedAnchorKey ||
      (activeRestoreGuard ? activeRestoreGuard.key : '') ||
      (bottomPinnedForWindow ? '' : pagingAnchorKey)
    const visibleDerivedRows = useMemoSafe(
      () =>
        inheritedPartition.hasInherited && !inheritedExpanded
          ? derivedRows.filter((row) => !row || !inheritedPartition.inheritedKeys.has(row.key))
          : derivedRows,
      [derivedRows, inheritedPartition, inheritedExpanded],
    )

    const sessionCollapseAll =
      collapsedPhasesState.sessionId === sessionId ? Boolean(collapsedPhasesState.allCollapsed) : false
    const sessionCollapseOverrides =
      collapsedPhasesState.sessionId === sessionId ? collapsedPhasesState.overrides : EMPTY_SET
    const sessionCollapseMode = useMemoSafe(
      () => ({ sessionId, allCollapsed: sessionCollapseAll, overrides: sessionCollapseOverrides }),
      [sessionId, sessionCollapseAll, sessionCollapseOverrides],
    )
    const loadedClosedPhases = useMemoSafe(
      () => (effectivePhaseChaptersEnabled ? sessionPhases.filter((p) => p && p.phaseId && p.loaded !== false) : []),
      [effectivePhaseChaptersEnabled, sessionPhases, phaseTick],
    )
    const effectiveCollapsedPhaseIds = useMemoSafe(() => {
      const out = new Set()
      if (!effectivePhaseChaptersEnabled) return out
      if (sessionCollapseMode.allCollapsed) {
        for (const ph of sessionPhases) {
          if (ph && ph.phaseId && !sessionCollapseMode.overrides.has(ph.phaseId)) out.add(ph.phaseId)
        }
      } else {
        for (const pid of sessionCollapseMode.overrides) out.add(pid)
      }
      return out
    }, [effectivePhaseChaptersEnabled, sessionPhases, phaseTick, sessionCollapseMode])
    effectiveCollapsedPhaseIdsRef.current = effectiveCollapsedPhaseIds
    const allLoadedPhasesCollapsed =
      loadedClosedPhases.length > 0 && loadedClosedPhases.every((ph) => effectiveCollapsedPhaseIds.has(ph.phaseId))
    const effectiveInlineConfirm =
      effectivePhaseChaptersEnabled && inlineConfirmState.sessionId === sessionId ? inlineConfirmState.confirm : null
    const phaseCutTurnSet = useMemoSafe(() => {
      const set = new Set()
      if (!effectivePhaseChaptersEnabled) return set
      for (const ph of sessionPhases) {
        if (ph && ph.loaded !== false && Number(ph.endTurn) > 0) set.add(Number(ph.endTurn))
      }
      return set
    }, [effectivePhaseChaptersEnabled, sessionPhases, phaseTick])
    const canonicalTurnBySeq = useMemoSafe(() => {
      const map = new Map()
      for (const t of timelineTurns) {
        const tn = Number(t && t.turn) || 0
        if (tn <= 0) continue
        if (Number(t.seq) > 0) map.set(Number(t.seq), tn)
        if (Number(t.endSeq) > 0) map.set(Number(t.endSeq), tn)
      }
      return map
    }, [timelineTurns])
    const resolveCanonicalTurn = (payload) => {
      if (!payload) return 0
      const seq = Number(payload.seq) || 0
      if (seq > 0) {
        const direct = canonicalTurnBySeq.get(seq)
        if (direct) return direct
        for (const t of timelineTurns) {
          const ts = Number(t && (t.startSeq || t.seq)) || 0
          const te = Number(t && (t.endSeq || t.seq)) || 0
          if (ts > 0 && te >= ts && seq >= ts && seq <= te) return Number(t.turn) || 0
        }
      }
      return Number(payload.turn) || 0
    }
    const isRowPhaseCut = (rowTurn, rowSeq) => {
      if (!effectivePhaseChaptersEnabled || phaseCutTurnSet.size === 0) return false
      const seq = Number(rowSeq) || 0
      const ct = seq > 0 ? canonicalTurnBySeq.get(seq) || 0 : 0
      const target = ct > 0 ? ct : Number(rowTurn) || 0
      return target > 0 && phaseCutTurnSet.has(target)
    }
    const loadedMinTurn =
      timelineTurns.length > 0
        ? timelineTurns.reduce((m, t) => Math.min(m, Number(t.turn) || m), Number(timelineTurns[0].turn) || 1)
        : 1
    const loadedMaxTurn =
      timelineTurns.length > 0 ? timelineTurns.reduce((m, t) => Math.max(m, Number(t.turn) || 0), 0) : 0
    const loadedMinSeq =
      timelineTurns.length > 0
        ? timelineTurns.reduce((m, t) => {
            const s = Number(t.seq) || 0
            return s > 0 ? Math.min(m, s) : m
          }, Infinity)
        : 0
    const convEarliestSeq = Number(conv && conv.earliestSeq) || 0
    const rowMinSeq = rows.reduce((m, r) => {
      const s = Number(r && r.seq) || 0
      return s > 0 && s < m ? s : m
    }, Infinity)
    const effectiveEarliestSeq = Math.min(convEarliestSeq > 0 ? convEarliestSeq : Infinity, rowMinSeq)
    const hasLoadedRows = rows.length > 0 && Number.isFinite(effectiveEarliestSeq)
    const hasUnloadedPhases = Boolean(
      effectivePhaseChaptersEnabled && sessionPhases.some((p) => p && p.loaded === false),
    )
    const hasEarlierHistory = Boolean(
      conv &&
      !conv.historyExhausted &&
      (conv.hasMore || (hasLoadedRows && effectiveEarliestSeq > 1 && (hasUnloadedPhases || loadedMinTurn > 1))),
    )
    convHasMoreRef.current = hasEarlierHistory
    hasEarlierHistoryRef.current = hasEarlierHistory
    convEarliestSeqRef.current = Number.isFinite(effectiveEarliestSeq) ? effectiveEarliestSeq : Infinity
    const preserveUnloadedBeforeSeq =
      hasEarlierHistory && Number.isFinite(loadedMinSeq) && loadedMinSeq > 0 ? loadedMinSeq : 0
    const loadedMinSeqRef = React.useRef(Infinity)
    loadedMinSeqRef.current = Number.isFinite(loadedMinSeq) && loadedMinSeq > 0 ? loadedMinSeq : Infinity

    const chapterTurnMetaMap = useMemoSafe(() => {
      const byHostTurn = new Map()
      for (const [k, v] of changedMetaRef.current.map.entries()) {
        byHostTurn.set(k, Object.assign({}, v))
      }
      for (const tail of turnTails.tails || []) {
        if (!tail || tail.isFinalTurnTail === false) continue
        const tn = Number(tail.turn) || 0
        if (tn <= 0) continue
        const prev = byHostTurn.get(tn) || {}
        const fallbackFiles =
          tail.fallbackChanges && Array.isArray(tail.fallbackChanges.files) ? tail.fallbackChanges.files : []
        const tailCommits = Array.isArray(tail.commits) ? tail.commits : []
        byHostTurn.set(
          tn,
          Object.assign({}, prev, {
            fileDetails:
              Array.isArray(prev.fileDetails) && prev.fileDetails.length > 0 ? prev.fileDetails : fallbackFiles,
            files:
              Array.isArray(prev.files) && prev.files.length > 0
                ? prev.files
                : fallbackFiles
                    .map((f) => (typeof f === 'string' ? f : String((f && (f.path || f.display)) || '')))
                    .filter(Boolean),
            commits: tailCommits.length > 0 ? tailCommits : prev.commits || [],
          }),
        )
      }
      if (!Array.isArray(timelineTurns) || timelineTurns.length === 0) return byHostTurn
      // Key strictly by canonical turn ordinal and attribute each Host turn's metadata at most once
      // (to the last canonical segment of that Host turn) so split turns never collide or double-count.
      const lastCanonicalByHost = new Map()
      for (const t of timelineTurns) {
        const ct = Number(t && t.turn) || 0
        const ht = Number(t && t.hostTurn) || 0
        if (ct > 0 && ht > 0) lastCanonicalByHost.set(ht, ct)
      }
      const canonical = new Map()
      for (const [ht, ct] of lastCanonicalByHost.entries()) {
        if (byHostTurn.has(ht)) canonical.set(ct, byHostTurn.get(ht))
      }
      return canonical
    }, [turnTails, changedMetaTick, timelineTurns])

    const buildPhaseTurnInputs = () =>
      timelineTurns.map((t) => ({
        turn: t.turn,
        hostTurn: t.hostTurn || t.turn,
        startSeq: t.startSeq || t.seq,
        seq: t.seq,
        endSeq: t.endSeq || t.seq,
        userText: t.userText || t.userExcerpt || '',
        fullText: t.fullText || '',
        title22: t.title22 || '',
        summary200: t.summary200 || '',
        answerHash: t.answerHash || '',
        ts: Number(t.time) || 0,
        createdFiles: Array.isArray(t.createdFiles) ? t.createdFiles : [],
        modifiedFiles: Array.isArray(t.modifiedFiles) ? t.modifiedFiles : [],
        gitCommits: Array.isArray(t.commits) ? t.commits : [],
      }))

    const bookmarkDrawerEnabled = Boolean(
      timelineBookmarkDrawerPref && !hideWindowChrome && !pureFloatMode && sessionId,
    )
    const fullscreenTimeline = Boolean(timelineMode && !bookmarkDrawerEnabled)
    const fallbackWorkspaceWidth =
      Number(props.panelWidth) > 0
        ? Number(props.panelWidth)
        : Number(win && win.aiWidth) > 0
          ? Number(win.aiWidth)
          : win && win.previewOn && win.baseW
            ? Math.max(240, Math.round(win.baseW * 0.38))
            : 420
    const effectiveWorkspaceWidth = workspaceWidth > 0 ? workspaceWidth : fallbackWorkspaceWidth
    const drawerPresence = usePresence(React, bookmarkDrawerEnabled && timelineMode, 215)
    const settingsPres = usePresence(React, settingsOpen, 135)
    if (bookmarkDrawerEnabled && timelineMode && sessionId) {
      drawerWarmSessionRef.current = sessionId
    }
    const drawerHasContent = Boolean(sessionPhases.length > 0 || timelineTurns.length > 0)
    const drawerLayout = resolveBookmarkDrawerLayout({
      workspaceWidth: effectiveWorkspaceWidth,
      drawerOpen: bookmarkDrawerEnabled && timelineMode,
      drawerClosing: drawerPresence.closing,
      drawerWidth,
      editMode: drawerEditMode,
      hasContent: drawerHasContent,
    })
    drawerModeRef.current = drawerLayout.mode
    const drawerTimelineMounted = Boolean(
      drawerPresence.mounted ||
      (typeof window !== 'undefined' &&
        bookmarkDrawerEnabled &&
        sessionId &&
        drawerWarmSessionRef.current === sessionId),
    )
    flowHorizPadRef.current = (bookmarkDrawerEnabled ? drawerLayout.flowBaseLeftPx : 10) + 10
    const modeFlippedWhileClosed = Boolean(
      prevDrawerLayoutModeRef.current &&
      prevDrawerLayoutModeRef.current !== drawerLayout.mode &&
      !timelineMode &&
      !drawerPresence.mounted,
    )
    prevDrawerLayoutModeRef.current = drawerLayout.mode
    const keepTimelineOnJump = Boolean(bookmarkDrawerEnabled && !(drawerLayout.mode === 'overlay' && autoCloseOnJump))
    sessionPhasesRef.current = sessionPhases
    timelineTurnsRef.current = timelineTurns
    if (useLayoutEffectSafe) {
      useLayoutEffectSafe(() => {
        if (bookmarkDrawerEnabled && !drawerLayout.visible && drawerElRef.current) {
          notifyOverlayScrollbarHide(drawerElRef.current)
        }
      }, [bookmarkDrawerEnabled, drawerLayout.visible])
    }

    const phaseCtrl = bindPhaseUnitHandlers(rowHandlersRef.current, {
      win,
      sessionId,
      phaseClient,
      setTip,
      flowNodes,
      isFlowPinned,
      enabled: effectivePhaseChaptersEnabled,
      collapsedIds: effectiveCollapsedPhaseIds,
      allCollapsed: allLoadedPhasesCollapsed,
      closedPhases: loadedClosedPhases,
      phases: sessionPhases,
      turns: timelineTurns,
      minTurn: loadedMinTurn,
      maxTurn: loadedMaxTurn,
      hasEarlier: hasEarlierHistory,
      preserveBeforeSeq: preserveUnloadedBeforeSeq,
      inlineConfirm: effectiveInlineConfirm,
      organizeModal,
      timelineMode,
      keepTimelineOnJump,
      refs: [
        stickyStateRef,
        decoratedFlowRowsRef,
        heightsRef,
        waterfallFlipRef,
        activeSessionRef,
        loadedMinSeqRef,
        convEarliestSeqRef,
        timelineTurnsRef,
        effectiveCollapsedPhaseIdsRef,
      ],
      actions: [
        applyTailCushionPx,
        prepareCollapseAnchor,
        (...args) => (scrollToRowKeyRef.current ? scrollToRowKeyRef.current(...args) : undefined),
        resolveCanonicalTurn,
        buildPhaseTurnInputs,
        effectiveLoadEarlier,
        requestEarlier,
        prepareExpandAnchor,
      ],
      setters: [
        setCollapsedPhasesState,
        setMeasureEpoch,
        setInlineConfirmState,
        setSettingsOpen,
        setOrganizeModal,
        setPhaseOverlay,
        setTimelineMode,
      ],
    })

    const decorateFlowRows = (collapsedPhaseIds) =>
      decorateRowsWithPhaseChapters({
        rows: visibleDerivedRows,
        phases: sessionPhases,
        turns: timelineTurns,
        collapsedPhaseIds,
        inlineConfirm: effectiveInlineConfirm,
        phaseChaptersEnabled: effectivePhaseChaptersEnabled,
        changedMetaByTurn: chapterTurnMetaMap,
      })

    const decoratedFlowRows = useMemoSafe(() => {
      const raw = decorateFlowRows(effectiveCollapsedPhaseIds)
      if (decoratedRowMemoRef.current.sessionId !== sessionId) {
        decoratedRowMemoRef.current = { sessionId, rows: [] }
      }
      const reconciled = reconcileRows(decoratedRowMemoRef.current.rows, raw)
      decoratedRowMemoRef.current.rows = reconciled
      return reconciled
    }, [
      visibleDerivedRows,
      sessionId,
      sessionPhases,
      timelineTurns,
      effectiveCollapsedPhaseIds,
      effectiveInlineConfirm,
      effectivePhaseChaptersEnabled,
      chapterTurnMetaMap,
      phaseTick,
    ])
    decoratedFlowRowsRef.current = decoratedFlowRows
    const decoratedFlowRowByKey = useMemoSafe(() => {
      const map = new Map()
      for (let i = 0; i < decoratedFlowRows.length; i += 1) {
        const r = decoratedFlowRows[i]
        if (r && r.key) map.set(r.key, r)
      }
      return map
    }, [decoratedFlowRows])
    decoratedFlowRowByKeyRef.current = decoratedFlowRowByKey
    // Center the virtual window directly on the saved session-switch anchor,
    // the bottom (when pinned), or the prepended paging anchor BEFORE paint so
    // session switching and background `loadEarlier` never mount the wrong range
    // or briefly swap to Turn 1.
    let windowScrollTop = effectiveRowScrollTop
    let awaitingSavedAnchor = false
    if (hasSavedUnpinnedScroll && !initialBottomRef.current.restoredSaved) {
      const anchorKey = savedScrollAtRender.anchorKey ? String(savedScrollAtRender.anchorKey) : ''
      const anchorOffset = Number.isFinite(Number(savedScrollAtRender.anchorOffset))
        ? Number(savedScrollAtRender.anchorOffset)
        : 0
      const fallbackTop = Math.max(0, Number(savedScrollAtRender.top) || 0)
      const anchorPos = anchorKey
        ? rowOffsetByKey({
            rows: decoratedFlowRows,
            rowKey: anchorKey,
            heights: heightsRef.current.map,
            isRowHidden: isRowHiddenCombined,
            estimateHeight: estimateRowHeightForCompact,
          })
        : null
      if (anchorPos) {
        const targetTop = Math.max(0, Math.round(anchorPos.top - anchorOffset))
        savedRestorePlanRef.current = {
          key: flowScrollKey,
          anchorKey,
          anchorOffset,
          anchorInRows: true,
          targetTop,
        }
        if (pendingJumpVirtualTop === null) windowScrollTop = targetTop
      } else {
        savedRestorePlanRef.current = {
          key: flowScrollKey,
          anchorKey,
          anchorOffset,
          anchorInRows: false,
          targetTop: fallbackTop,
        }
        awaitingSavedAnchor = Boolean(anchorKey && hasEarlierHistory)
        if (pendingJumpVirtualTop === null) windowScrollTop = fallbackTop
      }
    } else if (savedRestorePlanRef.current.key === flowScrollKey) {
      savedRestorePlanRef.current = {
        key: '',
        anchorKey: '',
        anchorOffset: 0,
        anchorInRows: false,
        targetTop: 0,
      }
    }
    if (pendingPrePaintAnchor && pendingPrePaintAnchor.targetRowKey) {
      const anchorPos = rowOffsetByKey({
        rows: decoratedFlowRows,
        rowKey: pendingPrePaintAnchor.targetRowKey,
        heights: heightsRef.current.map,
        isRowHidden: isRowHiddenCombined,
        estimateHeight: estimateRowHeightForCompact,
      })
      if (anchorPos) {
        const estRelTop =
          typeof pendingPrePaintAnchor.hdrRelTop === 'number' && Number.isFinite(pendingPrePaintAnchor.hdrRelTop)
            ? pendingPrePaintAnchor.hdrRelTop
            : typeof pendingPrePaintAnchor.origTop === 'number' && Number.isFinite(pendingPrePaintAnchor.origTop)
              ? Math.max(12, Math.min(viewport * 0.35, pendingPrePaintAnchor.origTop))
              : Number(pendingPrePaintAnchor.stickySafeTop) || 12
        windowScrollTop = Math.max(0, Math.round(anchorPos.top - estRelTop))
      }
    } else if (pendingJumpActive && pendingJumpRef.current.stage === 'await-row' && pendingJumpRef.current.rowKey) {
      // As soon as an awaited row arrives from earlier history paging, center Render 1
      // directly on it instead of letting `pinRowKey` bridge from the old bottom scrollTop.
      const awaitedPos = rowOffsetByKey({
        rows: decoratedFlowRows,
        rowKey: pendingJumpRef.current.rowKey,
        heights: heightsRef.current.map,
        isRowHidden: isRowHiddenCombined,
        estimateHeight: estimateRowHeightForCompact,
      })
      if (awaitedPos) {
        windowScrollTop = Math.max(0, Math.round(awaitedPos.top - 12))
      }
    } else if (pendingJumpVirtualTop === null && !(hasSavedUnpinnedScroll && !initialBottomRef.current.restoredSaved)) {
      if (bottomPinnedForWindow) {
        windowScrollTop = Number.MAX_SAFE_INTEGER
      } else if (sessionPagingAnchor && sessionPagingAnchor.key && !sessionPagingAnchor.applied) {
        const anchorPos = rowOffsetByKey({
          rows: decoratedFlowRows,
          rowKey: sessionPagingAnchor.key,
          heights: heightsRef.current.map,
          isRowHidden: isRowHiddenCombined,
          estimateHeight: estimateRowHeightForCompact,
        })
        if (anchorPos) {
          const desiredOffset = Number.isFinite(sessionPagingAnchor.offset) ? sessionPagingAnchor.offset : 0
          windowScrollTop = Math.max(0, Math.round(anchorPos.top - desiredOffset))
        }
      } else if (activeRestoreGuard && activeRestoreGuard.key) {
        const anchorPos = rowOffsetByKey({
          rows: decoratedFlowRows,
          rowKey: activeRestoreGuard.key,
          heights: heightsRef.current.map,
          isRowHidden: isRowHiddenCombined,
          estimateHeight: estimateRowHeightForCompact,
        })
        if (anchorPos) {
          const desiredOffset = Number.isFinite(activeRestoreGuard.offset) ? activeRestoreGuard.offset : 0
          const expectedTop = Math.max(0, Math.round(anchorPos.top - desiredOffset))
          if (Math.abs(expectedTop - windowScrollTop) > viewport * 0.5) {
            windowScrollTop = expectedTop
          }
        }
      } else if (pagingAnchorKey) {
        const anchorPos = rowOffsetByKey({
          rows: decoratedFlowRows,
          rowKey: pagingAnchorKey,
          heights: heightsRef.current.map,
          isRowHidden: isRowHiddenCombined,
          estimateHeight: estimateRowHeightForCompact,
        })
        if (anchorPos && Math.abs(anchorPos.top - windowScrollTop) > viewport * 2) {
          windowScrollTop = Math.max(0, Math.round(anchorPos.top))
        }
      }
    }
    const rowWindow = computeRowWindow({
      rows: decoratedFlowRows,
      scrollTop: windowScrollTop,
      viewportHeight: viewport,
      heights: heightsRef.current.map,
      isRowHidden: isRowHiddenCombined,
      estimateHeight: estimateRowHeightForCompact,
      overscan: FLOW_VIRTUAL_OVERSCAN,
      pinRowKey: activePinRowKey,
      forceFull: pagingFull,
    })
    mountedRangeRef.current = rowWindow.mounted
    const mountedRows = decoratedFlowRows.slice(rowWindow.mounted.start, rowWindow.mounted.end)
    compactDiagMetaRef.current = {
      sessionId,
      rowCount: decoratedFlowRows.length,
      mountedStart: rowWindow.mounted.start,
      mountedEnd: rowWindow.mounted.end,
      spacerTop: rowWindow.spacer.top,
      spacerBottom: rowWindow.spacer.bottom,
      tailCushionPx: tailCushionPxRef.current,
      activePinRowKey,
      smoothPinKey,
      pendingJumpKey: pendingJumpRef.current ? pendingJumpRef.current.rowKey || '' : '',
      pendingJumpStage: pendingJumpRef.current ? pendingJumpRef.current.stage || '' : '',
    }

    // Hydrate cached SQLite summaries & phase chapters on demand for the current session.
    const allHydrateItems = timelineTurns
      .map((t) => ({ seq: t.seq, answerHash: t.answerHash }))
      .concat(longUserHydrateItems.map((u) => ({ seq: u.seq, answerHash: u.answerHash })))
    const phaseAnchorItems = buildLoadedTurnAnchors(timelineTurns)
    const hydrateSig = sessionId
      ? sessionId + '|' + allHydrateItems.map((t) => t.seq + ':' + t.answerHash.slice(0, 8)).join(',')
      : ''
    const phaseHydrateSig = sessionId
      ? sessionId + '|' + phaseAnchorItems.map((t) => t.seq + ':' + t.answerHash.slice(0, 8)).join(',')
      : ''
    const isAutoSyncUnit = typeof props.isPrimaryUnit === 'boolean' ? props.isPrimaryUnit : props.isActiveUnit !== false
    const canAutoSyncHistory = Boolean(
      !pureFloatMode && hasEarlierHistory && hasLoadedRows && !ai.loading && (isAutoSyncUnit || timelineMode),
    )
    nearTopLoadRef.current =
      canAutoSyncHistory && effectiveLoadEarlier && initialBottomRef.current.settled
        ? () => {
            if (!isFlowPinned || !isFlowPinned(win.id)) {
              Promise.resolve(effectiveLoadEarlier(win.id, { background: true })).catch(() => {})
            }
          }
        : null
    if (useEffectSafe) {
      useEffectSafe(() => {
        if (!sessionId || !turnSummaryClient || allHydrateItems.length === 0) return
        turnSummaryClient.hydrate(sessionId, allHydrateItems).catch(() => {})
      }, [hydrateSig])

      useEffectSafe(() => {
        if (pureFloatMode || !sessionId || !phaseClient) return
        phaseClient.hydrate(sessionId, phaseAnchorItems).catch(() => {})
      }, [phaseHydrateSig, pureFloatMode])

      // Two-stage full-history preload: first paint renders latest messages immediately,
      // then background auto-sync pulls remaining history pages into JS memory (2000/page)
      // while the virtualizer keeps DOM bounded around the viewport.
      useEffectSafe(
        () =>
          startTimelineHistoryAutoSync(
            win.id,
            sessionId,
            canAutoSyncHistory,
            effectiveLoadEarlier,
            canAutoSyncHistory,
            [loadedMinSeqRef, convEarliestSeqRef, convHasMoreRef],
            setTimelineSyncState,
            { deferMs: timelineMode || awaitingSavedAnchor ? 0 : 120, pageYieldMs: 16 },
          ),
        [timelineMode, awaitingSavedAnchor, sessionId, canAutoSyncHistory, timelineSyncState.retryToken],
      )

      // Close phase context menu / rationale popover owned by this window on session switch,
      // and reset transient bookmark drawer states for the new session.
      useEffectSafe(() => {
        setPhaseOverlay((prev) => (prev && prev.winId === win.id ? null : prev))
        setDrawerEditMode(false)
        setSpineHydratingId('')
        updateSpineCallout(null)
        const emptyAnchor = { activePhaseId: '', activeTurn: 0 }
        readingAnchorRef.current = emptyAnchor
        setReadingAnchor(emptyAnchor)
      }, [sessionId])

      useEffectSafe(() => {
        if (!timelineMode && drawerEditMode) setDrawerEditMode(false)
        if (timelineMode || !drawerLayout.spineVisible) updateSpineCallout(null)
      }, [timelineMode, drawerEditMode, drawerLayout.spineVisible])

      // Measure outer `.fm-ai-workspace` width (never `.fm-ai-flow`) to prevent docked<->overlay oscillation.
      useEffectSafe(() => {
        if (!bookmarkDrawerEnabled) {
          setWorkspaceWidth(0)
          return undefined
        }
        const el = workspaceRef.current
        if (!el || typeof window === 'undefined') return undefined
        const syncWidth = () => {
          const w = Math.round(Number(el.clientWidth) || 0)
          if (w > 0) setWorkspaceWidth((prev) => (prev === w ? prev : w))
        }
        syncWidth()
        if (typeof ResizeObserver !== 'function') return undefined
        const ro = new ResizeObserver(syncWidth)
        ro.observe(el)
        return () => ro.disconnect()
      }, [bookmarkDrawerEnabled, sessionId])

      // Clean up drawer splitter drag, active drawer animations, pending measure rAF, and hoisted spine callout on unmount.
      useEffectSafe(
        () => () => {
          if (typeof splitterCleanupRef.current === 'function') splitterCleanupRef.current()
          if (drawerAnimTimerRef.current) {
            clearTimeout(drawerAnimTimerRef.current)
            drawerAnimTimerRef.current = null
          }
          drawerAnimatingRef.current = false
          cancelActiveDrawerAnims()
          if (
            measureBurstRef.current.rafId &&
            typeof window !== 'undefined' &&
            typeof window.cancelAnimationFrame === 'function'
          ) {
            window.cancelAnimationFrame(measureBurstRef.current.rafId)
            measureBurstRef.current.rafId = 0
          }
          updateSpineCallout(null)
        },
        [],
      )

      // Turning off phase chapters clears any inline cut draft.
      useEffectSafe(() => {
        if (!effectivePhaseChaptersEnabled && sessionId) {
          setInlineConfirmState((prev) => (prev && prev.confirm ? { sessionId, confirm: null } : prev))
        }
      }, [effectivePhaseChaptersEnabled, sessionId])

      const syncReadingAnchor = () => {
        if (!bookmarkDrawerEnabled || smoothGlidingRef.current) return
        const flow = flowNodes.get(win.id)
        if (!flow || typeof flow.querySelectorAll !== 'function' || typeof flow.getBoundingClientRect !== 'function') {
          return
        }
        const slotEl = stickySlotRef.current
        const stickyH =
          slotEl &&
          slotEl.style &&
          slotEl.style.display !== 'none' &&
          typeof slotEl.getBoundingClientRect === 'function'
            ? Math.max(0, Math.round(Number(slotEl.offsetHeight) || slotEl.getBoundingClientRect().height || 0))
            : 0
        const scanRelTop = stickyH + 8
        const scrollH = Number(flow.scrollHeight) || 0
        const clientH = Number(flow.clientHeight) || 0
        const hasScrollMetrics = scrollH > 0 && clientH > 0
        const maxScrollTop = Math.max(0, scrollH - clientH)
        const nearBottom =
          hasScrollMetrics && (maxScrollTop <= 24 || (Number(flow.scrollTop) || 0) >= maxScrollTop - 24)
        const atBottom = hasScrollMetrics ? nearBottom : Boolean(isFlowPinned && isFlowPinned(win.id))
        const rowByKey = decoratedFlowRowByKeyRef.current
        const visibleRows = []
        const items = flow.querySelectorAll('.fm-ai-vitem[data-row-key]')
        for (let i = 0; i < items.length; i += 1) {
          const el = items[i]
          if (!el || el.hidden) continue
          const botRel = layoutRelBottom(el, flow)
          const h =
            Number(el.offsetHeight) ||
            (typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect().height : 0)
          if (botRel === null || h <= 0 || botRel <= scanRelTop) continue
          const rk = el.getAttribute('data-row-key') || ''
          const rowObj = rowByKey.get(rk) || null
          const ownerPhaseId =
            (rowObj && rowObj.phase && rowObj.phase.phaseId) ||
            (rowObj && rowObj.phaseFrame && rowObj.phaseFrame.phaseId) ||
            ''
          const seq =
            Number(rowObj && rowObj.seq) ||
            (rowObj && rowObj.kind === 'turn-tail' ? Number(rowObj.forkSeq) : 0) ||
            (Array.isArray(rowObj && rowObj.rows)
              ? Number((rowObj.rows.find((c) => c && Number(c.seq) > 0) || {}).seq) || 0
              : 0)
          const turn = resolveCanonicalTurn(rowObj) || Number(rowObj && rowObj.phase && rowObj.phase.startTurn) || 0
          visibleRows.push({ rowKey: rk, ownerPhaseId: String(ownerPhaseId || ''), seq, turn })
          if (ownerPhaseId || seq > 0 || turn > 0) break
        }
        const next = resolveReadingAnchor({
          stickyPhaseId: stickyStateRef.current ? stickyStateRef.current.phaseId : '',
          visibleRows,
          phases: sessionPhasesRef.current,
          turns: timelineTurnsRef.current,
          atBottom,
        })
        const cur = readingAnchorRef.current
        if (cur && cur.activePhaseId === next.activePhaseId && cur.activeTurn === next.activeTurn) return
        readingAnchorRef.current = next
        setReadingAnchor((prev) =>
          prev.activePhaseId === next.activePhaseId && prev.activeTurn === next.activeTurn ? prev : next,
        )
      }

      syncReadingAnchorRef.current = bookmarkDrawerEnabled ? syncReadingAnchor : null

      // Seamless rounded-top sticky chapter bar + dynamic clip-path zero-bleed in Waterfall,
      // piggybacking Scrollspy anchor sync on the exact same rAF pass when bookmark drawer is active.
      // Structural binding only tears down when chapter rows/layout change — scroll & mounted-window
      // shifts reuse the live ResizeObserver + scroll listener without per-frame observer churn.
      const stickyEffectSafe = useLayoutEffectSafe || useEffectSafe
      stickyEffectSafe(
        () =>
          bindWaterfallStickyHeader(
            flowNodes.get(win.id),
            effectivePhaseChaptersEnabled,
            fullscreenTimeline,
            decoratedFlowRows,
            mountedRangeRef,
            [stickySlotRef, stickyStateRef, stickyMountedRef, syncStickyRef],
            setStickyPhase,
            {
              baseLeftPx: bookmarkDrawerEnabled ? drawerLayout.flowBaseLeftPx : 10,
              onSync: bookmarkDrawerEnabled
                ? () => {
                    if (typeof syncReadingAnchorRef.current === 'function') syncReadingAnchorRef.current()
                  }
                : null,
            },
          ),
        [
          effectivePhaseChaptersEnabled,
          fullscreenTimeline,
          bookmarkDrawerEnabled,
          drawerLayout.flowBaseLeftPx,
          sessionId,
          decoratedFlowRows,
        ],
      )
      stickyEffectSafe(() => {
        if (pendingJumpRef.current && pendingJumpRef.current.rowKey) return
        if (typeof syncStickyRef.current === 'function') syncStickyRef.current()
      }, [
        rowWindow.mounted.start,
        rowWindow.mounted.end,
        stickyPhase && stickyPhase.phase && stickyPhase.phase.phaseId,
        Boolean(stickyPhase && stickyPhase.isAlt),
      ])

      // Release closing `fill: 'forwards'` WAAPI override once presence timer hides the closed drawer.
      useEffectSafe(() => {
        if (!drawerLayout.visible && !drawerPresence.closing) {
          cancelActiveDrawerAnims()
        }
      }, [drawerLayout.visible, drawerPresence.closing])

      // Quietly prewarm the lazy `ui-overlays` chunk + CSS after idle so even the very first
      // `[` keyboard open has zero chunk/CSS fetch stall before expanding.
      useEffectSafe(() => {
        if (
          !prewarmOverlayChunk ||
          !bookmarkDrawerEnabled ||
          !drawerHasContent ||
          typeof window === 'undefined' ||
          typeof setTimeout !== 'function'
        ) {
          return undefined
        }
        const timer = setTimeout(() => {
          prewarmOverlayChunk()
        }, 900)
        return () => clearTimeout(timer)
      }, [bookmarkDrawerEnabled, drawerHasContent, sessionId])

      // Docked drawer open/close GPU FLIP & reading-anchor sync. Runs right after `stickyEffectSafe`
      // so `stickySlotRef` already carries the final `flowBaseLeftPx` before we animate.
      if (useLayoutEffectSafe) {
        useLayoutEffectSafe(() => {
          const prev = dockMotionRef.current
          const baseline = prev.baseline
          prev.baseline = null
          const wasDocked = prev.mode === 'docked'
          const wasVisible = prev.visible
          prev.mode = drawerLayout.mode
          prev.visible = drawerLayout.visible
          if (
            !bookmarkDrawerEnabled ||
            drawerLayout.mode !== 'docked' ||
            !wasDocked ||
            wasVisible === drawerLayout.visible
          ) {
            return
          }
          cancelActiveDrawerAnims()
          const flow = flowNodes.get(win.id)
          const reduced = isReducedMotionActive()
          // 1. Restore reading-line anchor synchronously before paint if width changed (medium pane).
          if (
            flow &&
            baseline &&
            baseline.anchor &&
            baseline.anchor.anchorKey &&
            typeof flow.querySelectorAll === 'function'
          ) {
            const fr = typeof flow.getBoundingClientRect === 'function' ? flow.getBoundingClientRect() : null
            if (fr) {
              for (const item of flow.querySelectorAll('.fm-ai-vitem[data-row-key]')) {
                if (item && !item.hidden && item.getAttribute('data-row-key') === baseline.anchor.anchorKey) {
                  const r = item.getBoundingClientRect()
                  if (r && r.height > 0) {
                    const delta = r.top - fr.top - baseline.anchor.anchorOffset
                    if (Math.abs(delta) > 0.5) flow.scrollTop += delta
                  }
                  break
                }
              }
            }
          }
          // 2. Sync sticky bar immediately to new horizontal rail (with updated `baseLeftPx`).
          if (typeof syncStickyRef.current === 'function') syncStickyRef.current()
          if (reduced) return
          // Pause ResizeObserver -> setScrollInfo/heightsRef churn for the 200ms GPU slide,
          // then flush once cleanly so Frame 0 never stalls behind a synchronous Render-2 reflow.
          drawerAnimatingRef.current = true
          if (drawerAnimTimerRef.current) clearTimeout(drawerAnimTimerRef.current)
          if (typeof setTimeout === 'function') {
            drawerAnimTimerRef.current = setTimeout(() => {
              drawerAnimTimerRef.current = null
              drawerAnimatingRef.current = false
              if (typeof flowUpdateRef.current === 'function') flowUpdateRef.current()
              if (typeof syncStickyRef.current === 'function') syncStickyRef.current()
            }, 215)
          } else {
            drawerAnimatingRef.current = false
          }
          const timing = { duration: 200, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' }
          const drawerEl = drawerElRef.current
          const flowShellEl = flowShellRef.current
          const trackAnim = (anim) => {
            if (anim) activeDrawerAnimsRef.current.push(anim)
          }
          // 3. Measure whether the centered 800px reading column kept constant width (wide pane)
          //    or resized (medium pane 660..1096px).
          let constantColumn = false
          let columnDx = 0
          const visibleItems = []
          if (
            flow &&
            baseline &&
            baseline.itemLeft !== null &&
            baseline.itemWidth > 0 &&
            typeof flow.querySelectorAll === 'function'
          ) {
            const fr = typeof flow.getBoundingClientRect === 'function' ? flow.getBoundingClientRect() : null
            if (fr) {
              let afterLeft = null
              let afterWidth = 0
              for (const item of flow.querySelectorAll('.fm-ai-vitem[data-row-key]')) {
                if (!item || item.hidden || typeof item.getBoundingClientRect !== 'function') continue
                const r = item.getBoundingClientRect()
                if (r && r.height > 0 && r.bottom >= fr.top - 40 && r.top <= fr.bottom + 40) {
                  if (afterLeft === null) {
                    afterLeft = r.left
                    afterWidth = r.width
                  }
                  visibleItems.push(item)
                }
              }
              if (afterLeft !== null && Math.abs(afterWidth - baseline.itemWidth) <= 2) {
                constantColumn = true
                columnDx = Math.round(afterLeft - baseline.itemLeft)
              }
            }
          }
          if (drawerLayout.visible) {
            // Docked OPEN: pure GPU slide-in on the drawer + wide-pane reading-column FLIP.
            if (drawerEl && typeof drawerEl.animate === 'function') {
              trackAnim(
                drawerEl.animate(
                  [
                    { transform: 'translateX(-100%)', opacity: 0.85 },
                    { transform: 'translateX(0)', opacity: 1 },
                  ],
                  timing,
                ),
              )
            }
            if (constantColumn && Math.abs(columnDx) >= 2 && Math.abs(columnDx) <= 260) {
              const kf = [{ transform: 'translateX(' + -columnDx + 'px)' }, { transform: 'translateX(0)' }]
              for (const item of visibleItems) {
                if (typeof item.animate === 'function') trackAnim(item.animate(kf, timing))
              }
              const barEl = stickySlotRef.current && stickySlotRef.current.firstElementChild
              if (barEl && typeof barEl.animate === 'function' && !barEl.style.transform) {
                trackAnim(barEl.animate(kf, timing))
              }
            }
          } else if (constantColumn) {
            // Wide-pane docked CLOSE: reading column glides left in lockstep with retreating drawer.
            if (drawerEl && typeof drawerEl.animate === 'function') {
              trackAnim(
                drawerEl.animate(
                  [
                    { transform: 'translateX(0)', opacity: 1 },
                    { transform: 'translateX(-104%)', opacity: 0 },
                  ],
                  Object.assign({ fill: 'forwards' }, timing),
                ),
              )
            }
            if (Math.abs(columnDx) >= 2 && Math.abs(columnDx) <= 260) {
              const kf = [{ transform: 'translateX(' + -columnDx + 'px)' }, { transform: 'translateX(0)' }]
              for (const item of visibleItems) {
                if (typeof item.animate === 'function') trackAnim(item.animate(kf, timing))
              }
              const barEl = stickySlotRef.current && stickySlotRef.current.firstElementChild
              if (barEl && typeof barEl.animate === 'function' && !barEl.style.transform) {
                trackAnim(barEl.animate(kf, timing))
              }
            }
          } else {
            // Medium-pane (660..1096px) docked CLOSE: keep drawer right edge and flow-shell left edge
            // glued 1:1 on the exact same WAAPI tick so the docked drawer NEVER visually turns into
            // a floating overlay covering the expanded messages.
            const afterShellRect =
              flowShellEl && typeof flowShellEl.getBoundingClientRect === 'function'
                ? flowShellEl.getBoundingClientRect()
                : null
            const rawShift =
              baseline && Number.isFinite(baseline.flowShellLeft) && afterShellRect
                ? Math.round(baseline.flowShellLeft - afterShellRect.left)
                : Math.round((baseline && baseline.drawerWidth) || drawerLayout.widthPx || 0)
            const shiftPx = rawShift > 0 ? rawShift : Math.round(drawerLayout.widthPx || 276)
            if (drawerEl && typeof drawerEl.animate === 'function') {
              trackAnim(
                drawerEl.animate(
                  [
                    { transform: 'translateX(0)', opacity: 1 },
                    { transform: 'translateX(' + -shiftPx + 'px)', opacity: 0.82 },
                  ],
                  Object.assign({ fill: 'forwards' }, timing),
                ),
              )
            }
            if (shiftPx >= 20 && flowShellEl && typeof flowShellEl.animate === 'function') {
              trackAnim(
                flowShellEl.animate(
                  [{ transform: 'translateX(' + shiftPx + 'px)' }, { transform: 'translateX(0)' }],
                  timing,
                ),
              )
            }
          }
        }, [drawerLayout.mode, drawerLayout.visible, bookmarkDrawerEnabled])
      }

      // Clear temporary tail cushion when new messages arrive or streaming resumes.
      useEffectSafe(() => {
        const grew = rows.length > prevTailRowLenRef.current
        prevTailRowLenRef.current = rows.length
        if ((grew || ai.busy) && tailCushionPxRef.current > 0) {
          applyTailCushionPx(0)
        }
      }, [sessionId, rows.length, ai.busy])

      // Auto background pre-compression when a new long reply (>400 chars) finishes streaming.
      // Wave 1.5 v2 removed automatic per-turn phase boundary detection (manual one-click only).
      useEffectSafe(() => {
        const prev = prevBusyRef.current
        const justFinished = Boolean(sessionId && prev.sessionId === sessionId && prev.busy && !ai.busy)
        prevBusyRef.current = { sessionId, busy: Boolean(ai.busy) }
        if (pureFloatMode || !justFinished || searchOpen || !latestResponseTail) return
        const text = normalizeTurnText(latestResponseTail.text)
        const seq = Number(latestResponseTail.seq) || 0
        if (seq <= 0) return
        if (autoPrecompressPref && turnSummaryClient && text.length > AUTO_COMPRESS_MIN_CHARS) {
          turnSummaryClient
            .requestOne({
              sessionId,
              seq,
              turn: latestResponseTail.turn || 0,
              text,
              force: false,
              workspaceId: win.workspaceId || '',
              singleAssistantBlock: latestResponseTail.singleAssistantBlock === true,
            })
            .catch(() => {})
        }
      }, [
        sessionId,
        Boolean(ai.busy),
        latestResponseTailKey,
        autoPrecompressPref,
        effectivePhaseChaptersEnabled,
        searchOpen,
      ])

      // Close settings popover on outside click / Escape.
      useEffectSafe(() => {
        if (!settingsOpen || typeof document === 'undefined') return undefined
        const onDown = (event) => {
          const el = settingsMenuRef.current
          if (el && event && event.target && el.contains(event.target)) return
          setSettingsOpen(false)
        }
        const onKey = (event) => {
          if (event && event.key === 'Escape') setSettingsOpen(false)
        }
        document.addEventListener('pointerdown', onDown, true)
        document.addEventListener('keydown', onKey)
        return () => {
          document.removeEventListener('pointerdown', onDown, true)
          document.removeEventListener('keydown', onKey)
        }
      }, [settingsOpen])

      turnJumpSnapRef.current = {
        timelineTurns,
        visibleDerivedRows,
        hasMore: !!convHasMoreRef.current,
        oldestSeq: convEarliestSeqRef.current < 1e15 ? convEarliestSeqRef.current : 0,
        seeding: !!(ai.loading || (!rows.length && !conv?.historyExhausted)),
      }
      useEffectSafe(() => {
        if (!registerTurnJumper || !win?.id) return
        const go = (m, expandToFull) =>
          m?.key && scrollToRowKeyRef.current?.(m.key, { turn: m.turn, seq: m.seq, smooth: true, expandToFull })
        return registerTurnJumper(win.id, (targetTurn, o) =>
          executePaginatedTurnJump({
            targetTurn,
            targetSeq: o?.targetSeq,
            waitMs: 50,
            getState: () => turnJumpSnapRef.current,
            loadEarlier: effectiveLoadEarlier && (() => effectiveLoadEarlier(win.id)),
            scrollToMatch: (m) => go(m, !!o?.expandToFull),
            onFallbackOldest: (m) => {
              go(m, false)
              setTip?.('已定位至最早轮次')
            },
          }),
        )
      }, [registerTurnJumper, win?.id, sessionId, effectiveLoadEarlier])

      // Clean up jump-highlight timer on unmount.
      useEffectSafe(
        () => () => {
          if (jumpTimerRef.current) clearTimeout(jumpTimerRef.current)
          setPhaseOverlay((prev) => (prev && prev.winId === win.id ? null : prev))
        },
        [],
      )
    }

    const triggerJumpHighlight = (rowKey) => {
      setJumpHighlightKey(rowKey)
      if (jumpTimerRef.current) clearTimeout(jumpTimerRef.current)
      if (typeof setTimeout === 'function') {
        const clearMs = String(rowKey || '').startsWith('phase-') ? 720 : 950
        jumpTimerRef.current = setTimeout(() => {
          jumpTimerRef.current = null
          setJumpHighlightKey('')
        }, clearMs)
      }
    }

    const scrollToRowKey = (rowKey, options = null) => {
      const targetKey = String(rowKey || '')
      if (!targetKey) return
      const align = options && options.align === 'start' ? 'start' : 'center'
      const smooth = Boolean(options && options.smooth === true)
      const shouldHighlight = !(options && options.highlight === false)
      const expandToFull = Boolean(options && options.expandToFull && Number(options.seq) > 0 && sessionId)
      let expandedMembers =
        options && Array.isArray(options.expandedMemberKeys) && options.expandedMemberKeys.length > 0
          ? new Set(options.expandedMemberKeys)
          : null
      if (expandToFull) {
        const targetSeq = Number(options.seq)
        if (turnSummaryClient && typeof turnSummaryClient.setTurnExpanded === 'function') {
          turnSummaryClient.setTurnExpanded(sessionId, targetSeq)
        } else {
          setCompactOverrides((prev) => {
            const nextExpanded = new Set(prev.sessionId === sessionId ? prev.expanded : [])
            const nextForced = new Set(prev.sessionId === sessionId ? prev.forced : [])
            nextExpanded.add(targetSeq)
            nextForced.delete(targetSeq)
            return { sessionId, expanded: nextExpanded, forced: nextForced }
          })
        }
        heightsRef.current.map.delete(targetKey)
        const matchingTail = (turnTails.tails || []).find((t) => t && Number(t.seq) === targetSeq)
        if (matchingTail && Array.isArray(matchingTail.memberKeys)) {
          expandedMembers = new Set(matchingTail.memberKeys)
          for (const mk of matchingTail.memberKeys) heightsRef.current.map.delete(mk)
        }
      }
      // Compute layout offsets against caller-supplied post-toggle collapsed set,
      // or auto-expand the owning collapsed chapter when jumping directly to a turn/header.
      let rowsForOffset = decoratedFlowRows
      const callerNextCollapsed = options && options.nextCollapsedIds instanceof Set ? options.nextCollapsedIds : null
      if (effectivePhaseChaptersEnabled && callerNextCollapsed) {
        rowsForOffset = decorateFlowRows(callerNextCollapsed)
      } else if (
        effectivePhaseChaptersEnabled &&
        effectiveCollapsedPhaseIds.size > 0 &&
        !targetKey.startsWith('phase-collapsed:')
      ) {
        const rawTarget = visibleDerivedRows.find((r) => r && r.key === targetKey)
        const ownerPhase = findCollapsedOwnerPhase(
          sessionPhases,
          effectiveCollapsedPhaseIds,
          targetKey,
          rawTarget,
          options,
        )
        if (ownerPhase) {
          const nextCollapsed = new Set(effectiveCollapsedPhaseIds)
          nextCollapsed.delete(ownerPhase.phaseId)
          setCollapsedPhasesState((prev) => expandPhaseInCollapseState(prev, sessionId, ownerPhase.phaseId))
          rowsForOffset = decorateFlowRows(nextCollapsed)
        }
      }
      const offset = rowOffsetByKey({
        rows: rowsForOffset,
        rowKey: targetKey,
        heights: heightsRef.current.map,
        isRowHidden: (row) => {
          if (expandedMembers && row && row.key && expandedMembers.has(row.key)) {
            return isTurnProcessHidden(row, foldedTurns)
          }
          return isRowHiddenCombined(row)
        },
        estimateHeight: (row) =>
          expandToFull && row && row.key === targetKey ? estimateRowHeight(row) : estimateRowHeightForCompact(row),
      })
      const targetTop = offset
        ? align === 'start'
          ? Math.max(0, Math.round(offset.top - 12))
          : Math.max(0, Math.round(offset.top - Math.max(0, (viewport - offset.height) / 2)))
        : 0
      const shouldCloseTimeline =
        options && typeof options.keepTimelineOpen === 'boolean' ? !options.keepTimelineOpen : !bookmarkDrawerEnabled
      if (shouldCloseTimeline) setTimelineMode(false)
      clearAnchorGuard()
      collapseAnchorRef.current = null
      expandAnchorRef.current = null
      if (setPagingAnchorKey) setPagingAnchorKey(win.id, '')
      cancelSmoothGlide(false)
      if (setFlowPinned) setFlowPinned(win.id, false, { holdMs: 1200 })
      initialBottomRef.current.settled = true
      initialBottomRef.current.restoredSaved = true
      hasSavedUnpinnedScrollRef.current = true
      if (!offset && options && options.awaitRow === true) {
        updatePendingJump({
          rowKey: targetKey,
          targetTop: 0,
          prejumpTop: null,
          glideMode: 'await',
          direction: 0,
          glidePx: 0,
          durationMs: 0,
          stage: 'await-row',
          align,
          smooth,
          highlight: shouldHighlight,
          awaitingRow: true,
          awaitUntil: Date.now() + 2000,
          token: pendingJumpRef.current.token + 1,
          attempts: 0,
        })
        setSmoothPinKey(targetKey)
        return
      }
      const flow = flowNodes.get(win.id)
      const currentTop = flow ? Math.max(0, Number(flow.scrollTop) || 0) : Math.max(0, Number(scrollInfo.top) || 0)
      const totalEstimatedH = Math.max(
        Number(offset && offset.totalHeight) || 0,
        flow ? Number(flow.scrollHeight) || 0 : 0,
        Number(scrollInfo.scrollHeight) || 0,
      )
      const maxScrollEst = Math.max(0, totalEstimatedH - viewport)
      const plan = smooth
        ? planSmoothScroll({
            currentTop,
            targetTop,
            viewportHeight: viewport,
            maxScrollTop: maxScrollEst,
            reducedMotion: isReducedMotionActive(),
          })
        : { mode: 'instant', prejumpTop: targetTop, destTop: targetTop, direction: 0, glidePx: 0, durationMs: 0 }
      const effectiveSmooth = plan.mode !== 'instant'
      if (scrollMemory && flowScrollKeyRef.current) {
        scrollMemory.set(flowScrollKeyRef.current, { top: plan.destTop, pinned: false })
      }
      updatePendingJump({
        rowKey: targetKey,
        targetTop: plan.destTop,
        // Center Render 1 directly on `plan.destTop` for far jumps (`mode === 'glide'`)
        // instead of pre-warming 540px away so zero off-screen runway rows parse Markdown/Shiki.
        prejumpTop: plan.mode === 'glide' ? plan.destTop : plan.prejumpTop,
        glideMode: plan.mode,
        direction: plan.direction,
        glidePx: plan.glidePx,
        durationMs: plan.durationMs,
        stage: plan.mode === 'glide' ? 'prewarm' : effectiveSmooth ? 'direct' : 'instant',
        align,
        smooth: effectiveSmooth,
        highlight: shouldHighlight,
        token: pendingJumpRef.current.token + 1,
        attempts: 0,
      })
      if (compactDiag && compactDiag.isRecentToggle()) {
        compactDiag.mark('scroll-to-row-key', {
          targetKey,
          align,
          smooth,
          effectiveSmooth,
          planMode: plan.mode,
          currentTop,
          targetTop,
          prejumpTop: plan.prejumpTop,
          destTop: plan.destTop,
          maxScrollEst,
          hasOffset: Boolean(offset),
        })
      }
      if (effectiveSmooth) {
        setSmoothPinKey(targetKey)
      } else {
        setSmoothPinKey('')
        if (flow) flow.scrollTop = plan.destTop
        setScrollInfo((prev) => Object.assign({}, prev, { top: plan.destTop }))
        if (shouldHighlight) triggerJumpHighlight(targetKey)
      }
    }
    scrollToRowKeyRef.current = scrollToRowKey

    if (useLayoutEffectSafe) {
      // Scheme B pre-paint synchronous anchor-lock + Dynamic Tail Cushion + Retracting Veil
      // for collapsing phase chapters, AI replies, and long user messages (both long AND short).
      useLayoutEffectSafe(() => {
        const req = collapseAnchorRef.current
        if (!req) return
        collapseAnchorRef.current = null
        const pinnedKey = req.targetRowKey
        if (typeof setTimeout === 'function' && pinnedKey) {
          if (smoothPinTimerRef.current) clearTimeout(smoothPinTimerRef.current)
          smoothPinTimerRef.current = setTimeout(() => {
            smoothPinTimerRef.current = null
            setSmoothPinKey((cur) => (cur === pinnedKey ? '' : cur))
          }, 320)
        }
        if (fullscreenTimeline) return
        if (compactDiag) {
          compactDiag.mark('collapse-lock-start', {
            pinnedKey,
            anchorMode: req.anchorMode,
            ownerPhaseId: req.ownerPhaseId || '',
            hasVeilSlice: Boolean(req.veilSlice),
          })
        }
        try {
          const lockResult = runCollapseAnchorLock(req, flowNodes.get(win.id), sessionId, {
            tailCushionPxRef,
            applyCushion: applyTailCushionPx,
            lockAtRef: lastCollapseLockAtRef,
            stickyStateRef,
            stickyMountedRef,
            stickySlotRef,
            setStickyPhase,
            syncStickyRef,
            clearGuard: clearAnchorGuard,
            armGuard: armAnchorGuard,
            scrollMemory,
            scrollKeyRef: flowScrollKeyRef,
            setScrollInfo,
            highlight: triggerJumpHighlight,
            veilLayerRef,
          })
          if (compactDiag) compactDiag.mark('collapse-lock-done', lockResult || { ok: false, reason: 'empty' })
        } catch (lockErr) {
          if (compactDiag) compactDiag.recordError('collapse-anchor-lock', lockErr, { pinnedKey })
          throw lockErr
        }
      }, [collapseAnchorTick])

      // Scheme 2 pre-paint synchronous expand anchor-lock + 700ms anchor guard + pure GPU reveal/FLIP
      // for expanding compacted/folded messages and collapsed phase chapters (zero scroll-glide loop).
      useLayoutEffectSafe(() => {
        const req = expandAnchorRef.current
        if (!req) return
        expandAnchorRef.current = null
        const pinnedKey = req.targetRowKey
        if (typeof setTimeout === 'function' && pinnedKey) {
          if (smoothPinTimerRef.current) clearTimeout(smoothPinTimerRef.current)
          smoothPinTimerRef.current = setTimeout(() => {
            smoothPinTimerRef.current = null
            setSmoothPinKey((cur) => (cur === pinnedKey ? '' : cur))
          }, 280)
        }
        if (fullscreenTimeline) return
        if (compactDiag) {
          compactDiag.mark('expand-lock-start', {
            pinnedKey,
            kind: req.kind || 'message',
            mode: req.mode || 'message',
          })
        }
        try {
          const lockResult = runExpandAnchorLock(req, flowNodes.get(win.id), sessionId, {
            tailCushionPxRef,
            applyCushion: applyTailCushionPx,
            stickySlotRef,
            syncStickyRef,
            clearGuard: clearAnchorGuard,
            armGuard: armAnchorGuard,
            scrollMemory,
            scrollKeyRef: flowScrollKeyRef,
            setScrollInfo,
            highlight: triggerJumpHighlight,
          })
          if (compactDiag) compactDiag.mark('expand-lock-done', lockResult || { ok: false, reason: 'empty' })
        } catch (lockErr) {
          if (compactDiag) compactDiag.recordError('expand-anchor-lock', lockErr, { pinnedKey })
          throw lockErr
        }
      }, [expandAnchorTick])

      // Keep post-collapse anchor rock-steady when virtual window `mounted.start` or `spacer.top`
      // shifts on Render 2 / smoothPinKey release before the user scrolls.
      useLayoutEffectSafe(() => {
        if (fullscreenTimeline) return
        const flow = flowNodes.get(win.id)
        if (!flow || !enforceAnchorGuard(flow)) return
        const nextTop = flow.scrollTop
        const nextScrollHeight = flow.scrollHeight
        if (
          scrollMemory &&
          flowScrollKeyRef.current &&
          initialBottomRef.current.key === flowScrollKeyRef.current &&
          initialBottomRef.current.pinSynced &&
          initialBottomRef.current.settled &&
          initialBottomRef.current.restoredSaved &&
          !aiLoadingRef.current &&
          hasLoadedRowsRef.current
        ) {
          const anchor = captureFlowAnchor(flow)
          scrollMemory.set(flowScrollKeyRef.current, {
            top: nextTop,
            pinned: false,
            ...(anchor ? anchor : {}),
          })
        }
        setScrollInfo((prev) =>
          prev.top === nextTop && prev.scrollHeight === nextScrollHeight
            ? prev
            : Object.assign({}, prev, { top: nextTop, scrollHeight: nextScrollHeight }),
        )
      }, [
        fullscreenTimeline,
        win.id,
        rowWindow.mounted.start,
        rowWindow.mounted.end,
        rowWindow.spacer.top,
        smoothPinKey,
      ])

      // Apple HIG Waterfall expand reveal & sibling FLIP reflow (补位动效).
      useLayoutEffectSafe(() => {
        const pending = waterfallFlipRef.current
        if (!pending) return
        waterfallFlipRef.current = null
        if (fullscreenTimeline || !effectivePhaseChaptersEnabled || isReducedMotionActive()) return
        playWaterfallExpandFlip(flowNodes.get(win.id), pending)
      }, [effectivePhaseChaptersEnabled, fullscreenTimeline, sessionCollapseMode, phaseTick])

      useLayoutEffectSafe(() => {
        const pending = pendingJumpRef.current
        if (!pending || !pending.rowKey || fullscreenTimeline) return
        const flow = flowNodes.get(win.id)
        if (!flow || typeof flow.querySelector !== 'function') return
        const escaped = pending.rowKey.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
        const targetEl = flow.querySelector(`.fm-ai-vitem[data-row-key="${escaped}"]`)
        const alignMode = pending.align === 'start' ? 'start' : 'center'
        const isSmooth = pending.smooth === true
        if (compactDiag && compactDiag.isRecentToggle()) {
          compactDiag.mark('pending-jump-effect', {
            rowKey: pending.rowKey,
            stage: pending.stage || '',
            attempts: pending.attempts,
            isSmooth,
            targetFound: Boolean(targetEl && !targetEl.hidden),
            scrollTop: Math.round(Number(flow.scrollTop) || 0),
            scrollHeight: Math.round(Number(flow.scrollHeight) || 0),
          })
        }
        if (targetEl && !targetEl.hidden) {
          if (setFlowPinned) setFlowPinned(win.id, false, { holdMs: 1200 })
          if (
            typeof targetEl.getBoundingClientRect === 'function' &&
            typeof flow.getBoundingClientRect === 'function'
          ) {
            const slotEl = stickySlotRef.current
            const slotH =
              slotEl &&
              slotEl.style &&
              slotEl.style.display !== 'none' &&
              typeof slotEl.getBoundingClientRect === 'function'
                ? Math.max(0, Math.round(slotEl.getBoundingClientRect().height || 0))
                : 0
            const isPhaseRow =
              typeof pending.rowKey === 'string' &&
              (pending.rowKey.startsWith('phase-header:') || pending.rowKey.startsWith('phase-collapsed:'))
            const safeTop = isPhaseRow ? 12 : effectivePhaseChaptersEnabled ? Math.max(54, slotH + 14) : 12
            const measureAlignedTop = (el) => {
              const fRect = flow.getBoundingClientRect()
              const relTop = layoutRelTop(el, flow)
              const tRect = el.getBoundingClientRect()
              const targetTopAbs = relTop !== null ? fRect.top + relTop : tRect.top
              const targetH = Number(el.offsetHeight) || tRect.height
              const maxNow = Math.max(0, (flow.scrollHeight || 0) - (flow.clientHeight || 0))
              return computeAlignedScrollTop({
                currentTop: flow.scrollTop || 0,
                flowTop: fRect.top,
                flowHeight: fRect.height || flow.clientHeight || viewport,
                targetTop: targetTopAbs,
                targetHeight: targetH,
                align: alignMode,
                safeTop,
                maxScrollTop: maxNow,
              })
            }
            const maxScroll = Math.max(0, (flow.scrollHeight || 0) - (flow.clientHeight || 0))
            const destTop = measureAlignedTop(targetEl)
            const moved = Math.abs(destTop - (flow.scrollTop || 0))
            if (isSmooth) {
              const pinnedKey = pending.rowKey
              const shouldHighlight = pending.highlight !== false
              if (pending.glideMode === 'glide') {
                // Far jump (BookmarkSpine tick / Timeline chapter / far turn):
                // Scheme 2 pre-paint synchronous lock + 700ms anchor guard + pure GPU directional
                // arrival glide (zero main-thread scrollTop loop, zero mid-glide scroll/re-render storms).
                cancelSmoothGlide(false)
                flow.scrollTop = destTop
                if (tailCushionPxRef.current > 0) {
                  const nextCushion = reclaimTailCushionOnScroll({
                    scrollTop: destTop,
                    scrollHeight: flow.scrollHeight || 0,
                    clientHeight: flow.clientHeight || viewport,
                    currentCushionPx: tailCushionPxRef.current,
                  })
                  if (nextCushion !== tailCushionPxRef.current) applyTailCushionPx(nextCushion)
                }
                if (typeof syncStickyRef.current === 'function') syncStickyRef.current()
                const lockedRelTop = layoutRelTop(targetEl, flow)
                if (lockedRelTop !== null) {
                  clearAnchorGuard()
                  armAnchorGuard(flow, sessionId, {
                    key: pinnedKey,
                    offset: lockedRelTop,
                    allowTailCushion: false,
                    expiresAt: Date.now() + 700,
                  })
                }
                if (scrollMemory && flowScrollKeyRef.current) {
                  scrollMemory.set(flowScrollKeyRef.current, { top: destTop, pinned: false })
                }
                const nextScrollH = flow.scrollHeight || 0
                const prevInfo = scrollInfoRef.current
                const nextInfo = {
                  top: destTop,
                  height: flow.clientHeight || (prevInfo ? prevInfo.height : viewport),
                  scrollHeight: nextScrollH || (prevInfo ? prevInfo.scrollHeight : 0),
                  width: prevInfo ? prevInfo.width : 0,
                }
                scrollInfoRef.current = nextInfo
                setScrollInfo((prev) =>
                  prev.top === nextInfo.top && prev.scrollHeight === nextInfo.scrollHeight
                    ? prev
                    : Object.assign({}, prev, { top: nextInfo.top, scrollHeight: nextInfo.scrollHeight }),
                )
                if (typeof setTimeout === 'function' && pinnedKey) {
                  smoothPinTimerRef.current = setTimeout(() => {
                    smoothPinTimerRef.current = null
                    setSmoothPinKey((cur) => (cur === pinnedKey ? '' : cur))
                  }, 280)
                } else {
                  setSmoothPinKey((cur) => (cur === pinnedKey ? '' : cur))
                }
                if (shouldHighlight) triggerJumpHighlight(pinnedKey)
                if (!isReducedMotionActive()) {
                  jumpArrivalCancelRef.current = playWaterfallJumpArrival(flow, pending.direction || 1)
                }
              } else {
                const startTop = Math.max(0, Number(flow.scrollTop) || 0)
                if (scrollMemory && flowScrollKeyRef.current) {
                  scrollMemory.set(flowScrollKeyRef.current, { top: destTop, pinned: false })
                }
                const canRaf =
                  typeof window !== 'undefined' &&
                  typeof window.requestAnimationFrame === 'function' &&
                  !isReducedMotionActive() &&
                  Math.abs(destTop - startTop) > 2
                if (!canRaf) {
                  if (!isReducedMotionActive() && typeof flow.scrollTo === 'function') {
                    try {
                      flow.scrollTo({ top: destTop, behavior: 'smooth' })
                    } catch {
                      flow.scrollTop = destTop
                    }
                  } else {
                    flow.scrollTop = destTop
                  }
                  setScrollInfo((prev) =>
                    prev.top === destTop && prev.scrollHeight === (flow.scrollHeight || prev.scrollHeight)
                      ? prev
                      : Object.assign({}, prev, { top: destTop, scrollHeight: flow.scrollHeight || prev.scrollHeight }),
                  )
                  setSmoothPinKey((cur) => (cur === pinnedKey ? '' : cur))
                  if (shouldHighlight) triggerJumpHighlight(pinnedKey)
                } else {
                  cancelSmoothGlide(false)
                  smoothGlidingRef.current = true
                  let stopRef = null
                  stopRef = startSmoothFlowGlide({
                    flow,
                    startTop,
                    destTop,
                    durationMs: pending.durationMs,
                    resolveFinalTop: () => {
                      const liveEl = flow.querySelector(`.fm-ai-vitem[data-row-key="${escaped}"]`)
                      return liveEl && !liveEl.hidden && typeof liveEl.getBoundingClientRect === 'function'
                        ? measureAlignedTop(liveEl)
                        : destTop
                    },
                    onDone: (interrupted, finalTop) => {
                      smoothGlidingRef.current = false
                      if (smoothGlideStopRef.current === stopRef) smoothGlideStopRef.current = null
                      if (!interrupted) {
                        if (typeof syncStickyRef.current === 'function') syncStickyRef.current()
                        const liveEl = flow.querySelector(`.fm-ai-vitem[data-row-key="${escaped}"]`)
                        const arrivedRelTop = liveEl && !liveEl.hidden ? layoutRelTop(liveEl, flow) : null
                        if (arrivedRelTop !== null) {
                          clearAnchorGuard()
                          armAnchorGuard(flow, sessionId, {
                            key: pinnedKey,
                            offset: arrivedRelTop,
                            allowTailCushion: false,
                            expiresAt: Date.now() + 500,
                          })
                        }
                        if (scrollMemory && flowScrollKeyRef.current) {
                          scrollMemory.set(flowScrollKeyRef.current, { top: finalTop, pinned: false })
                        }
                        setScrollInfo((prev) =>
                          prev.top === finalTop && prev.scrollHeight === (flow.scrollHeight || prev.scrollHeight)
                            ? prev
                            : Object.assign({}, prev, {
                                top: finalTop,
                                scrollHeight: flow.scrollHeight || prev.scrollHeight,
                              }),
                        )
                        if (shouldHighlight) triggerJumpHighlight(pinnedKey)
                      } else {
                        if (typeof flowUpdateRef.current === 'function') flowUpdateRef.current()
                        if (typeof syncStickyRef.current === 'function') syncStickyRef.current()
                      }
                      setSmoothPinKey((cur) => (cur === pinnedKey ? '' : cur))
                    },
                  })
                  smoothGlideStopRef.current = stopRef
                }
              }
            } else {
              flow.scrollTop = destTop
              if (scrollMemory && flowScrollKeyRef.current) {
                scrollMemory.set(flowScrollKeyRef.current, { top: destTop, pinned: false })
              }
              setScrollInfo((prev) =>
                Object.assign({}, prev, {
                  top: destTop,
                  scrollHeight: flow.scrollHeight || prev.scrollHeight,
                }),
              )
              // If centering moved the viewport across unmeasured rows, run one more
              // settling pass (capped at 5) before clearing `pendingJump`.
              if (moved > 2 && pending.attempts < 5) {
                updatePendingJump({
                  rowKey: pending.rowKey,
                  targetTop: destTop,
                  align: alignMode,
                  smooth: false,
                  token: pending.token,
                  attempts: pending.attempts + 1,
                })
                return
              }
            }
          } else if (typeof targetEl.scrollIntoView === 'function') {
            try {
              targetEl.scrollIntoView({
                block: alignMode === 'start' ? 'start' : 'center',
                inline: 'nearest',
                behavior: isSmooth ? 'smooth' : 'instant',
              })
            } catch {
              targetEl.scrollIntoView()
            }
            if (isSmooth) {
              setSmoothPinKey((cur) => (cur === pending.rowKey ? '' : cur))
              if (pending.highlight !== false) triggerJumpHighlight(pending.rowKey)
            }
          }
          updatePendingJump({
            rowKey: '',
            targetTop: 0,
            align: 'center',
            smooth: false,
            token: pending.token,
            attempts: 0,
          })
        } else if (pending.attempts < 5) {
          const offset = rowOffsetByKey({
            rows: decoratedFlowRows,
            rowKey: pending.rowKey,
            heights: heightsRef.current.map,
            isRowHidden: isRowHiddenCombined,
            estimateHeight: estimateRowHeightForCompact,
          })
          if (offset) {
            const nextTop =
              alignMode === 'start'
                ? Math.max(0, Math.round(offset.top - 12))
                : Math.max(0, Math.round(offset.top - Math.max(0, (viewport - offset.height) / 2)))
            if (pending.stage === 'await-row') {
              const currentTopNow = Math.max(0, Number(flow.scrollTop) || 0)
              const totalEstimatedH = Math.max(Number(offset.totalHeight) || 0, Number(flow.scrollHeight) || 0)
              const maxScrollEst = Math.max(0, totalEstimatedH - (flow.clientHeight || viewport))
              const plan = isSmooth
                ? planSmoothScroll({
                    currentTop: currentTopNow,
                    targetTop: nextTop,
                    viewportHeight: flow.clientHeight || viewport,
                    maxScrollTop: maxScrollEst,
                    reducedMotion: isReducedMotionActive(),
                  })
                : { mode: 'instant', prejumpTop: nextTop, destTop: nextTop, direction: 0, glidePx: 0, durationMs: 0 }
              const effectiveSmooth = plan.mode !== 'instant'
              if (scrollMemory && flowScrollKeyRef.current) {
                scrollMemory.set(flowScrollKeyRef.current, { top: plan.destTop, pinned: false })
              }
              updatePendingJump(
                Object.assign({}, pending, {
                  targetTop: plan.destTop,
                  prejumpTop: plan.mode === 'glide' ? plan.destTop : plan.prejumpTop,
                  glideMode: plan.mode,
                  direction: plan.direction,
                  glidePx: plan.glidePx,
                  durationMs: plan.durationMs,
                  stage: plan.mode === 'glide' ? 'prewarm' : effectiveSmooth ? 'direct' : 'instant',
                  smooth: effectiveSmooth,
                  awaitingRow: false,
                  attempts: pending.attempts + 1,
                }),
              )
              if (!effectiveSmooth) {
                flow.scrollTop = plan.destTop
                setScrollInfo((prev) => Object.assign({}, prev, { top: plan.destTop }))
              }
            } else {
              updatePendingJump(
                Object.assign({}, pending, {
                  targetTop: nextTop,
                  prejumpTop: pending.glideMode === 'glide' ? nextTop : pending.prejumpTop,
                  attempts: pending.attempts + 1,
                }),
              )
              if (!isSmooth) {
                flow.scrollTop = nextTop
                setScrollInfo((prev) => Object.assign({}, prev, { top: nextTop }))
              }
            }
          } else if (pending.awaitingRow && Date.now() < (Number(pending.awaitUntil) || 0)) {
            return
          } else {
            cancelSmoothGlide(true)
            updatePendingJump({
              rowKey: '',
              targetTop: 0,
              align: 'center',
              smooth: false,
              token: pending.token,
              attempts: 0,
            })
          }
        } else {
          cancelSmoothGlide(true)
          updatePendingJump({
            rowKey: '',
            targetTop: 0,
            align: 'center',
            smooth: false,
            token: pending.token,
            attempts: 0,
          })
        }
      }, [
        fullscreenTimeline,
        pendingJumpState.token,
        pendingJumpState.attempts,
        rowWindow.mounted.start,
        rowWindow.mounted.end,
        measureEpoch,
        summaryTick,
        decoratedFlowRows,
        phaseTick,
      ])
    }
    // Native ChatView `.runningDivider`: show the 0.5px divider above running
    // status only when preceded by assistant/process/tool output (not a user bubble).
    const showRunningDivider = Boolean(
      (live && (live.text || live.reasoning)) ||
      (latestVisibleRow && latestVisibleRow.kind !== 'user' && latestVisibleRow.kind !== 'pending'),
    )
    // Layout is supplied by the window; this component never calculates it.
    const aiWidth =
      Number(props.panelWidth) > 0
        ? Number(props.panelWidth)
        : win.aiWidth || (win.previewOn && win.baseW ? Math.max(240, Math.round(win.baseW * 0.38)) : null)
    const panelStyle = { order: Number(props.order) || 0 }
    if (aiWidth) {
      panelStyle.width = aiWidth + 'px'
      panelStyle.minWidth = aiWidth + 'px'
      panelStyle.maxWidth = aiWidth + 'px'
    }
    // Match the shell's native scrollbar: full-height 5px track, rounded
    // thumb, default arrow cursor (never a hand/grab cursor). The browser's
    // scrollHeight includes the virtual spacers, so the pure thumb geometry
    // (row-virtualizer.js) is driven by one real range, not by a row count.
    const trackHeight = viewport
    const totalRows = rows.length + pendingRows.length
    const thumb = scrollbarThumb({
      scrollTop: scrollInfo.top,
      scrollHeight: scrollInfo.scrollHeight,
      viewportHeight: viewport,
    })
    const dragThumb = (event) => {
      event.preventDefault()
      event.stopPropagation()
      if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return
      if (typeof thumbDragCleanupRef.current === 'function') thumbDragCleanupRef.current()
      clearAnchorGuard()
      cancelSmoothGlide(true)
      initialBottomRef.current.restoredSaved = true
      if (restoreRafRef.current && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(restoreRafRef.current)
        restoreRafRef.current = 0
      }
      const node = flowNodes.get(win.id)
      if (!node) return
      const startY = event.clientY
      const startTop = node.scrollTop
      const travel = Math.max(1, trackHeight - thumb.height)
      const range = Math.max(1, node.scrollHeight - node.clientHeight)
      clearVscrollIdle()
      vscrollStateRef.current.dragging = true
      vscrollStateRef.current.visible = true
      syncVscrollClasses()
      let ended = false
      const move = (moveEvent) => {
        const target = startTop + ((moveEvent.clientY - startY) / travel) * range
        if (setFlowPinned && target < range - 24) {
          initialBottomRef.current.settled = true
          setFlowPinned(win.id, false)
        }
        node.scrollTop = target
      }
      const up = () => {
        if (ended) return
        ended = true
        window.removeEventListener('pointermove', move)
        window.removeEventListener('pointerup', up)
        window.removeEventListener('pointercancel', up)
        window.removeEventListener('blur', up)
        thumbDragCleanupRef.current = null
        vscrollStateRef.current.dragging = false
        syncVscrollClasses()
        armVscrollIdle()
      }
      thumbDragCleanupRef.current = up
      window.addEventListener('pointermove', move)
      window.addEventListener('pointerup', up)
      window.addEventListener('pointercancel', up)
      window.addEventListener('blur', up)
    }
    const hasVerticalOverflow =
      !ai.loading &&
      totalRows > 0 &&
      scrollInfo.scrollHeight > viewport + 1 &&
      (initialBottomRef.current.settled || hasSavedUnpinnedScroll)
    const isPinnedToBottom =
      !(hasSavedUnpinnedScroll && !initialBottomRef.current.restoredSaved) &&
      (!initialBottomRef.current.settled || Boolean(isFlowPinned && isFlowPinned(win.id)))
    const distanceFromBottom = scrollInfo.scrollHeight - scrollInfo.top - viewport
    const showJump = hasVerticalOverflow && !isPinnedToBottom && distanceFromBottom > 24
    const effectiveReturnJump =
      returnJumpState.active && returnJumpState.sessionId === sessionId ? returnJumpState : null

    const clearPreJumpReturn = () => {
      setReturnJumpState((prev) =>
        prev.active && prev.sessionId === sessionId
          ? {
              sessionId,
              active: false,
              returnScrollTop: 0,
              returnPinned: false,
              returnRowKey: '',
              startedAt: 0,
            }
          : prev,
      )
    }

    const recordPreJumpReturn = () => {
      const flow = flowNodes.get(win.id)
      const curTop = flow ? Math.max(0, Number(flow.scrollTop) || 0) : Math.max(0, Number(scrollInfo.top) || 0)
      const curPinned = isPinnedToBottom
      const visibleMounted = mountedRows.filter((r) => r && r.key && !isRowHiddenCombined(r))
      const midRow = visibleMounted.length > 0 ? visibleMounted[Math.floor(visibleMounted.length / 2)] : null
      const returnRowKey = !curPinned && midRow && midRow.key ? String(midRow.key) : ''
      setReturnJumpState((prev) => {
        const keepOrigin = prev.active && prev.sessionId === sessionId
        return {
          sessionId,
          active: true,
          returnScrollTop: keepOrigin ? prev.returnScrollTop : curTop,
          returnPinned: keepOrigin ? prev.returnPinned : curPinned,
          returnRowKey: keepOrigin ? prev.returnRowKey : returnRowKey,
          startedAt: Date.now(),
        }
      })
    }

    const returnToPreJump = () => {
      const snap = effectiveReturnJump
      if (!snap) return
      clearPreJumpReturn()
      if (snap.returnPinned) {
        initialBottomRef.current.settled = true
        initialBottomRef.current.restoredSaved = true
        if (scrollMemory && flowScrollKeyRef.current) {
          scrollMemory.set(flowScrollKeyRef.current, { top: 0, pinned: true })
        }
        if (scrollToEnd) scrollToEnd(win.id, true)
        return
      }
      if (snap.returnRowKey) {
        scrollToRowKey(snap.returnRowKey, { smooth: true })
        return
      }
      const flow = flowNodes.get(win.id)
      if (flow) flow.scrollTop = snap.returnScrollTop
      setScrollInfo((prev) => Object.assign({}, prev, { top: snap.returnScrollTop }))
    }

    if (useEffectSafe) {
      useEffectSafe(() => {
        if (!effectiveReturnJump || pendingJumpActive || fullscreenTimeline || searchOpen) return undefined
        const elapsed = Date.now() - effectiveReturnJump.startedAt
        if (elapsed < 1200) {
          if (typeof setTimeout !== 'function') return undefined
          const timer = setTimeout(() => bumpReturnJumpCheckTick((v) => v + 1), 1200 - elapsed)
          return () => clearTimeout(timer)
        }
        const nearThreshold = Math.max(120, Math.round(viewport * 0.4))
        if (effectiveReturnJump.returnPinned) {
          if (distanceFromBottom <= nearThreshold) {
            clearPreJumpReturn()
          }
          return undefined
        }
        let targetReturnTop = effectiveReturnJump.returnScrollTop
        if (effectiveReturnJump.returnRowKey) {
          const offset = rowOffsetByKey({
            rows: decoratedFlowRows,
            rowKey: effectiveReturnJump.returnRowKey,
            heights: heightsRef.current.map,
            isRowHidden: isRowHiddenCombined,
            estimateHeight: estimateRowHeightForCompact,
          })
          if (offset)
            targetReturnTop = Math.max(0, Math.round(offset.top - Math.max(0, (viewport - offset.height) / 2)))
        }
        if (Math.abs(scrollInfo.top - targetReturnTop) <= nearThreshold) {
          clearPreJumpReturn()
        }
        return undefined
      }, [
        effectiveReturnJump ? effectiveReturnJump.startedAt : 0,
        returnJumpCheckTick,
        pendingJumpActive,
        fullscreenTimeline,
        searchOpen,
        scrollInfo.top,
        scrollInfo.scrollHeight,
        viewport,
      ])
    }
    if (useEffectSafe) {
      useEffectSafe(() => {
        if (!hasVerticalOverflow) return
        if (scrollbarReadyToken === scrollbarSessionToken) return
        if (userScrolledTokenRef.current === scrollbarSessionToken) {
          setScrollbarReadyToken(scrollbarSessionToken)
          return
        }
        const waitState = scrollbarWaitRef.current
        const now = Date.now()
        if (waitState.token !== scrollbarSessionToken) {
          waitState.token = scrollbarSessionToken
          waitState.since = now
        }
        const elapsed = Math.max(0, now - waitState.since)
        const delay = Math.min(SCROLLBAR_SETTLE_MS, Math.max(0, SCROLLBAR_MAX_WAIT_MS - elapsed))
        if (delay <= 0) {
          setScrollbarReadyToken(scrollbarSessionToken)
          return
        }
        const timer = setTimeout(() => {
          setScrollbarReadyToken(scrollbarSessionToken)
        }, delay)
        return () => clearTimeout(timer)
      }, [
        scrollbarSessionToken,
        scrollbarReadyToken,
        hasVerticalOverflow,
        totalRows,
        scrollInfo.scrollHeight,
        scrollInfo.height,
        scrollInfo.width,
        effectiveWidthKey,
        measureEpoch,
        mathReady,
        foldKey,
      ])
    }
    const scrollbarReady =
      !useEffectSafe ||
      scrollbarReadyToken === scrollbarSessionToken ||
      userScrolledTokenRef.current === scrollbarSessionToken
    const showScrollbar = hasVerticalOverflow && scrollbarReady
    const isEditableKeyTarget = (target) => {
      if (!target) return false
      const tag = String(target.tagName || '').toUpperCase()
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
      if (target.isContentEditable === true) return true
      return false
    }
    const startDrawerSplitterDrag = (event) => {
      if (!event || drawerLayout.mode !== 'docked' || drawerLayout.editExpanded) return
      if (typeof event.preventDefault === 'function') event.preventDefault()
      if (typeof event.stopPropagation === 'function') event.stopPropagation()
      if (typeof splitterCleanupRef.current === 'function') splitterCleanupRef.current()
      const startX = Number(event.clientX) || 0
      const startW = drawerLayout.widthPx
      const wsW = effectiveWorkspaceWidth
      let lastClamped = startW
      let stickyRaf = 0
      drawerSplitDraggingRef.current = true
      setDrawerSplitDragging(true)
      if (shield && typeof shield.show === 'function') shield.show('col-resize')
      const onMove = (moveEvent) => {
        const dx = (Number(moveEvent && moveEvent.clientX) || startX) - startX
        const clamped = clampBookmarkDrawerWidth(startW + dx, wsW)
        if (clamped === lastClamped) return
        lastClamped = clamped
        if (drawerElRef.current && drawerElRef.current.style) {
          drawerElRef.current.style.width = clamped + 'px'
        } else {
          setDrawerWidth((prev) => (prev === clamped ? prev : clamped))
        }
        if (typeof requestAnimationFrame === 'function') {
          if (!stickyRaf) {
            stickyRaf = requestAnimationFrame(() => {
              stickyRaf = 0
              if (typeof syncStickyRef.current === 'function') syncStickyRef.current()
              if (drawerElRef.current) notifyOverlayScrollbarSync(drawerElRef.current)
            })
          }
        } else {
          if (typeof syncStickyRef.current === 'function') syncStickyRef.current()
          if (drawerElRef.current) notifyOverlayScrollbarSync(drawerElRef.current)
        }
      }
      const finish = () => {
        if (stickyRaf && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(stickyRaf)
          stickyRaf = 0
        }
        if (typeof window !== 'undefined') {
          window.removeEventListener('pointermove', onMove)
          window.removeEventListener('pointerup', finish)
          window.removeEventListener('pointercancel', finish)
          window.removeEventListener('blur', finish)
        }
        splitterCleanupRef.current = null
        drawerSplitDraggingRef.current = false
        setDrawerWidth((prev) => (prev === lastClamped ? prev : lastClamped))
        setDrawerSplitDragging(false)
        if (shield && typeof shield.hide === 'function') shield.hide()
        if (typeof flowUpdateRef.current === 'function') flowUpdateRef.current()
        if (typeof syncStickyRef.current === 'function') syncStickyRef.current()
        if (drawerElRef.current) notifyOverlayScrollbarSync(drawerElRef.current)
      }
      splitterCleanupRef.current = finish
      if (typeof window !== 'undefined') {
        window.addEventListener('pointermove', onMove)
        window.addEventListener('pointerup', finish)
        window.addEventListener('pointercancel', finish)
        window.addEventListener('blur', finish)
      }
    }
    const handleSpineJumpChapter = (ph) => {
      if (!ph || !ph.phaseId) return
      if (ph.loaded === false) setSpineHydratingId(ph.phaseId)
      Promise.resolve(phaseCtrl.jumpChapter(ph, { keepTimelineOpen: true })).finally(() => {
        setSpineHydratingId((cur) => (cur === ph.phaseId ? '' : cur))
      })
    }
    const handleSpineJumpOngoing = () => {
      const lastClosedEnd = sessionPhases.reduce((m, p) => Math.max(m, Number(p && p.endTurn) || 0), 0)
      const firstOngoing = timelineTurns.find((t) => Number(t && t.turn) > lastClosedEnd && t.anchorKey) || null
      if (firstOngoing) {
        scrollToRowKey(firstOngoing.anchorKey, {
          align: 'start',
          smooth: true,
          turn: Number(firstOngoing.turn) || 0,
          seq: Number(firstOngoing.seq) || 0,
          keepTimelineOpen: true,
        })
        return
      }
      initialBottomRef.current.settled = true
      initialBottomRef.current.restoredSaved = true
      if (scrollMemory && flowScrollKeyRef.current) {
        scrollMemory.set(flowScrollKeyRef.current, { top: 0, pinned: true })
      }
      if (scrollToEnd) scrollToEnd(win.id, true)
    }
    spineHandlersRef.current = {
      onHoverChange: updateSpineCallout,
      onOpenDrawer: () => setTimelineMode(true),
      onJumpChapter: handleSpineJumpChapter,
      onJumpOngoing: handleSpineJumpOngoing,
    }
    const onPanelKeyDown = (event) => {
      if (!event) return
      if ((event.ctrlKey || event.metaKey) && event.shiftKey && String(event.key || '').toLowerCase() === 'f') {
        if (!sessionId) return
        event.preventDefault()
        event.stopPropagation()
        setSearchOpen((prev) => !prev)
        return
      }
      const key = String(event.key || '')
      if (key === 'Escape') {
        if (organizeModal) {
          event.preventDefault()
          event.stopPropagation()
          setOrganizeModal(null)
          return
        }
        if (settingsOpen) {
          event.preventDefault()
          event.stopPropagation()
          setSettingsOpen(false)
          return
        }
        if (searchOpen) {
          event.preventDefault()
          event.stopPropagation()
          setSearchOpen(false)
          return
        }
        if (bookmarkDrawerEnabled && timelineMode && drawerLayout.mode === 'overlay' && !drawerEditMode) {
          event.preventDefault()
          event.stopPropagation()
          setTimelineMode(false)
        }
        return
      }
      if (!bookmarkDrawerEnabled) return
      if (
        !isEditableKeyTarget(event.target) &&
        ((key === '[' && !event.ctrlKey && !event.metaKey && !event.altKey) ||
          (key === '\\' && (event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey))
      ) {
        event.preventDefault()
        event.stopPropagation()
        setTimelineMode((prev) => !prev)
      }
    }
    return h(
      'div',
      {
        className: 'fm-ai' + (props.isActiveUnit ? ' fm-ai-active' : ''),
        'data-panel-win-id': win.id,
        'data-fm-ai-active': props.isActiveUnit ? '1' : undefined,
        tabIndex: -1,
        style: panelStyle,
        onKeyDown: onPanelKeyDown,
        onPointerDown: typeof props.onActivateUnit === 'function' ? () => props.onActivateUnit() : undefined,
        onDragOver: (event) => {
          if (isDriveRootColdStart || dragSelection.length === 0) return
          // Reference, not move: this drop never touches the file system.
          event.preventDefault()
          event.stopPropagation()
          event.dataTransfer.dropEffect = 'copy'
          setDropTarget(event.currentTarget, '问 AI', 'fm-drop-ai')
        },
        onDragLeave: (event) => {
          const related = event.relatedTarget
          if (related && event.currentTarget && event.currentTarget.contains(related)) return
          clearDropTarget()
        },
        onDrop: (event) => {
          if (isDriveRootColdStart || dragSelection.length === 0) return
          event.preventDefault()
          event.stopPropagation()
          clearDropTarget()
          hideDropTip()
          references.add(composerId, dragSelection.slice())
          focusWindowInput(composerId)
          setTip('已引用 ' + dragSelection.length + ' 项')
        },
      },
      hideWindowChrome
        ? null
        : h(
            'div',
            {
              className: 'fm-ai-head',
              onContextMenu: (ev) => {
                if (ev) {
                  if (typeof ev.preventDefault === 'function') ev.preventDefault()
                  if (typeof ev.stopPropagation === 'function') ev.stopPropagation()
                }
              },
            },
            h('span', { className: 'fm-ai-dot' + (ai.busy ? ' busy' : '') }),
            h('span', { className: 'fm-ai-title', title: win.path }, projection.title || baseName(win.path)),
            h(
              'span',
              { className: 'fm-ai-badges' },
              statusBadges.map((badge) =>
                h(
                  'span',
                  {
                    key: badge.key,
                    className: 'fm-ai-badge',
                    title: badge.title,
                  },
                  badge.text,
                ),
              ),
            ),
            h('span', { className: 'fm-spacer' }),
            sessionId && !fullscreenTimeline && effectivePhaseChaptersEnabled && loadedClosedPhases.length > 0
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: 'fm-icon-btn' + (allLoadedPhasesCollapsed ? ' is-active' : ''),
                    'data-ai-action': 'toggle-all-phases',
                    'aria-pressed': allLoadedPhasesCollapsed ? 'true' : 'false',
                    title: allLoadedPhasesCollapsed ? '全部展开章节' : '全部折叠章节',
                    onClick: phaseCtrl.toggleAll,
                  },
                  renderFoldAllPhasesIcon(allLoadedPhasesCollapsed),
                )
              : null,
            sessionId
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: 'fm-icon-btn' + (timelineMode ? ' is-active' : ''),
                    'data-ai-action': 'timeline-mode',
                    'aria-pressed': timelineMode ? 'true' : 'false',
                    title: bookmarkDrawerEnabled
                      ? timelineMode
                        ? '收起时间线书签大纲 ([)'
                        : '展开时间线书签大纲 ([)'
                      : timelineMode
                        ? '退出时间线视图'
                        : '时间线视图（按轮次一句话结论快速定位）',
                    onPointerEnter: () => {
                      if (prewarmOverlayChunk) prewarmOverlayChunk()
                    },
                    onClick: () => setTimelineMode((prev) => !prev),
                  },
                  renderTimelineIcon(),
                )
              : null,
            sessionId
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: 'fm-icon-btn' + (searchOpen ? ' is-active' : ''),
                    'data-ai-action': 'turn-search',
                    'aria-pressed': searchOpen ? 'true' : 'false',
                    title: '搜索当前对话 (Ctrl+Shift+F)',
                    onClick: () => setSearchOpen((prev) => !prev),
                  },
                  renderSearchIcon(),
                )
              : null,
            sessionId
              ? h(
                  'div',
                  { className: 'fm-ai-settings-anchor', ref: settingsMenuRef },
                  h(
                    'button',
                    {
                      type: 'button',
                      className:
                        'fm-icon-btn fm-ai-settings-btn' +
                        (settingsOpen ? ' is-active' : '') +
                        (batchRunning ? ' has-batch-dot' : ''),
                      'data-ai-action': 'ai-settings',
                      'aria-haspopup': 'menu',
                      'aria-expanded': settingsOpen ? 'true' : 'false',
                      title: batchRunning
                        ? `会话设置（后台压缩中 ${batchState.done || 0}/${batchState.total || 0}）`
                        : '会话设置',
                      onClick: () => setSettingsOpen((prev) => !prev),
                    },
                    renderGearIcon(),
                    batchRunning ? h('span', { className: 'fm-ai-batch-dot', 'aria-hidden': 'true' }) : null,
                  ),
                  settingsPres.mounted
                    ? h(
                        'div',
                        {
                          className: 'fm-ai-settings-menu' + (settingsPres.closing ? ' is-closing' : ''),
                          role: 'menu',
                          'aria-label': 'AI 会话设置',
                        },
                        h(
                          'button',
                          {
                            type: 'button',
                            role: 'menuitemcheckbox',
                            'aria-checked': phaseChaptersEnabledPref ? 'true' : 'false',
                            className: 'fm-ai-settings-item',
                            'data-ai-setting': 'phase-chapters',
                            onClick: () => {
                              const next = !phaseChaptersEnabledPref
                              if (!next && sessionId) {
                                setInlineConfirmState({ sessionId, confirm: null })
                              }
                              if (saveAiSettings) saveAiSettings({ panelPhaseChaptersEnabled: next })
                            },
                          },
                          h('span', { className: 'fm-ai-settings-label' }, '启用阶段章节分块'),
                          h('span', {
                            className: 'fm-ai-settings-toggle' + (phaseChaptersEnabledPref ? ' is-on' : ''),
                          }),
                        ),
                        h(
                          'button',
                          {
                            type: 'button',
                            role: 'menuitemcheckbox',
                            'aria-checked': timelineBookmarkDrawerPref ? 'true' : 'false',
                            className: 'fm-ai-settings-item',
                            'data-ai-setting': 'timeline-bookmark-drawer',
                            onClick: () => {
                              const next = !timelineBookmarkDrawerPref
                              if (!next) setDrawerEditMode(false)
                              if (saveAiSettings) saveAiSettings({ panelTimelineBookmarkDrawer: next })
                            },
                          },
                          h('span', { className: 'fm-ai-settings-label' }, '时间线使用书签抽屉'),
                          h('span', {
                            className: 'fm-ai-settings-toggle' + (timelineBookmarkDrawerPref ? ' is-on' : ''),
                          }),
                        ),
                        h(
                          'button',
                          {
                            type: 'button',
                            role: 'menuitemcheckbox',
                            'aria-checked': autoPrecompressPref ? 'true' : 'false',
                            className: 'fm-ai-settings-item',
                            onClick: () => {
                              const next = !autoPrecompressPref
                              if (saveAiSettings) saveAiSettings({ panelAutoPrecompress: next })
                            },
                          },
                          h('span', { className: 'fm-ai-settings-label' }, '新长回复（>400字）自动预压'),
                          h('span', { className: 'fm-ai-settings-toggle' + (autoPrecompressPref ? ' is-on' : '') }),
                        ),
                        h(
                          'button',
                          {
                            type: 'button',
                            role: 'menuitemcheckbox',
                            'aria-checked': aiSearchEnabledPref ? 'true' : 'false',
                            className: 'fm-ai-settings-item',
                            onClick: () => {
                              const next = !aiSearchEnabledPref
                              if (saveAiSettings) saveAiSettings({ panelAiSearchEnabled: next })
                            },
                          },
                          h('span', { className: 'fm-ai-settings-label' }, '启用搜索 AI 精选'),
                          h('span', { className: 'fm-ai-settings-toggle' + (aiSearchEnabledPref ? ' is-on' : '') }),
                        ),
                        h(
                          'button',
                          {
                            type: 'button',
                            role: 'menuitemcheckbox',
                            'aria-checked': foldLongUserPref ? 'true' : 'false',
                            className: 'fm-ai-settings-item',
                            'data-ai-setting': 'fold-long-user',
                            onClick: () => {
                              const next = !foldLongUserPref
                              if (saveAiSettings) saveAiSettings({ panelFoldLongUserMessages: next })
                            },
                          },
                          h('span', { className: 'fm-ai-settings-label' }, '自动折叠过长用户消息（>300字）'),
                          h('span', { className: 'fm-ai-settings-toggle' + (foldLongUserPref ? ' is-on' : '') }),
                        ),
                        h(
                          'button',
                          {
                            type: 'button',
                            role: 'menuitemcheckbox',
                            'aria-checked': doubleClickCompactPref ? 'true' : 'false',
                            className: 'fm-ai-settings-item',
                            'data-ai-setting': 'dblclick-compact',
                            onClick: () => {
                              const next = !doubleClickCompactPref
                              if (saveAiSettings) saveAiSettings({ panelDoubleClickCompact: next })
                            },
                          },
                          h('span', { className: 'fm-ai-settings-label' }, '双击消息压缩/展开原文'),
                          h('span', { className: 'fm-ai-settings-toggle' + (doubleClickCompactPref ? ' is-on' : '') }),
                        ),
                        sessionId ? h('div', { className: 'fm-ai-settings-sep' }) : null,
                        sessionId && phaseClient && effectivePhaseChaptersEnabled
                          ? h(
                              'button',
                              {
                                type: 'button',
                                role: 'menuitem',
                                className:
                                  'fm-ai-settings-item' +
                                  (sessionOrganizeJob && sessionOrganizeJob.status === 'running' ? ' is-running' : ''),
                                'data-ai-setting': 'incremental-phases',
                                onClick: () => {
                                  if (sessionOrganizeJob && sessionOrganizeJob.status === 'running') {
                                    phaseClient.cancelOrganize(sessionId).catch(() => {})
                                    setSettingsOpen(false)
                                  } else {
                                    phaseCtrl.checkIncremental()
                                  }
                                },
                              },
                              h(
                                'span',
                                { className: 'fm-ai-settings-label' },
                                sessionOrganizeJob && sessionOrganizeJob.status === 'running'
                                  ? `${sessionOrganizeJob.stageLabel || 'Agent 分块中…'} · 点击停止`
                                  : '一键增量检测章节',
                              ),
                            )
                          : null,
                        sessionId && phaseClient && effectivePhaseChaptersEnabled
                          ? h(
                              'button',
                              {
                                type: 'button',
                                role: 'menuitem',
                                className: 'fm-ai-settings-item',
                                'data-ai-setting': sessionPhases.length > 0 ? 'resegment-phases' : 'organize-history',
                                onClick: () =>
                                  phaseCtrl.openOrganize(sessionPhases.length > 0 ? 'resegment' : 'organize'),
                              },
                              h(
                                'span',
                                { className: 'fm-ai-settings-label' },
                                sessionPhases.length > 0 ? '整理 / 重划章节…' : '整理历史章节…',
                              ),
                            )
                          : null,
                        sessionId
                          ? h(
                              'button',
                              {
                                type: 'button',
                                role: 'menuitem',
                                className: 'fm-ai-settings-item' + (batchRunning ? ' is-running' : ''),
                                'data-ai-setting': 'batch-compress-history',
                                disabled: !batchRunning && uncompressedLongItems.length === 0,
                                onClick: () => {
                                  if (!turnSummaryClient || !sessionId) return
                                  if (batchRunning) {
                                    turnSummaryClient.cancelBatch(sessionId).catch(() => {})
                                  } else if (uncompressedLongItems.length > 0) {
                                    const flow = flowNodes.get(win.id)
                                    if (
                                      flow &&
                                      (flow.scrollHeight || 0) - (flow.scrollTop || 0) - (flow.clientHeight || 0) > 24
                                    ) {
                                      initialBottomRef.current.settled = true
                                      if (setFlowPinned) setFlowPinned(win.id, false)
                                    }
                                    turnSummaryClient.startBatch(sessionId, uncompressedLongItems).catch(() => {})
                                  }
                                },
                              },
                              h(
                                'span',
                                { className: 'fm-ai-settings-label' },
                                batchRunning
                                  ? `精简中 ${batchState.done || 0}/${batchState.total || 0} · 点击取消`
                                  : `批量精简历史回复 (${uncompressedLongItems.length})`,
                              ),
                            )
                          : null,
                        onOpenUsageLedger ? h('div', { className: 'fm-ai-settings-sep' }) : null,
                        onOpenUsageLedger
                          ? h(
                              'button',
                              {
                                type: 'button',
                                role: 'menuitem',
                                className: 'fm-ai-settings-item',
                                'data-ai-setting': 'usage-ledger',
                                onClick: () => {
                                  setSettingsOpen(false)
                                  onOpenUsageLedger({ initialKind: 'all' })
                                },
                              },
                              h('span', { className: 'fm-ai-settings-label' }, 'Token 消耗账本…'),
                            )
                          : null,
                      )
                    : null,
                )
              : null,
            onPopOut
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: 'fm-icon-btn',
                    'data-fm-icon': 'popout',
                    title: '拆分为独立 AI 窗口',
                    onPointerDown: (event) => event.stopPropagation(),
                    onClick: () => onPopOut(),
                  },
                  '⤢',
                )
              : null,
            ai.sessionId
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: 'fm-icon-btn',
                    'data-fm-icon': 'open-host',
                    title: '在宿主对话页打开这个会话',
                    onClick: () => openInHost(win.id),
                  },
                  '↗',
                )
              : null,
            onCloseUnit
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: 'fm-icon-btn',
                    'data-fm-icon': 'close',
                    title: '关闭此并发单元',
                    'aria-label': '关闭此并发单元',
                    onPointerDown: (event) => event.stopPropagation(),
                    onClick: (event) => {
                      event.stopPropagation()
                      onCloseUnit()
                    },
                  },
                  '×',
                )
              : null,
          ),
      !hideWindowChrome && searchOpen && sessionId
        ? h(TurnSearchBar, {
            sessionId,
            turns: timelineTurns,
            hasMore: hasEarlierHistory,
            aiSearchEnabled: aiSearchEnabledPref,
            phaseChaptersEnabled: effectivePhaseChaptersEnabled,
            phases: sessionPhases,
            turnSummaryClient,
            onLoadEarlier: requestEarlier,
            onJumpToTurn: (turnItem, opts) => {
              if (turnItem && turnItem.anchorKey) {
                const targetSeq = Number(turnItem.seq) || 0
                if (opts && opts.fromSearch && targetSeq > 0) {
                  recordPreJumpReturn()
                }
                scrollToRowKey(turnItem.anchorKey, {
                  expandToFull: Boolean(opts && opts.expandToFull),
                  seq: targetSeq,
                  turn: Number(turnItem.turn) || 0,
                  smooth: true,
                })
              }
            },
            onClose: () => setSearchOpen(false),
          })
        : null,
      (() => {
        timelineHandlersRef.current = {
          onIncrementalCheck: () => phaseCtrl.checkIncremental(),
          onOpenOrganize: () => phaseCtrl.openOrganize('organize'),
          onCancelOrganize: () => phaseClient && phaseClient.cancelOrganize(sessionId).catch(() => {}),
          onOpenResegment: () => phaseCtrl.openOrganize('resegment'),
          onPhaseContextMenu: (d) => rowHandlersRef.current.onPhaseContextMenu(d),
          onShowPhaseRationale: (d) => rowHandlersRef.current.onShowPhaseRationale(d),
          onLoadEarlierChapter: (ph) => phaseCtrl.jumpChapter(ph),
          onSelectChapter: (ph) => phaseCtrl.jumpChapter(ph),
          onCommitEdit: (plan) => phaseCtrl.commitEdit(plan),
          onLoadEarlier: () => requestEarlier(),
          onResumeHistorySync: () =>
            setTimelineSyncState((prev) => ({
              sessionId,
              syncing: false,
              capped: false,
              failed: false,
              retryToken: (prev.sessionId === sessionId ? prev.retryToken : 0) + 1,
            })),
          onSelectTurn: (turnItem, isDrawer) => {
            if (turnItem && turnItem.anchorKey)
              scrollToRowKey(turnItem.anchorKey, {
                turn: Number(turnItem.turn) || 0,
                seq: Number(turnItem.seq) || 0,
                smooth: true,
                keepTimelineOpen: isDrawer ? keepTimelineOnJump : false,
              })
          },
          onToggleAutoCloseOnJump: (next) => setAutoCloseOnJump(Boolean(next)),
          onEditModeChange: (editing) => setDrawerEditMode(Boolean(editing)),
          onClose: () => setTimelineMode(false),
        }
        const renderTimelineElement = (isDrawer) =>
          h(TimelineView, {
            key: 'tl:' + sessionId,
            sessionId,
            turns: timelineTurns,
            hasMore: hasEarlierHistory,
            phaseChaptersEnabled: effectivePhaseChaptersEnabled,
            phases: sessionPhases,
            totalTurns: Math.max(
              loadedMaxTurn,
              sessionPhases.reduce((m, p) => Math.max(m, Number(p && p.endTurn) || 0), 0),
            ),
            loadedFromTurn: loadedMinTurn,
            loadedMinSeq: Number.isFinite(loadedMinSeq) ? loadedMinSeq : 0,
            staleLegacyCount: staleLegacyPhaseCount,
            organizeJob: sessionOrganizeJob,
            onIncrementalCheck:
              phaseClient && effectivePhaseChaptersEnabled ? stableTimelineHandlers.onIncrementalCheck : null,
            onOpenOrganize: phaseClient ? stableTimelineHandlers.onOpenOrganize : null,
            onCancelOrganize: phaseClient ? stableTimelineHandlers.onCancelOrganize : null,
            onOpenResegment: phaseClient ? stableTimelineHandlers.onOpenResegment : null,
            onPhaseContextMenu: effectivePhaseChaptersEnabled ? stableTimelineHandlers.onPhaseContextMenu : null,
            onShowPhaseRationale: effectivePhaseChaptersEnabled ? stableTimelineHandlers.onShowPhaseRationale : null,
            onLoadEarlierChapter: stableTimelineHandlers.onLoadEarlierChapter,
            onSelectChapter: stableTimelineHandlers.onSelectChapter,
            onCommitEdit: stableTimelineHandlers.onCommitEdit,
            onLoadEarlier: stableTimelineHandlers.onLoadEarlier,
            historySyncing: Boolean(timelineSyncState.sessionId === sessionId && timelineSyncState.syncing),
            historySyncCapped: Boolean(
              timelineSyncState.sessionId === sessionId && (timelineSyncState.capped || timelineSyncState.failed),
            ),
            onResumeHistorySync: stableTimelineHandlers.onResumeHistorySync,
            onSelectTurn: isDrawer
              ? stableTimelineHandlers.onSelectTurnDrawer
              : stableTimelineHandlers.onSelectTurnFull,
            drawerMode: isDrawer,
            drawerOpen: isDrawer ? drawerLayout.visible : true,
            drawerLayout: isDrawer ? drawerLayout.mode : undefined,
            activePhaseId: isDrawer ? readingAnchor.activePhaseId : '',
            activeTurn: isDrawer ? readingAnchor.activeTurn : 0,
            autoCloseOnJump: isDrawer ? autoCloseOnJump : false,
            onToggleAutoCloseOnJump: isDrawer ? stableTimelineHandlers.onToggleAutoCloseOnJump : null,
            onEditModeChange: isDrawer ? stableTimelineHandlers.onEditModeChange : null,
            onClose: isDrawer ? stableTimelineHandlers.onClose : null,
          })

        if (fullscreenTimeline) {
          return renderTimelineElement(false)
        }

        const flowShellEl = h(
          'div',
          { className: 'fm-ai-flow-shell', ref: flowShellRef },
          h('div', { className: 'fm-phase-veil-layer', ref: veilLayerRef, 'aria-hidden': 'true' }),
          h(
            'div',
            { className: 'fm-phase-sticky-slot', ref: stickySlotRef },
            stickyPhase && stickyPhase.phase && effectivePhaseChaptersEnabled
              ? (() => {
                  const sph = stickyPhase.phase
                  const smeta = PHASE_TYPES[sph.phaseType] || PHASE_TYPES.implement
                  return h(
                    'div',
                    {
                      className:
                        `fm-phase-sticky-bar fm-ph-type-${smeta.key}` + (stickyPhase.isAlt ? ' is-bar-right' : ''),
                      'data-phase-sticky': sph.phaseId || '',
                      title: '点击收起本章',
                      onClick: (ev) => {
                        if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation()
                        rowHandlersRef.current.onTogglePhaseCollapse(sph.phaseId, { source: 'sticky' })
                      },
                      onContextMenu: (ev) => {
                        if (ev && typeof ev.preventDefault === 'function') ev.preventDefault()
                        if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation()
                        rowHandlersRef.current.onPhaseContextMenu({
                          phase: sph,
                          source: 'waterfall',
                          x: ev ? ev.clientX : 160,
                          y: ev ? ev.clientY : 160,
                        })
                      },
                    },
                    h(
                      'div',
                      { className: 'fm-ph-title-group' },
                      h(
                        'span',
                        { className: 'fm-phase-cap-title', title: sph.title18 || '' },
                        sph.title18 || '未命名阶段',
                      ),
                      h('span', { className: `fm-ph-pill fm-ph-type-${smeta.key}` }, smeta.label),
                    ),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'fm-phase-icon-btn',
                        'data-phase-action': 'jump-head',
                        title: '回到本章顶部',
                        'aria-label': '回到本章顶部',
                        onClick: (ev) => {
                          if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation()
                          rowHandlersRef.current.onJumpToPhaseHeader(sph)
                        },
                      },
                      iconSvg(12, 1.6, h('path', { d: 'M8 12.5V4M4.3 7.5 8 3.8l3.7 3.7' })),
                    ),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'fm-phase-icon-btn',
                        'data-phase-action': 'rationale',
                        title: '查看分块依据',
                        'aria-label': '查看分块依据',
                        onClick: (ev) => {
                          if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation()
                          const rect =
                            ev && ev.currentTarget && typeof ev.currentTarget.getBoundingClientRect === 'function'
                              ? ev.currentTarget.getBoundingClientRect()
                              : null
                          rowHandlersRef.current.onShowPhaseRationale({
                            phase: sph,
                            source: 'waterfall',
                            x: rect ? rect.left - 240 : ev ? ev.clientX : 200,
                            y: rect ? rect.bottom + 6 : ev ? ev.clientY : 160,
                            anchorRect: rect
                              ? { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom }
                              : null,
                          })
                        },
                      },
                      infoCircleSvg(h),
                    ),
                  )
                })()
              : null,
          ),
          h(
            'div',
            {
              className: 'fm-ai-flow',
              'data-fm-custom-scroll': '1',
              ref: bindFlow,
            },
            inheritedPartition.hasInherited
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: 'fm-sidechat-inherited-bar' + (inheritedExpanded ? ' is-expanded' : ''),
                    'data-sidechat-inherited-toggle': '1',
                    'aria-expanded': inheritedExpanded ? 'true' : 'false',
                    onClick: toggleInheritedContext,
                  },
                  h('span', { className: 'fm-sidechat-inherited-line', 'aria-hidden': 'true' }),
                  h(
                    'span',
                    { className: 'fm-sidechat-inherited-label' },
                    inheritedExpanded
                      ? `收起已继承的 ${inheritedPartition.inheritedTurns} 轮上下文 ▴`
                      : `已继承上方 ${inheritedPartition.inheritedTurns} 轮上下文 ▾`,
                  ),
                  h('span', { className: 'fm-sidechat-inherited-line', 'aria-hidden': 'true' }),
                )
              : null,
            visibleDerivedRows.length === 0 && !live && !inheritedPartition.hasInherited
              ? h(
                  'div',
                  { className: 'fm-ai-empty' },
                  win.ai && win.ai.loading
                    ? '正在加载会话…'
                    : pureFloatMode
                      ? '正在连接顺便提问…'
                      : isDriveRootColdStart
                        ? '盘符无法作为工作区，请在文件夹中开始会话。'
                        : '在这个文件夹里开始对话',
                )
              : null,
            rowWindow.spacer.top > 0
              ? h('div', {
                  className: 'fm-ai-vspacer fm-ai-vspacer-top',
                  'aria-hidden': true,
                  style: { height: rowWindow.spacer.top + 'px', flex: '0 0 auto' },
                })
              : null,
            mountedRows.map((row) => {
              const isTurnBar = row.kind === 'turn-process'
              const isProcessGroup = row.kind === 'process' || row.kind === 'tool-group'
              const mountId = isProcessGroup ? resolveMountId(row) : row.key
              const hidden = isRowHiddenCombined(row)
              const tail = tailMounts.get(row.key)
              const tailCompactState = tail ? compactPlan.stateByTailKey.get(tail.key) || null : null
              const rowCompactSummary = compactPlan.compactByAnchorKey.get(row.key) || null
              const rowProps = {
                key: mountId,
                row,
                sessionId,
                cwd: sessionCwd,
                mathReady,
                pureFloatMode,
                phaseChaptersEnabled: effectivePhaseChaptersEnabled,
                isPhaseCut: isRowPhaseCut(row.turn, row.seq),
                onPhaseCut: effectivePhaseChaptersEnabled ? rowHandlers.onPhaseCut : null,
                onPhaseUncut: effectivePhaseChaptersEnabled ? rowHandlers.onPhaseUncut : null,
                onTogglePhaseCollapse: effectivePhaseChaptersEnabled ? rowHandlers.onTogglePhaseCollapse : null,
                onConfirmInlinePhase: effectivePhaseChaptersEnabled ? rowHandlers.onConfirmInlinePhase : null,
                onCancelInlinePhase: effectivePhaseChaptersEnabled ? rowHandlers.onCancelInlinePhase : null,
                onUpdateInlineTitle: effectivePhaseChaptersEnabled ? rowHandlers.onUpdateInlineTitle : null,
                onPhaseContextMenu: effectivePhaseChaptersEnabled ? rowHandlers.onPhaseContextMenu : null,
                onShowPhaseRationale: effectivePhaseChaptersEnabled ? rowHandlers.onShowPhaseRationale : null,
                onJumpToPhaseHeader: effectivePhaseChaptersEnabled ? rowHandlers.onJumpToPhaseHeader : null,
                onPreviewDiff: rowHandlers.onPreviewDiff,
                onPreviewCommitDiff: rowHandlers.onPreviewCommitDiff,
                onFork: !pureFloatMode && branchable(row) ? rowHandlers.onFork : null,
                onSidechat: !pureFloatMode && sessionId && onSidechatProp ? rowHandlers.onSidechat : null,
                onBringToMain: pureFloatMode && onBringToMainProp ? rowHandlers.onBringToMain : null,
                onApproval: rowHandlers.onApproval,
                onAnswer: rowHandlers.onAnswer,
                onPreviewFile: rowHandlers.onPreviewFile,
                onOpenFile: rowHandlers.onOpenFile,
                resolveFileMention: rowHandlers.resolveFileMention,
              }
              // Rows whose actions moved into the P0 turn tail drop their per-row
              // meta; untagged turns keep it (fail closed).
              if (row.kind === 'user') {
                rowProps.doubleClickCompactEnabled = doubleClickCompactPref
                rowProps.userPreferCompact = false
                rowProps.onToggleDoubleClickCompact = saveAiSettings ? rowHandlers.onToggleDoubleClickCompact : null
                rowProps.onExpandAllCompact = canContextExpandAllCompact ? rowHandlers.onExpandAllCompact : null
                rowProps.onCollapseAllCompact = canContextCollapseAllCompact ? rowHandlers.onCollapseAllCompact : null
                const userInfo = userDisplayByKey.get(row.key) || null
                if (userInfo) {
                  rowProps.userCanFold = true
                  rowProps.userFolded = userInfo.mode === 'folded'
                  rowProps.userPreviewText = userInfo.previewText
                  rowProps.userTotalChars = userInfo.totalChars
                  rowProps.compactSummary = userInfo.compactSummary
                  rowProps.compactLoading = userInfo.compactLoading
                  rowProps.compactState = userInfo.compactState
                  rowProps.onToggleUserFold = rowHandlers.onToggleUserFold
                  rowProps.onToggleCompact = sessionId && turnSummaryClient ? rowHandlers.onToggleCompact : null
                  if (userInfo.mode === 'compact' && compactImagesByKey.has(row.key)) {
                    rowProps.compactImages = compactImagesByKey.get(row.key)
                  }
                }
              }
              if (row.kind === 'assistant') {
                rowProps.doubleClickCompactEnabled = doubleClickCompactPref
                rowProps.onToggleDoubleClickCompact = saveAiSettings ? rowHandlers.onToggleDoubleClickCompact : null
                rowProps.onExpandAllCompact = canContextExpandAllCompact ? rowHandlers.onExpandAllCompact : null
                rowProps.onCollapseAllCompact = canContextCollapseAllCompact ? rowHandlers.onCollapseAllCompact : null
                const isActiveAssistantRow = Boolean(
                  (ai.busy || Boolean(live)) && (activeTurn <= 0 || Number(row.turn) >= activeTurn),
                )
                rowProps.showMeta = !turnTails.members.has(row.key) && !isActiveAssistantRow
                if (rowCompactSummary) {
                  rowProps.compactSummary = rowCompactSummary
                  rowProps.onToggleCompact = rowHandlers.onToggleCompact
                  if (compactImagesByKey.has(row.key)) {
                    rowProps.compactImages = compactImagesByKey.get(row.key)
                  }
                } else if (compactPlan.loadingByAnchorKey.has(row.key)) {
                  rowProps.compactLoading = compactPlan.loadingByAnchorKey.get(row.key) || true
                  rowProps.onToggleCompact = rowHandlers.onToggleCompact
                } else if (!pureFloatMode && sessionId && turnSummaryClient && tailByMemberKey.has(row.key)) {
                  const memberTail = tailByMemberKey.get(row.key)
                  const mText = String((memberTail && memberTail.text) || '')
                  if (mText) {
                    const mState = compactPlan.stateByTailKey.get(memberTail.key) || null
                    rowProps.onToggleCompact = rowHandlers.onToggleCompact
                    rowProps.compactTarget = {
                      seq: memberTail.seq,
                      turn: memberTail.turn || 0,
                      text: mText,
                      singleAssistantBlock: memberTail.singleAssistantBlock === true,
                      anchorKey: memberTail.lastTextAnchorKey || memberTail.anchorKey || row.key,
                      firstMemberKey:
                        Array.isArray(memberTail.memberKeys) && memberTail.memberKeys.length > 0
                          ? memberTail.memberKeys[0]
                          : memberTail.anchorKey || row.key,
                      canDoubleClickCollapse: Boolean(
                        (mState && mState.hasCache) || mText.length > AUTO_COMPRESS_MIN_CHARS,
                      ),
                    }
                  }
                }
                if (rowProps.showMeta && sessionId && turnSummaryClient) {
                  rowProps.onToggleCompact = rowHandlers.onToggleCompact
                  const seqNum = Number(row.seq) || 0
                  if (seqNum > 0) {
                    const rawBody = normalizeTurnText(
                      Array.isArray(row.blocks)
                        ? row.blocks
                            .filter((b) => b && b.type === 'text')
                            .map((b) => String(b.text || ''))
                            .join('\n\n')
                        : '',
                    )
                    if (rawBody) {
                      const entry = getSummaryForSession(seqNum, turnAnswerHash(rawBody, answerHashCache))
                      const hasCache = Boolean(entry && entry.status === 'ready' && entry.summary200)
                      const active = Boolean(hasCache && effectiveForcedSeqs.has(seqNum))
                      rowProps.compactState = {
                        active,
                        status: entry ? entry.status : 'idle',
                        error: (entry && entry.error) || '',
                        hasCache,
                      }
                      if (active) {
                        rowProps.compactSummary = {
                          seq: seqNum,
                          turn: row.turn || 0,
                          title22: entry.title22 || '',
                          summary200: entry.summary200,
                          fullText: rawBody,
                        }
                      } else if (entry && entry.status === 'loading' && effectiveForcedSeqs.has(seqNum)) {
                        rowProps.compactLoading = true
                      }
                    }
                  }
                }
                if (hasReasoningBlock(row)) {
                  rowProps.reasoningOpen = ds.openReasoning.has(row.key)
                  rowProps.onReasoningOpenChange = rowHandlers.onReasoningOpenChange
                }
              }
              if (isProcessGroup) {
                rowProps.mountId = mountId
                rowProps.processOpen = ds.openGroups.has(mountId)
                rowProps.openReasoningSig =
                  ds.openReasoning.size > 0 && Array.isArray(row.memberKeys)
                    ? row.memberKeys.filter((k) => ds.openReasoning.has(k)).join('\u0000')
                    : ''
                rowProps.onProcessOpenChange = rowHandlers.onProcessOpenChange
                rowProps.onReasoningOpenChange = rowHandlers.onReasoningOpenChange
              }
              if (isTurnBar) {
                rowProps.turnOpen = turnProcessOpen(row, effectiveFoldOverrides[row.turn])
                rowProps.processStartTime = turnStartTime(conv, row.turn, row.startTime)
                rowProps.processEndTime = turnEndTime(conv, row.turn, row.endTime)
                rowProps.onTurnToggle = rowHandlers.onTurnToggle
              }
              const frameRole =
                row.kind === 'phase-header'
                  ? 'header'
                  : row.kind === 'phase-footer'
                    ? 'footer'
                    : row.kind === 'phase-collapsed'
                      ? 'collapsed'
                      : row.kind === 'phase-seam'
                        ? 'seam'
                        : row.phaseFrame && row.phaseFrame.isBody
                          ? 'body'
                          : ''
              const frameType = (row.phase && row.phase.phaseType) || (row.phaseFrame && row.phaseFrame.phaseType) || ''
              const framePhaseId = (row.phase && row.phase.phaseId) || (row.phaseFrame && row.phaseFrame.phaseId) || ''
              const frameAlt = Boolean(row.isAlt || (row.phaseFrame && row.phaseFrame.isAlt))
              const isRowRunning = Boolean(
                row &&
                (row.live === true ||
                  row.status === 'running' ||
                  row.status === 'preparing' ||
                  (Array.isArray(row.rows) &&
                    row.rows.some((m) => m && (m.status === 'running' || m.status === 'preparing')))),
              )
              const isTailRunning = Boolean(
                tail &&
                (((ai.busy || Boolean(live)) && (activeTurn <= 0 || Number(tail.turn) >= activeTurn)) || isRowRunning),
              )
              return h(
                'div',
                {
                  key: 'v-' + mountId,
                  className:
                    'fm-ai-vitem' +
                    (jumpHighlightKey === row.key ? ' is-jump-highlight' : '') +
                    (frameRole ? ' is-phase-' + frameRole : '') +
                    (frameType ? ' fm-ph-type-' + frameType : '') +
                    (frameAlt ? ' is-bar-right' : ''),
                  'data-row-key': row.key,
                  'data-row-kind': row.kind,
                  'data-phase-frame': frameRole || undefined,
                  'data-phase-owner': framePhaseId || undefined,
                  'data-turn-process-hidden': hidden ? 'true' : undefined,
                  hidden: hidden || undefined,
                },
                h(rowsView.ConversationRow, rowProps),
                tail
                  ? h(rowsView.TurnTailRow, {
                      key: tail.key,
                      row: tail,
                      running: isTailRunning,
                      sessionId,
                      cwd: sessionCwd,
                      pureFloatMode,
                      phaseChaptersEnabled: effectivePhaseChaptersEnabled,
                      isPhaseCut: isRowPhaseCut(tail.turn, tail.seq),
                      onPhaseCut: effectivePhaseChaptersEnabled ? rowHandlers.onPhaseCut : null,
                      onPhaseUncut: effectivePhaseChaptersEnabled ? rowHandlers.onPhaseUncut : null,
                      alwaysReveal: tail.key === latestResponseTailKey,
                      compactState: tailCompactState,
                      onToggleCompact:
                        !pureFloatMode && sessionId && turnSummaryClient ? rowHandlers.onToggleCompact : null,
                      onSidechat: !pureFloatMode && sessionId && onSidechatProp ? rowHandlers.onSidechat : null,
                      onBringToMain: pureFloatMode && onBringToMainProp ? rowHandlers.onBringToMain : null,
                      onFork: !pureFloatMode && tail.forkSeq ? rowHandlers.onFork : null,
                      onPreviewFile: rowHandlers.onPreviewFile,
                      onPreviewDiff: rowHandlers.onPreviewDiff,
                      onPreviewCommitDiff: rowHandlers.onPreviewCommitDiff,
                      onChangedMeta: rowHandlers.onChangedMeta,
                      onOpenFile: rowHandlers.onOpenFile,
                      onRevealFile: rowHandlers.onRevealFile,
                      onShowInFiles: showInFiles ? rowHandlers.onShowInFiles : null,
                    })
                  : null,
              )
            }),
            rowWindow.spacer.bottom > 0
              ? h('div', {
                  className: 'fm-ai-vspacer fm-ai-vspacer-bottom',
                  'aria-hidden': true,
                  style: { height: rowWindow.spacer.bottom + 'px', flex: '0 0 auto' },
                })
              : null,
            live && (live.text || live.reasoning)
              ? h(
                  'div',
                  { className: 'fm-ai-row fm-ai-assistant' },
                  // The live reasoning is one concatenated string (no block
                  // boundaries yet, Host H1), so it renders as one running row.
                  live.reasoning
                    ? h(rowsView.ReasoningBlock, {
                        block: { type: 'reasoning', text: live.reasoning },
                        sessionId,
                        messageId: 'live:' + (live.turn || 'current'),
                        blockIndex: 0,
                        running: true,
                        controlledOpen:
                          (Number(live.turn) || activeTurn || 0) > 0 &&
                          ds.liveReasoningOpenTurn === (Number(live.turn) || activeTurn || 0),
                        onUserOpenChange: (nextOpen) => {
                          const liveTurnNum = Number(live.turn) || activeTurn || 0
                          if (nextOpen && liveTurnNum > 0) {
                            const existing = new Set()
                            for (const r of rows) {
                              if (hasReasoningBlock(r) && r.key) existing.add(r.key)
                            }
                            ds.seenReasoningAtLiveOpen = existing
                            ds.liveReasoningOpenTurn = liveTurnNum
                          } else {
                            ds.liveReasoningOpenTurn = 0
                            ds.seenReasoningAtLiveOpen = null
                          }
                          bumpDisclosureTick((v) => v + 1)
                        },
                      })
                    : null,
                  renderMarkdown
                    ? h(
                        'div',
                        { className: 'fm-ai-md fm-ai-live-md' },
                        renderMarkdown(live.text, {
                          sessionId,
                          messageId: 'live:' + (live.turn || 'current'),
                          blockIndex: 0,
                          cwd: sessionCwd,
                          onOpenFile: rowHandlers.onPreviewFile,
                          resolveFileMention: rowHandlers.resolveFileMention,
                          // The live tail is the only place a fence can still be
                          // open; mark it so the code block shows its streaming
                          // placeholder instead of nothing. Committed rows never
                          // pass this flag.
                          streaming: true,
                        }),
                      )
                    : h('div', { className: 'fm-ai-text' }, live.text),
                )
              : null,
            runningTail.visible && sessionId
              ? h(rowsView.RunningTail, {
                  key: 'fm-ai-running',
                  startTime: runningTail.startTime,
                  showDivider: showRunningDivider,
                })
              : null,
            ai.error ? h('div', { className: 'fm-ai-error' }, ai.error) : null,
            h('div', {
              key: 'fm-ai-tail-cushion',
              className: 'fm-ai-tail-cushion',
              ref: tailCushionElRef,
              'aria-hidden': 'true',
              style:
                tailCushionPx > 0
                  ? { display: 'block', height: tailCushionPx + 'px' }
                  : { display: 'none', height: '0px' },
            }),
            // A constant-height slot keeps the true-source scrollbar stable when
            // the button appears/disappears; only the button itself is conditional.
            h(
              'div',
              { key: 'fm-ai-jump-slot', className: 'fm-ai-jump-slot' },
              effectiveReturnJump
                ? h(
                    'button',
                    {
                      type: 'button',
                      className: 'fm-ai-return-jump',
                      'data-return-jump': '1',
                      title: '回到搜索跳转前的位置',
                      onClick: returnToPreJump,
                    },
                    '↩ 回到跳转前',
                  )
                : null,
              showJump
                ? h(
                    'button',
                    {
                      type: 'button',
                      className: 'fm-ai-jump',
                      'aria-label': '回到底部',
                      title: '回到底部',
                      onClick: () => {
                        clearAnchorGuard()
                        initialBottomRef.current.settled = true
                        initialBottomRef.current.restoredSaved = true
                        applyTailCushionPx(0)
                        if (scrollMemory && flowScrollKeyRef.current) {
                          scrollMemory.set(flowScrollKeyRef.current, { top: 0, pinned: true })
                        }
                        if (scrollToEnd) scrollToEnd(win.id, true)
                      },
                    },
                    primitives.renderIcon('chevron-down-outline', 16),
                  )
                : null,
            ),
          ),
          showScrollbar
            ? h(
                'div',
                {
                  className: 'fm-ai-vscroll',
                  ref: (el) => {
                    vscrollElRef.current = el
                    if (el) syncVscrollClasses()
                  },
                },
                h('div', {
                  className: 'fm-ai-vthumb',
                  style: { height: thumb.height, transform: 'translateY(' + thumb.top + 'px)' },
                  onPointerEnter: () => {
                    clearVscrollIdle()
                    vscrollStateRef.current.thumbHover = true
                    vscrollStateRef.current.visible = true
                    syncVscrollClasses()
                  },
                  onPointerLeave: () => {
                    vscrollStateRef.current.thumbHover = false
                    syncVscrollClasses()
                    armVscrollIdle()
                  },
                  onPointerDown: dragThumb,
                }),
              )
            : null,
        )

        if (!bookmarkDrawerEnabled) return flowShellEl

        return h(
          'div',
          {
            className:
              'fm-ai-workspace' +
              (drawerLayout.spineInsetReserved ? ' has-bm-spine' : '') +
              (drawerLayout.visible ? ' is-bm-open' : ''),
            'data-bm-layout': drawerLayout.mode,
            ref: workspaceRef,
          },
          drawerLayout.spineVisible
            ? h(BookmarkSpine, {
                phases: sessionPhases,
                turns: timelineTurns,
                activePhaseId: readingAnchor.activePhaseId,
                phaseChaptersEnabled: effectivePhaseChaptersEnabled,
                hydratingPhaseId: spineHydratingId,
                hoverState: setGlobalSpineCallout ? null : spineHoverState,
                calloutHoisted: Boolean(setGlobalSpineCallout),
                onHoverChange: stableSpineHandlers.onHoverChange,
                onPrewarmDrawer: prewarmOverlayChunk,
                onOpenDrawer: stableSpineHandlers.onOpenDrawer,
                onJumpChapter: stableSpineHandlers.onJumpChapter,
                onJumpOngoing: stableSpineHandlers.onJumpOngoing,
              })
            : null,
          drawerLayout.showScrim
            ? h('div', {
                className: 'fm-bm-scrim',
                'aria-hidden': 'true',
                onClick: () => setTimelineMode(false),
              })
            : null,
          h(
            'aside',
            {
              ref: drawerElRef,
              className:
                'fm-bm-drawer' +
                (drawerLayout.mode === 'docked' ? ' is-docked' : ' is-overlay') +
                (!drawerLayout.visible ? ' is-closed' : '') +
                (!drawerLayout.visible && drawerPresence.closing ? ' is-closing' : '') +
                (drawerLayout.editExpanded ? ' is-edit-expanded' : '') +
                (modeFlippedWhileClosed || drawerSplitDragging ? ' is-no-anim' : ''),
              'aria-label': '时间线书签大纲',
              'aria-hidden': drawerLayout.visible ? undefined : 'true',
              style: {
                width: drawerLayout.widthCss,
              },
              onTransitionEnd: () => {
                if (typeof syncStickyRef.current === 'function') syncStickyRef.current()
              },
            },
            drawerTimelineMounted ? renderTimelineElement(true) : null,
          ),
          drawerLayout.showSplitter
            ? h('div', {
                className: 'fm-bm-splitter' + (drawerSplitDragging ? ' is-dragging' : ''),
                role: 'separator',
                'aria-orientation': 'vertical',
                'aria-label': '拖动调整书签大纲宽度',
                onPointerDown: startDrawerSplitterDrag,
              })
            : null,
          flowShellEl,
        )
      })(),
      (compressToast && compressToast.count > 0) || diagToast
        ? h(
            'div',
            { key: 'fm-ai-panel-toast-stack', className: 'fm-ai-panel-toast-stack' },
            diagToast
              ? h(
                  'div',
                  {
                    key: 'fm-ai-diag-toast',
                    className: 'fm-ai-panel-toast is-error',
                    'data-diag-toast': '1',
                    role: 'status',
                    'aria-live': 'polite',
                  },
                  h('span', { className: 'fm-ai-panel-toast-text', title: diagToast.text }, diagToast.text),
                )
              : null,
            compressToast && compressToast.count > 0
              ? h(
                  'div',
                  {
                    key: 'fm-ai-panel-toast',
                    className: 'fm-ai-panel-toast',
                    role: 'status',
                    'aria-live': 'polite',
                  },
                  `已精简${compressToast.count}条消息`,
                )
              : null,
          )
        : null,
      nativePending
        ? h(
            'div',
            {
              className: 'fm-ai-interactive fm-ai-interactive-native',
              style: { display: 'flex', flexDirection: 'column', gap: '6px', padding: '8px 10px 10px' },
            },
            h(NativePendingCard, {
              key: nativePending.key || 'native-pending',
              pending: nativePending,
              onAnswered: onNativePendingAnswered,
            }),
          )
        : null,
      organizeModal && sessionId && PhaseOrganizeModal
        ? h(PhaseOrganizeModal, {
            organizeModal,
            sessionId,
            sessionPhases,
            effectivePhaseChaptersEnabled,
            setOrganizeModal,
            onSubmit: phaseCtrl.submitOrganize,
          })
        : null,
    )
  }

  if (!ErrorBoundary) {
    return { AiUnitView }
  }
  function GuardedAiUnitView(props) {
    const scope = 'ai-panel:' + String((props && props.win && props.win.id) || 'main')
    return h(ErrorBoundary, { scope }, h(AiUnitView, props))
  }
  return { AiUnitView: GuardedAiUnitView }
}

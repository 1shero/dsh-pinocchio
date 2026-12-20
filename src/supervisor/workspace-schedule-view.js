/**
 * Fantastical-grade Workspace Schedule Main View (`src/supervisor/workspace-schedule-view.js`).
 *
 * Layer 2 (`supervisor`), zero module-level mutable state, imports strictly inside `src/`.
 * Coordinates:
 * - 3-group floating glass toolbar (`< 今天 >`, `⇄` Transposed View toggle, Week `N天` pill,
 *   tooltip-only parallel breakdown, progressive narrow-window net-badge protection);
 * - Scroll-linked sidebar (`renderScheduleSidebar`) with dual-granularity Agenda (`block` | `message`),
 *   filter-aligned Mini-Month pips, hidden-weekday dimming, and 16-color + `#RRGGBB` custom picker;
 * - Standard Vertical Grid (multi-chapter composite cards, A1+ multi-message raw cards with
 *   `hideWeekMsgTime` & `showMessageBadge`, crisp single cards with Hover-Swap & hover tooltips)
 *   AND Transposed Split-Table Horizontal Waterfall (`createScheduleTransposedView`) with GPU FLIP/Veil;
 * - Anchored directional detail popover (`renderSchedulePopover`) with `#N` auto-scroll highlight,
 *   interactive DSH-OS file chips, on-demand LLM chaptering, and archive/unarchive;
 * - Host-level permanent exclusion & safe schedule-only cache reset modal (`createScheduleSettingsModal`);
 * - Zero-RPC in-window navigation cache, 15s visibility-gated polling, and layered `consumeEscape()`.
 */
import {
  SCHEDULE_MIN_BLOCK_PX,
  SCHEDULE_PHASE_TYPES,
  SCHEDULE_PX_PER_HOUR,
  buildCompositeLeftStripBackground,
  buildFilteredMonthPips,
  computeDurationStats,
  computeHoverTooltipPosition,
  computePopoverPosition,
  computeRequestWindowMs,
  filterScheduleBlocks,
  findNearestVisibleDate,
  formatDurationLabel,
  formatMinuteHHMM,
  formatRangeTitle,
  formatWeekdayZh,
  get3DayBucketEnd,
  getActiveWorkspaceIdsInWindow,
  getAgendaDates,
  getVisibleDates,
  getWeekdayOfIso,
  groupDayBlocksForGrid,
  makeFallbackMessage,
  matchMessageSegment,
  normalizeCustomHexColor,
  packDayBlocks,
  resolveBlockLabelPair,
  resolveBlockSessionLabel,
  resolveNextTempRevealedDates,
  resolveWsColorCss,
  scrubHighlightKey,
  shiftIsoDate,
  toLocalIsoDate,
} from './workspace-schedule-model.js'
import { DEFAULT_WORKSPACE_SCHEDULE_UI } from './workspace-schedule-state.js'
import { renderScheduleSidebar } from './workspace-schedule-sidebar.js'
import { renderSchedulePopover } from './workspace-schedule-popover.js'
import {
  animToggleClass,
  detectScheduleColorTheme,
  renderScheduleIcon,
  renderSwapLabel,
  useSlidingThumb,
} from './workspace-schedule-kit.js'
import { createScheduleTransposedView } from './workspace-schedule-transposed.js'
import { createScheduleSettingsModal } from './workspace-schedule-settings-modal.js'

const PHASE_LABEL_MAP = Object.freeze(
  SCHEDULE_PHASE_TYPES.reduce((acc, item) => {
    acc[item.key] = item.label
    return acc
  }, {}),
)
const WEEKDAY_TOGGLE_ORDER = Object.freeze([
  Object.freeze({ dow: 1, label: '一' }),
  Object.freeze({ dow: 2, label: '二' }),
  Object.freeze({ dow: 3, label: '三' }),
  Object.freeze({ dow: 4, label: '四' }),
  Object.freeze({ dow: 5, label: '五' }),
  Object.freeze({ dow: 6, label: '六' }),
  Object.freeze({ dow: 0, label: '日' }),
])
const DAY_START_NORMAL = 8 * 60
const DAY_END_NORMAL = 20 * 60
const POLL_INTERVAL_MS = 15000
const PARTIAL_CONTINUE_MS = 300
const PARTIAL_STALLED_MAX_MS = 2000
const MAX_PARTIAL_CONTINUATIONS = 30
const FIRST_PAINT_BUDGET_MS = 600
const STEADY_BUDGET_MS = 1500
const DOUBLE_CLICK_MS = 380
const AUTO_COLLAPSE_STAGE_PX = 760

function tzGmtLabel() {
  const offMin = -new Date().getTimezoneOffset()
  const sign = offMin >= 0 ? '+' : '-'
  const absH = Math.floor(Math.abs(offMin) / 60)
  return `GMT${sign}${absH}`
}

function isoYearMonth(iso) {
  const m = /^(\d{4})-(\d{2})-\d{2}$/.exec(String(iso || ''))
  if (!m) {
    const d = new Date()
    return { year: d.getFullYear(), month0: d.getMonth() }
  }
  return { year: Number(m[1]), month0: Number(m[2]) - 1 }
}

export function createWorkspaceScheduleView(deps = {}) {
  const h = deps.h
  const React = deps.React
  const rpc = typeof deps.rpc === 'function' ? deps.rpc : null
  const nowFn = typeof deps.now === 'function' ? deps.now : () => Date.now()
  const ScheduleTransposedView = createScheduleTransposedView({ h, React })
  const ScheduleSettingsModal = createScheduleSettingsModal({ h, React })

  // Factory-scoped closure handle for shell Escape priority cascade (zero module-level state).
  let currentEscapeHandler = null

  function consumeEscape() {
    if (typeof currentEscapeHandler === 'function') {
      return currentEscapeHandler() === true
    }
    return false
  }

  function WorkspaceScheduleView(props) {
    const snapshot = props.snapshot || {}
    const scheduleUi = Object.assign({}, DEFAULT_WORKSPACE_SCHEDULE_UI, props.scheduleUi || {})
    const onUpdateScheduleUi = typeof props.onUpdateScheduleUi === 'function' ? props.onUpdateScheduleUi : () => {}
    const onFocusWorkspace = typeof props.onFocusWorkspace === 'function' ? props.onFocusWorkspace : null
    const onJumpToSessionTurn = typeof props.onJumpToSessionTurn === 'function' ? props.onJumpToSessionTurn : null
    const onOpenSidechat = typeof props.onOpenSidechat === 'function' ? props.onOpenSidechat : null
    const onOpenSubagent = typeof props.onOpenSubagent === 'function' ? props.onOpenSubagent : null
    const onAttachRef = typeof props.onAttachRef === 'function' ? props.onAttachRef : null
    const onArchiveSession = typeof props.onArchiveSession === 'function' ? props.onArchiveSession : null
    const onUnarchiveSession = typeof props.onUnarchiveSession === 'function' ? props.onUnarchiveSession : null
    const onRefreshWorkspaces = typeof props.onRefreshWorkspaces === 'function' ? props.onRefreshWorkspaces : null
    const onOpenFile = typeof props.onOpenFile === 'function' ? props.onOpenFile : null
    const onFileContextMenu = typeof props.onFileContextMenu === 'function' ? props.onFileContextMenu : null

    const todayIso = toLocalIsoDate(nowFn())
    const todayYM = isoYearMonth(todayIso)

    const [anchorDate, setAnchorDate] = React.useState(todayIso)
    const [focusedDate, setFocusedDate] = React.useState(todayIso)
    const [miniYear, setMiniYear] = React.useState(todayYM.year)
    const [miniMonth, setMiniMonth] = React.useState(todayYM.month0)
    const [tempRevealedDates, setTempRevealedDates] = React.useState([])
    const [queryDraft, setQueryDraft] = React.useState('')
    const [query, setQuery] = React.useState('')
    const [visiblePhases, setVisiblePhases] = React.useState({})
    const [optionsOpen, setOptionsOpen] = React.useState(false)
    const [sortOpen, setSortOpen] = React.useState(false)
    const [swatchOpenFor, setSwatchOpenFor] = React.useState('')
    const [swatchAnchorTop, setSwatchAnchorTop] = React.useState(260)
    const [swatchHexDraft, setSwatchHexDraft] = React.useState('')
    const [swatchHexInvalid, setSwatchHexInvalid] = React.useState(false)
    const [settingsOpen, setSettingsOpen] = React.useState(false)
    const [hoveredGroupKey, setHoveredGroupKey] = React.useState('')
    const [unlockedScrollIds, setUnlockedScrollIds] = React.useState({})
    const [hoveredTip, setHoveredTip] = React.useState(null)
    const [stageWidth, setStageWidth] = React.useState(0)
    const [colorTheme, setColorTheme] = React.useState(() => detectScheduleColorTheme(null))
    const [gridAnim, setGridAnim] = React.useState({ dir: '', seq: 0 })
    const [miniAnim, setMiniAnim] = React.useState({ dir: '', seq: 0 })

    // Transposed View local UI state
    const [collapsedDays, setCollapsedDays] = React.useState({})
    const [expandedBlocks, setExpandedBlocks] = React.useState({})
    const [searchCollapsedBlocks, setSearchCollapsedBlocks] = React.useState({})
    const [scrubHighlights, setScrubHighlights] = React.useState({})
    const [tpScrollTarget, setTpScrollTarget] = React.useState(null)

    // Detail popover state
    const [selectedBlockId, setSelectedBlockId] = React.useState('')
    const [selectedMsgIndex, setSelectedMsgIndex] = React.useState(0)
    const [popoverPos, setPopoverPos] = React.useState(null)
    const [popoverDragged, setPopoverDragged] = React.useState(false)
    const [detailState, setDetailState] = React.useState({ blockId: '', data: null, loading: false, error: '' })
    const [organizeJob, setOrganizeJob] = React.useState(null)
    const [copiedFile, setCopiedFile] = React.useState('')
    const [localRefreshSeq, setLocalRefreshSeq] = React.useState(0)

    // Schedule data state
    const [scheduleData, setScheduleData] = React.useState(() =>
      snapshot.scheduleFixture
        ? snapshot.scheduleFixture
        : {
            ok: true,
            available: true,
            disabled: false,
            partial: false,
            syncedCount: 0,
            totalCandidates: 0,
            workspaces: [],
            blocks: [],
            monthPips: {},
            hideInternalByDefault: true,
            revision: 0,
          },
    )
    const [loading, setLoading] = React.useState(false)
    const [loadError, setLoadError] = React.useState('')

    // Refs (zero module-level mutable state)
    const stageRef = React.useRef(null)
    const calScrollRef = React.useRef(null)
    const agendaScrollRef = React.useRef(null)
    const popBodyRef = React.useRef(null)
    const swatchHexInputRef = React.useRef(null)
    const prevSwatchTargetRef = React.useRef('')
    const spanSegRef = React.useRef(null)
    const spanThumbRef = React.useRef(null)
    const colorSegRef = React.useRef(null)
    const colorThumbRef = React.useRef(null)
    const dockSegRef = React.useRef(null)
    const dockThumbRef = React.useRef(null)
    const gapSegRef = React.useRef(null)
    const gapThumbRef = React.useRef(null)
    const labelSegRef = React.useRef(null)
    const labelThumbRef = React.useRef(null)
    const hoverTipRef = React.useRef(null)
    const hoverTipPosRef = React.useRef({ left: 0, top: 0 })
    const scrubTipRef = React.useRef(null)
    const loadedEnvelopeRef = React.useRef(null)
    const reqSeqRef = React.useRef(0)
    const inFlightFetchRef = React.useRef(false)
    const detailReqSeqRef = React.useRef(0)
    const orgReqSeqRef = React.useRef(0)
    const selectedBlockAnchorRef = React.useRef(null)
    const composingRef = React.useRef(false)
    const lastBlockClickRef = React.useRef({ id: '', ts: 0 })
    const programmaticAgendaScrollUntilRef = React.useRef(0)
    const programmaticGridScrollUntilRef = React.useRef(0)
    const pendingAgendaScrollRef = React.useRef({ iso: todayIso, subOffset: 0, guardMs: 240 })
    const stickyAgendaTargetRef = React.useRef({
      iso: todayIso,
      subOffset: 0,
      monthKey: `${todayYM.year}-${todayYM.month0}`,
      settleOnNextLayout: false,
    })
    const lastAgendaLayoutKeyRef = React.useRef('')
    const suppressStageClickUntilRef = React.useRef(0)
    const popDragCleanupRef = React.useRef(null)
    const partialTimerRef = React.useRef(null)
    const orgPollTimerRef = React.useRef(null)
    const copyTimerRef = React.useRef(null)

    const getStageRect = () =>
      stageRef.current && typeof stageRef.current.getBoundingClientRect === 'function'
        ? stageRef.current.getBoundingClientRect()
        : { left: 0, top: 0, width: 1000, height: 680 }

    const effectiveData = snapshot.scheduleFixture ? snapshot.scheduleFixture : scheduleData
    const isWeekSpan = scheduleUi.span === 'week'
    const isTransposed = scheduleUi.layoutMode === 'transposed'
    const blockLabelMode = scheduleUi.blockLabelMode === 'workspace' ? 'workspace' : 'session'
    const showMessageBadge = scheduleUi.showMessageBadge !== false
    const hideWeekMsgTime = scheduleUi.hideWeekMsgTime !== false
    const hiddenWeekdays = Array.isArray(scheduleUi.hiddenWeekdays) ? scheduleUi.hiddenWeekdays : []
    const hiddenWeekdaySet = React.useMemo(() => new Set(hiddenWeekdays), [hiddenWeekdays.join(',')])
    const tempRevealedSet = React.useMemo(() => new Set(tempRevealedDates), [tempRevealedDates.join(',')])

    const visibleDates = getVisibleDates(anchorDate, scheduleUi.span, todayIso, {
      hiddenWeekdays: isWeekSpan ? hiddenWeekdays : [],
      tempRevealedDates: isWeekSpan ? tempRevealedDates : [],
    })
    const visibleDatesKey = visibleDates.join(',')
    const hiddenWorkspaceIds = Array.isArray(scheduleUi.hiddenWorkspaceIds) ? scheduleUi.hiddenWorkspaceIds : []
    const visibleWorkspaces = React.useMemo(() => {
      const map = {}
      for (const wid of hiddenWorkspaceIds) {
        if (wid) map[wid] = false
      }
      return map
    }, [hiddenWorkspaceIds.join(',')])

    // Effective `includeInternal` when `scheduleUi.includeInternal === null` follows Host default
    const effectiveIncludeInternal =
      typeof scheduleUi.includeInternal === 'boolean'
        ? scheduleUi.includeInternal
        : effectiveData && effectiveData.hideInternalByDefault === false

    // Sidebar collapse: null follows stage width (<760px auto-collapses)
    const sideCollapsed =
      scheduleUi.sideCollapsed === null
        ? stageWidth > 0 && stageWidth < AUTO_COLLAPSE_STAGE_PX
        : scheduleUi.sideCollapsed === true

    useSlidingThumb(React, spanSegRef, spanThumbRef, scheduleUi.span || '3day')
    useSlidingThumb(React, colorSegRef, colorThumbRef, scheduleUi.colorMode || 'workspace')
    useSlidingThumb(React, dockSegRef, dockThumbRef, scheduleUi.sideTab || 'agenda', sideCollapsed ? 'c' : 'o')
    useSlidingThumb(React, gapSegRef, gapThumbRef, String(scheduleUi.gapMinutes || 30), optionsOpen ? 'open' : 'closed')
    useSlidingThumb(React, labelSegRef, labelThumbRef, blockLabelMode, optionsOpen ? 'open' : 'closed')

    const triggerGridAnim = (dir) => {
      if (!dir) return
      setGridAnim((prev) => ({ dir, seq: (prev ? prev.seq : 0) + 1 }))
    }

    const triggerMiniAnim = (dir) => {
      if (!dir) return
      setMiniAnim((prev) => ({ dir, seq: (prev ? prev.seq : 0) + 1 }))
    }

    const patchUi = (partial) => {
      onUpdateScheduleUi(Object.assign({}, scheduleUi, partial))
    }

    const dismissDetailPopover = () => {
      setSelectedBlockId('')
      setSelectedMsgIndex(0)
      selectedBlockAnchorRef.current = null
      setPopoverPos(null)
      setPopoverDragged(false)
      setHoveredTip(null)
      setDetailState({ blockId: '', data: null, loading: false, error: '' })
      setOrganizeJob(null)
      orgReqSeqRef.current += 1
      lastBlockClickRef.current = { id: '', ts: 0 }
      if (orgPollTimerRef.current) {
        clearTimeout(orgPollTimerRef.current)
        orgPollTimerRef.current = null
      }
    }

    // Track DSH-OS light/dark color scheme for WCAG contrast clamping of custom hex colors
    React.useEffect(() => {
      if (typeof window === 'undefined' || typeof document === 'undefined') return undefined
      const syncTheme = () => {
        const next = detectScheduleColorTheme(stageRef.current)
        setColorTheme((prev) => (prev === next ? prev : next))
      }
      syncTheme()
      const mo = typeof MutationObserver === 'function' ? new MutationObserver(syncTheme) : null
      if (mo) {
        const obsOpts = {
          attributes: true,
          attributeFilter: ['class', 'data-theme', 'data-fm-color-scheme', 'data-fm-appearance'],
        }
        mo.observe(document.documentElement, obsOpts)
        if (document.body) {
          mo.observe(document.body, obsOpts)
        }
        const fmRoot =
          (stageRef.current &&
            typeof stageRef.current.closest === 'function' &&
            stageRef.current.closest('.fm-root')) ||
          (typeof document.querySelector === 'function' ? document.querySelector('.fm-root') : null)
        if (fmRoot && fmRoot !== document.documentElement && fmRoot !== document.body) {
          mo.observe(fmRoot, obsOpts)
        }
      }
      return () => {
        if (mo) mo.disconnect()
      }
    }, [])

    // Auto-reset unlocked multi-card scroll & scrub highlights when leaving visible date bucket
    React.useEffect(() => {
      setUnlockedScrollIds((prev) => (Object.keys(prev).length > 0 ? {} : prev))
      setHoveredTip(null)
      setScrubHighlights((prev) => (Object.keys(prev).length > 0 ? {} : prev))
    }, [visibleDatesKey, scheduleUi.span, scheduleUi.layoutMode])

    // Auto-scroll detail popover to highlighted `#N` row
    React.useEffect(() => {
      if (!selectedBlockId || selectedMsgIndex <= 0) return
      const body = popBodyRef.current
      if (!body || typeof body.querySelector !== 'function') return
      const target = body.querySelector(`[data-fm-sched-turn-idx="${selectedMsgIndex}"]`)
      if (target && typeof target.scrollIntoView === 'function') {
        target.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
      }
    }, [selectedBlockId, selectedMsgIndex, detailState.data && detailState.data.turns && detailState.data.turns.length])

    // Cleanup Escape handler, listeners, and timers on unmount
    React.useEffect(
      () => () => {
        currentEscapeHandler = null
        if (typeof popDragCleanupRef.current === 'function') popDragCleanupRef.current()
        if (partialTimerRef.current) clearTimeout(partialTimerRef.current)
        if (orgPollTimerRef.current) clearTimeout(orgPollTimerRef.current)
        if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
      },
      [],
    )

    // Observe stage width so `sideCollapsed === null` auto-collapses under 760px
    React.useEffect(() => {
      const el = stageRef.current
      if (!el || typeof window === 'undefined') return undefined
      const sync = () => {
        const w = Math.round(Number(el.clientWidth) || 0)
        if (w > 0) setStageWidth((prev) => (prev === w ? prev : w))
      }
      sync()
      if (typeof ResizeObserver === 'function') {
        const ro = new ResizeObserver(sync)
        ro.observe(el)
        return () => ro.disconnect()
      }
      window.addEventListener('resize', sync)
      return () => window.removeEventListener('resize', sync)
    }, [])

    // Fetch Host schedule data (with zero-RPC in-window navigation cache)
    const hostParamsKey = [
      scheduleUi.gapMinutes,
      scheduleUi.includeArchived ? 1 : 0,
      scheduleUi.hideShortBlocks ? 1 : 0,
      scheduleUi.includeSidechat ? 1 : 0,
      scheduleUi.includeSubagent ? 1 : 0,
      scheduleUi.includeInternal === null ? 'auto' : scheduleUi.includeInternal ? 1 : 0,
      props.refreshToken || 0,
      localRefreshSeq,
    ].join('|')

    React.useEffect(() => {
      if (snapshot.scheduleFixture || !rpc) return undefined
      let disposed = false
      let partialAttempts = 0
      let prevSynced = -1
      const win = computeRequestWindowMs(visibleDates, miniYear, miniMonth)

      // Zero-RPC in-window view switching: if the already-loaded complete envelope covers
      // this view window with identical Host params, skip the immediate RPC (15s poll still runs).
      const prevEnv = loadedEnvelopeRef.current
      const coveredInWindow = Boolean(
        prevEnv &&
        prevEnv.paramsKey === hostParamsKey &&
        !prevEnv.partial &&
        win.rangeStartMs >= prevEnv.scanStartMs &&
        win.rangeEndMs <= prevEnv.scanEndMs &&
        win.monthStartMs >= prevEnv.scanStartMs &&
        win.monthEndMs <= prevEnv.scanEndMs,
      )

      let firstFetch = true
      const fetchOnce = () => {
        if (disposed) return
        if (partialTimerRef.current) {
          clearTimeout(partialTimerRef.current)
          partialTimerRef.current = null
        }
        const seq = reqSeqRef.current + 1
        reqSeqRef.current = seq
        inFlightFetchRef.current = true
        const requestBudgetMs = firstFetch ? FIRST_PAINT_BUDGET_MS : STEADY_BUDGET_MS
        firstFetch = false
        setLoading(true)
        Promise.resolve(
          rpc('workspaceSchedule', {
            rangeStartMs: win.rangeStartMs,
            rangeEndMs: win.rangeEndMs,
            monthStartMs: win.monthStartMs,
            monthEndMs: win.monthEndMs,
            tzOffsetMin: win.tzOffsetMin,
            gapMinutes: scheduleUi.gapMinutes,
            includeArchived: scheduleUi.includeArchived,
            hideShortBlocks: scheduleUi.hideShortBlocks,
            includeSidechat: scheduleUi.includeSidechat,
            includeSubagent: scheduleUi.includeSubagent,
            includeInternal: scheduleUi.includeInternal,
            budgetMs: requestBudgetMs,
          }),
        )
          .then((res) => {
            if (seq === reqSeqRef.current) inFlightFetchRef.current = false
            if (disposed || seq !== reqSeqRef.current) return
            setLoading(false)
            setLoadError('')
            if (res && typeof res === 'object') {
              loadedEnvelopeRef.current = {
                paramsKey: hostParamsKey,
                scanStartMs: Math.min(win.rangeStartMs, win.monthStartMs),
                scanEndMs: Math.max(win.rangeEndMs, win.monthEndMs),
                partial: res.partial === true,
              }
              if (res.partial !== true && stickyAgendaTargetRef.current) {
                stickyAgendaTargetRef.current = Object.assign({}, stickyAgendaTargetRef.current, {
                  settleOnNextLayout: true,
                })
              }
              setScheduleData(res)
              const curSynced = Number(res.syncedCount) || 0
              if (res.partial === true && partialAttempts < MAX_PARTIAL_CONTINUATIONS) {
                let nextDelayMs = PARTIAL_CONTINUE_MS
                if (curSynced > prevSynced) {
                  prevSynced = curSynced
                  partialAttempts = 0
                } else {
                  partialAttempts += 1
                  nextDelayMs = Math.min(PARTIAL_STALLED_MAX_MS, PARTIAL_CONTINUE_MS * (partialAttempts + 1))
                }
                if (partialTimerRef.current) clearTimeout(partialTimerRef.current)
                partialTimerRef.current = setTimeout(() => {
                  partialTimerRef.current = null
                  fetchOnce()
                }, nextDelayMs)
              }
            }
          })
          .catch((err) => {
            if (seq === reqSeqRef.current) inFlightFetchRef.current = false
            if (!disposed && seq === reqSeqRef.current) {
              setLoading(false)
              setLoadError(String((err && err.message) || err || '加载日程失败').slice(0, 160))
            }
          })
      }

      if (!coveredInWindow) {
        fetchOnce()
      }

      const timer =
        typeof setInterval === 'function'
          ? setInterval(() => {
              if (typeof document !== 'undefined' && document.hidden) return
              if (inFlightFetchRef.current) return
              fetchOnce()
            }, POLL_INTERVAL_MS)
          : null

      return () => {
        disposed = true
        inFlightFetchRef.current = false
        if (partialTimerRef.current) {
          clearTimeout(partialTimerRef.current)
          partialTimerRef.current = null
        }
        if (timer) clearInterval(timer)
      }
    }, [visibleDatesKey, miniYear, miniMonth, hostParamsKey])

    // Sync custom color hex draft whenever swatch popover opens or target color changes
    const allWorkspaces = Array.isArray(effectiveData.workspaces) ? effectiveData.workspaces : []
    const wsByIdForSwatch = React.useMemo(() => new Map(allWorkspaces.map((w) => [w.id, w])), [allWorkspaces])
    const activeSwatchWs = swatchOpenFor ? wsByIdForSwatch.get(swatchOpenFor) || null : null
    const activeSwatchPreview = activeSwatchWs
      ? resolveWsColorCss(activeSwatchWs, scheduleUi.wsColorMap, colorTheme).hexPreview
      : ''

    React.useEffect(() => {
      const targetChanged = prevSwatchTargetRef.current !== swatchOpenFor
      prevSwatchTargetRef.current = swatchOpenFor
      const isFocused =
        typeof document !== 'undefined' &&
        swatchHexInputRef.current !== null &&
        document.activeElement === swatchHexInputRef.current
      if (targetChanged || !isFocused) {
        setSwatchHexDraft(activeSwatchPreview)
        setSwatchHexInvalid(false)
      }
    }, [swatchOpenFor, activeSwatchPreview])

    // Scroll sidebar agenda cleanly to target date
    const scrollAgendaToDate = (iso, { subOffset = 0, guardMs = 240 } = {}) => {
      const el = agendaScrollRef.current
      if (!el || typeof el.querySelector !== 'function') return false
      const grp = el.querySelector(`[data-fm-sched-date="${iso}"]`)
      if (!grp) return false
      programmaticAgendaScrollUntilRef.current = nowFn() + guardMs
      el.scrollTop = Math.max(0, grp.offsetTop + Math.max(0, Number(subOffset) || 0))
      return true
    }

    const requestAgendaScroll = (iso, { willChangeMonth = false, subOffset = 0, guardMs = 240 } = {}) => {
      pendingAgendaScrollRef.current = { iso, subOffset, guardMs }
      if (willChangeMonth) {
        const ym = isoYearMonth(iso)
        stickyAgendaTargetRef.current = {
          iso,
          subOffset,
          monthKey: `${ym.year}-${ym.month0}`,
          settleOnNextLayout: false,
        }
      } else {
        stickyAgendaTargetRef.current = null
      }
      if (!willChangeMonth && scrollAgendaToDate(iso, { subOffset, guardMs })) {
        pendingAgendaScrollRef.current = null
      }
    }

    const stepMiniMonth = (delta) => {
      const total = miniYear * 12 + miniMonth + delta
      const nextYear = Math.floor(total / 12)
      const nextMonth = ((total % 12) + 12) % 12
      const targetIso =
        todayYM.year === nextYear && todayYM.month0 === nextMonth
          ? todayIso
          : `${nextYear}-${String(nextMonth + 1).padStart(2, '0')}-01`
      pendingAgendaScrollRef.current = { iso: targetIso, subOffset: 0, guardMs: 250 }
      stickyAgendaTargetRef.current = {
        iso: targetIso,
        subOffset: 0,
        monthKey: `${nextYear}-${nextMonth}`,
        settleOnNextLayout: false,
      }
      triggerMiniAnim(delta > 0 ? 'next' : 'prev')
      setMiniYear(nextYear)
      setMiniMonth(nextMonth)
    }

    // Focus a date (from mini-month, toolbar nav, or day header)
    const navigateToDate = (iso, { syncAgenda = true, fadeIfSameWindow = false, allowReveal = true } = {}) => {
      dismissDetailPopover()
      const nextTemp = resolveNextTempRevealedDates({
        current: tempRevealedDates,
        anchorDate,
        targetIso: iso,
        span: scheduleUi.span,
        hiddenWeekdays: hiddenWeekdaySet,
        allowReveal,
      })
      setTempRevealedDates(nextTemp)
      if (!visibleDates.includes(iso)) {
        const lastVisible = visibleDates[visibleDates.length - 1] || ''
        triggerGridAnim(iso > lastVisible ? 'next' : 'prev')
      } else if (fadeIfSameWindow) {
        triggerGridAnim('fade')
      }
      setFocusedDate(iso)
      setAnchorDate(scheduleUi.span === '3day' ? get3DayBucketEnd(iso, todayIso) : iso)
      if (isTransposed) {
        setTpScrollTarget((prev) => ({ seq: (prev ? prev.seq : 0) + 1, dayIso: iso }))
      }
      const ym = isoYearMonth(iso)
      const curTotal = miniYear * 12 + miniMonth
      const nextTotal = ym.year * 12 + ym.month0
      const willChangeMonth = nextTotal !== curTotal
      if (willChangeMonth) triggerMiniAnim(nextTotal > curTotal ? 'next' : 'prev')
      setMiniYear(ym.year)
      setMiniMonth(ym.month0)
      if (syncAgenda) requestAgendaScroll(iso, { willChangeMonth })
    }

    const stepRange = (dir) => {
      const delta = scheduleUi.span === 'day' ? dir : scheduleUi.span === 'week' ? dir * 7 : dir * 3
      const next = shiftIsoDate(anchorDate, delta)
      const nextAnchor = scheduleUi.span === '3day' ? get3DayBucketEnd(next, todayIso) : next
      const nextDates = getVisibleDates(nextAnchor, scheduleUi.span, todayIso, {
        hiddenWeekdays: isWeekSpan ? hiddenWeekdays : [],
        tempRevealedDates: [],
      })
      const nextFocus = dir > 0 ? nextDates[0] : nextDates[nextDates.length - 1]
      dismissDetailPopover()
      setTempRevealedDates([])
      triggerGridAnim(dir > 0 ? 'next' : 'prev')
      setAnchorDate(nextAnchor)
      setFocusedDate(nextFocus)
      const ym = isoYearMonth(nextFocus)
      const curTotal = miniYear * 12 + miniMonth
      const nextTotal = ym.year * 12 + ym.month0
      const willChangeMonth = nextTotal !== curTotal
      if (willChangeMonth) triggerMiniAnim(nextTotal > curTotal ? 'next' : 'prev')
      setMiniYear(ym.year)
      setMiniMonth(ym.month0)
      requestAgendaScroll(nextFocus, { willChangeMonth })
    }

    // Disabled / degraded state when pinocchio-workspace-manager component is off
    if (effectiveData && (effectiveData.disabled === true || effectiveData.available === false)) {
      return h(
        'div',
        { className: 'fm-sched-stage fm-sched-disabled', 'data-fm-wm-schedule': '1' },
        h(
          'div',
          { className: 'fm-sched-disabled-card' },
          h('div', { className: 'fm-sched-disabled-title' }, '工作日程暂不可用'),
          h('div', { className: 'fm-sched-disabled-desc' }, '工作区管理组件已关闭或 Host 日程服务未就绪。'),
        ),
      )
    }

    const allBlocks = Array.isArray(effectiveData.blocks) ? effectiveData.blocks : []
    const workspaces = allWorkspaces
    const wsById = wsByIdForSwatch

    const baseFilters = {
      visibleDates,
      visibleWorkspaces,
      visiblePhases,
      includeArchived: scheduleUi.includeArchived,
      hideShortBlocks: scheduleUi.hideShortBlocks,
      query,
    }

    // Active workspaces in visible window computed STRICTLY BEFORE workspace checkbox filtering
    const activeWorkspaceIds = getActiveWorkspaceIdsInWindow(allBlocks, baseFilters)

    // Visible blocks in current day / 3-day / week window
    const windowBlocks = filterScheduleBlocks(allBlocks, baseFilters)
    const windowStats = computeDurationStats(windowBlocks)

    // Filtered Mini-Month pips strictly aligned with active workspace/phase/search/archive/short filters
    const filteredMonthPips = React.useMemo(() => {
      if (allBlocks.length > 0) {
        return buildFilteredMonthPips(allBlocks, baseFilters)
      }
      return effectiveData.monthPips || {}
    }, [
      allBlocks,
      effectiveData.monthPips,
      visibleWorkspaces,
      visiblePhases,
      scheduleUi.includeArchived,
      scheduleUi.hideShortBlocks,
      query,
    ])

    // Per-workspace net duration in current window (for Filter pane labels)
    const wsBlocksById = new Map()
    for (const b of filterScheduleBlocks(
      allBlocks,
      Object.assign({}, baseFilters, { ignoreWorkspaceVisibility: true }),
    )) {
      if (!wsBlocksById.has(b.workspaceId)) wsBlocksById.set(b.workspaceId, [])
      wsBlocksById.get(b.workspaceId).push(b)
    }
    const wsDurationById = new Map()
    for (const [wid, list] of wsBlocksById.entries()) {
      wsDurationById.set(wid, computeDurationStats(list).netMinutes)
    }

    // Per-phase block counts in current window
    const phaseCountsByType = new Map()
    for (const b of filterScheduleBlocks(allBlocks, Object.assign({}, baseFilters, { visiblePhases: null }))) {
      const pt = b.phaseType || 'none'
      phaseCountsByType.set(pt, (phaseCountsByType.get(pt) || 0) + 1)
    }

    // Agenda list covers buffered range (-21d .. +35d around miniMonth) union visibleDates
    const agendaDates = getAgendaDates(miniYear, miniMonth, visibleDates)
    const agendaDatesKey = `${agendaDates[0] || ''}:${agendaDates[agendaDates.length - 1] || ''}`

    const agendaFilteredBlocks = filterScheduleBlocks(
      allBlocks,
      Object.assign({}, baseFilters, { visibleDates: agendaDates }),
    )
    const agendaBlocksByDate = new Map()
    for (const b of agendaFilteredBlocks) {
      if (!agendaBlocksByDate.has(b.date)) agendaBlocksByDate.set(b.date, [])
      agendaBlocksByDate.get(b.date).push(b)
    }
    for (const list of agendaBlocksByDate.values()) {
      list.sort((a, b) => a.startMin - b.startMin || a.endMin - b.endMin)
    }

    // Flush deferred agenda scroll synchronously before paint after React commits month/tab changes
    const agendaLayoutKey = `${agendaDatesKey}|${Number(effectiveData.revision) || 0}|${agendaFilteredBlocks.length}|${scheduleUi.agendaGranularity || 'block'}`
    const useIsoLayoutEffect = React.useLayoutEffect || React.useEffect
    useIsoLayoutEffect(() => {
      if (scheduleUi.sideTab !== 'agenda') return
      const prevLayoutKey = lastAgendaLayoutKeyRef.current
      lastAgendaLayoutKeyRef.current = agendaLayoutKey
      const pending = pendingAgendaScrollRef.current
      if (pending && pending.iso && scrollAgendaToDate(pending.iso, pending)) {
        pendingAgendaScrollRef.current = null
        return
      }
      const sticky = stickyAgendaTargetRef.current
      if (sticky && sticky.iso && sticky.monthKey === `${miniYear}-${miniMonth}` && prevLayoutKey !== agendaLayoutKey) {
        if (scrollAgendaToDate(sticky.iso, { subOffset: sticky.subOffset || 0, guardMs: 120 })) {
          if (sticky.settleOnNextLayout) stickyAgendaTargetRef.current = null
        }
      }
    }, [agendaLayoutKey, scheduleUi.sideTab])

    // Night activity detection (blocks outside 08:00-20:00 when !showNight)
    const nightBlocks = windowBlocks.filter((b) => b.startMin < DAY_START_NORMAL || b.endMin > DAY_END_NORMAL)
    const showNightBanner = !scheduleUi.showNight && nightBlocks.length > 0
    const startHour = scheduleUi.showNight ? 0 : 8
    const endHour = scheduleUi.showNight ? 24 : 20
    const totalHours = endHour - startHour
    const gridHeightPx = totalHours * SCHEDULE_PX_PER_HOUR

    // Re-bind selectedBlock cleanly across raw->phase or gapMinutes id changes
    const anchor = selectedBlockAnchorRef.current
    const selectedBlock = selectedBlockId
      ? allBlocks.find((b) => b.id === selectedBlockId) ||
        (anchor &&
          allBlocks.find(
            (b) => b.sessionId === anchor.sessionId && b.endSeq >= anchor.startSeq && b.startSeq <= anchor.endSeq,
          )) ||
        null
      : null
    const effectiveSelectedId = selectedBlock ? selectedBlock.id : ''

    // Register Escape handler in strict priority order
    currentEscapeHandler = () => {
      if (settingsOpen) {
        setSettingsOpen(false)
        return true
      }
      if (optionsOpen || sortOpen || swatchOpenFor) {
        setOptionsOpen(false)
        setSortOpen(false)
        setSwatchOpenFor('')
        return true
      }
      if (effectiveSelectedId) {
        dismissDetailPopover()
        return true
      }
      return false
    }

    const openPrimarySession = (block, msgIndex = 0) => {
      if (!block) return
      if (block.isSidechat && onOpenSidechat) {
        onOpenSidechat({
          sessionId: block.sessionId,
          parentSessionId: (block.forkInfo && block.forkInfo.parentSessionId) || '',
          workspacePath: block.workspacePath,
          title: block.sessionTitle || block.title,
        })
        return
      }
      if (block.isSubagent && onOpenSubagent) {
        onOpenSubagent(block.sessionId)
        return
      }
      if (onJumpToSessionTurn) {
        const idxNum = Math.max(0, Math.floor(Number(msgIndex) || 0))
        const msgs = Array.isArray(block.messages) ? block.messages : []
        const targetMsg = idxNum > 0 ? msgs.find((m, i) => (m && (m.index || i + 1)) === idxNum) || null : null
        onJumpToSessionTurn({
          workspacePath: block.workspacePath,
          sessionId: block.sessionId,
          targetTurn: (targetMsg && targetMsg.turn) || block.firstTurn || 1,
          targetSeq: (targetMsg && (targetMsg.seq || targetMsg.startSeq)) || block.firstSeq || block.startSeq || 0,
          expandToFull: false,
        })
      }
    }

    // Open directional detail popover & fetch on-demand turn details
    const openBlockDetail = (block, ev, overrideRect = null, msgIndex = 0) => {
      if (!block) return
      const normMsgIdx = Math.max(0, Math.floor(Number(msgIndex) || 0))
      const clickKey = `${block.id}#${normMsgIdx}`
      const tsNow = nowFn()
      if (lastBlockClickRef.current.id === clickKey && tsNow - lastBlockClickRef.current.ts < DOUBLE_CLICK_MS) {
        lastBlockClickRef.current = { id: '', ts: 0 }
        openPrimarySession(block, normMsgIdx)
        return
      }
      lastBlockClickRef.current = { id: clickKey, ts: tsNow }

      if (onFocusWorkspace && block.workspaceId) {
        const ws = wsById.get(block.workspaceId) || {
          id: block.workspaceId,
          path: block.workspacePath,
          name: block.workspaceName,
        }
        onFocusWorkspace(ws)
      }

      const stageRect = getStageRect()
      const targetRect =
        overrideRect ||
        (ev && ev.currentTarget && typeof ev.currentTarget.getBoundingClientRect === 'function'
          ? ev.currentTarget.getBoundingClientRect()
          : {
              left: stageRect.left + 120,
              right: stageRect.left + 320,
              top: stageRect.top + 120,
              bottom: stageRect.top + 180,
            })

      const pos = computePopoverPosition(
        targetRect,
        stageRect,
        overrideRect ? null : ev && typeof ev.clientX === 'number' ? ev.clientX : null,
      )
      if (orgPollTimerRef.current) {
        clearTimeout(orgPollTimerRef.current)
        orgPollTimerRef.current = null
      }
      orgReqSeqRef.current += 1
      selectedBlockAnchorRef.current = { sessionId: block.sessionId, startSeq: block.startSeq, endSeq: block.endSeq }
      setSelectedBlockId(block.id)
      setSelectedMsgIndex(Math.max(0, Math.floor(Number(msgIndex) || 0)))
      setPopoverPos(pos)
      setPopoverDragged(false)
      setHoveredTip(null)
      setOrganizeJob(null)

      if (!rpc) {
        setDetailState({ blockId: block.id, data: null, loading: false, error: '' })
        return
      }
      const dSeq = detailReqSeqRef.current + 1
      detailReqSeqRef.current = dSeq
      const statusOrgSeq = orgReqSeqRef.current
      setDetailState({ blockId: block.id, data: null, loading: true, error: '' })
      Promise.resolve(
        rpc('workspaceScheduleDetail', {
          sessionId: block.sessionId,
          startSeq: block.startSeq,
          endSeq: block.endSeq,
          phaseId: block.phaseId || undefined,
        }),
      )
        .then((res) => {
          if (dSeq !== detailReqSeqRef.current) return
          if (res && res.ok) {
            setDetailState({ blockId: block.id, data: res, loading: false, error: '' })
          } else {
            setDetailState({
              blockId: block.id,
              data: null,
              loading: false,
              error: (res && res.error) || '加载详情失败',
            })
          }
        })
        .catch((err) => {
          if (dSeq !== detailReqSeqRef.current) return
          setDetailState({ blockId: block.id, data: null, loading: false, error: String((err && err.message) || err) })
        })

      // Reconnect to any in-flight background chaptering job for this session.
      if (!block.isSidechat && !block.isSubagent) {
        Promise.resolve(rpc('aiPhaseOrganizeStatus', { sessionId: block.sessionId }))
          .then((st) => {
            if (statusOrgSeq !== orgReqSeqRef.current) return
            const j = st && st.job ? st.job : null
            if (j && j.status === 'running') {
              setOrganizeJob(j)
              scheduleOrganizePoll(block.sessionId, statusOrgSeq)
            }
          })
          .catch(() => {})
      }
    }

    // Pointer drag for anchored detail popover
    const handlePopoverDragStart = (ev) => {
      if (!ev || ev.button !== 0 || !popoverPos || typeof window === 'undefined') return
      if (typeof popDragCleanupRef.current === 'function') popDragCleanupRef.current()
      const startX = ev.clientX
      const startY = ev.clientY
      const origLeft = popoverPos.left
      const origTop = popoverPos.top
      let dragMoved = false
      const stageRect = getStageRect()

      const onMove = (moveEv) => {
        const dx = moveEv.clientX - startX
        const dy = moveEv.clientY - startY
        if (Math.abs(dx) > 3 || Math.abs(dy) > 3) {
          dragMoved = true
          setPopoverDragged(true)
        }
        const nextLeft = Math.max(8, Math.min(stageRect.width - 120, origLeft + dx))
        const nextTop = Math.max(8, Math.min(stageRect.height - 80, origTop + dy))
        setPopoverPos((prev) => (prev ? Object.assign({}, prev, { left: nextLeft, top: nextTop }) : prev))
      }
      const cleanup = () => {
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
        window.removeEventListener('pointercancel', onUp)
        window.removeEventListener('blur', onUp)
        if (popDragCleanupRef.current === cleanup) popDragCleanupRef.current = null
      }
      const onUp = () => {
        if (dragMoved) suppressStageClickUntilRef.current = nowFn() + 260
        cleanup()
      }
      popDragCleanupRef.current = cleanup
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
      window.addEventListener('pointercancel', onUp)
      window.addEventListener('blur', onUp)
    }

    const scheduleOrganizePoll = (sessionId, orgSeq) => {
      if (!rpc || !sessionId) return
      let consecutiveErrors = 0
      const pollStatus = () => {
        if (orgSeq !== orgReqSeqRef.current) return
        Promise.resolve(rpc('aiPhaseOrganizeStatus', { sessionId }))
          .then((st) => {
            if (orgSeq !== orgReqSeqRef.current) return
            consecutiveErrors = 0
            const j = st && st.job ? st.job : null
            if (!j) {
              setOrganizeJob({
                status: 'error',
                cancelling: false,
                stageLabel: '',
                message: '',
                error: '章节划分已中断（后台服务已重载或任务状态丢失），原有章节未改动',
              })
              return
            }
            setOrganizeJob((prev) =>
              Object.assign({}, j, {
                cancelling: false,
                error: j.error || (j.status === 'running' && prev && prev.error ? prev.error : ''),
              }),
            )
            if (j.status === 'running') {
              orgPollTimerRef.current = setTimeout(pollStatus, 800)
            } else if (j.status === 'done' && j.addedCount > 0) {
              loadedEnvelopeRef.current = null
              setLocalRefreshSeq((n) => n + 1)
            }
          })
          .catch((err) => {
            if (orgSeq !== orgReqSeqRef.current) return
            consecutiveErrors += 1
            if (consecutiveErrors <= 2) {
              orgPollTimerRef.current = setTimeout(pollStatus, 1200)
              return
            }
            setOrganizeJob({
              status: 'error',
              cancelling: false,
              stageLabel: '',
              message: '',
              error: `查询分块进度失败：${String((err && err.message) || err || '未知错误')}`,
            })
          })
      }
      orgPollTimerRef.current = setTimeout(pollStatus, 800)
    }

    const startOrganizePhases = (block, detail) => {
      if (!rpc || !block || block.isSidechat || block.isSubagent) return
      const orgSeq = orgReqSeqRef.current + 1
      orgReqSeqRef.current = orgSeq
      if (orgPollTimerRef.current) {
        clearTimeout(orgPollTimerRef.current)
        orgPollTimerRef.current = null
      }
      const isArchived = Boolean((detail && detail.session && detail.session.archived) || block.archived)
      const isPhaseBlock = block.kind === 'phase'
      const payload = {
        sessionId: block.sessionId,
        workspaceId: block.workspaceId,
        scope: isPhaseBlock ? 'all' : 'full-unorganized',
        fromTurn: isPhaseBlock ? undefined : block.firstTurn || 1,
        allowTailCap: isArchived,
      }
      setOrganizeJob({ status: 'running', cancelling: false, stageLabel: '正在分析对话章节…', message: '', error: '' })
      Promise.resolve(rpc('aiPhaseOrganizeHistory', payload))
        .then((res) => {
          if (orgSeq !== orgReqSeqRef.current) return
          const job = res && res.job ? res.job : null
          if (!res || res.ok === false) {
            setOrganizeJob({ status: 'error', error: (res && res.error) || '章节划分启动失败' })
            return
          }
          if (job && job.status !== 'running') {
            setOrganizeJob(job)
            if (job.addedCount > 0) {
              loadedEnvelopeRef.current = null
              setLocalRefreshSeq((n) => n + 1)
            }
            return
          }
          scheduleOrganizePoll(block.sessionId, orgSeq)
        })
        .catch((err) => {
          if (orgSeq !== orgReqSeqRef.current) return
          setOrganizeJob({ status: 'error', error: String((err && err.message) || err) })
        })
    }

    const cancelOrganizePhases = (block) => {
      if (!rpc || !block || !block.sessionId) return
      if (orgPollTimerRef.current) {
        clearTimeout(orgPollTimerRef.current)
        orgPollTimerRef.current = null
      }
      const orgSeq = orgReqSeqRef.current + 1
      orgReqSeqRef.current = orgSeq
      setOrganizeJob((prev) =>
        Object.assign({}, prev || {}, {
          status: 'running',
          cancelling: true,
          stageLabel: '正在停止章节划分…',
          error: '',
        }),
      )
      Promise.resolve(rpc('aiPhaseOrganizeCancel', { sessionId: block.sessionId }))
        .then((res) => {
          if (orgSeq !== orgReqSeqRef.current) return
          if (res && res.ok === false) {
            setOrganizeJob({
              status: 'error',
              cancelling: false,
              stageLabel: '',
              message: '',
              error: res.error || '停止章节划分失败',
            })
            scheduleOrganizePoll(block.sessionId, orgSeq)
            return
          }
          setOrganizeJob({
            status: 'cancelled',
            cancelling: false,
            stageLabel: '',
            message: '已停止章节划分',
            error: '',
          })
        })
        .catch((err) => {
          if (orgSeq !== orgReqSeqRef.current) return
          setOrganizeJob({
            status: 'error',
            cancelling: false,
            stageLabel: '',
            message: '',
            error: `停止章节划分失败：${String((err && err.message) || err || '未知错误')}`,
          })
          scheduleOrganizePoll(block.sessionId, orgSeq)
        })
    }

    // Agenda scroll sync: updates focusedDate, temporarily reveals hidden weekday if it has activity
    const handleAgendaScroll = (ev) => {
      if (nowFn() < programmaticAgendaScrollUntilRef.current) return
      stickyAgendaTargetRef.current = null
      const container = ev && ev.currentTarget ? ev.currentTarget : agendaScrollRef.current
      if (!container || typeof container.querySelectorAll !== 'function') return
      const groups = container.querySelectorAll('[data-fm-sched-date]')
      const rawScrollTop = container.scrollTop
      const probeTop = rawScrollTop + 4
      let topIso = ''
      let topGroup = null
      for (let i = 0; i < groups.length; i += 1) {
        const g = groups[i]
        if (g.offsetTop <= probeTop) {
          topIso = g.getAttribute('data-fm-sched-date') || ''
          topGroup = g
        } else {
          break
        }
      }
      if (!topIso) return
      const ym = isoYearMonth(topIso)
      const monthChanged = ym.year !== miniYear || ym.month0 !== miniMonth
      if (topIso === focusedDate && !monthChanged) return
      dismissDetailPopover()
      if (topIso !== focusedDate) setFocusedDate(topIso)
      const dayHasActivity = (agendaBlocksByDate.get(topIso) || []).length > 0
      const nextTemp = resolveNextTempRevealedDates({
        current: tempRevealedDates,
        anchorDate,
        targetIso: topIso,
        span: scheduleUi.span,
        hiddenWeekdays: hiddenWeekdaySet,
        allowReveal: dayHasActivity,
      })
      if (nextTemp.join(',') !== tempRevealedDates.join(',')) {
        setTempRevealedDates(nextTemp)
      }
      if (!visibleDates.includes(topIso)) {
        const lastVisible = visibleDates[visibleDates.length - 1] || ''
        triggerGridAnim(topIso > lastVisible ? 'next' : 'prev')
        const nextAnchor = scheduleUi.span === '3day' ? get3DayBucketEnd(topIso, todayIso) : topIso
        setAnchorDate(nextAnchor)
      }
      if (monthChanged) {
        const subOffset = topGroup ? Math.max(0, rawScrollTop - topGroup.offsetTop) : 0
        pendingAgendaScrollRef.current = { iso: topIso, subOffset, guardMs: 80 }
        triggerMiniAnim(ym.year * 12 + ym.month0 > miniYear * 12 + miniMonth ? 'next' : 'prev')
        setMiniYear(ym.year)
        setMiniMonth(ym.month0)
      }
    }

    const handleGridScroll = () => {
      if (hoveredTip) setHoveredTip(null)
      if (nowFn() < programmaticGridScrollUntilRef.current) return
      if (effectiveSelectedId) dismissDetailPopover()
    }

    // Hover Tooltip helpers (zero React re-renders on mousemove!)
    const enterMsgTooltip = (block, msg, ev) => {
      if (!block || !ev) return
      const pos = computeHoverTooltipPosition(ev.clientX, ev.clientY, getStageRect())
      hoverTipPosRef.current = pos
      setHoveredTip({ kind: 'msg', block, msg: msg || makeFallbackMessage(block), left: pos.left, top: pos.top })
    }

    const enterChapterTooltip = (ch, ev) => {
      if (!ch || !ev) return
      const pos = computeHoverTooltipPosition(ev.clientX, ev.clientY, getStageRect())
      hoverTipPosRef.current = pos
      setHoveredTip({ kind: 'chapter', block: ch, left: pos.left, top: pos.top })
    }

    const moveHoverTooltip = (ev) => {
      if (!ev) return
      const pos = computeHoverTooltipPosition(ev.clientX, ev.clientY, getStageRect())
      hoverTipPosRef.current = pos
      const tipEl = hoverTipRef.current
      if (tipEl && tipEl.style) {
        tipEl.style.left = `${pos.left}px`
        tipEl.style.top = `${pos.top}px`
      }
    }

    const clearHoverTooltip = () => setHoveredTip(null)

    const toggleWeekdayHidden = (dow) => {
      const set = new Set(hiddenWeekdays)
      if (set.has(dow)) {
        set.delete(dow)
      } else {
        if (set.size >= 6) return // Always preserve >= 1 visible weekday
        set.add(dow)
      }
      const nextHidden = Array.from(set).sort((a, b) => a - b)
      setTempRevealedDates((prev) => prev.filter((iso) => set.has(getWeekdayOfIso(iso))))
      patchUi({ hiddenWeekdays: nextHidden })
    }

    const rehideTempDate = (iso) => {
      const nextTemp = tempRevealedDates.filter((d) => d !== iso)
      setTempRevealedDates(nextTemp)
      if (focusedDate === iso) {
        const nextDates = getVisibleDates(anchorDate, scheduleUi.span, todayIso, {
          hiddenWeekdays: isWeekSpan ? hiddenWeekdays : [],
          tempRevealedDates: nextTemp,
        })
        setFocusedDate(findNearestVisibleDate(iso, nextDates))
      }
    }

    // Net duration tooltip (parallel overlap ONLY in tooltip, never inline!)
    const netLabel = formatDurationLabel(windowStats.netMinutes)
    const netTooltip =
      windowStats.overlapMinutes > 0
        ? `净投入 ${netLabel} · 累计 ${formatDurationLabel(windowStats.rawMinutes)} · 并行 +${formatDurationLabel(windowStats.overlapMinutes)}`
        : `净投入 ${netLabel}`

    // Now-line calculation
    const nowDateObj = new Date(nowFn())
    const nowMinutes = nowDateObj.getHours() * 60 + nowDateObj.getMinutes()
    const showNowLine = visibleDates.includes(todayIso) && nowMinutes >= startHour * 60 && nowMinutes <= endHour * 60
    const nowTopPx = ((nowMinutes - startHour * 60) / 60) * SCHEDULE_PX_PER_HOUR

    const sidebarEl = renderScheduleSidebar({
      h,
      collapsed: sideCollapsed,
      colorTheme,
      miniYear,
      miniMonth,
      miniAnim,
      todayIso,
      focusedDate,
      visibleDates,
      monthPips: filteredMonthPips,
      agendaDates,
      agendaBlocksByDate,
      selectedBlockId: effectiveSelectedId,
      selectedMsgIndex,
      query,
      workspaces,
      activeWorkspaceIds,
      wsDurationById,
      phaseCountsByType,
      visibleWorkspaces,
      visiblePhases,
      scheduleUi,
      sortOpen,
      swatchOpenFor,
      swatchAnchorTop,
      swatchHexDraft,
      swatchHexInvalid,
      swatchHexInputRef,
      agendaScrollRef,
      dockSegRef,
      dockThumbRef,
      onMiniPrev: () => stepMiniMonth(-1),
      onMiniNext: () => stepMiniMonth(1),
      onSelectMiniDate: (iso) => navigateToDate(iso, { syncAgenda: true, allowReveal: true }),
      onAgendaScroll: handleAgendaScroll,
      onSelectAgendaBlock: (block, ev, msgIdx = 0) => {
        stickyAgendaTargetRef.current = null
        setFocusedDate(block.date)
        const nextTemp = resolveNextTempRevealedDates({
          current: tempRevealedDates,
          anchorDate,
          targetIso: block.date,
          span: scheduleUi.span,
          hiddenWeekdays: hiddenWeekdaySet,
          allowReveal: true,
        })
        if (nextTemp.join(',') !== tempRevealedDates.join(',')) {
          setTempRevealedDates(nextTemp)
        }
        if (!visibleDates.includes(block.date)) {
          const lastVisible = visibleDates[visibleDates.length - 1] || ''
          triggerGridAnim(block.date > lastVisible ? 'next' : 'prev')
          setAnchorDate(scheduleUi.span === '3day' ? get3DayBucketEnd(block.date, todayIso) : block.date)
        }
        if (isTransposed) {
          setCollapsedDays((prev) => {
            if (!prev[block.date]) return prev
            const next = Object.assign({}, prev)
            delete next[block.date]
            return next
          })
          if (msgIdx > 0 && (block.messages || []).length >= 2) {
            setExpandedBlocks((prev) => (prev[block.id] ? prev : Object.assign({}, prev, { [block.id]: true })))
          }
          setTpScrollTarget((prev) => ({
            seq: (prev ? prev.seq : 0) + 1,
            dayIso: block.date,
            blockId: block.id,
            msgIdx,
          }))
        } else {
          const gridEl = calScrollRef.current
          if (gridEl) {
            const blockTopPx = ((Math.max(startHour * 60, block.startMin) - startHour * 60) / 60) * SCHEDULE_PX_PER_HOUR
            programmaticGridScrollUntilRef.current = nowFn() + 450
            if (typeof gridEl.scrollTop === 'number') gridEl.scrollTop = Math.max(0, blockTopPx - 80)
          }
        }
        const stageRect = getStageRect()
        const agendaRect =
          ev && ev.currentTarget && typeof ev.currentTarget.getBoundingClientRect === 'function'
            ? ev.currentTarget.getBoundingClientRect()
            : {
                left: stageRect.left + 8,
                right: stageRect.left + 248,
                top: stageRect.top + 220,
                bottom: stageRect.top + 266,
              }
        openBlockDetail(block, ev, agendaRect, msgIdx)
      },
      onSetSideTab: (tab) => {
        if (tab === 'agenda') pendingAgendaScrollRef.current = { iso: focusedDate, subOffset: 0, guardMs: 240 }
        patchUi({ sideTab: tab })
      },
      onToggleAgendaGranularity: () =>
        patchUi({ agendaGranularity: scheduleUi.agendaGranularity === 'message' ? 'block' : 'message' }),
      onToggleWsSection: () => patchUi({ wsSectionCollapsed: !scheduleUi.wsSectionCollapsed }),
      onTogglePhaseSection: () => patchUi({ phaseSectionCollapsed: !scheduleUi.phaseSectionCollapsed }),
      onToggleSortOpen: () => {
        setSwatchOpenFor('')
        setOptionsOpen(false)
        setSortOpen((v) => !v)
      },
      onSelectSort: (key) => {
        if (scheduleUi.wsSortKey === key) {
          patchUi({ wsSortDir: scheduleUi.wsSortDir === 'asc' ? 'desc' : 'asc' })
        } else {
          patchUi({ wsSortKey: key, wsSortDir: key === 'name' ? 'asc' : 'desc' })
        }
        setSortOpen(false)
      },
      onToggleWsShowAll: () => patchUi({ wsShowAll: !scheduleUi.wsShowAll }),
      onToggleAllWorkspaces: (checked, list) => {
        const hiddenSet = new Set(hiddenWorkspaceIds)
        for (const w of list) {
          if (checked) hiddenSet.delete(w.id)
          else hiddenSet.add(w.id)
        }
        patchUi({ hiddenWorkspaceIds: Array.from(hiddenSet) })
      },
      onToggleWorkspace: (wsId) => {
        const hiddenSet = new Set(hiddenWorkspaceIds)
        if (hiddenSet.has(wsId)) hiddenSet.delete(wsId)
        else hiddenSet.add(wsId)
        patchUi({ hiddenWorkspaceIds: Array.from(hiddenSet) })
      },
      onSoloWorkspace: (ws) => {
        const hiddenSet = new Set(hiddenWorkspaceIds)
        for (const w of workspaces) {
          if (w.id === ws.id) hiddenSet.delete(w.id)
          else hiddenSet.add(w.id)
        }
        patchUi({ hiddenWorkspaceIds: Array.from(hiddenSet) })
        if (onFocusWorkspace) onFocusWorkspace(ws)
      },
      onToggleSwatchFor: (wsId, ev) => {
        setSortOpen(false)
        setOptionsOpen(false)
        if (swatchOpenFor === wsId) {
          setSwatchOpenFor('')
          return
        }
        if (
          ev &&
          ev.currentTarget &&
          typeof ev.currentTarget.getBoundingClientRect === 'function' &&
          stageRef.current &&
          typeof stageRef.current.getBoundingClientRect === 'function'
        ) {
          const btnR = ev.currentTarget.getBoundingClientRect()
          const stR = stageRef.current.getBoundingClientRect()
          const relY = btnR.bottom - stR.top + 4
          setSwatchAnchorTop(Math.max(12, Math.min(Math.max(40, stR.height - 230), relY)))
        }
        setSwatchOpenFor(wsId)
      },
      onPickWorkspaceSwatch: (wsId, colorVal, opts = {}) => {
        const nextMap = Object.assign({}, scheduleUi.wsColorMap || {}, { [wsId]: colorVal })
        patchUi({ wsColorMap: nextMap })
        if (!opts || !opts.keepOpen) setSwatchOpenFor('')
      },
      onResetWorkspaceSwatch: (wsId) => {
        const nextMap = Object.assign({}, scheduleUi.wsColorMap || {})
        delete nextMap[wsId]
        patchUi({ wsColorMap: nextMap })
        setSwatchOpenFor('')
      },
      onSwatchHexDraftChange: (val, invalid) => {
        setSwatchHexDraft(val)
        setSwatchHexInvalid(Boolean(invalid))
      },
      onSwatchHexDraftBlur: (wsId, fallbackHex) => {
        const hex = normalizeCustomHexColor(swatchHexDraft)
        if (hex) {
          setSwatchHexDraft(hex)
          setSwatchHexInvalid(false)
          if (hex !== fallbackHex) {
            const nextMap = Object.assign({}, scheduleUi.wsColorMap || {}, { [wsId]: hex })
            patchUi({ wsColorMap: nextMap })
          }
        } else {
          setSwatchHexDraft(fallbackHex)
          setSwatchHexInvalid(false)
        }
      },
      onSwatchHexDraftEnter: (wsId, fallbackHex) => {
        const hex = normalizeCustomHexColor(swatchHexDraft)
        if (hex) {
          setSwatchHexDraft(hex)
          setSwatchHexInvalid(false)
          if (hex !== fallbackHex) {
            const nextMap = Object.assign({}, scheduleUi.wsColorMap || {}, { [wsId]: hex })
            patchUi({ wsColorMap: nextMap })
          }
          setSwatchOpenFor('')
        } else {
          setSwatchHexInvalid(true)
        }
      },
      onTogglePhaseType: (phaseKey) => {
        setVisiblePhases((prev) => {
          const cur = Object.hasOwn(prev, phaseKey) ? prev[phaseKey] !== false : true
          return Object.assign({}, prev, { [phaseKey]: !cur })
        })
      },
    })

    // 3-Group Floating Glass Toolbar
    const visibleWeekCount = Math.max(1, 7 - hiddenWeekdays.length)
    const isWorkweekActive = hiddenWeekdays.length === 2 && hiddenWeekdaySet.has(0) && hiddenWeekdaySet.has(6)

    const toolbarEl = h(
      'div',
      { className: 'fm-sched-bar' },
      // Left group
      h(
        'div',
        { className: 'fm-sched-bar-left' },
        h(
          'button',
          {
            type: 'button',
            className: `fm-sched-icon-btn${sideCollapsed ? '' : ' on'}`,
            'data-fm-sched-action': 'toggle-side',
            title: sideCollapsed ? '展开日历侧栏' : '收起日历侧栏',
            'aria-label': sideCollapsed ? '展开日历侧栏' : '收起日历侧栏',
            onClick: () => patchUi({ sideCollapsed: !sideCollapsed }),
          },
          renderScheduleIcon(h, 'sidebar', 14),
        ),
        h(
          'div',
          { className: 'fm-sched-nav-capsule' },
          h(
            'button',
            {
              type: 'button',
              className: 'fm-sched-nav-arrow',
              'data-fm-sched-action': 'nav-prev',
              title: '上一周期',
              'aria-label': '上一周期',
              onClick: () => stepRange(-1),
            },
            renderScheduleIcon(h, 'prev', 13),
          ),
          h(
            'button',
            {
              type: 'button',
              'data-fm-sched-action': 'nav-today',
              onClick: () => navigateToDate(todayIso, { syncAgenda: true, fadeIfSameWindow: true }),
            },
            '今天',
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'fm-sched-nav-arrow',
              'data-fm-sched-action': 'nav-next',
              title: '下一周期',
              'aria-label': '下一周期',
              onClick: () => stepRange(1),
            },
            renderScheduleIcon(h, 'next', 13),
          ),
        ),
        h('div', { className: 'fm-sched-range-title' }, formatRangeTitle(visibleDates)),
        isWeekSpan && hiddenWeekdays.length > 0
          ? h(
              'button',
              {
                type: 'button',
                className: 'fm-sched-wk-pill',
                'data-fm-sched-action': 'open-weekday-filter',
                title: `周视图已隐藏 ${hiddenWeekdays.length} 天，点击调整`,
                onClick: (ev) => {
                  if (ev && ev.stopPropagation) ev.stopPropagation()
                  setSortOpen(false)
                  setSwatchOpenFor('')
                  setOptionsOpen((v) => !v)
                },
              },
              `${visibleWeekCount}天`,
            )
          : null,
        h(
          'div',
          { className: 'fm-sched-net-stat', title: netTooltip },
          h('span', { className: 'fm-sched-net-lbl' }, '净投入'),
          h('strong', null, netLabel),
        ),
        effectiveData.partial === true || loading
          ? h(
              'span',
              { className: 'fm-sched-sync-pill' },
              effectiveData.partial
                ? `同步中 ${effectiveData.syncedCount}/${effectiveData.totalCandidates}`
                : '同步中…',
            )
          : null,
      ),
      // Center group: [ 日 | 三天 | 周 ] + Transposed layout toggle (⇄)
      h(
        'div',
        { className: 'fm-sched-bar-center' },
        h(
          'div',
          { ref: spanSegRef, className: 'fm-sched-glass-seg' },
          h('span', { ref: spanThumbRef, className: 'fm-sched-seg-thumb', 'aria-hidden': 'true' }),
          [
            { key: 'day', label: '日' },
            { key: '3day', label: '三天' },
            { key: 'week', label: '周' },
          ].map((item) =>
            h(
              'button',
              {
                key: item.key,
                type: 'button',
                className: scheduleUi.span === item.key ? 'on' : '',
                'data-fm-sched-span': item.key,
                onClick: () => {
                  dismissDetailPopover()
                  setTempRevealedDates([])
                  if (item.key !== scheduleUi.span) triggerGridAnim('fade')
                  const nextAnchor = item.key === '3day' ? get3DayBucketEnd(focusedDate, todayIso) : focusedDate
                  setAnchorDate(nextAnchor)
                  patchUi({ span: item.key })
                },
              },
              item.label,
            ),
          ),
        ),
        h(
          'button',
          {
            type: 'button',
            className: `fm-sched-icon-btn${isTransposed ? ' on' : ''}`,
            'data-fm-sched-action': 'toggle-layout',
            title: isTransposed ? '切换回标准竖向时间网格' : '切换到横向转置瀑布流视图',
            'aria-label': isTransposed ? '切换回标准竖向时间网格' : '切换到横向转置瀑布流视图',
            'aria-pressed': String(isTransposed),
            onClick: () => {
              dismissDetailPopover()
              triggerGridAnim('fade')
              patchUi({ layoutMode: isTransposed ? 'vertical' : 'transposed' })
            },
          },
          renderScheduleIcon(h, 'transpose', 14),
        ),
      ),
      // Right group: Search + [ 阶段色 | 工作区 ] + Options
      h(
        'div',
        { className: 'fm-sched-bar-right' },
        h(
          'div',
          { className: 'fm-sched-search-wrap' },
          renderScheduleIcon(h, 'search', 12),
          h('input', {
            type: 'search',
            className: 'fm-sched-search',
            placeholder: '搜索消息、标题、会话或工作区…',
            value: queryDraft,
            onCompositionStart: () => {
              composingRef.current = true
            },
            onCompositionEnd: (ev) => {
              composingRef.current = false
              const val = (ev && ev.target && ev.target.value) || ''
              setQueryDraft(val)
              setQuery(val)
            },
            onInput: (ev) => {
              const val = (ev && ev.target && ev.target.value) || ''
              setQueryDraft(val)
              if (!composingRef.current) setQuery(val)
            },
            onChange: (ev) => {
              const val = (ev && ev.target && ev.target.value) || ''
              setQueryDraft(val)
              if (!composingRef.current) setQuery(val)
            },
          }),
        ),
        h(
          'div',
          { ref: colorSegRef, className: 'fm-sched-glass-seg compact' },
          h('span', { ref: colorThumbRef, className: 'fm-sched-seg-thumb', 'aria-hidden': 'true' }),
          [
            { key: 'phase', label: '阶段色' },
            { key: 'workspace', label: '工作区' },
          ].map((cm) =>
            h(
              'button',
              {
                key: cm.key,
                type: 'button',
                className: scheduleUi.colorMode === cm.key ? 'on' : '',
                'data-fm-sched-color': cm.key,
                onClick: () => patchUi({ colorMode: cm.key }),
              },
              cm.label,
            ),
          ),
        ),
        h(
          'div',
          { className: 'fm-sched-pop-anchor' },
          h(
            'button',
            {
              type: 'button',
              className: `fm-sched-icon-btn${optionsOpen ? ' on' : ''}`,
              'data-fm-sched-action': 'options',
              title: '选项',
              'aria-label': '选项',
              onClick: (ev) => {
                if (ev && ev.stopPropagation) ev.stopPropagation()
                setSortOpen(false)
                setSwatchOpenFor('')
                setOptionsOpen((v) => !v)
              },
            },
            renderScheduleIcon(h, 'sliders', 13),
          ),
          optionsOpen
            ? h(
                'div',
                {
                  className: 'fm-sched-opts-pop',
                  onClick: (ev) => ev && ev.stopPropagation && ev.stopPropagation(),
                },
                // Silent gap
                h(
                  'div',
                  null,
                  h('div', { className: 'fm-sched-opts-title' }, '静默分段间隔'),
                  h(
                    'div',
                    { ref: gapSegRef, className: 'fm-sched-glass-seg compact' },
                    h('span', { ref: gapThumbRef, className: 'fm-sched-seg-thumb', 'aria-hidden': 'true' }),
                    [15, 30, 60].map((g) =>
                      h(
                        'button',
                        {
                          key: g,
                          type: 'button',
                          className: scheduleUi.gapMinutes === g ? 'on' : '',
                          onClick: () => patchUi({ gapMinutes: g }),
                        },
                        `${g}m`,
                      ),
                    ),
                  ),
                ),
                // Default Block Label
                h(
                  'div',
                  null,
                  h('div', { className: 'fm-sched-opts-title' }, '时间块默认标签'),
                  h(
                    'div',
                    { ref: labelSegRef, className: 'fm-sched-glass-seg compact' },
                    h('span', { ref: labelThumbRef, className: 'fm-sched-seg-thumb', 'aria-hidden': 'true' }),
                    [
                      { key: 'session', label: '会话标题' },
                      { key: 'workspace', label: '工作区' },
                    ].map((opt) =>
                      h(
                        'button',
                        {
                          key: opt.key,
                          type: 'button',
                          className: blockLabelMode === opt.key ? 'on' : '',
                          'data-fm-sched-label-mode': opt.key,
                          onClick: () => patchUi({ blockLabelMode: opt.key }),
                        },
                        opt.label,
                      ),
                    ),
                  ),
                ),
                // Week view weekday filter
                h(
                  'div',
                  null,
                  h(
                    'div',
                    { className: 'fm-sched-opts-title-row' },
                    h('span', { className: 'fm-sched-opts-title' }, '周视图显示星期'),
                    h(
                      'div',
                      { className: 'fm-sched-wk-presets' },
                      h(
                        'button',
                        {
                          type: 'button',
                          className: `fm-sched-side-micro-btn${isWorkweekActive ? ' on' : ''}`,
                          'data-fm-sched-action': 'wk-preset-workweek',
                          onClick: () => {
                            setTempRevealedDates([])
                            patchUi({ hiddenWeekdays: isWorkweekActive ? [] : [0, 6] })
                          },
                        },
                        '5天工作日',
                      ),
                      hiddenWeekdays.length > 0
                        ? h(
                            'button',
                            {
                              type: 'button',
                              className: 'fm-sched-side-link-btn',
                              'data-fm-sched-action': 'wk-preset-all',
                              onClick: () => {
                                setTempRevealedDates([])
                                patchUi({ hiddenWeekdays: [] })
                              },
                            },
                            '全部恢复',
                          )
                        : null,
                    ),
                  ),
                  h(
                    'div',
                    { className: 'fm-sched-wk-grid' },
                    WEEKDAY_TOGGLE_ORDER.map((item) => {
                      const visible = !hiddenWeekdaySet.has(item.dow)
                      const disabled = visible && hiddenWeekdays.length >= 6
                      return h(
                        'button',
                        {
                          key: item.dow,
                          type: 'button',
                          className: `fm-sched-wk-btn${visible ? ' on' : ''}`,
                          disabled,
                          'data-fm-sched-dow': String(item.dow),
                          onClick: () => toggleWeekdayHidden(item.dow),
                        },
                        item.label,
                      )
                    }),
                  ),
                ),
                // Display & filter checkboxes
                h(
                  'div',
                  null,
                  h('div', { className: 'fm-sched-opts-title' }, '显示与过滤'),
                  [
                    { key: 'includeArchived', label: '显示已归档会话', val: scheduleUi.includeArchived !== false },
                    {
                      key: 'hideShortBlocks',
                      label: '隐藏极短对话（1轮≤2分）',
                      val: scheduleUi.hideShortBlocks === true,
                    },
                    { key: 'showMessageBadge', label: '卡片显示消息/章节条数徽章', val: showMessageBadge },
                    { key: 'hideWeekMsgTime', label: '周视图隐藏卡片消息时间', val: hideWeekMsgTime },
                    {
                      key: 'includeSidechat',
                      label: '包含顺便问（Sidechat）',
                      val: scheduleUi.includeSidechat === true,
                    },
                    { key: 'includeSubagent', label: '包含子智能体', val: scheduleUi.includeSubagent === true },
                    { key: 'includeInternal', label: '包含内部 Agent 会话', val: effectiveIncludeInternal },
                    { key: 'showNight', label: '显示 00:00–24:00 全天', val: scheduleUi.showNight === true },
                  ].map((opt) =>
                    h(
                      'label',
                      { key: opt.key, className: 'fm-sched-opts-check' },
                      h('span', null, opt.label),
                      h('input', {
                        type: 'checkbox',
                        checked: Boolean(opt.val),
                        onChange: () => patchUi({ [opt.key]: !opt.val }),
                      }),
                    ),
                  ),
                ),
                // Shortcut to Host-level permanent exclusion & cache settings modal
                rpc
                  ? h(
                      'div',
                      { className: 'fm-sched-opts-foot' },
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'fm-sched-btn fm-sched-btn-soft fm-sched-opts-settings-btn',
                          'data-fm-sched-action': 'open-settings-modal',
                          onClick: () => {
                            setOptionsOpen(false)
                            setSettingsOpen(true)
                          },
                        },
                        renderScheduleIcon(h, 'settings', 12),
                        h('span', null, '永久排除规则与索引缓存…'),
                      ),
                    )
                  : null,
              )
            : null,
        ),
      ),
    )

    // Syncing banner when cold/partial load has not populated any blocks yet
    const syncBannerEl =
      !loadError && allBlocks.length === 0 && (loading || effectiveData.partial === true)
        ? h(
            'div',
            { className: 'fm-sched-night-banner', 'data-fm-sched-sync-banner': '1' },
            h(
              'span',
              null,
              effectiveData.partial === true && Number(effectiveData.totalCandidates) > 0
                ? `正在建立日程索引（${effectiveData.syncedCount || 0}/${effectiveData.totalCandidates}）… 首次读取历史会话可能需数秒，完成后自动刷新`
                : '正在加载日程…',
            ),
          )
        : null

    // Night activity banner
    const nightBannerEl = showNightBanner
      ? h(
          'div',
          { className: 'fm-sched-night-banner' },
          h('span', null, `当前视图有 ${nightBlocks.length} 条夜间记录（00:00–08:00 或 20:00–24:00）`),
          h(
            'button',
            {
              type: 'button',
              className: 'fm-sched-side-micro-btn',
              'data-fm-sched-action': 'expand-night',
              onClick: () => patchUi({ showNight: true }),
            },
            '展开 24 小时视图',
          ),
        )
      : null

    // Group window blocks by day
    const blocksByDay = new Map()
    for (const d of visibleDates) blocksByDay.set(d, [])
    for (const b of windowBlocks) {
      if (blocksByDay.has(b.date)) blocksByDay.get(b.date).push(b)
    }

    const gridAnimCls = animToggleClass('is-slide', gridAnim)
    const trimmedQuery = String(query || '').trim()

    let mainCanvasEl = null
    if (isTransposed) {
      mainCanvasEl = h(ScheduleTransposedView, {
        colorTheme,
        colorMode: scheduleUi.colorMode || 'workspace',
        visibleDates,
        blocksByDay,
        wsById,
        wsColorMap: scheduleUi.wsColorMap || {},
        todayIso,
        focusedDate,
        startHour,
        endHour,
        showNight: scheduleUi.showNight === true,
        showNowLine,
        nowMinutes,
        isWeekSpan,
        hiddenWeekdaySet,
        tempRevealedSet,
        showMessageBadge,
        blockLabelMode,
        trimmedQuery,
        selectedBlockId: effectiveSelectedId,
        selectedMsgIndex,
        hasOpenOverlay: Boolean(effectiveSelectedId || optionsOpen || sortOpen || swatchOpenFor),
        collapsedDays,
        expandedBlocks,
        searchCollapsedBlocks,
        scrubHighlights,
        tableWidth: scheduleUi.transposedTableWidth || 400,
        stageWidth,
        scrollTarget: tpScrollTarget,
        stageRef,
        scrubTipRef,
        gridAnimCls,
        onScrollCanvas: handleGridScroll,
        onProgrammaticScroll: (ms = 320) => {
          programmaticGridScrollUntilRef.current = nowFn() + ms
        },
        onSuppressStageClick: (ms = 220) => {
          suppressStageClickUntilRef.current = nowFn() + ms
        },
        onDismissOverlays: () => {
          if (optionsOpen) setOptionsOpen(false)
          if (sortOpen) setSortOpen(false)
          if (swatchOpenFor) setSwatchOpenFor('')
          if (effectiveSelectedId) dismissDetailPopover()
        },
        onCommitTableWidth: (w) => patchUi({ transposedTableWidth: w }),
        onToggleDayCollapse: (iso) => {
          setCollapsedDays((prev) => {
            const next = Object.assign({}, prev)
            if (next[iso]) delete next[iso]
            else next[iso] = true
            return next
          })
        },
        onCollapseDayFromEmptyTrack: (iso) => {
          setCollapsedDays((prev) => (prev[iso] ? prev : Object.assign({}, prev, { [iso]: true })))
        },
        onToggleBlockExpand: (blk, currentlyExpanded) => {
          const searchHit = Boolean(
            trimmedQuery && (blk.messages || []).some((m) => matchMessageSegment(m, trimmedQuery)),
          )
          if (currentlyExpanded) {
            setExpandedBlocks((prev) => {
              if (!prev[blk.id]) return prev
              const next = Object.assign({}, prev)
              delete next[blk.id]
              return next
            })
            if (searchHit) {
              setSearchCollapsedBlocks((prev) => Object.assign({}, prev, { [blk.id]: true }))
            }
          } else {
            setExpandedBlocks((prev) => Object.assign({}, prev, { [blk.id]: true }))
            setSearchCollapsedBlocks((prev) => {
              if (!prev[blk.id]) return prev
              const next = Object.assign({}, prev)
              delete next[blk.id]
              return next
            })
          }
        },
        onCollapseBlockFromEmptyTrack: (blk) => {
          setExpandedBlocks((prev) => {
            if (!prev[blk.id]) return prev
            const next = Object.assign({}, prev)
            delete next[blk.id]
            return next
          })
          setSearchCollapsedBlocks((prev) => Object.assign({}, prev, { [blk.id]: true }))
        },
        onBatchToggleBlocks: (expandAll, multiBlockIds) => {
          if (expandAll) {
            const nextExp = {}
            for (const id of multiBlockIds) nextExp[id] = true
            setExpandedBlocks(nextExp)
            setSearchCollapsedBlocks({})
          } else {
            setExpandedBlocks({})
            if (trimmedQuery) {
              const nextSc = {}
              for (const id of multiBlockIds) nextSc[id] = true
              setSearchCollapsedBlocks(nextSc)
            } else {
              setSearchCollapsedBlocks({})
            }
          }
        },
        onScrubClickHits: (iso, hits) => {
          if (!Array.isArray(hits) || hits.length === 0) return
          setCollapsedDays((prev) => {
            if (!prev[iso]) return prev
            const next = Object.assign({}, prev)
            delete next[iso]
            return next
          })
          const nextHl = {}
          const toExpand = {}
          for (const hit of hits) {
            const isMulti = (hit.block.messages || []).length >= 2
            if (isMulti) {
              toExpand[hit.block.id] = true
              nextHl[scrubHighlightKey(hit.block.id, hit.msgIdx)] = true
            } else {
              nextHl[scrubHighlightKey(hit.block.id, 0)] = true
            }
          }
          if (Object.keys(toExpand).length > 0) {
            setExpandedBlocks((prev) => Object.assign({}, prev, toExpand))
            setSearchCollapsedBlocks((prev) => {
              const next = Object.assign({}, prev)
              for (const id of Object.keys(toExpand)) delete next[id]
              return next
            })
          }
          setScrubHighlights(nextHl)
          const first = hits[0]
          const firstMulti = (first.block.messages || []).length >= 2
          setTpScrollTarget((prev) => ({
            seq: (prev ? prev.seq : 0) + 1,
            dayIso: iso,
            blockId: first.block.id,
            msgIdx: firstMulti ? first.msgIdx : 0,
          }))
        },
        onRehideTempDate: rehideTempDate,
        onOpenBlockDetail: (blk, ev, overrideRect, msgIdx) => openBlockDetail(blk, ev, overrideRect, msgIdx),
        onOpenSessionChat: openPrimarySession,
        onEnterMsgTooltip: enterMsgTooltip,
        onMoveMsgTooltip: moveHoverTooltip,
        onClearMsgTooltip: clearHoverTooltip,
        now: nowFn,
      })
    } else {
      // Standard Vertical Grid
      const gridTemplateCols = `54px repeat(${visibleDates.length}, minmax(0, 1fr))`

      const colHeadersEl = h(
        'div',
        { className: 'fm-sched-col-headers', style: { gridTemplateColumns: gridTemplateCols } },
        h('div', { className: 'fm-sched-gutter-head' }, tzGmtLabel()),
        visibleDates.map((iso) => {
          const dayBlocks = blocksByDay.get(iso) || []
          const stats = computeDurationStats(dayBlocks)
          const dayNum = Number(iso.slice(8, 10))
          const wd = formatWeekdayZh(iso)
          const dow = getWeekdayOfIso(iso)
          const isWeekend = dow === 0 || dow === 6
          const isToday = iso === todayIso
          const isFocused = iso === focusedDate
          const isTempRevealed = isWeekSpan && hiddenWeekdaySet.has(dow) && tempRevealedSet.has(iso)
          const cls = ['fm-sched-day-head']
          if (isWeekend) cls.push('is-weekend')
          if (isToday) cls.push('is-today')
          if (isFocused) cls.push('is-focused')
          if (isTempRevealed) cls.push('is-temp')
          const pct = Math.min(100, Math.round((stats.netMinutes / 480) * 100))

          return h(
            'div',
            {
              key: iso,
              className: cls.join(' '),
              'data-fm-sched-col-head': iso,
              onClick: () => {
                setFocusedDate(iso)
                scrollAgendaToDate(iso)
              },
            },
            h(
              'div',
              { className: 'fm-sched-day-left' },
              h('span', { className: 'fm-sched-day-wd' }, wd),
              h('span', { className: 'fm-sched-day-num' }, String(dayNum)),
              isTempRevealed
                ? h(
                    'button',
                    {
                      type: 'button',
                      className: 'fm-sched-temp-x-inline',
                      title: '重新隐藏此日期',
                      'aria-label': '重新隐藏此日期',
                      onClick: (ev) => {
                        if (ev && ev.stopPropagation) ev.stopPropagation()
                        rehideTempDate(iso)
                      },
                    },
                    '×',
                  )
                : null,
            ),
            h(
              'div',
              { className: 'fm-sched-day-right' },
              h(
                'span',
                { className: 'fm-sched-day-dur' },
                stats.netMinutes > 0 ? formatDurationLabel(stats.netMinutes) : '—',
              ),
              h(
                'div',
                { className: 'fm-sched-day-bar-track' },
                h('div', { className: 'fm-sched-day-bar-fill', style: { width: `${pct}%` } }),
              ),
            ),
          )
        }),
      )

      const hourLabels = []
      const halfLines = []
      for (let hr = startHour; hr <= endHour; hr += 1) {
        const topPx = (hr - startHour) * SCHEDULE_PX_PER_HOUR
        const nearNow = showNowLine && Math.abs(topPx - nowTopPx) < 13
        hourLabels.push(
          h(
            'div',
            {
              key: `h-${hr}`,
              className: 'fm-sched-hour-lbl',
              style: nearNow ? { top: `${topPx}px`, opacity: 0.16 } : { top: `${topPx}px` },
            },
            `${String(hr).padStart(2, '0')}:00`,
          ),
        )
        if (hr < endHour) {
          halfLines.push(
            h('div', {
              key: `half-${hr}`,
              className: 'fm-sched-half-line',
              style: { top: `${10 + topPx + SCHEDULE_PX_PER_HOUR / 2}px` },
            }),
          )
        }
      }

      const toggleCardScroll = (cardId) => {
        setHoveredTip(null)
        setUnlockedScrollIds((prev) => {
          const next = Object.assign({}, prev)
          if (next[cardId]) delete next[cardId]
          else next[cardId] = true
          return next
        })
      }

      const unlockCardScroll = (cardId) => {
        setHoveredTip(null)
        setUnlockedScrollIds((prev) => (prev[cardId] ? prev : Object.assign({}, prev, { [cardId]: true })))
      }

      const hideMsgTimeInGrid = isWeekSpan && hideWeekMsgTime

      const dayColumns = visibleDates.map((iso) => {
        const dayBlocks = (blocksByDay.get(iso) || [])
          .filter((b) => b.endMin > startHour * 60 && b.startMin < endHour * 60)
          .map((b) => ({
            ...b,
            _origStartMin: b.startMin,
            _origEndMin: b.endMin,
            startMin: Math.max(startHour * 60, b.startMin),
            endMin: Math.min(endHour * 60, b.endMin),
          }))
        const grouped = groupDayBlocksForGrid(dayBlocks, scheduleUi.gapMinutes)
        const packed = packDayBlocks(grouped)
        const dow = getWeekdayOfIso(iso)
        const isWeekend = dow === 0 || dow === 6
        const isToday = iso === todayIso
        const isFocused = iso === focusedDate
        const colCls = ['fm-sched-day-col']
        if (isWeekend) colCls.push('is-weekend')
        if (isToday) colCls.push('is-today')
        if (isFocused) colCls.push('is-focused')

        return h(
          'div',
          {
            key: iso,
            className: colCls.join(' '),
            style: {
              height: `${gridHeightPx}px`,
              backgroundSize: `100% ${SCHEDULE_PX_PER_HOUR}px`,
            },
          },
          isToday && showNowLine ? h('div', { className: 'fm-sched-now-line', style: { top: `${nowTopPx}px` } }) : null,
          packed.map((entry) => {
            const colW = 100 / Math.max(1, entry.totalCols || 1)
            const leftPct = (entry.col || 0) * colW

            if (!entry.isComposite) {
              const b = entry.block
              const clampedStart = b.startMin
              const clampedEnd = b.endMin
              const displayStart = b._origStartMin ?? b.startMin
              const displayEnd = b._origEndMin ?? b.endMin
              const topPx = ((clampedStart - startHour * 60) / 60) * SCHEDULE_PX_PER_HOUR
              const rawH = ((clampedEnd - clampedStart) / 60) * SCHEDULE_PX_PER_HOUR
              const heightPx = Math.max(SCHEDULE_MIN_BLOCK_PX, Math.round(rawH - 2))

              const ws = wsById.get(b.workspaceId) || { id: b.workspaceId, path: b.workspacePath }
              const wsCol = resolveWsColorCss(ws, scheduleUi.wsColorMap, colorTheme)
              const pt = b.phaseType || 'none'
              const barCss = scheduleUi.colorMode === 'workspace' ? wsCol.barCss : `var(--fm-sched-ph-${pt})`
              const bgCss = scheduleUi.colorMode === 'workspace' ? wsCol.bgCss : `var(--fm-sched-ph-${pt}-bg)`
              const fullBlock = Object.assign({}, b, { startMin: displayStart, endMin: displayEnd })
              const labelPair = resolveBlockLabelPair(fullBlock, blockLabelMode)
              const msgs = Array.isArray(b.messages) ? b.messages : []
              const isRawMultiMsg = b.kind !== 'phase' && msgs.length >= 2

              // Un-chaptered multi-message block -> A1+ multi-message card (ZERO colored dots before rows)
              if (isRawMultiMsg) {
                const availPx = Math.max(0, heightPx - 22)
                const maxRows = Math.max(1, Math.floor(availPx / 19))
                const isShortMulti = maxRows === 1
                const isScrollOpen = Boolean(unlockedScrollIds[b.id])
                const cardCls = ['fm-sched-ev', 'is-multi', 'is-multi-msg']
                if (isShortMulti) cardCls.push('is-short-multi')
                if (isScrollOpen) cardCls.push('is-scroll-open')
                if (b.id === effectiveSelectedId) cardCls.push('is-selected')
                if (hoveredGroupKey && b.groupKey === hoveredGroupKey && b.id !== effectiveSelectedId) {
                  cardCls.push('is-sibling')
                }
                if (b.isLive) cardCls.push('is-live')

                const openMsgRow = (msg, ev) => {
                  if (ev && ev.stopPropagation) ev.stopPropagation()
                  setHoveredTip(null)
                  const targetEl = ev && ev.currentTarget ? ev.currentTarget : null
                  const outerEl =
                    targetEl && typeof targetEl.closest === 'function' ? targetEl.closest('.fm-sched-ev') : null
                  let anchorRect = null
                  if (outerEl && typeof outerEl.getBoundingClientRect === 'function') {
                    const oR = outerEl.getBoundingClientRect()
                    const rR =
                      targetEl && typeof targetEl.getBoundingClientRect === 'function'
                        ? targetEl.getBoundingClientRect()
                        : oR
                    anchorRect = { left: oR.left, right: oR.right, top: rR.top, bottom: rR.bottom }
                  }
                  openBlockDetail(fullBlock, ev, anchorRect, msg.index || 1)
                }

                const renderMsgRow = (msg, inlineMoreCount = 0) => {
                  const isRowActive = b.id === effectiveSelectedId && selectedMsgIndex === msg.index
                  const isSearchMatch = Boolean(trimmedQuery && matchMessageSegment(msg, trimmedQuery))
                  const rowCls = ['fm-sched-msg-row']
                  if (isRowActive) rowCls.push('is-active')
                  if (isSearchMatch) rowCls.push('is-match')
                  const schedTag = msg.isScheduled ? (msg.triggerKind === 'webhook' ? '[Webhook]' : '[定时]') : ''
                  return h(
                    'div',
                    {
                      key: `${b.id}-m-${msg.index}`,
                      className: rowCls.join(' '),
                      'data-fm-sched-msg-idx': String(msg.index),
                      onMouseEnter: (ev) => {
                        enterMsgTooltip(fullBlock, msg, ev)
                        if (b.partTotal > 1) setHoveredGroupKey(b.groupKey)
                      },
                      onMouseMove: moveHoverTooltip,
                      onMouseLeave: () => {
                        setHoveredTip(null)
                        if (hoveredGroupKey === b.groupKey) setHoveredGroupKey('')
                      },
                      onClick: (ev) => openMsgRow(msg, ev),
                    },
                    hideMsgTimeInGrid
                      ? null
                      : h('span', { className: 'fm-sched-msg-time' }, formatMinuteHHMM(msg.startMin)),
                    schedTag ? h('span', { className: 'fm-sched-msg-sched-tag' }, schedTag) : null,
                    h('span', { className: 'fm-sched-msg-text' }, msg.userPreview || b.title),
                    inlineMoreCount > 0
                      ? h(
                          'button',
                          {
                            type: 'button',
                            className: 'fm-sched-ch-inline-more',
                            'data-fm-sched-action': 'unlock-card-scroll',
                            title: `点击切换到块内滚动查看其余 ${inlineMoreCount} 条消息`,
                            onMouseEnter: (ev) => {
                              if (ev && ev.stopPropagation) ev.stopPropagation()
                              setHoveredTip(null)
                            },
                            onClick: (ev) => {
                              if (ev && ev.stopPropagation) ev.stopPropagation()
                              unlockCardScroll(b.id)
                            },
                          },
                          `+${inlineMoreCount}`,
                        )
                      : null,
                  )
                }

                let bodyRows = []
                if (isScrollOpen) {
                  bodyRows = msgs.map((m) => renderMsgRow(m, 0))
                } else if (isShortMulti) {
                  bodyRows = [renderMsgRow(msgs[0], msgs.length - 1)]
                } else {
                  const needMore = msgs.length > maxRows
                  const showCount = needMore ? Math.max(1, maxRows - 1) : msgs.length
                  bodyRows = msgs.slice(0, showCount).map((m) => renderMsgRow(m, 0))
                  if (needMore) {
                    const rest = msgs.length - showCount
                    bodyRows.push(
                      h(
                        'button',
                        {
                          key: `${b.id}-more`,
                          type: 'button',
                          className: 'fm-sched-ch-more',
                          'data-fm-sched-action': 'unlock-card-scroll',
                          title: `点击切换到块内滚动查看全部 ${msgs.length} 条消息`,
                          onClick: (ev) => {
                            if (ev && ev.stopPropagation) ev.stopPropagation()
                            unlockCardScroll(b.id)
                          },
                        },
                        h('span', null, `+ 其余 ${rest} 条消息`),
                      ),
                    )
                  }
                }

                const showCountBtn = showMessageBadge || isScrollOpen

                return h(
                  'div',
                  {
                    key: b.id,
                    className: cardCls.join(' '),
                    'data-fm-sched-block-id': b.id,
                    style: {
                      top: `${topPx}px`,
                      height: `${heightPx}px`,
                      left: `calc(${leftPct}% + 0.5px)`,
                      width: `calc(${colW}% - 1px)`,
                      '--fm-sched-ev-bar': barCss,
                      '--fm-sched-ev-bg': bgCss,
                    },
                    onClick: (ev) => openMsgRow(msgs[0], ev),
                  },
                  h(
                    'div',
                    { className: 'fm-sched-ev-top' },
                    h(
                      'div',
                      { className: 'fm-sched-ev-meta' },
                      b.isLive ? h('span', { className: 'fm-sched-live-dot' }) : null,
                      h(
                        'span',
                        { className: 'fm-sched-ev-time' },
                        formatMinuteHHMM(displayStart),
                        h('span', { className: 'fm-sched-ev-time-end' }, `–${formatMinuteHHMM(displayEnd)}`),
                      ),
                      renderSwapLabel(h, labelPair, 'fm-sched-ev-ws', { color: wsCol.textCss }),
                    ),
                    b.partTotal > 1 || showCountBtn
                      ? h(
                          'div',
                          { className: 'fm-sched-ev-badges' },
                          b.partTotal > 1
                            ? h(
                                'span',
                                { key: 'part', className: 'fm-sched-ev-part-pill' },
                                `${b.partIdx}/${b.partTotal}`,
                              )
                            : null,
                          showCountBtn
                            ? h(
                                'button',
                                {
                                  key: 'cnt',
                                  type: 'button',
                                  className: `fm-sched-ev-count-pill${isScrollOpen ? ' is-scroll-on' : ''}`,
                                  'data-fm-sched-action': 'toggle-card-scroll',
                                  title: isScrollOpen ? '点击收起块内滚动' : '点击切换块内滚动查看全部消息',
                                  onClick: (ev) => {
                                    if (ev && ev.stopPropagation) ev.stopPropagation()
                                    toggleCardScroll(b.id)
                                  },
                                },
                                isScrollOpen ? `${msgs.length}条 ↕` : `${msgs.length}条`,
                              )
                            : null,
                        )
                      : null,
                  ),
                  h(
                    'div',
                    {
                      className: `fm-sched-ch-list${isScrollOpen ? ' is-scroll' : ''}`,
                      onScroll: () => {
                        if (hoveredTip) setHoveredTip(null)
                      },
                    },
                    bodyRows,
                  ),
                )
              }

              // Single-message raw block OR single-chapter phase block -> crisp 42px editorial flat card
              const cardCls = ['fm-sched-ev']
              if (heightPx <= 46) cardCls.push('is-compact')
              else if (heightPx < 74) cardCls.push('is-medium')
              if (b.id === effectiveSelectedId) cardCls.push('is-selected')
              if (hoveredGroupKey && b.groupKey === hoveredGroupKey && b.id !== effectiveSelectedId) {
                cardCls.push('is-sibling')
              }
              if (b.isLive) cardCls.push('is-live')

              const badges = []
              if (scheduleUi.colorMode === 'workspace' && pt !== 'none') {
                badges.push(
                  h(
                    'span',
                    {
                      key: 'ph',
                      className: 'fm-sched-ev-phase-pill',
                      style: { color: `var(--fm-sched-ph-${pt})`, background: `var(--fm-sched-ph-${pt}-bg)` },
                    },
                    PHASE_LABEL_MAP[pt] || pt,
                  ),
                )
              }
              if (b.partTotal > 1) {
                badges.push(
                  h('span', { key: 'part', className: 'fm-sched-ev-part-pill' }, `${b.partIdx}/${b.partTotal}`),
                )
              }

              const singleMsg = msgs[0] || makeFallbackMessage(fullBlock)

              return h(
                'div',
                {
                  key: b.id,
                  className: cardCls.join(' '),
                  'data-fm-sched-block-id': b.id,
                  style: {
                    top: `${topPx}px`,
                    height: `${heightPx}px`,
                    left: `calc(${leftPct}% + 0.5px)`,
                    width: `calc(${colW}% - 1px)`,
                    '--fm-sched-ev-bar': barCss,
                    '--fm-sched-ev-bg': bgCss,
                  },
                  onClick: (ev) => {
                    if (ev && ev.stopPropagation) ev.stopPropagation()
                    setHoveredTip(null)
                    openBlockDetail(fullBlock, ev, null, 0)
                  },
                  onMouseEnter: (ev) => {
                    if (b.kind === 'phase') enterChapterTooltip(fullBlock, ev)
                    else enterMsgTooltip(fullBlock, singleMsg, ev)
                    if (b.partTotal > 1) setHoveredGroupKey(b.groupKey)
                  },
                  onMouseMove: moveHoverTooltip,
                  onMouseLeave: () => {
                    setHoveredTip(null)
                    if (hoveredGroupKey === b.groupKey) setHoveredGroupKey('')
                  },
                },
                h(
                  'div',
                  { className: 'fm-sched-ev-top' },
                  h(
                    'div',
                    { className: 'fm-sched-ev-meta' },
                    b.isLive ? h('span', { className: 'fm-sched-live-dot' }) : null,
                    h(
                      'span',
                      { className: 'fm-sched-ev-time' },
                      formatMinuteHHMM(displayStart),
                      h('span', { className: 'fm-sched-ev-time-end' }, `–${formatMinuteHHMM(displayEnd)}`),
                    ),
                    renderSwapLabel(h, labelPair, 'fm-sched-ev-ws', { color: wsCol.textCss }),
                  ),
                  badges.length > 0 ? h('div', { className: 'fm-sched-ev-badges' }, badges) : null,
                ),
                h('div', { className: 'fm-sched-ev-title' }, b.title),
                heightPx >= 64 && b.snippet ? h('div', { className: 'fm-sched-ev-snippet' }, b.snippet) : null,
              )
            }

            // Multi-chapter composite continuous time-block (A1+ design)
            const chapters = entry.blocks
            const topPx = ((entry.startMin - startHour * 60) / 60) * SCHEDULE_PX_PER_HOUR
            const rawH = ((entry.endMin - entry.startMin) / 60) * SCHEDULE_PX_PER_HOUR
            const heightPx = Math.max(SCHEDULE_MIN_BLOCK_PX, Math.round(rawH - 2))
            const availPx = Math.max(0, heightPx - 22)
            const maxRows = Math.max(1, Math.floor(availPx / 19))
            const isShortMulti = maxRows === 1
            const isScrollOpen = Boolean(unlockedScrollIds[entry.id])

            const ws = wsById.get(entry.workspaceId) || { id: entry.workspaceId, path: entry.workspacePath }
            const wsCol = resolveWsColorCss(ws, scheduleUi.wsColorMap, colorTheme)
            const domPt = entry.dominantPhaseType || 'none'
            const barSolidCss = scheduleUi.colorMode === 'workspace' ? wsCol.barCss : `var(--fm-sched-ph-${domPt})`
            const bgCss = scheduleUi.colorMode === 'workspace' ? wsCol.bgCss : `var(--fm-sched-ph-${domPt}-bg)`
            const stripBg = buildCompositeLeftStripBackground(chapters, scheduleUi.colorMode, wsCol.barCss)

            const containsSelected = chapters.some((ch) => ch.id === effectiveSelectedId)
            const containsSibling = Boolean(
              hoveredGroupKey &&
              chapters.some((ch) => ch.groupKey === hoveredGroupKey && ch.id !== effectiveSelectedId),
            )
            const cardCls = ['fm-sched-ev', 'is-multi']
            if (isShortMulti) cardCls.push('is-short-multi')
            if (isScrollOpen) cardCls.push('is-scroll-open')
            if (containsSelected) cardCls.push('is-selected')
            if (containsSibling) cardCls.push('is-sibling')
            if (entry.isLive) cardCls.push('is-live')

            const openChapterFromCard = (ch, ev) => {
              if (ev && ev.stopPropagation) ev.stopPropagation()
              setHoveredTip(null)
              const targetEl = ev && ev.currentTarget ? ev.currentTarget : null
              const outerEl =
                targetEl && typeof targetEl.closest === 'function' ? targetEl.closest('.fm-sched-ev') : null
              let anchorRect = null
              if (outerEl && typeof outerEl.getBoundingClientRect === 'function') {
                const oR = outerEl.getBoundingClientRect()
                const rR =
                  targetEl && typeof targetEl.getBoundingClientRect === 'function'
                    ? targetEl.getBoundingClientRect()
                    : oR
                anchorRect = { left: oR.left, right: oR.right, top: rR.top, bottom: rR.bottom }
              }
              const origStart = ch._origStartMin ?? ch.startMin
              const origEnd = ch._origEndMin ?? ch.endMin
              openBlockDetail(Object.assign({}, ch, { startMin: origStart, endMin: origEnd }), ev, anchorRect, 0)
            }

            const renderChapterRow = (ch, inlineMoreCount = 0) => {
              const chStart = ch._origStartMin ?? ch.startMin
              const chPt = ch.phaseType || 'none'
              const dotCss = scheduleUi.colorMode === 'workspace' ? wsCol.barCss : `var(--fm-sched-ph-${chPt})`
              const rowCls = `fm-sched-ch-row${ch.id === effectiveSelectedId ? ' is-active' : ''}`
              return h(
                'div',
                {
                  key: ch.id,
                  className: rowCls,
                  'data-fm-sched-block-id': ch.id,
                  onMouseEnter: (ev) => {
                    enterChapterTooltip(ch, ev)
                    if (ch.partTotal > 1) setHoveredGroupKey(ch.groupKey)
                  },
                  onMouseMove: moveHoverTooltip,
                  onMouseLeave: () => {
                    setHoveredTip(null)
                    if (hoveredGroupKey === ch.groupKey) setHoveredGroupKey('')
                  },
                  onClick: (ev) => openChapterFromCard(ch, ev),
                },
                h('span', { className: 'fm-sched-ch-dot', style: { background: dotCss } }),
                hideMsgTimeInGrid ? null : h('span', { className: 'fm-sched-ch-time' }, formatMinuteHHMM(chStart)),
                h('span', { className: 'fm-sched-ch-title' }, ch.title),
                inlineMoreCount > 0
                  ? h(
                      'button',
                      {
                        type: 'button',
                        className: 'fm-sched-ch-inline-more',
                        'data-fm-sched-action': 'unlock-card-scroll',
                        title: `点击切换到块内滚动查看其余 ${inlineMoreCount} 章`,
                        onMouseEnter: (ev) => {
                          if (ev && ev.stopPropagation) ev.stopPropagation()
                          setHoveredTip(null)
                        },
                        onClick: (ev) => {
                          if (ev && ev.stopPropagation) ev.stopPropagation()
                          unlockCardScroll(entry.id)
                        },
                      },
                      `+${inlineMoreCount}`,
                    )
                  : null,
              )
            }

            let bodyRows = []
            if (isScrollOpen) {
              bodyRows = chapters.map((ch) => renderChapterRow(ch, 0))
            } else if (isShortMulti) {
              bodyRows = [renderChapterRow(chapters[0], chapters.length - 1)]
            } else {
              const needMore = chapters.length > maxRows
              const showCount = needMore ? Math.max(1, maxRows - 1) : chapters.length
              bodyRows = chapters.slice(0, showCount).map((ch) => renderChapterRow(ch, 0))
              if (needMore) {
                const rest = chapters.length - showCount
                bodyRows.push(
                  h(
                    'button',
                    {
                      key: `${entry.id}-more`,
                      type: 'button',
                      className: 'fm-sched-ch-more',
                      'data-fm-sched-action': 'unlock-card-scroll',
                      title: `点击切换到块内滚动查看全部 ${chapters.length} 个章节`,
                      onClick: (ev) => {
                        if (ev && ev.stopPropagation) ev.stopPropagation()
                        unlockCardScroll(entry.id)
                      },
                    },
                    h('span', null, `+ 其余 ${rest} 个章节`),
                  ),
                )
              }
            }

            const compLabelPair = resolveBlockLabelPair(
              {
                sessionTitle: entry.sessionTitle || chapters[0].sessionTitle,
                title: chapters[0].title,
                workspaceName: entry.workspaceName,
              },
              blockLabelMode,
            )
            const showCountBtn = showMessageBadge || isScrollOpen

            return h(
              'div',
              {
                key: entry.id,
                className: cardCls.join(' '),
                'data-fm-sched-group-id': entry.id,
                style: {
                  top: `${topPx}px`,
                  height: `${heightPx}px`,
                  left: `calc(${leftPct}% + 0.5px)`,
                  width: `calc(${colW}% - 1px)`,
                  '--fm-sched-ev-bar': barSolidCss,
                  '--fm-sched-ev-bg': bgCss,
                },
                onClick: (ev) => openChapterFromCard(chapters[0], ev),
              },
              h('div', { className: 'fm-sched-ev-strip', style: { background: stripBg } }),
              h(
                'div',
                { className: 'fm-sched-ev-top' },
                h(
                  'div',
                  { className: 'fm-sched-ev-meta' },
                  entry.isLive ? h('span', { className: 'fm-sched-live-dot' }) : null,
                  h(
                    'span',
                    { className: 'fm-sched-ev-time' },
                    formatMinuteHHMM(entry.displayStart),
                    h('span', { className: 'fm-sched-ev-time-end' }, `–${formatMinuteHHMM(entry.displayEnd)}`),
                  ),
                  renderSwapLabel(h, compLabelPair, 'fm-sched-ev-ws', { color: wsCol.textCss }),
                ),
                showCountBtn
                  ? h(
                      'div',
                      { className: 'fm-sched-ev-badges' },
                      h(
                        'button',
                        {
                          key: 'cnt',
                          type: 'button',
                          className: `fm-sched-ev-count-pill${isScrollOpen ? ' is-scroll-on' : ''}`,
                          'data-fm-sched-action': 'toggle-card-scroll',
                          title: isScrollOpen ? '点击收起块内滚动' : '点击切换块内滚动查看全部章节',
                          onClick: (ev) => {
                            if (ev && ev.stopPropagation) ev.stopPropagation()
                            toggleCardScroll(entry.id)
                          },
                        },
                        isScrollOpen ? `${chapters.length}章 ↕` : `${chapters.length}章`,
                      ),
                    )
                  : null,
              ),
              h(
                'div',
                {
                  className: `fm-sched-ch-list${isScrollOpen ? ' is-scroll' : ''}`,
                  onScroll: () => {
                    if (hoveredTip) setHoveredTip(null)
                  },
                },
                bodyRows,
              ),
            )
          }),
        )
      })

      mainCanvasEl = h(
        'div',
        {
          ref: calScrollRef,
          className: 'fm-sched-cal-scroll',
          onScroll: handleGridScroll,
        },
        colHeadersEl,
        h(
          'div',
          {
            className: `fm-sched-grid-body${gridAnimCls ? ` ${gridAnimCls}` : ''}`,
            style: { gridTemplateColumns: gridTemplateCols },
          },
          halfLines,
          h(
            'div',
            { className: 'fm-sched-gutter', style: { height: `${gridHeightPx}px` } },
            hourLabels,
            showNowLine
              ? h(
                  'div',
                  { className: 'fm-sched-now-lbl', style: { top: `${nowTopPx}px` } },
                  formatMinuteHHMM(nowMinutes),
                )
              : null,
          ),
          dayColumns,
        ),
      )
    }

    const activeDetailMatch =
      detailState.blockId &&
      (detailState.blockId === effectiveSelectedId ||
        (selectedBlock &&
          detailState.data &&
          detailState.data.session &&
          detailState.data.session.id === selectedBlock.sessionId))

    const patchDetailArchived = (nextArchived) => {
      setDetailState((prev) => {
        if (!prev || !prev.data || !prev.data.session) return prev
        return Object.assign({}, prev, {
          data: Object.assign({}, prev.data, {
            session: Object.assign({}, prev.data.session, { archived: nextArchived }),
          }),
        })
      })
      setScheduleData((prev) => {
        if (!prev || !Array.isArray(prev.blocks) || !selectedBlock) return prev
        return Object.assign({}, prev, {
          blocks: prev.blocks.map((b) =>
            b.sessionId === selectedBlock.sessionId ? Object.assign({}, b, { archived: nextArchived }) : b,
          ),
        })
      })
    }

    const handleCopyFilePath = (fp, absPath) => {
      if (
        typeof navigator !== 'undefined' &&
        navigator.clipboard &&
        typeof navigator.clipboard.writeText === 'function'
      ) {
        navigator.clipboard.writeText(absPath).catch(() => {})
      }
      setCopiedFile(fp)
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = null
        setCopiedFile((cur) => (cur === fp ? '' : cur))
      }, 1500)
    }

    const selectedWorkspaceObj = selectedBlock ? wsById.get(selectedBlock.workspaceId) || null : null
    const popoverEl = renderSchedulePopover({
      h,
      block: selectedBlock,
      workspace: selectedWorkspaceObj,
      pos: popoverPos,
      dragged: popoverDragged,
      highlightMsgIndex: selectedMsgIndex,
      popBodyRef,
      copiedFile,
      colorTheme,
      detail: activeDetailMatch ? detailState.data : null,
      detailLoading: activeDetailMatch && detailState.loading,
      detailError: activeDetailMatch ? detailState.error : '',
      organizeJob,
      wsColorMap: scheduleUi.wsColorMap || {},
      onStartDrag: handlePopoverDragStart,
      onOrganizePhases: startOrganizePhases,
      onCancelOrganize: cancelOrganizePhases,
      onJumpToTurn: (block, turn) => {
        if (!onJumpToSessionTurn) return
        onJumpToSessionTurn({
          workspacePath: block.workspacePath,
          sessionId: block.sessionId,
          targetTurn: turn.turn || 1,
          targetSeq: turn.seq || 0,
          expandToFull: true,
        })
      },
      onOpenPrimary: openPrimarySession,
      onAttachRef: (refObj) => {
        if (!onAttachRef) return
        if (refObj && refObj.kind === 'file') {
          onAttachRef(refObj)
          return
        }
        onAttachRef({
          kind: 'session',
          sessionId: refObj.sessionId,
          workspaceId: refObj.workspaceId,
          workspacePath: refObj.workspacePath,
          workspaceTitle: refObj.workspaceName,
          title: refObj.sessionTitle || refObj.title,
        })
      },
      onArchiveSession: (sid) => {
        if (!onArchiveSession) return
        patchDetailArchived(true)
        loadedEnvelopeRef.current = null
        Promise.resolve(onArchiveSession(sid)).finally(() => {
          setLocalRefreshSeq((n) => n + 1)
          if (onRefreshWorkspaces) onRefreshWorkspaces()
        })
      },
      onUnarchiveSession: (sid) => {
        if (!onUnarchiveSession) return
        patchDetailArchived(false)
        loadedEnvelopeRef.current = null
        Promise.resolve(onUnarchiveSession(sid)).finally(() => {
          setLocalRefreshSeq((n) => n + 1)
          if (onRefreshWorkspaces) onRefreshWorkspaces()
        })
      },
      onOpenFile,
      onCopyFilePath: handleCopyFilePath,
      onFileContextMenu,
    })

    // Hover Tooltip (Session-Title-First across single-message, multi-message, and chapter cards)
    const renderHoverTooltip = () => {
      if (!hoveredTip || !hoveredTip.block) return null
      const tb = hoveredTip.block
      const ws = wsById.get(tb.workspaceId) || { id: tb.workspaceId, path: tb.workspacePath }
      const wsCol = resolveWsColorCss(ws, scheduleUi.wsColorMap, colorTheme)
      const tipPos = hoverTipPosRef.current || hoveredTip
      const sessionLabel = resolveBlockSessionLabel(tb)

      if (hoveredTip.kind === 'msg' && hoveredTip.msg) {
        const m = hoveredTip.msg
        const isMulti = (tb.messages || []).length >= 2
        const tStart = isMulti ? m.startMin : (tb._origStartMin ?? tb.startMin)
        const tEnd = isMulti ? Math.max(m.endMin || m.startMin + 1, m.startMin + 1) : (tb._origEndMin ?? tb.endMin)
        const tDur = Math.max(1, tEnd - tStart)
        const metaPrefix = isMulti
          ? `#${m.index || 1} · ${formatMinuteHHMM(tStart)}`
          : `${formatMinuteHHMM(tStart)}–${formatMinuteHHMM(tEnd)} (${formatDurationLabel(tDur)})`
        const schedTag = m.isScheduled ? (m.triggerKind === 'webhook' ? '[Webhook]' : '[定时]') : ''
        return h(
          'div',
          {
            ref: hoverTipRef,
            className: 'fm-sched-ch-tip',
            role: 'tooltip',
            style: { left: `${tipPos.left}px`, top: `${tipPos.top}px` },
          },
          h(
            'div',
            { className: 'fm-sched-ch-tip-meta' },
            h('span', null, `${metaPrefix} · `),
            h('span', { style: { color: wsCol.textCss, fontWeight: 600 } }, sessionLabel),
            schedTag ? h('span', { className: 'fm-sched-msg-sched-tag' }, ` ${schedTag}`) : null,
            m.foldedCount > 0 ? h('span', { className: 'fm-sched-msg-wakeup-tag' }, `+${m.foldedCount}唤醒`) : null,
          ),
          h('div', { className: 'fm-sched-ch-tip-title' }, m.userPreview || tb.title),
          m.replyPreview ? h('div', { className: 'fm-sched-ch-tip-snip' }, m.replyPreview) : null,
        )
      }

      const tStart = tb._origStartMin ?? tb.startMin
      const tEnd = tb._origEndMin ?? tb.endMin
      const tDur = Math.max(1, tEnd - tStart)
      const tPt = tb.phaseType || 'none'
      const tLabel = PHASE_LABEL_MAP[tPt] || '未划章'
      return h(
        'div',
        {
          ref: hoverTipRef,
          className: 'fm-sched-ch-tip',
          role: 'tooltip',
          style: { left: `${tipPos.left}px`, top: `${tipPos.top}px` },
        },
        h(
          'div',
          { className: 'fm-sched-ch-tip-meta' },
          h(
            'span',
            null,
            `${formatMinuteHHMM(tStart)}–${formatMinuteHHMM(tEnd)} (${formatDurationLabel(tDur)}) · ${tLabel} · `,
          ),
          h('span', { style: { color: wsCol.textCss, fontWeight: 600 } }, sessionLabel),
        ),
        h('div', { className: 'fm-sched-ch-tip-title' }, tb.title),
        tb.snippet ? h('div', { className: 'fm-sched-ch-tip-snip' }, tb.snippet) : null,
      )
    }

    return h(
      'div',
      {
        ref: stageRef,
        className: 'fm-sched-stage',
        'data-fm-wm-schedule': '1',
        'data-fm-sched-layout': isTransposed ? 'transposed' : 'vertical',
        onClick: () => {
          if (nowFn() < suppressStageClickUntilRef.current) return
          if (optionsOpen) setOptionsOpen(false)
          if (sortOpen) setSortOpen(false)
          if (swatchOpenFor) setSwatchOpenFor('')
          if (effectiveSelectedId) dismissDetailPopover()
          if (Object.keys(scrubHighlights).length > 0) setScrubHighlights({})
        },
      },
      sidebarEl,
      h(
        'div',
        { className: 'fm-sched-cal-main' },
        toolbarEl,
        loadError
          ? h(
              'div',
              { className: 'fm-sched-err-bar', role: 'alert' },
              h('span', { className: 'fm-sched-err-text' }, `日程加载失败：${loadError}`),
              h(
                'button',
                {
                  type: 'button',
                  className: 'fm-sched-err-retry',
                  onClick: () => {
                    setLoadError('')
                    loadedEnvelopeRef.current = null
                    setLocalRefreshSeq((n) => n + 1)
                  },
                },
                '重试',
              ),
            )
          : null,
        syncBannerEl,
        nightBannerEl,
        mainCanvasEl,
      ),
      popoverEl,
      renderHoverTooltip(),
      h('div', { ref: scrubTipRef, className: 'fm-sched-scrub-tip', role: 'tooltip' }),
      settingsOpen
        ? h(ScheduleSettingsModal, {
            rpc,
            onClose: () => setSettingsOpen(false),
            onSettingsChanged: () => {
              loadedEnvelopeRef.current = null
              setLocalRefreshSeq((n) => n + 1)
            },
          })
        : null,
    )
  }

  return {
    WorkspaceScheduleView,
    consumeEscape,
  }
}

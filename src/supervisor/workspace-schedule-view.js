/**
 * Fantastical-grade Workspace Schedule Main View (`src/supervisor/workspace-schedule-view.js`).
 *
 * Layer 2 (`supervisor`), zero module-level mutable state, imports strictly inside `src/`.
 * Coordinates:
 * - 3-group floating glass toolbar (`< 今天 >` nowrap, tooltip-only parallel breakdown, `.fm-sched-net-lbl`);
 * - Scroll-linked sidebar (`renderScheduleSidebar`) with fixed 1/3/7-day bucket snapping;
 * - Editorial flat time grid (`0px` square `42px` cards, flush `2.5px` left bar, `@container` narrow cascade);
 * - Anchored directional detail popover (`renderSchedulePopover`) with scroll & agenda-focus auto-close;
 * - 15s visibility-gated polling + `partial: true` 300ms continuation + monotonic request seq guard;
 * - `consumeEscape()` strict priority cascade.
 */
import {
  SCHEDULE_MIN_BLOCK_PX,
  SCHEDULE_PHASE_TYPES,
  SCHEDULE_PX_PER_HOUR,
  buildCompositeLeftStripBackground,
  computeDurationStats,
  computeHoverTooltipPosition,
  computePopoverPosition,
  computeRequestWindowMs,
  filterScheduleBlocks,
  formatDurationLabel,
  formatMinuteHHMM,
  formatRangeTitle,
  formatWeekdayZh,
  get3DayBucketEnd,
  getActiveWorkspaceIdsInWindow,
  getAgendaDates,
  getVisibleDates,
  groupDayBlocksForGrid,
  packDayBlocks,
  resolveWsSwatchKey,
  shiftIsoDate,
  toLocalIsoDate,
} from './workspace-schedule-model.js'
import { DEFAULT_WORKSPACE_SCHEDULE_UI } from './workspace-schedule-state.js'
import { renderScheduleSidebar } from './workspace-schedule-sidebar.js'
import { renderSchedulePopover } from './workspace-schedule-popover.js'
import { animToggleClass, renderScheduleIcon, useSlidingThumb } from './workspace-schedule-kit.js'

const PHASE_LABEL_MAP = Object.freeze(
  SCHEDULE_PHASE_TYPES.reduce((acc, item) => {
    acc[item.key] = item.label
    return acc
  }, {}),
)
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

    const todayIso = toLocalIsoDate(nowFn())
    const todayYM = isoYearMonth(todayIso)

    const [anchorDate, setAnchorDate] = React.useState(todayIso)
    const [focusedDate, setFocusedDate] = React.useState(todayIso)
    const [miniYear, setMiniYear] = React.useState(todayYM.year)
    const [miniMonth, setMiniMonth] = React.useState(todayYM.month0)
    const [queryDraft, setQueryDraft] = React.useState('')
    const [query, setQuery] = React.useState('')
    const [visiblePhases, setVisiblePhases] = React.useState({})
    const [optionsOpen, setOptionsOpen] = React.useState(false)
    const [sortOpen, setSortOpen] = React.useState(false)
    const [swatchOpenFor, setSwatchOpenFor] = React.useState('')
    const [swatchAnchorTop, setSwatchAnchorTop] = React.useState(260)
    const [hoveredGroupKey, setHoveredGroupKey] = React.useState('')
    const [unlockedScrollIds, setUnlockedScrollIds] = React.useState({})
    const [hoveredChapterTip, setHoveredChapterTip] = React.useState(null)
    const [stageWidth, setStageWidth] = React.useState(0)
    const [gridAnim, setGridAnim] = React.useState({ dir: '', seq: 0 })
    const [miniAnim, setMiniAnim] = React.useState({ dir: '', seq: 0 })

    // Detail popover state
    const [selectedBlockId, setSelectedBlockId] = React.useState('')
    const [popoverPos, setPopoverPos] = React.useState(null)
    const [popoverDragged, setPopoverDragged] = React.useState(false)
    const [detailState, setDetailState] = React.useState({ blockId: '', data: null, loading: false, error: '' })
    const [organizeJob, setOrganizeJob] = React.useState(null)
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
            revision: 0,
          },
    )
    const [loading, setLoading] = React.useState(false)
    const [loadError, setLoadError] = React.useState('')

    // Refs (zero module-level mutable state)
    const stageRef = React.useRef(null)
    const calScrollRef = React.useRef(null)
    const agendaScrollRef = React.useRef(null)
    const spanSegRef = React.useRef(null)
    const spanThumbRef = React.useRef(null)
    const colorSegRef = React.useRef(null)
    const colorThumbRef = React.useRef(null)
    const dockSegRef = React.useRef(null)
    const dockThumbRef = React.useRef(null)
    const gapSegRef = React.useRef(null)
    const gapThumbRef = React.useRef(null)
    const chapterTipRef = React.useRef(null)
    const chapterTipPosRef = React.useRef({ left: 0, top: 0 })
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

    const getStageRect = () =>
      stageRef.current && typeof stageRef.current.getBoundingClientRect === 'function'
        ? stageRef.current.getBoundingClientRect()
        : { left: 0, top: 0, width: 1000, height: 680 }

    const effectiveData = snapshot.scheduleFixture ? snapshot.scheduleFixture : scheduleData
    const visibleDates = getVisibleDates(anchorDate, scheduleUi.span, todayIso)
    const visibleDatesKey = visibleDates.join(',')
    const hiddenWorkspaceIds = Array.isArray(scheduleUi.hiddenWorkspaceIds) ? scheduleUi.hiddenWorkspaceIds : []
    const visibleWorkspaces = React.useMemo(() => {
      const map = {}
      for (const wid of hiddenWorkspaceIds) {
        if (wid) map[wid] = false
      }
      return map
    }, [scheduleUi.hiddenWorkspaceIds])

    // Sidebar collapse: null follows stage width (<760px auto-collapses, Important #5)
    const sideCollapsed =
      scheduleUi.sideCollapsed === null
        ? stageWidth > 0 && stageWidth < AUTO_COLLAPSE_STAGE_PX
        : scheduleUi.sideCollapsed === true

    useSlidingThumb(React, spanSegRef, spanThumbRef, scheduleUi.span || '3day')
    useSlidingThumb(React, colorSegRef, colorThumbRef, scheduleUi.colorMode || 'phase')
    useSlidingThumb(React, dockSegRef, dockThumbRef, scheduleUi.sideTab || 'agenda', sideCollapsed ? 'c' : 'o')
    useSlidingThumb(React, gapSegRef, gapThumbRef, String(scheduleUi.gapMinutes || 30), optionsOpen ? 'open' : 'closed')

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
      selectedBlockAnchorRef.current = null
      setPopoverPos(null)
      setPopoverDragged(false)
      setHoveredChapterTip(null)
      setDetailState({ blockId: '', data: null, loading: false, error: '' })
      setOrganizeJob(null)
      orgReqSeqRef.current += 1
      lastBlockClickRef.current = { id: '', ts: 0 }
      if (orgPollTimerRef.current) {
        clearTimeout(orgPollTimerRef.current)
        orgPollTimerRef.current = null
      }
    }

    // Auto-reset unlocked multi-chapter internal scroll states whenever leaving the current 1/3/7-day bucket
    React.useEffect(() => {
      setUnlockedScrollIds((prev) => (Object.keys(prev).length > 0 ? {} : prev))
      setHoveredChapterTip(null)
    }, [visibleDatesKey, scheduleUi.span])

    // Cleanup Escape handler, listeners, and timers on unmount
    React.useEffect(
      () => () => {
        currentEscapeHandler = null
        if (typeof popDragCleanupRef.current === 'function') popDragCleanupRef.current()
        if (partialTimerRef.current) clearTimeout(partialTimerRef.current)
        if (orgPollTimerRef.current) clearTimeout(orgPollTimerRef.current)
      },
      [],
    )

    // Observe stage width so `sideCollapsed === null` auto-collapses under 760px (Important #5)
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

    // Fetch Host schedule data (skipped when fixture supplied or rpc absent)
    React.useEffect(() => {
      if (snapshot.scheduleFixture || !rpc) return undefined
      let disposed = false
      let partialAttempts = 0
      let prevSynced = -1
      const win = computeRequestWindowMs(visibleDates, miniYear, miniMonth)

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
                  // Back off gently while a large session finishes background migration so
                  // we keep polling until completion without hammering the Host.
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

      fetchOnce()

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
    }, [
      visibleDatesKey,
      miniYear,
      miniMonth,
      scheduleUi.gapMinutes,
      scheduleUi.includeArchived,
      scheduleUi.hideShortBlocks,
      scheduleUi.includeSidechat,
      scheduleUi.includeSubagent,
      scheduleUi.includeInternal,
      props.refreshToken,
      localRefreshSeq,
    ])

    // Scroll sidebar agenda cleanly to target date (exact grp.offsetTop + optional subOffset, 0px flush seam)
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
    const navigateToDate = (iso, { syncAgenda = true, fadeIfSameWindow = false } = {}) => {
      dismissDetailPopover()
      if (!visibleDates.includes(iso)) {
        const lastVisible = visibleDates[visibleDates.length - 1] || ''
        triggerGridAnim(iso > lastVisible ? 'next' : 'prev')
      } else if (fadeIfSameWindow) {
        triggerGridAnim('fade')
      }
      setFocusedDate(iso)
      setAnchorDate(scheduleUi.span === '3day' ? get3DayBucketEnd(iso, todayIso) : iso)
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
      const nextDates = getVisibleDates(nextAnchor, scheduleUi.span, todayIso)
      const nextFocus = dir > 0 ? nextDates[0] : nextDates[nextDates.length - 1]
      dismissDetailPopover()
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
    const workspaces = Array.isArray(effectiveData.workspaces) ? effectiveData.workspaces : []
    const wsById = new Map(workspaces.map((w) => [w.id, w]))

    const baseFilters = {
      visibleDates,
      visibleWorkspaces,
      visiblePhases,
      includeArchived: scheduleUi.includeArchived,
      hideShortBlocks: scheduleUi.hideShortBlocks,
      query,
    }

    // Active workspaces in visible window computed STRICTLY BEFORE workspace checkbox filtering (Review Focus #3)
    const activeWorkspaceIds = getActiveWorkspaceIdsInWindow(allBlocks, baseFilters)

    // Visible blocks in current day / 3-day / week window
    const windowBlocks = filterScheduleBlocks(allBlocks, baseFilters)
    const windowStats = computeDurationStats(windowBlocks)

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

    // Agenda list covers buffered range (-21d .. +35d around miniMonth) union visibleDates so
    // scrolling downward across month-end always reaches next month's 1st cleanly without hitting bottom.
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

    // Flush deferred agenda scroll synchronously before paint after React commits month/tab changes,
    // and re-pin the programmatic target date once async RPC blocks arrive for the new month.
    const agendaLayoutKey = `${agendaDatesKey}|${Number(effectiveData.revision) || 0}|${agendaFilteredBlocks.length}`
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

    // Re-bind selectedBlock cleanly across raw->phase or gapMinutes id changes (Important #3)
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

    // Register Escape handler in strict priority order (uses live effectiveSelectedId so dangling id never swallows Esc)
    currentEscapeHandler = () => {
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

    // Open directional detail popover & fetch on-demand turn details
    const openBlockDetail = (block, ev, overrideRect = null) => {
      if (!block) return
      const tsNow = nowFn()
      if (lastBlockClickRef.current.id === block.id && tsNow - lastBlockClickRef.current.ts < DOUBLE_CLICK_MS) {
        lastBlockClickRef.current = { id: '', ts: 0 }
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
          onJumpToSessionTurn({
            workspacePath: block.workspacePath,
            sessionId: block.sessionId,
            targetTurn: block.firstTurn || 1,
            targetSeq: block.firstSeq || block.startSeq || 0,
            expandToFull: false,
          })
          return
        }
      }
      lastBlockClickRef.current = { id: block.id, ts: tsNow }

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
      setPopoverPos(pos)
      setPopoverDragged(false)
      setHoveredChapterTip(null)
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
          .catch((err) => {
            if (typeof console !== 'undefined' && typeof console.warn === 'function') {
              console.warn('[workspace-schedule] organize status reconnect failed', err)
            }
          })
      }
    }

    // Pointer drag for anchored detail popover (auto-hides caret, suppresses release click, full cleanup)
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
            if (!j) return
            setOrganizeJob((prev) =>
              Object.assign({}, j, {
                cancelling: false,
                error: j.error || (j.status === 'running' && prev && prev.error ? prev.error : ''),
              }),
            )
            if (j.status === 'running') {
              orgPollTimerRef.current = setTimeout(pollStatus, 800)
            } else if (j.status === 'done' && j.addedCount > 0) {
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

    // On-demand chaptering inside detail popover (guarded with monotonic orgReqSeqRef).
    // Delegates cross-month existing-phase detection to Host SQLite via `scope: 'full-unorganized'`
    // so earlier-month phases outside the visible schedule window are never accidentally wiped.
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
            if (job.addedCount > 0) setLocalRefreshSeq((n) => n + 1)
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

    // Agenda scroll sync: updates focusedDate; only changes anchorDate when leaving visibleDates; auto-closes detail popover!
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

    // Manual right-grid scroll auto-closes detail popover & hover tooltip (guarded against programmatic scroll)
    const handleGridScroll = () => {
      if (hoveredChapterTip) setHoveredChapterTip(null)
      if (nowFn() < programmaticGridScrollUntilRef.current) return
      if (effectiveSelectedId) dismissDetailPopover()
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
      miniYear,
      miniMonth,
      miniAnim,
      todayIso,
      focusedDate,
      visibleDates,
      monthPips: effectiveData.monthPips || {},
      agendaDates,
      agendaBlocksByDate,
      selectedBlockId: effectiveSelectedId,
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
      agendaScrollRef,
      dockSegRef,
      dockThumbRef,
      onMiniPrev: () => stepMiniMonth(-1),
      onMiniNext: () => stepMiniMonth(1),
      onSelectMiniDate: (iso) => navigateToDate(iso, { syncAgenda: true }),
      onAgendaScroll: handleAgendaScroll,
      onSelectAgendaBlock: (block, ev) => {
        stickyAgendaTargetRef.current = null
        setFocusedDate(block.date)
        if (!visibleDates.includes(block.date)) {
          const lastVisible = visibleDates[visibleDates.length - 1] || ''
          triggerGridAnim(block.date > lastVisible ? 'next' : 'prev')
          setAnchorDate(scheduleUi.span === '3day' ? get3DayBucketEnd(block.date, todayIso) : block.date)
        }
        // Sync-scroll right grid to highlight the target block (guarded against auto-close),
        // while anchoring the detail popover directly beside the clicked left-sidebar Agenda item!
        const gridEl = calScrollRef.current
        if (gridEl) {
          const blockTopPx = ((Math.max(startHour * 60, block.startMin) - startHour * 60) / 60) * SCHEDULE_PX_PER_HOUR
          programmaticGridScrollUntilRef.current = nowFn() + 450
          if (typeof gridEl.scrollTop === 'number') gridEl.scrollTop = Math.max(0, blockTopPx - 80)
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
        openBlockDetail(block, ev, agendaRect)
      },
      onSetSideTab: (tab) => {
        if (tab === 'agenda') pendingAgendaScrollRef.current = { iso: focusedDate, subOffset: 0, guardMs: 240 }
        patchUi({ sideTab: tab })
      },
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
          setSwatchAnchorTop(Math.max(12, Math.min(Math.max(40, stR.height - 96), relY)))
        }
        setSwatchOpenFor(wsId)
      },
      onPickWorkspaceSwatch: (wsId, swatchKey) => {
        const nextMap = Object.assign({}, scheduleUi.wsColorMap || {}, { [wsId]: swatchKey })
        patchUi({ wsColorMap: nextMap })
        setSwatchOpenFor('')
      },
      onTogglePhaseType: (phaseKey) => {
        setVisiblePhases((prev) => {
          const cur = Object.hasOwn(prev, phaseKey) ? prev[phaseKey] !== false : true
          return Object.assign({}, prev, { [phaseKey]: !cur })
        })
      },
    })

    // 3-Group Floating Glass Toolbar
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
      // Center group: [ 日 | 三天 | 周 ]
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
            placeholder: '搜索标题、会话或工作区…',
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
                h(
                  'div',
                  null,
                  h('div', { className: 'fm-sched-opts-title' }, '显示与过滤'),
                  [
                    { key: 'includeArchived', label: '显示已归档会话' },
                    { key: 'hideShortBlocks', label: '隐藏极短对话（1轮≤2分）' },
                    { key: 'showTurnBadge', label: '卡片显示轮数徽章' },
                    { key: 'includeSidechat', label: '包含顺便问（Sidechat）' },
                    { key: 'includeSubagent', label: '包含子智能体' },
                    { key: 'includeInternal', label: '包含内部 Agent 会话' },
                    { key: 'showNight', label: '显示 00:00–24:00 全天' },
                  ].map((opt) =>
                    h(
                      'label',
                      { key: opt.key, className: 'fm-sched-opts-check' },
                      h('span', null, opt.label),
                      h('input', {
                        type: 'checkbox',
                        checked: Boolean(scheduleUi[opt.key]),
                        onChange: () => patchUi({ [opt.key]: !scheduleUi[opt.key] }),
                      }),
                    ),
                  ),
                ),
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

    // Grid column headers & body
    const gridTemplateCols = `54px repeat(${visibleDates.length}, minmax(0, 1fr))`
    const blocksByDay = new Map()
    for (const d of visibleDates) blocksByDay.set(d, [])
    for (const b of windowBlocks) {
      if (blocksByDay.has(b.date)) blocksByDay.get(b.date).push(b)
    }

    const colHeadersEl = h(
      'div',
      { className: 'fm-sched-col-headers', style: { gridTemplateColumns: gridTemplateCols } },
      h('div', { className: 'fm-sched-gutter-head' }, tzGmtLabel()),
      visibleDates.map((iso) => {
        const dayBlocks = blocksByDay.get(iso) || []
        const stats = computeDurationStats(dayBlocks)
        const dayNum = Number(iso.slice(8, 10))
        const wd = formatWeekdayZh(iso)
        const isWeekend = wd === '周六' || wd === '周日'
        const isToday = iso === todayIso
        const isFocused = iso === focusedDate
        const cls = ['fm-sched-day-head']
        if (isWeekend) cls.push('is-weekend')
        if (isToday) cls.push('is-today')
        if (isFocused) cls.push('is-focused')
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

    // Hourly labels + shared half-hour dashed lines (aligned with .fm-sched-grid-body padding-top: 10px)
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

    const enterChapterTooltip = (ch, ev) => {
      if (!ch || !ev) return
      const pos = computeHoverTooltipPosition(ev.clientX, ev.clientY, getStageRect())
      chapterTipPosRef.current = pos
      setHoveredChapterTip({ block: ch, left: pos.left, top: pos.top })
    }

    // Mutate tooltip DOM coordinates directly on pointer movement so high-frequency mousemove
    // never triggers full WorkspaceScheduleView React re-renders (docs/dev/pitfalls.md #17).
    const moveChapterTooltip = (ev) => {
      if (!ev) return
      const pos = computeHoverTooltipPosition(ev.clientX, ev.clientY, getStageRect())
      chapterTipPosRef.current = pos
      const tipEl = chapterTipRef.current
      if (tipEl && tipEl.style) {
        tipEl.style.left = `${pos.left}px`
        tipEl.style.top = `${pos.top}px`
      }
    }

    const toggleCardScroll = (groupId) => {
      setHoveredChapterTip(null)
      setUnlockedScrollIds((prev) => {
        const next = Object.assign({}, prev)
        if (next[groupId]) delete next[groupId]
        else next[groupId] = true
        return next
      })
    }

    const unlockCardScroll = (groupId) => {
      setHoveredChapterTip(null)
      setUnlockedScrollIds((prev) => (prev[groupId] ? prev : Object.assign({}, prev, { [groupId]: true })))
    }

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
      const wd = formatWeekdayZh(iso)
      const isWeekend = wd === '周六' || wd === '周日'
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

          // Single-chapter or raw stretch -> render crisp existing flat card unchanged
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
            const wsSwatch = resolveWsSwatchKey(ws, scheduleUi.wsColorMap)
            const wsColorCss = `var(--fm-sched-ws-${wsSwatch})`
            const pt = b.phaseType || 'none'
            const barCss = scheduleUi.colorMode === 'workspace' ? wsColorCss : `var(--fm-sched-ph-${pt})`
            const bgCss =
              scheduleUi.colorMode === 'workspace' ? `var(--fm-sched-ws-${wsSwatch}-bg)` : `var(--fm-sched-ph-${pt}-bg)`

            const cardCls = ['fm-sched-ev']
            if (heightPx <= 46) cardCls.push('is-compact')
            else if (heightPx < 74) cardCls.push('is-medium')
            if (b.id === effectiveSelectedId) cardCls.push('is-selected')
            if (hoveredGroupKey && b.groupKey === hoveredGroupKey && b.id !== effectiveSelectedId)
              cardCls.push('is-sibling')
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
              badges.push(h('span', { key: 'part', className: 'fm-sched-ev-part-pill' }, `${b.partIdx}/${b.partTotal}`))
            }
            if (scheduleUi.showTurnBadge === true) {
              badges.push(h('span', { key: 'turns', className: 'fm-sched-ev-turn-pill' }, `${b.turnCount}轮`))
            }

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
                  openBlockDetail(Object.assign({}, b, { startMin: displayStart, endMin: displayEnd }), ev)
                },
                onMouseEnter: () => {
                  if (b.partTotal > 1) setHoveredGroupKey(b.groupKey)
                },
                onMouseLeave: () => {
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
                  h('span', { className: 'fm-sched-ev-ws', style: { color: wsColorCss } }, b.workspaceName),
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
          const wsSwatch = resolveWsSwatchKey(ws, scheduleUi.wsColorMap)
          const wsColorCss = `var(--fm-sched-ws-${wsSwatch})`
          const domPt = entry.dominantPhaseType || 'none'
          const barSolidCss = scheduleUi.colorMode === 'workspace' ? wsColorCss : `var(--fm-sched-ph-${domPt})`
          const bgCss =
            scheduleUi.colorMode === 'workspace'
              ? `var(--fm-sched-ws-${wsSwatch}-bg)`
              : `var(--fm-sched-ph-${domPt}-bg)`
          const stripBg = buildCompositeLeftStripBackground(chapters, scheduleUi.colorMode, wsColorCss)

          const containsSelected = chapters.some((ch) => ch.id === effectiveSelectedId)
          const containsSibling = Boolean(
            hoveredGroupKey && chapters.some((ch) => ch.groupKey === hoveredGroupKey && ch.id !== effectiveSelectedId),
          )
          const cardCls = ['fm-sched-ev', 'is-multi']
          if (isShortMulti) cardCls.push('is-short-multi')
          if (isScrollOpen) cardCls.push('is-scroll-open')
          if (containsSelected) cardCls.push('is-selected')
          if (containsSibling) cardCls.push('is-sibling')
          if (entry.isLive) cardCls.push('is-live')

          const openChapterFromCard = (ch, ev) => {
            if (ev && ev.stopPropagation) ev.stopPropagation()
            setHoveredChapterTip(null)
            const targetEl = ev && ev.currentTarget ? ev.currentTarget : null
            const outerEl = targetEl && typeof targetEl.closest === 'function' ? targetEl.closest('.fm-sched-ev') : null
            let anchorRect = null
            if (outerEl && typeof outerEl.getBoundingClientRect === 'function') {
              const oR = outerEl.getBoundingClientRect()
              const rR =
                targetEl && typeof targetEl.getBoundingClientRect === 'function' ? targetEl.getBoundingClientRect() : oR
              anchorRect = { left: oR.left, right: oR.right, top: rR.top, bottom: rR.bottom }
            }
            const origStart = ch._origStartMin ?? ch.startMin
            const origEnd = ch._origEndMin ?? ch.endMin
            openBlockDetail(Object.assign({}, ch, { startMin: origStart, endMin: origEnd }), ev, anchorRect)
          }

          const renderChapterRow = (ch, inlineMoreCount = 0) => {
            const chStart = ch._origStartMin ?? ch.startMin
            const chPt = ch.phaseType || 'none'
            const dotCss = scheduleUi.colorMode === 'workspace' ? wsColorCss : `var(--fm-sched-ph-${chPt})`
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
                onMouseMove: (ev) => moveChapterTooltip(ev),
                onMouseLeave: () => {
                  setHoveredChapterTip(null)
                  if (hoveredGroupKey === ch.groupKey) setHoveredGroupKey('')
                },
                onClick: (ev) => openChapterFromCard(ch, ev),
              },
              h('span', { className: 'fm-sched-ch-dot', style: { background: dotCss } }),
              h('span', { className: 'fm-sched-ch-time' }, formatMinuteHHMM(chStart)),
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
                        setHoveredChapterTip(null)
                      },
                      onMouseMove: (ev) => {
                        if (ev && ev.stopPropagation) ev.stopPropagation()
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
                h('span', { className: 'fm-sched-ev-ws', style: { color: wsColorCss } }, entry.workspaceName),
              ),
              h(
                'div',
                { className: 'fm-sched-ev-badges' },
                scheduleUi.showTurnBadge === true
                  ? h('span', { key: 'turns', className: 'fm-sched-ev-turn-pill' }, `${entry.totalTurns}轮`)
                  : null,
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
              ),
            ),
            h(
              'div',
              {
                className: `fm-sched-ch-list${isScrollOpen ? ' is-scroll' : ''}`,
                onScroll: () => {
                  if (hoveredChapterTip) setHoveredChapterTip(null)
                },
              },
              bodyRows,
            ),
          )
        }),
      )
    })

    const gridAnimCls = animToggleClass('is-slide', gridAnim)
    const gridScrollEl = h(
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
            ? h('div', { className: 'fm-sched-now-lbl', style: { top: `${nowTopPx}px` } }, formatMinuteHHMM(nowMinutes))
            : null,
        ),
        dayColumns,
      ),
    )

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

    const popoverEl = renderSchedulePopover({
      h,
      block: selectedBlock,
      pos: popoverPos,
      dragged: popoverDragged,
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
      onOpenPrimary: (block) => {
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
          onJumpToSessionTurn({
            workspacePath: block.workspacePath,
            sessionId: block.sessionId,
            targetTurn: block.firstTurn || 1,
            targetSeq: block.firstSeq || block.startSeq || 0,
            expandToFull: false,
          })
        }
      },
      onAttachRef: (block) => {
        if (!onAttachRef) return
        onAttachRef({
          kind: 'session',
          sessionId: block.sessionId,
          workspaceId: block.workspaceId,
          workspacePath: block.workspacePath,
          workspaceTitle: block.workspaceName,
          title: block.sessionTitle || block.title,
        })
      },
      onArchiveSession: (sid) => {
        if (!onArchiveSession) return
        patchDetailArchived(true)
        Promise.resolve(onArchiveSession(sid)).finally(() => {
          setLocalRefreshSeq((n) => n + 1)
          if (onRefreshWorkspaces) onRefreshWorkspaces()
        })
      },
      onUnarchiveSession: (sid) => {
        if (!onUnarchiveSession) return
        patchDetailArchived(false)
        Promise.resolve(onUnarchiveSession(sid)).finally(() => {
          setLocalRefreshSeq((n) => n + 1)
          if (onRefreshWorkspaces) onRefreshWorkspaces()
        })
      },
    })

    return h(
      'div',
      {
        ref: stageRef,
        className: 'fm-sched-stage',
        'data-fm-wm-schedule': '1',
        onClick: () => {
          if (nowFn() < suppressStageClickUntilRef.current) return
          if (optionsOpen) setOptionsOpen(false)
          if (sortOpen) setSortOpen(false)
          if (swatchOpenFor) setSwatchOpenFor('')
          if (effectiveSelectedId) dismissDetailPopover()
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
                    setLocalRefreshSeq((n) => n + 1)
                  },
                },
                '重试',
              ),
            )
          : null,
        syncBannerEl,
        nightBannerEl,
        gridScrollEl,
      ),
      popoverEl,
      hoveredChapterTip && hoveredChapterTip.block
        ? (() => {
            const tb = hoveredChapterTip.block
            const tStart = tb._origStartMin ?? tb.startMin
            const tEnd = tb._origEndMin ?? tb.endMin
            const tDur = Math.max(1, tEnd - tStart)
            const tPt = tb.phaseType || 'none'
            const tLabel = PHASE_LABEL_MAP[tPt] || '未划章'
            const tipPos = chapterTipPosRef.current || hoveredChapterTip
            return h(
              'div',
              {
                ref: chapterTipRef,
                className: 'fm-sched-ch-tip',
                role: 'tooltip',
                style: {
                  left: `${tipPos.left}px`,
                  top: `${tipPos.top}px`,
                },
              },
              h(
                'div',
                { className: 'fm-sched-ch-tip-meta' },
                `${formatMinuteHHMM(tStart)}–${formatMinuteHHMM(tEnd)} (${formatDurationLabel(tDur)}) · ${tLabel} · ${tb.turnCount || 1}轮`,
              ),
              h('div', { className: 'fm-sched-ch-tip-title' }, tb.title),
              tb.snippet ? h('div', { className: 'fm-sched-ch-tip-snip' }, tb.snippet) : null,
            )
          })()
        : null,
    )
  }

  return {
    WorkspaceScheduleView,
    consumeEscape,
  }
}

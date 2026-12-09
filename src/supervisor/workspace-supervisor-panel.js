/**
 * M9.5-S1 AI Supervisor Panel (left column of WorkspaceManager).
 *
 * Implements:
 * - Segmented top tabs: `[ 对话 | 简报 | 待处理(N) ]`
 * - Persistent amber alert banner whenever any workspace has pending items
 * - Independent Briefing tab:
 *   - Upper card: workspace briefing strictly from the newest 3 ordinary
 *     parent-session turns (never subagents)
 *   - Lower list: subagent 3-line progress diagnosis (opening task prompt +
 *     up to 20 tail events + live stream snippet) with [ 活跃 | 全部 ] filter
 * - Global Pending Inbox tab:
 *   - Aggregates live `uiSession` carriers + Host `pendingInbox` fallback items
 *     across ALL workspaces
 *   - Renders shared `NativePendingCard` (explicit manual click only; never
 *     auto-approves) or `[打开会话处理]` when no live carrier is mounted
 * - Stage-1 Chat tab previewing the upcoming Stage-2/3 [ Chat | Task ] switcher
 *
 * Zero module-level mutable state; never writes canonical `panelState`.
 */
import { createInteractiveCard, createNativePendingCard } from '../ai/interactive-card.js'
import { formatRelativeTime } from './workspace-manager-format.js'
import {
  SUPERVISOR_CHAT_MODES,
  SUPERVISOR_TABS,
  loadSupervisorUi,
  saveSupervisorUi,
} from './workspace-supervisor-state.js'
import { createSupervisorChatView } from './workspace-supervisor-chat.js'
import {
  countPendingByKind,
  filterBriefingSubagents,
  formatWaitingDuration,
  mergePendingInboxItems,
  parseBriefingSections,
  shouldAutoRequestBriefing,
} from './workspace-supervisor-model.js'

const POLL_VISIBLE_MS = 2500
const POLL_HIDDEN_MS = 15000
const QUEUED_FOLLOW_MS = 900
const BRIEFING_AUTO_COOLDOWN_MS = 20000
const MAX_AUTO_SUBAGENTS = 3

const TAB_LABELS = Object.freeze({
  chat: '对话',
  briefing: '简报',
  pending: '待处理',
})

const PENDING_KIND_LABELS = Object.freeze({
  approval: '审批',
  'plan-review': '计划确认',
  question: '提问',
})

function defaultStorage() {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    return null
  }
}

function fixtureBriefingFor(fixture, workspaceId) {
  if (!fixture || typeof fixture !== 'object' || !fixture.briefing || typeof fixture.briefing !== 'object') {
    return null
  }
  const source = fixture.briefing
  if (workspaceId && source[workspaceId] && typeof source[workspaceId] === 'object') {
    return source[workspaceId]
  }
  if (source.workspace || source.briefing || Array.isArray(source.subagents)) {
    return source
  }
  return null
}

function subagentDisplayName(sub) {
  if (!sub || typeof sub !== 'object') return '子智能体'
  const label = typeof sub.subagentLabel === 'string' && sub.subagentLabel.trim() ? sub.subagentLabel.trim() : ''
  const name = typeof sub.subagentName === 'string' && sub.subagentName.trim() ? sub.subagentName.trim() : ''
  const title = typeof sub.title === 'string' && sub.title.trim() ? sub.title.trim() : ''
  return label || name || title || sub.sessionId || '子智能体'
}

function subagentStatusBadge(sub) {
  if (!sub || typeof sub !== 'object') return { kind: 'idle', label: '已完成' }
  if (sub.pending) return { kind: 'pending', label: '待处理' }
  if (sub.error) return { kind: 'error', label: '异常' }
  if (sub.running) return { kind: 'running', label: '运行中' }
  return { kind: 'idle', label: '已完成' }
}

export function createSupervisorPanel(deps = {}) {
  const h = deps.h
  const React = deps.React
  const rpc = typeof deps.rpc === 'function' ? deps.rpc : null
  const storage = deps.storage === undefined ? defaultStorage() : deps.storage
  const setTip = typeof deps.setTip === 'function' ? deps.setTip : () => {}
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now()
  const onDataRequest = typeof deps.onDataRequest === 'function' ? deps.onDataRequest : () => {}
  const onOpenSession = typeof deps.onOpenSession === 'function' ? deps.onOpenSession : () => {}
  const onOpenSubagent = typeof deps.onOpenSubagent === 'function' ? deps.onOpenSubagent : () => {}
  const onSelectWorkspace = typeof deps.onSelectWorkspace === 'function' ? deps.onSelectWorkspace : () => {}
  const onClearFocusedSession = typeof deps.onClearFocusedSession === 'function' ? deps.onClearFocusedSession : () => {}

  const InteractiveCard = createInteractiveCard({ h, React, setTip })
  const NativePendingCard = createNativePendingCard({ h, React, InteractiveCard })
  const chatView = createSupervisorChatView({
    h,
    React,
    uiPrimitives: deps.uiPrimitives || null,
    rowsView: deps.rowsView || null,
    rpc,
    setTip,
    notificationCenter: deps.notificationCenter || null,
    now,
    markdownProvider: deps.markdownProvider || null,
    onRefreshWorkspaces: deps.onRefreshWorkspaces,
  })

  function refreshSvg() {
    return h(
      'svg',
      {
        className: 'fm-wm-pv-svg-icon',
        viewBox: '0 0 24 24',
        width: '12',
        height: '12',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: '2',
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
      },
      h('polyline', { points: '23 4 23 10 17 10' }),
      h('path', { d: 'M20.49 15a9 9 0 1 1-2.12-9.36L23 10' }),
    )
  }

  function openExternalSvg() {
    return h(
      'svg',
      {
        className: 'fm-wm-pv-svg-icon',
        viewBox: '0 0 24 24',
        width: '11',
        height: '11',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: '2',
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
      },
      h('path', { d: 'M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6' }),
      h('polyline', { points: '15 3 21 3 21 9' }),
      h('line', { x1: '10', y1: '14', x2: '21', y2: '3' }),
    )
  }

  function briefingEmptySvg() {
    return h(
      'svg',
      {
        className: 'fm-wm-sup-empty-svg',
        viewBox: '0 0 24 24',
        width: '18',
        height: '18',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: '1.7',
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
      },
      h('path', { d: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z' }),
      h('polyline', { points: '14 2 14 8 20 8' }),
      h('line', { x1: '8', y1: '13', x2: '16', y2: '13' }),
      h('line', { x1: '8', y1: '17', x2: '13', y2: '17' }),
    )
  }

  function inboxEmptySvg() {
    return h(
      'svg',
      {
        className: 'fm-wm-sup-empty-svg',
        viewBox: '0 0 24 24',
        width: '18',
        height: '18',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: '1.7',
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
      },
      h('polyline', { points: '22 12 16 12 14 15 10 15 8 12 2 12' }),
      h('path', {
        d: 'M5.45 5.11L2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z',
      }),
    )
  }

  function SupervisorPanel(props = {}) {
    const workspace = props.workspace && typeof props.workspace === 'object' ? props.workspace : null
    const workspaceId = workspace && workspace.id ? String(workspace.id) : ''
    const workspaceTitle =
      (workspace &&
        (workspace.title ||
          String(workspace.path || '')
            .replace(/\\/g, '/')
            .split('/')
            .filter(Boolean)
            .pop())) ||
      workspaceId
    const focusedSessionId =
      typeof props.focusedSessionId === 'string' && props.focusedSessionId.trim() ? props.focusedSessionId.trim() : null
    const snapshot = props.snapshot && typeof props.snapshot === 'object' ? props.snapshot : {}
    const includeArchived = Boolean(props.includeArchived === true)
    const refreshToken = Number(props.refreshToken) || 0
    const nativePendingList = Array.isArray(props.nativePendingList) ? props.nativePendingList : []
    const fixture = snapshot.wmFixture && typeof snapshot.wmFixture === 'object' ? snapshot.wmFixture : null

    const initialUiRef = React.useRef(null)
    if (initialUiRef.current === null) initialUiRef.current = loadSupervisorUi(storage)
    const [ui, setUi] = React.useState(initialUiRef.current)
    const [uncontrolledRefs, setUncontrolledRefs] = React.useState([])
    const activeRefs = Array.isArray(props.refs) ? props.refs : uncontrolledRefs
    const handleRefsChange = typeof props.onRefsChange === 'function' ? props.onRefsChange : setUncontrolledRefs
    const requestedTabSeq =
      props.requestedTabEvent && Number.isFinite(Number(props.requestedTabEvent.seq))
        ? Number(props.requestedTabEvent.seq)
        : 0
    const lastTabRequestSeqRef = React.useRef(0)

    React.useEffect(() => {
      if (!requestedTabSeq || requestedTabSeq === lastTabRequestSeqRef.current) return
      lastTabRequestSeqRef.current = requestedTabSeq
      const req = props.requestedTabEvent || {}
      setUi((prev) => {
        const nextTab = SUPERVISOR_TABS.includes(req.tab) ? req.tab : prev.activeTab
        const nextMode = SUPERVISOR_CHAT_MODES.includes(req.chatMode) ? req.chatMode : prev.chatMode
        if (prev.activeTab === nextTab && prev.chatMode === nextMode) return prev
        return Object.assign({}, prev, { activeTab: nextTab, chatMode: nextMode })
      })
    }, [requestedTabSeq])

    const [briefingState, setBriefingState] = React.useState(() => ({
      workspaceId: '',
      status: 'empty',
      error: null,
      focusedSessionId: null,
      includeArchived: false,
      briefing: {
        status: 'empty',
        text: null,
        error: null,
        turnCount: 0,
        updatedAt: null,
        cooldownRemainingMs: 0,
        stale: false,
      },
      subagents: [],
    }))
    const [hostPendingItems, setHostPendingItems] = React.useState([])
    const [hostPendingError, setHostPendingError] = React.useState(null)

    const mountedRef = React.useRef(true)
    const activeWorkspaceRef = React.useRef(workspaceId)
    activeWorkspaceRef.current = workspaceId
    const activeFocusedRef = React.useRef(focusedSessionId)
    activeFocusedRef.current = focusedSessionId
    const activeIncludeArchivedRef = React.useRef(includeArchived)
    activeIncludeArchivedRef.current = includeArchived
    const activeTabRef = React.useRef(ui.activeTab)
    activeTabRef.current = ui.activeTab
    const autoRequestedRef = React.useRef(new Map())
    const wrappedCarriersRef = React.useRef(null)
    if (!wrappedCarriersRef.current) wrappedCarriersRef.current = new WeakMap()
    const queuedFollowTimerRef = React.useRef(0)

    React.useEffect(() => {
      saveSupervisorUi(storage, ui)
    }, [ui])

    React.useEffect(() => {
      if (queuedFollowTimerRef.current) {
        clearTimeout(queuedFollowTimerRef.current)
        queuedFollowTimerRef.current = 0
      }
    }, [workspaceId, focusedSessionId, includeArchived, ui.activeTab])

    React.useEffect(
      () => () => {
        mountedRef.current = false
        if (queuedFollowTimerRef.current) {
          clearTimeout(queuedFollowTimerRef.current)
          queuedFollowTimerRef.current = 0
        }
      },
      [],
    )

    const effectiveBriefing = React.useMemo(() => {
      if (!workspaceId) {
        return {
          workspaceId: '',
          status: 'empty',
          error: null,
          focusedSessionId: null,
          includeArchived: false,
          briefing: {
            status: 'empty',
            text: null,
            error: null,
            turnCount: 0,
            updatedAt: null,
            cooldownRemainingMs: 0,
            stale: false,
          },
          subagents: [],
        }
      }
      if (fixture) {
        const fx = fixtureBriefingFor(fixture, workspaceId)
        if (fx) {
          return {
            workspaceId,
            status: 'ready',
            error: fx.error || null,
            focusedSessionId: fx.focusedSessionId || focusedSessionId || null,
            includeArchived,
            briefing: fx.briefing || {
              status: 'empty',
              text: null,
              error: null,
              turnCount: 0,
              updatedAt: null,
              cooldownRemainingMs: 0,
              stale: false,
            },
            subagents: Array.isArray(fx.subagents) ? fx.subagents : [],
          }
        }
      }
      if (
        briefingState &&
        briefingState.workspaceId === workspaceId &&
        (briefingState.focusedSessionId || null) === (focusedSessionId || null) &&
        Boolean(briefingState.includeArchived) === includeArchived
      ) {
        return briefingState
      }
      return {
        workspaceId,
        status: rpc ? 'loading' : 'empty',
        error: null,
        focusedSessionId,
        includeArchived,
        briefing: {
          status: 'idle',
          text: null,
          error: null,
          turnCount: 0,
          updatedAt: null,
          cooldownRemainingMs: 0,
          stale: false,
        },
        subagents: [],
      }
    }, [workspaceId, focusedSessionId, includeArchived, fixture, briefingState])

    const effectiveHostPending = React.useMemo(() => {
      if (fixture && Array.isArray(fixture.pendingInbox)) return fixture.pendingInbox
      return hostPendingItems
    }, [fixture, hostPendingItems])

    const pendingItems = React.useMemo(
      () =>
        mergePendingInboxItems({
          nativeEntries: nativePendingList,
          hostItems: effectiveHostPending,
          workspaces: snapshot.workspaces,
          sessions: snapshot.sessions,
          now: now(),
        }),
      [nativePendingList, effectiveHostPending, snapshot.workspaces, snapshot.sessions],
    )
    const pendingCounts = React.useMemo(() => countPendingByKind(pendingItems), [pendingItems])

    const loadBriefingNow = React.useCallback(async () => {
      if (!workspaceId || fixture || !rpc) return null
      const reqWs = workspaceId
      const reqFocus = focusedSessionId || null
      const reqArch = includeArchived
      onDataRequest({
        action: 'workspaceBriefingState',
        payload: { workspaceId: reqWs, sessionId: reqFocus, includeArchived: reqArch },
        at: now(),
      })
      try {
        const res = await rpc('workspaceBriefingState', {
          workspaceId: reqWs,
          sessionId: reqFocus || undefined,
          includeArchived: reqArch,
        })
        if (
          !mountedRef.current ||
          activeWorkspaceRef.current !== reqWs ||
          (activeFocusedRef.current || null) !== reqFocus ||
          activeIncludeArchivedRef.current !== reqArch
        ) {
          return null
        }
        if (!res || typeof res !== 'object') return null
        const nextState = {
          workspaceId: reqWs,
          status: 'ready',
          error: null,
          focusedSessionId: res.focusedSessionId !== undefined ? res.focusedSessionId || null : reqFocus,
          includeArchived: reqArch,
          briefing: res.briefing || {
            status: 'empty',
            text: null,
            error: null,
            turnCount: 0,
            updatedAt: null,
            cooldownRemainingMs: 0,
            stale: false,
          },
          subagents: Array.isArray(res.subagents) ? res.subagents : [],
        }
        setBriefingState(nextState)
        return nextState
      } catch (error) {
        if (
          !mountedRef.current ||
          activeWorkspaceRef.current !== reqWs ||
          (activeFocusedRef.current || null) !== reqFocus ||
          activeIncludeArchivedRef.current !== reqArch
        ) {
          return null
        }
        setBriefingState((prev) => {
          const sameScope =
            prev.workspaceId === reqWs &&
            (prev.focusedSessionId || null) === reqFocus &&
            Boolean(prev.includeArchived) === reqArch
          return {
            workspaceId: reqWs,
            status: sameScope && prev.status === 'ready' ? 'ready' : 'error',
            error: String((error && error.message) || error || '简报加载失败').slice(0, 200),
            focusedSessionId: reqFocus,
            includeArchived: reqArch,
            briefing:
              sameScope && prev.briefing
                ? prev.briefing
                : {
                    status: 'idle',
                    text: null,
                    error: null,
                    turnCount: 0,
                    updatedAt: null,
                    cooldownRemainingMs: 0,
                    stale: false,
                  },
            subagents: sameScope && Array.isArray(prev.subagents) ? prev.subagents : [],
          }
        })
        return null
      }
    }, [workspaceId, focusedSessionId, includeArchived, fixture])

    const triggerBriefingRequest = React.useCallback(
      async ({ kind, subagentId = null, mode = 'auto', force = false } = {}) => {
        if (!workspaceId || fixture || !rpc) return null
        const reqWs = workspaceId
        const reqFocus = focusedSessionId || null
        const reqArch = includeArchived
        const payload = {
          kind: kind === 'subagent' ? 'subagent' : 'workspace',
          workspaceId: reqWs,
          sessionId: reqFocus || undefined,
          ...(subagentId ? { subagentId } : {}),
          includeArchived: reqArch,
          mode: mode === 'manual' ? 'manual' : 'auto',
          force: force === true,
        }
        onDataRequest({ action: 'workspaceBriefingRequest', payload, at: now() })
        try {
          const res = await rpc('workspaceBriefingRequest', payload)
          if (
            !mountedRef.current ||
            activeWorkspaceRef.current !== reqWs ||
            (activeFocusedRef.current || null) !== reqFocus ||
            activeIncludeArchivedRef.current !== reqArch
          ) {
            return res
          }
          if (
            res &&
            res.status === 'queued' &&
            typeof document !== 'undefined' &&
            activeTabRef.current === 'briefing'
          ) {
            if (queuedFollowTimerRef.current) clearTimeout(queuedFollowTimerRef.current)
            queuedFollowTimerRef.current = setTimeout(() => {
              queuedFollowTimerRef.current = 0
              if (
                mountedRef.current &&
                activeWorkspaceRef.current === reqWs &&
                (activeFocusedRef.current || null) === reqFocus &&
                activeIncludeArchivedRef.current === reqArch
              ) {
                loadBriefingNow()
              }
            }, QUEUED_FOLLOW_MS)
          }
          if (mode === 'manual') {
            loadBriefingNow()
          }
          return res
        } catch {
          return null
        }
      },
      [workspaceId, focusedSessionId, includeArchived, fixture, loadBriefingNow],
    )

    const loadPendingInboxNow = React.useCallback(async () => {
      if (fixture || !rpc) return null
      onDataRequest({ action: 'pendingInbox', payload: {}, at: now() })
      try {
        const res = await rpc('pendingInbox', {})
        if (!mountedRef.current) return null
        if (!res || typeof res !== 'object') return null
        setHostPendingItems(Array.isArray(res.items) ? res.items : [])
        setHostPendingError(res.error || null)
        return res
      } catch (error) {
        if (!mountedRef.current) return null
        setHostPendingError(String((error && error.message) || error || '待处理加载失败').slice(0, 200))
        return null
      }
    }, [fixture])

    // Polling & initial load for Briefing tab.
    React.useEffect(() => {
      if (ui.activeTab !== 'briefing' || !workspaceId || fixture || !rpc) return undefined
      loadBriefingNow()
      if (typeof document === 'undefined') return undefined
      let alive = true
      let timer = 0
      const pollDelay = () => (document.hidden === true ? POLL_HIDDEN_MS : POLL_VISIBLE_MS)
      const schedule = (delayMs) => {
        if (!alive) return
        if (timer) clearTimeout(timer)
        timer = setTimeout(
          async () => {
            timer = 0
            if (!alive) return
            await loadBriefingNow()
            schedule(pollDelay())
          },
          Math.max(0, delayMs),
        )
      }
      schedule(pollDelay())
      const onVis = () => {
        if (document.hidden !== true) {
          loadBriefingNow()
          schedule(pollDelay())
        }
      }
      document.addEventListener('visibilitychange', onVis)
      return () => {
        alive = false
        if (timer) clearTimeout(timer)
        document.removeEventListener('visibilitychange', onVis)
      }
    }, [ui.activeTab, workspaceId, focusedSessionId, includeArchived, refreshToken, fixture, loadBriefingNow])

    // Auto-trigger workspace briefing & top running subagent progress when visible in Briefing tab.
    React.useEffect(() => {
      if (ui.activeTab !== 'briefing' || !workspaceId || fixture || !rpc) return
      if (effectiveBriefing.status !== 'ready') return
      const at = now()
      const wsKey = `ws|${workspaceId}|${focusedSessionId || 'all'}|${includeArchived ? '1' : '0'}`
      if (shouldAutoRequestBriefing(effectiveBriefing.briefing, { now: at, cooldownMs: BRIEFING_AUTO_COOLDOWN_MS })) {
        const lastAt = autoRequestedRef.current.get(wsKey) || 0
        if (at - lastAt >= BRIEFING_AUTO_COOLDOWN_MS) {
          autoRequestedRef.current.set(wsKey, at)
          triggerBriefingRequest({ kind: 'workspace', mode: 'auto' })
        }
      }
      const runningSubs = effectiveBriefing.subagents
        .filter((sub) => sub && sub.running === true)
        .slice(0, MAX_AUTO_SUBAGENTS)
      for (const sub of runningSubs) {
        if (!shouldAutoRequestBriefing(sub.progress, { now: at, cooldownMs: BRIEFING_AUTO_COOLDOWN_MS })) continue
        const subKey = `sub|${workspaceId}|${sub.sessionId}`
        const lastSubAt = autoRequestedRef.current.get(subKey) || 0
        if (at - lastSubAt >= BRIEFING_AUTO_COOLDOWN_MS) {
          autoRequestedRef.current.set(subKey, at)
          triggerBriefingRequest({ kind: 'subagent', subagentId: sub.sessionId, mode: 'auto' })
        }
      }
    }, [ui.activeTab, workspaceId, focusedSessionId, fixture, effectiveBriefing, triggerBriefingRequest])

    // Polling & initial load for Global Pending Inbox (runs on mount so header badge stays fresh).
    React.useEffect(() => {
      if (fixture || !rpc) return undefined
      loadPendingInboxNow()
      if (typeof document === 'undefined') return undefined
      let alive = true
      let timer = 0
      const pollDelay = () => (document.hidden === true ? POLL_HIDDEN_MS : POLL_VISIBLE_MS)
      const schedule = (delayMs) => {
        if (!alive) return
        if (timer) clearTimeout(timer)
        timer = setTimeout(
          async () => {
            timer = 0
            if (!alive) return
            await loadPendingInboxNow()
            schedule(pollDelay())
          },
          Math.max(0, delayMs),
        )
      }
      schedule(pollDelay())
      const onVis = () => {
        if (document.hidden !== true) {
          loadPendingInboxNow()
          schedule(pollDelay())
        }
      }
      document.addEventListener('visibilitychange', onVis)
      return () => {
        alive = false
        if (timer) clearTimeout(timer)
        document.removeEventListener('visibilitychange', onVis)
      }
    }, [ui.activeTab, refreshToken, fixture, loadPendingInboxNow])

    function switchTab(nextTab) {
      if (!SUPERVISOR_TABS.includes(nextTab)) return
      setUi((prev) => (prev.activeTab === nextTab ? prev : Object.assign({}, prev, { activeTab: nextTab })))
    }

    function switchSubagentFilter(nextFilter) {
      const target = nextFilter === 'active' ? 'active' : 'all'
      setUi((prev) => (prev.subagentFilter === target ? prev : Object.assign({}, prev, { subagentFilter: target })))
    }

    function switchChatMode(nextMode) {
      if (!SUPERVISOR_CHAT_MODES.includes(nextMode)) return
      setUi((prev) => (prev.chatMode === nextMode ? prev : Object.assign({}, prev, { chatMode: nextMode })))
    }

    function wrapCarrier(item) {
      const carrier = item && item.carrier
      if (!carrier || typeof carrier.answer !== 'function') return carrier
      const cached = wrappedCarriersRef.current.get(carrier)
      if (cached && cached.itemId === item.id) return cached.wrapped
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
                event: 'supervisor-pending-response',
                sessionId: item.sessionId,
                workspaceId: item.workspaceId || null,
                kind: item.kind,
              }),
            ).catch(() => {})
          } catch {
            /* Audit report is best-effort. */
          }
        }
        return result
      }
      wrappedCarriersRef.current.set(carrier, { itemId: item.id, wrapped })
      return wrapped
    }

    function renderAlertBanner() {
      if (pendingCounts.total === 0 || ui.activeTab === 'pending') return null
      const breakdown = []
      if (pendingCounts.approvals > 0) breakdown.push(`${pendingCounts.approvals} 审批`)
      if (pendingCounts.questions > 0) breakdown.push(`${pendingCounts.questions} 提问`)
      if (pendingCounts.planReviews > 0) breakdown.push(`${pendingCounts.planReviews} 计划`)
      return h(
        'button',
        {
          type: 'button',
          className: 'fm-wm-sup-banner',
          'data-fm-wm-sup-banner': '1',
          onClick: () => switchTab('pending'),
        },
        h('span', { className: 'fm-wm-sup-banner-dot', 'aria-hidden': 'true' }),
        h(
          'span',
          { className: 'fm-wm-sup-banner-text' },
          `${pendingCounts.total} 项待处理` + (breakdown.length > 0 ? `（${breakdown.join(' · ')}）` : ''),
        ),
        h('span', { className: 'fm-wm-sup-banner-cta' }, '去处理 →'),
      )
    }

    function renderBriefingTextBody(text) {
      const sections = parseBriefingSections(text)
      if (sections.length === 0) return null
      return h(
        'div',
        { className: 'fm-wm-sup-sections' },
        sections.map((section, idx) =>
          h(
            'div',
            { key: 'sec-' + idx, className: 'fm-wm-sup-section fm-wm-sup-section-' + section.tone },
            section.label ? h('div', { className: 'fm-wm-sup-section-label' }, section.label) : null,
            section.body ? h('div', { className: 'fm-wm-sup-section-body' }, section.body) : null,
          ),
        ),
      )
    }

    function renderBriefingView() {
      if (!workspaceId) {
        return h(
          'div',
          { className: 'fm-wm-sup-body fm-wm-sup-empty', 'data-fm-wm-sup-view': 'briefing' },
          h('div', { className: 'fm-wm-sup-empty-icon' }, briefingEmptySvg()),
          h('div', { className: 'fm-wm-sup-empty-title' }, '工作区简报'),
          h(
            'div',
            { className: 'fm-wm-sup-empty-note' },
            '在中栏点选任意工作区，即可查看最近 3 轮进展简报与子智能体进度诊断。',
          ),
        )
      }

      const b = effectiveBriefing.briefing || {}
      const subagents = effectiveBriefing.subagents || []
      const visibleSubs = filterBriefingSubagents(subagents, ui.subagentFilter)
      const activeSubCount = subagents.filter((sub) => sub && (sub.running || sub.pending || sub.error)).length

      return h(
        'div',
        { className: 'fm-wm-sup-body', 'data-fm-wm-sup-view': 'briefing' },
        // Upper section: Workspace briefing (recent 3 ordinary parent turns).
        h(
          'div',
          { className: 'fm-wm-sup-card', 'data-fm-wm-sup-briefing': '1', 'data-status': b.status || 'idle' },
          h(
            'div',
            { className: 'fm-wm-sup-card-head' },
            h(
              'div',
              { className: 'fm-wm-sup-card-title-wrap' },
              h('span', { className: 'fm-wm-sup-card-title' }, '工作区简报'),
              h('span', { className: 'fm-wm-sup-ws-pill', title: workspace && workspace.path }, workspaceTitle),
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'fm-wm-pv-icon-btn',
                'data-fm-wm-sup-action': 'refresh-briefing',
                title: '重新生成工作区简报（最近 3 轮普通会话）',
                disabled: b.status === 'pending' || (!rpc && !fixture),
                onClick: () => triggerBriefingRequest({ kind: 'workspace', mode: 'manual', force: true }),
              },
              refreshSvg(),
            ),
          ),
          focusedSessionId
            ? h(
                'div',
                { className: 'fm-wm-sup-focus-chip' },
                h('span', { className: 'fm-wm-sup-focus-text' }, '已聚焦单个父会话'),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'fm-wm-sup-focus-clear',
                    title: '恢复整个工作区范围',
                    onClick: () => onClearFocusedSession(workspace),
                  },
                  '全部会话 ×',
                ),
              )
            : null,
          b.status === 'pending' && !b.text
            ? h('div', { className: 'fm-wm-sup-note' }, '正在提炼最近 3 轮对话进展…')
            : b.status === 'empty'
              ? h('div', { className: 'fm-wm-sup-note' }, '该工作区暂无已完成的普通对话轮次。')
              : b.status === 'failed' && !b.text
                ? h(
                    'div',
                    { className: 'fm-wm-sup-error-box' },
                    h('span', null, `简报生成失败（${b.error || '未知错误'}）`),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'fm-wm-sup-mini-btn',
                        onClick: () => triggerBriefingRequest({ kind: 'workspace', mode: 'manual', force: true }),
                      },
                      '重试',
                    ),
                  )
                : b.text
                  ? renderBriefingTextBody(b.text)
                  : h(
                      'div',
                      { className: 'fm-wm-sup-note' },
                      effectiveBriefing.status === 'loading' ? '读取简报状态…' : '点击右上角刷新生成最近 3 轮简报。',
                    ),
          b.updatedAt || b.status === 'pending'
            ? h(
                'div',
                { className: 'fm-wm-sup-card-foot' },
                b.turnCount ? h('span', null, `最近 ${b.turnCount} 轮`) : null,
                b.updatedAt ? h('span', null, formatRelativeTime(b.updatedAt, now())) : null,
                b.status === 'pending' && b.text ? h('span', { className: 'fm-wm-sup-updating' }, '更新中…') : null,
                b.stale && b.status === 'ready' ? h('span', { className: 'fm-wm-sup-stale' }, '有新对话') : null,
              )
            : null,
        ),
        // Lower section: Subagent progress diagnosis (opening prompt + 20 tail events).
        h(
          'div',
          { className: 'fm-wm-sup-sub-section', 'data-fm-wm-sup-subagents': '1' },
          h(
            'div',
            { className: 'fm-wm-sup-sub-head' },
            h('span', { className: 'fm-wm-sup-sub-title' }, `子智能体进度 (${activeSubCount}/${subagents.length})`),
            h(
              'div',
              { className: 'fm-wm-sup-sub-actions' },
              h(
                'div',
                { className: 'fm-wm-pv-seg' },
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'fm-wm-pv-seg-btn' + (ui.subagentFilter === 'active' ? ' on' : ''),
                    'data-fm-wm-sup-subfilter': 'active',
                    onClick: () => switchSubagentFilter('active'),
                  },
                  '活跃',
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'fm-wm-pv-seg-btn' + (ui.subagentFilter === 'all' ? ' on' : ''),
                    'data-fm-wm-sup-subfilter': 'all',
                    onClick: () => switchSubagentFilter('all'),
                  },
                  '全部',
                ),
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'fm-wm-pv-icon-btn',
                  title: '刷新可见子智能体进度概括',
                  disabled: visibleSubs.length === 0 || (!rpc && !fixture),
                  onClick: () => {
                    for (const sub of visibleSubs.slice(0, 6)) {
                      triggerBriefingRequest({
                        kind: 'subagent',
                        subagentId: sub.sessionId,
                        mode: 'manual',
                        force: true,
                      })
                    }
                  },
                },
                refreshSvg(),
              ),
            ),
          ),
          visibleSubs.length === 0
            ? h(
                'div',
                { className: 'fm-wm-sup-note' },
                subagents.length === 0
                  ? '该工作区暂无子智能体记录。'
                  : '当前无活跃子智能体，可切到「全部」查看历史子智能体。',
              )
            : h(
                'div',
                { className: 'fm-wm-sup-sub-list' },
                visibleSubs.map((sub) => {
                  const progress = sub.progress || {}
                  const badge = subagentStatusBadge(sub)
                  return h(
                    'div',
                    {
                      key: sub.sessionId,
                      className: 'fm-wm-sup-sub-card',
                      'data-fm-wm-sup-subagent': sub.sessionId,
                    },
                    h(
                      'div',
                      { className: 'fm-wm-sup-sub-card-head' },
                      h(
                        'span',
                        { className: 'fm-wm-sup-sub-name', title: subagentDisplayName(sub) },
                        subagentDisplayName(sub),
                      ),
                      h('span', { className: 'fm-wm-sup-status-pill fm-wm-sup-status-' + badge.kind }, badge.label),
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'fm-wm-pv-icon-btn',
                          title: '诊断该子智能体当前进度',
                          disabled: progress.status === 'pending' || (!rpc && !fixture),
                          onClick: () =>
                            triggerBriefingRequest({
                              kind: 'subagent',
                              subagentId: sub.sessionId,
                              mode: 'manual',
                              force: true,
                            }),
                        },
                        refreshSvg(),
                      ),
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'fm-wm-pv-icon-btn',
                          title: '在宿主对话页打开此子智能体',
                          onClick: () => onOpenSubagent(sub.sessionId),
                        },
                        openExternalSvg(),
                      ),
                    ),
                    sub.parentTitle ? h('div', { className: 'fm-wm-sup-sub-parent' }, `↳ ${sub.parentTitle}`) : null,
                    progress.status === 'pending' && !progress.text
                      ? h('div', { className: 'fm-wm-sup-note' }, '正在概括子智能体任务进度…')
                      : progress.status === 'failed' && !progress.text
                        ? h(
                            'div',
                            { className: 'fm-wm-sup-error-box' },
                            h('span', null, `诊断失败（${progress.error || '未知错误'}）`),
                            h(
                              'button',
                              {
                                type: 'button',
                                className: 'fm-wm-sup-mini-btn',
                                onClick: () =>
                                  triggerBriefingRequest({
                                    kind: 'subagent',
                                    subagentId: sub.sessionId,
                                    mode: 'manual',
                                    force: true,
                                  }),
                              },
                              '重试',
                            ),
                          )
                        : progress.text
                          ? renderBriefingTextBody(progress.text)
                          : h(
                              'div',
                              { className: 'fm-wm-sup-idle-row' },
                              h('span', { className: 'fm-wm-sup-note' }, '尚未生成进度诊断'),
                              h(
                                'button',
                                {
                                  type: 'button',
                                  className: 'fm-wm-sup-mini-btn',
                                  onClick: () =>
                                    triggerBriefingRequest({
                                      kind: 'subagent',
                                      subagentId: sub.sessionId,
                                      mode: 'manual',
                                      force: true,
                                    }),
                                },
                                '生成进度',
                              ),
                            ),
                  )
                }),
              ),
        ),
      )
    }

    function renderPendingView() {
      return h(
        'div',
        { className: 'fm-wm-sup-body', 'data-fm-wm-sup-view': 'pending' },
        h(
          'div',
          { className: 'fm-wm-sup-pending-summary' },
          h(
            'span',
            null,
            pendingCounts.total > 0 ? `共 ${pendingCounts.total} 项待处理 · 审批需人工确认` : '暂无全局待处理项',
          ),
          rpc && !fixture
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'fm-wm-pv-icon-btn',
                  title: '刷新全局待处理队列',
                  onClick: () => loadPendingInboxNow(),
                },
                refreshSvg(),
              )
            : null,
        ),
        hostPendingError ? h('div', { className: 'fm-wm-sup-note' }, `Host 状态扫描提示：${hostPendingError}`) : null,
        pendingItems.length === 0
          ? h(
              'div',
              { className: 'fm-wm-sup-empty' },
              h('div', { className: 'fm-wm-sup-empty-icon' }, inboxEmptySvg()),
              h('div', { className: 'fm-wm-sup-empty-title' }, '收件箱已清空'),
              h('div', { className: 'fm-wm-sup-empty-note' }, '所有工作区当前都没有等待审批、提问或计划确认的会话。'),
            )
          : h(
              'div',
              { className: 'fm-wm-sup-pending-list' },
              pendingItems.map((item) =>
                h(
                  'div',
                  {
                    key: item.id,
                    className: 'fm-wm-sup-pending-card',
                    'data-fm-wm-sup-pending-item': item.sessionId,
                    'data-pending-kind': item.kind,
                  },
                  h(
                    'div',
                    { className: 'fm-wm-sup-pending-meta' },
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'fm-wm-sup-link-pill',
                        title: item.workspacePath || item.workspaceTitle,
                        disabled: !item.workspaceId,
                        onClick: () => {
                          if (item.workspaceId) onSelectWorkspace(item.workspaceId)
                        },
                      },
                      item.workspaceTitle,
                    ),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'fm-wm-sup-link-text',
                        title: '打开对应会话',
                        onClick: () => {
                          if (item.isSubagent || !item.workspacePath) onOpenSubagent(item.sessionId)
                          else onOpenSession({ id: item.workspaceId, path: item.workspacePath }, item.sessionId)
                        },
                      },
                      item.sessionTitle,
                    ),
                    h('span', { className: 'fm-wm-sup-wait' }, formatWaitingDuration(item.waitingMs)),
                    h(
                      'span',
                      { className: 'fm-wm-sup-kind-badge fm-wm-sup-kind-' + item.kind },
                      PENDING_KIND_LABELS[item.kind] || item.kind,
                    ),
                  ),
                  item.answerable && item.carrier
                    ? h(NativePendingCard, {
                        key: item.id,
                        pending: wrapCarrier(item),
                      })
                    : h(
                        'div',
                        { className: 'fm-wm-sup-host-pending' },
                        h(
                          'div',
                          { className: 'fm-wm-sup-note' },
                          `该后台会话正在等待${PENDING_KIND_LABELS[item.kind] || '交互'}，需在对应会话界面挂载后应答。`,
                        ),
                        h(
                          'button',
                          {
                            type: 'button',
                            className: 'fm-wm-sup-mini-btn',
                            onClick: () => {
                              if (item.isSubagent || !item.workspacePath) onOpenSubagent(item.sessionId)
                              else onOpenSession({ id: item.workspaceId, path: item.workspacePath }, item.sessionId)
                            },
                          },
                          '打开会话处理',
                        ),
                      ),
                ),
              ),
            ),
      )
    }

    function renderChatView() {
      return h(chatView.SupervisorChatView, {
        workspace,
        focusedSessionId,
        selectedRefs: Array.isArray(props.selectedRefs) ? props.selectedRefs : null,
        snapshot,
        chatMode: ui.chatMode || 'chat',
        onChatModeChange: switchChatMode,
        refs: activeRefs,
        onRefsChange: handleRefsChange,
      })
    }

    return h(
      'div',
      {
        className: 'fm-wm-sup',
        'data-fm-wm-sup': '1',
        'data-fm-wm-sup-tab-active': ui.activeTab,
      },
      h(
        'div',
        { className: 'fm-wm-sup-head' },
        h(
          'div',
          { className: 'fm-wm-pv-seg fm-wm-sup-tabs' },
          SUPERVISOR_TABS.map((tab) =>
            h(
              'button',
              {
                key: tab,
                type: 'button',
                className: 'fm-wm-pv-seg-btn' + (ui.activeTab === tab ? ' on' : ''),
                'data-fm-wm-sup-tab': tab,
                onClick: () => switchTab(tab),
              },
              TAB_LABELS[tab],
              tab === 'pending' && pendingCounts.total > 0
                ? h('span', { className: 'fm-wm-sup-badge-pending' }, String(pendingCounts.total))
                : null,
            ),
          ),
        ),
      ),
      renderAlertBanner(),
      ui.activeTab === 'pending'
        ? renderPendingView()
        : ui.activeTab === 'chat'
          ? renderChatView()
          : renderBriefingView(),
    )
  }

  return { SupervisorPanel }
}

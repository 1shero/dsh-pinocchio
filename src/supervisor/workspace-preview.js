/**
 * M9.4 Workspace Preview Panel (right column of WorkspaceManager).
 *
 * Splits vertically into two adjustable, mutually-collapsible panes (default 6:4):
 *   - Upper pane: horizontally scrolling parent Session Cards (with workspace-
 *     scoped SVG auto-summary switch + bottom-right per-session manual summary
 *     badge) and a manual toggle to Top-32 flattened Recent Files (Grid default
 *     / List, relative path, double-click opens file directly).
 *   - Lower pane: multi-level nested Subagent Monitor (DFS tree order) with 3
 *     manual views (Names LED Matrix default, 3-line Wide List, Dense LED Matrix
 *     with 6–24px size slider), 7-state skeuomorphic vertical capsule LEDs with
 *     fast/pulse/solid blink semantics, and a 300ms hover Live Streaming Popover
 *     (no task prompt) backed by a priority-scheduled `session/follow` pool
 *     (default 10 concurrent streams, customizable 1–32).
 *
 * No module-level mutable state; never touches canonical `panelState`.
 */
import { AI_PREVIEW_MAX_LIVE_STREAMS, clampPreviewMaxLiveStreams } from '../core/settings-schema.js'
import { useFlipList } from '../ui/flip-motion.js'
import { renderPinButton } from '../ui/pin-icon.js'
import { createLedSpriteCache } from './led-sprite-cache.js'
import { createWorkspaceLiveLines } from './workspace-manager-realtime.js'
import { formatRelativeTime } from './workspace-manager-format.js'
import { SUPERVISOR_REF_MIME } from './workspace-supervisor-model.js'
import {
  DEFAULT_PREVIEW_SPLIT,
  PREVIEW_LED_SIZE,
  clampLedSize,
  dragPreviewSplit,
  isPreviewAutoSummaryEnabled,
  loadPreviewSplit,
  loadPreviewUi,
  previewPaneHeights,
  savePreviewSplit,
  savePreviewUi,
  togglePreviewAutoSummary,
  togglePreviewPane,
} from './workspace-preview-state.js'
import {
  PREVIEW_CARD_GAP,
  PREVIEW_CARD_WIDTH,
  buildSubagentTree,
  classifySubagentLed,
  computeHorizontalCardWindow,
  formatSubagentParentLabel,
  isPreviewSessionPinned,
  ledCapsuleDimensions,
  partitionPreviewSessions,
  previewFileDisplay,
  previewSessionAnswerKey,
  previewSessionCardModel,
  resolvePreviewSessionSummaryView,
  seedPreviewFromSnapshot,
  selectPreviewLiveTargets,
  subagentOutputLines,
} from './workspace-preview-model.js'

const PREVIEW_POLL_VISIBLE_MS = 2000
const PREVIEW_POLL_HIDDEN_MS = 15000
const PREVIEW_HYDRATE_POLL_MS = 180
const PREVIEW_CACHE_LIMIT = 24
const PREVIEW_FILE_LIMIT = 32
const HOVER_POPOVER_DELAY_MS = 300
const HOVER_POPOVER_CLOSE_MS = 150

function previewCacheKey(workspaceId, includeArchived) {
  return workspaceId ? String(workspaceId) + '|' + (includeArchived ? '1' : '0') : ''
}

function defaultStorage() {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    return null
  }
}

function fixturePreviewFor(fixture, workspace, includeArchived) {
  if (!fixture || typeof fixture !== 'object' || !workspace) return null
  const id = String(workspace.id || '')
  if (fixture.preview && typeof fixture.preview === 'object' && fixture.preview[id]) {
    const raw = fixture.preview[id]
    if (raw && typeof raw === 'object' && raw.error) {
      return { status: 'error', error: String(raw.error), filesReady: false, files: [], sessions: [], revision: 0 }
    }
    return {
      status: 'ready',
      error: null,
      filesReady: raw.filesReady !== false,
      files: Array.isArray(raw.files) ? raw.files.slice(0, PREVIEW_FILE_LIMIT) : [],
      sessions: Array.isArray(raw.sessions) ? raw.sessions : [],
      revision: Number(raw.revision) || 1,
    }
  }
  // Fallback: synthesize from M9.3 fixture `sessions` + `cards` when dedicated `preview` is absent.
  const rawSessions = fixture.sessions && typeof fixture.sessions === 'object' ? fixture.sessions[id] : null
  const sessionList = Array.isArray(rawSessions)
    ? rawSessions
    : rawSessions && Array.isArray(rawSessions.sessions)
      ? rawSessions.sessions
      : []
  const filteredSessions = includeArchived ? sessionList : sessionList.filter((item) => !item || item.archived !== true)
  const cardsList =
    fixture.cards && Array.isArray(fixture.cards.cards)
      ? fixture.cards.cards
      : Array.isArray(fixture.cards)
        ? fixture.cards
        : []
  const card = cardsList.find((item) => item && String(item.id) === id) || null
  const files = card && Array.isArray(card.files) ? card.files.slice(0, PREVIEW_FILE_LIMIT) : []
  return {
    status: 'ready',
    error: null,
    filesReady: card ? card.filesReady !== false : true,
    files,
    sessions: filteredSessions,
    revision: 1,
  }
}

/** Smart wheel handler: route vertical wheel to horizontal scroll unless an inner vertical scroller can consume it. */
function handleHorizontalWheel(event, scroller) {
  if (!event || !scroller) return
  if (scroller.scrollWidth <= scroller.clientWidth) return
  const deltaY = Number(event.deltaY) || 0
  const deltaX = Number(event.deltaX) || 0
  if (Math.abs(deltaY) <= Math.abs(deltaX) || deltaY === 0) return
  let node = event.target
  while (node && node !== scroller) {
    if (node.nodeType === 1 && node.scrollHeight > node.clientHeight + 1) {
      const style =
        typeof window !== 'undefined' && typeof window.getComputedStyle === 'function'
          ? window.getComputedStyle(node)
          : null
      const overflowY = style ? style.overflowY : ''
      if (overflowY === 'auto' || overflowY === 'scroll') {
        const atTop = node.scrollTop <= 0 && deltaY < 0
        const atBottom = node.scrollTop + node.clientHeight >= node.scrollHeight - 1 && deltaY > 0
        if (!atTop && !atBottom) return
      }
    }
    node = node.parentNode
  }
  scroller.scrollLeft += deltaY
  if (typeof event.preventDefault === 'function') event.preventDefault()
}

/** Compute viewport-clamped popover coordinates near the hovered trigger rect. */
function computePopoverPosition(rect) {
  const width = 340
  const height = 240
  const pad = 10
  const vw = typeof window !== 'undefined' && window.innerWidth ? window.innerWidth : 1280
  const vh = typeof window !== 'undefined' && window.innerHeight ? window.innerHeight : 800
  if (!rect) return { left: Math.max(pad, vw - width - pad), top: Math.max(pad, Math.round((vh - height) / 2)) }
  // Prefer placing to the left of the right-hand preview pane when space allows;
  // otherwise place above or below the hovered LED.
  let left = rect.left - width - 10
  let top = rect.top - 16
  if (left < pad) {
    left = Math.min(vw - width - pad, Math.max(pad, rect.left))
    top = rect.top - height - 10
    if (top < pad) top = Math.min(vh - height - pad, rect.bottom + 10)
  }
  top = Math.max(pad, Math.min(vh - height - pad, top))
  left = Math.max(pad, Math.min(vw - width - pad, left))
  return { left: Math.round(left), top: Math.round(top) }
}

export function createWorkspacePreview(deps) {
  const h = deps.h
  const React = deps.React
  const rpc = typeof deps.rpc === 'function' ? deps.rpc : null
  const storage = deps.storage === undefined ? defaultStorage() : deps.storage
  const icons = deps.icons || null
  const glyphFor = typeof deps.glyphFor === 'function' ? deps.glyphFor : () => '📄'
  const markdownProvider = deps.markdownProvider || null
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now()
  const ledSpriteCache = createLedSpriteCache({ doc: deps.document, dpr: deps.dpr })
  const onOpenSession = typeof deps.onOpenSession === 'function' ? deps.onOpenSession : () => {}
  const onOpenFile = typeof deps.onOpenFile === 'function' ? deps.onOpenFile : () => {}
  const onFileContextMenu = typeof deps.onFileContextMenu === 'function' ? deps.onFileContextMenu : null
  const onOpenSubagent = typeof deps.onOpenSubagent === 'function' ? deps.onOpenSubagent : () => {}
  const onDataRequest = typeof deps.onDataRequest === 'function' ? deps.onDataRequest : () => {}
  const openFollow = typeof deps.openFollow === 'function' ? deps.openFollow : undefined
  const contextMenu = deps.contextMenu || null
  const useLayoutEffect = typeof React.useLayoutEffect === 'function' ? React.useLayoutEffect : React.useEffect

  /** Inline SVG sparkle-summary icon for the workspace-level auto-summary toggle. */
  function summarySparkleSvg() {
    return h(
      'svg',
      {
        className: 'fm-wm-pv-svg-icon',
        viewBox: '0 0 24 24',
        width: '13',
        height: '13',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: '1.9',
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
      },
      h('path', { d: 'M12 3l1.6 4.4L18 9l-4.4 1.6L12 15l-1.6-4.4L6 9l4.4-1.6L12 3z' }),
      h('path', { d: 'M5 19h14' }),
      h('path', { d: 'M8 16h8' }),
    )
  }

  /** Inline SVG chevron/pane icons. */
  function collapseSvg(collapsed) {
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
      collapsed ? h('polyline', { points: '6 9 12 15 18 9' }) : h('line', { x1: '5', y1: '12', x2: '19', y2: '12' }),
    )
  }

  /** Skeuomorphic vertical capsule hardware LED indicator (drive/NIC bay style). */
  function renderLed(led, sizeOverride, sprite) {
    const spec = led && typeof led === 'object' ? led : { state: 'idle', blink: 'solid', label: '已完成' }
    const style = sizeOverride
      ? {
          width: sizeOverride.width + 'px',
          height: sizeOverride.height + 'px',
        }
      : undefined
    const compactClass = sizeOverride && sizeOverride.width <= 5 ? ' fm-wm-led-compact' : ''
    const cachedClass = sprite ? ' fm-wm-led-cached' : ''
    const bulbKey = spec.blink === 'pulse' && spec.pulseKey ? 'pulse:' + spec.pulseKey : 'steady'
    let inner
    if (sprite) {
      const row = sprite.rowOf && Number.isInteger(sprite.rowOf[spec.state]) ? sprite.rowOf[spec.state] : 0
      inner = h('span', {
        key: bulbKey,
        className: 'fm-wm-led-sprite',
        'data-fm-wm-led-cached': '1',
        style: {
          left: -sprite.pad + 'px',
          top: -sprite.pad + 'px',
          width: sprite.cellW + 'px',
          height: sprite.cellH + 'px',
          backgroundImage: 'url("' + sprite.url + '")',
          backgroundSize: '200% 800%',
          backgroundPositionY: -row * sprite.cellH + 'px',
        },
      })
    } else {
      inner = h('span', { key: bulbKey, className: 'fm-wm-led-bulb' })
    }
    return h(
      'span',
      {
        className:
          'fm-wm-led-socket fm-wm-led-' + spec.state + ' fm-wm-led-blink-' + spec.blink + compactClass + cachedClass,
        'data-fm-wm-led-state': spec.state,
        'data-fm-wm-led-blink': spec.blink,
        'data-fm-wm-led-pulse': spec.pulseKey || undefined,
        'aria-label': spec.label || spec.state,
        style,
      },
      inner,
    )
  }

  function WorkspacePreview(props) {
    const workspace = props && props.workspace ? props.workspace : null
    const workspaceId = workspace && workspace.id ? String(workspace.id) : ''
    const workspacePath = workspace && workspace.path ? String(workspace.path) : ''
    const workspaceTitle = workspace && workspace.title ? String(workspace.title) : ''
    const snapshot = props && props.snapshot ? props.snapshot : {}
    const includeArchived = Boolean(props && props.includeArchived === true)
    const refreshToken = Number(props && props.refreshToken) || 0
    const fixture = snapshot && snapshot.wmFixture && typeof snapshot.wmFixture === 'object' ? snapshot.wmFixture : null
    const info = snapshot && snapshot.info && typeof snapshot.info === 'object' ? snapshot.info : {}
    const aiSettings = snapshot && snapshot.settings && snapshot.settings.ai ? snapshot.settings.ai : {}
    const globalSummaryEnabled = aiSettings.summaryEnabled !== false
    const cardSummaryAvailable = info.cardSummary !== false
    const previewAvailable = info.workspacePreview !== false && info.workspaceMetrics !== false
    const activeTheme =
      props && props.theme === 'solid' ? 'solid' : snapshot && snapshot.wmTheme === 'solid' ? 'solid' : 'glass'
    const activeAppearance =
      props && props.appearance === 'light'
        ? 'light'
        : snapshot && snapshot.effectiveAppearance === 'light'
          ? 'light'
          : 'dark'
    const activeDpr =
      Number(deps.dpr) > 0
        ? Number(deps.dpr)
        : typeof window !== 'undefined' && Number(window.devicePixelRatio) > 0
          ? window.devicePixelRatio
          : 1
    const inlineSprite = ledSpriteCache.get({
      theme: activeTheme,
      appearance: activeAppearance,
      width: 7,
      height: 14,
      dpr: activeDpr,
    })
    const maxLiveStreams = clampPreviewMaxLiveStreams(
      typeof aiSettings.previewMaxLiveStreams === 'number'
        ? aiSettings.previewMaxLiveStreams
        : AI_PREVIEW_MAX_LIVE_STREAMS.default,
    )

    const initialSplitRef = React.useRef(null)
    if (initialSplitRef.current === null) initialSplitRef.current = loadPreviewSplit(storage)
    const [splitState, setSplitState] = React.useState(initialSplitRef.current)

    const initialUiRef = React.useRef(null)
    if (initialUiRef.current === null) initialUiRef.current = loadPreviewUi(storage)
    const [uiState, setUiState] = React.useState(initialUiRef.current)

    const [focusState, setFocusState] = React.useState(() => ({
      externalKey: '',
      sessionId: null,
    }))
    const [manualSummaryOverrides, setManualSummaryOverrides] = React.useState({})
    const [localPendingSummaries, setLocalPendingSummaries] = React.useState({})
    const [containerHeight, setContainerHeight] = React.useState(0)
    const [trackBox, setTrackBox] = React.useState({ width: 0, scrollLeft: 0 })
    const [liveMap, setLiveMap] = React.useState({})
    const [hoveredSubagentId, setHoveredSubagentId] = React.useState(null)
    const [popoverState, setPopoverState] = React.useState(null)

    const rootRef = React.useRef(null)
    const splitDragRef = React.useRef(null)
    const sessionsTrackRef = React.useRef(null)
    const namesTrackRef = React.useRef(null)
    const processCacheRef = React.useRef(new Map())
    const autoRequestedRef = React.useRef(new Map())
    const hoverOpenTimerRef = React.useRef(0)
    const hoverCloseTimerRef = React.useRef(0)
    const insidePopoverRef = React.useRef(false)
    const previewRevisionRef = React.useRef(0)
    const previewCacheRef = React.useRef(new Map())
    const loadSeqRef = React.useRef(0)
    const latestAppliedSeqRef = React.useRef(0)
    const lastRefreshTokenRef = React.useRef(refreshToken)
    const lastWideHydrateKeyRef = React.useRef('')
    const lastScrollPriorityKeyRef = React.useRef('')
    const visibleUnhydratedRef = React.useRef([])
    const activeWorkspaceIdRef = React.useRef(workspaceId)
    activeWorkspaceIdRef.current = workspaceId
    const activeFocusedSessionRef = React.useRef(null)
    const activeSubagentViewRef = React.useRef(uiState.subagentView)
    activeSubagentViewRef.current = uiState.subagentView
    const lastSyncedExternalKeyRef = React.useRef('')
    const pendingScrollSessionRef = React.useRef(null)

    const externalSelectedSessionId =
      props && typeof props.selectedSessionId === 'string' && props.selectedSessionId.trim()
        ? props.selectedSessionId.trim()
        : null
    const selectedSessionSeq = Number(props && props.selectedSessionSeq) || 0
    const externalFocusKey = workspaceId + '|' + (externalSelectedSessionId || '') + '|' + selectedSessionSeq
    const focusedSessionId =
      focusState.externalKey === externalFocusKey ? focusState.sessionId : externalSelectedSessionId
    activeFocusedSessionRef.current = focusedSessionId

    const [cacheVersion, setCacheVersion] = React.useState(0)
    void cacheVersion
    const activeCacheKey = previewCacheKey(workspaceId, includeArchived)

    const writePreviewCache = React.useCallback((key, entry) => {
      if (!key || !entry) return
      const cache = previewCacheRef.current
      if (cache.has(key)) cache.delete(key)
      cache.set(key, entry)
      while (cache.size > PREVIEW_CACHE_LIMIT) {
        const oldest = cache.keys().next().value
        if (oldest !== undefined) cache.delete(oldest)
        else break
      }
      setCacheVersion((prev) => prev + 1)
    }, [])

    const seededPreview = React.useMemo(() => {
      if (!workspaceId || fixture) return null
      return seedPreviewFromSnapshot({ workspace, snapshot, includeArchived })
    }, [
      workspaceId,
      workspace,
      snapshot && snapshot.sessions,
      snapshot && snapshot.workspaces,
      snapshot && snapshot.archivedIds,
      snapshot && snapshot.pinnedIds,
      includeArchived,
      fixture,
    ])

    const previewData = React.useMemo(() => {
      if (!workspaceId) {
        return {
          workspaceId: '',
          status: 'empty',
          error: null,
          filesReady: false,
          files: [],
          sessions: [],
          revision: 0,
          hydrationPending: false,
        }
      }
      if (fixture) {
        const fx = fixturePreviewFor(fixture, workspace, includeArchived)
        if (fx) return Object.assign({ workspaceId, hydrationPending: false }, fx)
      }
      const cached = activeCacheKey ? previewCacheRef.current.get(activeCacheKey) : null
      if (cached && cached.workspaceId === workspaceId) return cached
      if (seededPreview && seededPreview.workspaceId === workspaceId) return seededPreview
      return {
        workspaceId,
        status: 'loading',
        error: null,
        filesReady: false,
        files: [],
        sessions: [],
        revision: 0,
        hydrationPending: false,
      }
    }, [workspaceId, workspace, fixture, includeArchived, activeCacheKey, cacheVersion, seededPreview])

    // Persist split & UI prefs on change.
    React.useEffect(() => {
      savePreviewSplit(storage, splitState)
    }, [splitState])
    React.useEffect(() => {
      savePreviewUi(storage, uiState)
    }, [uiState])

    // Reset workspace-scoped transient state when the focused workspace changes.
    React.useEffect(() => {
      setManualSummaryOverrides({})
      setLocalPendingSummaries({})
      setHoveredSubagentId(null)
      setPopoverState(null)
      processCacheRef.current.clear()
      autoRequestedRef.current.clear()
      lastWideHydrateKeyRef.current = ''
      lastScrollPriorityKeyRef.current = ''
      visibleUnhydratedRef.current = []
      const cached = activeCacheKey ? previewCacheRef.current.get(activeCacheKey) : null
      previewRevisionRef.current = cached && Number.isFinite(cached.revision) ? cached.revision : 0
      setTrackBox((prev) => (prev.scrollLeft === 0 ? prev : { width: prev.width, scrollLeft: 0 }))
      if (sessionsTrackRef.current) sessionsTrackRef.current.scrollLeft = 0
    }, [workspaceId, activeCacheKey])

    // Sync list-view session selection into the preview panel (switch off files tab & schedule horizontal scroll).
    React.useEffect(() => {
      if (lastSyncedExternalKeyRef.current === externalFocusKey) return
      lastSyncedExternalKeyRef.current = externalFocusKey
      if (workspaceId && externalSelectedSessionId) {
        setUiState((prev) => (prev.upperTab === 'sessions' ? prev : Object.assign({}, prev, { upperTab: 'sessions' })))
        pendingScrollSessionRef.current = { workspaceId, sessionId: externalSelectedSessionId }
      } else {
        pendingScrollSessionRef.current = null
      }
    }, [externalFocusKey, workspaceId, externalSelectedSessionId])

    // Measure vertical container height for 6:4 split calculation.
    const measureHeight = React.useCallback(() => {
      const node = rootRef.current
      if (!node) return
      const next = Math.max(0, Math.floor(node.clientHeight || 0))
      setContainerHeight((prev) => (prev === next ? prev : next))
    }, [])

    useLayoutEffect(() => {
      measureHeight()
      const node = rootRef.current
      if (!node) return undefined
      if (typeof ResizeObserver === 'function') {
        const observer = new ResizeObserver(() => measureHeight())
        observer.observe(node)
        return () => observer.disconnect()
      }
      if (typeof window === 'undefined') return undefined
      window.addEventListener('resize', measureHeight)
      return () => window.removeEventListener('resize', measureHeight)
    }, [measureHeight])

    function clearSplitDrag() {
      const active = splitDragRef.current
      splitDragRef.current = null
      if (active && typeof active.cleanup === 'function') {
        active.cleanup()
      }
    }

    // Cleanup drag and hover timers on unmount.
    React.useEffect(
      () => () => {
        if (hoverOpenTimerRef.current) clearTimeout(hoverOpenTimerRef.current)
        if (hoverCloseTimerRef.current) clearTimeout(hoverCloseTimerRef.current)
        clearSplitDrag()
      },
      [],
    )

    // Data loader + revision poll for the selected workspace.
    const loadPreviewNow = React.useCallback(
      async (options) => {
        if (!workspaceId) {
          return { ok: false, hydrationPending: false, filesReady: true, fastPoll: false }
        }
        const targetKey = previewCacheKey(workspaceId, includeArchived)
        const cached = targetKey ? previewCacheRef.current.get(targetKey) : null
        const force = Boolean(options && options.force === true)
        const stage = options && options.stage === 'fast' ? 'fast' : 'full'
        const sinceRevision = force
          ? undefined
          : (cached && Number.isFinite(cached.revision) && cached.revision > 0
              ? cached.revision
              : previewRevisionRef.current) || undefined
        const priorityList = []
        const seenPriority = new Set()
        const pushPriority = (sid) => {
          const val = typeof sid === 'string' ? sid.trim() : ''
          if (!val || seenPriority.has(val) || priorityList.length >= 12) return
          seenPriority.add(val)
          priorityList.push(val)
        }
        if (options && Array.isArray(options.prioritySessionIds)) {
          for (const sid of options.prioritySessionIds) pushPriority(sid)
        }
        if (Array.isArray(visibleUnhydratedRef.current)) {
          for (const sid of visibleUnhydratedRef.current) pushPriority(sid)
        }
        const focusedId = activeFocusedSessionRef.current || undefined
        const subagentView = activeSubagentViewRef.current || 'names'
        onDataRequest({
          action: 'workspacePreview',
          payload: {
            workspaceId,
            includeArchived,
            limitFiles: PREVIEW_FILE_LIMIT,
            sinceRevision,
            stage,
            ...(priorityList.length > 0 ? { prioritySessionIds: priorityList } : {}),
          },
          at: now(),
        })
        if (fixture) {
          const next = fixturePreviewFor(fixture, workspace, includeArchived)
          if (next) {
            previewRevisionRef.current = next.revision || 1
            writePreviewCache(targetKey, Object.assign({ workspaceId, hydrationPending: false }, next))
          }
          return { ok: true, hydrationPending: false, filesReady: true, fastPoll: false }
        }
        if (!rpc || !previewAvailable) {
          if (!cached || cached.workspaceId !== workspaceId || cached.status !== 'unavailable') {
            writePreviewCache(targetKey, {
              workspaceId,
              status: 'unavailable',
              error: null,
              filesReady: false,
              files: [],
              sessions: [],
              revision: 0,
              hydrationPending: false,
            })
          }
          return { ok: false, hydrationPending: false, filesReady: true, fastPoll: false }
        }
        const reqSeq = (loadSeqRef.current += 1)
        try {
          const response = await rpc('workspacePreview', {
            workspaceId,
            includeArchived,
            limitFiles: PREVIEW_FILE_LIMIT,
            sinceRevision,
            stage,
            focusedSessionId: focusedId,
            subagentView,
            ...(priorityList.length > 0 ? { prioritySessionIds: priorityList } : {}),
          })
          // Drop stale responses if the user switched workspaces or a newer fetch already applied.
          if (activeWorkspaceIdRef.current !== workspaceId) {
            return { ok: false, hydrationPending: false, filesReady: true, fastPoll: false }
          }
          if (reqSeq < latestAppliedSeqRef.current) {
            return { ok: false, hydrationPending: false, filesReady: true, fastPoll: false }
          }
          latestAppliedSeqRef.current = reqSeq
          if (!response || typeof response !== 'object') {
            return { ok: false, hydrationPending: false, filesReady: true, fastPoll: false }
          }
          if (response.unchanged === true) {
            const nextPending = Boolean(response.hydrationPending)
            const nextFilesReady = response.filesReady !== false
            if (cached && (cached.hydrationPending !== nextPending || cached.filesReady !== nextFilesReady)) {
              writePreviewCache(
                targetKey,
                Object.assign({}, cached, { hydrationPending: nextPending, filesReady: nextFilesReady }),
              )
            }
            return {
              ok: true,
              hydrationPending: nextPending,
              filesReady: nextFilesReady,
              fastPoll: nextPending === true || nextFilesReady === false,
            }
          }
          const revision = Number(response.revision) || 0
          previewRevisionRef.current = revision
          const entry = {
            workspaceId,
            status: 'ready',
            error: null,
            filesReady: response.filesReady !== false,
            files: Array.isArray(response.files) ? response.files.slice(0, PREVIEW_FILE_LIMIT) : [],
            sessions: Array.isArray(response.sessions) ? response.sessions : [],
            revision,
            hydrationPending: Boolean(response.hydrationPending),
          }
          writePreviewCache(targetKey, entry)
          return {
            ok: true,
            hydrationPending: entry.hydrationPending,
            filesReady: entry.filesReady,
            fastPoll: entry.hydrationPending === true || entry.filesReady === false,
          }
        } catch (error) {
          if (activeWorkspaceIdRef.current !== workspaceId) {
            return { ok: false, hydrationPending: false, filesReady: true, fastPoll: false }
          }
          const msg = String((error && error.message) || error || '加载失败').slice(0, 200)
          const prev = previewCacheRef.current.get(targetKey)
          if (
            !prev ||
            prev.workspaceId !== workspaceId ||
            (prev.status !== 'ready' && (prev.status !== 'error' || prev.error !== msg))
          ) {
            writePreviewCache(targetKey, {
              workspaceId,
              status: 'error',
              error: msg,
              filesReady: false,
              files: [],
              sessions: [],
              revision: 0,
              hydrationPending: false,
            })
          }
          return { ok: false, error: true, hydrationPending: false, filesReady: true, fastPoll: false }
        }
      },
      [workspaceId, workspacePath, includeArchived, fixture, rpc, previewAvailable, writePreviewCache],
    )

    React.useEffect(() => {
      if (!workspaceId || fixture || !rpc || !previewAvailable || typeof document === 'undefined') return undefined
      let alive = true
      let timer = 0
      let inFlight = false
      let fastPollStreak = 0
      let errorStreak = 0
      const targetKey = previewCacheKey(workspaceId, includeArchived)
      const cached = targetKey ? previewCacheRef.current.get(targetKey) : null
      const hasCachedReady = Boolean(cached && cached.workspaceId === workspaceId && cached.status === 'ready')
      const refreshChanged = lastRefreshTokenRef.current !== refreshToken
      lastRefreshTokenRef.current = refreshToken

      const nextDelay = (res) => {
        if (typeof document !== 'undefined' && document.hidden === true) return PREVIEW_POLL_HIDDEN_MS
        if (res && res.error) {
          errorStreak += 1
          return Math.min(15000, PREVIEW_POLL_VISIBLE_MS * Math.pow(2, Math.min(errorStreak, 3)))
        }
        errorStreak = 0
        if (res && res.ok === true && res.fastPoll === true && fastPollStreak < 8) {
          fastPollStreak += 1
          return PREVIEW_HYDRATE_POLL_MS
        }
        fastPollStreak = 0
        return PREVIEW_POLL_VISIBLE_MS
      }
      const schedule = (delayMs) => {
        if (!alive) return
        if (timer) clearTimeout(timer)
        timer = setTimeout(
          async () => {
            timer = 0
            if (!alive || inFlight) return
            inFlight = true
            let res = null
            try {
              res = await loadPreviewNow({ force: false, stage: 'full' })
            } catch (ignored) {
              res = { ok: false, error: true, hydrationPending: false, filesReady: true, fastPoll: false }
            } finally {
              inFlight = false
            }
            if (!alive) return
            schedule(nextDelay(res))
          },
          Math.max(0, delayMs),
        )
      }
      const initialForce = refreshChanged || !hasCachedReady
      const initialStage = hasCachedReady && !refreshChanged ? 'full' : 'fast'
      inFlight = true
      loadPreviewNow({ force: initialForce, stage: initialStage })
        .catch(() => ({ ok: false, error: true, hydrationPending: false, filesReady: true, fastPoll: false }))
        .then((res) => {
          inFlight = false
          if (!alive) return
          schedule(nextDelay(res))
        })
      const onVisibility = () => {
        if (alive && !inFlight && typeof document !== 'undefined' && !document.hidden) schedule(0)
      }
      document.addEventListener('visibilitychange', onVisibility)
      return () => {
        alive = false
        if (timer) clearTimeout(timer)
        document.removeEventListener('visibilitychange', onVisibility)
      }
    }, [workspaceId, includeArchived, refreshToken, fixture, rpc, previewAvailable, loadPreviewNow])

    const onUnpinSession = typeof props.onUnpinSession === 'function' ? props.onUnpinSession : null
    const activePinnedIds = fixture
      ? Array.isArray(fixture.pinnedSessionIds)
        ? fixture.pinnedSessionIds
        : null
      : Array.isArray(snapshot && snapshot.pinnedIds)
        ? snapshot.pinnedIds
        : null

    // Partition sessions (pinned ordinary sessions first) and build DFS multi-level nested subagent tree.
    const partitioned = React.useMemo(
      () => partitionPreviewSessions(previewData.sessions, activePinnedIds),
      [previewData.sessions, activePinnedIds],
    )
    const parents = partitioned.parents
    const allSubagents = partitioned.subagents

    // Clear stale session filter if the focused parent session disappeared.
    const validFocusedSessionId = React.useMemo(() => {
      if (!focusedSessionId) return null
      return parents.some((item) => String(item.id) === String(focusedSessionId)) ? String(focusedSessionId) : null
    }, [focusedSessionId, parents])

    const focusedParentSession = React.useMemo(
      () => (validFocusedSessionId ? parents.find((item) => String(item.id) === validFocusedSessionId) || null : null),
      [parents, validFocusedSessionId],
    )

    const subagentNodes = React.useMemo(
      () => buildSubagentTree(previewData.sessions, validFocusedSessionId),
      [previewData.sessions, validFocusedSessionId],
    )
    const parentsSig = parents.map((item) => String(item.id)).join('|')
    const ensureSessionIndex = validFocusedSessionId
      ? parents.findIndex((item) => String(item.id) === validFocusedSessionId)
      : -1
    const cardWindow = React.useMemo(
      () =>
        computeHorizontalCardWindow({
          count: parents.length,
          scrollLeft: trackBox.scrollLeft,
          viewportWidth: trackBox.width,
          ensureIndex: ensureSessionIndex,
        }),
      [parents.length, trackBox.scrollLeft, trackBox.width, ensureSessionIndex],
    )
    const visibleParents = cardWindow.windowed ? parents.slice(cardWindow.startIndex, cardWindow.endIndex) : parents
    visibleUnhydratedRef.current = visibleParents
      .filter((item) => item && item.hydrated === false && !(item.status && item.status.busy))
      .map((item) => String(item.id))
      .slice(0, 8)

    const cardWindowRef = React.useRef(cardWindow)
    cardWindowRef.current = cardWindow
    const trackBoxRef = React.useRef(trackBox)
    trackBoxRef.current = trackBox
    const parentsCountRef = React.useRef(parents.length)
    parentsCountRef.current = parents.length
    const ensureIndexRef = React.useRef(ensureSessionIndex)
    ensureIndexRef.current = ensureSessionIndex

    const syncTrackViewport = React.useCallback((node) => {
      if (!node) return
      const width = Math.max(0, Math.floor(Number(node.clientWidth) || 0))
      const scrollLeft = Math.max(0, Math.floor(Number(node.scrollLeft) || 0))
      const nextWin = computeHorizontalCardWindow({
        count: parentsCountRef.current,
        scrollLeft,
        viewportWidth: width,
        ensureIndex: ensureIndexRef.current,
      })
      const curWin = cardWindowRef.current
      const curBox = trackBoxRef.current
      if (
        nextWin.startIndex !== curWin.startIndex ||
        nextWin.endIndex !== curWin.endIndex ||
        (width > 0 && curBox.width === 0)
      ) {
        setTrackBox({ width, scrollLeft })
      }
    }, [])

    useLayoutEffect(() => {
      const node = sessionsTrackRef.current
      if (node && node.scrollLeft !== 0) {
        node.scrollLeft = 0
        setTrackBox({ width: Math.max(0, Math.floor(Number(node.clientWidth) || 0)), scrollLeft: 0 })
      }
    }, [workspaceId])

    useLayoutEffect(() => {
      const node = sessionsTrackRef.current
      if (!node || !splitState.upperVisible || uiState.upperTab !== 'sessions' || parents.length === 0) {
        return undefined
      }
      syncTrackViewport(node)
      if (typeof ResizeObserver === 'function') {
        const observer = new ResizeObserver(() => syncTrackViewport(node))
        observer.observe(node)
        return () => observer.disconnect()
      }
      return undefined
    }, [workspaceId, splitState.upperVisible, uiState.upperTab, parents.length, syncTrackViewport])

    // Prioritize unhydrated cards newly scrolled into the horizontal viewport.
    const visibleUnhydratedKey = visibleUnhydratedRef.current.join(',')
    React.useEffect(() => {
      if (!workspaceId || fixture || !rpc) return
      if (!cardWindow.windowed || !visibleUnhydratedKey) return
      if (previewData.status !== 'ready') return
      if (lastScrollPriorityKeyRef.current === workspaceId + '|' + visibleUnhydratedKey) return
      lastScrollPriorityKeyRef.current = workspaceId + '|' + visibleUnhydratedKey
      loadPreviewNow({ force: true, stage: 'fast', prioritySessionIds: visibleUnhydratedRef.current }).catch(() => {})
    }, [workspaceId, fixture, cardWindow.windowed, visibleUnhydratedKey, previewData.status, loadPreviewNow])

    // Prioritize subagents when user switches to Wide List view.
    React.useEffect(() => {
      if (!workspaceId || fixture || !rpc) return
      if (uiState.subagentView !== 'wide') {
        lastWideHydrateKeyRef.current = ''
        return
      }
      const key = workspaceId + '|wide'
      if (lastWideHydrateKeyRef.current === key) return
      if (allSubagents.some((item) => item && item.hydrated === false)) {
        lastWideHydrateKeyRef.current = key
        loadPreviewNow({ force: true, stage: 'fast' }).catch(() => {})
      }
    }, [workspaceId, uiState.subagentView, allSubagents, fixture, loadPreviewNow])

    useFlipList({
      React,
      containerRef: sessionsTrackRef,
      orderSignature: parentsSig,
      contextKey:
        String(workspaceId || '') + '|' + (includeArchived ? '1' : '0') + '|' + String(uiState.upperTab || ''),
      axis: 'x',
      disabled:
        !workspaceId ||
        !splitState.upperVisible ||
        uiState.upperTab !== 'sessions' ||
        parents.length === 0 ||
        cardWindow.windowed,
    })

    // Center the selected parent session card inside the horizontal track (never scrollIntoView, which scrolls outer columns).
    React.useEffect(() => {
      const pending = pendingScrollSessionRef.current
      if (!pending || pending.workspaceId !== workspaceId) return
      if (!splitState.upperVisible || uiState.upperTab !== 'sessions') return
      const track = sessionsTrackRef.current
      if (!track) {
        if (previewData.status === 'ready' && !parents.some((item) => String(item.id) === pending.sessionId)) {
          pendingScrollSessionRef.current = null
        }
        return
      }
      const children = Array.from(track.children || [])
      const cardNode = children.find(
        (node) =>
          node &&
          typeof node.getAttribute === 'function' &&
          node.getAttribute('data-fm-wm-pv-session-id') === pending.sessionId,
      )
      if (!cardNode) {
        const targetIndex = parents.findIndex((item) => String(item.id) === pending.sessionId)
        if (targetIndex >= 0) {
          const trackWidth = Number(track.clientWidth) || trackBox.width || 0
          const stride = PREVIEW_CARD_WIDTH + PREVIEW_CARD_GAP
          const contentOffset = targetIndex * stride
          const rawLeft = contentOffset - Math.max(0, (trackWidth - PREVIEW_CARD_WIDTH) / 2)
          const totalContentWidth = Math.max(0, parents.length * stride - PREVIEW_CARD_GAP)
          const maxLeft = Math.max(0, totalContentWidth - Math.max(0, trackWidth - 16))
          const desiredLeft = Math.max(0, Math.min(maxLeft, Math.round(rawLeft)))
          if (typeof track.scrollTo === 'function') {
            track.scrollTo({ left: desiredLeft, behavior: 'smooth' })
          } else {
            track.scrollLeft = desiredLeft
          }
          setTrackBox((prev) => ({ width: trackWidth || prev.width, scrollLeft: desiredLeft }))
          pendingScrollSessionRef.current = null
          return
        }
        if (previewData.status === 'ready') pendingScrollSessionRef.current = null
        return
      }
      const trackRect =
        typeof track.getBoundingClientRect === 'function' ? track.getBoundingClientRect() : { left: 0, width: 0 }
      const cardRect =
        typeof cardNode.getBoundingClientRect === 'function' ? cardNode.getBoundingClientRect() : { left: 0, width: 0 }
      const currentLeft = Number(track.scrollLeft) || 0
      const trackWidth = Number(track.clientWidth) || Number(trackRect.width) || 0
      const scrollWidth = Number(track.scrollWidth) || 0
      const cardOffsetLeft = (Number(cardRect.left) || 0) - (Number(trackRect.left) || 0) + currentLeft
      const rawLeft = cardOffsetLeft - Math.max(0, (trackWidth - (Number(cardRect.width) || 0)) / 2)
      const maxLeft = Math.max(0, scrollWidth - trackWidth)
      const desiredLeft = Math.max(0, Math.min(maxLeft, Math.round(rawLeft)))
      if (typeof track.scrollTo === 'function') {
        track.scrollTo({ left: desiredLeft, behavior: 'smooth' })
      } else {
        track.scrollLeft = desiredLeft
      }
      pendingScrollSessionRef.current = null
    }, [externalFocusKey, workspaceId, parentsSig, previewData.status, uiState.upperTab, splitState.upperVisible])

    // Live `session/follow` stream pool with priority scheduling & hover preemption.
    const liveRef = React.useRef(null)
    if (liveRef.current === null) {
      liveRef.current = createWorkspaceLiveLines({
        rpc,
        openFollow,
        now,
        maxStreams: maxLiveStreams,
        onLine: (sessionKey, update) => {
          const process = (update && Array.isArray(update.process) ? update.process : [])
            .filter((row) => row && (row.kind === 'reasoning' || row.kind === 'tool'))
            .map((row) => ({
              kind: row.kind,
              label: String(row.label || ''),
              detail: String(row.detail || ''),
              state: String(row.state || 'running'),
            }))
          const processSig = process
            .map((row) => row.kind + '\u0000' + row.label + '\u0000' + row.detail + '\u0000' + row.state)
            .join('\u0001')
          if (process.length > 0) processCacheRef.current.set(sessionKey, process)
          const activity = update && update.activity && typeof update.activity === 'object' ? update.activity : null
          const activitySig = activity
            ? `${activity.kind || ''}|${activity.callId || ''}|${activity.action || ''}|${activity.detail || ''}`
            : ''
          const updatedAt = Number(update && update.updatedAt)
          const value = {
            state: String((update && update.state) || 'idle'),
            text: update && update.text ? String(update.text) : '',
            process,
            processSig,
            activity,
            activitySig,
            lastError: Boolean(update && update.lastError),
            sessionId: update && update.sessionId ? String(update.sessionId) : sessionKey,
            simulated: Boolean(update && update.simulated),
            updatedAt: Number.isFinite(updatedAt) ? updatedAt : 0,
          }
          setLiveMap((prev) => {
            const current = prev[sessionKey]
            if (value.state === 'idle' && !value.lastError) {
              if (!current) return prev
              const next = Object.assign({}, prev)
              delete next[sessionKey]
              return next
            }
            if (
              current &&
              current.state === value.state &&
              current.text === value.text &&
              current.processSig === value.processSig &&
              current.activitySig === value.activitySig &&
              current.lastError === value.lastError &&
              current.updatedAt === value.updatedAt
            ) {
              return prev
            }
            return Object.assign({}, prev, { [sessionKey]: value })
          })
        },
      })
    }

    const liveTargetsList = React.useMemo(() => {
      if (!workspaceId) return []
      return selectPreviewLiveTargets({
        parents,
        subagents: allSubagents,
        hoveredSubagentId,
        maxStreams: maxLiveStreams,
      })
    }, [workspaceId, parents, allSubagents, hoveredSubagentId, maxLiveStreams])

    const liveSig = liveTargetsList.map((item) => item.sessionId).join('|') + '#' + maxLiveStreams
    React.useEffect(() => {
      liveRef.current.sync(liveTargetsList, {
        simulated: Boolean(fixture && fixture.testMux !== true),
        maxStreams: maxLiveStreams,
      })
    }, [liveSig, fixture, maxLiveStreams])
    React.useEffect(() => () => liveRef.current.dispose(), [])

    // Workspace-scoped auto-summary toggle & per-session manual summary trigger.
    const autoSummaryEnabled = isPreviewAutoSummaryEnabled(uiState.autoSummaryWorkspaces, workspaceId)

    function requestSessionSummary(sessionId, mode, answerKey) {
      if (!rpc || !workspaceId || !sessionId) return
      const sid = String(sessionId)
      onDataRequest({
        action: 'cardSummaryRequest',
        payload: { workspaceId, sessionId: sid, mode: mode === 'manual' ? 'manual' : 'auto' },
        at: now(),
      })
      if (fixture) return
      setLocalPendingSummaries((prev) =>
        prev[sid] === answerKey ? prev : Object.assign({}, prev, { [sid]: answerKey }),
      )
      rpc('cardSummaryRequest', {
        workspaceId,
        sessionId: sid,
        mode: mode === 'manual' ? 'manual' : 'auto',
      })
        .then((result) => {
          const status = result && typeof result.status === 'string' ? result.status : ''
          if (
            status === 'ready' ||
            status === 'short' ||
            status === 'disabled' ||
            status === 'idle' ||
            status === 'failed'
          ) {
            setLocalPendingSummaries((prev) => {
              if (!Object.prototype.hasOwnProperty.call(prev, sid)) return prev
              const next = Object.assign({}, prev)
              delete next[sid]
              return next
            })
            loadPreviewNow({ force: true }).catch(() => {})
          }
        })
        .catch(() => {
          setLocalPendingSummaries((prev) => {
            if (!Object.prototype.hasOwnProperty.call(prev, sid)) return prev
            const next = Object.assign({}, prev)
            delete next[sid]
            return next
          })
        })
    }

    // Clear localPending once Host returns a terminal summary status.
    React.useEffect(() => {
      if (Object.keys(localPendingSummaries).length === 0) return
      setLocalPendingSummaries((prev) => {
        let changed = false
        const next = {}
        for (const sid of Object.keys(prev)) {
          const session = parents.find((item) => String(item.id) === sid)
          const status = session && session.summary && session.summary.status
          if (status === 'ready' || status === 'failed' || status === 'short' || status === 'disabled') {
            changed = true
            continue
          }
          next[sid] = prev[sid]
        }
        return changed ? next : prev
      })
    }, [parents, localPendingSummaries])

    // Auto-request summaries ONLY when workspace auto-summary switch is explicitly ON.
    React.useEffect(() => {
      if (!autoSummaryEnabled || !globalSummaryEnabled || !rpc || fixture || !cardSummaryAvailable) return
      if (uiState.upperTab !== 'sessions' || !splitState.upperVisible) return
      for (const session of parents) {
        const sid = String(session.id)
        const model = previewSessionCardModel(session, {
          localLive: liveMap[sid],
          cachedProcess: processCacheRef.current.get(sid),
        })
        const answerKey = previewSessionAnswerKey(session, model.assistantText)
        const view = resolvePreviewSessionSummaryView({
          assistantKind: model.assistantKind,
          assistantText: model.assistantText,
          assistantChars: model.latestAssistantChars,
          busy: model.busy,
          globalSummaryEnabled,
          autoSummaryEnabled: true,
          summary: session.summary || null,
          localPending: localPendingSummaries[sid] === answerKey,
          canRequest: true,
        })
        if (!view.needsAutoRequest) continue
        if (autoRequestedRef.current.get(sid) === answerKey) continue
        autoRequestedRef.current.set(sid, answerKey)
        requestSessionSummary(sid, 'auto', answerKey)
      }
    }, [autoSummaryEnabled, globalSummaryEnabled, parents, uiState.upperTab, splitState.upperVisible, fixture])

    React.useEffect(() => {
      if (uiState.upperTab !== 'files' || !icons || typeof icons.prefetchExeIcons !== 'function') return
      if (!Array.isArray(previewData.files) || previewData.files.length === 0) return
      icons.prefetchExeIcons(previewData.files.map((file) => ({ path: file.path, name: file.name, dir: false })))
    }, [uiState.upperTab, previewData.files, workspaceId])

    // Vertical split drag handler.
    function startVerticalSplit(event) {
      if (!event || event.button !== 0 || typeof window === 'undefined') return
      event.preventDefault()
      event.stopPropagation()
      clearSplitDrag()
      const total = rootRef.current ? rootRef.current.clientHeight : containerHeight
      const heights = previewPaneHeights(total, splitState)
      const startUpper = heights.upper
      const startY = Number(event.clientY) || 0
      const onMove = (moveEvent) => {
        const liveTotal = rootRef.current ? rootRef.current.clientHeight : total
        const nextRatio = dragPreviewSplit(startUpper, liveTotal, (Number(moveEvent.clientY) || 0) - startY)
        setSplitState((prev) => (prev.ratio === nextRatio ? prev : Object.assign({}, prev, { ratio: nextRatio })))
      }
      const cleanup = () => {
        if (splitDragRef.current === active) splitDragRef.current = null
        window.removeEventListener('pointermove', onMove, true)
        window.removeEventListener('pointerup', onUp, true)
        window.removeEventListener('pointercancel', onUp, true)
        window.removeEventListener('blur', onUp, false)
      }
      const onUp = () => {
        cleanup()
      }
      const active = { onMove, onUp, cleanup }
      splitDragRef.current = active
      window.addEventListener('pointermove', onMove, true)
      window.addEventListener('pointerup', onUp, true)
      window.addEventListener('pointercancel', onUp, true)
      window.addEventListener('blur', onUp, false)
    }

    function resetVerticalSplit() {
      setSplitState((prev) => Object.assign({}, prev, { ratio: DEFAULT_PREVIEW_SPLIT.ratio }))
    }

    function attachFileIcon(node, file) {
      if (!node || !file || !icons) return
      const attach =
        typeof icons.attachIcon === 'function'
          ? icons.attachIcon
          : typeof icons.attach === 'function'
            ? icons.attach
            : null
      if (!attach) return
      const key = String(file.path || '')
      if (
        node.dataset &&
        node.dataset.fmIconPath === key &&
        typeof node.querySelector === 'function' &&
        node.querySelector('img.fm-thumb')
      ) {
        return
      }
      if (node.dataset) node.dataset.fmIconPath = key
      try {
        attach(node, { path: file.path, name: file.name, dir: false })
      } catch {
        /* Keep fallback glyph. */
      }
    }

    // 300ms hover popover controls for LED items in `names` and `dense` views.
    function cancelHoverClose() {
      if (hoverCloseTimerRef.current) {
        clearTimeout(hoverCloseTimerRef.current)
        hoverCloseTimerRef.current = 0
      }
    }

    function scheduleHoverClose() {
      cancelHoverClose()
      if (hoverOpenTimerRef.current) {
        clearTimeout(hoverOpenTimerRef.current)
        hoverOpenTimerRef.current = 0
      }
      hoverCloseTimerRef.current = setTimeout(() => {
        hoverCloseTimerRef.current = 0
        if (insidePopoverRef.current) return
        setPopoverState(null)
        setHoveredSubagentId(null)
      }, HOVER_POPOVER_CLOSE_MS)
    }

    function onSubagentLedEnter(node, event) {
      cancelHoverClose()
      if (hoverOpenTimerRef.current) {
        clearTimeout(hoverOpenTimerRef.current)
        hoverOpenTimerRef.current = 0
      }
      const id = String(node.id)
      // Immediately prioritize this subagent in the live stream scheduler so
      // when the 300ms popover opens, its stream is already hydrated!
      setHoveredSubagentId(id)
      if (
        !fixture &&
        rpc &&
        node.session &&
        node.session.hydrated === false &&
        !(node.session.status && node.session.status.busy)
      ) {
        loadPreviewNow({ force: true, stage: 'fast', prioritySessionIds: [id] }).catch(() => {})
      }
      const target = event && event.currentTarget
      const rect = target && typeof target.getBoundingClientRect === 'function' ? target.getBoundingClientRect() : null
      hoverOpenTimerRef.current = setTimeout(() => {
        hoverOpenTimerRef.current = 0
        const pos = computePopoverPosition(rect)
        setPopoverState({ id, left: pos.left, top: pos.top })
      }, HOVER_POPOVER_DELAY_MS)
    }

    function onSubagentLedLeave() {
      if (hoverOpenTimerRef.current) {
        clearTimeout(hoverOpenTimerRef.current)
        hoverOpenTimerRef.current = 0
      }
      scheduleHoverClose()
    }

    function renderAssistantMarkdown(text, identity, compact) {
      const source = text == null ? '' : String(text)
      if (!markdownProvider || !source) return null
      return h(
        'div',
        {
          className: 'fm-ai-md fm-ai-md-compact fm-wm-card-ai-md' + (compact ? ' fm-wm-pv-md-compact' : ''),
          'data-fm-wm-pv-md': '1',
        },
        markdownProvider.renderMarkdown(source, identity),
      )
    }

    const onAddToSupervisor = typeof props.onAddToSupervisor === 'function' ? props.onAddToSupervisor : null

    function startSupervisorRefDrag(event, ref) {
      if (!event || !event.dataTransfer || !ref) return
      try {
        const isSession = ref.kind === 'session' && ref.sessionId
        event.dataTransfer.effectAllowed = isSession ? 'copyMove' : 'copy'
        event.dataTransfer.setData(SUPERVISOR_REF_MIME, JSON.stringify(ref))
        event.dataTransfer.setData('application/x-dsh-session-reference', JSON.stringify(ref))
        if (isSession) {
          event.dataTransfer.setData(
            'application/x-dsh-wm-selection',
            JSON.stringify({
              kind: 'session',
              count: 1,
              ids: [String(ref.sessionId)],
              items: [
                {
                  sessionId: String(ref.sessionId),
                  title: String(ref.title || ref.sessionId),
                  workspaceId: ref.workspaceId ? String(ref.workspaceId) : null,
                  path: String(ref.path || ''),
                },
              ],
            }),
          )
        }
        if (ref.title || ref.sessionId) {
          event.dataTransfer.setData('text/plain', String(ref.title || ref.sessionId))
        }
      } catch {
        /* Ignore unsupported custom MIME in headless stubs. */
      }
      if (ref.kind === 'session' && ref.sessionId && typeof props.onSessionDragStart === 'function') {
        props.onSessionDragStart([
          {
            sessionId: String(ref.sessionId),
            title: String(ref.title || ref.sessionId),
            workspaceId: ref.workspaceId ? String(ref.workspaceId) : null,
            sourceWorkspacePath: String(ref.path || ''),
          },
        ])
      }
    }

    function openSessionContextMenu(event, session, model) {
      if (!event || !session) return
      event.preventDefault()
      event.stopPropagation()
      if (!contextMenu || typeof contextMenu.openAt !== 'function') return
      const sid = String(session.id || session.sessionId || '')
      if (!sid) return
      const sessionObj = Object.assign({}, session, {
        sessionId: sid,
        workspaceId,
        cwd: workspacePath,
        title: (model && model.title) || session.title || sid,
      })
      contextMenu.openAt(event, {
        target: {
          kind: 'session',
          session: sessionObj,
          workspace,
          onOpenSession: () => onOpenSession(workspace, sid),
          onAddToSupervisor,
          onRefresh: () => loadPreviewNow({ force: true }).catch(() => {}),
        },
        surface: { kind: 'wm-preview' },
        selection: { mode: 'single', count: 1, items: [sessionObj] },
        capabilities: { supervisor: Boolean(onAddToSupervisor) },
      })
    }

    function openSubagentContextMenu(event, node) {
      if (!event) return
      event.preventDefault()
      event.stopPropagation()
      // Read-only subagent sessions do not open any context menu (unless read-only text is selected).
      if (contextMenu && typeof contextMenu.openAt === 'function') {
        contextMenu.openAt(event, {
          target: { kind: 'subagent', session: (node && node.session) || null },
          surface: { kind: 'wm-preview' },
        })
      }
    }

    /* ------------------------------------------------------------- */
    /* Empty state when no workspace is selected                     */
    /* ------------------------------------------------------------- */

    if (!workspaceId) {
      return h(
        'div',
        {
          className: 'fm-wm-preview fm-wm-preview-empty',
          'data-fm-wm-right': '1',
          'data-fm-wm-preview': '1',
          'data-fm-wm-preview-empty': '1',
          ref: rootRef,
        },
        h('div', { className: 'fm-wm-placeholder-title' }, '工作区预览'),
        h('div', { className: 'fm-wm-placeholder-note' }, '在中栏选择一个工作区以预览会话与子智能体状态'),
      )
    }

    const renderNow = now()
    const paneHeights = previewPaneHeights(containerHeight, splitState)
    const upperStyle = splitState.upperVisible
      ? containerHeight > 0
        ? { height: paneHeights.upper + 'px', flex: '0 0 ' + paneHeights.upper + 'px' }
        : { flex: splitState.lowerVisible ? `${splitState.ratio} 1 0` : '1 1 0' }
      : null
    const lowerStyle = splitState.lowerVisible
      ? containerHeight > 0
        ? { height: paneHeights.lower + 'px', flex: '0 0 ' + paneHeights.lower + 'px' }
        : { flex: splitState.upperVisible ? `${1 - splitState.ratio} 1 0` : '1 1 0' }
      : null

    /* ------------------------------------------------------------- */
    /* Upper Pane: Session Cards OR Top-32 Flattened Recent Files    */
    /* ------------------------------------------------------------- */

    function renderSessionCard(session) {
      const sid = String(session.id)
      const live = liveMap[sid] || null
      const model = previewSessionCardModel(session, {
        localLive: live,
        cachedProcess: processCacheRef.current.get(sid),
      })
      const isFocused = validFocusedSessionId === sid
      const answerKey = previewSessionAnswerKey(session, model.assistantText)
      const manualEntry = manualSummaryOverrides[sid]
      const manualOverride = manualEntry && manualEntry.answerKey === answerKey ? manualEntry.mode : null
      const summaryView = resolvePreviewSessionSummaryView({
        assistantKind: model.assistantKind,
        assistantText: model.assistantText,
        assistantChars: model.latestAssistantChars,
        busy: model.busy,
        globalSummaryEnabled,
        autoSummaryEnabled,
        manualOverride,
        summary: session.summary || null,
        localPending: localPendingSummaries[sid] === answerKey,
        canRequest: Boolean(rpc && cardSummaryAvailable),
      })

      const markdownEligible =
        Boolean(markdownProvider) && (model.assistantKind === 'assistant' || model.assistantKind === 'streaming')
      const mdIdentity = {
        sessionId: 'wm-pv-session:' + sid,
        messageId: 'pv-ai',
        blockIndex: 0,
        streaming: model.assistantKind === 'streaming',
      }
      const assistantRows = Array.isArray(model.assistantLines) ? model.assistantLines : []
      const plainAssistant = assistantRows.length <= 1 && (!assistantRows[0] || assistantRows[0].kind === 'text')
      const assistantRendered = plainAssistant
        ? (markdownEligible ? renderAssistantMarkdown(model.assistantText, mdIdentity, false) : null) ||
          model.assistantText
        : assistantRows.map((line, idx) =>
            h(
              'div',
              {
                key: 'line-' + idx,
                className: 'fm-wm-card-ai-line fm-wm-card-ai-line-' + line.kind,
                'data-fm-wm-pv-ai-line': line.kind,
                'data-fm-wm-ai-state': line.state || null,
                title: line.text,
              },
              (line.kind === 'text' && markdownEligible
                ? renderAssistantMarkdown(line.text, mdIdentity, false)
                : null) || line.text,
            ),
          )
      const aiBody =
        summaryView.bodyKind === 'summary'
          ? summaryView.text
          : summaryView.truncatedOriginal
            ? [assistantRendered, h('div', { key: 'trunc', className: 'fm-wm-card-ai-truncated' }, '原文已截断')]
            : assistantRendered

      const summaryBadge = summaryView.showBadge
        ? h(
            'button',
            {
              type: 'button',
              className: 'fm-wm-card-ai-badge fm-wm-card-ai-badge-' + summaryView.badgeKind,
              'data-fm-wm-pv-summary-badge': summaryView.badgeKind,
              title: summaryView.badgeTitle,
              'aria-label': summaryView.badgeTitle,
              disabled: !summaryView.badgeClickable,
              onPointerDown: (event) => event.stopPropagation(),
              onDoubleClick: (event) => event.stopPropagation(),
              onClick: (event) => {
                event.stopPropagation()
                if (!summaryView.badgeClickable) return
                if (summaryView.badgeKind === 'summary') {
                  setManualSummaryOverrides((prev) =>
                    Object.assign({}, prev, { [sid]: { mode: 'original', answerKey } }),
                  )
                } else if (summaryView.badgeKind === 'original') {
                  setManualSummaryOverrides((prev) =>
                    Object.assign({}, prev, { [sid]: { mode: 'summary', answerKey } }),
                  )
                } else if (summaryView.badgeKind === 'trigger' || summaryView.badgeKind === 'failed') {
                  // Remember user explicitly wants to view the summary once ready.
                  setManualSummaryOverrides((prev) =>
                    Object.assign({}, prev, { [sid]: { mode: 'summary', answerKey } }),
                  )
                  requestSessionSummary(sid, 'manual', answerKey)
                }
              },
            },
            summaryView.badgeText,
          )
        : null

      const statusIndicator = model.pending
        ? h('span', { className: 'fm-wm-pv-status-dot pending', title: '等待审批或提问' })
        : model.busy
          ? h(
              'span',
              { className: 'fm-wm-pv-status-dot busy', title: '运行中' },
              h('span', { className: 'fm-wm-spinner' }),
            )
          : model.lastError
            ? h('span', { className: 'fm-wm-pv-status-dot error', title: '执行出错' })
            : null

      const metaParts = []
      if (model.turnCount !== null) metaParts.push(model.turnCount + ' 轮')
      if (model.subagentCount > 0) metaParts.push(model.subagentCount + ' 子智能体')
      if (model.updatedAt > 0) metaParts.push(formatRelativeTime(model.updatedAt, renderNow))

      const sessionRef = {
        kind: 'session',
        sessionId: sid,
        workspaceId,
        path: workspacePath,
        title: model.title || sid,
      }

      const pinned = isPreviewSessionPinned(session, activePinnedIds)

      return h(
        'div',
        {
          key: sid,
          className: 'fm-wm-pv-session-card' + (isFocused ? ' sel' : '') + (pinned ? ' pinned' : ''),
          'data-fm-flip-key': sid,
          'data-fm-wm-pv-session-card': '1',
          'data-fm-wm-pv-session-id': sid,
          'data-fm-wm-pv-session-pinned': pinned ? '1' : '0',
          'data-fm-wm-pv-session-busy': model.busy ? '1' : '0',
          'data-fm-wm-summary-mode': summaryView.mode,
          title: model.title + '\n单击按此会话过滤子智能体 · 双击仅打开 AI 面板并切换至此会话',
          draggable: true,
          onDragStart: (event) => startSupervisorRefDrag(event, sessionRef),
          onDragEnd: () => {
            if (typeof props.onSessionDragEnd === 'function') props.onSessionDragEnd()
          },
          onContextMenu: (event) => openSessionContextMenu(event, session, model),
          onClick: (event) => {
            event.stopPropagation()
            setFocusState({
              externalKey: externalFocusKey,
              sessionId: validFocusedSessionId === sid ? null : sid,
            })
          },
          onDoubleClick: (event) => {
            event.stopPropagation()
            onOpenSession(workspace, sid)
          },
        },
        h(
          'div',
          { className: 'fm-wm-pv-session-head' },
          pinned
            ? renderPinButton(h, {
                key: 'pin',
                className: 'fm-wm-pv-session-pin',
                size: 12,
                attrs: { 'data-fm-wm-pv-session-pin': sid },
                onUnpin: () => {
                  if (onUnpinSession) onUnpinSession(sid)
                },
              })
            : null,
          h('span', { className: 'fm-wm-pv-session-title', title: model.title }, model.title),
          model.archived ? h('span', { className: 'fm-wm-session-badge' }, '归档') : null,
          statusIndicator,
        ),
        metaParts.length > 0 ? h('div', { className: 'fm-wm-pv-session-meta' }, metaParts.join(' · ')) : null,
        h(
          'div',
          {
            className: 'fm-wm-pv-session-user',
            'data-fm-wm-user-kind': model.userKind,
            title: model.userText,
          },
          model.userText,
        ),
        h(
          'div',
          { className: 'fm-wm-pv-session-ai-wrap' },
          h(
            'div',
            {
              className: 'fm-wm-pv-session-ai' + (summaryView.bodyKind === 'summary' ? ' fm-wm-card-ai-summary' : ''),
              'data-fm-wm-pv-session-ai': '1',
              'data-fm-wm-line-kind': model.assistantKind,
              'data-fm-wm-summary-mode': summaryView.mode,
            },
            aiBody,
          ),
          summaryBadge,
        ),
      )
    }

    function renderRecentFiles() {
      if (!previewData.filesReady && previewData.files.length === 0) {
        return h(
          'div',
          { className: 'fm-wm-pv-empty', 'data-fm-wm-preview-files-state': 'pending' },
          '正在扫描最近文件…',
        )
      }
      const files = previewData.files
        .slice(0, PREVIEW_FILE_LIMIT)
        .map((file) => previewFileDisplay(file, workspacePath, renderNow))
      if (files.length === 0) {
        return h(
          'div',
          { className: 'fm-wm-pv-empty', 'data-fm-wm-preview-files-state': 'empty' },
          '工作区暂无普通文件',
        )
      }
      if (uiState.fileView === 'list') {
        return h(
          'div',
          { className: 'fm-wm-pv-files-list', 'data-fm-wm-preview-files-list': '1' },
          h(
            'div',
            { className: 'fm-wm-pv-files-list-head' },
            h('span', { className: 'fm-wm-pv-file-col-name' }, '文件名'),
            h('span', { className: 'fm-wm-pv-file-col-rel' }, '相对路径'),
            h('span', { className: 'fm-wm-pv-file-col-time' }, '修改时间'),
            h('span', { className: 'fm-wm-pv-file-col-size' }, '大小'),
          ),
          files.map((file, index) =>
            h(
              'div',
              {
                key: file.path,
                className: 'fm-wm-pv-file-row ' + (index % 2 === 0 ? 'fm-wm-row-odd' : 'fm-wm-row-even'),
                'data-fm-wm-pv-file': '1',
                'data-fm-wm-pv-file-path': file.path,
                title: file.tooltip,
                draggable: true,
                onDragStart: (event) => {
                  if (event && event.dataTransfer) {
                    try {
                      event.dataTransfer.setData('text/plain', file.path)
                    } catch {
                      /* Optional */
                    }
                  }
                },
                onDoubleClick: (event) => {
                  event.stopPropagation()
                  onOpenFile(file.path)
                },
                onContextMenu: (event) => {
                  if (!onFileContextMenu) return
                  if (event && typeof event.preventDefault === 'function') event.preventDefault()
                  if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
                  onFileContextMenu(event, file, workspace, onAddToSupervisor)
                },
              },
              h(
                'span',
                { className: 'fm-wm-pv-file-col-name' },
                h(
                  'span',
                  {
                    className: 'fm-wm-pv-file-icon-sm',
                    ref: (node) => attachFileIcon(node, file),
                  },
                  glyphFor({ name: file.name, path: file.path, dir: false }),
                ),
                h('span', { className: 'fm-wm-pv-file-name-text' }, file.name),
              ),
              h('span', { className: 'fm-wm-pv-file-col-rel', title: file.relativePath }, file.relativeDir),
              h('span', { className: 'fm-wm-pv-file-col-time' }, file.mtimeText),
              h('span', { className: 'fm-wm-pv-file-col-size' }, file.sizeText),
            ),
          ),
        )
      }
      // Default: Grid view — icon + filename only; subdirectory / relative path only in tooltip.
      return h(
        'div',
        { className: 'fm-wm-pv-files-grid', 'data-fm-wm-preview-files-grid': '1' },
        files.map((file) =>
          h(
            'div',
            {
              key: file.path,
              className: 'fm-wm-pv-file-grid-item',
              'data-fm-wm-pv-file': '1',
              'data-fm-wm-pv-file-path': file.path,
              title: file.tooltip,
              draggable: true,
              onDragStart: (event) => {
                if (event && event.dataTransfer) {
                  try {
                    event.dataTransfer.setData('text/plain', file.path)
                  } catch {
                    /* Optional */
                  }
                }
              },
              onDoubleClick: (event) => {
                event.stopPropagation()
                onOpenFile(file.path)
              },
              onContextMenu: (event) => {
                if (!onFileContextMenu) return
                if (event && typeof event.preventDefault === 'function') event.preventDefault()
                if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
                onFileContextMenu(event, file, workspace, onAddToSupervisor)
              },
            },
            h(
              'span',
              {
                className: 'fm-wm-pv-file-grid-icon',
                ref: (node) => attachFileIcon(node, file),
              },
              glyphFor({ name: file.name, path: file.path, dir: false }),
            ),
            h('span', { className: 'fm-wm-pv-file-grid-name' }, file.name),
          ),
        ),
      )
    }

    function renderUpperPane() {
      if (!splitState.upperVisible) return null
      const inFiles = uiState.upperTab === 'files'
      const upperLeftControls = inFiles
        ? [
            h(
              'div',
              {
                key: 'file-views',
                className: 'fm-wm-pv-seg',
                role: 'group',
                'aria-label': '文件视图',
              },
              [
                { key: 'grid', label: '网格' },
                { key: 'list', label: '列表' },
              ].map((opt) =>
                h(
                  'button',
                  {
                    key: opt.key,
                    type: 'button',
                    className: 'fm-wm-pv-seg-btn' + (uiState.fileView === opt.key ? ' on' : ''),
                    'data-fm-wm-preview-file-view': opt.key,
                    'aria-pressed': uiState.fileView === opt.key ? 'true' : 'false',
                    onClick: () => setUiState((prev) => Object.assign({}, prev, { fileView: opt.key })),
                  },
                  opt.label,
                ),
              ),
            ),
            h('span', { key: 'file-count', className: 'fm-wm-pv-count' }, String(previewData.files.length)),
          ]
        : [
            h(
              'span',
              { key: 'title', className: 'fm-wm-pv-pane-title', title: workspaceTitle || workspacePath },
              (workspaceTitle || '工作区') + ' · ' + parents.length,
            ),
            h(
              'button',
              {
                key: 'auto-summary',
                type: 'button',
                className: 'fm-wm-pv-icon-btn' + (autoSummaryEnabled ? ' on' : ''),
                'data-fm-wm-preview-auto-summary': '1',
                'aria-pressed': autoSummaryEnabled ? 'true' : 'false',
                'aria-label': autoSummaryEnabled ? '关闭此工作区会话自动概括' : '开启此工作区会话自动概括',
                title: autoSummaryEnabled
                  ? '此工作区会话自动概括：已开启（点击关闭）'
                  : '此工作区会话自动概括：已关闭（点击开启；关闭时仍可点击单卡右下角角标单独概括）',
                disabled: !globalSummaryEnabled || !cardSummaryAvailable,
                onClick: () => {
                  setUiState((prev) =>
                    Object.assign({}, prev, {
                      autoSummaryWorkspaces: togglePreviewAutoSummary(prev.autoSummaryWorkspaces, workspaceId),
                    }),
                  )
                },
              },
              summarySparkleSvg(),
            ),
          ]

      function clearFocusedSessionOnBlankClick(event) {
        if (inFiles) return
        if (event && event.target && typeof event.target.closest === 'function') {
          if (event.target.closest('[data-fm-wm-pv-session-card]')) return
          if (event.target.closest('button, input, select, textarea, a')) return
        }
        if (validFocusedSessionId) {
          setFocusState({ externalKey: externalFocusKey, sessionId: null })
        }
      }

      const upperBody = inFiles
        ? renderRecentFiles()
        : (previewData.status === 'loading' || previewData.status === 'seed') && parents.length === 0
          ? h('div', { className: 'fm-wm-pv-empty' }, '正在加载会话…')
          : previewData.status === 'error' && parents.length === 0
            ? h('div', { className: 'fm-wm-pv-empty fm-wm-pv-empty-error' }, '加载失败：' + (previewData.error || ''))
            : parents.length === 0
              ? h('div', { className: 'fm-wm-pv-empty' }, '当前工作区暂无会话')
              : h(
                  'div',
                  {
                    className: 'fm-wm-pv-sessions-track',
                    'data-fm-wm-preview-sessions': '1',
                    ref: sessionsTrackRef,
                    onClick: clearFocusedSessionOnBlankClick,
                    onScroll: (event) => syncTrackViewport(event && event.currentTarget),
                    onWheel: (event) => handleHorizontalWheel(event, sessionsTrackRef.current),
                  },
                  cardWindow.leadingPx > 0
                    ? h('div', {
                        key: 'pv-spacer-lead',
                        className: 'fm-wm-pv-sessions-spacer',
                        'aria-hidden': 'true',
                        style: { width: cardWindow.leadingPx + 'px', flex: '0 0 ' + cardWindow.leadingPx + 'px' },
                      })
                    : null,
                  visibleParents.map(renderSessionCard),
                  cardWindow.trailingPx > 0
                    ? h('div', {
                        key: 'pv-spacer-trail',
                        className: 'fm-wm-pv-sessions-spacer',
                        'aria-hidden': 'true',
                        style: { width: cardWindow.trailingPx + 'px', flex: '0 0 ' + cardWindow.trailingPx + 'px' },
                      })
                    : null,
                )

      return h(
        'section',
        {
          className: 'fm-wm-pv-pane fm-wm-pv-upper',
          'data-fm-wm-preview-upper': '1',
          'data-fm-wm-preview-upper-mode': uiState.upperTab,
          style: upperStyle,
        },
        h(
          'div',
          { className: 'fm-wm-pv-head' },
          h('div', { className: 'fm-wm-pv-head-left' }, upperLeftControls),
          h(
            'div',
            { className: 'fm-wm-pv-head-right' },
            h(
              'div',
              { className: 'fm-wm-pv-seg', role: 'group', 'aria-label': '上区模式' },
              [
                { key: 'sessions', label: '会话' },
                { key: 'files', label: '最近文件' },
              ].map((tab) =>
                h(
                  'button',
                  {
                    key: tab.key,
                    type: 'button',
                    className: 'fm-wm-pv-seg-btn' + (uiState.upperTab === tab.key ? ' on' : ''),
                    'data-fm-wm-preview-upper-tab': tab.key,
                    'aria-pressed': uiState.upperTab === tab.key ? 'true' : 'false',
                    onClick: () => setUiState((prev) => Object.assign({}, prev, { upperTab: tab.key })),
                  },
                  tab.label,
                ),
              ),
            ),
            !splitState.lowerVisible
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: 'fm-wm-pv-restore-btn',
                    'data-fm-wm-preview-restore': 'lower',
                    title: '展开子智能体区',
                    onClick: () => setSplitState((prev) => togglePreviewPane(prev, 'lower')),
                  },
                  '子智能体',
                )
              : null,
            h(
              'button',
              {
                type: 'button',
                className: 'fm-wm-pv-icon-btn fm-wm-pv-collapse-btn',
                'data-fm-wm-preview-toggle': 'upper',
                title: '隐藏上半区',
                'aria-label': '隐藏上半区',
                onClick: () => setSplitState((prev) => togglePreviewPane(prev, 'upper')),
              },
              collapseSvg(false),
            ),
          ),
        ),
        h('div', { className: 'fm-wm-pv-pane-body', onClick: clearFocusedSessionOnBlankClick }, upperBody),
      )
    }

    /* ------------------------------------------------------------- */
    /* Lower Pane: Multi-level Subagent Monitor (3 Manual Views)     */
    /* ------------------------------------------------------------- */

    function renderSubagentWideItem(node) {
      const sid = node.id
      const live = liveMap[sid] || null
      const led = classifySubagentLed(node.session, live)
      const parentInfo = formatSubagentParentLabel(node)
      const out = subagentOutputLines(node.session, live, processCacheRef.current.get(sid), { maxLines: 3 })
      const timeLabel = node.session.updatedAt ? formatRelativeTime(node.session.updatedAt, renderNow) : ''

      const subRef = {
        kind: 'subagent',
        sessionId: sid,
        workspaceId,
        path: workspacePath,
        title: node.label || node.name || node.title || sid,
        subagentLabel: node.label || null,
        subagentName: node.name || null,
      }

      return h(
        'div',
        {
          key: sid,
          className: 'fm-wm-pv-sub-wide-item' + (node.depth >= 2 ? ' nested' : ''),
          'data-fm-wm-sub-item': 'wide',
          'data-fm-wm-sub-id': sid,
          'data-fm-wm-sub-depth': String(node.depth),
          style: node.depth >= 2 ? { marginLeft: Math.min(36, (node.depth - 1) * 12) + 'px' } : undefined,
          draggable: true,
          onDragStart: (event) => startSupervisorRefDrag(event, subRef),
          onContextMenu: (event) => openSubagentContextMenu(event, node),
          onDoubleClick: (event) => {
            event.stopPropagation()
            onOpenSubagent(sid)
          },
        },
        h(
          'div',
          { className: 'fm-wm-pv-sub-wide-head' },
          renderLed(led, null, inlineSprite),
          node.depth >= 2 ? h('span', { className: 'fm-wm-pv-sub-branch' }, '↳') : null,
          h('span', { className: 'fm-wm-pv-sub-title', title: node.title }, node.title),
          node.name && node.name !== node.title
            ? h('span', { className: 'fm-wm-pv-sub-slug', title: node.name }, node.name)
            : null,
          h(
            'span',
            { className: 'fm-wm-pv-sub-action fm-wm-pv-sub-action-' + led.state, title: led.detail },
            led.detail || led.label,
          ),
          h('span', { className: 'fm-spacer' }),
          h(
            'span',
            {
              className: 'fm-wm-pv-sub-parent' + (node.parentIsSubagent ? ' is-subagent' : ''),
              title: parentInfo.full,
            },
            parentInfo.short,
          ),
          timeLabel ? h('span', { className: 'fm-wm-pv-sub-time' }, timeLabel) : null,
        ),
        h(
          'div',
          { className: 'fm-wm-pv-sub-wide-body', 'data-fm-wm-sub-wide-body': '1' },
          out.lines.map((line, index) =>
            h(
              'div',
              {
                key: 'wline-' + index,
                className: 'fm-wm-pv-sub-wide-line fm-wm-pv-sub-wide-line-' + line.kind,
                title: line.text,
              },
              line.text,
            ),
          ),
        ),
      )
    }

    function renderSubagentNameItem(node) {
      const sid = node.id
      const live = liveMap[sid] || null
      const led = classifySubagentLed(node.session, live)
      const isHovered = popoverState && popoverState.id === sid
      const itemTitle = node.label && node.name && node.name !== node.label ? node.label + '\n' + node.name : node.title
      const subRef = {
        kind: 'subagent',
        sessionId: sid,
        workspaceId,
        path: workspacePath,
        title: node.label || node.name || node.title || sid,
        subagentLabel: node.label || null,
        subagentName: node.name || null,
      }
      return h(
        'div',
        {
          key: sid,
          className: 'fm-wm-pv-sub-name-item' + (node.depth >= 2 ? ' nested' : '') + (isHovered ? ' hovered' : ''),
          'data-fm-wm-sub-item': 'names',
          'data-fm-wm-sub-id': sid,
          'data-fm-wm-sub-depth': String(node.depth),
          title: itemTitle,
          draggable: true,
          onDragStart: (event) => startSupervisorRefDrag(event, subRef),
          onContextMenu: (event) => openSubagentContextMenu(event, node),
          onPointerEnter: (event) => onSubagentLedEnter(node, event),
          onPointerLeave: onSubagentLedLeave,
          onDoubleClick: (event) => {
            event.stopPropagation()
            onOpenSubagent(sid)
          },
        },
        renderLed(led, null, inlineSprite),
        node.depth >= 2
          ? h(
              'span',
              { className: 'fm-wm-pv-sub-branch', style: { marginLeft: Math.min(18, (node.depth - 2) * 6) + 'px' } },
              '↳',
            )
          : null,
        h('span', { className: 'fm-wm-pv-sub-name-text' }, node.title),
      )
    }

    function renderSubagentDenseItem(node, dims, denseSprite) {
      const sid = node.id
      const live = liveMap[sid] || null
      const led = classifySubagentLed(node.session, live)
      const isHovered = popoverState && popoverState.id === sid
      const subRef = {
        kind: 'subagent',
        sessionId: sid,
        workspaceId,
        path: workspacePath,
        title: node.label || node.name || node.title || sid,
        subagentLabel: node.label || null,
        subagentName: node.name || null,
      }
      return h(
        'div',
        {
          key: sid,
          className: 'fm-wm-pv-sub-dense-item' + (isHovered ? ' hovered' : ''),
          'data-fm-wm-sub-item': 'dense',
          'data-fm-wm-sub-id': sid,
          'data-fm-wm-sub-depth': String(node.depth),
          draggable: true,
          onDragStart: (event) => startSupervisorRefDrag(event, subRef),
          onContextMenu: (event) => openSubagentContextMenu(event, node),
          onPointerEnter: (event) => onSubagentLedEnter(node, event),
          onPointerLeave: onSubagentLedLeave,
          onDoubleClick: (event) => {
            event.stopPropagation()
            onOpenSubagent(sid)
          },
        },
        renderLed(led, dims, denseSprite),
      )
    }

    function renderLowerPane() {
      if (!splitState.lowerVisible) return null
      const dims = ledCapsuleDimensions(uiState.ledSize)
      let body
      if ((previewData.status === 'loading' || previewData.status === 'seed') && subagentNodes.length === 0) {
        body = h('div', { className: 'fm-wm-pv-empty' }, '正在加载子智能体…')
      } else if (subagentNodes.length === 0) {
        body = h(
          'div',
          { className: 'fm-wm-pv-empty', 'data-fm-wm-sub-empty': '1' },
          validFocusedSessionId ? '该会话暂无子智能体' : '当前工作区暂无子智能体',
        )
      } else if (uiState.subagentView === 'wide') {
        body = h(
          'div',
          { className: 'fm-wm-pv-sub-wide', 'data-fm-wm-sub-list': 'wide' },
          subagentNodes.map(renderSubagentWideItem),
        )
      } else if (uiState.subagentView === 'dense') {
        const denseSprite = ledSpriteCache.get({
          theme: activeTheme,
          appearance: activeAppearance,
          width: dims.width,
          height: dims.height,
          dpr: activeDpr,
        })
        body = h(
          'div',
          {
            className: 'fm-wm-pv-sub-dense',
            'data-fm-wm-sub-list': 'dense',
            style: { gap: dims.gap + 'px' },
          },
          subagentNodes.map((node) => renderSubagentDenseItem(node, dims, denseSprite)),
        )
      } else {
        // Default: `names` — multi-column LED + Name list scrolling horizontally.
        body = h(
          'div',
          {
            className: 'fm-wm-pv-sub-names',
            'data-fm-wm-sub-list': 'names',
            ref: namesTrackRef,
            onWheel: (event) => handleHorizontalWheel(event, namesTrackRef.current),
          },
          subagentNodes.map(renderSubagentNameItem),
        )
      }

      return h(
        'section',
        {
          className: 'fm-wm-pv-pane fm-wm-pv-lower',
          'data-fm-wm-preview-lower': '1',
          'data-fm-wm-sub-view': uiState.subagentView,
          style: lowerStyle,
        },
        h(
          'div',
          { className: 'fm-wm-pv-head' },
          h(
            'div',
            { className: 'fm-wm-pv-head-left' },
            h('span', { className: 'fm-wm-pv-pane-title' }, '子智能体 · ' + subagentNodes.length),
            validFocusedSessionId
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: 'fm-wm-pv-filter-chip',
                    'data-fm-wm-preview-filter-clear': '1',
                    title: '点击取消按会话过滤，显示工作区全部子智能体',
                    onClick: () => setFocusState({ externalKey: externalFocusKey, sessionId: null }),
                  },
                  '仅: ' + ((focusedParentSession && focusedParentSession.title) || '当前会话') + ' ✕',
                )
              : null,
          ),
          h(
            'div',
            { className: 'fm-wm-pv-head-right' },
            uiState.subagentView === 'dense'
              ? h(
                  'label',
                  {
                    className: 'fm-wm-pv-led-sizer',
                    title: '调整指示灯大小（' + PREVIEW_LED_SIZE.min + '–' + PREVIEW_LED_SIZE.max + 'px）',
                  },
                  h('input', {
                    type: 'range',
                    className: 'fm-wm-pv-led-slider',
                    'data-fm-wm-preview-led-size': '1',
                    min: PREVIEW_LED_SIZE.min,
                    max: PREVIEW_LED_SIZE.max,
                    step: 1,
                    value: uiState.ledSize,
                    onChange: (event) => {
                      const next = clampLedSize(Number(event.target.value))
                      setUiState((prev) => Object.assign({}, prev, { ledSize: next }))
                    },
                  }),
                  h('span', { className: 'fm-wm-pv-led-size-val' }, uiState.ledSize + 'px'),
                )
              : null,
            h(
              'div',
              { className: 'fm-wm-pv-seg', role: 'group', 'aria-label': '子智能体视图' },
              [
                { key: 'wide', label: '宽列表' },
                { key: 'names', label: '名称灯阵' },
                { key: 'dense', label: '密集灯阵' },
              ].map((opt) =>
                h(
                  'button',
                  {
                    key: opt.key,
                    type: 'button',
                    className: 'fm-wm-pv-seg-btn' + (uiState.subagentView === opt.key ? ' on' : ''),
                    'data-fm-wm-preview-sub-view': opt.key,
                    'aria-pressed': uiState.subagentView === opt.key ? 'true' : 'false',
                    onClick: () => setUiState((prev) => Object.assign({}, prev, { subagentView: opt.key })),
                  },
                  opt.label,
                ),
              ),
            ),
            !splitState.upperVisible
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: 'fm-wm-pv-restore-btn',
                    'data-fm-wm-preview-restore': 'upper',
                    title: '展开会话/文件区',
                    onClick: () => setSplitState((prev) => togglePreviewPane(prev, 'upper')),
                  },
                  '会话区',
                )
              : null,
            h(
              'button',
              {
                type: 'button',
                className: 'fm-wm-pv-icon-btn fm-wm-pv-collapse-btn',
                'data-fm-wm-preview-toggle': 'lower',
                title: '隐藏子智能体区',
                'aria-label': '隐藏子智能体区',
                onClick: () => setSplitState((prev) => togglePreviewPane(prev, 'lower')),
              },
              collapseSvg(false),
            ),
          ),
        ),
        h('div', { className: 'fm-wm-pv-pane-body' }, body),
      )
    }

    /* ------------------------------------------------------------- */
    /* 300ms Hover Live Streaming Popover (no task prompt/instruction)*/
    /* ------------------------------------------------------------- */

    function renderPopover() {
      if (!popoverState || !popoverState.id) return null
      const node = subagentNodes.find((item) => item.id === popoverState.id)
      if (!node) return null
      const sid = node.id
      const live = liveMap[sid] || null
      const led = classifySubagentLed(node.session, live)
      const parentInfo = formatSubagentParentLabel(node)
      const out = subagentOutputLines(node.session, live, processCacheRef.current.get(sid))
      const mdIdentity = {
        sessionId: 'wm-pv-sub:' + sid,
        messageId: 'pv-sub-pop',
        blockIndex: 0,
        streaming: out.kind === 'streaming',
      }
      const renderedBody = out.lines.map((line, index) => {
        if (line.kind === 'text' && markdownProvider && out.kind !== 'empty') {
          return h(
            'div',
            { key: 'pop-line-' + index, className: 'fm-wm-pv-pop-line fm-wm-pv-pop-line-text' },
            renderAssistantMarkdown(line.text, mdIdentity, true) || line.text,
          )
        }
        return h(
          'div',
          {
            key: 'pop-line-' + index,
            className: 'fm-wm-pv-pop-line fm-wm-pv-pop-line-' + line.kind,
            'data-fm-wm-ai-state': line.state || null,
          },
          line.text,
        )
      })

      return h(
        'div',
        {
          className: 'fm-wm-pv-popover',
          'data-fm-wm-sub-popover': '1',
          'data-fm-wm-sub-popover-id': sid,
          style: { left: popoverState.left + 'px', top: popoverState.top + 'px' },
          onPointerEnter: () => {
            insidePopoverRef.current = true
            cancelHoverClose()
          },
          onPointerLeave: () => {
            insidePopoverRef.current = false
            scheduleHoverClose()
          },
          onPointerDown: (event) => event.stopPropagation(),
          onClick: (event) => event.stopPropagation(),
        },
        h(
          'div',
          { className: 'fm-wm-pv-pop-head' },
          renderLed(led, null, inlineSprite),
          h(
            'div',
            { className: 'fm-wm-pv-pop-titles' },
            h('span', { className: 'fm-wm-pv-pop-title', title: node.title }, node.title),
            node.name && node.name !== node.title
              ? h('span', { className: 'fm-wm-pv-pop-slug', title: node.name }, node.name)
              : null,
          ),
          h('span', { className: 'fm-wm-pv-sub-action fm-wm-pv-sub-action-' + led.state }, led.label),
        ),
        h(
          'div',
          { className: 'fm-wm-pv-pop-lineage', title: parentInfo.full },
          parentInfo.short + (led.detail && led.detail !== led.label ? ' · ' + led.detail : ''),
        ),
        h('div', { className: 'fm-wm-pv-pop-body', 'data-fm-wm-sub-popover-body': '1' }, renderedBody),
      )
    }

    return h(
      'div',
      {
        className: 'fm-wm-preview',
        'data-fm-wm-right': '1',
        'data-fm-wm-preview': '1',
        'data-fm-wm-preview-workspace-id': workspaceId,
        ref: rootRef,
        onContextMenu: (event) => {
          event.preventDefault()
          event.stopPropagation()
          if (contextMenu && typeof contextMenu.openAt === 'function') {
            contextMenu.openAt(event, { surface: { kind: 'wm-preview' } })
          }
        },
      },
      renderUpperPane(),
      paneHeights.showSplitter
        ? h('div', {
            className: 'fm-wm-pv-split',
            role: 'separator',
            'aria-orientation': 'horizontal',
            title: '拖动调整上下分区比例（双击恢复 6:4）',
            'data-fm-wm-preview-split': '1',
            onPointerDown: startVerticalSplit,
            onDoubleClick: resetVerticalSplit,
          })
        : null,
      renderLowerPane(),
      renderPopover(),
    )
  }

  return { WorkspacePreview }
}

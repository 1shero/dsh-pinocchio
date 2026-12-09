/**
 * M9.3 workspace supervisor: the built-in content of the
 * `pinocchio.workspace-manager` slot (Grid / List / Card view).
 *
 * The shell (`workspace-manager.js`) owns open/close, widths, selection state
 * and persistence. This view owns the three centre modes, the batch metrics
 * source, the live assistant text, marquee/drag interaction and the empty /
 * loading / error states. It renders no second file model: file names come from
 * the Host `workspaceCards` provider and icons reuse `files/icons.js`.
 *
 * Interaction rules mirror the file panel (`files/entry-item.js`,
 * `files/marquee.js`, `files/drag.js`):
 *   - plain click selects one, Ctrl/Cmd toggles, Shift extends from the anchor;
 *   - blank pointer-down starts a marquee (all three modes);
 *   - dragging carries the whole selection, or just the pressed item when it
 *     was not selected; every mode shows a count badge;
 *   - Esc (handled by the shell) clears the selection before closing the panel;
 *   - clicking blank space clears the selection.
 *
 * M9.3 UI revisions:
 *   - the green dot is transient only (`workspace-manager-unread.js`), never
 *     derived from `status.unread`/`replySeq` and never persisted;
 *   - cards show session / user instruction / AI reply (three lines each)
 *     above the two files, with the 14px workspace name at the bottom; a busy
 *     AI area adds reasoning/tool process rows above the answer;
 *   - the live stream follows `activeSessionId` (running Session) and folds
 *     real `assistant-stream` frames;
 *   - List rows can expand into lazily loaded session rows; column widths,
 *     order and visibility are draggable/persisted manager-local state.
 */
import { folderGlyphAttrs, folderGlyphClass, folderGlyphSvg, workspacePathKey } from '../files/workspace-folders.js'
import {
  EMPTY_METRIC,
  formatCountLabel,
  formatFullTime,
  formatRelativeTime,
  statusLabel,
} from './workspace-manager-format.js'
import { beginColumnResize } from '../ui/column-resize.js'
import { useFlipList } from '../ui/flip-motion.js'
import { renderPinButton } from '../ui/pin-icon.js'
import {
  COLUMN_MAX_WIDTH,
  COLUMN_MIN_WIDTH,
  WORKSPACE_COLUMN_DEFS,
  WORKSPACE_SESSION_COLUMN_KEYS,
  columnDef,
  columnMinWidth,
  columnTemplate,
  isColumnVisible,
  loadColumnState,
  moveColumn,
  resizeColumn,
  saveColumnState,
  toggleColumn,
  visibleColumnKeys,
} from './workspace-manager-columns.js'
import {
  WORKSPACE_FILTERS,
  activeSessionId,
  cardModel,
  clipMarqueeBox,
  contentPoint,
  defaultSortDir,
  deleteSelectionPlan,
  filterRows,
  flattenListItems,
  isBusy,
  joinWorkspaces,
  liveTargets,
  managerLayout,
  metricCellText,
  orderedSelectionKeys,
  pruneSessionExpansion,
  pruneSelectionKeys,
  pruneWorkspaceExpansion,
  selectionAfterClick,
  selectionDragPayload,
  selectionDragText,
  selectionFromBox,
  sortRows,
  splitSelectionKeys,
  statusPoint,
  workspaceName,
} from './workspace-manager-model.js'
import { createWorkspaceDatasetSource } from './workspace-manager-data.js'
import { createWorkspaceLiveLines } from './workspace-manager-realtime.js'
import { emptyUnreadState, hasTransientUnread, nextUnreadState } from './workspace-manager-unread.js'
import {
  AI_PREVIEW_MAX_LIVE_STREAMS,
  AI_SUMMARY_MAX_TOKENS,
  DEFAULT_CARD_SUMMARY_PROMPT,
  DEFAULT_SETTINGS,
  clampAiSummaryMaxTokens,
  clampPreviewMaxLiveStreams,
} from '../core/settings-schema.js'
import {
  cardAnswerKey,
  isSummaryDisabledForWorkspace,
  loadDisabledSummaryWorkspaces,
  reconcileManualOverrides,
  resolveCardSummaryView,
  saveDisabledSummaryWorkspaces,
  toggleSummaryDisabledForWorkspace,
} from './workspace-manager-summary.js'

export const WM_MODE_LABELS = Object.freeze({ grid: '网格', list: '列表', card: '卡片' })
export const WM_LIST_ROW_HEIGHT = 30
export const WM_LIST_SESSION_ROW_HEIGHT = 26
export const WM_GRID_ITEM_WIDTH = 96
export const WM_GRID_ROW_HEIGHT = 104
export const WM_GRID_GAP = 4
export const WM_CARD_WIDTH = 120
export const WM_CARD_HEIGHT = 176
export const WM_CARD_GAP = 12
export const WM_CONTENT_PADDING = 12
/** Header "expand all" only opens rendered rows, so it never fires 50+ RPCs. */
export const WM_EXPAND_ALL_LIMIT = 12

const FILTER_LABELS = Object.freeze({ all: '全部', running: '运行中', pending: '需处理' })

function folderNode(h, row, compact) {
  const pathKey = workspacePathKey(row && row.path)
  const options = { workspace: true, pathKey, compact: Boolean(compact) }
  const marker = folderGlyphClass(options)
  return h(
    'span',
    Object.assign(
      {
        className: 'fm-wm-folder-glyph' + (marker ? ' ' + marker : ''),
      },
      folderGlyphAttrs(options),
    ),
    folderGlyphSvg(h, options),
  )
}

function defaultStorage() {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch (error) {
    return null
  }
}

function sameUnread(left, right) {
  if (!left || !right) return false
  const a = Array.isArray(left.unread) ? left.unread : []
  const b = Array.isArray(right.unread) ? right.unread : []
  if (a.length !== b.length) return false
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return false
  }
  return true
}

export function createWorkspaceSupervisorView(deps) {
  const h = deps.h
  const React = deps.React
  const rpc = typeof deps.rpc === 'function' ? deps.rpc : null
  const storage = deps.storage === undefined ? defaultStorage() : deps.storage
  const icons = deps.icons || null
  const glyphFor = typeof deps.glyphFor === 'function' ? deps.glyphFor : () => '📄'
  // Cards render their AI answer through the shared Markdown/highlight
  // port. The provider is declared once for the whole plugin, so this view never
  // creates a parser of its own; a missing port keeps the historical plain text.
  const markdownProvider =
    deps.markdownProvider && typeof deps.markdownProvider.renderMarkdown === 'function' ? deps.markdownProvider : null
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now()
  const onDragPayload = typeof deps.onDragPayload === 'function' ? deps.onDragPayload : null
  const onDataRequest = typeof deps.onDataRequest === 'function' ? deps.onDataRequest : null
  const onSaveAiSettings = typeof deps.onSaveAiSettings === 'function' ? deps.onSaveAiSettings : null
  const onCleanupDisposableSessions =
    typeof deps.onCleanupDisposableSessions === 'function' ? deps.onCleanupDisposableSessions : null
  const onScanOrphanSessions = typeof deps.onScanOrphanSessions === 'function' ? deps.onScanOrphanSessions : null
  const onTrashOrphanSessions = typeof deps.onTrashOrphanSessions === 'function' ? deps.onTrashOrphanSessions : null
  const onOpenUsageLedger = typeof deps.onOpenUsageLedger === 'function' ? deps.onOpenUsageLedger : null
  const contextMenu = deps.contextMenu || null
  const useLayoutEffect = typeof React.useLayoutEffect === 'function' ? React.useLayoutEffect : React.useEffect
  let escapeHook = null
  let blockingModalHook = null

  function SupervisorView(props) {
    const snapshot = props.snapshot && typeof props.snapshot === 'object' ? props.snapshot : {}
    const registry = Array.isArray(snapshot.workspaces) ? snapshot.workspaces : []
    const info = snapshot.info && typeof snapshot.info === 'object' ? snapshot.info : {}
    const metricsAvailable = info.workspaceMetrics === true
    const fixture = snapshot.wmFixture && typeof snapshot.wmFixture === 'object' ? snapshot.wmFixture : null
    const mode = props.viewMode === 'grid' || props.viewMode === 'list' ? props.viewMode : 'card'
    const includeArchived = props.includeArchived === true
    const cardScale =
      mode === 'card'
        ? Math.min(2, Math.max(1, Number.isFinite(Number(props.cardScale)) ? Number(props.cardScale) : 1))
        : 1
    const userMaxLines = Math.min(6, Math.max(3, Math.round(3 * cardScale)))
    const [sizeBarOpen, setSizeBarOpen] = React.useState(false)
    const [summarySettingsOpen, setSummarySettingsOpen] = React.useState(false)
    const [orphanPatrol, setOrphanPatrol] = React.useState(null)
    const orphanScanTokenRef = React.useRef(0)
    const orphanPatrolOpen = Boolean(orphanPatrol && orphanPatrol.open)
    const orphanPatrolSubmitting = Boolean(orphanPatrol && orphanPatrol.submitting)
    const orphanPatrolStateRef = React.useRef({ open: false, submitting: false })
    orphanPatrolStateRef.current = { open: orphanPatrolOpen, submitting: orphanPatrolSubmitting }
    React.useEffect(() => {
      if (!orphanPatrolOpen || typeof window === 'undefined') return undefined
      const onKeyDown = (event) => {
        if (!event || event.key !== 'Escape') return
        event.preventDefault()
        event.stopPropagation()
        if (orphanPatrolSubmitting) return
        orphanScanTokenRef.current += 1
        setOrphanPatrol(null)
      }
      window.addEventListener('keydown', onKeyDown, true)
      return () => window.removeEventListener('keydown', onKeyDown, true)
    }, [orphanPatrolOpen, orphanPatrolSubmitting])
    const aiSettings = Object.assign(
      {},
      DEFAULT_SETTINGS.ai,
      snapshot.settings && snapshot.settings.ai && typeof snapshot.settings.ai === 'object' ? snapshot.settings.ai : {},
    )
    const summaryEnabled = aiSettings.summaryEnabled !== false
    const cardSummaryAvailable = info.cardSummary === true
    const catalogModels = Array.isArray(snapshot.models) ? snapshot.models : []
    const [summaryDraft, setSummaryDraft] = React.useState(() => Object.assign({}, DEFAULT_SETTINGS.ai))
    const [disabledSummaryIds, setDisabledSummaryIds] = React.useState(() => loadDisabledSummaryWorkspaces(storage))
    const [manualOverrides, setManualOverrides] = React.useState(() => ({}))
    const [localPendingSummaries, setLocalPendingSummaries] = React.useState(() => ({}))
    const [filterMenuOpen, setFilterMenuOpen] = React.useState(false)
    const [sortMenuOpen, setSortMenuOpen] = React.useState(false)
    // Workspace id currently hovered by a dragged session payload (List / Card / Grid).
    const [sessionDropWorkspaceId, setSessionDropWorkspaceId] = React.useState(null)
    // Which AI-summary settings dropdown is open: null | 'model' | 'effort'.
    const [summaryMenuOpen, setSummaryMenuOpen] = React.useState(null)
    React.useEffect(() => {
      if (mode !== 'card') {
        setSizeBarOpen(false)
      }
    }, [mode])
    const summarySettingsSig = [
      aiSettings.summaryEnabled ? '1' : '0',
      aiSettings.panelPhaseChaptersEnabled !== false ? '1' : '0',
      aiSettings.summaryModel || '',
      aiSettings.summaryEffort || '',
      aiSettings.phaseModel || '',
      String(aiSettings.summaryMaxTokens || AI_SUMMARY_MAX_TOKENS.default),
      aiSettings.summaryPrompt || '',
      String(aiSettings.previewMaxLiveStreams || AI_PREVIEW_MAX_LIVE_STREAMS.default),
      aiSettings.showInternalWorkspaces ? '1' : '0',
    ].join('\u0000')
    React.useEffect(() => {
      if (!summarySettingsOpen) {
        setSummaryMenuOpen(null)
        return
      }
      setSummaryDraft(Object.assign({}, DEFAULT_SETTINGS.ai, aiSettings))
    }, [summarySettingsOpen, summarySettingsSig])
    const renderNow = now()

    /* ------------------------------------------------------------- */
    /* batch data source                                             */
    /* ------------------------------------------------------------- */

    const panelActive = snapshot.active !== false && snapshot.managerOpen !== false
    const sourceRef = React.useRef(null)
    if (sourceRef.current === null) {
      sourceRef.current = createWorkspaceDatasetSource({
        rpc,
        now,
        onRequest: onDataRequest,
        available: metricsAvailable,
        active: panelActive,
        includeArchived,
        wantsCards: mode === 'card',
        fixture,
      })
    }
    const source = sourceRef.current
    const [dataset, setDataset] = React.useState(() => source.snapshot())

    React.useEffect(() => source.subscribe(setDataset), [source])
    React.useEffect(() => source.setFixture(fixture), [source, fixture])
    React.useEffect(() => {
      source.configure({
        available: metricsAvailable,
        active: panelActive,
        includeArchived,
        wantsCards: mode === 'card',
      })
    }, [source, metricsAvailable, panelActive, includeArchived, mode])
    React.useEffect(() => {
      source.start()
      return () => source.dispose()
    }, [source])

    const revisionRef = React.useRef(dataset.revision)
    revisionRef.current = dataset.revision

    const onSessionSelectHint = typeof props.onSessionSelectHint === 'function' ? props.onSessionSelectHint : null
    React.useEffect(() => {
      if (!onSessionSelectHint || !dataset || !dataset.sessions || typeof dataset.sessions !== 'object') return
      for (const [wsId, entry] of Object.entries(dataset.sessions)) {
        const list = entry && Array.isArray(entry.sessions) ? entry.sessions : []
        for (const session of list) {
          if (session && session.id !== undefined && session.id !== null) {
            onSessionSelectHint(wsId, String(session.id), {
              silent: true,
              title: session.title || session.sessionTitle || '',
            })
          }
        }
      }
    }, [dataset.sessions, onSessionSelectHint])

    /* ------------------------------------------------------------- */
    /* rows                                                          */
    /* ------------------------------------------------------------- */

    // Every workspace (before search/filter) feeds the transient unread
    // observer: a busy-end must be detected even while a filter hides the card.
    const allRows = React.useMemo(
      () => joinWorkspaces(registry, dataset.metrics, dataset.cards),
      [registry, dataset.metrics, dataset.cards],
    )
    const rows = React.useMemo(
      () => sortRows(filterRows(allRows, props.filter, props.query), props.sort, props.sortDir),
      [allRows, props.filter, props.query, props.sort, props.sortDir],
    )
    const observationSignature = React.useMemo(
      () => allRows.map((row) => row.id + ':' + (isBusy(row) ? '1' : '0')).join('|'),
      [allRows],
    )

    const selectedIds = Array.isArray(props.selectedIds) ? props.selectedIds.map(String) : []
    const selectedKey = selectedIds.join('|')
    const selectedSet = React.useMemo(() => new Set(selectedIds), [selectedKey])
    const anchorId = props.anchorId === undefined || props.anchorId === null ? null : String(props.anchorId)

    /* ------------------------------------------------------------- */
    /* transient unread dots (mounted only, never persisted)         */
    /* ------------------------------------------------------------- */

    const unreadRef = React.useRef(emptyUnreadState())
    const [unread, setUnread] = React.useState(emptyUnreadState)
    React.useEffect(() => {
      const observations = allRows.map((row) => ({ id: row.id, busy: isBusy(row) }))
      const next = nextUnreadState(unreadRef.current, observations, selectedSet)
      if (!sameUnread(next, unreadRef.current)) {
        unreadRef.current = next
        setUnread(next)
      } else {
        unreadRef.current = next
      }
    }, [observationSignature, selectedKey])
    React.useEffect(
      () => () => {
        // Closing/switching away from the supervisor drops every dot; reopening
        // establishes a fresh busy baseline from the first metrics snapshot.
        unreadRef.current = emptyUnreadState()
      },
      [],
    )
    const isUnread = (row) => hasTransientUnread(unread, row.id)

    /* ------------------------------------------------------------- */
    /* viewport + virtualization                                     */
    /* ------------------------------------------------------------- */

    const contentRef = React.useRef(null)
    const [viewport, setViewport] = React.useState({ width: 0, height: 0, scrollTop: 0 })
    const measure = React.useCallback(() => {
      const node = contentRef.current
      if (!node) return
      const width = node.clientWidth || 0
      const height = node.clientHeight || 0
      const scrollTop = node.scrollTop || 0
      setViewport((prev) =>
        prev.width === width && prev.height === height && prev.scrollTop === scrollTop
          ? prev
          : { width, height, scrollTop },
      )
    }, [])

    useLayoutEffect(() => {
      measure()
      const node = contentRef.current
      if (!node || typeof ResizeObserver !== 'function') return undefined
      const observer = new ResizeObserver(() => measure())
      observer.observe(node)
      return () => observer.disconnect()
    }, [measure, mode])

    // Returning to another mode/filter/search must not keep a stale scroll offset.
    // Sort changes preserve scroll so workspaces can FLIP smoothly in place.
    React.useEffect(() => {
      const node = contentRef.current
      if (node) {
        node.scrollTop = 0
        node.scrollLeft = 0
      }
      setViewport((prev) => (prev.scrollTop === 0 ? prev : Object.assign({}, prev, { scrollTop: 0 })))
    }, [mode, props.query, props.filter, includeArchived])

    const scrollFrameRef = React.useRef(0)
    function onContentScroll(event) {
      const node = event.currentTarget
      if (scrollFrameRef.current) return
      const flush = () => {
        scrollFrameRef.current = 0
        const scrollTop = node.scrollTop || 0
        setViewport((prev) => (prev.scrollTop === scrollTop ? prev : Object.assign({}, prev, { scrollTop })))
      }
      if (typeof requestAnimationFrame === 'function') scrollFrameRef.current = requestAnimationFrame(flush)
      else flush()
    }

    const usableWidth = Math.max(120, (viewport.width > 0 ? viewport.width : 860) - WM_CONTENT_PADDING * 2)
    const usableHeight = viewport.height > 0 ? viewport.height : 420

    /* ------------------------------------------------------------- */
    /* List tree + column configuration                               */
    /* ------------------------------------------------------------- */

    const [expandedIds, setExpandedIds] = React.useState(() => new Set())
    const [expandedSessionIds, setExpandedSessionIds] = React.useState(() => new Set())
    const expandedSignature = React.useMemo(() => Array.from(expandedIds).sort().join('|'), [expandedIds])
    const [columnState, setColumnState] = React.useState(() => loadColumnState(storage))
    const columnStateRef = React.useRef(columnState)
    columnStateRef.current = columnState
    React.useEffect(() => {
      saveColumnState(storage, columnState)
    }, [storage, columnState])

    React.useEffect(() => {
      if (mode !== 'list' || expandedIds.size === 0) return
      for (const id of expandedIds) source.loadSessions(id).catch(() => {})
    }, [source, mode, expandedSignature, includeArchived, dataset.updatedAt])

    // Actions (workspace delete / session archive) bump `refreshToken` after
    // their RPCs settle. Re-read the metrics and force the already-expanded
    // session rows instead of waiting up to 2s for the next poll.
    const refreshToken = Number(props.refreshToken) || 0
    const handledRefreshRef = React.useRef(refreshToken)
    React.useEffect(() => {
      if (refreshToken === handledRefreshRef.current) return
      handledRefreshRef.current = refreshToken
      source.refresh().catch(() => {})
      if (mode === 'list') {
        for (const id of expandedIds) source.loadSessions(id, { force: true }).catch(() => {})
      }
    }, [refreshToken, source, mode, expandedSignature, includeArchived])

    // An expanded workspace/Session that vanished (deleted, filtered out or
    // removed by the archive scope) must not keep holding tree rows. Prune
    // lazily so reopening it starts collapsed.
    React.useEffect(() => {
      setExpandedIds((prev) => pruneWorkspaceExpansion(prev, rows))
    }, [rows])
    React.useEffect(() => {
      setExpandedSessionIds((prev) => pruneSessionExpansion(prev, dataset.sessions))
    }, [dataset.sessions])

    const visibleKeys = React.useMemo(
      // Width never removes data columns; narrow panels scroll horizontally.
      () => visibleColumnKeys(columnState),
      [columnState],
    )
    const gridTemplate = React.useMemo(() => columnTemplate(columnState, visibleKeys), [columnState, visibleKeys])
    const listMinWidth = React.useMemo(() => columnMinWidth(columnState, visibleKeys), [columnState, visibleKeys])

    const onUnpinSession = typeof props.onUnpinSession === 'function' ? props.onUnpinSession : null
    const activePinnedIds = fixture
      ? Array.isArray(fixture.pinnedSessionIds)
        ? fixture.pinnedSessionIds
        : null
      : Array.isArray(snapshot && snapshot.pinnedIds)
        ? snapshot.pinnedIds
        : null

    const listItems = React.useMemo(() => {
      if (mode !== 'list') return []
      return flattenListItems(rows, expandedIds, dataset.sessions, {
        workspaceHeight: WM_LIST_ROW_HEIGHT,
        sessionHeight: WM_LIST_SESSION_ROW_HEIGHT,
        expandedSessionIds,
        pinnedIds: activePinnedIds,
      })
    }, [mode, rows, expandedIds, expandedSessionIds, dataset.sessions, activePinnedIds])

    const wmOrderSignature = React.useMemo(() => {
      if (mode === 'list') {
        return listItems
          .filter((item) => item.kind === 'workspace' || (item.kind === 'session' && !item.subagent))
          .map((item) => item.key)
          .join('|')
      }
      return rows.map((row) => 'ws:' + String(row.id)).join('|')
    }, [mode, rows, listItems])
    const wmFlipContextKey =
      mode +
      '|' +
      String(props.filter || '') +
      '|' +
      String(props.query || '') +
      '|' +
      (includeArchived ? '1' : '0') +
      '|' +
      (mode === 'card' ? String(cardScale) : '') +
      '|' +
      Math.round(usableWidth / 24)
    useFlipList({
      React,
      containerRef: contentRef,
      orderSignature: wmOrderSignature,
      contextKey: wmFlipContextKey,
      axis: mode === 'list' ? 'y' : 'both',
      disabled: rows.length === 0,
    })

    // Geometry lives in `managerLayout` (pure, directly tested). The view only
    // measures the panel and hands its WM_* pixel constants in.
    const layout = React.useMemo(
      () =>
        managerLayout({
          mode,
          rows,
          listItems,
          viewport,
          usableWidth,
          usableHeight,
          cardScale,
          listRowHeight: WM_LIST_ROW_HEIGHT,
          cardWidth: WM_CARD_WIDTH,
          cardHeight: WM_CARD_HEIGHT,
          cardGap: WM_CARD_GAP,
          gridItemWidth: WM_GRID_ITEM_WIDTH,
          gridRowHeight: WM_GRID_ROW_HEIGHT,
          gridGap: WM_GRID_GAP,
        }),
      [mode, rows, listItems, usableWidth, usableHeight, viewport, cardScale],
    )

    // The card batch only covers the rendered cards, never the whole list.
    const renderIds =
      mode === 'list'
        ? listItems.filter((item) => item.kind === 'workspace').map((item) => item.id)
        : layout.items.map((row) => row.id)
    const renderIdsSignature = renderIds.join('|')
    React.useEffect(() => {
      if (mode !== 'card') return
      source.setCardsScope(renderIdsSignature ? renderIdsSignature.split('|') : [])
    }, [source, mode, renderIdsSignature])

    /* ------------------------------------------------------------- */
    /* live assistant text (visible busy cards only)                 */
    /* ------------------------------------------------------------- */

    const [liveMap, setLiveMap] = React.useState({})
    // Last real process rows per workspace. A new empty turn/step must not
    // blank the card: keep the previous rows until the model produces new
    // reasoning/tool content.
    const processCacheRef = React.useRef(new Map())
    const liveRef = React.useRef(null)
    if (liveRef.current === null) {
      liveRef.current = createWorkspaceLiveLines({
        rpc,
        // Optional test/embedding seam: the production factory defaults to the
        // real `session/follow` transport.
        openFollow: deps.openFollow,
        // Same clock as the rest of the view: the live entry timestamp is what
        // `cardLiveContent` arbitrates against the Host row.
        now,
        onLine: (workspaceId, update) => {
          const process = (update && Array.isArray(update.process) ? update.process : [])
            .filter((row) => row && (row.kind === 'reasoning' || row.kind === 'tool'))
            .map((row) => ({
              kind: row.kind,
              label: String(row.label || ''),
              detail: String(row.detail || ''),
              state: String(row.state || 'running'),
            }))
          const nextState = String((update && update.state) || 'idle')
          const nextSessionId = update && update.sessionId ? String(update.sessionId) : null
          const processSignature = process
            .map((row) => row.kind + '\u0000' + row.label + '\u0000' + row.detail + '\u0000' + row.state)
            .join('\u0001')
          if (nextState === 'done' || nextState === 'idle' || nextState === 'fallback') {
            processCacheRef.current.delete(workspaceId)
          } else if (process.length > 0) {
            processCacheRef.current.set(workspaceId, { sessionId: nextSessionId, process })
          } else {
            const prevCached = processCacheRef.current.get(workspaceId)
            if (
              prevCached &&
              ((prevCached.sessionId && nextSessionId && prevCached.sessionId !== nextSessionId) ||
                nextState === 'waiting')
            ) {
              processCacheRef.current.delete(workspaceId)
            }
          }
          // `cardLiveContent` arbitrates a settled local turn against the Host
          // row by emission time, so the stored entry keeps the clock. A live
          // source without one reads as 0 and the model keeps local content.
          const updatedAt = Number(update && update.updatedAt)
          const value = {
            state: String((update && update.state) || 'idle'),
            text: update && update.text ? String(update.text) : '',
            process,
            processSignature,
            sessionId: update && update.sessionId ? String(update.sessionId) : null,
            revision: revisionRef.current,
            simulated: Boolean(update && update.simulated),
            updatedAt: Number.isFinite(updatedAt) ? updatedAt : 0,
          }
          setLiveMap((prev) => {
            const current = prev[workspaceId]
            if (value.state === 'idle') {
              if (!current) return prev
              const next = Object.assign({}, prev)
              delete next[workspaceId]
              return next
            }
            if (
              current &&
              current.state === value.state &&
              current.text === value.text &&
              current.processSignature === value.processSignature &&
              current.sessionId === value.sessionId &&
              current.revision === value.revision &&
              current.updatedAt === value.updatedAt
            )
              return prev
            const next = Object.assign({}, prev, { [workspaceId]: value })
            return next
          })
        },
      })
    }

    const busyTargets = React.useMemo(() => {
      if (mode !== 'card') return []
      return liveTargets(layout.items)
    }, [mode, layout.items])
    const busySignature = busyTargets.map((target) => target.workspaceId + ':' + target.sessionId).join('|')
    React.useEffect(() => {
      // Playwright fixtures use the same direct WebSocket envelope through the
      // in-process mux mock. Only legacy fixtures without testMux use direct
      // parser injection mode.
      liveRef.current.sync(busyTargets, { simulated: Boolean(fixture && fixture.testMux !== true) })
    }, [busySignature, fixture])
    React.useEffect(() => () => liveRef.current.dispose(), [])

    /* ------------------------------------------------------------- */
    /* card AI summary: manual overrides, visible auto-requests,     */
    /* card context menu & settings persistence                      */
    /* ------------------------------------------------------------- */

    const prevSelectedIdsRef = React.useRef(selectedIds)
    const autoRequestedRef = React.useRef(new Map())

    React.useEffect(() => {
      autoRequestedRef.current.clear()
      setLocalPendingSummaries({})
    }, [summarySettingsSig])

    React.useEffect(() => {
      if (!filterMenuOpen || typeof document === 'undefined') return undefined
      const close = (event) => {
        const target = event && event.target
        if (
          target &&
          typeof target.closest === 'function' &&
          (target.closest('[data-fm-wm-filter-wrap]') || target.closest('[data-fm-wm-filter-menu]'))
        ) {
          return
        }
        setFilterMenuOpen(false)
      }
      const onKey = (event) => {
        if (event && event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          setFilterMenuOpen(false)
        }
      }
      document.addEventListener('pointerdown', close, true)
      document.addEventListener('keydown', onKey, true)
      return () => {
        document.removeEventListener('pointerdown', close, true)
        document.removeEventListener('keydown', onKey, true)
      }
    }, [filterMenuOpen])

    React.useEffect(() => {
      if (!sortMenuOpen || typeof document === 'undefined') return undefined
      const close = (event) => {
        const target = event && event.target
        if (
          target &&
          typeof target.closest === 'function' &&
          (target.closest('[data-fm-wm-sort-wrap]') || target.closest('[data-fm-wm-sort-menu]'))
        ) {
          return
        }
        setSortMenuOpen(false)
      }
      const onKey = (event) => {
        if (event && event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          setSortMenuOpen(false)
        }
      }
      document.addEventListener('pointerdown', close, true)
      document.addEventListener('keydown', onKey, true)
      return () => {
        document.removeEventListener('pointerdown', close, true)
        document.removeEventListener('keydown', onKey, true)
      }
    }, [sortMenuOpen])

    React.useEffect(() => {
      if (!summaryMenuOpen || typeof document === 'undefined') return undefined
      const close = (event) => {
        const target = event && event.target
        if (
          target &&
          typeof target.closest === 'function' &&
          (target.closest('[data-fm-wm-summary-model-wrap]') ||
            target.closest('[data-fm-wm-summary-effort-wrap]') ||
            target.closest('[data-fm-wm-summary-phase-model-wrap]'))
        ) {
          return
        }
        setSummaryMenuOpen(null)
      }
      const onKey = (event) => {
        if (event && event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          setSummaryMenuOpen(null)
        }
      }
      document.addEventListener('pointerdown', close, true)
      document.addEventListener('keydown', onKey, true)
      return () => {
        document.removeEventListener('pointerdown', close, true)
        document.removeEventListener('keydown', onKey, true)
      }
    }, [summaryMenuOpen])

    function triggerCardSummary(workspaceId, requestMode, answerKey) {
      if (!rpc || fixture) return
      const id = String(workspaceId || '')
      if (!id) return
      setLocalPendingSummaries((prev) => (prev[id] === answerKey ? prev : Object.assign({}, prev, { [id]: answerKey })))
      rpc('cardSummaryRequest', { workspaceId: id, mode: requestMode === 'manual' ? 'manual' : 'auto' })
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
              if (!Object.prototype.hasOwnProperty.call(prev, id)) return prev
              const next = Object.assign({}, prev)
              delete next[id]
              return next
            })
          }
          if (status === 'queued' || status === 'ready' || status === 'failed') {
            source.refresh().catch(() => {})
          }
        })
        .catch(() => {
          setLocalPendingSummaries((prev) => {
            if (!Object.prototype.hasOwnProperty.call(prev, id)) return prev
            const next = Object.assign({}, prev)
            delete next[id]
            return next
          })
        })
    }

    const visibleCardSummaryMeta = React.useMemo(() => {
      if (mode !== 'card') return { answerKeys: {}, autoRequests: [], settledIds: [] }
      const answerKeys = {}
      const autoRequests = []
      const settledIds = []
      const canRequest = Boolean(rpc && !fixture && cardSummaryAvailable)
      for (const row of layout.items) {
        if (!row || !row.id) continue
        const busy = isBusy(row)
        const card = row.card && typeof row.card === 'object' ? row.card : null
        const metric = row.metric && typeof row.metric === 'object' ? row.metric : null
        const completedText =
          (metric && (metric.latestAssistantText || metric.latestAssistantLine)) ||
          (card && (card.latestAssistantText || card.latestAssistantLine)) ||
          ''
        const text = String(completedText || '').replace(/\r\n?/g, '\n')
        const aKey = cardAnswerKey(row, text)
        answerKeys[row.id] = aKey
        const summary = card && card.summary && typeof card.summary === 'object' ? card.summary : null
        if (summary && summary.status && summary.status !== 'idle' && summary.status !== 'pending') {
          settledIds.push(row.id)
        }
        const resolved = resolveCardSummaryView({
          assistantKind: !busy && text ? 'assistant' : busy ? 'streaming' : 'empty',
          assistantText: text,
          assistantChars: (card && card.latestAssistantChars) || (metric && metric.latestAssistantChars) || null,
          busy,
          summaryEnabled,
          workspaceDisabled: isSummaryDisabledForWorkspace(disabledSummaryIds, row.id),
          summary,
          isSelected: selectedSet.has(row.id),
          selectedCount: selectedIds.length,
          localPending: localPendingSummaries[row.id] === aKey,
          canRequest,
        })
        if (resolved.needsAutoRequest) {
          autoRequests.push({ workspaceId: row.id, answerKey: aKey })
        }
      }
      return { answerKeys, autoRequests, settledIds }
    }, [
      mode,
      layout.items,
      summaryEnabled,
      disabledSummaryIds,
      selectedKey,
      localPendingSummaries,
      cardSummaryAvailable,
      fixture,
    ])

    React.useEffect(() => {
      const prevSelected = prevSelectedIdsRef.current
      prevSelectedIdsRef.current = selectedIds
      setManualOverrides((prev) =>
        reconcileManualOverrides(prev, prevSelected, selectedIds, visibleCardSummaryMeta.answerKeys),
      )
    }, [selectedKey, visibleCardSummaryMeta.answerKeys])

    React.useEffect(() => {
      if (visibleCardSummaryMeta.settledIds.length === 0) return
      setLocalPendingSummaries((prev) => {
        let changed = false
        let next = prev
        for (const id of visibleCardSummaryMeta.settledIds) {
          if (Object.prototype.hasOwnProperty.call(next, id)) {
            if (!changed) {
              next = Object.assign({}, prev)
              changed = true
            }
            delete next[id]
          }
        }
        return next
      })
    }, [visibleCardSummaryMeta.settledIds])

    React.useEffect(() => {
      if (mode !== 'card' || visibleCardSummaryMeta.autoRequests.length === 0) return
      for (const req of visibleCardSummaryMeta.autoRequests) {
        if (autoRequestedRef.current.get(req.workspaceId) === req.answerKey) continue
        autoRequestedRef.current.set(req.workspaceId, req.answerKey)
        triggerCardSummary(req.workspaceId, 'auto', req.answerKey)
      }
    }, [mode, visibleCardSummaryMeta.autoRequests])

    function openWorkspaceContextMenu(event, row) {
      if (!row || !row.id) return
      event.preventDefault()
      event.stopPropagation()
      let activeIds = selectedIds.slice()
      if (!selectedSet.has(row.id)) {
        activeIds = [row.id]
        changeSelection(activeIds, row.id)
      }
      const wantedWsIds = new Set(splitSelectionKeys(activeIds).workspaceIds)
      const activeWorkspaces = rows.filter((item) => wantedWsIds.has(String(item.id)))
      const targets = activeWorkspaces.length > 0 ? activeWorkspaces : [row]
      if (!contextMenu || typeof contextMenu.openAt !== 'function') return
      contextMenu.openAt(event, {
        target: {
          kind: 'workspace',
          workspace: row,
          summaryDisabled: isSummaryDisabledForWorkspace(disabledSummaryIds, row.id),
          onToggleSummary: () => toggleWorkspaceSummary(row.id),
          onOpen: props.onOpen,
          onAddToSupervisor: props.onAddToSupervisor,
          onDeleteSelected: props.onDeleteSelected,
        },
        surface: { kind: 'wm-center', viewMode: mode },
        selection: {
          mode: targets.length > 1 ? 'multi' : 'single',
          count: targets.length,
          items: targets,
        },
        capabilities: {
          cardSummary: Boolean(cardSummaryAvailable || fixture),
          supervisor: typeof props.onAddToSupervisor === 'function',
        },
      })
    }

    function openSessionContextMenu(event, item) {
      if (!item || !item.session) return
      event.preventDefault()
      event.stopPropagation()
      if (!contextMenu || typeof contextMenu.openAt !== 'function') return
      // Read-only subagent sessions do not open any context menu (unless read-only text is selected).
      if (item.subagent === true) {
        contextMenu.openAt(event, {
          target: { kind: 'subagent', session: item.session },
          surface: { kind: 'wm-center', viewMode: mode },
        })
        return
      }
      const key = item.selectionKey
      let activeIds = selectedIds.slice()
      if (key && !selectedSet.has(key)) {
        activeIds = [key]
        changeSelection(activeIds, key)
      }
      const wantedSessionIds = new Set(splitSelectionKeys(activeIds).sessionIds)
      const activeSessions = []
      for (const listItem of listItems) {
        if (!listItem || listItem.kind !== 'session' || listItem.subagent === true || !listItem.session) continue
        const sid = String(listItem.session.id || '')
        if (!sid || !wantedSessionIds.has(sid)) continue
        const parentWs = rows.find((r) => String(r.id) === String(listItem.workspaceId)) || null
        activeSessions.push(
          Object.assign({}, listItem.session, {
            sessionId: sid,
            workspaceId: listItem.workspaceId,
            cwd: (parentWs && parentWs.path) || '',
          }),
        )
      }
      const wsRow = rows.find((r) => String(r.id) === String(item.workspaceId)) || null
      const primarySession = Object.assign({}, item.session, {
        sessionId: String(item.session.id || ''),
        workspaceId: item.workspaceId,
        cwd: (wsRow && wsRow.path) || '',
      })
      const targets = activeSessions.length > 0 ? activeSessions : [primarySession]
      contextMenu.openAt(event, {
        target: {
          kind: 'session',
          session: primarySession,
          workspace: wsRow,
          onOpenSession: props.onOpenSession,
          onAddToSupervisor: props.onAddToSupervisor,
          onRefresh: () => {
            source.refresh().catch(() => {})
            if (typeof props.onRefreshWorkspaces === 'function') props.onRefreshWorkspaces()
          },
        },
        surface: { kind: 'wm-center', viewMode: mode },
        selection: {
          mode: targets.length > 1 ? 'multi' : 'single',
          count: targets.length,
          items: targets,
        },
        capabilities: {
          supervisor: typeof props.onAddToSupervisor === 'function',
        },
      })
    }

    function onContentContextMenu(event) {
      event.preventDefault()
      event.stopPropagation()
      if (!contextMenu || typeof contextMenu.openAt !== 'function') return
      contextMenu.openAt(event, {
        target: {
          kind: 'blank',
          onRefreshWorkspaces: () => {
            source.refresh().catch(() => {})
            if (typeof props.onRefreshWorkspaces === 'function') props.onRefreshWorkspaces()
          },
        },
        surface: { kind: 'wm-center', viewMode: mode },
      })
    }

    function toggleWorkspaceSummary(workspaceId) {
      setDisabledSummaryIds((prev) => {
        const next = toggleSummaryDisabledForWorkspace(prev, workspaceId)
        saveDisabledSummaryWorkspaces(storage, next)
        return next
      })
      setManualOverrides((prev) => {
        if (!Object.prototype.hasOwnProperty.call(prev, workspaceId)) return prev
        const next = Object.assign({}, prev)
        delete next[workspaceId]
        return next
      })
      autoRequestedRef.current.delete(workspaceId)
    }

    function commitAiSummarySettings(nextPatch) {
      if (!onSaveAiSettings) return
      const result = onSaveAiSettings(nextPatch)
      if (result && typeof result.then === 'function') {
        result.then(() => source.refresh().catch(() => {})).catch(() => {})
      } else {
        source.refresh().catch(() => {})
      }
    }

    /* ------------------------------------------------------------- */
    /* selection / marquee / drag                                    */
    /* ------------------------------------------------------------- */

    // Shift ranges use the actionable rows in visual order: workspaces plus
    // ordinary Session rows currently rendered in List. Subagent rows are never
    // part of this order.
    const orderedIds = orderedSelectionKeys(mode, rows, listItems)
    // Boolean instead of a short timeout: a long marquee/hold must still
    // suppress the synthetic click generated after pointerup.
    const suppressClickRef = React.useRef(false)
    const pointerDownOnItemRef = React.useRef(false)
    const marqueeRef = React.useRef(null)
    const resizeCleanupRef = React.useRef(null)
    const badgeRef = React.useRef(null)
    const badgeMoveRef = React.useRef(null)

    React.useEffect(
      () => () => {
        if (marqueeRef.current && typeof marqueeRef.current.cleanup === 'function') {
          marqueeRef.current.cleanup()
        }
        if (typeof resizeCleanupRef.current === 'function') {
          resizeCleanupRef.current()
        }
      },
      [],
    )

    function changeSelection(ids, anchor) {
      props.onSelectionChange(Array.isArray(ids) ? ids : [], anchor === undefined ? null : anchor)
    }

    // Stale keys (deleted/filtered workspaces, archived Sessions) must never
    // keep a selected count or a drag payload alive.
    React.useEffect(() => {
      const next = pruneSelectionKeys(selectedIds, rows, dataset.sessions)
      if (next !== selectedIds) {
        const anchor = anchorId && next.includes(anchorId) ? anchorId : next[0] || null
        changeSelection(next, anchor)
      }
    }, [selectedKey, rows, dataset.sessions, anchorId])

    function clickWasMarquee() {
      if (suppressClickRef.current !== true) return false
      suppressClickRef.current = false
      return true
    }

    function itemPointerDown(event, selectionKey) {
      if (event.button !== 0) return
      pointerDownOnItemRef.current = true
      if (event.ctrlKey || event.metaKey || event.shiftKey) return
      if (!selectionKey || selectedSet.has(selectionKey)) return
      changeSelection([selectionKey], selectionKey)
    }

    function itemClick(event, selectionKey) {
      event.stopPropagation()
      pointerDownOnItemRef.current = false
      if (clickWasMarquee()) return
      if (!selectionKey) return
      const plain = !event.ctrlKey && !event.metaKey && !event.shiftKey
      // Like the file grid: a plain click on an already-selected item keeps a
      // multi-selection (dragging it then carries the whole set).
      if (plain && selectedSet.has(selectionKey)) return
      const next = selectionAfterClick(
        { ids: selectedIds, anchor: anchorId },
        selectionKey,
        { ctrlKey: event.ctrlKey, metaKey: event.metaKey, shiftKey: event.shiftKey },
        orderedIds,
      )
      changeSelection(next.ids, next.anchor)
    }

    function itemDoubleClick(event, row) {
      event.stopPropagation()
      if (props.onOpen) props.onOpen(row)
    }

    /** Mixed Delete: workspaces + ordinary Sessions, never subagents. */
    function selectedDeletePlan() {
      const plan = deleteSelectionPlan(selectedIds, rows, dataset.sessions)
      // A restored selection can exist before its lazy workspaceSessions reply
      // arrives. Selection keys alone are still an explicit user action; keep
      // those Session ids in the plan (subagents never produce such a key).
      const known = new Set(plan.sessionIds)
      const split = splitSelectionKeys(selectedIds)
      const missing = split.sessionIds.filter((sessionId) => !known.has(sessionId))
      if (missing.length > 0) {
        for (const sessionId of missing) {
          plan.sessionIds.push(sessionId)
          plan.sessions.push({ sessionId, title: sessionId, workspaceId: null })
        }
      }
      return plan
    }

    function requestDeleteSelection() {
      const plan = selectedDeletePlan()
      if (plan.workspaceIds.length === 0 && plan.sessionIds.length === 0) return false
      if (props.onDeleteSelection) {
        return props.onDeleteSelection(Object.assign({ selectedKeys: selectedIds.slice() }, plan))
      }
      if (props.onDeleteSelected) return props.onDeleteSelected(plan.workspaceIds)
      return false
    }

    function ensureBadge() {
      if (typeof document === 'undefined') return null
      if (badgeRef.current && badgeRef.current.isConnected) return badgeRef.current
      const node = document.createElement('div')
      node.className = 'fm-wm-drag-badge'
      node.setAttribute('data-fm-wm-drag-badge', '1')
      document.body.appendChild(node)
      badgeRef.current = node
      return node
    }

    function moveBadge(event) {
      const node = badgeRef.current
      if (!node) return
      node.style.left = event.clientX + 14 + 'px'
      node.style.top = event.clientY + 14 + 'px'
    }

    function showBadge(payload) {
      const node = ensureBadge()
      if (!node) return
      if (payload.count > 1) {
        if (payload.kind === 'workspace') node.textContent = '共 ' + formatCountLabel(payload.count, '个工作区')
        else if (payload.kind === 'session') node.textContent = '共 ' + payload.count + ' 个会话'
        else node.textContent = '共 ' + payload.count + ' 项'
      } else {
        node.textContent = payload.title || ''
      }
      node.style.display = 'block'
      if (typeof document !== 'undefined' && !badgeMoveRef.current) {
        badgeMoveRef.current = moveBadge
        document.addEventListener('dragover', badgeMoveRef.current, true)
      }
    }

    function hideBadge() {
      if (typeof document !== 'undefined' && badgeMoveRef.current) {
        document.removeEventListener('dragover', badgeMoveRef.current, true)
        badgeMoveRef.current = null
      }
      if (badgeRef.current) badgeRef.current.style.display = 'none'
      setSessionDropWorkspaceId(null)
      if (typeof props.onSessionDragEnd === 'function') props.onSessionDragEnd()
    }

    function extractSessionsFromDrag(event) {
      const liveDragged = typeof props.getDraggedSessions === 'function' ? props.getDraggedSessions() : null
      if (Array.isArray(liveDragged) && liveDragged.length > 0) return liveDragged
      const transfer = event && event.dataTransfer
      if (!transfer || typeof transfer.getData !== 'function') return []
      for (const mime of ['application/x-dsh-wm-selection', 'application/x-dsh-session-reference']) {
        try {
          const raw = transfer.getData(mime)
          if (!raw) continue
          const parsed = JSON.parse(raw)
          if (!parsed || typeof parsed !== 'object') continue
          if (parsed.kind === 'mixed' && Array.isArray(parsed.sessions) && parsed.sessions.length > 0) {
            return parsed.sessions
              .filter((s) => s && (s.sessionId || s.id))
              .map((s) => ({
                sessionId: String(s.sessionId || s.id),
                title: String(s.title || s.sessionTitle || ''),
                workspaceId: s.workspaceId ? String(s.workspaceId) : null,
                sourceWorkspacePath: String(s.path || s.cwd || ''),
              }))
          }
          if (parsed.kind === 'session') {
            if (Array.isArray(parsed.items) && parsed.items.length > 0) {
              return parsed.items
                .filter((s) => s && (s.sessionId || s.id))
                .map((s) => ({
                  sessionId: String(s.sessionId || s.id),
                  title: String(s.title || s.sessionTitle || ''),
                  workspaceId: s.workspaceId ? String(s.workspaceId) : null,
                  sourceWorkspacePath: String(s.path || s.cwd || ''),
                }))
            }
            if (parsed.sessionId || parsed.id) {
              return [
                {
                  sessionId: String(parsed.sessionId || parsed.id),
                  title: String(parsed.title || parsed.sessionTitle || ''),
                  workspaceId: parsed.workspaceId ? String(parsed.workspaceId) : null,
                  sourceWorkspacePath: String(parsed.path || parsed.cwd || ''),
                },
              ]
            }
          }
        } catch {
          /* ignore malformed custom drag data */
        }
      }
      return []
    }

    function hasSessionDragPayload(event) {
      const liveDragged = typeof props.getDraggedSessions === 'function' ? props.getDraggedSessions() : null
      if (Array.isArray(liveDragged) && liveDragged.length > 0) return true
      const transfer = event && event.dataTransfer
      const types = transfer && transfer.types ? Array.from(transfer.types) : []
      return types.includes('application/x-dsh-session-reference')
    }

    function workspaceSessionDropHandlers(row) {
      if (!row || !row.id || typeof props.onMoveSessions !== 'function') return {}
      return {
        onDragOver: (event) => {
          if (!hasSessionDragPayload(event)) return
          event.preventDefault()
          event.stopPropagation()
          if (event.dataTransfer) {
            event.dataTransfer.dropEffect = event.ctrlKey ? 'copy' : 'move'
          }
          if (sessionDropWorkspaceId !== row.id) setSessionDropWorkspaceId(row.id)
        },
        onDragLeave: (event) => {
          const related = event && event.relatedTarget
          if (related && event.currentTarget && event.currentTarget.contains && event.currentTarget.contains(related)) {
            return
          }
          if (sessionDropWorkspaceId === row.id) setSessionDropWorkspaceId(null)
        },
        onDrop: (event) => {
          if (sessionDropWorkspaceId === row.id) setSessionDropWorkspaceId(null)
          const sessions = extractSessionsFromDrag(event)
          if (sessions.length === 0) return
          event.preventDefault()
          event.stopPropagation()
          if (typeof props.onSessionDragEnd === 'function') props.onSessionDragEnd()
          hideBadge()
          props.onMoveSessions({
            sessions,
            targetWorkspace: row,
            mode: event && event.ctrlKey ? 'copy' : 'move',
          })
        },
      }
    }

    function itemDragStart(event, selectionKey) {
      if (!selectionKey) {
        event.preventDefault()
        return
      }
      let ids = selectedIds.slice()
      if (!selectedSet.has(selectionKey)) {
        ids = [selectionKey]
        changeSelection(ids, selectionKey)
      }
      const payload = selectionDragPayload(rows, dataset.sessions, ids, selectionKey)
      if (!payload) {
        event.preventDefault()
        return
      }
      if (typeof props.onSessionDragStart === 'function') {
        const draggedSessions =
          payload.kind === 'session'
            ? Array.isArray(payload.items) && payload.items.length > 0
              ? payload.items
              : [payload]
            : payload.kind === 'mixed' && Array.isArray(payload.sessions)
              ? payload.sessions
              : []
        if (draggedSessions.length > 0) {
          props.onSessionDragStart(
            draggedSessions
              .filter((s) => s && (s.sessionId || s.id))
              .map((s) => ({
                sessionId: String(s.sessionId || s.id),
                title: String(s.title || s.sessionTitle || ''),
                workspaceId: s.workspaceId ? String(s.workspaceId) : null,
                sourceWorkspacePath: String(s.path || s.cwd || ''),
              })),
          )
        } else {
          props.onSessionDragStart([])
        }
      }
      if (onDragPayload) {
        try {
          onDragPayload(payload)
        } catch (error) {
          /* Diagnostics only. */
        }
      }
      const transfer = event.dataTransfer
      if (transfer) {
        try {
          transfer.effectAllowed = 'copyMove'
          // Keep the M9.1 workspace reference for workspace-only/mixed drags,
          // and add explicit Session + full-selection records for mixed drags.
          if (payload.kind === 'workspace') {
            transfer.setData('application/x-dsh-workspace-reference', JSON.stringify(payload))
          } else if (payload.kind === 'mixed') {
            const firstWorkspace = payload.workspaces[0] || {}
            transfer.setData(
              'application/x-dsh-workspace-reference',
              JSON.stringify({
                kind: 'workspace',
                id: firstWorkspace.id,
                path: firstWorkspace.path,
                title: firstWorkspace.title || '',
                sessionCount: firstWorkspace.sessionCount === undefined ? null : firstWorkspace.sessionCount,
                activeSessionId: firstWorkspace.activeSessionId === undefined ? null : firstWorkspace.activeSessionId,
                count: payload.workspaces.length,
                ids: payload.workspaces.map((item) => item.id),
                items: payload.workspaces,
              }),
            )
            transfer.setData(
              'application/x-dsh-session-reference',
              JSON.stringify({
                kind: 'session',
                count: payload.sessions.length,
                ids: payload.sessions.map((item) => item.sessionId),
                items: payload.sessions,
              }),
            )
          } else {
            transfer.setData('application/x-dsh-session-reference', JSON.stringify(payload))
          }
          transfer.setData('application/x-dsh-wm-selection', JSON.stringify(payload))
          transfer.setData('text/plain', selectionDragText(payload))
        } catch (error) {
          /* Some environments reject custom payloads. */
        }
      }
      showBadge(payload)
    }

    function startMarquee(event) {
      if (!event || event.button !== 0) return
      if (typeof document === 'undefined') return
      const content = contentRef.current
      if (!content) return
      event.preventDefault()
      const box = document.createElement('div')
      box.className = 'fm-wm-marquee'
      box.setAttribute('data-fm-wm-marquee', '1')
      document.body.appendChild(box)
      const previousSelect = document.body.style.userSelect
      document.body.style.userSelect = 'none'
      const bounds = content.getBoundingClientRect()
      const originView = { x: Number(event.clientX) || 0, y: Number(event.clientY) || 0 }
      // Pin the marquee origin to CONTENT coordinates. The visual rectangle is
      // derived from it every frame, so scrolling never loses rows already in
      // the box.
      const originContent = contentPoint(originView.x, originView.y, bounds, content.scrollLeft, content.scrollTop)
      const state = {
        running: true,
        moved: false,
        key: '',
        last: originView,
        frame: 0,
      }
      const headerInset = () => {
        const head = content.querySelector('[data-fm-wm-list-head]')
        return head ? Math.max(0, head.getBoundingClientRect().height) : 0
      }
      const hitRects = () => {
        const live = contentRef.current || content
        const liveBounds = live.getBoundingClientRect()
        const nodes = live.querySelectorAll('[data-fm-wm-hittable]')
        const list = []
        for (const node of nodes) {
          const id = node.getAttribute('data-fm-wm-id')
          if (!id) continue
          const rect = node.getBoundingClientRect()
          list.push({
            id,
            left: rect.left - liveBounds.left + live.scrollLeft,
            top: rect.top - liveBounds.top + live.scrollTop,
            right: rect.right - liveBounds.left + live.scrollLeft,
            bottom: rect.bottom - liveBounds.top + live.scrollTop,
          })
        }
        return list
      }
      const apply = () => {
        const live = contentRef.current || content
        const liveBounds = live.getBoundingClientRect()
        const currentContent = contentPoint(state.last.x, state.last.y, liveBounds, live.scrollLeft, live.scrollTop)
        const contentBox = {
          left: Math.min(originContent.x, currentContent.x),
          top: Math.min(originContent.y, currentContent.y),
          right: Math.max(originContent.x, currentContent.x),
          bottom: Math.max(originContent.y, currentContent.y),
        }
        const originNowView = {
          x: originContent.x - live.scrollLeft + liveBounds.left,
          y: originContent.y - live.scrollTop + liveBounds.top,
        }
        const clipped = clipMarqueeBox(originNowView, state.last, liveBounds, mode === 'list' ? headerInset() : 0)
        box.style.display = clipped.visible ? 'block' : 'none'
        box.style.left = clipped.left + 'px'
        box.style.top = clipped.top + 'px'
        box.style.width = clipped.width + 'px'
        box.style.height = clipped.height + 'px'
        box.style.borderLeftWidth = clipped.borderLeft + 'px'
        box.style.borderRightWidth = clipped.borderRight + 'px'
        box.style.borderTopWidth = clipped.borderTop + 'px'
        box.style.borderBottomWidth = clipped.borderBottom + 'px'
        if (!state.moved) return
        const hits = selectionFromBox(hitRects(), contentBox)
        const key = hits.join('|')
        if (key === state.key) return
        state.key = key
        changeSelection(hits, hits.length > 0 ? hits[0] : null)
      }
      const tick = () => {
        if (!state.running) return
        const live = contentRef.current || content
        const liveBounds = live.getBoundingClientRect()
        const edgeY = Math.min(48, Math.max(24, liveBounds.height * 0.1))
        const edgeX = Math.min(48, Math.max(24, liveBounds.width * 0.1))
        if (state.last.y < liveBounds.top + edgeY) live.scrollTop -= 14
        else if (state.last.y > liveBounds.bottom - edgeY) live.scrollTop += 14
        if (state.last.x < liveBounds.left + edgeX) live.scrollLeft -= 14
        else if (state.last.x > liveBounds.right - edgeX) live.scrollLeft += 14
        apply()
        state.frame = requestAnimationFrame(tick)
      }
      const onMove = (moveEvent) => {
        moveEvent.preventDefault()
        state.last = { x: moveEvent.clientX, y: moveEvent.clientY }
        if (Math.abs(state.last.x - originView.x) > 3 || Math.abs(state.last.y - originView.y) > 3) {
          state.moved = true
          // The click that follows pointerup belongs to the marquee, not to the
          // blank area: consume it so the fresh selection survives. Set the
          // flag again at cleanup so a long marquee cannot outlive a timeout.
          suppressClickRef.current = true
        }
      }
      const cleanup = () => {
        if (!state.running && !box.parentNode) return
        state.running = false
        if (state.frame) cancelAnimationFrame(state.frame)
        state.frame = 0
        document.removeEventListener('pointermove', onMove)
        document.removeEventListener('pointerup', cleanup)
        document.removeEventListener('pointercancel', cleanup)
        if (typeof window !== 'undefined') window.removeEventListener('blur', cleanup)
        if (box.parentNode) box.parentNode.removeChild(box)
        if (state.moved) suppressClickRef.current = true
        document.body.style.userSelect = previousSelect
        marqueeRef.current = null
      }
      marqueeRef.current = { cleanup }
      document.addEventListener('pointermove', onMove)
      document.addEventListener('pointerup', cleanup, { once: true })
      document.addEventListener('pointercancel', cleanup, { once: true })
      if (typeof window !== 'undefined') window.addEventListener('blur', cleanup, { once: true })
      state.frame = requestAnimationFrame(tick)
    }

    function onContentPointerDown(event) {
      if (event.button !== 0) return
      const target = event.target
      if (target && typeof target.closest === 'function') {
        if (target.closest('[data-fm-wm-hittable]')) return
        if (target.closest('[data-fm-wm-list-head]')) return
        if (target.closest('button, input, select, textarea, a')) return
      }
      pointerDownOnItemRef.current = false
      // Pressing the scrollbar must scroll, not start a marquee selection.
      const content = contentRef.current
      if (content && target === content) {
        const bounds = content.getBoundingClientRect()
        if (event.clientX > bounds.left + content.clientWidth) return
        if (event.clientY > bounds.top + content.clientHeight) return
      }
      startMarquee(event)
    }

    function onContentClick(event) {
      // Suppress exactly the click generated by releasing a marquee, or a click
      // whose pointerdown began on a selectable item (prevents layout-shift release
      // from clearing the freshly created selection).
      if (clickWasMarquee()) return
      if (pointerDownOnItemRef.current) {
        pointerDownOnItemRef.current = false
        return
      }
      const target = event.target
      if (!target || typeof target.closest !== 'function') return
      if (target.closest('[data-fm-wm-list-head]')) return
      if (target.closest('button, input, select, textarea, a')) return
      changeSelection([], null)
    }

    React.useEffect(
      () => () => {
        const active = marqueeRef.current
        if (active && typeof active.cleanup === 'function') active.cleanup()
        hideBadge()
        if (badgeRef.current && badgeRef.current.parentNode) badgeRef.current.parentNode.removeChild(badgeRef.current)
        badgeRef.current = null
        if (scrollFrameRef.current && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(scrollFrameRef.current)
          scrollFrameRef.current = 0
        }
      },
      [],
    )

    /* ------------------------------------------------------------- */
    /* List: expand / collapse + column interactions                 */
    /* ------------------------------------------------------------- */

    function toggleExpanded(id, event) {
      if (event) {
        event.stopPropagation()
        event.preventDefault()
      }
      const key = String(id)
      setExpandedIds((prev) => {
        const next = new Set(prev)
        if (next.has(key)) next.delete(key)
        else next.add(key)
        return next
      })
    }

    /** Expand/collapse an ordinary Session's subagent rows (default folded). */
    function toggleSessionExpanded(id, event) {
      if (event) {
        event.stopPropagation()
        event.preventDefault()
      }
      const key = String(id)
      setExpandedSessionIds((prev) => {
        const next = new Set(prev)
        if (next.has(key)) next.delete(key)
        else next.add(key)
        return next
      })
    }

    function toggleExpandAll(event) {
      if (event) {
        event.stopPropagation()
        event.preventDefault()
      }
      setExpandedIds((prev) => {
        if (prev.size > 0) return new Set()
        const next = new Set()
        for (const row of rows.slice(0, WM_EXPAND_ALL_LIMIT)) next.add(row.id)
        return next
      })
    }

    const columnDragRef = React.useRef(null)
    const [columnDrag, setColumnDrag] = React.useState(null)
    const resizingRef = React.useRef(false)
    const [columnMenu, setColumnMenu] = React.useState(null)
    const overlayStateRef = React.useRef({})
    overlayStateRef.current = {
      summaryMenuOpen,
      filterMenuOpen,
      sortMenuOpen,
      columnMenu,
      summarySettingsOpen,
      sizeBarOpen,
    }
    React.useEffect(() => {
      blockingModalHook = () => Boolean(orphanPatrolStateRef.current && orphanPatrolStateRef.current.open)
      escapeHook = () => {
        const patrol = orphanPatrolStateRef.current
        if (patrol && patrol.open) {
          if (!patrol.submitting) {
            orphanScanTokenRef.current += 1
            setOrphanPatrol(null)
          }
          return true
        }
        const ov = overlayStateRef.current || {}
        if (ov.summaryMenuOpen) {
          setSummaryMenuOpen(null)
          return true
        }
        if (ov.filterMenuOpen) {
          setFilterMenuOpen(false)
          return true
        }
        if (ov.sortMenuOpen) {
          setSortMenuOpen(false)
          return true
        }
        if (ov.columnMenu) {
          setColumnMenu(null)
          return true
        }
        if (ov.summarySettingsOpen) {
          setSummarySettingsOpen(false)
          return true
        }
        if (ov.sizeBarOpen) {
          setSizeBarOpen(false)
          return true
        }
        return false
      }
      return () => {
        escapeHook = null
        blockingModalHook = null
      }
    }, [])

    function startColumnDrag(event, key) {
      if (resizingRef.current) {
        event.preventDefault()
        return
      }
      columnDragRef.current = key
      setColumnDrag({ key, over: null, position: null })
      const transfer = event.dataTransfer
      if (transfer) {
        try {
          transfer.effectAllowed = 'move'
          transfer.setData('application/x-dsh-wm-column', key)
          transfer.setData('text/plain', key)
        } catch (error) {
          /* Some environments reject custom payloads. */
        }
      }
    }

    function dragColumnOver(event, key) {
      if (!columnDragRef.current) return
      event.preventDefault()
      event.stopPropagation()
      const node = event.currentTarget
      const rect = node && typeof node.getBoundingClientRect === 'function' ? node.getBoundingClientRect() : null
      const position = rect && (Number(event.clientX) || 0) - rect.left > rect.width / 2 ? 'after' : 'before'
      setColumnDrag((prev) =>
        prev && prev.key === columnDragRef.current && prev.over === key && prev.position === position
          ? prev
          : { key: columnDragRef.current, over: key, position },
      )
    }

    function dropColumn(event, key) {
      const source = columnDragRef.current
      columnDragRef.current = null
      setColumnDrag(null)
      if (!source) return
      event.preventDefault()
      event.stopPropagation()
      const position = columnDrag && columnDrag.over === key ? columnDrag.position : 'before'
      setColumnState((prev) => moveColumn(prev, source, key, position))
    }

    function endColumnDrag() {
      columnDragRef.current = null
      setColumnDrag(null)
    }

    function startColumnResize(event, key) {
      const column = columnDef(key)
      if (!column) return
      if (typeof resizeCleanupRef.current === 'function') {
        resizeCleanupRef.current()
      }
      resizingRef.current = true
      beginColumnResize(event, {
        startWidth: columnStateRef.current.widths[key] || column.width,
        minWidth: Math.max(COLUMN_MIN_WIDTH, column.minWidth),
        maxWidth: COLUMN_MAX_WIDTH,
        onWidth: (width) => setColumnState((prev) => resizeColumn(prev, key, width)),
      })
      // The shared helper removes its own pointer listeners; save once the
      // gesture ends so persistence keeps the same cadence as before.
      const save = () => {
        resizingRef.current = false
        resizeCleanupRef.current = null
        window.removeEventListener('pointerup', save, true)
        window.removeEventListener('pointercancel', save, true)
        saveColumnState(storage, columnStateRef.current)
      }
      resizeCleanupRef.current = () => {
        resizingRef.current = false
        resizeCleanupRef.current = null
        window.removeEventListener('pointerup', save, true)
        window.removeEventListener('pointercancel', save, true)
      }
      window.addEventListener('pointerup', save, true)
      window.addEventListener('pointercancel', save, true)
    }

    function openColumnMenu(event) {
      event.preventDefault()
      event.stopPropagation()
      setColumnMenu({ x: Number(event.clientX) || 0, y: Number(event.clientY) || 0 })
    }

    React.useEffect(() => {
      if (!columnMenu || typeof document === 'undefined') return undefined
      const close = (event) => {
        const target = event && event.target
        if (target && typeof target.closest === 'function') {
          if (target.closest('[data-fm-wm-col-menu]')) return
          if (target.closest('[data-fm-wm-list-head]')) return
        }
        setColumnMenu(null)
      }
      const onKey = (event) => {
        if (event && event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          setColumnMenu(null)
        }
      }
      document.addEventListener('pointerdown', close, true)
      document.addEventListener('keydown', onKey, true)
      return () => {
        document.removeEventListener('pointerdown', close, true)
        document.removeEventListener('keydown', onKey, true)
      }
    }, [columnMenu])

    /* ------------------------------------------------------------- */
    /* render helpers                                                */
    /* ------------------------------------------------------------- */

    function attachFileIcon(node, file) {
      if (!node || !file || !icons || typeof icons.attachIcon !== 'function') return
      try {
        icons.attachIcon(node, { path: file.path, name: file.name, dir: false })
      } catch (error) {
        /* The fallback glyph stays. */
      }
    }

    function statusNode(kind, session) {
      if (!kind || kind === 'none') return null
      return h(
        'span',
        {
          className: 'fm-wm-status fm-wm-status-' + kind,
          'data-fm-wm-status': kind,
          'data-fm-wm-status-kind': kind,
          title: statusLabel(kind),
          role: 'img',
          'aria-label': statusLabel(kind),
        },
        kind === 'busy' ? h('span', { key: 'spinner', className: 'fm-wm-spinner', 'data-fm-wm-spinner': '1' }) : null,
      )
    }

    /**
     * Folder icon + status point overlay. The point is absolutely positioned on
     * the icon's top-right corner and never participates in the name cell's
     * flex layout. Priority is still the shared `statusPoint()` rule.
     */
    function folderWithStatus(row, compact) {
      return h(
        'span',
        {
          className: 'fm-wm-folder-wrap',
          'data-fm-wm-folder-wrap': '1',
        },
        folderNode(h, row, compact),
        statusNode(statusPoint(row, isUnread(row))),
      )
    }

    function itemPosition(index) {
      const absolute = layout.startIndex + index
      const rowIndex = Math.floor(absolute / layout.columns)
      const columnIndex = absolute % layout.columns
      return {
        position: 'absolute',
        left: columnIndex * (layout.itemWidth + layout.gap),
        top: rowIndex * layout.rowHeight,
        width: layout.itemWidth + 'px',
        height: layout.itemHeight + 'px',
      }
    }

    function listRowStyle(index) {
      const absolute = layout.startIndex + index
      const top = layout.tops ? layout.tops[absolute] || 0 : absolute * WM_LIST_ROW_HEIGHT
      return top
    }

    function renderGridItem(row, index) {
      const isSelected = selectedSet.has(row.id)
      const isDropOver = sessionDropWorkspaceId === row.id
      return h(
        'div',
        Object.assign(
          {
            key: row.id,
            className: 'fm-wm-grid-item' + (isSelected ? ' sel' : '') + (isDropOver ? ' fm-wm-session-drop-over' : ''),
            'data-fm-flip-key': 'ws:' + String(row.id),
            'data-fm-wm-item': 'grid',
            'data-fm-wm-hittable': '1',
            'data-fm-wm-id': row.id,
            'data-fm-wm-selection-key': row.id,
            title: (row.title || workspaceName(row)) + '\n' + String(row.path || ''),
            style: itemPosition(index),
            draggable: true,
            onPointerDown: (event) => itemPointerDown(event, row.id),
            onClick: (event) => itemClick(event, row.id),
            onDoubleClick: (event) => itemDoubleClick(event, row),
            onContextMenu: (event) => openWorkspaceContextMenu(event, row),
            onDragStart: (event) => itemDragStart(event, row.id),
            onDragEnd: hideBadge,
          },
          workspaceSessionDropHandlers(row),
        ),
        h('span', { className: 'fm-wm-grid-folder' }, folderWithStatus(row, false)),
        h('span', { className: 'fm-wm-grid-name' }, workspaceName(row)),
      )
    }

    function renderWorkspaceCell(row, key) {
      if (key === 'name') {
        return h(
          'div',
          {
            key,
            className: 'fm-wm-cell fm-wm-cell-name',
            'data-fm-wm-cell': 'name',
            draggable: true,
          },
          h(
            'button',
            {
              type: 'button',
              className: 'fm-wm-expander' + (expandedIds.has(row.id) ? ' open' : ''),
              'data-fm-wm-expand': row.id,
              'aria-expanded': expandedIds.has(row.id) ? 'true' : 'false',
              title: expandedIds.has(row.id) ? '折叠会话行' : '展开会话行',
              draggable: false,
              onPointerDown: (event) => event.stopPropagation(),
              onClick: (event) => toggleExpanded(row.id, event),
            },
            expandedIds.has(row.id) ? '▾' : '▸',
          ),
          folderWithStatus(row, true),
          h('span', { className: 'fm-wm-name' }, workspaceName(row)),
        )
      }
      if (key === 'updatedAt') {
        return h(
          'div',
          {
            key,
            className: 'fm-wm-cell fm-wm-cell-' + key,
            'data-fm-wm-cell': key,
            title: row.metric ? formatFullTime(row.metric.updatedAt) : '',
          },
          row.metric ? formatRelativeTime(row.metric.updatedAt, renderNow) : EMPTY_METRIC,
        )
      }
      return h(
        'div',
        {
          key,
          className: 'fm-wm-cell fm-wm-cell-' + key,
          'data-fm-wm-cell': key,
        },
        metricCellText(row, key),
      )
    }

    function renderWorkspaceRow(item, index) {
      const row = item.row
      const isSelected = selectedSet.has(row.id)
      const absoluteIndex = layout.startIndex + index
      const stripe = absoluteIndex % 2 === 1 ? 'even' : 'odd'
      const rowStyle = {
        position: 'absolute',
        left: 0,
        width: '100%',
        height: WM_LIST_ROW_HEIGHT + 'px',
        top: listRowStyle(index) + 'px',
        gridTemplateColumns: gridTemplate,
      }
      const isDropOver = sessionDropWorkspaceId === row.id
      return h(
        'div',
        Object.assign(
          {
            key: item.key,
            className:
              'fm-wm-row fm-wm-row-' +
              stripe +
              (isSelected ? ' sel' : '') +
              (isDropOver ? ' fm-wm-session-drop-over' : ''),
            'data-fm-flip-key': 'ws:' + String(row.id),
            'data-fm-wm-row': '1',
            'data-fm-wm-stripe': stripe,
            'data-fm-wm-hittable': '1',
            'data-fm-wm-id': row.id,
            'data-fm-wm-selection-key': row.id,
            'data-fm-wm-expanded': item.expanded ? '1' : '0',
            style: rowStyle,
            // Only the name cell (folder icon + label) selects/drags (like the file
            // list); pressing any other cell starts the marquee without selecting
            // the row first.
            onPointerDown: (event) => {
              const target = event.target
              if (!target || typeof target.closest !== 'function' || !target.closest('.fm-wm-cell-name')) {
                startMarquee(event)
                return
              }
              if (target.closest('[data-fm-wm-expand]')) return
              itemPointerDown(event, row.id)
            },
            onClick: (event) => {
              const target = event.target
              if (!target || typeof target.closest !== 'function') return
              if (target.closest('[data-fm-wm-expand]')) return
              if (!target.closest('.fm-wm-cell-name')) return
              itemClick(event, row.id)
            },
            onDoubleClick: (event) => {
              const target = event.target
              if (!target || typeof target.closest !== 'function') return
              if (target.closest('[data-fm-wm-expand]')) return
              if (!target.closest('.fm-wm-cell-name')) return
              itemDoubleClick(event, row)
            },
            onContextMenu: (event) => openWorkspaceContextMenu(event, row),
            onDragStart: (event) => {
              const target = event.target
              if (
                !target ||
                typeof target.closest !== 'function' ||
                !target.closest('.fm-wm-cell-name') ||
                target.closest('[data-fm-wm-expand]')
              ) {
                event.preventDefault()
                return
              }
              itemDragStart(event, row.id)
            },
            onDragEnd: hideBadge,
            title: String(row.path || ''),
          },
          workspaceSessionDropHandlers(row),
        ),
        visibleKeys.map((key) => renderWorkspaceCell(row, key)),
      )
    }

    function renderSessionNote(item, index) {
      const style = {
        position: 'absolute',
        left: 0,
        width: '100%',
        height: WM_LIST_SESSION_ROW_HEIGHT + 'px',
        top: listRowStyle(index) + 'px',
        display: 'flex',
        alignItems: 'center',
        paddingLeft: '34px',
        boxSizing: 'border-box',
      }
      return h(
        'div',
        {
          key: item.key,
          className: 'fm-wm-session-note fm-wm-session-note-' + item.kind,
          'data-fm-wm-session-row': item.kind,
          'data-fm-wm-workspace-id': item.workspaceId,
          style,
          onPointerDown: (event) => event.stopPropagation(),
          onClick: (event) => event.stopPropagation(),
        },
        item.text,
      )
    }

    function renderSessionRow(item, index) {
      const session = item.session
      // Session statistics live directly on the session row; the shared cell
      // formatter reads the same `{ metric }` carrier shape as workspace rows.
      const sessionMetric = { metric: session }
      const selectable = item.selectable === true
      const selected = selectable && selectedSet.has(item.selectionKey)
      const style = {
        position: 'absolute',
        left: 0,
        width: '100%',
        height: WM_LIST_SESSION_ROW_HEIGHT + 'px',
        top: listRowStyle(index) + 'px',
        gridTemplateColumns: gridTemplate,
      }
      const cells = visibleKeys.map((key) => {
        if (key === 'name') {
          const nameChildren = []
          if (item.expandable) {
            nameChildren.push(
              h(
                'button',
                {
                  key: 'session-expander',
                  type: 'button',
                  className: 'fm-wm-expander fm-wm-session-expander' + (item.expanded ? ' open' : ''),
                  'data-fm-wm-session-expand': String(session.id),
                  'aria-expanded': item.expanded ? 'true' : 'false',
                  title: item.expanded ? '折叠子智能体会话' : '展开子智能体会话',
                  draggable: false,
                  onPointerDown: (event) => event.stopPropagation(),
                  onClick: (event) => toggleSessionExpanded(session.id, event),
                  // The expander sits inside the draggable name cell; never let a
                  // press/drag on it start a Session drag.
                  onDragStart: (event) => {
                    event.preventDefault()
                    event.stopPropagation()
                  },
                },
                item.expanded ? '▾' : '▸',
              ),
            )
          } else {
            nameChildren.push(
              h('span', {
                key: 'session-expander-spacer',
                className: 'fm-wm-session-expander-spacer',
                'aria-hidden': 'true',
              }),
            )
          }
          nameChildren.push(h('span', { key: 'branch', className: 'fm-wm-session-branch' }, item.subagent ? '↳' : '·'))
          if (item.pinned && !item.subagent) {
            nameChildren.push(
              renderPinButton(h, {
                key: 'pin',
                className: 'fm-wm-session-pin',
                size: 12,
                attrs: { 'data-fm-wm-session-pin': String(session.id) },
                onUnpin: () => {
                  if (onUnpinSession) onUnpinSession(String(session.id))
                },
              }),
            )
          }
          nameChildren.push(
            h('span', { key: 'title', className: 'fm-wm-session-title' }, session.title || '未命名会话'),
          )
          if (session.archived === true) {
            nameChildren.push(h('span', { key: 'archived-badge', className: 'fm-wm-session-badge' }, '归档'))
          }
          return h(
            'div',
            {
              key,
              className: 'fm-wm-cell fm-wm-cell-name fm-wm-session-name',
              'data-fm-wm-session-cell': 'name',
              draggable: selectable,
              style: { paddingLeft: 18 + item.depth * 14 + 'px' },
              title: session.title || String(session.id),
              // Bind drag directly on the name cell. It is the only drag source
              // for an ordinary Session; the row is deliberately not draggable
              // so statistic cells keep starting the marquee.
              onDragStart: selectable ? (event) => itemDragStart(event, item.selectionKey) : undefined,
              onDragEnd: selectable ? hideBadge : undefined,
            },
            nameChildren,
          )
        }
        let text = ''
        if (WORKSPACE_SESSION_COLUMN_KEYS.includes(key)) {
          // A relative label depends on the render clock, so it stays in the
          // view; every numeric statistic goes through the shared cell entry.
          if (key === 'updatedAt') text = formatRelativeTime(session.updatedAt, renderNow)
          else text = metricCellText(sessionMetric, key)
        }
        return h(
          'div',
          {
            key,
            className: 'fm-wm-cell fm-wm-cell-' + key,
            'data-fm-wm-session-cell': key,
          },
          text,
        )
      })
      const row = h(
        'div',
        {
          key: item.key,
          className:
            'fm-wm-session-row' +
            (item.depth > 0 ? ' child' : '') +
            (item.subagent ? ' subagent' : '') +
            (item.pinned ? ' pinned' : '') +
            (selected ? ' sel' : ''),
          'data-fm-flip-key': !item.subagent ? 'session:' + String(session.id) : null,
          'data-fm-wm-session-row': '1',
          'data-fm-wm-session-kind': item.subagent ? 'subagent' : 'ordinary',
          'data-fm-wm-session-id': String(session.id),
          'data-fm-wm-session-pinned': item.pinned ? '1' : '0',
          'data-fm-wm-workspace-id': item.workspaceId,
          'data-fm-wm-depth': String(item.depth),
          'data-fm-wm-session-archived': session.archived === true ? '1' : '0',
          'data-fm-wm-selection-key': selectable ? item.selectionKey : null,
          'data-fm-wm-id': selectable ? item.selectionKey : null,
          'data-fm-wm-hittable': selectable ? '1' : null,
          'aria-selected': selectable ? (selected ? 'true' : 'false') : null,
          'aria-readonly': selectable ? null : 'true',
          style,
          title: String(session.id),
          onPointerDown: (event) => {
            event.stopPropagation()
            if (!selectable) return
            const target = event.target
            if (!target || typeof target.closest !== 'function' || !target.closest('.fm-wm-cell-name')) {
              startMarquee(event)
              return
            }
            if (target.closest('[data-fm-wm-session-expand], [data-fm-wm-session-pin]')) return
            if (onSessionSelectHint && event.button === 0 && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
              onSessionSelectHint(item.workspaceId, String(session.id), {
                title: session.title || session.sessionTitle || '',
              })
            }
            itemPointerDown(event, item.selectionKey)
          },
          onClick: (event) => {
            // IMPORTANT: no unconditional stopPropagation here. Only the name
            // cell and the expander own their click; a statistics-column click
            // must bubble to the content `onClick`, which clears the selection
            // unless a marquee just completed.
            const target = event.target
            if (!target || typeof target.closest !== 'function') return
            if (target.closest('[data-fm-wm-session-expand], [data-fm-wm-session-pin]')) {
              event.stopPropagation()
              return
            }
            if (target.closest('.fm-wm-cell-name')) {
              event.stopPropagation()
              if (selectable) {
                if (onSessionSelectHint) {
                  onSessionSelectHint(item.workspaceId, String(session.id), {
                    silent: true,
                    title: session.title || session.sessionTitle || '',
                  })
                }
                itemClick(event, item.selectionKey)
              }
              return
            }
            // Statistics columns intentionally fall through and bubble.
          },
          onDoubleClick: (event) => event.stopPropagation(),
          onContextMenu: (event) => openSessionContextMenu(event, item),
        },
        cells,
      )
      return row
    }

    function renderCard(row, index) {
      const kind = statusPoint(row, isUnread(row))
      const live = liveMap[row.id]
      const busy = isBusy(row)
      const cachedProcEntry = processCacheRef.current.get(row.id)
      let cachedProcess
      if (!busy) {
        if (cachedProcEntry) processCacheRef.current.delete(row.id)
      } else if (cachedProcEntry) {
        if (Array.isArray(cachedProcEntry)) {
          cachedProcess = cachedProcEntry
        } else {
          const activeSid = activeSessionId(row)
          if (!cachedProcEntry.sessionId || !activeSid || cachedProcEntry.sessionId === String(activeSid)) {
            cachedProcess = cachedProcEntry.process
          } else {
            processCacheRef.current.delete(row.id)
          }
        }
      }
      // Hand the raw live sources to the model: `cardLiveContent` owns the
      // local-vs-Host arbitration, this view only renders its result.
      const model = cardModel(row, {
        localLive: live,
        cachedProcess,
        fixtureText:
          fixture && fixture.liveLines && typeof fixture.liveLines === 'object' ? fixture.liveLines[row.id] : undefined,
        busy,
      })
      const isSelected = selectedSet.has(row.id)
      const card = row.card && typeof row.card === 'object' ? row.card : null
      const metric = row.metric && typeof row.metric === 'object' ? row.metric : null
      const answerKey = cardAnswerKey(row, model.assistantText)
      const manualEntry = manualOverrides[row.id]
      const manualOverride = manualEntry && manualEntry.answerKey === answerKey ? manualEntry.mode : null
      const summaryView = resolveCardSummaryView({
        assistantKind: model.assistantKind,
        assistantText: model.assistantText,
        assistantChars: (card && card.latestAssistantChars) || (metric && metric.latestAssistantChars) || null,
        busy: model.busy,
        summaryEnabled,
        workspaceDisabled: isSummaryDisabledForWorkspace(disabledSummaryIds, row.id),
        summary: card && card.summary && typeof card.summary === 'object' ? card.summary : null,
        isSelected,
        selectedCount: selectedIds.length,
        manualOverride,
        localPending: localPendingSummaries[row.id] === answerKey,
        canRequest: Boolean(rpc && !fixture && cardSummaryAvailable),
      })
      const files = model.files
      const fileCell = (fileIndex) => {
        const file = files.state === 'ready' ? files.files[fileIndex] : null
        return h(
          'div',
          {
            key: 'file-' + fileIndex,
            className: 'fm-wm-card-file' + (file ? '' : ' fm-wm-card-file-empty'),
            'data-fm-wm-card-file': String(fileIndex),
            'data-fm-wm-files-state': files.state,
            title: file ? file.path : files.state === 'pending' ? '正在扫描文件…' : '',
          },
          h(
            'span',
            {
              className: 'fm-wm-card-file-icon',
              ref: file ? (node) => attachFileIcon(node, file) : undefined,
            },
            file ? glyphFor({ name: file.name, path: file.path, dir: false }) : '',
          ),
          h('span', { className: 'fm-wm-card-file-name' }, file ? file.name : files.state === 'pending' ? '…' : ''),
        )
      }
      const liveSession = live && live.sessionId ? live.sessionId : ''
      const assistantRows = Array.isArray(model.assistantLines) ? model.assistantLines : []
      // Markdown only replaces the AI *answer*: process rows stay compact single
      // lines and the `empty` fallback keeps its plain text node. With no
      // provider every card renders exactly the previous DOM.
      const markdownEligible =
        Boolean(markdownProvider) && (model.assistantKind === 'assistant' || model.assistantKind === 'streaming')
      // One stream per card, so a re-render reconciles the same parser entry
      // instead of starting a second one. Only the live tail can still be
      // generating: an unclosed fence in a completed answer is settled.
      const markdownIdentity = {
        sessionId: 'wm-card:' + row.id,
        messageId: 'card-ai',
        blockIndex: 0,
        streaming: model.assistantKind === 'streaming',
      }
      const markdownBody = (text) => {
        const source = text == null ? '' : String(text)
        if (!markdownEligible || !source) return null
        return h(
          'div',
          {
            className: 'fm-ai-md fm-ai-md-compact fm-wm-card-ai-md',
            'data-fm-wm-card-ai-md': '1',
          },
          markdownProvider.renderMarkdown(source, markdownIdentity),
        )
      }
      // A lone text block keeps the historical single text node (exactly the
      // previous completed/streaming DOM). Process rows are one line each;
      // their state is carried by data attributes and CSS colour only.
      const plainAssistant = assistantRows.length <= 1 && (!assistantRows[0] || assistantRows[0].kind === 'text')
      const markdownAssistant = plainAssistant ? markdownBody(model.assistantText) : null
      const assistantContent = plainAssistant
        ? markdownAssistant || model.assistantText
        : assistantRows.map((line, lineIndex) => {
            const body = line.kind === 'text' ? markdownBody(line.text) : null
            return h(
              'div',
              {
                key: 'ai-line-' + lineIndex,
                className: 'fm-wm-card-ai-line fm-wm-card-ai-line-' + line.kind,
                'data-fm-wm-card-ai-line': line.kind,
                'data-fm-wm-ai-state': line.state || null,
                title: line.text,
              },
              body || line.text,
            )
          })
      const aiCellContent =
        summaryView.bodyKind === 'summary'
          ? summaryView.text
          : summaryView.truncatedOriginal
            ? [
                assistantContent,
                h(
                  'div',
                  {
                    key: 'truncated',
                    className: 'fm-wm-card-ai-truncated',
                    'data-fm-wm-ai-truncated': '1',
                  },
                  '原文已截断',
                ),
              ]
            : assistantContent
      const aiSummaryBadge = summaryView.showBadge
        ? h(
            'button',
            {
              type: 'button',
              className: 'fm-wm-card-ai-badge fm-wm-card-ai-badge-' + summaryView.badgeKind,
              'data-fm-wm-card-ai-badge': summaryView.badgeKind,
              title: summaryView.badgeTitle,
              'aria-label': summaryView.badgeTitle,
              disabled: !summaryView.badgeClickable,
              draggable: false,
              onPointerDown: (event) => {
                event.stopPropagation()
              },
              onDoubleClick: (event) => {
                event.stopPropagation()
              },
              onClick: (event) => {
                event.stopPropagation()
                if (!summaryView.badgeClickable) return
                if (summaryView.badgeKind === 'summary') {
                  setManualOverrides((prev) => Object.assign({}, prev, { [row.id]: { mode: 'original', answerKey } }))
                } else if (summaryView.badgeKind === 'original') {
                  setManualOverrides((prev) => Object.assign({}, prev, { [row.id]: { mode: 'summary', answerKey } }))
                } else if (summaryView.badgeKind === 'failed') {
                  triggerCardSummary(row.id, 'manual', answerKey)
                }
              },
            },
            summaryView.badgeText,
          )
        : null
      const isDropOver = sessionDropWorkspaceId === row.id
      return h(
        'div',
        Object.assign(
          {
            key: row.id,
            className: 'fm-wm-card' + (isSelected ? ' sel' : '') + (isDropOver ? ' fm-wm-session-drop-over' : ''),
            'data-fm-flip-key': 'ws:' + String(row.id),
            'data-fm-wm-card': '1',
            'data-fm-wm-hittable': '1',
            'data-fm-wm-id': row.id,
            'data-fm-wm-selection-key': row.id,
            'data-fm-wm-busy': model.busy ? '1' : '0',
            'data-fm-wm-live-session': liveSession || null,
            'data-fm-wm-live-state': live ? live.state : null,
            'data-fm-wm-live-simulated': live && live.simulated ? '1' : null,
            'data-fm-wm-summary-mode': summaryView.mode,
            title: (row.title || workspaceName(row)) + '\n' + String(row.path || ''),
            style: itemPosition(index),
            draggable: true,
            onPointerDown: (event) => itemPointerDown(event, row.id),
            onClick: (event) => itemClick(event, row.id),
            onDoubleClick: (event) => itemDoubleClick(event, row),
            onContextMenu: (event) => openWorkspaceContextMenu(event, row),
            onDragStart: (event) => itemDragStart(event, row.id),
            onDragEnd: hideBadge,
          },
          workspaceSessionDropHandlers(row),
        ),
        statusNode(kind),
        h(
          'div',
          { className: 'fm-wm-card-lines', 'data-fm-wm-card-lines': '1' },
          h(
            'div',
            {
              className: 'fm-wm-card-session',
              'data-fm-wm-card-session': '1',
              title: model.sessionTitle,
            },
            model.sessionTitle,
          ),
          h(
            'div',
            {
              className: 'fm-wm-card-user',
              'data-fm-wm-card-user': '1',
              'data-fm-wm-user-kind': model.userKind,
              title: model.userText,
              style: { maxHeight: 'calc(' + userMaxLines + ' * 1.25em + 6px)' },
              tabIndex: 0,
            },
            model.userText,
          ),
          h(
            'div',
            {
              className: 'fm-wm-card-ai-wrap',
              'data-fm-wm-card-ai-wrap': '1',
            },
            h(
              'div',
              {
                className: 'fm-wm-card-ai' + (summaryView.bodyKind === 'summary' ? ' fm-wm-card-ai-summary' : ''),
                'data-fm-wm-card-ai': '1',
                'data-fm-wm-line-kind': model.assistantKind,
                'data-fm-wm-summary-mode': summaryView.mode,
                'data-fm-wm-summary-state': summaryView.badgeKind || null,
                title: model.assistantText,
                tabIndex: 0,
              },
              aiCellContent,
            ),
            aiSummaryBadge,
          ),
        ),
        h(
          'div',
          {
            className: 'fm-wm-card-files',
            'data-fm-wm-card-files': '1',
            title:
              files.state === 'pending'
                ? '正在扫描最近文件'
                : '最近的普通文件（provider ' + (dataset.provider || 'latest-mtime') + '）',
          },
          fileCell(0),
          fileCell(1),
        ),
        h(
          'div',
          {
            className: 'fm-wm-card-workname',
            'data-fm-wm-card-workname': '1',
            title: workspaceName(row),
          },
          workspaceName(row),
        ),
      )
    }

    function emptyState() {
      if (rows.length > 0) return null
      if (dataset.status === 'error' && registry.length === 0) {
        return h(
          'div',
          { className: 'fm-wm-state', 'data-fm-wm-empty': 'error' },
          h('div', { className: 'fm-wm-state-title' }, '统计加载失败'),
          h('div', { className: 'fm-wm-state-note' }, dataset.error || '请稍后重试'),
        )
      }
      if (props.query) {
        return h(
          'div',
          { className: 'fm-wm-state', 'data-fm-wm-empty': 'search' },
          h('div', { className: 'fm-wm-state-title' }, '没有匹配的工作区'),
          h('div', { className: 'fm-wm-state-note' }, '搜索词：' + String(props.query)),
        )
      }
      if (props.filter && props.filter !== 'all') {
        return h(
          'div',
          { className: 'fm-wm-state', 'data-fm-wm-empty': 'search' },
          h('div', { className: 'fm-wm-state-title' }, '没有匹配的工作区'),
          h('div', { className: 'fm-wm-state-note' }, '筛选：' + (FILTER_LABELS[props.filter] || props.filter)),
        )
      }
      if (registry.length === 0 && dataset.metrics.length === 0) {
        return h(
          'div',
          { className: 'fm-wm-state', 'data-fm-wm-empty': 'none' },
          h('div', { className: 'fm-wm-state-title' }, '还没有工作区'),
          h('div', { className: 'fm-wm-state-note' }, '把文件夹注册为工作区后，这里会显示蓝色工作区文件夹。'),
        )
      }
      return h(
        'div',
        { className: 'fm-wm-state', 'data-fm-wm-empty': 'search' },
        h('div', { className: 'fm-wm-state-title' }, '没有匹配的工作区'),
      )
    }

    function renderNotes() {
      const notes = []
      if (!metricsAvailable && !fixture) {
        notes.push(
          h(
            'div',
            { key: 'unavailable', className: 'fm-wm-note', 'data-fm-wm-note': 'unavailable' },
            '当前 Host 不支持工作区统计，数值显示 ' + EMPTY_METRIC,
          ),
        )
      }
      if (dataset.status === 'error' && rows.length > 0) {
        notes.push(
          h(
            'div',
            { key: 'error', className: 'fm-wm-note fm-wm-note-error', 'data-fm-wm-note': 'error' },
            '统计刷新失败：' + (dataset.error || '未知错误'),
          ),
        )
      }
      if (dataset.sessionsError) {
        notes.push(
          h(
            'div',
            { key: 'sessions', className: 'fm-wm-note', 'data-fm-wm-note': 'sessions' },
            '会话统计不可用：' + dataset.sessionsError,
          ),
        )
      }
      if (dataset.cardsError && mode === 'card') {
        notes.push(
          h(
            'div',
            { key: 'cards', className: 'fm-wm-note', 'data-fm-wm-note': 'cards' },
            '最近文件读取失败，卡片显示占位',
          ),
        )
      }
      if (dataset.status === 'loading' && dataset.metrics.length === 0 && rows.length > 0) {
        notes.push(h('div', { key: 'loading', className: 'fm-wm-note', 'data-fm-wm-note': 'loading' }, '统计加载中…'))
      }
      if (dataset.pending && dataset.status !== 'error' && !dataset.cardsError) {
        notes.push(
          h(
            'div',
            { key: 'pending', className: 'fm-wm-note', 'data-fm-wm-note': 'pending' },
            '部分统计仍在计算，缺失值显示 ' + EMPTY_METRIC,
          ),
        )
      }
      if (notes.length === 0) return null
      return h('div', { className: 'fm-wm-notes', 'data-fm-wm-notes': '1' }, notes)
    }

    const sizeDragRef = React.useRef(null)

    function setCardScaleFromPointer(clientX, rect) {
      if (!rect || rect.width <= 0) return
      const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width))
      props.onViewChange({ cardScale: Math.round((1 + ratio) * 100) / 100 })
    }

    function onSizePointerDown(event) {
      event.preventDefault()
      event.stopPropagation()
      const track = event.currentTarget
      try {
        track.setPointerCapture(event.pointerId)
      } catch {
        /* older event shim */
      }
      sizeDragRef.current = { pointerId: event.pointerId, rect: track.getBoundingClientRect() }
      setCardScaleFromPointer(event.clientX, sizeDragRef.current.rect)
    }

    function onSizePointerMove(event) {
      const drag = sizeDragRef.current
      if (!drag || drag.pointerId !== event.pointerId) return
      event.preventDefault()
      setCardScaleFromPointer(event.clientX, drag.rect)
    }

    function onSizePointerEnd(event) {
      const drag = sizeDragRef.current
      if (!drag || drag.pointerId !== event.pointerId) return
      sizeDragRef.current = null
      try {
        event.currentTarget.releasePointerCapture(event.pointerId)
      } catch {
        /* already released */
      }
    }

    function renderSizeBar() {
      if (mode !== 'card' || !sizeBarOpen) return null
      return h(
        'div',
        {
          className: 'fm-wm-sizebar',
          'data-fm-wm-sizebar': '1',
        },
        h('span', { className: 'fm-wm-sizebar-label' }, '卡片大小'),
        h(
          'div',
          {
            className: 'fm-wm-sizebar-track',
            'data-fm-wm-sizebar-track': '1',
            role: 'slider',
            tabIndex: 0,
            'aria-label': '拖动调整卡片大小',
            'aria-valuemin': 1,
            'aria-valuemax': 2,
            'aria-valuenow': cardScale,
            title: '左右拖动：100%–200%',
            onPointerDown: onSizePointerDown,
            onPointerMove: onSizePointerMove,
            onPointerUp: onSizePointerEnd,
            onPointerCancel: onSizePointerEnd,
            onKeyDown: (event) => {
              if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
              event.preventDefault()
              const step = event.key === 'ArrowLeft' ? -0.05 : 0.05
              props.onViewChange({ cardScale: Math.min(2, Math.max(1, cardScale + step)) })
            },
          },
          h('div', { className: 'fm-wm-sizebar-fill', style: { width: (cardScale - 1) * 100 + '%' } }),
          h('div', {
            className: 'fm-wm-sizebar-handle',
            style: { left: (cardScale - 1) * 100 + '%' },
          }),
        ),
        h(
          'span',
          { className: 'fm-wm-sizebar-value', 'data-fm-wm-sizebar-value': '1' },
          Math.round(cardScale * 100) + '%',
        ),
      )
    }

    function renderSummarySettingsPanel() {
      if (!summarySettingsOpen) return null
      const selectedModel = catalogModels.find((item) => item && item.value === summaryDraft.summaryModel) || null
      const effortOptions = selectedModel && Array.isArray(selectedModel.efforts) ? selectedModel.efforts : []
      const pickModel = (value) => {
        setSummaryDraft((prev) => Object.assign({}, prev, { summaryModel: value, summaryEffort: '' }))
      }
      const pickEffort = (value) => {
        setSummaryDraft((prev) => Object.assign({}, prev, { summaryEffort: value }))
      }
      const pickPhaseModel = (value) => {
        setSummaryDraft((prev) => Object.assign({}, prev, { phaseModel: value }))
      }
      const catalogOptionItems = catalogModels
        .filter((item) => item && item.value)
        .map((item) => ({
          value: item.value,
          label: item.label + (item.providerName ? '（' + item.providerName + '）' : ''),
        }))
      const modelOptions = [{ value: '', label: '自动（DeepSeek Flash / 默认）' }].concat(catalogOptionItems)
      const phaseModelOptions = [{ value: '', label: '自动（DeepSeek Flash 4.1 · high）' }].concat(catalogOptionItems)
      const effortChoices = [{ value: '', label: '自动（最低思考档位）' }].concat(
        effortOptions
          .filter((effort) => effort && effort.id)
          .map((effort) => ({ value: effort.id, label: effort.name || effort.id })),
      )
      const stop = (event) => {
        if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
      }
      // Same trigger + frosted `.fm-wm-col-menu` popover as the toolbar
      // filter/sort dropdowns. The trigger keeps an `onChange` hook so callers
      // that drive the old <select> contract still work.
      function summaryDropdown(kind, label, options, currentValue, pick) {
        const isOpen = summaryMenuOpen === kind
        const current = options.find((option) => option.value === currentValue)
        const currentLabel = current ? current.label : currentValue || options[0].label
        return h(
          'div',
          { className: 'fm-wm-summary-field' },
          h('span', { className: 'fm-wm-summary-label' }, label),
          h(
            'div',
            {
              className: 'fm-wm-summary-select-wrap',
              ['data-fm-wm-summary-' + kind + '-wrap']: '1',
              onPointerDown: stop,
              onClick: stop,
            },
            h(
              'button',
              {
                type: 'button',
                className: 'fm-wm-summary-select' + (isOpen ? ' open' : ''),
                ['data-fm-wm-summary-' + kind]: '1',
                value: currentValue,
                'aria-label': label,
                'aria-haspopup': 'menu',
                'aria-expanded': isOpen ? 'true' : 'false',
                title: currentLabel,
                onPointerDown: stop,
                onClick: (event) => {
                  stop(event)
                  setFilterMenuOpen(false)
                  setSortMenuOpen(false)
                  setSummaryMenuOpen((value) => (value === kind ? null : kind))
                },
                onChange: (event) => {
                  const value = event && event.target ? event.target.value : ''
                  pick(value == null ? '' : String(value))
                },
              },
              h('span', { className: 'fm-wm-summary-select-label' }, currentLabel),
            ),
            isOpen
              ? h(
                  'div',
                  {
                    className: 'fm-wm-col-menu fm-wm-summary-menu',
                    ['data-fm-wm-summary-' + kind + '-menu']: '1',
                    role: 'menu',
                    'aria-label': label,
                    onPointerDown: stop,
                    onClick: stop,
                  },
                  options.map((option) => {
                    const isCurrent = option.value === currentValue
                    return h(
                      'button',
                      {
                        key: option.value || '__auto__',
                        type: 'button',
                        role: 'menuitemradio',
                        className: 'fm-wm-col-menu-item' + (isCurrent ? ' on' : ''),
                        ['data-fm-wm-summary-' + kind + '-option']: option.value,
                        'aria-checked': isCurrent ? 'true' : 'false',
                        title: option.label,
                        onPointerDown: stop,
                        onClick: (event) => {
                          stop(event)
                          pick(option.value)
                          setSummaryMenuOpen(null)
                        },
                      },
                      (isCurrent ? '✓ ' : '　') + option.label,
                    )
                  }),
                )
              : null,
          ),
        )
      }
      return h(
        'div',
        {
          className: 'fm-wm-summary-settings',
          'data-fm-wm-summary-settings': '1',
          onPointerDown: (event) => event.stopPropagation(),
          onClick: (event) => event.stopPropagation(),
        },
        h(
          'div',
          { className: 'fm-wm-summary-settings-row fm-wm-summary-settings-head' },
          h(
            'label',
            { className: 'fm-wm-toggle' },
            h('input', {
              type: 'checkbox',
              checked: summaryDraft.summaryEnabled !== false,
              'data-fm-wm-summary-enabled': '1',
              onChange: (event) => {
                const enabled = Boolean(event.target.checked)
                setSummaryDraft((prev) => Object.assign({}, prev, { summaryEnabled: enabled }))
                commitAiSummarySettings({ summaryEnabled: enabled })
              },
            }),
            h('span', { className: 'fm-wm-summary-settings-title' }, '启用卡片 AI 概括'),
          ),
          h('span', { className: 'fm-wm-summary-settings-hint' }, '≤200 字原文自动跳过'),
        ),
        h(
          'div',
          { className: 'fm-wm-summary-settings-row fm-wm-summary-settings-head' },
          h(
            'label',
            { className: 'fm-wm-toggle' },
            h('input', {
              type: 'checkbox',
              checked: summaryDraft.panelPhaseChaptersEnabled !== false,
              'data-fm-wm-phase-chapters-enabled': '1',
              onChange: (event) => {
                const enabled = Boolean(event.target.checked)
                setSummaryDraft((prev) => Object.assign({}, prev, { panelPhaseChaptersEnabled: enabled }))
                commitAiSummarySettings({ panelPhaseChaptersEnabled: enabled })
              },
            }),
            h('span', { className: 'fm-wm-summary-settings-title' }, '启用阶段章节分块'),
          ),
          h('span', { className: 'fm-wm-summary-settings-hint' }, '关闭后恢复平铺瀑布与单轮时间线（保留历史章节数据）'),
        ),
        h(
          'div',
          { className: 'fm-wm-summary-settings-grid' },
          summaryDropdown('model', '概括模型', modelOptions, summaryDraft.summaryModel || '', pickModel),
          summaryDropdown('effort', '思考深度', effortChoices, summaryDraft.summaryEffort || '', pickEffort),
          summaryDropdown(
            'phase-model',
            '章节分块模型（高思考）',
            phaseModelOptions,
            summaryDraft.phaseModel || '',
            pickPhaseModel,
          ),
          h(
            'label',
            { className: 'fm-wm-summary-field fm-wm-summary-field-tokens' },
            h(
              'span',
              { className: 'fm-wm-summary-label' },
              '最大输出 Token（' + AI_SUMMARY_MAX_TOKENS.min + '–' + AI_SUMMARY_MAX_TOKENS.max + '）',
            ),
            h('input', {
              type: 'number',
              className: 'fm-wm-summary-input',
              'data-fm-wm-summary-max-tokens': '1',
              min: AI_SUMMARY_MAX_TOKENS.min,
              max: AI_SUMMARY_MAX_TOKENS.max,
              step: 50,
              value: summaryDraft.summaryMaxTokens,
              onChange: (event) => {
                setSummaryDraft((prev) => Object.assign({}, prev, { summaryMaxTokens: event.target.value }))
              },
            }),
          ),
          h(
            'label',
            { className: 'fm-wm-summary-field fm-wm-summary-field-streams' },
            h(
              'span',
              { className: 'fm-wm-summary-label' },
              '预览实时流上限（' + AI_PREVIEW_MAX_LIVE_STREAMS.min + '–' + AI_PREVIEW_MAX_LIVE_STREAMS.max + '）',
            ),
            h('input', {
              type: 'number',
              className: 'fm-wm-summary-input',
              'data-fm-wm-preview-max-streams': '1',
              min: AI_PREVIEW_MAX_LIVE_STREAMS.min,
              max: AI_PREVIEW_MAX_LIVE_STREAMS.max,
              step: 1,
              value:
                summaryDraft.previewMaxLiveStreams !== undefined
                  ? summaryDraft.previewMaxLiveStreams
                  : AI_PREVIEW_MAX_LIVE_STREAMS.default,
              onChange: (event) => {
                setSummaryDraft((prev) => Object.assign({}, prev, { previewMaxLiveStreams: event.target.value }))
              },
            }),
          ),
        ),
        h(
          'label',
          { className: 'fm-wm-summary-field fm-wm-summary-field-prompt' },
          h('span', { className: 'fm-wm-summary-label' }, '概括提示词（留空使用默认提示词）'),
          h('textarea', {
            className: 'fm-wm-summary-textarea',
            'data-fm-wm-summary-prompt': '1',
            rows: 4,
            placeholder: DEFAULT_CARD_SUMMARY_PROMPT,
            value: summaryDraft.summaryPrompt || '',
            onChange: (event) => {
              setSummaryDraft((prev) => Object.assign({}, prev, { summaryPrompt: event.target.value }))
            },
          }),
        ),
        h(
          'div',
          { className: 'fm-wm-summary-settings-row fm-wm-internal-ws-row' },
          h(
            'label',
            { className: 'fm-wm-toggle' },
            h('input', {
              type: 'checkbox',
              checked: summaryDraft.showInternalWorkspaces === true,
              'data-fm-wm-show-internal': '1',
              onChange: (event) => {
                const enabled = Boolean(event.target.checked)
                setSummaryDraft((prev) => Object.assign({}, prev, { showInternalWorkspaces: enabled }))
                commitAiSummarySettings({ showInternalWorkspaces: enabled })
              },
            }),
            h('span', { className: 'fm-wm-summary-settings-title' }, '显示内部系统工作区'),
          ),
          onScanOrphanSessions || onCleanupDisposableSessions
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'fm-wm-btn',
                  'data-fm-wm-cleanup-disposable': '1',
                  disabled: Boolean(orphanPatrol && orphanPatrol.scanning),
                  title:
                    '巡查孤儿子智能体、孤儿顺便提问，以及超出最近 3 条排障保留限额的面包机/棱镜残留会话，列表确认后移入回收站',
                  onClick: () => {
                    if (!onScanOrphanSessions) {
                      if (onCleanupDisposableSessions) onCleanupDisposableSessions()
                      return
                    }
                    setSummarySettingsOpen(false)
                    const scanToken = (orphanScanTokenRef.current += 1)
                    setOrphanPatrol({
                      open: true,
                      scanToken,
                      scanning: true,
                      submitting: false,
                      error: '',
                      items: [],
                      selectedIds: [],
                      counts: null,
                      retainedCounts: null,
                    })
                    Promise.resolve(onScanOrphanSessions())
                      .then((res) => {
                        if (!res || res.ok === false) {
                          setOrphanPatrol((prev) =>
                            prev && prev.open && prev.scanToken === scanToken
                              ? Object.assign({}, prev, {
                                  scanning: false,
                                  submitting: false,
                                  error: (res && res.error) || '巡查孤儿会话失败',
                                  items: [],
                                  selectedIds: [],
                                  counts: null,
                                  retainedCounts: null,
                                })
                              : prev,
                          )
                          return
                        }
                        const found = Array.isArray(res.items) ? res.items : []
                        setOrphanPatrol((prev) =>
                          prev && prev.open && prev.scanToken === scanToken
                            ? Object.assign({}, prev, {
                                scanning: false,
                                submitting: false,
                                error: '',
                                items: found,
                                selectedIds: found.map((it) => it && it.sessionId).filter(Boolean),
                                counts: res.counts || null,
                                retainedCounts: res.retainedCounts || null,
                              })
                            : prev,
                        )
                      })
                      .catch((error) => {
                        setOrphanPatrol((prev) =>
                          prev && prev.open && prev.scanToken === scanToken
                            ? Object.assign({}, prev, {
                                scanning: false,
                                submitting: false,
                                error: String((error && error.message) || error || '巡查孤儿会话失败'),
                                items: [],
                                selectedIds: [],
                                counts: null,
                                retainedCounts: null,
                              })
                            : prev,
                        )
                      })
                  },
                },
                orphanPatrol && orphanPatrol.scanning ? '巡查中…' : '🧹 巡查清理孤儿会话…',
              )
            : null,
          onOpenUsageLedger
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'fm-wm-btn',
                  'data-fm-wm-open-usage-ledger': '1',
                  title: '查看全局精简、搜索与后台摘要的 Token 消耗与重试诊断账本',
                  onClick: () => {
                    setSummarySettingsOpen(false)
                    onOpenUsageLedger({ initialKind: 'all' })
                  },
                },
                '📊 Token 消耗账本…',
              )
            : null,
        ),
        h(
          'div',
          { className: 'fm-wm-summary-settings-actions' },
          h(
            'button',
            {
              type: 'button',
              className: 'fm-wm-btn',
              'data-fm-wm-summary-reset-prompt': '1',
              onClick: () => {
                setSummaryDraft((prev) =>
                  Object.assign({}, prev, {
                    summaryPrompt: '',
                    summaryMaxTokens: AI_SUMMARY_MAX_TOKENS.default,
                    previewMaxLiveStreams: AI_PREVIEW_MAX_LIVE_STREAMS.default,
                  }),
                )
              },
            },
            '恢复默认',
          ),
          h('span', { className: 'fm-spacer' }),
          h(
            'button',
            {
              type: 'button',
              className: 'fm-wm-btn',
              'data-fm-wm-summary-close': '1',
              onClick: () => setSummarySettingsOpen(false),
            },
            '关闭',
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'fm-wm-btn fm-wm-summary-save-btn',
              'data-fm-wm-summary-save': '1',
              onClick: () => {
                const parsedTokens = clampAiSummaryMaxTokens(Number(summaryDraft.summaryMaxTokens))
                const parsedStreams = clampPreviewMaxLiveStreams(Number(summaryDraft.previewMaxLiveStreams))
                const nextPatch = {
                  summaryEnabled: summaryDraft.summaryEnabled !== false,
                  summaryModel: String(summaryDraft.summaryModel || '').trim(),
                  summaryEffort: String(summaryDraft.summaryEffort || '').trim(),
                  phaseModel: String(summaryDraft.phaseModel || '').trim(),
                  summaryMaxTokens: parsedTokens,
                  summaryPrompt: String(summaryDraft.summaryPrompt || ''),
                  previewMaxLiveStreams: parsedStreams,
                  showInternalWorkspaces: summaryDraft.showInternalWorkspaces === true,
                }
                setSummaryDraft((prev) => Object.assign({}, prev, nextPatch))
                commitAiSummarySettings(nextPatch)
                setSummarySettingsOpen(false)
              },
            },
            '保存',
          ),
        ),
      )
    }

    function renderToolbar() {
      const modes = ['grid', 'list', 'card']
      const hasSelection = selectedIds.length > 0
      const hasSessionSelection = splitSelectionKeys(selectedIds).sessionIds.length > 0
      return h(
        'div',
        { className: 'fm-wm-toolbar', 'data-fm-wm-toolbar': '1' },
        h(
          'div',
          { className: 'fm-wm-modes', role: 'group', 'aria-label': '视图模式' },
          modes.map((key) =>
            h(
              'button',
              {
                key,
                type: 'button',
                className: 'fm-wm-mode-btn' + (mode === key ? ' on' : ''),
                'data-fm-wm-mode-btn': key,
                'aria-pressed': mode === key ? 'true' : 'false',
                title: '切换到' + WM_MODE_LABELS[key] + '视图',
                onClick: () => props.onViewChange({ viewMode: key }),
              },
              WM_MODE_LABELS[key],
            ),
          ),
        ),
        mode === 'card'
          ? h(
              'button',
              {
                type: 'button',
                className: 'fm-wm-btn fm-wm-size-toggle' + (sizeBarOpen ? ' on' : ''),
                'data-fm-wm-card-size-toggle': '1',
                'aria-pressed': sizeBarOpen ? 'true' : 'false',
                title: '显示拖拽条调整卡片大小（100%–200%）',
                onClick: () => setSizeBarOpen((value) => !value),
              },
              '卡片大小',
            )
          : null,
        h(
          'button',
          {
            type: 'button',
            className: 'fm-wm-btn fm-wm-summary-settings-btn' + (summarySettingsOpen ? ' on' : ''),
            'data-fm-wm-summary-settings-btn': '1',
            'aria-pressed': summarySettingsOpen ? 'true' : 'false',
            'aria-label': '工作区总管设置',
            title: 'AI 概括与预览实时流设置',
            onClick: (event) => {
              event.stopPropagation()
              setSummarySettingsOpen((value) => !value)
            },
          },
          '⚙️',
        ),
        h('input', {
          type: 'search',
          className: 'fm-wm-search',
          'data-fm-wm-search': '1',
          'aria-label': '搜索工作区',
          placeholder: '搜索工作区',
          value: props.query || '',
          onPointerDown: (event) => event.stopPropagation(),
          onClick: (event) => event.stopPropagation(),
          onChange: (event) => props.onQueryChange(event.target.value),
        }),
        (() => {
          const currentFilter = FILTER_LABELS[props.filter] ? props.filter : 'all'
          return h(
            'div',
            {
              className: 'fm-wm-filter-wrap',
              'data-fm-wm-filter-wrap': '1',
              onPointerDown: (event) => {
                if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
              },
              onClick: (event) => {
                if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
              },
            },
            h(
              'button',
              {
                type: 'button',
                className: 'fm-wm-filter' + (filterMenuOpen ? ' open' : ''),
                'data-fm-wm-filter': '1',
                'data-fm-wm-filter-current': currentFilter,
                value: currentFilter,
                'aria-label': '筛选工作区',
                'aria-haspopup': 'menu',
                'aria-expanded': filterMenuOpen ? 'true' : 'false',
                title: '筛选工作区',
                onPointerDown: (event) => {
                  if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
                },
                onClick: (event) => {
                  if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
                  setSortMenuOpen(false)
                  setSummaryMenuOpen(null)
                  setFilterMenuOpen((value) => !value)
                },
                onChange: (event) => {
                  const nextFilter = event && event.target ? event.target.value : ''
                  if (!nextFilter) return
                  props.onViewChange({ filter: nextFilter })
                },
              },
              FILTER_LABELS[currentFilter],
            ),
            filterMenuOpen
              ? h(
                  'div',
                  {
                    className: 'fm-wm-col-menu fm-wm-filter-menu',
                    'data-fm-wm-filter-menu': '1',
                    role: 'menu',
                    'aria-label': '筛选工作区状态',
                    onPointerDown: (event) => {
                      if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
                    },
                    onClick: (event) => {
                      if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
                    },
                  },
                  WORKSPACE_FILTERS.map((key) => {
                    const isCurrent = key === currentFilter
                    return h(
                      'button',
                      {
                        key,
                        type: 'button',
                        role: 'menuitemradio',
                        className: 'fm-wm-col-menu-item fm-wm-filter-menu-item' + (isCurrent ? ' on' : ''),
                        'data-fm-wm-filter-option': key,
                        'aria-checked': isCurrent ? 'true' : 'false',
                        onPointerDown: (event) => {
                          if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
                        },
                        onClick: (event) => {
                          if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
                          props.onViewChange({ filter: key })
                          setFilterMenuOpen(false)
                        },
                      },
                      (isCurrent ? '✓ ' : '　') + FILTER_LABELS[key],
                    )
                  }),
                )
              : null,
          )
        })(),
        (() => {
          const currentSortKey = props.sort || 'updatedAt'
          const currentSortDir = props.sortDir === 'asc' ? 'asc' : 'desc'
          const sortableColumns = WORKSPACE_COLUMN_DEFS.filter((column) => column.sortable)
          const currentSortCol = sortableColumns.find((column) => column.key === currentSortKey)
          const dirSymbol = currentSortDir === 'asc' ? '↑' : '↓'
          return h(
            'div',
            {
              className: 'fm-wm-sort-wrap',
              'data-fm-wm-sort-wrap': '1',
              onPointerDown: (event) => {
                if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
              },
              onClick: (event) => {
                if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
              },
            },
            h(
              'button',
              {
                type: 'button',
                className: 'fm-wm-sort' + (sortMenuOpen ? ' open' : ''),
                'data-fm-wm-sort-select': '1',
                'data-fm-wm-sort-current': currentSortKey,
                'data-fm-wm-sort-dir': currentSortDir,
                value: currentSortKey,
                'aria-label': '排序工作区',
                'aria-haspopup': 'menu',
                'aria-expanded': sortMenuOpen ? 'true' : 'false',
                title: '按列表统计排序（三个视图共用，再次点击当前项切换正反序）',
                onPointerDown: (event) => {
                  if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
                },
                onClick: (event) => {
                  if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
                  setFilterMenuOpen(false)
                  setSummaryMenuOpen(null)
                  setSortMenuOpen((value) => !value)
                },
                onChange: (event) => {
                  const nextSort = event && event.target ? event.target.value : ''
                  if (!nextSort) return
                  if (nextSort === currentSortKey) {
                    props.onViewChange({
                      sort: currentSortKey,
                      sortDir: currentSortDir === 'asc' ? 'desc' : 'asc',
                    })
                  } else {
                    props.onViewChange({ sort: nextSort, sortDir: defaultSortDir(nextSort) })
                  }
                },
              },
              (currentSortCol ? currentSortCol.label : currentSortKey) + ' ' + dirSymbol,
            ),
            sortMenuOpen
              ? h(
                  'div',
                  {
                    className: 'fm-wm-col-menu fm-wm-sort-menu',
                    'data-fm-wm-sort-menu': '1',
                    role: 'menu',
                    'aria-label': '选择排序字段与方向',
                    onPointerDown: (event) => {
                      if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
                    },
                    onClick: (event) => {
                      if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
                    },
                  },
                  sortableColumns.map((column) => {
                    const isCurrent = column.key === currentSortKey
                    return h(
                      'button',
                      {
                        key: column.key,
                        type: 'button',
                        role: 'menuitemradio',
                        className: 'fm-wm-col-menu-item fm-wm-sort-menu-item' + (isCurrent ? ' on' : ''),
                        'data-fm-wm-sort-option': column.key,
                        'aria-checked': isCurrent ? 'true' : 'false',
                        onPointerDown: (event) => {
                          if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
                        },
                        onClick: (event) => {
                          if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
                          if (isCurrent) {
                            props.onViewChange({
                              sort: column.key,
                              sortDir: currentSortDir === 'asc' ? 'desc' : 'asc',
                            })
                          } else {
                            props.onViewChange({
                              sort: column.key,
                              sortDir: defaultSortDir(column.key),
                            })
                          }
                          setSortMenuOpen(false)
                        },
                      },
                      h('span', null, (isCurrent ? '✓ ' : '　') + column.label),
                      isCurrent ? h('span', { className: 'fm-wm-sort-option-dir' }, dirSymbol) : null,
                    )
                  }),
                )
              : null,
          )
        })(),
        h(
          'label',
          {
            className: 'fm-wm-toggle',
            title: '统计是否包含已归档会话（默认不包含）',
          },
          h('input', {
            type: 'checkbox',
            checked: includeArchived,
            'data-fm-wm-archive-toggle': '1',
            onChange: () => props.onViewChange({ includeArchived: !includeArchived }),
          }),
          h('span', null, '包含已归档'),
        ),
        // Always keep fixed-width selection group mounted inside the toolbar so
        // toggling between 0 and N selected items never adds width, wraps to a
        // new line, or shifts `.fm-wm-content` vertical offset on release.
        h(
          'div',
          {
            className: 'fm-wm-sel-group' + (hasSelection ? ' is-active' : ''),
            'data-fm-wm-sel-group': '1',
          },
          h(
            'span',
            {
              className: 'fm-wm-selected' + (hasSelection ? '' : ' is-empty'),
              'data-fm-wm-selected-count': '1',
            },
            '已选 ' + selectedIds.length,
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'fm-wm-btn fm-wm-danger',
              'data-fm-wm-bulk-delete': '1',
              disabled: !hasSelection,
              'aria-disabled': hasSelection ? 'false' : 'true',
              title: !hasSelection
                ? '先选中工作区或会话即可批量删除'
                : hasSessionSelection
                  ? '删除选中的工作区并归档选中的普通会话（子智能体不参与）'
                  : '删除选中的工作区（磁盘文件不删除）',
              onClick: () => {
                if (hasSelection) requestDeleteSelection()
              },
            },
            !hasSelection
              ? '删除选中'
              : (hasSessionSelection ? '删除/归档选中 (' : '删除选中 (') + selectedIds.length + ')',
          ),
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'fm-wm-btn',
            'data-fm-wm-action': 'refresh',
            title: '立即刷新统计',
            onClick: () => {
              source.refresh().catch(() => {})
            },
          },
          '刷新',
        ),
      )
    }

    function renderHeaderCell(key) {
      const column = columnDef(key)
      if (!column) return null
      const active = props.sort === key
      const drop = columnDrag && columnDrag.over === key ? columnDrag.position : null
      const headerContent = []
      if (key === 'name') {
        const anyExpanded = expandedIds.size > 0
        headerContent.push(
          h(
            'button',
            {
              key: 'expand-all',
              type: 'button',
              className: 'fm-wm-expand-all' + (anyExpanded ? ' open' : ''),
              'data-fm-wm-expand-all': '1',
              'aria-expanded': anyExpanded ? 'true' : 'false',
              title: anyExpanded ? '折叠全部会话行' : '展开全部可见工作区的会话行',
              draggable: false,
              onPointerDown: (event) => event.stopPropagation(),
              onClick: (event) => toggleExpandAll(event),
            },
            anyExpanded ? '▾' : '▸',
          ),
        )
      }
      if (column.sortable) {
        const direction = active ? (props.sortDir === 'asc' ? 'asc' : 'desc') : defaultSortDir(key)
        headerContent.push(
          h(
            'button',
            {
              key: 'sort',
              type: 'button',
              className: 'fm-wm-list-col' + (active ? ' active' : ''),
              'data-fm-wm-sort': key,
              'aria-sort': active ? (props.sortDir === 'asc' ? 'ascending' : 'descending') : 'none',
              title: '按' + column.label + (active && props.sortDir === 'asc' ? '降序' : '排序'),
              onPointerDown: (event) => event.stopPropagation(),
              onClick: () => {
                const nextDir = active ? (props.sortDir === 'asc' ? 'desc' : 'asc') : direction
                props.onViewChange({ sort: key, sortDir: nextDir })
              },
            },
            column.label + (active ? (props.sortDir === 'asc' ? ' ▲' : ' ▼') : ''),
          ),
        )
      } else {
        headerContent.push(
          h(
            'span',
            {
              key: 'static',
              className: 'fm-wm-list-col fm-wm-list-col-static',
              'data-fm-wm-list-col-static': key,
            },
            column.label,
          ),
        )
      }
      return h(
        'div',
        {
          key,
          className: 'fm-wm-list-col-wrap' + (active ? ' active' : '') + (drop ? ' drop-' + drop : ''),
          'data-fm-wm-list-col': key,
          'data-fm-wm-col-drop': drop || null,
          'data-fm-wm-col-dragging': columnDrag && columnDrag.key === key ? '1' : null,
          draggable: true,
          title: '拖动表头调整列顺序；右键显示/隐藏列',
          onDragStart: (event) => startColumnDrag(event, key),
          onDragOver: (event) => dragColumnOver(event, key),
          onDrop: (event) => dropColumn(event, key),
          onDragEnd: endColumnDrag,
          onContextMenu: openColumnMenu,
          onPointerDown: (event) => event.stopPropagation(),
        },
        h('div', { className: 'fm-wm-col-head-inner' }, headerContent),
        h('span', {
          key: 'resizer',
          className: 'fm-wm-col-resizer',
          'data-fm-wm-col-resizer': key,
          title: '拖动调整列宽',
          onPointerDown: (event) => startColumnResize(event, key),
        }),
      )
    }

    function renderColumnMenu() {
      if (!columnMenu) return null
      return h(
        'div',
        {
          className: 'fm-wm-col-menu',
          'data-fm-wm-col-menu': '1',
          role: 'menu',
          'aria-label': '显示或隐藏列',
          style: { left: columnMenu.x + 'px', top: columnMenu.y + 'px' },
          onPointerDown: (event) => event.stopPropagation(),
          onClick: (event) => event.stopPropagation(),
          onContextMenu: (event) => {
            event.preventDefault()
            event.stopPropagation()
          },
        },
        h('div', { className: 'fm-wm-col-menu-title' }, '显示列'),
        WORKSPACE_COLUMN_DEFS.map((column) => {
          const visible = isColumnVisible(columnState, column.key)
          return h(
            'button',
            {
              key: column.key,
              type: 'button',
              role: 'menuitemcheckbox',
              className: 'fm-wm-col-menu-item' + (visible ? ' on' : ''),
              'data-fm-wm-col-toggle': column.key,
              'data-fm-wm-col-hidden': visible ? '0' : '1',
              'aria-checked': visible ? 'true' : 'false',
              disabled: column.critical,
              title: column.critical
                ? '关键列不能隐藏'
                : visible
                  ? '隐藏「' + column.label + '」'
                  : '显示「' + column.label + '」',
              onPointerDown: (event) => event.stopPropagation(),
              onClick: (event) => {
                event.stopPropagation()
                if (column.critical) return
                setColumnState((prev) => toggleColumn(prev, column.key))
              },
            },
            (visible ? '✓ ' : '　') + column.label,
          )
        }),
      )
    }

    const items = layout.items.map((item, index) => {
      if (mode === 'grid') return renderGridItem(item, index)
      if (mode === 'list') {
        if (item.kind === 'workspace') return renderWorkspaceRow(item, index)
        if (item.kind === 'session') return renderSessionRow(item, index)
        return renderSessionNote(item, index)
      }
      return renderCard(item, index)
    })

    const empty = emptyState()
    const spacerStyle =
      mode === 'list'
        ? {
            position: 'relative',
            height: Math.max(0, layout.totalHeight) + 'px',
            width: '100%',
            minWidth: listMinWidth + 'px',
          }
        : {
            position: 'relative',
            height: Math.max(0, layout.totalHeight) + 'px',
            width: '100%',
          }
    // The List header lives INSIDE the scrolling content and is position:sticky
    // only on the block axis. Header and rows therefore share one horizontal
    // scroll position, one width and one column-template source. Vertical
    // scrolling moves the rows under the pinned header.
    const listHeader =
      mode === 'list'
        ? h(
            'div',
            {
              className: 'fm-wm-list-head',
              'data-fm-wm-list-head': '1',
              style: { gridTemplateColumns: gridTemplate, minWidth: listMinWidth + 'px' },
              onPointerDown: (event) => event.stopPropagation(),
              onClick: (event) => event.stopPropagation(),
            },
            visibleKeys.map(renderHeaderCell),
          )
        : null

    return h(
      'div',
      {
        className: 'fm-wm-supervisor',
        'data-fm-wm-supervisor': '1',
        'data-fm-wm-mode': mode,
        // Kept on the root so tests/tools can see which file provider filled the
        // cards (M9.3: latest-mtime, M9.6 may swap in a heat provider).
        'data-fm-wm-provider': dataset.provider || 'latest-mtime',
        'data-fm-wm-columns': visibleKeys.join(','),
      },
      renderToolbar(),
      renderNotes(),
      renderSizeBar(),
      renderSummarySettingsPanel(),
      h(
        'div',
        {
          className: 'fm-wm-content fm-wm-content-' + mode,
          'data-fm-wm-content': '1',
          'data-fm-wm-content-mode': mode,
          ref: contentRef,
          onScroll: onContentScroll,
          onPointerDown: onContentPointerDown,
          onClick: onContentClick,
          onContextMenu: onContentContextMenu,
        },
        listHeader,
        empty ||
          h(
            'div',
            {
              className: 'fm-wm-spacer',
              'data-fm-wm-spacer': '1',
              style: spacerStyle,
            },
            items,
          ),
      ),
      renderColumnMenu(),
      orphanPatrol && orphanPatrol.open
        ? (function renderOrphanPatrolModal() {
            const itemsList = Array.isArray(orphanPatrol.items) ? orphanPatrol.items : []
            const selectedSet = new Set(Array.isArray(orphanPatrol.selectedIds) ? orphanPatrol.selectedIds : [])
            const allSelected = itemsList.length > 0 && selectedSet.size === itemsList.length
            const selectedItems = itemsList.filter((it) => it && selectedSet.has(it.sessionId))
            const retained = orphanPatrol.retainedCounts || null
            const closePatrol = () => {
              if (orphanPatrol.submitting) return
              orphanScanTokenRef.current += 1
              setOrphanPatrol(null)
            }
            const toggleOne = (sid) => {
              setOrphanPatrol((prev) => {
                if (!prev || prev.submitting) return prev
                const cur = new Set(Array.isArray(prev.selectedIds) ? prev.selectedIds : [])
                if (cur.has(sid)) cur.delete(sid)
                else cur.add(sid)
                return Object.assign({}, prev, { selectedIds: Array.from(cur) })
              })
            }
            const toggleAll = () => {
              setOrphanPatrol((prev) => {
                if (!prev || prev.submitting) return prev
                const listAll = Array.isArray(prev.items) ? prev.items : []
                const nextIds =
                  Array.isArray(prev.selectedIds) && prev.selectedIds.length === listAll.length
                    ? []
                    : listAll.map((it) => it && it.sessionId).filter(Boolean)
                return Object.assign({}, prev, { selectedIds: nextIds })
              })
            }
            const confirmTrash = () => {
              if (!onTrashOrphanSessions || selectedItems.length === 0 || orphanPatrol.submitting) return
              setOrphanPatrol((prev) => (prev ? Object.assign({}, prev, { submitting: true, error: '' }) : prev))
              Promise.resolve(onTrashOrphanSessions(selectedItems))
                .then((res) => {
                  const failedList = res && Array.isArray(res.failed) ? res.failed : []
                  const doneIds = new Set(
                    (res && Array.isArray(res.done) ? res.done : []).map((d) => d && d.sessionId).filter(Boolean),
                  )
                  if (res && res.ok !== false && failedList.length === 0) {
                    setOrphanPatrol(null)
                    return
                  }
                  const firstErr =
                    (res && res.error) || (failedList[0] && failedList[0].error) || '部分会话移入回收站失败'
                  const errMsg =
                    failedList.length > 0 && doneIds.size > 0
                      ? `已移入 ${doneIds.size} 条，另有 ${failedList.length} 条失败：${firstErr}`
                      : failedList.length > 0
                        ? `${failedList.length} 条会话移入回收站失败：${firstErr}`
                        : firstErr
                  setOrphanPatrol((prev) => {
                    if (!prev) return prev
                    const remainingItems =
                      doneIds.size > 0
                        ? (Array.isArray(prev.items) ? prev.items : []).filter((it) => it && !doneIds.has(it.sessionId))
                        : Array.isArray(prev.items)
                          ? prev.items
                          : []
                    const remainingSelected =
                      doneIds.size > 0
                        ? (Array.isArray(prev.selectedIds) ? prev.selectedIds : []).filter((id) => !doneIds.has(id))
                        : Array.isArray(prev.selectedIds)
                          ? prev.selectedIds
                          : []
                    return Object.assign({}, prev, {
                      submitting: false,
                      error: errMsg,
                      items: remainingItems,
                      selectedIds: remainingSelected,
                    })
                  })
                })
                .catch((error) => {
                  setOrphanPatrol((prev) =>
                    prev
                      ? Object.assign({}, prev, {
                          submitting: false,
                          error: String((error && error.message) || error || '移入回收站失败'),
                        })
                      : prev,
                  )
                })
            }
            return h(
              'div',
              {
                className: 'fm-orphan-patrol-backdrop',
                'data-fm-orphan-patrol-modal': '1',
                role: 'dialog',
                'aria-modal': 'true',
                'aria-label': '孤儿会话巡查结果',
                onPointerDown: (event) => {
                  if (event && event.target === event.currentTarget) closePatrol()
                },
                onKeyDown: (event) => {
                  if (event && event.key === 'Escape') closePatrol()
                },
              },
              h(
                'div',
                {
                  className: 'fm-orphan-patrol-card',
                  onPointerDown: (event) => event.stopPropagation(),
                },
                h(
                  'div',
                  { className: 'fm-orphan-patrol-head' },
                  h(
                    'div',
                    { className: 'fm-orphan-patrol-head-text' },
                    h('span', { className: 'fm-orphan-patrol-title' }, '孤儿会话巡查'),
                    h(
                      'span',
                      { className: 'fm-orphan-patrol-sub' },
                      orphanPatrol.scanning
                        ? '正在扫描残留子智能体、孤儿顺便提问及面包机/棱镜超额会话…'
                        : itemsList.length > 0
                          ? `共发现 ${itemsList.length} 条异常/超额残留会话，确认后将安全移入会话回收站`
                          : '工作区与会话状态整洁，未发现需要回收的孤儿或超额残留会话',
                    ),
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'fm-wm-btn fm-orphan-patrol-close',
                      disabled: Boolean(orphanPatrol.submitting),
                      'aria-label': '关闭巡查弹窗',
                      onClick: closePatrol,
                    },
                    '✕',
                  ),
                ),
                retained && !orphanPatrol.scanning
                  ? h(
                      'div',
                      { className: 'fm-orphan-patrol-note' },
                      `已自动保留排障归档：面包机 ${retained.toasterArchivedKept || 0} 条 · 棱镜 ${retained.prismArchivedKept || 0} 条（各保留最近 3 条）`,
                    )
                  : null,
                orphanPatrol.error ? h('div', { className: 'fm-orphan-patrol-error' }, orphanPatrol.error) : null,
                orphanPatrol.scanning
                  ? h('div', { className: 'fm-orphan-patrol-empty' }, '正在巡查全部会话与工作区归属…')
                  : itemsList.length === 0
                    ? h(
                        'div',
                        { className: 'fm-orphan-patrol-empty', 'data-fm-orphan-patrol-empty': '1' },
                        '当前没有可移入回收站的孤儿或残留会话。',
                      )
                    : h(
                        'div',
                        { className: 'fm-orphan-patrol-list-wrap' },
                        h(
                          'div',
                          { className: 'fm-orphan-patrol-bar' },
                          h(
                            'label',
                            { className: 'fm-orphan-patrol-check-all' },
                            h('input', {
                              type: 'checkbox',
                              checked: allSelected,
                              disabled: Boolean(orphanPatrol.submitting),
                              'data-fm-orphan-select-all': '1',
                              onChange: toggleAll,
                            }),
                            h('span', null, allSelected ? '取消全选' : '全选'),
                          ),
                          h(
                            'span',
                            { className: 'fm-orphan-patrol-sel-count' },
                            `已选 ${selectedItems.length} / ${itemsList.length} 项`,
                          ),
                        ),
                        h(
                          'div',
                          { className: 'fm-orphan-patrol-list', role: 'list' },
                          itemsList.map((it) => {
                            const checked = selectedSet.has(it.sessionId)
                            const sidShort =
                              it.sessionId && it.sessionId.length > 16 ? it.sessionId.slice(0, 14) + '…' : it.sessionId
                            return h(
                              'label',
                              {
                                key: it.sessionId,
                                className: 'fm-orphan-patrol-row' + (checked ? ' is-selected' : ''),
                                'data-fm-orphan-row': it.sessionId,
                                'data-orphan-kind': it.orphanKind,
                              },
                              h('input', {
                                type: 'checkbox',
                                checked,
                                disabled: Boolean(orphanPatrol.submitting),
                                onChange: () => toggleOne(it.sessionId),
                              }),
                              h(
                                'div',
                                { className: 'fm-orphan-patrol-row-main' },
                                h(
                                  'div',
                                  { className: 'fm-orphan-patrol-row-top' },
                                  h(
                                    'span',
                                    { className: 'fm-orphan-patrol-pill is-' + it.orphanKind },
                                    it.orphanLabel || it.orphanKind,
                                  ),
                                  h(
                                    'span',
                                    { className: 'fm-orphan-patrol-row-title', title: it.title || it.sessionId },
                                    it.title || it.sessionId,
                                  ),
                                  h('span', { className: 'fm-orphan-patrol-row-id', title: it.sessionId }, sidShort),
                                ),
                                h(
                                  'div',
                                  { className: 'fm-orphan-patrol-row-reason', title: it.orphanReason },
                                  '原因：' + (it.orphanReason || '孤儿或异常残留会话'),
                                ),
                                it.workspacePath
                                  ? h(
                                      'div',
                                      { className: 'fm-orphan-patrol-row-path', title: it.workspacePath },
                                      it.workspacePath,
                                    )
                                  : null,
                              ),
                            )
                          }),
                        ),
                      ),
                h(
                  'div',
                  { className: 'fm-orphan-patrol-foot' },
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'fm-wm-btn',
                      'data-fm-orphan-cancel': '1',
                      disabled: Boolean(orphanPatrol.submitting),
                      onClick: closePatrol,
                    },
                    itemsList.length > 0 ? '取消' : '关闭',
                  ),
                  itemsList.length > 0
                    ? h(
                        'button',
                        {
                          type: 'button',
                          className: 'fm-wm-btn fm-orphan-patrol-confirm',
                          'data-fm-orphan-confirm': '1',
                          disabled:
                            Boolean(orphanPatrol.scanning || orphanPatrol.submitting) || selectedItems.length === 0,
                          onClick: confirmTrash,
                        },
                        orphanPatrol.submitting ? '正在移入回收站…' : `移入回收站 (${selectedItems.length})`,
                      )
                    : null,
                ),
              ),
            )
          })()
        : null,
    )
  }

  return {
    SupervisorView,
    consumeEscape: () => (escapeHook ? escapeHook() === true : false),
    hasBlockingModal: () => (blockingModalHook ? blockingModalHook() === true : false),
  }
}

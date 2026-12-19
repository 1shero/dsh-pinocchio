/**
 * Pluggable workspace-manager shell (M9.1 boundary) with the M9.3 supervisor.
 *
 * This file owns only the shell: open/close, the three-column layout, the
 * draggable splitters, width memory and the child content slot. The centre
 * content is the M9.3 workspace supervisor (Grid / List / Card view) rendered
 * as the slot's *fallback*: an external Client plugin can still replace it
 * through `pinocchio.workspace-manager`, and disposing that plugin falls
 * back to the supervisor without losing the rest of the panel.
 *
 * Manager-only state (selection, view mode, sort, filter, query, archived
 * scope) stays inside this component; nothing here writes `panelState`.
 */
import {
  COLUMN_MINS,
  DEFAULT_SHARES,
  columnWidths,
  dragColumnPair,
  loadShares,
  saveShares,
  sharesFromWidths,
} from './workspace-manager-widths.js'
import {
  loadWorkspaceManagerState,
  loadWorkspaceManagerTheme,
  sanitizeWorkspaceManagerTheme,
  saveWorkspaceManagerState,
} from './workspace-manager-state.js'
import {
  WORKSPACE_SORT_KEYS,
  defaultSortDir,
  parseSelectionKey,
  splitSelectionKeys,
} from './workspace-manager-model.js'
import { createWorkspaceSupervisorView } from './workspace-manager-view.js'
import { createWorkspacePreview } from './workspace-preview.js'
import { createSupervisorPanel } from './workspace-supervisor-panel.js'
import { mergeSupervisorRefs, normalizeSupervisorRef } from './workspace-supervisor-model.js'
import { createWorkspaceScheduleView } from './workspace-schedule-view.js'
import { loadWorkspaceScheduleUi, saveWorkspaceScheduleUi } from './workspace-schedule-state.js'
import { renderScheduleIcon, useSlidingThumb } from './workspace-schedule-kit.js'

/**
 * Frozen child-slot prop shape (also asserted by the Node smoke test).
 * M9.3 extends the M9.1 shape additively: `selectedIds`/`sortDir`/
 * `includeArchived` plus the selection and bulk-delete callbacks. Existing keys
 * keep their meaning, so an M9.1-era slot occupant still works.
 */
export const WORKSPACE_MANAGER_SLOT_PROPS = Object.freeze([
  'workspaces',
  'selectedId',
  'selectedIds',
  'viewMode',
  'sort',
  'sortDir',
  'filter',
  'query',
  'includeArchived',
  'cardScale',
  'refreshToken',
  'onSelect',
  'onOpen',
  'onAction',
  'onViewChange',
  'onQueryChange',
  'onSelectionChange',
  'onToggleArchived',
  'onDeleteSelected',
  'onDeleteSelection',
])

export const WORKSPACE_MANAGER_SLOT = 'pinocchio.workspace-manager'
export const WORKSPACE_SUPERVISOR_SLOT = 'pinocchio.workspace-manager.ai'

const MAX_SELECTION = 500

function pathKey(value) {
  return String(value || '')
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase()
}

function mapGet(collection, key) {
  if (!collection || !key) return null
  if (typeof collection.get === 'function') return collection.get(key) || null
  return Object.prototype.hasOwnProperty.call(collection, key) ? collection[key] || null : null
}

function findWorkspaceById(wsId, workspaces, snapshot) {
  const id = wsId === undefined || wsId === null ? '' : String(wsId)
  if (!id) return null
  const found = (Array.isArray(workspaces) ? workspaces : []).find((item) => item && String(item.id) === id)
  if (found) return found
  const fxList =
    snapshot && snapshot.wmFixture && snapshot.wmFixture.metrics && Array.isArray(snapshot.wmFixture.metrics.workspaces)
      ? snapshot.wmFixture.metrics.workspaces
      : []
  const fxFound = fxList.find((item) => item && String(item.id) === id)
  if (fxFound) return { id: String(fxFound.id), path: String(fxFound.path || ''), title: String(fxFound.title || '') }
  return null
}

function findWorkspaceByPath(cwd, workspaces, snapshot) {
  const targetPath = pathKey(cwd)
  if (!targetPath) return null
  const found = (Array.isArray(workspaces) ? workspaces : []).find((item) => item && pathKey(item.path) === targetPath)
  if (found) return found
  const fxList =
    snapshot && snapshot.wmFixture && snapshot.wmFixture.metrics && Array.isArray(snapshot.wmFixture.metrics.workspaces)
      ? snapshot.wmFixture.metrics.workspaces
      : []
  const fxFound = fxList.find((item) => item && pathKey(item.path) === targetPath)
  if (fxFound) return { id: String(fxFound.id), path: String(fxFound.path || ''), title: String(fxFound.title || '') }
  return null
}

function fixtureSessionsList(entry) {
  if (Array.isArray(entry)) return entry
  if (entry && Array.isArray(entry.sessions)) return entry.sessions
  return []
}

/**
 * Resolve `{ workspace, sessionId }` bound to the M9.4 right-hand preview
 * column from `anchorId` / `selectedIds[0]`. When an ordinary session row
 * (`session:<id>`) is focused in the List view, resolve its owning workspace
 * and pass `sessionId` through so the upper track scrolls to it and the lower
 * pane filters its subagent tree.
 */
export function resolveFocusedTarget({ anchorId, selectedIds, workspaces, snapshot, sessionWorkspaceMap } = {}) {
  const candidateKeys = []
  if (anchorId) candidateKeys.push(anchorId)
  if (Array.isArray(selectedIds) && selectedIds.length > 0 && selectedIds[0] !== anchorId) {
    candidateKeys.push(selectedIds[0])
  }
  if (candidateKeys.length === 0) return { workspace: null, sessionId: null }

  const snap = snapshot && typeof snapshot === 'object' ? snapshot : {}
  const snapWorkspaces = Array.isArray(snap.workspaces) ? snap.workspaces : []
  const allSessions = Array.isArray(snap.sessions) ? snap.sessions : []
  const fx = snap.wmFixture && typeof snap.wmFixture === 'object' ? snap.wmFixture : null

  for (const rawKey of candidateKeys) {
    const parsed = parseSelectionKey(rawKey)
    if (parsed.kind === 'workspace') {
      const found = findWorkspaceById(parsed.id, workspaces, snap)
      if (found) return { workspace: found, sessionId: null }
      continue
    }
    if (parsed.kind !== 'session' || !parsed.id) continue
    const sid = String(parsed.id)

    const hintedWsId = mapGet(sessionWorkspaceMap, sid)
    if (hintedWsId) {
      const found = findWorkspaceById(hintedWsId, workspaces, snap)
      if (found) return { workspace: found, sessionId: sid }
    }

    const ownerWs = snapWorkspaces.find(
      (item) => item && Array.isArray(item.sessionIds) && item.sessionIds.some((x) => String(x) === sid),
    )
    if (ownerWs) {
      const found = findWorkspaceById(ownerWs.id || ownerWs.path, workspaces, snap)
      if (found) return { workspace: found, sessionId: sid }
    }

    const session = allSessions.find((item) => item && String(item.sessionId || item.id || '') === sid)
    if (session) {
      if (session.workspaceId) {
        const found = findWorkspaceById(session.workspaceId, workspaces, snap)
        if (found) return { workspace: found, sessionId: sid }
      }
      if (session.cwd) {
        const found = findWorkspaceByPath(session.cwd, workspaces, snap)
        if (found) return { workspace: found, sessionId: sid }
      }
    }

    if (fx) {
      for (const source of [fx.sessions, fx.preview]) {
        if (!source || typeof source !== 'object') continue
        for (const [wsId, entry] of Object.entries(source)) {
          const list = fixtureSessionsList(entry)
          if (list.some((item) => item && String(item.id || item.sessionId || '') === sid)) {
            const found = findWorkspaceById(wsId, workspaces, snap)
            if (found) return { workspace: found, sessionId: sid }
          }
        }
      }
    }
  }

  return { workspace: null, sessionId: null }
}

/**
 * Read-only workspace projection for the slot: counts and last activity come
 * from the existing workspace/session state, never from a second file model.
 */
export function projectWorkspaces(workspaces, sessions) {
  const sessionsByPath = new Map()
  for (const session of Array.isArray(sessions) ? sessions : []) {
    if (!session || !session.cwd) continue
    const key = pathKey(session.cwd)
    if (!key) continue
    if (!sessionsByPath.has(key)) sessionsByPath.set(key, [])
    sessionsByPath.get(key).push(session)
  }
  const projected = []
  for (const workspace of Array.isArray(workspaces) ? workspaces : []) {
    if (!workspace || !workspace.path) continue
    const related = sessionsByPath.get(pathKey(workspace.path)) || []
    let lastActivityAt = 0
    let runningCount = 0
    for (const session of related) {
      const updatedAt = Number(session.updatedAt) || 0
      if (updatedAt > lastActivityAt) lastActivityAt = updatedAt
      if (session.running) runningCount += 1
    }
    projected.push(
      Object.freeze({
        id: String(workspace.id || workspace.path),
        path: String(workspace.path),
        title: String(workspace.title || ''),
        sessionCount: Array.isArray(workspace.sessionIds) ? workspace.sessionIds.length : related.length,
        runningCount,
        pendingCount: 0,
        lastActivityAt,
        heat: 0,
        pinned: false,
      }),
    )
  }
  return projected
}

function defaultStorage() {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch (error) {
    return null
  }
}

function selectionList(ids, anchor) {
  const seen = new Set()
  const list = []
  for (const item of Array.isArray(ids) ? ids : []) {
    const id = item === undefined || item === null ? '' : String(item)
    if (!id || seen.has(id)) continue
    seen.add(id)
    list.push(id)
    if (list.length >= MAX_SELECTION) break
  }
  const wanted = anchor === undefined || anchor === null ? '' : String(anchor)
  return {
    ids: list,
    anchor: wanted && list.includes(wanted) ? wanted : list[0] || null,
  }
}

export function createWorkspaceManager(deps) {
  const h = deps.h
  const React = deps.React
  const closeWorkspaceManager = deps.closeWorkspaceManager
  const onPreviewSessionChange = typeof deps.onPreviewSessionChange === 'function' ? deps.onPreviewSessionChange : null
  const focusOrOpenPath = typeof deps.focusOrOpenPath === 'function' ? deps.focusOrOpenPath : () => {}
  const focusOrOpenSession =
    typeof deps.focusOrOpenSession === 'function' ? deps.focusOrOpenSession : (path) => focusOrOpenPath(path)
  const openFileDirectly = typeof deps.openFile === 'function' ? deps.openFile : () => {}
  const openSessionInHost = typeof deps.openSessionInHost === 'function' ? deps.openSessionInHost : () => {}
  const storage = deps.storage === undefined ? defaultStorage() : deps.storage
  const workspaceActions = deps.workspaceActions || null
  const contextMenu = deps.contextMenu || null
  // Measure before the first paint so opening the manager does not flash at the
  // column minimums; the fallback keeps non-React-DOM harnesses working.
  const useLayoutEffect = typeof React.useLayoutEffect === 'function' ? React.useLayoutEffect : React.useEffect

  const supervisor = createWorkspaceSupervisorView({
    h,
    React,
    rpc: deps.rpc,
    storage,
    icons: deps.icons || null,
    glyphFor: deps.glyphFor,
    // Shared Markdown/highlight port; cards render the AI answer with it.
    markdownProvider: deps.markdownProvider,
    onSaveAiSettings: deps.onSaveAiSettings,
    onCleanupDisposableSessions: deps.onCleanupDisposableSessions,
    onScanOrphanSessions: deps.onScanOrphanSessions,
    onTrashOrphanSessions: deps.onTrashOrphanSessions,
    onOpenUsageLedger: deps.onOpenUsageLedger,
    now: deps.now,
    onDragPayload: deps.onDragPayload,
    onDataRequest: deps.onDataRequest,
    contextMenu,
  })

  const preview = createWorkspacePreview({
    h,
    React,
    rpc: deps.rpc,
    storage,
    icons: deps.icons || null,
    glyphFor: deps.glyphFor,
    markdownProvider: deps.markdownProvider,
    now: deps.now,
    onDataRequest: deps.onDataRequest,
    contextMenu,
    onOpenSession: (workspace, sessionId) => {
      if (!workspace || !workspace.path) return
      closeWorkspaceManager()
      focusOrOpenSession(workspace.path, sessionId)
    },
    onOpenFile: (filePath) => {
      if (!filePath) return
      openFileDirectly(filePath)
    },
    onFileContextMenu: typeof deps.onFileContextMenu === 'function' ? deps.onFileContextMenu : null,
    onOpenSubagent: (sessionId) => {
      if (!sessionId) return
      openSessionInHost(sessionId)
    },
  })

  const supervisorPanel = createSupervisorPanel({
    h,
    React,
    uiPrimitives: deps.uiPrimitives,
    rowsView: deps.rowsView,
    rpc: deps.rpc,
    storage,
    setTip: deps.setTip,
    notificationCenter: deps.notificationCenter || null,
    now: deps.now,
    markdownProvider: deps.markdownProvider,
    onRefreshWorkspaces: deps.onRefreshWorkspaces,
    onDataRequest: deps.onDataRequest,
    onOpenSession: (workspace, sessionId) => {
      if (!workspace || !workspace.path) return
      closeWorkspaceManager()
      focusOrOpenSession(workspace.path, sessionId)
    },
    onOpenSubagent: (sessionId) => {
      if (!sessionId) return
      openSessionInHost(sessionId)
    },
    onSelectWorkspace: (wsId) => selectWorkspaceById(wsId),
    onClearFocusedSession: (workspace) => {
      if (workspace && workspace.id) selectWorkspaceById(workspace.id)
    },
  })

  const scheduleView = createWorkspaceScheduleView({
    h,
    React,
    rpc: deps.rpc,
    now: deps.now,
  })

  let selectWorkspaceById = () => {}

  // Escape is claimed by the app's capture-phase hotkey handler, which closes
  // the manager. The content gets first refusal so Esc clears a fresh selection
  // before the panel closes (a selection restored from storage does not count).
  let escapeHandler = null
  function consumeEscape() {
    try {
      return escapeHandler ? escapeHandler() === true : false
    } catch (error) {
      return false
    }
  }

  // Delete is claimed by the app key handler. The shell routes the mixed
  // selection to the workspace action service (workspace delete + Session
  // archive); it never falls through to the detached desktop selection.
  let deleteHandler = null
  function deleteSelection() {
    try {
      return deleteHandler ? deleteHandler() === true : false
    } catch (error) {
      return false
    }
  }

  function WorkspaceManager(props) {
    const snapshot = props && props.snapshot ? props.snapshot : {}
    const renderSlot = props && typeof props.renderSlot === 'function' ? props.renderSlot : null
    const containerRef = React.useRef(null)
    // Shares are the source of truth; widths are derived from them whenever the
    // canvas changes. The ref keeps drag/resize callbacks stable across renders.
    const sharesRef = React.useRef(null)
    if (sharesRef.current === null) sharesRef.current = loadShares(storage)
    // The manager unmounts on every switch back to the desktop; remember the
    // user's view so reopening it does not reset selection/filter/search.
    const initialViewRef = React.useRef(null)
    if (initialViewRef.current === null) initialViewRef.current = loadWorkspaceManagerState(storage)
    const initialView = initialViewRef.current
    const initialScheduleUiRef = React.useRef(null)
    if (initialScheduleUiRef.current === null) initialScheduleUiRef.current = loadWorkspaceScheduleUi(storage)
    const [scheduleUi, setScheduleUi] = React.useState(initialScheduleUiRef.current)
    const [scheduleFocusedWsId, setScheduleFocusedWsId] = React.useState(null)
    const [collapsedTwoColRatio, setCollapsedTwoColRatio] = React.useState(null)
    const [scheduleLeftWidth, setScheduleLeftWidth] = React.useState(null)
    const [draggingSplit, setDraggingSplit] = React.useState(false)
    const [widths, setWidths] = React.useState([0, 0, 0])
    const [selectedIds, setSelectedIds] = React.useState(initialView.selectedIds)
    const [anchorId, setAnchorId] = React.useState(initialView.selectedId)
    const [viewMode, setViewMode] = React.useState(initialView.viewMode)
    const [sort, setSort] = React.useState(initialView.sort)
    const [sortDir, setSortDir] = React.useState(initialView.sortDir)
    const [filter, setFilter] = React.useState(initialView.filter)
    const [query, setQuery] = React.useState(initialView.query)
    const [includeArchived, setIncludeArchived] = React.useState(initialView.includeArchived)
    const [cardScale, setCardScale] = React.useState(initialView.cardScale)
    const [supervisorRefs, setSupervisorRefs] = React.useState([])
    const tabRequestSeqRef = React.useRef(0)
    const [requestedTabEvent, setRequestedTabEvent] = React.useState(null)
    // Shared transient ref of dragged session items between right Preview & middle column.
    const draggedSessionsRef = React.useRef([])

    const viewRef = React.useRef(null)
    viewRef.current = {
      selectedId: anchorId,
      selectedIds,
      viewMode,
      sort,
      sortDir,
      filter,
      query,
      includeArchived,
      cardScale,
    }
    const scheduleUiRef = React.useRef(scheduleUi)
    scheduleUiRef.current = scheduleUi
    const surfaceMode = scheduleUi.surfaceMode === 'schedule' ? 'schedule' : 'workspaces'
    const leftCollapsed = Boolean(scheduleUi.leftCollapsedByMode && scheduleUi.leftCollapsedByMode[surfaceMode])
    const surfaceModeRef = React.useRef(surfaceMode)
    surfaceModeRef.current = surfaceMode
    const surfaceSegRef = React.useRef(null)
    const surfaceThumbRef = React.useRef(null)
    useSlidingThumb(React, surfaceSegRef, surfaceThumbRef, surfaceMode)

    const updateScheduleUi = (nextUi) => {
      const saved = saveWorkspaceScheduleUi(storage, nextUi)
      scheduleUiRef.current = saved
      setScheduleUi(saved)
    }
    const switchSurfaceMode = (nextMode) => {
      const mode = nextMode === 'schedule' ? 'schedule' : 'workspaces'
      if (mode === surfaceMode) return
      updateScheduleUi(Object.assign({}, scheduleUi, { surfaceMode: mode }))
    }

    React.useEffect(() => {
      saveWorkspaceManagerState(storage, viewRef.current)
    }, [selectedIds, anchorId, viewMode, sort, sortDir, filter, query, includeArchived, cardScale])
    React.useEffect(
      () => () => {
        // The close/unmount path must flush synchronously: the next mount reads
        // localStorage before the normal effect chain runs again.
        saveWorkspaceManagerState(storage, viewRef.current)
        saveWorkspaceScheduleUi(storage, scheduleUiRef.current)
        escapeHandler = null
        deleteHandler = null
      },
      [],
    )

    // A selection restored from storage is not "touched" in this mount: Esc
    // keeps its M9.1 meaning (return to the desktop) until the user selects.
    const touchedRef = React.useRef(false)
    const selectionStateRef = React.useRef({ ids: selectedIds, anchor: anchorId })
    selectionStateRef.current = { ids: selectedIds, anchor: anchorId }
    React.useEffect(() => {
      escapeHandler = () => {
        if (
          surfaceModeRef.current === 'schedule' &&
          typeof scheduleView.consumeEscape === 'function' &&
          scheduleView.consumeEscape()
        ) {
          return true
        }
        if (typeof supervisor.consumeEscape === 'function' && supervisor.consumeEscape()) return true
        if (!touchedRef.current) return false
        const state = selectionStateRef.current
        if (!state.ids || state.ids.length === 0) return false
        touchedRef.current = false
        setSelectedIds([])
        setAnchorId(null)
        return true
      }
      return () => {
        if (escapeHandler) escapeHandler = null
      }
    }, [])

    const closing = Boolean(props && props.closing)
    const [wmEntering, setWmEntering] = React.useState(() => typeof window !== 'undefined')
    React.useEffect(() => {
      if (!wmEntering || typeof window === 'undefined') return undefined
      const timer = setTimeout(() => setWmEntering(false), 255)
      return () => clearTimeout(timer)
    }, [wmEntering])
    const dragRef = React.useRef(null)

    const measure = React.useCallback(() => {
      const node = containerRef.current
      if (!node) return
      setWidths(columnWidths(node.clientWidth, sharesRef.current))
    }, [])

    useLayoutEffect(() => {
      measure()
      const node = containerRef.current
      if (!node) return undefined
      if (typeof ResizeObserver === 'function') {
        const observer = new ResizeObserver(() => measure())
        observer.observe(node)
        return () => observer.disconnect()
      }
      if (typeof window === 'undefined') return undefined
      window.addEventListener('resize', measure)
      return () => window.removeEventListener('resize', measure)
    }, [measure])

    function clearSplitDrag() {
      const active = dragRef.current
      dragRef.current = null
      if (active && typeof active.cleanup === 'function') {
        active.cleanup()
      }
      return Boolean(active)
    }

    React.useEffect(
      () => () => {
        // Unmount mid-drag (Esc/component disabled): drop the window listeners.
        if (clearSplitDrag()) saveShares(storage, sharesRef.current)
      },
      [],
    )

    function startSplit(index, event) {
      if (!event || event.button !== 0 || typeof window === 'undefined') return
      event.preventDefault()
      event.stopPropagation()
      clearSplitDrag()
      setDraggingSplit(true)
      const startX = Number(event.clientX) || 0

      // Separate transient splitter drags for collapsed 2-col and schedule modes so
      // persisted 3-column shares (`fm.workspace-manager.widths.v1`) are NEVER corrupted (Important #7).
      if (surfaceMode === 'workspaces' && leftCollapsed) {
        const shares = sharesRef.current || DEFAULT_SHARES
        const sum12 = Math.max(0.01, (shares[1] || 0.5) + (shares[2] || 0.25))
        const curRatio = collapsedTwoColRatio !== null ? collapsedTwoColRatio : (shares[1] || 0.5) / sum12
        const nodeW =
          (containerRef.current && containerRef.current.clientWidth) || widths[0] + widths[1] + widths[2] + 12
        const avail = Math.max(COLUMN_MINS[1] + COLUMN_MINS[2], nodeW - 6)
        const startC = Math.max(COLUMN_MINS[1], Math.min(avail - COLUMN_MINS[2], Math.round(avail * curRatio)))
        const onMove = (moveEvent) => {
          const dx = (Number(moveEvent.clientX) || 0) - startX
          const nextC = Math.max(COLUMN_MINS[1], Math.min(avail - COLUMN_MINS[2], Math.round(startC + dx)))
          setCollapsedTwoColRatio(nextC / avail)
        }
        const cleanup = () => {
          if (dragRef.current === active) dragRef.current = null
          setDraggingSplit(false)
          window.removeEventListener('pointermove', onMove, true)
          window.removeEventListener('pointerup', onUp, true)
          window.removeEventListener('pointercancel', onUp, true)
          window.removeEventListener('blur', onUp, false)
        }
        const onUp = () => cleanup()
        const active = { onMove, onUp, cleanup }
        dragRef.current = active
        window.addEventListener('pointermove', onMove, true)
        window.addEventListener('pointerup', onUp, true)
        window.addEventListener('pointercancel', onUp, true)
        window.addEventListener('blur', onUp, false)
        return
      }

      if (surfaceMode === 'schedule' && !leftCollapsed) {
        const nodeW =
          (containerRef.current && containerRef.current.clientWidth) || widths[0] + widths[1] + widths[2] + 12
        const maxLeft = Math.max(COLUMN_MINS[0], nodeW - 486)
        const startL = scheduleLeftWidth !== null ? scheduleLeftWidth : Math.max(COLUMN_MINS[0], widths[0] || 280)
        const onMove = (moveEvent) => {
          const dx = (Number(moveEvent.clientX) || 0) - startX
          setScheduleLeftWidth(Math.max(COLUMN_MINS[0], Math.min(maxLeft, Math.round(startL + dx))))
        }
        const cleanup = () => {
          if (dragRef.current === active) dragRef.current = null
          setDraggingSplit(false)
          window.removeEventListener('pointermove', onMove, true)
          window.removeEventListener('pointerup', onUp, true)
          window.removeEventListener('pointercancel', onUp, true)
          window.removeEventListener('blur', onUp, false)
        }
        const onUp = () => cleanup()
        const active = { onMove, onUp, cleanup }
        dragRef.current = active
        window.addEventListener('pointermove', onMove, true)
        window.addEventListener('pointerup', onUp, true)
        window.addEventListener('pointercancel', onUp, true)
        window.addEventListener('blur', onUp, false)
        return
      }

      const startWidths = widths.slice()
      const onMove = (moveEvent) => {
        const next = dragColumnPair(startWidths, index, (Number(moveEvent.clientX) || 0) - startX)
        sharesRef.current = sharesFromWidths(next)
        setWidths(next)
      }
      const cleanup = () => {
        if (dragRef.current === active) dragRef.current = null
        setDraggingSplit(false)
        window.removeEventListener('pointermove', onMove, true)
        window.removeEventListener('pointerup', onUp, true)
        window.removeEventListener('pointercancel', onUp, true)
        window.removeEventListener('blur', onUp, false)
      }
      const onUp = () => {
        cleanup()
        saveShares(storage, sharesRef.current)
      }
      const active = { onMove, onUp, cleanup }
      dragRef.current = active
      window.addEventListener('pointermove', onMove, true)
      window.addEventListener('pointerup', onUp, true)
      window.addEventListener('pointercancel', onUp, true)
      window.addEventListener('blur', onUp, false)
    }

    function resetWidths() {
      sharesRef.current = DEFAULT_SHARES.slice()
      saveShares(storage, sharesRef.current)
      measure()
    }

    const workspaces = React.useMemo(
      () => projectWorkspaces(snapshot.workspaces, snapshot.sessions),
      [snapshot.workspaces, snapshot.sessions],
    )

    const sessionWorkspaceMapRef = React.useRef(null)
    if (sessionWorkspaceMapRef.current === null) sessionWorkspaceMapRef.current = new Map()
    const sessionTitleMapRef = React.useRef(null)
    if (sessionTitleMapRef.current === null) sessionTitleMapRef.current = new Map()
    const [sessionMapVersion, setSessionMapVersion] = React.useState(0)
    const [sessionSyncSeq, setSessionSyncSeq] = React.useState(0)

    function handleSessionSelectHint(workspaceId, sessionId, options) {
      const wsId = workspaceId === undefined || workspaceId === null ? '' : String(workspaceId).trim()
      const sid = sessionId === undefined || sessionId === null ? '' : String(sessionId).trim()
      const title = options && typeof options.title === 'string' && options.title.trim() ? options.title.trim() : ''
      let mapChanged = false
      if (wsId && sid) {
        if (sessionWorkspaceMapRef.current.get(sid) !== wsId) {
          sessionWorkspaceMapRef.current.set(sid, wsId)
          mapChanged = true
        }
      }
      if (sid && title) {
        if (sessionTitleMapRef.current.get(sid) !== title) {
          sessionTitleMapRef.current.set(sid, title)
          mapChanged = true
        }
      }
      if (mapChanged) setSessionMapVersion((v) => v + 1)
      if (!(options && options.silent === true)) {
        setSessionSyncSeq((v) => v + 1)
      }
    }

    // Resolve the single focused workspace (and optional List-selected session)
    // bound to the M9.4 right-hand preview column.
    const focusedTarget = React.useMemo(
      () =>
        resolveFocusedTarget({
          anchorId,
          selectedIds,
          workspaces,
          snapshot,
          sessionWorkspaceMap: sessionWorkspaceMapRef.current,
        }),
      [
        anchorId,
        selectedIds,
        workspaces,
        snapshot.workspaces,
        snapshot.sessions,
        snapshot.wmFixture,
        sessionMapVersion,
      ],
    )

    // Auto-reference whatever workspaces/sessions are currently selected in the
    // middle panel so the AI Supervisor Chat picks them up without extra clicks.
    const selectedSupervisorRefs = React.useMemo(() => {
      const split = splitSelectionKeys(selectedIds)
      const out = []
      for (const wsId of split.workspaceIds) {
        const ws = findWorkspaceById(wsId, workspaces, snapshot)
        if (!ws) continue
        const clean = normalizeSupervisorRef({
          kind: 'workspace',
          workspaceId: ws.id,
          path: ws.path || '',
          title: ws.title || '',
        })
        if (clean) out.push(clean)
      }
      const allSessions = Array.isArray(snapshot.sessions) ? snapshot.sessions : []
      for (const sid of split.sessionIds) {
        const found = allSessions.find((item) => item && String(item.sessionId || item.id || '') === sid)
        const ownerWsId =
          sessionWorkspaceMapRef.current.get(sid) || (found && found.workspaceId ? String(found.workspaceId) : null)
        const ownerWs = ownerWsId ? findWorkspaceById(ownerWsId, workspaces, snapshot) : null
        const title = sessionTitleMapRef.current.get(sid) || (found && (found.title || found.sessionTitle)) || sid
        const clean = normalizeSupervisorRef({
          kind: 'session',
          sessionId: sid,
          workspaceId: (ownerWs && ownerWs.id) || ownerWsId || null,
          path: (found && found.cwd) || (ownerWs && ownerWs.path) || '',
          title,
        })
        if (clean) out.push(clean)
      }
      return mergeSupervisorRefs([], out)
    }, [selectedIds, workspaces, snapshot.workspaces, snapshot.sessions, snapshot.wmFixture, sessionMapVersion])

    function applySelection(ids, anchor) {
      const next = selectionList(ids, anchor)
      touchedRef.current = true
      setSelectedIds(next.ids)
      setAnchorId(next.anchor)
    }

    function selectWorkspace(id) {
      const value = id === undefined || id === null || id === '' ? null : String(id)
      applySelection(value ? [value] : [], value)
    }
    selectWorkspaceById = selectWorkspace

    function openWorkspace(workspace) {
      const target =
        workspace && typeof workspace === 'object'
          ? workspace
          : workspaces.find((item) => item.id === String(workspace || ''))
      if (!target || !target.path) return false
      closeWorkspaceManager()
      focusOrOpenPath(target.path)
      return true
    }

    function deleteWorkspaces(ids) {
      const wanted = new Set((Array.isArray(ids) ? ids : []).map(String))
      const targets = workspaces.filter((workspace) => wanted.has(String(workspace.id)))
      if (targets.length === 0) return false
      if (workspaceActions && typeof workspaceActions.removeWorkspaces === 'function') {
        workspaceActions.removeWorkspaces(targets)
        return true
      }
      if (workspaceActions && typeof workspaceActions.removeWorkspace === 'function') {
        // Older wiring: no batch confirm available, delete one at a time.
        for (const workspace of targets) workspaceActions.removeWorkspace(workspace)
        return true
      }
      return false
    }

    /** Human labels for the confirmation dialog; ids are the fallback. */
    function sessionRefsFor(ids) {
      const all = Array.isArray(snapshot.sessions) ? snapshot.sessions : []
      const wsList = Array.isArray(snapshot.workspaces) ? snapshot.workspaces : []
      const memberIds = new Set()
      for (const ws of wsList) {
        for (const sid of Array.isArray(ws && ws.sessionIds) ? ws.sessionIds : []) {
          if (sid) memberIds.add(String(sid))
        }
      }
      const byId = new Map()
      for (const session of all) {
        const id = session && (session.sessionId || session.id)
        if (id) byId.set(String(id), session)
      }
      return ids.map((sessionId) => {
        const sid = String(sessionId)
        const found = byId.get(sid)
        const ref = {
          sessionId: sid,
          title: (found && (found.title || found.sessionTitle)) || sid,
          workspaceId: found && found.workspaceId ? String(found.workspaceId) : null,
        }
        if (found && found.parentSessionId) ref.parentSessionId = String(found.parentSessionId)
        if (found && found.origin === 'subagent') ref.origin = 'subagent'
        if ((found && found.workspaceMember === true) || (ref.parentSessionId && memberIds.has(sid))) {
          ref.workspaceMember = true
        }
        return ref
      })
    }

    /**
     * Delete/archive a mixed selection from the List view. Workspace and Session
     * targets are resolved here (an external slot may pass only its selected
     * keys, without a precomputed plan) and forwarded together to the workspace
     * action service, which owns the confirmation and the Session archive
     * boundary. Subagent Sessions can never appear in this list because the view
     * only produces actionable selection keys.
     */
    function deleteSelectionKeys(input) {
      const source = Array.isArray(input) ? { selectedKeys: input } : input && typeof input === 'object' ? input : {}
      const split = splitSelectionKeys(source.selectedKeys || source.ids || [])
      const wanted = new Set(split.workspaceIds)
      const targets = workspaces.filter((workspace) => wanted.has(String(workspace.id)))
      const sessions = Array.isArray(source.sessions) ? source.sessions : sessionRefsFor(split.sessionIds)
      if (targets.length === 0 && sessions.length === 0) return false
      // The action service is the single owner of delete/archive: it also owns
      // the confirmation and the Session archive boundary. There is deliberately
      // no RPC fallback here, so a missing service refuses the action instead of
      // mutating through a second path.
      if (workspaceActions && typeof workspaceActions.removeSelection === 'function') {
        return workspaceActions.removeSelection({ workspaces: targets, sessions })
      }
      return false
    }

    function deleteCurrentSelection() {
      if (typeof supervisor.hasBlockingModal === 'function' && supervisor.hasBlockingModal()) return false
      const ids = selectionStateRef.current.ids || []
      if (ids.length === 0) return false
      return deleteSelectionKeys(ids)
    }

    // The app's capture-phase key handler delegates Delete here, so the
    // detached desktop selection is never touched while the manager is open.
    deleteHandler = deleteCurrentSelection

    // The action bridge is intentionally narrow: only actions already backed by
    // existing window behaviour succeed, everything else reports an explicit
    // refusal instead of pretending to work.
    function runAction(action, workspace) {
      const name = String(action || '')
      if (name === 'select') {
        const target = workspace && typeof workspace === 'object' ? workspace : { id: workspace }
        selectWorkspace(target && target.id)
        return { ok: true }
      }
      if (name === 'open') return { ok: openWorkspace(workspace) }
      if (name === 'delete') {
        const target = workspace && typeof workspace === 'object' ? workspace : { id: workspace }
        return { ok: deleteWorkspaces([target && target.id]) }
      }
      if (name === 'deleteMany') {
        const list = Array.isArray(workspace)
          ? workspace
          : workspace && Array.isArray(workspace.ids)
            ? workspace.ids
            : []
        return { ok: deleteWorkspaces(list) }
      }
      return { ok: false, reason: 'unsupported-action' }
    }

    function changeView(next) {
      if (!next || typeof next !== 'object') return
      if (typeof next.viewMode === 'string') setViewMode(next.viewMode)
      if (typeof next.sort === 'string' && WORKSPACE_SORT_KEYS.includes(next.sort)) {
        if (next.sort !== sort) {
          setSort(next.sort)
          setSortDir(typeof next.sortDir === 'string' ? next.sortDir : defaultSortDir(next.sort))
        } else if (typeof next.sortDir === 'string') {
          setSortDir(next.sortDir)
        }
      } else if (typeof next.sortDir === 'string' && (next.sortDir === 'asc' || next.sortDir === 'desc')) {
        setSortDir(next.sortDir)
      }
      if (typeof next.filter === 'string') setFilter(next.filter)
      if (typeof next.query === 'string') setQuery(String(next.query))
      if (typeof next.includeArchived === 'boolean') setIncludeArchived(next.includeArchived)
      if (next.cardScale !== undefined) {
        const scale = Number(next.cardScale)
        if (Number.isFinite(scale)) setCardScale(Math.min(2, Math.max(1, Math.round(scale * 100) / 100)))
      }
    }

    function toggleArchived() {
      setIncludeArchived((value) => !value)
    }

    const slotProps = Object.freeze({
      workspaces,
      selectedId: anchorId,
      selectedIds,
      viewMode,
      sort,
      sortDir,
      filter,
      query,
      includeArchived,
      cardScale,
      refreshToken: Number(snapshot.wmRefreshTick) || 0,
      onSelect: selectWorkspace,
      onOpen: openWorkspace,
      onAction: runAction,
      onViewChange: changeView,
      onQueryChange: (text) => setQuery(String(text == null ? '' : text)),
      onSelectionChange: applySelection,
      onToggleArchived: toggleArchived,
      onDeleteSelected: deleteWorkspaces,
      onDeleteSelection: deleteSelectionKeys,
    })

    const wmTheme =
      snapshot && (snapshot.wmTheme === 'solid' || snapshot.wmTheme === 'glass')
        ? snapshot.wmTheme
        : loadWorkspaceManagerTheme(storage)
    const safeWmTheme = sanitizeWorkspaceManagerTheme(wmTheme)
    const nativePendingList = Array.isArray(snapshot.globalNativePending) ? snapshot.globalNativePending : []
    const pendingCount = nativePendingList.length
    const effectiveFocusedWorkspace =
      (surfaceMode === 'schedule' && scheduleFocusedWsId && workspaces.find((w) => w.id === scheduleFocusedWsId)) ||
      focusedTarget.workspace

    const toggleLeftSupervisor = () => {
      const nextCollapsed = !leftCollapsed
      const nextMap = Object.assign({}, scheduleUi.leftCollapsedByMode, { [surfaceMode]: nextCollapsed })
      updateScheduleUi(Object.assign({}, scheduleUi, { leftCollapsedByMode: nextMap }))
      if (!nextCollapsed && pendingCount > 0) {
        tabRequestSeqRef.current += 1
        setRequestedTabEvent({ seq: tabRequestSeqRef.current, tab: 'pending' })
      }
    }

    const leftSlotProps = Object.freeze({
      workspaces,
      focusedWorkspace: effectiveFocusedWorkspace,
      focusedSessionId: focusedTarget.sessionId,
      includeArchived,
      refreshToken: Number(snapshot.wmRefreshTick) || 0,
      theme: safeWmTheme,
      nativePendingList,
      onSelectWorkspace: selectWorkspace,
      onOpenWorkspace: openWorkspace,
    })

    if (onPreviewSessionChange && React && typeof React.useEffect === 'function') {
      React.useEffect(() => {
        onPreviewSessionChange(focusedTarget.sessionId || '')
        return () => onPreviewSessionChange('')
      }, [focusedTarget.sessionId])
    }

    function addSupervisorRef(rawRef) {
      const clean = normalizeSupervisorRef(rawRef)
      if (!clean) return false
      setSupervisorRefs((prev) => mergeSupervisorRefs(prev, [clean]))
      tabRequestSeqRef.current += 1
      setRequestedTabEvent({ seq: tabRequestSeqRef.current, tab: 'chat', chatMode: 'chat' })
      return true
    }

    const builtinLeft = h(
      'div',
      {
        className: 'fm-wm-sup-wrap',
        'data-fm-wm-left': '1',
      },
      h(supervisorPanel.SupervisorPanel, {
        workspace: effectiveFocusedWorkspace,
        focusedSessionId: focusedTarget.sessionId,
        selectedRefs: selectedSupervisorRefs,
        snapshot,
        theme: safeWmTheme,
        includeArchived,
        refreshToken: Number(snapshot.wmRefreshTick) || 0,
        nativePendingList,
        refs: supervisorRefs,
        onRefsChange: setSupervisorRefs,
        requestedTabEvent,
      }),
    )
    let leftContent = builtinLeft
    if (renderSlot) {
      try {
        const rendered = renderSlot(WORKSPACE_SUPERVISOR_SLOT, leftSlotProps, { fallback: builtinLeft })
        if (rendered !== undefined) leftContent = rendered
      } catch {
        leftContent = builtinLeft
      }
    }

    // The M9.3 supervisor is the built-in slot content. It is passed as the
    // slot `fallback`, so a Client plugin still replaces it and disposal
    // restores it (S28/S35 contract).
    const builtin = h(
      'div',
      {
        className: 'fm-wm-supervisor-wrap',
        'data-fm-wm-fallback': '1',
      },
      h(supervisor.SupervisorView, {
        snapshot,
        viewMode,
        sort,
        sortDir,
        filter,
        query,
        includeArchived,
        cardScale,
        refreshToken: Number(snapshot.wmRefreshTick) || 0,
        selectedIds,
        anchorId,
        wmSeenVersion: snapshot.wmSeenVersion || 0,
        onSessionSelectHint: handleSessionSelectHint,
        onSelectionChange: applySelection,
        onQueryChange: (text) => setQuery(String(text == null ? '' : text)),
        onViewChange: changeView,
        onOpen: openWorkspace,
        onOpenSession: (workspace, sessionId) => {
          if (!workspace || !workspace.path) return
          closeWorkspaceManager()
          focusOrOpenSession(workspace.path, sessionId)
        },
        onRefreshWorkspaces: deps.onRefreshWorkspaces,
        onUnpinSession: deps.onUnpinSession,
        onDeleteSelected: deleteWorkspaces,
        onDeleteSelection: deleteSelectionKeys,
        onAddToSupervisor: addSupervisorRef,
        onMoveSessions: typeof deps.onMoveSessions === 'function' ? deps.onMoveSessions : null,
        onSessionDragStart: (items) => {
          draggedSessionsRef.current = Array.isArray(items) ? items : []
        },
        onSessionDragEnd: () => {
          draggedSessionsRef.current = []
        },
        getDraggedSessions: () => draggedSessionsRef.current,
      }),
    )
    const centerContent = renderSlot ? renderSlot(WORKSPACE_MANAGER_SLOT, slotProps, { fallback: builtin }) : builtin

    const column = (id, style, children) =>
      h(
        'div',
        {
          key: 'fm-wm-col-' + id,
          className: 'fm-wm-col fm-wm-col-' + id,
          'data-fm-wm-col': id,
          style,
        },
        children,
      )

    const splitter = (index, collapsed = false) =>
      h('div', {
        key: 'fm-wm-split-' + index,
        className: collapsed ? 'fm-wm-split is-collapsed' : 'fm-wm-split',
        role: 'separator',
        'aria-orientation': 'vertical',
        'aria-hidden': collapsed ? 'true' : undefined,
        title: collapsed ? undefined : '拖动调整三栏宽度',
        'data-fm-wm-split': String(index),
        onPointerDown: collapsed ? undefined : (event) => startSplit(index, event),
      })

    const widthStyle = (index) => ({
      width: widths[index] + 'px',
      minWidth: COLUMN_MINS[index] + 'px',
    })

    const collapsedTwoColStyles = () => {
      const shares = sharesRef.current || DEFAULT_SHARES
      const sum12 = Math.max(0.01, (shares[1] || 0.5) + (shares[2] || 0.25))
      const ratio = collapsedTwoColRatio !== null ? collapsedTwoColRatio : (shares[1] || 0.5) / sum12
      const totalW = widths[0] + widths[1] + widths[2]
      if (totalW <= 0) {
        return [
          { flex: `${ratio} 1 0`, minWidth: COLUMN_MINS[1] + 'px' },
          { flex: `${1 - ratio} 1 0`, minWidth: COLUMN_MINS[2] + 'px' },
        ]
      }
      const avail = Math.max(COLUMN_MINS[1] + COLUMN_MINS[2], totalW + 6)
      const cW = Math.max(COLUMN_MINS[1], Math.min(avail - COLUMN_MINS[2], Math.round(avail * ratio)))
      const rW = Math.max(COLUMN_MINS[2], avail - cW)
      return [
        { width: cW + 'px', minWidth: COLUMN_MINS[1] + 'px' },
        { width: rW + 'px', minWidth: COLUMN_MINS[2] + 'px' },
      ]
    }

    const previewElement = h(
      'div',
      {
        className: 'fm-wm-preview-wrap',
        'data-fm-wm-right': '1',
      },
      h(preview.WorkspacePreview, {
        workspace: focusedTarget.workspace,
        snapshot,
        theme: safeWmTheme,
        includeArchived,
        refreshToken: Number(snapshot.wmRefreshTick) || 0,
        selectedSessionId: focusedTarget.sessionId,
        selectedSessionSeq: sessionSyncSeq,
        onAddToSupervisor: addSupervisorRef,
        onUnpinSession: deps.onUnpinSession,
        onSessionDragStart: (items) => {
          draggedSessionsRef.current = Array.isArray(items) ? items : []
        },
        onSessionDragEnd: () => {
          draggedSessionsRef.current = []
        },
      }),
    )

    const scheduleElement =
      surfaceMode === 'schedule'
        ? h(scheduleView.WorkspaceScheduleView, {
            snapshot,
            theme: safeWmTheme,
            refreshToken: Number(snapshot.wmRefreshTick) || 0,
            scheduleUi,
            onUpdateScheduleUi: updateScheduleUi,
            onFocusWorkspace: (ws) => {
              if (ws && ws.id) setScheduleFocusedWsId(ws.id)
            },
            onJumpToSessionTurn: ({ workspacePath, sessionId, targetTurn, targetSeq, expandToFull } = {}) => {
              if (!workspacePath || !sessionId) return
              closeWorkspaceManager()
              focusOrOpenSession(workspacePath, sessionId, { targetTurn, targetSeq, expandToFull })
            },
            onOpenSidechat: (record) => {
              if (!record || !record.sessionId) return
              if (typeof deps.onOpenSidechat === 'function') {
                closeWorkspaceManager()
                deps.onOpenSidechat(record)
              }
            },
            onOpenSubagent: (sessionId) => {
              if (!sessionId) return
              openSessionInHost(sessionId)
            },
            onAttachRef: (rawRef) => {
              if (leftCollapsed) {
                const nextMap = Object.assign({}, scheduleUi.leftCollapsedByMode, { [surfaceMode]: false })
                updateScheduleUi(Object.assign({}, scheduleUi, { leftCollapsedByMode: nextMap }))
              }
              addSupervisorRef(rawRef)
            },
            onArchiveSession: typeof deps.onArchiveSession === 'function' ? deps.onArchiveSession : null,
            onUnarchiveSession: typeof deps.onUnarchiveSession === 'function' ? deps.onUnarchiveSession : null,
            onRefreshWorkspaces: typeof deps.onRefreshWorkspaces === 'function' ? deps.onRefreshWorkspaces : null,
            onOpenFile: (filePath) => {
              if (!filePath) return
              openFileDirectly(filePath)
            },
            onFileContextMenu: typeof deps.onFileContextMenu === 'function' ? deps.onFileContextMenu : null,
          })
        : null

    const expandedLeftPx =
      surfaceMode === 'schedule' && scheduleLeftWidth !== null
        ? scheduleLeftWidth
        : widths[0] > 0
          ? widths[0]
          : COLUMN_MINS[0]
    const hasMeasuredLeft = (surfaceMode === 'schedule' && scheduleLeftWidth !== null) || widths[0] > 0
    const leftInnerStyle = hasMeasuredLeft ? { width: Math.max(COLUMN_MINS[0] - 20, expandedLeftPx - 20) + 'px' } : null
    const renderLeftColumn = (expandedStyle) =>
      h(
        'div',
        {
          key: 'fm-wm-col-left',
          className: leftCollapsed ? 'fm-wm-col fm-wm-col-left is-collapsed' : 'fm-wm-col fm-wm-col-left',
          'data-fm-wm-col': leftCollapsed ? undefined : 'left',
          'aria-hidden': leftCollapsed ? 'true' : undefined,
          style: leftCollapsed ? { width: '0px', minWidth: '0px', flexBasis: '0px' } : expandedStyle,
        },
        h('div', { className: 'fm-wm-col-left-inner', style: leftInnerStyle }, leftContent),
      )

    let bodyColumns = null
    if (surfaceMode === 'schedule') {
      const schedLeftStyle =
        scheduleLeftWidth !== null
          ? { width: scheduleLeftWidth + 'px', minWidth: COLUMN_MINS[0] + 'px' }
          : widthStyle(0)
      bodyColumns = [
        renderLeftColumn(schedLeftStyle),
        splitter(0, leftCollapsed),
        column('schedule', { flex: '1 1 auto', minWidth: leftCollapsed ? '0px' : '480px' }, scheduleElement),
      ]
    } else if (leftCollapsed) {
      const [cStyle, rStyle] = collapsedTwoColStyles()
      bodyColumns = [
        renderLeftColumn(widthStyle(0)),
        splitter(0, true),
        column('center', cStyle, centerContent),
        splitter(1),
        column('right', rStyle, previewElement),
      ]
    } else {
      bodyColumns = [
        renderLeftColumn(widthStyle(0)),
        splitter(0, false),
        column('center', widthStyle(1), centerContent),
        splitter(1),
        column('right', widthStyle(2), previewElement),
      ]
    }

    return h(
      'div',
      {
        className: 'fm-wm' + (wmEntering || closing ? ' is-wm-animating' : '') + (closing ? ' is-closing' : ''),
        'data-fm-workspace-manager': '1',
        'data-fm-wm-open': '1',
        'data-fm-wm-theme': safeWmTheme,
        'data-fm-wm-surface-mode': surfaceMode,
        ref: containerRef,
        onPointerDown: (event) => event.stopPropagation(),
        onClick: (event) => event.stopPropagation(),
        onContextMenu: (event) => {
          event.preventDefault()
          event.stopPropagation()
          if (contextMenu && typeof contextMenu.openAt === 'function') {
            contextMenu.openAt(event)
          }
        },
      },
      h(
        'div',
        { className: 'fm-wm-head' },
        h('span', { className: 'fm-wm-title' }, '工作区总管'),
        h(
          'button',
          {
            type: 'button',
            className: 'fm-wm-btn fm-wm-left-toggle' + (leftCollapsed ? ' is-collapsed' : ' is-open'),
            'data-fm-wm-action': 'toggle-left-sup',
            title: leftCollapsed
              ? pendingCount > 0
                ? `展开 AI 总管并查看 ${pendingCount} 项待审批`
                : '展开 AI 总管'
              : '收起 AI 总管',
            onClick: toggleLeftSupervisor,
          },
          renderScheduleIcon(h, 'sidebar', 13),
          h('span', null, leftCollapsed ? '展开 AI 总管' : 'AI 总管'),
          leftCollapsed && pendingCount > 0
            ? h('span', { className: 'fm-wm-pending-badge' }, String(pendingCount))
            : null,
        ),
        h('span', { className: 'fm-spacer' }),
        h(
          'div',
          { ref: surfaceSegRef, className: 'fm-wm-surface-seg', role: 'tablist', 'aria-label': '视图切换' },
          h('span', { ref: surfaceThumbRef, className: 'fm-sched-seg-thumb', 'aria-hidden': 'true' }),
          h(
            'button',
            {
              type: 'button',
              role: 'tab',
              'aria-selected': String(surfaceMode === 'workspaces'),
              className: 'fm-wm-surface-btn' + (surfaceMode === 'workspaces' ? ' on' : ''),
              'data-fm-wm-surface': 'workspaces',
              onClick: () => switchSurfaceMode('workspaces'),
            },
            renderScheduleIcon(h, 'grid', 12),
            h('span', null, '工作区'),
          ),
          h(
            'button',
            {
              type: 'button',
              role: 'tab',
              'aria-selected': String(surfaceMode === 'schedule'),
              className: 'fm-wm-surface-btn' + (surfaceMode === 'schedule' ? ' on' : ''),
              'data-fm-wm-surface': 'schedule',
              onClick: () => switchSurfaceMode('schedule'),
            },
            renderScheduleIcon(h, 'calendar', 12),
            h('span', null, '工作日程'),
          ),
        ),
        h('span', { className: 'fm-spacer' }),
        surfaceMode === 'workspaces' && !leftCollapsed
          ? h(
              'button',
              {
                type: 'button',
                className: 'fm-wm-btn',
                'data-fm-wm-action': 'reset-widths',
                title: '恢复默认 1:2:1',
                onClick: resetWidths,
              },
              '恢复默认 1:2:1',
            )
          : null,
        h(
          'button',
          {
            type: 'button',
            className: 'fm-wm-btn fm-wm-close',
            'data-fm-wm-action': 'close',
            title: '返回桌面',
            'aria-label': '关闭工作区管理',
            onClick: () => closeWorkspaceManager(),
          },
          '✕',
        ),
      ),
      h('div', { className: draggingSplit ? 'fm-wm-body is-dragging-split' : 'fm-wm-body' }, bodyColumns),
    )
  }

  return { WorkspaceManager, consumeEscape, deleteSelection }
}

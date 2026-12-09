/**
 * M9.5-S2 AI Supervisor Chat View (rendered inside the `对话` tab of the
 * left-column SupervisorPanel).
 *
 * Implements:
 * - Hover-floating `[ Chat | Task ]` switcher directly above the composer
 *   (no emojis; `Task` displays centered Stage-3 deferred card)
 * - Reused AI panel composer mechanics: `.fm-cmd` input bar, file/image
 *   attachments (`../ai/attachments.js` -> `sessionUploadImage` /
 *   `sessionUploadFile`), `/` skills & commands palette (`../ai/commands.js`),
 *   and `@` workspace file mentions (`../ai/mentions.js`)
 * - Automatic referencing of centre-panel selected workspaces/sessions (plus
 *   drag/drop & right-click pinned refs, with no manual `+ 引用` button and no
 *   bottom-right workspace badge)
 * - Monochrome inline SVG toolbar with Chat Session Manager (list, switch,
 *   new, archive / unarchive), Stale Session Batch Archive, Previewed File
 *   Organization, and Layered Long-Term Memory & Immutable Audit Ledger drawer
 * - Message withdrawal with Checkpoint preview & atomic state/file rollback
 *
 * Zero module-level mutable state; never touches canonical `panelState`.
 */
import { createConversationReducer } from '../ai/conversation.js'
import { createRowsView } from '../ai/rows-view.js'
import { usePresence } from '../ui/presence.js'
import { computeComposerHeight, resolveComposerButtonState } from '../ai/queue-dock.js'
import {
  CLIENT_IMAGE_LIMITS,
  IMAGE_MEDIA_TYPES,
  addCandidates,
  applyUploadResult,
  attachmentView,
  buildPromptContent,
  describeAttachmentError,
  formatBytes,
  inferMediaType,
  markAttachmentError,
  readAttachmentFile,
  removeById,
  resolveLimits,
  setAttachmentStatus,
  validateCandidate,
} from '../ai/attachments.js'
import {
  SLASH_MENU_LIMIT,
  SLASH_RETRY_MS,
  commandLineAt,
  consumeSlashSpan,
  createSlashAdapter,
  insertSlash,
  slashAcceptPlan,
  slashCandidates,
  slashKeyAction,
  slashTokenAt,
} from '../ai/commands.js'
import {
  MENTION_MENU_LIMIT,
  insertMention,
  insertMentionDir,
  joinMentionDir,
  mentionCandidates,
  mentionKeyAction,
  mentionTokenAt,
  normalizeMentionEntries,
  relativeMentionDir,
  sortMentionEntries,
  splitMentionQuery,
} from '../ai/mentions.js'
import { formatRelativeTime } from './workspace-manager-format.js'
import {
  combineSupervisorRefs,
  matchTurnForUserRow,
  mergeSupervisorRefs,
  parseDropSupervisorRefs,
  resolveAutoSelectionRefs,
  stripInjectedSupervisorContext,
} from './workspace-supervisor-model.js'

const CHAT_POLL_BUSY_MS = 450
const CHAT_POLL_IDLE_MS = 1800
const CHAT_POLL_HIDDEN_MS = 8000

const STALE_DAY_OPTIONS = [3, 7, 14, 30]

function textOfAssistantRow(row) {
  if (!row || !Array.isArray(row.blocks)) return ''
  return row.blocks
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string' && b.text)
    .map((b) => b.text)
    .join('\n')
    .trim()
}

function refBadgeLabel(kind) {
  if (kind === 'workspace') return '工作区'
  if (kind === 'subagent') return '子智能体'
  if (kind === 'session') return '会话'
  return '文件'
}

function supIcon(h, name, size = 12) {
  const props = {
    className: 'fm-wm-sup-svg',
    viewBox: '0 0 24 24',
    width: String(size),
    height: String(size),
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: '1.9',
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': 'true',
  }
  switch (name) {
    case 'sessions':
      return h(
        'svg',
        props,
        h('path', { d: 'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z' }),
        h('line', { x1: '8', y1: '9', x2: '16', y2: '9' }),
        h('line', { x1: '8', y1: '13', x2: '13', y2: '13' }),
      )
    case 'newChat':
      return h('svg', props, h('path', { d: 'M12 5v14' }), h('path', { d: 'M5 12h14' }))
    case 'cleanup':
      return h(
        'svg',
        props,
        h('polyline', { points: '3 6 5 6 21 6' }),
        h('path', { d: 'M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6' }),
        h('path', { d: 'M10 11v6' }),
        h('path', { d: 'M14 11v6' }),
        h('path', { d: 'M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2' }),
      )
    case 'organize':
      return h(
        'svg',
        props,
        h('path', {
          d: 'M3 6.5A1.5 1.5 0 0 1 4.5 5h4.2l1.6 2h9.2A1.5 1.5 0 0 1 21 8.5v9a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5z',
        }),
        h('line', { x1: '8', y1: '12', x2: '16', y2: '12' }),
        h('line', { x1: '8', y1: '15.5', x2: '13', y2: '15.5' }),
      )
    case 'memory':
      return h(
        'svg',
        props,
        h('path', { d: 'M4 19.5A2.5 2.5 0 0 1 6.5 17H20' }),
        h('path', { d: 'M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z' }),
      )
    case 'logs':
      return h(
        'svg',
        props,
        h('path', { d: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z' }),
        h('polyline', { points: '14 2 14 8 20 8' }),
        h('line', { x1: '8', y1: '13', x2: '16', y2: '13' }),
        h('line', { x1: '8', y1: '17', x2: '14', y2: '17' }),
      )
    case 'archive':
      return h(
        'svg',
        props,
        h('polyline', { points: '21 8 21 21 3 21 3 8' }),
        h('rect', { x: '1', y: '3', width: '22', height: '5', rx: '1' }),
        h('line', { x1: '10', y1: '12', x2: '14', y2: '12' }),
      )
    case 'unarchive':
      return h(
        'svg',
        props,
        h('polyline', { points: '1 4 1 10 7 10' }),
        h('path', { d: 'M3.51 15a9 9 0 1 0 2.13-9.36L1 10' }),
      )
    case 'undo':
      return h('svg', props, h('polyline', { points: '9 14 4 9 9 4' }), h('path', { d: 'M20 20v-7a4 4 0 0 0-4-4H4' }))
    case 'send':
      return h(
        'svg',
        props,
        h('line', { x1: '12', y1: '19', x2: '12', y2: '5' }),
        h('polyline', { points: '6 11 12 5 18 11' }),
      )
    case 'stop':
      return h(
        'svg',
        Object.assign({}, props, { fill: 'currentColor', stroke: 'none' }),
        h('rect', { x: '6', y: '6', width: '12', height: '12', rx: '2' }),
      )
    case 'close':
      return h(
        'svg',
        props,
        h('line', { x1: '18', y1: '6', x2: '6', y2: '18' }),
        h('line', { x1: '6', y1: '6', x2: '18', y2: '18' }),
      )
    case 'command':
      return h(
        'svg',
        props,
        h('polyline', { points: '4 17 10 11 4 5' }),
        h('line', { x1: '12', y1: '19', x2: '20', y2: '19' }),
      )
    case 'skill':
      return h('svg', props, h('path', { d: 'M12 3l1.9 4.6L18.5 9.5l-4.6 1.9L12 16l-1.9-4.6L5.5 9.5l4.6-1.9z' }))
    case 'folder':
    case 'workspace':
      return h(
        'svg',
        props,
        h('path', {
          d: 'M3 6.5A1.5 1.5 0 0 1 4.5 5h4.2l1.6 2h9.2A1.5 1.5 0 0 1 21 8.5v9a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5z',
        }),
      )
    case 'session':
      return h('svg', props, h('path', { d: 'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z' }))
    case 'subagent':
      return h(
        'svg',
        props,
        h('circle', { cx: '6', cy: '6', r: '3' }),
        h('circle', { cx: '18', cy: '6', r: '3' }),
        h('circle', { cx: '12', cy: '18', r: '3' }),
        h('path', { d: 'M6 9v2a3 3 0 0 0 3 3h6a3 3 0 0 0 3-3V9' }),
        h('line', { x1: '12', y1: '14', x2: '12', y2: '15' }),
      )
    case 'image':
      return h(
        'svg',
        props,
        h('rect', { x: '3', y: '3', width: '18', height: '18', rx: '2' }),
        h('circle', { cx: '8.5', cy: '8.5', r: '1.5' }),
        h('polyline', { points: '21 15 16 10 5 21' }),
      )
    case 'taskHero':
      return h(
        'svg',
        props,
        h('line', { x1: '6', y1: '3', x2: '6', y2: '15' }),
        h('circle', { cx: '18', cy: '6', r: '3' }),
        h('circle', { cx: '6', cy: '18', r: '3' }),
        h('path', { d: 'M18 9a9 9 0 0 1-9 9' }),
      )
    case 'chatHero':
      return h(
        'svg',
        props,
        h('path', {
          d: 'M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z',
        }),
      )
    default:
      return h(
        'svg',
        props,
        h('path', { d: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z' }),
        h('polyline', { points: '14 2 14 8 20 8' }),
      )
  }
}

export function createSupervisorChatView(deps = {}) {
  const h = deps.h
  const React = deps.React
  const rpc = typeof deps.rpc === 'function' ? deps.rpc : null
  const setTip = typeof deps.setTip === 'function' ? deps.setTip : () => {}
  const notificationCenter = deps.notificationCenter || null
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now()
  let organizeJobSeq = 0
  const markdownProvider = deps.markdownProvider || null
  const sharedRowsView =
    deps.rowsView ||
    createRowsView({
      h,
      React,
      rpc,
      uiPrimitives: deps.uiPrimitives || null,
      markdownProvider,
      copyText: () => {},
    })
  const primitives = sharedRowsView.primitives
  const onRefreshWorkspaces = typeof deps.onRefreshWorkspaces === 'function' ? deps.onRefreshWorkspaces : () => {}
  const onClearStaleError = typeof deps.onClearError === 'function' ? deps.onClearError : () => {}

  function SupervisorChatView(props = {}) {
    const workspace = props.workspace && typeof props.workspace === 'object' ? props.workspace : null
    const workspaceId = workspace && workspace.id ? String(workspace.id) : ''
    const workspacePath = workspace && workspace.path ? String(workspace.path) : ''
    const workspaceTitle =
      (workspace && (workspace.title || workspacePath.replace(/\\/g, '/').split('/').filter(Boolean).pop())) ||
      workspaceId
    const focusedSessionId =
      typeof props.focusedSessionId === 'string' && props.focusedSessionId.trim() ? props.focusedSessionId.trim() : null
    const snapshot = props.snapshot && typeof props.snapshot === 'object' ? props.snapshot : {}
    const info = snapshot.info && typeof snapshot.info === 'object' ? snapshot.info : null
    const chatMode = props.chatMode === 'task' ? 'task' : 'chat'
    const onChatModeChange = typeof props.onChatModeChange === 'function' ? props.onChatModeChange : () => {}
    const refs = Array.isArray(props.refs) ? props.refs : []
    const onRefsChange = typeof props.onRefsChange === 'function' ? props.onRefsChange : () => {}

    const reducerRef = React.useRef(null)
    if (reducerRef.current === null) {
      reducerRef.current = createConversationReducer({ trace: () => {}, build: 'm9.5-sup' })
    }
    const reducer = reducerRef.current

    const infoRef = React.useRef(info)
    infoRef.current = info
    const slashAdapterRef = React.useRef(null)
    if (slashAdapterRef.current === null) {
      slashAdapterRef.current = createSlashAdapter({
        skills: () => Boolean(infoRef.current && infoRef.current.skillsCatalog === true),
        commands: () => Boolean(infoRef.current && infoRef.current.slashCommands === true),
        rpc,
      })
    }
    const slashAdapter = slashAdapterRef.current

    const [chatState, setChatState] = React.useState({
      available: Boolean(rpc),
      sessionId: null,
      routerDir: '',
      sessions: [],
      activeSessionCount: 0,
      archivedSessionCount: 0,
      turns: [],
      memoryMeta: {},
      logCounts: { messages: 0, operations: 0 },
    })
    const [conv, setConv] = React.useState(() => reducer.createConversation(null))
    const [inputText, setInputText] = React.useState('')
    const [sending, setSending] = React.useState(false)
    const [chatError, setChatError] = React.useState(null)
    const [dragOver, setDragOver] = React.useState(false)

    // Reused AI panel composer states: attachments, `/` slash palette, `@` file mentions
    const [attachments, setAttachments] = React.useState([])
    const [slashCatalog, setSlashCatalog] = React.useState(null)
    const [slashMenuState, setSlashMenuState] = React.useState(null)
    const [mentionDirVersion, setMentionDirVersion] = React.useState(0)
    const [mentionMenuState, setMentionMenuState] = React.useState(null)

    // Inline drawer: null | 'sessions' | 'memory' | 'logs'
    const [drawerKind, setDrawerKind] = React.useState(null)
    const [sessionsTab, setSessionsTab] = React.useState('active')
    const [sessionsBusyId, setSessionsBusyId] = React.useState('')
    const [memoryScopeTab, setMemoryScopeTab] = React.useState('global')
    const [logKindTab, setLogKindTab] = React.useState('messages')
    const [memoryData, setMemoryData] = React.useState({
      loading: false,
      saving: false,
      error: null,
      globalContent: '',
      workspaceContent: '',
      workspaceLoadedId: '',
      messages: [],
      operations: [],
    })

    // Governance / withdrawal confirmation cards
    const [staleCard, setStaleCard] = React.useState(null)
    const [organizeCard, setOrganizeCard] = React.useState(null)
    const [withdrawCard, setWithdrawCard] = React.useState(null)

    // Automatic references directly tracking centre-panel selection
    const autoSelectionRefs = React.useMemo(
      () =>
        resolveAutoSelectionRefs({
          selectedRefs: props.selectedRefs,
          workspace,
          focusedSessionId,
          sessions: snapshot.sessions,
        }),
      [props.selectedRefs, workspace, focusedSessionId, snapshot.sessions],
    )
    const selectionSig = autoSelectionRefs.map((ref) => ref.id).join('|')
    const [dismissedAuto, setDismissedAuto] = React.useState({ sig: '', ids: [] })
    const activeDismissedIds = dismissedAuto.sig === selectionSig ? dismissedAuto.ids : []
    const effectiveRefs = React.useMemo(
      () => combineSupervisorRefs(autoSelectionRefs, refs, activeDismissedIds),
      [autoSelectionRefs, refs, activeDismissedIds],
    )

    const inputElRef = React.useRef(null)
    const attachmentInputRef = React.useRef(null)
    React.useEffect(() => {
      const node = inputElRef.current
      if (!node) return undefined
      const fit = () => {
        node.style.height = 'auto'
        const sized = computeComposerHeight(node.scrollHeight)
        node.style.height = sized.height + 'px'
        node.style.overflowY = sized.overflowY
      }
      fit()
      if (typeof ResizeObserver === 'undefined') return undefined
      const observer = new ResizeObserver(fit)
      observer.observe(node)
      return () => observer.disconnect()
    }, [inputText])
    const inputTextRef = React.useRef(inputText)
    inputTextRef.current = inputText
    const caretRef = React.useRef(0)
    const attachmentsRef = React.useRef(attachments)
    attachmentsRef.current = attachments
    const slashCatalogRef = React.useRef(slashCatalog)
    slashCatalogRef.current = slashCatalog
    const slashFetchRef = React.useRef(null)
    const ensureSessionPromiseRef = React.useRef(null)
    const mentionDirMapRef = React.useRef(new Map())
    const mentionDirPendingRef = React.useRef(new Set())
    const mentionDrillRef = React.useRef(null)
    const activeWorkspaceRef = React.useRef(workspaceId)
    activeWorkspaceRef.current = workspaceId
    const mountedRef = React.useRef(true)
    React.useEffect(
      () => () => {
        mountedRef.current = false
      },
      [],
    )
    const chatStateSeqRef = React.useRef(0)
    const chatSessionsSeqRef = React.useRef(0)
    const memoryLoadSeqRef = React.useRef(0)
    const staleScanSeqRef = React.useRef(0)
    const organizePreviewSeqRef = React.useRef(0)
    const sendLockRef = React.useRef(false)
    const withdrawLockRef = React.useRef(false)
    const staleArchiveLockRef = React.useRef(false)
    const organizeExecLockRef = React.useRef(false)
    const memorySavingRef = React.useRef(false)
    const convModelRef = React.useRef(reducer.createConversation(null))
    const followCursorRef = React.useRef(0)
    const followedSessionRef = React.useRef(null)
    const pollNowRef = React.useRef(null)
    const loggedAssistantSeqsRef = React.useRef(new Set())
    const chatStateRef = React.useRef(chatState)
    chatStateRef.current = chatState

    const attachmentCapability =
      info && info.attachments && info.attachments.available === true ? info.attachments : null
    const attachmentItems = React.useMemo(() => attachmentView(attachments), [attachments])

    const loadChatState = React.useCallback(async () => {
      if (!rpc) return null
      const reqSeq = (chatStateSeqRef.current += 1)
      try {
        const res = await rpc('supervisorChatState', { workspaceId })
        if (!mountedRef.current || reqSeq !== chatStateSeqRef.current) return null
        if (!res || typeof res !== 'object') return null
        setChatState((prev) => ({
          ...prev,
          ...res,
          sessions: Array.isArray(res.sessions) ? res.sessions : prev.sessions,
        }))
        setChatError(null)
        return res
      } catch (error) {
        if (!mountedRef.current || reqSeq !== chatStateSeqRef.current) return null
        setChatError(String((error && error.message) || error || '读取总管会话状态失败').slice(0, 200))
        return null
      }
    }, [workspaceId])

    const loadChatSessions = React.useCallback(async () => {
      if (!rpc) return null
      const reqSeq = (chatSessionsSeqRef.current += 1)
      try {
        const res = await rpc('supervisorChatSessions', { op: 'list', includeArchived: true })
        if (!mountedRef.current || reqSeq !== chatSessionsSeqRef.current) return null
        if (!res || typeof res !== 'object') return null
        setChatState((prev) => ({
          ...prev,
          sessionId: res.sessionId !== undefined ? res.sessionId : prev.sessionId,
          sessions: Array.isArray(res.sessions) ? res.sessions : prev.sessions,
          activeSessionCount: Number.isFinite(Number(res.activeCount))
            ? Number(res.activeCount)
            : prev.activeSessionCount,
          archivedSessionCount: Number.isFinite(Number(res.archivedCount))
            ? Number(res.archivedCount)
            : prev.archivedSessionCount,
        }))
        return res
      } catch {
        return null
      }
    }, [])

    const ensureActiveSessionId = React.useCallback(async () => {
      const existing = chatStateRef.current && chatStateRef.current.sessionId
      if (existing) return String(existing)
      if (!rpc) return ''
      if (ensureSessionPromiseRef.current) return ensureSessionPromiseRef.current
      const startSeq = chatStateSeqRef.current
      const pending = Promise.resolve(rpc('supervisorChatSessions', { op: 'ensure' }))
        .then((res) => {
          if (!res || res.ok === false) return ''
          const sid = res.sessionId ? String(res.sessionId) : ''
          if (sid && mountedRef.current && chatStateSeqRef.current === startSeq) {
            chatStateSeqRef.current += 1
            chatSessionsSeqRef.current += 1
            chatStateRef.current = Object.assign({}, chatStateRef.current, { sessionId: sid })
            setChatState((prev) => (prev.sessionId === sid ? prev : Object.assign({}, prev, { sessionId: sid })))
          }
          return sid
        })
        .catch(() => '')
        .finally(() => {
          if (ensureSessionPromiseRef.current === pending) {
            ensureSessionPromiseRef.current = null
          }
        })
      ensureSessionPromiseRef.current = pending
      return pending
    }, [])

    const loadMemoryAndLogs = React.useCallback(async () => {
      if (!rpc) return null
      const reqSeq = (memoryLoadSeqRef.current += 1)
      const targetWsId = workspaceId ? String(workspaceId) : ''
      setMemoryData((prev) =>
        Object.assign({}, prev, {
          loading: true,
          error: null,
          ...(prev.workspaceLoadedId !== targetWsId ? { workspaceLoadedId: '', workspaceContent: '' } : {}),
        }),
      )
      try {
        const res = await rpc('supervisorMemory', { op: 'read', workspaceId: targetWsId, limit: 80 })
        if (!mountedRef.current || reqSeq !== memoryLoadSeqRef.current) return null
        if (String(activeWorkspaceRef.current || '') !== targetWsId) return null
        const mem = res && res.memory ? res.memory : {}
        const logs = res && res.logs ? res.logs : {}
        setMemoryData((prev) => ({
          ...prev,
          loading: false,
          error: null,
          globalContent: mem.global && typeof mem.global.content === 'string' ? mem.global.content : '',
          workspaceContent: mem.workspace && typeof mem.workspace.content === 'string' ? mem.workspace.content : '',
          workspaceLoadedId: targetWsId,
          messages: logs.messages && Array.isArray(logs.messages.entries) ? logs.messages.entries : [],
          operations: logs.operations && Array.isArray(logs.operations.entries) ? logs.operations.entries : [],
        }))
        return res
      } catch (error) {
        if (!mountedRef.current || reqSeq !== memoryLoadSeqRef.current) return null
        if (String(activeWorkspaceRef.current || '') !== targetWsId) return null
        setMemoryData((prev) =>
          Object.assign({}, prev, {
            loading: false,
            error: String((error && error.message) || error || '读取记忆与日志失败').slice(0, 200),
          }),
        )
        return null
      }
    }, [workspaceId])

    React.useEffect(() => {
      if (chatMode !== 'chat' || !rpc) return
      loadChatState()
    }, [chatMode, workspaceId, loadChatState])

    React.useEffect(() => {
      staleScanSeqRef.current += 1
      organizePreviewSeqRef.current += 1
      memoryLoadSeqRef.current += 1
      setStaleCard(null)
      setOrganizeCard(null)
      setMemoryData((prev) =>
        prev.workspaceLoadedId || prev.workspaceContent
          ? Object.assign({}, prev, { workspaceLoadedId: '', workspaceContent: '' })
          : prev,
      )
    }, [workspaceId])

    React.useEffect(() => {
      if (!rpc) return
      if (drawerKind === 'memory' || drawerKind === 'logs') loadMemoryAndLogs()
      else if (drawerKind === 'sessions') loadChatSessions()
    }, [drawerKind, workspaceId, loadMemoryAndLogs, loadChatSessions])

    // Sync completed assistant replies to immutable audit ledger.
    const reportCompletedReplies = React.useCallback((model, sid) => {
      if (!rpc || !sid || !model || !Array.isArray(model.rows)) return
      const turns = Array.isArray(chatStateRef.current.turns) ? chatStateRef.current.turns : []
      for (const row of model.rows) {
        if (!row || row.kind !== 'assistant') continue
        const key = `${sid}:${row.seq || row.key}`
        if (loggedAssistantSeqsRef.current.has(key)) continue
        const text = textOfAssistantRow(row)
        if (!text) continue
        loggedAssistantSeqsRef.current.add(key)
        const latestActiveTurn = turns.filter((t) => t && !t.rolledBackAt && t.sessionId === sid).pop() || null
        Promise.resolve(
          rpc('supervisorChatLogReply', {
            sessionId: sid,
            seq: row.seq || null,
            text,
            turnId: latestActiveTurn ? latestActiveTurn.turnId : null,
          }),
        ).catch(() => {})
      }
    }, [])

    // Follow active router session frames.
    React.useEffect(() => {
      const sid = chatState && chatState.sessionId ? String(chatState.sessionId) : ''
      if (chatMode !== 'chat' || !rpc || !sid) {
        followedSessionRef.current = null
        followCursorRef.current = 0
        pollNowRef.current = null
        const blank = reducer.createConversation(null)
        convModelRef.current = blank
        setConv(blank)
        return undefined
      }

      let alive = true
      let timer = 0
      let pollInFlight = false
      let pollPending = false
      let recoveryCount = 0
      let lastRecoveryAt = 0
      followedSessionRef.current = sid
      followCursorRef.current = 0
      convModelRef.current = reducer.createConversation(sid)
      setConv(Object.assign({}, convModelRef.current))

      const applyFramesBatch = (frames) => {
        if (!Array.isArray(frames) || frames.length === 0) return
        const model = convModelRef.current
        for (const frame of frames) reducer.applyFrame(model, frame)
        setConv(Object.assign({}, model))
        if (!(model.activeTurn > 0 || model.live)) {
          reportCompletedReplies(model, sid)
        }
      }

      const pollOnce = async () => {
        if (!alive || followedSessionRef.current !== sid) return
        if (pollInFlight) {
          pollPending = true
          return
        }
        pollInFlight = true
        try {
          const drained = await rpc('sessionDrain', { sessionId: sid, cursor: followCursorRef.current })
          if (!alive || followedSessionRef.current !== sid) return
          if (drained && typeof drained === 'object') {
            const frames = Array.isArray(drained.frames) ? drained.frames : []
            if (drained.reset === true) {
              followCursorRef.current = 0
              const hasSnapshot = frames.some((f) => f && f.type === 'snapshot')
              if (!hasSnapshot && convModelRef.current) {
                convModelRef.current.live = null
              }
            }
            if (frames.length > 0) {
              applyFramesBatch(frames)
            }
            const nextCursor = Number(drained.cursor)
            if (Number.isFinite(nextCursor)) {
              followCursorRef.current =
                drained.reset === true ? nextCursor : Math.max(followCursorRef.current, nextCursor)
            }
            if (drained.missing === true || drained.finished === true) {
              const cooldownMs =
                recoveryCount === 0 ? 0 : Math.min(10000, 1000 * Math.pow(2, Math.min(recoveryCount - 1, 4)))
              const nowTs = Date.now()
              if (nowTs - lastRecoveryAt >= cooldownMs) {
                lastRecoveryAt = nowTs
                recoveryCount += 1
                followCursorRef.current = 0
                try {
                  const restarted = await rpc('sessionFollow', { sessionId: sid, activate: true })
                  if (!alive || followedSessionRef.current !== sid) return
                  if (restarted && Array.isArray(restarted.frames) && restarted.frames.length > 0) {
                    applyFramesBatch(restarted.frames)
                  }
                } catch {
                  /* Best effort follow recovery. */
                }
              }
            } else {
              recoveryCount = 0
            }
          }
        } catch {
          /* Best effort drain. */
        } finally {
          pollInFlight = false
        }
        if (pollPending && alive && followedSessionRef.current === sid) {
          pollPending = false
          await pollOnce()
        }
      }
      pollNowRef.current = pollOnce

      const schedule = (ms) => {
        if (!alive || typeof document === 'undefined') return
        if (timer) clearTimeout(timer)
        timer = setTimeout(async () => {
          timer = 0
          if (!alive) return
          await pollOnce()
          const model = convModelRef.current
          const nextMs =
            document.hidden === true
              ? CHAT_POLL_HIDDEN_MS
              : model && (model.activeTurn > 0 || model.live)
                ? CHAT_POLL_BUSY_MS
                : CHAT_POLL_IDLE_MS
          schedule(nextMs)
        }, ms)
      }

      ;(async () => {
        try {
          const started = await rpc('sessionFollow', { sessionId: sid, activate: true })
          if (!alive || followedSessionRef.current !== sid) return
          if (started && Array.isArray(started.frames) && started.frames.length > 0) {
            applyFramesBatch(started.frames)
          } else {
            await pollOnce()
          }
          // Fallback snapshot seed if pump has no initial records yet.
          if (convModelRef.current.rows.length === 0) {
            try {
              const ev = await rpc('sessionEvents', {
                sessionId: sid,
                maxMessages: 80,
                turnWindow: { minMessages: 30, minTurns: 6 },
              })
              if (alive && ev && Array.isArray(ev.records) && ev.records.length > 0) {
                for (const rec of ev.records) {
                  const event = rec && rec.event ? rec.event : rec
                  if (event && event.type) reducer.applyEvent(convModelRef.current, event)
                }
                setConv(Object.assign({}, convModelRef.current))
                reportCompletedReplies(convModelRef.current, sid)
              }
            } catch {
              /* Ignore cold seed error. */
            }
          }
        } catch {
          /* Ignore follow start error until next poll. */
        }
        if (alive && typeof document !== 'undefined') schedule(CHAT_POLL_BUSY_MS)
      })()

      return () => {
        alive = false
        if (timer) clearTimeout(timer)
        if (pollNowRef.current === pollOnce) pollNowRef.current = null
        Promise.resolve(rpc('sessionStop', { sessionId: sid })).catch(() => {})
      }
    }, [chatMode, chatState.sessionId, reportCompletedReplies])

    /* ------------------------------------------------------------------- */
    /* Reused AI Panel Composer: `/` slash palette, `@` mentions, uploads  */
    /* ------------------------------------------------------------------- */

    function restoreInputCaret(caret) {
      if (typeof caret !== 'number' || typeof requestAnimationFrame !== 'function') return
      requestAnimationFrame(() => {
        const node = inputElRef.current
        if (!node) return
        try {
          node.focus()
          node.setSelectionRange(caret, caret)
        } catch {
          /* Unmounted between frames. */
        }
      })
    }

    function validSlashCatalogFor(sid) {
      const cached = slashCatalogRef.current
      if (!cached || !sid || String(cached.sessionId || '') !== String(sid)) return null
      if (cached.capabilities) {
        if (cached.capabilities.skills !== slashAdapter.skillsEnabled) return null
        if (cached.capabilities.commands !== slashAdapter.commandsEnabled) return null
      }
      if (cached.blocked === true) return cached
      const transient = Boolean(cached.error) || (cached.commandsBlocked === true && slashAdapter.commandsEnabled)
      if (!transient) return cached
      if (cached.at && now() - cached.at < SLASH_RETRY_MS) return cached
      return null
    }

    async function fetchSlashCatalogFor(sid) {
      if (!sid || !rpc) return null
      if (slashFetchRef.current && slashFetchRef.current.sessionId === sid) {
        return slashFetchRef.current.promise
      }
      const promise = slashAdapter
        .catalog(sid)
        .then((result) => {
          const cached = {
            sessionId: sid,
            at: now(),
            capabilities: {
              skills: slashAdapter.skillsEnabled,
              commands: slashAdapter.commandsEnabled,
            },
            skills: Array.isArray(result.skills) ? result.skills : [],
            commands: Array.isArray(result.commands) ? result.commands : [],
            blocked: result.blocked === true,
            skillsBlocked: result.skillsBlocked === true,
            commandsBlocked: result.commandsBlocked === true,
            reason: String(result.reason || ''),
            error: result.ok === true ? '' : String(result.error || ''),
          }
          slashCatalogRef.current = cached
          setSlashCatalog(cached)
          return cached
        })
        .catch((error) => {
          const cached = {
            sessionId: sid,
            at: now(),
            capabilities: {
              skills: slashAdapter.skillsEnabled,
              commands: slashAdapter.commandsEnabled,
            },
            skills: [],
            commands: [],
            blocked: false,
            skillsBlocked: false,
            commandsBlocked: false,
            reason: 'rpc-failed',
            error: String((error && error.message) || error),
          }
          slashCatalogRef.current = cached
          setSlashCatalog(cached)
          return cached
        })
        .finally(() => {
          if (slashFetchRef.current && slashFetchRef.current.sessionId === sid) {
            slashFetchRef.current = null
          }
        })
      slashFetchRef.current = { sessionId: sid, promise }
      return promise
    }

    function syncSlashFromCaret(text, caret, catalogOverride = null, sessionIdOverride = '') {
      const token = slashTokenAt(text, caret)
      if (!token) {
        setSlashMenuState((prev) => (prev && prev.open ? Object.assign({}, prev, { open: false }) : prev))
        return
      }
      if (!slashAdapter.skillsEnabled && !slashAdapter.commandsEnabled) {
        setSlashMenuState(null)
        return
      }
      setSlashMenuState((prev) => {
        if (prev && prev.dismissed && prev.dismissed === token.key) {
          return prev.open ? Object.assign({}, prev, { open: false }) : prev
        }
        return prev
      })
      const sid =
        sessionIdOverride ||
        (chatStateRef.current && chatStateRef.current.sessionId ? String(chatStateRef.current.sessionId) : '')
      const cached = catalogOverride || validSlashCatalogFor(sid)
      if (!sid) {
        ensureActiveSessionId().then((ensuredId) => {
          if (!ensuredId) return
          fetchSlashCatalogFor(ensuredId).then((loaded) => {
            if (loaded && !loaded.blocked && !loaded.error) {
              syncSlashFromCaret(inputTextRef.current, caretRef.current, loaded, ensuredId)
            }
          })
        })
        return
      }
      if (!cached) {
        fetchSlashCatalogFor(sid).then((loaded) => {
          if (loaded && !loaded.blocked && !loaded.error) {
            syncSlashFromCaret(inputTextRef.current, caretRef.current, loaded, sid)
          }
        })
        return
      }
      if (cached.blocked === true || cached.error) {
        setSlashMenuState(null)
        return
      }
      const items = slashCandidates(cached, token, { limit: SLASH_MENU_LIMIT })
      if (items.length === 0) {
        setSlashMenuState((prev) => (prev && prev.open ? Object.assign({}, prev, { open: false }) : prev))
        return
      }
      setSlashMenuState((prev) => {
        if (prev && prev.dismissed && prev.dismissed === token.key) return prev
        const keepIndex = Boolean(
          prev &&
          prev.open === true &&
          prev.sessionId === sid &&
          prev.start === token.start &&
          prev.query === token.query,
        )
        return {
          open: true,
          start: token.start,
          end: token.end,
          query: token.query,
          key: token.key,
          leading: token.leading,
          sessionId: sid,
          index: keepIndex ? Math.min(Math.max(0, prev.index), items.length - 1) : 0,
          dismissed: '',
        }
      })
    }

    function fetchSupervisorMentionDir(targetPath) {
      const target = String(targetPath || '').trim()
      if (!target || !rpc) return false
      const key = target.toLowerCase()
      if (mentionDirPendingRef.current.has(key)) return true
      mentionDirPendingRef.current.add(key)
      Promise.resolve(rpc('list', { path: target }))
        .then((res) => {
          const entries = res && Array.isArray(res.entries) ? sortMentionEntries(res.entries) : []
          mentionDirMapRef.current.set(key, entries)
        })
        .catch(() => {
          mentionDirMapRef.current.set(key, [])
        })
        .finally(() => {
          mentionDirPendingRef.current.delete(key)
          setMentionDirVersion((v) => v + 1)
          syncMentionFromCaret(inputTextRef.current, caretRef.current)
        })
      return true
    }

    function resolveSupervisorMentionScope(token, allowFetch) {
      if (!workspacePath) return null
      const rootKey = workspacePath.toLowerCase()
      const rootEntries = mentionDirMapRef.current.has(rootKey) ? mentionDirMapRef.current.get(rootKey) : null
      if (rootEntries === null && allowFetch) {
        fetchSupervisorMentionDir(workspacePath)
      }
      const drill = mentionDrillRef.current
      if (drill) {
        if (drill.start === token.start && String(drill.rootPath || '').toLowerCase() === rootKey) {
          const split = splitMentionQuery(token.query)
          const targetDir =
            split.dirSegments.length > 0 ? joinMentionDir(drill.dirPath, split.dirSegments) : drill.dirPath
          const dirLabel = split.dirSegments.length > 0 ? drill.relLabel + '/' + split.dirPrefix : drill.relLabel + '/'
          const leafQuery = split.dirSegments.length > 0 ? split.leafQuery : token.query
          if (targetDir) {
            const key = targetDir.toLowerCase()
            const hasCached = mentionDirMapRef.current.has(key)
            let loading = mentionDirPendingRef.current.has(key)
            if (!hasCached && allowFetch && fetchSupervisorMentionDir(targetDir)) loading = true
            return {
              mode: 'dir',
              dirPath: targetDir,
              dirLabel,
              leafQuery,
              entries: hasCached ? mentionDirMapRef.current.get(key) : [],
              loading,
              ready: hasCached,
            }
          }
        } else {
          mentionDrillRef.current = null
        }
      }
      const split = splitMentionQuery(token.query)
      if (split.dirSegments.length > 0) {
        const targetDir = joinMentionDir(workspacePath, split.dirSegments)
        if (targetDir) {
          const key = targetDir.toLowerCase()
          const hasCached = mentionDirMapRef.current.has(key)
          let loading = mentionDirPendingRef.current.has(key)
          let firstSegIsDir = false
          if (!hasCached && !loading && Array.isArray(rootEntries)) {
            const firstLower = split.dirSegments[0].toLowerCase()
            firstSegIsDir = normalizeMentionEntries(rootEntries).some(
              (entry) => entry.dir && entry.name.toLowerCase() === firstLower,
            )
          }
          if (hasCached || loading || firstSegIsDir) {
            if (!hasCached && allowFetch && fetchSupervisorMentionDir(targetDir)) loading = true
            return {
              mode: 'dir',
              dirPath: targetDir,
              dirLabel: split.dirPrefix,
              leafQuery: split.leafQuery,
              entries: hasCached ? mentionDirMapRef.current.get(key) : [],
              loading,
              ready: hasCached,
            }
          }
        }
      }
      return {
        mode: 'root',
        dirPath: workspacePath,
        dirLabel: '',
        leafQuery: token.query,
        entries: rootEntries || [],
        loading: rootEntries === null && mentionDirPendingRef.current.has(rootKey),
        ready: rootEntries !== null,
      }
    }

    function syncMentionFromCaret(text, caret) {
      if (!workspacePath) {
        mentionDrillRef.current = null
        setMentionMenuState(null)
        return
      }
      const token = mentionTokenAt(text, caret)
      if (!token) {
        mentionDrillRef.current = null
        setMentionMenuState((prev) => (prev && prev.open ? Object.assign({}, prev, { open: false }) : prev))
        return
      }
      const scope = resolveSupervisorMentionScope(token, true)
      if (!scope) return
      if (scope.mode === 'root' && !scope.ready) return
      const items = mentionCandidates(scope.entries, scope.leafQuery, { limit: MENTION_MENU_LIMIT })
      const keepOpenEmpty = scope.mode === 'dir' && (scope.loading || scope.leafQuery === '')
      if (items.length === 0 && !keepOpenEmpty) {
        setMentionMenuState((prev) => (prev && prev.open ? Object.assign({}, prev, { open: false }) : prev))
        return
      }
      setMentionMenuState((prev) => {
        if (prev && prev.dismissed && prev.dismissed === token.key) return prev
        const keepIndex = Boolean(
          prev &&
          prev.open === true &&
          prev.path === workspacePath &&
          prev.start === token.start &&
          prev.query === token.query,
        )
        return {
          open: true,
          start: token.start,
          end: token.end,
          query: token.query,
          key: token.key,
          path: workspacePath,
          index: keepIndex && items.length > 0 ? Math.min(Math.max(0, prev.index), items.length - 1) : 0,
          dismissed: '',
        }
      })
    }

    const activeSlashView = React.useMemo(() => {
      if (!slashMenuState || slashMenuState.open !== true) return null
      const sid = chatState && chatState.sessionId ? String(chatState.sessionId) : ''
      if (!sid || slashMenuState.sessionId !== sid) return null
      if (!slashCatalog || slashCatalog.sessionId !== sid || slashCatalog.blocked || slashCatalog.error) return null
      const token = slashTokenAt(inputText, slashMenuState.end)
      if (!token || token.start !== slashMenuState.start || token.query !== slashMenuState.query) return null
      const items = slashCandidates(slashCatalog, token, { limit: SLASH_MENU_LIMIT })
      if (items.length === 0) return null
      return {
        open: true,
        start: token.start,
        end: token.end,
        query: token.query,
        key: token.key,
        leading: token.leading,
        sessionId: sid,
        index: Math.min(Math.max(0, slashMenuState.index), items.length - 1),
        items,
      }
    }, [slashMenuState, slashCatalog, chatState.sessionId, inputText])

    const activeMentionView = React.useMemo(() => {
      if (!mentionMenuState || mentionMenuState.open !== true || !workspacePath) return null
      if (mentionMenuState.path !== workspacePath) return null
      const token = mentionTokenAt(inputText, mentionMenuState.end)
      if (!token || token.start !== mentionMenuState.start || token.query !== mentionMenuState.query) return null
      const scope = resolveSupervisorMentionScope(token, false)
      if (!scope || (scope.mode === 'root' && !scope.ready)) return null
      const items = mentionCandidates(scope.entries, scope.leafQuery, { limit: MENTION_MENU_LIMIT })
      const keepOpenEmpty = scope.mode === 'dir' && (scope.loading || scope.leafQuery === '')
      if (items.length === 0 && !keepOpenEmpty) return null
      return {
        open: true,
        start: token.start,
        end: token.end,
        query: token.query,
        key: token.key,
        index: items.length > 0 ? Math.min(Math.max(0, mentionMenuState.index), items.length - 1) : 0,
        items,
        dirPath: scope.dirPath,
        dirLabel: scope.dirLabel,
        loading: scope.loading,
        emptyDir: scope.mode === 'dir' && !scope.loading && items.length === 0,
      }
    }, [mentionMenuState, mentionDirVersion, workspacePath, inputText])

    const composerMenu = activeSlashView || activeMentionView
    const activeSupPopup = activeSlashView
      ? { kind: 'slash', menu: activeSlashView }
      : activeMentionView
        ? { kind: 'mention', menu: activeMentionView }
        : null
    const supPopupPres = usePresence(React, Boolean(activeSupPopup), 130, activeSupPopup)

    async function executeSlashLine(sid, line, span, snapshotText) {
      if (!sid || !rpc) return { ok: false }
      try {
        const result = await slashAdapter.execute(sid, line)
        if (!result || result.ok !== true) {
          setTip((result && result.error) || '命令执行失败')
          return result
        }
        if (result.result && result.result.kind !== 'success') {
          setTip(result.result.text || '/' + result.name + ' 执行失败')
          return result
        }
        if (inputTextRef.current === snapshotText) {
          const next = consumeSlashSpan(snapshotText, span)
          setInputText(next.text)
          caretRef.current = next.caret
          restoreInputCaret(next.caret)
        }
        if (result.result && result.result.text) {
          setTip(result.result.text)
        }
        return result
      } catch (error) {
        setTip(String((error && error.message) || error || '命令执行失败'))
        return { ok: false }
      }
    }

    function pickSlashItem(index) {
      if (!activeSlashView) return null
      const choice = activeSlashView.items[Math.min(Math.max(0, Number(index) || 0), activeSlashView.items.length - 1)]
      if (!choice) return null
      const plan = slashAcceptPlan(choice)
      if (!plan) return null
      setSlashMenuState(null)
      if (plan.action === 'insert') {
        const inserted = insertSlash(
          inputTextRef.current,
          { start: activeSlashView.start, end: activeSlashView.end },
          plan.name,
        )
        setInputText(inserted.text)
        caretRef.current = inserted.caret
        restoreInputCaret(inserted.caret)
        return inserted
      }
      const snapshotText = inputTextRef.current
      executeSlashLine(
        activeSlashView.sessionId,
        plan.line,
        { start: activeSlashView.start, end: activeSlashView.end },
        snapshotText,
      )
      return null
    }

    function pickMentionItem(index) {
      if (!activeMentionView || activeMentionView.items.length === 0) return null
      const choice =
        activeMentionView.items[Math.min(Math.max(0, Number(index) || 0), activeMentionView.items.length - 1)]
      if (!choice) return null
      mentionDrillRef.current = null
      setMentionMenuState(null)
      const inserted = insertMention(
        inputTextRef.current,
        { start: activeMentionView.start, end: activeMentionView.end },
        choice.path,
      )
      setInputText(inserted.text)
      caretRef.current = inserted.caret
      restoreInputCaret(inserted.caret)
      return inserted
    }

    function drillMentionItem(index) {
      if (!activeMentionView || activeMentionView.items.length === 0 || !workspacePath) return null
      const choice =
        activeMentionView.items[Math.min(Math.max(0, Number(index) || 0), activeMentionView.items.length - 1)]
      if (!choice || choice.dir !== true) return null
      const relDir = relativeMentionDir(workspacePath, choice.path)
      const canInline = Boolean(relDir && !/[\s"]/.test(relDir))
      let nextText = inputTextRef.current
      let nextCaret = activeMentionView.end
      let nextQuery = ''
      if (canInline) {
        mentionDrillRef.current = null
        const drilled = insertMentionDir(
          nextText,
          { start: activeMentionView.start, end: activeMentionView.end },
          relDir,
        )
        nextText = drilled.text
        nextCaret = drilled.caret
        nextQuery = drilled.query
      } else {
        mentionDrillRef.current = {
          start: activeMentionView.start,
          rootPath: workspacePath,
          dirPath: choice.path,
          relLabel: relDir || choice.name,
        }
        nextText = nextText.slice(0, activeMentionView.start) + '@' + nextText.slice(activeMentionView.end)
        nextCaret = activeMentionView.start + 1
        nextQuery = ''
      }
      inputTextRef.current = nextText
      setInputText(nextText)
      caretRef.current = nextCaret
      restoreInputCaret(nextCaret)
      if (!mentionDirMapRef.current.has(choice.path.toLowerCase())) {
        fetchSupervisorMentionDir(choice.path)
      }
      setMentionMenuState({
        open: true,
        start: activeMentionView.start,
        end: nextCaret,
        query: nextQuery,
        key: activeMentionView.start + ':' + nextQuery,
        path: workspacePath,
        index: 0,
        dismissed: '',
      })
      return { text: nextText, caret: nextCaret, path: choice.path }
    }

    async function handleAddAttachmentFiles(fileListLike) {
      const picked = fileListLike && typeof fileListLike[Symbol.iterator] === 'function' ? Array.from(fileListLike) : []
      if (picked.length === 0) return { ok: false, added: [], rejected: [] }
      if (!attachmentCapability) {
        setTip('宿主没有可用的附件上传通道，附件不能进入模型上下文')
        return { ok: false, blocked: true, added: [], rejected: [] }
      }
      const limits = resolveLimits(attachmentCapability.limits)
      const current = attachmentsRef.current
      const candidates = []
      const rejected = []
      let working = current.slice()
      let workingBytes = current.reduce((sum, entry) => sum + (Number(entry && entry.size) || 0), 0)

      for (const file of picked) {
        const name = String((file && file.name) || '附件')
        const mediaType = inferMediaType(name, file && file.type)
        const isImage = mediaType.indexOf('image/') === 0
        if (isImage && limits.mediaTypes.indexOf(mediaType) < 0) {
          rejected.push({ name, error: '图片「' + name + '」类型不支持（仅 PNG/JPEG/WebP/GIF）' })
          continue
        }
        const size = Number(file && file.size) || 0
        const maxBytes = isImage ? limits.maxImageBytes : limits.maxFileBytes || CLIENT_IMAGE_LIMITS.maxFileBytes
        if (size > maxBytes) {
          rejected.push({
            name,
            error: (isImage ? '图片「' : '附件「') + name + '」超过单个上限 ' + formatBytes(maxBytes),
          })
          continue
        }
        try {
          const candidate = await readAttachmentFile(file)
          const verdict = validateCandidate(candidate, working, limits)
          if (!verdict.ok) {
            rejected.push({ name, error: verdict.error })
            continue
          }
          candidates.push(candidate)
          working = working.concat([{ id: verdict.candidate.fingerprint, size: verdict.candidate.size }])
          workingBytes += verdict.candidate.size
        } catch (error) {
          rejected.push({ name, error: '读取附件「' + name + '」失败：' + String((error && error.message) || error) })
        }
      }

      const result = addCandidates(attachmentsRef.current, candidates, limits)
      const allRejected = rejected.concat(result.rejected)
      if (result.added.length > 0) {
        attachmentsRef.current = result.list
        setAttachments(result.list)
      }
      if (allRejected.length > 0 && allRejected[0].error) {
        setTip(String(allRejected[0].error))
      }
      return {
        ok: result.added.length > 0 && allRejected.length === 0,
        added: result.added.map((entry) => entry.id),
        rejected: allRejected,
      }
    }

    function handleRemoveAttachment(id) {
      setAttachments((prev) => {
        const next = removeById(prev, id)
        attachmentsRef.current = next
        return next
      })
    }

    async function uploadPendingAttachments(sid) {
      let current = attachmentsRef.current.slice()
      if (current.length === 0) return []
      if (!attachmentCapability) {
        throw new Error('宿主没有可用的附件上传通道，附件没有发送')
      }
      const limits = resolveLimits(attachmentCapability.limits)
      for (let idx = 0; idx < current.length; idx += 1) {
        const source = current[idx]
        if (!source || source.receiptId) continue
        if (!source.data) {
          const failure = new Error('附件「' + source.name + '」的本地数据已释放，请重新选择')
          failure.attachmentId = source.id
          throw failure
        }
        const isImage = source.kind === 'image' || IMAGE_MEDIA_TYPES.indexOf(source.mediaType) >= 0
        const maxBytes = isImage ? limits.maxImageBytes : limits.maxFileBytes || CLIENT_IMAGE_LIMITS.maxFileBytes
        if (source.size > maxBytes) {
          const failure = new Error('附件「' + source.name + '」超过单个上限 ' + formatBytes(maxBytes))
          failure.attachmentId = source.id
          throw failure
        }
        current = setAttachmentStatus(current, source.id, 'uploading', { error: '' })
        attachmentsRef.current = current
        setAttachments(current)
        let uploaded
        try {
          uploaded = await rpc(isImage ? 'sessionUploadImage' : 'sessionUploadFile', {
            sessionId: sid,
            name: source.name,
            ...(isImage ? { mediaType: source.mediaType } : {}),
            data: source.data,
          })
        } catch (error) {
          const msg = describeAttachmentError(String((error && error.message) || error))
          const failure = new Error(msg)
          failure.attachmentId = source.id
          throw failure
        }
        if (!uploaded || typeof uploaded.receiptId !== 'string' || !uploaded.receiptId) {
          const failure = new Error('宿主没有确认附件上传（缺少 receiptId），附件没有进入模型上下文')
          failure.attachmentId = source.id
          throw failure
        }
        current = applyUploadResult(current, source.id, uploaded)
        attachmentsRef.current = current
        setAttachments(current)
      }
      const built = buildPromptContent(current, 'placeholder')
      if (!built.ok) throw new Error(built.error)
      return current.map((entry) => ({
        type: 'file',
        receiptId: String(entry.receiptId),
        name: entry.name,
        kind: entry.kind,
      }))
    }

    const busy = Boolean(sending || (conv && (conv.activeTurn > 0 || conv.live)))
    const activeSid = String(chatState.sessionId || '').trim()
    const activeTurns = React.useMemo(
      () =>
        Array.isArray(chatState.turns)
          ? chatState.turns.filter(
              (t) => t && !t.rolledBackAt && (!t.sessionId || (activeSid && String(t.sessionId).trim() === activeSid)),
            )
          : [],
      [chatState.turns, activeSid],
    )
    const latestActiveTurn = activeTurns.length > 0 ? activeTurns[activeTurns.length - 1] : null

    function folderKeyForOp(op) {
      if (!op || typeof op !== 'object') return ''
      const rawDir = op.kind === 'mkdir' ? op.path || '' : op.toDir || ''
      if (rawDir) {
        return String(rawDir).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
      }
      if (op.kind === 'mkdir') {
        const rel = String(op.relativePath || op.folder || '')
          .replace(/\\/g, '/')
          .replace(/^\/+|\/+$/g, '')
        return rel ? rel.toLowerCase() : ''
      }
      const relTo = String(op.relativeTo || '')
        .replace(/\\/g, '/')
        .replace(/^\/+/, '')
      const seg = relTo.split('/')[0] || ''
      return seg ? seg.toLowerCase() : ''
    }

    async function handleSend() {
      if (chatMode !== 'chat' || !rpc || sending || sendLockRef.current) return
      const rawText = String(inputTextRef.current || '')
      const clean = rawText.trim()
      const currentAttachments = attachmentsRef.current
      if (!clean && currentAttachments.length === 0) return

      sendLockRef.current = true
      try {
        // Intercept complete Host slash commands (matching AI panel composer).
        if (
          clean.startsWith('/') &&
          currentAttachments.length === 0 &&
          (slashAdapter.commandsEnabled || slashAdapter.skillsEnabled)
        ) {
          const sid = (chatStateRef.current && chatStateRef.current.sessionId) || (await ensureActiveSessionId())
          if (sid) {
            const catalog = validSlashCatalogFor(sid) || (await fetchSlashCatalogFor(sid))
            const cmd = catalog && !catalog.blocked && !catalog.error ? commandLineAt(clean, catalog) : null
            if (cmd) {
              const start = Math.max(0, rawText.indexOf(clean))
              const span = { start, end: Math.min(rawText.length, start + clean.length) }
              if (cmd.hint && cmd.bare) {
                const claimed = consumeSlashSpan(rawText, span)
                const inserted = insertSlash(claimed.text, { start: claimed.caret, end: claimed.caret }, cmd.name)
                setInputText(inserted.text)
                caretRef.current = inserted.caret
                restoreInputCaret(inserted.caret)
                return
              }
              if (cmd.hint || cmd.bare) {
                setSlashMenuState(null)
                await executeSlashLine(sid, cmd.line, span, rawText)
                return
              }
            }
          }
        }

        setSending(true)
        setChatError(null)
        setSlashMenuState(null)
        setMentionMenuState(null)
        onClearStaleError()
        let targetSessionId =
          chatStateRef.current && chatStateRef.current.sessionId ? String(chatStateRef.current.sessionId) : ''
        let uploadedAttachments = []
        if (currentAttachments.length > 0) {
          if (!targetSessionId) {
            targetSessionId = await ensureActiveSessionId()
          }
          if (!targetSessionId) throw new Error('创建总管会话失败，无法上传附件')
          uploadedAttachments = await uploadPendingAttachments(targetSessionId)
        }
        const res = await rpc('supervisorChatSend', {
          text: clean,
          refs: effectiveRefs,
          ...(uploadedAttachments.length > 0 ? { attachments: uploadedAttachments } : {}),
          ...(targetSessionId ? { sessionId: targetSessionId } : {}),
          workspaceId,
          mode: 'chat',
        })
        if (res && res.ok === false && res.reason) {
          setChatError(res.reason)
          return
        }
        setInputText('')
        attachmentsRef.current = []
        setAttachments([])
        onRefsChange([])
        chatStateSeqRef.current += 1
        await loadChatState()
        if (typeof pollNowRef.current === 'function') await pollNowRef.current()
      } catch (error) {
        const message = describeAttachmentError(String((error && error.message) || error || '发送失败'))
        if (error && error.attachmentId) {
          setAttachments((prev) => {
            const next = markAttachmentError(prev, String(error.attachmentId), message)
            attachmentsRef.current = next
            return next
          })
        }
        setChatError(message.slice(0, 220))
      } finally {
        sendLockRef.current = false
        setSending(false)
      }
    }

    async function handleStop() {
      if (!rpc || !chatState.sessionId) return
      try {
        await rpc('sessionCancel', { sessionId: chatState.sessionId })
      } catch (error) {
        setTip(String((error && error.message) || error || '停止失败'))
      }
    }

    async function handleResetChat() {
      if (!rpc) return
      try {
        await rpc('supervisorChatReset', { reason: 'user-reset' })
        chatStateSeqRef.current += 1
        chatSessionsSeqRef.current += 1
        const blank = reducer.createConversation(null)
        convModelRef.current = blank
        setConv(blank)
        setWithdrawCard(null)
        setChatError(null)
        setSlashMenuState(null)
        setMentionMenuState(null)
        await loadChatState()
        if (drawerKind === 'memory' || drawerKind === 'logs') await loadMemoryAndLogs()
        setTip('已开启新对话（旧会话可在会话管理中切换，长程记忆与日志已保留）')
      } catch (error) {
        setTip(String((error && error.message) || error || '新建会话失败'))
      }
    }

    async function handleSwitchChatSession(targetSessionId) {
      if (!rpc || !targetSessionId || sessionsBusyId) return
      setSessionsBusyId(targetSessionId)
      try {
        const res = await rpc('supervisorChatSessions', { op: 'switch', sessionId: targetSessionId })
        if (!mountedRef.current) return
        chatStateSeqRef.current += 1
        chatSessionsSeqRef.current += 1
        if (res && typeof res === 'object') {
          setChatState((prev) => ({
            ...prev,
            sessionId: res.sessionId || targetSessionId,
            sessions: Array.isArray(res.sessions) ? res.sessions : prev.sessions,
            activeSessionCount: Number.isFinite(Number(res.activeCount))
              ? Number(res.activeCount)
              : prev.activeSessionCount,
            archivedSessionCount: Number.isFinite(Number(res.archivedCount))
              ? Number(res.archivedCount)
              : prev.archivedSessionCount,
          }))
        }
        setWithdrawCard(null)
        setChatError(null)
        await loadChatState()
      } catch (error) {
        if (mountedRef.current) setTip(String((error && error.message) || error || '切换会话失败'))
      } finally {
        if (mountedRef.current) setSessionsBusyId('')
      }
    }

    async function handleArchiveChatSession(targetSessionId, archive = true) {
      if (!rpc || !targetSessionId || sessionsBusyId) return
      setSessionsBusyId(targetSessionId)
      try {
        const res = await rpc('supervisorChatSessions', {
          op: archive ? 'archive' : 'unarchive',
          sessionId: targetSessionId,
        })
        chatStateSeqRef.current += 1
        chatSessionsSeqRef.current += 1
        if (res && typeof res === 'object') {
          setChatState((prev) => ({
            ...prev,
            sessionId: res.sessionId !== undefined ? res.sessionId : prev.sessionId,
            sessions: Array.isArray(res.sessions) ? res.sessions : prev.sessions,
            activeSessionCount: Number.isFinite(Number(res.activeCount))
              ? Number(res.activeCount)
              : prev.activeSessionCount,
            archivedSessionCount: Number.isFinite(Number(res.archivedCount))
              ? Number(res.archivedCount)
              : prev.archivedSessionCount,
          }))
        }
        setTip(archive ? '已归档该总管对话' : '已恢复该总管对话')
        await loadChatState()
      } catch (error) {
        setTip(String((error && error.message) || error || (archive ? '归档会话失败' : '恢复会话失败')))
      } finally {
        setSessionsBusyId('')
      }
    }

    async function handleRequestWithdraw(turn) {
      if (!rpc || !turn || !turn.turnId) return
      setWithdrawCard({
        loading: true,
        turnId: turn.turnId,
        previewData: null,
        confirming: false,
        error: null,
      })
      try {
        const res = await rpc('supervisorChatWithdraw', { turnId: turn.turnId, preview: true })
        if (!res || res.ok === false) {
          setWithdrawCard({
            loading: false,
            turnId: turn.turnId,
            previewData: null,
            confirming: false,
            error: (res && res.error) || '生成撤回预览失败',
          })
          return
        }
        setWithdrawCard({
          loading: false,
          turnId: turn.turnId,
          previewData: res,
          confirming: false,
          error: null,
        })
      } catch (error) {
        setWithdrawCard({
          loading: false,
          turnId: turn.turnId,
          previewData: null,
          confirming: false,
          error: String((error && error.message) || error || '撤回预览失败').slice(0, 200),
        })
      }
    }

    async function handleConfirmWithdraw() {
      if (!rpc || !withdrawCard || !withdrawCard.turnId || withdrawCard.confirming || withdrawLockRef.current) return
      withdrawLockRef.current = true
      setWithdrawCard((prev) => Object.assign({}, prev, { confirming: true, error: null }))
      try {
        const res = await rpc('supervisorChatWithdraw', { turnId: withdrawCard.turnId, preview: false })
        if (!res || res.ok === false) {
          setWithdrawCard((prev) =>
            Object.assign({}, prev, {
              confirming: false,
              error: (res && res.error) || '撤回失败',
            }),
          )
          return
        }
        const rolledList = Array.isArray(res.rolledBackOps) ? res.rolledBackOps : []
        const failedList = Array.isArray(res.failedOps) ? res.failedOps : []
        if (typeof res.refillText === 'string' && res.refillText) {
          setInputText(res.refillText)
        }
        if (Array.isArray(res.refillRefs)) {
          onRefsChange(mergeSupervisorRefs([], res.refillRefs))
        }
        if (failedList.length > 0) {
          const errDetail = String(
            (failedList[0] && (failedList[0].error || failedList[0].message)) || '部分变更回退失败',
          )
          setWithdrawCard((prev) =>
            prev
              ? Object.assign({}, prev, {
                  confirming: false,
                  error: `已撤回消息（回退 ${rolledList.length} 项），但有 ${failedList.length} 项变更回退失败：${errDetail}`,
                })
              : prev,
          )
          setTip(`消息已撤回，但有 ${failedList.length} 项变更回退失败：${errDetail}`)
        } else {
          setWithdrawCard(null)
          setTip(
            rolledList.length > 0 ? `已撤回消息并同步回退 ${rolledList.length} 项变更` : '已撤回该轮消息并回填输入框',
          )
        }
        await loadChatState()
        if (drawerKind === 'memory' || drawerKind === 'logs') await loadMemoryAndLogs()
        onRefreshWorkspaces()
      } catch (error) {
        setWithdrawCard((prev) =>
          Object.assign({}, prev, {
            confirming: false,
            error: String((error && error.message) || error || '撤回执行失败').slice(0, 200),
          }),
        )
      } finally {
        withdrawLockRef.current = false
      }
    }

    async function runStaleScan(staleDays = 7, scope = workspaceId ? 'focused' : 'all') {
      if (!rpc || !workspaceId) return
      const reqSeq = (staleScanSeqRef.current += 1)
      const reqWsId = String(workspaceId)
      setStaleCard({
        loading: true,
        workspaceId: reqWsId,
        staleDays,
        workspaceScope: scope,
        candidates: [],
        selectedIds: [],
        archiving: false,
        error: null,
      })
      try {
        const res = await rpc('supervisorStaleSessions', {
          op: 'scan',
          workspaceId: scope === 'focused' ? reqWsId : '',
          staleDays,
        })
        if (!mountedRef.current || reqSeq !== staleScanSeqRef.current) return
        if (String(activeWorkspaceRef.current || '') !== reqWsId) return
        const candidates = res && Array.isArray(res.candidates) ? res.candidates : []
        setStaleCard({
          loading: false,
          workspaceId: reqWsId,
          staleDays: (res && res.staleDays) || staleDays,
          workspaceScope: scope,
          candidates,
          selectedIds: candidates.map((c) => c.sessionId),
          archiving: false,
          error: null,
        })
      } catch (error) {
        if (!mountedRef.current || reqSeq !== staleScanSeqRef.current) return
        if (String(activeWorkspaceRef.current || '') !== reqWsId) return
        setStaleCard((prev) =>
          prev
            ? Object.assign({}, prev, {
                loading: false,
                error: String((error && error.message) || error || '扫描过时会话失败').slice(0, 200),
              })
            : prev,
        )
      }
    }

    async function handleConfirmStaleArchive() {
      if (!rpc || !staleCard || staleCard.archiving || staleArchiveLockRef.current) return
      const chosen = Array.isArray(staleCard.selectedIds) ? staleCard.selectedIds : []
      if (chosen.length === 0) return
      const targetWsId = staleCard.workspaceId || workspaceId || ''
      staleArchiveLockRef.current = true
      setStaleCard((prev) => Object.assign({}, prev, { archiving: true, error: null }))
      try {
        const res = await rpc('supervisorStaleSessions', {
          op: 'archive',
          sessionIds: chosen,
          workspaceId: staleCard.workspaceScope === 'focused' ? targetWsId : '',
          turnId: latestActiveTurn ? latestActiveTurn.turnId : null,
        })
        const archivedList = res && Array.isArray(res.archived) ? res.archived : []
        const failedList = res && Array.isArray(res.failed) ? res.failed : []
        if ((res && res.ok === false) || failedList.length > 0) {
          const failedIds = new Set(failedList.map((item) => item && item.sessionId).filter(Boolean))
          const firstErr = String(
            (failedList[0] && (failedList[0].error || failedList[0].message)) ||
              (res && res.error) ||
              '部分会话归档失败',
          )
          const msg =
            archivedList.length > 0
              ? `已归档 ${archivedList.length} 个，${failedList.length} 个失败：${firstErr}`
              : `归档失败：${firstErr}`
          setStaleCard((prev) =>
            prev
              ? Object.assign({}, prev, {
                  archiving: false,
                  candidates:
                    failedIds.size > 0
                      ? (prev.candidates || []).filter((c) => failedIds.has(c.sessionId))
                      : prev.candidates,
                  selectedIds:
                    failedIds.size > 0 ? (prev.selectedIds || []).filter((id) => failedIds.has(id)) : prev.selectedIds,
                  error: msg,
                })
              : prev,
          )
          setTip(msg)
        } else {
          setStaleCard(null)
          setTip(`已批量归档 ${archivedList.length} 个过时会话`)
        }
        await loadChatState()
        if (drawerKind === 'memory' || drawerKind === 'logs') await loadMemoryAndLogs()
        onRefreshWorkspaces()
      } catch (error) {
        setStaleCard((prev) =>
          Object.assign({}, prev, {
            archiving: false,
            error: String((error && error.message) || error || '批量归档失败').slice(0, 200),
          }),
        )
      } finally {
        staleArchiveLockRef.current = false
      }
    }

    async function handlePreviewOrganize() {
      if (!rpc || !workspaceId) {
        setTip('请先在中栏选择一个工作区，再预览文件整理方案')
        return
      }
      const reqSeq = (organizePreviewSeqRef.current += 1)
      const reqWsId = String(workspaceId)
      const reqWsTitle = workspaceTitle
      setOrganizeCard({
        loading: true,
        workspaceId: reqWsId,
        workspaceTitle: reqWsTitle,
        workspaceRoot: '',
        operations: [],
        selectedIds: [],
        executing: false,
        error: null,
      })
      try {
        const res = await rpc('supervisorOrganizeFiles', { op: 'preview', workspaceId: reqWsId })
        if (!mountedRef.current || reqSeq !== organizePreviewSeqRef.current) return
        if (String(activeWorkspaceRef.current || '') !== reqWsId) return
        const ops = res && Array.isArray(res.operations) ? res.operations : []
        setOrganizeCard({
          loading: false,
          workspaceId: (res && res.workspaceId) || reqWsId,
          workspaceTitle: (res && res.workspaceTitle) || reqWsTitle,
          workspaceRoot: (res && res.workspaceRoot) || '',
          operations: ops,
          selectedIds: ops.map((op) => op.id),
          executing: false,
          error: null,
        })
      } catch (error) {
        if (!mountedRef.current || reqSeq !== organizePreviewSeqRef.current) return
        if (String(activeWorkspaceRef.current || '') !== reqWsId) return
        setOrganizeCard({
          loading: false,
          workspaceId: reqWsId,
          workspaceTitle: reqWsTitle,
          workspaceRoot: '',
          operations: [],
          selectedIds: [],
          executing: false,
          error: String((error && error.message) || error || '生成整理方案失败').slice(0, 200),
        })
      }
    }

    async function handleExecuteOrganize() {
      if (!rpc || !organizeCard || organizeCard.executing || organizeExecLockRef.current) return
      const chosenSet = new Set(organizeCard.selectedIds || [])
      const allOps = Array.isArray(organizeCard.operations) ? organizeCard.operations : []
      const availableMkdirKeys = new Set()
      const selectedMkdirKeys = new Set()
      for (const op of allOps) {
        if (op && op.kind === 'mkdir') {
          const fk = folderKeyForOp(op)
          if (fk) {
            availableMkdirKeys.add(fk)
            if (chosenSet.has(op.id)) selectedMkdirKeys.add(fk)
          }
        }
      }
      const chosenOps = allOps.filter((op) => {
        if (!op || !chosenSet.has(op.id)) return false
        if (op.kind === 'move') {
          const fk = folderKeyForOp(op)
          if (fk && availableMkdirKeys.has(fk) && !selectedMkdirKeys.has(fk)) return false
        }
        return true
      })
      if (chosenOps.length === 0) return

      organizeExecLockRef.current = true
      setOrganizeCard((prev) => Object.assign({}, prev, { executing: true, error: null }))
      const opJobId = 'sup-org-' + Date.now().toString(36) + '-' + (organizeJobSeq += 1)
      if (notificationCenter && typeof notificationCenter.upsertTask === 'function') {
        notificationCenter.upsertTask({
          jobId: opJobId,
          kind: 'supervisorOrganize',
          label: `正在整理工作区文件（${chosenOps.length} 项）`,
          status: 'running',
          phase: 'processing',
          totalItems: chosenOps.length,
          completedItems: 0,
          scanComplete: true,
          currentName: organizeCard.workspaceTitle || '',
          detailText: '正在移动与归类工作区文件…',
          cancellable: false,
          visible: true,
        })
      }
      try {
        const res = await rpc('supervisorOrganizeFiles', {
          op: 'execute',
          workspaceId: organizeCard.workspaceId,
          operations: chosenOps,
          turnId: latestActiveTurn ? latestActiveTurn.turnId : null,
        })
        const doneList = res && Array.isArray(res.done) ? res.done : []
        const failedList = res && Array.isArray(res.failed) ? res.failed : []
        const doneCount = doneList.length
        const hasFailures = (res && res.ok === false) || failedList.length > 0
        if (hasFailures) {
          const firstErr = String(
            (failedList[0] && (failedList[0].error || failedList[0].message)) || (res && res.error) || '部分操作失败',
          )
          const msg =
            doneCount > 0
              ? `已完成 ${doneCount} 项，${failedList.length} 项失败：${firstErr}`
              : `工作区文件整理失败：${firstErr}`
          if (notificationCenter && typeof notificationCenter.settleTask === 'function') {
            notificationCenter.settleTask(opJobId, {
              kind: 'supervisorOrganize',
              label: doneCount > 0 ? `文件整理部分失败（${doneCount}/${chosenOps.length}）` : '工作区文件整理失败',
              status: 'error',
              totalItems: chosenOps.length,
              completedItems: doneCount,
              detailText: msg,
              currentName: organizeCard.workspaceTitle || '',
            })
          } else {
            setTip(msg)
          }
          setOrganizeCard((prev) =>
            prev
              ? Object.assign({}, prev, {
                  executing: false,
                  error: msg,
                })
              : prev,
          )
        } else {
          setOrganizeCard(null)
          if (notificationCenter && typeof notificationCenter.settleTask === 'function') {
            notificationCenter.settleTask(opJobId, {
              kind: 'supervisorOrganize',
              label: `已完成 ${doneCount} 项工作区文件整理`,
              status: 'done',
              totalItems: chosenOps.length,
              completedItems: doneCount,
              detailText: '可 Ctrl+Z 或在对话中撤回回退',
              currentName: organizeCard.workspaceTitle || '',
            })
          } else {
            setTip(`已完成 ${doneCount} 项工作区文件整理（可 Ctrl+Z 或撤回回退）`)
          }
        }
        await loadChatState()
        if (drawerKind === 'memory' || drawerKind === 'logs') await loadMemoryAndLogs()
        onRefreshWorkspaces()
      } catch (error) {
        const errMsg = String((error && error.message) || error || '文件整理执行失败').slice(0, 200)
        if (notificationCenter && typeof notificationCenter.settleTask === 'function') {
          notificationCenter.settleTask(opJobId, {
            kind: 'supervisorOrganize',
            label: '工作区文件整理失败',
            status: 'error',
            detailText: errMsg,
            currentName: organizeCard.workspaceTitle || '',
          })
        }
        setOrganizeCard((prev) =>
          Object.assign({}, prev, {
            executing: false,
            error: errMsg,
          }),
        )
      } finally {
        organizeExecLockRef.current = false
      }
    }

    async function handleSaveMemory(scope) {
      if (!rpc || memoryData.saving || memorySavingRef.current) return
      const targetWsId = workspaceId ? String(workspaceId) : ''
      if (scope === 'workspace') {
        if (
          !targetWsId ||
          memoryData.loading ||
          memoryData.workspaceLoadedId !== targetWsId ||
          String(activeWorkspaceRef.current || '') !== targetWsId
        ) {
          setTip('当前工作区记忆尚未加载完成，请稍后再保存')
          return
        }
      }
      memorySavingRef.current = true
      const content = scope === 'workspace' ? memoryData.workspaceContent : memoryData.globalContent
      setMemoryData((prev) => Object.assign({}, prev, { saving: true, error: null }))
      try {
        await rpc('supervisorMemory', {
          op: 'save',
          scope,
          workspaceId: scope === 'workspace' ? targetWsId : '',
          workspaceTitle: scope === 'workspace' ? workspaceTitle : '',
          content,
        })
        setTip(scope === 'workspace' ? '已保存当前工作区长期记忆' : '已保存全局长期记忆')
        await loadMemoryAndLogs()
        await loadChatState()
      } catch (error) {
        setMemoryData((prev) =>
          Object.assign({}, prev, {
            saving: false,
            error: String((error && error.message) || error || '保存记忆失败').slice(0, 200),
          }),
        )
      } finally {
        memorySavingRef.current = false
        setMemoryData((prev) => Object.assign({}, prev, { saving: false }))
      }
    }

    function handleRemoveRef(ref) {
      if (!ref || !ref.id) return
      if (refs.some((item) => item.id === ref.id)) {
        onRefsChange(refs.filter((item) => item.id !== ref.id))
      }
      if (autoSelectionRefs.some((item) => item.id === ref.id)) {
        setDismissedAuto((prev) => {
          const base = prev.sig === selectionSig ? prev.ids : []
          if (base.includes(ref.id)) return prev
          return { sig: selectionSig, ids: base.concat([ref.id]) }
        })
      }
    }

    function renderModeFloat() {
      return h(
        'div',
        {
          className: 'fm-wm-sup-mode-float',
          'data-fm-wm-sup-mode': chatMode,
          'data-menu-open': composerMenu ? '1' : '0',
        },
        h(
          'div',
          { className: 'fm-wm-pv-seg fm-wm-sup-mode-seg', role: 'group', 'aria-label': '对话模式' },
          h(
            'button',
            {
              type: 'button',
              className: 'fm-wm-pv-seg-btn' + (chatMode === 'chat' ? ' on' : ''),
              'data-fm-wm-sup-mode-btn': 'chat',
              'aria-pressed': chatMode === 'chat' ? 'true' : 'false',
              title: '轻量问答、会话/文件治理与记忆沉淀',
              onClick: () => onChatModeChange('chat'),
            },
            'Chat',
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'fm-wm-pv-seg-btn' + (chatMode === 'task' ? ' on' : ''),
              'data-fm-wm-sup-mode-btn': 'task',
              'aria-pressed': chatMode === 'task' ? 'true' : 'false',
              title: '长期项目主线与多智能体流水线（阶段 3，当前已搁置）',
              onClick: () => onChatModeChange('task'),
            },
            'Task',
          ),
        ),
      )
    }

    function renderSessionsDrawer() {
      const allSessions = Array.isArray(chatState.sessions) ? chatState.sessions : []
      const activeList = allSessions.filter((s) => s && !s.archived)
      const archivedList = allSessions.filter((s) => s && s.archived)
      const visibleList = sessionsTab === 'archived' ? archivedList : activeList
      return h(
        'div',
        { className: 'fm-wm-sup-drawer', 'data-fm-wm-sup-drawer': 'sessions' },
        h(
          'div',
          { className: 'fm-wm-sup-drawer-head' },
          h(
            'div',
            { className: 'fm-wm-pv-seg' },
            h(
              'button',
              {
                type: 'button',
                className: 'fm-wm-pv-seg-btn' + (sessionsTab === 'active' ? ' on' : ''),
                'data-fm-wm-sup-sessions-tab': 'active',
                onClick: () => setSessionsTab('active'),
              },
              `活跃 (${activeList.length})`,
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'fm-wm-pv-seg-btn' + (sessionsTab === 'archived' ? ' on' : ''),
                'data-fm-wm-sup-sessions-tab': 'archived',
                onClick: () => setSessionsTab('archived'),
              },
              `已归档 (${archivedList.length})`,
            ),
          ),
          h(
            'div',
            { className: 'fm-wm-sup-drawer-head-right' },
            h(
              'button',
              {
                type: 'button',
                className: 'fm-wm-sup-mini-btn',
                'data-fm-wm-sup-session-new': '1',
                title: '新建总管对话',
                onClick: () => {
                  handleResetChat()
                  setDrawerKind(null)
                },
              },
              supIcon(h, 'newChat', 11),
              h('span', null, '新建'),
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'fm-wm-sup-mini-btn',
                'data-fm-wm-sup-drawer-close': '1',
                onClick: () => setDrawerKind(null),
              },
              '收起',
            ),
          ),
        ),
        visibleList.length === 0
          ? h(
              'div',
              { className: 'fm-wm-sup-drawer-empty' },
              sessionsTab === 'archived' ? '暂无已归档的总管会话。' : '暂无历史总管会话，发送消息即可创建。',
            )
          : h(
              'div',
              { className: 'fm-wm-sup-session-list', 'data-fm-wm-sup-session-list': sessionsTab },
              visibleList.map((sess) => {
                const isCurrent = Boolean(sess.sessionId && sess.sessionId === chatState.sessionId)
                const isBusy = sessionsBusyId === sess.sessionId
                return h(
                  'div',
                  {
                    key: sess.sessionId,
                    className: 'fm-wm-sup-session-row' + (isCurrent ? ' active' : ''),
                    'data-fm-wm-sup-session-item': sess.sessionId,
                  },
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'fm-wm-sup-session-main',
                      'data-fm-wm-sup-session-switch': sess.sessionId,
                      disabled: isBusy,
                      title: sess.title || sess.sessionId,
                      onClick: () => handleSwitchChatSession(sess.sessionId),
                    },
                    h('span', {
                      className: 'fm-wm-sup-session-dot' + (sess.running ? ' running' : isCurrent ? ' active' : ''),
                      'aria-hidden': 'true',
                    }),
                    h('span', { className: 'fm-wm-sup-session-title' }, sess.title || '总管对话'),
                    sess.updatedAt
                      ? h('span', { className: 'fm-wm-sup-session-meta' }, formatRelativeTime(sess.updatedAt, now()))
                      : null,
                  ),
                  sess.archived
                    ? h(
                        'button',
                        {
                          type: 'button',
                          className: 'fm-wm-pv-icon-btn fm-wm-sup-session-act',
                          'data-fm-wm-sup-session-unarchive': sess.sessionId,
                          disabled: isBusy,
                          title: '恢复此会话',
                          'aria-label': '恢复此会话',
                          onClick: (event) => {
                            event.stopPropagation()
                            handleArchiveChatSession(sess.sessionId, false)
                          },
                        },
                        supIcon(h, 'unarchive', 12),
                      )
                    : h(
                        'button',
                        {
                          type: 'button',
                          className: 'fm-wm-pv-icon-btn fm-wm-sup-session-act',
                          'data-fm-wm-sup-session-archive': sess.sessionId,
                          disabled: isBusy,
                          title: '归档此会话',
                          'aria-label': '归档此会话',
                          onClick: (event) => {
                            event.stopPropagation()
                            handleArchiveChatSession(sess.sessionId, true)
                          },
                        },
                        supIcon(h, 'archive', 12),
                      ),
                )
              }),
            ),
      )
    }

    function renderDrawer() {
      if (!drawerKind) return null
      if (drawerKind === 'sessions') return renderSessionsDrawer()
      return h(
        'div',
        { className: 'fm-wm-sup-drawer', 'data-fm-wm-sup-drawer': drawerKind },
        h(
          'div',
          { className: 'fm-wm-sup-drawer-head' },
          h(
            'div',
            { className: 'fm-wm-pv-seg' },
            h(
              'button',
              {
                type: 'button',
                className: 'fm-wm-pv-seg-btn' + (drawerKind === 'memory' ? ' on' : ''),
                'data-fm-wm-sup-drawer-tab': 'memory',
                onClick: () => setDrawerKind('memory'),
              },
              supIcon(h, 'memory', 11),
              h('span', null, '记忆'),
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'fm-wm-pv-seg-btn' + (drawerKind === 'logs' ? ' on' : ''),
                'data-fm-wm-sup-drawer-tab': 'logs',
                onClick: () => setDrawerKind('logs'),
              },
              supIcon(h, 'logs', 11),
              h('span', null, `日志 (${(chatState.logCounts && chatState.logCounts.messages) || 0})`),
            ),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'fm-wm-sup-mini-btn',
              'data-fm-wm-sup-drawer-close': '1',
              onClick: () => setDrawerKind(null),
            },
            '收起',
          ),
        ),
        memoryData.error ? h('div', { className: 'fm-wm-sup-error-box' }, memoryData.error) : null,
        drawerKind === 'memory'
          ? h(
              'div',
              { className: 'fm-wm-sup-drawer-body' },
              h(
                'div',
                { className: 'fm-wm-sup-subtabs' },
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'fm-wm-sup-mini-btn' + (memoryScopeTab === 'global' ? ' on' : ''),
                    'data-fm-wm-sup-memory-scope': 'global',
                    onClick: () => setMemoryScopeTab('global'),
                  },
                  '全局记忆',
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'fm-wm-sup-mini-btn' + (memoryScopeTab === 'workspace' ? ' on' : ''),
                    'data-fm-wm-sup-memory-scope': 'workspace',
                    disabled: !workspaceId,
                    onClick: () => setMemoryScopeTab('workspace'),
                  },
                  workspaceId ? `工作区 · ${workspaceTitle}` : '未选工作区',
                ),
              ),
              h('textarea', {
                className: 'fm-wm-sup-memory-input',
                'data-fm-wm-sup-memory-editor': memoryScopeTab,
                rows: 5,
                disabled:
                  memoryScopeTab === 'workspace' &&
                  (!workspaceId || memoryData.loading || memoryData.workspaceLoadedId !== workspaceId),
                value: memoryScopeTab === 'workspace' ? memoryData.workspaceContent : memoryData.globalContent,
                placeholder:
                  memoryScopeTab === 'workspace'
                    ? '记录该工作区的长期约束、目录偏好或架构约定（每次对话自动注入）…'
                    : '记录跨工作区的个人偏好、交互习惯或永久规则（每次对话自动注入）…',
                onChange: (event) => {
                  const val = event && event.target ? event.target.value : ''
                  setMemoryData((prev) =>
                    memoryScopeTab === 'workspace'
                      ? Object.assign({}, prev, { workspaceContent: val })
                      : Object.assign({}, prev, { globalContent: val }),
                  )
                },
              }),
              h(
                'div',
                { className: 'fm-wm-sup-drawer-foot' },
                h('span', { className: 'fm-wm-sup-note' }, '本地持久化 · 重置/撤回对话均保留'),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'fm-wm-sup-mini-btn primary',
                    'data-fm-wm-sup-memory-save': memoryScopeTab,
                    disabled:
                      memoryData.saving ||
                      (memoryScopeTab === 'workspace' &&
                        (!workspaceId || memoryData.loading || memoryData.workspaceLoadedId !== workspaceId)),
                    onClick: () => handleSaveMemory(memoryScopeTab),
                  },
                  memoryData.saving ? '保存中…' : '保存记忆',
                ),
              ),
            )
          : h(
              'div',
              { className: 'fm-wm-sup-drawer-body' },
              h(
                'div',
                { className: 'fm-wm-sup-subtabs' },
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'fm-wm-sup-mini-btn' + (logKindTab === 'messages' ? ' on' : ''),
                    'data-fm-wm-sup-log-kind': 'messages',
                    onClick: () => setLogKindTab('messages'),
                  },
                  `消息账本 (${memoryData.messages.length})`,
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'fm-wm-sup-mini-btn' + (logKindTab === 'operations' ? ' on' : ''),
                    'data-fm-wm-sup-log-kind': 'operations',
                    onClick: () => setLogKindTab('operations'),
                  },
                  `操作日志 (${memoryData.operations.length})`,
                ),
              ),
              h(
                'div',
                { className: 'fm-wm-sup-log-list', 'data-fm-wm-sup-log-list': logKindTab },
                (logKindTab === 'operations' ? memoryData.operations : memoryData.messages).length === 0
                  ? h('div', { className: 'fm-wm-sup-drawer-empty' }, '暂无不可变审计记录。')
                  : (logKindTab === 'operations' ? memoryData.operations : memoryData.messages)
                      .slice(0, 30)
                      .map((entry, idx) =>
                        h(
                          'div',
                          { key: entry.id || 'log-' + idx, className: 'fm-wm-sup-log-item' },
                          h(
                            'div',
                            { className: 'fm-wm-sup-log-head' },
                            h('span', { className: 'fm-wm-sup-kind-badge' }, String(entry.kind || 'event')),
                            entry.t
                              ? h('span', { className: 'fm-wm-sup-note' }, formatRelativeTime(entry.t, now()))
                              : null,
                          ),
                          h(
                            'div',
                            { className: 'fm-wm-sup-log-text' },
                            entry.text ? String(entry.text).slice(0, 180) : JSON.stringify(entry).slice(0, 180),
                          ),
                        ),
                      ),
              ),
            ),
      )
    }

    function renderStaleCard() {
      if (!staleCard) return null
      const selectedSet = new Set(staleCard.selectedIds || [])
      return h(
        'div',
        { className: 'fm-wm-sup-gov-card', 'data-fm-wm-sup-gov': 'stale' },
        h(
          'div',
          { className: 'fm-wm-sup-card-head' },
          h('span', { className: 'fm-wm-sup-card-title' }, '清理过时会话'),
          h('button', { type: 'button', className: 'fm-wm-sup-mini-btn', onClick: () => setStaleCard(null) }, '关闭'),
        ),
        h(
          'div',
          { className: 'fm-wm-sup-subtabs' },
          STALE_DAY_OPTIONS.map((days) =>
            h(
              'button',
              {
                key: 'day-' + days,
                type: 'button',
                className: 'fm-wm-sup-mini-btn' + (staleCard.staleDays === days ? ' on' : ''),
                'data-fm-wm-sup-stale-days': String(days),
                onClick: () => runStaleScan(days, staleCard.workspaceScope),
              },
              `${days}天+`,
            ),
          ),
          workspaceId
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'fm-wm-sup-mini-btn' + (staleCard.workspaceScope === 'focused' ? ' on' : ''),
                  onClick: () =>
                    runStaleScan(staleCard.staleDays, staleCard.workspaceScope === 'focused' ? 'all' : 'focused'),
                },
                staleCard.workspaceScope === 'focused' ? '仅当前工作区' : '全部工作区',
              )
            : null,
        ),
        staleCard.error ? h('div', { className: 'fm-wm-sup-error-box' }, staleCard.error) : null,
        staleCard.loading
          ? h('div', { className: 'fm-wm-sup-drawer-empty' }, '正在扫描已完成且无挂起的闲置会话…')
          : staleCard.candidates.length === 0
            ? h(
                'div',
                { className: 'fm-wm-sup-drawer-empty' },
                `未发现超过 ${staleCard.staleDays} 天未活跃的可归档普通会话。`,
              )
            : [
                h(
                  'div',
                  { key: 'list', className: 'fm-wm-sup-gov-list' },
                  staleCard.candidates.map((c) => {
                    const checked = selectedSet.has(c.sessionId)
                    return h(
                      'label',
                      { key: c.sessionId, className: 'fm-wm-sup-gov-item' },
                      h('input', {
                        type: 'checkbox',
                        checked,
                        onChange: () => {
                          setStaleCard((prev) => {
                            if (!prev) return prev
                            const nextSet = new Set(prev.selectedIds || [])
                            if (nextSet.has(c.sessionId)) nextSet.delete(c.sessionId)
                            else nextSet.add(c.sessionId)
                            return Object.assign({}, prev, { selectedIds: Array.from(nextSet) })
                          })
                        },
                      }),
                      h('span', { className: 'fm-wm-sup-gov-label', title: c.title }, c.title),
                      h(
                        'span',
                        { className: 'fm-wm-sup-note' },
                        `${c.workspaceTitle ? c.workspaceTitle + ' · ' : ''}${c.inactiveDays}天未动`,
                      ),
                    )
                  }),
                ),
                h(
                  'div',
                  { key: 'foot', className: 'fm-wm-sup-drawer-foot' },
                  h('span', { className: 'fm-wm-sup-note' }, `已选 ${selectedSet.size}/${staleCard.candidates.length}`),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'fm-wm-sup-mini-btn primary',
                      'data-fm-wm-sup-stale-confirm': '1',
                      disabled: selectedSet.size === 0 || staleCard.archiving,
                      onClick: handleConfirmStaleArchive,
                    },
                    staleCard.archiving ? '归档中…' : `确认归档选中 (${selectedSet.size})`,
                  ),
                ),
              ],
      )
    }

    function renderOrganizeCard() {
      if (!organizeCard) return null
      const selectedSet = new Set(organizeCard.selectedIds || [])
      return h(
        'div',
        { className: 'fm-wm-sup-gov-card', 'data-fm-wm-sup-gov': 'organize' },
        h(
          'div',
          { className: 'fm-wm-sup-card-head' },
          h('span', { className: 'fm-wm-sup-card-title' }, `文件整理方案 · ${organizeCard.workspaceTitle}`),
          h(
            'button',
            { type: 'button', className: 'fm-wm-sup-mini-btn', onClick: () => setOrganizeCard(null) },
            '关闭',
          ),
        ),
        organizeCard.error ? h('div', { className: 'fm-wm-sup-error-box' }, organizeCard.error) : null,
        organizeCard.loading
          ? h('div', { className: 'fm-wm-sup-drawer-empty' }, '正在分析工作区根目录散落文件…')
          : organizeCard.operations.length === 0
            ? h('div', { className: 'fm-wm-sup-drawer-empty' }, '当前工作区根目录已较整洁，无需整理的散落非代码文件。')
            : [
                h(
                  'div',
                  { key: 'list', className: 'fm-wm-sup-gov-list' },
                  organizeCard.operations.map((op) => {
                    const checked = selectedSet.has(op.id)
                    const label =
                      op.kind === 'mkdir'
                        ? `新建目录 ${op.relativePath || op.folder}`
                        : `移动 ${op.relativeFrom || op.name} → ${op.relativeTo || op.to}`
                    return h(
                      'label',
                      { key: op.id, className: 'fm-wm-sup-gov-item' },
                      h('input', {
                        type: 'checkbox',
                        checked,
                        onChange: () => {
                          setOrganizeCard((prev) => {
                            if (!prev) return prev
                            const ops = Array.isArray(prev.operations) ? prev.operations : []
                            const nextSet = new Set(prev.selectedIds || [])
                            const willCheck = !nextSet.has(op.id)
                            if (willCheck) {
                              nextSet.add(op.id)
                              if (op.kind === 'move') {
                                const fk = folderKeyForOp(op)
                                if (fk) {
                                  for (const candidate of ops) {
                                    if (candidate && candidate.kind === 'mkdir' && folderKeyForOp(candidate) === fk) {
                                      nextSet.add(candidate.id)
                                    }
                                  }
                                }
                              }
                            } else {
                              nextSet.delete(op.id)
                              if (op.kind === 'mkdir') {
                                const fk = folderKeyForOp(op)
                                if (fk) {
                                  for (const candidate of ops) {
                                    if (candidate && candidate.kind === 'move' && folderKeyForOp(candidate) === fk) {
                                      nextSet.delete(candidate.id)
                                    }
                                  }
                                }
                              }
                            }
                            return Object.assign({}, prev, { selectedIds: Array.from(nextSet) })
                          })
                        },
                      }),
                      h(
                        'span',
                        { className: 'fm-wm-sup-kind-badge' },
                        op.kind === 'mkdir' ? '建目录' : op.categoryLabel || '移动',
                      ),
                      h('span', { className: 'fm-wm-sup-gov-label', title: label }, label),
                    )
                  }),
                ),
                h(
                  'div',
                  { key: 'foot', className: 'fm-wm-sup-drawer-foot' },
                  h('span', { className: 'fm-wm-sup-note' }, '保护代码/配置文件，支持 Ctrl+Z 撤销'),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'fm-wm-sup-mini-btn primary',
                      'data-fm-wm-sup-organize-confirm': '1',
                      disabled: selectedSet.size === 0 || organizeCard.executing,
                      onClick: handleExecuteOrganize,
                    },
                    organizeCard.executing ? '执行中…' : `确认执行 (${selectedSet.size})`,
                  ),
                ),
              ],
      )
    }

    function renderWithdrawCard() {
      if (!withdrawCard) return null
      const preview = withdrawCard.previewData
      const ops = preview && Array.isArray(preview.operations) ? preview.operations : []
      return h(
        'div',
        { className: 'fm-wm-sup-gov-card fm-wm-sup-gov-warn', 'data-fm-wm-sup-gov': 'withdraw' },
        h(
          'div',
          { className: 'fm-wm-sup-card-head' },
          h('span', { className: 'fm-wm-sup-card-title' }, '撤回消息并同步回退确认'),
          h(
            'button',
            { type: 'button', className: 'fm-wm-sup-mini-btn', onClick: () => setWithdrawCard(null) },
            '取消',
          ),
        ),
        withdrawCard.error ? h('div', { className: 'fm-wm-sup-error-box' }, withdrawCard.error) : null,
        withdrawCard.loading
          ? h('div', { className: 'fm-wm-sup-drawer-empty' }, '正在计算回退影响范围…')
          : preview
            ? [
                h(
                  'div',
                  { key: 'summary', className: 'fm-wm-sup-note' },
                  `将通过 sessionFork 回退到该条消息之前（波及 ${preview.affectedTurnCount || 1} 轮），并把原消息填回输入框。`,
                ),
                ops.length > 0
                  ? h(
                      'div',
                      { key: 'ops', className: 'fm-wm-sup-gov-list' },
                      ops.map((op, idx) =>
                        h(
                          'div',
                          { key: op.id || 'op-' + idx, className: 'fm-wm-sup-gov-item' },
                          h('span', { className: 'fm-wm-sup-kind-badge' }, String(op.kind || '回退')),
                          h('span', { className: 'fm-wm-sup-gov-label' }, op.label || JSON.stringify(op).slice(0, 80)),
                        ),
                      ),
                    )
                  : h('div', { key: 'no-ops', className: 'fm-wm-sup-note' }, '该轮暂无关联的文件改动或会话归档记录。'),
                h(
                  'div',
                  { key: 'foot', className: 'fm-wm-sup-drawer-foot' },
                  h('span', { className: 'fm-wm-sup-note' }, '审计日志仍保留历史快照'),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'fm-wm-sup-mini-btn primary',
                      'data-fm-wm-sup-withdraw-confirm': withdrawCard.turnId,
                      disabled: withdrawCard.confirming,
                      onClick: handleConfirmWithdraw,
                    },
                    withdrawCard.confirming ? '正在回退…' : '确认撤回并回退',
                  ),
                ),
              ]
            : null,
      )
    }

    function renderSlashMenu(menu, closing) {
      const children = []
      let lastKind = ''
      const items = Array.isArray(menu && menu.items) ? menu.items : []
      for (let index = 0; index < items.length; index += 1) {
        const item = items[index]
        const secKind = item.kind === 'command' ? 'command' : 'skill'
        if (secKind !== lastKind) {
          lastKind = secKind
          children.push(
            h(
              'div',
              { key: 'sec-' + secKind + '-' + index, className: 'fm-mention-section', role: 'presentation' },
              secKind === 'command' ? '命令' : '技能',
            ),
          )
        }
        children.push(
          h(
            'button',
            {
              key: item.id,
              type: 'button',
              role: 'option',
              'aria-selected': index === menu.index ? 'true' : 'false',
              className: 'fm-mention-item fm-slash-item' + (index === menu.index ? ' fm-active' : ''),
              title: '/' + item.name + (item.description ? ' — ' + item.description : ''),
              onMouseDown: (event) => event.preventDefault(),
              onClick: (event) => {
                event.stopPropagation()
                pickSlashItem(index)
              },
            },
            h(
              'span',
              { className: 'fm-mention-glyph', 'aria-hidden': 'true' },
              supIcon(h, item.kind === 'command' ? 'command' : 'skill', 12),
            ),
            h('span', { className: 'fm-mention-name' }, '/' + item.name),
            item.description ? h('span', { className: 'fm-mention-path' }, item.description) : null,
            item.kind === 'command' && item.hint ? h('span', { className: 'fm-slash-hint' }, item.hint) : null,
            item.kind === 'skill'
              ? h('span', { className: 'fm-slash-badge' }, item.modelInvocable === false ? '仅用户' : '技能')
              : null,
          ),
        )
      }
      return h(
        'div',
        {
          className: 'fm-mention-menu fm-slash-menu' + (closing ? ' is-closing' : ''),
          role: 'listbox',
          'aria-label': '技能与命令',
          'data-fm-wm-sup-slash-menu': '1',
          onMouseDown: (event) => event.preventDefault(),
        },
        children,
      )
    }

    function renderMentionMenu(menu, closing) {
      const items = Array.isArray(menu && menu.items) ? menu.items : []
      const dirLabel = String((menu && menu.dirLabel) || '')
      const hasDir = items.some((it) => it && it.dir === true)
      const showHeader = items.length > 0 || Boolean(dirLabel) || Boolean(menu && (menu.loading || menu.emptyDir))
      return h(
        'div',
        {
          className: 'fm-mention-menu' + (closing ? ' is-closing' : ''),
          role: 'listbox',
          'aria-label': '路径候选',
          'data-fm-wm-sup-mention-menu': '1',
          onMouseDown: (event) => event.preventDefault(),
        },
        showHeader
          ? h(
              'div',
              { className: 'fm-mention-section fm-mention-section-row', role: 'presentation' },
              h(
                'span',
                { className: 'fm-mention-section-title' },
                dirLabel ? '文件与目录 · ' + dirLabel : '文件与目录',
              ),
              hasDir ? h('span', { className: 'fm-mention-section-hint' }, 'Tab 进入目录') : null,
            )
          : null,
        items.length === 0 && menu && menu.loading
          ? h('div', { className: 'fm-mention-empty', role: 'status' }, '正在读取目录…')
          : items.length === 0 && menu && menu.emptyDir
            ? h('div', { className: 'fm-mention-empty', role: 'status' }, '空目录')
            : null,
        items.map((item, index) =>
          h(
            'button',
            {
              key: item.path,
              type: 'button',
              role: 'option',
              'aria-selected': index === menu.index ? 'true' : 'false',
              className: 'fm-mention-item' + (index === menu.index ? ' fm-active' : ''),
              title: item.dir ? item.path + '（Tab 进入目录，Enter 插入）' : item.path,
              onMouseDown: (event) => event.preventDefault(),
              onClick: (event) => {
                event.stopPropagation()
                pickMentionItem(index)
              },
            },
            h(
              'span',
              { className: 'fm-mention-glyph', 'aria-hidden': 'true' },
              supIcon(h, item.dir ? 'folder' : 'file', 12),
            ),
            h('span', { className: 'fm-mention-name' }, item.dir ? item.name + '/' : item.name),
            h('span', { className: 'fm-mention-path' }, item.path),
            item.dir
              ? h(
                  'span',
                  {
                    role: 'button',
                    className: 'fm-mention-drill',
                    title: '进入目录 (Tab)',
                    'aria-label': '进入目录 ' + item.name,
                    onMouseDown: (event) => {
                      event.preventDefault()
                      event.stopPropagation()
                    },
                    onClick: (event) => {
                      event.preventDefault()
                      event.stopPropagation()
                      drillMentionItem(index)
                    },
                  },
                  '›',
                )
              : null,
          ),
        ),
      )
    }

    function renderMessages() {
      const rows = conv && Array.isArray(conv.rows) ? conv.rows : []
      const live = conv && conv.live ? conv.live : null
      if (rows.length === 0 && !live) {
        return h(
          'div',
          { className: 'fm-wm-sup-empty fm-wm-sup-chat-empty', 'data-fm-wm-sup-chat-empty': '1' },
          h('div', { className: 'fm-wm-sup-empty-icon' }, supIcon(h, 'chatHero', 18)),
          h('div', { className: 'fm-wm-sup-empty-title' }, 'AI 总管 · Chat 模式'),
          h(
            'div',
            { className: 'fm-wm-sup-empty-note' },
            '运行在隔离的隐藏管理会话，中栏选中的工作区或会话会自动作为上下文引用，随时提问、分析进展或执行治理操作。',
          ),
          h(
            'div',
            { className: 'fm-wm-sup-empty-hints' },
            h('span', { className: 'fm-wm-sup-empty-hint' }, '输入 / 调用技能与命令'),
            h('span', { className: 'fm-wm-sup-empty-hint' }, '支持上传文件与图片'),
            h('span', { className: 'fm-wm-sup-empty-hint' }, '支持撤回并回退改动'),
          ),
        )
      }

      let userRowCounter = 0
      return h(
        'div',
        { className: 'fm-wm-sup-chat-list', 'data-fm-wm-sup-chat-messages': '1' },
        rows.map((row, idx) => {
          if (!row) return null
          if (row.kind === 'user') {
            const matchedTurn = matchTurnForUserRow(row, activeTurns, userRowCounter, activeSid)
            userRowCounter += 1
            const displayText = stripInjectedSupervisorContext(row.text || '')
            const turnRefs = matchedTurn && Array.isArray(matchedTurn.refs) ? matchedTurn.refs : []
            return h(
              'div',
              {
                key: row.key || 'u-' + idx,
                className: 'fm-wm-sup-msg fm-wm-sup-msg-user',
                'data-fm-wm-sup-msg': 'user',
              },
              turnRefs.length > 0
                ? h(
                    'div',
                    { className: 'fm-wm-sup-msg-refs' },
                    turnRefs.map((ref) =>
                      h(
                        'span',
                        { key: ref.id || ref.title, className: 'fm-wm-sup-ref-tag' },
                        `${refBadgeLabel(ref.kind)}: ${ref.title || ref.id}`,
                      ),
                    ),
                  )
                : null,
              h(
                'div',
                { className: 'fm-wm-sup-msg-text' },
                displayText || (matchedTurn && matchedTurn.userText) || '[附件]',
              ),
              matchedTurn
                ? h(
                    'div',
                    { className: 'fm-wm-sup-msg-actions' },
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'fm-wm-sup-link-text fm-wm-sup-withdraw-btn',
                        'data-fm-wm-sup-withdraw': matchedTurn.turnId,
                        title: '撤回此条消息并同步回退该轮关联改动',
                        onClick: () => handleRequestWithdraw(matchedTurn),
                      },
                      supIcon(h, 'undo', 11),
                      h('span', null, matchedTurn.opsCount > 0 ? `撤回并回退 (${matchedTurn.opsCount})` : '撤回并回退'),
                    ),
                  )
                : null,
            )
          }

          if (row.kind === 'tool') {
            return h(
              'div',
              { key: row.key || 't-' + idx, className: 'fm-wm-sup-msg fm-wm-sup-msg-tool' },
              h(sharedRowsView.ToolRow, { row }),
            )
          }

          if (row.kind === 'assistant') {
            const blocks = Array.isArray(row.blocks) ? row.blocks : []
            const reasoningBlocks = blocks.filter((b) => b && b.type === 'reasoning' && b.text)
            const text = textOfAssistantRow(row)
            if (!text && reasoningBlocks.length === 0) return null
            const renderedText = text
              ? markdownProvider && typeof markdownProvider.renderMarkdown === 'function'
                ? h(
                    'div',
                    { className: 'fm-ai-md fm-ai-md-compact' },
                    markdownProvider.renderMarkdown(text, {
                      sessionId: chatState.sessionId || 'sup-chat',
                      messageId: row.key || String(idx),
                      blockIndex: 0,
                      streaming: false,
                    }),
                  )
                : h('div', { className: 'fm-wm-sup-msg-text' }, text)
              : null
            return h(
              'div',
              {
                key: row.key || 'a-' + idx,
                className: 'fm-wm-sup-msg fm-wm-sup-msg-assistant',
                'data-fm-wm-sup-msg': 'assistant',
              },
              reasoningBlocks.map((block, bIdx) =>
                h(sharedRowsView.ReasoningBlock, {
                  key: 'r-' + bIdx,
                  block,
                  sessionId: chatState.sessionId || 'sup-chat',
                  messageId: row.key || String(idx),
                  blockIndex: bIdx,
                  running: false,
                }),
              ),
              renderedText,
            )
          }

          if (row.kind === 'notice') {
            return h(
              'div',
              { key: row.key || 'n-' + idx, className: 'fm-wm-sup-note' },
              h(sharedRowsView.NoticeRow, { row }),
            )
          }
          return null
        }),
        live && (live.text || live.reasoning)
          ? h(
              'div',
              { className: 'fm-wm-sup-msg fm-wm-sup-msg-assistant live', 'data-fm-wm-sup-msg': 'live' },
              live.reasoning
                ? h(sharedRowsView.ReasoningBlock, {
                    block: { type: 'reasoning', text: live.reasoning },
                    sessionId: chatState.sessionId || 'sup-chat',
                    messageId: 'sup-live',
                    blockIndex: 0,
                    running: true,
                  })
                : null,
              live.text ? h('div', { className: 'fm-wm-sup-msg-text' }, live.text) : null,
            )
          : null,
      )
    }

    if (chatMode === 'task') {
      return h(
        'div',
        { className: 'fm-wm-sup-body fm-wm-sup-chat-root', 'data-fm-wm-sup-view': 'chat' },
        h(
          'div',
          { className: 'fm-wm-sup-chat-scroll' },
          h(
            'div',
            { className: 'fm-wm-sup-empty fm-wm-sup-task-empty' },
            h(
              'div',
              { className: 'fm-wm-sup-task-deferred', 'data-fm-wm-sup-task-deferred': '1' },
              h('div', { className: 'fm-wm-sup-empty-icon' }, supIcon(h, 'taskHero', 18)),
              h('div', { className: 'fm-wm-sup-empty-title' }, 'Task · 长期项目模式'),
              h('span', { className: 'fm-wm-sup-status-pill' }, '阶段 3 · 已搁置'),
              h(
                'div',
                { className: 'fm-wm-sup-empty-note' },
                '按工作区项目主线、多智能体审核与文档维护及 Git 分支流水线已暂缓开发，当前仅保留入口。日常问答、上下文分析与会话文件治理请使用 Chat 模式。',
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'fm-wm-sup-mini-btn primary',
                  'data-fm-wm-sup-back-to-chat': '1',
                  onClick: () => onChatModeChange('chat'),
                },
                '切回 Chat 模式',
              ),
            ),
          ),
        ),
        h(
          'div',
          { className: 'fm-wm-sup-composer-wrap fm-wm-sup-composer-wrap-task' },
          renderModeFloat(),
          h(
            'div',
            { className: 'fm-wm-sup-composer fm-wm-sup-composer-disabled' },
            h(
              'div',
              { className: 'fm-cmd fm-wm-sup-cmd' },
              h('input', {
                className: 'fm-cmd-input fm-wm-sup-input',
                disabled: true,
                value: '',
                placeholder: 'Task 模式已搁置 · 悬浮此处可切换回 Chat',
                readOnly: true,
              }),
            ),
          ),
        ),
      )
    }

    const totalActiveSessions =
      Number(chatState.activeSessionCount) ||
      (Array.isArray(chatState.sessions) ? chatState.sessions.filter((s) => s && !s.archived).length : 0)

    return h(
      'div',
      {
        className: 'fm-wm-sup-body fm-wm-sup-chat-root',
        'data-fm-wm-sup-view': 'chat',
        'data-fm-wm-sup-chat-session': chatState.sessionId || '',
      },
      h(
        'div',
        { className: 'fm-wm-sup-chat-actions', 'data-fm-wm-sup-chat-actions': '1' },
        h(
          'button',
          {
            type: 'button',
            className: 'fm-wm-sup-mini-btn fm-wm-sup-tool-btn' + (drawerKind === 'sessions' ? ' on' : ''),
            'data-fm-wm-sup-action': 'sessions',
            disabled: !rpc,
            title: '管理与切换 AI 总管 Chat 会话（支持归档与恢复）',
            onClick: () => setDrawerKind((prev) => (prev === 'sessions' ? null : 'sessions')),
          },
          supIcon(h, 'sessions', 12),
          h('span', null, totalActiveSessions > 0 ? `会话 (${totalActiveSessions})` : '会话'),
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'fm-wm-sup-mini-btn fm-wm-sup-tool-btn',
            'data-fm-wm-sup-action': 'reset-chat',
            disabled: !rpc || (!chatState.sessionId && conv.rows.length === 0),
            title: '开启新对话（旧会话保存在会话列表中，记忆与日志均保留）',
            onClick: handleResetChat,
          },
          supIcon(h, 'newChat', 12),
          h('span', null, '新会话'),
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'fm-wm-sup-mini-btn fm-wm-sup-tool-btn' + (staleCard ? ' on' : ''),
            'data-fm-wm-sup-action': 'stale-scan',
            disabled: !rpc || !workspaceId,
            title: workspaceId ? `扫描并批量归档 ${workspaceTitle} 闲置过时会话` : '先在中栏选中一个工作区',
            onClick: () => (staleCard ? setStaleCard(null) : runStaleScan(7, workspaceId ? 'focused' : 'all')),
          },
          supIcon(h, 'cleanup', 12),
          h('span', null, '清理会话'),
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'fm-wm-sup-mini-btn fm-wm-sup-tool-btn' + (organizeCard ? ' on' : ''),
            'data-fm-wm-sup-action': 'organize-files',
            disabled: !rpc || !workspaceId,
            title: workspaceId ? `整理 ${workspaceTitle} 根目录散落文件` : '先在中栏选中一个工作区',
            onClick: () => (organizeCard ? setOrganizeCard(null) : handlePreviewOrganize()),
          },
          supIcon(h, 'organize', 12),
          h('span', null, '整理文件'),
        ),
        h(
          'button',
          {
            type: 'button',
            className:
              'fm-wm-sup-mini-btn fm-wm-sup-tool-btn' + (drawerKind === 'memory' || drawerKind === 'logs' ? ' on' : ''),
            'data-fm-wm-sup-action': 'memory-logs',
            disabled: !rpc,
            title: '查看或编辑全局/工作区长期记忆与不可变审计日志',
            onClick: () => setDrawerKind((prev) => (prev === 'memory' || prev === 'logs' ? null : 'memory')),
          },
          supIcon(h, 'memory', 12),
          h('span', null, '记忆与日志'),
        ),
      ),
      renderDrawer(),
      renderStaleCard(),
      renderOrganizeCard(),
      renderWithdrawCard(),
      chatError ? h('div', { className: 'fm-wm-sup-error-box' }, chatError) : null,
      h('div', { className: 'fm-wm-sup-chat-scroll' }, renderMessages()),
      h(
        'div',
        { className: 'fm-wm-sup-composer-wrap' },
        renderModeFloat(),
        h(
          'div',
          {
            className: 'fm-wm-sup-composer' + (dragOver ? ' dragover' : ''),
            'data-fm-wm-sup-dropzone': '1',
            onDragOver: (event) => {
              event.preventDefault()
              if (!dragOver) setDragOver(true)
            },
            onDragLeave: () => setDragOver(false),
            onDrop: (event) => {
              event.preventDefault()
              event.stopPropagation()
              setDragOver(false)
              const dt = event.dataTransfer
              if (dt && dt.files && dt.files.length > 0 && attachmentCapability) {
                handleAddAttachmentFiles(dt.files)
              }
              const dropped = parseDropSupervisorRefs(dt)
              if (dropped.length > 0) {
                onRefsChange(mergeSupervisorRefs(refs, dropped))
              }
            },
          },
          effectiveRefs.length > 0
            ? h(
                'div',
                { className: 'fm-wm-sup-chips', 'data-fm-wm-sup-chips': '1' },
                effectiveRefs.map((ref) =>
                  h(
                    'span',
                    {
                      key: ref.id,
                      className: 'fm-wm-sup-chip' + (ref.auto ? ' auto' : ''),
                      'data-fm-wm-sup-chip': ref.id,
                      'data-auto': ref.auto ? '1' : '0',
                      title:
                        (ref.auto ? '已随中栏选中自动引用 · ' : '') +
                        (ref.path || ref.sessionId || ref.title || ref.id),
                    },
                    supIcon(h, ref.kind || 'file', 11),
                    h('span', { className: 'fm-wm-sup-chip-label' }, ref.title || ref.id),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'fm-wm-sup-chip-rm',
                        'aria-label': `移除引用 ${ref.title || ref.id}`,
                        'data-fm-wm-sup-chip-rm': ref.id,
                        onClick: () => handleRemoveRef(ref),
                      },
                      supIcon(h, 'close', 10),
                    ),
                  ),
                ),
              )
            : null,
          attachmentItems.length > 0
            ? h(
                'div',
                {
                  className: 'fm-attachments fm-wm-sup-attachments',
                  'data-fm-wm-sup-attachments': '1',
                },
                attachmentItems.map((item) =>
                  h(
                    'span',
                    {
                      key: item.id,
                      className: 'fm-attachment',
                      'data-attachment-id': item.id,
                      'data-kind': item.kind,
                      'data-status': item.status,
                      title: item.error || item.name + ' · ' + item.sizeLabel,
                    },
                    h(
                      'span',
                      { className: 'fm-attachment-glyph', 'aria-hidden': 'true' },
                      supIcon(h, item.kind === 'image' ? 'image' : 'file', 11),
                    ),
                    h('span', { className: 'fm-attachment-name' }, item.name),
                    h('span', { className: 'fm-attachment-size' }, item.sizeLabel),
                    h('span', { className: 'fm-attachment-status' }, item.statusLabel),
                    item.error ? h('span', { className: 'fm-attachment-error' }, item.error) : null,
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'fm-attachment-close',
                        title: '移除附件',
                        'aria-label': `移除附件 ${item.name}`,
                        onClick: (event) => {
                          event.stopPropagation()
                          handleRemoveAttachment(item.id)
                        },
                      },
                      supIcon(h, 'close', 10),
                    ),
                  ),
                ),
              )
            : null,
          h(
            'div',
            { className: 'fm-cmd fm-wm-sup-cmd' },
            supPopupPres.mounted && supPopupPres.value
              ? supPopupPres.value.kind === 'slash'
                ? renderSlashMenu(supPopupPres.value.menu, supPopupPres.closing)
                : renderMentionMenu(supPopupPres.value.menu, supPopupPres.closing)
              : null,
            attachmentCapability
              ? [
                  h('input', {
                    key: 'attachment-picker',
                    type: 'file',
                    multiple: true,
                    style: { display: 'none' },
                    'data-fm-wm-sup-file-input': '1',
                    ref: attachmentInputRef,
                    onChange: (event) => {
                      const input = event && event.currentTarget
                      const files = input && input.files ? Array.from(input.files) : []
                      if (input) input.value = ''
                      if (files.length > 0) handleAddAttachmentFiles(files)
                    },
                  }),
                  h(
                    'button',
                    {
                      key: 'attachment-button',
                      type: 'button',
                      className: 'fm-cmd-attach',
                      'data-fm-icon': 'attach',
                      'data-fm-wm-sup-attach': '1',
                      title: '添加附件（图片或文件，发送时上传并进入模型上下文）',
                      'aria-label': '添加附件',
                      disabled: !rpc || sending,
                      onClick: () => {
                        const node = attachmentInputRef.current
                        if (node && typeof node.click === 'function') node.click()
                      },
                    },
                    '添加附件',
                  ),
                ]
              : null,
            h('textarea', {
              ref: inputElRef,
              className: 'fm-cmd-input fm-wm-sup-input',
              'data-fm-wm-sup-input': '1',
              rows: 1,
              value: inputText,
              disabled: !rpc,
              placeholder: '提问、/ 调用工具与技能，或 @ 引用文件（Enter 发送）…',
              onChange: (event) => {
                const nextText = event && event.target ? event.target.value : ''
                const pos =
                  event && event.target && typeof event.target.selectionStart === 'number'
                    ? event.target.selectionStart
                    : nextText.length
                inputTextRef.current = nextText
                caretRef.current = pos
                setInputText(nextText)
                syncSlashFromCaret(nextText, pos)
                syncMentionFromCaret(nextText, pos)
              },
              onSelect: (event) => {
                const target = event && (event.currentTarget || event.target)
                const pos =
                  target && typeof target.selectionStart === 'number'
                    ? target.selectionStart
                    : inputTextRef.current.length
                caretRef.current = pos
                syncSlashFromCaret(inputTextRef.current, pos)
                syncMentionFromCaret(inputTextRef.current, pos)
              },
              onBlur: () => {
                setSlashMenuState((prev) => (prev && prev.open ? Object.assign({}, prev, { open: false }) : prev))
                setMentionMenuState((prev) => (prev && prev.open ? Object.assign({}, prev, { open: false }) : prev))
              },
              onPaste: (event) => {
                const files = event && event.clipboardData && event.clipboardData.files
                if (files && files.length > 0 && attachmentCapability) {
                  event.preventDefault()
                  handleAddAttachmentFiles(files)
                }
              },
              onKeyDown: (event) => {
                if (activeSlashView) {
                  const action = slashKeyAction(event.key, {
                    open: true,
                    count: activeSlashView.items.length,
                    index: activeSlashView.index,
                  })
                  if (action.handled) {
                    event.preventDefault()
                    event.stopPropagation()
                    if (action.action === 'move') {
                      setSlashMenuState((prev) => Object.assign({}, prev, { index: action.index }))
                    } else if (action.action === 'close') {
                      setSlashMenuState((prev) =>
                        Object.assign({}, prev, { open: false, dismissed: activeSlashView.key }),
                      )
                    } else if (action.action === 'accept') {
                      pickSlashItem(action.index)
                    }
                    return
                  }
                }
                if (activeMentionView) {
                  if (event.key === 'Escape') {
                    event.preventDefault()
                    event.stopPropagation()
                    mentionDrillRef.current = null
                    setMentionMenuState((prev) =>
                      Object.assign({}, prev, { open: false, dismissed: activeMentionView.key }),
                    )
                    return
                  }
                  if (event.key === 'Backspace' && activeMentionView.query === '' && mentionDrillRef.current) {
                    event.preventDefault()
                    event.stopPropagation()
                    const drill = mentionDrillRef.current
                    const rel = relativeMentionDir(workspacePath, drill.dirPath)
                    const parts = rel ? rel.split('/').filter(Boolean) : []
                    if (parts.length > 1) {
                      const parentParts = parts.slice(0, -1)
                      const parentPath = joinMentionDir(workspacePath, parentParts)
                      if (parentPath) {
                        mentionDrillRef.current = {
                          start: drill.start,
                          rootPath: drill.rootPath,
                          dirPath: parentPath,
                          relLabel: parentParts.join('/'),
                        }
                        if (!mentionDirMapRef.current.has(parentPath.toLowerCase())) {
                          fetchSupervisorMentionDir(parentPath)
                        }
                      } else {
                        mentionDrillRef.current = null
                      }
                    } else {
                      mentionDrillRef.current = null
                    }
                    setMentionDirVersion((v) => v + 1)
                    syncMentionFromCaret(inputTextRef.current, caretRef.current)
                    return
                  }
                  if (activeMentionView.items.length === 0) {
                    if (event.key === 'Tab') {
                      event.preventDefault()
                      event.stopPropagation()
                    }
                    return
                  }
                  const action = mentionKeyAction(event.key, {
                    open: true,
                    count: activeMentionView.items.length,
                    index: activeMentionView.index,
                  })
                  if (action.handled) {
                    event.preventDefault()
                    event.stopPropagation()
                    if (action.action === 'move') {
                      setMentionMenuState((prev) => Object.assign({}, prev, { index: action.index }))
                    } else if (action.action === 'close') {
                      mentionDrillRef.current = null
                      setMentionMenuState((prev) =>
                        Object.assign({}, prev, { open: false, dismissed: activeMentionView.key }),
                      )
                    } else if (action.action === 'accept') {
                      const choice = activeMentionView.items[action.index]
                      if (event.key === 'Tab' && choice && choice.dir === true) {
                        drillMentionItem(action.index)
                      } else {
                        pickMentionItem(action.index)
                      }
                    }
                    return
                  }
                }
                if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
                  event.preventDefault()
                  handleSend()
                }
              },
            }),
            (() => {
              const supEmpty = !String(inputText || '').trim() && attachments.length === 0
              const btn = resolveComposerButtonState({
                running: Boolean(busy),
                sending: Boolean(sending),
                empty: supEmpty,
                disabled: !rpc,
                canStop: Boolean(rpc),
              })
              if (btn.primaryStops) {
                return h(
                  'button',
                  {
                    type: 'button',
                    className: 'fm-wm-sup-send-btn stop',
                    'data-fm-wm-sup-stop': '1',
                    title: '停止生成',
                    'aria-label': '停止生成',
                    onClick: handleStop,
                  },
                  h(primitives.StopSquareIcon, { size: 13 }),
                )
              }
              return h(
                'button',
                {
                  type: 'button',
                  className: 'fm-wm-sup-send-btn',
                  'data-fm-wm-sup-send': '1',
                  title: btn.primaryLabel,
                  'aria-label': btn.primaryLabel,
                  disabled: btn.primaryDisabled,
                  onClick: handleSend,
                },
                btn.primaryKind === 'sending'
                  ? h(primitives.SendingSpinnerIcon, { size: 13 })
                  : h(primitives.SendArrowIcon, { size: 13 }),
              )
            })(),
          ),
        ),
      ),
    )
  }

  return { SupervisorChatView }
}

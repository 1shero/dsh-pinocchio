// Unit & integration tests for Unified Notification Center, Live Progress Stack,
// Zero-Duplicate Task Settlement, AI Interaction History & macOS Drawer UI.
// Pure Node + fake React only; no browser, no network.
import { strict as assert } from 'node:assert'
import { createNotificationCenter, selectVisibleLiveItems } from '../src/ui/notification-center.js'
import { createStore } from '../src/ui/store.js'
import { createFileOpOverlay } from '../src/ui/file-op-toast.js'
import { createFileOpRunner } from '../src/files/file-op-runner.js'
import { createMutations } from '../src/files/mutations.js'
import { createClipboard } from '../src/files/clipboard.js'
import { createWorkspaceActions } from '../src/desktop/workspace-actions.js'
import { createWorkspaceRelocateClient } from '../src/desktop/workspace-relocate-client.js'
import { createSessionTransferClient } from '../src/ai/session-transfer-client.js'
import { createPrismProgressModal } from '../src/prism/progress-modal.js'
import { createAiInteractionHistory, summarizeAiOutcome } from '../src/ai/interaction-history.js'
import {
  buildNotificationCenterGroups,
  countUnreadToasterNotifications,
  createNotificationCenterUi,
} from '../src/desktop/notification-center-drawer.js'
import { DESKTOP_CSS, TOAST_CSS } from '../src/ui/styles.js'

let passed = 0
function ok(label, cond) {
  assert.ok(cond, label)
  passed += 1
}
function eq(label, actual, expected) {
  assert.deepEqual(actual, expected, label)
  passed += 1
}

function makeFakeReact() {
  const h = (type, props, ...children) => ({
    type,
    props: props || {},
    children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false),
  })
  const React = {
    Fragment: 'Fragment',
    useState(init) {
      return [typeof init === 'function' ? init() : init, () => {}]
    },
    useRef: (init) => ({ current: init }),
    useEffect: () => {},
    useLayoutEffect: () => {},
    useMemo: (fn) => fn(),
    useCallback: (fn) => fn,
    useSyncExternalStore: (_sub, get) => get(),
  }
  return { h, React }
}

function findNodes(node, pred, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const item of node) findNodes(item, pred, out)
    return out
  }
  if (typeof node.type === 'function') {
    return findNodes(node.type(node.props || {}), pred, out)
  }
  if (pred(node)) out.push(node)
  if (node.children) findNodes(node.children, pred, out)
  return out
}

function flattenText(node) {
  if (node === null || node === undefined || node === false) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(flattenText).join(' ')
  if (typeof node === 'object') {
    if (typeof node.type === 'function') return flattenText(node.type(node.props || {}))
    return flattenText(node.children || [])
  }
  return ''
}

function makeMemoryStorage() {
  const map = new Map()
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  }
}

async function main() {
  // ---------------------------------------------------------------------------
  // 1. Core notification center: ordering, cap, topmost-only timer, hover pause
  // ---------------------------------------------------------------------------
  {
    let clock = 10000
    const { React } = makeFakeReact()
    let nc = null
    const store = createStore({
      React,
      managedToastTimers: true,
      onToastPushed: (entry) => {
        if (nc) nc.trackToast(entry)
      },
    })
    nc = createNotificationCenter({
      getState: store.getState,
      patch: store.patch,
      now: () => clock,
      tickMs: 10000, // drive ticks deterministically via nc.tick(...)
    })

    // Running task + 4 terminal notices -> max 3 non-running visible, running always pinned
    let cancelledId = ''
    nc.upsertTask(
      { jobId: 'run-1', label: '复制中', status: 'running', visible: true },
      {
        onCancel: (id) => {
          cancelledId = id
        },
      },
    )
    clock += 10
    const n1 = nc.showNotice({ label: 'A', detailText: 'd1', status: 'done', autoDismissMs: 2400 })
    clock += 10
    const n2 = nc.showNotice({ label: 'B', detailText: 'd2', status: 'done', autoDismissMs: 2400 })
    clock += 10
    const n3 = nc.showNotice({ label: 'C', detailText: 'd3', status: 'done', autoDismissMs: 2400 })
    clock += 10
    const n4 = nc.showNotice({ label: 'D', detailText: 'd4', status: 'done', autoDismissMs: 2400 })

    const view = selectVisibleLiveItems({
      fileOps: store.getState().fileOps,
      toasts: store.getState().toasts,
      pendingItems: [{ id: 'native:s1:k1', snoozeKey: 'native:s1:k1' }],
      snoozedPendingKeys: [],
      notifCenterOpen: false,
    })
    eq(
      'running job pinned at top',
      view.runningJobs.map((j) => j.jobId),
      ['run-1'],
    )
    eq('floating AI pending visible when drawer closed', view.floatingPending.length, 1)
    eq(
      'nonRunning capped at 3 newest',
      view.nonRunning.map((x) => x.uid),
      [n4, n3, n2],
    )
    eq('topTimedId is newest non-running card', view.topTimedId, n4)

    // Topmost-only timer: advancing 1500ms decrements ONLY n4; n3 stays untouched at 2400ms
    nc.tick(1500)
    eq('topmost card n4 counted down to 900ms', nc.getTimerSnapshot(n4).remainingMs, 900)
    eq('card below n3 paused at full 2400ms', nc.getTimerSnapshot(n3).remainingMs, 2400)

    // Hover pause on n4 halts countdown; releasing restores >= 900ms grace tail
    nc.setCardHoverPaused(n4, true)
    nc.tick(500)
    eq('hover-paused card does not tick down', nc.getTimerSnapshot(n4).remainingMs, 900)
    nc.setCardHoverPaused(n4, false)
    nc.tick(700)
    eq('unpaused card resumes countdown (200ms left)', nc.getTimerSnapshot(n4).remainingMs, 200)
    nc.setCardHoverPaused(n4, true)
    nc.setCardHoverPaused(n4, false)
    eq('unpausing near expiry grants 900ms minimum grace floor', nc.getTimerSnapshot(n4).remainingMs, 900)

    // Expiring n4 promotes n3 to topmost and starts n3 countdown
    nc.tick(900)
    ok('n4 auto-dismissed after remainingMs reached 0', !store.getState().fileOps.some((j) => j.jobId === n4))
    nc.tick(400)
    eq('promoted n3 now counts down', nc.getTimerSnapshot(n3).remainingMs, 2000)

    // Drawer open pauses non-running timers and hides floating pending/non-running while keeping running task
    store.patch({ notifCenterOpen: true })
    const openView = selectVisibleLiveItems({
      fileOps: store.getState().fileOps,
      toasts: store.getState().toasts,
      pendingItems: [{ id: 'native:s1:k1', snoozeKey: 'native:s1:k1' }],
      snoozedPendingKeys: [],
      notifCenterOpen: true,
    })
    eq('running task stays visible while drawer open', openView.runningJobs.length, 1)
    eq('floating pending hidden while drawer open', openView.floatingPending.length, 0)
    eq('nonRunning hidden while drawer open', openView.nonRunning.length, 0)
    nc.tick(1000)
    eq('n3 timer paused while drawer is open', nc.getTimerSnapshot(n3).remainingMs, 2000)
    store.patch({ notifCenterOpen: false })

    // Deduplication in-place for showNotice & managed pushToast
    const dupId = nc.showNotice({ label: 'C', detailText: 'd3', status: 'done', autoDismissMs: 2400 })
    eq('duplicate showNotice reuses existing card ID', dupId, n3)
    const n3Card = store.getState().fileOps.find((j) => j.jobId === n3)
    eq('duplicate showNotice increments repeatCount', n3Card.repeatCount, 2)

    store.pushToast('已复制 1 项')
    store.pushToast('已复制 1 项')
    eq('managed pushToast deduplicates identical text', store.getState().toasts.length, 1)
    eq('managed pushToast increments repeatCount', store.getState().toasts[0].repeatCount, 2)

    // Cancel routing + in-place settleTask
    nc.cancel('run-1')
    eq('cancel invokes registered handler', cancelledId, 'run-1')
    nc.settleTask('run-1', { label: '复制完成', detailText: '2 项', status: 'done' })
    const settledRun = store.getState().fileOps.find((j) => j.jobId === 'run-1')
    eq('settleTask morphs running card in-place on same jobId', settledRun.status, 'done')
    eq('settleTask updates label in-place', settledRun.label, '复制完成')

    // Ensure n1 doesn't trigger unused warning
    ok('n1 tracked cleanly', Boolean(n1))
    nc.dispose()
    store.dispose()
  }

  // ---------------------------------------------------------------------------
  // 2. Zero-duplicate task call sites (Recycle Bin, File Ops, Workspace, Relocate, Session, Prism)
  // ---------------------------------------------------------------------------
  {
    const { React } = makeFakeReact()
    let state = {
      info: { fileOps: true },
      fileOps: [],
      toasts: [],
      windows: [{ id: 'w1', kind: 'folder', path: 'D:\\Work', entries: [] }],
      focusId: 'w1',
      selection: ['D:\\Work\\a.txt'],
      workspaces: [{ id: 'ws1', path: 'D:\\Work', title: 'Work' }],
      sessions: [],
      trashedSessions: [{ sessionId: 's-1', title: 'Trash Session', workspacePath: 'D:\\Work' }],
      tip: null,
    }
    const patch = (next) => {
      state = Object.assign({}, state, next)
    }
    const tips = []
    const nc = createNotificationCenter({ getState: () => state, patch, tickMs: 10000 })
    const runner = createFileOpRunner({
      getState: () => state,
      patch,
      notificationCenter: nc,
      showDelayMs: 0,
      pollIntervalMs: 10,
      rpc: async (action, params) => {
        if (action === 'fileOpStart') {
          return { jobId: 'job-' + params.kind, kind: params.kind, status: 'running', totalItems: 1, completedItems: 0 }
        }
        if (action === 'fileOpStatus') {
          return {
            jobId: params.jobId,
            status: 'done',
            result: {
              done: [{ id: 't1', path: 'D:\\Work\\a.txt', source: 'D:\\Work\\a.txt', destination: 'D:\\Work\\a.txt' }],
              failed: [],
              cleared: 1,
            },
          }
        }
        return { ok: true }
      },
    })
    const baseName = (p) =>
      String(p || '')
        .split('\\')
        .pop() || ''
    const dirName = (p) => {
      const i = String(p || '').lastIndexOf('\\')
      return i > 0 ? String(p).slice(0, i) : ''
    }
    const samePath = (a, b) => String(a || '').toLowerCase() === String(b || '').toLowerCase()

    const mutations = createMutations({
      getState: () => state,
      patch,
      rpc: async () => ({ ok: true }),
      t: (k) => k,
      setTip: (m) => tips.push(m),
      describeError: String,
      baseName,
      dirName,
      samePath,
      refreshPath: () => {},
      fileOps: runner,
      reportFailures: () => {},
      loadTrash: () => {},
    })

    // 2a. Recycle bin delete settles in-place with ZERO setTip!
    await mutations.deleteTrashItems([{ id: 't1', name: 'a.txt' }])
    eq('deleteTrashItems emits zero duplicate setTip', tips.length, 0)
    eq(
      'deleteTrashItems settles into single done card on same jobId',
      state.fileOps.filter((j) => j.jobId === 'job-trashDelete' && j.status === 'done').length,
      1,
    )

    // 2b. Recycle bin restore settles in-place with ZERO setTip!
    state.fileOps = []
    await mutations.restoreTrash({ id: 't1', name: 'a.txt', originalPath: 'D:\\Work\\a.txt' })
    eq('restoreTrash emits zero duplicate setTip', tips.length, 0)
    eq(
      'restoreTrash settles into single done card on same jobId',
      state.fileOps.filter((j) => j.jobId === 'job-trashRestore' && j.status === 'done').length,
      1,
    )

    // 2c. trashSelection with managed center settles in-place with ZERO setTip!
    state.fileOps = []
    await mutations.trashSelection('w1')
    eq('managed trashSelection emits zero duplicate setTip', tips.length, 0)
    eq(
      'managed trashSelection settles into single done card',
      state.fileOps.filter((j) => j.jobId === 'job-trash' && j.status === 'done').length,
      1,
    )

    // 2d. clipboard.runPaste with managed center settles in-place with ZERO setTip!
    state.fileOps = []
    const clipboard = createClipboard({
      getState: () => state,
      patch,
      rpc: async () => ({ ok: true }),
      t: (k) => k,
      setTip: (m) => tips.push(m),
      describeError: String,
      baseName,
      dirName,
      samePath,
      refreshPath: () => {},
      fileOps: runner,
      reportFailures: () => {},
      entriesIn: () => [],
      pasteTarget: () => 'D:\\Dst',
    })
    await clipboard.runPaste('D:\\Dst', ['D:\\Work\\a.txt'], 'copy', 'rename')
    eq('managed runPaste emits zero duplicate setTip', tips.length, 0)
    eq(
      'managed runPaste settles into single done card',
      state.fileOps.filter((j) => j.jobId === 'job-paste' && j.status === 'done').length,
      1,
    )

    // 2e. Workspace recycle bin restore/forget settle with ZERO setTip!
    state.fileOps = []
    const wsActions = createWorkspaceActions({
      getState: () => state,
      patch,
      rpc: async () => ({ ok: true }),
      notificationCenter: nc,
      baseName,
      samePath,
      loadWorkspaces: async () => {},
      setTip: (m) => tips.push(m),
      describeError: String,
      resetWindowAi: () => {},
      focusOrOpenPath: () => {},
    })
    await wsActions.restoreWorkspaces([{ id: 'w-old', path: 'D:\\Old', title: 'Old' }])
    eq('restoreWorkspaces emits zero duplicate setTip', tips.length, 0)
    eq(
      'restoreWorkspaces settles single done card in-place',
      state.fileOps.filter((j) => j.kind === 'workspaceTrashRestore' && j.status === 'done').length,
      1,
    )

    // 2f. Workspace relocate busy guard sets state.tip & 1 blocked card with ZERO setTip!
    state.fileOps = []
    const reloc = createWorkspaceRelocateClient({
      getState: () => state,
      patch,
      notificationCenter: nc,
      rpc: async () => ({ ok: true, hasBusy: true, blockedReason: '运行中禁止迁移工作区' }),
      setTip: (m) => tips.push(m),
      describeError: String,
    })
    const pre = await reloc.preflightMoveOrRename(['D:\\Work'])
    eq('busy guard blocks move', pre.allowed, false)
    eq('busy guard emits zero duplicate setTip', tips.length, 0)
    ok('busy guard keeps state.tip populated', String(state.tip).includes('禁止迁移工作区'))
    eq(
      'busy guard shows single blocked notice in fileOps',
      state.fileOps.filter((j) => j.status === 'blocked').length,
      1,
    )

    // 2g. Session transfer recycle bin restore transitions running jobId IN-PLACE!
    state.fileOps = []
    let observedRunningId = ''
    const xfer = createSessionTransferClient({
      getState: () => state,
      patch: (next) => {
        patch(next)
        const r = state.fileOps.find((j) => j.kind === 'sessionTrashRestore' && j.status === 'running')
        if (r) observedRunningId = r.jobId
      },
      notificationCenter: nc,
      rpc: async (action) => {
        if (action === 'sessionTrashRestore') {
          return {
            entries: [],
            restored: [{ sessionId: 's-1', title: 'Trash Session', workspacePath: 'D:\\Work' }],
            failed: [],
          }
        }
        return { ok: true }
      },
      samePath,
    })
    await xfer.restoreTrashedSessions(state.trashedSessions)
    ok('session restore observed running jobId', Boolean(observedRunningId))
    eq(
      'session restore settled in-place on exact same jobId',
      state.fileOps.filter((j) => j.jobId === observedRunningId && j.status === 'done').length,
      1,
    )

    // 2h. PrismProgressModal inline vs standalone wrapper
    const { h: hP } = makeFakeReact()
    state.prismProgress = { open: true, minimized: false, status: 'running', percent: 45, stage: 'read', files: [] }
    const { PrismProgressModal } = createPrismProgressModal({
      h: hP,
      React,
      getState: () => state,
      prismClient: {},
    })
    const standaloneNode = PrismProgressModal({})
    const inlineNode = PrismProgressModal({ inline: true })
    eq(
      'standalone PrismProgressModal keeps .prism-float-ops wrapper',
      standaloneNode.props.className,
      'prism-float-ops',
    )
    ok(
      'inline PrismProgressModal strips outer wrapper and adds is-inline',
      String(inlineNode.props.className).includes('prism-float-card is-inline'),
    )

    xfer.dispose()
    reloc.dispose()
    runner.dispose()
    nc.dispose()
  }

  // ---------------------------------------------------------------------------
  // 3. AI interaction history persistence, explicit vs implicit dedup & cleanup
  // ---------------------------------------------------------------------------
  {
    const storage = makeMemoryStorage()
    let clock = 50000
    let state = { aiInteractionHistory: [], snoozedPendingKeys: ['native:s1:k1'] }
    const patch = (next) => {
      state = Object.assign({}, state, next)
    }
    const hist = createAiInteractionHistory({
      getState: () => state,
      patch,
      getStorage: () => storage,
      now: () => clock,
    })

    eq(
      'approval allow summary',
      summarizeAiOutcome('approval', { kind: 'result', value: 'allowed-once' }).summary,
      '已允许本次',
    )
    eq(
      'approval reject summary',
      summarizeAiOutcome('approval', { kind: 'result', value: 'rejected' }).summary,
      '已拒绝',
    )
    eq(
      'question answer summary',
      summarizeAiOutcome('question', {
        kind: 'result',
        value: { answers: [{ id: 'q1', selected: ['方案 A'], custom: '保留样式' }] },
      }).summary,
      '已回答：方案 A / 保留样式',
    )

    const liveItem = {
      id: 'native:s1:k1',
      sessionId: 's1',
      key: 'k1',
      kind: 'approval',
      workspaceId: 'ws1',
      workspacePath: 'D:\\Proj',
      workspaceTitle: 'Proj',
      sessionTitle: '重构任务',
      carrier: { kind: 'approval', toolName: 'run_command', reason: { zh: '运行构建脚本' } },
      firstSeenAt: 49000,
    }
    hist.observePending([liveItem])
    hist.recordDecision(liveItem, { kind: 'result', value: 'allowed-once' })
    eq('explicit decision recorded once', state.aiInteractionHistory.length, 1)
    eq('explicit decision clears snoozed key', state.snoozedPendingKeys, [])

    // Subsequent disappearance in observePending must NOT double-record
    clock += 1000
    hist.observePending([])
    eq('observePending does not duplicate explicitly recorded item', state.aiInteractionHistory.length, 1)

    // External resolution (without explicit recordDecision) logs once as 已处理
    const externalItem = Object.assign({}, liveItem, { id: 'native:s2:k2', sessionId: 's2', key: 'k2' })
    hist.observePending([externalItem])
    clock += 1000
    hist.observePending([])
    eq('external disappearance logs once as 已处理', state.aiInteractionHistory.length, 2)
    eq('external record decisionSummary', state.aiInteractionHistory[0].decisionSummary, '已处理')

    // Reload from storage restores persisted records
    let state2 = { aiInteractionHistory: [] }
    const hist2 = createAiInteractionHistory({
      getState: () => state2,
      patch: (n) => {
        state2 = Object.assign({}, state2, n)
      },
      getStorage: () => storage,
    })
    hist2.load()
    eq('history persists across reload', state2.aiInteractionHistory.length, 2)

    hist.removeItem(state.aiInteractionHistory[0].id)
    eq('removeItem deletes single record', state.aiInteractionHistory.length, 1)
    hist.clearAll()
    eq('clearAll empties history', state.aiInteractionHistory.length, 0)
  }

  // ---------------------------------------------------------------------------
  // 4. macOS Notification Center UI + FileOpOverlay visual & structural contracts
  // ---------------------------------------------------------------------------
  {
    const { h, React } = makeFakeReact()
    const storage = makeMemoryStorage()
    const clearedCalls = []
    let state = {
      notifCenterOpen: true,
      snoozedPendingKeys: [],
      globalNativePending: [],
      workspaces: [{ id: 'ws1', path: 'D:\\Proj', title: 'Proj' }],
      sessions: [{ sessionId: 's1', title: '开发会话', cwd: 'D:\\Proj' }],
      toaster: {
        toasters: [{ id: 't-paper', name: '论文精读', icon: '📄' }],
        notifications: [],
      },
      aiInteractionHistory: [],
    }
    const patch = (next) => {
      state = Object.assign({}, state, next)
    }
    const aiHist = createAiInteractionHistory({ getState: () => state, patch, getStorage: () => storage })
    const ncUi = createNotificationCenterUi({
      h,
      React,
      getState: () => state,
      patch,
      getStorage: () => storage,
      aiInteractionHistory: aiHist,
      toasterClient: {
        handleOutputs: (payload) => clearedCalls.push(payload),
        previewOutput: () => {},
      },
      now: () => 200000,
    })

    // 4a. Empty state: NO clear-all button, NO divider, NO badge
    const emptyBtnTree = ncUi.NotificationCenterButton({ open: false, pendingItems: [], toasterNotifications: [] })
    eq(
      'topbar button omits badge when counts are zero',
      findNodes(emptyBtnTree, (n) => n.props && n.props['data-fm-nc-badge']).length,
      0,
    )
    const emptyDrawerTree = ncUi.NotificationCenterDrawer({ open: true, snapshot: state, pendingItems: [] })
    eq(
      'empty drawer omits Clear All button',
      findNodes(emptyDrawerTree, (n) => n.props && n.props['data-fm-nc-clear-all'] === '1').length,
      0,
    )
    eq(
      'empty drawer has no divider',
      findNodes(emptyDrawerTree, (n) => n.props && n.props['data-fm-nc-divider'] === '1').length,
      0,
    )

    // 4b. Unread Bread-Toaster badge -> frosted unread; Pending AI -> yellow pending badge
    const toasterNotifs = [
      { id: 'n1', toasterId: 't-paper', title: '摘要 1', body: '正文 **加粗**', createdAt: 199000 },
      { id: 'n2', toasterId: 't-paper', title: '摘要 2', body: '第二篇论文', createdAt: 198000 },
    ]
    eq('unread count counts all newer than 0', countUnreadToasterNotifications(toasterNotifs, 0), 2)
    const unreadBtnTree = ncUi.NotificationCenterButton({
      open: false,
      pendingItems: [],
      toasterNotifications: toasterNotifs,
    })
    eq(
      'unread toaster notifications show frosted unread badge',
      findNodes(unreadBtnTree, (n) => n.props && n.props['data-fm-nc-badge'] === 'unread').length,
      1,
    )

    const pendingItem = {
      id: 'native:s1:k1',
      snoozeKey: 'native:s1:k1',
      sessionId: 's1',
      key: 'k1',
      kind: 'approval',
      answerable: true,
      workspaceId: 'ws1',
      workspaceTitle: 'Proj',
      workspacePath: 'D:\\Proj',
      sessionTitle: '开发会话',
      waitingMs: 12000,
      carrier: { kind: 'approval', key: 'k1', toolName: 'run_command', reason: '执行测试', answer: async () => {} },
    }
    const pendingBtnTree = ncUi.NotificationCenterButton({
      open: false,
      pendingItems: [pendingItem],
      toasterNotifications: toasterNotifs,
    })
    eq(
      'pending AI shows yellow pending badge taking priority',
      findNodes(pendingBtnTree, (n) => n.props && n.props['data-fm-nc-badge'] === 'pending').length,
      1,
    )

    // 4c. Pending-only drawer STILL hides Clear All button and hides divider!
    const pendingOnlyDrawer = ncUi.NotificationCenterDrawer({
      open: true,
      snapshot: state,
      pendingItems: [pendingItem],
    })
    eq(
      'pending-only drawer still omits Clear All button',
      findNodes(pendingOnlyDrawer, (n) => n.props && n.props['data-fm-nc-clear-all'] === '1').length,
      0,
    )
    eq(
      'pending-only drawer omits divider',
      findNodes(pendingOnlyDrawer, (n) => n.props && n.props['data-fm-nc-divider'] === '1').length,
      0,
    )

    // 4d. Both pending + collapsed Bread-Toaster stack: shows divider, Clear All, inline count pill, NO "还有" footer
    state.toaster.notifications = toasterNotifs
    const groups = buildNotificationCenterGroups({
      toasterNotifications: toasterNotifs,
      toasters: state.toaster.toasters,
      aiHistory: [],
    })
    eq('groups collapse 2 same-toaster notifications into 1 stack', groups.length, 1)
    eq('stack item count is 2', groups[0].items.length, 2)

    const bothDrawer = ncUi.NotificationCenterDrawer({
      open: true,
      snapshot: state,
      pendingItems: [pendingItem],
    })
    eq(
      'drawer with both pending and history renders hairline divider',
      findNodes(bothDrawer, (n) => n.props && n.props['data-fm-nc-divider'] === '1').length,
      1,
    )
    const clearBtn = findNodes(bothDrawer, (n) => n.props && n.props['data-fm-nc-clear-all'] === '1')[0]
    ok('drawer with history renders Clear All button', Boolean(clearBtn))
    eq(
      'collapsed stack renders inline count pill = 2 in header row',
      findNodes(bothDrawer, (n) => n.props && n.props['data-fm-nc-stack-count'] === '2').length,
      1,
    )
    const drawerText = flattenText(bothDrawer)
    ok(
      'drawer omits section heading copy and collapsed stack footer',
      !drawerText.includes('待处理 AI') && !drawerText.includes('还有 1 条通知'),
    )

    // Clicking Clear All clears toaster notifications without touching pending items
    clearBtn.props.onClick()
    eq('Clear All invokes toaster clearNotifications globally', clearedCalls[0], { op: 'clearNotifications' })

    // 4e. Snoozing FloatingPendingCard tucks key into snoozedPendingKeys
    const floatCard = ncUi.FloatingPendingCard({ item: pendingItem })
    const snoozeBtn = findNodes(floatCard, (n) => n.props && n.props['data-fm-snooze-pending'] === 'native:s1:k1')[0]
    ok('FloatingPendingCard has top-right snooze button', Boolean(snoozeBtn))
    snoozeBtn.props.onClick({ stopPropagation: () => {} })
    eq('snooze adds pending key to snoozedPendingKeys', state.snoozedPendingKeys, ['native:s1:k1'])

    // 4f. Unified FileOpOverlay renders shifted stack, unified toast card, repeat badge, no countdown/paused text
    const { FileOpOverlay } = createFileOpOverlay({ h, React })
    const overlayTree = FileOpOverlay({
      jobs: [{ jobId: 'r1', label: '复制中', status: 'running', visible: true }],
      toasts: [{ id: 't1', text: '已复制 2 项', repeatCount: 3, at: 1000 }],
      notifCenterOpen: true,
    })
    ok(
      'FileOpOverlay shifts left when drawer is open with running task',
      String(overlayTree.props.className).includes('is-shifted'),
    )
    const closedOverlayTree = FileOpOverlay({
      jobs: [],
      toasts: [{ id: 't1', text: '已复制 2 项', repeatCount: 3, at: 1000 }],
      notifCenterOpen: false,
    })
    eq(
      'FileOpOverlay renders repeat badge ×3',
      findNodes(closedOverlayTree, (n) => n.props && n.props['data-fm-repeat-count'] === '3').length,
      1,
    )
    ok('FileOpOverlay omits paused text', !flattenText(closedOverlayTree).includes('已暂停'))

    // 4g. CSS checks: preserve z-index:9680, hidden scrollbar, yellow micro-badge, shift class
    ok(
      'CSS includes z-index:9680, yellow pending badge, hidden scrollbar, and shifted stack',
      TOAST_CSS.includes('z-index:9680') &&
        DESKTOP_CSS.includes('.fm-file-ops.is-shifted{right:378px}') &&
        DESKTOP_CSS.includes('.fm-nc-badge.is-pending{background:#ffd60a;color:#1c1c1e}') &&
        DESKTOP_CSS.includes('.fm-nc-scroll::-webkit-scrollbar{display:none}'),
    )

    // 4h. Minimized Gazette progress pinned at top of drawer + consolidated published notice card
    let restoredCalled = 0
    let cancelArgs = null
    let openedLensArgs = null
    const gzState = {
      notifCenterOpen: true,
      snoozedPendingKeys: [],
      gazetteNotices: [
        {
          id: 'gzn-1',
          key: 'gz-issue-1',
          kind: 'gazette-published',
          icon: '🗞️',
          label: '第 3 期 《工程专刊》 已发行',
          detailText: '异步并发改造与通知中心整合深度纪实',
          actionHint: '点击阅读本期',
          path: 'D:\\workspace',
          issueId: 'gz-issue-1',
          createdAt: 19900,
        },
      ],
      prismProgress: {
        open: true,
        minimized: true,
        status: 'running',
        lensId: 'gazette',
        cancellable: true,
        cancelling: false,
        winId: 'w-gz',
        path: 'D:\\workspace',
        startedAt: 15000,
        percent: 64,
        stage: 'reviewing',
        stageLabel: '并行采编 第 4 期（已成稿 1/2 · 1 篇进行中）',
        activeAction: '头版头条 · 第 1/2 轮双轨终审',
        storyStatuses: [
          {
            id: 'st-1',
            slotLabel: '头版头条',
            title: '异步任务架构',
            roleLabel: '🔍 事实核查',
            round: 1,
            maxRounds: 2,
            percent: 74,
            status: 'running',
            detail: '核验 RPC 协议边界',
          },
          {
            id: 'st-2',
            slotLabel: '专栏 1',
            title: '抽屉通知整合',
            headline: '抽屉通知整合实录',
            roleLabel: '✓ 成稿',
            percent: 100,
            status: 'done',
            detail: '抽屉通知整合实录',
          },
        ],
      },
      toaster: { toasters: [], notifications: [] },
      aiInteractionHistory: [],
      aiReplyNotifications: [],
    }
    const gzNcUi = createNotificationCenterUi({
      h,
      React,
      getState: () => gzState,
      patch: (next) => Object.assign(gzState, next),
      prismClient: {
        restoreProgress: () => {
          restoredCalled += 1
        },
        cancelGazetteGenerate: (wId, p) => {
          cancelArgs = { wId, p }
        },
        openFolderInLens: async (p, lens) => {
          openedLensArgs = { p, lens }
        },
      },
      getStorage: () => storage,
      now: () => 20000,
    })

    const gzBtnTree = gzNcUi.NotificationCenterButton({
      open: false,
      pendingItems: [],
      toasterNotifications: [],
      aiReplyNotifications: [],
      prismProgress: gzState.prismProgress,
      gazetteNotices: gzState.gazetteNotices,
    })
    eq(
      'NotificationCenterButton shows active prism dot when minimized Gazette is running',
      findNodes(gzBtnTree, (n) => n.props && n.props['data-fm-nc-prism-active'] === '1').length,
      1,
    )
    eq(
      'NotificationCenterButton counts persisted gazetteNotices in unread badge',
      flattenText(findNodes(gzBtnTree, (n) => n.props && n.props['data-fm-nc-badge'] === 'unread')[0]),
      '1',
    )

    const gzDrawer = gzNcUi.NotificationCenterDrawer({ open: true, snapshot: gzState, pendingItems: [] })
    const liveCard = findNodes(gzDrawer, (n) => n.props && n.props['data-fm-nc-prism-progress'] === '1')[0]
    ok('NotificationCenterDrawer pins minimized Gazette progress card at top', Boolean(liveCard))
    eq(
      'Pinned Gazette progress card renders per-story rows inside drawer',
      findNodes(liveCard, (n) => n.props && n.props['data-fm-nc-prism-story']).length,
      2,
    )
    const restoreBtn = findNodes(liveCard, (n) => n.props && n.props['data-fm-nc-prism-restore'] === '1')[0]
    const stopBtn = findNodes(liveCard, (n) => n.props && n.props['data-fm-nc-prism-stop'] === '1')[0]
    ok(
      'Pinned Gazette progress card exposes restore and stop buttons (no close button)',
      Boolean(restoreBtn && stopBtn),
    )
    restoreBtn.props.onClick({ stopPropagation: () => {} })
    eq('Restore button invokes prismClient.restoreProgress()', restoredCalled, 1)
    eq('Restore button closes Notification Center drawer', gzState.notifCenterOpen, false)
    stopBtn.props.onClick({ stopPropagation: () => {} })
    eq('Stop button invokes prismClient.cancelGazetteGenerate', cancelArgs, { wId: 'w-gz', p: 'D:\\workspace' })

    const gzNoticeCard = findNodes(gzDrawer, (n) => n.props && n.props['data-fm-nc-gazette-notice'] === 'gzn-1')[0]
    ok('NotificationCenterDrawer renders consolidated published Gazette notice card', Boolean(gzNoticeCard))
    gzState.notifCenterOpen = true
    gzNoticeCard.props.onClick()
    eq('Clicking Gazette notice opens folder in gazette lens', openedLensArgs, { p: 'D:\\workspace', lens: 'gazette' })
    eq('Clicking Gazette notice removes it from gazetteNotices and closes drawer', gzState.gazetteNotices.length, 0)
  }

  console.log(`[notification-center.unit] PASS (${passed} assertions)`)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})

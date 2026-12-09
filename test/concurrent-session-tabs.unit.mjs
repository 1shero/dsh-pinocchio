// Unit tests for per-window session highlighting, parallel per-session sending,
// same-session multi-window sync, folded SessionTabs dropups (`其他会话(N)` &
// `已归档(M)`), and drag-out independent window sizing.
import assert from 'node:assert/strict'
import { createPanelRuntime } from '../src/windows/panel-runtime.js'
import { createPanelActions } from '../src/windows/panel-actions.js'
import * as stateApi from '../src/windows/panel-state.js'
import { collectWorkspaceSnapshot } from '../src/diagnostics/workspace-snapshot.js'
import { validateSnapshot } from './helpers/panel-state-target.mjs'
import { createComposer } from '../src/ai/composer.js'
import { createWorkspaceQueues } from '../src/ai/send-queue.js'
import { createPolling } from '../src/ai/polling.js'
import { createSessionActions } from '../src/ai/session-actions.js'
import { createSessionMeta } from '../src/ai/sessions.js'
import { createSessionTabs } from '../src/ai/session-tabs.js'
import { createDrafts } from '../src/ai/drafts.js'

function h(type, props, ...children) {
  const flat = children.length === 1 ? children[0] : children
  return { type, props: Object.assign({}, props || {}, { children: flat }) }
}

function createFakeReact() {
  const states = []
  const refs = []
  let sIdx = 0
  let rIdx = 0
  return {
    reset() {
      sIdx = 0
      rIdx = 0
    },
    createElement: h,
    useState(init) {
      const i = sIdx++
      if (!(i in states)) states[i] = typeof init === 'function' ? init() : init
      const set = (value) => {
        states[i] = typeof value === 'function' ? value(states[i]) : value
      }
      return [states[i], set]
    },
    useRef(init) {
      const i = rIdx++
      if (!(i in refs)) refs[i] = { current: init }
      return refs[i]
    },
    useMemo(fn) {
      return fn()
    },
    useCallback(fn) {
      return fn
    },
    useEffect() {},
    useLayoutEffect() {},
  }
}

function findElements(node, predicate, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const child of node) findElements(child, predicate, out)
    return out
  }
  if (predicate(node)) out.push(node)
  if (node.props && node.props.children) findElements(node.props.children, predicate, out)
  return out
}

function makeFakeEvent(extra) {
  let prevented = false
  let stopped = false
  const data = new Map()
  return Object.assign(
    {
      clientX: 0,
      clientY: 0,
      dataTransfer: {
        effectAllowed: '',
        setData(k, v) {
          data.set(k, v)
        },
        getData(k) {
          return data.get(k) || ''
        },
      },
      preventDefault() {
        prevented = true
      },
      stopPropagation() {
        stopped = true
      },
      get prevented() {
        return prevented
      },
      get stopped() {
        return stopped
      },
    },
    extra || {},
  )
}

function samePath(a, b) {
  return (
    String(a || '')
      .replace(/\//g, '\\')
      .replace(/\\+$/, '')
      .toLowerCase() ===
    String(b || '')
      .replace(/\//g, '\\')
      .replace(/\\+$/, '')
      .toLowerCase()
  )
}

let passed = 0
async function test(name, fn) {
  await fn()
  passed += 1
}

/* -------------------------------------------------------------------------- */
/* 1. Per-window active session & clicking/replacing active concurrent unit   */
/* -------------------------------------------------------------------------- */
await test('Two windows in the same workspace keep independent active sessions', () => {
  let state = {
    windows: [
      { id: 'w1', kind: 'folder', path: 'D:\\Work\\Repo', title: 'Repo', x: 0, y: 0, w: 800, h: 600 },
      { id: 'w2', kind: 'folder', path: 'D:\\Work\\Repo', title: 'Repo', x: 100, y: 40, w: 800, h: 600 },
    ],
    focusId: 'w1',
    info: { preview: true, ai: true },
    sessions: [
      { sessionId: 's1', title: 'One', cwd: 'D:\\Work\\Repo', updatedAt: 10 },
      { sessionId: 's2', title: 'Two', cwd: 'D:\\Work\\Repo', updatedAt: 20 },
      { sessionId: 's3', title: 'Three', cwd: 'D:\\Work\\Repo', updatedAt: 30 },
    ],
    archivedIds: [],
    pinnedIds: [],
    panelState: null,
  }
  const patch = (next) => {
    state = Object.assign({}, state, next)
  }
  const runtime = createPanelRuntime({
    getState: () => state,
    patch,
    maxAiUnits: () => 4,
    previewAvailable: () => true,
  })
  runtime.reconcile()

  runtime.activateSessionForWindow('w1', 's1')
  runtime.showPanel('w1', 'ai')
  runtime.activateSessionForWindow('w2', 's2')
  runtime.showPanel('w2', 'ai')

  assert.equal(runtime.activeSessionOf('w1'), 's1')
  assert.equal(runtime.activeSessionOf('w2'), 's2')
  assert.equal(runtime.activeUnitOf('w1').sessionId, 's1')
  assert.equal(runtime.activeUnitOf('w2').sessionId, 's2')

  // Clicking an AI unit switches active session inside that window (not affecting w2).
  runtime.addAiUnit('w1', 's3')
  assert.equal(runtime.activeSessionOf('w1'), 's3')
  assert.equal(runtime.activeSessionOf('w2'), 's2')

  const u1 = runtime.unitsOfWindow('w1')[0]
  assert.equal(runtime.activateUnit(u1.id), true)
  assert.equal(runtime.activeSessionOf('w1'), 's1')
  assert.equal(runtime.activeSessionOf('w2'), 's2')

  // Switching to a non-visible session replaces the currently highlighted unit (u1 = s1), keeping s3.
  const rebound = runtime.ensureUnitForSession('w1', 's4')
  assert.equal(rebound.rebound, true)
  const sessionsInW1 = runtime.unitsOfWindow('w1').map((u) => u.sessionId)
  assert.deepEqual(sessionsInW1, ['s4', 's3'])

  // Snapshot contract validates independent per-window active sessions.
  const snapshot = collectWorkspaceSnapshot({
    getState: () => state,
    getPanelState: () => runtime.stateSnapshot(),
    build: 'test',
    maxAiUnits: 4,
    folderSessions: () => state.sessions,
    options: { measure: false },
  })
  const validation = validateSnapshot(snapshot)
  assert.equal(validation.ok, true, validation.errors.join('; '))
  assert.equal(snapshot.windows[0].active.sessionId, 's1') // updated only after activateSessionForWindow
})

/* -------------------------------------------------------------------------- */
/* 2. Per-session parallel sending in composer                                */
/* -------------------------------------------------------------------------- */
await test('Per-session send queue lets two sessions in one workspace send in parallel', async () => {
  const winMap = {
    w1: {
      id: 'w1',
      path: 'D:\\Work\\Repo',
      input: 'prompt 1',
      composer: { references: [], attachments: [] },
      ai: {
        sessionId: 's1',
        pending: [],
        queue: [],
        busy: false,
        following: true,
        conv: { sessionId: 's1', rows: [] },
      },
    },
    w2: {
      id: 'w2',
      path: 'D:\\Work\\Repo',
      input: 'prompt 2',
      composer: { references: [], attachments: [] },
      ai: {
        sessionId: 's2',
        pending: [],
        queue: [],
        busy: false,
        following: true,
        conv: { sessionId: 's2', rows: [] },
      },
    },
  }
  const activeSessions = { w1: 's1', w2: 's2' }
  const resolvers = []
  const promptCalls = []
  const runtime = {
    unitOf: () => null,
    unitForSession: (winId, sid) => (winMap[winId] && winMap[winId].ai.sessionId === sid ? winMap[winId] : null),
    ensureUnitForSession: (winId) => ({ unit: winMap[winId], created: false, rebound: false }),
    activeUnitOf: (winId) => winMap[winId],
    activeSessionOf: (winId) => activeSessions[winId] || '',
    setWindowActiveSession: (winId, sid) => {
      activeSessions[winId] = sid
    },
    setActiveSession: () => false,
    setUnitSessionView: (id, sid, ai) => {
      winMap[id].ai = Object.assign({}, ai || {}, { sessionId: sid })
    },
    patchAiUnit: (id, patchObj) => {
      winMap[id].ai = Object.assign({}, winMap[id].ai, patchObj)
    },
    unitsOfWindow: (winId) => (winMap[winId] ? [winMap[winId]] : []),
    stateWindow: (winId) => ({ workspaceKey: 'd:\\work\\repo', id: winId }),
  }
  const queues = createWorkspaceQueues()
  const composer = createComposer({
    getState: () => ({ windows: Object.values(winMap), sessions: [], workspaces: [] }),
    rpc: (action, body) => {
      if (action === 'sessionPrompt') {
        promptCalls.push(body)
        return new Promise((resolve) => {
          resolvers.push(resolve)
        })
      }
      return Promise.resolve({})
    },
    windowById: (id) => winMap[id] || null,
    patchWindow: (id, next) => {
      winMap[id] = Object.assign({}, winMap[id], next)
    },
    patchWindowAi: (id, next) => {
      winMap[id].ai = Object.assign({}, winMap[id].ai, next)
    },
    createConversation: (sid) => ({ sessionId: sid, rows: [], cursor: 0 }),
    polling: { startDirect: () => {}, start: () => {}, refreshQueue: () => Promise.resolve() },
    loadSessions: () => Promise.resolve([]),
    loadWorkspaces: () => Promise.resolve([]),
    aiOptions: {},
    ensureWorkspaceFor: () => Promise.resolve('ws1'),
    setTip: () => {},
    describeError: (e) => String(e),
    debugLog: () => {},
    newRequestId: () => 'req-' + (promptCalls.length + 1),
    drafts: createDrafts({ storage: null }),
    runtime,
    queues,
    workspaceKeyOf: () => 'd:\\work\\repo',
    targetSession: (winId) => activeSessions[winId],
    ensurePanel: () => {},
  })
  queues.setRunner((key, entry) => composer.runQueuedSend(key, entry))

  const p1 = composer.submitWindowInput('w1')
  const p2 = composer.submitWindowInput('w2')
  // Yield microtasks so both async performSend calls reach rpc('sessionPrompt').
  await new Promise((r) => setTimeout(r, 20))
  assert.deepEqual(
    promptCalls.map((c) => c.sessionId),
    ['s1', 's2'],
    'both sessions in the same workspace must dispatch sessionPrompt in parallel',
  )
  for (const r of resolvers) r({ accepted: true })
  await Promise.all([p1, p2])
})

/* -------------------------------------------------------------------------- */
/* 3. Polling fan-out across two windows on the same session                  */
/* -------------------------------------------------------------------------- */
await test('Polling deduplicates RPCs and fans out updates across windows viewing the same session', async () => {
  const patched = { u1: [], u2: [] }
  const convShared = { sessionId: 's1', rows: [], cursor: 0, live: null }
  const views = {
    u1: { id: 'u1', ai: { sessionId: 's1', following: true, cursor: 0, conv: convShared, busy: true } },
    u2: { id: 'u2', ai: { sessionId: 's1', following: true, cursor: 0, conv: convShared, busy: true } },
  }
  let drainCalls = 0
  const state = {
    panelState: {
      windows: {
        w1: { panels: { ai: { units: [{ id: 'u1' }] } } },
        w2: { panels: { ai: { units: [{ id: 'u2' }] } } },
      },
    },
    windows: [],
  }
  const polling = createPolling({
    getState: () => state,
    rpc: async (action) => {
      if (action === 'sessionDrain') {
        drainCalls += 1
        return {
          cursor: 1,
          frames: [{ type: 'event', event: { type: 'assistant/message', data: { text: 'hi' }, seq: 1 } }],
        }
      }
      return {}
    },
    windowById: (id) => views[id] || null,
    patchWindow: () => {},
    patchWindowAi: (id, p) => {
      if (views[id]) views[id].ai = Object.assign({}, views[id].ai, p)
      if (patched[id]) patched[id].push(p)
    },
    applyEvent: () => {},
    applyFrame: (conv, frame) => {
      if (frame.type === 'event') conv.rows.push(frame.event)
      conv.cursor = 1
    },
    createConversation: (sid) => ({ sessionId: sid, rows: [], cursor: 0 }),
    convCache: { set: () => {} },
    syncSessionOptions: () => Promise.resolve(),
    scrollFlowToEnd: () => {},
    loadSessions: () => Promise.resolve([]),
    describeError: (e) => String(e),
  })

  await polling.drain('u1')
  assert.equal(drainCalls, 1)
  assert.ok(patched.u1.length >= 1, 'primary unit receives drain patch')
  assert.ok(patched.u2.length >= 1, 'sibling unit on same session receives fanned-out patch')
  assert.equal(views.u2.ai.cursor, 1)
  polling.dispose()
})

/* -------------------------------------------------------------------------- */
/* 4. Reconciling sibling composer drafts keeps earliest-window draft         */
/* -------------------------------------------------------------------------- */
await test('Opening the same session in two windows preserves the earliest-appeared window draft', async () => {
  const syncedCalls = []
  const windows = {
    w1: {
      id: 'w1',
      kind: 'folder',
      path: 'D:\\Repo',
      createdOrder: 1,
      input: 'earliest draft',
      composer: { references: [{ path: 'D:\\Repo\\a.js', name: 'a.js' }], attachments: [] },
      activeUnit: { id: 'w1:ai-1', sessionId: 's1', ai: { sessionId: 's1', sendMode: 'steer', following: true } },
    },
    w2: {
      id: 'w2',
      kind: 'folder',
      path: 'D:\\Repo',
      createdOrder: 2,
      input: 'later folder draft',
      composer: { references: [], attachments: [] },
      activeUnit: { id: 'w2:ai-1', sessionId: '', ai: { sessionId: '', sendMode: 'queue', following: false } },
    },
  }
  const active = { w1: 's1', w2: '' }
  const drafts = createDrafts({ storage: null })
  const rpcCalls = []
  const actions = createSessionActions({
    getState: () => ({
      sessions: [{ sessionId: 's1', cwd: 'D:\\Repo', updatedAt: 1 }],
      windows: Object.values(windows),
    }),
    rpc: async (action, body) => {
      rpcCalls.push({ action, body })
      return {}
    },
    windowById: (id) => windows[id] || null,
    patchWindow: (id, p) => {
      if (windows[id]) windows[id] = Object.assign({}, windows[id], p)
    },
    patchWindowAi: (id, p) => {
      if (windows[id]) windows[id].activeUnit.ai = Object.assign({}, windows[id].activeUnit.ai, p)
    },
    createConversation: (sid) => ({ sessionId: sid, rows: [] }),
    applyEvent: () => {},
    convCache: { get: () => null },
    polling: { startDirect: () => {}, start: () => {}, seed: () => Promise.resolve(), drain: () => Promise.resolve() },
    viewState: { focusInput: () => {} },
    sessionMeta: { folderSessions: () => [], isInsideFolder: () => true },
    samePath,
    loadSessions: () => Promise.resolve([]),
    loadWorkspaces: () => Promise.resolve([]),
    isDeletedWorkspacePath: () => false,
    debugLog: () => {},
    describeError: (e) => String(e),
    setTip: () => {},
    flowNodes: new Map(),
    drafts,
    runtime: {
      unitsOfWindow: (winId) => (windows[winId] ? [windows[winId].activeUnit] : []),
      unitForSession: (winId, sid) =>
        windows[winId] && windows[winId].activeUnit.sessionId === sid ? windows[winId].activeUnit : null,
      activeSessionOf: (winId) => active[winId] || '',
      setWindowActiveSession: (winId, sid) => {
        active[winId] = sid
      },
      setActiveSession: () => false,
      ensureUnitForSession: (winId, sid, opts) => {
        windows[winId].activeUnit.sessionId = sid
        if (opts && opts.ai) windows[winId].activeUnit.ai = opts.ai
        return { unit: windows[winId].activeUnit, created: false, rebound: true }
      },
      setUnitSessionView: () => {},
      stateWindow: () => ({ workspaceKey: 'd:\\repo' }),
      unitOf: (unitId) => {
        const w = Object.values(windows).find((win) => win.activeUnit.id === unitId)
        return w ? { unit: w.activeUnit, windowId: w.id } : null
      },
    },
    hasOtherFollowingUnit: () => true,
    siblingWindowsOnSession: (sid, excludeId) =>
      Object.values(windows)
        .filter((w) => w.id !== excludeId && active[w.id] === sid)
        .sort((a, b) => a.createdOrder - b.createdOrder),
    siblingUnitAi: (sid, excludeId) => (sid === 's1' && excludeId !== 'w1' ? windows.w1.activeUnit.ai : null),
    windowOrder: (w) => (w ? w.createdOrder : 0),
    applySyncedComposer: (targetIds, winner) => {
      syncedCalls.push({ targetIds, winner })
    },
  })

  await actions.switchWindowSession('w2', 's1')
  assert.equal(syncedCalls.length, 1)
  assert.equal(syncedCalls[0].winner.text, 'earliest draft')
  assert.equal(syncedCalls[0].winner.sendMode, 'steer')
  assert.equal(syncedCalls[0].winner.references.length, 1)
  // Switching back to '' from w2 when w1 still follows s1 must NOT send sessionStop!
  await actions.switchWindowSession('w2', '')
  assert.equal(
    rpcCalls.some((c) => c.action === 'sessionStop'),
    false,
    'sessionStop must not fire while another window is still following the session',
  )
})

/* -------------------------------------------------------------------------- */
/* 5. SessionTabs folded dropups, button labels (no arrows), archived & drag  */
/* -------------------------------------------------------------------------- */
await test('SessionTabs folds concurrent tabs into 其他会话(N), separates 已归档(M), and locks sole-tab drag', () => {
  const unarchived = []
  const switched = []
  let fakeReact = createFakeReact()
  const baseSessions = [
    { sessionId: 's1', title: 'S1', cwd: 'D:\\Repo', updatedAt: 3000 },
    { sessionId: 's2', title: 'S2', cwd: 'D:\\Repo', updatedAt: 2000 },
    { sessionId: 's3', title: 'S3', cwd: 'D:\\Repo', updatedAt: 1000 },
    { sessionId: 's4', title: 'Archived', cwd: 'D:\\Repo', updatedAt: 500 },
  ]
  const state = {
    windows: [{ id: 'w1', kind: 'folder', path: 'D:\\Repo' }],
    sessions: baseSessions,
    archivedIds: ['s4'],
    pinnedIds: [],
  }
  const unitsByWin = { w1: [{ id: 'w1:ai-1', sessionId: 's1', ai: { busy: false } }] }
  const activeByWin = { w1: 's1' }
  const stateWinByWin = { w1: { panels: { ai: { hidden: false, units: unitsByWin.w1 } } } }

  const meta = createSessionMeta({
    getState: () => state,
    samePath,
    isSubagentSession: () => false,
  })
  const makeTabs = (r) =>
    createSessionTabs({
      h,
      React: r,
      getState: () => state,
      patch: () => {},
      samePath,
      sessionMeta: meta,
      convCache: { prefetch: () => Promise.resolve() },
      switchWindowSession: (winId, sid) => {
        switched.push([winId, sid])
        return Promise.resolve()
      },
      onUnarchiveSession: (item) => unarchived.push(item.sessionId),
      sessionMenuItems: () => [],
      isDeletedWorkspacePath: () => false,
      isSubagentSession: () => false,
      runtime: {
        activeSessionOf: (winId) => activeByWin[winId] || '',
        unitForSession: (winId, sid) => (unitsByWin[winId] || []).find((u) => u.sessionId === sid) || null,
        unitsOfWindow: (winId) => unitsByWin[winId] || [],
        stateWindow: (winId) => stateWinByWin[winId] || null,
      },
    })

  // Case A: Non-concurrent mode (1 window, 1 unit on s1)
  fakeReact.reset()
  let tree = makeTabs(fakeReact).SessionTabs({ win: state.windows[0] })
  let tabs = findElements(tree, (el) => el.props && el.props['data-fm-tab-session'])
  assert.deepEqual(
    tabs.map((el) => el.props['data-fm-tab-session']),
    ['s1', 's2', 's3'],
  )
  assert.equal(tabs[0].props.draggable, true, 'sole displayed tab is draggable for cross-window move / trash')
  assert.equal(
    tabs[0].props['data-fm-tab-sole'],
    '1',
    'sole displayed tab carries data-fm-tab-sole=1 to suppress blank-desktop detach',
  )
  assert.equal(tabs[1].props.draggable, true, 'non-displayed tab must be draggable')
  assert.equal(tabs[1].props['data-fm-tab-sole'], '0', 'non-displayed tab carries data-fm-tab-sole=0')
  assert.ok(tabs[1].props.title.includes('可拖出窗口并发打开'))
  assert.equal(findElements(tree, (el) => el.props && el.props['data-fm-tab-dropup'] === 'other').length, 0)
  const archBtn = findElements(tree, (el) => el.props && el.props['data-fm-tab-dropup'] === 'archived')[0]
  assert.equal(archBtn.props.children, '已归档(1)', 'button uses (M) format with no arrow')

  // Case B: Empty archived hides 已归档 button
  state.archivedIds = []
  fakeReact.reset()
  tree = makeTabs(fakeReact).SessionTabs({ win: state.windows[0] })
  assert.equal(findElements(tree, (el) => el.props && el.props['data-fm-tab-dropup'] === 'archived').length, 0)

  // Case C: Concurrent mode via 2 windows (w1 shows s1, w2 shows s2; s3 -> 其他会话(1); s4 archived)
  state.archivedIds = ['s4']
  state.windows.push({ id: 'w2', kind: 'folder', path: 'D:\\Repo' })
  unitsByWin.w2 = [{ id: 'w2:ai-1', sessionId: 's2', ai: { busy: false } }]
  activeByWin.w2 = 's2'
  stateWinByWin.w2 = { panels: { ai: { hidden: false, units: unitsByWin.w2 } } }

  fakeReact.reset()
  tree = makeTabs(fakeReact).SessionTabs({ win: state.windows[0] })
  tabs = findElements(tree, (el) => el.props && el.props['data-fm-tab-session'])
  assert.deepEqual(
    tabs.map((el) => el.props['data-fm-tab-session']),
    ['s1'],
    'concurrent mode bar keeps only this window active/concurrent session tabs',
  )
  const otherBtn = findElements(tree, (el) => el.props && el.props['data-fm-tab-dropup'] === 'other')[0]
  assert.equal(otherBtn.props.children, '其他会话(1)')

  // Toggle 其他会话(1) open -> shows s3 (s2 hidden because visible in w2), draggable: true
  otherBtn.props.onClick(makeFakeEvent())
  fakeReact.reset()
  tree = makeTabs(fakeReact).SessionTabs({ win: state.windows[0] })
  const otherDropup = findElements(tree, (el) => el.props && el.props['data-fm-tabs-dropup'] === 'other')[0]
  assert.ok(otherDropup)
  const otherItems = findElements(otherDropup, (el) => el.props && el.props['data-fm-dropup-session'])
  assert.deepEqual(
    otherItems.map((el) => el.props['data-fm-dropup-session']),
    ['s3'],
  )
  assert.equal(otherItems[0].props.draggable, true)

  // Clicking 已归档(1) toggles mutually exclusively to archived dropup + inline 取消归档
  const archBtnNow = findElements(tree, (el) => el.props && el.props['data-fm-tab-dropup'] === 'archived')[0]
  archBtnNow.props.onClick(makeFakeEvent())
  fakeReact.reset()
  tree = makeTabs(fakeReact).SessionTabs({ win: state.windows[0] })
  assert.equal(findElements(tree, (el) => el.props && el.props['data-fm-tabs-dropup'] === 'other').length, 0)
  const archDropup = findElements(tree, (el) => el.props && el.props['data-fm-tabs-dropup'] === 'archived')[0]
  assert.ok(archDropup)
  const unarchiveBtn = findElements(archDropup, (el) => el.props && el.props['data-fm-unarchive-session'] === 's4')[0]
  assert.equal(unarchiveBtn.props.children, '取消归档')
  unarchiveBtn.props.onClick(makeFakeEvent())
  assert.deepEqual(unarchived, ['s4'])
  assert.equal(switched.length, 0, 'unarchive button stops propagation and does not switch session')

  // Case D: Single window with 2 concurrent AI units allows dragging both unit tabs
  fakeReact = createFakeReact()
  state.windows = [{ id: 'w1', kind: 'folder', path: 'D:\\Repo' }]
  unitsByWin.w1 = [
    { id: 'w1:ai-1', sessionId: 's1', ai: { busy: false } },
    { id: 'w1:ai-2', sessionId: 's2', ai: { busy: false } },
  ]
  fakeReact.reset()
  tree = makeTabs(fakeReact).SessionTabs({ win: state.windows[0] })
  tabs = findElements(tree, (el) => el.props && el.props['data-fm-tab-session'])
  assert.deepEqual(
    tabs.map((el) => el.props['data-fm-tab-session']),
    ['s1', 's2'],
  )
  assert.equal(tabs[0].props.draggable, true)
  assert.equal(tabs[1].props.draggable, true)
})

/* -------------------------------------------------------------------------- */
/* 6. popOutUnit preserves source AI column width                           */
/* -------------------------------------------------------------------------- */
await test('panelActions.popOutUnit matches the unit AI width instead of DEFAULT_WINDOW_SIZE.w', () => {
  let state = {
    windows: [{ id: 'w1', kind: 'folder', path: 'D:\\Work\\Demo', title: 'Demo', x: 10, y: 20, w: 1200, h: 640 }],
    info: { preview: false, ai: true },
    panelState: null,
  }
  const runtime = createPanelRuntime({
    getState: () => state,
    patch: (next) => {
      state = Object.assign({}, state, next)
    },
    maxAiUnits: () => 4,
    previewAvailable: () => false,
  })
  runtime.reconcile()
  runtime.activateSessionForWindow('w1', 's1')
  runtime.showPanel('w1', 'ai')
  runtime.setPanelWidth('w1', 'ai', 500)
  runtime.addAiUnit('w1', 's2')
  // Explicitly balance units so s2 is 480px wide.
  const uIds = runtime.unitsOfWindow('w1').map((u) => u.id)
  runtime.applyUnitWidths('w1', { [uIds[0]]: 480, [uIds[1]]: 480 })
  const poppedWidth = runtime.layoutOf('w1').aiUnits[1].width
  const openOpts = []
  const actions = createPanelActions({
    getState: () => state,
    patch: (next) => {
      state = Object.assign({}, state, next)
    },
    patchWindow: (id, next) => {
      state = Object.assign({}, state, {
        windows: state.windows.map((w) => (w.id === id ? Object.assign({}, w, next) : w)),
      })
    },
    runtime,
    windowById: (id) => state.windows.find((w) => w.id === id) || null,
    openIndependentWindow: (sourceId, unit, options) => {
      openOpts.push(options)
      const w2 = {
        id: 'w2',
        kind: 'folder',
        path: 'D:\\Work\\Demo',
        title: 'Demo',
        x: 300,
        y: 60,
        w: options.width,
        h: options.height,
      }
      state = Object.assign({}, state, { windows: state.windows.concat([w2]) })
      runtime.registerWindow(w2)
      return 'w2'
    },
  })

  actions.popOutUnit(uIds[1], { dropPoint: { x: 400, y: 120 } })
  assert.equal(openOpts.length, 1)
  assert.equal(openOpts[0].width, poppedWidth)
  assert.equal(state.windows.find((w) => w.id === 'w2').w, poppedWidth)
  assert.equal(runtime.layoutOf('w2').widths.ai, poppedWidth)
})

/* -------------------------------------------------------------------------- */
/* 7. Archived session locks composer & emits toast on click / submit         */
/* -------------------------------------------------------------------------- */
await test('Archived session blocks composer input/submit and surfaces toast hint', async () => {
  const tips = []
  const rpcCalls = []
  const winMap = {
    w1: {
      id: 'w1',
      kind: 'folder',
      path: 'D:\\Work\\Repo',
      input: 'hello',
      composer: { references: [], attachments: [] },
      ai: { sessionId: 's-arch', pending: [], queue: [], busy: false },
    },
  }
  const runtime = {
    unitOf: () => null,
    unitForSession: () => winMap.w1,
    ensureUnitForSession: () => ({ unit: winMap.w1, created: false, rebound: false }),
    activeUnitOf: () => winMap.w1,
    activeSessionOf: () => 's-arch',
    setWindowActiveSession: () => {},
    setActiveSession: () => false,
    setUnitSessionView: () => {},
    patchAiUnit: () => {},
    unitsOfWindow: () => [winMap.w1],
    stateWindow: () => ({ workspaceKey: 'd:\\work\\repo', id: 'w1' }),
  }
  const composer = createComposer({
    getState: () => ({
      windows: [winMap.w1],
      sessions: [{ sessionId: 's-arch', cwd: 'D:\\Work\\Repo' }],
      workspaces: [],
      archivedIds: ['s-arch'],
    }),
    rpc: (action, body) => {
      rpcCalls.push({ action, body })
      return Promise.resolve({})
    },
    patchWindow: (id, next) => {
      Object.assign(winMap[id], next)
    },
    patchWindowAi: () => {},
    windowById: (id) => winMap[id] || null,
    activeUnitOf: () => winMap.w1,
    unitForSession: () => winMap.w1,
    runtime,
    queues: createWorkspaceQueues(),
    drafts: createDrafts(),
    aiOptions: {
      effectiveModelValue: () => '',
      effectiveEffortValue: () => '',
      effectivePermission: () => '',
      applyPending: () => Promise.resolve(),
    },
    polling: {
      followUnit: () => {},
      schedulePoll: () => {},
      ensureLive: () => {},
      stopDirect: () => {},
    },
    references: { clear: () => {} },
    viewState: { scrollToUser: () => {}, scrollToEnd: () => {} },
    setTip: (msg) => tips.push(msg),
    describeError: String,
    baseName: (p) =>
      String(p || '')
        .split(/[\\/]/)
        .pop() || '',
    samePath,
    newRequestId: () => 'req-1',
    loadSessions: () => Promise.resolve(),
    loadWorkspaces: () => Promise.resolve(),
    showAiPanel: () => {},
  })

  // Typing into an archived session is ignored.
  composer.setWindowInput('w1', 'modified', 8)
  assert.equal(winMap.w1.input, 'hello')

  // Submitting into an archived session sends no RPC and shows toast hint.
  await composer.submitWindowInput('w1')
  assert.equal(rpcCalls.length, 0)
  assert.deepEqual(tips, ['已归档会话无法发消息'])
})

/* -------------------------------------------------------------------------- */
/* 8. Tab close button on displayed tabs & sole-unit hide/close-window logic  */
/* -------------------------------------------------------------------------- */
await test('SessionTabs shows close button only on displayed tabs and closes unit/panel/window like browser tabs', () => {
  const closedCalls = []
  const switched = []
  let aiHidden = false
  const state = {
    windows: [{ id: 'w1', kind: 'folder', path: 'D:\\Repo' }],
    sessions: [
      { sessionId: 's1', title: 'Alpha', cwd: 'D:\\Repo', updatedAt: 10 },
      { sessionId: 's2', title: 'Beta', cwd: 'D:\\Repo', updatedAt: 20 },
    ],
    archivedIds: [],
    pinnedIds: [],
  }
  const sessionMeta = createSessionMeta({
    getState: () => state,
    samePath,
    isSubagentSession: () => false,
  })
  const units = [{ id: 'w1:ai-1', sessionId: 's1', ai: { busy: false } }]
  const fakeReact = createFakeReact()
  const { SessionTabs } = createSessionTabs({
    h,
    React: fakeReact,
    getState: () => state,
    patch: () => {},
    samePath,
    sessionMeta,
    convCache: { prefetch: () => Promise.resolve() },
    switchWindowSession: (wId, sid) => {
      switched.push([wId, sid])
      return Promise.resolve()
    },
    onCloseTab: (winId, unitId, sid) => closedCalls.push({ winId, unitId, sid }),
    sessionMenuItems: () => [],
    isDeletedWorkspacePath: () => false,
    isSubagentSession: () => false,
    runtime: {
      unitsOfWindow: () => units,
      activeSessionOf: () => 's1',
      unitForSession: (wId, sid) => units.find((u) => u.sessionId === sid) || null,
      stateWindow: () => ({ panels: { ai: { hidden: aiHidden, units } } }),
    },
  })

  // Displayed tab s1 has close button; non-displayed tab s2 does not.
  fakeReact.reset()
  let tree = SessionTabs({ win: state.windows[0] })
  const closeBtns = findElements(tree, (el) => el.props && el.props['data-fm-tab-close'])
  assert.deepEqual(
    closeBtns.map((b) => b.props['data-fm-tab-close']),
    ['s1'],
  )
  const clickEv = makeFakeEvent()
  closeBtns[0].props.onClick(clickEv)
  assert.equal(clickEv.stopped, true)
  assert.equal(switched.length, 0)
  assert.deepEqual(closedCalls, [{ winId: 'w1', unitId: 'w1:ai-1', sid: 's1' }])

  // When AI panel is hidden, NO tab displays a close button.
  aiHidden = true
  fakeReact.reset()
  tree = SessionTabs({ win: state.windows[0] })
  assert.equal(findElements(tree, (el) => el.props && el.props['data-fm-tab-close']).length, 0)

  // panelActions.cancelUnit & togglePanel(ai):
  // - sole unit with files panel visible -> hides AI panel (keeps window open)
  // - sole unit when AI is the ONLY visible panel -> closes window
  // - togglePanel(w, 'ai') when AI is the ONLY visible panel -> closes window
  let closedWindows = []
  let pState = {
    windows: [
      { id: 'w1', kind: 'folder', path: 'D:\\Repo', title: 'Repo', x: 10, y: 20, w: 844, h: 500, maximized: false },
    ],
    archivedIds: ['s-arch'],
    panelState: null,
  }
  const pPatch = (next) => {
    pState = Object.assign({}, pState, next)
  }
  const pPatchWindow = (id, next) => {
    pState = Object.assign({}, pState, {
      windows: pState.windows.map((w) => (w.id === id ? Object.assign({}, w, next) : w)),
    })
  }
  const pRuntime = createPanelRuntime({
    getState: () => pState,
    patch: pPatch,
    availablePanels: () => ({ ai: true, files: true, preview: false }),
  })
  pRuntime.registerWindow(pState.windows[0])
  pRuntime.showPanel('w1', 'ai')
  const soleUnit = pRuntime.ensureUnitForSession('w1', 's-arch').unit
  pRuntime.setWindowActiveSession('w1', 's-arch')
  const pActions = createPanelActions({
    getState: () => pState,
    patch: pPatch,
    patchWindow: pPatchWindow,
    runtime: pRuntime,
    windowById: (id) => pState.windows.find((w) => w.id === id) || null,
    availablePanels: () => ({ ai: true, files: true, preview: false }),
    onCloseWindow: (id) => closedWindows.push(id),
  })

  // Case 1: AI + files both visible -> cancelUnit on sole archived unit hides AI panel & clears active archived session.
  const hideRes = pActions.cancelUnit(soleUnit.id)
  assert.equal(hideRes.ok, true)
  assert.equal(hideRes.panelHidden, true)
  assert.equal(hideRes.windowClosed, false)
  assert.equal(pRuntime.stateWindow('w1').panels.ai.hidden, true)
  assert.equal(pRuntime.activeSessionOf('w1'), '')
  assert.deepEqual(closedWindows, [])

  // Case 2: Re-open AI and hide files so AI is the ONLY visible panel -> cancelUnit closes the window!
  pActions.togglePanel('w1', 'ai')
  pActions.togglePanel('w1', 'files')
  assert.deepEqual(pRuntime.layoutOf('w1').order, ['ai'])
  const soleAiUnit = pRuntime.unitsOfWindow('w1')[0]
  const closeRes = pActions.cancelUnit(soleAiUnit.id)
  assert.equal(closeRes.ok, true)
  assert.equal(closeRes.windowClosed, true)
  assert.deepEqual(closedWindows, ['w1'])

  // Case 3: togglePanel('w1', 'ai') when AI is the only visible panel also closes the window.
  closedWindows = []
  const toggleCloseRes = pActions.togglePanel('w1', 'ai')
  assert.equal(toggleCloseRes.ok, true)
  assert.equal(toggleCloseRes.windowClosed, true)
  assert.deepEqual(closedWindows, ['w1'])
})

/* -------------------------------------------------------------------------- */
/* 9. Concurrent SessionTabs dropups & blank '+' unit lifecycle               */
/* -------------------------------------------------------------------------- */
await test('Concurrent SessionTabs opens 其他会话/已归档/＋ as concurrent units and caps blank unit at 1', () => {
  let state = {
    windows: [{ id: 'w1', kind: 'folder', path: 'D:\\Repo', title: 'Repo', x: 0, y: 0, w: 1100, h: 600 }],
    sessions: [
      { sessionId: 's1', title: 'One', cwd: 'D:\\Repo', updatedAt: 10 },
      { sessionId: 's2', title: 'Two', cwd: 'D:\\Repo', updatedAt: 20 },
      { sessionId: 's3', title: 'Three', cwd: 'D:\\Repo', updatedAt: 30 },
      { sessionId: 's4', title: 'Four', cwd: 'D:\\Repo', updatedAt: 40 },
    ],
    archivedIds: ['s4'],
    pinnedIds: [],
    panelState: null,
  }
  const patch = (next) => {
    state = Object.assign({}, state, next)
  }
  const runtime = createPanelRuntime({
    getState: () => state,
    patch,
    maxAiUnits: () => 4,
    previewAvailable: () => false,
  })
  runtime.reconcile()
  runtime.activateSessionForWindow('w1', 's1')
  runtime.showPanel('w1', 'ai')
  runtime.addAiUnit('w1', 's2')
  assert.equal(runtime.unitsOfWindow('w1').length, 2)

  // Blank concurrent unit: allowBlank creates at most 1 blank unit, focuses it, and ensureUnitForSession('',) targets it.
  const blankAdd1 = runtime.addAiUnit('w1', '', { allowBlank: true })
  assert.equal(blankAdd1.ok, true)
  assert.equal(runtime.unitsOfWindow('w1').length, 3)
  assert.equal(runtime.isNewSessionMode('w1'), true)
  assert.equal(runtime.activeUnitOf('w1').id, blankAdd1.unit.id)

  const blankAdd2 = runtime.addAiUnit('w1', '', { allowBlank: true })
  assert.equal(blankAdd2.ok, false)
  assert.equal(blankAdd2.reason, 'already-blank')
  assert.equal(blankAdd2.unit.id, blankAdd1.unit.id)

  // ensureUnitForSession(w1, '') when blank unit exists returns blank unit without overwriting s1.
  const ensuredBlank = runtime.ensureUnitForSession('w1', '')
  assert.equal(ensuredBlank.unit.id, blankAdd1.unit.id)
  assert.equal(ensuredBlank.rebound, false)
  assert.equal(runtime.unitsOfWindow('w1')[0].sessionId, 's1')

  // Switching back to s1 leaves blank unit open in window; removing blank unit restores active session and clears newSessionMode.
  runtime.setWindowActiveSession('w1', 's1')
  assert.equal(runtime.isNewSessionMode('w1'), false)
  assert.equal(runtime.unitsOfWindow('w1').length, 3)
  runtime.setWindowActiveSession('w1', '')
  runtime.setNewSessionMode('w1', true)
  const removedBlank = runtime.removeAiUnit(blankAdd1.unit.id)
  assert.equal(removedBlank.ok, true)
  assert.equal(removedBlank.remaining, 2)
  assert.equal(runtime.isNewSessionMode('w1'), false)
  assert.equal(runtime.activeSessionOf('w1'), 's1')

  // SessionTabs in concurrent mode dispatches openConcurrentSession / openConcurrentNewSession.
  const switched = []
  const openedConcurrent = []
  let newConcurrentCount = 0
  const closedTabs = []
  const activatedUnits = []
  const fakeReact = createFakeReact()
  const sessionMeta = createSessionMeta({
    getState: () => state,
    samePath,
    isSubagentSession: () => false,
  })
  const blankStub = runtime.addAiUnit('w1', '', { allowBlank: true }).unit
  const makeTabs = () =>
    createSessionTabs({
      h,
      React: fakeReact,
      getState: () => state,
      patch: () => {},
      samePath,
      sessionMeta,
      convCache: { prefetch: () => Promise.resolve() },
      switchWindowSession: (wId, sid) => {
        switched.push([wId, sid])
        return Promise.resolve()
      },
      openConcurrentSession: (wId, sid) => {
        openedConcurrent.push([wId, sid])
        return 'new-unit'
      },
      openConcurrentNewSession: () => {
        newConcurrentCount += 1
        return blankStub.id
      },
      onActivateUnit: (wId, uId) => {
        activatedUnits.push([wId, uId])
      },
      onCloseTab: (wId, uId, sid) => {
        closedTabs.push([wId, uId, sid])
      },
      sessionMenuItems: () => [],
      isDeletedWorkspacePath: () => false,
      isSubagentSession: () => false,
      runtime,
    }).SessionTabs

  const Tabs = makeTabs()
  fakeReact.reset()
  let tree = Tabs({ win: state.windows[0] })

  // Blank tab renders with close button and activates blank unit on click.
  const blankTab = findElements(tree, (el) => el.props && el.props['data-fm-tab-blank'] === blankStub.id)[0]
  assert.ok(blankTab, 'concurrent blank unit renders 新会话 tab')
  blankTab.props.onClick(makeFakeEvent())
  assert.deepEqual(activatedUnits, [['w1', blankStub.id]])
  const blankClose = findElements(blankTab, (el) => el.props && el.props['data-fm-tab-close'] === blankStub.id)[0]
  assert.ok(blankClose)
  blankClose.props.onClick(makeFakeEvent())
  assert.deepEqual(closedTabs, [['w1', blankStub.id, '']])

  // '+' button calls openConcurrentNewSession in concurrent mode.
  const plusBtn = findElements(tree, (el) => el.props && String(el.props.className || '').includes('fm-tab-new'))[0]
  plusBtn.props.onClick(makeFakeEvent())
  assert.equal(newConcurrentCount, 1)
  assert.equal(switched.length, 0)

  // Clicking 其他会话(1) item calls openConcurrentSession instead of switchWindowSession.
  const otherBtn = findElements(tree, (el) => el.props && el.props['data-fm-tab-dropup'] === 'other')[0]
  otherBtn.props.onClick(makeFakeEvent())
  fakeReact.reset()
  tree = Tabs({ win: state.windows[0] })
  const otherItem = findElements(tree, (el) => el.props && el.props['data-fm-dropup-session'] === 's3')[0]
  otherItem.props.onClick(makeFakeEvent())
  assert.deepEqual(openedConcurrent, [['w1', 's3']])
  assert.equal(switched.length, 0)

  // Clicking 已归档(1) item in concurrent mode also calls openConcurrentSession.
  const archBtn = findElements(tree, (el) => el.props && el.props['data-fm-tab-dropup'] === 'archived')[0]
  archBtn.props.onClick(makeFakeEvent())
  fakeReact.reset()
  tree = Tabs({ win: state.windows[0] })
  const archItem = findElements(tree, (el) => el.props && el.props['data-fm-dropup-session'] === 's4')[0]
  archItem.props.onClick(makeFakeEvent())
  assert.deepEqual(openedConcurrent, [
    ['w1', 's3'],
    ['w1', 's4'],
  ])
  assert.equal(switched.length, 0)

  // At maxConcurrentUnits (4), adding another unit refuses replacement and keeps focused session intact.
  const fourth = runtime.addAiUnit('w1', 's3')
  assert.equal(fourth.ok, true)
  const tips = []
  const pActionsLimit = createPanelActions({
    getState: () => state,
    patch,
    patchWindow: () => {},
    runtime,
    windowById: (id) => state.windows.find((w) => w.id === id) || null,
    setTip: (msg) => tips.push(msg),
  })
  const over = pActionsLimit.addConcurrentUnit('w1', 's4')
  assert.equal(over.ok, false)
  assert.equal(over.reason, 'limit')
  assert.equal(runtime.activeSessionOf('w1'), 's3')
  assert.ok(tips.some((t) => t.includes('上限')))
})

console.log('[test] concurrent-session-tabs ok (' + passed + ' cases)')

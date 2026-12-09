/**
 * Regression unit tests for:
 *   1. AI panel streaming resume after permission approval;
 *   2. AI panel staying populated when creating a session from the window composer;
 *   3. File panel & preview panel navigation excluding deleted folders/files.
 */
import { strict as assert } from 'node:assert'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createComposer } from '../src/ai/composer.js'
import { createConversationReducer } from '../src/ai/conversation.js'
import { createDrafts } from '../src/ai/drafts.js'
import { createPolling } from '../src/ai/polling.js'
import { createWorkspaceQueues } from '../src/ai/send-queue.js'
import { createSessionActions } from '../src/ai/session-actions.js'
import {
  createSessionMeta,
  markSessionRunningInList,
  reconcileLoadedSessions,
  SETTLED_SESSION_GRACE_MS,
} from '../src/ai/sessions.js'
import { createSessionTabs } from '../src/ai/session-tabs.js'
import { createAiUnitView } from '../src/ai/unit-view.js'
import { createWorkspaceActions } from '../src/desktop/workspace-actions.js'
import { createWindowFrame } from '../src/windows/frame.js'
import { createPanelActions } from '../src/windows/panel-actions.js'
import { createPanelRuntime } from '../src/windows/panel-runtime.js'
import { emptyAiState } from '../src/windows/panel-state.js'
import { baseName, isPathUnder, isRootPath, samePath } from '../src/core/paths.js'
import { createClipboard } from '../src/files/clipboard.js'
import { createMutations } from '../src/files/mutations.js'
import { isMissingPathError, pruneHistory, remapHistory, stepHistoryWithSkip } from '../src/nav-history.js'

let passed = 0
async function test(name, fn) {
  try {
    await fn()
    passed += 1
    console.log('  ok  ' + name)
  } catch (error) {
    console.error('  FAIL ' + name)
    throw error
  }
}

function makeFakeMuxWs(instances, options = {}) {
  return class FakeMuxWs {
    constructor(url) {
      this.url = url
      this.readyState = 1
      this.sent = []
      this.closed = false
      instances.push(this)
      if (options.throwOnConstruct) throw new Error('ws unavailable')
    }

    send(raw) {
      this.sent.push(JSON.parse(raw))
    }

    close() {
      this.closed = true
      this.readyState = 3
    }

    streamId() {
      const open = this.sent.find((frame) => frame && frame.type === 'open')
      return open ? open.streamId : ''
    }

    emitItem(value) {
      if (typeof this.onmessage === 'function') {
        this.onmessage({ data: JSON.stringify({ type: 'item', streamId: this.streamId(), value }) })
      }
    }
  }
}

async function withFakeMux(WsClass, fn) {
  const prevWs = globalThis.__FM_TEST_MUX_WS__
  const prevLoc = globalThis.location
  globalThis.__FM_TEST_MUX_WS__ = WsClass
  globalThis.location = { protocol: 'http:', host: '127.0.0.1:9999' }
  try {
    return await fn()
  } finally {
    if (prevWs === undefined) delete globalThis.__FM_TEST_MUX_WS__
    else globalThis.__FM_TEST_MUX_WS__ = prevWs
    if (prevLoc === undefined) delete globalThis.location
    else globalThis.location = prevLoc
  }
}

/* ========================================================================== */
/* BUG 1: AI panel streaming stops after approving permission                 */
/* ========================================================================== */

await test('Bug 1a: approving permission resumes polling & streaming even after idle pause on pendingInput', async () => {
  const reducer = createConversationReducer({ trace: () => {}, build: 'test' })
  const rpcCalls = []
  let drainQueue = []
  let sessionStateResp = { running: true, pendingInput: ['approval'], queue: [] }

  let state = {
    windows: [{ id: 'w1', kind: 'folder', path: 'D:\\Repo', title: 'Repo', x: 0, y: 0, w: 900, h: 500 }],
    sessions: [],
    workspaces: [{ id: 'ws1', path: 'D:\\Repo', sessionIds: ['s1'] }],
    panelState: null,
  }
  const patch = (next) => {
    state = Object.assign({}, state, next)
  }
  const runtime = createPanelRuntime({
    getState: () => state,
    patch,
    availablePanels: () => ({ ai: true, files: true, preview: false }),
    isWorkspaceRoot: (p) => samePath(p, 'D:\\Repo'),
  })
  runtime.registerWindow(state.windows[0])
  runtime.showPanel('w1', 'ai', { sessionId: 's1' })
  const unit = runtime.ensureUnitForSession('w1', 's1').unit
  const initialConv = reducer.createConversation('s1')
  reducer.applyEvent(initialConv, {
    type: 'tool/call',
    seq: 1,
    data: { callId: 'c1', name: 'write', arguments: '{"file_path":"D:\\\\out.txt"}' },
  })
  runtime.setUnitSessionView(
    unit.id,
    's1',
    Object.assign(emptyAiState(), {
      sessionId: 's1',
      folderPath: 'D:\\Repo',
      following: true,
      busy: true,
      conv: initialConv,
      cursor: 1,
    }),
  )
  runtime.setWindowActiveSession('w1', 's1')

  const windowById = (id) => {
    const found = runtime.unitOf(id)
    if (found) return found.unit
    return state.windows.find((w) => w.id === id) || null
  }
  const patchWindowAi = (id, p) => {
    const found = runtime.unitOf(id)
    if (found) runtime.patchAiUnit(found.unit.id, p)
  }

  const rpc = async (action, body) => {
    rpcCalls.push({ action, body })
    if (action === 'sessionFollow') return { sessionId: body.sessionId, finished: false }
    if (action === 'sessionState') return sessionStateResp
    if (action === 'sessionDrain') {
      if (drainQueue.length > 0) return drainQueue.shift()
      return { frames: [], cursor: body.cursor || 1, finished: false }
    }
    return {}
  }

  const polling = createPolling({
    getState: () => state,
    rpc,
    windowById,
    patchWindow: () => {},
    patchWindowAi,
    applyEvent: reducer.applyEvent,
    applyFrame: reducer.applyFrame,
    createConversation: reducer.createConversation,
    convCache: new Map(),
    syncSessionOptions: async () => {},
    scrollFlowToEnd: () => {},
    loadSessions: async () => [],
    describeError: String,
  })
  const sessionActions = createSessionActions({
    getState: () => state,
    rpc,
    windowById,
    patchWindow: () => {},
    patchWindowAi,
    createConversation: reducer.createConversation,
    applyEvent: reducer.applyEvent,
    convCache: new Map(),
    polling,
    viewState: { focusInput: () => {} },
    sessionMeta: { folderSessions: () => [], isInsideFolder: () => false },
    samePath,
    loadSessions: async () => [],
    loadWorkspaces: async () => [],
    isDeletedWorkspacePath: () => false,
    debugLog: () => {},
    describeError: String,
    setTip: () => {},
    flowNodes: new Map(),
    runtime,
  })

  const BrokenWs = makeFakeMuxWs([], { throwOnConstruct: true })
  await withFakeMux(BrokenWs, async () => {
    // 1) Direct transport falls back -> polling mode.
    polling.startDirect(unit.id, 's1')
    assert.equal(windowById(unit.id).ai.direct, false)

    // 2) Waiting for user approval: 6 idle poll rounds -> sessionState reports pendingInput:['approval'] -> busy=false.
    for (let i = 0; i < 6; i += 1) await polling.poll()
    assert.equal(windowById(unit.id).ai.busy, false, 'busy pauses while awaiting approval')
    assert.deepEqual(windowById(unit.id).ai.pendingInput, ['approval'])

    // 3) User approves permission! Native pending clears and calls followUnit(unit.id, { resume: true }).
    sessionStateResp = { running: true, pendingInput: [], queue: [] }
    rpcCalls.length = 0
    await sessionActions.followUnit(unit.id, { resume: true })

    assert.equal(windowById(unit.id).ai.busy, true, 'resuming after approval must restore busy=true')
    assert.deepEqual(windowById(unit.id).ai.pendingInput, [], 'resuming after approval must clear stale pendingInput')
    assert.ok(
      rpcCalls.some((c) => c.action === 'sessionFollow' && c.body.sessionId === 's1'),
      'resuming after approval must re-ensure Host follow pump via sessionFollow',
    )

    // 4) First poll after approval sees empty frames (tool still executing) -> must NOT drop busy=false!
    await polling.poll()
    assert.equal(windowById(unit.id).ai.busy, true, 'empty poll right after approval must stay busy')

    // 5) Next poll receives tool/result + live assistant-stream chunks -> renders into conv.live!
    drainQueue.push({
      cursor: 3,
      frames: [
        {
          type: 'event',
          event: {
            type: 'tool/result',
            seq: 2,
            data: { message: { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'wrote file' }] } },
          },
        },
        { type: 'assistant-stream', frame: { type: 'start', turn: 1, step: 2 } },
        {
          type: 'assistant-stream',
          frame: { type: 'chunk', turn: 1, step: 2, chunk: { type: 'text-delta', text: '写入完成' } },
        },
      ],
    })
    await polling.poll()
    const afterStream = windowById(unit.id).ai
    assert.equal(
      afterStream.conv.live && afterStream.conv.live.text,
      '写入完成',
      'post-approval stream text must render',
    )
    assert.equal(afterStream.busy, true)
  })
  polling.dispose()
})

await test('Bug 1b: force-rearming direct follow after approval replaces stalled mux stream and resumes live chunks', async () => {
  const reducer = createConversationReducer({ trace: () => {}, build: 'test' })
  const wsList = []
  const FakeWs = makeFakeMuxWs(wsList)
  let state = {
    windows: [{ id: 'w1', kind: 'folder', path: 'D:\\Repo', title: 'Repo', x: 0, y: 0, w: 900, h: 500 }],
    panelState: null,
  }
  const patch = (next) => {
    state = Object.assign({}, state, next)
  }
  const runtime = createPanelRuntime({
    getState: () => state,
    patch,
    availablePanels: () => ({ ai: true, files: true, preview: false }),
  })
  runtime.registerWindow(state.windows[0])
  runtime.showPanel('w1', 'ai', { sessionId: 's1' })
  const unit = runtime.ensureUnitForSession('w1', 's1').unit
  runtime.setUnitSessionView(
    unit.id,
    's1',
    Object.assign(emptyAiState(), {
      sessionId: 's1',
      folderPath: 'D:\\Repo',
      following: true,
      busy: true,
      conv: reducer.createConversation('s1'),
    }),
  )
  const windowById = (id) => {
    const found = runtime.unitOf(id)
    if (found) return found.unit
    return state.windows.find((w) => w.id === id) || null
  }
  const patchWindowAi = (id, p) => runtime.patchAiUnit(id, p)

  const polling = createPolling({
    getState: () => state,
    rpc: async () => ({ ok: true }),
    windowById,
    patchWindow: () => {},
    patchWindowAi,
    applyEvent: reducer.applyEvent,
    applyFrame: reducer.applyFrame,
    createConversation: reducer.createConversation,
    convCache: new Map(),
    syncSessionOptions: async () => {},
    scrollFlowToEnd: () => {},
    loadSessions: async () => [],
    describeError: String,
  })
  const sessionActions = createSessionActions({
    getState: () => state,
    rpc: async () => ({ ok: true }),
    windowById,
    patchWindow: () => {},
    patchWindowAi,
    createConversation: reducer.createConversation,
    applyEvent: reducer.applyEvent,
    convCache: new Map(),
    polling,
    viewState: { focusInput: () => {} },
    sessionMeta: { folderSessions: () => [], isInsideFolder: () => false },
    samePath,
    loadSessions: async () => [],
    loadWorkspaces: async () => [],
    isDeletedWorkspacePath: () => false,
    debugLog: () => {},
    describeError: String,
    setTip: () => {},
    flowNodes: new Map(),
    runtime,
  })

  await withFakeMux(FakeWs, async () => {
    // Open initial direct stream and receive snapshot.
    polling.startDirect(unit.id, 's1')
    assert.equal(wsList.length, 1)
    wsList[0].onopen()
    wsList[0].emitItem({ type: 'snapshot', cursor: 1, records: [], hasMore: false })
    await new Promise((r) => setTimeout(r, 35))
    assert.equal(windowById(unit.id).ai.direct, true)
    assert.equal(windowById(unit.id).ai.directState, 'mux')

    // Approval resolved -> followUnit(unit.id, { resume: true }) must reopen a fresh direct follow stream.
    await sessionActions.followUnit(unit.id, { resume: true })
    assert.equal(wsList.length, 2, 'force resume must open a fresh direct follow WebSocket')
    assert.equal(wsList[0].closed, true, 'previous direct follow WebSocket must be closed cleanly')

    wsList[1].onopen()
    wsList[1].emitItem({ type: 'snapshot', cursor: 2, records: [], hasMore: false })
    wsList[1].emitItem({ type: 'assistant-stream', frame: { type: 'start', turn: 1, step: 2 } })
    wsList[1].emitItem({
      type: 'assistant-stream',
      frame: { type: 'chunk', turn: 1, step: 2, chunk: { type: 'text-delta', text: '继续流式输出' } },
    })
    await new Promise((r) => setTimeout(r, 35))
    const ai = windowById(unit.id).ai
    assert.equal(ai.direct, true)
    assert.equal(ai.directState, 'mux')
    assert.equal(ai.conv.live && ai.conv.live.text, '继续流式输出')
  })
  polling.dispose()
})

await test('Bug 1c: stale ai.direct=true without an active direct stream must not block reopening direct follow', async () => {
  const reducer = createConversationReducer({ trace: () => {}, build: 'test' })
  const wsList = []
  const FakeWs = makeFakeMuxWs(wsList)
  let state = {
    windows: [{ id: 'w1', kind: 'folder', path: 'D:\\Repo', title: 'Repo', x: 0, y: 0, w: 900, h: 500 }],
    panelState: null,
  }
  const patch = (next) => {
    state = Object.assign({}, state, next)
  }
  const runtime = createPanelRuntime({ getState: () => state, patch })
  runtime.registerWindow(state.windows[0])
  runtime.showPanel('w1', 'ai', { sessionId: 's1' })
  const unit = runtime.ensureUnitForSession('w1', 's1').unit
  // Simulate mirrored/stale direct:true when no directStreams entry exists.
  runtime.setUnitSessionView(
    unit.id,
    's1',
    Object.assign(emptyAiState(), {
      sessionId: 's1',
      following: true,
      busy: true,
      direct: true,
      directState: 'mux',
      conv: reducer.createConversation('s1'),
    }),
  )
  const polling = createPolling({
    getState: () => state,
    rpc: async () => ({ frames: [], cursor: 0 }),
    windowById: (id) => (runtime.unitOf(id) ? runtime.unitOf(id).unit : null),
    patchWindow: () => {},
    patchWindowAi: (id, p) => runtime.patchAiUnit(id, p),
    applyEvent: reducer.applyEvent,
    applyFrame: reducer.applyFrame,
    createConversation: reducer.createConversation,
    convCache: new Map(),
    syncSessionOptions: async () => {},
    scrollFlowToEnd: () => {},
    loadSessions: async () => [],
    describeError: String,
  })

  await withFakeMux(FakeWs, async () => {
    polling.startDirect(unit.id, 's1')
    assert.equal(wsList.length, 1, 'ensureDirect must open a socket even when ai.direct was stale true')
    wsList[0].onopen()
    wsList[0].emitItem({ type: 'snapshot', cursor: 1, records: [], hasMore: false })
    wsList[0].emitItem({
      type: 'assistant-stream',
      frame: { type: 'chunk', turn: 1, step: 1, chunk: { type: 'text-delta', text: '恢复了' } },
    })
    await new Promise((r) => setTimeout(r, 35))
    assert.equal(runtime.unitOf(unit.id).unit.ai.conv.live.text, '恢复了')
  })
  polling.dispose()
})

await test('Bug 1d: approval/decided or tool/result frames in fallback poll restore busy=true instead of idling out', async () => {
  const reducer = createConversationReducer({ trace: () => {}, build: 'test' })
  let state = {
    windows: [{ id: 'w1', kind: 'folder', path: 'D:\\Repo', title: 'Repo', x: 0, y: 0, w: 900, h: 500 }],
    panelState: null,
  }
  const patch = (next) => {
    state = Object.assign({}, state, next)
  }
  const runtime = createPanelRuntime({ getState: () => state, patch })
  runtime.registerWindow(state.windows[0])
  runtime.showPanel('w1', 'ai', { sessionId: 's1' })
  const unit = runtime.ensureUnitForSession('w1', 's1').unit
  runtime.setUnitSessionView(
    unit.id,
    's1',
    Object.assign(emptyAiState(), {
      sessionId: 's1',
      following: true,
      busy: false,
      pendingInput: ['approval'],
      conv: reducer.createConversation('s1'),
    }),
  )
  const BrokenWs = makeFakeMuxWs([], { throwOnConstruct: true })
  const polling = createPolling({
    getState: () => state,
    rpc: async (action) => {
      if (action === 'sessionDrain') {
        return {
          cursor: 2,
          frames: [
            { type: 'event', event: { type: 'approval/decided', seq: 1, data: { outcome: 'allowed-once' } } },
            {
              type: 'event',
              event: {
                type: 'tool/result',
                seq: 2,
                data: { message: { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'ok' }] } },
              },
            },
          ],
        }
      }
      return {}
    },
    windowById: (id) => (runtime.unitOf(id) ? runtime.unitOf(id).unit : null),
    patchWindow: () => {},
    patchWindowAi: (id, p) => runtime.patchAiUnit(id, p),
    applyEvent: reducer.applyEvent,
    applyFrame: reducer.applyFrame,
    createConversation: reducer.createConversation,
    convCache: new Map(),
    syncSessionOptions: async () => {},
    scrollFlowToEnd: () => {},
    loadSessions: async () => [],
    describeError: String,
  })

  await withFakeMux(BrokenWs, async () => {
    await polling.poll()
    const ai = runtime.unitOf(unit.id).unit.ai
    assert.equal(ai.busy, true, 'draining approval/decided + tool/result without turn/end must flip busy back to true')
    assert.deepEqual(ai.pendingInput, [], 'draining approval/decided must clear stale pendingInput')
  })
  polling.dispose()
})

/* ========================================================================== */
/* BUG 2: Creating a session from the window composer shows blank AI panel    */
/* ========================================================================== */

await test('Bug 2a: creating a session from window composer in a subfolder keeps AI unit & live stream after loadWorkspaces reconcile', async () => {
  const reducer = createConversationReducer({ trace: () => {}, build: 'test' })
  const wsList = []
  const FakeWs = makeFakeMuxWs(wsList)
  let state = {
    windows: [
      {
        id: 'w1',
        kind: 'folder',
        path: 'D:\\Work',
        title: 'Work',
        x: 0,
        y: 0,
        w: 760,
        h: 500,
        input: '你好，帮我看看这个目录',
        composer: { attachments: [], references: [] },
      },
    ],
    sessions: [],
    workspaces: [{ id: 'ws-parent', path: 'D:\\Work', sessionIds: [] }],
    archivedIds: [],
    pinnedIds: [],
    panelState: null,
  }
  let reconciling = false
  const patch = (next) => {
    state = Object.assign({}, state, next)
    if (reconciling) return
    reconciling = true
    try {
      runtime.reconcile()
    } finally {
      reconciling = false
    }
  }
  const runtime = createPanelRuntime({
    getState: () => state,
    patch,
    availablePanels: () => ({ ai: true, files: true, preview: false }),
    isWorkspaceRoot: (target) => state.workspaces.some((ws) => ws && samePath(ws.path, target)),
  })
  runtime.registerWindow(state.windows[0])

  const rawWindow = (id) => state.windows.find((w) => w && w.id === id) || null
  const windowById = (id) => {
    const found = runtime.unitOf(id)
    if (found) return found.unit
    const win = rawWindow(id)
    if (!win) return null
    return Object.assign({}, win, { activeUnit: runtime.activeUnitOf(win.id) })
  }
  const patchWindow = (id, next) => {
    const found = runtime.unitOf(id)
    if (found) {
      runtime.patchAiUnit(id, next)
      return
    }
    patch({ windows: state.windows.map((w) => (w.id === id ? Object.assign({}, w, next) : w)) })
  }
  const patchWindowAi = (id, p) => {
    const found = runtime.unitOf(id)
    if (found) {
      runtime.patchAiUnit(found.unit.id, p)
      return
    }
    const unit = runtime.activeUnitOf(id)
    if (unit) runtime.patchAiUnit(unit.id, p)
  }
  const panelActions = createPanelActions({
    getState: () => state,
    patch,
    patchWindow,
    runtime,
    windowById: rawWindow,
    availablePanels: () => ({ ai: true, files: true, preview: false }),
  })
  const showAiPanel = (id) => {
    const mw = runtime.stateWindow(id)
    if (!mw || !mw.panels.ai || !mw.panels.ai.hidden) return
    panelActions.togglePanel(id, 'ai')
  }

  // Navigate from D:\Work into non-workspace subfolder D:\Work\Sub.
  patchWindow('w1', { path: 'D:\\Work\\Sub', title: 'Sub' })
  assert.equal(runtime.stateWindow('w1').workspaceKey, 'd:\\work', 'plain subfolder inherits parent workspaceKey')

  const polling = createPolling({
    getState: () => state,
    rpc: async () => ({ frames: [], cursor: 0 }),
    windowById,
    patchWindow,
    patchWindowAi,
    applyEvent: reducer.applyEvent,
    applyFrame: reducer.applyFrame,
    createConversation: reducer.createConversation,
    convCache: new Map(),
    syncSessionOptions: async () => {},
    scrollFlowToEnd: () => {},
    loadSessions: async () => [],
    describeError: String,
  })
  const queues = createWorkspaceQueues()
  let createdWorkspace = false
  const composer = createComposer({
    getState: () => state,
    rpc: async (action) => {
      if (action === 'sessionCreate') return { sessionId: 'session-sub-1' }
      if (action === 'sessionFollow') return { ok: true }
      if (action === 'sessionPrompt') return { accepted: true }
      if (action === 'sessionState') return { running: true, queue: [], pendingInput: [] }
      return {}
    },
    windowById,
    patchWindow,
    patchWindowAi,
    createConversation: reducer.createConversation,
    polling,
    loadSessions: async () => {
      patch({
        sessions: [{ sessionId: 'session-sub-1', cwd: 'D:\\Work\\Sub', running: true, updatedAt: Date.now() }],
      })
      return state.sessions
    },
    loadWorkspaces: async () => {
      if (createdWorkspace) {
        patch({
          workspaces: state.workspaces.concat([{ id: 'ws-sub', path: 'D:\\Work\\Sub', sessionIds: ['session-sub-1'] }]),
        })
      }
      return state.workspaces
    },
    aiOptions: { applyPendingAiOptions: async () => {} },
    ensureWorkspaceFor: async () => {
      createdWorkspace = true
      return 'ws-sub'
    },
    setTip: () => {},
    describeError: String,
    debugLog: () => {},
    newRequestId: () => 'req-sub-1',
    drafts: createDrafts({ storage: null }),
    runtime,
    panelActions,
    queues,
    workspaceKeyOf: (winId) => (runtime.stateWindow(winId) ? runtime.stateWindow(winId).workspaceKey : ''),
    targetSession: (winId) => {
      const active = runtime.activeSessionOf(winId)
      if (active) return active
      const unit = runtime.activeUnitOf(winId)
      return unit ? String(unit.sessionId || '') : ''
    },
    ensurePanel: showAiPanel,
  })
  queues.setRunner((key, entry) => composer.runQueuedSend(key, entry))

  await withFakeMux(FakeWs, async () => {
    await composer.submitWindowInput('w1')
    // Wait for fire-and-forget loadWorkspaces/loadSessions microtasks + reconcile!
    await new Promise((r) => setTimeout(r, 25))

    const mw = runtime.stateWindow('w1')
    const unit = runtime.unitsOfWindow('w1')[0]
    assert.equal(mw.workspaceKey, 'd:\\work\\sub', 'window workspaceKey promotes to newly created subfolder workspace')
    assert.equal(runtime.activeSessionOf('w1'), 'session-sub-1', 'active session must NOT be wiped by reconcile')
    assert.equal(unit.sessionId, 'session-sub-1', 'AI unit sessionId must NOT be wiped blank by reconcile')
    assert.equal(unit.ai.following, true, 'AI unit must remain following after workspace creation')
    assert.ok(unit.ai.conv && unit.ai.conv.sessionId === 'session-sub-1', 'AI unit conv must stay bound to new session')

    // Live frames arrive on the already-opened direct stream without clicking any tab!
    assert.equal(wsList.length, 1, 'direct follow stream should be open')
    wsList[0].onopen()
    wsList[0].emitItem({ type: 'snapshot', cursor: 1, records: [], hasMore: false })
    wsList[0].emitItem({
      type: 'event',
      event: {
        type: 'user/message',
        seq: 1,
        data: { source: { kind: 'user', rpcId: 'req-sub-1' }, content: [{ type: 'text', text: '你好' }] },
      },
    })
    wsList[0].emitItem({
      type: 'assistant-stream',
      frame: { type: 'chunk', turn: 1, step: 1, chunk: { type: 'text-delta', text: '收到！' } },
    })
    await new Promise((r) => setTimeout(r, 35))
    const finalUnit = runtime.unitsOfWindow('w1')[0]
    assert.equal(
      finalUnit.ai.conv.rows.length,
      1,
      'user message should render immediately without clicking session tab',
    )
    assert.equal(
      finalUnit.ai.conv.live && finalUnit.ai.conv.live.text,
      '收到！',
      'assistant stream should render immediately',
    )
  })
  polling.dispose()
})

await test('Bug 2b: navigating into a pre-existing child workspace still resets parent-owned AI unit', () => {
  let state = {
    windows: [{ id: 'w1', kind: 'folder', path: 'D:\\Work', title: 'Work', x: 0, y: 0, w: 760, h: 500 }],
    workspaces: [
      { id: 'ws-parent', path: 'D:\\Work' },
      { id: 'ws-child', path: 'D:\\Work\\ChildApp' },
    ],
    panelState: null,
  }
  const patch = (next) => {
    state = Object.assign({}, state, next)
  }
  const runtime = createPanelRuntime({
    getState: () => state,
    patch,
    isWorkspaceRoot: (target) => state.workspaces.some((ws) => ws && samePath(ws.path, target)),
  })
  runtime.registerWindow(state.windows[0])
  runtime.showPanel('w1', 'ai', { sessionId: 's-parent' })
  const unit = runtime.ensureUnitForSession('w1', 's-parent').unit
  runtime.setUnitSessionView(
    unit.id,
    's-parent',
    Object.assign(emptyAiState(), { sessionId: 's-parent', folderPath: 'D:\\Work', following: true }),
  )
  runtime.setWindowActiveSession('w1', 's-parent')

  // Navigate to pre-existing child workspace: parent unit belongs to D:\Work, NOT D:\Work\ChildApp -> must reset!
  state = Object.assign({}, state, {
    windows: [Object.assign({}, state.windows[0], { path: 'D:\\Work\\ChildApp', title: 'ChildApp' })],
  })
  runtime.reconcile()
  assert.equal(runtime.stateWindow('w1').workspaceKey, 'd:\\work\\childapp')
  assert.equal(runtime.activeSessionOf('w1'), '')
  assert.equal(runtime.unitsOfWindow('w1')[0].sessionId, '')
})

await test('Bug 2c: attachFolderSession finishing after composer creates a new session does not overwrite it', async () => {
  const reducer = createConversationReducer({ trace: () => {}, build: 'test' })
  let state = {
    windows: [{ id: 'w1', kind: 'folder', path: 'D:\\Repo', title: 'Repo', x: 0, y: 0, w: 760, h: 500 }],
    sessions: [{ sessionId: 's-old', cwd: 'D:\\Repo', updatedAt: 100 }],
    workspaces: [{ id: 'ws1', path: 'D:\\Repo', sessionIds: ['s-old'] }],
    archivedIds: [],
    pinnedIds: [],
    panelState: null,
  }
  const patch = (next) => {
    state = Object.assign({}, state, next)
  }
  const runtime = createPanelRuntime({ getState: () => state, patch })
  runtime.registerWindow(state.windows[0])
  runtime.showPanel('w1', 'ai')
  const unit = runtime.ensureUnitForSession('w1', '').unit
  let resolveWs = null
  const loadWorkspaces = () =>
    new Promise((resolve) => {
      resolveWs = () => resolve(state.workspaces)
    })
  const windowById = (id) => {
    const found = runtime.unitOf(id)
    if (found) return found.unit
    const win = state.windows.find((w) => w.id === id) || null
    return win ? Object.assign({}, win, { activeUnit: runtime.activeUnitOf(win.id) }) : null
  }
  const sessionMeta = createSessionMeta({
    getState: () => state,
    samePath,
    isSubagentSession: () => false,
  })
  const sessionActions = createSessionActions({
    getState: () => state,
    rpc: async () => ({ ok: true }),
    windowById,
    patchWindow: () => {},
    patchWindowAi: (id, p) => {
      const found = runtime.unitOf(id)
      if (found) runtime.patchAiUnit(found.unit.id, p)
    },
    createConversation: reducer.createConversation,
    applyEvent: reducer.applyEvent,
    convCache: new Map(),
    polling: { startDirect: () => {}, start: () => {}, seed: async () => {}, drain: async () => {} },
    viewState: { focusInput: () => {} },
    sessionMeta,
    samePath,
    loadSessions: async () => state.sessions,
    loadWorkspaces,
    isDeletedWorkspacePath: () => false,
    debugLog: () => {},
    describeError: String,
    setTip: () => {},
    flowNodes: new Map(),
    runtime,
  })

  // Start attachFolderSession while unit is still empty.
  const attachPromise = sessionActions.attachFolderSession('w1')
  // Meanwhile composer creates and binds s-brand-new on the same unit.
  runtime.setUnitSessionView(
    unit.id,
    's-brand-new',
    Object.assign(emptyAiState(), {
      sessionId: 's-brand-new',
      folderPath: 'D:\\Repo',
      following: true,
      conv: reducer.createConversation('s-brand-new'),
    }),
  )
  runtime.setWindowActiveSession('w1', 's-brand-new')

  resolveWs()
  await attachPromise
  assert.equal(
    runtime.unitsOfWindow('w1')[0].sessionId,
    's-brand-new',
    'late attachFolderSession must not clobber newly created session',
  )
})

/* ========================================================================== */
/* BUG 3: File panel & preview panel navigation exclude deleted paths         */
/* ========================================================================== */

await test('Bug 3a: isMissingPathError detects ENOENT/ENOTDIR for list throws and preview payloads without false positives', () => {
  assert.equal(isMissingPathError(new Error("ENOENT: no such file or directory, scandir 'D:\\Gone'")), true)
  assert.equal(isMissingPathError(Object.assign(new Error('not dir'), { code: 'ENOTDIR' })), true)
  assert.equal(isMissingPathError({ kind: 'unsupported', code: 'ENOENT', reason: '文件或目录不存在' }), true)
  assert.equal(isMissingPathError({ kind: 'unsupported', reason: '文件或目录不存在' }), true)
  assert.equal(isMissingPathError(new Error('EACCES: permission denied')), false)
  assert.equal(isMissingPathError({ kind: 'unsupported', reason: '不支持预览' }), false)
  assert.equal(isMissingPathError({ kind: 'text', name: 'a.md', text: 'ENOENT inside text body' }), false)
})

await test('Bug 3b: pruneHistory removes deleted folders & descendants, collapses adjacent duplicates, and preserves cursor', () => {
  // Removing a folder excludes the folder itself and nested subfolders, but not sibling prefixes.
  const nested = pruneHistory(['D:\\A', 'D:\\A\\Gone', 'D:\\A\\Gone\\Sub', 'D:\\A\\Gone2', 'D:\\A\\Keep'], 4, [
    'd:/a/gone',
  ])
  assert.equal(nested.changed, true)
  assert.deepEqual(nested.history, ['D:\\A', 'D:\\A\\Gone2', 'D:\\A\\Keep'])
  assert.equal(nested.index, 2)

  // Deleting an intermediate folder between two visits to D:\A collapses adjacent duplicates.
  const collapsed = pruneHistory(['D:\\A', 'D:\\A\\Gone', 'D:\\A'], 2, ['D:\\A\\Gone'])
  assert.equal(collapsed.changed, true)
  assert.deepEqual(collapsed.history, ['D:\\A'])
  assert.equal(collapsed.index, 0)

  // Removing the current entry falls back to the nearest surviving entry.
  const removedCur = pruneHistory(['D:\\A', 'D:\\A\\Gone', 'D:\\B'], 1, ['D:\\A\\Gone'])
  assert.deepEqual(removedCur.history, ['D:\\A', 'D:\\B'])
  assert.equal(removedCur.index, 0)

  // Deleting a folder also excludes preview history files inside that folder.
  const previewPruned = pruneHistory(
    ['D:\\A\\keep.md', 'D:\\A\\Gone\\doc.md', 'D:\\A\\Gone\\sub\\pic.png', 'D:\\B\\other.md'],
    3,
    ['D:\\A\\Gone'],
  )
  assert.deepEqual(previewPruned.history, ['D:\\A\\keep.md', 'D:\\B\\other.md'])
  assert.equal(previewPruned.index, 1)
})

await test('Bug 3c: remapHistory rewrites renamed/moved folders and descendants in history', () => {
  const mapped = remapHistory(['D:\\A', 'D:\\A\\Old', 'D:\\A\\Old\\Sub\\doc.md', 'D:\\A\\Old2'], 2, [
    { from: 'D:\\A\\Old', to: 'D:\\A\\New' },
  ])
  assert.equal(mapped.changed, true)
  assert.deepEqual(mapped.history, ['D:\\A', 'D:\\A\\New', 'D:\\A\\New\\Sub\\doc.md', 'D:\\A\\Old2'])
  assert.equal(mapped.index, 2)
})

await test('Bug 3d: file panel stepHistoryWithSkip excludes deleted folders and jumps to next existing folder without ENOENT', async () => {
  const probed = []
  const existing = new Set(['d:\\root', 'd:\\root\\current'])
  const step1 = await stepHistoryWithSkip({
    history: ['D:\\Root', 'D:\\Root\\Gone', 'D:\\Root\\Gone\\Child', 'D:\\Root\\Current'],
    index: 3,
    delta: -1,
    probe: async (candidate) => {
      probed.push(candidate)
      if (!existing.has(candidate.toLowerCase())) {
        return { ok: false, missing: true }
      }
      return { ok: true, value: { path: candidate, entries: [] } }
    },
  })
  assert.equal(step1.status, 'loaded')
  assert.equal(step1.target, 'D:\\Root')
  assert.deepEqual(step1.history, ['D:\\Root', 'D:\\Root\\Current'])
  assert.equal(step1.index, 0)
  assert.equal(step1.pruned, true)

  // When NO valid entry exists in the requested direction, returns 'none' with pruned history (no ENOENT error).
  const stepNone = await stepHistoryWithSkip({
    history: ['D:\\Root\\GoneOnly', 'D:\\Root\\Current'],
    index: 1,
    delta: -1,
    probe: async () => ({ ok: false, missing: true }),
  })
  assert.equal(stepNone.status, 'none')
  assert.deepEqual(stepNone.history, ['D:\\Root\\Current'])
  assert.equal(stepNone.index, 0)
  assert.equal(stepNone.pruned, true)

  // Non-missing errors (e.g. EACCES) are surfaced, not pruned.
  const stepErr = await stepHistoryWithSkip({
    history: ['D:\\Secret', 'D:\\Root\\Current'],
    index: 1,
    delta: -1,
    probe: async () => ({ ok: false, missing: false, error: new Error('EACCES') }),
  })
  assert.equal(stepErr.status, 'error')
  assert.deepEqual(stepErr.history, ['D:\\Secret', 'D:\\Root\\Current'])
})

await test('Bug 3e: preview panel stepHistoryWithSkip skips deleted files/folders and keeps unsupported-but-existing files', async () => {
  const existingFiles = {
    'd:\\root\\a.md': { kind: 'text', name: 'a.md', text: 'hello' },
    'd:\\root\\app.exe': { kind: 'unsupported', reason: '不支持预览' },
    'd:\\root\\c.md': { kind: 'text', name: 'c.md', text: 'current' },
  }
  const previewProbe = async (candidate) => {
    const val = existingFiles[candidate.toLowerCase()] || {
      kind: 'unsupported',
      code: 'ENOENT',
      reason: '文件或目录不存在',
    }
    if (isMissingPathError(val)) return { ok: false, missing: true }
    return { ok: true, value: val }
  }

  // Stepping back over a deleted file lands on a.md and excludes the deleted entry.
  const backRes = await stepHistoryWithSkip({
    history: ['D:\\Root\\a.md', 'D:\\Root\\deleted-dir\\b.md', 'D:\\Root\\c.md'],
    index: 2,
    delta: -1,
    probe: previewProbe,
  })
  assert.equal(backRes.status, 'loaded')
  assert.equal(backRes.target, 'D:\\Root\\a.md')
  assert.deepEqual(backRes.history, ['D:\\Root\\a.md', 'D:\\Root\\c.md'])
  assert.equal(backRes.index, 0)

  // Stepping back onto an existing but unsupported file (not ENOENT) does NOT exclude it.
  const unsupportedRes = await stepHistoryWithSkip({
    history: ['D:\\Root\\app.exe', 'D:\\Root\\c.md'],
    index: 1,
    delta: -1,
    probe: previewProbe,
  })
  assert.equal(unsupportedRes.status, 'loaded')
  assert.equal(unsupportedRes.target, 'D:\\Root\\app.exe')
  assert.deepEqual(unsupportedRes.history, ['D:\\Root\\app.exe', 'D:\\Root\\c.md'])
  assert.equal(unsupportedRes.index, 0)
})

await test('Bug 3f: trash, rename, and move mutations report removed/moved paths for proactive history pruning', async () => {
  const removedBatches = []
  const movedBatches = []
  let state = {
    windows: [{ id: 'w1', kind: 'folder', path: 'D:\\Root', selection: ['D:\\Root\\DelDir'] }],
    focusId: 'w1',
    selection: ['D:\\Root\\DelDir'],
    renaming: { path: 'D:\\Root\\OldDir', value: 'NewDir' },
    clipboard: null,
  }
  const patch = (next) => {
    state = Object.assign({}, state, next)
  }
  const mutations = createMutations({
    getState: () => state,
    patch,
    rpc: async (action, body) => {
      if (action === 'trash') return { done: [{ originalPath: body.paths[0] }], failed: [] }
      if (action === 'rename') return { destination: 'D:\\Root\\NewDir' }
      return {}
    },
    t: (k) => k,
    setTip: () => {},
    describeError: String,
    baseName: (p) =>
      String(p || '')
        .split(/[\\/]/)
        .pop() || '',
    dirName: (p) => String(p || '').replace(/[\\/][^\\/]+$/, ''),
    samePath,
    refreshPath: () => {},
    reportFailures: () => {},
    loadTrash: () => {},
    onPathsRemoved: (paths) => removedBatches.push(paths),
    onPathsMoved: (moves) => movedBatches.push(moves),
  })
  await mutations.trashSelection('w1')
  assert.deepEqual(removedBatches, [['D:\\Root\\DelDir']])

  await mutations.commitRename()
  assert.deepEqual(movedBatches, [[{ from: 'D:\\Root\\OldDir', to: 'D:\\Root\\NewDir' }]])

  const clipboardMoves = []
  const clipboard = createClipboard({
    getState: () => state,
    patch,
    rpc: async (action) => {
      if (action === 'paste') {
        return {
          done: [{ source: 'D:\\Root\\Sub', destination: 'D:\\Other\\Sub', moved: true }],
          failed: [],
        }
      }
      return {}
    },
    t: (k) => k,
    setTip: () => {},
    describeError: String,
    baseName: (p) =>
      String(p || '')
        .split(/[\\/]/)
        .pop() || '',
    dirName: (p) => String(p || '').replace(/[\\/][^\\/]+$/, ''),
    samePath,
    refreshPath: () => {},
    reportFailures: () => {},
    entriesIn: () => [],
    pasteTarget: () => 'D:\\Other',
    onPathsMoved: (moves) => clipboardMoves.push(moves),
  })
  await clipboard.runPaste('D:\\Other', ['D:\\Root\\Sub'], 'move', 'rename')
  assert.deepEqual(clipboardMoves, [[{ from: 'D:\\Root\\Sub', to: 'D:\\Other\\Sub' }]])
})

/* ========================================================================== */
/* BUG 4: Finished latest session tab shows spinner & ● dot after switching   */
/* ========================================================================== */

function h(type, props, ...children) {
  const flat = children.length === 1 ? children[0] : children
  return { type, props: Object.assign({}, props || {}, { children: flat }) }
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

function textOf(node) {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (node && typeof node === 'object' && node.props && node.props.children !== undefined) {
    return textOf(node.props.children)
  }
  return ''
}

await test('Bug 4a: SessionTabs omits legacy ● dot on tabs and respects idle live units when switching highlight', () => {
  const state = {
    windows: [{ id: 'w1', kind: 'folder', path: 'D:\\Repo' }],
    sessions: [
      { sessionId: 's-latest', title: '最新会话', cwd: 'D:\\Repo', updatedAt: 2000, running: true },
      { sessionId: 's-other', title: '历史会话', cwd: 'D:\\Repo', updatedAt: 1000, running: false },
      { sessionId: 's-bg-run', title: '后台运行中', cwd: 'D:\\Repo', updatedAt: 500, running: true },
    ],
    archivedIds: [],
    pinnedIds: [],
  }
  const units = [
    { id: 'w1:ai-1', sessionId: 's-latest', ai: { busy: false, following: true } },
    { id: 'w1:ai-2', sessionId: 's-other', ai: { busy: false, following: true } },
  ]
  const meta = createSessionMeta({
    getState: () => state,
    samePath,
    isSubagentSession: () => false,
  })
  const { SessionTabs, sessionTabLabel, sessionTabBarText } = createSessionTabs({
    h,
    getState: () => state,
    patch: () => {},
    samePath,
    sessionMeta: meta,
    convCache: { prefetch: () => Promise.resolve() },
    switchWindowSession: () => Promise.resolve(),
    sessionMenuItems: () => [],
    isDeletedWorkspacePath: () => false,
    isSubagentSession: () => false,
    runtime: {
      activeSessionOf: () => 's-other',
      unitForSession: (wId, sid) => units.find((u) => u.sessionId === sid) || null,
      unitsOfWindow: () => units,
      allAiUnits: () => units,
      stateWindow: () => ({ panels: { ai: { hidden: false, units } } }),
    },
  })

  // Labels must never prepend the legacy '● ' dot (which read as an unread dot beside spinner).
  assert.equal(sessionTabLabel(state.sessions[0]), '最新会话')
  assert.equal(sessionTabBarText(state.sessions[0]), '最新会话')
  assert.equal(sessionTabLabel(state.sessions[2]), '后台运行中')

  const tree = SessionTabs({ win: state.windows[0] })
  const latestTab = findElements(tree, (el) => el.props && el.props['data-fm-tab-session'] === 's-latest')[0]
  assert.ok(latestTab, 's-latest tab must render')
  assert.equal(
    findElements(latestTab, (el) => el.props && el.props.className === 'fm-tab-spin').length,
    0,
    'idle displayed unit must NOT show spinner after switching highlight to another tab',
  )
  const latestLabel = findElements(latestTab, (el) => el.props && el.props.className === 'fm-tab-label')[0]
  assert.equal(textOf(latestLabel), '最新会话', 'finished read tab must NOT show ● dot')

  // Truly running background session (no idle live unit) shows spinner ONLY, no ● dot.
  // Verify dropup item for s-bg-run when in concurrent mode (or single-unit non-concurrent mode).
  const singleState = Object.assign({}, state, {
    sessions: [
      { sessionId: 's-other', title: '历史会话', cwd: 'D:\\Repo', updatedAt: 1000, running: false },
      { sessionId: 's-bg-run', title: '后台运行中', cwd: 'D:\\Repo', updatedAt: 500, running: true },
    ],
  })
  const singleUnits = [{ id: 'w1:ai-1', sessionId: 's-other', ai: { busy: false, following: true } }]
  const singleMeta = createSessionMeta({
    getState: () => singleState,
    samePath,
    isSubagentSession: () => false,
  })
  const singleTabs = createSessionTabs({
    h,
    getState: () => singleState,
    patch: () => {},
    samePath,
    sessionMeta: singleMeta,
    convCache: { prefetch: () => Promise.resolve() },
    switchWindowSession: () => Promise.resolve(),
    sessionMenuItems: () => [],
    isDeletedWorkspacePath: () => false,
    isSubagentSession: () => false,
    runtime: {
      activeSessionOf: () => 's-other',
      unitForSession: (wId, sid) => singleUnits.find((u) => u.sessionId === sid) || null,
      unitsOfWindow: () => singleUnits,
      allAiUnits: () => singleUnits,
      stateWindow: () => ({ panels: { ai: { hidden: false, units: singleUnits } } }),
    },
  })
  const singleTree = singleTabs.SessionTabs({ win: singleState.windows[0] })
  const bgTab = findElements(singleTree, (el) => el.props && el.props['data-fm-tab-session'] === 's-bg-run')[0]
  assert.equal(
    findElements(bgTab, (el) => el.props && el.props.className === 'fm-tab-spin').length,
    1,
    'genuinely running background tab still shows spinner',
  )
  const bgLabel = findElements(bgTab, (el) => el.props && el.props.className === 'fm-tab-label')[0]
  assert.equal(textOf(bgLabel), '后台运行中', 'running tab shows spinner only, without duplicate ● dot')
})

await test('Bug 4b: switching away from a finished latest session notifies onSessionSettled, and fallback turn/end refreshes sessions', async () => {
  const reducer = createConversationReducer({ trace: () => {}, build: 'test' })
  let state = {
    windows: [{ id: 'w1', kind: 'folder', path: 'D:\\Repo', title: 'Repo', x: 0, y: 0, w: 900, h: 500 }],
    sessions: [
      { sessionId: 's-latest', title: '最新会话', cwd: 'D:\\Repo', updatedAt: 2000, running: true },
      { sessionId: 's-old', title: '旧会话', cwd: 'D:\\Repo', updatedAt: 1000, running: false },
    ],
    workspaces: [{ id: 'ws1', path: 'D:\\Repo', sessionIds: ['s-latest', 's-old'] }],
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
    availablePanels: () => ({ ai: true, files: true, preview: false }),
    isWorkspaceRoot: (p) => samePath(p, 'D:\\Repo'),
  })
  runtime.registerWindow(state.windows[0])
  runtime.showPanel('w1', 'ai', { sessionId: 's-latest' })
  const unit = runtime.ensureUnitForSession('w1', 's-latest').unit
  runtime.setUnitSessionView(
    unit.id,
    's-latest',
    Object.assign(emptyAiState(), {
      sessionId: 's-latest',
      folderPath: 'D:\\Repo',
      following: true,
      busy: true,
      conv: reducer.createConversation('s-latest'),
    }),
  )
  runtime.setWindowActiveSession('w1', 's-latest')

  let loadSessionsCalls = 0
  const turnEnded = []
  const settledFromSwitch = []
  const windowById = (id) => {
    const found = runtime.unitOf(id)
    if (found) return found.unit
    const win = state.windows.find((w) => w.id === id)
    return win ? Object.assign({}, win, { activeUnit: runtime.activeUnitOf(win.id) }) : null
  }
  const patchWindowAi = (id, p) => {
    const found = runtime.unitOf(id)
    if (found) runtime.patchAiUnit(found.unit.id, p)
  }

  const BrokenWs = makeFakeMuxWs([], { throwOnConstruct: true })
  const polling = createPolling({
    getState: () => state,
    rpc: async (action) => {
      if (action === 'sessionDrain') {
        return {
          cursor: 2,
          frames: [{ type: 'event', event: { type: 'turn/end', seq: 2, data: { turn: 1 } } }],
        }
      }
      return {}
    },
    windowById,
    patchWindow: () => {},
    patchWindowAi,
    applyEvent: reducer.applyEvent,
    applyFrame: reducer.applyFrame,
    createConversation: reducer.createConversation,
    convCache: new Map(),
    syncSessionOptions: async () => {},
    scrollFlowToEnd: () => {},
    loadSessions: async () => {
      loadSessionsCalls += 1
      return state.sessions
    },
    describeError: String,
    onTurnEnd: (sid) => turnEnded.push(sid),
  })

  await withFakeMux(BrokenWs, async () => {
    await polling.poll()
  })
  assert.deepEqual(turnEnded, ['s-latest'], 'fallback poll turn/end invokes onTurnEnd')
  assert.ok(loadSessionsCalls >= 1, 'fallback poll turn/end must refresh session list')
  assert.equal(runtime.unitOf(unit.id).unit.ai.busy, false)

  // Now switch highlight away from the idle finished latest session to s-old.
  const actions = createSessionActions({
    getState: () => state,
    rpc: async () => ({ running: false }),
    windowById,
    patchWindow: () => {},
    patchWindowAi,
    createConversation: reducer.createConversation,
    applyEvent: reducer.applyEvent,
    convCache: new Map(),
    polling,
    viewState: { focusInput: () => {} },
    sessionMeta: createSessionMeta({ getState: () => state, samePath, isSubagentSession: () => false }),
    samePath,
    loadSessions: async () => state.sessions,
    loadWorkspaces: async () => state.workspaces,
    isDeletedWorkspacePath: () => false,
    debugLog: () => {},
    describeError: String,
    setTip: () => {},
    flowNodes: new Map(),
    runtime,
    onSessionSettled: (sid) => settledFromSwitch.push(sid),
  })

  await actions.switchWindowSession('w1', 's-old')
  assert.deepEqual(
    settledFromSwitch,
    ['s-latest'],
    'switching away from an idle followed session must notify onSessionSettled',
  )

  // Conversely, switching away from a genuinely busy session must NOT mark it settled.
  const activeUnit = runtime.unitsOfWindow('w1')[0]
  runtime.patchAiUnit(activeUnit.id, { busy: true, following: true })
  settledFromSwitch.length = 0
  await actions.switchWindowSession('w1', 's-latest')
  assert.deepEqual(settledFromSwitch, [], 'switching away from a busy session must NOT mark it settled')

  // Switching away from a session paused on nativePending approval must NOT mark it settled either.
  runtime.patchAiUnit(activeUnit.id, { busy: false, following: true, nativePending: { kind: 'approval', key: 'a1' } })
  await actions.switchWindowSession('w1', 's-old')
  assert.deepEqual(settledFromSwitch, [], 'switching away from a pending-approval session must NOT mark it settled')

  polling.dispose()
})

await test('Bug 4c: direct turn/end + lagging Host sessionList + tab switch leaves zero spinner and zero dot on finished latest tab', async () => {
  const reducer = createConversationReducer({ trace: () => {}, build: 'test' })
  const wsList = []
  const FakeWs = makeFakeMuxWs(wsList)
  let now = 10000
  const settledSessions = new Map()
  let hostListItems = [
    { sessionId: 's-latest', title: '新建对话', cwd: 'D:\\Repo', updatedAt: 2000, running: true },
    { sessionId: 's-old', title: '老对话', cwd: 'D:\\Repo', updatedAt: 1000, running: false },
  ]
  let state = {
    windows: [{ id: 'w1', kind: 'folder', path: 'D:\\Repo', title: 'Repo', x: 0, y: 0, w: 900, h: 500 }],
    sessions: hostListItems.map((item) => Object.assign({}, item)),
    workspaces: [{ id: 'ws1', path: 'D:\\Repo', sessionIds: ['s-latest', 's-old'] }],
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
    availablePanels: () => ({ ai: true, files: true, preview: false }),
    isWorkspaceRoot: (p) => samePath(p, 'D:\\Repo'),
  })
  runtime.registerWindow(state.windows[0])
  runtime.showPanel('w1', 'ai', { sessionId: 's-latest' })
  const unit = runtime.ensureUnitForSession('w1', 's-latest').unit
  runtime.setUnitSessionView(
    unit.id,
    's-latest',
    Object.assign(emptyAiState(), {
      sessionId: 's-latest',
      folderPath: 'D:\\Repo',
      following: true,
      busy: true,
      conv: reducer.createConversation('s-latest'),
    }),
  )
  runtime.setWindowActiveSession('w1', 's-latest')

  const markSessionSettled = (sid) => {
    settledSessions.set(sid, now)
    const next = markSessionRunningInList(state.sessions, sid, false)
    if (next !== state.sessions) patch({ sessions: next })
  }
  const loadSessions = async () => {
    const items = reconcileLoadedSessions(
      hostListItems.map((item) => Object.assign({}, item)),
      settledSessions,
      now,
    )
    patch({ sessions: items })
    return items
  }
  const windowById = (id) => {
    const found = runtime.unitOf(id)
    if (found) return found.unit
    const win = state.windows.find((w) => w.id === id)
    return win ? Object.assign({}, win, { activeUnit: runtime.activeUnitOf(win.id) }) : null
  }
  const patchWindowAi = (id, p) => {
    const found = runtime.unitOf(id)
    if (found) runtime.patchAiUnit(found.unit.id, p)
  }

  const polling = createPolling({
    getState: () => state,
    rpc: async () => ({ running: false }),
    windowById,
    patchWindow: () => {},
    patchWindowAi,
    applyEvent: reducer.applyEvent,
    applyFrame: reducer.applyFrame,
    createConversation: reducer.createConversation,
    convCache: new Map(),
    syncSessionOptions: async () => {},
    scrollFlowToEnd: () => {},
    loadSessions,
    describeError: String,
    onTurnEnd: (sid) => markSessionSettled(sid),
  })
  const actions = createSessionActions({
    getState: () => state,
    rpc: async () => ({ running: false }),
    windowById,
    patchWindow: () => {},
    patchWindowAi,
    createConversation: reducer.createConversation,
    applyEvent: reducer.applyEvent,
    convCache: new Map(),
    polling,
    viewState: { focusInput: () => {} },
    sessionMeta: createSessionMeta({ getState: () => state, samePath, isSubagentSession: () => false }),
    samePath,
    loadSessions,
    loadWorkspaces: async () => state.workspaces,
    isDeletedWorkspacePath: () => false,
    debugLog: () => {},
    describeError: String,
    setTip: () => {},
    flowNodes: new Map(),
    runtime,
    onSessionSettled: (sid) => markSessionSettled(sid),
  })
  const { SessionTabs } = createSessionTabs({
    h,
    getState: () => state,
    patch,
    samePath,
    sessionMeta: createSessionMeta({ getState: () => state, samePath, isSubagentSession: () => false }),
    convCache: { prefetch: () => Promise.resolve() },
    switchWindowSession: (wId, sid) => actions.switchWindowSession(wId, sid),
    sessionMenuItems: () => [],
    isDeletedWorkspacePath: () => false,
    isSubagentSession: () => false,
    runtime,
  })

  await withFakeMux(FakeWs, async () => {
    polling.startDirect(unit.id, 's-latest')
    wsList[0].onopen()
    wsList[0].emitItem({ type: 'snapshot', cursor: 1, records: [], hasMore: false })
    wsList[0].emitItem({ type: 'event', event: { type: 'turn/end', seq: 2, data: { turn: 1 } } })
    await new Promise((r) => setTimeout(r, 35))

    // Even though Host `sessionList` still lagged with running:true during turn teardown,
    // `state.sessions` must stay running:false for s-latest.
    assert.equal(state.sessions.find((s) => s.sessionId === 's-latest').running, false)

    // Switch highlight to s-old (replacing the sole unit in w1 so s-latest has no live unit).
    await actions.switchWindowSession('w1', 's-old')
    const tree = SessionTabs({ win: state.windows[0] })
    const latestTab = findElements(tree, (el) => el.props && el.props['data-fm-tab-session'] === 's-latest')[0]
    assert.ok(latestTab)
    assert.equal(
      findElements(latestTab, (el) => el.props && el.props.className === 'fm-tab-spin').length,
      0,
      'finished latest session tab must NOT show spinner after switching highlight to another tab',
    )
    const latestLabel = findElements(latestTab, (el) => el.props && el.props.className === 'fm-tab-label')[0]
    assert.equal(textOf(latestLabel), '新建对话', 'finished latest session tab must NOT show ● dot')

    // Once Host catches up with running:false, settled grace entry is cleaned up.
    hostListItems = hostListItems.map((s) =>
      s.sessionId === 's-latest' ? Object.assign({}, s, { running: false }) : s,
    )
    await loadSessions()
    assert.equal(settledSessions.has('s-latest'), false)

    // After grace window expires without Host settling, a genuine new Host running:true is honored again.
    markSessionSettled('s-latest')
    now += SETTLED_SESSION_GRACE_MS + 100
    hostListItems = hostListItems.map((s) => (s.sessionId === 's-latest' ? Object.assign({}, s, { running: true }) : s))
    await loadSessions()
    assert.equal(state.sessions.find((s) => s.sessionId === 's-latest').running, true)
  })
  polling.dispose()
})

/* ========================================================================== */
/* BUG 5: Unregistered drive root / parent folder sticking on subfolder nav   */
/*        + drive-root workspace/session creation defense                     */
/* ========================================================================== */

await test('Bug 5a: navigating from drive root F:\\ into unregistered F:\\论文 updates workspacePath, AI title & session target', async () => {
  const reducer = createConversationReducer({ trace: () => {}, build: 'test' })
  let state = {
    windows: [
      {
        id: 'w1',
        kind: 'folder',
        path: 'F:\\',
        title: 'F:\\',
        x: 0,
        y: 0,
        w: 800,
        h: 540,
        input: '请帮我总结',
        composer: { attachments: [], references: [] },
      },
    ],
    sessions: [],
    workspaces: [],
    archivedIds: [],
    pinnedIds: [],
    panelState: null,
  }
  let reconciling = false
  const patch = (next) => {
    state = Object.assign({}, state, next)
    if (reconciling) return
    reconciling = true
    try {
      runtime.reconcile()
    } finally {
      reconciling = false
    }
  }
  const resolveMountedWorkspacePath = (target) => {
    let best = ''
    for (const ws of state.workspaces) {
      if (!ws || !ws.path || isRootPath(ws.path)) continue
      if (samePath(ws.path, target) || isPathUnder(ws.path, target)) {
        if (!best || ws.path.length > best.length) best = ws.path
      }
    }
    return best
  }
  const runtime = createPanelRuntime({
    getState: () => state,
    patch,
    availablePanels: () => ({ ai: true, files: true, preview: false }),
    isWorkspaceRoot: (target) => !isRootPath(target) && state.workspaces.some((ws) => ws && samePath(ws.path, target)),
    resolveWorkspaceRoot: (target) => resolveMountedWorkspacePath(target) || String(target || ''),
  })
  runtime.registerWindow(state.windows[0])

  const rawWindow = (id) => state.windows.find((w) => w && w.id === id) || null
  const windowById = (id) => {
    const found = runtime.unitOf(id)
    if (found) return found.unit
    const win = rawWindow(id)
    if (!win) return null
    return Object.assign({}, win, { activeUnit: runtime.activeUnitOf(win.id) })
  }
  const patchWindow = (id, next) => {
    const found = runtime.unitOf(id)
    if (found) {
      runtime.patchAiUnit(id, next)
      return
    }
    patch({ windows: state.windows.map((w) => (w.id === id ? Object.assign({}, w, next) : w)) })
  }
  const patchWindowAi = (id, p) => {
    const found = runtime.unitOf(id)
    if (found) {
      runtime.patchAiUnit(found.unit.id, p)
      return
    }
    const unit = runtime.activeUnitOf(id)
    if (unit) runtime.patchAiUnit(unit.id, p)
  }

  // Navigate from drive root F:\ into unregistered subfolder F:\论文
  patchWindow('w1', { path: 'F:\\论文', title: '论文' })
  const mw = runtime.stateWindow('w1')
  assert.equal(mw.workspacePath, 'F:\\论文', 'workspacePath must advance from unregistered F:\\ to F:\\论文')
  assert.equal(mw.workspaceKey, 'f:\\论文', 'workspaceKey must advance to f:\\论文')
  runtime.reconcile()
  assert.equal(runtime.reconcile(), false, 'reconcile must converge cleanly after entering subfolder')

  // Cold-start AI panel in F:\论文
  runtime.showPanel('w1', 'ai')
  const unit = runtime.unitsOfWindow('w1')[0]
  assert.equal(unit.path, 'F:\\论文', 'AI unit path must be F:\\论文')
  assert.equal(unit.ai.folderPath, 'F:\\论文', 'AI unit folderPath must be F:\\论文')
  assert.equal(baseName(unit.path), '论文', 'AI panel header title must render 论文 instead of F:\\')

  // Submitting a message must register F:\论文 (never F:\) as the workspace
  const ensuredPaths = []
  const sessionCreatePayloads = []
  const queues = createWorkspaceQueues()
  const composer = createComposer({
    getState: () => state,
    rpc: async (action, body) => {
      if (action === 'sessionCreate') {
        sessionCreatePayloads.push(body)
        return { sessionId: 'sess-paper-1' }
      }
      if (action === 'sessionFollow') return { ok: true }
      if (action === 'sessionPrompt') return { accepted: true }
      return {}
    },
    windowById,
    patchWindow,
    patchWindowAi,
    createConversation: reducer.createConversation,
    polling: { startDirect: () => {}, start: () => {}, refreshQueue: async () => {} },
    loadSessions: async () => [],
    loadWorkspaces: async () => state.workspaces,
    aiOptions: { applyPendingAiOptions: async () => {} },
    ensureWorkspaceFor: async (win) => {
      const target = (runtime.stateWindow(win.id) && runtime.stateWindow(win.id).workspacePath) || win.path
      ensuredPaths.push(target)
      state = Object.assign({}, state, {
        workspaces: state.workspaces.concat([{ id: 'ws-paper', path: target, sessionIds: [] }]),
      })
      return 'ws-paper'
    },
    setTip: () => {},
    describeError: String,
    debugLog: () => {},
    newRequestId: () => 'req-paper-1',
    drafts: createDrafts({ storage: null }),
    runtime,
    queues,
    workspaceKeyOf: (winId) => (runtime.stateWindow(winId) ? runtime.stateWindow(winId).workspaceKey : ''),
    targetSession: (winId) => runtime.activeSessionOf(winId),
    ensurePanel: (winId) => runtime.showPanel(winId, 'ai'),
  })
  queues.setRunner((key, entry) => composer.runQueuedSend(key, entry))

  await composer.submitWindowInput('w1')
  assert.deepEqual(ensuredPaths, ['F:\\论文'], 'ensureWorkspaceFor must receive F:\\论文, not F:\\')
  assert.deepEqual(sessionCreatePayloads, [{ workspaceId: 'ws-paper' }], 'sessionCreate must use ws-paper')
})

await test('Bug 5b: unregistered parent folder advances to subfolder while registered workspace keeps subfolder mounted until deleted', () => {
  let state = {
    windows: [{ id: 'w1', kind: 'folder', path: 'D:\\Docs', title: 'Docs', x: 0, y: 0, w: 800, h: 540 }],
    workspaces: [{ id: 'ws-work', path: 'D:\\Work' }],
    panelState: null,
  }
  let reconciling = false
  const patch = (next) => {
    state = Object.assign({}, state, next)
    if (reconciling) return
    reconciling = true
    try {
      runtime.reconcile()
    } finally {
      reconciling = false
    }
  }
  const resolveMountedWorkspacePath = (target) => {
    let best = ''
    for (const ws of state.workspaces) {
      if (!ws || !ws.path || isRootPath(ws.path)) continue
      if (samePath(ws.path, target) || isPathUnder(ws.path, target)) {
        if (!best || ws.path.length > best.length) best = ws.path
      }
    }
    return best
  }
  const runtime = createPanelRuntime({
    getState: () => state,
    patch,
    availablePanels: () => ({ ai: true, files: true, preview: false }),
    isWorkspaceRoot: (target) => !isRootPath(target) && state.workspaces.some((ws) => ws && samePath(ws.path, target)),
    resolveWorkspaceRoot: (target) => resolveMountedWorkspacePath(target) || String(target || ''),
  })
  runtime.registerWindow(state.windows[0])

  // 1) Unregistered D:\Docs -> unregistered D:\Docs\ProjectA advances workspacePath cleanly
  patch({ windows: [Object.assign({}, state.windows[0], { path: 'D:\\Docs\\ProjectA', title: 'ProjectA' })] })
  assert.equal(runtime.stateWindow('w1').workspacePath, 'D:\\Docs\\ProjectA')
  runtime.reconcile()
  assert.equal(runtime.reconcile(), false, 'reconcile converges cleanly for unregistered folder descent')

  // 2) Registered D:\Work -> plain subfolder D:\Work\Sub stays mounted on D:\Work
  patch({ windows: [Object.assign({}, state.windows[0], { path: 'D:\\Work', title: 'Work' })] })
  runtime.showPanel('w1', 'ai', { sessionId: 's-work' })
  patch({ windows: [Object.assign({}, state.windows[0], { path: 'D:\\Work\\Sub', title: 'Sub' })] })
  assert.equal(runtime.stateWindow('w1').workspacePath, 'D:\\Work')
  assert.equal(runtime.stateWindow('w1').panels.ai.hidden, false)

  // 3) Deleting D:\Work while inside D:\Work\Sub releases stale workspace mount and moves to D:\Work\Sub
  patch({ workspaces: [] })
  assert.equal(runtime.stateWindow('w1').workspacePath, 'D:\\Work\\Sub')
  assert.equal(runtime.stateWindow('w1').panels.ai.hidden, true)
  runtime.reconcile()
  assert.equal(runtime.reconcile(), false, 'reconcile converges cleanly after deleting mounted workspace')
})

await test('Bug 5c: defense-in-depth blocks drive root workspace/session creation across client, composer, workspace-actions & Host', async () => {
  const reducer = createConversationReducer({ trace: () => {}, build: 'test' })
  let state = {
    windows: [
      {
        id: 'w1',
        kind: 'folder',
        path: 'F:\\',
        title: 'F:\\',
        x: 0,
        y: 0,
        w: 800,
        h: 540,
        input: '直接在盘符发消息',
        composer: { attachments: [], references: [] },
      },
    ],
    sessions: [],
    workspaces: [],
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
    availablePanels: () => ({ ai: true, files: true, preview: false }),
    isWorkspaceRoot: () => false,
    resolveWorkspaceRoot: (target) => String(target || ''),
  })
  runtime.registerWindow(state.windows[0])
  runtime.showPanel('w1', 'ai')

  const rawWindow = (id) => state.windows.find((w) => w && w.id === id) || null
  const windowById = (id) => {
    const found = runtime.unitOf(id)
    if (found) return found.unit
    const win = rawWindow(id)
    return win ? Object.assign({}, win, { activeUnit: runtime.activeUnitOf(win.id) }) : null
  }
  const patchWindow = (id, next) => {
    const found = runtime.unitOf(id)
    if (found) {
      runtime.patchAiUnit(id, next)
      return
    }
    patch({ windows: state.windows.map((w) => (w.id === id ? Object.assign({}, w, next) : w)) })
  }
  const patchWindowAi = (id, p) => {
    const found = runtime.unitOf(id)
    if (found) {
      runtime.patchAiUnit(found.unit.id, p)
      return
    }
    const unit = runtime.activeUnitOf(id)
    if (unit) runtime.patchAiUnit(unit.id, p)
  }

  const tips = []
  let ensureCalled = 0
  let rpcCalled = 0
  const queues = createWorkspaceQueues()
  const composer = createComposer({
    getState: () => state,
    rpc: async () => {
      rpcCalled += 1
      return {}
    },
    windowById,
    patchWindow,
    patchWindowAi,
    createConversation: reducer.createConversation,
    polling: { startDirect: () => {}, start: () => {}, refreshQueue: async () => {} },
    loadSessions: async () => [],
    loadWorkspaces: async () => [],
    aiOptions: { applyPendingAiOptions: async () => {} },
    ensureWorkspaceFor: async () => {
      ensureCalled += 1
      return 'ws-bad'
    },
    setTip: (msg) => tips.push(String(msg || '')),
    describeError: (err) => String((err && err.message) || err),
    debugLog: () => {},
    newRequestId: () => 'req-drive-1',
    drafts: createDrafts({ storage: null }),
    runtime,
    queues,
    workspaceKeyOf: (winId) => (runtime.stateWindow(winId) ? runtime.stateWindow(winId).workspaceKey : ''),
    targetSession: () => '',
    ensurePanel: (winId) => runtime.showPanel(winId, 'ai'),
  })
  queues.setRunner((key, entry) => composer.runQueuedSend(key, entry))

  // 1) Submitting directly at F:\ is rejected with a tip without touching workspaceCreate/sessionCreate or clearing input
  await composer.submitWindowInput('w1')
  assert.equal(ensureCalled, 0, 'submitWindowInput at drive root must NOT call ensureWorkspaceFor')
  assert.equal(rpcCalled, 0, 'submitWindowInput at drive root must NOT call sessionCreate RPC')
  assert.equal(state.windows[0].input, '直接在盘符发消息', 'rejected drive-root submit must preserve user input')
  assert.ok(
    tips.some((t) => t.includes('盘符根目录')),
    'submitWindowInput at drive root must display drive-root guidance tip',
  )

  // 2) Queued performSend also rejects safely if targetFolder resolves to F:\ when the job executes
  let releaseBlocker = null
  const blocker = new Promise((resolve) => {
    releaseBlocker = resolve
  })
  const queuedJobs = []
  const raceQueues = createWorkspaceQueues()
  raceQueues.setRunner((key, entry) => {
    queuedJobs.push({ key, entry })
    return composer2.runQueuedSend(key, entry)
  })
  // Move window to valid subfolder so submitWindowInput enqueues a job, then navigate back to F:\ before job runs
  let rState = {
    windows: [
      {
        id: 'w2',
        kind: 'folder',
        path: 'F:\\论文',
        title: '论文',
        x: 0,
        y: 0,
        w: 800,
        h: 540,
        input: '排队中的消息',
        composer: { attachments: [], references: [] },
      },
    ],
    sessions: [],
    workspaces: [],
    archivedIds: [],
    pinnedIds: [],
    panelState: null,
  }
  const rPatch = (next) => {
    rState = Object.assign({}, rState, next)
  }
  const rRuntime = createPanelRuntime({
    getState: () => rState,
    patch: rPatch,
    availablePanels: () => ({ ai: true, files: true, preview: false }),
    isWorkspaceRoot: () => false,
    resolveWorkspaceRoot: (target) => String(target || ''),
  })
  rRuntime.registerWindow(rState.windows[0])
  rRuntime.showPanel('w2', 'ai')
  const rRawWin = (id) => rState.windows.find((w) => w && w.id === id) || null
  const rWindowById = (id) => {
    const found = rRuntime.unitOf(id)
    if (found) return found.unit
    const w = rRawWin(id)
    return w ? Object.assign({}, w, { activeUnit: rRuntime.activeUnitOf(w.id) }) : null
  }
  const rPatchWin = (id, next) => {
    const found = rRuntime.unitOf(id)
    if (found) {
      rRuntime.patchAiUnit(id, next)
      return
    }
    rPatch({ windows: rState.windows.map((w) => (w.id === id ? Object.assign({}, w, next) : w)) })
  }
  const rPatchAi = (id, p) => {
    const found = rRuntime.unitOf(id)
    if (found) {
      rRuntime.patchAiUnit(found.unit.id, p)
      return
    }
    const u = rRuntime.activeUnitOf(id)
    if (u) rRuntime.patchAiUnit(u.id, p)
  }
  const composer2 = createComposer({
    getState: () => rState,
    rpc: async () => {
      rpcCalled += 1
      return {}
    },
    windowById: rWindowById,
    patchWindow: rPatchWin,
    patchWindowAi: rPatchAi,
    createConversation: reducer.createConversation,
    polling: { startDirect: () => {}, start: () => {}, refreshQueue: async () => {} },
    loadSessions: async () => [],
    loadWorkspaces: async () => [],
    aiOptions: { applyPendingAiOptions: async () => {} },
    ensureWorkspaceFor: async () => {
      ensureCalled += 1
      return 'ws-bad'
    },
    setTip: () => {},
    describeError: (err) => String((err && err.message) || err),
    debugLog: () => {},
    newRequestId: () => 'req-drive-2',
    drafts: createDrafts({ storage: null }),
    runtime: rRuntime,
    queues: raceQueues,
    workspaceKeyOf: (winId) => (rRuntime.stateWindow(winId) ? rRuntime.stateWindow(winId).workspaceKey : ''),
    targetSession: () => '',
    ensurePanel: (winId) => rRuntime.showPanel(winId, 'ai'),
  })
  // Hold the queue with a dummy in-flight entry so our submit sits pending until we switch w2 to F:\
  raceQueues.enqueue('window:w2', {
    sessionId: '',
    job: () => blocker,
  })
  const pendingSend = composer2.submitWindowInput('w2')
  // Let submitWindowInput pass its async slash check and enqueue while still at F:\论文
  await new Promise((r) => setTimeout(r, 0))
  // Move w2's canonical workspacePath to F:\ before releasing the queued job
  rState = Object.assign({}, rState, {
    windows: [Object.assign({}, rState.windows[0], { path: 'F:\\', title: 'F:\\' })],
  })
  rRuntime.reconcile()
  rRuntime.showPanel('w2', 'ai')
  releaseBlocker()
  raceQueues.complete('window:w2')
  await pendingSend
  assert.equal(ensureCalled, 0, 'performSend at drive root must NOT call ensureWorkspaceFor')
  assert.equal(rpcCalled, 0, 'performSend at drive root must NOT call sessionCreate RPC')
  assert.ok(
    String(rRuntime.unitsOfWindow('w2')[0].ai.error || '').includes('盘符根目录'),
    'performSend at drive root must surface clear drive-root error on unit',
  )

  // 3) workspaceActions.createWorkspaceAtPath refuses drive roots
  const wsTips = []
  let wsRpcCalls = 0
  const wsActions = createWorkspaceActions({
    getState: () => state,
    patch,
    rpc: async () => {
      wsRpcCalls += 1
      return { id: 'ws-bad' }
    },
    baseName,
    samePath,
    loadWorkspaces: async () => [],
    setTip: (msg) => wsTips.push(String(msg || '')),
    describeError: String,
    windowById,
    openWindow: () => 'w-new',
    closeWindow: () => {},
  })
  const createdDriveWs = await wsActions.createWorkspaceAtPath('F:\\')
  assert.equal(createdDriveWs, null, 'createWorkspaceAtPath must return null for drive root')
  assert.equal(wsRpcCalls, 0, 'createWorkspaceAtPath must NOT invoke workspaceCreate RPC for drive root')
  assert.ok(
    wsTips.some((t) => t.includes('盘符根目录')),
    'createWorkspaceAtPath must tip the user when given a drive root',
  )

  // 4) app.js & index.js defense-in-depth guards stay wired
  const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const appSrc = fs.readFileSync(path.join(pkgRoot, 'src/app.js'), 'utf8')
  const hostSrc = fs.readFileSync(path.join(pkgRoot, 'index.js'), 'utf8')
  assert.ok(
    appSrc.includes('if (isRootPath(ws.path)) continue'),
    'resolveMountedWorkspacePath in app.js must skip root paths so stale drive-root entries never hijack subfolders',
  )
  assert.ok(
    appSrc.includes('if (!targetPath || isRootPath(targetPath)) return null'),
    'ensureWorkspaceFor in app.js must refuse creating workspaces at drive roots',
  )
  assert.ok(hostSrc.includes('isDriveRootPath(wanted)'), 'Host workspaceCreate RPC in index.js must reject drive roots')
  assert.ok(
    hostSrc.includes('isDriveRootPath(body.cwd)'),
    'Host sessionCreate RPC in index.js must reject bare drive-root cwd',
  )

  // 5) Drive-root UI behavior: WindowFrame hides bottom composer/tabs and titlebar AI controls,
  //    while allowing manual AI panel toggle to display the cold-start drive-root prompt.
  const vh = (type, props, ...children) => {
    const flat = []
    const push = (c) => {
      if (Array.isArray(c)) c.forEach(push)
      else if (c !== null && c !== undefined && c !== false && c !== true) flat.push(c)
    }
    push(children)
    return { type, props: props || {}, children: flat }
  }
  const makeReact = () => {
    const states = []
    const refs = []
    let si = 0
    let ri = 0
    return {
      reset() {
        si = 0
        ri = 0
      },
      api: {
        createElement: vh,
        Fragment: Symbol.for('react.fragment'),
        memo: (fn) => fn,
        useState(init) {
          const i = si++
          if (!(i in states)) states[i] = typeof init === 'function' ? init() : init
          return [
            states[i],
            (v) => {
              states[i] = typeof v === 'function' ? v(states[i]) : v
            },
          ]
        },
        useRef(init) {
          const i = ri++
          if (!(i in refs)) refs[i] = { current: init }
          return refs[i]
        },
        useEffect() {},
        useLayoutEffect() {},
        useMemo: (fn) => fn(),
        useCallback: (fn) => fn,
      },
    }
  }
  const walkTree = (node, out = []) => {
    if (!node || typeof node !== 'object') return out
    if (Array.isArray(node)) {
      node.forEach((n) => walkTree(n, out))
      return out
    }
    out.push(node)
    if (node.children) walkTree(node.children, out)
    if (node.props && node.props.children) walkTree(node.props.children, out)
    return out
  }
  const renderExpanded = (node) => {
    if (!node || typeof node !== 'object') return node
    if (Array.isArray(node)) return node.map(renderExpanded)
    if (typeof node.type === 'function') {
      const p = Object.assign({}, node.props)
      if (node.children && node.children.length > 0 && p.children === undefined) {
        p.children = node.children.length === 1 ? node.children[0] : node.children
      }
      return renderExpanded(node.type(p))
    }
    return Object.assign({}, node, {
      children: (node.children || []).map(renderExpanded),
    })
  }

  // Test AiUnitView cold-start message at drive root vs normal folder
  const unitReact = makeReact()
  const { AiUnitView } = createAiUnitView({
    h: vh,
    React: unitReact.api,
    rpc: async () => ({}),
    baseName,
    getState: () => ({ settings: { ai: {} } }),
    getSettings: () => ({ ai: {} }),
    getDragSelection: () => [],
    setDropTarget: () => {},
    clearDropTarget: () => {},
    flowNodes: new Map(),
    viewState: { isFlowPinned: () => true, setFlowPinned: () => {} },
    references: { add: () => {} },
    setTip: () => {},
    openInHost: () => {},
  })
  unitReact.reset()
  const driveUnitTree = renderExpanded(
    vh(AiUnitView, {
      win: {
        id: 'w-drv:ai-1',
        path: 'D:\\',
        folderPath: 'D:\\',
        ai: { sessionId: '', folderPath: 'D:\\', conv: null },
      },
      panelWidth: 420,
      isPrimaryUnit: true,
    }),
  )
  const driveUnitText = JSON.stringify(driveUnitTree)
  assert.ok(
    driveUnitText.includes('盘符无法作为工作区，请在文件夹中开始会话。'),
    'drive-root cold-start AI panel must display drive-root guidance message',
  )
  unitReact.reset()
  const folderUnitTree = renderExpanded(
    vh(AiUnitView, {
      win: {
        id: 'w-fld:ai-1',
        path: 'D:\\Work',
        folderPath: 'D:\\Work',
        ai: { sessionId: '', folderPath: 'D:\\Work', conv: null },
      },
      panelWidth: 420,
      isPrimaryUnit: true,
    }),
  )
  assert.ok(
    JSON.stringify(folderUnitTree).includes('在这个文件夹里开始对话'),
    'normal folder cold-start AI panel keeps standard prompt',
  )

  // Test WindowFrame hides ComposerBar, SessionTabs, and titlebar AI controls at drive root while keeping AI panel toggle
  const frameReact = makeReact()
  let frameState = {
    windows: [
      { id: 'w-drv', kind: 'folder', path: 'D:\\', title: 'D:\\', x: 0, y: 0, w: 900, h: 600, entries: [], input: '' },
      {
        id: 'w-sub',
        kind: 'folder',
        path: 'D:\\Proj',
        title: 'Proj',
        x: 0,
        y: 0,
        w: 900,
        h: 600,
        entries: [],
        input: '',
      },
    ],
    info: { preview: false, ai: true },
    sessions: [],
    archivedIds: [],
    pinnedIds: [],
    panelState: null,
  }
  const fRuntime = createPanelRuntime({
    getState: () => frameState,
    patch: (next) => {
      frameState = Object.assign({}, frameState, next)
    },
    availablePanels: () => ({ ai: true, files: true, preview: false }),
  })
  fRuntime.reconcile()
  const fPanelActions = createPanelActions({
    getState: () => frameState,
    patch: (next) => {
      frameState = Object.assign({}, frameState, next)
    },
    patchWindow: () => {},
    runtime: fRuntime,
    windowById: (id) => frameState.windows.find((w) => w.id === id) || null,
    availablePanels: () => ({ ai: true, files: true, preview: false }),
    setTip: () => {},
  })
  const renderFrameFor = (winObj) => {
    let tabsCalls = 0
    const { WindowFrame } = createWindowFrame({
      h: vh,
      React: frameReact.api,
      getState: () => frameState,
      patch: () => {},
      patchWindow: () => {},
      patchWindowAi: () => {},
      runtime: fRuntime,
      panelActions: fPanelActions,
      windowById: (id) => frameState.windows.find((w) => w.id === id) || null,
      t: (k) => k,
      bodyNodes: new Map(),
      inputNodes: new Map(),
      scrollMemory: new Map(),
      textCommands: {},
      loadTrash: () => {},
      menus: { openEntry: () => {}, entryMenuItems: () => [], blankMenuItems: () => [] },
      bringToFront: () => {},
      drag: { blocked: () => true, isEmpty: () => true, clearTarget: () => {}, hideTip: () => {} },
      windowDrag: { onHeadDown: () => {}, onGripDown: () => {} },
      aiOptions: {
        effectiveModelValue: () => 'deepseek-chat',
        modelLabelOf: (m) => m || 'Chat',
        effortLabelOf: () => '中',
        permissionLabelOf: () => '工作区修改',
        modelMenuItems: () => [],
        effortMenuItems: () => [],
        permissionMenuItems: () => [],
      },
      canStep: () => false,
      stepHistory: () => {},
      navigateWindow: () => {},
      loadWindow: () => {},
      togglePreview: () => {},
      toggleMaximize: () => {},
      closeWindow: () => {},
      trashBody: { TrashBody: () => null },
      aiUnitView: { AiUnitView },
      startSplit: { startPanelSplit: () => {}, startUnitSplit: () => {} },
      marquee: { start: () => {}, consumeSuppressedClick: () => false },
      mutations: { commitRename: async () => {} },
      selection: { getSelection: () => [], clearSelection: () => {} },
      entryItem: { EntryItem: () => null },
      fileList: { sortEntries: (e) => e, sortOptions: [], ListView: () => null },
      previewPanel: { PreviewPanel: () => null, isPreviewWrapped: () => false },
      sessionTabs: {
        SessionTabs: () => {
          tabsCalls += 1
          return vh('div', { 'data-test-tabs': '1' })
        },
      },
      icons: { paintChipIcon: () => {} },
      references: { add: () => {}, remove: () => {}, clear: () => {} },
      viewState: { focusInput: () => {} },
      setTip: () => {},
      setWindowInput: () => {},
      submitWindowInput: () => {},
    })
    frameReact.reset()
    const tree = renderExpanded(vh(WindowFrame, { win: winObj, zIndex: 1 }))
    return { tree, nodes: walkTree(tree), tabsCalls }
  }

  const drvBefore = renderFrameFor(frameState.windows[0])
  assert.equal(drvBefore.tabsCalls, 0, 'drive-root window hides SessionTabs')
  assert.equal(
    drvBefore.nodes.filter((n) => n.props && String(n.props.className || '').includes('fm-cmd')).length,
    0,
    'drive-root window hides bottom ComposerBar',
  )
  assert.equal(
    drvBefore.nodes.filter((n) => n.props && String(n.props.className || '').includes('fm-head-btn')).length,
    0,
    'drive-root window hides titlebar AI model/effort/permission buttons',
  )
  const aiToggleBtn = drvBefore.nodes.find((n) => n.props && n.props['data-fm-panel-toggle'] === 'ai')
  assert.ok(aiToggleBtn, 'drive-root window keeps top-right AI panel toggle button')

  // Manually open AI panel on drive root -> displays cold-start prompt inside AI panel while keeping bottom chrome hidden
  fPanelActions.togglePanel('w-drv', 'ai')
  const drvAfter = renderFrameFor(frameState.windows[0])
  assert.ok(
    JSON.stringify(drvAfter.tree).includes('盘符无法作为工作区，请在文件夹中开始会话。'),
    'manually opening AI panel at drive root renders the drive-root guidance prompt',
  )
  assert.equal(
    drvAfter.nodes.filter((n) => n.props && String(n.props.className || '').includes('fm-cmd')).length,
    0,
    'bottom ComposerBar stays hidden even when drive-root AI panel is manually opened',
  )

  // Contrast with normal folder window: bottom ComposerBar & titlebar AI controls render normally
  const subFrame = renderFrameFor(frameState.windows[1])
  assert.ok(
    subFrame.nodes.filter((n) => n.props && String(n.props.className || '').includes('fm-cmd')).length >= 1,
    'normal folder window renders bottom ComposerBar',
  )
  assert.ok(
    subFrame.nodes.filter((n) => n.props && String(n.props.className || '').includes('fm-head-btn')).length >= 1,
    'normal folder window renders titlebar AI controls',
  )
})

console.log('[test] bugfixes-ai-nav ok (' + passed + ' cases)')

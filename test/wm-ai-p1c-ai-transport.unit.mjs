/**
 * Stage 2 (P1 Wave 2B-2a) AI transport, polling, composer, session-actions,
 * interactive-card, session-tabs/drag, multi-unit menu/transfer & options tests.
 *
 * Run with: `node test/wm-ai-p1c-ai-transport.unit.mjs`
 */
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import path from 'node:path'

import { createComposer } from '../src/ai/composer.js'
import { createConversationReducer } from '../src/ai/conversation.js'
import { approvalOutcome } from '../src/ai/interactive.js'
import { createInteractiveCard, createNativePendingCard } from '../src/ai/interactive-card.js'
import { createAiOptions } from '../src/ai/options.js'
import { createPolling } from '../src/ai/polling.js'
import { createSessionActions } from '../src/ai/session-actions.js'
import { createSessionMenu } from '../src/ai/session-menu.js'
import { createSessionTabs } from '../src/ai/session-tabs.js'
import { createSessionTransferClient } from '../src/ai/session-transfer-client.js'

const REPO_ROOT = path.resolve(import.meta.dirname, '..')

function collectVnodes(node, pred, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const child of node) collectVnodes(child, pred, out)
    return out
  }
  if (pred(node)) out.push(node)
  if (node.children) collectVnodes(node.children, pred, out)
  return out
}

function h(type, props, ...children) {
  return {
    type,
    props: props || {},
    children: children.flat(Infinity).filter((child) => child !== null && child !== undefined && child !== false),
  }
}

function makeStatefulReact() {
  const slots = new Map()
  let cursor = 0
  let dirty = false
  return {
    React: {
      useState(init) {
        const idx = cursor
        cursor += 1
        if (!slots.has(idx)) slots.set(idx, typeof init === 'function' ? init() : init)
        const set = (next) => {
          const prev = slots.get(idx)
          const value = typeof next === 'function' ? next(prev) : next
          if (!Object.is(value, prev)) {
            slots.set(idx, value)
            dirty = true
          }
        }
        return [slots.get(idx), set]
      },
    },
    render(fn, props) {
      let out = null
      let guard = 0
      do {
        dirty = false
        cursor = 0
        out = fn(props)
        guard += 1
      } while (dirty && guard < 10)
      return out
    },
  }
}

function makeStubReact(stateOverrides = {}) {
  let stateIndex = 0
  return {
    Fragment: 'fragment',
    memo: (fn) => fn,
    useState: (init) => {
      const idx = stateIndex++
      const val = Object.hasOwn(stateOverrides, idx) ? stateOverrides[idx] : typeof init === 'function' ? init() : init
      return [val, (next) => (stateOverrides[idx] = typeof next === 'function' ? next(stateOverrides[idx]) : next)]
    },
    useRef: (v) => ({ current: v }),
    useEffect: () => {},
    useLayoutEffect: () => {},
    useMemo: (fn) => fn(),
    useCallback: (fn) => fn,
    resetCursor() {
      stateIndex = 0
    },
  }
}

function makeHarness(initialWindows, initialSessions = []) {
  const state = {
    windows: initialWindows,
    sessions: initialSessions,
    workspaces: [],
    pinnedIds: [],
    archivedIds: [],
    sidechatSessionIds: [],
    upstreamSessionIds: [],
    models: [
      {
        value: 'openai::gpt-5',
        provider: 'openai',
        model: 'gpt-5',
        label: 'GPT-5',
        defaultEffort: 'medium',
        efforts: [],
      },
      {
        value: 'anthropic::claude',
        provider: 'anthropic',
        model: 'claude',
        label: 'Claude',
        defaultEffort: 'high',
        efforts: [],
      },
    ],
    permissions: [
      { mode: 'workspace-write', value: 'workspace-write', label: '工作区' },
      { mode: 'full-access', value: 'full-access', label: '完全' },
    ],
    defaultModelValue: 'openai::gpt-5',
    defaultPermission: 'workspace-write',
  }
  const convCache = new Map()
  const getState = () => state
  const patch = (next) => Object.assign(state, typeof next === 'function' ? next(state) : next)
  const windowById = (id) => state.windows.find((w) => w.id === id) || null
  const patchWindow = (id, partial) => {
    state.windows = state.windows.map((w) => (w.id === id ? Object.assign({}, w, partial) : w))
  }
  const patchWindowAi = (id, partial) => {
    state.windows = state.windows.map((w) => {
      if (w.id !== id) return w
      return Object.assign({}, w, { ai: Object.assign({}, w.ai || {}, partial) })
    })
  }
  return { state, convCache, getState, patch, windowById, patchWindow, patchWindowAi }
}

const cases = []
function test(name, fn) {
  cases.push({ name, fn })
}

test('polling: idle snapshot converges busy=false, order-aware tail preserves late turn/start, and pollInFlight serializes poll', async () => {
  const hns = makeHarness([
    {
      id: 'w1',
      path: 'D:/ws',
      ai: {
        sessionId: 's1',
        following: true,
        cursor: 0,
        busy: true,
        sending: false,
        pendingInput: [],
        conv: null,
        error: '',
      },
    },
  ])
  const reducer = createConversationReducer({ trace: () => {} })
  let drainMode = 'snapshot-idle'
  let releasePendingPoll = null
  let sessionDrainCalls = 0
  const polling = createPolling({
    getState: hns.getState,
    rpc: async (method) => {
      if (method === 'sessionDrain') {
        sessionDrainCalls += 1
        if (drainMode === 'snapshot-idle') {
          return {
            found: true,
            cursor: 1,
            frames: [
              {
                type: 'snapshot',
                records: [
                  { seq: 1, event: { type: 'turn/start', turn: 1 } },
                  { seq: 2, event: { type: 'assistant/message', turn: 1, data: { content: 'hi' } } },
                  { seq: 3, event: { type: 'turn/end', turn: 1 } },
                ],
              },
            ],
          }
        }
        if (drainMode === 'end-then-start') {
          return {
            found: true,
            cursor: 2,
            frames: [
              { type: 'event', event: { type: 'turn/end', turn: 1 } },
              { type: 'event', event: { type: 'turn/start', turn: 2 } },
            ],
          }
        }
        if (drainMode === 'hold') {
          return new Promise((resolve) => {
            releasePendingPoll = () => resolve({ found: true, cursor: 3, frames: [] })
          })
        }
      }
      return {}
    },
    windowById: hns.windowById,
    patchWindow: hns.patchWindow,
    patchWindowAi: hns.patchWindowAi,
    applyEvent: reducer.applyEvent,
    applyFrame: reducer.applyFrame,
    createConversation: reducer.createConversation,
    convCache: hns.convCache,
    syncSessionOptions: async () => {},
    scrollFlowToEnd: () => {},
    loadSessions: async () => {},
    describeError: (e) => String(e),
  })

  await polling.drain('w1')
  assert.equal(hns.windowById('w1').ai.busy, false, 'non-empty idle snapshot should converge busy=false')

  drainMode = 'end-then-start'
  await polling.drain('w1')
  assert.equal(hns.windowById('w1').ai.busy, true, 'turn/start after turn/end in same batch keeps busy=true')

  drainMode = 'hold'
  const prevLoc = globalThis.location
  globalThis.location = { protocol: 'http:', host: '127.0.0.1:0' }
  try {
    const p1 = polling.poll()
    await new Promise((r) => setTimeout(r, 5))
    const callsBeforeSecondPoll = sessionDrainCalls
    await polling.poll()
    assert.equal(sessionDrainCalls, callsBeforeSecondPoll, 'pollInFlight skips overlapping poll cycle')
    releasePendingPoll()
    await p1
  } finally {
    if (prevLoc === undefined) delete globalThis.location
    else globalThis.location = prevLoc
    polling.dispose()
  }
})

test('polling: repeated batch.missing triggers sessionState check and clears stuck busy/following', async () => {
  const hns = makeHarness([
    {
      id: 'w1',
      path: 'D:/ws',
      ai: {
        sessionId: 's-missing',
        following: true,
        cursor: 5,
        busy: true,
        sending: false,
        pendingInput: [],
        conv: null,
        error: '',
      },
    },
  ])
  const reducer = createConversationReducer({ trace: () => {} })
  let stateChecked = 0
  const polling = createPolling({
    getState: hns.getState,
    rpc: async (method) => {
      if (method === 'sessionDrain') return { missing: true }
      if (method === 'sessionState') {
        stateChecked += 1
        return { found: false, running: false }
      }
      return {}
    },
    windowById: hns.windowById,
    patchWindow: hns.patchWindow,
    patchWindowAi: hns.patchWindowAi,
    applyEvent: reducer.applyEvent,
    applyFrame: reducer.applyFrame,
    createConversation: reducer.createConversation,
    convCache: hns.convCache,
    syncSessionOptions: async () => {},
    scrollFlowToEnd: () => {},
    loadSessions: async () => {},
    describeError: (e) => String(e),
  })

  const origNow = Date.now
  const prevLoc = globalThis.location
  globalThis.location = { protocol: 'http:', host: '127.0.0.1:0' }
  let fakeNow = 10000
  Date.now = () => fakeNow
  try {
    for (let i = 0; i < 6; i++) {
      fakeNow += 60000
      await polling.poll()
    }
  } finally {
    Date.now = origNow
    if (prevLoc === undefined) delete globalThis.location
    else globalThis.location = prevLoc
    polling.dispose()
  }
  assert.ok(stateChecked >= 1, 'sessionState should be queried when missing hits cap')
  assert.equal(hns.windowById('w1').ai.busy, false)
  assert.equal(hns.windowById('w1').ai.following, false)
  polling.dispose()
})

test('app.js: syncNativePending dedups resume and probes sessionState before followUnit', async () => {
  const appSource = await fsp.readFile(path.join(REPO_ROOT, 'src', 'app.js'), 'utf8')
  const start = appSource.indexOf('function syncNativePending')
  assert.ok(start >= 0, 'syncNativePending must exist in src/app.js')
  const body = appSource.slice(Math.max(0, start - 120), start + 5500)
  assert.match(body, /pendingResumeInflight/, 'syncNativePending deduplicates resume calls')
  assert.match(body, /rpc\(['"]sessionState['"]/, 'syncNativePending probes Host sessionState before following')
  assert.match(body, /snap\s*&&\s*snap\.running/, 'syncNativePending clears stale busy/pendingInput if not running')
})

test('composer: single sessionCreate lock, post-await session guard, non-slash sync lock, and runQueuedSend recovery', async () => {
  const reducer = createConversationReducer({ trace: () => {} })
  const hns = makeHarness([
    {
      id: 'w1',
      path: 'D:/ws',
      input: 'hello concurrent',
      ai: {
        sessionId: '',
        cursor: 0,
        busy: false,
        sending: false,
        following: false,
        conv: reducer.createConversation(''),
        pending: [],
        attachments: [],
        error: '',
      },
    },
  ])
  let createCount = 0
  let releaseCreate = null
  const sentPrompts = []
  let slashChecked = 0
  let reqSeq = 0
  let qSeq = 0
  const passthroughQueues = {
    setRunner() {},
    setSession() {},
    markAccepted() {},
    inFlight: () => null,
    complete() {},
    enqueue(_k, opts) {
      const id = 'e-' + ++qSeq
      Promise.resolve()
        .then(() => opts.job(id))
        .catch(() => {})
      return { id }
    },
  }
  const baseDeps = (harness, extra = {}) =>
    Object.assign(
      {
        getState: harness.getState,
        windowById: harness.windowById,
        patchWindow: harness.patchWindow,
        patchWindowAi: harness.patchWindowAi,
        createConversation: reducer.createConversation,
        polling: {
          start: () => {},
          drain: async () => {},
          refreshQueue: async () => {},
          startDirect: () => {},
          kickSync: () => {},
        },
        loadSessions: async () => {},
        loadWorkspaces: async () => {},
        aiOptions: { applyPendingAiOptions: async () => {} },
        ensureWorkspaceFor: async () => {},
        setTip: () => {},
        describeError: (e) => String(e),
        scrollFlowToEnd: () => {},
        debugLog: () => {},
        newRequestId: () => 'req-' + ++reqSeq,
        isSessionArchived: () => false,
        slashCommands: () => true,
        applyAttachments: () => [],
      },
      extra,
    )

  const composer = createComposer(
    baseDeps(hns, {
      queues: passthroughQueues,
      rpc: async (method, payload) => {
        if (method === 'sessionCreate') {
          createCount += 1
          return new Promise((resolve) => {
            releaseCreate = () => resolve({ sessionId: 's-created' })
          })
        }
        if (method === 'sessionFollow') return { ok: true, cursor: 0 }
        if (method === 'sessionPrompt') {
          sentPrompts.push(payload)
          return { ok: true, accepted: true, busy: true }
        }
        if (method === 'slashCatalog' || method === 'slashRun') {
          slashChecked += 1
          return { commands: [] }
        }
        return {}
      },
    }),
  )

  const p1 = composer.submitWindowInput('w1')
  await Promise.resolve()
  hns.patchWindow('w1', { input: 'second submit' })
  const p2 = composer.submitWindowInput('w1')
  await new Promise((r) => setTimeout(r, 15))
  assert.equal(createCount, 1, 'concurrent submits on blank window share a single sessionCreate')
  assert.equal(slashChecked, 0, 'non-slash input skips slashCommandForSubmit RPC')
  releaseCreate()
  await Promise.all([p1, p2])
  assert.equal(hns.windowById('w1').ai.sessionId, 's-created')
  assert.equal(sentPrompts.length, 2, 'second queued submit reuses the newly created session')

  // Test post-await session guard: switch session while sessionSend is in-flight
  let releaseSend = null
  const hns2 = makeHarness([
    {
      id: 'w2',
      path: 'D:/ws',
      input: 'in flight',
      ai: {
        sessionId: 's-old',
        cursor: 0,
        busy: false,
        sending: false,
        following: true,
        conv: reducer.createConversation('s-old'),
        pending: [],
        attachments: [],
        error: '',
      },
    },
  ])
  const comp2 = createComposer(
    baseDeps(hns2, {
      queues: passthroughQueues,
      rpc: async (method) => {
        if (method === 'sessionPrompt') {
          return new Promise((resolve) => {
            releaseSend = () => resolve({ ok: true, accepted: true, busy: true })
          })
        }
        return {}
      },
    }),
  )
  const sendPromise = comp2.submitWindowInput('w2')
  await new Promise((r) => setTimeout(r, 15))
  // Switch window to a new session while sessionSend is still pending
  hns2.patchWindowAi('w2', { sessionId: 's-new', busy: false, error: '' })
  releaseSend()
  await sendPromise
  assert.equal(hns2.windowById('w2').ai.sessionId, 's-new')
  assert.equal(hns2.windowById('w2').ai.busy, false, 'stale post-await send must not overwrite switched unit')

  // Test runQueuedSend passes entry.id and releases queue on thrown job
  let completedId = ''
  const fakeQueues = {
    setRunner() {},
    inFlight: () => ({ id: 'q-entry-1' }),
    complete: (k, id) => {
      completedId = k + ':' + id
    },
  }
  const comp3 = createComposer(
    baseDeps(hns2, {
      queues: fakeQueues,
      rpc: async () => ({}),
    }),
  )
  let sawAssignedId = ''
  const qRes = await comp3.runQueuedSend('ws-key', {
    id: 'q-entry-1',
    job: async (id) => {
      sawAssignedId = id
      throw new Error('boom')
    },
  })
  assert.equal(qRes, null)
  assert.equal(sawAssignedId, 'q-entry-1')
  assert.equal(completedId, 'ws-key:q-entry-1')
})

test('session-actions: post-await session guard prevents stale switch overwrite and per-session loadEarlier merges live prepend', async () => {
  const reducer = createConversationReducer({ trace: () => {} })
  const convA = reducer.createConversation('s-a')
  reducer.applyEvent(convA, { type: 'turn/start', seq: 10, time: 10000, data: { turn: 2 } })
  reducer.applyEvent(convA, {
    type: 'user/message',
    seq: 11,
    time: 10010,
    data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'newer' }] },
  })
  convA.earliestSeq = 10
  convA.hasMore = true
  const hns = makeHarness([
    {
      id: 'w1',
      path: 'D:/ws',
      ai: {
        sessionId: 's-a',
        following: true,
        cursor: 1,
        conv: convA,
        pendingInput: [],
      },
    },
  ])
  let releaseOlder = null
  let releaseSlowFollow = null
  let eventsCallCount = 0
  const sa = createSessionActions({
    getState: hns.getState,
    rpc: async (method, req) => {
      if (method === 'sessionEvents' && req && req.sessionId === 's-a') {
        eventsCallCount += 1
        return new Promise((resolve) => {
          releaseOlder = () =>
            resolve({
              records: [
                { seq: 2, event: { type: 'turn/start', seq: 2, time: 2000, data: { turn: 1 } } },
                {
                  seq: 3,
                  event: {
                    type: 'user/message',
                    seq: 3,
                    time: 2010,
                    data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'older' }] },
                  },
                },
              ],
              hasMore: false,
            })
        })
      }
      if (method === 'sessionFollow' && req && req.sessionId === 's-slow') {
        return new Promise((resolve) => {
          releaseSlowFollow = () => resolve({ ok: true, cursor: 99 })
        })
      }
      if (method === 'sessionFollow') return { ok: true, cursor: 10 }
      if (method === 'sessionEvents') return { records: [], hasMore: false }
      return {}
    },
    windowById: hns.windowById,
    patchWindow: hns.patchWindow,
    patchWindowAi: hns.patchWindowAi,
    createConversation: reducer.createConversation,
    applyEvent: reducer.applyEvent,
    convCache: hns.convCache,
    polling: { start: () => {}, drain: async () => {}, refreshQueue: async () => {} },
    viewState: { syncWindow: () => {}, rememberFold: () => {} },
    sessionMeta: { folderSessions: () => [] },
    samePath: (a, b) => a === b,
    loadSessions: async () => {},
    isDeletedWorkspacePath: () => false,
    debugLog: () => {},
    describeError: (e) => String(e),
    setTip: () => {},
    flowNodes: new Map(),
  })

  const le1 = sa.loadEarlier('w1')
  const le2 = sa.loadEarlier('w1')
  assert.equal(eventsCallCount, 1, 'concurrent loadEarlier on same session deduplicates RPC')
  releaseOlder()
  const [res1, res2] = await Promise.all([le1, le2])
  assert.equal(res1.ok, true)
  assert.equal(res2.ok, true)
  const rows = hns.windowById('w1').ai.conv.rows
  assert.ok(rows.length >= 2, 'prepended history merged into live conversation')

  // Stale switchWindowSession guard
  const slowSwitch = sa.switchWindowSession('w1', 's-slow')
  await new Promise((r) => setTimeout(r, 10))
  await sa.switchWindowSession('w1', 's-fast')
  assert.equal(hns.windowById('w1').ai.sessionId, 's-fast')
  releaseSlowFollow()
  await slowSwitch
  assert.equal(hns.windowById('w1').ai.sessionId, 's-fast', 'slow switch resolution must not overwrite s-fast')
})

test('interactive-card & interactive.js: useState-only NativePendingCard double-click, sync throw & key reset + strict approvalOutcome', async () => {
  const { React, render } = makeStatefulReact()
  const InteractiveCard = createInteractiveCard({ h, React })
  const NativePendingCard = createNativePendingCard({ h, React, InteractiveCard })

  const cardPropsOf = (pending) => {
    const tree = render(NativePendingCard, { pending })
    return tree.children[0].props
  }

  let answerCalls = 0
  let mode = 'sync-throw'
  const pending1 = {
    key: 'p1',
    kind: 'approval',
    toolName: 'exec',
    reason: 'run',
    answer: () => {
      answerCalls += 1
      if (mode === 'sync-throw') throw new Error('sync boom')
      if (mode === 'slow') return new Promise(() => {})
      return Promise.resolve()
    },
  }

  let cardProps = cardPropsOf(pending1)
  // 1. Sync throw should reject cleanly and remain retryable
  const throwRes = await cardProps.respond('p1', { kind: 'result', value: 'allowed-once' })
  assert.equal(throwRes.ok, false)
  assert.equal(throwRes.reason, 'sync boom')

  // 2. Retry succeeds and rapid second click while in-flight is rejected as BUSY
  cardProps = cardPropsOf(pending1)
  assert.equal(cardProps.entry.status, 'failed')
  mode = 'slow'
  const slowFirst = cardProps.respond('p1', { kind: 'result', value: 'allowed-once' })
  const slowSecond = await cardProps.respond('p1', { kind: 'result', value: 'allowed-once' })
  assert.equal(slowSecond.ok, false)
  assert.equal(slowSecond.code, 'BUSY')
  assert.equal(answerCalls, 2)
  void slowFirst

  // 3. New pending.key resets submitting state synchronously
  let resolveNext = null
  const pending2 = {
    key: 'p2',
    kind: 'approval',
    toolName: 'write',
    reason: 'edit',
    answer: () =>
      new Promise((r) => {
        resolveNext = r
      }),
  }
  cardProps = cardPropsOf(pending2)
  assert.equal(cardProps.entry.status, 'pending')
  const p2Res = cardProps.respond('p2', { kind: 'result', value: 'allowed-once' })
  await Promise.resolve()
  resolveNext()
  assert.equal((await p2Res).ok, true)

  // Strict approvalOutcome checks
  for (const variant of ['always_allow', 'allowed_always', 'allow-always', 'alwaysAllow', 'allowedAlways']) {
    const blocked = approvalOutcome(variant)
    assert.equal(blocked.ok, false)
    assert.equal(blocked.code, 'ALWAYS_ALLOW_UNSUPPORTED', `variant=${variant}`)
  }
  const badObj = approvalOutcome({ kind: 'result', value: 'arbitrary' })
  assert.equal(badObj.ok, false)
  assert.equal(badObj.code, 'INVALID_APPROVAL_DECISION')
  const rejectedObj = approvalOutcome({ kind: 'rejected', error: { message: 'nope' } })
  assert.equal(rejectedObj.ok, false)
  assert.equal(rejectedObj.code, 'INVALID_APPROVAL_DECISION')
  assert.equal(approvalOutcome({ kind: 'next' }).ok, true)
  assert.equal(approvalOutcome({ kind: 'result', value: 'allowed-once' }).ok, true)
})

test('session-tabs & app.js drag: dropup stays mounted while visually hidden during drag, plus dataTransfer types guard', async () => {
  const reactStub = makeStubReact({ 0: 'other', 1: null, 2: 10 })
  const hns = makeHarness(
    [
      { id: 'w1', path: 'D:/ws', ai: { sessionId: 's1', busy: false } },
      { id: 'w2', path: 'D:/ws', ai: { sessionId: 's2', busy: false } },
    ],
    [
      { sessionId: 's1', cwd: 'D:/ws', title: 'One', updatedAt: 100 },
      { sessionId: 's2', cwd: 'D:/ws', title: 'Two', updatedAt: 90 },
      { sessionId: 's3', cwd: 'D:/ws', title: 'Three', updatedAt: 80 },
    ],
  )
  const runtime = {
    stateWindow: (id) => ({
      workspacePath: 'D:/ws',
      panels: { ai: { hidden: false, units: [{ id: 'u-' + id, sessionId: id === 'w1' ? 's1' : 's2' }] } },
    }),
    unitsOfWindow: (id) => [{ id: 'u-' + id, sessionId: id === 'w1' ? 's1' : 's2', ai: { busy: false } }],
    activeSessionOf: (id) => (id === 'w1' ? 's1' : 's2'),
    unitForSession: (id, sid) => ({ id: 'u-' + id, sessionId: sid, ai: { busy: false } }),
    allAiUnits: () => [],
  }
  let finishedCount = 0
  const { SessionTabs } = createSessionTabs({
    h,
    React: reactStub,
    getState: hns.getState,
    patch: hns.patch,
    samePath: (a, b) => a === b,
    sessionMeta: {
      folderSessions: () => hns.state.sessions,
      archivedSessions: () => [],
      isPinned: () => false,
      isArchived: () => false,
      sessionLabel: (item) => (item && (item.title || item.sessionId)) || '',
    },
    convCache: hns.convCache,
    switchWindowSession: async () => {},
    sessionDrag: {
      start: () => {},
      finish: () => {
        finishedCount += 1
      },
    },
    sessionMenuItems: () => [],
    isDeletedWorkspacePath: () => false,
    isSubagentSession: () => false,
    runtime,
  })

  const renderTabs = () => {
    reactStub.resetCursor()
    return SessionTabs({ win: hns.windowById('w1') })
  }

  let tree = renderTabs()
  let dropup = collectVnodes(tree, (n) => n.props && n.props['data-fm-tabs-dropup'] === 'other')[0]
  assert.ok(dropup, 'dropup should mount when openMenu=other')
  const dragBtn = collectVnodes(dropup, (n) => n.props && typeof n.props.onDragStart === 'function')[0]
  dragBtn.props.onDragStart({
    clientX: 10,
    clientY: 20,
    dataTransfer: { setData() {} },
    preventDefault() {},
  })

  tree = renderTabs()
  dropup = collectVnodes(tree, (n) => n.props && n.props['data-fm-tabs-dropup'] === 'other')[0]
  assert.ok(dropup, 'dropup must remain mounted during drag')
  assert.equal(dropup.props.style.opacity, 0)
  assert.equal(dropup.props.style.pointerEvents, 'none')

  const dragBtnHidden = collectVnodes(dropup, (n) => n.props && typeof n.props.onDragEnd === 'function')[0]
  dragBtnHidden.props.onDragEnd({ clientX: 200, clientY: 200 })
  assert.equal(finishedCount, 1)

  tree = renderTabs()
  dropup = collectVnodes(tree, (n) => n.props && n.props['data-fm-tabs-dropup'] === 'other')[0]
  assert.equal(dropup, undefined, 'dropup closes cleanly after dragend')

  const appSource = await fsp.readFile(path.join(REPO_ROOT, 'src', 'app.js'), 'utf8')
  const dragStart = appSource.indexOf('function createSessionDragController()')
  assert.ok(dragStart >= 0)
  const dragBody = appSource.slice(dragStart, dragStart + 9000)
  assert.match(dragBody, /isSessionDragEvent/)
  assert.match(dragBody, /application\/x-fm-session/)
  assert.match(dragBody, /removeEventListener\(['"]blur['"]/)
})

test('session-menu & session-transfer-client: multi-unit archive/trash removes targeted unit without resetting surviving tabs', async () => {
  const hns = makeHarness([{ id: 'w1', path: 'D:/ws', ai: { sessionId: 's1' } }])
  const removed = []
  const stopped = []
  let resets = 0
  const runtime = {
    unitsOfWindow: () => [
      { id: 'u1', sessionId: 's1', ai: { following: false } },
      { id: 'u2', sessionId: 's2', ai: { following: true } },
    ],
    removeAiUnit: (uid) => removed.push(uid),
    allAiUnits: () => [{ id: 'u1', sessionId: 's1', ai: { following: false } }],
  }
  const menu = createSessionMenu({
    getState: hns.getState,
    patch: hns.patch,
    rpc: async (method, req) => {
      if (method === 'sessionArchive') return { archivedSessionIds: ['s2'] }
      if (method === 'sessionStop') {
        stopped.push(req.sessionId)
        return {}
      }
      return {}
    },
    samePath: (a, b) => a === b,
    sessionMeta: { isArchived: () => false, isPinned: () => false },
    sessionActions: { switchWindowSession: async () => {} },
    loadSessions: async () => {},
    resetWindowAi: () => {
      resets += 1
    },
    setTip: () => {},
    describeError: (e) => String(e),
    runtime,
  })
  await menu.archiveSessionItem({ sessionId: 's2' })
  assert.deepEqual(removed, ['u2'])
  assert.deepEqual(stopped, ['s2'])
  assert.equal(resets, 0, 'multi-unit window with surviving unit should not reset whole window')

  // Null runtime compatibility & sole-unit fallback
  const noRuntimeMenu = createSessionMenu({
    getState: hns.getState,
    patch: hns.patch,
    rpc: async () => ({ archivedSessionIds: ['s1'] }),
    samePath: (a, b) => a === b,
    sessionMeta: { isArchived: () => false, isPinned: () => false },
    sessionActions: { switchWindowSession: async () => {} },
    loadSessions: async () => {},
    resetWindowAi: () => {
      resets += 1
    },
    setTip: () => {},
    describeError: (e) => String(e),
  })
  await noRuntimeMenu.archiveSessionItem({ sessionId: 's1' })
  assert.equal(resets, 0, 'missing runtime exits cleanly without throwing')

  // Sole-unit window falls back to resetWindowAi
  const soleRuntime = {
    unitsOfWindow: () => [{ id: 'u1', sessionId: 's1', ai: { following: false } }],
    removeAiUnit: (uid) => removed.push(uid),
  }
  const soleMenu = createSessionMenu({
    getState: hns.getState,
    patch: hns.patch,
    rpc: async () => ({ archivedSessionIds: ['s1'] }),
    samePath: (a, b) => a === b,
    sessionMeta: { isArchived: () => false, isPinned: () => false },
    sessionActions: { switchWindowSession: async () => {} },
    loadSessions: async () => {},
    resetWindowAi: () => {
      resets += 1
    },
    setTip: () => {},
    describeError: (e) => String(e),
    runtime: soleRuntime,
  })
  await soleMenu.archiveSessionItem({ sessionId: 's1' })
  assert.equal(resets, 1, 'sole-unit archive calls resetWindowAi')

  // Transfer client multi-unit trash recovery
  const tRemoved = []
  let switches = 0
  const transfer = createSessionTransferClient({
    getState: () => ({
      windows: [{ id: 'w1', path: 'D:/ws', kind: 'folder' }],
      sessions: [
        { sessionId: 's1', cwd: 'D:/ws' },
        { sessionId: 's2', cwd: 'D:/ws' },
      ],
      fileOps: [],
    }),
    patch: () => {},
    rpc: async (method) => {
      if (method === 'sessionTrash') return { ok: true, done: [{ sessionId: 's2' }], failed: [] }
      return {}
    },
    folderSessions: () => [{ sessionId: 's1' }],
    switchWindowSession: async () => {
      switches += 1
    },
    runtime: {
      activeSessionOf: () => 's1',
      unitsOfWindow: () => [
        { id: 'u1', sessionId: 's1' },
        { id: 'u2', sessionId: 's2' },
      ],
      removeAiUnit: (uid) => tRemoved.push(uid),
    },
  })
  await transfer.trashSessions([{ sessionId: 's2', title: 'Two', workspacePath: 'D:/ws' }])
  assert.deepEqual(tRemoved, ['u2'])
  assert.equal(switches, 0, 'active surviving session should stay active when non-active unit is trashed')
  transfer.dispose()
})

test('options.js: out-of-order responses ignored & failed option rolls back projections/cache without clobbering sibling channel', async () => {
  const convObj = { projections: { values: { permissions: { currentValue: 'workspace-write' } } } }
  const cacheObj = { projections: { values: { permissions: { currentValue: 'workspace-write' } } } }
  const hns = makeHarness([
    {
      id: 'w1',
      path: 'D:/ws',
      ai: {
        sessionId: 's1',
        model: 'openai::gpt-5',
        effort: 'medium',
        optionsSynced: true,
        permission: 'workspace-write',
        permissionSynced: true,
        conv: convObj,
      },
    },
  ])
  hns.convCache.set('s1', cacheObj)

  const resolvers = []
  let shouldReject = false
  const opts = createAiOptions({
    getState: hns.getState,
    patch: hns.patch,
    patchWindowAi: hns.patchWindowAi,
    rpc: async (method, payload) => {
      if (method === 'sessionSelectModel') {
        if (shouldReject) throw new Error('model rejected')
        return new Promise((resolve) => {
          resolvers.push(() =>
            resolve({
              selected: {
                provider: payload.provider,
                model: payload.model,
                reasoningEffort: payload.reasoningEffort || '',
              },
            }),
          )
        })
      }
      if (method === 'permissionSet') return { current: payload.name }
      return {}
    },
    windowById: hns.windowById,
    localizedText: (x) => (typeof x === 'string' ? x : x && (x.zh || x.en || '')),
    setTip: () => {},
    describeError: (e) => String(e && e.message ? e.message : e),
    getConvCache: () => hns.convCache,
    sandboxOrder: ['workspace-write', 'full-access'],
    sandboxLabels: { 'workspace-write': '工作区', 'full-access': '完全' },
  })

  // Out-of-order: req1 (gpt-5->claude) vs req2 (claude->gpt-5)
  const req1 = opts.applyAiOption('w1', 'model', 'anthropic::claude')
  const req2 = opts.applyAiOption('w1', 'model', 'openai::gpt-5')
  // Resolve req2 first, then stale req1
  resolvers[1]()
  await req2
  resolvers[0]()
  await req1
  assert.equal(
    hns.windowById('w1').ai.model,
    'openai::gpt-5',
    'stale slower option response must not overwrite newer selection',
  )
  assert.equal(convObj.projections.values.modelSelection.next.model, 'gpt-5')

  // Concurrently switch permission to full-access, while model fails and rolls back
  shouldReject = true
  const permP = opts.applyAiOption('w1', 'permission', 'full-access')
  const failModelP = opts.applyAiOption('w1', 'model', 'anthropic::claude')
  await Promise.all([permP, failModelP])
  assert.equal(hns.windowById('w1').ai.model, 'openai::gpt-5', 'failed model change rolls back model')
  assert.equal(hns.windowById('w1').ai.effort, 'medium', 'failed model change rolls back effort')
  assert.equal(
    hns.windowById('w1').ai.permission,
    'full-access',
    'model rollback preserves concurrent permission change',
  )
  assert.equal(convObj.projections.values.modelSelection.next.model, 'gpt-5')
  assert.equal(cacheObj.projections.values.modelSelection.next.model, 'gpt-5')
  assert.equal(convObj.projections.values.permissions.currentValue, 'full-access')
})

let passed = 0
for (const entry of cases) {
  await entry.fn()
  passed += 1
  console.log('  PASS  ' + entry.name)
}
console.log(`\n[wm-ai-p1c-ai-transport.unit] PASS ${passed}/${cases.length} cases`)

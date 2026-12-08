/**
 * Composer queue / steer / pending smoke test — run with
 * `node test/composer-state.smoke.mjs`.
 *
 * These modules are plain ESM with injected deps, so the test exercises the
 * real composer and polling factories without React or a browser. Frame shapes
 * follow the documented ones in test/conversation.smoke.mjs; the echo id is the
 * Host's `source.rpcId` (same value the client minted and sent as requestId).
 */
import { strict as assert } from 'node:assert'
import { createComposer, createQueueActionAdapter, resolvePromptMode } from '../src/ai/composer.js'
import {
  PENDING_KEY_PREFIX,
  applyQueueSnapshot,
  createPendingEntry,
  normalizeQueue,
  pendingLabel,
  pendingRowKey,
  settlePendingEntries,
} from '../src/ai/pending.js'
import { collectUserEchoRequestIds, createPolling, userEchoRequestId } from '../src/ai/polling.js'

let checks = 0
function ok(label, value) {
  checks += 1
  if (!value) throw new Error('FAILED: ' + label)
  console.log('  ok  ' + label)
}
function eq(label, actual, expected) {
  try {
    assert.deepEqual(actual, expected)
  } catch (error) {
    throw new Error('FAILED: ' + label + '\n' + error.message)
  }
  checks += 1
  console.log('  ok  ' + label)
}

/* --------------------------------------------------------------------- */
/* pure helpers                                                          */
/* --------------------------------------------------------------------- */

eq('pending key prefix is part of the contract', PENDING_KEY_PREFIX, 'pending:')
eq('pending key is requestId-derived', pendingRowKey('req-1'), 'pending:req-1')
ok('different requestIds produce different keys', pendingRowKey('req-1') !== pendingRowKey('req-2'))

eq('idle sends default to queue', resolvePromptMode({ busy: false, preferred: 'steer' }), 'queue')
eq('running + queue preference stays queue', resolvePromptMode({ busy: true, preferred: 'queue' }), 'queue')
eq('running + steer preference sends steer', resolvePromptMode({ busy: true, preferred: 'steer' }), 'steer')
eq('unknown preference falls back to queue', resolvePromptMode({ busy: true, preferred: 'now' }), 'queue')

const steering = createPendingEntry({
  requestId: 'req-1',
  sessionId: 's1',
  text: '打断一下',
  mode: 'steer',
  busy: true,
  now: 100,
})
eq('pending entry carries the pending key', steering.key, 'pending:req-1')
eq('running steer pending placement is steering', steering.placement, 'steering')
eq('pending starts unaccepted', steering.accepted, false)
eq('pending label before acceptance', pendingLabel(steering), '发送中…')
eq('queued pending label', pendingLabel(Object.assign({}, steering, { accepted: true, placement: 'queued' })), '排队中')
eq('steering pending label', pendingLabel(Object.assign({}, steering, { accepted: true })), '插话中')
eq('transcript pending label', pendingLabel(createPendingEntry({ requestId: 'req-2', text: 'hi' })), '发送中…')
eq(
  'accepted transcript pending label',
  pendingLabel(Object.assign(createPendingEntry({ requestId: 'req-2', text: 'hi' }), { accepted: true })),
  '已发送，等待回显',
)

const pending = [
  steering,
  createPendingEntry({ requestId: 'req-2', sessionId: 's1', text: '排队', mode: 'queue', busy: true }),
]
ok('empty echo set keeps the same pending array', settlePendingEntries(pending, new Set()) === pending)
ok('empty echo array keeps the same pending array', settlePendingEntries(pending, []) === pending)
const settled = settlePendingEntries(pending, new Set(['req-1']))
eq(
  'echo removes only the matching pending row',
  settled.map((entry) => entry.requestId),
  ['req-2'],
)
ok('echo produces a new array for a store patch', settled !== pending)
eq(
  'string echo id is accepted',
  settlePendingEntries(pending, 'req-2').map((entry) => entry.requestId),
  ['req-1'],
)

const queueSnapshot = [{ id: 'm1', placement: 'queued', rpcId: 'req-1' }]
const applied = applyQueueSnapshot(pending, queueSnapshot)
eq('queue snapshot attaches the Host item id', applied[0].queueItemId, 'm1')
eq('queue snapshot marks the prompt accepted', applied[0].accepted, true)
eq('queue snapshot keeps the Host placement', applied[0].placement, 'queued')
ok('queue snapshot leaves unrelated pending rows untouched', applied[1] === pending[1])
ok('empty queue snapshot keeps the same pending array', applyQueueSnapshot(pending, []) === pending)
ok('null queue snapshot keeps the same pending array', applyQueueSnapshot(pending, null) === pending)
eq('normalizeQueue tolerates null', normalizeQueue(null), [])
eq('normalizeQueue drops non-objects', normalizeQueue([null, 1, { id: 'm1' }]).length, 1)

const defaultAdapter = createQueueActionAdapter()
ok('queue adapter is unsupported by default', defaultAdapter.supported === false)
let adapterRpcCalls = 0
const blockedAdapter = createQueueActionAdapter({
  hasHostAction: false,
  rpc: async () => {
    adapterRpcCalls += 1
    return { accepted: true }
  },
})
const withdrawBlocked = await blockedAdapter.withdraw({ sessionId: 's1', itemId: 'm1' })
eq('withdraw is blocked when the Host bridge has no action', withdrawBlocked, {
  ok: false,
  supported: false,
  blocked: true,
  action: 'withdraw',
  reason: 'host-action-unavailable',
})
const sendNowBlocked = await blockedAdapter.sendNow({ sessionId: 's1', itemId: 'm1' })
ok('send-now is blocked too', sendNowBlocked.blocked === true && sendNowBlocked.ok === false)
eq('blocked queue actions never call a made-up endpoint', adapterRpcCalls, 0)

const adapterCalls = []
const futureAdapter = createQueueActionAdapter({
  hasHostAction: true,
  rpc: async (action, body) => {
    adapterCalls.push({ action, body })
    return { accepted: true }
  },
})
await futureAdapter.withdraw({ sessionId: 's1', itemId: 'm1' })
await futureAdapter.sendNow({ sessionId: 's1', itemId: 'm2' })
eq('future withdraw maps to QueueAction remove', adapterCalls[0].body.action, { kind: 'remove' })
eq('future send-now maps to QueueAction steer', adapterCalls[1].body.action, { kind: 'steer' })

/* --------------------------------------------------------------------- */
/* echo id extraction                                                    */
/* --------------------------------------------------------------------- */

const userEcho = {
  type: 'user/message',
  seq: 7,
  data: {
    source: { kind: 'user', rpcId: 'req-1' },
    content: [{ type: 'text', text: 'hello' }],
  },
}
eq('echo requestId comes from source.rpcId', userEchoRequestId(userEcho), 'req-1')
eq(
  'runtime context is not a user echo',
  userEchoRequestId({ type: 'user/message', data: { source: { kind: 'runtime' } } }),
  '',
)
eq('assistant events are not user echoes', userEchoRequestId({ type: 'assistant/message', data: {} }), '')
eq(
  'user source without rpcId is ignored',
  userEchoRequestId({ type: 'user/message', data: { source: { kind: 'user' } } }),
  '',
)

const collected = collectUserEchoRequestIds([
  { type: 'event', event: userEcho },
  { type: 'event', event: { type: 'assistant/message', seq: 8, data: {} } },
  {
    type: 'snapshot',
    records: [
      {
        type: 'event',
        event: Object.assign({}, userEcho, {
          seq: 9,
          data: Object.assign({}, userEcho.data, { source: { kind: 'user', rpcId: 'req-2' } }),
        }),
      },
    ],
  },
])
eq('echo ids are collected from events and snapshot records', Array.from(collected).sort(), ['req-1', 'req-2'])

/* --------------------------------------------------------------------- */
/* composer: sending                                                     */
/* --------------------------------------------------------------------- */

function createHarness(options = {}) {
  const state = {
    windows: [
      {
        id: 'w1',
        path: 'D:\\work',
        input: options.input === undefined ? '' : options.input,
        ai: {
          sessionId: options.sessionId === undefined ? 's1' : options.sessionId,
          busy: Boolean(options.busy),
          following: Boolean(options.sessionId !== null),
          cursor: 0,
          conv: null,
          references: Array.isArray(options.references) ? options.references.slice() : [],
        },
      },
    ],
  }
  const rpcCalls = []
  const tips = []
  const handlers = {
    sessionPrompt: async () => ({ accepted: true }),
    sessionCreate: async () => ({ sessionId: 's-new' }),
    sessionFollow: async () => ({ ok: true }),
    sessionState: async () => ({ cursor: 0, active: true, running: false, queue: [], pendingInput: [] }),
  }
  function onRpc(action, handler) {
    handlers[action] = handler
  }
  async function rpc(action, body) {
    rpcCalls.push({ action, body })
    const handler = handlers[action]
    if (!handler) throw new Error('unexpected rpc ' + action)
    return handler(body)
  }
  function windowById(id) {
    return state.windows.find((win) => win.id === id) || null
  }
  function patchWindow(id, next) {
    const index = state.windows.findIndex((win) => win.id === id)
    if (index < 0) return
    state.windows[index] = Object.assign({}, state.windows[index], next)
  }
  function patchWindowAi(id, patchAi) {
    const win = windowById(id)
    if (!win) return
    patchWindow(id, { ai: Object.assign({}, win.ai, patchAi) })
  }
  const polling = {
    started: 0,
    directStarted: 0,
    start() {
      this.started += 1
    },
    startDirect() {
      this.directStarted += 1
    },
    async drain() {},
    async refreshQueue() {
      return null
    },
  }
  let requestCounter = 0
  const composer = createComposer({
    getState: () => state,
    rpc,
    windowById,
    patchWindow,
    patchWindowAi,
    createConversation: (sessionId) => ({
      sessionId,
      rows: [],
      tools: {},
      live: null,
      cursor: 0,
      seq: 0,
      hasMore: false,
    }),
    polling,
    loadSessions: async () => [],
    loadWorkspaces: async () => [],
    aiOptions: { applyPendingAiOptions: async () => {} },
    ensureWorkspaceFor: async () => 'ws1',
    setTip: (text) => tips.push(text),
    describeError: (error) => String((error && error.message) || error),
    debugLog: () => {},
    newRequestId:
      options.newRequestId ||
      (() => {
        requestCounter += 1
        return 'req-' + requestCounter
      }),
  })
  return { state, windowById, patchWindow, patchWindowAi, rpcCalls, tips, polling, composer, onRpc }
}

const queueHarness = createHarness({ input: 'hello', busy: false })
let pendingAtPrompt = null
queueHarness.onRpc('sessionPrompt', async (body) => {
  pendingAtPrompt = (queueHarness.windowById('w1').ai.pending || []).slice()
  return { accepted: true }
})
await queueHarness.composer.submitWindowInput('w1')
const queuePrompt = queueHarness.rpcCalls.find((call) => call.action === 'sessionPrompt')
ok('a prompt was sent', Boolean(queuePrompt))
eq('default send uses mode queue', queuePrompt.body.mode, 'queue')
eq('the same minted requestId goes on the wire', queuePrompt.body.requestId, 'req-1')
ok(
  'pending row is constructed before the prompt echo',
  Array.isArray(pendingAtPrompt) && pendingAtPrompt.some((entry) => entry.key === 'pending:req-1'),
)
eq('prompt content carries the typed text', queuePrompt.body.content, [{ type: 'text', text: 'hello' }])
eq('pending row stays until an echo retires it', queueHarness.windowById('w1').ai.pending.length, 1)
eq('prompt acceptance is recorded on the pending row', queueHarness.windowById('w1').ai.pending[0].accepted, true)
eq('input is cleared after send', queueHarness.windowById('w1').input, '')

const steerHarness = createHarness({ input: 'interrupt', busy: true })
steerHarness.windowById('w1').ai.sendMode = 'steer'
await steerHarness.composer.submitWindowInput('w1')
const steerPrompt = steerHarness.rpcCalls.find((call) => call.action === 'sessionPrompt')
eq('running send with steer preference uses mode steer', steerPrompt.body.mode, 'steer')
eq('steer pending row is labelled as steering', steerHarness.windowById('w1').ai.pending[0].placement, 'steering')

const queuedWhileBusy = createHarness({ input: 'later', busy: true })
await queuedWhileBusy.composer.submitWindowInput('w1')
eq(
  'running send without a preference stays queue',
  queuedWhileBusy.rpcCalls.find((call) => call.action === 'sessionPrompt').body.mode,
  'queue',
)
eq('queue pending row is labelled queued', queuedWhileBusy.windowById('w1').ai.pending[0].placement, 'queued')

const idleSteer = createHarness({ input: 'idle steer', busy: false })
idleSteer.windowById('w1').ai.sendMode = 'steer'
await idleSteer.composer.submitWindowInput('w1')
eq(
  'steer preference is ignored while idle',
  idleSteer.rpcCalls.find((call) => call.action === 'sessionPrompt').body.mode,
  'queue',
)

const failHarness = createHarness({ input: 'boom', busy: true })
failHarness.onRpc('sessionPrompt', async () => {
  throw new Error('host down')
})
await failHarness.composer.submitWindowInput('w1')
eq('failed send clears the pending row', failHarness.windowById('w1').ai.pending.length, 0)
ok('failed send surfaces the host error', String(failHarness.windowById('w1').ai.error).includes('host down'))
ok('failed send keeps a running turn running', failHarness.windowById('w1').ai.busy === true)
eq('failed send restores the typed text', failHarness.windowById('w1').input, 'boom')

const newSessionHarness = createHarness({ input: 'first message', sessionId: null })
let pendingAtNewPrompt = null
newSessionHarness.onRpc('sessionPrompt', async () => {
  pendingAtNewPrompt = (newSessionHarness.windowById('w1').ai.pending || []).slice()
  return { accepted: true }
})
await newSessionHarness.composer.submitWindowInput('w1')
eq(
  'new session is created once',
  newSessionHarness.rpcCalls.filter((call) => call.action === 'sessionCreate').length,
  1,
)
ok('pending row exists for the new session', Boolean(pendingAtNewPrompt) && pendingAtNewPrompt.length === 1)
eq('pending row is attached to the created session before prompt', pendingAtNewPrompt[0].sessionId, 's-new')
eq(
  'new session prompt uses the minted requestId',
  newSessionHarness.rpcCalls.find((call) => call.action === 'sessionPrompt').body.requestId,
  'req-1',
)

const modeHarness = createHarness({})
modeHarness.composer.setSendMode('w1', 'steer')
eq('setSendMode stores the preference', modeHarness.windowById('w1').ai.sendMode, 'steer')
modeHarness.composer.setSendMode('w1', 'nonsense')
eq('setSendMode normalises to queue', modeHarness.windowById('w1').ai.sendMode, 'queue')

/* --------------------------------------------------------------------- */
/* composer: blocked queue actions                                       */
/* --------------------------------------------------------------------- */

const queueActionHarness = createHarness({})
queueActionHarness.windowById('w1').ai.queue = [{ id: 'm1', placement: 'queued', rpcId: 'other' }]
const withdrawResult = await queueActionHarness.composer.withdrawQueued('w1', 'm1')
ok('withdrawQueued reports blocked', withdrawResult.blocked === true && withdrawResult.ok === false)
eq(
  'withdrawQueued does not invent an RPC',
  queueActionHarness.rpcCalls.filter((call) => call.action === 'sessionUpdateQueue').length,
  0,
)
ok(
  'withdrawQueued tells the user why',
  queueActionHarness.tips.some((tip) => tip.includes('宿主')),
)
eq('blocked withdraw leaves the queue untouched', queueActionHarness.windowById('w1').ai.queue.length, 1)
const sendNowResult = await queueActionHarness.composer.sendQueuedNow('w1', 'm1')
ok('sendQueuedNow reports blocked', sendNowResult.blocked === true)

/* --------------------------------------------------------------------- */
/* polling: echo reconciliation                                          */
/* --------------------------------------------------------------------- */

function createPollingHarness(options = {}) {
  const conv = {
    sessionId: 's1',
    rows: [],
    tools: {},
    live: null,
    cursor: 0,
    seq: 0,
    hasMore: false,
  }
  const state = {
    windows: [
      {
        id: 'w1',
        input: '',
        ai: {
          sessionId: 's1',
          busy: true,
          following: true,
          cursor: 0,
          conv,
          pending:
            options.pending === undefined
              ? [
                  createPendingEntry({
                    requestId: 'req-1',
                    sessionId: 's1',
                    text: 'hello',
                    mode: 'queue',
                    busy: true,
                  }),
                ]
              : options.pending,
        },
      },
    ],
  }
  const rpcCalls = []
  const handlers = {
    sessionDrain: async () => options.batch || { frames: [], cursor: 0 },
    sessionState: async () => ({
      cursor: 0,
      active: true,
      running: true,
      queue: options.queue === undefined ? null : options.queue,
      pendingInput: [],
    }),
    sessionEvents: async () => ({ records: options.records || [] }),
  }
  async function rpc(action, body) {
    rpcCalls.push({ action, body })
    const handler = handlers[action]
    if (!handler) throw new Error('unexpected rpc ' + action)
    return handler(body)
  }
  function windowById(id) {
    return state.windows.find((win) => win.id === id) || null
  }
  function patchWindow(id, next) {
    const index = state.windows.findIndex((win) => win.id === id)
    if (index < 0) return
    state.windows[index] = Object.assign({}, state.windows[index], next)
  }
  function patchWindowAi(id, patchAi) {
    const win = windowById(id)
    if (!win) return
    patchWindow(id, { ai: Object.assign({}, win.ai, patchAi) })
  }
  function applyEvent(target, event) {
    if (!event || event.type !== 'user/message') return
    const source = event.data && event.data.source
    if (!source || source.kind !== 'user') return
    const content = Array.isArray(event.data.content) ? event.data.content : []
    target.rows.push({
      kind: 'user',
      key: 'seq:' + event.seq,
      seq: event.seq,
      text: content.map((block) => String(block.text || '')).join(''),
    })
  }
  function applyFrame(target, frame) {
    if (!frame) return
    if (frame.type === 'event') {
      applyEvent(target, frame.event)
      return
    }
    if (frame.type === 'snapshot') {
      target.rows = []
      target.cursor = Number(frame.cursor) || 0
      for (const record of frame.records || []) applyEvent(target, record.event || record)
    }
  }
  const polling = createPolling({
    getState: () => state,
    rpc,
    windowById,
    patchWindow,
    patchWindowAi,
    applyEvent,
    applyFrame,
    createConversation: (sessionId) => ({
      sessionId,
      rows: [],
      tools: {},
      live: null,
      cursor: 0,
      seq: 0,
      hasMore: false,
    }),
    convCache: new Map(),
    syncSessionOptions: async () => {},
    scrollFlowToUserMessage: () => {},
    scrollFlowToEnd: () => {},
    loadSessions: async () => [],
    describeError: (error) => String((error && error.message) || error),
  })
  return { state, windowById, patchWindow, patchWindowAi, rpcCalls, polling }
}

const echoFrame = {
  type: 'event',
  event: {
    type: 'user/message',
    seq: 7,
    time: 1000,
    data: {
      source: { kind: 'user', rpcId: 'req-1' },
      content: [{ type: 'text', text: 'hello' }],
    },
  },
}
const echoHarness = createPollingHarness({ batch: { frames: [echoFrame], cursor: 1 } })
await echoHarness.polling.drain('w1')
const echoAi = echoHarness.windowById('w1').ai
eq('echo removes the optimistic pending row', echoAi.pending.length, 0)
eq('echo leaves exactly one user row', echoAi.conv.rows.filter((row) => row.kind === 'user' && row.seq === 7).length, 1)
ok(
  'the transcript never gains a pending-keyed row',
  !echoAi.conv.rows.some((row) => String(row.key).startsWith('pending:')),
)
const mixedPending = createPollingHarness({
  pending: [
    createPendingEntry({ requestId: 'req-1', sessionId: 's1', text: 'a', mode: 'queue', busy: true }),
    createPendingEntry({ requestId: 'req-9', sessionId: 's1', text: 'b', mode: 'queue', busy: true }),
  ],
  batch: { frames: [echoFrame], cursor: 1 },
})
await mixedPending.polling.drain('w1')
eq(
  'only the echoed requestId is retired',
  mixedPending.windowById('w1').ai.pending.map((entry) => entry.requestId),
  ['req-9'],
)

const snapshotFrame = {
  type: 'snapshot',
  cursor: 3,
  records: [
    {
      type: 'event',
      event: {
        type: 'user/message',
        seq: 8,
        data: {
          source: { kind: 'user', rpcId: 'req-1' },
          content: [{ type: 'text', text: 'hello' }],
        },
      },
    },
  ],
}
const snapshotHarness = createPollingHarness({ batch: { frames: [snapshotFrame], cursor: 3 } })
await snapshotHarness.polling.drain('w1')
eq('snapshot records also retire the pending row', snapshotHarness.windowById('w1').ai.pending.length, 0)

const queueStateHarness = createPollingHarness({
  queue: [{ id: 'm9', placement: 'steering', rpcId: 'req-1', content: [{ type: 'text', text: 'hello' }] }],
})
const stateSnapshot = await queueStateHarness.polling.refreshQueue('w1', 's1')
ok('refreshQueue returns the Host state', Boolean(stateSnapshot))
const queuedAi = queueStateHarness.windowById('w1').ai
eq('refreshQueue stores the queue snapshot', queuedAi.queue.length, 1)
eq('refreshQueue tags the queue with its session', queuedAi.queueSessionId, 's1')
eq('queue snapshot attaches the Host item id', queuedAi.pending[0].queueItemId, 'm9')
eq('queue snapshot updates the pending placement', queuedAi.pending[0].placement, 'steering')
eq('queue snapshot marks the pending row accepted', queuedAi.pending[0].accepted, true)
eq(
  'refreshQueue asks the Host state action',
  queueStateHarness.rpcCalls.filter((call) => call.action === 'sessionState').length,
  1,
)

const noQueueHarness = createPollingHarness({ queue: null })
const noQueueSnapshot = await noQueueHarness.polling.refreshQueue('w1', 's1')
ok('null queue is returned as-is', Boolean(noQueueSnapshot))
eq('a cold session (null queue) clears the queue dock', noQueueHarness.windowById('w1').ai.queue, [])
eq('a cold session queue is tagged to the session', noQueueHarness.windowById('w1').ai.queueSessionId, 's1')
eq('null queue does not wipe the pending row', noQueueHarness.windowById('w1').ai.pending.length, 1)

console.log('\ncomposer state smoke: ' + checks + ' checks passed')

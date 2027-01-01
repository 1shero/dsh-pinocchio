/**
 * Queue bridge smoke test — run with `node test/queue-bridge.smoke.mjs`.
 *
 * The Host half now exposes `sessionUpdateQueue`, forwarding to the real
 * `sessionController.updateQueue` service (`SessionUpdateQueueRequest`:
 * `{ sessionId, itemId, action: { kind: 'remove' | 'steer' } }`). The composer
 * maps withdraw → remove and send-now → steer.
 *
 * Covered here: parameter shape, success, unavailable Host, Host/Remote error,
 * an unacknowledged reply, the capability gate, and the composer wiring.
 * No browser, React or Playwright is involved.
 */
import { strict as assert } from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { readFile } from 'node:fs/promises'
import { createComposer, createQueueActionAdapter } from '../src/ai/composer.js'

// index.js resolves its data directory at import time. Point it at a throwaway
// directory so activating the Host half never writes the real plugin log.
process.env.LOCALAPPDATA = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-queue-bridge-'))
const { QUEUE_ACTIONS, apply, normalizeQueueUpdate, runSessionUpdateQueue } = await import('../index.js')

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

const WITHDRAW = { sessionId: 's1', itemId: 'm1', action: { kind: 'remove' } }
const SEND_NOW = { sessionId: 's1', itemId: 'm1', action: { kind: 'steer' } }
const EDIT_ITEM = {
  sessionId: 's1',
  itemId: 'm1',
  action: { kind: 'edit', content: [{ type: 'text', text: 'updated' }] },
}

/* --------------------------------------------------------------------- */
/* host RPC: parameter shape                                             */
/* --------------------------------------------------------------------- */

eq('QueueAction vocabulary is remove | steer | edit', QUEUE_ACTIONS.slice(), ['remove', 'steer', 'edit'])

eq('withdraw normalizes to the real SessionUpdateQueueRequest shape', normalizeQueueUpdate(WITHDRAW), {
  ok: true,
  request: { sessionId: 's1', itemId: 'm1', action: { kind: 'remove' } },
})
eq('send-now normalizes to QueueAction steer', normalizeQueueUpdate(SEND_NOW).request.action, { kind: 'steer' })
eq('edit normalizes to QueueAction edit with content blocks', normalizeQueueUpdate(EDIT_ITEM), {
  ok: true,
  request: EDIT_ITEM,
})
eq(
  'edit accepts text shorthand and normalizes to content blocks',
  normalizeQueueUpdate({ sessionId: 's1', itemId: 'm1', action: { kind: 'edit', text: 'hello' } }).request.action,
  { kind: 'edit', content: [{ type: 'text', text: 'hello' }] },
)
eq(
  'ids are trimmed before they reach the Host',
  normalizeQueueUpdate({ sessionId: ' s1 ', itemId: ' m1 ', action: { kind: 'remove' } }).request,
  { sessionId: 's1', itemId: 'm1', action: { kind: 'remove' } },
)

const missingTarget = normalizeQueueUpdate({ sessionId: 's1', action: { kind: 'remove' } })
eq('a missing itemId is rejected before the Host', missingTarget.ok, false)
eq('a missing itemId reports BAD_REQUEST', missingTarget.code, 'BAD_REQUEST')
ok('a rejected request carries an explicit error', missingTarget.error.includes('itemId'))

const emptyEdit = normalizeQueueUpdate({ sessionId: 's1', itemId: 'm1', action: { kind: 'edit' } })
eq('QueueAction edit without text is rejected', emptyEdit.ok, false)
eq('an invalid edit reports INVALID_QUEUE_ACTION', emptyEdit.code, 'INVALID_QUEUE_ACTION')
const unknownAction = normalizeQueueUpdate({ sessionId: 's1', itemId: 'm1', action: { kind: 'bogus' } })
eq('an unsupported QueueAction reports INVALID_QUEUE_ACTION', unknownAction.code, 'INVALID_QUEUE_ACTION')
ok(
  'the rejection names the accepted actions',
  unknownAction.error.includes('remove') &&
    unknownAction.error.includes('steer') &&
    unknownAction.error.includes('edit'),
)
eq(
  'a string action is not accepted as a QueueAction',
  normalizeQueueUpdate({ sessionId: 's1', itemId: 'm1', action: 'remove' }).code,
  'INVALID_QUEUE_ACTION',
)
eq('a non-object payload is rejected', normalizeQueueUpdate(null).code, 'BAD_REQUEST')

/* --------------------------------------------------------------------- */
/* host RPC: success / unavailable / error                               */
/* --------------------------------------------------------------------- */

const hostCalls = []
const hostApi = {
  async updateQueue(request) {
    hostCalls.push(request)
    return { accepted: true }
  },
}
const hostSuccess = await runSessionUpdateQueue(hostApi, WITHDRAW)
eq('the Host service receives exactly the normalized request', hostCalls, [WITHDRAW])
eq('Host success is reported only with the accepted acknowledgement', hostSuccess, {
  ok: true,
  available: true,
  blocked: false,
  accepted: true,
  action: 'remove',
  sessionId: 's1',
  itemId: 'm1',
})
await runSessionUpdateQueue(hostApi, SEND_NOW)
eq('send-now forwards QueueAction steer', hostCalls[1].action, { kind: 'steer' })

const unavailable = await runSessionUpdateQueue(null, WITHDRAW)
eq('an unavailable Host service is blocked, not successful', unavailable, {
  ok: false,
  available: false,
  blocked: true,
  reason: 'host-action-unavailable',
  error: 'Host 未组合 sessionController.updateQueue',
})
const missingMethod = await runSessionUpdateQueue({}, WITHDRAW)
ok('a sessionController without updateQueue is blocked', missingMethod.blocked === true && missingMethod.ok === false)

const failingApi = {
  async updateQueue() {
    throw Object.assign(new Error('queued item is no longer pending'), { code: 'session/queue-item-not-found' })
  },
}
const hostError = await runSessionUpdateQueue(failingApi, WITHDRAW)
eq('a Host error keeps the stable Remote code', hostError.code, 'session/queue-item-not-found')
eq('a Host error keeps the Host message', hostError.error, 'queued item is no longer pending')
ok(
  'a Host error is neither success nor blocked',
  hostError.ok === false && hostError.blocked === false && hostError.available === true,
)

const unacknowledged = await runSessionUpdateQueue({ async updateQueue() {} }, WITHDRAW)
eq('an unacknowledged Host call is not reported as success', unacknowledged.ok, false)
eq('an unacknowledged Host call has its own code', unacknowledged.code, 'QUEUE_NOT_ACKNOWLEDGED')

/* --------------------------------------------------------------------- */
/* composer adapter: parameter shape / success                           */
/* --------------------------------------------------------------------- */

const adapterCalls = []
const adapter = createQueueActionAdapter({
  hasHostAction: true,
  rpc: async (action, body) => {
    adapterCalls.push({ action, body })
    return { ok: true, available: true, accepted: true }
  },
})
eq('the adapter is supported when the Host action exists', adapter.supported, true)
const adapterWithdraw = await adapter.withdraw({ sessionId: 's1', itemId: 'm1' })
eq('withdraw calls the real sessionUpdateQueue RPC', adapterCalls[0].action, 'sessionUpdateQueue')
eq('withdraw sends the Host parameter shape', adapterCalls[0].body, {
  sessionId: 's1',
  itemId: 'm1',
  action: { kind: 'remove' },
})
eq('adapter success requires the Host acknowledgement', adapterWithdraw, {
  ok: true,
  supported: true,
  blocked: false,
  action: 'withdraw',
  accepted: true,
})
const adapterSendNow = await adapter.sendNow({ sessionId: 's1', itemId: 'm1' })
eq('send-now maps to QueueAction steer', adapterCalls[1].body.action, { kind: 'steer' })
eq('send-now reports success only after the acknowledgement', adapterSendNow.ok, true)

/* --------------------------------------------------------------------- */
/* composer adapter: unavailable / blocked / errors                      */
/* --------------------------------------------------------------------- */

let inventedCalls = 0
const blockedAdapter = createQueueActionAdapter({
  hasHostAction: false,
  rpc: async () => {
    inventedCalls += 1
    return { accepted: true }
  },
})
eq('a missing Host action is unsupported', blockedAdapter.supported, false)
const blockedWithdraw = await blockedAdapter.withdraw({ sessionId: 's1', itemId: 'm1' })
eq('a missing Host action stays blocked', blockedWithdraw, {
  ok: false,
  supported: false,
  blocked: true,
  action: 'withdraw',
  reason: 'host-action-unavailable',
})
eq('a blocked action never calls a made-up endpoint', inventedCalls, 0)

let capable = false
const predicateCalls = []
const predicateAdapter = createQueueActionAdapter({
  hasHostAction: () => capable,
  rpc: async (action, body) => {
    predicateCalls.push({ action, body })
    return { accepted: true }
  },
})
eq('a capability predicate starts unsupported', predicateAdapter.supported, false)
const beforeCapability = await predicateAdapter.withdraw({ sessionId: 's1', itemId: 'm1' })
ok('a capability predicate blocks before the Host reports the action', beforeCapability.blocked === true)
eq('nothing is sent while the capability is false', predicateCalls.length, 0)
capable = true
eq('the capability predicate is re-checked for every action', predicateAdapter.supported, true)
const afterCapability = await predicateAdapter.withdraw({ sessionId: 's1', itemId: 'm1' })
ok('the same adapter uses the real RPC once the capability turns true', afterCapability.ok === true)
eq('the capability path calls sessionUpdateQueue', predicateCalls[0].action, 'sessionUpdateQueue')

const hostBlockedAdapter = createQueueActionAdapter({
  hasHostAction: true,
  rpc: async () => ({
    ok: false,
    available: false,
    blocked: true,
    reason: 'host-action-unavailable',
    error: 'Host 未组合 sessionController.updateQueue',
  }),
})
const hostBlocked = await hostBlockedAdapter.withdraw({ sessionId: 's1', itemId: 'm1' })
ok('a Host blocked result is not turned into success', hostBlocked.ok === false && hostBlocked.blocked === true)
eq('a Host blocked result keeps its reason', hostBlocked.reason, 'host-action-unavailable')

const silentAdapter = createQueueActionAdapter({
  hasHostAction: true,
  rpc: async () => ({}),
})
const silent = await silentAdapter.sendNow({ sessionId: 's1', itemId: 'm1' })
ok('an empty RPC reply is never reported as success', silent.ok === false && silent.blocked === false)
eq('an empty RPC reply has an explicit reason', silent.reason, 'host-not-acknowledged')

const throwingAdapter = createQueueActionAdapter({
  hasHostAction: true,
  rpc: async () => {
    throw new Error('session/steer-unavailable: current turn no longer accepts steering')
  },
})
const thrown = await throwingAdapter.sendNow({ sessionId: 's1', itemId: 'm1' })
eq('an RPC failure stays an explicit error', thrown.ok, false)
ok('an RPC failure keeps the message', thrown.error.includes('steer-unavailable'))

const missingTargetAdapter = createQueueActionAdapter({
  hasHostAction: true,
  rpc: async () => ({ accepted: true }),
})
const noItem = await missingTargetAdapter.withdraw({ sessionId: 's1' })
eq('a queue action without an item id is rejected', noItem.reason, 'missing-target')

/* --------------------------------------------------------------------- */
/* composer wiring                                                       */
/* --------------------------------------------------------------------- */

function createQueueHarness(options = {}) {
  const state = {
    windows: [
      {
        id: 'w1',
        path: 'D:\\work',
        input: '',
        ai: {
          sessionId: 's1',
          busy: true,
          references: [],
          pending: [],
          queue: [{ id: 'm1', placement: 'queued', rpcId: 'other' }],
          conv: null,
        },
      },
    ],
  }
  const rpcCalls = []
  const tips = []
  const queueRefreshes = []
  async function rpc(action, body) {
    rpcCalls.push({ action, body })
    if (action !== 'sessionUpdateQueue') throw new Error('unexpected rpc ' + action)
    if (options.hostError) throw new Error(options.hostError)
    if (options.hostResult) return options.hostResult
    return { ok: true, available: true, accepted: true }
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
  const composer = createComposer({
    getState: () => state,
    rpc,
    windowById,
    patchWindow,
    patchWindowAi,
    createConversation: (sessionId) => ({ sessionId, rows: [] }),
    polling: {
      start() {},
      startDirect() {},
      async drain() {},
      async refreshQueue(id, sessionId) {
        queueRefreshes.push({ id, sessionId })
      },
    },
    loadSessions: async () => [],
    loadWorkspaces: async () => [],
    aiOptions: { applyPendingAiOptions: async () => {} },
    ensureWorkspaceFor: async () => null,
    setTip: (text) => tips.push(text),
    describeError: (error) => String((error && error.message) || error),
    debugLog: () => {},
    newRequestId: () => 'req-1',
    queueAction: options.queueAction,
  })
  return { state, windowById, composer, rpcCalls, tips, queueRefreshes }
}

let queueCapability = false
const composerHarness = createQueueHarness({ queueAction: () => queueCapability })
const composerBlocked = await composerHarness.composer.withdrawQueued('w1', 'm1')
ok(
  'composer withdraw is blocked while the capability is false',
  composerBlocked.blocked === true && composerBlocked.ok === false,
)
eq('composer sends nothing while blocked', composerHarness.rpcCalls.length, 0)
ok(
  'the blocked composer action tells the user why',
  composerHarness.tips.some((tip) => tip.includes('宿主')),
)

queueCapability = true
const composerWithdraw = await composerHarness.composer.withdrawQueued('w1', 'm1')
eq('composer withdraw succeeds through the real RPC', composerWithdraw.ok, true)
eq('composer withdraw uses QueueAction remove', composerHarness.rpcCalls[0].body, {
  sessionId: 's1',
  itemId: 'm1',
  action: { kind: 'remove' },
})
eq('composer refreshes the queue after a Host acknowledgement', composerHarness.queueRefreshes, [
  { id: 'w1', sessionId: 's1' },
])
const composerSendNow = await composerHarness.composer.sendQueuedNow('w1', 'm1')
eq('send-now succeeds through the real Host steer RPC', composerSendNow.ok, true)
eq('send-now forwards QueueAction steer', composerHarness.rpcCalls[1].body, {
  sessionId: 's1',
  itemId: 'm1',
  action: { kind: 'steer' },
})
const composerEdit = await composerHarness.composer.editQueued('w1', 'm1', 'revised prompt')
eq('edit succeeds through the real Host edit RPC', composerEdit.ok, true)
eq('edit forwards QueueAction edit with content blocks', composerHarness.rpcCalls[2].body, {
  sessionId: 's1',
  itemId: 'm1',
  action: { kind: 'edit', content: [{ type: 'text', text: 'revised prompt' }] },
})

const composerErrorHarness = createQueueHarness({
  queueAction: true,
  hostError: 'session/steer-unavailable: current turn no longer accepts steering',
})
const composerError = await composerErrorHarness.composer.sendQueuedNow('w1', 'm1')
ok(
  'send-now surfaces Host steer errors without faking success',
  composerError.ok === false && composerError.blocked === false,
)
ok(
  'send-now error surfaces tip to user',
  composerErrorHarness.tips.some((tip) => tip.includes('steer-unavailable')) &&
    composerErrorHarness.rpcCalls.length === 1,
)

const composerHostBlockedHarness = createQueueHarness({
  queueAction: true,
  hostResult: {
    ok: false,
    available: false,
    blocked: true,
    reason: 'host-action-unavailable',
    error: 'Host 未组合 sessionController.updateQueue',
  },
})
const composerHostBlocked = await composerHostBlockedHarness.composer.withdrawQueued('w1', 'm1')
ok(
  'composer keeps a Host blocked reply blocked',
  composerHostBlocked.blocked === true && composerHostBlocked.ok === false,
)
ok(
  'composer explains the host-side blocked reply',
  composerHostBlockedHarness.tips.some((tip) => tip.includes('宿主')),
)

/* --------------------------------------------------------------------- */
/* Host RPC route: action dispatch                                       */
/* --------------------------------------------------------------------- */

/** Activate the Host half on a fake Cordis context and capture the RPC route. */
function createHostRpc(controller) {
  const routes = new Map()
  const ctx = {
    effect(run) {
      run()
    },
    get(name) {
      if (name === 'sessionController') return controller
      return null
    },
    inject() {},
    webServer: {
      register(route) {
        routes.set(route.path, route.handler)
        return () => {}
      },
      getOrigin() {
        return 'http://test.local'
      },
    },
  }
  apply(ctx)
  const handler = routes.get('/api/pinocchio/rpc')
  if (!handler) throw new Error('the Host RPC route did not register')
  return handler
}

/** POST one action through the real route handler and decode its envelope. */
async function callHostRpc(handler, action, payload) {
  const res = {
    status: 0,
    body: '',
    writeHead(status) {
      this.status = status
    },
    end(body) {
      this.body = body
    },
  }
  const req = {
    method: 'POST',
    headers: {},
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(JSON.stringify({ action, payload }), 'utf8')
    },
  }
  await handler(req, res, { principal: { kind: 'owner' } })
  return { status: res.status, envelope: JSON.parse(res.body) }
}

const rpcUpdateCalls = []
const hostRpc = createHostRpc({
  async updateQueue(request) {
    rpcUpdateCalls.push(request)
    return { accepted: true }
  },
})
const rpcSuccess = await callHostRpc(hostRpc, 'sessionUpdateQueue', WITHDRAW)
eq('the RPC route answers with an ok envelope', rpcSuccess.envelope.ok, true)
eq('the RPC forwards the exact QueueAction request', rpcUpdateCalls, [WITHDRAW])
eq('the RPC exposes the Host acknowledgement', rpcSuccess.envelope.value.accepted, true)
eq('the RPC success is marked available', rpcSuccess.envelope.value.available, true)

const rpcInfo = await callHostRpc(hostRpc, 'info', null)
eq('info advertises queueAction for a real Host action', rpcInfo.envelope.value.queueAction, true)

const rpcInvalid = await callHostRpc(hostRpc, 'sessionUpdateQueue', {
  ...WITHDRAW,
  action: { kind: 'edit' },
})
eq('the RPC rejects empty QueueAction edit before the Host', rpcInvalid.envelope.value.code, 'INVALID_QUEUE_ACTION')
eq('the rejected RPC never reaches the Host service', rpcUpdateCalls.length, 1)
const rpcEditOk = await callHostRpc(hostRpc, 'sessionUpdateQueue', EDIT_ITEM)
eq('the RPC forwards valid QueueAction edit to the Host', rpcEditOk.envelope.value.accepted, true)
eq('the Host receives normalized edit action', rpcUpdateCalls[1], EDIT_ITEM)

const rpcUnavailable = await callHostRpc(createHostRpc({}), 'sessionUpdateQueue', WITHDRAW)
eq('an uncomposed Host service yields a blocked RPC result', rpcUnavailable.envelope.value.blocked, true)
eq('the blocked RPC exposes no success', rpcUnavailable.envelope.value.ok, false)
const rpcUnavailableInfo = await callHostRpc(createHostRpc({}), 'info', null)
eq('info reports queueAction false when the service is missing', rpcUnavailableInfo.envelope.value.queueAction, false)

const rpcFailure = await callHostRpc(
  createHostRpc({
    async updateQueue() {
      throw Object.assign(new Error('queued item is no longer pending'), { code: 'session/queue-item-not-found' })
    },
  }),
  'sessionUpdateQueue',
  WITHDRAW,
)
eq('a Host error stays an explicit RPC value', rpcFailure.envelope.value.ok, false)
eq('the RPC error keeps the Remote code', rpcFailure.envelope.value.code, 'session/queue-item-not-found')

/* --------------------------------------------------------------------- */
/* static wiring guard: the app-side capability gate                     */
/* --------------------------------------------------------------------- */

// The client factory cannot be executed without a browser/React, so this one
// wiring check stays source-level; the Host RPC itself is exercised above.
const appSource = await readFile(new URL('../src/app.js', import.meta.url), 'utf8')
ok('app.js gates queueAction on the Host capability', appSource.includes('state.info.queueAction === true'))

/* --------------------------------------------------------------------- */
/* native queue lifecycle: same-session follow-up + stop retains queue   */
/* --------------------------------------------------------------------- */

{
  let hostQueue = []
  let reqSeq = 0
  const calls = []
  const state = {
    windows: [
      {
        id: 'w1',
        path: 'D:\\work',
        input: 'first turn',
        ai: {
          sessionId: 's1',
          busy: false,
          following: true,
          cursor: 0,
          conv: null,
          references: [],
          queue: [],
          queueSessionId: 's1',
          pending: [],
        },
      },
    ],
  }
  const windowById = (id) => state.windows.find((w) => w.id === id) || null
  const patchWindow = (id, next) => {
    const idx = state.windows.findIndex((w) => w.id === id)
    if (idx >= 0) state.windows[idx] = Object.assign({}, state.windows[idx], next)
  }
  const patchWindowAi = (id, patchAi) => {
    const w = windowById(id)
    if (w) patchWindow(id, { ai: Object.assign({}, w.ai, patchAi) })
  }
  const rpc = async (action, body) => {
    calls.push({ action, body })
    if (action === 'sessionPrompt') {
      if (body.requestId !== 'req-1') {
        hostQueue = hostQueue.concat([
          {
            id: 'm-' + body.requestId,
            placement: body.mode === 'steer' ? 'steering' : 'queued',
            rpcId: body.requestId,
            content: body.content,
          },
        ])
      }
      return { accepted: true }
    }
    if (action === 'sessionCancel') return { accepted: true }
    if (action === 'sessionUpdateQueue') {
      if (body.action.kind === 'edit') {
        hostQueue = hostQueue.map((item) =>
          item.id === body.itemId ? Object.assign({}, item, { content: body.action.content }) : item,
        )
      } else {
        hostQueue = hostQueue.filter((item) => item.id !== body.itemId)
      }
      return { ok: true, available: true, blocked: false, accepted: true }
    }
    return { ok: true }
  }
  const lifecycleComposer = createComposer({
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
    polling: {
      start() {},
      startDirect() {},
      async drain() {},
      async refreshQueue(id, sessionId) {
        patchWindowAi(id, { queue: hostQueue.slice(), queueSessionId: sessionId })
      },
    },
    loadSessions: async () => [],
    loadWorkspaces: async () => [],
    aiOptions: { applyPendingAiOptions: async () => {} },
    ensureWorkspaceFor: async () => 'ws1',
    setTip: () => {},
    describeError: (e) => String((e && e.message) || e),
    debugLog: () => {},
    newRequestId: () => 'req-' + ++reqSeq,
    queueAction: true,
  })

  await lifecycleComposer.submitWindowInput('w1')
  eq('turn 1 starts running', windowById('w1').ai.busy, true)
  // Submit a follow-up while busy on the SAME session: must hit Host sessionPrompt immediately!
  patchWindow('w1', { input: 'queued follow-up' })
  await lifecycleComposer.submitWindowInput('w1', { mode: 'queue' })
  const prompts = calls.filter((c) => c.action === 'sessionPrompt')
  eq('same-session follow-up reaches Host sessionPrompt immediately while busy', prompts.length, 2)
  eq(
    'follow-up enters Host queue with real itemId',
    windowById('w1').ai.queue.map((i) => i.id),
    ['m-req-2'],
  )

  // Stop the turn: Host keeps inbox, NO extra sessionPrompt is auto-sent.
  await lifecycleComposer.stopWindow('w1')
  eq(
    'stopWindow cancels via sessionCancel',
    calls.some((c) => c.action === 'sessionCancel'),
    true,
  )
  eq('stopWindow sets busy false', windowById('w1').ai.busy, false)
  eq('stopWindow does NOT auto-send queued items', calls.filter((c) => c.action === 'sessionPrompt').length, 2)
  eq(
    'queued item stays retained after stop',
    windowById('w1').ai.queue.map((i) => i.id),
    ['m-req-2'],
  )

  // Edit & Delete still work after stopping.
  const editRes = await lifecycleComposer.editQueued('w1', 'm-req-2', 'edited while stopped')
  eq('editQueued succeeds on retained item', editRes.ok, true)
  eq('edited text refreshed from Host', windowById('w1').ai.queue[0].content[0].text, 'edited while stopped')
  const rmRes = await lifecycleComposer.withdrawQueued('w1', 'm-req-2')
  eq('withdrawQueued succeeds on retained item', rmRes.ok, true)
  eq('withdrawn item removed from queue', windowById('w1').ai.queue.length, 0)
  ok(
    'withdrawn item pending echo is retired so QueueDock never resurrects it',
    !windowById('w1').ai.pending.some((p) => p.requestId === 'req-2'),
  )
}

console.log('\nqueue bridge smoke: ' + checks + ' checks passed')

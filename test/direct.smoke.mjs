/**
 * Direct `session/follow` transport smoke test — run with
 * `node test/direct.smoke.mjs`.
 *
 * The raw `$events` waterfall channel was removed (the AI panel mirrors the
 * native pending carrier instead), so this locks the remaining contract:
 * a same-origin `/api/remote.mux` socket opens one `session/follow` stream,
 * forwards snapshot/event/assistant-stream items, ignores other streams, and
 * reports fallback/reconnect status instead of throwing.
 *
 * No browser, Playwright, Host or GUI is used.
 */
import { strict as assert } from 'node:assert'
import { openDirectFollow } from '../src/ai/direct.js'

let checks = 0

function ok(label, value) {
  checks += 1
  if (!value) throw new Error('FAILED: ' + label)
  console.log('  ok  ' + label)
}

function eq(label, actual, expected) {
  checks += 1
  try {
    assert.deepEqual(actual, expected)
  } catch (error) {
    throw new Error(
      'FAILED: ' + label + '\n  actual:   ' + JSON.stringify(actual) + '\n  expected: ' + JSON.stringify(expected),
    )
  }
  console.log('  ok  ' + label)
}

function withGlobals(run) {
  const original = {
    WebSocket: globalThis.WebSocket,
    location: globalThis.location,
  }
  globalThis.location = { protocol: 'http:', host: '127.0.0.1:9999' }
  try {
    return run()
  } finally {
    if (original.WebSocket === undefined) delete globalThis.WebSocket
    else globalThis.WebSocket = original.WebSocket
    if (original.location === undefined) delete globalThis.location
    else globalThis.location = original.location
  }
}

function fakeWebSocket(instances) {
  return class FakeWebSocket {
    constructor(url) {
      this.url = url
      this.readyState = 1
      this.sent = []
      this.closed = false
      instances.push(this)
    }

    send(text) {
      this.sent.push(JSON.parse(text))
    }

    close() {
      this.closed = true
      this.readyState = 3
    }

    item(value) {
      if (typeof this.onmessage === 'function') {
        this.onmessage({ data: JSON.stringify({ type: 'item', streamId: this.streamId(), value }) })
      }
    }

    streamId() {
      const open = this.sent.find((frame) => frame && frame.type === 'open')
      return open ? open.streamId : ''
    }
  }
}

console.log('direct follow transport')

const instances = []
const statuses = []
const frames = []
const handle = withGlobals(() => {
  globalThis.WebSocket = fakeWebSocket(instances)
  return openDirectFollow({
    sessionId: 'session-abc',
    onFrames: (batch) => frames.push(...batch),
    onStatus: (status) => statuses.push(status.state),
  })
})

const socket = instances[0]
ok('opens the same-origin remote mux socket', Boolean(socket) && socket.url === 'ws://127.0.0.1:9999/api/remote.mux')
eq('reports connecting before the socket opens', statuses[0], 'connecting')
eq('one socket is opened', instances.length, 1)

socket.onopen()
eq('reports ready once the socket opens', statuses[statuses.length - 1], 'ready')
eq('opens exactly one follow stream', socket.sent.length, 1)
eq('follow request endpoint', socket.sent[0].endpoint, 'session/follow')
eq('follow request is scoped to the session', socket.sent[0].payload.args.request.address, {
  kind: 'session',
  sessionId: 'session-abc',
})
eq('follow request asks for an assistant stream', socket.sent[0].payload.args.request.assistantStream, true)
ok('follow stream id is non-empty', Boolean(socket.sent[0].streamId))

// A snapshot is forwarded to the caller; the follow timer is cleared.
socket.item({ type: 'snapshot', records: [], hasMore: false, cursor: 4 })
eq('snapshot frames reach onFrames', frames, [{ type: 'snapshot', records: [], hasMore: false, cursor: 4 }])

// Ordinary events and assistant deltas share the same stream.
socket.item({ type: 'event', event: { type: 'turn/end' } })
socket.item({ type: 'assistant-stream', frame: { type: 'text', text: 'hi' } })
eq('event and assistant-stream items are forwarded in order', frames.slice(1), [
  { type: 'event', event: { type: 'turn/end' } },
  { type: 'assistant-stream', frame: { type: 'text', text: 'hi' } },
])

// A frame from another stream never reaches the conversation.
const beforeForeign = frames.length
if (typeof socket.onmessage === 'function') {
  socket.onmessage({ data: JSON.stringify({ type: 'item', streamId: 'other-stream', value: { type: 'snapshot' } }) })
}
eq('a foreign stream is ignored', frames.length, beforeForeign)

// Closing the socket after ready asks the caller to reconnect (then stop).
socket.onclose()
eq('a ready socket close reports reconnecting', statuses[statuses.length - 1], 'reconnecting')
handle.close()
ok('closing the handle closes the socket', socket.closed === true)

// A socket that closes before it ever opens falls back immediately.
const earlyInstances = []
const earlyStatuses = []
withGlobals(() => {
  globalThis.WebSocket = fakeWebSocket(earlyInstances)
  const early = openDirectFollow({
    sessionId: 'session-early',
    onFrames: () => {},
    onStatus: (status) => earlyStatuses.push(status.state),
  })
  earlyInstances[0].onclose()
  early.close()
})
eq('a pre-open close reports fallback', earlyStatuses, ['connecting', 'fallback'])

// A stream error/end also reports fallback instead of throwing.
const errorInstances = []
const errorStatuses = []
let errorHandle = null
withGlobals(() => {
  globalThis.WebSocket = fakeWebSocket(errorInstances)
  errorHandle = openDirectFollow({
    sessionId: 'session-error',
    onFrames: () => {},
    onStatus: (status) => errorStatuses.push(status.state),
  })
  errorInstances[0].onopen()
  if (typeof errorInstances[0].onmessage === 'function') {
    errorInstances[0].onmessage({
      data: JSON.stringify({ type: 'error', streamId: errorInstances[0].streamId(), error: { message: 'boom' } }),
    })
  }
  errorHandle.close()
})
eq('a follow stream error reports fallback', errorStatuses, ['connecting', 'ready', 'fallback'])

// A missing WebSocket constructor is a fallback, not a crash.
const noSocketStatuses = []
withGlobals(() => {
  globalThis.WebSocket = class BrokenWebSocket {
    constructor() {
      throw new Error('websocket unavailable')
    }
  }
  const broken = openDirectFollow({
    sessionId: 'session-broken',
    onFrames: () => {},
    onStatus: (status) => noSocketStatuses.push(status.state),
  })
  broken.close()
})
eq('an unavailable WebSocket reports fallback', noSocketStatuses, ['fallback'])

console.log('\ndirect smoke: ' + checks + ' checks passed')

/**
 * Live-frame classifier unit test — run with
 * `node test/live-frame.smoke.mjs`.
 *
 * `classifyLiveFrame` is the single place that decides what one
 * `session/follow` frame is. Both the card's live channel
 * (`src/supervisor/workspace-manager-realtime.js`) and the Host preview pump
 * (`lib/workspace-metrics-service.js`) branch on its result, so the wire
 * vocabulary — snapshot / event / assistant-stream start|chunk|end — must be
 * classified identically and never throw on a malformed frame.
 *
 * The two consumers deliberately keep different retention rules; this suite
 * only pins the shared type decision and the `processChanged` hint.
 */
import { strict as assert } from 'node:assert'
import { classifyLiveFrame } from '../src/ai/process-rows.js'

let checks = 0
function ok(label, value) {
  checks += 1
  if (!value) throw new Error('FAILED: ' + label)
  console.log('  ok  ' + label)
}
function eq(actual, expected, label) {
  checks += 1
  try {
    assert.deepEqual(actual, expected)
  } catch (error) {
    console.error('  actual:  ', actual)
    console.error('  expected:', expected)
    throw new Error('FAILED: ' + label)
  }
  console.log('  ok  ' + label)
}

console.log('live frame classifier unit smoke\n')

const stream = (frame) => ({ type: 'assistant-stream', frame })
const chunk = (chunkType) => stream({ type: 'chunk', chunk: { type: chunkType, text: 'x' } })

// ---------------------------------------------------------------------------
// Snapshot
// ---------------------------------------------------------------------------
// The opening baseline is classified by its envelope only: the fold itself
// decides whether `assistantStream`/`records` carry an in-flight attempt, a
// replayable step or nothing.
eq(classifyLiveFrame({ type: 'snapshot' }), { kind: 'snapshot' }, 'bare snapshot')
eq(
  classifyLiveFrame({ type: 'snapshot', assistantStream: { revision: 7 } }),
  { kind: 'snapshot' },
  'snapshot with a revision-only baseline',
)
eq(
  classifyLiveFrame({
    type: 'snapshot',
    assistantStream: { activeAttempt: { stream: [] } },
    records: [{ event: { type: 'turn/start' } }],
  }),
  { kind: 'snapshot' },
  'snapshot with attempt and records stays a snapshot',
)
eq(
  classifyLiveFrame({ type: 'snapshot', frame: { type: 'start' } }),
  { kind: 'snapshot' },
  'snapshot wins over a stray nested frame',
)

// ---------------------------------------------------------------------------
// Event: wrapped and bare
// ---------------------------------------------------------------------------
const wrappedEvent = { type: 'turn/start', seq: 3, data: { turn: 1 } }
const wrapped = classifyLiveFrame({ type: 'event', event: wrappedEvent })
eq(wrapped, { kind: 'event', event: wrappedEvent }, 'wrapped event is unwrapped')
ok('wrapped event keeps the original event reference', wrapped.event === wrappedEvent)

// A driver may hand in the bare durable event; the classifier then reports the
// frame itself, exactly the `frame.event || frame` contract both sides use.
const bareFrame = { type: 'event', seq: 4, data: { turn: 2 } }
const bare = classifyLiveFrame(bareFrame)
eq(bare.kind, 'event', 'bare event is still an event')
ok('bare event reports the frame itself', bare.event === bareFrame)

// Falsy `event` values fall back to the frame instead of producing an empty
// event the folds would have to guard again.
for (const falsy of [null, undefined, '', 0, false]) {
  const classified = classifyLiveFrame({ type: 'event', event: falsy })
  eq(classified.kind, 'event', 'event with a falsy event stays an event: ' + String(falsy))
  ok('falsy event falls back to the frame: ' + String(falsy), classified.event && classified.event.type === 'event')
}
// An event payload without `type` is NOT rejected here: the consumers' own
// event fold already no-ops on it, and classification is about the envelope.
eq(
  classifyLiveFrame({ type: 'event', event: { data: {} } }),
  { kind: 'event', event: { data: {} } },
  'an event payload without type is still an event',
)
eq(
  classifyLiveFrame({ type: 'event', event: ['not', 'an', 'event'] }).kind,
  'event',
  'a non-object event payload is passed through unchanged',
)

// ---------------------------------------------------------------------------
// assistant-stream: start / end
// ---------------------------------------------------------------------------
eq(classifyLiveFrame(stream({ type: 'start' })), { kind: 'stream-start' }, 'stream start')
eq(classifyLiveFrame(stream({ type: 'end' })), { kind: 'stream-end' }, 'stream end')
eq(
  classifyLiveFrame(stream({ type: 'start', turn: 9, step: 2 })),
  { kind: 'stream-start' },
  'start keeps one stable shape whatever extra fields it carries',
)
eq(
  classifyLiveFrame(stream({ type: 'end', reason: { kind: 'stop' } })),
  { kind: 'stream-end' },
  'end keeps one stable shape whatever extra fields it carries',
)
// Missing chunk/metadata must not turn a start or end into an ignore.
eq(
  classifyLiveFrame(stream({ type: 'chunk', chunk: { type: 'text-delta' } })),
  { kind: 'stream-chunk', chunkType: 'text-delta', processChanged: false },
  'a delta without text is still a renderable chunk',
)
eq(
  classifyLiveFrame({ type: 'assistant-stream', frame: { type: 'start' }, extra: 1 }),
  { kind: 'stream-start' },
  'extra envelope fields are ignored',
)

// ---------------------------------------------------------------------------
// assistant-stream: the three renderable chunk types
// ---------------------------------------------------------------------------
const CHUNKS = [
  ['text-delta', false],
  ['reasoning-delta', true],
  ['tool-call-delta', true],
]
for (const [chunkType, processChanged] of CHUNKS) {
  eq(
    classifyLiveFrame(chunk(chunkType)),
    { kind: 'stream-chunk', chunkType, processChanged },
    'chunk ' + chunkType + ' => processChanged=' + processChanged,
  )
}
// The one retention difference between the sides: only a text delta updates the
// answer without re-reading the process rows, so only it may set false.
ok(
  'only text-delta leaves process rows untouched',
  !classifyLiveFrame(chunk('text-delta')).processChanged &&
    classifyLiveFrame(chunk('reasoning-delta')).processChanged &&
    classifyLiveFrame(chunk('tool-call-delta')).processChanged,
)
// Chunk payload contents (text/id/name/argumentsDelta) do not affect the kind.
eq(
  classifyLiveFrame(
    stream({
      type: 'chunk',
      chunk: { type: 'tool-call-delta', id: 'call-1', name: 'pwsh', argumentsDelta: '{"command":"ls"}' },
    }),
  ),
  { kind: 'stream-chunk', chunkType: 'tool-call-delta', processChanged: true },
  'tool-call-delta with arguments still classifies as a chunk',
)
eq(
  classifyLiveFrame(
    stream({
      type: 'chunk',
      chunk: { type: 'reasoning-delta', text: '思考\n', index: 5 },
    }),
  ),
  { kind: 'stream-chunk', chunkType: 'reasoning-delta', processChanged: true },
  'reasoning-delta with text and index still classifies as a chunk',
)

// ---------------------------------------------------------------------------
// Ignore: unknown stream/chunk types and malformed envelopes
// ---------------------------------------------------------------------------
const IGNORED_FRAMES = [
  ['null frame', null],
  ['undefined frame', undefined],
  ['numeric frame', 0],
  ['string frame', 'snapshot'],
  ['boolean frame', true],
  ['array frame', []],
  ['empty object', {}],
  ['unknown envelope type', { type: 'session/status', state: 'running' }],
  ['uppercased snapshot', { type: 'Snapshot' }],
  ['assistant-stream without a nested frame', { type: 'assistant-stream' }],
  ['assistant-stream with a null nested frame', { type: 'assistant-stream', frame: null }],
  ['assistant-stream with a string nested frame', { type: 'assistant-stream', frame: 'start' }],
  ['assistant-stream with an array nested frame', { type: 'assistant-stream', frame: [] }],
  ['unknown stream type', stream({ type: 'delta' })],
  ['stream frame without a type', stream({ chunk: { type: 'text-delta' } })],
  ['chunk stream without a chunk', stream({ type: 'chunk' })],
  ['chunk stream with a null chunk', stream({ type: 'chunk', chunk: null })],
  ['chunk stream with a string chunk', stream({ type: 'chunk', chunk: 'text-delta' })],
  ['chunk without a type', stream({ type: 'chunk', chunk: { text: 'x' } })],
  ['unknown chunk type', chunk('text')],
  ['reasoning chunk without the delta suffix', chunk('reasoning')],
  ['tool-call chunk without the delta suffix', chunk('tool-call')],
  ['non-delta replay chunk type', chunk('text-chunks')],
  ['uppercased chunk type', chunk('TEXT-DELTA')],
]
for (const [label, frame] of IGNORED_FRAMES) {
  let result = null
  try {
    result = classifyLiveFrame(frame)
  } catch (error) {
    throw new Error('FAILED: classifier threw on ' + label + ': ' + error.message)
  }
  eq(result, { kind: 'ignore' }, 'ignore: ' + label)
}

// ---------------------------------------------------------------------------
// Contract: never throws, never mutates, always a stable kind object
// ---------------------------------------------------------------------------
// A frame is untrusted transport data. Walk every kind once more and pin the
// exact own keys so a later field addition is a deliberate contract change.
const SHAPES = [
  [{ type: 'snapshot' }, ['kind']],
  [{ type: 'event', event: { type: 'turn/start' } }, ['event', 'kind']],
  [stream({ type: 'start' }), ['kind']],
  [chunk('reasoning-delta'), ['chunkType', 'kind', 'processChanged']],
  [stream({ type: 'end' }), ['kind']],
  [{ type: 'other' }, ['kind']],
]
for (const [frame, keys] of SHAPES) {
  const snapshot = JSON.stringify(frame)
  eq(Object.keys(classifyLiveFrame(frame)).sort(), keys, 'stable shape for ' + keys.join('+'))
  eq(JSON.stringify(frame), snapshot, 'classifier does not mutate the frame')
}
try {
  for (const frame of [null, undefined, 0, '', [], {}, { type: 'assistant-stream' }]) {
    classifyLiveFrame(frame)
  }
  ok('malformed frames never throw', true)
} catch (error) {
  ok('malformed frames never throw', false)
}
ok(
  'classification is deterministic',
  JSON.stringify(classifyLiveFrame(chunk('text-delta'))) === JSON.stringify(classifyLiveFrame(chunk('text-delta'))),
)

console.log('\nlive frame classifier unit smoke: ' + checks + ' checks passed')

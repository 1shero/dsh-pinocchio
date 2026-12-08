/**
 * Pending-row model unit test — run with
 * `node test/pending-rows.unit.smoke.mjs`.
 *
 * Covers the pure functions owned by `src/ai/pending.js`: key derivation,
 * entry defaults, status labels, echo settlement and queue-snapshot
 * reconciliation. The "same array when nothing changed" contract matters
 * because the store skips a patch when the reference is unchanged.
 */
import { strict as assert } from 'node:assert'
import {
  PENDING_KEY_PREFIX,
  applyQueueSnapshot,
  createPendingEntry,
  normalizeQueue,
  pendingLabel,
  pendingPlacement,
  pendingRowKey,
  queueItemText,
  settlePendingEntries,
} from '../src/ai/pending.js'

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

console.log('pending rows unit smoke\n')

// ---------------------------------------------------------------------------
// Queue item text
// ---------------------------------------------------------------------------
// The queue dock labels Host items. A restored item may only carry `text`; a
// live one carries `content` blocks. Both shapes must produce the same string
// rule, and an item with no text must return `''` (the caller adds its own
// "（无文本）" fallback) instead of a fabricated placeholder.
eq(queueItemText({ text: '排队的问题' }), '排队的问题', 'plain item text wins')
eq(queueItemText({ text: 'a', content: [{ type: 'text', text: 'b' }] }), 'a', 'explicit text wins over content blocks')
eq(
  queueItemText({
    content: [
      { type: 'text', text: 'first' },
      { type: 'text', text: 'second' },
    ],
  }),
  'first second',
  'text blocks are joined with one space',
)
eq(
  queueItemText({
    content: [
      { type: 'text', text: ' a ' },
      { type: 'text', text: ' b ' },
    ],
  }),
  'a   b',
  'the joined text is trimmed at both ends only',
)
eq(
  queueItemText({
    content: [
      { type: 'reasoning', text: 'x' },
      { type: 'text', text: 'y' },
    ],
  }),
  'y',
  'non-text blocks are ignored',
)
eq(queueItemText({ content: [{ type: 'text', text: 7 }] }), '7', 'block text is stringified')
eq(queueItemText({}), '', 'an item without text or content yields an empty string')
eq(queueItemText({ text: 5 }), '', 'a non-string text is not used')
eq(queueItemText({ content: 'x' }), '', 'non-array content yields an empty string')
eq(queueItemText(null), '', 'a null item yields an empty string')
eq(queueItemText(undefined), '', 'an undefined item yields an empty string')

// ---------------------------------------------------------------------------
// Key derivation
// ---------------------------------------------------------------------------
eq(PENDING_KEY_PREFIX, 'pending:', 'the key prefix is part of the contract')
eq(pendingRowKey('req-1'), 'pending:req-1', 'the key is requestId-derived')
eq(pendingRowKey(0), 'pending:0', 'a numeric zero id is kept')
eq(pendingRowKey(7), 'pending:7', 'a numeric id is stringified')
eq(pendingRowKey(false), 'pending:false', 'a boolean id is stringified')
ok('different ids produce different keys', pendingRowKey('req-1') !== pendingRowKey('req-2'))
eq(pendingRowKey(undefined), 'pending:', 'a missing id degrades to the bare prefix')
eq(pendingRowKey(null), 'pending:', 'a null id degrades to the bare prefix')
eq(pendingRowKey(''), 'pending:', 'an empty id degrades to the bare prefix')

// ---------------------------------------------------------------------------
// Placement
// ---------------------------------------------------------------------------
eq(pendingPlacement(), 'transcript', 'no input means the transcript placement')
eq(pendingPlacement({}), 'transcript', 'an idle turn places the prompt in the transcript')
eq(pendingPlacement({ busy: true }), 'queued', 'a running turn queues by default')
eq(pendingPlacement({ busy: true, mode: 'queue' }), 'queued', 'a running queue-mode prompt is queued')
eq(pendingPlacement({ busy: true, mode: 'steer' }), 'steering', 'a running steer-mode prompt is steering')
eq(pendingPlacement({ busy: 'true', mode: 'steer' }), 'transcript', 'only a strict boolean busy counts')

// ---------------------------------------------------------------------------
// Entry defaults and boundaries
// ---------------------------------------------------------------------------
const before = Date.now()
const entry = createPendingEntry({ requestId: 'req-1', sessionId: 's1', text: 'hi', now: 100 })
const defaults = createPendingEntry()
const after = Date.now()
eq(
  entry,
  {
    key: 'pending:req-1',
    requestId: 'req-1',
    sessionId: 's1',
    text: 'hi',
    mode: 'queue',
    placement: 'transcript',
    accepted: false,
    queueItemId: null,
    time: 100,
  },
  'an idle entry carries the documented defaults',
)
ok('an injected timestamp is used verbatim', entry.time === 100)

eq(defaults.key, 'pending:', 'an entry without a requestId uses the bare key')
eq(defaults.requestId, '', 'an entry without a requestId keeps an empty string')
eq(defaults.sessionId, null, 'an entry without a session has a null sessionId')
eq(defaults.text, '', 'an entry without text keeps an empty string')
eq(defaults.mode, 'queue', 'the default mode is queue')
eq(defaults.placement, 'transcript', 'the default placement is transcript')
eq(defaults.accepted, false, 'a new entry is not accepted')
eq(defaults.queueItemId, null, 'a new entry has no Host queue id')
ok(
  'a missing timestamp falls back to the clock',
  Number.isFinite(defaults.time) && defaults.time >= before && defaults.time <= after,
)

const steering = createPendingEntry({ requestId: 'req-2', mode: 'steer', busy: true, now: 1 })
eq(steering.mode, 'steer', 'steer mode is kept')
eq(steering.placement, 'steering', 'a running steer entry is placed as steering')

const queued = createPendingEntry({ requestId: 'req-3', mode: 'queue', busy: true, now: 1 })
eq(queued.placement, 'queued', 'a running queue entry is placed as queued')

eq(
  createPendingEntry({ placement: 'transcript', busy: true }).placement,
  'transcript',
  'an explicit placement overrides the derived one',
)
eq(createPendingEntry({ requestId: 5 }).requestId, '5', 'a numeric requestId is stringified')
eq(createPendingEntry({ text: 5 }).text, '5', 'non-string text is stringified')
eq(createPendingEntry({ sessionId: '' }).sessionId, null, 'an empty sessionId degrades to null')
eq(createPendingEntry({ mode: 'now' }).mode, 'queue', 'an unknown mode falls back to queue')

const input = { requestId: 'req-4', text: 'x', now: 9 }
createPendingEntry(input)
eq(input, { requestId: 'req-4', text: 'x', now: 9 }, 'creating an entry does not mutate its input')

// ---------------------------------------------------------------------------
// Labels
// ---------------------------------------------------------------------------
eq(pendingLabel(null), '', 'a missing entry has no label')
eq(pendingLabel(undefined), '', 'an undefined entry has no label')
eq(pendingLabel(entry), '发送中…', 'a pending entry says it is sending')
eq(
  pendingLabel(Object.assign({}, entry, { accepted: true, placement: 'queued' })),
  '排队中',
  'an accepted queued entry says queued',
)
eq(
  pendingLabel(Object.assign({}, entry, { accepted: true, placement: 'steering' })),
  '插话中',
  'an accepted steering entry says steering',
)
eq(
  pendingLabel(Object.assign({}, entry, { accepted: true, placement: 'transcript' })),
  '已发送，等待回显',
  'an accepted transcript entry waits for the echo',
)
eq(
  pendingLabel(Object.assign({}, entry, { accepted: true, placement: 'unknown' })),
  '已发送，等待回显',
  'an unknown placement falls back to the echo label',
)
eq(pendingLabel(Object.assign({}, entry, { accepted: 1 })), '发送中…', 'only strict acceptance counts as accepted')

// ---------------------------------------------------------------------------
// settlePendingEntries
// ---------------------------------------------------------------------------
const pendingRows = [
  createPendingEntry({ requestId: 'req-1', now: 1 }),
  createPendingEntry({ requestId: 'req-2', now: 2 }),
]
eq(settlePendingEntries(null, 'req-1'), [], 'a missing pending list settles to an empty list')
eq(settlePendingEntries(undefined, ['req-1']), [], 'an undefined pending list settles to an empty list')
eq(settlePendingEntries('x', ['req-1']), [], 'a malformed pending list settles to an empty list')
const emptyPending = []
ok('an empty pending list keeps its reference', settlePendingEntries(emptyPending, new Set()) === emptyPending)
ok('an empty pending list keeps its reference with ids', settlePendingEntries(emptyPending, 'req-1') === emptyPending)
ok('an empty echo set keeps the same array', settlePendingEntries(pendingRows, new Set()) === pendingRows)
ok('an empty echo array keeps the same array', settlePendingEntries(pendingRows, []) === pendingRows)
ok('an empty echo string keeps the same array', settlePendingEntries(pendingRows, '') === pendingRows)
ok('a null echo keeps the same array', settlePendingEntries(pendingRows, null) === pendingRows)
ok('an undefined echo keeps the same array', settlePendingEntries(pendingRows, undefined) === pendingRows)
ok('an unmatched echo keeps the same array', settlePendingEntries(pendingRows, new Set(['req-9'])) === pendingRows)
ok('an unmatched echo array keeps the same array', settlePendingEntries(pendingRows, ['req-9']) === pendingRows)

const settled = settlePendingEntries(pendingRows, new Set(['req-1']))
eq(
  settled.map((row) => row.requestId),
  ['req-2'],
  'a Set echo removes only the matching row',
)
ok('a Set echo produces a new array', settled !== pendingRows)
eq(
  settlePendingEntries(pendingRows, ['req-1']).map((row) => row.requestId),
  ['req-2'],
  'an array echo removes the matching row',
)
eq(
  settlePendingEntries(pendingRows, 'req-2').map((row) => row.requestId),
  ['req-1'],
  'a string echo is accepted',
)
eq(settlePendingEntries(pendingRows, new Set(['req-1', 'req-2'])), [], 'every echoed row is removed')
eq(
  pendingRows.map((row) => row.requestId),
  ['req-1', 'req-2'],
  'settling does not mutate the input list',
)

const duplicatePending = [{ requestId: 'req-1' }, { requestId: 'req-1' }]
eq(settlePendingEntries(duplicatePending, 'req-1'), [], 'all rows with the echoed id are removed')
const nullPending = [null, { requestId: 'req-1' }]
const nullSettled = settlePendingEntries(nullPending, 'req-1')
eq(nullSettled, [null], 'a null entry survives settlement')
ok('a null entry keeps its identity', nullSettled[0] === null)
eq(settlePendingEntries([{ requestId: '1' }], new Set([1])).length, 1, 'ids compare strictly, without coercion')

// ---------------------------------------------------------------------------
// normalizeQueue
// ---------------------------------------------------------------------------
eq(normalizeQueue(null), [], 'a null queue normalizes to an empty list')
eq(normalizeQueue(undefined), [], 'an undefined queue normalizes to an empty list')
eq(normalizeQueue('x'), [], 'a non-array queue normalizes to an empty list')
eq(normalizeQueue([]), [], 'an empty queue stays empty')
eq(normalizeQueue([null, 1, 'x', { id: 'm1' }]).length, 1, 'non-object queue items are dropped')
const queueItem = { id: 'm1', rpcId: 'req-1' }
ok('queue items keep their identity', normalizeQueue([null, queueItem])[0] === queueItem)

// ---------------------------------------------------------------------------
// applyQueueSnapshot
// ---------------------------------------------------------------------------
const unmatched = applyQueueSnapshot(null, [{ rpcId: 'req-1' }])
eq(unmatched, [], 'a missing pending list stays empty')
const emptyQueuePending = []
ok(
  'empty pending keeps its reference',
  applyQueueSnapshot(emptyQueuePending, [{ rpcId: 'req-1' }]) === emptyQueuePending,
)
ok('an empty queue keeps the same array', applyQueueSnapshot(pendingRows, []) === pendingRows)
ok('a null queue keeps the same array', applyQueueSnapshot(pendingRows, null) === pendingRows)
ok('a non-array queue keeps the same array', applyQueueSnapshot(pendingRows, 'x') === pendingRows)
ok('a queue without rpcId keeps the same array', applyQueueSnapshot(pendingRows, [{ id: 'm1' }]) === pendingRows)
ok('a non-string rpcId keeps the same array', applyQueueSnapshot(pendingRows, [{ id: 'm1', rpcId: 7 }]) === pendingRows)
ok(
  'an unmatched rpcId keeps the same array',
  applyQueueSnapshot(pendingRows, [{ id: 'm1', rpcId: 'req-9' }]) === pendingRows,
)

const queue = [{ id: 'm1', placement: 'queued', rpcId: 'req-1' }]
const applied = applyQueueSnapshot(pendingRows, queue)
ok('a matching snapshot produces a new array', applied !== pendingRows)
eq(applied[0].accepted, true, 'the matched row is marked accepted')
eq(applied[0].queueItemId, 'm1', 'the matched row learns the Host queue id')
eq(applied[0].placement, 'queued', 'the matched row learns the Host placement')
ok('the unrelated pending row keeps its identity', applied[1] === pendingRows[1])
eq(pendingRows[0].accepted, false, 'the original entry is not mutated')
eq(pendingRows[0].queueItemId, null, 'the original entry keeps its queue id')
ok('applying the same snapshot twice keeps the same array', applyQueueSnapshot(applied, queue) === applied)

const steeringSnapshot = applyQueueSnapshot(
  [createPendingEntry({ requestId: 'req-1', mode: 'queue', busy: true, now: 1 })],
  [{ id: 'm1', placement: 'steering', rpcId: 'req-1' }],
)
eq(steeringSnapshot[0].placement, 'steering', 'a steering Host placement wins')

const transcriptPlacement = applyQueueSnapshot(
  [createPendingEntry({ requestId: 'req-1', mode: 'steer', busy: true, now: 1 })],
  [{ id: 'm1', placement: 'transcript', rpcId: 'req-1' }],
)
eq(transcriptPlacement[0].placement, 'steering', 'an unknown Host placement keeps the entry placement')

const missingId = applyQueueSnapshot(
  [createPendingEntry({ requestId: 'req-1', now: 1 })],
  [{ placement: 'queued', rpcId: 'req-1' }],
)
eq(missingId[0].queueItemId, null, 'a missing Host id becomes null')
const numericId = applyQueueSnapshot([createPendingEntry({ requestId: 'req-1', now: 1 })], [{ id: 7, rpcId: 'req-1' }])
eq(numericId[0].queueItemId, '7', 'a numeric Host id is stringified')
const nullId = applyQueueSnapshot([createPendingEntry({ requestId: 'req-1', now: 1 })], [{ id: null, rpcId: 'req-1' }])
eq(nullId[0].queueItemId, null, 'a null Host id becomes null')

const alreadyAccepted = [{ requestId: 'req-1', accepted: true, queueItemId: 'm1', placement: 'queued' }]
ok('an unchanged accepted row keeps the same array', applyQueueSnapshot(alreadyAccepted, queue) === alreadyAccepted)
const withNull = [null, createPendingEntry({ requestId: 'req-1', now: 1 })]
const nullApplied = applyQueueSnapshot(withNull, queue)
ok('a null pending entry is preserved', nullApplied[0] === null)
ok('a null pending entry does not block the match', nullApplied[1].accepted === true)
eq(
  pendingRows,
  [createPendingEntry({ requestId: 'req-1', now: 1 }), createPendingEntry({ requestId: 'req-2', now: 2 })],
  'a queue snapshot does not mutate the pending list',
)

console.log('\npending rows unit smoke: ' + checks + ' checks passed')

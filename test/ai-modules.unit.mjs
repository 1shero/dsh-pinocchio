/**
 * AI frame modules unit test — run with `node test/ai-modules.unit.mjs`.
 *
 * Direct module tests for the frame-folding layer, written to cover the
 * branches the browser-facing smoke suites do not reach:
 *
 * - `src/ai/conversation.js`: block normalization defaults, string/injected
 *   user sources, off-nominal turn frames, snapshot reset/seed branches,
 *   duplicate-seq protection and the trace sampling rules;
 * - `src/ai/pending.js`: entry/placement fallbacks, queue text block join,
 *   settlement input shapes and the unchanged-reference contracts;
 * - `src/ai/process-rows.js`: attempt accumulator recovery, compact replay
 *   (`chunk` records, repeated tool-call chunks, retention cap), durable
 *   event fallbacks, process-row presentation and line formatting.
 *
 * No browser, React, network or real clock is touched: `conversation.js` is a
 * factory with an injected trace sink, `pending.js`/`process-rows.js` are pure,
 * and every timestamp is supplied by the test.
 */
import { strict as assert } from 'node:assert'
import { createConversationReducer } from '../src/ai/conversation.js'
import {
  applyQueueSnapshot,
  createPendingEntry,
  normalizeQueue,
  pendingLabel,
  pendingPlacement,
  pendingRowKey,
  queueItemText,
  settlePendingEntries,
} from '../src/ai/pending.js'
import { createDrafts } from '../src/ai/drafts.js'
import {
  PROCESS_DETAIL_MAX,
  PROCESS_LINE_MAX,
  PROCESS_SOURCE_MAX,
  REASONING_ICON,
  REASONING_LABEL,
  TOOL_ICON,
  applyProcessEvent,
  applyStreamFrame,
  attemptAnswer,
  attemptHasContent,
  attemptProcessRows,
  emptyAttempt,
  formatProcessLine,
  parseCompactAttempt,
  replayAttemptRecords,
  resetAttempt,
  restartAttemptText,
} from '../src/ai/process-rows.js'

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

function makeReducer(build) {
  const events = []
  const reducer = createConversationReducer({
    build: build || 'unit',
    trace: (event, fields) => events.push({ event, fields }),
  })
  return { reducer, events }
}
const { reducer, events } = makeReducer()
const {
  textOfBlocks,
  viewBlocks,
  createConversation,
  upsertToolRow,
  applyEvent,
  applyStream,
  applyFrame,
  buildConversation,
} = reducer

console.log('ai frame modules unit\n')

/* ------------------------------------------------------------------ */
/* conversation: block helpers                                         */
/* ------------------------------------------------------------------ */

eq(
  textOfBlocks([{ type: 'text', text: 5 }, { type: 'text', text: '' }, null, { type: 'text' }]),
  '',
  'textOfBlocks drops non-string and empty text blocks',
)
eq(textOfBlocks([]), '', 'textOfBlocks on an empty array is empty')
eq(
  viewBlocks([
    { type: 'tool-call' },
    { type: 'image' },
    { type: 'file' },
    { type: 'text' },
    { type: 'reasoning', text: 7 },
  ]),
  [
    { type: 'tool-call', callId: undefined, name: '', arguments: '' },
    { type: 'image', attachment: null },
    { type: 'file', attachment: null },
    { type: 'text', text: '' },
    { type: 'reasoning', text: '7' },
  ],
  'viewBlocks fills every missing field with its documented default',
)

/* ------------------------------------------------------------------ */
/* conversation: user/message source classification                    */
/* ------------------------------------------------------------------ */

const userFrame = (seq, source, content) => ({
  type: 'event',
  event: { type: 'user/message', seq, time: 9000 + seq, data: { source, content } },
})
eq(
  buildConversation('s1', [userFrame(1, 'user', [{ type: 'text', text: 'string source' }])]).rows.map(
    (row) => row.text,
  ),
  ['string source'],
  'a string user source is still a human bubble',
)
eq(
  buildConversation('s1', [userFrame(2, { type: 'user' }, [{ type: 'text', text: 'type field' }])]).rows.map(
    (row) => row.text,
  ),
  ['type field'],
  'a source without kind falls back to source.type',
)
eq(
  buildConversation('s1', [userFrame(3, 'runtime-context', [{ type: 'text', text: 'injected' }])]).rows.length,
  0,
  'a string injected source produces no bubble',
)
eq(
  buildConversation('s1', [userFrame(4, null, [{ type: 'text', text: 'no source' }])]).rows.length,
  0,
  'a user frame without source is not rendered as a human bubble',
)

// Trace sampling fields only exist on the first three user frames of one
// reducer, and a string source reports `sourceKeys: null`.
const traced = makeReducer('trace-unit')
traced.reducer.buildConversation('s1', [
  userFrame(1, { kind: 'runtime-context' }, [{ type: 'text', text: ' context ' }]),
  userFrame(2, 'user', [{ type: 'text', text: 'hello' }]),
])
const userShapes = traced.events.filter((item) => item.event === 'user-shape')
eq(userShapes.length, 2, 'only rendered user frames are traced')
eq(userShapes[0].fields.sourceKeys, ['kind'], 'an object source reports its own keys')
eq(userShapes[1].fields.sourceKeys, null, 'a string source has no keys')
eq(userShapes[0].fields.textHead, 'context', 'the traced text head is trimmed')
eq(userShapes[0].fields.build, 'trace-unit', 'trace events carry the injected build label')

/* ------------------------------------------------------------------ */
/* conversation: turn frames                                           */
/* ------------------------------------------------------------------ */

const turnModel = buildConversation('s1', [
  { type: 'event', event: { type: 'turn/start', seq: 1, data: { turn: 0 } } },
  { type: 'event', event: { type: 'turn/start', seq: 2, time: 100, data: { turn: 1 } } },
  { type: 'event', event: { type: 'turn/start', seq: 3, data: { turn: 1 } } },
])
eq(turnModel.activeTurn, 1, 'a zero turn is ignored by turn/start')
eq(turnModel.turns[1].start, 100, 'a later turn/start without a time keeps the recorded start')
eq(turnModel.turns[1].end, 0, 'a new turn/start clears the previous end')
eq(turnModel.turns[1].reason, '', 'a new turn/start clears the previous reason')

const interrupted = buildConversation('s1', [
  { type: 'event', event: { type: 'turn/end', seq: 1, time: 200, data: { turn: 2, reason: { kind: 'interrupted' } } } },
])
eq(interrupted.turns[2].reason, 'interrupted', 'an interrupted turn records its reason')
eq(interrupted.rows[0].tone, 'warn', 'an interrupted turn becomes a warn notice')
eq(interrupted.rows[0].text, '已中断', 'an interrupted turn uses the shared notice text')

const completed = buildConversation('s1', [
  { type: 'event', event: { type: 'turn/start', seq: 1, time: 100, data: { turn: 1 } } },
  { type: 'event', event: { type: 'assistant-stream', frame: { type: 'start', turn: 1 } } },
  { type: 'event', event: { type: 'turn/end', seq: 2, time: 300, data: { turn: 1, reason: { kind: 'completed' } } } },
])
eq(completed.rows.length, 0, 'a completed turn adds no notice row')
eq(completed.turns[1].end, 300, 'a completed turn keeps only its end bound')
eq(completed.activeTurn, 0, 'any turn/end clears the active turn')
eq(completed.live, null, 'a completed turn clears the live attempt')

const noTurnEnd = buildConversation('s1', [
  { type: 'event', event: { type: 'turn/start', seq: 1, data: { turn: 3 } } },
  { type: 'event', event: { type: 'turn/end', seq: 2, time: 400, data: { reason: { kind: 'error' } } } },
])
eq(noTurnEnd.rows.length, 1, 'a turn/end without a turn number still renders its error notice')
eq(noTurnEnd.rows[0].turn, 0, 'a turn-less error notice carries turn zero')
eq(noTurnEnd.activeTurn, 0, 'a turn/end without a turn number still clears the active turn')
eq(noTurnEnd.turns[3].end, 0, 'a turn/end without a turn number leaves the turn metadata alone')

const bareEnd = buildConversation('s1', [
  {
    type: 'event',
    event: { type: 'turn/end', seq: 1, time: 500, data: { turn: 1 } },
  },
])
eq(bareEnd.turns[1].reason, '', 'a turn/end without a reason keeps an empty reason')
eq(bareEnd.rows.length, 0, 'a turn/end without an error reason adds no notice')

/* ------------------------------------------------------------------ */
/* conversation: assistant/tool branches                               */
/* ------------------------------------------------------------------ */

eq(
  buildConversation('s1', [
    {
      type: 'event',
      event: {
        type: 'assistant/message',
        seq: 1,
        data: { message: { role: 'assistant', content: [{ type: 'text', text: 'x' }] } },
      },
    },
    { type: 'event', event: { type: 'assistant-stream', frame: { type: 'start', turn: 1 } } },
    {
      type: 'event',
      event: {
        type: 'assistant/message',
        seq: 2,
        data: { message: { role: 'assistant', content: [{ type: 'text', text: 'y' }] } },
      },
    },
  ]).live,
  null,
  'an assistant message clears the live prefix',
)

const ignoredMessages = buildConversation('s1', [
  {
    type: 'event',
    event: { type: 'assistant/message', seq: 1, data: { message: { role: 'user', content: [] } } },
  },
  { type: 'event', event: { type: 'assistant/message', seq: 2, data: { message: {} } } },
  { type: 'event', event: { type: 'assistant/message', seq: 3, data: { message: 'not an object' } } },
  { type: 'event', event: { type: 'tool/result', seq: 4, data: { content: 'orphan' } } },
  {
    type: 'event',
    event: { type: 'tool/result', seq: 5, data: { message: { role: 'tool', content: 'no call id' } } },
  },
])
eq(ignoredMessages.rows.length, 0, 'message roles outside assistant/tool and orphan results add no rows')
eq(ignoredMessages.seq, 5, 'ignored events still advance the seq cursor')

const patchedTool = createConversation('s1')
applyEvent(patchedTool, {
  type: 'tool/call',
  seq: 1,
  data: { callId: 'c1', name: 'pwsh', arguments: '{"command":"ls"}' },
})
applyEvent(patchedTool, {
  type: 'tool/call',
  seq: 2,
  data: { callId: 'c1', name: 'pwsh', arguments: '{"command":"pwd"}' },
})
eq(patchedTool.rows.length, 1, 'a repeated tool/call patches its row instead of adding one')
eq(patchedTool.rows[0].arguments, '{"command":"pwd"}', 'a repeated tool/call replaces the event arguments')
applyEvent(patchedTool, { type: 'tool/result', seq: 3, data: { message: { role: 'tool', isError: false } } })
eq(patchedTool.rows.length, 1, 'a tool/result without a call id creates no row')
applyEvent(patchedTool, { type: 'tool/result', seq: 4, data: { message: { role: 'tool', toolCallId: 'c9' } } })
eq(patchedTool.rows.length, 2, 'an unmatched tool result creates its own row')
eq(patchedTool.rows[1].key, 'call:c9', 'an unmatched tool result keeps the call key')
eq(patchedTool.rows[1].status, 'ok', 'a result without isError settles as ok')
eq(patchedTool.rows[1].result, '', 'a result without content keeps an empty result')

const noCallId = createConversation('s1')
applyEvent(noCallId, { type: 'tool/call', seq: 1, data: { name: 'read', arguments: '{}' } })
eq(noCallId.rows.length, 0, 'a tool/call without a call id is dropped')
applyEvent(noCallId, { type: 'tool/call', seq: 2, data: { callId: 'c2', name: 7, arguments: 8 } })
eq(noCallId.rows[0].name, '7', 'a non-string tool name is stringified')
eq(noCallId.rows[0].arguments, '8', 'non-string tool arguments are stringified')

eq(
  buildConversation('s1', [
    {
      type: 'event',
      event: {
        type: 'request/header',
        seq: 1,
        data: { header: { config: { provider: 'deepseek' } } },
      },
    },
    {
      type: 'event',
      event: {
        type: 'request/header',
        seq: 2,
        data: { header: { config: { provider: 'deepseek', model: 'v4' } } },
      },
    },
  ]).requestConfig,
  { provider: 'deepseek', model: 'v4', reasoningEffort: '' },
  'an incomplete request header is ignored and a missing effort defaults to empty',
)

const changes = createConversation('s1')
applyEvent(changes, { type: 'workspace/changes', seq: 1, data: { turn: 0 } })
eq(changes.changes, undefined, 'workspace/changes without a turn is ignored')
applyEvent(changes, { type: 'workspace/changes', seq: 2, data: { turn: 1 } })
applyEvent(changes, { type: 'workspace/changes', seq: 3, data: { turn: 1 } })
eq(changes.changes, { 1: { seq: 3 } }, 'a later workspace/changes for the same turn replaces the cursor')

const replayed = createConversation('s1')
const assistantEvent = {
  type: 'assistant/message',
  seq: 10,
  data: { message: { role: 'assistant', content: [{ type: 'text', text: 'once' }] } },
}
applyEvent(replayed, assistantEvent)
applyEvent(replayed, Object.assign({}, assistantEvent, { data: { message: { role: 'assistant', content: [] } } }))
eq(replayed.rows.length, 1, 'a replayed assistant seq is not appended twice')
applyEvent(replayed, Object.assign({}, assistantEvent, { seq: 11, data: assistantEvent.data }))
eq(replayed.rows.length, 2, 'a different assistant seq appends a new row')

const numericSeq = createConversation('s1')
applyEvent(numericSeq, { type: 'assistant/message', seq: '7', data: { message: { role: 'assistant', content: [] } } })
eq(numericSeq.seq, 7, 'a numeric-string seq advances the cursor')
applyEvent(numericSeq, { type: 'assistant/message', seq: -3, data: { message: { role: 'assistant', content: [] } } })
eq(numericSeq.seq, 7, 'a negative seq never lowers the cursor')

/* ------------------------------------------------------------------ */
/* conversation: streams, snapshots and the frame contract             */
/* ------------------------------------------------------------------ */

const stream = createConversation('s1')
applyStream(stream, { type: 'start', turn: 0 })
eq(
  stream.live,
  { text: '', reasoning: '', turn: 0, step: 0 },
  'a turn-less stream start opens a turn-less live attempt',
)
eq(stream.activeTurn, 0, 'a turn-less stream start does not change the active turn')
applyStream(stream, { type: 'chunk', chunk: { type: 'reasoning-delta', text: 'r' } })
eq(stream.live.reasoning, 'r', 'a reasoning chunk appends without text')
applyStream(stream, { type: 'chunk', chunk: { type: 'text-delta', text: 5 } })
eq(stream.live.text, '', 'a non-string text delta is ignored')
applyStream(stream, { type: 'chunk', chunk: { type: 'end-delta' } })
eq(stream.live.text, '' && stream.live.reasoning === 'r', 'an unknown chunk type is ignored')
applyStream(stream, null)
eq(stream.live.turn, 0, 'a null stream frame is ignored')

const chunkFirst = createConversation('s1')
applyStream(chunkFirst, { type: 'chunk', turn: 2, step: 3, chunk: { type: 'text-delta', text: 'seed' } })
eq(chunkFirst.live, { text: 'seed', reasoning: '', turn: 2, step: 3 }, 'a chunk without start seeds the live attempt')
eq(chunkFirst.activeTurn, 0, 'a chunk without start does not move the active turn')

const resetSnapshot = buildConversation('s1', [
  { type: 'event', event: { type: 'turn/start', seq: 1, time: 10, data: { turn: 2 } } },
  { type: 'event', event: { type: 'assistant-stream', frame: { type: 'start', turn: 2 } } },
  { type: 'event', event: userFrame(2, { kind: 'user' }, [{ type: 'text', text: 'x' }]).event },
  { type: 'event', event: { type: 'tool/call', seq: 3, data: { callId: 'c1', name: 'read', arguments: '{}' } } },
])
const reset = applyFrame(resetSnapshot, {
  type: 'snapshot',
  hasMore: false,
  header: null,
  cursor: 'bad',
  projections: null,
  records: [],
})
ok('applyFrame folds a snapshot into the same model', reset === resetSnapshot)
eq(reset.rows, [], 'a snapshot clears the committed rows')
eq(reset.tools, {}, 'a snapshot clears the tool index')
eq(reset.live, null, 'a snapshot clears the live attempt')
eq(reset.turns, {}, 'a snapshot clears the turn metadata')
eq(reset.activeTurn, 0, 'a snapshot clears the active turn')
eq(reset.seq, 0, 'a snapshot clears the seq cursor')
eq(reset.cursor, 0, 'a non-numeric snapshot cursor degrades to zero')
eq(reset.header, null, 'a snapshot without a header resets it to null')
eq(reset.hasMore, false, 'a snapshot without hasMore reports no earlier page')

const bareRecord = buildConversation('s1', [
  {
    type: 'snapshot',
    cursor: 3,
    records: [
      {
        type: 'user/message',
        seq: 1,
        time: 1,
        data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'bare' }] },
      },
    ],
  },
])
eq(
  bareRecord.rows.map((row) => row.text),
  ['bare'],
  'a snapshot record that is the event itself is folded',
)

const attemptNoText = buildConversation('s1', [
  {
    type: 'snapshot',
    records: [],
    assistantStream: {
      revision: 1,
      activeAttempt: {
        attemptId: 'a',
        turn: 1,
        step: 1,
        stream: [{ type: 'reasoning-chunks', texts: ['only reasoning'] }],
      },
    },
  },
])
eq(attemptNoText.live, null, 'a snapshot attempt without answer text does not open a live row')

const attemptNoStream = buildConversation('s1', [
  { type: 'snapshot', records: [], assistantStream: { activeAttempt: { turn: 1, step: 1, stream: 'x' } } },
])
eq(attemptNoStream.live, null, 'a snapshot attempt with a non-array stream is ignored')

const projections = buildConversation('s1', [
  { type: 'snapshot', records: [], projections: { todos: [] }, header: { id: 's1' } },
])
eq(projections.projections, { todos: [] }, 'a snapshot passes projections through')
eq(projections.header, { id: 's1' }, 'a snapshot passes the header through')

const frameContract = createConversation('s1')
ok('an event frame without an event is a no-op', applyFrame(frameContract, { type: 'event' }) === frameContract)
ok(
  'an assistant-stream frame without a nested frame is a no-op',
  applyFrame(frameContract, { type: 'assistant-stream' }) === frameContract,
)
eq(buildConversation('s1', null).rows, [], 'buildConversation tolerates a null frame list')
eq(buildConversation(undefined, []).sessionId, null, 'buildConversation normalizes an absent session id')

/* ------------------------------------------------------------------ */
/* pending: remaining fallbacks and unchanged-reference rules          */
/* ------------------------------------------------------------------ */

eq(pendingPlacement({ busy: true, mode: 'unknown' }), 'queued', 'a running unknown mode queues')
eq(pendingPlacement({ busy: false, mode: 'steer' }), 'transcript', 'an idle steer prompt stays in the transcript')

const clockEntry = createPendingEntry({ requestId: 'now' })
ok('a zero injected timestamp falls back to the clock', Number.isFinite(clockEntry.time) && clockEntry.time > 0)
eq(createPendingEntry({ requestId: 'n', now: '42' }).time, 42, 'a numeric-string timestamp is coerced')
eq(pendingRowKey(''), 'pending:', 'the bare pending key is still exported')

eq(
  queueItemText({ text: '', content: [{ type: 'text', text: 'fallback' }] }),
  'fallback',
  'an empty text falls back to blocks',
)
eq(
  queueItemText({ content: [{ type: 'text' }, { type: 'text', text: 'b' }] }),
  'b',
  'blank text blocks do not add padding',
)
eq(queueItemText({ content: [] }), '', 'an empty content array yields an empty string')
eq(pendingLabel({ accepted: true, placement: 'steering' }), '插话中', 'an accepted steering row keeps its label')

const pending = [createPendingEntry({ requestId: 'r1', now: 1 }), null]
ok('a non-set/non-array/non-string echo keeps the same array', settlePendingEntries(pending, 42) === pending)
ok('a null entry survives settlement', settlePendingEntries(pending, 'r9')[1] === null)
eq(settlePendingEntries(pending, new Set(['r1'])), [null], 'a null entry is kept after the matching row settles')

const queue = [{ id: 'm1', placement: 'queued', rpcId: 'r1' }]
ok('an empty pending list is returned as-is', applyQueueSnapshot([], queue).length === 0)
ok('a normalized-out queue item changes nothing', applyQueueSnapshot(pending, [null, 3]).length === 2)
ok('an empty string rpcId never matches', applyQueueSnapshot(pending, [{ id: 'm1', rpcId: '' }]) === pending)
eq(normalizeQueue([null, {}, 0, 'x', [], [1]]), [{}], 'normalizeQueue keeps plain objects and drops primitives/arrays')

const accepted = [{ requestId: 'r1', accepted: true, queueItemId: 'm1', placement: 'queued' }]
ok(
  'a changed Host id replaces the pending row',
  applyQueueSnapshot(accepted, [{ id: 'm2', placement: 'queued', rpcId: 'r1' }]) !== accepted,
)
ok(
  'an unchanged placement still matches its snapshot',
  applyQueueSnapshot(accepted, [{ id: 'm1', placement: 'queued', rpcId: 'r1' }]) === accepted,
)
const blankId = applyQueueSnapshot([{ requestId: 'r1' }], [{ id: '', placement: 'queued', rpcId: 'r1' }])
eq(blankId[0].queueItemId, '', 'an empty Host id is kept as an empty string')

/* ------------------------------------------------------------------ */
/* drafts: prune must absorb hostile storage getters                   */
/* ------------------------------------------------------------------ */

let lengthReads = 0
const throwingLength = {
  get length() {
    lengthReads += 1
    throw new Error('length unavailable')
  },
  key() {
    return null
  },
  getItem() {
    return null
  },
  setItem() {},
  removeItem() {},
}
eq(createDrafts({ storage: throwingLength }).prune(), 0, 'a throwing length getter is swallowed by prune')

const throwingKey = {
  length: 1,
  get key() {
    throw new Error('key unavailable')
  },
  getItem() {
    return null
  },
  setItem() {},
  removeItem() {},
}
eq(createDrafts({ storage: throwingKey }).prune(), 0, 'a throwing key getter is swallowed by prune')

const getterStore = createDrafts({ storage: throwingLength, maxEntries: 1 })
let getterSavesOk = true
for (let index = 0; index < 20; index += 1) {
  getterSavesOk = getterStore.save('k', { text: 'x' }) && getterSavesOk
}
ok('a throwing prune getter never breaks a save', getterSavesOk)
ok('save still reaches the prune attempt', lengthReads > 0)

/* ------------------------------------------------------------------ */
/* process-rows: accumulators and compact replay                        */
/* ------------------------------------------------------------------ */

eq(PROCESS_DETAIL_MAX, 80, 'the detail cap is part of the contract')
eq(PROCESS_LINE_MAX, 3, 'the line cap is part of the contract')
eq(PROCESS_SOURCE_MAX, 4000, 'the source cap is part of the contract')
eq(REASONING_ICON, '✦', 'the reasoning icon is exported')
eq(TOOL_ICON, '▸', 'the tool icon is exported')
eq(REASONING_LABEL, '思考', 'the reasoning label is exported')
eq(
  emptyAttempt(),
  { order: 0, reasoning: '', reasoningOrder: 0, text: '', textOrder: 0, tools: [] },
  'emptyAttempt is the documented empty state',
)

const resetState = parseCompactAttempt([
  { type: 'reasoning-chunks', texts: ['think'] },
  { type: 'tool-call-chunks', id: 'c1', name: 'read', args: ['{}'] },
  { type: 'text-chunks', texts: ['answer'] },
])
const toolsRef = resetState.tools
resetAttempt(resetState)
eq(
  resetState,
  { order: 0, reasoning: '', reasoningOrder: 0, text: '', textOrder: 0, tools: [] },
  'resetAttempt clears every accumulator',
)
ok('resetAttempt empties the existing tools array', resetState.tools === toolsRef)

const restarted = parseCompactAttempt([
  { type: 'reasoning-chunks', texts: ['think'] },
  { type: 'tool-call-chunks', id: 'c1', name: 'read', args: ['{}'] },
  { type: 'text-chunks', texts: ['answer'] },
])
restartAttemptText(restarted)
eq(
  { text: attemptAnswer(restarted), tools: restarted.tools.length, order: restarted.order },
  { text: '', tools: 1, order: 3 },
  'restartAttemptText clears the answer but keeps earlier tools',
)

const recovered = {
  tools: 'not-an-array',
  order: 'x',
  reasoning: 5,
  reasoningOrder: Infinity,
  text: null,
  textOrder: NaN,
}
eq(attemptAnswer(recovered), '', 'attemptAnswer repairs a malformed accumulator')
eq(attemptProcessRows(recovered), [], 'attemptProcessRows repairs a malformed accumulator')
eq(attemptHasContent(recovered), false, 'attemptHasContent repairs a malformed accumulator')

const chunks = parseCompactAttempt([
  { type: 'chunk', chunk: { type: 'text-delta', text: 'live' } },
  { type: 'chunk', chunk: { type: 'reasoning-delta', text: 'live-think' } },
  { type: 'chunk', chunk: { type: 'tool-call-delta', id: 'c1', name: 'pwsh', argumentsDelta: '{"command":"ls"}' } },
])
eq(attemptAnswer(chunks), 'live', 'parseCompactAttempt folds a replay chunk record')
eq(
  attemptProcessRows(chunks).map((row) => row.label),
  ['思考', '运行命令'],
  'a replay chunk record folds reasoning and tools',
)

const repeated = parseCompactAttempt([
  { type: 'tool-call-chunks', id: 'c1', name: 'pwsh', args: ['{"command":'] },
  { type: 'tool-call-chunks', id: 'c1', name: '', args: ['"npm test"}'] },
])
eq(repeated.tools.length, 1, 'repeated tool-call chunks share one row')
eq(repeated.tools[0].arguments, '{"command":"npm test"}', 'tool-call argument fragments append in order')
eq(repeated.tools[0].name, 'pwsh', 'an empty later name does not overwrite the recorded name')

const noArgs = parseCompactAttempt([
  { type: 'tool-call-chunks', id: 'c2' },
  { type: 'reasoning-chunks', texts: ['', 'kept'] },
  { type: 'text-chunks', texts: ['', 'answer'] },
])
eq(noArgs.tools[0].arguments, '', 'a tool-call chunk without args starts with empty arguments')
eq(attemptAnswer(noArgs), 'answer', 'empty text chunks do not become content')
const noArgsRows = attemptProcessRows(noArgs)
eq(
  noArgsRows.find((row) => row.kind === 'reasoning').detail,
  'kept',
  'empty reasoning chunks do not hide a later chunk',
)

const capped = parseCompactAttempt([
  { type: 'text-chunks', texts: ['t'.repeat(PROCESS_SOURCE_MAX + 50)] },
  { type: 'reasoning-chunks', texts: ['r'.repeat(PROCESS_SOURCE_MAX + 50)] },
])
eq(attemptAnswer(capped).length, PROCESS_SOURCE_MAX, 'the answer accumulator is capped')
eq(capped.reasoning.length, PROCESS_SOURCE_MAX, 'the reasoning accumulator is capped')

/* ------------------------------------------------------------------ */
/* process-rows: stream and durable event folds                        */
/* ------------------------------------------------------------------ */

const freshStream = applyStreamFrame(undefined, { type: 'chunk', chunk: { type: 'text-delta', text: 'new' } })
ok(
  'applyStreamFrame returns a repaired state for a missing accumulator',
  freshStream && attemptAnswer(freshStream) === 'new',
)
eq(applyStreamFrame(freshStream, { type: 'end' }).text, 'new', 'an stream end does not clear the accumulator')
eq(
  applyStreamFrame(freshStream, { type: 'chunk', chunk: { type: 'other-delta', text: 'x' } }).text,
  'new',
  'an unknown stream chunk is ignored',
)
eq(applyStreamFrame(freshStream, null).text, 'new', 'a null stream frame is ignored')

const eventState = emptyAttempt()
eq(applyProcessEvent(eventState, null), { action: 'none' }, 'a null event is not rendered')
eq(applyProcessEvent(eventState, { type: 'step/start' }), { action: 'none' }, 'an unknown event is not rendered')
applyProcessEvent(eventState, {
  type: 'tool/call',
  data: { callId: 'c1', name: 7, arguments: 8 },
})
eq(eventState.tools[0].name, '', 'a non-string tool/call name degrades to empty')
eq(eventState.tools[0].arguments, '', 'a non-string tool/call arguments degrades to empty')
applyProcessEvent(eventState, {
  type: 'tool/result',
  data: { callId: 'c1', content: 'first line\nsecond line', error: 'boom' },
})
eq(eventState.tools[0].status, 'error', 'a tool/result data.error marks the row failed')
eq(eventState.tools[0].result, 'first line', 'a tool/result keeps only the first result line')

const resultVariants = emptyAttempt()
applyProcessEvent(resultVariants, {
  type: 'tool/result',
  data: {
    message: {
      callId: 'c2',
      content: [
        { type: 'text', text: 'alpha' },
        { type: 'text', text: 'beta' },
      ],
    },
  },
})
eq(resultVariants.tools[0].callId, 'c2', 'a tool/result message.callId is a call-id fallback')
eq(resultVariants.tools[0].result, 'alphabeta', 'adjacent text blocks are concatenated without a separator')
eq(resultVariants.tools[0].status, 'ok', 'a result without isError is ok')
applyProcessEvent(resultVariants, { type: 'tool/result', data: { callId: 'c3', result: 42 } })
eq(resultVariants.tools[1].result, '', 'a non-string result body yields no text')
applyProcessEvent(resultVariants, { type: 'tool/result', data: { callId: 'c4', content: [{ type: 'reasoning' }] } })
eq(resultVariants.tools[2].result, '', 'a content array without text yields no text')

eq(
  applyProcessEvent(resultVariants, { type: 'assistant/attempt', data: {} }),
  { action: 'update', text: '' },
  'assistant/attempt keeps process rows and reports the answer text',
)
eq(
  applyProcessEvent(resultVariants, { type: 'assistant/message', data: {} }).action,
  'update',
  'assistant/message keeps process rows visible between steps',
)
eq(applyProcessEvent(resultVariants, { type: 'turn/end', data: {} }).action, 'settle', 'turn/end settles the attempt')

const anonymous = emptyAttempt()
eq(
  applyProcessEvent(anonymous, { type: 'tool/call', data: { name: 'read', arguments: '{}' } }),
  { action: 'none' },
  'an anonymous tool/call is ignored',
)
eq(anonymous.tools, [], 'an anonymous tool/call creates no row')
applyProcessEvent(anonymous, { type: 'tool/call', data: { name: 'read', arguments: '{}' } })
eq(anonymous.tools.length, 0, 'two anonymous tool/calls still create no row')
applyProcessEvent(anonymous, { type: 'tool/call', data: { callId: 'c1', name: 'read', arguments: '{}' } })
eq(anonymous.tools[0].order, 1, 'the next identified call gets the first order')

/* ------------------------------------------------------------------ */
/* process-rows: snapshot replay                                       */
/* ------------------------------------------------------------------ */

const replay = replayAttemptRecords([
  { type: 'assistant/message', data: { stream: [{ type: 'text-chunks', texts: ['old turn'] }] } },
  { type: 'turn/start', data: { turn: 2 } },
  { type: 'assistant/attempt', data: { stream: [{ type: 'text-chunks', texts: ['current'] }] } },
  { type: 'tool/call', data: { callId: 'c1', name: 'read', arguments: '{"path":"a.txt"}' } },
])
eq(attemptAnswer(replay), 'current', 'replay only folds events after the latest turn/start')
eq(replay.tools.length, 1, 'replay applies the tool/call that follows the latest attempt')
eq(replay.tools[0].name, 'read', 'replayed tools keep their name')

const latestBase = replayAttemptRecords([
  { type: 'assistant/message', data: { stream: [{ type: 'text-chunks', texts: ['earlier'] }] } },
  { type: 'assistant/attempt', data: { stream: [{ type: 'text-chunks', texts: ['latest'] }] } },
])
eq(attemptAnswer(latestBase), 'latest', 'replay uses the latest assistant stream as its base')

const replayVariants = replayAttemptRecords([
  null,
  3,
  {},
  { event: null },
  { type: 'event' },
  { event: { type: 'tool/call', data: { callId: 'c1', name: 'pwsh', arguments: '{}' } } },
  { type: 'assistant/message', data: { stream: [{ type: 'text-chunks', texts: ['kept'] }] } },
  { event: { type: 'tool/result', data: { message: { toolCallId: 'c1', content: 'done' } } } },
])
eq(attemptAnswer(replayVariants), 'kept', 'wrapped and bare records are both replayed')
eq(replayVariants.tools[0].result, 'done', 'a wrapped tool/result after the base is applied')
eq(replayAttemptRecords(null).tools, [], 'a missing replay list yields an empty attempt')
eq(attemptHasContent(replayAttemptRecords([])), false, 'an empty replay list has no content')

/* ------------------------------------------------------------------ */
/* process-rows: presentation                                          */
/* ------------------------------------------------------------------ */

const presentation = emptyAttempt()
applyStreamFrame(presentation, {
  type: 'chunk',
  chunk: { type: 'reasoning-delta', text: 'first thought\n\nsecond thought' },
})
applyStreamFrame(presentation, {
  type: 'chunk',
  chunk: { type: 'tool-call-delta', id: 'c2', name: 'pwsh', argumentsDelta: '{"command":"npm test"}' },
})
applyStreamFrame(presentation, { type: 'chunk', chunk: { type: 'reasoning-delta', text: ' more' } })
const presented = attemptProcessRows(presentation)
eq(
  presented.map((row) => row.kind),
  ['reasoning', 'tool'],
  'reasoning keeps its original order while tools follow',
)
eq(presented[0].detail, 'first thought', 'a running reasoning line prefers the latest completed paragraph')
eq(presented[1].detail, 'npm test', 'a tool line uses the native summary')

const emptySummary = emptyAttempt()
applyProcessEvent(emptySummary, { type: 'tool/call', data: { callId: 'c1', name: 'read', arguments: '' } })
applyProcessEvent(emptySummary, { type: 'tool/result', data: { message: { toolCallId: 'c1', content: 'r1\nr2' } } })
const emptySummaryRow = attemptProcessRows(emptySummary)[0]
eq(emptySummaryRow.label, '读取', 'a named tool gets the native action label')
eq(emptySummaryRow.detail, 'r1', 'a tool with no arguments or summary falls back to its first result line')
eq(emptySummaryRow.state, 'ok', 'a settled tool reports its ok state')

const partialArgs = emptyAttempt()
applyProcessEvent(partialArgs, {
  type: 'tool/call',
  data: { callId: 'c1', name: 'pwsh', arguments: '{"command":"npm' },
})
eq(attemptProcessRows(partialArgs)[0].detail, '{"command":"npm', 'a partial JSON argument fragment becomes the detail')

const preparing = emptyAttempt()
applyProcessEvent(preparing, { type: 'tool/call', data: { callId: 'c1', name: 'edit', arguments: '{}' } })
preparing.tools[0].status = 'preparing'
eq(attemptProcessRows(preparing)[0].state, 'preparing', 'a preparing tool keeps its preparing state')

const emptyArgumentDetail = emptyAttempt()
applyProcessEvent(emptyArgumentDetail, {
  type: 'tool/call',
  data: { callId: 'c1', name: '', arguments: '{}' },
})
eq(attemptProcessRows(emptyArgumentDetail)[0].detail, '', 'empty JSON arguments are not shown as a detail')

const fieldlessArgumentDetail = emptyAttempt()
applyProcessEvent(fieldlessArgumentDetail, {
  type: 'tool/call',
  data: { callId: 'c1', name: '', arguments: '{"unknown":true}' },
})
eq(attemptProcessRows(fieldlessArgumentDetail)[0].detail, '', 'a fieldless JSON object is not shown as a detail')

const commandArgumentDetail = emptyAttempt()
applyProcessEvent(commandArgumentDetail, {
  type: 'tool/call',
  data: { callId: 'c1', name: '', arguments: '{"command":"npm test"}' },
})
eq(attemptProcessRows(commandArgumentDetail)[0].detail, 'npm test', 'a known JSON field is still used as the detail')

const unnamed = emptyAttempt()
applyProcessEvent(unnamed, { type: 'tool/call', data: { callId: 'c1' } })
applyProcessEvent(unnamed, { type: 'tool/result', data: { callId: 'c1', content: 'result only' } })
const unnamedRow = attemptProcessRows(unnamed)[0]
eq(unnamedRow.label, '工具调用', 'an anonymous tool uses the generic label')
eq(unnamedRow.detail, 'result only', 'an anonymous tool falls back to its result line')

eq(attemptProcessRows(emptyAttempt()), [], 'an empty attempt has no process rows')
eq(attemptProcessRows(null), [], 'a null attempt has no process rows')
eq(attemptHasContent({ tools: [] }), false, 'an empty tool list is not content')
eq(attemptHasContent({ tools: [{}] }), true, 'a tool row is content')

eq(formatProcessLine({ kind: 'reasoning' }), '✦ 思考', 'a reasoning line without a detail keeps its label')
eq(formatProcessLine({}), '▸ 工具调用', 'a tool line without fields uses the generic label')
eq(formatProcessLine(null), '▸ 工具调用', 'a non-object line degrades to the generic tool line')
eq(formatProcessLine({ kind: 'reasoning', label: '', detail: '  ' }), '✦ 思考', 'blank labels and details are omitted')
eq(
  formatProcessLine({ kind: 'tool', label: '运行命令', detail: 'npm test' }),
  '▸ 运行命令 · npm test',
  'a tool line keeps the native separator',
)

console.log('\nai frame modules unit: ' + checks + ' checks passed')

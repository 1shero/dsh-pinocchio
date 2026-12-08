/**
 * Conversation reducer unit test — run with
 * `node test/conversation.unit.smoke.mjs`.
 *
 * Unlike `test/conversation.smoke.mjs` (which loads the built `client.js` and
 * exercises the plugin seam), this suite imports `src/ai/conversation.js`
 * directly: the module is a factory, so the trace sink is injected and every
 * assertion runs against the real reducer without a browser or bundle.
 *
 * The frame shapes below are copied from a real session probe; see
 * `test/conversation.smoke.mjs` and docs/wiki/architecture.md.
 */
import { strict as assert } from 'node:assert'
import { createConversationReducer } from '../src/ai/conversation.js'

let checks = 0
function ok(label, value) {
  checks += 1
  if (!value) throw new Error('FAILED: ' + label)
  console.log('  ok  ' + label)
}

/** Collect the reducer's diagnostic events instead of sending them. */
function makeReducer() {
  const events = []
  const reducer = createConversationReducer({
    build: 'unit-test',
    trace: (event, fields) => events.push({ event, fields }),
  })
  return { reducer, events }
}

// The factory validates its one required dependency at the boundary.
assert.throws(() => createConversationReducer({ build: 'x' }), TypeError)
assert.throws(() => createConversationReducer({ trace: 'nope' }), TypeError)
checks += 1
console.log('  ok  factory rejects a missing trace sink')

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
ok(
  'factory returns the reducer functions',
  [
    textOfBlocks,
    viewBlocks,
    createConversation,
    upsertToolRow,
    applyEvent,
    applyStream,
    applyFrame,
    buildConversation,
  ].every((fn) => typeof fn === 'function'),
)

/* ------------------------------------------------------------------ */
/* pure block helpers                                                  */
/* ------------------------------------------------------------------ */

ok(
  'textOfBlocks joins text blocks only',
  textOfBlocks([
    { type: 'text', text: '第一行' },
    { type: 'reasoning', text: '不是文本' },
    { type: 'text' },
    { type: 'text', text: '第二行' },
  ]) === '第一行\n第二行',
)
ok('textOfBlocks tolerates non-arrays', textOfBlocks(null) === '' && textOfBlocks({}) === '')

const shape = viewBlocks([
  null,
  'nope',
  { type: 'text', text: '答' },
  { type: 'reasoning', text: '想' },
  { type: 'tool-call', id: 'c1', name: 'pwsh', arguments: '{}' },
  { type: 'image', attachment: { mime: 'image/png' } },
  { type: 'file', attachment: { path: 'a.txt' } },
  { type: 'unknown', text: '丢弃' },
])
ok(
  'viewBlocks keeps the rendered block kinds',
  shape.map((block) => block.type).join(',') === 'text,reasoning,tool-call,image,file',
)
ok('viewBlocks normalizes absent fields', shape[2].callId === 'c1' && shape[0].text === '答')
ok('viewBlocks tolerates non-arrays', viewBlocks(undefined).length === 0)

const empty = createConversation()
ok(
  'createConversation has the frozen model keys',
  empty.sessionId === null &&
    empty.header === null &&
    empty.cursor === 0 &&
    empty.seq === 0 &&
    Array.isArray(empty.rows) &&
    empty.tools &&
    empty.live === null &&
    empty.turns &&
    empty.activeTurn === 0 &&
    empty.requestConfig === null &&
    empty.projections === null &&
    empty.hasMore === false,
)
ok('createConversation keeps the session id', createConversation('s1').sessionId === 's1')

/* ------------------------------------------------------------------ */
/* user/message: the only user path                                    */
/* ------------------------------------------------------------------ */

const userEvent = {
  type: 'user/message',
  seq: 1,
  time: 1000,
  data: { role: 'user', id: 'm1', source: { kind: 'user' }, content: [{ type: 'text', text: '看看这个目录' }] },
}
const fromUser = buildConversation('s1', [{ type: 'event', event: userEvent }])
ok(
  'user/message becomes a user row',
  fromUser.rows.length === 1 &&
    fromUser.rows[0].kind === 'user' &&
    fromUser.rows[0].text === '看看这个目录' &&
    fromUser.rows[0].seq === 1 &&
    fromUser.rows[0].time === 1000,
)

const injected = buildConversation('s1', [
  {
    type: 'event',
    event: {
      type: 'user/message',
      seq: 2,
      time: 1001,
      data: { role: 'user', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: '注入上下文' }] },
    },
  },
])
ok('injected user/message sources produce no row', injected.rows.length === 0)

const replays = buildConversation('s1', [
  { type: 'event', event: userEvent },
  { type: 'event', event: userEvent },
])
ok('a replayed seq is folded once', replays.rows.length === 1 && replays.seq === 1)

/* ------------------------------------------------------------------ */
/* assistant/message and tool frames                                   */
/* ------------------------------------------------------------------ */

const snapshot = {
  type: 'snapshot',
  header: { id: 's1', cwd: 'D:\\workspace' },
  cursor: 12,
  hasMore: true,
  records: [
    { type: 'event', event: userEvent },
    { type: 'event', event: { type: 'turn/start', seq: 2, time: 1001, data: { turn: 1, step: 1 } } },
    { type: 'event', event: { type: 'step/start', seq: 3, time: 1002, data: { turn: 1, step: 1 } } },
    {
      type: 'event',
      event: {
        type: 'tool/call',
        seq: 4,
        time: 1003,
        data: { turn: 1, step: 1, callId: 'c1', name: 'pwsh', arguments: '{"command":"ls"}' },
      },
    },
    {
      type: 'event',
      event: {
        type: 'tool/result',
        seq: 5,
        time: 1004,
        data: {
          turn: 1,
          step: 1,
          message: {
            role: 'tool',
            toolCallId: 'c1',
            isError: false,
            id: 'm2',
            content: [{ type: 'text', text: 'a.txt' }],
          },
        },
      },
    },
    {
      type: 'event',
      event: {
        type: 'assistant/message',
        seq: 6,
        time: 1005,
        data: {
          turn: 1,
          step: 2,
          usage: { inputTokens: 10, outputTokens: 20 },
          message: {
            role: 'assistant',
            id: 'm3',
            content: [
              { type: 'reasoning', text: '想一想' },
              { type: 'text', text: '目录里只有一个文件' },
            ],
          },
        },
      },
    },
    { type: 'event', event: { type: 'workspace/changes', seq: 7, time: 1006, data: { turn: 1 } } },
    {
      type: 'event',
      event: { type: 'turn/end', seq: 8, time: 1007, data: { turn: 1, reason: { kind: 'completed' } } },
    },
  ],
}

const model = buildConversation('s1', [snapshot])
ok('snapshot keeps header/cursor/hasMore', model.header.id === 's1' && model.cursor === 12 && model.hasMore === true)
ok('rows are produced in order', model.rows.map((row) => row.kind).join(',') === 'user,tool,assistant')
ok(
  'tool/call upserts a running row',
  model.rows[1].key === 'call:c1' &&
    model.rows[1].name === 'pwsh' &&
    model.rows[1].arguments.includes('ls') &&
    model.rows[1].status === 'ok' &&
    model.rows[1].result === 'a.txt',
)
ok(
  'assistant keeps blocks and usage',
  model.rows[2].blocks.map((block) => block.type).join(',') === 'reasoning,text' &&
    model.rows[2].blocks[1].text === '目录里只有一个文件' &&
    model.rows[2].usage.outputTokens === 20,
)
ok(
  'turn timing is recorded from turn/start and turn/end',
  model.turns[1].start === 1001 &&
    model.turns[1].end === 1007 &&
    model.turns[1].reason === 'completed' &&
    model.activeTurn === 0,
)
ok('workspace/changes records the turn', model.changes && model.changes[1].seq === 7)
ok('highest seq is tracked', model.seq === 8)
ok('assistant shape is sampled once', events.filter((item) => item.event === 'assistant-shape').length === 1)
ok('turn snapshot is traced once per turn', events.filter((item) => item.event === 'turn-model').length === 1)

// A tool result without its call still renders as its own row.
const orphan = buildConversation('s1', [
  {
    type: 'event',
    event: {
      type: 'tool/result',
      seq: 9,
      time: 3000,
      data: { message: { role: 'tool', toolCallId: 'c9', isError: true, content: [{ type: 'text', text: '失败' }] } },
    },
  },
])
ok(
  'orphan tool result becomes an error row',
  orphan.rows.length === 1 && orphan.rows[0].kind === 'tool' && orphan.rows[0].status === 'error',
)
ok(
  'upsertToolRow ignores a missing call id',
  (() => {
    const target = createConversation()
    upsertToolRow(target, '', { name: 'x' })
    return target.rows.length === 0
  })(),
)

// request/header carries the config the options pickers reflect.
const headerModel = buildConversation('s1', [
  {
    type: 'event',
    event: {
      type: 'request/header',
      seq: 10,
      data: { header: { config: { provider: 'deepseek', model: 'v4', reasoningEffort: 'high' } } },
    },
  },
])
ok(
  'request/header keeps the request config',
  headerModel.requestConfig.provider === 'deepseek' &&
    headerModel.requestConfig.model === 'v4' &&
    headerModel.requestConfig.reasoningEffort === 'high',
)

// Turn errors and aborts surface as notices.
const failed = buildConversation('s1', [
  {
    type: 'event',
    event: {
      type: 'turn/end',
      seq: 11,
      time: 4000,
      data: { turn: 3, reason: { kind: 'error', error: { message: '额度不足' } } },
    },
  },
])
ok(
  'turn error becomes a notice',
  failed.rows.length === 1 &&
    failed.rows[0].kind === 'notice' &&
    failed.rows[0].tone === 'error' &&
    failed.rows[0].text === '额度不足',
)
const aborted = buildConversation('s1', [
  {
    type: 'event',
    event: { type: 'turn/end', seq: 12, time: 4001, data: { turn: 3, reason: { kind: 'aborted' } } },
  },
])
ok('aborted turn becomes a warn notice', aborted.rows.length === 1 && aborted.rows[0].tone === 'warn')

/* ------------------------------------------------------------------ */
/* assistant-stream frames                                             */
/* ------------------------------------------------------------------ */

const live = createConversation('s1')
applyFrame(live, { type: 'assistant-stream', frame: { type: 'start', attemptId: 'a1', revision: 1, turn: 2, step: 1 } })
ok('stream start opens a live attempt', live.live.text === '' && live.live.turn === 2 && live.activeTurn === 2)
applyFrame(live, {
  type: 'assistant-stream',
  frame: { type: 'chunk', attemptId: 'a1', revision: 1, index: 0, chunk: { type: 'text-delta', text: '正在' } },
})
applyFrame(live, {
  type: 'assistant-stream',
  frame: { type: 'chunk', attemptId: 'a1', revision: 1, index: 0, chunk: { type: 'text-delta', text: '整理' } },
})
applyFrame(live, {
  type: 'assistant-stream',
  frame: { type: 'chunk', attemptId: 'a1', revision: 1, index: 1, chunk: { type: 'reasoning-delta', text: '嗯' } },
})
ok('stream deltas accumulate per channel', live.live.text === '正在整理' && live.live.reasoning === '嗯')
applyFrame(live, {
  type: 'assistant-stream',
  frame: { type: 'chunk', attemptId: 'a1', revision: 1, index: 2, chunk: { type: 'other-delta', text: '丢弃' } },
})
ok('unknown stream chunks are ignored', live.live.text === '正在整理' && live.live.reasoning === '嗯')
applyFrame(live, {
  type: 'assistant-stream',
  frame: { type: 'end', attemptId: 'a1', revision: 1, outcome: { kind: 'committed' } },
})
ok('stream end clears the live attempt', live.live === null)

const orphanChunk = createConversation('s1')
applyFrame(orphanChunk, {
  type: 'assistant-stream',
  frame: { type: 'chunk', chunk: { type: 'text-delta', text: '续' } },
})
ok('a chunk without start still opens a live attempt', orphanChunk.live.text === '续')

/* ------------------------------------------------------------------ */
/* applyFrame contract                                                 */
/* ------------------------------------------------------------------ */

const target = createConversation('s1')
ok('applyFrame returns the model it folded into', applyFrame(target, { type: 'event', event: userEvent }) === target)
ok('applyFrame ignores a non-object frame', applyFrame(target, null) === target && applyFrame(target, 'x') === target)
ok(
  'applyFrame ignores an unknown frame type',
  applyFrame(target, { type: 'mux/ping' }) === target && target.rows.length === 1,
)

const rebuilt = buildConversation('s1', [snapshot])
applyFrame(rebuilt, snapshot)
ok('a second snapshot rebuilds instead of duplicating', rebuilt.rows.length === 3 && rebuilt.seq === 8)

const seeded = buildConversation('s1', [
  {
    type: 'snapshot',
    header: { id: 's1', cwd: 'D:\\workspace' },
    cursor: 12,
    hasMore: false,
    records: [],
    assistantStream: {
      revision: 4,
      activeAttempt: {
        attemptId: 'a2',
        startedAfterSeq: 12,
        turn: 2,
        step: 1,
        nextIndex: 2,
        stream: [{ type: 'text-chunks', time0: 1, index: 0, dt: [], texts: ['已经生成', '的开头'] }],
      },
    },
  },
])
ok(
  'snapshot seeds the running attempt',
  seeded.live.text === '已经生成的开头' && seeded.live.turn === 2 && seeded.activeTurn === 2,
)

/* ------------------------------------------------------------------ */
/* unknown events and malformed frames                                 */
/* ------------------------------------------------------------------ */

const noisy = buildConversation('s1', [
  { type: 'event', event: { type: 'job/registered', seq: 20, time: 5000, data: { jobId: 'j1' } } },
  {
    type: 'event',
    event: { type: 'session-log-deepseek/delivery-accepted', seq: 21, time: 5001, data: { throughSeq: 21 } },
  },
  { type: 'event', event: { type: 'step/start', seq: 22, time: 5002, data: { turn: 1, step: 1 } } },
])
ok('unrelated events produce no rows', noisy.rows.length === 0 && noisy.seq === 22)

const malformed = buildConversation('s1', [
  null,
  42,
  'snapshot',
  [],
  {},
  { type: 'event' },
  { type: 'event', event: null },
  { type: 'event', event: 'nope' },
  { type: 'assistant-stream' },
  { type: 'snapshot', records: [null, {}, { type: 'event' }, { event: {} }], cursor: 'x', hasMore: 'yes' },
  {
    type: 'event',
    event: {
      type: 'user/message',
      seq: 30,
      time: 6000,
      data: { role: 'user', source: { kind: 'user' }, content: '不是数组' },
    },
  },
  {
    type: 'event',
    event: {
      type: 'assistant/message',
      seq: 31,
      data: { message: { role: 'assistant', content: '不是数组' }, usage: null },
    },
  },
])
ok('malformed frames do not throw or invent rows', malformed.rows.length === 2)
ok(
  'malformed content degrades to empty text/blocks',
  malformed.rows[0].text === '' && Array.isArray(malformed.rows[1].blocks) && malformed.rows[1].blocks.length === 0,
)
ok('non-numeric snapshot fields fall back to defaults', malformed.cursor === 0 && malformed.hasMore === true)

/* ------------------------------------------------------------------ */
/* factory scope: one sampler per instance, no module-level state      */
/* ------------------------------------------------------------------ */

const first = makeReducer()
const second = makeReducer()
for (let index = 0; index < 5; index += 1) {
  first.reducer.buildConversation('s1', [
    {
      type: 'event',
      event: {
        type: 'user/message',
        seq: index + 1,
        time: 7000 + index,
        data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '第 ' + index + ' 条' }] },
      },
    },
  ])
}
ok(
  'user shape sampling is capped at three per reducer',
  first.events.filter((item) => item.event === 'user-shape').length === 3,
)
ok('a second reducer keeps its own sampling state', second.events.length === 0)
second.reducer.buildConversation('s1', [
  {
    type: 'event',
    event: {
      type: 'user/message',
      seq: 1,
      time: 9000,
      data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '新实例' }] },
    },
  },
])
ok('the fresh reducer samples again', second.events.filter((item) => item.event === 'user-shape').length === 1)
ok('trace events carry the injected build label', first.events[0].fields.build === 'unit-test')

console.log('\nconversation reducer unit: ' + checks + ' checks passed')

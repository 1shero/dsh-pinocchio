/**
 * Derived-row cache smoke test — run with `node test/row-cache.smoke.mjs`.
 *
 * `row-cache.js` is React-free, so this harness imports it directly (no
 * browser, no React, no Host RPC). It covers the cache-key matrix required by
 * docs/wiki/ai-parallel/wave5/README.md:
 *   - a hit for identical `conv.rows` / `ai.pending` / `ai.busy`;
 *   - a miss when committed rows change, including the reducer's in-place
 *     append and in-place tool-row rewrites;
 *   - a miss when the pending list or the busy flag changes;
 *   - no invalidation for live stream text (`conv.live`);
 *   - recycled process/tool-group identity after a pending update, i.e. the
 *     cache cooperates with the row memo instead of defeating it.
 *
 * `createColumnSim` mirrors the call site in `src/ai/unit-view.js`: observe once
 * per render, then resolve inside a `useMemo` (or directly in the fallback).
 */
import { strict as assert } from 'node:assert'
import { deriveRows } from '../src/ai/rows.js'
import { createRowCache } from '../src/ai/row-cache.js'
import { reconcileRows } from '../src/ai/row-memo.js'

let checks = 0
// Value-first so each assertion reads naturally: ok(condition, 'label').
function ok(value, label) {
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
const kinds = (rows) => rows.map((row) => row.kind)
const keys = (rows) => rows.map((row) => row.key)

// Row shapes match the reducer in src/app.js (`kind`, `key`, `seq`/`callId`).
function user(seq, text, extra) {
  return { kind: 'user', key: 'seq:' + seq, seq, time: 1000 + seq, text, ...extra }
}
function assistant(seq, text, extra) {
  return { kind: 'assistant', key: 'seq:' + seq, seq, turn: 1, blocks: [{ type: 'text', text }], ...extra }
}
function reasoning(seq, text, turn = 1) {
  return { kind: 'assistant', key: 'seq:' + seq, seq, turn, blocks: [{ type: 'reasoning', text }] }
}
function tool(callId, extra) {
  return {
    kind: 'tool',
    key: 'call:' + callId,
    callId,
    name: 'read',
    arguments: '{}',
    result: '',
    status: 'running',
    ...extra,
  }
}
const EMPTY_ROWS = Object.freeze([])
const EMPTY_PENDING = Object.freeze([])

function createColumnSim(options = {}) {
  const cache = createRowCache()
  const useMemo = options.useMemo !== false
  // The column keeps the last reconciled list in a ref (`rowMemoRef`).
  let memo = { sessionId: null, rows: [] }
  let derives = 0
  let memoRevision = null
  let memoRows = null
  const sim = {
    get derives() {
      return derives
    },
    render(conv, ai) {
      const sessionId = conv && conv.sessionId ? conv.sessionId : null
      const rows = conv && Array.isArray(conv.rows) ? conv.rows : EMPTY_ROWS
      const pendingList = ai && Array.isArray(ai.pending) ? ai.pending : EMPTY_PENDING
      const pendingRows = pendingList.filter((entry) => {
        if (!entry || !entry.requestId) return false
        if (entry.sessionId) return entry.sessionId === sessionId
        return !sessionId && Boolean(ai.busy)
      })
      const revision = cache.observe({ sessionId, rows, pending: pendingList, busy: ai && ai.busy })
      const compute = () => {
        derives += 1
        const pendingInput = pendingRows.map((entry) =>
          Object.assign({}, entry, {
            kind: 'pending',
            key: entry.key || 'pending:' + entry.requestId,
            text: entry.text,
          }),
        )
        const next = deriveRows(rows.concat(pendingInput), { busy: ai && ai.busy })
        if (memo.sessionId !== sessionId) memo = { sessionId, rows: [] }
        const reconciled = reconcileRows(memo.rows, next)
        memo.rows = reconciled
        return reconciled
      }
      // `useMemo` path: the hook is skipped when the revision did not change.
      if (useMemo && revision === memoRevision) return memoRows
      memoRevision = revision
      // Fallback path (no `React.useMemo`): called every render, still cached.
      memoRows = cache.resolve(revision, compute)
      return memoRows
    },
  }
  return sim
}

console.log('row cache smoke\n')

// ---------------------------------------------------------------------------
// Hit: identical rows/pending/busy reuses the same derived list
// ---------------------------------------------------------------------------
const conv = {
  sessionId: 's1',
  rows: [user(1, '你好'), assistant(2, '收到')],
  live: null,
}
const ai = { pending: [], busy: false }
const column = createColumnSim()
const first = column.render(conv, ai)
eq(column.derives, 1, 'the first render derives the rows')
eq(kinds(first), ['user', 'assistant'], 'the first render produces the conversation rows')

// A store patch creates a new `ai` object but keeps the same fields: that must
// not invalidate the cache.
const second = column.render(conv, Object.assign({}, ai))
ok(second === first, 'an unchanged render reuses the derived row list')
eq(column.derives, 1, 'an unchanged render does not derive again')

const fallbackColumn = createColumnSim({ useMemo: false })
const fallbackFirst = fallbackColumn.render(conv, ai)
const fallbackSecond = fallbackColumn.render(conv, Object.assign({}, ai))
ok(fallbackSecond === fallbackFirst, 'the no-useMemo fallback returns the cached list')
eq(fallbackColumn.derives, 1, 'the no-useMemo fallback does not derive again')

// ---------------------------------------------------------------------------
// Live-only streaming: text changes never invalidate committed rows
// ---------------------------------------------------------------------------
const liveRows = [user(1, '开始'), assistant(2, '先回答')]
const liveConv = { sessionId: 's1', rows: liveRows, live: { text: '', reasoning: '' } }
const liveAi = { pending: [], busy: true }
const liveColumn = createColumnSim()
const liveBase = liveColumn.render(liveConv, liveAi)
eq(liveColumn.derives, 1, 'the live turn derives once')
for (const chunk of ['正在', ' 整理', '答案']) {
  liveConv.live.text += chunk
  liveConv.live.reasoning += '嗯'
  const rendered = liveColumn.render(liveConv, Object.assign({}, liveAi))
  ok(rendered === liveBase, 'a streamed chunk keeps the committed row list')
}
eq(liveColumn.derives, 1, 'streaming text never re-derives committed rows')

// A committed message still invalidates after any number of chunks.
liveConv.live = null
liveAi.busy = false
liveConv.rows.push(assistant(3, '完整回答'))
const afterLive = liveColumn.render(liveConv, liveAi)
ok(afterLive !== liveBase, 'a committed row after streaming is a cache miss')
eq(liveColumn.derives, 2, 'the committed row derives exactly once')
ok(keys(afterLive).includes('seq:3'), 'the committed row is rendered')

// ---------------------------------------------------------------------------
// Committed rows changed: in-place append and replaced arrays
// ---------------------------------------------------------------------------
const appendConv = { sessionId: 's1', rows: [user(1, '第一条')], live: { text: '流式中' } }
const appendAi = { pending: [], busy: true }
const appendColumn = createColumnSim()
const beforeAppend = appendColumn.render(appendConv, appendAi)
ok(appendColumn.derives === 1, 'the in-place append scenario starts cached')
// applyEvent pushes into the existing array; its reference does not change.
appendConv.rows.push(assistant(2, '回复', { turn: 1 }))
const afterAppendRows = appendColumn.render(appendConv, appendAi)
ok(afterAppendRows !== beforeAppend, 'an in-place append invalidates the cache')
eq(appendColumn.derives, 2, 'an in-place append derives once')
eq(keys(afterAppendRows), ['seq:1', 'seq:2'], 'the appended row is included')

// Snapshot resets and prepends replace the array; even equal content is a miss
// (conservative, never stale). The row memo then recycles the equal rows, so the
// list identity survives a snapshot that carried the same messages.
const replaced = appendColumn.render(
  {
    sessionId: 's1',
    rows: appendConv.rows.slice(),
    live: appendConv.live,
  },
  appendAi,
)
eq(appendColumn.derives, 3, 'a replaced row array derives once')
eq(keys(replaced), keys(afterAppendRows), 'a replaced row array derives the same content')
ok(replaced === afterAppendRows, 'the row memo recycles equal rows after a snapshot reset')

// ---------------------------------------------------------------------------
// Committed rows changed: tool rows are rewritten in place by the reducer
// ---------------------------------------------------------------------------
const toolConv = {
  sessionId: 's1',
  rows: [user(1, '跑一下'), tool('c1')],
  live: null,
}
const toolAi = { pending: [], busy: true }
const toolColumn = createColumnSim()
const toolBefore = toolColumn.render(toolConv, toolAi)
const toolRowBefore = toolBefore.find((row) => row.kind === 'tool')
ok(toolRowBefore && toolRowBefore.status === 'running', 'the running tool row is rendered')
const toolRow = toolConv.rows[1]
const mutations = [
  [
    'name',
    'pwsh',
    (row) => {
      row.name = 'pwsh'
    },
  ],
  [
    'arguments',
    '{"command":"ls"}',
    (row) => {
      row.arguments = '{"command":"ls"}'
    },
  ],
  [
    'result',
    'a.txt',
    (row) => {
      row.result = 'a.txt'
    },
  ],
  [
    'status',
    'ok',
    (row) => {
      row.status = 'ok'
    },
  ],
]
let previousRows = toolBefore
for (const [field, value, mutate] of mutations) {
  mutate(toolRow)
  previousRows = toolColumn.render(toolConv, toolAi)
  const rendered = previousRows.find((row) => row.kind === 'tool')
  eq(rendered[field], value, 'an in-place ' + field + ' rewrite is rendered')
}
eq(toolColumn.derives, 1 + mutations.length, 'every in-place tool rewrite derives once')

// An unchanged tool render after the rewrites is a hit again.
const toolSettled = toolColumn.render(toolConv, Object.assign({}, toolAi))
ok(toolSettled === previousRows, 'the settled tool row is cached')
eq(toolColumn.derives, 1 + mutations.length, 'a settled tool row does not derive again')

// ---------------------------------------------------------------------------
// Pending changed
// ---------------------------------------------------------------------------
const pendingConv = { sessionId: 's1', rows: [user(1, '先问')], live: null }
const pendingAi = { pending: [{ requestId: 'req-1', sessionId: 's1', text: '排队中' }], busy: true }
const pendingColumn = createColumnSim()
const pendingFirst = pendingColumn.render(pendingConv, pendingAi)
ok(keys(pendingFirst).includes('pending:req-1'), 'the optimistic pending row is rendered')
pendingAi.pending = pendingAi.pending.concat([{ requestId: 'req-2', sessionId: 's1', text: '第二条' }])
const pendingSecond = pendingColumn.render(pendingConv, pendingAi)
ok(pendingSecond !== pendingFirst, 'a changed pending list invalidates the cache')
ok(keys(pendingSecond).includes('pending:req-2'), 'the new pending row is rendered')
eq(pendingColumn.derives, 2, 'a pending change derives once')
// The echo replaces the optimistic row with a committed one and drops pending.
pendingAi.pending = []
pendingConv.rows.push(user(2, '第一条', { requestId: 'req-1' }))
const pendingEchoed = pendingColumn.render(pendingConv, pendingAi)
ok(!keys(pendingEchoed).some((key) => key.startsWith('pending:')), 'the echoed pending row disappears')
eq(pendingColumn.derives, 3, 'the echo derives once')

// ---------------------------------------------------------------------------
// Busy changed: the same rows fold differently
// ---------------------------------------------------------------------------
const busyRows = [user(1, '做一下'), reasoning(2, '先想', 1), tool('c1')]
const busyConv = { sessionId: 's1', rows: busyRows, live: null }
const busyColumn = createColumnSim()
const idle = busyColumn.render(busyConv, { pending: [], busy: false })
const busy = busyColumn.render(busyConv, { pending: [], busy: true })
ok(busy !== idle, 'flipping busy invalidates the cache')
eq(kinds(idle), ['user', 'process'], 'an idle turn folds its process run')
eq(kinds(busy), ['user', 'assistant', 'tool'], 'a busy turn keeps the trailing run expanded')
eq(busyColumn.derives, 2, 'a busy flip derives once')
const idleAgain = busyColumn.render(busyConv, { pending: [], busy: false })
ok(idleAgain !== busy && kinds(idleAgain).join(',') === 'user,process', 'flipping busy back restores the folded form')
eq(busyColumn.derives, 3, 'the second busy flip derives once')

// ---------------------------------------------------------------------------
// Session switch
// ---------------------------------------------------------------------------
const switchColumn = createColumnSim()
const sessionOne = switchColumn.render(
  { sessionId: 's1', rows: [user(1, 'a')], live: null },
  { pending: [], busy: false },
)
const sessionTwo = switchColumn.render(
  { sessionId: 's2', rows: [assistant(1, 'b')], live: null },
  { pending: [], busy: false },
)
ok(sessionTwo !== sessionOne, 'a session switch invalidates the cache')
eq(kinds(sessionTwo), ['assistant'], 'the new session rows are rendered')
eq(switchColumn.derives, 2, 'a session switch derives once')

// ---------------------------------------------------------------------------
// Row-memo cooperation: pending updates keep process/tool-group identity
// ---------------------------------------------------------------------------
const processRows = [
  user(1, '做一下'),
  reasoning(2, '先想', 1),
  tool('c1', { name: 'edit', arguments: JSON.stringify({ path: 'a.js', old_string: 'x', new_string: 'x\ny' }) }),
  assistant(3, '完成', { turn: 1 }),
]
const processConv = { sessionId: 's1', rows: processRows, live: null }
const processAi = { pending: [], busy: false }
const processColumn = createColumnSim()
const processBefore = processColumn.render(processConv, processAi)
const processRowBefore = processBefore.find((row) => row.kind === 'process')
ok(processRowBefore, 'the finished turn folds into one process row')
processAi.pending = [{ requestId: 'req-9', sessionId: 's1', text: '追加' }]
const processAfter = processColumn.render(processConv, processAi)
const processRowAfter = processAfter.find((row) => row.kind === 'process')
ok(processAfter !== processBefore, 'a pending update recomputes the list')
ok(processRowAfter === processRowBefore, 'the process row keeps its identity across a pending update')
ok(
  processAfter.find((row) => row.kind === 'user') === processBefore.find((row) => row.kind === 'user'),
  'committed rows keep their identity across a pending update',
)
ok(keys(processAfter).includes('pending:req-9'), 'the pending row is appended after the committed rows')

const groupRows = [
  user(1, '并行'),
  tool('g1', { status: 'ok' }),
  tool('g2', { status: 'ok' }),
  tool('g3', { status: 'ok' }),
]
const groupConv = { sessionId: 's1', rows: groupRows, live: null }
const groupAi = { pending: [], busy: true }
const groupColumn = createColumnSim()
const groupBefore = groupColumn.render(groupConv, groupAi)
const groupRowBefore = groupBefore.find((row) => row.kind === 'tool-group')
ok(groupRowBefore, 'three trailing tools fold into a tool group')
groupAi.pending = [{ requestId: 'req-10', sessionId: 's1', text: '继续' }]
const groupAfter = groupColumn.render(groupConv, groupAi)
ok(
  groupAfter.find((row) => row.kind === 'tool-group') === groupRowBefore,
  'the tool group keeps its identity across a pending update',
)
ok(
  groupRowBefore.memberKeys.every((key) =>
    groupAfter.find((row) => row.kind === 'tool-group').memberKeys.includes(key),
  ),
  'the tool group keeps its member keys',
)

// Live-only rendering after the pending update reuses the list again.
groupAi.pending = groupAi.pending.slice()
groupConv.live = { text: '流式尾巴' }
const groupLive = groupColumn.render(groupConv, groupAi)
ok(groupLive === groupAfter, 'live-only rendering after a pending update is a hit')

// ---------------------------------------------------------------------------
// Defensive: empty / missing conversation input keeps a stable revision
// ---------------------------------------------------------------------------
const emptyColumn = createColumnSim()
const emptyFirst = emptyColumn.render(null, null)
const emptySecond = emptyColumn.render(null, { pending: EMPTY_PENDING, busy: false })
ok(emptySecond === emptyFirst, 'a window without a conversation keeps its cached empty list')
eq(emptyColumn.derives, 1, 'a window without a conversation derives once')

const directCache = createRowCache()
const directFirst = directCache.observe({ rows: EMPTY_ROWS, pending: EMPTY_PENDING, busy: false })
const directSecond = directCache.observe({ rows: EMPTY_ROWS, pending: EMPTY_PENDING, busy: false })
eq(directSecond, directFirst, 'normalized empty inputs keep the same revision')
const missingCache = createRowCache()
eq(missingCache.observe(), missingCache.observe({}), 'missing inputs normalize to the same revision')
const emptyValue = directCache.resolve(directFirst, () => ['derived'])
ok(
  directCache.resolve(directFirst, () => ['recomputed']) === emptyValue,
  'resolve returns the cached value for the same revision',
)
const staleValue = directCache.resolve(directFirst - 1, () => ['stale'])
ok(staleValue[0] === 'stale', 'resolve computes for an uncached revision')

console.log('\nrow cache smoke: ' + checks + ' checks passed')

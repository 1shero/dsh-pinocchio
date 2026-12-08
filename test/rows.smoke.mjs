/**
 * Row-model smoke test — run with `node test/rows.smoke.mjs`.
 *
 * `deriveRows` is a pure function over the conversation reducer's rows, so this
 * harness imports it directly (no browser, no React, no Host RPC). The matrix
 * follows docs/wiki/ai-parallel/test-plan.md:
 *   empty list, ordering, tool grouping threshold, finished-turn folding,
 *   pending rows, floating approvals/questions, and key stability under
 *   prepending older rows (including rewriting a process group's first row).
 */
import { strict as assert } from 'node:assert'
import {
  chronologicalRows,
  deriveRows,
  groupEditStats,
  segmentRows,
  toolArguments,
  toolDiff,
  toolSummary,
} from '../src/ai/rows.js'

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
    status: 'ok',
    ...extra,
  }
}
function notice(seq, text) {
  return { kind: 'notice', key: 'seq:' + seq, seq, tone: 'warn', text }
}
function pending(requestId, text) {
  return { kind: 'pending', requestId, text }
}
function approval(eventId, extra) {
  return { kind: 'approval', eventId, approval: { eventId }, title: '需要确认', ...extra }
}
function question(eventId, extra) {
  return { kind: 'question', eventId, question: { eventId }, questions: [], ...extra }
}
function change(turn, seq) {
  return { kind: 'change', turn, seq, files: [] }
}
function artifact(id, seq) {
  return { kind: 'artifact', id, seq, title: 'artifact' }
}

console.log('rows smoke\n')

// ---------------------------------------------------------------------------
// Empty / malformed input
// ---------------------------------------------------------------------------
eq(deriveRows([]), [], 'empty list yields no rows')
eq(deriveRows(), [], 'missing input yields no rows')
eq(deriveRows([null, {}, 'x', { text: 'no kind' }]), [], 'malformed rows are ignored')
eq(kinds(deriveRows([user(1, 'hi')], null)), ['user'], 'null options use defaults')

// ---------------------------------------------------------------------------
// Basic order
// ---------------------------------------------------------------------------
const basic = deriveRows([user(1, '你好'), assistant(2, '收到'), notice(3, '已中断')])
eq(kinds(basic), ['user', 'assistant', 'notice'], 'user/assistant/notice keep input order')
eq(keys(basic), ['seq:1', 'seq:2', 'seq:3'], 'basic rows keep their seq keys')
ok('an assistant row with text stays a plain row', basic[1].kind === 'assistant' && basic[1].blocks[0].text === '收到')

// ---------------------------------------------------------------------------
// Tool grouping threshold
// ---------------------------------------------------------------------------
const twoTools = deriveRows([tool('c1'), tool('c2')], { foldProcess: false })
eq(kinds(twoTools), ['tool', 'tool'], 'two consecutive tools stay separate')
eq(keys(twoTools), ['call:c1', 'call:c2'], 'separate tools keep their call keys')

const threeTools = deriveRows([tool('c1'), tool('c2'), tool('c3')], { foldProcess: false })
eq(kinds(threeTools), ['tool-group'], 'three consecutive tools merge')
eq(threeTools[0].key, 'toolgroup:call:c3', 'tool group key uses the last tool, not the first')
eq(threeTools[0].memberKeys, ['call:c1', 'call:c2', 'call:c3'], 'tool group exposes member keys')
eq(threeTools[0].count, 3, 'tool group counts its members')
eq(
  threeTools[0].rows.map((row) => row.name),
  ['read', 'read', 'read'],
  'tool group keeps the tool rows',
)

const thresholdTwo = deriveRows([tool('c1'), tool('c2')], { foldProcess: false, toolGroupThreshold: 2 })
eq(kinds(thresholdTwo), ['tool-group'], 'a custom threshold of 2 groups two tools')

const groupingDisabled = deriveRows([tool('c1'), tool('c2'), tool('c3')], { foldProcess: false, toolGroupThreshold: 0 })
eq(kinds(groupingDisabled), ['tool', 'tool', 'tool'], 'threshold < 2 disables grouping')

const brokenRun = deriveRows(
  [tool('c1'), tool('c2', { status: 'error' }), tool('c3', { status: 'running' }), reasoning(9, '思考'), tool('c4')],
  { foldProcess: false, toolGroupThreshold: 2 },
)
eq(kinds(brokenRun), ['tool-group', 'assistant', 'tool'], 'a reasoning row breaks a tool run')
eq(brokenRun[0].status, 'error', 'tool group status prefers error')
eq(brokenRun[0].memberKeys, ['call:c1', 'call:c2', 'call:c3'], 'the group keeps the first run only')

const runningGroup = deriveRows(
  [tool('r1', { status: 'running' }), tool('r2', { status: 'running' }), tool('r3', { status: 'running' })],
  { foldProcess: false },
)
eq(runningGroup[0].status, 'running', 'tool group status is running while any call is pending')

const twoInsideTurn = deriveRows([reasoning(1, 'x'), tool('c1'), tool('c2'), assistant(3, 'done')])
eq(kinds(twoInsideTurn), ['process', 'assistant'], 'a finished turn folds its process run')
eq(
  twoInsideTurn[0].memberKeys,
  ['seq:1', 'call:c1', 'call:c2'],
  'fewer than three tools stay individual inside a process row',
)
eq(
  twoInsideTurn[0].rows.map((row) => row.kind),
  ['assistant', 'tool', 'tool'],
  'process members keep their kinds',
)

// ---------------------------------------------------------------------------
// Finished-turn process folding
// ---------------------------------------------------------------------------
const folded = deriveRows([
  user(1, '做一下'),
  reasoning(20, '先想', 1),
  tool('c1'),
  assistant(30, '完成了', { turn: 1 }),
])
eq(kinds(folded), ['user', 'process', 'assistant'], 'a closed process run folds into one process row')
const processRow = folded[1]
eq(processRow.key, 'process:call:c1', 'process key uses the last member key')
eq(processRow.turn, 1, 'process row keeps its turn number')
eq(processRow.memberKeys, ['seq:20', 'call:c1'], 'process row exposes member keys')
eq(
  processRow.rows.map((row) => row.kind),
  ['assistant', 'tool'],
  'process members are derived rows',
)
eq(processRow.count, 2, 'process row counts visible members')
eq(processRow.toolCount, 1, 'process row counts tool calls')
eq(processRow.stats, null, 'process stats are null when no file was edited')

const runningTail = deriveRows([user(1, '做一下'), reasoning(20, '先想', 1), tool('c1')], { busy: true })
eq(kinds(runningTail), ['user', 'assistant', 'tool'], 'busy keeps the trailing process run expanded')
eq(runningTail[2].status, 'ok', 'expanded trailing tool keeps its status')

const closedWhileBusy = deriveRows(
  [user(1, '做一下'), reasoning(20, '先想', 1), tool('c1'), assistant(30, '完成', { turn: 1 })],
  { busy: true },
)
eq(kinds(closedWhileBusy), ['user', 'process', 'assistant'], 'busy still folds a run closed by a visible row')

const olderTurnWhileBusy = deriveRows([user(1, '做一下'), reasoning(20, '先想', 1), tool('c1')], {
  busy: true,
  activeTurn: 2,
})
eq(kinds(olderTurnWhileBusy), ['user', 'process'], 'an older turn folds while a newer turn runs')

const activeTurnTail = deriveRows([user(1, '做一下'), reasoning(20, '先想', 1), tool('c1')], {
  busy: true,
  activeTurn: 1,
})
eq(kinds(activeTurnTail), ['user', 'assistant', 'tool'], 'the active turn keeps its tail expanded')

const toolOnlyNewTurn = deriveRows([user(1, '一'), assistant(2, '完成', { turn: 1 }), user(3, '二'), tool('c9')], {
  busy: true,
  activeTurn: 2,
})
eq(
  kinds(toolOnlyNewTurn),
  ['user', 'assistant', 'user', 'tool'],
  'a tool-only run after a new user message stays visible',
)

const unfoldDisabled = deriveRows([user(1, '做一下'), reasoning(20, '先想'), tool('c1'), assistant(30, '完成')], {
  foldProcess: false,
})
eq(kinds(unfoldDisabled), ['user', 'assistant', 'tool', 'assistant'], 'foldProcess false keeps process members as rows')

const whitespaceOnly = deriveRows([
  user(1, '做一下'),
  { kind: 'assistant', key: 'seq:2', seq: 2, turn: 1, blocks: [{ type: 'text', text: '   ' }] },
  assistant(3, '完成'),
])
eq(kinds(whitespaceOnly), ['user', 'process', 'assistant'], 'whitespace-only assistant text counts as a process row')

const twoRuns = deriveRows(
  [
    user(1, 'go'),
    reasoning(2, 'plan', 1),
    tool('c1'),
    assistant(3, 'mid', { turn: 1 }),
    reasoning(4, 'more', 1),
    tool('c2'),
  ],
  { busy: true },
)
eq(kinds(twoRuns), ['user', 'process', 'assistant', 'assistant', 'tool'], 'only the trailing run stays open while busy')

const approvalBreak = deriveRows([
  reasoning(1, 'x'),
  tool('c1'),
  approval('a1', { seq: 2 }),
  tool('c2'),
  assistant(3, 'done'),
])
eq(
  kinds(approvalBreak),
  ['process', 'approval', 'process', 'assistant'],
  'an interactive row breaks and closes a process run',
)
eq(
  keys(approvalBreak),
  ['process:call:c1', 'approval:a1', 'process:call:c2', 'seq:3'],
  'both process runs keep their own keys',
)

const editProcess = deriveRows([
  reasoning(2, 'edit', 1),
  tool('edit-1', {
    name: 'edit',
    arguments: JSON.stringify({ path: 'src/a.js', old_string: 'one', new_string: 'one\ntwo' }),
  }),
  assistant(3, 'done', { turn: 1 }),
])
eq(editProcess[0].stats, { files: 1, added: 1, removed: 0 }, 'process stats aggregate file edits')

// ---------------------------------------------------------------------------
// Pending rows
// ---------------------------------------------------------------------------
const withPending = deriveRows([user(1, 'hi'), pending('req-1', '排队中')])
eq(kinds(withPending), ['user', 'pending'], 'a pending row renders after committed rows')
eq(withPending[1].key, 'pending:req-1', 'pending key uses the requestId')

const echoed = deriveRows([user(1, 'hi'), user(2, '排队中', { requestId: 'req-1' }), pending('req-1', '排队中')])
eq(kinds(echoed), ['user', 'user'], 'a pending row disappears once its echo has the requestId')
eq(keys(echoed), ['seq:1', 'seq:2'], 'the echoed user row keeps its seq key')

const duplicatePending = deriveRows([pending('req-2', 'a'), pending('req-2', 'b')])
eq(kinds(duplicatePending), ['pending'], 'duplicate pending rows collapse')
eq(duplicatePending[0].text, 'a', 'the first pending row wins')

const nestedPending = deriveRows([{ kind: 'pending', request: { requestId: 'req-3' }, text: 'x' }])
eq(nestedPending[0].key, 'pending:req-3', 'pending requestId can be nested in request')

// ---------------------------------------------------------------------------
// Floating approval / question
// ---------------------------------------------------------------------------
const floating = deriveRows([user(1, '开始'), assistant(2, '回答'), approval('a1'), question('q1')])
eq(kinds(floating), ['user', 'assistant', 'approval', 'question'], 'floating approvals/questions append at the end')
eq(keys(floating), ['seq:1', 'seq:2', 'approval:a1', 'question:q1'], 'approval/question keys use eventId')

const withSeq = deriveRows([user(1), approval('a2', { seq: 2 }), user(3)])
eq(kinds(withSeq), ['user', 'approval', 'user'], 'an approval with a positive seq keeps its stream position')

const floatingFirst = deriveRows([user(1), pending('r1', 'x'), approval('a1'), question('q1')])
eq(
  kinds(floatingFirst),
  ['user', 'approval', 'question', 'pending'],
  'floating approvals/questions precede pending rows',
)

const nestedApproval = deriveRows([{ type: 'approval', approval: { eventId: 'ev-9', title: '确认' }, seq: 0 }])
eq(nestedApproval[0].kind, 'approval', 'frame-shaped approval is normalized to a row')
eq(nestedApproval[0].key, 'approval:ev-9', 'a nested approval eventId drives the key')

const nestedQuestion = deriveRows([{ type: 'question', question: { eventId: 'q-9' } }])
eq(nestedQuestion[0].key, 'question:q-9', 'a nested question eventId drives the key')

// ---------------------------------------------------------------------------
// Change / artifact
// ---------------------------------------------------------------------------
const cards = deriveRows([assistant(1, '完成', { turn: 2 }), change(2, 2), artifact('art-1', 3)])
eq(kinds(cards), ['assistant', 'change', 'artifact'], 'change and artifact rows keep stream order')
eq(keys(cards), ['seq:1', 'change:turn:2', 'artifact:art-1'], 'change/artifact keys are stable and index-free')

const customChange = deriveRows([{ kind: 'change', key: 'change:custom', turn: 2, seq: 5 }])
eq(customChange[0].key, 'change:custom', 'an existing change key is kept')

// ---------------------------------------------------------------------------
// Full type matrix + uniqueness
// ---------------------------------------------------------------------------
const matrix = deriveRows([
  user(1, '开始'),
  reasoning(2, '先规划', 1),
  tool('c1'),
  tool('c2'),
  tool('c3'),
  assistant(4, '完成', { turn: 1 }),
  notice(5, '已中断'),
  approval('a1', { seq: 6 }),
  question('q1', { seq: 7 }),
  change(2, 8),
  artifact('art-1', 9),
  pending('req-9', '排队'),
  approval('a2'),
  question('q2'),
])
eq(
  kinds(matrix),
  [
    'user',
    'process',
    'assistant',
    'notice',
    'approval',
    'question',
    'change',
    'artifact',
    'approval',
    'question',
    'pending',
  ],
  'the full matrix covers all eleven row kinds',
)
eq(
  keys(matrix),
  [
    'seq:1',
    'process:call:c3',
    'seq:4',
    'seq:5',
    'approval:a1',
    'question:q1',
    'change:turn:2',
    'artifact:art-1',
    'approval:a2',
    'question:q2',
    'pending:req-9',
  ],
  'the full matrix produces the documented keys',
)
const matrixKeys = keys(matrix)
ok('derived top-level keys are unique', new Set(matrixKeys).size === matrixKeys.length)
ok(
  'every derived row has a non-empty string key',
  matrixKeys.every((key) => typeof key === 'string' && key.length > 0),
)
eq(matrix[1].memberKeys, ['seq:2', 'toolgroup:call:c3'], 'a folded process lists its derived member keys')
eq(matrix[1].rows[1].kind, 'tool-group', 'three tools are grouped inside the folded process')
eq(matrix[1].rows[1].key, 'toolgroup:call:c3', 'nested tool group uses the last tool key')
eq(matrix[1].toolCount, 3, 'the folded process still counts all three tool calls')
eq(matrix[1].count, 2, 'the folded process counts visible members')

// ---------------------------------------------------------------------------
// Key stability across prepend
// ---------------------------------------------------------------------------
const baseRows = deriveRows([user(5, 'later'), assistant(6, 'later answer')])
const prependedRows = deriveRows([user(4, 'earlier'), user(5, 'later'), assistant(6, 'later answer')])
eq(keys(prependedRows).slice(1), keys(baseRows), 'prepending older rows keeps existing row keys')

const baseRun = deriveRows([
  user(5, 'go'),
  reasoning(20, 'later thought', 1),
  tool('c2'),
  assistant(30, 'done', { turn: 1 }),
])
const extendedRun = deriveRows([
  user(4, 'even older'),
  user(5, 'go'),
  reasoning(10, 'earlier thought', 1),
  reasoning(20, 'later thought', 1),
  tool('c2'),
  assistant(30, 'done', { turn: 1 }),
])
const baseProcess = baseRun.find((row) => row.kind === 'process')
const extendedProcess = extendedRun.find((row) => row.kind === 'process')
eq(extendedProcess.key, baseProcess.key, 'process key survives prepending that rewrites the first member')
eq(baseProcess.firstMemberKey, 'seq:20', 'the original process starts at the later reasoning row')
ok('the prepended row becomes the new first member', extendedProcess.firstMemberKey === 'seq:10')
eq(extendedProcess.lastMemberKey, 'call:c2', 'prepending never changes the last member')
ok(
  'memberKeys keeps every existing member',
  baseProcess.memberKeys.every((key) => extendedProcess.memberKeys.includes(key)),
)
ok('memberKeys gains the prepended member', extendedProcess.memberKeys.includes('seq:10'))

const oneTool = deriveRows([tool('c2'), assistant(10, 'done')], { foldProcess: false })
const twoToolGroup = deriveRows([tool('c1'), tool('c2'), assistant(10, 'done')], {
  foldProcess: false,
  toolGroupThreshold: 2,
})
eq(oneTool[0].key, 'call:c2', 'a single tool keeps its call key')
eq(twoToolGroup[0].key, 'toolgroup:call:c2', 'tool group identity follows the last tool after a prepend')
ok('the prepended tool joins the group', twoToolGroup[0].memberKeys.includes('call:c1'))

// ---------------------------------------------------------------------------
// Purity
// ---------------------------------------------------------------------------
const purityInput = [user(1, 'x'), reasoning(2, 'y', 1), tool('c1'), approval('a1'), pending('r1', 'p')]
const puritySnapshot = JSON.stringify(purityInput)
const purityOut = deriveRows(purityInput, { busy: true })
eq(JSON.stringify(purityInput), puritySnapshot, 'deriveRows does not mutate its input rows')
eq(deriveRows(purityInput, { busy: true }), purityOut, 'deriveRows is deterministic for the same input')

// Existing / unknown keys
const customUser = deriveRows([{ kind: 'user', key: 'custom-key', seq: 9, text: 'x' }])
eq(customUser[0].key, 'custom-key', 'an existing log row key is kept')
const unknown = deriveRows([{ kind: 'mystery', id: 'm-1', foo: 'bar' }])
eq(unknown[0].kind, 'mystery', 'unknown row kinds pass through')
eq(unknown[0].key, 'mystery:m-1', 'unknown rows fall back to an id key')
const unknownNoId = deriveRows([{ kind: 'mystery', text: 'alpha' }])
ok('unkeyed rows get a deterministic content key', unknownNoId[0].key.startsWith('mystery:h'))
eq(deriveRows([{ kind: 'mystery', text: 'alpha' }]), unknownNoId, 'content fallback keys are stable across calls')

// ---------------------------------------------------------------------------
// segmentRows compatibility
// ---------------------------------------------------------------------------
const segments = segmentRows([tool('c1'), reasoning(2, 'think'), assistant(3, 'done')])
eq(
  segments.map((segment) => segment.type),
  ['process', 'row'],
  'segmentRows still groups process rows',
)
eq(segments[0].key, 'process:call:c1', 'segmentRows keeps its original first-row key')
eq(segments[0].rows.length, 2, 'segmentRows keeps its member rows')
eq(segmentRows([]), [], 'segmentRows handles an empty list')

// ---------------------------------------------------------------------------
// chronologicalRows: live tool frames must not land after an older cached page
// ---------------------------------------------------------------------------
const outOfOrder = chronologicalRows([
  { kind: 'assistant', key: 'seq:38481', seq: 38481, turn: 499, time: 300 },
  { kind: 'tool', key: 'call:old', turn: 474, time: 0 },
  { kind: 'assistant', key: 'seq:37955', seq: 37955, turn: 498, time: 200 },
  { kind: 'user', key: 'seq:38251', seq: 38251, time: 250 },
])
eq(
  outOfOrder.map((row) => row.key),
  ['call:old', 'seq:37955', 'seq:38251', 'seq:38481'],
  'chronological rows put turns and messages back in order',
)
eq(
  chronologicalRows([
    { kind: 'notice', key: 'a' },
    { kind: 'notice', key: 'b' },
  ]).map((row) => row.key),
  ['a', 'b'],
  'rows without timing evidence keep their relative order',
)
eq(
  chronologicalRows([
    { kind: 'tool', key: 't1', turn: 2, time: 10 },
    { kind: 'tool', key: 't2', turn: 2, time: 20 },
  ]).map((row) => row.key),
  ['t1', 't2'],
  'same-turn tools sort by time',
)

// ---------------------------------------------------------------------------
// toolArguments / toolSummary / toolDiff / groupEditStats: tolerant arguments
// ---------------------------------------------------------------------------
const objectArgs = { path: 'src/a.js', old_string: 'one', new_string: 'one\ntwo' }
ok('object arguments pass through by identity', toolArguments({ arguments: objectArgs }) === objectArgs)
eq(toolArguments({ arguments: '{"path":"a.js"}' }), { path: 'a.js' }, 'JSON string arguments are parsed')
eq(toolArguments({ arguments: 'null' }), {}, 'the JSON string null degrades to no arguments')
eq(toolArguments({ arguments: '[]' }), {}, 'a JSON array is not a tool argument object')
eq(toolArguments({ arguments: '5' }), {}, 'a JSON numeric scalar degrades to no arguments')
eq(toolArguments({ arguments: '"text"' }), {}, 'a JSON string scalar degrades to no arguments')
eq(toolArguments({ arguments: 'not json' }), {}, 'bad JSON degrades to no arguments')
eq(toolArguments({ arguments: '' }), {}, 'empty arguments degrade to no arguments')
eq(toolArguments({ arguments: 42 }), {}, 'non-string arguments degrade to no arguments')
eq(toolArguments({}), {}, 'a row without arguments has no arguments')
eq(toolArguments(null), {}, 'a null row has no arguments')
eq(toolArguments(undefined), {}, 'a missing row has no arguments')

eq(
  toolSummary({ name: 'write', arguments: '{"path":"src/a.js"}' }),
  { title: '写入文件', detail: 'a.js' },
  'toolSummary reads the parsed path',
)
eq(
  toolSummary({ name: 'read', arguments: '{"file_path":"docs/b.md","path":"src/a.js"}' }),
  { title: '读取文件', detail: 'a.js' },
  'toolSummary keeps the path-over-file_path priority',
)
eq(
  toolSummary({ name: 'pwsh', arguments: objectArgs }),
  { title: '运行命令', detail: '' },
  'toolSummary accepts object arguments',
)
eq(
  toolSummary({ name: 'mystery', arguments: 'not json' }),
  { title: 'mystery', detail: '' },
  'toolSummary falls back to the tool name',
)
eq(toolSummary(null), { title: 'tool', detail: '' }, 'toolSummary tolerates a null row')

eq(
  toolDiff({ arguments: '{"old_string":"a\\nb","new_string":"a\\nb\\nc"}' }),
  { added: 1, removed: 0 },
  'toolDiff strips unchanged prefix context lines',
)
eq(toolDiff({ arguments: objectArgs }), { added: 1, removed: 0 }, 'toolDiff accepts object arguments')
eq(
  toolDiff({
    arguments: {
      old_string: '## old\n\nline old\nsame tail',
      new_string: '## new\n\nline new 1\nline new 2\nsame tail',
    },
  }),
  { added: 3, removed: 2 },
  'toolDiff uses interior LCS to ignore unchanged blank lines and suffix context',
)
eq(
  toolDiff({
    arguments: {
      edits: [
        { old_string: 'ctx\na', new_string: 'ctx\nb\nc' },
        { old_string: 'x\nctx', new_string: 'y\nctx' },
      ],
    },
  }),
  { added: 3, removed: 2 },
  'toolDiff aggregates args.edits arrays with real line-diff counts',
)
eq(toolDiff({ arguments: 'not json' }), null, 'toolDiff ignores bad JSON')
eq(toolDiff({ arguments: '{"path":"a.js"}' }), null, 'toolDiff is null without old/new text')
eq(toolDiff(null), null, 'toolDiff tolerates a null row')

const fileEdits = [
  {
    kind: 'tool',
    key: 'call:e1',
    name: 'edit',
    arguments: JSON.stringify({ path: 'src/a.js', old_string: 'one', new_string: 'one\ntwo' }),
  },
  {
    kind: 'tool',
    key: 'call:e2',
    name: 'edit',
    arguments: JSON.stringify({ path: 'src/a.js', old_string: 'x', new_string: 'x\ny\nz' }),
  },
  { kind: 'tool', key: 'call:e3', name: 'edit', arguments: { path: 'src/b.js', old_string: 'a', new_string: 'a\nb' } },
]
eq(groupEditStats(fileEdits), { files: 2, added: 4, removed: 0 }, 'groupEditStats aggregates files and real diff lines')
eq(
  groupEditStats([{ kind: 'tool', key: 'call:read', arguments: '{"path":"a.js"}' }]),
  null,
  'groupEditStats is null without edits',
)
eq(
  groupEditStats([null, {}, 'x', { kind: 'tool', key: 'call:bad', arguments: 'not json' }]),
  null,
  'groupEditStats ignores malformed rows',
)
eq(groupEditStats(), null, 'groupEditStats tolerates a missing list')

let argumentReads = 0
const countedRow = {
  kind: 'tool',
  key: 'call:count',
  get arguments() {
    argumentReads += 1
    return JSON.stringify({ path: 'src/c.js', old_string: 'a', new_string: 'a\nb' })
  },
}
eq(groupEditStats([countedRow]), { files: 1, added: 1, removed: 0 }, 'groupEditStats counts the row edit')
eq(argumentReads, 1, 'groupEditStats parses each row once')

const malformedRows = [null, undefined, {}, 'x', { name: 'read', arguments: '{' }, { arguments: 'null' }]
let helpersThrew = false
try {
  for (const row of malformedRows) {
    toolSummary(row)
    toolDiff(row)
  }
  groupEditStats(malformedRows)
} catch (error) {
  helpersThrew = true
}
ok('the row helpers never throw on malformed input', helpersThrew === false)

console.log('\nrows smoke: ' + checks + ' checks passed')

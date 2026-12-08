/**
 * AI row-derivation unit test — run with
 * `node test/ai-modules.derive.unit.mjs`.
 *
 * Direct module tests for the pure derivation layers:
 *
 * - `src/ai/rows.js`: row text/usage/labels, chronological ordering, edit
 *   aggregation and the deriveRows option/turn/pending branches the smoke
 *   suites do not exercise;
 * - `src/ai/turn-fold.js`: turn bounds, running-tail approximations, fold
 *   metadata for running/failed/interleaved turns and tail re-homing edges;
 * - `src/ai/row-virtualizer.js`: every kind estimate, measured-height
 *   fallback, threshold/overscan overrides and spacer math.
 *
 * No browser, React, Host or clock is involved; timestamps in the fixtures are
 * explicit values.
 */
import { strict as assert } from 'node:assert'
import {
  chronologicalRows,
  deriveRows,
  groupEditStats,
  rowHasText,
  rowText,
  rowUsage,
  segmentRows,
  toolDiff,
  toolSummary,
} from '../src/ai/rows.js'
import {
  TURN_PROCESS_KIND,
  approximateRunningStart,
  foldedTurnSet,
  groupTurnProcesses,
  isProcessDerivedRow,
  isTurnProcessHidden,
  rehomeFoldedTurnTails,
  resolveActiveTurn,
  runningTailState,
  turnEndTime,
  turnProcessOpen,
  turnStartTime,
} from '../src/ai/turn-fold.js'
import {
  DEFAULT_ROW_HEIGHT,
  MIN_ROW_HEIGHT,
  VIRTUAL_OVERSCAN,
  VIRTUAL_THRESHOLD,
  computeRowWindow,
  estimateRowHeight,
  scrollbarThumb,
} from '../src/ai/row-virtualizer.js'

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
const user = (seq, text, extra) => ({ kind: 'user', key: 'seq:' + seq, seq, time: 1000 + seq, text, ...extra })
const assistant = (seq, text, extra) => ({
  kind: 'assistant',
  key: 'seq:' + seq,
  seq,
  turn: 1,
  time: 1000 + seq,
  blocks: [{ type: 'text', text }],
  ...extra,
})
const reasoning = (seq, text, turn = 1) => ({
  kind: 'assistant',
  key: 'seq:' + seq,
  seq,
  turn,
  time: 1000 + seq,
  blocks: [{ type: 'reasoning', text }],
})
const tool = (callId, extra) => ({
  kind: 'tool',
  key: 'call:' + callId,
  callId,
  name: 'read',
  arguments: '{}',
  result: '',
  status: 'ok',
  ...extra,
})
const notice = (seq, tone, turn) => ({
  kind: 'notice',
  key: 'seq:' + seq,
  seq,
  tone,
  turn,
  time: 1000 + seq,
  text: tone === 'error' ? '出错' : '已中断',
})

console.log('ai derive modules unit\n')

/* ------------------------------------------------------------------ */
/* rows: text, usage, labels                                           */
/* ------------------------------------------------------------------ */

ok('an assistant text row has text', rowHasText(assistant(1, 'answer')))
ok('an assistant whitespace row has no text', !rowHasText(assistant(1, '   ')))
ok('an assistant reasoning row has no text', !rowHasText(reasoning(1, 'think')))
ok('a user row is never "assistant text"', !rowHasText(user(1, 'hello')))
ok('a null row has no text', !rowHasText(null))
ok('an assistant row without blocks has no text', !rowHasText({ kind: 'assistant' }))
ok('an assistant row with non-array blocks has no text', !rowHasText({ kind: 'assistant', blocks: 'text' }))
ok(
  'an assistant row with object blocks has no text',
  !rowHasText({ kind: 'assistant', blocks: { 0: { type: 'text', text: 'x' } } }),
)

eq(rowUsage(null, 1200), '1k tok', 'turn tokens win over the row usage')
eq(rowUsage({ usage: { totalTokens: 5 } }, 1200), '1k tok', 'even a non-empty row usage yields to turn tokens')
eq(rowUsage({ usage: { totalTokens: 1500 } }), '2k tok', 'totalTokens are formatted')
eq(rowUsage({ usage: { inputTokens: 500, outputTokens: 700 } }), '1k tok', 'input+output is the fallback total')
eq(rowUsage({ usage: { totalTokens: 0, inputTokens: 5 } }), '5 tok', 'a zero total falls back to input+output')
eq(rowUsage({ usage: {} }), '', 'an empty usage has no label')
eq(rowUsage({}), '', 'a row without usage has no label')
eq(rowUsage({ usage: { totalTokens: 1200000 } }), '1.2M tok', 'millions are formatted')

eq(rowText(user(1, '  spaced  ')), '  spaced  ', 'a user row keeps its exact text')
eq(rowText(assistant(1, 'a')), 'a', 'an assistant row joins its text blocks')
eq(
  rowText({
    kind: 'assistant',
    blocks: [
      { type: 'text', text: 'a' },
      { type: 'reasoning', text: 'r' },
      { type: 'text', text: 'b' },
    ],
  }),
  'a\n\nb',
  'assistant text blocks are separated by a blank line',
)
eq(rowText({ kind: 'assistant', blocks: [{ type: 'text', text: 5 }] }), '5', 'assistant block text is stringified')
eq(rowText({ kind: 'assistant' }), '', 'an assistant row without blocks has no text')
eq(rowText({ kind: 'assistant', blocks: 'not-an-array' }), '', 'non-array assistant blocks have no text')
eq(
  rowText({ kind: 'assistant', blocks: { 0: { type: 'text', text: 'x' } } }),
  '',
  'object assistant blocks have no text',
)
eq(
  rowText({ kind: 'assistant', blocks: [null, { type: 'text', text: 'a' }] }),
  'a',
  'a null block is skipped instead of thrown',
)
eq(rowText(user(1)), '', 'a user row without text is empty')
eq(rowText(null), '', 'a null row has no text')
eq(rowText(notice(1, 'warn')), '', 'non-user/assistant rows have no text')

eq(
  toolSummary({ name: 'glob', arguments: '{"pattern":"**/*.js"}' }),
  { title: '搜索文件', detail: '**/*.js' },
  'glob uses the pattern',
)
eq(
  toolSummary({ name: 'grep', arguments: { pattern: 'TODO' } }),
  { title: '搜索内容', detail: 'TODO' },
  'grep uses the pattern',
)
eq(
  toolSummary({ name: 'write', arguments: '{"path":"D:\\\\work\\\\a.txt"}' }),
  { title: '写入文件', detail: 'a.txt' },
  'write shows the base name',
)
eq(
  toolSummary({ name: 'edit', arguments: { path: 'src/a.js' } }),
  { title: '已编辑文件', detail: 'a.js' },
  'edit accepts object arguments',
)
eq(
  toolSummary({ name: 'pwsh', arguments: { script: 'Get-ChildItem' } }),
  { title: '运行命令', detail: 'Get-ChildItem' },
  'pwsh accepts the script alias',
)
eq(
  toolSummary({ name: 'pwsh', arguments: { command: 'x'.repeat(100) } }).detail.length,
  80,
  'pwsh truncates its command detail to 80 characters',
)
eq(toolSummary({ name: 'glob', arguments: { pattern: 5 } }).detail, '5', 'a non-string pattern is stringified')
eq(
  toolSummary({ name: 'mystery', arguments: { path: 'a/b.txt' } }),
  { title: 'mystery', detail: '' },
  'unknown tools keep their name and no detail',
)
eq(toolSummary({ arguments: {} }), { title: 'tool', detail: '' }, 'a nameless tool falls back to "tool"')

eq(
  toolDiff({ arguments: { oldText: 'a', newText: 'a\nb', path: 'x' } }),
  { added: 1, removed: 0 },
  'oldText/newText aliases feed the diff',
)
eq(
  toolDiff({ arguments: { old: 'a', new: 'a\nb\nc', content: 'ignored' } }),
  { added: 2, removed: 0 },
  'old/new aliases feed the diff',
)
eq(toolDiff({ arguments: { old_string: '', new_string: '' } }), null, 'empty before/after is no diff')
eq(toolDiff({ arguments: { content: 'one\ntwo' } }), { added: 2, removed: 0 }, 'content alone counts only additions')

eq(
  groupEditStats([
    { kind: 'tool', key: 'a', arguments: { path: 'src/a.js', old_string: 'x', new_string: 'x\ny' } },
    { kind: 'tool', key: 'b', arguments: { path: 'src/a.js', old_string: 'z', new_string: 'z\nw\nv' } },
  ]),
  { files: 1, added: 3, removed: 0 },
  'the same path stays one file while line counts add up',
)
eq(
  groupEditStats([
    { kind: 'tool', key: 'call:x', arguments: { old_string: 'a', new_string: 'a\nb' } },
    { kind: 'tool', key: 'call:x', arguments: { old_string: 'c', new_string: 'c\nd' } },
  ]),
  { files: 1, added: 2, removed: 0 },
  'rows without a path are deduplicated by key',
)
eq(
  groupEditStats([
    { kind: 'tool', key: 'a', arguments: { newText: 'a\nb' } },
    { kind: 'tool', key: 'b', arguments: { new: 'c\nd' } },
  ]),
  { files: 2, added: 4, removed: 0 },
  'pathless rows with different keys count as two files',
)
eq(groupEditStats(null), null, 'a missing edit list has no stats')

eq(
  chronologicalRows([
    { key: 'a', turn: 1, time: 0, seq: 0 },
    { key: 'b', turn: 0, time: 0, seq: 0 },
  ]).map((row) => row.key),
  ['a', 'b'],
  'rows without shared positive fields keep their input order',
)
eq(
  chronologicalRows([
    { key: 'a', time: 5, seq: 9 },
    { key: 'b', time: 5, seq: 3 },
  ]).map((row) => row.key),
  ['b', 'a'],
  'equal times fall back to seq',
)
eq(chronologicalRows(null), [], 'a missing row list sorts to an empty list')
const chronologicalInput = [
  { key: 'b', turn: 2 },
  { key: 'a', turn: 1 },
]
chronologicalRows(chronologicalInput)
eq(
  chronologicalInput.map((row) => row.key),
  ['b', 'a'],
  'chronologicalRows does not mutate its input',
)

/* ------------------------------------------------------------------ */
/* deriveRows: options, attribution, pending and interactive edges     */
/* ------------------------------------------------------------------ */

eq(
  kinds(deriveRows([tool('c1'), tool('c2')], { foldProcess: false, toolGroupThreshold: 2.9 })),
  ['tool-group'],
  'a fractional threshold floors to a usable group size',
)
eq(
  kinds(deriveRows([tool('c1'), tool('c2')], { foldProcess: false, toolGroupThreshold: '2' })),
  ['tool-group'],
  'a numeric-string threshold is accepted',
)
eq(
  kinds(deriveRows([tool('c1')], { busy: 'true' })),
  ['process'],
  'a truthy non-boolean busy flag does not keep the run open',
)
eq(
  kinds(deriveRows([tool('c1')], { busy: true, activeTurn: '2' })),
  ['tool'],
  'a numeric-string active turn keeps the trailing run open',
)
eq(
  kinds(deriveRows([tool('c1'), assistant(2, 'done')], { foldProcess: 0 })),
  ['process', 'assistant'],
  'a falsy non-false foldProcess flag keeps folding enabled',
)
eq(
  deriveRows([tool('c1', { status: 'weird' }), tool('c2', { status: 'weird' })], {
    foldProcess: false,
    toolGroupThreshold: 2,
  })[0].status,
  'running',
  'a tool group with a non-ok status reports running',
)

const inherited = deriveRows(
  [user(1, 'go'), assistant(2, 'done', { turn: 1 }), tool('c1'), reasoning(4, 'more'), assistant(5, '', { turn: 0 })],
  { foldProcess: false },
)
eq(inherited[2].turn, 1, 'a tool row inherits the preceding turn')
eq(inherited[3].turn, 1, 'a later process row inherits the preceding turn')
eq(inherited[4].turn, 1, 'an assistant row without its own turn inherits the preceding turn')
eq(
  deriveRows([{ kind: 'notice', key: 'seq:1', seq: 1, tone: 'warn', turn: '2' }])[0].turn,
  '2',
  'a positive row turn is preserved as-is',
)
const negativeTurn = deriveRows(
  [
    { kind: 'notice', key: 'seq:1', seq: 1, tone: 'warn', turn: -3 },
    { kind: 'tool', key: 'call:c1', callId: 'c1', status: 'ok', turn: '-2' },
  ],
  { foldProcess: false },
)
ok('a negative row turn is not exposed', !('turn' in negativeTurn[0]))
ok('a negative numeric-string row turn is not exposed', !('turn' in negativeTurn[1]))
eq(
  deriveRows([{ kind: 'notice', key: 'seq:1', seq: 1, tone: 'warn' }])[0].turn,
  undefined,
  'a row without turn evidence keeps the field missing',
)

const echoByNestedRequest = deriveRows([
  assistant(1, 'a'),
  user(2, 'queued', { request: { requestId: 'req-9' } }),
  { kind: 'pending', key: 'pending:req-9', text: 'queued', request: { requestId: 'req-9' } },
])
eq(kinds(echoByNestedRequest), ['assistant', 'user'], 'a nested request.requestId settles the pending row')

const duplicateRequestless = deriveRows([
  { kind: 'pending', text: 'first' },
  { kind: 'pending', text: 'second' },
])
eq(duplicateRequestless.length, 2, 'pending rows without request ids are not collapsed')
ok(
  'requestless pending rows get deterministic content keys',
  duplicateRequestless.every((row) => row.key.startsWith('pending:h')),
)
eq(
  deriveRows([{ kind: 'pending', key: 'custom', requestId: 'r1', text: 'x' }])[0].key,
  'pending:r1',
  'a request id wins over an existing pending key',
)

const negativeSeqApproval = deriveRows([
  user(1, 'go'),
  { kind: 'approval', eventId: 'a1', seq: -1 },
  { kind: 'question', eventId: 'q1', seq: 0 },
])
eq(kinds(negativeSeqApproval), ['user', 'approval', 'question'], 'non-positive interactive seq rows float to the tail')

const idFallbacks = deriveRows([
  { kind: 'approval', id: 'a2', title: 'confirm' },
  { kind: 'question', id: 'q2', question: { eventId: 'q3' } },
])
eq(idFallbacks[0].key, 'approval:a2', 'an approval falls back to its id')
eq(idFallbacks[1].key, 'question:q3', 'a question prefers the nested eventId over its id')

const stringSeqApproval = deriveRows([user(1), { kind: 'approval', eventId: 'a3', seq: '2' }, user(3)])
eq(kinds(stringSeqApproval), ['user', 'approval', 'user'], 'a numeric-string seq keeps an approval in the stream')

const keyFallbacks = deriveRows([
  { kind: 'change', files: [] },
  { kind: 'artifact', artifact: { id: 'art-2' } },
  { kind: 'artifact', id: 'art-3' },
])
ok('a change row without a turn gets a content key', keyFallbacks[0].key.startsWith('change:h'))
eq(keyFallbacks[1].key, 'artifact:art-2', 'an artifact reads its nested id')
eq(keyFallbacks[2].key, 'artifact:art-3', 'an artifact falls back to its own id')

const copiedInput = { kind: 'user', key: 'seq:1', seq: 1, text: 'x' }
const copied = deriveRows([copiedInput])
ok('deriveRows returns copies, not input identities', copied[0] !== copiedInput)
copied[0].text = 'mutated'
eq(copiedInput.text, 'x', 'mutating a derived row never mutates the input row')

eq(segmentRows([reasoning(1, 'r'), assistant(2, 'a')]).length, 2, 'segmentRows splits a process run from an answer')
eq(segmentRows([tool('c1'), tool('c2')])[0].rows.length, 2, 'segmentRows keeps every process row')
eq(segmentRows(undefined), [], 'segmentRows tolerates a missing row list')
eq(segmentRows(null), [], 'segmentRows tolerates a null row list')
eq(segmentRows('not rows'), [], 'segmentRows tolerates a non-array row list')
eq(segmentRows([null, assistant(2, 'a')]).length, 1, 'segmentRows skips a null row')

/* ------------------------------------------------------------------ */
/* turn-fold: process classification and bounds                        */
/* ------------------------------------------------------------------ */

eq(TURN_PROCESS_KIND, 'turn-process', 'the synthetic kind is exported')
ok('a process row is process content', isProcessDerivedRow({ kind: 'process' }))
ok('a tool group is process content', isProcessDerivedRow({ kind: 'tool-group' }))
ok('a tool row is process content', isProcessDerivedRow({ kind: 'tool' }))
ok('a textless assistant row is process content', isProcessDerivedRow({ kind: 'assistant', blocks: [] }))
ok(
  'a whitespace assistant row is process content',
  isProcessDerivedRow({ kind: 'assistant', blocks: [{ type: 'text', text: ' ' }] }),
)
ok(
  'an answer row is not process content',
  !isProcessDerivedRow({ kind: 'assistant', blocks: [{ type: 'text', text: 'a' }] }),
)
ok('a user row is not process content', !isProcessDerivedRow({ kind: 'user' }))
ok('a null row is not process content', !isProcessDerivedRow(null))

eq(resolveActiveTurn({ activeTurn: '2' }, []), 2, 'a numeric-string active turn is accepted')
eq(
  resolveActiveTurn({ activeTurn: -1, live: { turn: 3 } }, []),
  3,
  'a negative active turn falls through to the live turn',
)
eq(resolveActiveTurn(null, [{ turn: '4' }]), 4, 'the highest numeric-string row turn is the fallback')
eq(resolveActiveTurn({}, [{ turn: -1 }]), 0, 'a negative row turn is not active turn evidence')

eq(turnStartTime({ turns: { 1: { start: '100' } } }, 1, 50), 100, 'a numeric-string start bound is accepted')
eq(turnStartTime({ turns: { 1: { start: -5 } } }, 1, 50), 50, 'a negative start bound falls back')
eq(turnStartTime(null, 1, '30'), 30, 'a numeric-string row fallback is accepted')
eq(turnEndTime({ turns: { 1: { end: '200' } } }, 1, 0), 200, 'a numeric-string end bound is accepted')
eq(turnEndTime({ turns: { 1: { end: -1 } } }, 1, 0), 0, 'a negative end bound stays zero')

eq(
  approximateRunningStart(
    [
      { kind: 'user', time: 100 },
      { kind: 'tool', turn: 2, time: 200 },
    ],
    2,
  ),
  100,
  'the nearest preceding user row starts the run',
)
eq(
  approximateRunningStart(
    [
      { kind: 'tool', turn: 2, time: 200 },
      { kind: 'user', time: 300 },
    ],
    2,
  ),
  200,
  'without a preceding user row the first row time is used',
)
eq(
  approximateRunningStart(
    [
      { kind: 'tool', turn: 2, time: 0 },
      { kind: 'user', time: 300 },
    ],
    2,
  ),
  300,
  'without any turn rows the latest user row is the fallback',
)
eq(
  approximateRunningStart(
    [
      { kind: 'user', time: 0 },
      { kind: 'tool', turn: 2, time: 0 },
    ],
    2,
  ),
  0,
  'no positive time evidence yields zero',
)
eq(approximateRunningStart([{ kind: 'user', time: 100 }], 0), 100, 'turn zero uses the latest user row')
eq(approximateRunningStart(null, 2), 0, 'a missing row list has no approximate start')

eq(runningTailState(null), { visible: false, startTime: 0, turn: 0 }, 'a missing input hides the running tail')
eq(
  runningTailState({ busy: 'true', rows: [{ kind: 'user', time: 100 }], activeTurn: 1 }),
  { visible: false, startTime: 0, turn: 0 },
  'only a strict boolean busy shows the running tail',
)
eq(
  runningTailState({
    busy: true,
    rows: [{ kind: 'tool', turn: 2, time: 500 }],
    activeTurn: '2',
    conv: { turns: { 2: { start: 400 } } },
  }),
  { visible: true, startTime: 400, turn: 2 },
  'a numeric-string active turn selects the parsed start bound',
)
eq(
  runningTailState({ busy: true, rows: [], conv: { live: { turn: 3 } } }).turn,
  3,
  'the live stream turn is used when activeTurn is missing',
)

/* ------------------------------------------------------------------ */
/* turn-fold: grouping, folding, re-homing                             */
/* ------------------------------------------------------------------ */

const openBusy = groupTurnProcesses(deriveRows([tool('c1', { turn: 1 })]), { busy: true })
eq(openBusy.rows.length, 1, 'a busy turn without a known active turn gets no control')
eq(openBusy.turns[0].closed, false, 'a busy turn is open under doubt')

const multiTurnRunning = groupTurnProcesses(
  [
    { kind: 'user', key: 'u1', turn: 1, time: 100 },
    { kind: 'process', key: 'p1', turn: 1, time: 110, rows: [] },
    { kind: 'user', key: 'u2', turn: 2, time: 200 },
    { kind: 'process', key: 'p2', turn: 2, time: 210, rows: [] },
  ],
  { busy: true, activeTurn: 2 },
)
eq(
  multiTurnRunning.rows.filter((row) => row.kind === TURN_PROCESS_KIND).map((row) => row.turn),
  [1],
  'only the finished turn gets a control while turn 2 runs',
)
eq(
  multiTurnRunning.turns.find((turn) => turn.turn === 1).closed,
  true,
  'an older turn is closed while a newer one runs',
)
eq(multiTurnRunning.turns.find((turn) => turn.turn === 2).closed, false, 'the active turn stays open')

const processOnly = groupTurnProcesses(
  [
    { kind: 'user', key: 'seq:1', turn: 1, time: 100 },
    { kind: 'tool', key: 'call:c1', turn: 1, time: 110, status: 'ok' },
  ],
  { busy: false },
)
const processOnlyBar = processOnly.rows.find((row) => row.kind === TURN_PROCESS_KIND)
eq(processOnlyBar.hasAnswer, false, 'a process-only turn has no answer')
eq(processOnlyBar.toolCount, 1, 'a process-only turn counts its tools')
eq(processOnlyBar.processKeys, ['call:c1'], 'a process-only control lists its process key')
eq(processOnlyBar.foldable, true, 'a successful process-only turn is foldable')

const answerOnly = groupTurnProcesses(
  [{ kind: 'assistant', key: 'seq:1', turn: 1, blocks: [{ type: 'text', text: 'a' }] }],
  {
    busy: false,
  },
)
eq(answerOnly.rows.length, 1, 'a turn with only an answer gets no control')
eq(answerOnly.rows[0].kind, 'assistant', 'the answer row is untouched')
eq(answerOnly.turns[0].processKeys, [], 'the turn info exists but has no process keys')

const failedThenStopped = groupTurnProcesses(
  [
    { kind: 'tool', key: 'call:c1', turn: 1, time: 100, status: 'ok' },
    { kind: 'notice', key: 'seq:2', turn: 1, tone: 'error', time: 110 },
    { kind: 'notice', key: 'seq:3', turn: 1, tone: 'stopped', time: 120 },
  ],
  { busy: false },
)
eq(
  failedThenStopped.rows.find((row) => row.kind === TURN_PROCESS_KIND).status,
  'failed',
  'a failed turn is not downgraded by a later stopped notice',
)
const interruptedNotice = groupTurnProcesses(
  [
    { kind: 'tool', key: 'call:c1', turn: 1, time: 100, status: 'ok' },
    { kind: 'notice', key: 'seq:2', turn: 1, tone: 'interrupted', time: 110 },
  ],
  { busy: false },
)
eq(
  interruptedNotice.rows.find((row) => row.kind === TURN_PROCESS_KIND).status,
  'stopped',
  'an interrupted notice marks the turn stopped',
)

const interleaved = groupTurnProcesses(
  [
    { kind: 'user', key: 'seq:1', turn: 1, time: 100 },
    { kind: 'tool', key: 'call:c1', turn: 1, time: 110, status: 'ok' },
    { kind: 'assistant', key: 'seq:2', turn: 1, blocks: [{ type: 'text', text: 'answer' }] },
    { kind: 'user', key: 'seq:3', turn: 1, time: 120 },
  ],
  { busy: false },
)
eq(
  interleaved.rows.find((row) => row.kind === TURN_PROCESS_KIND).foldable,
  false,
  'input between the first and last turn row keeps the turn expanded',
)
const userBefore = groupTurnProcesses(
  deriveRows([user(1, 'go', { turn: 0 }), tool('c1', { turn: 1 }), assistant(2, 'answer', { turn: 1 })]),
  { busy: false },
)
eq(
  userBefore.rows.find((row) => row.kind === TURN_PROCESS_KIND).foldable,
  true,
  'a user row before the first turn row is not interleaved input',
)

eq(groupTurnProcesses([]), { rows: [], turns: [] }, 'an empty row list produces no controls')
eq(
  groupTurnProcesses([{ kind: 'notice', key: 'seq:1', seq: 1 }], { busy: false }).rows.length,
  1,
  'rows without a turn are never grouped',
)
const stableControlA = groupTurnProcesses(deriveRows([reasoning(1, 'r'), tool('c1'), assistant(2, 'answer')]), {
  busy: false,
})
const stableControlB = groupTurnProcesses(deriveRows([reasoning(1, 'r'), tool('c1'), assistant(2, 'answer')]), {
  busy: false,
})
eq(
  stableControlA.rows.filter((row) => row.kind === TURN_PROCESS_KIND).map((row) => row.key),
  stableControlB.rows.filter((row) => row.kind === TURN_PROCESS_KIND).map((row) => row.key),
  'turn control keys are deterministic for equal rows',
)

const rehomeTail = (turn, anchorKey) => ({ kind: 'turn-tail', key: 'tail:' + turn, turn, anchorKey })
const foldRows = [
  { kind: 'process', key: 'process:c0', turn: 1 },
  { kind: 'assistant', key: 'seq:2', turn: 1, blocks: [{ type: 'text', text: 'answer' }] },
  { kind: 'process', key: 'process:c1', turn: 1 },
  { kind: 'process', key: 'process:c2', turn: 1 },
]
eq(
  [...rehomeFoldedTurnTails([rehomeTail(1, 'process:c1')], foldRows, new Set([1])).keys()],
  ['seq:2'],
  'a hidden tail anchor re-homes onto the previous visible row',
)
eq(
  [...rehomeFoldedTurnTails([rehomeTail(1, 'process:c0')], foldRows, new Set()).keys()],
  ['process:c0'],
  'a visible anchor is kept as-is',
)
eq(
  [...rehomeFoldedTurnTails([rehomeTail(1, 'missing')], foldRows, new Set([1])).keys()],
  ['missing'],
  'an anchor missing from the rows is kept instead of guessed',
)
eq(
  [
    ...rehomeFoldedTurnTails(
      [rehomeTail(1, 'process:c2')],
      [
        { kind: 'process', key: 'process:other', turn: 2 },
        { kind: 'process', key: 'process:c2', turn: 1 },
      ],
      new Set([1, 2]),
    ).keys(),
  ],
  ['process:c2'],
  're-homing never crosses a turn boundary',
)
eq(
  [
    ...rehomeFoldedTurnTails(
      [rehomeTail(1, 'process:c2')],
      [
        { kind: 'user', key: 'seq:1', turn: 1 },
        { kind: 'process', key: 'process:visible', turn: 1 },
        { kind: 'pending', key: 'pending:r1', turn: 1 },
        { kind: 'process', key: 'process:c2', turn: 1 },
      ],
      new Set([1]),
    ).keys(),
  ],
  ['process:c2'],
  'a pending boundary stops re-homing and keeps the anchor',
)
eq(
  [
    ...rehomeFoldedTurnTails(
      [rehomeTail(1, 'process:c2')],
      [
        { kind: 'assistant', key: 'seq:visible', turn: 1, blocks: [{ type: 'text', text: 'answer' }] },
        { kind: 'turn-tail', key: 'turn-tail:1', turn: 1 },
        { kind: 'process', key: 'process:c2', turn: 1 },
      ],
      new Set([1]),
    ).keys(),
  ],
  ['seq:visible'],
  'a turn-tail row is skipped as a mount candidate',
)

ok(
  'a process row is hidden when its turn is folded',
  isTurnProcessHidden({ kind: 'process', key: 'p', turn: 2 }, new Set([2])),
)
ok(
  'a process row is visible when its turn is not folded',
  !isTurnProcessHidden({ kind: 'process', key: 'p', turn: 2 }, new Set([1])),
)
ok(
  'an answer is never hidden by a turn fold',
  !isTurnProcessHidden({ kind: 'assistant', key: 'a', turn: 2, blocks: [{ type: 'text', text: 'x' }] }, new Set([2])),
)
ok('a turn-less row is never hidden', !isTurnProcessHidden({ kind: 'tool', key: 't' }, new Set([2])))
ok('a missing folded set hides nothing', !isTurnProcessHidden({ kind: 'tool', key: 't', turn: 2 }, null))

eq(turnProcessOpen(null), true, 'a missing control is open')
eq(turnProcessOpen({ kind: TURN_PROCESS_KIND, foldable: false }), true, 'a non-foldable control is open')
eq(turnProcessOpen({ foldable: true }), true, 'a foldable control without a default stays open')
eq(turnProcessOpen({ foldable: true, defaultCollapsed: true }), false, 'a foldable control defaults closed')
eq(turnProcessOpen({ foldable: true, defaultCollapsed: true }, true), true, 'an explicit open override wins')
eq(turnProcessOpen({ foldable: true, defaultCollapsed: true }, false), false, 'an explicit closed override wins')
eq(turnProcessOpen({ foldable: true, defaultCollapsed: true }, 'false'), false, 'a non-boolean override is ignored')
eq(foldedTurnSet(null), new Set(), 'a missing control list folds nothing')
eq(
  [
    ...foldedTurnSet([
      { kind: TURN_PROCESS_KIND, turn: 1, foldable: false },
      { kind: 'process', turn: 2 },
    ]),
  ],
  [],
  'non-control and non-foldable rows never enter the folded set',
)
eq(
  [
    ...foldedTurnSet(
      [
        { kind: TURN_PROCESS_KIND, turn: 1, foldable: true, defaultCollapsed: true },
        { kind: TURN_PROCESS_KIND, turn: 2, foldable: true, defaultCollapsed: true },
      ],
      new Map([[1, true]]),
    ),
  ],
  [2],
  'a Map override opens exactly one turn',
)

/* ------------------------------------------------------------------ */
/* row-virtualizer                                                     */
/* ------------------------------------------------------------------ */

eq(DEFAULT_ROW_HEIGHT, 80, 'the default estimate is 80px')
eq(VIRTUAL_OVERSCAN, 4, 'the overscan is 4 rows')
eq(MIN_ROW_HEIGHT, 16, 'the minimum measured row height is 16px')
eq(VIRTUAL_THRESHOLD, 30, 'the virtualization threshold is 30 rows')
for (const [kind, height] of [
  ['user', 60],
  ['assistant', 120],
  ['tool', 24],
  ['process', 48],
  ['tool-group', 24],
  ['turn-process', 33],
  ['turn-tail', 28],
  ['notice', 24],
  ['pending', 60],
  ['approval', 120],
  ['question', 140],
  ['artifact', 60],
  ['change', 60],
]) {
  eq(estimateRowHeight({ kind }), height, 'estimateRowHeight(' + kind + ')')
}
eq(estimateRowHeight(null), DEFAULT_ROW_HEIGHT, 'a missing row uses the default estimate')
eq(estimateRowHeight('assistant'), DEFAULT_ROW_HEIGHT, 'a non-object row uses the default estimate')

const virtualRows = Array.from({ length: 50 }, (_, index) => ({ key: 'r' + index, kind: 'notice' }))
const plainHeights = {}
for (const row of virtualRows) plainHeights[row.key] = '24'
const objectHeights = computeRowWindow({
  rows: virtualRows,
  scrollTop: 0,
  viewportHeight: 100,
  heights: plainHeights,
  threshold: 2,
  overscan: 0,
})
eq(objectHeights.totalHeight, 1200, 'plain-object heights are measured')
eq(objectHeights.mounted, { start: 0, end: 5 }, 'a zero overscan mounts exactly the rows needed to fill the viewport')
eq(objectHeights.virtualized, true, 'a custom low threshold virtualizes a short list')
eq(objectHeights.spacer.top, 0, 'a viewport at the top has no top spacer')
ok('a mid-list window has a bottom spacer', objectHeights.spacer.bottom > 0)

const pastEnd = computeRowWindow({ rows: virtualRows, scrollTop: 1e9, viewportHeight: 240, heights: plainHeights })
eq(pastEnd.mounted.end, 50, 'a scroll past the end mounts the final rows')
eq(pastEnd.spacer.bottom, 0, 'a scroll past the end has no bottom spacer')
ok('a scroll past the end still mounts an overscanned range', pastEnd.mounted.start < 50)

const badHeights = new Map([
  ['r0', 4],
  ['r1', -1],
  ['r2', NaN],
  ['r3', '24'],
])
const repaired = computeRowWindow({ rows: virtualRows.slice(0, 4), heights: badHeights, viewportHeight: 1000 })
eq(repaired.totalHeight, 24 + 24 + 24 + 24, 'heights under the minimum fall back to the kind estimate')
eq(
  computeRowWindow({ rows: virtualRows.slice(0, 4), heights: { r0: 24.5 }, viewportHeight: 1000 }).totalHeight,
  24.5 + 24 * 3,
  'fractional measured heights are kept',
)

const single = computeRowWindow({ rows: [{ key: 'a', kind: 'notice' }], threshold: 0, viewportHeight: 100 })
eq(single.virtualized, true, 'a zero threshold virtualizes a one-row list')
eq(single.mounted, { start: 0, end: 1 }, 'a one-row window mounts its only row')
const negativeThreshold = computeRowWindow({
  rows: Array.from({ length: 31 }, (_, index) => ({ key: 'n' + index, kind: 'notice' })),
  threshold: -1,
  viewportHeight: 100000,
})
eq(negativeThreshold.virtualized, true, 'a negative threshold falls back to the default threshold')
eq(
  computeRowWindow({ rows: virtualRows, scrollTop: 'x', viewportHeight: -10 }).mounted.start,
  0,
  'malformed metrics normalize to a safe window',
)
eq(
  computeRowWindow({ rows: virtualRows.slice(0, 3), forceFull: true, viewportHeight: 100 }).mounted,
  { start: 0, end: 3 },
  'forceFull mounts every row even with a low threshold',
)
eq(computeRowWindow({}).totalHeight, 0, 'a missing row list has no height')

eq(scrollbarThumb(null), { height: 360, top: 0 }, 'a missing thumb input uses the default viewport')
eq(scrollbarThumb('x'), { height: 360, top: 0 }, 'a non-object thumb input uses the default viewport')
eq(
  scrollbarThumb({ scrollTop: 0, scrollHeight: 100, viewportHeight: 1 }),
  { height: 20, top: 0 },
  'the thumb stays draggable on a one-pixel viewport',
)
eq(
  scrollbarThumb({ scrollHeight: -100, viewportHeight: 400 }),
  { height: 400, top: 0 },
  'a negative scroll height is treated as no overflow',
)
const fractionalThumb = scrollbarThumb({ scrollTop: 50.5, scrollHeight: 1000, viewportHeight: 400 })
ok(
  'a fractional scroll offset keeps a fractional thumb position',
  Math.abs(fractionalThumb.top - 20.2) < 1e-9 && fractionalThumb.height === 160,
)

console.log('\nai derive modules unit: ' + checks + ' checks passed')

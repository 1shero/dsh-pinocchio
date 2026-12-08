/**
 * Row-memo smoke test — run with `node test/row-memo.smoke.mjs`.
 *
 * `row-memo.js` is React-free, so this harness imports it directly (no browser,
 * no React, no Host RPC). It covers:
 *   - the ConversationRow comparator: stable key + row object identity, and
 *     every non-row prop that must stay stable (session/usage/callbacks);
 *   - content equality, including the group rows that `deriveRows` rebuilds;
 *   - identity recycling: unchanged lists keep array/row identity, only the
 *     streaming tail is replaced, prepends keep existing rows, duplicate keys
 *     never share one object;
 *   - the stable callback holder whose wrappers keep identity while reading the
 *     latest implementation from the column.
 */
import { strict as assert } from 'node:assert'
import { createStableRowHandlers, reconcileRows, sameConversationRowProps, sameRowContent } from '../src/ai/row-memo.js'
import { deriveRows } from '../src/ai/rows.js'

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

function user(seq, text) {
  return { kind: 'user', key: 'seq:' + seq, seq, time: 1000 + seq, text }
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

console.log('row memo smoke\n')

// ---------------------------------------------------------------------------
// ConversationRow comparator: stable key + row identity
// ---------------------------------------------------------------------------
const fork = () => {}
const approve = () => {}
const answer = () => {}
const rowA = { kind: 'assistant', key: 'seq:2', seq: 2, blocks: [{ type: 'text', text: 'hello' }] }
const propsA = {
  row: rowA,
  sessionId: 's1',
  turnTokens: 12,
  changesSeq: 0,
  onFork: fork,
  onApproval: approve,
  onAnswer: answer,
}
ok(sameConversationRowProps(propsA, propsA), 'same props object is memoized')
ok(sameConversationRowProps(propsA, { ...propsA }), 'same row object plus same prop refs is memoized')
ok(!sameConversationRowProps(propsA, { ...propsA, row: { ...rowA } }), 'a copied row object is a new revision')
ok(!sameConversationRowProps(propsA, { ...propsA, row: { ...rowA, key: 'seq:3' } }), 'a different row key is a new row')
ok(!sameConversationRowProps(propsA, { ...propsA, turnTokens: 13 }), 'a turn-token change is not memoized')
ok(!sameConversationRowProps(propsA, { ...propsA, changesSeq: 9 }), 'a changes-seq change is not memoized')
ok(!sameConversationRowProps(propsA, { ...propsA, sessionId: 's2' }), 'a session change is not memoized')
ok(!sameConversationRowProps(propsA, { ...propsA, onFork: () => {} }), 'an unstable fork callback is not memoized')
ok(
  !sameConversationRowProps(propsA, { ...propsA, onApproval: () => {} }),
  'an unstable approval callback is not memoized',
)
ok(!sameConversationRowProps(propsA, { ...propsA, onAnswer: () => {} }), 'an unstable answer callback is not memoized')
ok(sameConversationRowProps({ row: rowA }, { row: rowA }), 'absent optional props compare equal')
ok(sameConversationRowProps({ row: null }, { row: null }), 'null rows compare by identity')
ok(!sameConversationRowProps({ row: rowA }, { row: null }), 'a missing row is not memoized')
ok(sameConversationRowProps(null, null), 'null props are memoized')

// ---------------------------------------------------------------------------
// Content equality
// ---------------------------------------------------------------------------
ok(sameRowContent(rowA, { ...rowA }), 'copied rows compare equal when nested refs are shared')
ok(!sameRowContent(rowA, { ...rowA, text: 'changed' }), 'a changed scalar counts as changed content')
ok(!sameRowContent(rowA, { ...rowA, key: 'seq:9' }), 'different keys are different content')
ok(
  !sameRowContent(rowA, { ...rowA, blocks: [{ type: 'text', text: 'hello' }] }),
  'a rebuilt blocks array is treated as a change',
)
ok(
  sameRowContent(
    { key: 'p1', stats: { files: 1, added: 2, removed: 0 } },
    { key: 'p1', stats: { files: 1, added: 2, removed: 0 } },
  ),
  'a rebuilt plain object compares one level deep',
)
ok(
  !sameRowContent(
    { key: 'p1', stats: { files: 1, added: 2, removed: 0 } },
    { key: 'p1', stats: { files: 1, added: 3, removed: 0 } },
  ),
  'a changed stats value counts as changed content',
)
ok(!sameRowContent(rowA, null), 'a null row is never equal to a row')

// ---------------------------------------------------------------------------
// Recycled identity: unchanged list, append, change, prepend
// ---------------------------------------------------------------------------
const input = [user(1, '你好'), assistant(2, '收到'), { kind: 'notice', key: 'seq:3', seq: 3, text: 'ok' }]
const firstDerived = deriveRows(input)
const first = reconcileRows([], firstDerived)
eq(first, firstDerived, 'the first pass returns the derived rows unchanged')
ok(first[0] === firstDerived[0], 'the first pass keeps each derived row object')

const secondDerived = deriveRows(input)
ok(secondDerived !== firstDerived, 'deriveRows allocates a fresh row list')
const second = reconcileRows(first, secondDerived)
ok(second === first, 'an unchanged list keeps the array identity')
ok(
  second.every((row, index) => row === first[index]),
  'unchanged rows keep object identity',
)

const grownInput = input.concat([assistant(4, 'tail')])
const grownDerived = deriveRows(grownInput)
const grown = reconcileRows(first, grownDerived)
ok(grown !== first, 'a tail append yields a new list array')
ok(grown[0] === first[0] && grown[1] === first[1] && grown[2] === first[2], 'appending reuses every existing row')
ok(grown[3] === grownDerived[3], 'the appended tail row is the new derived row')

const revisedInput = input.map((row) => (row.key === 'seq:3' ? { ...row, text: 'revised' } : row))
const revised = reconcileRows(grown, deriveRows(revisedInput))
ok(revised[0] === grown[0] && revised[1] === grown[1], 'changing one row keeps its predecessors')
ok(revised[2] !== grown[2], 'the changed row gets a new object')
eq(revised[2].text, 'revised', 'the changed row carries the new content')

const laterRows = [user(5, 'later'), assistant(6, 'answer')]
const late = reconcileRows([], deriveRows(laterRows))
// Reuse the same row objects: a real conversation keeps them across derives,
// and only then are nested fields such as `blocks` reference-stable.
const earlier = reconcileRows(late, deriveRows([user(4, 'earlier'), ...laterRows]))
eq(earlier.length, 3, 'prepending grows the list')
ok(earlier[1] === late[0] && earlier[2] === late[1], 'prepending older rows reuses existing identities')
ok(earlier[0] !== late[0], 'the prepended row is new')

// ---------------------------------------------------------------------------
// In-place mutation (the conversation reducer mutates tool rows with Object.assign)
// ---------------------------------------------------------------------------
const toolRow = tool('c1', { status: 'running', result: '' })
const toolInput = [user(7, 'run'), toolRow]
const toolOptions = { foldProcess: false }
const toolFirst = reconcileRows([], deriveRows(toolInput, toolOptions))
ok(reconcileRows(toolFirst, deriveRows(toolInput, toolOptions)) === toolFirst, 'unchanged tool rows keep identity')
toolRow.status = 'ok'
toolRow.result = 'done'
const toolThird = reconcileRows(toolFirst, deriveRows(toolInput, toolOptions))
ok(toolThird !== toolFirst, 'an in-place tool update yields a new list')
ok(toolThird[0] === toolFirst[0], 'the unchanged user row is reused after a tool mutation')
ok(toolThird[1] !== toolFirst[1], 'the mutated tool row is a new revision')
eq(toolThird[1].status, 'ok', 'the mutated tool row carries the new status')
eq(toolThird[1].result, 'done', 'the mutated tool row carries the new result')

// ---------------------------------------------------------------------------
// Tool-group rows: recursive member reuse
// ---------------------------------------------------------------------------
const members = [
  tool('g1', { status: 'running' }),
  tool('g2', { status: 'running' }),
  tool('g3', { status: 'running' }),
]
const groupFirst = reconcileRows([], deriveRows(members, toolOptions))
eq(groupFirst.length, 1, 'three tools fold into one group row')
eq(groupFirst[0].kind, 'tool-group', 'the folded row is a tool-group')
const groupSecond = reconcileRows(groupFirst, deriveRows(members, toolOptions))
ok(groupSecond === groupFirst, 'an unchanged tool group keeps identity')
members[1].status = 'error'
const groupThird = reconcileRows(groupSecond, deriveRows(members, toolOptions))
ok(groupThird[0] !== groupSecond[0], 'a changed member rebuilds the group row')
eq(groupThird[0].status, 'error', 'the rebuilt group picks up the member status')
ok(groupThird[0].rows[0] === groupSecond[0].rows[0], 'the leading unchanged member is reused')
ok(groupThird[0].rows[1] !== groupSecond[0].rows[1], 'the changed member is new')
ok(groupThird[0].rows[2] === groupSecond[0].rows[2], 'the trailing unchanged member is reused')

// ---------------------------------------------------------------------------
// Process rows: rebuilt stats must not defeat identity
// ---------------------------------------------------------------------------
const processInput = [
  reasoning(10, 'plan', 1),
  tool('e1', {
    name: 'edit',
    arguments: JSON.stringify({ path: 'a.js', old_string: 'x', new_string: 'x\ny' }),
  }),
]
const processFirst = reconcileRows([], deriveRows(processInput))
eq(processFirst.length, 1, 'a finished process run folds into one row')
eq(processFirst[0].kind, 'process', 'the folded row is a process row')
ok(processFirst[0].stats !== null, 'process stats are computed on the first pass')
const processSecondDerived = deriveRows(processInput)
ok(processSecondDerived[0].stats !== processFirst[0].stats, 'deriveRows rebuilds the stats object')
const processSecond = reconcileRows(processFirst, processSecondDerived)
ok(processSecond === processFirst, 'an unchanged process row keeps identity despite rebuilt stats')
processInput[1].status = 'ok'
processInput[1].result = 'done'
const processThird = reconcileRows(processSecond, deriveRows(processInput))
ok(processThird[0] !== processSecond[0], 'a changed process member rebuilds the process row')
ok(processThird[0].rows[0] === processSecond[0].rows[0], 'the unchanged reasoning member is reused')
ok(processThird[0].rows[1] !== processSecond[0].rows[1], 'the changed tool member is new')

// ---------------------------------------------------------------------------
// Defensive cases
// ---------------------------------------------------------------------------
eq(reconcileRows(null, undefined), [], 'missing lists reconcile to an empty list')
const foreign = { key: 'foreign', kind: 'notice', text: 'x' }
ok(reconcileRows([], [foreign])[0] === foreign, 'unkeyed/foreign rows pass through by identity')
const duplicate = reconcileRows([], [{ key: 'dup', kind: 'notice', text: 'a' }])
const duplicated = reconcileRows(duplicate, [
  { key: 'dup', kind: 'notice', text: 'a' },
  { key: 'dup', kind: 'notice', text: 'a' },
])
ok(duplicated[0] === duplicate[0], 'the first duplicate reuses the previous row')
ok(duplicated[1] !== duplicate[0] && duplicated[1] !== duplicated[0], 'duplicate keys never share one object')

// ---------------------------------------------------------------------------
// Stable callback props
// ---------------------------------------------------------------------------
const calls = []
let currentHandlers = null
const handlers = createStableRowHandlers(() => currentHandlers)
const forkRef = handlers.onFork
const approveRef = handlers.onApproval
const answerRef = handlers.onAnswer
currentHandlers = {
  onFork: (seq) => calls.push('fork:' + seq),
  onApproval: (row, decision) => calls.push('approve:' + row.key + ':' + decision),
  onAnswer: (row, answers) => calls.push('answer:' + row.key + ':' + answers.q),
}
handlers.onFork(3)
handlers.onApproval({ key: 'approval:a1' }, 'allowed-once')
handlers.onAnswer({ key: 'question:q1' }, { q: 'yes' })
eq(
  calls,
  ['fork:3', 'approve:approval:a1:allowed-once', 'answer:question:q1:yes'],
  'handlers call the latest implementation',
)
currentHandlers = {
  onFork: (seq) => calls.push('fork2:' + seq),
  onApproval: null,
  onAnswer: undefined,
}
ok(
  handlers.onFork === forkRef && handlers.onApproval === approveRef && handlers.onAnswer === answerRef,
  'handler wrappers keep their identity when the implementation is replaced',
)
handlers.onFork(4)
eq(calls[calls.length - 1], 'fork2:4', 'the wrapper reads the newest implementation')
eq(handlers.onApproval({ key: 'x' }, 'rejected'), undefined, 'a missing approval handler is a no-op')
eq(handlers.onAnswer({ key: 'x' }, {}), undefined, 'a missing answer handler is a no-op')

// ---------------------------------------------------------------------------
// Comparator over reconciled deriveRows output
// ---------------------------------------------------------------------------
const transcript = [user(1, 'start'), reasoning(2, 'think', 1), tool('c1'), assistant(3, 'done', { turn: 1 })]
const list1 = reconcileRows([], deriveRows(transcript))
eq(list1, deriveRows(transcript), 'reconciliation never changes row content')
const list2 = reconcileRows(list1, deriveRows(transcript))
ok(list2 === list1, 'a second render reuses the whole reconciled list')
const propsFor = (rows) =>
  rows.map((row) => ({
    row,
    sessionId: 's1',
    turnTokens: 0,
    changesSeq: 0,
    onFork: handlers.onFork,
    onApproval: handlers.onApproval,
    onAnswer: handlers.onAnswer,
  }))
const propsBefore = propsFor(list1)
const propsAfter = propsFor(list2)
ok(
  propsBefore.every((props, index) => sameConversationRowProps(props, propsAfter[index])),
  'every unchanged row is memoized across a parent render',
)

const list3 = reconcileRows(list2, deriveRows(transcript.concat([assistant(4, 'tail', { turn: 1 })])))
ok(list3.length === list2.length + 1, 'a streaming tail grows the list')
ok(
  list3[0] === list2[0] && list3[1] === list2[1] && list3[2] === list2[2],
  'a streaming tail reuses every committed row',
)
ok(list3[3] !== list2[2], 'the streaming tail is a new row')
const propsWithTail = propsFor(list3)
ok(
  propsBefore.every((props, index) => sameConversationRowProps(props, propsWithTail[index])),
  'committed rows stay memoized when the streaming tail is appended',
)

const revisedTranscript = transcript.map((row) =>
  row.key === 'seq:3' ? { ...row, blocks: [{ type: 'text', text: 'revised' }] } : row,
)
const list4 = reconcileRows(list3, deriveRows(revisedTranscript))
ok(list4[0] === list3[0] && list4[1] === list3[1], 'changing the last committed row keeps earlier rows')
ok(list4[2] !== list3[2], 'the changed last committed row is a new identity')
const propsRevised = propsFor(list4)
ok(sameConversationRowProps(propsWithTail[0], propsRevised[0]), 'the first row still memoizes after a tail edit')
ok(sameConversationRowProps(propsWithTail[1], propsRevised[1]), 'the process row still memoizes after a tail edit')
ok(!sameConversationRowProps(propsWithTail[2], propsRevised[2]), 'the edited row is not memoized')

console.log('\nrow memo smoke: ' + checks + ' checks passed')

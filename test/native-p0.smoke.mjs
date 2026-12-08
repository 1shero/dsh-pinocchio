/**
 * Native rendering (wave 8 / P0) smoke test.
 *
 * Run with `node test/native-p0.smoke.mjs`.
 *
 * Covers the new pure helpers in `src/ai/native-rows.js`:
 *   - reasoning previews (settled first line, running completed paragraph);
 *   - single-line tool model (variant/action/summary/diff/exit/state);
 *   - turn-tail derivation and insertion, including the fail-closed rules for
 *     missing or repeated `turn` metadata.
 *
 * No React, DOM, Host RPC or Playwright: `applyTurnTails` is a pure function
 * over the row model, exactly like `deriveRows` in test/rows.smoke.mjs.
 */
import { strict as assert } from 'node:assert'
import { applyTurnTails, reasoningPreview, toolRowModel } from '../src/ai/native-rows.js'
import { deriveRows } from '../src/ai/rows.js'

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

// Row shapes match the reducer in src/app.js.
function user(seq, text) {
  return { kind: 'user', key: 'seq:' + seq, seq, time: 1000 + seq, text }
}
function assistant(seq, text, turn, extra) {
  return {
    kind: 'assistant',
    key: 'seq:' + seq,
    seq,
    turn,
    time: 1000 + seq,
    blocks: [{ type: 'text', text }],
    ...extra,
  }
}
function reasoning(seq, text, turn) {
  return { kind: 'assistant', key: 'seq:' + seq, seq, turn, time: 1000 + seq, blocks: [{ type: 'reasoning', text }] }
}
function tool(callId, extra) {
  return {
    kind: 'tool',
    key: 'call:' + callId,
    callId,
    name: 'read',
    arguments: '{"path":"a.txt"}',
    status: 'ok',
    ...extra,
  }
}
function notice(seq, text) {
  return { kind: 'notice', key: 'seq:' + seq, seq, tone: 'warn', text }
}

console.log('native p0 smoke\n')

// ---------------------------------------------------------------------------
// Reasoning preview
// ---------------------------------------------------------------------------
eq(reasoningPreview('第一行\n第二行', {}), '第一行', 'settled preview is the first line')
eq(reasoningPreview('**重点** 开头\n\n第二段', {}), '重点 开头', 'settled preview strips bold markers')
eq(reasoningPreview('## 标题 `code`\n\n正文', {}), '标题 code', 'settled preview strips heading and inline code marks')
eq(reasoningPreview('- 列表项\n- 第二项', {}), '列表项', 'settled preview strips a list marker')
eq(reasoningPreview('```js\nconst x = 1\n```', {}), 'const x = 1', 'settled preview skips the opening fence line')
eq(reasoningPreview('', {}), '', 'empty reasoning has no preview')
eq(reasoningPreview(null), '', 'null reasoning has no preview')
eq(reasoningPreview('   \n\n  '), '', 'whitespace-only reasoning has no preview')

eq(
  reasoningPreview('第一段\n\n第二段', { running: true }),
  '第一段',
  'running preview uses the latest completed paragraph',
)
eq(
  reasoningPreview('第一段\n\n第二段\n\n', { running: true }),
  '第二段',
  'running preview uses the last paragraph once it ends with a blank line',
)
eq(
  reasoningPreview('只有一段', { running: true }),
  '',
  'running preview is empty while a single paragraph is incomplete',
)
eq(
  reasoningPreview('**第一段**\n\n正在写', { running: true }),
  '第一段',
  'running preview strips marks from the completed paragraph',
)

// ---------------------------------------------------------------------------
// Tool row model
// ---------------------------------------------------------------------------
const read = toolRowModel({ name: 'read', arguments: '{"path":"C:\\\\work\\\\docs\\\\a.md"}', status: 'ok' })
eq(read.variant, 'read', 'read maps to the read variant')
eq(read.action, '读取', 'read action title')
eq(read.summary, 'C:\\work\\docs\\a.md', 'read summary is the full path')
eq(read.state, 'ok', 'ok tool state')
eq(read.stateText, '完成', 'ok state has screen-reader text')
eq(read.diff, null, 'read has no diff totals')
eq(read.exitCode, null, 'read has no exit code')
ok('every variant has a leading glyph', Boolean(read.glyph))

const edit = toolRowModel({
  name: 'edit',
  arguments: '{"path":"src/a.js","old_string":"one\\ntwo","new_string":"one\\ntwo\\nthree"}',
  status: 'ok',
})
eq(edit.variant, 'edit', 'edit maps to the edit variant')
eq(edit.action, '编辑', 'edit action title')
eq(edit.summary, 'src/a.js', 'edit summary is the path')
eq(edit.diff, { added: 1, removed: 0 }, 'edit reports net added/removed line counts without unchanged context')

const write = toolRowModel({ name: 'write', arguments: '{"path":"b.txt","content":"x\\ny"}', status: 'ok' })
eq(write.variant, 'write', 'write maps to the write variant')
eq(write.diff, { added: 2, removed: 0 }, 'write diff counts added lines only')

const command = toolRowModel({ name: 'pwsh', arguments: '{"command":"npm run test:full"}', status: 'running' })
eq(command.variant, 'bash', 'pwsh maps to the command variant')
eq(command.action, '运行命令', 'command action title')
eq(command.summary, 'npm run test:full', 'command summary is the command')
eq(command.state, 'running', 'running tool state')
eq(command.stateText, '运行中', 'running state has screen-reader text')

const search = toolRowModel({ name: 'grep', arguments: '{"pattern":"fm-ai-vitem"}', status: 'ok' })
eq(search.variant, 'search', 'grep maps to the search variant')
eq(search.action, '搜索', 'search action title')
eq(search.summary, 'fm-ai-vitem', 'search summary is the pattern')

const failed = toolRowModel({
  name: 'read',
  arguments: '{"path":"missing.txt"}',
  status: 'error',
  result: 'ENOENT: no such file\nat read',
})
eq(failed.state, 'error', 'failed tool state')
eq(failed.stateText, '失败', 'failed state has screen-reader text')
eq(failed.summary, 'ENOENT: no such file', 'failed summary is the result first line')
eq(failed.errorSummary, 'ENOENT: no such file', 'failed model exposes the error summary')

const stopped = toolRowModel({ name: 'pwsh', arguments: '{"command":"sleep"}', status: 'stopped' })
eq(stopped.state, 'stopped', 'stopped tool state')
eq(stopped.stateText, '已停止', 'stopped state has screen-reader text')

const coded = toolRowModel({
  name: 'pwsh',
  arguments: '{"command":"exit 2"}',
  status: 'error',
  result: 'boom',
  exitCode: 2,
})
eq(coded.exitCode, 2, 'exit code is reported when the row carries one')
const zero = toolRowModel({ name: 'pwsh', arguments: '{"command":"true"}', status: 'ok', exitCode: 0 })
eq(zero.exitCode, 0, 'exit code 0 is not collapsed to null')

const unknown = toolRowModel({ name: 'mysteryTool', arguments: 'not json', status: 'ok' })
eq(unknown.variant, 'others', 'unknown tools map to the others variant')
eq(unknown.action, '工具调用', 'unknown tools use the generic action title')
eq(unknown.summary, 'mysteryTool', 'unknown tools fall back to the tool name as summary')
eq(unknown.diff, null, 'malformed arguments never throw or invent a diff')

// ---------------------------------------------------------------------------
// Turn tails: no metadata -> fail closed
// ---------------------------------------------------------------------------
const untagged = [user(1, 'hi'), assistant(2, 'a', 0), assistant(3, 'b', undefined)]
const untaggedOut = applyTurnTails(untagged)
eq(untaggedOut.rows, untagged, 'untagged rows are returned by identity')
eq(untaggedOut.tails, [], 'missing turn metadata adds no tail')
eq([...untaggedOut.anchors], [], 'missing turn metadata has no anchors')
eq([...untaggedOut.members], [], 'missing turn metadata has no members')
eq(untaggedOut.byAnchor.size, 0, 'missing turn metadata has no byAnchor entries')

// ---------------------------------------------------------------------------
// Turn tails: one turn, trailing tool rows extend the anchor
// ---------------------------------------------------------------------------
const oneTurnDerived = [assistant(2, 'one', 1), assistant(3, 'two', 1), tool('c1')]
const oneTurnSource = [
  assistant(2, 'one', 1, { usage: { totalTokens: 12 } }),
  assistant(3, 'two', 1, { usage: { inputTokens: 10, outputTokens: 8 } }),
  tool('c1'),
]
const oneTurn = applyTurnTails(oneTurnDerived, { source: oneTurnSource, changes: { 1: { seq: 77 } } })
eq(kinds(oneTurn.rows), ['assistant', 'assistant', 'tool', 'turn-tail'], 'tail is inserted after trailing tools')
eq(oneTurn.tails.length, 1, 'one turn yields one tail')
eq(oneTurn.tails[0].key, 'turn-tail:1', 'tail key is turn-scoped')
eq(oneTurn.tails[0].anchorKey, 'call:c1', 'tail follows the last tool row of the turn')
eq(oneTurn.tails[0].turn, 1, 'tail carries its turn number')
eq(oneTurn.tails[0].text, 'one\n\ntwo', 'tail copy text aggregates every assistant answer')
eq(oneTurn.tails[0].usageTokens, 30, 'tail usage sums every model call')
eq(oneTurn.tails[0].usage, '30 tok', 'tail usage is formatted for display')
eq(oneTurn.tails[0].seq, 3, 'tail fork point is the latest answer seq')
eq(oneTurn.tails[0].forkSeq, 3, 'tail exposes forkSeq')
eq(oneTurn.tails[0].time, 1003, 'tail time is the latest assistant timestamp')
eq(oneTurn.tails[0].changesSeq, 77, 'tail carries the turn changes seq')
eq([...oneTurn.anchors], ['call:c1'], 'anchors expose the row the tail follows')
eq(oneTurn.byAnchor.get('call:c1'), oneTurn.tails[0], 'byAnchor maps the anchor key to its tail')
eq([...oneTurn.members].sort(), ['seq:2', 'seq:3'], 'members expose every answer row of the turn')
ok(
  'the tail is the last display row',
  oneTurn.rows[oneTurn.rows.length - 1] !== undefined && oneTurn.rows[oneTurn.rows.length - 1].kind === 'turn-tail',
)

// Input is never mutated.
eq(oneTurnDerived.length, 3, 'applyTurnTails does not append to its input')
ok(
  'input rows are not rewritten as tails',
  oneTurnDerived.every((row) => row.kind !== 'turn-tail'),
)

// ---------------------------------------------------------------------------
// Two turns: one tail each, in transcript order
// ---------------------------------------------------------------------------
const twoTurns = applyTurnTails([assistant(2, 'a1', 1), user(3, 'next'), assistant(4, 'a2', 2)])
eq(kinds(twoTurns.rows), ['assistant', 'turn-tail', 'user', 'assistant', 'turn-tail'], 'each turn gets its own tail')
eq(keys(twoTurns.rows), ['seq:2', 'turn-tail:1', 'seq:3', 'seq:4', 'turn-tail:2'], 'tails keep transcript order')
eq(
  twoTurns.tails.map((tail) => tail.anchorKey),
  ['seq:2', 'seq:4'],
  'each tail follows its own anchor',
)

// ---------------------------------------------------------------------------
// Repeated turn numbers are never merged (fail closed)
// ---------------------------------------------------------------------------
const repeated = applyTurnTails([
  assistant(2, 'first run', 1),
  assistant(3, 'untagged breaker', 0),
  assistant(4, 'second run', 1),
])
eq(repeated.tails.length, 2, 'two non-contiguous runs of the same turn get two tails')
eq(repeated.tails[0].text, 'first run', 'the first repeated-turn tail keeps its own text')
eq(repeated.tails[1].text, 'second run', 'the second repeated-turn tail keeps its own text')
eq(repeated.tails[0].key, 'turn-tail:1', 'the first tail keeps the plain key')
eq(repeated.tails[1].key, 'turn-tail:1#2', 'a repeated turn gets a unique key suffix')
ok('repeated turns anchor at different rows', repeated.tails[0].anchorKey !== repeated.tails[1].anchorKey)

const noticeBreak = applyTurnTails([assistant(2, 'before', 1), notice(3, 'interrupted'), assistant(4, 'after', 1)])
eq(noticeBreak.tails.length, 2, 'a notice closes the turn run instead of merging across it')
eq(
  noticeBreak.tails.map((tail) => tail.text),
  ['before', 'after'],
  'notice-separated runs keep separate text',
)

// When one Host turn is split into multiple runs (e.g. subagent-settled / notice),
// turn-level workspace changes, fallback edits, commits and presented files attach
// ONLY to the final run so earlier bubbles never duplicate the same card.
const splitSource = [
  assistant(2, 'progress before subagent', 5),
  {
    kind: 'tool',
    key: 'call:e1',
    callId: 'e1',
    turn: 5,
    name: 'edit',
    status: 'ok',
    arguments: JSON.stringify({ path: 'src/foo.js', old_string: 'a', new_string: 'b\nc' }),
  },
  {
    kind: 'tool',
    key: 'call:g1',
    callId: 'g1',
    turn: 5,
    name: 'pwsh',
    status: 'ok',
    arguments: JSON.stringify({ command: 'git commit -m "test"' }),
    result: '[main 7a3337c] test commit\n 1 file changed, 2 insertions(+), 1 deletion(-)',
  },
  notice(3, 'subagent settled'),
  assistant(4, 'final conclusion', 5),
]
const splitWithMeta = applyTurnTails(splitSource, {
  source: splitSource,
  changes: { 5: { seq: 99 } },
  presented: { 5: [{ path: 'out.md', description: 'report', seq: 98, index: 0 }] },
})
eq(splitWithMeta.tails.length, 2, 'split Host turn still emits two tails for separate bubbles')
eq(splitWithMeta.tails[0].changesSeq, 0, 'earlier run of split Host turn must not duplicate changesSeq')
eq(splitWithMeta.tails[0].fallbackChanges, undefined, 'earlier run must not duplicate fallbackChanges')
eq(splitWithMeta.tails[0].commits, undefined, 'earlier run must not duplicate commits')
eq(splitWithMeta.tails[0].presented, undefined, 'earlier run must not duplicate presented deliverables')
eq(splitWithMeta.tails[0].isFinalTurnTail, false, 'earlier run flagged isFinalTurnTail=false')
eq(splitWithMeta.tails[1].changesSeq, 99, 'final run of split Host turn owns changesSeq')
eq(splitWithMeta.tails[1].fallbackChanges.total, 1, 'final run owns fallbackChanges')
eq(splitWithMeta.tails[1].commits.length, 1, 'final run owns commits')
eq(splitWithMeta.tails[1].presented.length, 1, 'final run owns presented deliverables')
eq(splitWithMeta.tails[1].isFinalTurnTail, true, 'final run flagged isFinalTurnTail=true')

// ---------------------------------------------------------------------------
// Tool rows never start a turn
// ---------------------------------------------------------------------------
const toolOnly = applyTurnTails([tool('c1'), tool('c2'), tool('c3')])
eq(toolOnly.tails, [], 'a tool-only derived list has no assistant rows and no tail')
eq(toolOnly.rows.length, 3, 'tool-only rows are untouched')

const processOnly = applyTurnTails([
  { kind: 'process', key: 'process:seq:2', turn: 1, rows: [], memberKeys: ['seq:2'] },
])
eq(processOnly.tails, [], 'a turn with only a folded process row gets no tail (fail closed)')

// A folded process row still contributes its assistant member usage.
const folded = applyTurnTails(
  [
    { kind: 'process', key: 'process:seq:2', turn: 1, rows: [], memberKeys: ['seq:2', 'call:c1'] },
    assistant(3, 'answer', 1),
  ],
  {
    source: [reasoning(2, 'thinking', 1), tool('c1'), assistant(3, 'answer', 1)],
  },
)
eq(folded.tails.length, 1, 'a folded process row followed by an answer still yields one tail')
eq(folded.tails[0].text, 'answer', 'folded reasoning text is not copied into the answer text')
eq([...folded.members].sort(), ['seq:2', 'seq:3'], 'folded assistant members belong to the tail')

// ---------------------------------------------------------------------------
// Empty tails are not rendered
// ---------------------------------------------------------------------------
const emptyAssistant = { kind: 'assistant', key: 'seq:2', seq: 2, turn: 1, blocks: [] }
const empty = applyTurnTails([emptyAssistant])
eq(empty.tails, [], 'a turn with no text, usage, time or changes gets no empty tail')
eq(empty.rows, [emptyAssistant], 'empty turns keep their per-row actions')

// ---------------------------------------------------------------------------
// Tool helpers never throw on malformed rows
// ---------------------------------------------------------------------------
eq(toolRowModel(null).state, 'running', 'null row degrades to a running tool model')
eq(toolRowModel({}).action, '工具调用', 'empty row degrades to the generic action')
eq(reasoningPreview(undefined, { running: true }), '', 'undefined running reasoning has no preview')

// ---------------------------------------------------------------------------
// Derived rows integration: deriveRows output keeps its shape, tails are added
// ---------------------------------------------------------------------------
const rawTranscript = [
  user(1, '开始'),
  reasoning(2, '想一想', 1),
  tool('c1'),
  assistant(3, '答案一', 1, { usage: { totalTokens: 20 } }),
  user(4, '继续'),
  assistant(5, '答案二', 2, { usage: { totalTokens: 7 } }),
]
const derivedTranscript = deriveRows(rawTranscript)
eq(
  kinds(derivedTranscript),
  ['user', 'process', 'assistant', 'user', 'assistant'],
  'deriveRows still folds the finished turn unchanged',
)
const integrated = applyTurnTails(derivedTranscript, { source: rawTranscript })
eq(
  kinds(integrated.rows),
  ['user', 'process', 'assistant', 'turn-tail', 'user', 'assistant', 'turn-tail'],
  'tails are inserted between derived rows without changing their identity',
)
eq(integrated.rows[1], derivedTranscript[1], 'the derived process row keeps its identity')
eq(integrated.rows[2], derivedTranscript[2], 'the derived answer row keeps its identity')
eq(
  integrated.tails.map((tail) => tail.turn),
  [1, 2],
  'both completed turns get a tail',
)
eq(
  integrated.tails.map((tail) => tail.usage),
  ['20 tok', '7 tok'],
  'per-turn usage survives the derive step',
)
eq(integrated.tails[0].anchorKey, 'seq:3', 'the first tail anchors on the answer row')
eq([...integrated.byAnchor.keys()], ['seq:3', 'seq:5'], 'byAnchor keys are the answer anchors')
eq(
  integrated.members.has('seq:3') && integrated.members.has('seq:5'),
  true,
  'members cover the answer rows that lose their per-row meta',
)

// While busy the finished-turn fold is disabled for the trailing run; the tail
// still follows the trailing tool rows because they extend the run anchor.
const busyDerived = deriveRows(rawTranscript.slice(0, 4), { busy: true })
eq(kinds(busyDerived), ['user', 'process', 'assistant'], 'busy derive keeps its existing grouping')
const busyTail = applyTurnTails(busyDerived, { source: rawTranscript.slice(0, 4) })
eq(kinds(busyTail.rows), ['user', 'process', 'assistant', 'turn-tail'], 'a busy transcript still gets its turn tail')

console.log('\nnative p0 smoke: ' + checks + ' checks passed')

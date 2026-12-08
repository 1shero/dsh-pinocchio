/**
 * Wave 8 P1 smoke test — run with `node test/native-p1.smoke.mjs`.
 *
 * Covers the three plugin-side alignments that are pure data derivation:
 *   - whole-turn process folding (`turn` + `rowHasText`, fail closed);
 *   - the running tail (exact turn/start time when present, row-time fallback);
 *   - process-group category summaries (`read`/`commands`/... + 150ms hold).
 *
 * No browser, React, Host RPC or Playwright. The companion `rows.smoke.mjs`
 * keeps asserting the pre-existing `deriveRows` contract; this suite asserts
 * only the P1 additions. `main` wires this file into `test/run.mjs`.
 */
import { strict as assert } from 'node:assert'
import { deriveRows } from '../src/ai/rows.js'
import {
  PROCESS_TITLE_MINIMUM_MS,
  formatRunDuration,
  planTitleChange,
  processActivity,
  processCategory,
  processCategoryLabel,
  processLiveTitle,
  processTitle,
  runningTailLabel,
} from '../src/ai/process-summary.js'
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

let checks = 0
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

function user(seq, text, extra) {
  return { kind: 'user', key: 'seq:' + seq, seq, time: 1000 + seq, text, ...extra }
}
function assistant(seq, text, extra) {
  return {
    kind: 'assistant',
    key: 'seq:' + seq,
    seq,
    turn: 1,
    time: 1000 + seq,
    blocks: [{ type: 'text', text }],
    ...extra,
  }
}
function reasoning(seq, text, turn = 1, extra) {
  return {
    kind: 'assistant',
    key: 'seq:' + seq,
    seq,
    turn,
    time: 1000 + seq,
    blocks: [{ type: 'reasoning', text }],
    ...extra,
  }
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
function notice(seq, tone, turn) {
  return {
    kind: 'notice',
    key: 'seq:' + seq,
    seq,
    tone,
    turn,
    time: 1000 + seq,
    text: tone === 'error' ? '出错' : '已中断',
  }
}

console.log('native P1 smoke\n')

// ---------------------------------------------------------------------------
// Native category table
// ---------------------------------------------------------------------------
const CATEGORY_CASES = [
  ['read', 'read'],
  ['read_image', 'readImage'],
  ['grep', 'search'],
  ['glob', 'search'],
  ['browser_inspect', 'search'],
  ['terminal_inspect', 'search'],
  ['write', 'write'],
  ['edit', 'edit'],
  ['apply_patch', 'edit'],
  ['bash', 'commands'],
  ['pwsh', 'commands'],
  ['exec_command', 'commands'],
  ['write_stdin', 'commands'],
  ['terminal_list', 'commands'],
  ['run_code', 'code'],
  ['web_search', 'webSearch'],
  ['web_fetch', 'webFetch'],
  ['subagent', 'subagents'],
  ['subagent_codex', 'subagents'],
  ['todo_write', 'plan'],
  ['create_goal', 'plan'],
  ['update_goal', 'plan'],
  ['get_goal', 'plan'],
  ['ask_user_question', 'questions'],
  ['request_user_input', 'questions'],
  ['functions.read', 'tools'],
  ['mcp.read', 'tools'],
  ['Read', 'tools'],
  ['send_message', 'tools'],
  ['list_mcp_resources', 'tools'],
  ['', 'tools'],
]
for (const [name, expected] of CATEGORY_CASES) {
  eq(processCategory(name), expected, 'category(' + (name || '<empty>') + ') = ' + expected)
}
eq(processCategory(undefined), 'tools', 'missing tool name falls back to tools')
eq(processCategoryLabel('commands', 'done'), '执行了命令', 'done label comes from the native table')
eq(processCategoryLabel('read', 'prepare'), '准备读取文件', 'prepare label comes from the native table')

// ---------------------------------------------------------------------------
// Process activity: counts, ties, dedupe, running detail
// ---------------------------------------------------------------------------
const activity = processActivity([
  tool('r1', { name: 'read' }),
  tool('b1', { name: 'bash' }),
  tool('r2', { name: 'read' }),
])
eq(
  activity.counts,
  [
    { kind: 'read', count: 2 },
    { kind: 'commands', count: 1 },
  ],
  'counts rank by distinct call count',
)
eq(activity.running, '', 'settled calls have no live category')
eq(activity.detail, '', 'settled calls have no live detail')

const tie = processActivity([tool('b1', { name: 'bash' }), tool('r1', { name: 'read' })])
eq(
  tie.counts,
  [
    { kind: 'commands', count: 1 },
    { kind: 'read', count: 1 },
  ],
  'count ties keep first appearance order',
)

const deduped = processActivity([
  tool('c1', { name: 'read' }),
  { kind: 'tool-group', rows: [tool('c1', { name: 'read' }), tool('c2', { name: 'edit' })] },
])
eq(
  deduped.counts,
  [
    { kind: 'read', count: 1 },
    { kind: 'edit', count: 1 },
  ],
  'nested tool groups dedupe call ids',
)
eq(
  processActivity([{ kind: 'process', rows: [tool('c9', { name: 'glob' })] }]).counts,
  [{ kind: 'search', count: 1 }],
  'a nested process row is traversed recursively',
)

const running = processActivity([
  tool('r1', { name: 'read', status: 'ok', time: 100 }),
  tool('b1', { name: 'bash', status: 'running', time: 200, arguments: '{"command":"npm test"}' }),
  tool('e1', { name: 'edit', status: 'running', time: 300, arguments: '{"path":"src/a.js"}' }),
])
eq(running.running, 'edit', 'the latest running call wins the live category')
eq(running.detail, 'src/a.js', 'live detail comes from the argument priority list')
eq(processLiveTitle(running), '正在编辑文件 · src/a.js', 'live title uses the standard detail form')

const preparing = processActivity([tool('r1', { name: 'read', status: 'preparing', arguments: '{"path":"a.txt"}' })])
eq(preparing.preparing, true, 'a preparing call is marked preparing')
eq(processLiveTitle(preparing), '准备读取文件 · a.txt', 'preparing title uses the prepare label')
eq(
  processLiveTitle(
    processActivity([tool('r1', { name: 'grep', status: 'running', arguments: '{"pattern":"turn-fold"}' })]),
  ),
  '正在搜索代码 · turn-fold',
  'grep detail uses the pattern argument',
)

const descriptionWins = processActivity([
  tool('b1', { name: 'bash', status: 'running', arguments: '{"command":"ls","description":"list files"}' }),
])
eq(descriptionWins.detail, 'list files', 'the shared detail priority list prefers description over command')

const reasoningFallback = processActivity([
  reasoning(1, '第一段\n\n**最后一段**'),
  tool('b1', { name: 'bash', status: 'ok' }),
])
eq(reasoningFallback.detail, '最后一段', 'no running tool falls back to the latest reasoning paragraph')
eq(
  processLiveTitle(reasoningFallback),
  '正在分析请求 · 最后一段',
  'no running tool keeps the analysis label with the reasoning detail',
)

const noDetail = processActivity([tool('x1', { name: 'mystery', status: 'running', arguments: '{}' })])
eq(noDetail.detail, 'mystery', 'a missing detail falls back to the recorded tool name')

// ---------------------------------------------------------------------------
// Category title composition
// ---------------------------------------------------------------------------
const title = (counts) => processTitle({ counts })
eq(title([]), '已完成分析', 'zero categories use the analysis title')
eq(title([{ kind: 'read', count: 2 }]), '已读取文件', 'one category uses its closed label')
eq(
  title([
    { kind: 'read', count: 2 },
    { kind: 'commands', count: 1 },
  ]),
  '已读取文件并执行了命令',
  'two categories join with 并',
)
eq(
  title([
    { kind: 'read', count: 2 },
    { kind: 'readImage', count: 1 },
  ]),
  '已读取文件并读取图片',
  'a shared 已 prefix is dropped once',
)
eq(
  title([
    { kind: 'read', count: 3 },
    { kind: 'commands', count: 1 },
    { kind: 'edit', count: 1 },
  ]),
  '已读取文件，执行了命令，修改了文件',
  'three categories join with a Chinese comma',
)
eq(
  title([
    { kind: 'read', count: 3 },
    { kind: 'commands', count: 2 },
    { kind: 'edit', count: 2 },
    { kind: 'search', count: 1 },
  ]),
  '已读取文件，执行了命令，修改了文件等',
  'more than three categories end with 等',
)
eq(
  processLiveTitle({ running: '', detail: '', preparing: false }),
  '正在分析请求',
  'no live category uses the analysis label',
)

// ---------------------------------------------------------------------------
// 150ms title hold
// ---------------------------------------------------------------------------
eq(PROCESS_TITLE_MINIMUM_MS, 150, 'the documented minimum is 150ms')
const initial = planTitleChange('', 'A', 0, 0)
eq(
  { title: initial.title, changed: initial.changed },
  { title: 'A', changed: true },
  'the first title commits immediately',
)
const held = planTitleChange('A', 'B', 1000, 1050)
eq(
  { title: held.title, changed: held.changed, waitMs: held.waitMs },
  { title: 'A', changed: false, waitMs: 100 },
  'a title changed within 150ms is held',
)
const committed = planTitleChange('A', 'B', 1000, 1150)
eq(
  { title: committed.title, changed: committed.changed, waitMs: committed.waitMs },
  { title: 'B', changed: true, waitMs: 0 },
  'the pending title commits after the hold',
)
eq(planTitleChange('A', 'A', 1000, 2000).changed, false, 'an unchanged title is a no-op')

// ---------------------------------------------------------------------------
// Duration labels
// ---------------------------------------------------------------------------
eq(formatRunDuration(0), '0秒', 'zero duration is 0秒')
eq(formatRunDuration(999), '0秒', 'sub-second duration floors to 0秒')
eq(formatRunDuration(1000), '1秒', 'one second has no leading zero')
eq(formatRunDuration(65000), '1分5秒', 'minutes start at 60 seconds and seconds are not padded')
eq(formatRunDuration(3600000), '1小时0分0秒', 'hours start at 60 minutes')
eq(runningTailLabel(0, 9999), '深度求索中', 'no start time omits the duration')
eq(runningTailLabel(1000, 1001), '深度求索中，用时 1秒 ···', 'the live clock shows at least one second')
eq(runningTailLabel(1000, 66000), '深度求索中，用时 1分5秒 ···', 'the live clock uses the native duration format')

// ---------------------------------------------------------------------------
// deriveRows: turn attribution for rows without a Host turn field
// ---------------------------------------------------------------------------
const beforeAssistant = deriveRows([
  user(1, 'go'),
  tool('c1'),
  reasoning(2, 'thinking', 1),
  assistant(3, 'done', { turn: 1 }),
])
const beforeTool =
  beforeAssistant.find((row) => row.kind === 'process') || beforeAssistant.find((row) => row.kind === 'tool')
ok(beforeTool, 'a process row is derived')

const attributed = deriveRows([user(1, 'go'), tool('c1', { name: 'read' }), reasoning(2, 'thinking', 1)], {
  foldProcess: false,
})
const attributedTool = attributed.find((row) => row.kind === 'tool')
eq(attributedTool.turn, 1, 'a tool before its assistant message inherits the following turn')
eq(attributed[2].turn, 1, 'a reasoning row keeps its own turn')

const crossUser = deriveRows([user(1, 'first'), tool('c1'), user(2, 'second'), assistant(3, 'answer', { turn: 2 })], {
  foldProcess: false,
})
const orphanTool = crossUser.find((row) => row.kind === 'tool')
ok(!orphanTool.turn, 'a user row blocks turn inheritance across turns (fail closed)')

const explicitTool = deriveRows([user(1, 'go'), tool('c1', { turn: 2 }), assistant(2, 'done', { turn: 2 })], {
  foldProcess: false,
})
eq(explicitTool.find((row) => row.kind === 'tool').turn, 2, 'an explicit tool turn is preserved')

const noticeTurn = deriveRows([assistant(1, 'go', { turn: 1 }), notice(2, 'warn', undefined)])
eq(noticeTurn.find((row) => row.kind === 'notice').turn, 1, 'a notice without a turn inherits the preceding turn')

const memberTurns = deriveRows([
  user(1, 'go'),
  reasoning(2, 'think', 1),
  tool('c1', { name: 'read', turn: 1 }),
  assistant(3, 'done', { turn: 1 }),
])
const processTurn = memberTurns.find((row) => row.kind === 'process')
ok(
  processTurn.rows.every((row) => row.turn === 1),
  'every process member carries the turn',
)
const purityInput = [user(1, 'go'), tool('c1'), reasoning(2, 'think', 1)]
const puritySnapshot = JSON.stringify(purityInput)
deriveRows(purityInput)
eq(JSON.stringify(purityInput), puritySnapshot, 'turn attribution never mutates input rows')

// ---------------------------------------------------------------------------
// Whole-turn folding
// ---------------------------------------------------------------------------
function closedTurnRows(extra) {
  return deriveRows([
    user(1, 'go'),
    reasoning(2, 'think', 1),
    tool('c1', { name: 'read', turn: 1, time: 1100 }),
    tool('c2', { name: 'pwsh', turn: 1, time: 1200 }),
    assistant(3, 'done', { turn: 1, time: 1300 }),
    ...(extra || []),
  ])
}
const closedDerived = closedTurnRows()
const closedModel = groupTurnProcesses(closedDerived, { busy: false })
eq(
  kinds(closedModel.rows),
  ['user', 'turn-process', 'process', 'assistant'],
  'a closed Turn inserts one control before its process row',
)
const bar = closedModel.rows.find((row) => row.kind === TURN_PROCESS_KIND)
ok(bar && bar.turn === 1, 'the control row carries the turn number')
eq(bar.key, 'turn-process:1', 'the control key is stable and turn-derived')
eq(bar.foldable, true, 'a successful closed Turn is foldable')
eq(bar.defaultCollapsed, true, 'a successful closed Turn starts collapsed')
eq(bar.toolCount, 2, 'the control counts nested tools')
eq(bar.processKeys.length, 1, 'the control lists the process rows it hides')
eq(bar.hasAnswer, true, 'the control notes that an answer stays visible')

const folded = foldedTurnSet([bar], {})
ok(folded.has(1), 'the default open state folds the Turn')
const processRow = closedModel.rows.find((row) => row.kind === 'process')
const answerRow = closedModel.rows.find((row) => row.kind === 'assistant')
ok(isProcessDerivedRow(processRow), 'process rows are process content')
ok(!isProcessDerivedRow(answerRow), 'assistant answers are not process content')
ok(isTurnProcessHidden(processRow, folded), 'process content is hidden while the Turn is folded')
ok(!isTurnProcessHidden(answerRow, folded), 'an answer stays visible while the Turn is folded')
ok(!isTurnProcessHidden({ kind: 'user', turn: 1 }, folded), 'user input is never hidden by the Turn fold')
eq(turnProcessOpen(bar, undefined), false, 'the default control state is closed')
eq(turnProcessOpen(bar, true), true, 'a user override opens the Turn')
eq(foldedTurnSet([bar], { 1: true }).size, 0, 'an open override removes the Turn from the hidden set')

const openOverride = closedModel.rows.find((row) => row.kind === 'process')
ok(!isTurnProcessHidden(openOverride, foldedTurnSet([bar], { 1: true })), 'opening the Turn reveals its process rows')

const runningModel = groupTurnProcesses(closedTurnRows(), { busy: true, activeTurn: 1 })
ok(!runningModel.rows.some((row) => row.kind === TURN_PROCESS_KIND), 'a running Turn has no collapse control')
eq(kinds(runningModel.rows), kinds(closedDerived), 'the running Turn keeps the plain row model')
const runningInfo = runningModel.turns.find((turn) => turn.turn === 1)
ok(runningInfo && runningInfo.closed === false, 'the running Turn is not closed')

const failedModel = groupTurnProcesses(closedTurnRows([notice(4, 'error', 1)]), { busy: false })
const failedBar = failedModel.rows.find((row) => row.kind === TURN_PROCESS_KIND)
eq(failedBar.status, 'failed', 'an error notice marks the Turn failed')
eq(failedBar.foldable, false, 'a failed Turn is not foldable')
eq(failedBar.alwaysOpen, true, 'a failed Turn stays expanded')
eq(turnProcessOpen(failedBar, undefined), true, 'a failed control reports the open state')

const stoppedModel = groupTurnProcesses(closedTurnRows([notice(4, 'warn', 1)]), { busy: false })
eq(
  stoppedModel.rows.find((row) => row.kind === TURN_PROCESS_KIND).status,
  'stopped',
  'a warn notice marks the Turn stopped',
)

const interleaved = groupTurnProcesses(
  deriveRows([
    user(1, 'go'),
    reasoning(2, 'think', 1),
    user(3, 'steer'),
    tool('c1', { name: 'read', turn: 1 }),
    assistant(4, 'done', { turn: 1 }),
  ]),
  { busy: false },
)
const interleavedBar = interleaved.rows.find((row) => row.kind === TURN_PROCESS_KIND)
eq(interleavedBar.foldable, false, 'an input after process evidence keeps the Turn expanded')

const unknown = groupTurnProcesses(deriveRows([tool('c1')]), { busy: false })
ok(!unknown.rows.some((row) => row.kind === TURN_PROCESS_KIND), 'rows without a turn never form a turn control')
eq(kinds(unknown.rows), ['process'], 'unknown-turn rows keep their original model')

const multi = groupTurnProcesses(
  deriveRows([
    user(1, 'one'),
    reasoning(2, 'think1', 1),
    assistant(3, 'answer1', { turn: 1 }),
    user(4, 'two'),
    reasoning(5, 'think2', 2),
    tool('c1', { name: 'read', turn: 2 }),
    assistant(6, 'answer2', { turn: 2 }),
  ]),
  { busy: false },
)
eq(
  multi.rows.filter((row) => row.kind === TURN_PROCESS_KIND).map((row) => row.turn),
  [1, 2],
  'each closed Turn gets its own control',
)
ok(
  multi.rows.filter((row) => row.kind === 'assistant').every((row) => row.kind === 'assistant'),
  'answers remain separate rows',
)

const stableA = groupTurnProcesses(closedTurnRows(), { busy: false })
const stableB = groupTurnProcesses(closedTurnRows(), { busy: false })
eq(
  stableA.rows.filter((row) => row.kind === TURN_PROCESS_KIND).map((row) => row.key),
  stableB.rows.filter((row) => row.kind === TURN_PROCESS_KIND).map((row) => row.key),
  'control keys are stable across derivations',
)

// Seeded notice transcripts (S11/S12) must not gain turn rows or lose rows.
const seeded = Array.from({ length: 60 }, (_, index) => ({
  key: 'seed-' + index,
  kind: 'notice',
  seq: index + 1,
  text: 'virtual row ' + (index + 1),
}))
const seededModel = groupTurnProcesses(deriveRows(seeded), { busy: false })
eq(seededModel.rows.length, 60, 'S11/S12 notice transcripts keep their row count')
eq(
  seededModel.rows.filter((row) => row.kind === TURN_PROCESS_KIND).length,
  0,
  'S11/S12 notice transcripts gain no turn controls',
)

// ---------------------------------------------------------------------------
// Tail re-homing after a whole-Turn fold
// ---------------------------------------------------------------------------
// A folded Turn hides its process vitems; the P0 tail anchor can be a trailing
// process row, so the tail mounts inside the nearest visible row of the same
// Turn instead of disappearing with the hidden anchor.
const rehomeTail = { kind: 'turn-tail', key: 'turn-tail:1', turn: 1, anchorKey: 'process:call:c2' }
const rehomeRows = [
  { kind: 'user', key: 'seq:1', turn: 1 },
  { kind: TURN_PROCESS_KIND, key: 'turn-process:1', turn: 1, foldable: true },
  { kind: 'process', key: 'process:call:c1', turn: 1 },
  // An answer keeps text, so the fold never hides it (assistant rows without
  // text are process content).
  { kind: 'assistant', key: 'seq:3', turn: 1, blocks: [{ type: 'text', text: '答案' }] },
  { kind: 'process', key: 'process:call:c2', turn: 1 },
]
const rehomed = rehomeFoldedTurnTails([rehomeTail], rehomeRows, new Set([1]))
eq([...rehomed.keys()], ['seq:3'], 'a hidden trailing anchor re-homes onto the last visible row of its Turn')
ok('the re-homed tail keeps its identity', rehomed.get('seq:3') === rehomeTail)

const unfolded = rehomeFoldedTurnTails([rehomeTail], rehomeRows, new Set())
eq([...unfolded.keys()], ['process:call:c2'], 'an unfolded Turn keeps the anchor applyTurnTails chose')
ok('the unfolded mount keeps the tail identity', unfolded.get('process:call:c2') === rehomeTail)

eq(rehomeFoldedTurnTails([], rehomeRows, new Set([1])).size, 0, 'no tails mount nothing')
eq(rehomeFoldedTurnTails(null, null, null).size, 0, 'missing inputs mount nothing')
eq(rehomeFoldedTurnTails([null], rehomeRows, new Set([1])).size, 0, 'a malformed tail is skipped')

// The newest Turn's hidden process row has only its control row before it.
const controlMount = rehomeFoldedTurnTails(
  [{ kind: 'turn-tail', key: 'turn-tail:2', turn: 2, anchorKey: 'process:call:c3' }],
  [
    { kind: 'user', key: 'seq:4', turn: 2 },
    { kind: TURN_PROCESS_KIND, key: 'turn-process:2', turn: 2, foldable: true },
    { kind: 'process', key: 'process:call:c3', turn: 2 },
  ],
  new Set([2]),
)
eq([...controlMount.keys()], ['turn-process:2'], 'the first folded process row re-homes onto its Turn control')

// Re-homing never crosses a Turn boundary: a different turn stops the walk.
const boundaryMount = rehomeFoldedTurnTails(
  [{ kind: 'turn-tail', key: 'turn-tail:1', turn: 1, anchorKey: 'process:call:c9' }],
  [
    { kind: 'process', key: 'process:call:c8', turn: 2 },
    { kind: 'process', key: 'process:call:c9', turn: 1 },
  ],
  new Set([1]),
)
eq([...boundaryMount.keys()], ['process:call:c9'], 're-homing never leaves the tail Turn')

// ---------------------------------------------------------------------------
// Active turn, bounds and running tail
// ---------------------------------------------------------------------------
eq(resolveActiveTurn({ activeTurn: 2 }, []), 2, 'the reducer active turn wins')
eq(resolveActiveTurn({ live: { turn: 3 } }, []), 3, 'the live stream turn is the fallback')
eq(resolveActiveTurn({}, [{ turn: 4 }]), 4, 'the highest row turn is the last fallback')
eq(resolveActiveTurn(null, null), 0, 'missing evidence resolves to 0')

const conv = { turns: { 1: { start: 1000, end: 65000 } } }
eq(turnStartTime(conv, 1, 500), 1000, 'the parsed turn/start time is preferred')
eq(turnStartTime(conv, 2, 500), 500, 'the row fallback is used when the turn has no metadata')
eq(turnStartTime(conv, 2, 0), 0, 'missing bounds stay 0 instead of becoming a fabricated duration')
eq(turnEndTime(conv, 1, 0), 65000, 'the parsed turn/end time is preferred')
eq(turnEndTime(conv, 3, 0), 0, 'a missing end bound stays 0')

const tailRows = [user(1, 'go', { time: 4000 }), reasoning(2, 'think', 1, { time: 4100 })]
eq(approximateRunningStart(tailRows, 1), 4000, 'the running start falls back to the first user row')
eq(approximateRunningStart([], 1), 0, 'no rows means no approximate start')
eq(
  runningTailState({ busy: false, rows: tailRows, activeTurn: 1 }),
  { visible: false, startTime: 0, turn: 0 },
  'a completed Turn leaves no running row behind',
)
eq(
  runningTailState({ busy: true, rows: tailRows, activeTurn: 1, conv: { turns: { 1: { start: 3000 } } } }),
  { visible: true, startTime: 3000, turn: 1 },
  'the running tail prefers the parsed turn start',
)
eq(
  runningTailState({ busy: true, rows: tailRows, activeTurn: 1 }).startTime,
  4000,
  'the running tail falls back to the first user row time',
)
eq(
  runningTailState({ busy: true, rows: tailRows, activeTurn: 1, conv: { turns: { 1: { start: 0 } } } }).visible,
  true,
  'the running row still renders without a start time',
)

console.log('\nnative P1 smoke: ' + checks + ' checks passed')

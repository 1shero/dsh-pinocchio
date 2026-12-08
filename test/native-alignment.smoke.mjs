/**
 * Native DeepSeek Harness alignment smoke test — run with `node test/native-alignment.smoke.mjs`.
 *
 * Verifies:
 * 1. DSH runtime primitive reuse (`@deepseek-ai/dsh-client-ui-primitives`) and `#dsw-icon-*` sprite fallback.
 * 2. Thinking & Process Group folding, bounded scrolling, and streaming auto-follow-bottom (`stepProcessScroll`).
 * 3. ToolRow monochrome diff, native `IN`/`OUT` subgrid card, and native `DiffBlock` / `TerminalBlock` reuse.
 * 4. RunningTail whale SVG + divider, TurnTailRow `data-actions-reveal="always"` + TurnUsagePanel breakdown, NoticeRow StateDot + error code.
 * 5. QueueDock (0 / 1 / N items + inline edit/remove/steer), composer auto-resize (36..336px), and primary Send/Stop/Spinner state machine.
 */
import { strict as assert } from 'node:assert'
import {
  createDshPrimitives,
  GLYPH_EXPORT_BASES,
  CODE_TOOLBAR_LABELS,
  activityGlyph,
  toolGlyph,
} from '../src/ai/dsh-primitives.js'
import { createConversationReducer } from '../src/ai/conversation.js'
import { createProcessFollowState, stepProcessScroll } from '../src/ai/group-body.js'
import { deriveRows } from '../src/ai/rows.js'
import {
  applyTurnTails,
  buildToolDetailsModel,
  formatCacheHitPercent,
  formatExactTokens,
  formatTriggerClock,
  parseTerminalExitStatus,
  toolRowModel,
  turnTriggerDetails,
} from '../src/ai/native-rows.js'
import { createRowsView } from '../src/ai/rows-view.js'
import { parseMarkdown } from '../src/markdown/pipeline.js'
import {
  classifyLinkPath,
  parseFileLink,
  renderTree as renderMdTree,
  resolveMarkdownImageUrl,
} from '../src/markdown/render.js'
import { createMarkdownView } from '../src/markdown/view.js'
import {
  COMPOSER_MAX_HEIGHT,
  COMPOSER_MIN_HEIGHT,
  computeComposerHeight,
  createQueueDock,
  resolveComposerButtonState,
} from '../src/ai/queue-dock.js'

let checks = 0
function ok(label, value) {
  checks += 1
  if (!value) throw new Error('FAILED: ' + label)
  console.log('  ok  ' + label)
}
function eq(label, actual, expected) {
  checks += 1
  try {
    assert.deepEqual(actual, expected)
  } catch (error) {
    throw new Error(
      'FAILED: ' + label + '\n  actual:   ' + JSON.stringify(actual) + '\n  expected: ' + JSON.stringify(expected),
    )
  }
  console.log('  ok  ' + label)
}

const h = (type, props, ...children) => ({
  type,
  props: props || {},
  children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false),
})

function createStubReact() {
  const slots = []
  let cursor = 0
  return {
    Fragment: 'fragment',
    reset() {
      cursor = 0
    },
    useState(initial) {
      const idx = cursor++
      if (!(idx in slots)) slots[idx] = typeof initial === 'function' ? initial() : initial
      return [
        slots[idx],
        (next) => {
          slots[idx] = typeof next === 'function' ? next(slots[idx]) : next
        },
      ]
    },
    useRef(initial) {
      const idx = cursor++
      if (!(idx in slots)) slots[idx] = { current: initial === undefined ? null : initial }
      return slots[idx]
    },
    useEffect() {},
    useLayoutEffect() {},
    useMemo(fn) {
      return fn()
    },
    useCallback(fn) {
      return fn
    },
  }
}

function findNode(tree, predicate) {
  if (!tree || typeof tree !== 'object') return null
  if (predicate(tree)) return tree
  const children = Array.isArray(tree.children) ? tree.children : []
  for (const child of children) {
    const found = findNode(child, predicate)
    if (found) return found
  }
  return null
}

function renderTree(el, react) {
  let node = el
  for (let i = 0; i < 8 && node && typeof node.type === 'function'; i += 1) {
    const props = Object.assign({}, node.props)
    if (node.children && node.children.length === 1) props.children = node.children[0]
    else if (node.children && node.children.length > 1) props.children = node.children
    react.reset()
    node = node.type(props)
  }
  return node
}

console.log('\n[1. DSH runtime primitives reuse & sprite fallback]')
eq('activityGlyph maps thinking -> think-outline', activityGlyph('thinking'), 'think-outline')
eq('activityGlyph maps commands -> api-outline', activityGlyph('commands'), 'api-outline')
eq('toolGlyph maps read_image -> browse-outline', toolGlyph('read', 'read_image'), 'browse-outline')
eq('toolGlyph maps web_search -> globe-outline', toolGlyph('search', 'web_search'), 'globe-outline')
eq('toolGlyph maps subagent -> users-outline', toolGlyph('others', 'subagent'), 'users-outline')
eq('toolGlyph maps todo_write -> plan-outline', toolGlyph('others', 'todo_write'), 'plan-outline')

const fallbackPrim = createDshPrimitives({ h, React: createStubReact(), uiPrimitives: null })
eq('fallback reports hasNativePrimitives=false', fallbackPrim.hasNativePrimitives, false)
const spriteIcon = fallbackPrim.renderIcon('think-outline', 14)
eq('sprite fallback references document symbol id', spriteIcon.props['data-icon'], 'dsw-icon-think-outline-regular')
eq(
  'sprite fallback <use> href targets live DSH sprite',
  spriteIcon.children[0].props.href,
  '#dsw-icon-think-outline-regular',
)

const FakeDisclosureRow = (props) => h('native-disclosure', props, props.children)
const FakeTextShimmer = (props) => h('native-shimmer', props, props.children)
const FakeStateDot = (props) => h('native-dot', props)
const FakeIconThink = (props) => h('native-icon-think', props)
const FakeDiffBlock = (props) => h('native-diff-block', props)
const FakeTerminalBlock = (props) => h('native-terminal-block', props)
const FakeWebBlock = (props) => h('native-web-block', props)
const FakeReadBlock = (props) => h('native-read-block', props)
const FakeSearchBlock = (props) => h('native-search-block', props)
const FakeFileTypeIcon = (props) => h('native-file-type-icon', props)
const FakeCodeBlock = (props) => h('native-code-block', props)
const FakeImageLightbox = (props) => h('native-image-lightbox', props)
const FakeIconFolderOpen = (props) => h('native-icon-folder-open', props)

const livePrim = createDshPrimitives({
  h,
  React: createStubReact(),
  uiPrimitives: {
    DisclosureRow: FakeDisclosureRow,
    TextShimmer: FakeTextShimmer,
    StateDot: FakeStateDot,
    IconThinkOutlineRegular: FakeIconThink,
    IconFolderOpenOutlineRegular: FakeIconFolderOpen,
    DiffBlock: FakeDiffBlock,
    TerminalBlock: FakeTerminalBlock,
    WebBlock: FakeWebBlock,
    ReadBlock: FakeReadBlock,
    SearchBlock: FakeSearchBlock,
    FileTypeIcon: FakeFileTypeIcon,
    CodeBlock: FakeCodeBlock,
    ImageLightbox: FakeImageLightbox,
  },
})
eq('live adapter reports hasNativePrimitives=true', livePrim.hasNativePrimitives, true)
eq(
  'live adapter uses host IconThinkOutlineRegular directly',
  livePrim.renderIcon('think-outline', 14).type,
  FakeIconThink,
)
eq('live adapter exposes host DisclosureRow', livePrim.DisclosureRow, FakeDisclosureRow)
eq(
  'live adapter exposes host DiffBlock & TerminalBlock',
  [livePrim.DiffBlock, livePrim.TerminalBlock],
  [FakeDiffBlock, FakeTerminalBlock],
)

console.log('\n[2. Process / Thinking scroll auto-follow state machine]')
const liveFollow = createProcessFollowState({ live: true })
const openLive = stepProcessScroll(liveFollow, { scrollTop: 0, clientHeight: 400, scrollHeight: 900 }, 'open')
eq('opening while live jumps straight to floor (500)', openLive.scrollTo, 500)
eq('opening while live activates auto-follow', openLive.following, true)
const grew = stepProcessScroll(liveFollow, { scrollTop: 500, clientHeight: 400, scrollHeight: 1100 }, 'resize')
eq(
  'content growth while following scrolls smoothly to new floor (700)',
  [grew.scrollTo, grew.behavior],
  [700, 'smooth'],
)
const userScrolledUp = stepProcessScroll(
  liveFollow,
  { scrollTop: 300, clientHeight: 400, scrollHeight: 1100 },
  'scroll',
)
eq('scrolling up pauses auto-follow', userScrolledUp.following, false)
const grewWhilePaused = stepProcessScroll(
  liveFollow,
  { scrollTop: 300, clientHeight: 400, scrollHeight: 1300 },
  'resize',
)
eq('content growth while paused does not hijack scroll', grewWhilePaused.scrollTo, null)
const userReturned = stepProcessScroll(liveFollow, { scrollTop: 900, clientHeight: 400, scrollHeight: 1300 }, 'scroll')
eq('scrolling back to bottom resumes auto-follow', userReturned.following, true)

const settledFollow = createProcessFollowState({ live: false })
const openSettled = stepProcessScroll(settledFollow, { scrollTop: 400, clientHeight: 400, scrollHeight: 900 }, 'open')
eq(
  'opening while settled jumps to top (0) without following',
  [openSettled.scrollTo, openSettled.following],
  [0, false],
)

console.log('\n[3. Live process grouping, ReasoningBlock & ToolRow native alignment]')
const liveGrouped = deriveRows(
  [
    { kind: 'user', key: 'seq:1', seq: 1, text: 'hi' },
    { kind: 'assistant', key: 'seq:2', seq: 2, turn: 1, blocks: [{ type: 'reasoning', text: 'thinking' }] },
    {
      kind: 'tool',
      key: 'call:1',
      callId: '1',
      turn: 1,
      name: 'read',
      arguments: '{"path":"a.js"}',
      status: 'running',
    },
  ],
  { busy: true, activeTurn: 1, foldLiveProcess: true, toolGroupThreshold: 0 },
)
eq(
  'foldLiveProcess groups live steps into a live ProcessRow',
  [liveGrouped[1].kind, liveGrouped[1].live],
  ['process', true],
)

const stubReact = createStubReact()
const fallbackView = createRowsView({
  h,
  React: stubReact,
  rpc: () => Promise.resolve(null),
  markdownProvider: { renderMarkdown: (text) => [h('p', null, text)] },
  copyText: () => {},
})

stubReact.reset()
const liveReasoningEl = fallbackView.ReasoningBlock({
  block: { type: 'reasoning', text: '第一段\n\n正在输出' },
  running: true,
})
eq('streaming ReasoningBlock defaults collapsed (open=false)', liveReasoningEl.props.open, false)
eq(
  'ReasoningBlock hides preview when open (keepContentWhenOpen=false)',
  liveReasoningEl.props.keepContentWhenOpen,
  false,
)
eq(
  'ReasoningBlock wraps expanded body in GroupBody(live=true)',
  [liveReasoningEl.children[0].type, liveReasoningEl.children[0].props.live],
  [fallbackView.GroupBody, true],
)

stubReact.reset()
const procEl = fallbackView.ProcessRow({
  row: liveGrouped[1],
  sessionId: 's1',
})
ok(
  'ProcessRow title uses native activity text without non-native step suffix',
  procEl.props.title.includes('正在读取文件') && !procEl.props.title.includes('处理过程'),
)

const editRow = {
  kind: 'tool',
  key: 'call:e1',
  name: 'edit',
  arguments: JSON.stringify({ path: 'src/a.js', old_string: 'a', new_string: 'b\nc' }),
  result: 'ok',
  status: 'ok',
}
const editModel = toolRowModel(editRow)
eq('toolRowModel exposes native iconGlyph', editModel.iconGlyph, 'edit-outline')

stubReact.reset()
const fallbackToolEl = fallbackView.ToolRow({ row: editRow })
const ioCard = findNode(fallbackToolEl, (n) => n.props && n.props.className === 'fm-ai-io-card')
ok('fallback ToolRow renders native IN/OUT ioCard', Boolean(ioCard))

const nativeReact = createStubReact()
const nativeView = createRowsView({
  h,
  React: nativeReact,
  uiPrimitives: livePrim.native,
  rpc: () => Promise.resolve(null),
  markdownProvider: { renderMarkdown: (text) => [h('p', null, text)] },
  copyText: () => {},
})
nativeReact.reset()
const nativeToolEl = nativeView.ToolRow({ row: editRow })
ok(
  'native ToolRow reuses host DiffBlock for edit calls',
  Boolean(findNode(nativeToolEl, (n) => n.type === FakeDiffBlock)),
)
nativeReact.reset()
const nativeBashEl = nativeView.ToolRow({
  row: {
    kind: 'tool',
    key: 'call:b1',
    name: 'pwsh',
    arguments: '{"command":"npm test"}',
    result: 'pass',
    status: 'ok',
    exitCode: 0,
  },
})
ok(
  'native ToolRow reuses host TerminalBlock for shell calls',
  Boolean(findNode(nativeBashEl, (n) => n.type === FakeTerminalBlock)),
)

console.log('\n[4. RunningTail, TurnTailRow usage breakdown & NoticeRow]')
stubReact.reset()
const runningEl = fallbackView.RunningTail({ startTime: Date.now() - 3000, showDivider: true })
ok(
  'RunningTail renders divider when preceded by output',
  Boolean(findNode(runningEl, (n) => n.props && n.props.className === 'fm-ai-running-divider')),
)
ok(
  'RunningTail renders RunningWhaleTail component',
  Boolean(findNode(runningEl, (n) => n.type === fallbackView.primitives.RunningWhaleTail)),
)

const tailed = applyTurnTails([
  {
    kind: 'assistant',
    key: 'seq:2',
    seq: 2,
    turn: 1,
    time: 1000,
    blocks: [{ type: 'text', text: 'done' }],
    route: { provider: 'deepseek', model: 'deepseek-reasoner' },
    usage: {
      inputTokens: 1000,
      cacheReadTokens: 800,
      cacheWriteTokens: 50,
      outputTokens: 200,
      reasoningTokens: 120,
      totalTokens: 1200,
    },
  },
])
eq('TurnTail aggregates exact tokenUsage breakdown', tailed.tails[0].tokenUsage, {
  totalTokens: 1200,
  uncachedInputTokens: 150,
  outputTokens: 200,
  cacheReadTokens: 800,
  cacheWriteTokens: 50,
  reasoningTokens: 120,
  routes: [{ provider: 'deepseek', model: 'deepseek-reasoner' }],
})
eq('formatExactTokens inserts thousands commas', formatExactTokens(1234567), '1,234,567')
eq('formatCacheHitPercent avoids rounding partial hits to 100%', formatCacheHitPercent(9999, 10000, 1), '99.9')

stubReact.reset()
const alwaysTailEl = fallbackView.TurnTailRow({ row: tailed.tails[0], alwaysReveal: true, onFork: () => {} })
eq('latest completed turn tail sets data-actions-reveal="always"', alwaysTailEl.props['data-actions-reveal'], 'always')

stubReact.reset()
const errorNoticeEl = fallbackView.NoticeRow({
  row: { kind: 'notice', tone: 'error', reasonKind: 'error', text: 'API failed', code: 'RATE_LIMIT' },
})
ok(
  'NoticeRow renders StateDot + error code badge',
  Boolean(findNode(errorNoticeEl, (n) => n.type === 'code' && n.children[0] === 'RATE_LIMIT')),
)

console.log('\n[5. Composer auto-resize, dynamic button state machine & QueueDock]')
eq('empty scrollHeight clamps to 36px hidden', computeComposerHeight(0), {
  height: COMPOSER_MIN_HEIGHT,
  overflowY: 'hidden',
})
eq('mid scrollHeight grows linearly without scrollbar', computeComposerHeight(120), {
  height: 120,
  overflowY: 'hidden',
})
eq('tall scrollHeight caps at 336px (14 lines) with auto scroll', computeComposerHeight(500), {
  height: COMPOSER_MAX_HEIGHT,
  overflowY: 'auto',
})

eq(
  'busy + empty -> primary is Stop',
  resolveComposerButtonState({ running: true, sending: false, empty: true, canStop: true }).primaryKind,
  'stop',
)
eq(
  'busy + text -> primary is Send (queue/steer)',
  resolveComposerButtonState({ running: true, sending: false, empty: false, canStop: true }).primaryKind,
  'send',
)
const sendingBusy = resolveComposerButtonState({ running: true, sending: true, empty: true, canStop: true })
eq(
  'busy + sending -> spinner + separate Stop button',
  [sendingBusy.primaryKind, sendingBusy.showSeparateStop],
  ['sending', true],
)
const idleEmpty = resolveComposerButtonState({ running: false, sending: false, empty: true })
eq('idle + empty -> Send disabled', [idleEmpty.primaryKind, idleEmpty.primaryDisabled], ['send', true])
const idleText = resolveComposerButtonState({ running: false, sending: false, empty: false })
eq('idle + text -> Send enabled', [idleText.primaryKind, idleText.primaryDisabled], ['send', false])

const dockReact = createStubReact()
const { QueueDock } = createQueueDock({ h, React: dockReact })
dockReact.reset()
eq('empty QueueDock renders null', QueueDock({ queue: [], pendingQueue: [], running: true }), null)

dockReact.reset()
const singleDock = QueueDock({
  queue: [{ id: 'q1', content: [{ type: 'text', text: 'follow up' }] }],
  running: true,
  onEdit: async () => ({ ok: true }),
  onRemove: async () => ({ ok: true }),
  onSteer: async () => ({ ok: true }),
})
ok(
  '1-item QueueDock renders row directly without count header',
  !findNode(singleDock, (n) => n.props && n.props.className === 'fm-queue-header') &&
    Boolean(findNode(singleDock, (n) => n.props && n.props['data-queue-item-id'] === 'q1')),
)
ok(
  '1-item QueueDock exposes edit, remove, and steer actions',
  Boolean(findNode(singleDock, (n) => n.props && n.props['data-queue-action'] === 'edit')) &&
    Boolean(findNode(singleDock, (n) => n.props && n.props['data-queue-action'] === 'remove')) &&
    Boolean(findNode(singleDock, (n) => n.props && n.props['data-queue-action'] === 'steer')),
)

const multiReact = createStubReact()
const { QueueDock: MultiQueueDock } = createQueueDock({ h, React: multiReact })
multiReact.reset()
const multiDock = MultiQueueDock({
  queue: [
    { id: 'q1', content: [{ type: 'text', text: 'first' }] },
    { id: 'q2', content: [{ type: 'text', text: 'second' }] },
  ],
  running: true,
})
const countHeader = findNode(multiDock, (n) => n.props && n.props.className === 'fm-queue-header')
ok(
  '2+-item QueueDock collapses by default with count header',
  Boolean(countHeader) && countHeader.props['aria-expanded'] === 'false',
)
ok(
  'collapsed multi-item QueueDock hides list',
  !findNode(multiDock, (n) => n.props && n.props.className === 'fm-queue-list'),
)

dockReact.reset()
const stoppedDock = QueueDock({
  queue: [{ id: 'q1', content: [{ type: 'text', text: 'retained after stop' }] }],
  running: false,
  onEdit: async () => ({ ok: true }),
  onRemove: async () => ({ ok: true }),
  onSteer: async () => ({ ok: true }),
})
const stoppedEditBtn = findNode(stoppedDock, (n) => n.props && n.props['data-queue-action'] === 'edit')
const stoppedRemoveBtn = findNode(stoppedDock, (n) => n.props && n.props['data-queue-action'] === 'remove')
const stoppedSteerBtn = findNode(stoppedDock, (n) => n.props && n.props['data-queue-action'] === 'steer')
ok(
  'stopped QueueDock keeps edit & remove enabled while disabling steer',
  Boolean(stoppedEditBtn && !stoppedEditBtn.props.disabled) &&
    Boolean(stoppedRemoveBtn && !stoppedRemoveBtn.props.disabled) &&
    Boolean(stoppedSteerBtn && stoppedSteerBtn.props.disabled),
)

stubReact.reset()
const reasoningOnlyRow = fallbackView.ConversationRow({
  row: {
    kind: 'assistant',
    key: 'seq:99',
    seq: 99,
    time: 1000,
    usage: { totalTokens: 500 },
    blocks: [{ type: 'reasoning', text: 'thinking quietly' }],
  },
  sessionId: 's1',
  turnTokens: 500,
})
ok(
  'reasoning-only assistant row renders no hover token/time meta bar',
  !findNode(reasoningOnlyRow, (n) => n.props && String(n.props.className || '').includes('fm-ai-meta')),
)

console.log('\n[6. Phase 3: TerminalBlock no-exitCode, present/web/read/search, links, empty rows & deliverables]')
eq('parseTerminalExitStatus defaults unmarked output to exitCode=0', parseTerminalExitStatus('warmup\n15:55:22'), {
  output: 'warmup\n15:55:22',
  exitCode: 0,
})
eq('parseTerminalExitStatus extracts explicit numeric exit code', parseTerminalExitStatus('err\n[exit code: 2]'), {
  output: 'err',
  exitCode: 2,
})
eq('parseTerminalExitStatus extracts explicit null exit code', parseTerminalExitStatus('cut\n[exit code: null]'), {
  output: 'cut',
  exitCode: null,
})
eq('parseTerminalExitStatus extracts signal', parseTerminalExitStatus('bye\n[killed by signal: SIGTERM]'), {
  output: 'bye',
  signal: 'SIGTERM',
})

nativeReact.reset()
const noMarkerBashEl = nativeView.ToolRow({
  row: {
    kind: 'tool',
    key: 'call:b2',
    name: 'pwsh',
    arguments: '{"command":"\\"warmup\\"; Get-Date"}',
    result: 'warmup\n15:55:22',
    status: 'ok',
  },
  cwd: 'D:\\work\\3d-print-main',
})
const termNode = findNode(noMarkerBashEl, (n) => n.type === FakeTerminalBlock)
ok(
  'unmarked shell result passes exitCode=0, cwd, and native runStateDot (not false)',
  Boolean(termNode) &&
    termNode.props.exitCode === 0 &&
    termNode.props.cwd === 'D:\\work\\3d-print-main' &&
    termNode.props.runStateDot === undefined,
)

nativeReact.reset()
const errorBashEl = nativeView.ToolRow({
  row: {
    kind: 'tool',
    key: 'call:b3',
    name: 'pwsh',
    arguments: '{"command":"fail"}',
    result: 'Error: tool call aborted',
    status: 'error',
  },
})
ok(
  'errored shell call falls back to error card instead of exitCode=0 TerminalBlock',
  !findNode(errorBashEl, (n) => n.type === FakeTerminalBlock),
)

const presentRow = {
  kind: 'tool',
  key: 'call:p1',
  turn: 1,
  name: 'present',
  arguments: JSON.stringify({ files: [{ path: 'self-introduction.md', description: '约 500 字的自我介绍' }] }),
  result: 'Presented 1 file.',
  status: 'ok',
}
const presentModel = toolRowModel(presentRow)
eq(
  'present toolRowModel uses native title 交付文件 & deliver-doc-outline glyph',
  [presentModel.action, presentModel.iconGlyph, presentModel.presentStatus],
  ['交付文件', 'deliver-doc-outline', '已交付'],
)
nativeReact.reset()
const presentEl = nativeView.ToolRow({ row: presentRow })
ok(
  'present ToolRow expands to <pre class="fm-ai-present-output"> (not IN/OUT)',
  Boolean(findNode(presentEl, (n) => n.props && n.props.className === 'fm-ai-present-output')) &&
    !findNode(presentEl, (n) => n.props && n.props.className === 'fm-ai-io-card'),
)

nativeReact.reset()
const webFetchEl = nativeView.ToolRow({
  row: {
    kind: 'tool',
    key: 'call:w1',
    name: 'web_fetch',
    arguments: '{"url":"https://example.com"}',
    result: 'ok',
    status: 'ok',
    meta: { url: 'https://example.com', statusCode: 200, truncated: false },
  },
})
ok(
  'web_fetch ToolRow reuses native WebBlock (not IN/OUT)',
  Boolean(findNode(webFetchEl, (n) => n.type === FakeWebBlock)) &&
    !findNode(webFetchEl, (n) => n.props && n.props.className === 'fm-ai-io-card'),
)

nativeReact.reset()
const readEl = nativeView.ToolRow({
  row: {
    kind: 'tool',
    key: 'call:r1',
    name: 'read',
    arguments: '{"file_path":"a.js"}',
    result: '<path>a.js</path>\n<type>file</type>\n<content>\n1| const x = 1\n</content>',
    status: 'ok',
  },
})
ok(
  'read ToolRow reuses native ReadBlock (not IN/OUT)',
  Boolean(findNode(readEl, (n) => n.type === FakeReadBlock)) &&
    !findNode(readEl, (n) => n.props && n.props.className === 'fm-ai-io-card'),
)

nativeReact.reset()
const grepEl = nativeView.ToolRow({
  row: {
    kind: 'tool',
    key: 'call:g1',
    name: 'grep',
    arguments: '{"pattern":"foo"}',
    result: 'src/a.js:12:const foo = 1',
    status: 'ok',
  },
})
ok(
  'grep ToolRow reuses native SearchBlock (not IN/OUT)',
  Boolean(findNode(grepEl, (n) => n.type === FakeSearchBlock)) &&
    !findNode(grepEl, (n) => n.props && n.props.className === 'fm-ai-io-card'),
)

stubReact.reset()
const toolCallOnlyAssistant = fallbackView.ConversationRow({
  row: {
    kind: 'assistant',
    key: 'seq:101',
    seq: 101,
    turn: 1,
    blocks: [{ type: 'tool-call', callId: 'c1', name: 'pwsh', arguments: '{}' }],
  },
  sessionId: 's1',
  showMeta: false,
})
eq('tool-call-only assistant row renders null (no phantom spacing div)', toolCallOnlyAssistant, null)

eq('parseFileLink extracts local path and line', parseFileLink('src/app.js#L42'), { path: 'src/app.js', line: 42 })
eq('parseFileLink extracts file:// URL path', parseFileLink('file:///D:/work/notes.md#L5'), {
  path: 'D:/work/notes.md',
  line: 5,
})
eq('parseFileLink ignores https URL', parseFileLink('https://example.com'), undefined)
eq(
  'classifyLinkPath maps code/image/doc/other',
  [classifyLinkPath('a.ts'), classifyLinkPath('b.png'), classifyLinkPath('c.pdf'), classifyLinkPath('d.md')],
  ['code', 'image', 'document', 'other'],
)

let openedFile = null
const mdNodes = renderMdTree(
  parseMarkdown('查看 [self-introduction.md](self-introduction.md) 和 [官网](https://example.com)'),
  h,
  {
    onOpenFile: (p) => {
      openedFile = p
    },
  },
)
const fileAnchor = findNode(
  { children: mdNodes },
  (n) => n.type === 'a' && String(n.props.className || '').includes('fm-ai-file-link'),
)
ok(
  'markdown file link prepends leading SVG icon (.fm-ai-link-icon)',
  Boolean(fileAnchor) && Boolean(findNode(fileAnchor, (n) => n.props && n.props.className === 'fm-ai-link-icon')),
)
fileAnchor.props.onClick({ preventDefault() {} })
eq('clicking markdown file link invokes onOpenFile', openedFile, 'self-introduction.md')

const reducer = createConversationReducer({ trace: () => {}, build: 'test' })
const conv = reducer.buildConversation('s-deliv', [
  { type: 'event', event: { seq: 1, type: 'turn/start', time: 1000, data: { turn: 1 } } },
  {
    type: 'event',
    event: {
      seq: 2,
      type: 'assistant/message',
      time: 1100,
      data: { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text: '已生成自我介绍。' }] } },
    },
  },
  {
    type: 'event',
    event: {
      seq: 3,
      type: 'deliverables/presented',
      time: 1200,
      data: { turn: 1, callId: 'c-p', files: [{ path: 'self-introduction.md', description: '约 500 字的自我介绍' }] },
    },
  },
  { type: 'event', event: { seq: 4, type: 'turn/end', time: 1300, data: { turn: 1, reason: { kind: 'completed' } } } },
])
const delivTailed = applyTurnTails(conv.rows, { source: conv.rows, presented: conv.presented })
eq('deliverables/presented attaches presented files onto turn-tail', delivTailed.tails[0].presented.length, 1)
nativeReact.reset()
const delivTailEl = nativeView.TurnTailRow({
  row: delivTailed.tails[0],
  cwd: 'D:\\work',
  onOpenFile: () => {},
  onRevealFile: () => {},
})
ok(
  'TurnTailRow renders PresentedFilesSection when turn has presented files',
  Boolean(findNode(delivTailEl, (n) => n.type === nativeView.PresentedFilesSection)),
)

console.log('\n[7. Phase 4: CodeBlock, multi-file deliverables, preview/reveal actions & AI images]')
eq(
  'folder-open-outline maps to IconFolderOpenOutline',
  GLYPH_EXPORT_BASES['folder-open-outline'],
  'IconFolderOpenOutline',
)
eq('CODE_TOOLBAR_LABELS.codeLabel is 代码块', CODE_TOOLBAR_LABELS.codeLabel, '代码块')
eq(
  'live adapter uses host IconFolderOpenOutlineRegular',
  livePrim.renderIcon('folder-open-outline', 14).type,
  FakeIconFolderOpen,
)

const mdNativeReact = createStubReact()
const mdNativeView = createMarkdownView({
  h,
  React: mdNativeReact,
  uiPrimitives: livePrim.native,
  highlighter: { highlightCode: () => Promise.resolve(null), lastHighlightError: () => '' },
})
mdNativeReact.reset()
const nativeCodeEl = mdNativeView.CodeBlock({
  code: '5e1fd07 fix(file-manager): preserve long marquee selection',
  lang: '',
})
eq('CodeBlock reuses host uiPrimitives.CodeBlock', nativeCodeEl.type, FakeCodeBlock)
eq(
  'CodeBlock passes 代码块 toolbarLabels and trailing newline',
  [nativeCodeEl.props.toolbarLabels.codeLabel, nativeCodeEl.props.code.endsWith('\n')],
  ['代码块', true],
)
ok(
  'CodeBlock attaches fm-ai-native-code-block class for glass theme styling',
  String(nativeCodeEl.props.className || '').includes('fm-ai-native-code-block'),
)

const mdFallbackReact = createStubReact()
const mdFallbackView = createMarkdownView({
  h,
  React: mdFallbackReact,
  uiPrimitives: null,
  highlighter: { highlightCode: () => Promise.resolve(null), lastHighlightError: () => '' },
})
mdFallbackReact.reset()
const fallbackCodeEl = mdFallbackView.CodeBlock({ code: 'const a = 1', lang: '' })
const langLabelNode = findNode(fallbackCodeEl, (n) => n.props && n.props.className === 'fm-ai-code-lang')
eq('fallback CodeBlock defaults untyped label to 代码块', langLabelNode && langLabelNode.children[0], '代码块')
ok(
  'fallback CodeBlock renders wrap & copy SVG icon buttons',
  Boolean(findNode(fallbackCodeEl, (n) => n.props && n.props['data-icon'] === 'dsw-icon-nowrap-fill-regular')) &&
    Boolean(findNode(fallbackCodeEl, (n) => n.props && n.props['data-icon'] === 'dsw-icon-copy-outline-regular')),
)

eq(
  'resolveMarkdownImageUrl passes through https URL',
  resolveMarkdownImageUrl('https://example.com/a.png', 'D:\\work'),
  'https://example.com/a.png',
)
eq(
  'resolveMarkdownImageUrl maps local relative path to Host api/file endpoint',
  resolveMarkdownImageUrl('charts/plot.png', 'D:\\work', 'dsh-app://app/'),
  'dsh-app://app/api/file?path=' + encodeURIComponent('D:\\work\\charts\\plot.png'),
)

const mdImgNodes = renderMdTree(parseMarkdown('![架构图](https://example.com/arch.png)'), h, {})
const mdImgEl = findNode({ children: mdImgNodes }, (n) => n.type === 'img')
ok(
  'markdown image renders real <img> instead of placeholder span',
  Boolean(mdImgEl) && mdImgEl.props.src === 'https://example.com/arch.png' && mdImgEl.props.alt === '架构图',
)

const mdImgReact = createStubReact()
const mdImgView = createMarkdownView({
  h,
  React: mdImgReact,
  uiPrimitives: livePrim.native,
  highlighter: { highlightCode: () => Promise.resolve(null), lastHighlightError: () => '' },
})
const mdNativeImgRendered = mdImgView.renderMarkdown('![示例](https://example.com/demo.png)')
const mdImgComponentNode = findNode(
  { children: mdNativeImgRendered },
  (n) => typeof n.type === 'function' && n.type.name === 'MarkdownImage',
)
ok('createMarkdownView renders MarkdownImage component for markdown images', Boolean(mdImgComponentNode))
const mdImgInner = renderTree(mdImgComponentNode, mdImgReact)
const mdImgBtn = findNode(mdImgInner, (n) => n.props && n.props.className === 'fm-ai-md-img-btn')
ok(
  'MarkdownImage wraps <img> inside clickable lightbox trigger button',
  Boolean(mdImgBtn) && Boolean(findNode(mdImgBtn, (n) => n.type === 'img')),
)
mdImgBtn.props.onClick()
const mdImgAfterClick = renderTree(mdImgComponentNode, mdImgReact)
ok(
  'clicking MarkdownImage opens native uiPrimitives.ImageLightbox',
  Boolean(findNode(mdImgAfterClick, (n) => n.type === FakeImageLightbox)),
)

// Multi-file deliverables across multiple deliverables/presented events in one turn
let multiConv = reducer.createConversation('s-multi')
const prevPresentedRef = multiConv.presented
const prevVersion = multiConv.presentedVersion
reducer.applyEvent(multiConv, { seq: 1, type: 'turn/start', time: 1000, data: { turn: 1 } })
reducer.applyEvent(multiConv, {
  seq: 2,
  type: 'deliverables/presented',
  time: 1100,
  data: {
    turn: 1,
    callId: 'c1',
    files: [
      { path: 'report.md', description: '分析报告' },
      { path: 'summary.pdf', description: '摘要文档' },
    ],
  },
})
const midPresentedRef = multiConv.presented
const midVersion = multiConv.presentedVersion
reducer.applyEvent(multiConv, {
  seq: 3,
  type: 'deliverables/presented',
  time: 1200,
  data: {
    turn: 1,
    callId: 'c2',
    files: [{ path: 'chart.png', description: '趋势图' }],
  },
})
reducer.applyEvent(multiConv, {
  seq: 4,
  type: 'assistant/message',
  time: 1300,
  data: { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text: '已交付三个文件。' }] } },
})
reducer.applyEvent(multiConv, {
  seq: 5,
  type: 'turn/end',
  time: 1400,
  data: { turn: 1, reason: { kind: 'completed' } },
})
ok(
  'deliverables/presented replaces conv.presented immutably & increments presentedVersion',
  multiConv.presented !== prevPresentedRef &&
    multiConv.presented !== midPresentedRef &&
    midVersion > prevVersion &&
    multiConv.presentedVersion > midVersion,
)
eq(
  'multiple deliverables/presented events accumulate all 3 files',
  multiConv.presented[1].map((f) => f.path),
  ['report.md', 'summary.pdf', 'chart.png'],
)

const multiTailed = applyTurnTails(multiConv.rows, { source: multiConv.rows, presented: multiConv.presented })
eq(
  'turn-tail exposes all 3 presented files',
  multiTailed.tails[0].presented.map((f) => f.path),
  ['report.md', 'summary.pdf', 'chart.png'],
)

nativeReact.reset()
const multiSectionEl = nativeView.PresentedFilesSection({
  files: multiTailed.tails[0].presented,
  cwd: 'D:\\work',
  onPreviewFile: () => {},
  onRevealFile: () => {},
})
const multiGridEl = findNode(multiSectionEl, (n) => n.props && n.props.className === 'fm-delivered-grid')
eq(
  'PresentedFilesSection does not set data-single for 3 files',
  multiGridEl && multiGridEl.props['data-single'],
  undefined,
)
const cardNodes = []
;(function collectCards(node) {
  if (!node || typeof node !== 'object') return
  if (node.type === nativeView.PresentedFileCard) cardNodes.push(node)
  for (const ch of node.children || []) collectCards(ch)
})(multiSectionEl)
eq('PresentedFilesSection renders all 3 deliverable cards', cardNodes.length, 3)

nativeReact.reset()
const sixFilesSection = nativeView.PresentedFilesSection({
  files: [1, 2, 3, 4, 5, 6].map((n) => ({ path: 'file-' + n + '.md', description: 'd' + n })),
  cwd: 'D:\\work',
})
const foldToggle = findNode(sixFilesSection, (n) => n.props && n.props.className === 'fm-delivered-toggle')
const foldLabel = findNode(foldToggle, (n) => n.type === 'span')
ok(
  'PresentedFilesSection folds 6 files after 4 with expand toggle',
  Boolean(foldToggle) && Boolean(foldLabel) && String(foldLabel.children[0]).includes('6'),
)

let previewedItem = null
let revealedItem = null
let openedItem = null
const cardReact = createStubReact()
const cardView = createRowsView({
  h,
  React: cardReact,
  uiPrimitives: livePrim.native,
  rpc: () => Promise.resolve(null),
  markdownProvider: { renderMarkdown: (text) => [h('p', null, text)] },
  copyText: () => {},
})
const cardProps = {
  file: { path: 'report.md', description: '分析报告', seq: 2, index: 0 },
  cwd: 'D:\\work',
  onPreviewFile: (f) => {
    previewedItem = f
  },
  onRevealFile: (f) => {
    revealedItem = f
  },
  onOpenFile: (f) => {
    openedItem = f
  },
}
cardReact.reset()
const cardEl = cardView.PresentedFileCard(cardProps)
ok(
  'PresentedFileCard uses native IconFolderOpenOutlineRegular on folder reveal button',
  Boolean(findNode(cardEl, (n) => n.type === FakeIconFolderOpen)),
)
const cardMainBtn = findNode(cardEl, (n) => n.props && n.props.className === 'fm-delivered-card-hit')
cardMainBtn.props.onClick()
eq(
  'clicking PresentedFileCard triggers onPreviewFile (not onOpenFile)',
  [previewedItem && previewedItem.path, openedItem],
  ['report.md', null],
)
const revealBtn = findNode(cardEl, (n) => n.props && n.props.className === 'fm-delivered-split-main')
revealBtn.props.onClick({ stopPropagation() {} })
eq('clicking folder button triggers onRevealFile', revealedItem && revealedItem.path, 'report.md')
cardEl.props.onContextMenu({ preventDefault() {}, stopPropagation() {} })
cardReact.reset()
const cardAfterContextMenu = cardView.PresentedFileCard(cardProps)
ok(
  'right-clicking PresentedFileCard opens context menu',
  Boolean(findNode(cardAfterContextMenu, (n) => n.props && n.props.role === 'menu')),
)

// User attachments + assistant consecutive images + tool/result images (real Host wire shapes)
const imgConv = reducer.buildConversation('s-img', [
  {
    type: 'event',
    event: {
      seq: 1,
      type: 'user/message',
      time: 1000,
      data: {
        source: { kind: 'user' },
        content: [
          { type: 'image', attachment: { attachmentId: 'att-u1', mimeType: 'image/png', filename: 'shot.png' } },
          {
            type: 'file',
            attachment: { attachmentId: 'att-f1', mimeType: 'application/pdf', filename: 'spec.pdf', size: 2048 },
          },
          { type: 'text', text: '帮我看一下这张截图' },
        ],
      },
    },
  },
  {
    type: 'event',
    event: {
      seq: 2,
      type: 'tool/call',
      time: 1100,
      data: { turn: 1, callId: 'img-read', name: 'read_image', arguments: '{"path":"shot.png"}' },
    },
  },
  {
    type: 'event',
    event: {
      seq: 3,
      type: 'tool/result',
      time: 1200,
      data: {
        turn: 1,
        message: {
          role: 'tool',
          toolCallId: 'img-read',
          content: [
            { type: 'text', text: 'Read image shot.png' },
            { type: 'image', attachment: { attachmentId: 'att-t1', mimeType: 'image/png', filename: 'shot.png' } },
          ],
        },
      },
    },
  },
  {
    type: 'event',
    event: {
      seq: 4,
      type: 'assistant/message',
      time: 1300,
      data: {
        turn: 1,
        message: {
          role: 'assistant',
          content: [
            { type: 'text', text: '对比结果如下：' },
            { type: 'image', attachment: { attachmentId: 'att-a1', mimeType: 'image/png', filename: 'before.png' } },
            { type: 'image', attachment: { attachmentId: 'att-a2', mimeType: 'image/png', filename: 'after.png' } },
          ],
        },
      },
    },
  },
])
const userImgRow = imgConv.rows.find((r) => r.kind === 'user')
const toolImgRow = imgConv.rows.find((r) => r.kind === 'tool')
const asstImgRow = imgConv.rows.find((r) => r.kind === 'assistant')
eq(
  'user/message preserves image and file attachments',
  userImgRow.attachments.map((a) => a.type),
  ['image', 'file'],
)
eq('tool/result preserves images array', toolImgRow.images.length, 1)

nativeReact.reset()
const userRendered = nativeView.ConversationRow({ row: userImgRow, sessionId: 's-img' })
ok(
  'user row renders MessageImageGallery and file attachment chip above bubble',
  Boolean(findNode(userRendered, (n) => n.type === nativeView.MessageImageGallery)) &&
    Boolean(findNode(userRendered, (n) => n.props && n.props.className === 'fm-ai-user-file-card')),
)

nativeReact.reset()
const asstRendered = nativeView.ConversationRow({ row: asstImgRow, sessionId: 's-img' })
const asstGallery = findNode(asstRendered, (n) => n.type === nativeView.MessageImageGallery)
eq(
  'assistant row groups consecutive image blocks into one MessageImageGallery',
  asstGallery && asstGallery.props.images.length,
  2,
)

nativeReact.reset()
const toolImgRendered = nativeView.ToolRow({ row: toolImgRow, sessionId: 's-img' })
ok(
  'ToolRow renders MessageImageGallery for tool/result images',
  Boolean(findNode(toolImgRendered, (n) => n.type === nativeView.MessageImageGallery)),
)

console.log('\n[8. Phase 5: Lightbox event barrier, subagent TurnTrigger & ToolDetails alignment]')
// Lightbox wraps native ImageLightbox inside a portal-event barrier stopping pointerdown/mousedown/click bubbles
const lbStopCheck = findNode(
  mdImgAfterClick,
  (n) => n.type === 'span' && n.props && typeof n.props.onPointerDown === 'function',
)
ok('MarkdownImage lightbox wraps portal inside pointer/mouse event barrier', Boolean(lbStopCheck))
let barrierStopped = false
lbStopCheck.props.onPointerDown({
  stopPropagation() {
    barrierStopped = true
  },
})
eq('lightbox event barrier stops pointerdown propagation before desktop marquee', barrierStopped, true)

// Subagent completion TurnTrigger message block
const triggerConv = reducer.buildConversation('s-subagent', [
  {
    type: 'event',
    event: {
      seq: 1,
      type: 'user/message',
      time: new Date(2026, 10, 21, 3, 58, 0).getTime(),
      data: {
        id: 'trig-1',
        source: { kind: 'subagent-settled', stopReason: 'completed', senderSessionId: 'child-1' },
        content: [{ type: 'text', text: 'Background subagent host-plumbing-scout finished.' }],
      },
    },
  },
  {
    type: 'event',
    event: {
      seq: 2,
      type: 'user/message',
      time: new Date(2026, 10, 21, 3, 58, 1).getTime(),
      data: {
        id: 'ctx-1',
        source: { kind: 'runtime-context' },
        content: [{ type: 'text', text: 'silent system context' }],
      },
    },
  },
  {
    type: 'event',
    event: {
      seq: 3,
      type: 'tool/call',
      time: new Date(2026, 10, 21, 3, 58, 2).getTime(),
      data: {
        turn: 1,
        callId: 'sub-call-1',
        name: 'subagent',
        arguments: JSON.stringify({
          description: 'Map card view AI cell',
          prompt: 'You are exploring a local codebase at D:\\workspace.',
        }),
      },
    },
  },
  {
    type: 'event',
    event: {
      seq: 4,
      type: 'tool/result',
      time: new Date(2026, 10, 21, 3, 58, 3).getTime(),
      data: {
        turn: 1,
        meta: { kind: 'activation', name: 'cartographer' },
        message: {
          role: 'tool',
          source: { callId: 'sub-call-1' },
          isError: false,
          content: [{ type: 'text', text: 'started subagent cartographer' }],
        },
      },
    },
  },
])

const triggerRow = triggerConv.rows.find((r) => r.kind === 'turn-trigger')
ok(
  'subagent-settled user/message produces turn-trigger row while runtime-context stays hidden',
  Boolean(triggerRow) && triggerConv.rows.filter((r) => r.kind === 'turn-trigger').length === 1,
)
eq(
  'turnTriggerDetails maps completed subagent to native Chinese title & users-outline icon',
  turnTriggerDetails(triggerRow),
  {
    title: '子智能体已完成任务',
    icon: 'users-outline',
  },
)
eq(
  'formatTriggerClock formats same-year date as M月D日 HH:mm',
  formatTriggerClock(new Date(2026, 10, 21, 3, 58, 0).getTime(), new Date(2026, 10, 25, 17, 0, 0).getTime()),
  '11月21日 03:58',
)

const trigReact = createStubReact()
const trigView = createRowsView({
  h,
  React: trigReact,
  uiPrimitives: livePrim.native,
  rpc: () => Promise.resolve(null),
  markdownProvider: { renderMarkdown: (text) => [h('p', null, text)] },
  copyText: () => {},
})
trigReact.reset()
const trigCollapsed = trigView.TurnTriggerRow({ row: triggerRow })
const trigBtn = findNode(trigCollapsed, (n) => n.props && n.props.className === 'fm-ai-trigger-header')
ok(
  'TurnTriggerRow defaults collapsed and shows 子智能体已完成任务',
  Boolean(trigBtn) &&
    trigBtn.props['aria-expanded'] === 'false' &&
    Boolean(
      findNode(
        trigBtn,
        (n) => n.props && n.props.className === 'fm-ai-trigger-title' && n.children[0] === '子智能体已完成任务',
      ),
    ),
)
trigBtn.props.onClick()
trigReact.reset()
const trigExpanded = trigView.TurnTriggerRow({ row: triggerRow })
ok(
  'expanding TurnTriggerRow reveals native explanation and notification body',
  Boolean(
    findNode(
      trigExpanded,
      (n) =>
        n.props && n.props.className === 'fm-ai-trigger-explanation' && n.children[0] === '这条通知触发了本轮回复。',
    ),
  ) &&
    Boolean(
      findNode(
        trigExpanded,
        (n) => n.props && n.props['data-context-text'] === '' && String(n.children[0]).includes('host-plumbing-scout'),
      ),
    ),
)

// Subagent tool row alignment (title 创建子智能体, ToolDetailsView with 调用结果 / 已启动 / fields / 任务内容)
const subToolRow = triggerConv.rows.find((r) => r.kind === 'tool' && r.name === 'subagent')
ok(
  'tool/result resolves callId from message.source.callId and preserves meta',
  Boolean(subToolRow) && subToolRow.status === 'ok' && subToolRow.meta && subToolRow.meta.name === 'cartographer',
)
const subToolModel = toolRowModel(subToolRow)
eq(
  'subagent toolRowModel uses native 创建子智能体 title & description summary',
  [subToolModel.action, subToolModel.summary, subToolModel.iconGlyph],
  ['创建子智能体', 'Map card view AI cell', 'users-outline'],
)
const subDetails = buildToolDetailsModel(subToolRow)
eq(
  'subagent ToolDetailsModel produces native caption, heading, fields & task group',
  {
    caption: subDetails.caption,
    title: subDetails.items[0].title,
    fields: subDetails.items[0].fields,
    groupLabel: subDetails.items[0].groups[0].label,
  },
  {
    caption: '调用结果',
    title: '已启动',
    fields: [
      { label: '智能体任务描述', value: 'Map card view AI cell' },
      { label: '智能体名称', value: 'cartographer' },
    ],
    groupLabel: '任务内容',
  },
)

const subToolReact = createStubReact()
const subToolView = createRowsView({
  h,
  React: subToolReact,
  uiPrimitives: livePrim.native,
  rpc: () => Promise.resolve(null),
  markdownProvider: { renderMarkdown: (text) => [h('p', null, text)] },
  copyText: () => {},
})
subToolReact.reset()
const subToolEl = subToolView.ToolRow({ row: subToolRow })
const detailsViewNode = findNode(subToolEl, (n) => n.type === subToolView.ToolDetailsView)
ok(
  'subagent ToolRow expands to ToolDetailsView (not IN/OUT)',
  Boolean(detailsViewNode) && !findNode(subToolEl, (n) => n.props && n.props.className === 'fm-ai-io-card'),
)
const detailsRendered = renderTree(detailsViewNode, subToolReact)
ok(
  'ToolDetailsView renders 调用结果 caption, 已启动 heading, fields & 任务内容 disclosure',
  Boolean(
    findNode(
      detailsRendered,
      (n) => n.props && n.props.className === 'fm-ai-details-caption' && n.children[0] === '调用结果',
    ),
  ) &&
    Boolean(findNode(detailsRendered, (n) => n.type === 'dd' && n.children[0] === 'cartographer')) &&
    Boolean(findNode(detailsRendered, (n) => n.type === 'details' && n.props.className === 'fm-ai-details-group')),
)

console.log('\nnative alignment smoke: ' + checks + ' checks passed')

/**
 * Wave 8 / P2 smoke test — run with `node test/native-p2.smoke.mjs`.
 *
 * Covers the three P2 groups without a browser, React renderer or Host:
 *
 * 1. Group body cap/fade: the pure edge classifier (`src/ai/group-body.js`)
 *    and the CSS contract in `SHARED_CSS` (cap is `min(400px, 50vh)`, fade is
 *    24px, only `.fm-ai-process-body` is capped, single-row disclosures are
 *    not).
 * 2. Markdown streaming details: the unclosed-fence metadata (marker, length,
 *    language, whether any code line arrived), the unchanged repair text and
 *    streaming-cache block stats, the open-fence placeholder passed to the code
 *    block only for the live tail, the 4+ column table class (and the exact
 *    unchanged props below 4 columns), and the selection-preserving CSS.
 * 3. Accessibility: the shared `<details>` wrapper keeps native `<summary>`
 *    semantics (no click/key handler interception), exposes a synchronized
 *    `aria-expanded`, and renders the hover chevron; the CSS keeps the focus
 *    ring inset and removes the UA marker.
 *
 * The components are mounted with a minimal hook runtime, the same technique
 * test/question-matrix.smoke.mjs uses for the live interactive card.
 */
import { strict as assert } from 'node:assert'
import { classifyGroupBody, groupBodyAttributes, GROUP_BODY_FADE, GROUP_BODY_MAX_HEIGHT } from '../src/ai/group-body.js'
import { createDisclosure } from '../src/ai/disclosure.js'
import { createRowsView } from '../src/ai/rows-view.js'
import { SHARED_CSS } from '../src/ui/styles.js'
import { repairStreamingMarkdown } from '../src/markdown/stream-repair.js'
import { createStreamingMarkdownParser, parseMarkdown, parseMarkdownStreaming } from '../src/markdown/pipeline.js'
import { renderTree } from '../src/markdown/render.js'
import { createMarkdownView } from '../src/markdown/view.js'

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

/* --------------------------------------------------------------------- */
/* Minimal h() + hook runtime (same shape as question-matrix.smoke.mjs).  */
/* --------------------------------------------------------------------- */

const h = (type, props, ...children) => ({
  type,
  props: props || {},
  children: children.flat(Infinity).filter((child) => child !== null && child !== undefined && child !== false),
})

function createHookRuntime() {
  const slots = []
  const effects = []
  const cleanups = []
  let cursor = 0
  let dirty = false
  return {
    React: {
      useState(initial) {
        const position = cursor
        cursor += 1
        if (!(position in slots)) {
          slots[position] = typeof initial === 'function' ? initial() : initial
        }
        return [
          slots[position],
          (next) => {
            const value = typeof next === 'function' ? next(slots[position]) : next
            if (Object.is(value, slots[position])) return
            slots[position] = value
            dirty = true
          },
        ]
      },
      useRef(initial) {
        const position = cursor
        cursor += 1
        if (!(position in slots)) slots[position] = { current: initial === undefined ? null : initial }
        return slots[position]
      },
      useEffect(fn, deps) {
        const position = cursor
        cursor += 1
        const previous = effects[position]
        const changed = !previous || !sameDeps(previous.deps, deps)
        if (changed) effects[position] = { fn, deps, pending: true }
      },
    },
    begin() {
      cursor = 0
      dirty = false
    },
    reset() {
      slots.length = 0
      effects.length = 0
      cleanups.length = 0
      cursor = 0
      dirty = false
    },
    get dirty() {
      return dirty
    },
    runEffects() {
      for (let index = 0; index < effects.length; index += 1) {
        const effect = effects[index]
        if (!effect || !effect.pending) continue
        effect.pending = false
        if (typeof cleanups[index] === 'function') cleanups[index]()
        cleanups[index] = null
        const cleanup = effect.fn()
        if (typeof cleanup === 'function') cleanups[index] = cleanup
      }
    },
    unmount() {
      for (let index = 0; index < cleanups.length; index += 1) {
        if (typeof cleanups[index] === 'function') cleanups[index]()
        cleanups[index] = null
      }
    },
  }
}

function sameDeps(previous, next) {
  if (!Array.isArray(previous) || !Array.isArray(next) || previous.length !== next.length) return false
  return previous.every((value, index) => Object.is(value, next[index]))
}

/** A fake `<details>` element: enough DOM for the toggle listener contract. */
function createDetailsNode(open) {
  const listeners = new Map()
  return {
    open: open === true,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type).add(fn)
    },
    removeEventListener(type, fn) {
      const set = listeners.get(type)
      if (set) set.delete(fn)
    },
    listenerCount(type) {
      const set = listeners.get(type)
      return set ? set.size : 0
    },
    emit(type) {
      const set = listeners.get(type)
      if (!set) return
      for (const fn of Array.from(set)) fn({ type, target: this })
    },
  }
}

function mountDisclosure(props) {
  const runtime = createHookRuntime()
  const Disclosure = createDisclosure({ h, React: runtime.React })
  const node = createDetailsNode(props.open === true)
  let tree
  const render = () => {
    runtime.begin()
    tree = Disclosure(props)
    if (tree.props.ref) tree.props.ref.current = node
    runtime.runEffects()
  }
  render()
  while (runtime.dirty) render()
  return {
    get tree() {
      return tree
    },
    node,
    toggle(open) {
      node.open = open
      node.emit('toggle')
      let guard = 0
      while (runtime.dirty && guard < 8) {
        render()
        guard += 1
      }
    },
    unmount() {
      runtime.unmount()
    },
  }
}

const summaryOf = (mount) => mount.tree.children.find((child) => child && child.type === 'summary')

/* --------------------------------------------------------------------- */
/* 1. Group body cap / fade                                              */
/* --------------------------------------------------------------------- */

console.log('\n[group body]')
eq('empty metrics never overflow', classifyGroupBody(), {
  scrollTop: 0,
  clientHeight: 0,
  scrollHeight: 0,
  overflow: false,
  atStart: true,
  atEnd: true,
  fadeTop: false,
  fadeBottom: false,
})
const fits = classifyGroupBody({ scrollTop: 0, clientHeight: 400, scrollHeight: 400 })
ok('a body that fits is not capped in effect', !fits.overflow && fits.atEnd && !fits.fadeTop && !fits.fadeBottom)
const atTop = classifyGroupBody({ scrollTop: 0, clientHeight: 400, scrollHeight: 900 })
ok(
  'overflow at the top fades only the bottom',
  atTop.overflow && atTop.atStart && !atTop.atEnd && !atTop.fadeTop && atTop.fadeBottom,
)
const middle = classifyGroupBody({ scrollTop: 250, clientHeight: 400, scrollHeight: 900 })
ok('overflow in the middle fades both edges', middle.fadeTop && middle.fadeBottom && !middle.atStart && !middle.atEnd)
const atEnd = classifyGroupBody({ scrollTop: 500, clientHeight: 400, scrollHeight: 900 })
ok('overflow at the bottom keeps the last line unfaded', atEnd.fadeTop && !atEnd.fadeBottom && atEnd.atEnd)
const subPixel = classifyGroupBody({ scrollTop: 400.5, clientHeight: 400, scrollHeight: 800.5 })
ok('sub-pixel scroll offsets count as the edge', subPixel.atEnd && !subPixel.fadeBottom)
const onePixel = classifyGroupBody({ scrollTop: 0, clientHeight: 400, scrollHeight: 401 })
ok('a one-pixel rounding gap is not an overflow', !onePixel.overflow)
const malformed = classifyGroupBody({ scrollTop: 'x', clientHeight: -5, scrollHeight: NaN })
ok('malformed metrics normalize to the closed state', !malformed.overflow && malformed.atEnd && !malformed.fadeBottom)
eq(
  'attributes are always explicit strings',
  groupBodyAttributes({ scrollTop: 0, clientHeight: 400, scrollHeight: 900 }),
  {
    'data-overflow': 'true',
    'data-fade-top': 'false',
    'data-fade-bottom': 'true',
  },
)
eq('non-overflow attributes are explicit false', groupBodyAttributes({ clientHeight: 400, scrollHeight: 400 }), {
  'data-overflow': 'false',
  'data-fade-top': 'false',
  'data-fade-bottom': 'false',
})

eq('max-height constant mirrors the native cap', GROUP_BODY_MAX_HEIGHT, 'min(400px, 50vh)')
eq('fade constant is 24px', GROUP_BODY_FADE, 24)
ok('CSS caps the group body', SHARED_CSS.includes('.fm-ai-process-body{max-height:min(400px,50vh);overflow:auto'))
ok(
  'CSS defines the 24px bottom fade',
  SHARED_CSS.includes('.fm-ai-process-body[data-fade-bottom="true"]') && SHARED_CSS.includes('calc(100% - 24px)'),
)
ok(
  'CSS defines the top and both-edge fades',
  SHARED_CSS.includes('.fm-ai-process-body[data-fade-top="true"]') &&
    SHARED_CSS.includes('.fm-ai-process-body[data-fade-top="true"][data-fade-bottom="true"]'),
)
ok('CSS only caps the group body', (SHARED_CSS.match(/min\(400px,50vh\)/g) || []).length === 1)
ok('single-row disclosures are not capped', !/\.fm-ai-(tool|reasoning)(?![\w-])[^{]*\{[^}]*max-height/.test(SHARED_CSS))

/* The component wiring: classifyGroupBody -> data attributes on the wrapper. */
function mountGroupBody(metrics) {
  const runtime = createHookRuntime()
  const view = createRowsView({
    h,
    React: runtime.React,
    rpc: () => Promise.resolve(null),
    markdownProvider: { renderMarkdown: () => [], renderCode: () => null },
    copyText: () => {},
  })
  const node = Object.assign(
    {
      scrollTop: 0,
      clientHeight: 0,
      scrollHeight: 0,
      children: [],
      addEventListener() {},
      removeEventListener() {},
    },
    metrics,
  )
  let tree
  const render = () => {
    runtime.begin()
    tree = view.GroupBody({ children: { type: 'div', props: { className: 'member' }, children: ['row'] } })
    tree.props.ref.current = node
    runtime.runEffects()
  }
  render()
  while (runtime.dirty) render()
  return {
    get tree() {
      return tree
    },
    set(next) {
      Object.assign(node, next)
      render()
      while (runtime.dirty) render()
    },
  }
}

const fittingBody = mountGroupBody({ clientHeight: 400, scrollHeight: 400 })
eq('the group body renders its cap wrapper', fittingBody.tree.props.className, 'fm-ai-process-body')
ok(
  'a fitting group body carries no fade',
  fittingBody.tree.props['data-overflow'] === 'false' &&
    fittingBody.tree.props['data-fade-top'] === 'false' &&
    fittingBody.tree.props['data-fade-bottom'] === 'false',
)
const longBody = mountGroupBody({ clientHeight: 400, scrollHeight: 1200 })
ok(
  'an overflowing group body at the top fades the bottom',
  longBody.tree.props['data-overflow'] === 'true' &&
    longBody.tree.props['data-fade-top'] === 'false' &&
    longBody.tree.props['data-fade-bottom'] === 'true',
)
longBody.set({ scrollTop: 800 })
ok(
  'scrolling to the end moves the fade to the top',
  longBody.tree.props['data-fade-top'] === 'true' && longBody.tree.props['data-fade-bottom'] === 'false',
)

/* Structural check through the real row renderers: the cap wrapper belongs to
   group bodies only, never to an expanded single-row tool disclosure. */
const structureRuntime = createHookRuntime()
const structureView = createRowsView({
  h,
  React: structureRuntime.React,
  rpc: () => Promise.resolve(null),
  markdownProvider: { renderMarkdown: () => [], renderCode: () => null },
  copyText: () => {},
})
function renderDetailsElement(row) {
  let node = structureView.ConversationRow({
    row,
    sessionId: 'p2',
    turnTokens: 0,
    onFork: null,
    onApproval: null,
    onAnswer: null,
  })
  // Resolve the wrapper components (ConversationRowView -> ProcessRow/ToolRow
  // -> Disclosure) down to the concrete <details> element. Each component is a
  // separate mount, so the hook cursor restarts per call. React passes element
  // children through props.children; this h() stub keeps them in `.children`,
  // so hand them over explicitly.
  for (let depth = 0; depth < 4 && node && typeof node.type === 'function'; depth += 1) {
    const component = node.type
    const props = Object.assign({}, node.props)
    if (node.children && node.children.length === 1) props.children = node.children[0]
    else if (node.children && node.children.length > 1) props.children = node.children
    structureRuntime.reset()
    node = component(props)
  }
  return node
}
const processDetails = renderDetailsElement({
  kind: 'process',
  key: 'process:call:a',
  count: 1,
  rows: [{ kind: 'tool', key: 'call:a', name: 'read', arguments: '{}', status: 'ok' }],
})
eq(
  'a process group still renders native details/summary',
  [processDetails.type, processDetails.children[0].type],
  ['details', 'summary'],
)
ok('a process group body uses the capped wrapper', processDetails.children[1].type === structureView.GroupBody)
const toolDetails = renderDetailsElement({ kind: 'tool', key: 'call:b', name: 'read', arguments: '{}', status: 'ok' })
eq('a single tool row still renders native details', toolDetails.type, 'details')
ok(
  'a single tool row has no capped group body',
  toolDetails.children.every((child) => !child || child.type !== structureView.GroupBody),
)

/* --------------------------------------------------------------------- */
/* 2a. Unclosed fence metadata and repair text                           */
/* --------------------------------------------------------------------- */

console.log('\n[markdown fence]')
const openerOnly = repairStreamingMarkdown('```js')
eq('an opener-only fence is closed synthetically', openerOnly.text, '```js\n```')
eq('opener-only fence metadata', openerOnly.fence, { marker: '`', length: 3, lang: 'js', hasBody: false })
ok(
  'opener-only fence still reports openFence',
  openerOnly.openFence && openerOnly.changed && openerOnly.repairs[0] === 'fence',
)

const withBody = repairStreamingMarkdown('```js\nconst a = 1')
eq('a fence with code is closed synthetically', withBody.text, '```js\nconst a = 1\n```')
eq('fence metadata carries language and body', withBody.fence, { marker: '`', length: 3, lang: 'js', hasBody: true })

const afterNewline = repairStreamingMarkdown('```js\n')
eq('an empty fence body is not mistaken for content', afterNewline.fence.hasBody, false)
ok('a fence ending in a newline gets no extra blank line', afterNewline.text === '```js\n```')

const tilde = repairStreamingMarkdown('~~~py\nx\n')
eq('tilde fence metadata keeps the marker', tilde.fence, { marker: '~', length: 3, lang: 'py', hasBody: true })

const longFence = repairStreamingMarkdown('````js\n```\nx')
eq('a longer fence keeps its marker length', longFence.fence, { marker: '`', length: 4, lang: 'js', hasBody: true })
ok('a shorter inside fence does not close the block', longFence.text === '````js\n```\nx\n````')

const crlf = repairStreamingMarkdown('```js\r\nconst a = 1')
ok('CRLF text still gets a closer', crlf.openFence && crlf.text.endsWith('\n```') && crlf.fence.hasBody)

const closed = repairStreamingMarkdown('```js\nconst a = 1\n```')
eq('a closed fence has no placeholder metadata', closed.fence, null)
ok('a closed fence is unchanged', closed.text === '```js\nconst a = 1\n```' && !closed.openFence)
const laterBlock = repairStreamingMarkdown('```js\nx\n```\n\ntail')
eq('a fence in an earlier block is not the live tail', laterBlock.fence, null)
eq('a table tail has no fence metadata', repairStreamingMarkdown('| a | b |').fence, null)
eq('a strong tail has no fence metadata', repairStreamingMarkdown('x **y').fence, null)

const idempotent = repairStreamingMarkdown(openerOnly.text)
ok('fence repair stays idempotent', idempotent.text === openerOnly.text && idempotent.fence === null)

/* --------------------------------------------------------------------- */
/* 2b. Pipeline metadata and streaming-cache invariants                  */
/* --------------------------------------------------------------------- */

console.log('\n[markdown cache]')
const streamed = parseMarkdownStreaming('```js\nconst a = 1')
eq('parseMarkdownStreaming exposes the fence descriptor', streamed.fence, {
  marker: '`',
  length: 3,
  lang: 'js',
  hasBody: true,
})
ok(
  'parseMarkdownStreaming still repairs the text',
  streamed.text === '```js\nconst a = 1\n```' && streamed.openFence && streamed.repaired,
)
eq('settled parses have no fence descriptor', parseMarkdownStreaming('plain').fence, null)

// The cache contract from test/markdown-stream.smoke.mjs must not move: the
// fence metadata is extra output, not an extra parse.
const parser = createStreamingMarkdownParser()
const step1 = parser.parse('# Title\n\nfirst **para')
const step2 = parser.parse('# Title\n\nfirst **para**\n\nsecond')
const step3 = parser.parse('# Title\n\nfirst **para**\n\nsecond\n\n')
ok(
  'first streaming step parses both blocks',
  step1.stats.blocks === 2 &&
    step1.stats.completedBlocks === 1 &&
    step1.stats.parsedBlocks === 2 &&
    step1.stats.reusedBlocks === 0,
)
ok(
  'second streaming step reuses both completed blocks',
  step2.stats.reusedBlocks === 2 && step2.stats.parsedBlocks === 1,
)
ok('closing the tail still reuses every block', step3.stats.reusedBlocks === 3 && step3.stats.parsedBlocks === 0)
const fenceParser = createStreamingMarkdownParser()
const fenceStep1 = fenceParser.parse('```js\nconst a')
const fenceStep2 = fenceParser.parse('```js\nconst a = 1')
ok(
  'an open fence is re-parsed, not cached as complete',
  fenceStep1.fence && fenceStep2.fence && fenceStep2.stats.completedBlocks === 0 && fenceStep2.stats.parsedBlocks === 1,
)
const fenceClosed = fenceParser.parse('```js\nconst a = 1\n```')
ok('closing the fence drops the descriptor', fenceClosed.fence === null && !fenceClosed.openFence)

/* --------------------------------------------------------------------- */
/* 2c. Open-fence placeholder reaches only the streaming code block      */
/* --------------------------------------------------------------------- */

console.log('\n[markdown render]')
const renderH = h
const paragraphOnly = parseMarkdown('plain **text**')
let codeCalls = []
renderTree(paragraphOnly, renderH, {
  openFence: { marker: '`', length: 3, lang: 'js', hasBody: false },
  codeBlock: (value) => {
    codeCalls.push(value)
    return { type: 'code-block', props: value, children: [] }
  },
})
eq('a paragraph-only document never gets a code placeholder', codeCalls.length, 0)

const openTree = parseMarkdownStreaming('intro\n\n```js').tree
codeCalls = []
renderTree(openTree, renderH, {
  openFence: parseMarkdownStreaming('intro\n\n```js').fence,
  codeBlock: (value) => {
    codeCalls.push(value)
    return { type: 'code-block', props: value, children: [] }
  },
})
eq('the streaming tail code block receives the fence descriptor', codeCalls.length, 1)
eq('the descriptor is unchanged end to end', codeCalls[0].openFence, {
  marker: '`',
  length: 3,
  lang: 'js',
  hasBody: false,
})

const twoCodeBlocks = parseMarkdown('```js\na\n```\n\ntext\n\n```js\nb').children
eq('fixture has two code blocks', twoCodeBlocks.filter((node) => node.type === 'code').length, 2)
codeCalls = []
renderTree({ type: 'root', children: twoCodeBlocks }, renderH, {
  openFence: { marker: '`', length: 3, lang: 'js', hasBody: true },
  codeBlock: (value) => {
    codeCalls.push(value)
    return { type: 'code-block', props: value, children: [] }
  },
})
eq(
  'only the last code block can be streaming',
  codeCalls.map((call) => call.openFence === null),
  [true, false],
)

codeCalls = []
renderTree(parseMarkdownStreaming('```js\nx').tree, renderH, {
  codeBlock: (value) => {
    codeCalls.push(value)
    return { type: 'code-block', props: value, children: [] }
  },
})
eq('without the streaming option no placeholder is attached', codeCalls[0].openFence, null)

/* --------------------------------------------------------------------- */
/* 2d. 4+ column table breakout                                          */
/* --------------------------------------------------------------------- */

console.log('\n[markdown table]')
function tableDoc(columns) {
  const head = Array.from({ length: columns }, (_, index) => 'h' + (index + 1))
  const cells = Array.from({ length: columns }, (_, index) => String(index + 1))
  const delimiter = Array.from({ length: columns }, () => '---')
  return ['| ' + head.join(' | ') + ' |', '| ' + delimiter.join(' | ') + ' |', '| ' + cells.join(' | ') + ' |'].join(
    '\n',
  )
}
function findWrap(nodes, out = []) {
  for (const node of nodes) {
    if (
      node &&
      node.type === 'div' &&
      typeof node.props.className === 'string' &&
      node.props.className.includes('fm-ai-table-wrap')
    )
      out.push(node)
    if (node && node.children) findWrap(node.children, out)
  }
  return out
}
for (const columns of [2, 3]) {
  const tree = parseMarkdown(tableDoc(columns))
  const wraps = findWrap(renderTree(tree, renderH))
  eq(columns + '-column table keeps the exact old props', wraps[0].props, { key: 'md0', className: 'fm-ai-table-wrap' })
}
const wideDoc = tableDoc(4)
const wideTree = parseMarkdown(wideDoc)
const before = JSON.stringify(wideTree)
const wideWraps = findWrap(renderTree(wideTree, renderH))
eq('4-column table gets the wide class', wideWraps[0].props.className, 'fm-ai-table-wrap fm-ai-table-wide')
eq('4-column table exposes its column count', wideWraps[0].props['data-table-columns'], 4)
eq('4-column table carries the minimum-width variable', wideWraps[0].props.style['--fm-table-columns'], '4')
ok('rendering does not mutate the cached tree', JSON.stringify(wideTree) === before)
const wideStreaming = parseMarkdownStreaming('| a | b | c | d |')
const repairedWide = findWrap(renderTree(wideStreaming.tree, renderH))
ok('a repaired streaming 4-column table also breaks out', repairedWide[0].props.className.includes('fm-ai-table-wide'))
ok(
  'CSS gives wide tables a bounded minimum width',
  SHARED_CSS.includes('.fm-ai-table-wide>.fm-ai-table{width:100%;min-width:calc(var(--fm-table-columns,4) * 96px)}'),
)

/* --------------------------------------------------------------------- */
/* 2e. Copy selection stays intact                                       */
/* --------------------------------------------------------------------- */

console.log('\n[selection]')
ok(
  'markdown text remains selectable',
  SHARED_CSS.includes('.fm-win .fm-ai-md') && SHARED_CSS.includes('user-select:text'),
)
ok(
  'the streaming placeholder cannot enter a copy selection',
  SHARED_CSS.includes('.fm-ai-code-pending{') && SHARED_CSS.includes('user-select:none'),
)
ok('the group body does not disable selection', !/\.fm-ai-process-body\{[^}]*user-select/.test(SHARED_CSS))

/* --------------------------------------------------------------------- */
/* 2f. Live CodeBlock placeholder (mounted with a hook stub)             */
/* --------------------------------------------------------------------- */

console.log('\n[live code block]')
const viewReact = {
  useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
  useEffect: () => {},
  useRef: (initial) => ({ current: initial === undefined ? null : initial }),
  useMemo: (factory) => factory(),
  useCallback: (fn) => fn,
}
const view = createMarkdownView({
  h,
  React: viewReact,
  highlighter: { highlightCode: () => Promise.resolve(null), lastHighlightError: () => '' },
  trace: () => {},
})
const codeEl = (text, streaming, messageId) => {
  const nodes = view.renderMarkdown(text, { sessionId: 'p2', messageId, blockIndex: 0, streaming })
  return nodes.find((node) => node && typeof node.type === 'function' && node.props && node.props.lang !== undefined)
}
function mountCodeBlock(element) {
  return element.type(element.props)
}
const pendingTree = mountCodeBlock(codeEl('```js', true, 'fence-empty'))
eq('an empty open fence marks the code block as streaming', pendingTree.props['data-open-fence'], 'true')
eq('the synthetic closer is exposed for tests', pendingTree.props['data-fence-marker'], '```')
eq('the fence language is exposed for tests', pendingTree.props['data-fence-lang'], 'js')
ok('the streaming code block has its own class', pendingTree.props.className.includes('fm-ai-code-streaming'))
const pendingHead = pendingTree.children[0]
ok(
  'the code head shows a generating status',
  pendingHead.children.some(
    (node) => node && node.props && node.props.className === 'fm-ai-code-status' && node.children[0] === '生成中',
  ),
)
const pendingBody = pendingTree.children[1]
eq('an empty open fence renders a placeholder', pendingBody.props.className, 'fm-ai-code-pending')
eq('the placeholder is hidden from assistive tech', pendingBody.props['aria-hidden'], 'true')
eq('the placeholder is inert text', pendingBody.children[0], '代码生成中…')

const bodyTree = mountCodeBlock(codeEl('```js\nconst a = 1', true, 'fence-body'))
eq('once code arrives the marker stays but no placeholder shows', bodyTree.props['data-open-fence'], 'true')
eq('the code body is the real code block', bodyTree.children[1].type, 'pre')
eq('code text is rendered verbatim', bodyTree.children[1].children[0].children[0], 'const a = 1')

const closedTree = mountCodeBlock(codeEl('```js\nconst a = 1\n```', true, 'fence-closed'))
ok(
  'a closed fence renders without streaming chrome',
  closedTree.props['data-open-fence'] === undefined &&
    !String(closedTree.props.className).includes('fm-ai-code-streaming'),
)
const settledTree = mountCodeBlock(codeEl('```js', false, 'fence-settled'))
ok(
  'a committed unclosed fence is a normal code block',
  settledTree.props['data-open-fence'] === undefined && settledTree.children[1].props.className === 'fm-ai-code',
)

/* --------------------------------------------------------------------- */
/* 3. Summary accessibility                                              */
/* --------------------------------------------------------------------- */

console.log('\n[accessibility]')
const closedMount = mountDisclosure({
  className: 'fm-ai-process',
  rowKind: 'process',
  label: '处理过程 · 3 步',
  summary: undefined,
  children: { type: 'div', props: { className: 'fm-ai-process-body' }, children: [] },
})
const closedSummary = summaryOf(closedMount)
eq(
  'details keeps its class and row kind',
  [closedMount.tree.props.className, closedMount.tree.props['data-row-kind']],
  ['fm-ai-process', 'process'],
)
eq('data-open mirrors the closed DOM state', closedMount.tree.props['data-open'], 'false')
eq('aria-expanded starts false', closedSummary.props['aria-expanded'], 'false')
ok(
  'no args/key interception: native summary owns the click',
  !('onClick' in closedMount.tree.props) &&
    !('onKeyDown' in closedSummary.props) &&
    !('onPointerDown' in closedSummary.props),
)
ok('summary stays focusable (no negative tabindex)', closedSummary.props.tabIndex !== -1)
eq(
  'the chevron leads the summary and is decorative',
  [closedSummary.children[0].props.className, closedSummary.children[0].props['aria-hidden']],
  ['fm-ai-chevron', 'true'],
)
ok(
  'the label is still the summary text',
  closedSummary.children.slice(1).some((child) => child === '处理过程 · 3 步'),
)
ok('children render after the summary', closedMount.tree.children[1].props.className === 'fm-ai-process-body')

closedMount.toggle(true)
ok(
  'a native toggle keeps aria-expanded consistent',
  summaryOf(closedMount).props['aria-expanded'] === 'true' && closedMount.tree.props['data-open'] === 'true',
)
closedMount.toggle(false)
ok(
  'closing keeps aria-expanded consistent',
  summaryOf(closedMount).props['aria-expanded'] === 'false' && closedMount.tree.props['data-open'] === 'false',
)

const openMount = mountDisclosure({ className: 'fm-ai-reasoning', label: '思考', open: true })
eq(
  'an initially open row starts expanded',
  [openMount.tree.props.open, summaryOf(openMount).props['aria-expanded']],
  [true, 'true'],
)
openMount.toggle(false)
eq('closing an initially open row updates ARIA only', summaryOf(openMount).props['aria-expanded'], 'false')
ok('the open attribute is initial state only', openMount.tree.props.open === true)

const toolMount = mountDisclosure({
  className: 'fm-ai-tool',
  summary: [
    { type: 'span', props: { className: 'fm-ai-tool-name' }, children: ['读取文件'] },
    { type: 'span', props: { className: 'fm-ai-tool-status ok' }, children: ['完成'] },
  ],
})
eq('tool summaries spread their fragments after the chevron', summaryOf(toolMount).children.length, 3)
eq('tool summary text is unchanged', summaryOf(toolMount).children[1].children[0], '读取文件')

closedMount.unmount()
ok('unmount removes the toggle listener', closedMount.node.listenerCount('toggle') === 0)
openMount.unmount()
toolMount.unmount()

ok(
  'CSS inverts the UA marker',
  SHARED_CSS.includes('::-webkit-details-marker') && SHARED_CSS.includes('list-style:none'),
)
ok(
  'CSS keeps an inset focus ring for every disclosure',
  SHARED_CSS.includes('.fm-ai-process>summary:focus-visible') &&
    SHARED_CSS.includes('.fm-ai-tool>summary:focus-visible') &&
    SHARED_CSS.includes('.fm-ai-reasoning>summary:focus-visible') &&
    SHARED_CSS.includes('outline-offset:-2px'),
)
ok(
  'CSS brightens the chevron on hover/focus/open',
  SHARED_CSS.includes('.fm-ai-process>summary:hover>.fm-ai-chevron') &&
    SHARED_CSS.includes('.fm-ai-tool>summary:focus-visible>.fm-ai-chevron') &&
    SHARED_CSS.includes('.fm-ai-reasoning[open]>summary>.fm-ai-chevron'),
)

console.log('\nnative P2 smoke: ' + checks + ' checks passed')

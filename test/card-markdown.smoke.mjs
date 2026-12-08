// M9.3 card ⇄ Markdown: the supervisor's AI answer cell renders through
// the plugin's existing Markdown/highlight port — no second parser, no second
// highlighter.
//
// The suite renders the real `createWorkspaceSupervisorView` with a minimal
// hook runtime (same style as `workspace-supervisor.smoke.mjs`) and checks both
// halves of the contract: the `.fm-ai-md` wrapper for the AI answer, and the
// unchanged plain-text DOM for the no-provider / `empty` / process-row paths.
import { createMarkdownProvider } from '../src/markdown/provider.js'
import { createMarkdownView } from '../src/markdown/view.js'
import { CARD_AI_FALLBACK } from '../src/supervisor/workspace-manager-model.js'
import { createWorkspaceSupervisorView } from '../src/supervisor/workspace-manager-view.js'
import { DESKTOP_CSS } from '../src/ui/styles.js'

let passed = 0
const failures = []
function check(name, condition, detail) {
  if (condition) {
    passed += 1
    return
  }
  failures.push(name + (detail === undefined ? '' : ' — ' + JSON.stringify(detail)))
}

const NOW = 1700000000000
const h = (type, props, ...children) => ({ type, props: props || {}, children: children.flat() })

/** DOM-equivalent textContent over the fake element tree. */
function textOf(node) {
  if (node === null || node === undefined) return ''
  if (typeof node === 'string') return node
  if (typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (typeof node === 'object') return (node.children || []).map(textOf).join('')
  return ''
}

function walk(node, out) {
  if (!node || typeof node !== 'object') return out
  out.push(node)
  for (const child of node.children || []) walk(child, out)
  return out
}

function memoryStorage() {
  const values = new Map()
  return {
    getItem: (key) => (values.has(key) ? values.get(key) : null),
    setItem: (key, value) => {
      values.set(key, String(value))
    },
  }
}

/**
 * Minimal hook runtime. `liveMapSeed` fills the view's single empty-object
 * state slot (its live-line map), which is the only way to render busy process
 * rows without opening a socket.
 */
function createFakeReact(liveMapSeed) {
  let stateIndex = 0
  const state = []
  const refs = []
  return {
    api: {
      useState(initial) {
        const at = stateIndex
        stateIndex += 1
        if (!(at in state)) {
          const emptyObject =
            Boolean(initial) &&
            typeof initial === 'object' &&
            !Array.isArray(initial) &&
            Object.keys(initial).length === 0
          state[at] = emptyObject && liveMapSeed ? liveMapSeed : typeof initial === 'function' ? initial() : initial
        }
        return [
          state[at],
          (next) => {
            state[at] = typeof next === 'function' ? next(state[at]) : next
          },
        ]
      },
      useRef(initial) {
        const at = stateIndex
        stateIndex += 1
        if (!(at in refs)) refs[at] = { current: initial }
        return refs[at]
      },
      useMemo(factory) {
        return factory()
      },
      useCallback(factory) {
        return factory
      },
      useEffect(effect) {
        effect()
      },
      useLayoutEffect(effect) {
        effect()
      },
    },
    reset() {
      stateIndex = 0
    },
  }
}

/* ------------------------------------------------------------------ */
/* Markdown sources and fixture rows                                   */
/* ------------------------------------------------------------------ */

const RICH_SOURCE = '第一段说明。\n\n第二段**重点**和`代码`。\n\n- 列表一\n- 列表二'
const RICH_VISIBLE = '第一段说明。第二段重点和代码。列表一列表二'
const PLAIN_SOURCE = '一句普通回答'
const CODE_SOURCE = '示例代码：\n\n```js\nconst a = 1\n```'
// Unterminated fence: only the live tail may still be generating.
const LIVE_SOURCE = '正在生成：\n\n```js\nconst a = 1'

const WORKSPACES = [
  { id: 'w-rich', path: 'D:\\rich', title: 'Rich' },
  { id: 'w-plain', path: 'D:\\plain', title: 'Plain' },
  { id: 'w-code', path: 'D:\\code', title: 'Code' },
  { id: 'w-live', path: 'D:\\live', title: 'Live' },
  { id: 'w-empty', path: 'D:\\empty', title: 'Empty' },
]

function metric(id, extra) {
  return Object.assign(
    {
      id,
      path: 'D:\\' + id,
      title: id,
      updatedAt: NOW,
      latestSession: { id: 's-' + id, title: '会话 ' + id },
      latestUserText: '指令 ' + id,
      status: { busy: false, pending: false, unread: false },
      pending: {},
    },
    extra || {},
  )
}

const METRICS = [
  metric('w-rich', { latestAssistantText: RICH_SOURCE }),
  metric('w-plain', { latestAssistantText: PLAIN_SOURCE }),
  metric('w-code', { latestAssistantText: CODE_SOURCE }),
  metric('w-live', {
    status: { busy: true, pending: false, unread: false },
    activeSessionId: 's-w-live',
    latestAssistantText: null,
  }),
  metric('w-empty', { latestAssistantText: null }),
]

function fixtureDataset() {
  return {
    metrics: {
      revision: 1,
      includeArchived: false,
      sessionsAvailable: true,
      sessionsError: null,
      workspaces: METRICS,
    },
    cards: {
      revision: 1,
      provider: 'latest-mtime',
      cards: WORKSPACES.map((workspace) => ({
        id: workspace.id,
        files: [],
        filesReady: true,
        provider: 'latest-mtime',
      })),
    },
    // Kept for the single-text streaming card; the seeded live map below wins
    // when the suite needs process rows as well.
    liveLines: { 'w-live': LIVE_SOURCE },
  }
}

const PROCESS = [
  { kind: 'reasoning', label: '思考', detail: '先分析', state: 'running' },
  { kind: 'tool', label: '运行命令', detail: 'npm test', state: 'running' },
]

const LIVE_MAP = {
  'w-live': {
    state: 'streaming',
    text: LIVE_SOURCE,
    process: PROCESS,
    processSignature: PROCESS.map((row) => row.kind + row.label + row.detail + row.state).join('|'),
    sessionId: 's-w-live',
    revision: 0,
    simulated: true,
  },
}

/* ------------------------------------------------------------------ */
/* providers                                                           */
/* ------------------------------------------------------------------ */

function createStubProvider() {
  const calls = []
  const provider = {
    available: true,
    codeAvailable: true,
    renderMarkdown(text, identity) {
      const nodes = [h('p', { className: 'fm-ai-p' }, 'stub:' + text), h('div', { className: 'stub-tail' }, 'tail')]
      calls.push({ text, identity, nodes })
      return nodes
    },
    renderCode: () => null,
    stats: () => ({}),
    reset: () => {},
    dispose: () => {},
  }
  return { provider, calls }
}

/** The real pipeline: real provider + real Markdown view, stubbed highlighter. */
function createRealProvider() {
  const view = createMarkdownView({
    h,
    React: { useState: (initial) => [initial, () => {}], useEffect: () => {} },
    highlighter: {
      highlightCode: () => Promise.resolve(null),
      lastHighlightError: () => 'stub-highlighter',
    },
    trace: () => {},
    copyText: () => Promise.resolve(true),
  })
  return createMarkdownProvider({ h, view, trace: () => {} })
}

/* ------------------------------------------------------------------ */
/* render                                                              */
/* ------------------------------------------------------------------ */

function renderView(options) {
  const config = options || {}
  const fake = createFakeReact(config.liveMap)
  const view = createWorkspaceSupervisorView({
    h,
    React: fake.api,
    rpc: null,
    storage: memoryStorage(),
    glyphFor: () => '📄',
    markdownProvider: config.provider || null,
    now: () => NOW,
  })
  fake.reset()
  const tree = view.SupervisorView({
    snapshot: {
      info: { workspaceManager: true, workspaceMetrics: true },
      workspaces: WORKSPACES,
      wmFixture: fixtureDataset(),
    },
    viewMode: 'card',
    sort: 'updatedAt',
    sortDir: 'asc',
    filter: 'all',
    query: '',
    includeArchived: false,
    selectedIds: [],
    anchorId: null,
    wmSeenVersion: 0,
    onSelectionChange: () => {},
    onQueryChange: () => {},
    onViewChange: () => {},
    onOpen: () => {},
    onDeleteSelected: () => {},
    onDeleteSelection: () => false,
  })
  const nodes = walk(tree, [])
  return {
    tree,
    nodes,
    card: (id) => {
      const node = nodes.find((item) => item.props['data-fm-wm-card'] === '1' && item.props['data-fm-wm-id'] === id)
      if (!node) return null
      const cardNodes = walk(node, [])
      return {
        node,
        nodes: cardNodes,
        ai: cardNodes.find((item) => item.props['data-fm-wm-card-ai'] === '1'),
        wrappers: cardNodes.filter((item) => item.props['data-fm-wm-card-ai-md'] === '1'),
      }
    },
  }
}

function wrapperIn(card) {
  return card && card.wrappers.length === 1 ? card.wrappers[0] : null
}

/* ------------------------------------------------------------------ */
/* 1. stub provider: wrapper contract + identity + plain paths         */
/* ------------------------------------------------------------------ */

const stub = createStubProvider()
const stubView = renderView({ provider: stub.provider })
const richCard = stubView.card('w-rich')
const richWrapper = wrapperIn(richCard)
const richCall = stub.calls.find((call) => call.identity.sessionId === 'wm-card:w-rich')

check('provider-wrapper-present', Boolean(richWrapper))
check(
  'provider-wrapper-class',
  Boolean(richWrapper) && richWrapper.props.className === 'fm-ai-md fm-ai-md-compact fm-wm-card-ai-md',
  richWrapper && richWrapper.props.className,
)
check(
  'provider-wrapper-child-is-provider-nodes',
  Boolean(richWrapper) &&
    Boolean(richCall) &&
    richWrapper.children.length === 2 &&
    richWrapper.children[0] === richCall.nodes[0] &&
    richWrapper.children[1] === richCall.nodes[1],
  richWrapper && richWrapper.children.length,
)
check('provider-wrapper-data-attr', Boolean(richWrapper) && richWrapper.props['data-fm-wm-card-ai-md'] === '1')
check(
  'ai-cell-keeps-contract',
  Boolean(richCard.ai) &&
    richCard.ai.props['data-fm-wm-card-ai'] === '1' &&
    richCard.ai.props['data-fm-wm-line-kind'] === 'assistant' &&
    richCard.ai.props.title === RICH_SOURCE &&
    richCard.ai.props.tabIndex === 0 &&
    richCard.ai.children.length === 1 &&
    richCard.ai.children[0] === richWrapper,
  richCard.ai && richCard.ai.props,
)
check(
  'identity-completed',
  Boolean(richCall) &&
    JSON.stringify(richCall.identity) ===
      '{"sessionId":"wm-card:w-rich","messageId":"card-ai","blockIndex":0,"streaming":false}',
  richCall && richCall.identity,
)
check(
  'identity-per-card-session-id',
  stub.calls.length === 4 &&
    stub.calls.every((call) => /^wm-card:w-/.test(call.identity.sessionId)) &&
    JSON.stringify(Array.from(new Set(stub.calls.map((call) => call.identity.sessionId))).sort()) ===
      JSON.stringify(['wm-card:w-code', 'wm-card:w-live', 'wm-card:w-plain', 'wm-card:w-rich']),
  stub.calls.map((call) => call.identity.sessionId),
)

const stubLiveCard = stubView.card('w-live')
const stubLiveCall = stub.calls.find((call) => call.identity.sessionId === 'wm-card:w-live')
check(
  'identity-streaming',
  Boolean(stubLiveCall) &&
    stubLiveCall.identity.streaming === true &&
    stubLiveCall.identity.messageId === 'card-ai' &&
    stubLiveCall.identity.blockIndex === 0,
  stubLiveCall && stubLiveCall.identity,
)
check(
  'streaming-cell-kind',
  Boolean(stubLiveCard.ai) &&
    stubLiveCard.ai.props['data-fm-wm-line-kind'] === 'streaming' &&
    stubLiveCard.ai.props.title === LIVE_SOURCE,
  stubLiveCard.ai && stubLiveCard.ai.props,
)
check(
  'empty-skips-markdown',
  !stub.calls.some((call) => call.identity.sessionId === 'wm-card:w-empty'),
  stub.calls.map((call) => call.identity.sessionId),
)
const stubEmpty = stubView.card('w-empty')
check(
  'empty-plain-fallback',
  Boolean(stubEmpty.ai) &&
    stubEmpty.wrappers.length === 0 &&
    stubEmpty.ai.children.length === 1 &&
    stubEmpty.ai.children[0] === CARD_AI_FALLBACK &&
    stubEmpty.ai.props['data-fm-wm-line-kind'] === 'empty',
  { children: stubEmpty.ai.children, wrappers: stubEmpty.wrappers.length },
)

const noProviderView = renderView({ provider: null })
const noProviderRich = noProviderView.card('w-rich')
check('no-provider-no-wrapper', noProviderRich.wrappers.length === 0)
check(
  'no-provider-plain-text',
  noProviderRich.ai.children.length === 1 &&
    noProviderRich.ai.children[0] === RICH_SOURCE &&
    typeof noProviderRich.ai.children[0] === 'string',
  noProviderRich.ai.children,
)

const undefinedProviderView = renderView({})
check(
  'undefined-provider-plain-text',
  undefinedProviderView.card('w-rich').wrappers.length === 0 &&
    undefinedProviderView.card('w-rich').ai.children[0] === RICH_SOURCE,
)

/* ------------------------------------------------------------------ */
/* 2. real provider: Markdown blocks, code block, streaming repair     */
/* ------------------------------------------------------------------ */

const real = createRealProvider()
const realView = renderView({ provider: real })
const realRich = realView.card('w-rich')
const realRichWrapper = wrapperIn(realRich)
// Only the top-level paragraphs: the Markdown renderer nests `<p class="fm-ai-p">`
// inside each list item, exactly as the AI transcript does.
const paragraphs = realRichWrapper ? realRichWrapper.children.filter((node) => node.props.className === 'fm-ai-p') : []
const strong = realRichWrapper ? walk(realRichWrapper, []).find((node) => node.type === 'strong') : null
const inlineCode = realRichWrapper
  ? walk(realRichWrapper, []).find((node) => node.type === 'code' && node.props.className === 'fm-ai-inline-code')
  : null
const list = realRichWrapper
  ? walk(realRichWrapper, []).find((node) => node.type === 'ul' && node.props.className === 'fm-ai-list')
  : null

check(
  'real-paragraph-nodes',
  paragraphs.length === 2 && textOf(paragraphs[0]) === '第一段说明。' && textOf(paragraphs[1]) === '第二段重点和代码。',
  paragraphs.map(textOf),
)
check('real-strong-node', Boolean(strong) && textOf(strong) === '重点')
check('real-inline-code-node', Boolean(inlineCode) && textOf(inlineCode) === '代码')
check(
  'real-list-node',
  Boolean(list) && list.children.length === 2 && textOf(list) === '列表一列表二',
  list && list.children.length,
)
check(
  'real-textcontent',
  Boolean(realRichWrapper) && textOf(realRichWrapper) === RICH_VISIBLE,
  realRichWrapper && textOf(realRichWrapper),
)

const realPlain = realView.card('w-plain')
const realPlainWrapper = wrapperIn(realPlain)
check(
  'real-textcontent-verbatim',
  Boolean(realPlainWrapper) && textOf(realPlainWrapper) === PLAIN_SOURCE,
  realPlainWrapper && textOf(realPlainWrapper),
)
check(
  'real-single-paragraph',
  Boolean(realPlainWrapper) &&
    walk(realPlainWrapper, []).filter((node) => node.props.className === 'fm-ai-p').length === 1,
)

const realCodeWrapper = wrapperIn(realView.card('w-code'))
const realCodeBlock = realCodeWrapper ? walk(realCodeWrapper, []).find((node) => typeof node.type === 'function') : null
check('real-codeblock-element', Boolean(realCodeBlock) && typeof realCodeBlock.type === 'function')
check(
  'real-codeblock-lang-js',
  Boolean(realCodeBlock) && realCodeBlock.props.lang === 'js',
  realCodeBlock && realCodeBlock.props,
)
check(
  'real-codeblock-code',
  Boolean(realCodeBlock) && realCodeBlock.props.code === 'const a = 1',
  realCodeBlock && realCodeBlock.props,
)
check(
  'real-codeblock-wrap-class',
  Boolean(realCodeBlock) && String(realCodeBlock.props.className).includes('fm-ai-code-wrap'),
  realCodeBlock && realCodeBlock.props.className,
)
check(
  'real-completed-fence-settled',
  Boolean(realCodeBlock) && realCodeBlock.props.openFence === null,
  realCodeBlock && realCodeBlock.props.openFence,
)

const realLiveWrapper = wrapperIn(realView.card('w-live'))
const realLiveCodeBlock = realLiveWrapper
  ? walk(realLiveWrapper, []).find((node) => typeof node.type === 'function')
  : null
check(
  'real-streaming-repairs-open-fence',
  Boolean(realLiveCodeBlock) && Boolean(realLiveCodeBlock.props.openFence) && realLiveCodeBlock.props.lang === 'js',
  realLiveCodeBlock && realLiveCodeBlock.props,
)
check(
  'real-user-line-stays-plain',
  realRich.nodes.some((node) => node.props['data-fm-wm-card-user'] === '1' && node.children[0] === '指令 w-rich'),
)

/* ------------------------------------------------------------------ */
/* 3. process rows stay plain; only the text row gets Markdown         */
/* ------------------------------------------------------------------ */

const multiView = renderView({ provider: real, liveMap: LIVE_MAP })
const multiLive = multiView.card('w-live')
const lineRows = multiLive.nodes.filter((node) => node.props['data-fm-wm-card-ai-line'])
const rowKinds = lineRows.map((node) => node.props['data-fm-wm-card-ai-line'])
const reasoningRow = lineRows[0]
const toolRow = lineRows[1]
const textRow = lineRows[2]

check('multi-row-kind-order', rowKinds.join(',') === 'reasoning,tool,text', rowKinds)
check(
  'multi-row-outer-cell',
  Boolean(multiLive.ai) &&
    multiLive.ai.props['data-fm-wm-line-kind'] === 'streaming' &&
    String(multiLive.ai.props.title).includes('思考') &&
    String(multiLive.ai.props.title).includes(LIVE_SOURCE),
  multiLive.ai && multiLive.ai.props.title,
)
check(
  'process-reasoning-row-plain',
  Boolean(reasoningRow) &&
    reasoningRow.props.className === 'fm-wm-card-ai-line fm-wm-card-ai-line-reasoning' &&
    typeof reasoningRow.children[0] === 'string' &&
    reasoningRow.children[0].includes('思考') &&
    reasoningRow.children[0].includes('先分析'),
  reasoningRow && reasoningRow.children,
)
check(
  'process-tool-row-plain',
  Boolean(toolRow) &&
    toolRow.props.className === 'fm-wm-card-ai-line fm-wm-card-ai-line-tool' &&
    typeof toolRow.children[0] === 'string' &&
    toolRow.children[0].includes('运行命令'),
  toolRow && toolRow.children,
)
check(
  'process-rows-have-no-wrapper',
  Boolean(reasoningRow) &&
    Boolean(toolRow) &&
    !walk(reasoningRow, []).some((node) => node.props['data-fm-wm-card-ai-md'] === '1') &&
    !walk(toolRow, []).some((node) => node.props['data-fm-wm-card-ai-md'] === '1'),
)
check(
  'text-row-keeps-class',
  Boolean(textRow) &&
    textRow.props.className === 'fm-wm-card-ai-line fm-wm-card-ai-line-text' &&
    textRow.props['data-fm-wm-ai-state'] === 'ok' &&
    textRow.props.title === LIVE_SOURCE,
  textRow && textRow.props,
)
check(
  'text-row-child-is-wrapper',
  Boolean(textRow) &&
    textRow.children.length === 1 &&
    textRow.children[0].props['data-fm-wm-card-ai-md'] === '1' &&
    textRow.children[0].props.className === 'fm-ai-md fm-ai-md-compact fm-wm-card-ai-md',
  textRow && textRow.children[0] && textRow.children[0].props,
)
check('single-wrapper-per-card', multiLive.wrappers.length === 1, multiLive.wrappers.length)
check(
  'text-row-markdown-content',
  Boolean(textRow) &&
    textOf(textRow.children[0]).startsWith('正在生成：') &&
    Boolean(walk(textRow.children[0], []).find((node) => typeof node.type === 'function')),
  textRow && textOf(textRow.children[0]),
)

const stubMulti = createStubProvider()
const stubMultiView = renderView({ provider: stubMulti.provider, liveMap: LIVE_MAP })
const stubMultiCall = stubMulti.calls.find((call) => call.identity.sessionId === 'wm-card:w-live')
check(
  'streaming-text-row-identity',
  Boolean(stubMultiCall) &&
    stubMultiCall.identity.streaming === true &&
    stubMultiCall.identity.messageId === 'card-ai' &&
    stubMultiCall.identity.blockIndex === 0 &&
    stubMultiCall.text === LIVE_SOURCE,
  stubMultiCall && stubMultiCall.identity,
)
check(
  'streaming-renders-answer-only-once',
  stubMulti.calls.filter((call) => call.identity.sessionId === 'wm-card:w-live').length === 1,
  stubMulti.calls.map((call) => call.identity.sessionId),
)

const plainMulti = renderView({ provider: null, liveMap: LIVE_MAP })
const plainMultiRows = plainMulti.card('w-live').nodes.filter((node) => node.props['data-fm-wm-card-ai-line'])
check(
  'no-provider-multi-row-stays-plain',
  plainMultiRows.length === 3 &&
    typeof plainMultiRows[2].children[0] === 'string' &&
    plainMultiRows[2].children[0] === LIVE_SOURCE &&
    !plainMulti.card('w-live').nodes.some((node) => node.props['data-fm-wm-card-ai-md'] === '1'),
  plainMultiRows[2] && plainMultiRows[2].children,
)

check(
  'empty-card-has-no-md-node',
  !renderView({ provider: real })
    .card('w-empty')
    .nodes.some((node) => node.props['data-fm-wm-card-ai-md'] === '1'),
)

/* ------------------------------------------------------------------ */
/* 4. card-scoped CSS: compact Markdown, inert links, unwrapped code   */
/* ------------------------------------------------------------------ */

check(
  'css-compact-md',
  DESKTOP_CSS.includes(
    '.fm-wm-card-ai .fm-ai-md{font-size:10px;line-height:1.25;color:inherit;overflow-wrap:anywhere}',
  ),
)
check(
  'css-paragraph-compact',
  DESKTOP_CSS.includes('.fm-wm-card-ai .fm-ai-md .fm-ai-p{margin:0;white-space:pre-wrap}') &&
    DESKTOP_CSS.includes('.fm-wm-card-ai .fm-ai-md .fm-ai-list{margin:0 0 2px;padding-left:12px}'),
)
check(
  'css-text-row-not-ellipsised',
  DESKTOP_CSS.includes('.fm-wm-card-ai-line-text{white-space:pre-wrap;overflow:visible;text-overflow:clip}') &&
    !DESKTOP_CSS.includes('.fm-wm-card-ai-line-text{white-space:nowrap'),
)
check(
  'css-code-compact',
  DESKTOP_CSS.includes('.fm-wm-card-ai .fm-ai-code-copy{display:none}') &&
    DESKTOP_CSS.includes(
      '.fm-wm-card-ai .fm-ai-code-body pre{font-size:9px;line-height:1.3;padding:3px 4px;' +
        'white-space:pre-wrap;word-break:break-word}',
    ),
)
check('css-links-inert', DESKTOP_CSS.includes('.fm-wm-card-ai .fm-ai-link{pointer-events:none}'))
// The workspace name at the bottom of the card is centred, still ellipsised on
// one line (never wraps).
check(
  'css-workname-centred',
  DESKTOP_CSS.includes(
    '.fm-wm-card-workname{flex:0 0 auto;font-size:14px;line-height:1.15;font-weight:600;' +
      'color:rgba(255,255,255,.92);text-align:center;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:0 1px}',
  ),
)
check('css-has-no-pre-card-classes', !DESKTOP_CSS.includes('fm-wm-mini'))
// The List keeps only the archived pill: the retired subagent badge rule is
// gone, while the shared badge class stays for the "归档" label.
check(
  'css-has-no-subagent-badge',
  !DESKTOP_CSS.includes('fm-wm-session-badge-subagent') && DESKTOP_CSS.includes('.fm-wm-session-badge{'),
)

/* ------------------------------------------------------------------ */

if (failures.length > 0) {
  console.error('card markdown smoke: ' + failures.length + ' failed')
  for (const failure of failures) console.error('  FAIL ' + failure)
  process.exit(1)
}
console.log('card markdown smoke: ' + passed + ' checks passed')

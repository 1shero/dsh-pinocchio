// Streaming Markdown cache smoke test: view-level completed-block cache.
// Run: node test/markdown-cache.smoke.mjs
//
// Exercises `createMarkdownView` without a DOM or React:
//   - cache hits on an unchanged snapshot;
//   - appends only re-parse the open tail, completed blocks stay stable;
//   - a stream is keyed by session/message/block, and a session clear drops it;
//   - a replaced snapshot (snapshot resync) resets the stream;
//   - parser / renderer failures fall back to the stateless pipeline;
//   - the LRU bound, oversized documents and view disposal release the cache.

import { parseMarkdown } from '../src/markdown/pipeline.js'
import { createHighlighter } from '../src/markdown/highlight.js'
import { createMarkdownView } from '../src/markdown/view.js'

let checks = 0
const ok = (label, value) => {
  if (!value) throw new Error('FAILED: ' + label)
  checks += 1
  console.log('  ok  ' + label)
}

// Minimal createElement: same shape React produces for our assertions.
const h = (type, props, ...children) => ({ type, props: props || {}, children: children.flat() })
const flatten = (nodes) => JSON.stringify(nodes)
const walk = (node, visit) => {
  if (!node || typeof node !== 'object') return
  visit(node)
  for (const child of node.children || []) walk(child, visit)
}
const hasType = (nodes, type) => {
  let found = false
  for (const node of nodes || [])
    walk(node, (current) => {
      if (current && current.type === type) found = true
    })
  return found
}
const classes = (nodes) => (nodes || []).map((node) => node && node.props && node.props.className).filter(Boolean)

/**
 * Build a view whose block parser is the real micromark parser but records
 * every parse, so a cache hit is observable as "no new block parse".
 */
function createCountingView(options = {}) {
  const calls = []
  const trace = []
  const view = createMarkdownView({
    h,
    React: {},
    highlighter: {},
    trace: (event, fields) => trace.push({ event, fields }),
    parseMarkdownBlock: (text) => {
      calls.push(text)
      if (typeof options.parseBlock === 'function') return options.parseBlock(text)
      return parseMarkdown(text)
    },
    parseMarkdownStreaming: options.parseMarkdownStreaming,
    markdownCacheLimit: options.markdownCacheLimit,
  })
  return { view, calls, trace }
}

const identity = (sessionId, messageId, blockIndex = 0) => ({ sessionId, messageId, blockIndex })

// ---------------------------------------------------------------------------
// Cache hits: an unchanged completed snapshot does not re-parse its blocks
// ---------------------------------------------------------------------------
const DOC = '# Title\n\nFirst paragraph **bold**.\n\n```js\nconst a = 1\n```\n\n'
const { view, calls, trace } = createCountingView()

const first = view.renderMarkdown(DOC, identity('session-a', 'message-1'))
ok('renders a heading', hasType(first, 'div') && classes(first).includes('fm-ai-h fm-ai-h1'))
ok('renders a paragraph', classes(first).includes('fm-ai-p'))
ok('renders the repaired code block', flatten(first).includes('"lang":"js"') && flatten(first).includes('const a = 1'))
ok('first render parses every block', calls.length === 3)
ok('first render creates one stream entry', view.markdownCacheStats().entries === 1)

calls.length = 0
const second = view.renderMarkdown(DOC, identity('session-a', 'message-1'))
ok('unchanged snapshot performs no block parse', calls.length === 0)
ok('cache hit keeps the rendered document', flatten(second) === flatten(first))
ok(
  'cache hit is traced',
  trace.some((entry) => entry.event === 'markdown-cache' && entry.fields.reused === 3),
)

// A structurally equal identity object (new object, same fields) is the same
// stream, which is how React call sites construct it.
calls.length = 0
view.renderMarkdown(DOC, { sessionId: 'session-a', messageId: 'message-1', blockIndex: 0 })
ok('identity is compared by value, not object identity', calls.length === 0)

// ---------------------------------------------------------------------------
// Appends: only the open tail is re-parsed, completed blocks stay stable
// ---------------------------------------------------------------------------
const streamView = createCountingView()
const STEP1 = '# Streamed\n\nfirst paragraph'
const STEP2 = STEP1 + '\n\nsecond paragraph **open'
const STEP3 = STEP2 + ' tail**\n\n'

const step1 = streamView.view.renderMarkdown(STEP1, identity('s', 'm'))
ok('first streaming snapshot parses both blocks', streamView.calls.length === 2)
ok('open tail is repaired for display', flatten(step1).includes('first paragraph'))
ok('streaming snapshot keeps the heading', classes(step1).includes('fm-ai-h fm-ai-h1'))

streamView.calls.length = 0
const step2 = streamView.view.renderMarkdown(STEP2, identity('s', 'm'))
ok('append parses only the new tail block', streamView.calls.length === 1)
ok('append keeps the completed heading', classes(step2).includes('fm-ai-h fm-ai-h1'))
ok('append no longer re-parses the first paragraph', !streamView.calls.some((text) => text.includes('first paragraph')))

streamView.calls.length = 0
const step3 = streamView.view.renderMarkdown(STEP3, identity('s', 'm'))
ok(
  'closing the tail re-parses only that tail',
  streamView.calls.length === 1 &&
    streamView.calls[0].includes('second paragraph') &&
    !streamView.calls.some((text) => text.includes('# Streamed')),
)
ok(
  'closed document keeps every block',
  classes(step3).includes('fm-ai-h fm-ai-h1') && classes(step3).includes('fm-ai-p'),
)
ok(
  'completed-block cache reports complete blocks',
  streamView.trace.some((entry) => entry.event === 'markdown-cache' && entry.fields.completed === 3),
)

// Unnamed call sites (preview, older rows) reuse a stream by text growth.
const autoView = createCountingView()
autoView.view.renderMarkdown(STEP1)
autoView.calls.length = 0
autoView.view.renderMarkdown(STEP2)
ok('unnamed append reuses the completed prefix', autoView.calls.length === 1)

// ---------------------------------------------------------------------------
// Stream identity: sessions and messages have independent parsers
// ---------------------------------------------------------------------------
const keyed = createCountingView()
keyed.view.renderMarkdown(DOC, identity('session-a', 'message-1'))
keyed.calls.length = 0
keyed.view.renderMarkdown(DOC, identity('session-a', 'message-2'))
ok('another message re-parses the document', keyed.calls.length === 3)
keyed.calls.length = 0
keyed.view.renderMarkdown(DOC, identity('session-b', 'message-1'))
ok('another session re-parses the document', keyed.calls.length === 3)
ok(
  'cache tracks one stream per session/message/block',
  keyed.view.markdownCacheStats().entries === 3 &&
    keyed.view.markdownCacheStats().sessions['session-a'] === 2 &&
    keyed.view.markdownCacheStats().sessions['session-b'] === 1,
)

// ---------------------------------------------------------------------------
// Session switch: clearing the outgoing session drops only its stream
// ---------------------------------------------------------------------------
keyed.calls.length = 0
keyed.view.resetMarkdownCache('session-a')
ok('session clear drops only that session', keyed.view.markdownCacheStats().entries === 1)
keyed.view.renderMarkdown(DOC, identity('session-b', 'message-1'))
ok('other session keeps its completed-block cache', keyed.calls.length === 0)
keyed.view.renderMarkdown(DOC, identity('session-a', 'message-1'))
ok('cleared session re-parses from scratch', keyed.calls.length === 3)

keyed.calls.length = 0
keyed.view.resetMarkdownCache()
ok('reset without a session clears every stream', keyed.view.markdownCacheStats().entries === 0)
keyed.view.renderMarkdown(DOC, identity('session-b', 'message-1'))
ok('render after full reset re-parses', keyed.calls.length === 3)

// ---------------------------------------------------------------------------
// Snapshot resync: a replaced text must not reuse the previous revision
// ---------------------------------------------------------------------------
const resync = createCountingView()
resync.view.renderMarkdown(DOC, identity('s', 'm'))
resync.calls.length = 0
const replacement = resync.view.renderMarkdown('# Different\n\nreplacement text\n\n', identity('s', 'm'))
ok('replaced snapshot re-parses every block', resync.calls.length === 2)
ok(
  'replaced snapshot output has no previous revision',
  flatten(replacement).includes('Different') && !flatten(replacement).includes('First paragraph'),
)
ok(
  'resync is traced',
  resync.trace.some((entry) => entry.event === 'markdown-cache-resync'),
)

// A shorter prefix is also a resync (snapshot went backwards).
resync.calls.length = 0
resync.view.renderMarkdown('# Different', identity('s', 'm'))
ok('shorter snapshot resets the parser', resync.calls.length === 1)

// ---------------------------------------------------------------------------
// Tail repair still runs through the cached path
// ---------------------------------------------------------------------------
const repair = createCountingView()
const strong = repair.view.renderMarkdown('Hello **wor', identity('s', 'm'))
ok('open strong is repaired in the cached path', hasType(strong, 'strong'))
const fence = repair.view.renderMarkdown('```js\nconst a = 1', identity('s', 'fence'))
ok('open fence is repaired in the cached path', flatten(fence).includes('"lang":"js"'))
const table = repair.view.renderMarkdown('| a | b |', identity('s', 'table'))
ok('table header gets a delimiter in the cached path', flatten(table).includes('fm-ai-table-wrap'))

// ---------------------------------------------------------------------------
// Parser failure: fall back to the stateless pipeline, never throw
// ---------------------------------------------------------------------------
const parserFailure = createCountingView({
  parseBlock: (text) => {
    if (text.includes('explode')) throw new Error('block parser exploded')
    return parseMarkdown(text)
  },
})
let failedOutput = null
let parserFailureThrew = false
try {
  failedOutput = parserFailure.view.renderMarkdown('explode **bold**', identity('s', 'm'))
} catch (error) {
  parserFailureThrew = true
}
ok('a throwing cache parser does not escape render', !parserFailureThrew)
ok(
  'fallback output still renders the snapshot',
  flatten(failedOutput).includes('bold') && hasType(failedOutput, 'strong'),
)
ok('failed stream is dropped from the cache', parserFailure.view.markdownCacheStats().entries === 0)
ok(
  'fallback is traced',
  parserFailure.trace.some((entry) => entry.event === 'markdown-cache-fallback' && entry.fields.stage === 'cache'),
)

// ---------------------------------------------------------------------------
// Rendering failure: a malformed cached tree also falls back, never throws
// ---------------------------------------------------------------------------
const renderFailure = createCountingView({
  parseBlock: (text) => {
    if (text.includes('malformed')) return { type: 'root', children: [{ type: 'table', children: 'not-a-list' }] }
    return parseMarkdown(text)
  },
})
let rendered = null
let renderFailureThrew = false
try {
  rendered = renderFailure.view.renderMarkdown('malformed content', identity('s', 'm'))
} catch (error) {
  renderFailureThrew = true
}
ok('a throwing renderer does not escape render', !renderFailureThrew)
ok('stateless fallback renders the malformed snapshot', flatten(rendered).includes('malformed content'))
ok('malformed stream is dropped from the cache', renderFailure.view.markdownCacheStats().entries === 0)

// Stateless failure falls through to the legacy renderer (last resort).
const legacyFailure = createCountingView({
  parseBlock: () => {
    throw new Error('cache parser down')
  },
  parseMarkdownStreaming: () => {
    throw new Error('stateless parser down')
  },
})
let legacyOutput = null
let legacyThrew = false
try {
  legacyOutput = legacyFailure.view.renderMarkdown('legacy **path**', identity('s', 'm'))
} catch (error) {
  legacyThrew = true
}
ok('a total parser failure still returns nodes', !legacyThrew && Array.isArray(legacyOutput) && legacyOutput.length > 0)
ok('legacy fallback keeps the text', flatten(legacyOutput).includes('legacy'))
ok(
  'stateless fallback is traced',
  legacyFailure.trace.some((entry) => entry.event === 'markdown-cache-fallback' && entry.fields.stage === 'stateless'),
)

// ---------------------------------------------------------------------------
// Bounds: LRU limit, oversized documents, empty input and disposal
// ---------------------------------------------------------------------------
const bounded = createCountingView({ markdownCacheLimit: 2 })
bounded.view.renderMarkdown('# A\n\n', identity('session-a', 'a'))
bounded.view.renderMarkdown('# B\n\n', identity('session-b', 'b'))
bounded.view.renderMarkdown('# C\n\n', identity('session-c', 'c'))
const boundedStats = bounded.view.markdownCacheStats()
ok('cache honours the configured LRU limit', boundedStats.entries === 2 && boundedStats.limit === 2)
ok('the oldest session stream is evicted', !Object.prototype.hasOwnProperty.call(boundedStats.sessions, 'session-a'))
bounded.calls.length = 0
bounded.view.renderMarkdown('# A\n\n', identity('session-a', 'a'))
ok('an evicted stream re-parses', bounded.calls.length === 1)

const huge = createCountingView()
const hugeText = 'a'.repeat(129 * 1024)
const hugeOut = huge.view.renderMarkdown(hugeText, identity('s', 'huge'))
ok('oversized documents render through the stateless path', hugeOut.length === 1)
ok('oversized documents are not cached', huge.view.markdownCacheStats().entries === 0)

const empty = createCountingView()
ok('empty text renders no nodes', empty.view.renderMarkdown('').length === 0)
ok('empty text does not allocate a stream', empty.view.markdownCacheStats().entries === 0)

const disposed = createCountingView()
disposed.view.renderMarkdown(DOC, identity('s', 'm'))
disposed.view.dispose()
const afterDispose = disposed.view.markdownCacheStats()
ok('dispose releases cached trees', afterDispose.entries === 0 && afterDispose.disposed === true)
disposed.calls.length = 0
const disposedOut = disposed.view.renderMarkdown(DOC, identity('s', 'm'))
ok('a disposed view still renders statelessly', flatten(disposedOut).includes('First paragraph'))
ok('a disposed view stops caching', disposed.calls.length === 0 && disposed.view.markdownCacheStats().entries === 0)

// ---------------------------------------------------------------------------
// API surface
// ---------------------------------------------------------------------------
ok(
  'view exposes the cache lifecycle API',
  typeof view.resetMarkdownCache === 'function' &&
    typeof view.dispose === 'function' &&
    typeof view.markdownCacheStats === 'function',
)
ok(
  'existing renderMarkdown / CodeBlock / copyText API is unchanged',
  typeof view.renderMarkdown === 'function' &&
    typeof view.CodeBlock === 'function' &&
    typeof view.copyText === 'function',
)

// ---------------------------------------------------------------------------
// Highlighter LRU cache, invalidation & browser rAF frame-budgeted scheduling
// ---------------------------------------------------------------------------
let hlCalls = 0
let invalidateListener = null
const mockChunkLoader = {
  subscribeInvalidation(cb) {
    invalidateListener = cb
    return () => {
      if (invalidateListener === cb) invalidateListener = null
    }
  },
  async loadChunk(name) {
    if (name !== 'shiki') return null
    return {
      async createShikiHighlighter() {
        return {
          codeToHtml(code, opts) {
            hlCalls += 1
            return `<pre data-lang="${opts.lang}" data-theme="${opts.theme}">${code}</pre>`
          },
        }
      },
    }
  },
}

const hl = createHighlighter({ chunkLoader: mockChunkLoader, cacheLimit: 2 })
const outA1 = await hl.highlightCode('const a = 1', 'js', 'dark')
const outA2 = await hl.highlightCode('const a = 1', 'js', 'dark')
ok('highlighter LRU cache reuses HTML on repeat hit', outA1 === outA2 && hlCalls === 1)

await hl.highlightCode('const b = 2', 'js', 'dark')
await hl.highlightCode('const c = 3', 'js', 'dark')
ok('highlighter caches distinct entries up to cacheLimit', hlCalls === 3)
// 'const a = 1' was evicted by LRU limit=2, so highlighting it again invokes Shiki.
await hl.highlightCode('const a = 1', 'js', 'dark')
ok('highlighter LRU evicts oldest entry beyond cacheLimit', hlCalls === 4)

// Chunk invalidation clears HTML cache so reloaded shiki re-highlights fresh.
if (invalidateListener) invalidateListener('shiki')
await hl.highlightCode('const a = 1', 'js', 'dark')
ok('shiki chunk invalidation clears highlighter LRU cache', hlCalls === 5)

// Browser cooperative rAF frame-budget scheduler yields across frames & deduplicates concurrent keys.
const prevWin = globalThis.window
try {
  const rafQueue = []
  let rafSeq = 1
  globalThis.window = {
    requestAnimationFrame(cb) {
      const id = rafSeq++
      rafQueue.push({ id, cb })
      return id
    },
    cancelAnimationFrame(id) {
      const idx = rafQueue.findIndex((e) => e.id === id)
      if (idx >= 0) rafQueue.splice(idx, 1)
    },
  }
  let slowCalls = 0
  const slowChunkLoader = {
    async loadChunk() {
      return {
        async createShikiHighlighter() {
          return {
            codeToHtml(code) {
              slowCalls += 1
              const t0 = performance.now()
              while (performance.now() - t0 < 2.5) {}
              return `<pre>${code}</pre>`
            },
          }
        },
      }
    },
  }
  const framedHl = createHighlighter({ chunkLoader: slowChunkLoader, frameBudgetMs: 1 })
  const p1 = framedHl.highlightCode('block 1', 'js', 'dark')
  const p1Dup = framedHl.highlightCode('block 1', 'js', 'dark')
  const p2 = framedHl.highlightCode('block 2', 'js', 'dark')
  const p3 = framedHl.highlightCode('block 3', 'js', 'dark')
  // Wait for getHighlighter() microtask to enqueue tasks into rAF queue.
  await new Promise((r) => setTimeout(r, 0))
  ok('browser rAF scheduler defers highlight work out of microtask burst', slowCalls === 0 && rafQueue.length === 1)
  let framesRun = 0
  while (rafQueue.length > 0 && framesRun < 10) {
    const next = rafQueue.shift()
    framesRun += 1
    next.cb()
  }
  const [r1, r1Dup, r2, r3] = await Promise.all([p1, p1Dup, p2, p3])
  ok(
    'frame-budgeted queue yields across multiple rAF ticks and deduplicates concurrent identical blocks',
    framesRun >= 3 && slowCalls === 3 && r1 === r1Dup && r2.includes('block 2') && r3.includes('block 3'),
  )
  framedHl.dispose()
  const afterDisposed = await framedHl.highlightCode('block 1', 'js', 'dark')
  ok('disposed highlighter returns null and clears cache', afterDisposed === null)
} finally {
  if (prevWin === undefined) delete globalThis.window
  else globalThis.window = prevWin
}

console.log('\nmarkdown cache smoke: ' + checks + ' checks passed')

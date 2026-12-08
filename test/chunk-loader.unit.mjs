/**
 * Unit tests for `src/core/chunk-loader.js` (and from Task 3, `createMathEngine` + lazy `createHighlighter`).
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createChunkLoader, CHUNK_NAMES } from '../src/core/chunk-loader.js'
import { createLazyChunkShell } from '../src/ui/lazy-chunk-shell.js'
import { createMathEngine, renderMathToMathML } from '../src/markdown/math.js'
import { createHighlighter } from '../src/markdown/highlight.js'
import { sameConversationRowProps } from '../src/ai/row-memo.js'
import { createLensRegistry } from '../src/prism/state.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const pkgRoot = path.resolve(here, '..')

let passed = 0
const failures = []
function check(name, condition, detail) {
  if (condition) {
    passed += 1
    return
  }
  failures.push(name + (detail === undefined ? '' : ' — ' + JSON.stringify(detail)))
}

function createFakeDom(onAppend) {
  const appended = []
  const head = {
    children: [],
    appendChild(el) {
      el.parentNode = head
      head.children.push(el)
      appended.push(el)
      if (onAppend) onAppend(el)
      return el
    },
    removeChild(el) {
      const idx = head.children.indexOf(el)
      if (idx >= 0) head.children.splice(idx, 1)
      el.parentNode = null
    },
  }
  const doc = {
    hidden: false,
    head,
    documentElement: head,
    createElement(tag) {
      return {
        tagName: String(tag).toUpperCase(),
        async: false,
        src: '',
        parentNode: null,
        onload: null,
        onerror: null,
        remove() {
          if (this.parentNode) this.parentNode.removeChild(this)
        },
      }
    },
  }
  return { doc, appended }
}

// 1. Concurrent loadChunk deduplication + factory(requireFn) invocation
{
  const globalRef = {}
  const requireCalls = []
  const requireFn = (id) => {
    requireCalls.push(id)
    return { fakeMod: id }
  }
  const pendingScripts = []
  const { doc, appended } = createFakeDom((el) => pendingScripts.push(el))
  const loader = createChunkLoader({ requireFn, documentRef: doc, globalRef })

  check('chunk-names-exported', CHUNK_NAMES.includes('shiki') && CHUNK_NAMES.includes('workspace-manager'))

  const p1 = loader.loadChunk('shiki')
  const p2 = loader.loadChunk('shiki')
  check('concurrent-load-dedupes-script', appended.length === 1, appended.length)
  check('script-is-async', appended[0].async === true)
  check('script-src-matches-bundle-route', appended[0].src === '/api/pinocchio/bundle/shiki.js', appended[0].src)

  // Simulate script execution registering chunk factory
  globalRef.__fmChunks__ = {
    shiki: (req) => ({ engine: 'shiki-v1', react: req('react') }),
  }
  pendingScripts[0].onload()
  const [m1, m2] = await Promise.all([p1, p2])
  check('concurrent-resolves-same-object', m1 === m2 && m1.engine === 'shiki-v1', m1)
  check('factory-received-requireFn', requireCalls.length === 1 && requireCalls[0] === 'react', requireCalls)
  check('getLoaded-returns-cached-module', loader.getLoaded('shiki') === m1)

  // Subsequent load returns cache without injecting a second script
  const m3 = await loader.loadChunk('shiki')
  check('cached-load-no-second-script', m3 === m1 && appended.length === 1, appended.length)
}

// 2. Review Focus #2: Failed chunk load evicts in-flight entry & removes DOM node so retry succeeds
{
  const globalRef = {}
  const { doc, appended } = createFakeDom((el) => {
    queueMicrotask(() => {
      if (appended.length === 1) {
        el.onerror(new Error('network down'))
      } else {
        globalRef.__fmChunks__ = { prism: () => ({ recovered: true }) }
        el.onload()
      }
    })
  })
  const loader = createChunkLoader({ requireFn: () => ({}), documentRef: doc, globalRef })

  let failed = false
  try {
    await loader.loadChunk('prism')
  } catch {
    failed = true
  }
  check('failed-load-rejects', failed)
  check('failed-script-removed-from-dom', doc.head.children.length === 0, doc.head.children.length)
  check('failed-load-not-cached', loader.getLoaded('prism') === null)

  const retried = await loader.loadChunk('prism')
  check('retry-injects-fresh-script-and-succeeds', appended.length === 2 && retried.recovered === true, {
    scripts: appended.length,
    retried,
  })
}

// 3. Review Focus #1: revalidateChunks detects changed ETag, busts cache & globalThis.__fmChunks__[name], appends ?v=
{
  const globalRef = {}
  let version = 1
  const { doc, appended } = createFakeDom((el) => {
    queueMicrotask(() => {
      const v = version
      globalRef.__fmChunks__ = globalRef.__fmChunks__ || {}
      globalRef.__fmChunks__.katex = () => ({ ver: v })
      el.onload()
    })
  })
  let currentEtag = 'W/"10-1"'
  const fetchUrls = []
  const fetchFn = async (url, opts) => {
    fetchUrls.push({ url, method: opts && opts.method })
    return {
      ok: true,
      headers: { get: (k) => (String(k).toLowerCase() === 'etag' ? currentEtag : null) },
    }
  }
  const loader = createChunkLoader({ requireFn: () => ({}), documentRef: doc, globalRef, fetchFn })
  const first = await loader.loadChunk('katex')
  check('revalidate-initial-load', first.ver === 1)

  // First revalidate records ETag without invalidating
  await loader.revalidateChunks()
  check('revalidate-first-head-keeps-cache', loader.getLoaded('katex') === first)
  check(
    'revalidate-used-head',
    fetchUrls.some((f) => f.method === 'HEAD'),
  )

  // Server rebuilds chunk -> new ETag
  version = 2
  currentEtag = 'W/"12-2"'
  await loader.revalidateChunks()
  check('revalidate-changed-etag-clears-cache', loader.getLoaded('katex') === null)
  check('revalidate-changed-etag-clears-global-slot', !globalRef.__fmChunks__.katex)

  const second = await loader.loadChunk('katex')
  check('revalidate-reload-appends-version-query', appended[1].src.includes('?v='), appended[1].src)
  check('revalidate-reload-gets-new-module', second.ver === 2, second)
}

// 4. Idle prefetch respects document.hidden and cancels cleanly mid-sequence
{
  const globalRef = {}
  const pending = []
  const { doc, appended } = createFakeDom((el) => pending.push(el))
  const idleQueue = []
  const cancelledIds = new Set()
  let nextIdleId = 1
  const loader = createChunkLoader({
    requireFn: () => ({}),
    documentRef: doc,
    globalRef,
    requestIdle: (fn) => {
      const id = nextIdleId++
      idleQueue.push({ id, fn })
      return id
    },
    cancelIdle: (id) => cancelledIds.add(id),
  })

  // Hidden document -> schedules nothing
  doc.hidden = true
  loader.scheduleIdlePrefetch(['shiki', 'katex'])
  check('idle-prefetch-skips-when-hidden', idleQueue.length === 0)

  // Visible -> loads sequentially, aborting second chunk when cancelled mid-flight
  doc.hidden = false
  loader.scheduleIdlePrefetch(['shiki', 'katex'])
  check('idle-prefetch-scheduled-one-callback', idleQueue.length === 1)
  const firstRun = idleQueue[0].fn()
  check('idle-prefetch-loads-shiki-first', appended.length === 1 && appended[0].src.includes('shiki.js'))

  // Cancel before shiki finishes -> katex must NOT load
  loader.cancelIdlePrefetch()
  globalRef.__fmChunks__ = { shiki: () => ({ ok: 1 }) }
  pending[0].onload()
  await firstRun
  check(
    'idle-prefetch-cancelled-skips-katex',
    appended.length === 1,
    appended.map((e) => e.src),
  )
}

// 5. Rejects unknown chunk name without touching DOM
{
  const { doc, appended } = createFakeDom()
  const loader = createChunkLoader({ requireFn: () => ({}), documentRef: doc, globalRef: {} })
  let threw = false
  try {
    await loader.loadChunk('../evil')
  } catch {
    threw = true
  }
  check('unknown-chunk-rejected-without-dom', threw && appended.length === 0)
}

// 6. Task 3: createMathEngine browser fallback -> async hydration -> subscriber notification
{
  let resolveChunk = null
  const loadedNames = []
  const fakeChunkLoader = {
    getLoaded: () => null,
    loadChunk: (name) => {
      loadedNames.push(name)
      return new Promise((resolve) => {
        resolveChunk = resolve
      })
    },
  }
  const mathEngine = createMathEngine({ chunkLoader: fakeChunkLoader })
  let notifyCount = 0
  const unsub = mathEngine.subscribe(() => {
    notifyCount += 1
  })

  // Explicit browser-mode call (disableSyncFallback: true) renders pending span and triggers katex chunk load
  const pendingHtml = renderMathToMathML('E=mc^2', { mathEngine, disableSyncFallback: true })
  check(
    'math-engine-pending-fallback',
    pendingHtml.includes('fm-math-pending') && pendingHtml.includes('E=mc^2'),
    pendingHtml,
  )
  check('math-engine-triggered-katex-chunk', loadedNames.length === 1 && loadedNames[0] === 'katex', loadedNames)
  check('math-engine-not-notified-before-load', notifyCount === 0)

  resolveChunk({
    katex: {
      renderToString: (src, opts) => `<math data-display="${opts.displayMode ? '1' : '0'}">${src}</math>`,
    },
  })
  await new Promise((r) => setTimeout(r, 5))
  check('math-engine-notifies-subscribers-once', notifyCount === 1, notifyCount)
  const hydratedHtml = renderMathToMathML('E=mc^2', { mathEngine, disableSyncFallback: true })
  check(
    'math-engine-renders-mathml-after-load',
    hydratedHtml.includes('<math') && hydratedHtml.includes('E=mc^2'),
    hydratedHtml,
  )
  unsub()
  mathEngine.dispose()
}

// 7. Task 3: createHighlighter({ chunkLoader }) loads shiki lazily only on first highlightCode call
{
  const loadCalls = []
  const fakeChunkLoader = {
    getLoaded: () => null,
    loadChunk: async (name) => {
      loadCalls.push(name)
      return {
        createShikiHighlighter: async () => ({
          codeToHtml: (code, opts) => `<pre data-lang="${opts.lang}">${code}</pre>`,
          codeToTokens: async () => ({ tokens: [[{ content: 'ok', color: '#fff' }]] }),
        }),
      }
    },
  }
  const hl = createHighlighter({ chunkLoader: fakeChunkLoader })
  check('highlighter-zero-chunk-load-at-creation', loadCalls.length === 0)
  const html = await hl.highlightCode('const x = 1', 'js')
  check('highlighter-lazy-loads-shiki-chunk', loadCalls.length === 1 && loadCalls[0] === 'shiki', loadCalls)
  check('highlighter-renders-from-chunk', html === '<pre data-lang="javascript">const x = 1</pre>', html)
  hl.dispose()
}

// 8. Review Fix #1: 1st-cycle revalidateChunks ETag seed + invalidation pub/sub + useChunk/shiki/katex reload
{
  const globalRef = {}
  let version = 1
  const { doc, appended } = createFakeDom((el) => {
    queueMicrotask(() => {
      const v = version
      globalRef.__fmChunks__ = globalRef.__fmChunks__ || {}
      globalRef.__fmChunks__.prism = () => ({ ver: v, PRISM_CSS: `.prism-v${v}{}` })
      globalRef.__fmChunks__.shiki = () => ({
        createShikiHighlighter: async () => ({
          codeToHtml: (code) => `<pre data-v="${v}">${code}</pre>`,
          codeToTokens: async () => ({ tokens: [[{ content: 'v' + v, color: '#fff' }]] }),
        }),
      })
      globalRef.__fmChunks__.katex = () => ({
        katex: { renderToString: (src) => `<math data-v="${v}">${src}</math>` },
      })
      el.onload()
    })
  })
  const etagsByChunk = { prism: 'W/"p-1"', shiki: 'W/"s-1"', katex: 'W/"k-1"' }
  const fetchFn = async (url) => {
    const match = /\/([a-z-]+)\.js/.exec(String(url))
    const name = match ? match[1] : ''
    return {
      ok: true,
      headers: { get: (k) => (String(k).toLowerCase() === 'etag' ? etagsByChunk[name] || '' : null) },
    }
  }
  const loader = createChunkLoader({ requireFn: () => ({}), documentRef: doc, globalRef, fetchFn })
  check('chunk-loader-exposes-subscribeInvalidation', typeof loader.subscribeInvalidation === 'function')

  // Load shiki, katex & prism (v1) -> baseline ETags should be seeded immediately
  const hl = createHighlighter({ chunkLoader: loader })
  const mathEngine = createMathEngine({ chunkLoader: loader })
  const htmlV1 = await hl.highlightCode('x', 'js')
  check('hotreload-shiki-v1', htmlV1 === '<pre data-v="1">x</pre>', htmlV1)
  await mathEngine.ensureLoaded()
  const mathV1 = renderMathToMathML('a+b', { mathEngine, disableSyncFallback: true })
  check('hotreload-katex-v1', mathV1 === '<math data-v="1">a+b</math>', mathV1)

  // Mount a fake React component using useChunk('prism')
  const h = (type, props, ...children) => ({ type, props: props || {}, children })
  const states = []
  const cleanups = []
  const prevDepsArr = []
  let hookIdx = 0
  const fakeReact = {
    useState(init) {
      const idx = hookIdx++
      if (!(idx in states)) states[idx] = typeof init === 'function' ? init() : init
      return [
        states[idx],
        (next) => {
          states[idx] = typeof next === 'function' ? next(states[idx]) : next
        },
      ]
    },
    useEffect(fn, deps) {
      const idx = hookIdx++
      const prev = prevDepsArr[idx]
      const changed = !prev || !deps || deps.length !== prev.length || deps.some((d, i) => d !== prev[i])
      if (changed) {
        if (typeof cleanups[idx] === 'function') cleanups[idx]()
        prevDepsArr[idx] = deps ? deps.slice() : null
        cleanups[idx] = fn()
      }
    },
  }
  const cssUpdates = []
  const shell = createLazyChunkShell({
    h,
    React: fakeReact,
    chunkLoader: loader,
    mountChunkStyle: (name, css) => cssUpdates.push({ name, css }),
  })
  const renderUse = () => {
    hookIdx = 0
    return shell.useChunk('prism', { enabled: true, cssKey: 'PRISM_CSS' })
  }
  renderUse()
  await new Promise((r) => setTimeout(r, 15))
  const mountedV1 = renderUse()
  check('hotreload-useChunk-v1-ready', mountedV1.status === 'ready' && mountedV1.mod.ver === 1, mountedV1)

  // Server rebuilds all three chunks -> VERY FIRST revalidateChunks() must detect and invalidate!
  const notified = []
  const unsubInv =
    typeof loader.subscribeInvalidation === 'function'
      ? loader.subscribeInvalidation((name) => notified.push(name))
      : () => {}
  version = 2
  etagsByChunk.prism = 'W/"p-2"'
  etagsByChunk.shiki = 'W/"s-2"'
  etagsByChunk.katex = 'W/"k-2"'
  const invalidated = await loader.revalidateChunks()
  check(
    'hotreload-first-revalidate-detects-all-rebuilt-chunks',
    invalidated.includes('prism') && invalidated.includes('shiki') && invalidated.includes('katex'),
    invalidated,
  )
  check(
    'hotreload-invalidation-subscribers-notified',
    notified.includes('prism') && notified.includes('shiki') && notified.includes('katex'),
    notified,
  )

  // Mounted useChunk('prism') should automatically re-load v2 and mount updated CSS
  renderUse()
  await new Promise((r) => setTimeout(r, 15))
  const mountedV2 = renderUse()
  check(
    'hotreload-useChunk-reloads-v2',
    mountedV2.status === 'ready' && mountedV2.mod && mountedV2.mod.ver === 2,
    mountedV2,
  )
  check(
    'hotreload-useChunk-mounts-v2-css',
    cssUpdates.some((u) => u.name === 'prism' && u.css === '.prism-v2{}'),
    cssUpdates,
  )

  // Shiki highlighter resets cached promise and picks up v2
  const htmlV2 = await hl.highlightCode('x', 'js')
  check('hotreload-shiki-reloads-v2', htmlV2 === '<pre data-v="2">x</pre>', htmlV2)

  // KaTeX engine resets cached instance and picks up v2
  await mathEngine.ensureLoaded()
  const mathV2 = renderMathToMathML('a+b', { mathEngine, disableSyncFallback: true })
  check('hotreload-katex-reloads-v2', mathV2 === '<math data-v="2">a+b</math>', mathV2)

  unsubInv()
  for (const c of cleanups) if (typeof c === 'function') c()
  hl.dispose()
  mathEngine.dispose()
  loader.dispose()
}

// 9. Review Fix #3: KaTeX hydration re-renders React.memo ConversationRow via mathReady prop
{
  const row = { key: 'm1', kind: 'assistant', text: 'Formula $E=mc^2$' }
  check(
    'row-memo-invalidates-on-mathReady-change',
    sameConversationRowProps({ row, sessionId: 's1', mathReady: 0 }, { row, sessionId: 's1', mathReady: 1 }) === false,
  )
  check(
    'row-memo-skips-when-mathReady-unchanged',
    sameConversationRowProps({ row, sessionId: 's1', mathReady: 1 }, { row, sessionId: 's1', mathReady: 1 }) === true,
  )
  const frameSrc = fs.readFileSync(path.join(pkgRoot, 'src', 'windows', 'frame.js'), 'utf8')
  const unitViewSrc = fs.readFileSync(path.join(pkgRoot, 'src', 'ai', 'unit-view.js'), 'utf8')
  const rowsViewSrc = fs.readFileSync(path.join(pkgRoot, 'src', 'ai', 'rows-view.js'), 'utf8')
  check('frame-threads-mathReady-to-AiUnitView', frameSrc.includes('mathReady:') && frameSrc.includes('_mathReady'))
  check('unit-view-threads-mathReady-to-ConversationRow', unitViewSrc.includes('mathReady'))
  check('rows-view-forwards-mathReady-to-nested-ConversationRow', rowsViewSrc.includes('mathReady: props.mathReady'))
}

// 10. Review Fix #4: LensRegistry subscribe + pre-registered built-in descriptors in app.js
{
  const reg = createLensRegistry()
  check('lens-registry-has-subscribe', typeof reg.subscribe === 'function')
  let events = 0
  const unsub =
    typeof reg.subscribe === 'function'
      ? reg.subscribe(() => {
          events += 1
        })
      : () => {}
  reg.register({ id: 'briefing', title: '目录简报', order: 10 })
  reg.unregister('briefing')
  check('lens-registry-notifies-on-register-and-unregister', events === 2, events)
  unsub()

  const appSrc = fs.readFileSync(path.join(pkgRoot, 'src', 'app.js'), 'utf8')
  check(
    'app-preregisters-builtin-prism-lenses',
    appSrc.includes('prismLensRegistry.register(DEFAULT_BRIEFING_LENS)') &&
      appSrc.includes('prismLensRegistry.register(DEFAULT_GAZETTE_LENS)'),
  )
}

if (failures.length > 0) {
  console.error('chunk-loader unit: ' + failures.length + ' failed')
  for (const failure of failures) console.error('  FAIL ' + failure)
  process.exit(1)
}
console.log('chunk-loader unit: ' + passed + ' checks passed')

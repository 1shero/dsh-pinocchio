// Regression tests for VirtualCode automatic line wrapping (CJK / fullwidth / CRLF / measured heights).
// Reproduces the bug where wrapped lines in large text/code previews were clipped by
// ASCII-only column estimation + hardcoded row height + `overflow: hidden`.
// Run: node test/virtual-code-wrap.unit.mjs
import assert from 'node:assert/strict'
import { createMarkdownView } from '../src/markdown/view.js'
import {
  CODE_CHAR_WIDTH,
  CODE_ROW,
  buildVirtualCodeLayout,
  captureScrollAnchor,
  computeVisibleRange,
  displayColumns,
  estimateLineHeight,
  estimateLineWidthPx,
  rebuildVirtualCodeOffsets,
  resolveAnchorScrollTop,
  splitVirtualLines,
} from '../src/markdown/virtual-code-layout.js'
import { AI_CSS } from '../src/ui/styles/ai.js'

const LINE_212 =
  '两个提刑司太监疾奔到精舍门口，挟着一阵风像两只大鸟跃进了精舍去扑拿杨金水，可跃起的身影还在空中便立刻知道犯了大忌——嘉靖两道目光怒恼地向他们射来！电光火石间，他们在空中瞥见杨金水并未犯驾，只是拼命地在砖地上碰头，这样在精舍跃扑过去便没了理由，反而犯了大不敬的规矩！亏得二人也是提刑司的高手，落下时同时把箕张在空中的十根爪子收了，双腿也同时一缩，扑跃抓人的姿态便变成了从空中跪下的姿态，砰的一声，两人四膝同时落地，跪在杨金水身后两侧，一边一个拽住了他的双臂向后拉起，杨金水的头拉离了地面，他们自己的头倒趴在了砖地上。'
const LINE_224 =
  '就这一个眼神，这一句悲悯，使黄锦压抑已久的泪水涌了出来，他立刻跪下了，磕了个头：“辜、辜负圣恩，老天爷在惩治他了……主子犯不着再为这样的奴才难过……”'
const LINE_226 =
  '嘉靖当然知道他们之间都有过命的交情，也知道这几个奴才再不争气，对自己还是铁忠的，黄锦这番哽咽的回话实是在替杨金水求情，想了想，说道：“天罚了，朕就不罚。叫这两个奴才立刻把他送到朝天观去，有蓝真人他们在，厉鬼也不敢再缠着他了。”'

function createFakeReact() {
  const states = []
  const refs = []
  const memos = []
  const effects = []
  const layoutEffects = []
  let sIdx = 0
  let rIdx = 0
  let mIdx = 0
  let eIdx = 0
  let lIdx = 0

  function depsChanged(prev, next) {
    if (!prev || !next || prev.length !== next.length) return true
    for (let i = 0; i < prev.length; i += 1) {
      if (!Object.is(prev[i], next[i])) return true
    }
    return false
  }

  const React = {
    useState(init) {
      const idx = sIdx++
      if (!(idx in states)) states[idx] = typeof init === 'function' ? init() : init
      const setState = (val) => {
        states[idx] = typeof val === 'function' ? val(states[idx]) : val
      }
      return [states[idx], setState]
    },
    useRef(init) {
      const idx = rIdx++
      if (!(idx in refs)) refs[idx] = { current: init }
      return refs[idx]
    },
    useMemo(fn, deps) {
      const idx = mIdx++
      const prev = memos[idx]
      if (!prev || depsChanged(prev.deps, deps)) {
        memos[idx] = { value: fn(), deps }
      }
      return memos[idx].value
    },
    useCallback(fn, deps) {
      return React.useMemo(() => fn, deps)
    },
    useEffect(fn, deps) {
      const idx = eIdx++
      const prev = effects[idx]
      if (!prev || depsChanged(prev.deps, deps)) {
        effects[idx] = { fn, deps, cleanup: prev ? prev.cleanup : null, pending: true }
      }
    },
    useLayoutEffect(fn, deps) {
      const idx = lIdx++
      const prev = layoutEffects[idx]
      if (!prev || depsChanged(prev.deps, deps)) {
        layoutEffects[idx] = { fn, deps, cleanup: prev ? prev.cleanup : null, pending: true }
      }
    },
  }

  function h(type, props, ...children) {
    return {
      type,
      props: props || {},
      children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false),
    }
  }

  function resetCursors() {
    sIdx = 0
    rIdx = 0
    mIdx = 0
    eIdx = 0
    lIdx = 0
  }

  function flush(list) {
    let ran = 0
    for (const entry of list) {
      if (!entry || !entry.pending) continue
      entry.pending = false
      if (typeof entry.cleanup === 'function') entry.cleanup()
      const nextCleanup = entry.fn()
      entry.cleanup = typeof nextCleanup === 'function' ? nextCleanup : null
      ran += 1
    }
    return ran
  }

  function renderComponent(Component, props) {
    resetCursors()
    return Component(props)
  }

  function resetAll() {
    states.length = 0
    refs.length = 0
    memos.length = 0
    effects.length = 0
    layoutEffects.length = 0
    resetCursors()
  }

  return {
    h,
    React,
    renderComponent,
    resetAll,
    flushLayoutEffects: () => flush(layoutEffects),
    flushEffects: () => flush(effects),
    cleanupAll() {
      for (const entry of layoutEffects.concat(effects)) {
        if (entry && typeof entry.cleanup === 'function') entry.cleanup()
      }
    },
  }
}

function findAll(node, pred, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const item of node) findAll(item, pred, out)
    return out
  }
  if (pred(node)) out.push(node)
  for (const child of Array.isArray(node.children) ? node.children : []) {
    findAll(child, pred, out)
  }
  return out
}

function textOf(node) {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (!node || typeof node !== 'object') return ''
  if (Array.isArray(node)) return node.map(textOf).join('')
  return (Array.isArray(node.children) ? node.children : []).map(textOf).join('')
}

function extractVirtualCode(harness) {
  const view = createMarkdownView({
    h: harness.h,
    React: harness.React,
    highlighter: { highlightCode: async () => null, lastHighlightError: () => '' },
  })
  const blockTree = harness.renderComponent(view.CodeBlock, {
    code: 'a\nb',
    lang: 'text',
    wrap: true,
    forceVirtual: true,
  })
  const vcNode = findAll(blockTree, (n) => typeof n.type === 'function')[0]
  assert.ok(vcNode && typeof vcNode.type === 'function', 'CodeBlock exposes VirtualCode child')
  return vcNode.type
}

function testCssDoesNotClipWrappedVirtualRows() {
  const match = AI_CSS.match(/\.fm-code-virtual-row-wrap\{[^}]*\}/)
  const wrapRule = match ? match[0] : ''
  assert.ok(wrapRule, 'AI_CSS defines .fm-code-virtual-row-wrap')
  assert.ok(!wrapRule.includes('overflow:hidden'), 'wrapped virtual rows must never clip overflow vertically')
  assert.ok(wrapRule.includes('position:static'), 'wrapped virtual rows flow naturally instead of absolute clipping')
  assert.ok(wrapRule.includes('height:auto'), 'wrapped virtual rows expand to natural wrapped height')
  assert.ok(wrapRule.includes('min-height:20px'), 'empty wrapped virtual rows keep one line height')
  assert.ok(AI_CSS.includes('.fm-code-virtual-spacer{'), 'AI_CSS styles virtual flow spacers')
}

function testPureLayoutEstimationAndReconciliation() {
  // 1. CRLF splitting strips trailing \r while keeping exact line counts.
  assert.deepEqual(splitVirtualLines('a\r\n\r\nb\nc'), ['a', '', 'b', 'c'])

  // 2. Display width counts ASCII=1, tab=4, zero-width=0, CJK/punctuation/emoji/Ext-B=2.
  assert.equal(displayColumns('hello'), 5)
  assert.equal(displayColumns('\tab'), 6)
  assert.equal(displayColumns('中文，。“”……——'), 20)
  assert.equal(displayColumns('🌊'), 2, 'surrogate pair emoji counts as 2 columns, not 1 or 4')
  assert.equal(displayColumns('𠀀'), 2, 'CJK Extension B surrogate pair counts as 2 columns')
  assert.equal(displayColumns('a\r\u200bb'), 2, 'CR and ZWSP contribute 0 columns')

  // 3. Pixel-width estimation for actual failing chapter lines at 735px container width
  //    (Windows Consolas ~6.32px ASCII, ~11.5px CJK).
  const metrics735 = { wrap: true, contentWidth: 735, asciiWidth: 6.32, wideWidth: 11.5, rowHeight: 20 }
  assert.equal(
    estimateLineHeight(LINE_224, metrics735),
    40,
    'Line 224 (75 CJK chars) must estimate 2 visual rows (40px), never 1 row (20px)',
  )
  assert.equal(estimateLineHeight(LINE_226, metrics735), 40, 'Line 226 (113 CJK chars) estimates 2 rows')
  assert.equal(
    estimateLineHeight(LINE_212, metrics735),
    100,
    'Line 212 (257 CJK chars) must estimate 5 visual rows (100px)',
  )
  assert.equal(estimateLineHeight('', metrics735), 20, 'empty line keeps 1 row height')
  assert.ok(
    estimateLineWidthPx(LINE_224, 6.32, 11.5) > 735,
    'Line 224 estimated pixel width exceeds 735px viewport width',
  )

  // 4. Layout build + O(N) measured-height reconciliation.
  const lines = [LINE_212, '', LINE_224, '', LINE_226]
  const base = buildVirtualCodeLayout(lines, metrics735)
  assert.deepEqual(base.offsets, [0, 100, 120, 160, 180, 220])
  assert.equal(base.total, 220)

  const measured = new Map([
    [0, 120], // e.g., Kinsoku punctuation pushed Line 212 to 6 visual rows
    [2, 60], // e.g., Line 224 wrapped onto 3 rows
  ])
  const reconciled = rebuildVirtualCodeOffsets(base, measured)
  assert.deepEqual(reconciled.offsets, [0, 120, 140, 200, 220, 260])
  assert.equal(reconciled.total, 260)

  // 5. Visible range clamps stale scrollTop when total shrinks after widening.
  const clamped = computeVisibleRange({
    offsets: base.offsets,
    lineCount: lines.length,
    scrollTop: 5000,
    viewportHeight: 120,
    overscanPx: 20,
  })
  assert.ok(clamped.start < lines.length && clamped.end === lines.length, 'clamps stale scrollTop to bottom rows')

  // 6. Scroll anchor round-trip across resize.
  const narrow = buildVirtualCodeLayout(lines, Object.assign({}, metrics735, { contentWidth: 400 }))
  const anchor = captureScrollAnchor(base.offsets, 130) // halfway through Line 224 (starts at 120, height 40 -> 0.25)
  assert.equal(anchor.index, 2)
  assert.ok(Math.abs(anchor.ratio - 0.25) < 0.001)
  const restored = resolveAnchorScrollTop(narrow.offsets, anchor)
  assert.ok(
    restored >= narrow.offsets[2] && restored <= narrow.offsets[3],
    'restored scrollTop stays inside anchored logical line after width resize',
  )
}

function testWrappedVirtualRowsFlowWithoutFixedHeightAndStripCr() {
  const rawCode = [LINE_212, '', LINE_224, '', LINE_226].join('\r\n')
  const props = {
    code: rawCode,
    lang: 'text',
    wrap: true,
    lineOffset: 212,
    scrollToLine: null,
    highlightRange: null,
  }

  const runHarness = createFakeReact()
  const VirtualCode = extractVirtualCode(runHarness)
  runHarness.resetAll()
  const tree = runHarness.renderComponent(VirtualCode, props)
  const inner = findAll(
    tree,
    (n) => n.props && String(n.props.className || '').includes('fm-code-virtual-inner-wrap'),
  )[0]
  assert.ok(inner, 'renders .fm-code-virtual-inner-wrap')
  assert.equal(
    inner.props.style && inner.props.style.height,
    undefined,
    'wrapped inner container must not clamp height via inline style',
  )

  const spacers = findAll(tree, (n) => n.props && String(n.props.className || '').includes('fm-code-virtual-spacer'))
  assert.equal(spacers.length, 2, 'wrapped virtual list renders top and bottom flow spacers')

  const rows = findAll(tree, (n) => n.props && String(n.props.className || '').includes('fm-code-virtual-row-wrap'))
  assert.equal(rows.length, 5, 'mounts all 5 lines of short virtual fixture')
  for (const row of rows) {
    assert.equal(row.props.style && row.props.style.height, undefined, 'wrapped row has no hardcoded inline height')
    assert.equal(row.props.style && row.props.style.top, undefined, 'wrapped row has no hardcoded inline top')
    assert.ok(!textOf(row).includes('\r'), 'CRLF trailing CR must be stripped from rendered virtual rows')
  }
  assert.equal(rows[0].props['data-line'], '212')
  assert.equal(rows[2].props['data-line'], '214')
  assert.equal(textOf(rows[2]), LINE_224)

  // Unwrapped mode keeps absolute positioning and computes wide CJK canvas width.
  const unwrappedHarness = createFakeReact()
  const UnwrappedVirtualCode = extractVirtualCode(unwrappedHarness)
  unwrappedHarness.resetAll()
  const unwrappedTree = unwrappedHarness.renderComponent(
    UnwrappedVirtualCode,
    Object.assign({}, props, { wrap: false }),
  )
  const unwrappedInner = findAll(
    unwrappedTree,
    (n) => n.props && String(n.props.className || '').includes('fm-code-virtual-inner'),
  )[0]
  assert.ok(unwrappedInner, 'renders .fm-code-virtual-inner in unwrapped mode')
  const widthPx = parseFloat(String((unwrappedInner.props.style && unwrappedInner.props.style.width) || '0'))
  assert.ok(
    widthPx >= displayColumns(LINE_212) * CODE_CHAR_WIDTH + 20,
    `unwrapped CJK inner width (${widthPx}px) must account for fullwidth glyphs`,
  )
}

function testDomHeightMeasurementScrollCompensationResizeAndSingleJump() {
  const h = createFakeReact()
  const VirtualCode = extractVirtualCode(h)
  h.resetAll()

  // Build 120 lines; lines at index 10 and index 50 will render taller in the mock DOM than estimated.
  const lines = Array.from({ length: 120 }, (_, i) => (i % 2 === 0 ? `第${i + 1}行正文。` : ''))
  const code = lines.join('\r\n')

  const listeners = new Map()
  const mockBox = {
    clientWidth: 755, // contentWidth = 735
    clientHeight: 200,
    scrollTop: 0,
    addEventListener(ev, fn) {
      listeners.set(ev, fn)
    },
    removeEventListener(ev) {
      listeners.delete(ev)
    },
  }

  let currentTree = null
  const customHeights = new Map([
    [10, 80], // 4 visual lines instead of estimated 20px
    [62, 100], // 5 visual lines instead of estimated 20px (stays unmounted until step 2 scroll-up)
  ])
  const mockInner = {
    querySelectorAll(selector) {
      if (selector !== '[data-vrow-idx]' || !currentTree) return []
      const rows = findAll(currentTree, (n) => n.props && n.props['data-vrow-idx'] !== undefined)
      return rows.map((row) => {
        const idx = Number(row.props['data-vrow-idx'])
        const h = customHeights.has(idx) ? customHeights.get(idx) : CODE_ROW
        return {
          getAttribute: (name) => (name === 'data-vrow-idx' ? String(idx) : null),
          getBoundingClientRect: () => ({ height: h }),
          offsetHeight: h,
        }
      })
    },
  }

  // Install stub ResizeObserver & rAF for deterministic synchronous execution.
  const origRO = globalThis.ResizeObserver
  const origRaf = globalThis.requestAnimationFrame
  const origCancelRaf = globalThis.cancelAnimationFrame
  let resizeCb = null
  globalThis.ResizeObserver = class FakeResizeObserver {
    constructor(cb) {
      resizeCb = cb
    }
    observe() {}
    disconnect() {
      resizeCb = null
    }
  }
  globalThis.requestAnimationFrame = (fn) => {
    fn()
    return 1
  }
  globalThis.cancelAnimationFrame = () => {}

  function mountAndSettle(props) {
    for (let pass = 0; pass < 6; pass += 1) {
      currentTree = h.renderComponent(VirtualCode, props)
      // Attach refs on first render just like React commits refs before useLayoutEffect.
      if (currentTree.props.ref) currentTree.props.ref.current = mockBox
      const innerNode = findAll(
        currentTree,
        (n) => n.props && String(n.props.className || '').includes('fm-code-virtual-inner'),
      )[0]
      if (innerNode && innerNode.props.ref) innerNode.props.ref.current = mockInner
      const ranLayout = h.flushLayoutEffects()
      const ranEff = h.flushEffects()
      if (ranLayout === 0 && ranEff === 0) break
    }
    return currentTree
  }

  try {
    const baseProps = {
      code,
      lang: 'text',
      wrap: true,
      lineOffset: 1,
      scrollToLine: null,
      highlightRange: null,
    }

    // 1. Initial mount at scrollTop=0: row 10 is mounted and measured as 80px (+60px over 20px estimate).
    mountAndSettle(baseProps)

    // Scroll down past row 10 (e.g., scrollTop = 700, overscan = 200 -> start > 10)
    // and verify topSpacer includes the EXACT measured 80px for row 10!
    mockBox.scrollTop = 700
    const onScroll = listeners.get('scroll')
    assert.equal(typeof onScroll, 'function', 'registers scroll listener on box')
    onScroll()
    const afterDown = mountAndSettle(baseProps)
    const downSpacers = findAll(
      afterDown,
      (n) => n.props && String(n.props.className || '').includes('fm-code-virtual-spacer'),
    )
    const downRows = findAll(afterDown, (n) => n.props && n.props['data-vrow-idx'] !== undefined)
    const firstDownIdx = Number(downRows[0].props['data-vrow-idx'])
    assert.ok(firstDownIdx > 10, `expected firstDownIdx (${firstDownIdx}) > 10 after scrolling down`)
    const expectedTopSpacer = firstDownIdx * CODE_ROW + (80 - CODE_ROW)
    assert.equal(
      downSpacers[0].props.style.height,
      expectedTopSpacer + 'px',
      'topSpacer reflects exact measured 80px height of unmounted row 10',
    )

    // 2. Scroll to line 85 via scrollToLine (row 62 is still unmounted/unmeasured), then scroll UP
    //    so row 62 mounts strictly above scrollTop -> scrollTop compensates by +80px (100 - 20)!
    const jumpProps = Object.assign({}, baseProps, { scrollToLine: { lineStart: 85, nonce: 1 } })
    mountAndSettle(jumpProps)
    const jumpedScrollTop = mockBox.scrollTop
    assert.ok(jumpedScrollTop > 1500, `scrollToLine jumped near line 85 (scrollTop=${jumpedScrollTop})`)

    // Verify user scrolling after jump is NOT yanked back by scrollToLine even when offsets update!
    // Row 62's estimated offset is 62 * 20 + 60 = 1300 (bottom 1320). At scrollTop = 1460 (overscan 200 -> 1260),
    // row 62 mounts strictly above viewport top (1320 <= 1460), measures 100px (+80px delta),
    // and compensates scrollTop synchronously to 1540 without re-triggering scrollToLine!
    mockBox.scrollTop = 1460
    listeners.get('scroll')()
    mountAndSettle(jumpProps)
    assert.equal(
      mockBox.scrollTop,
      1540,
      'mounting taller row strictly above scrollTop compensates scrollTop synchronously (+80px) without re-triggering scrollToLine',
    )

    // 3. ResizeObserver width change clears stale measurements and preserves anchor line.
    assert.equal(typeof resizeCb, 'function', 'registers ResizeObserver callback')
    mockBox.clientWidth = 420
    resizeCb()
    mountAndSettle(jumpProps)
    assert.ok(mockBox.scrollTop > 0, 'scroll position stays anchored near current line after width resize')
  } finally {
    h.cleanupAll()
    globalThis.ResizeObserver = origRO
    globalThis.requestAnimationFrame = origRaf
    globalThis.cancelAnimationFrame = origCancelRaf
  }
}

testCssDoesNotClipWrappedVirtualRows()
testPureLayoutEstimationAndReconciliation()
testWrappedVirtualRowsFlowWithoutFixedHeightAndStripCr()
testDomHeightMeasurementScrollCompensationResizeAndSingleJump()
console.log('[virtual-code-wrap] ok')

import { strict as assert } from 'node:assert'
import {
  DEFAULT_ROW_HEIGHT,
  MIN_THUMB_HEIGHT,
  VIRTUAL_THRESHOLD,
  computeRowWindow,
  estimateRowHeight,
  scrollbarThumb,
} from '../src/ai/row-virtualizer.js'
import { createAiUnitView } from '../src/ai/unit-view.js'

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
    throw new Error('FAILED: ' + label + '\n' + error.message)
  }
  console.log('  ok  ' + label)
}

const rows = Array.from({ length: 80 }, (_, index) => ({
  key: 'row-' + index,
  kind: index % 7 === 0 ? 'assistant' : 'notice',
}))
eq(estimateRowHeight({ kind: 'assistant' }), 120, 'assistant rows use their kind estimate')
eq(estimateRowHeight({ kind: 'unknown' }), DEFAULT_ROW_HEIGHT, 'unknown kinds use the default estimate')

const full = computeRowWindow({ rows: rows.slice(0, 10), scrollTop: 0, viewportHeight: 400 })
ok('short lists mount every row', full.virtualized === false && full.mounted.start === 0 && full.mounted.end === 10)
eq(full.spacer, { top: 0, bottom: 0 }, 'short lists have no spacers')

const heights = new Map(rows.map((row) => [row.key, row.kind === 'assistant' ? 120 : 24]))
const expectedHeight = (list) => list.reduce((sum, row) => sum + (row.kind === 'assistant' ? 120 : 24), 0)
const windowed = computeRowWindow({ rows, scrollTop: 24 * 20, viewportHeight: 240, heights })
ok(
  'long lists are virtualized',
  windowed.virtualized === true && windowed.mounted.end - windowed.mounted.start < rows.length,
)
ok(
  'the mounted range is bounded and non-empty',
  windowed.mounted.start > 0 && windowed.mounted.end > windowed.mounted.start && windowed.mounted.end < rows.length,
)
eq(
  windowed.spacer.top,
  expectedHeight(rows.slice(0, windowed.mounted.start)),
  'top spacer is the measured prefix height',
)
eq(windowed.totalHeight, expectedHeight(rows), 'measured heights win over estimates')

const measured = computeRowWindow({
  rows,
  scrollTop: 0,
  viewportHeight: 240,
  heights,
  forceFull: true,
})
ok('paging forceFull bypasses virtualization', measured.virtualized === false && measured.mounted.end === 80)

const first = computeRowWindow({ rows, scrollTop: 0, viewportHeight: 240 })
ok('unknown rows still mount a bounded range', first.virtualized === true && first.mounted.start === 0)
ok('threshold is stable', VIRTUAL_THRESHOLD === 30)
eq(
  computeRowWindow({ rows: [], scrollTop: 0, viewportHeight: 240 }).mounted,
  { start: 0, end: 0 },
  'empty lists are total',
)

// ---------------------------------------------------------------------------
// Scrollbar thumb geometry
// ---------------------------------------------------------------------------
// The thumb is derived from the real scroll range (spacers included), so the
// same viewport/scrollHeight pair always yields the same rail position.
const fullThumb = scrollbarThumb({ scrollTop: 0, scrollHeight: 400, viewportHeight: 400 })
eq(fullThumb, { height: 400, top: 0 }, 'content that fits gets a full-height thumb at the top')
eq(
  scrollbarThumb({ scrollTop: 0, scrollHeight: 0, viewportHeight: 400 }),
  fullThumb,
  'zero scrollHeight is treated as no overflow',
)
eq(scrollbarThumb({}), { height: 360, top: 0 }, 'zero/missing metrics default to the 360px viewport')
eq(
  scrollbarThumb({ scrollTop: 0, scrollHeight: 0, viewportHeight: 0 }),
  { height: 360, top: 0 },
  'a zero viewport height falls back to the default instead of dividing by zero',
)

const railThumb = scrollbarThumb({ scrollTop: 0, scrollHeight: 1000, viewportHeight: 400 })
eq(railThumb, { height: 160, top: 0 }, 'the thumb is the visible share of the scroll height')
eq(
  scrollbarThumb({ scrollTop: 300, scrollHeight: 1000, viewportHeight: 400 }).top,
  120,
  'scrolling halfway moves the thumb halfway across the rail',
)
eq(
  scrollbarThumb({ scrollTop: 600, scrollHeight: 1000, viewportHeight: 400 }),
  { height: 160, top: 240 },
  'scrolling to the bottom parks the thumb at the end of the rail',
)
eq(
  scrollbarThumb({ scrollTop: 9999, scrollHeight: 1000, viewportHeight: 400 }).top,
  240,
  'an out-of-range scrollTop stays inside the rail',
)
eq(
  scrollbarThumb({ scrollTop: -50, scrollHeight: 1000, viewportHeight: 400 }).top,
  0,
  'a negative scrollTop stays at the top',
)
eq(
  scrollbarThumb({ scrollTop: 0, scrollHeight: 1000000, viewportHeight: 400 }).height,
  MIN_THUMB_HEIGHT,
  'a very long transcript keeps the smallest draggable thumb',
)
eq(
  scrollbarThumb({ scrollTop: 'x', scrollHeight: NaN, viewportHeight: 'y' }),
  { height: 360, top: 0 },
  'malformed metrics normalize to a safe thumb',
)
ok('the minimum thumb height is 20px', MIN_THUMB_HEIGHT === 20)

// ---------------------------------------------------------------------------
// Bug 2 regressions: clamped scrollTop & zero-height folded rows
// ---------------------------------------------------------------------------
{
  const uniformRows = Array.from({ length: 60 }, (_, index) => ({
    key: 'u-' + index,
    kind: 'notice',
  }))
  const uniformHeights = new Map(uniformRows.map((row) => [row.key, 40]))
  // totalHeight = 60 * 40 = 2400; viewport = 360; stale scrollTop = 5000 (after widening)
  const shrunk = computeRowWindow({
    rows: uniformRows,
    scrollTop: 5000,
    viewportHeight: 360,
    heights: uniformHeights,
  })
  eq(shrunk.totalHeight, 2400, 'clamped shrink keeps totalHeight accurate')
  eq(shrunk.mounted.end, 60, 'clamped shrink mounts through the end of the transcript')
  ok(
    'clamped shrink mounts rows covering the full viewport (spacer.top <= totalHeight - viewport)',
    shrunk.spacer.top <= 2400 - 360 && shrunk.mounted.end - shrunk.mounted.start >= 9,
  )

  // Folded turn-process rows: 35 hidden process rows across turns + 5 visible answer rows
  const mixedRows = []
  for (let turn = 1; turn <= 5; turn += 1) {
    mixedRows.push({ key: 'tp-' + turn, kind: 'turn-process', turn })
    for (let step = 0; step < 7; step += 1) {
      mixedRows.push({ key: 'proc-' + turn + '-' + step, kind: 'process', turn })
    }
    mixedRows.push({
      key: 'ans-' + turn,
      kind: 'assistant',
      turn,
      blocks: [{ type: 'text', text: 'answer ' + turn }],
    })
  }
  const mixedHeights = new Map(
    mixedRows.map((row) => [row.key, row.kind === 'turn-process' ? 33 : row.kind === 'assistant' ? 80 : 120]),
  )
  const isHidden = (row) => row.kind === 'process'
  const foldedWindow = computeRowWindow({
    rows: mixedRows,
    scrollTop: 900,
    viewportHeight: 360,
    heights: mixedHeights,
    isRowHidden: isHidden,
  })
  const expectedVisibleTotal = 5 * (33 + 80) // 565
  eq(foldedWindow.totalHeight, expectedVisibleTotal, 'hidden folded rows contribute 0 height to totalHeight')
  const mountedVisible = mixedRows
    .slice(foldedWindow.mounted.start, foldedWindow.mounted.end)
    .filter((r) => !isHidden(r))
  ok(
    'folded window mounts visible rows covering the viewport instead of only hidden rows',
    mountedVisible.length >= 3 && foldedWindow.spacer.top <= expectedVisibleTotal - 360,
  )
}

// ---------------------------------------------------------------------------
// AiUnitView live width resize with folded turns & ResizeObserver
// ---------------------------------------------------------------------------
{
  const h = (type, props, ...children) => ({ type, props: props || {}, children: children.flat() })
  const makeFakeReact = () => {
    let idx = 0
    const states = []
    const refs = []
    let pendingEffects = []
    const api = {
      useState(initial) {
        const at = idx++
        if (!(at in states)) states[at] = typeof initial === 'function' ? initial() : initial
        return [
          states[at],
          (next) => {
            states[at] = typeof next === 'function' ? next(states[at]) : next
          },
        ]
      },
      useRef(initial) {
        const at = idx++
        if (!(at in refs)) refs[at] = { current: initial }
        return refs[at]
      },
      useMemo(factory) {
        return factory()
      },
      useCallback(fn) {
        return fn
      },
      useEffect(fn) {
        pendingEffects.push(fn)
      },
      useLayoutEffect(fn) {
        pendingEffects.push(fn)
      },
    }
    return {
      api,
      reset() {
        idx = 0
        pendingEffects = []
      },
      flushEffects() {
        const list = pendingEffects
        pendingEffects = []
        for (const fn of list) fn()
      },
    }
  }

  const fakeReact = makeFakeReact()
  const flowNodes = new Map()
  const origResizeObserver = globalThis.ResizeObserver
  const origRaf = globalThis.requestAnimationFrame
  let resizeCb = null
  globalThis.ResizeObserver = class {
    constructor(cb) {
      resizeCb = cb
    }
    observe() {}
    disconnect() {}
  }
  globalThis.requestAnimationFrame = (cb) => {
    cb()
    return 1
  }

  try {
    const Dummy = (props) => h('div', { className: 'dummy' }, props && props.row ? props.row.key : '')
    const { AiUnitView } = createAiUnitView({
      h,
      React: fakeReact.api,
      rowsView: {
        ConversationRow: Dummy,
        TurnTailRow: Dummy,
        ReasoningBlock: Dummy,
        RunningTail: Dummy,
        renderMarkdown: () => h('div', null, 'md'),
      },
      flowNodes,
      getDragSelection: () => [],
      setDropTarget: () => {},
      clearDropTarget: () => {},
      hideDropTip: () => {},
      references: { add: () => {} },
      focusWindowInput: () => {},
      setTip: () => {},
      baseName: () => 'Demo',
      loadEarlier: () => Promise.resolve(),
      forkAtMessage: () => Promise.resolve(),
      openInHost: () => {},
      stopWindow: () => {},
      scrollToEnd: () => {},
      withdrawQueued: () => Promise.resolve(),
      sendQueuedNow: () => Promise.resolve(),
      rpc: () => Promise.resolve({}),
      patchWindowAi: () => {},
    })

    // Build 12 completed turns (12 user + 12 tool + 12 assistant = 36 raw rows -> >40 derived rows with turn-process)
    const rawRows = []
    let seq = 1
    for (let turn = 1; turn <= 12; turn += 1) {
      rawRows.push({ kind: 'user', key: 'u-' + turn, seq: seq++, turn, text: 'question ' + turn, time: turn * 1000 })
      rawRows.push({
        kind: 'tool',
        key: 't-' + turn,
        seq: seq++,
        turn,
        toolName: 'read_file',
        status: 'ok',
        time: turn * 1000 + 100,
      })
      rawRows.push({
        kind: 'assistant',
        key: 'a-' + turn,
        seq: seq++,
        turn,
        blocks: [{ type: 'text', text: 'answer '.repeat(20) + turn }],
        time: turn * 1000 + 200,
      })
    }

    const flowNode = {
      scrollTop: 2200,
      clientHeight: 360,
      scrollHeight: 2800,
      clientWidth: 300,
      __fmScrollBound: false,
      addEventListener() {},
      querySelectorAll() {
        return lastVitems.map((vitem) => ({
          hidden: Boolean(vitem.props.hidden),
          getAttribute: (name) => (name === 'data-row-key' ? vitem.props['data-row-key'] : null),
          getBoundingClientRect: () => ({
            height: vitem.props.hidden ? 0 : Math.round(140 * (300 / flowNode.clientWidth)),
          }),
        }))
      },
    }

    let lastVitems = []
    const collectVitems = (node) => {
      if (!node || typeof node !== 'object') return
      if (node.props && node.props.className === 'fm-ai-vitem') lastVitems.push(node)
      for (const child of node.children || []) collectVitems(child)
    }

    const renderUnit = (panelWidth) => {
      fakeReact.reset()
      const tree = AiUnitView({
        win: {
          id: 'u-test',
          path: 'D:\\Demo',
          ai: {
            sessionId: 's-virt',
            busy: false,
            conv: { sessionId: 's-virt', rows: rawRows, changes: null },
          },
        },
        panelWidth,
        order: 0,
      })
      lastVitems = []
      collectVitems(tree)
      // Trigger bindFlow ref on the flow node
      const walk = (node) => {
        if (!node || typeof node !== 'object') return
        if (node.props && node.props.className === 'fm-ai-flow' && typeof node.props.ref === 'function') {
          node.props.ref(flowNode)
        }
        for (const child of node.children || []) walk(child)
      }
      walk(tree)
      fakeReact.flushEffects()
      return tree
    }

    renderUnit(300)
    renderUnit(300)
    const initialVisible = lastVitems.filter((v) => !v.props.hidden)
    ok('AiUnitView mounts visible rows initially', initialVisible.length > 0)

    // Simulate live drag widening flow from 300 -> 600 (props.panelWidth still 300 during drag!)
    flowNode.clientWidth = 600
    flowNode.scrollHeight = 1400
    // Keep scrollTop higher than new scrollHeight - clientHeight until ResizeObserver + layout settles
    resizeCb()
    renderUnit(300)
    // Simulate Chromium clamping flow.scrollTop to new scrollHeight - clientHeight
    flowNode.scrollTop = 1040
    renderUnit(300)

    const visibleAfterWiden = lastVitems.filter((v) => !v.props.hidden)
    ok('AiUnitView keeps visible rows mounted during live widen without going blank', visibleAfterWiden.length >= 3)
  } finally {
    globalThis.ResizeObserver = origResizeObserver
    globalThis.requestAnimationFrame = origRaf
  }
}

console.log('\nrow-virtualizer smoke: ' + checks + ' checks passed')

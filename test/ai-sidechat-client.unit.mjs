// Unit tests for Wave 2 Task 9: client sidechat filtering, float manager (max 3 / LRU / z-index),
// strict verbatim Markdown quoting, and second-input bubble (Top-3 empty history + hide on type + keyboard).
import assert from 'node:assert/strict'
import { createSessionMeta } from '../src/ai/sessions.js'
import { filterVisibleTabSessions } from '../src/ai/session-tabs.js'
import {
  SIDECHAT_MAX_FLOATS,
  SIDECHAT_Z_BASE,
  SIDECHAT_Z_MAX,
  openOrFocusFloat,
  focusFloat,
  closeFloatById,
  deriveSidechatBusyFromFrames,
  formatVerbatimQuote,
} from '../src/ai/sidechat-float.js'
import { createSidechatBubble, selectBubbleHistory, clampBubblePosition } from '../src/ai/sidechat-bubble.js'

function h(type, props, ...children) {
  const flat = []
  const push = (item) => {
    if (item === null || item === undefined || item === false || item === true) return
    if (Array.isArray(item)) {
      for (const c of item) push(c)
    } else flat.push(item)
  }
  for (const c of children) push(c)
  return { type, props: props || {}, children: flat }
}

function createStatefulReact() {
  const states = []
  const refs = []
  let sIdx = 0
  let rIdx = 0
  return {
    reset() {
      sIdx = 0
      rIdx = 0
    },
    useState(initial) {
      const i = sIdx++
      if (!(i in states)) {
        states[i] = typeof initial === 'function' ? initial() : initial
      }
      const setState = (next) => {
        states[i] = typeof next === 'function' ? next(states[i]) : next
      }
      return [states[i], setState]
    },
    useRef(initial) {
      const i = rIdx++
      if (!(i in refs)) refs[i] = { current: initial }
      return refs[i]
    },
    useEffect() {},
    useMemo(fn) {
      return fn()
    },
    useCallback(fn) {
      return fn
    },
  }
}

function findAll(node, pred, out = []) {
  if (!node || typeof node !== 'object') return out
  if (pred(node)) out.push(node)
  for (const child of node.children || []) findAll(child, pred, out)
  return out
}

function textOf(node) {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (!node || typeof node !== 'object') return ''
  return (node.children || []).map(textOf).join('')
}

function testClientSessionFiltersExcludeSidechatEverywhere() {
  const state = {
    sidechatSessionIds: ['sc-1', 'sc-arch'],
    archivedIds: ['arch-1', 'sc-arch'],
    pinnedIds: ['sc-1', 'main-1'],
    sessions: [
      { sessionId: 'main-1', cwd: 'D:/Repo', title: '主会话 1', updatedAt: 1000, origin: null },
      { sessionId: 'sc-1', cwd: 'D:/Repo', title: '顺便问活跃', updatedAt: 5000, origin: null },
      { sessionId: 'arch-1', cwd: 'D:/Repo', title: '已归档主会话', updatedAt: 2000, origin: null },
      { sessionId: 'sc-arch', cwd: 'D:/Repo', title: '顺便问已归档', updatedAt: 6000, origin: null },
      { sessionId: 'sub-1', cwd: 'D:/Repo', title: '子代理', updatedAt: 7000, origin: 'subagent' },
    ],
  }
  const samePath = (a, b) => String(a || '').toLowerCase() === String(b || '').toLowerCase()
  const isSubagentSession = (item) => Boolean(item && item.origin === 'subagent')
  const meta = createSessionMeta({
    getState: () => state,
    samePath,
    isSubagentSession,
  })

  const live = meta.folderSessions('D:/Repo', 'sc-1')
  assert.deepEqual(
    live.map((s) => s.sessionId),
    ['main-1'],
    'folderSessions excludes sidechat even if passed as keepId',
  )

  const archived = meta.archivedSessions('D:/Repo')
  assert.deepEqual(
    archived.map((s) => s.sessionId),
    ['arch-1'],
    'archivedSessions excludes sidechat',
  )

  assert.equal(meta.archivedIn('D:/Repo'), 1, 'archivedIn excludes archived sidechat')

  const everything = filterVisibleTabSessions(state.sessions, 'D:/Repo', {
    sidechatSessionIds: state.sidechatSessionIds,
    isSubagentSession,
    samePath,
  })
  assert.deepEqual(
    everything.map((s) => s.sessionId),
    ['main-1', 'arch-1'],
    'session-tabs everything list excludes sidechat everywhere',
  )
}

function testFloatManagerMax3SingletonAndLruSkipBusy() {
  assert.equal(SIDECHAT_MAX_FLOATS, 3)
  assert.equal(SIDECHAT_Z_BASE, 9640)
  assert.equal(SIDECHAT_Z_MAX, 9649)

  let clock = 1000
  const now = () => (clock += 10)
  let floats = []

  // Open 3 floats.
  let res = openOrFocusFloat(floats, { sessionId: 'sc-1', title: 'Q1', busy: false, hasPending: false }, { now })
  assert.equal(res.ok, true)
  floats = res.floats

  res = openOrFocusFloat(floats, { sessionId: 'sc-2', title: 'Q2', busy: false, hasPending: false }, { now })
  assert.equal(res.ok, true)
  floats = res.floats

  res = openOrFocusFloat(floats, { sessionId: 'sc-3', title: 'Q3', busy: false, hasPending: false }, { now })
  assert.equal(res.ok, true)
  floats = res.floats
  assert.equal(floats.length, 3)

  // Re-opening sc-1 focuses existing (no duplicate) and raises zIndex within 9640..9649.
  const prevZ1 = floats.find((f) => f.sessionId === 'sc-1').zIndex
  res = openOrFocusFloat(floats, { sessionId: 'sc-1', title: 'Q1' }, { now })
  assert.equal(res.ok, true)
  assert.equal(res.focusedExisting, true)
  assert.equal(res.floats.length, 3)
  floats = res.floats
  const nextZ1 = floats.find((f) => f.sessionId === 'sc-1').zIndex
  assert.ok(nextZ1 > prevZ1, 'refocusing sc-1 should raise its zIndex')
  for (const f of floats) {
    assert.ok(f.zIndex >= SIDECHAT_Z_BASE && f.zIndex <= SIDECHAT_Z_MAX, 'zIndex stays inside 9640..9649')
  }

  // Repeated focusing 25 times must still keep zIndex inside 9640..9649!
  for (let i = 0; i < 25; i += 1) {
    floats = focusFloat(floats, i % 2 === 0 ? 'sc-2' : 'sc-1', { now })
  }
  for (const f of floats) {
    assert.ok(f.zIndex >= SIDECHAT_Z_BASE && f.zIndex <= SIDECHAT_Z_MAX, 'zIndex never escapes 9640..9649')
  }

  // Mark oldest (sc-3) as busy, sc-2 as hasPending, sc-1 as idle -> opening sc-4 must skip busy/pending and evict sc-1!
  floats = [
    { sessionId: 'sc-3', title: 'Q3', busy: true, hasPending: false, lastInteractedAt: 100, zIndex: 9640 },
    { sessionId: 'sc-2', title: 'Q2', busy: false, hasPending: true, lastInteractedAt: 200, zIndex: 9641 },
    { sessionId: 'sc-1', title: 'Q1', busy: false, hasPending: false, lastInteractedAt: 300, zIndex: 9642 },
  ]
  res = openOrFocusFloat(floats, { sessionId: 'sc-4', title: 'Q4', busy: false, hasPending: false }, { now })
  assert.equal(res.ok, true)
  assert.equal(res.evicted && res.evicted.sessionId, 'sc-1', 'must skip busy and pending floats when evicting LRU')
  assert.deepEqual(res.floats.map((f) => f.sessionId).sort(), ['sc-2', 'sc-3', 'sc-4'])

  // When ALL 3 floats are busy or hasPending, opening 4th blocks with reason 'all-busy' and evicts none!
  const allBusy = [
    { sessionId: 'sc-1', busy: true, hasPending: false, lastInteractedAt: 100, zIndex: 9640 },
    { sessionId: 'sc-2', busy: false, hasPending: true, lastInteractedAt: 200, zIndex: 9641 },
    { sessionId: 'sc-3', busy: true, hasPending: true, lastInteractedAt: 300, zIndex: 9642 },
  ]
  const blocked = openOrFocusFloat(allBusy, { sessionId: 'sc-5', title: 'Q5' }, { now })
  assert.equal(blocked.ok, false)
  assert.equal(blocked.reason, 'all-busy')
  assert.equal(blocked.evicted, undefined)
  assert.deepEqual(
    blocked.floats.map((f) => f.sessionId),
    ['sc-1', 'sc-2', 'sc-3'],
  )

  // closeFloatById removes the target float cleanly.
  const afterClose = closeFloatById(allBusy, 'sc-2')
  assert.deepEqual(
    afterClose.map((f) => f.sessionId),
    ['sc-1', 'sc-3'],
  )

  // C3 regression: sequential busy state derivation across snapshots and mixed batches.
  assert.equal(
    deriveSidechatBusyFromFrames(true, { live: null, activeTurn: 0 }, [{ type: 'snapshot', records: [] }]),
    false,
    'snapshot of already-finished turn clears initialBusy',
  )
  assert.equal(
    deriveSidechatBusyFromFrames(false, { live: null, activeTurn: 2 }, [{ type: 'snapshot', records: [] }]),
    true,
    'snapshot of mid-tool turn (activeTurn > 0) sets busy true',
  )
  assert.equal(
    deriveSidechatBusyFromFrames(true, { live: null, activeTurn: 2 }, [
      { type: 'event', event: { type: 'turn/end' } },
      { type: 'event', event: { type: 'turn/start' } },
    ]),
    true,
    'mixed [turn/end, turn/start] batch keeps busy true',
  )
  assert.equal(
    deriveSidechatBusyFromFrames(false, { live: null, activeTurn: 0 }, [
      { type: 'event', event: { type: 'turn/start' } },
      { type: 'event', event: { type: 'turn/end' } },
    ]),
    false,
    'mixed [turn/start, turn/end] batch settles to busy false',
  )
}

function testVerbatimQuotePreservesEveryCharacter() {
  const raw = '## 结论  \n第一行保留尾随空格   \n\n```js\nconst x = 1 + 2;  \n```\n> 原有引用\t含制表符'
  const quoted = formatVerbatimQuote(raw)
  const expected = [
    '> ## 结论  ',
    '> 第一行保留尾随空格   ',
    '> ',
    '> ```js',
    '> const x = 1 + 2;  ',
    '> ```',
    '> > 原有引用\t含制表符',
  ].join('\n')
  assert.equal(quoted, expected, 'every line prefixed with "> ", zero chars altered or stripped')
  // Round-trip verification: removing leading "> " recovers exact original string!
  const roundTrip = quoted
    .split('\n')
    .map((line) => (line.startsWith('> ') ? line.slice(2) : line))
    .join('\n')
  assert.equal(roundTrip, raw)
  assert.equal(formatVerbatimQuote(''), '')
}

function testSidechatBubbleEmptyTop3AndHideOnType() {
  const history = [
    { sessionId: 'sc-old', title: '最旧提问', lastActiveAt: 1000 },
    { sessionId: 'sc-newest', title: '最新提问', lastActiveAt: 5000 },
    { sessionId: 'sc-mid', title: '中间提问', lastActiveAt: 3000 },
    { sessionId: 'sc-second', title: '次新提问', lastActiveAt: 4000 },
    { sessionId: 'sc-older', title: '很旧提问', lastActiveAt: 2000 },
  ]
  const top3 = selectBubbleHistory(history, 3)
  assert.deepEqual(
    top3.map((s) => s.sessionId),
    ['sc-newest', 'sc-second', 'sc-mid'],
  )

  const clamped = clampBubblePosition(
    { left: 10, top: 20, width: 80, height: 24 },
    { width: 800, height: 600 },
    { width: 348, height: 220 },
  )
  assert.ok(clamped.left >= 12 && clamped.top >= 12)

  const React = createStatefulReact()
  const { SidechatBubble } = createSidechatBubble({ h, React })
  const events = { submitted: [], selected: [], closed: 0 }

  const renderBubble = () => {
    React.reset()
    return SidechatBubble({
      bubble: {
        winId: 'w-1',
        parentSessionId: 'p-1',
        parentTitle: '主会话',
        atSeq: 12,
        turn: 3,
        anchorRect: { left: 200, top: 400, width: 80, height: 24 },
        history,
      },
      onSubmit: (txt) => events.submitted.push(txt),
      onSelectHistory: (rec) => events.selected.push(rec.sessionId),
      onClose: () => {
        events.closed += 1
      },
    })
  }

  // 1. Initial empty input renders Top 3 history items sorted by lastActiveAt DESC.
  let tree = renderBubble()
  let items = findAll(tree, (n) => n.props && n.props.role === 'option')
  assert.equal(items.length, 3, 'renders Top 3 recent sidechats when input is empty')
  assert.deepEqual(
    items.map((n) => {
      const titleNode = findAll(n, (c) => c.props && c.props.className === 'fm-sidechat-bubble-item-title')[0]
      return textOf(titleNode).trim()
    }),
    ['最新提问', '次新提问', '中间提问'],
  )

  // 2. ArrowDown + Enter selects the highlighted Top-1 history item!
  let textarea = findAll(tree, (n) => n.type === 'textarea')[0]
  assert.ok(textarea, 'bubble has textarea')
  let prevented = false
  textarea.props.onKeyDown({
    key: 'ArrowDown',
    preventDefault: () => {
      prevented = true
    },
  })
  assert.equal(prevented, true)
  tree = renderBubble()
  textarea = findAll(tree, (n) => n.type === 'textarea')[0]
  textarea.props.onKeyDown({
    key: 'Enter',
    shiftKey: false,
    preventDefault: () => {},
  })
  assert.deepEqual(events.selected, ['sc-newest'], 'ArrowDown + Enter resumes top history item')

  // 3. Typing 1 character hides the history list IMMEDIATELY!
  textarea.props.onChange({ target: { value: '为' } })
  tree = renderBubble()
  items = findAll(tree, (n) => n.props && n.props.role === 'option')
  assert.equal(items.length, 0, 'typing any character hides history list immediately')

  // 4. Enter submits non-empty prompt; Shift+Enter does not submit.
  textarea = findAll(tree, (n) => n.type === 'textarea')[0]
  textarea.props.onKeyDown({ key: 'Enter', shiftKey: true, preventDefault: () => {} })
  assert.deepEqual(events.submitted, [], 'Shift+Enter does not submit')
  textarea.props.onKeyDown({ key: 'Enter', shiftKey: false, preventDefault: () => {} })
  assert.deepEqual(events.submitted, ['为'], 'Enter submits trimmed prompt')

  // 5. Escape closes bubble.
  textarea.props.onKeyDown({ key: 'Escape', preventDefault: () => {} })
  assert.equal(events.closed, 1, 'Escape closes bubble')
}

testClientSessionFiltersExcludeSidechatEverywhere()
testFloatManagerMax3SingletonAndLruSkipBusy()
testVerbatimQuotePreservesEveryCharacter()
testSidechatBubbleEmptyTop3AndHideOnType()
console.log('ai-sidechat-client.unit: 4/4 passed')

import assert from 'node:assert/strict'
import { createConversationReducer, earliestTurnOf } from '../src/ai/conversation.js'
import { createPolling } from '../src/ai/polling.js'
import { createSessionActions } from '../src/ai/session-actions.js'
import { createAiUnitView } from '../src/ai/unit-view.js'

const h = (type, props, ...children) => ({
  type,
  props: Object.assign({}, props || {}, {
    children: children.length <= 1 ? children[0] : children,
  }),
})

function makeHookReact() {
  const states = []
  const refs = []
  const memos = []
  const callbacks = []
  const effects = []
  let sIdx = 0
  let rIdx = 0
  let mIdx = 0
  let cIdx = 0
  let eIdx = 0

  function depsChanged(prev, next) {
    if (!prev || !next || prev.length !== next.length) return true
    for (let i = 0; i < prev.length; i += 1) {
      if (!Object.is(prev[i], next[i])) return true
    }
    return false
  }

  return {
    reset() {
      sIdx = 0
      rIdx = 0
      mIdx = 0
      cIdx = 0
      eIdx = 0
    },
    flushEffects() {
      for (const slot of effects) {
        if (slot && slot.dirty) {
          slot.dirty = false
          if (typeof slot.cleanup === 'function') slot.cleanup()
          slot.cleanup = slot.fn()
        }
      }
    },
    api: {
      createElement: h,
      Fragment: Symbol.for('react.fragment'),
      useState(init) {
        const i = sIdx++
        if (i >= states.length) states.push(typeof init === 'function' ? init() : init)
        const setState = (val) => {
          states[i] = typeof val === 'function' ? val(states[i]) : val
        }
        return [states[i], setState]
      },
      useRef(init) {
        const i = rIdx++
        if (i >= refs.length) refs.push({ current: init })
        return refs[i]
      },
      useMemo(fn, deps) {
        const i = mIdx++
        if (i >= memos.length || depsChanged(memos[i].deps, deps)) {
          memos[i] = { value: fn(), deps }
        }
        return memos[i].value
      },
      useCallback(fn, deps) {
        const i = cIdx++
        if (i >= callbacks.length || depsChanged(callbacks[i].deps, deps)) {
          callbacks[i] = { value: fn, deps }
        }
        return callbacks[i].value
      },
      useEffect(fn, deps) {
        const i = eIdx++
        if (i >= effects.length || depsChanged(effects[i].deps, deps)) {
          effects[i] = {
            fn,
            deps,
            dirty: true,
            cleanup: effects[i] ? effects[i].cleanup : null,
          }
        }
      },
      useLayoutEffect() {},
    },
  }
}

function walkTree(node, out = []) {
  if (!node) return out
  if (Array.isArray(node)) {
    for (const item of node) walkTree(item, out)
    return out
  }
  if (typeof node === 'object') {
    out.push(node)
    if (node.props && node.props.children !== undefined) walkTree(node.props.children, out)
  }
  return out
}

function findAll(tree, pred) {
  return walkTree(tree).filter((n) => n && typeof n === 'object' && pred(n))
}

function hasClass(node, cls) {
  return Boolean(
    node && node.props && typeof node.props.className === 'string' && node.props.className.split(/\s+/).includes(cls),
  )
}

function makeTurnRecords(turn, baseSeq, label) {
  return [
    { event: { type: 'turn/start', seq: baseSeq, time: baseSeq * 1000, data: { turn } } },
    {
      event: {
        type: 'user/message',
        seq: baseSeq + 1,
        time: baseSeq * 1000 + 10,
        data: { source: { kind: 'user' }, content: [{ type: 'text', text: `问题 ${label}` }] },
      },
    },
    {
      event: {
        type: 'assistant/message',
        seq: baseSeq + 2,
        time: baseSeq * 1000 + 20,
        data: {
          turn,
          message: { role: 'assistant', content: [{ type: 'text', text: `回答 ${label}` }] },
        },
      },
    },
    {
      event: { type: 'turn/end', seq: baseSeq + 3, time: baseSeq * 1000 + 30, data: { turn, reason: { kind: 'ok' } } },
    },
  ]
}

const reducer = createConversationReducer({ trace: () => {}, build: 'test' })

// ---------------------------------------------------------------------------
// Case 1: conversation reducer earliestSeq & mid-session snapshot hasMore
// ---------------------------------------------------------------------------
{
  const conv = reducer.createConversation('s-49')
  reducer.applyFrame(conv, {
    type: 'snapshot',
    cursor: 1500,
    hasMore: false,
    records: makeTurnRecords(42, 1380, '材料表与相变守恒'),
  })
  assert.equal(conv.earliestSeq, 1380, 'earliestSeq captures turn/start seq before user/assistant rows')
  assert.equal(earliestTurnOf(conv), 42)
  assert.equal(
    conv.hasMore,
    true,
    'mid-session snapshot (minTurn > 1) must report hasMore=true even if frame omitted/false',
  )

  const fresh = reducer.createConversation('s-1')
  reducer.applyFrame(fresh, {
    type: 'snapshot',
    cursor: 10,
    hasMore: false,
    records: makeTurnRecords(1, 1, '首轮'),
  })
  assert.equal(fresh.earliestSeq, 1)
  assert.equal(fresh.hasMore, false, 'turn-1 snapshot with hasMore=false stays false')

  const empty = reducer.createConversation('s-empty')
  reducer.applyFrame(empty, { type: 'snapshot', cursor: 0, hasMore: false, records: [] })
  assert.equal(empty.hasMore, false, 'empty snapshot stays false')
}

// ---------------------------------------------------------------------------
// Case 2: polling seedHistory sets hasMore & reconnect snapshot preserves history
// ---------------------------------------------------------------------------
{
  const convCache = new Map()
  const win = {
    id: 'u1',
    ai: { sessionId: 's-49', following: true, busy: false, cursor: 0, conv: reducer.createConversation('s-49') },
  }
  const rpcCalls = []
  const polling = createPolling({
    getState: () => ({ windows: [win] }),
    rpc: async (action, payload) => {
      rpcCalls.push({ action, payload })
      if (action === 'sessionEvents') {
        return { hasMore: true, records: makeTurnRecords(44, 1420, '相变') }
      }
      if (action === 'sessionDrain') {
        return {
          reset: true,
          cursor: 1500,
          frames: [{ type: 'snapshot', cursor: 1500, hasMore: true, records: makeTurnRecords(44, 1420, '相变') }],
        }
      }
      return {}
    },
    windowById: (id) => (id === 'u1' ? win : null),
    patchWindow: () => {},
    patchWindowAi: (_id, patch) => Object.assign(win.ai, patch),
    applyEvent: reducer.applyEvent,
    applyFrame: reducer.applyFrame,
    createConversation: reducer.createConversation,
    convCache,
    syncSessionOptions: async () => {},
    scrollFlowToEnd: () => {},
    loadSessions: async () => {},
    describeError: (e) => String(e),
  })

  await polling.seed('u1', 's-49')
  assert.equal(win.ai.conv.hasMore, true, 'seedHistory must propagate hasMore=true from sessionEvents')
  assert.equal(win.ai.conv.earliestSeq, 1420, 'seedHistory must record earliestSeq')

  // Simulate loadEarlier having loaded turn #1..#43 (earliestSeq=1, historyExhausted=true).
  const fullConv = reducer.createConversation('s-49')
  for (const rec of makeTurnRecords(1, 1, '逆向勘察').concat(makeTurnRecords(44, 1420, '相变'))) {
    reducer.applyEvent(fullConv, rec.event)
  }
  fullConv.cursor = 1500
  fullConv.hasMore = false
  fullConv.historyExhausted = true
  win.ai.conv = fullConv
  win.ai.cursor = 1500

  // Late seedHistory after snapshot cursor > 0 must be a no-op.
  const rowsBeforeLateSeed = win.ai.conv.rows.length
  await polling.seed('u1', 's-49')
  assert.equal(win.ai.conv.rows.length, rowsBeforeLateSeed, 'late seedHistory after snapshot must not mutate conv')

  // Reconnect snapshot via drain must preserve already-loaded turn #1 rows!
  await polling.drain('u1')
  assert.ok(
    win.ai.conv.rows.some((r) => r && r.turn === 1),
    'reconnect snapshot must preserve earlier loaded turns instead of wiping back to tail 200',
  )
  assert.equal(win.ai.conv.earliestSeq, 1)
  assert.equal(win.ai.conv.hasMore, false)
  assert.equal(win.ai.conv.historyExhausted, true)
  polling.dispose()
}

// ---------------------------------------------------------------------------
// Case 3: session-actions.loadEarlier background paging, tool-only pages & fallback
// ---------------------------------------------------------------------------
{
  const conv = reducer.createConversation('s-49')
  reducer.applyFrame(conv, {
    type: 'snapshot',
    cursor: 1500,
    hasMore: true,
    records: makeTurnRecords(42, 1380, '材料表与相变守恒'),
  })
  const win = { id: 'u1', ai: { sessionId: 's-49', conv } }
  const convCache = new Map()
  const rpcLog = []

  const actions = createSessionActions({
    getState: () => ({ windows: [win] }),
    rpc: async (action, payload) => {
      rpcLog.push({ action, payload })
      if (payload.beforeSeq === 1380) {
        // Tool-only page (no user/assistant row seqs!) — earliestSeq MUST still advance to 900.
        return {
          hasMore: true,
          records: [
            {
              event: {
                type: 'tool/call',
                seq: 900,
                data: { turn: 41, callId: 'c-900', name: 'read', arguments: '{}' },
              },
            },
            {
              event: {
                type: 'tool/result',
                seq: 901,
                data: {
                  turn: 41,
                  message: { role: 'tool', toolCallId: 'c-900', content: [{ type: 'text', text: 'ok' }] },
                },
              },
            },
          ],
        }
      }
      if (payload.beforeSeq === 900) {
        return {
          hasMore: false,
          records: makeTurnRecords(1, 1, 'DF 逆向勘察与计划'),
        }
      }
      return { hasMore: false, records: [] }
    },
    windowById: () => win,
    patchWindow: () => {},
    patchWindowAi: (_id, patch) => Object.assign(win.ai, patch),
    createConversation: reducer.createConversation,
    applyEvent: reducer.applyEvent,
    convCache,
    polling: { start: () => {}, stop: () => {} },
    viewState: { setFlowPinned: () => {} },
    sessionMeta: new Map(),
    samePath: (a, b) => a === b,
    loadSessions: async () => {},
    loadWorkspaces: async () => {},
    isDeletedWorkspacePath: () => false,
    debugLog: () => {},
    describeError: (e) => String(e),
    setTip: () => {},
    flowNodes: new Map(),
  })

  const p1 = await actions.loadEarlier('u1', { background: true })
  assert.equal(rpcLog[0].payload.maxMessages, 2000, 'background loadEarlier must use maxMessages=2000')
  assert.equal(rpcLog[0].payload.turnWindow, undefined, 'background loadEarlier must omit turnWindow')
  assert.equal(p1.ok, true)
  assert.equal(p1.hasMore, true)
  assert.equal(p1.oldestSeq, 900, 'earliestSeq advances cleanly across tool-only page')
  assert.equal(win.ai.conv.earliestSeq, 900)
  assert.equal(convCache.get('s-49'), win.ai.conv, 'convCache must stay synced with patched conv')

  const p2 = await actions.loadEarlier('u1', { background: true })
  assert.equal(rpcLog[1].payload.beforeSeq, 900, 'second page uses updated earliestSeq=900 instead of stalling at 1380')
  assert.equal(p2.ok, true)
  assert.equal(p2.hasMore, false)
  assert.equal(p2.oldestSeq, 1)
  assert.equal(win.ai.conv.historyExhausted, true)
  assert.ok(
    win.ai.conv.rows.some((r) => r && r.turn === 1),
    'turn #1 is now loaded',
  )

  // Manual loadEarlier fallback when turnWindow returns empty on mid-session conv.
  const convFallback = reducer.createConversation('s-fb')
  reducer.applyFrame(convFallback, {
    type: 'snapshot',
    cursor: 800,
    hasMore: true,
    records: makeTurnRecords(10, 500, '第十轮'),
  })
  const winFb = { id: 'u-fb', ai: { sessionId: 's-fb', conv: convFallback } }
  const fbCalls = []
  const actionsFb = createSessionActions({
    getState: () => ({ windows: [winFb] }),
    rpc: async (_action, payload) => {
      fbCalls.push(payload)
      if (payload.turnWindow) return { hasMore: false, records: [] }
      return { hasMore: false, records: makeTurnRecords(1, 1, '首轮') }
    },
    windowById: () => winFb,
    patchWindow: () => {},
    patchWindowAi: (_id, patch) => Object.assign(winFb.ai, patch),
    createConversation: reducer.createConversation,
    applyEvent: reducer.applyEvent,
    convCache: new Map(),
    polling: { start: () => {}, stop: () => {} },
    viewState: { setFlowPinned: () => {} },
    sessionMeta: new Map(),
    samePath: (a, b) => a === b,
    loadSessions: async () => {},
    loadWorkspaces: async () => {},
    isDeletedWorkspacePath: () => false,
    debugLog: () => {},
    describeError: (e) => String(e),
    setTip: () => {},
    flowNodes: new Map(),
  })
  const fbRes = await actionsFb.loadEarlier('u-fb')
  assert.equal(
    fbCalls.length,
    2,
    'manual loadEarlier retries once without turnWindow if mid-session page came back empty',
  )
  assert.equal(fbCalls[1].turnWindow, undefined)
  assert.equal(fbRes.ok, true)
  assert.equal(fbRes.oldestSeq, 1)
  assert.equal(winFb.ai.conv.historyExhausted, true)
}

// ---------------------------------------------------------------------------
// Case 4: Bug 1 & Bug 2 end-to-end in AiUnitView (Waterfall off + Timeline auto-sync)
// ---------------------------------------------------------------------------
{
  const react = makeHookReact()
  let chaptersEnabled = false
  let timelinePropsSeen = null
  const loadCalls = []

  const conv = reducer.createConversation('s-df')
  for (const rec of makeTurnRecords(42, 1380, '材料表与相变守恒')) reducer.applyEvent(conv, rec.event)
  // Deliberately simulate stale/false conv.hasMore while earliest loaded turn is #42!
  conv.hasMore = false
  conv.historyExhausted = false

  const win = {
    id: 'u-df',
    path: 'D:\\workspace-study',
    ai: { sessionId: 's-df', busy: false, loading: false, conv },
  }

  const fakePhaseClient = {
    subscribe: () => () => {},
    hydrate: async () => {},
    getSessionState: () => ({
      phases: [
        {
          phaseId: 'ph-01',
          ordinal: 1,
          title18: 'DF 逆向勘察与计划',
          type: 'research',
          startTurn: 1,
          endTurn: 4,
          startSeq: 1,
          endSeq: 40,
          loaded: false,
        },
      ],
      organizeJob: null,
    }),
  }

  const loadEarlier = async (id, opts) => {
    loadCalls.push({ id, opts })
    const older = reducer.createConversation('s-df')
    for (const rec of makeTurnRecords(1, 1, 'DF 逆向勘察与计划')) reducer.applyEvent(older, rec.event)
    win.ai.conv = Object.assign({}, win.ai.conv, {
      rows: older.rows.concat(win.ai.conv.rows),
      turns: Object.assign({}, older.turns, win.ai.conv.turns),
      earliestSeq: 1,
      hasMore: false,
      historyExhausted: true,
    })
    return { ok: true, hasMore: false, oldestSeq: 1, added: older.rows.length }
  }

  const FakeTimeline = () => null
  const { AiUnitView } = createAiUnitView({
    h,
    React: react.api,
    rowsView: {
      ConversationRow: () => null,
      RunningTail: () => null,
      TurnTailBar: () => null,
      renderPhaseHeaderRow: () => null,
      renderPhaseFooterRow: () => null,
      renderPhaseCollapsedRow: () => null,
      renderPhaseInlineConfirmRow: () => null,
    },
    TimelineView: FakeTimeline,
    flowNodes: new Map(),
    scrollMemory: new Map(),
    rpc: async () => ({}),
    patchWindowAi: () => {},
    phaseClient: fakePhaseClient,
    getSettings: () => ({ ai: { panelPhaseChaptersEnabled: chaptersEnabled } }),
    getDragSelection: () => [],
    setDropTarget: () => {},
    clearDropTarget: () => {},
    hideDropTip: () => {},
    references: { add: () => {} },
    focusWindowInput: () => {},
    setTip: () => {},
    baseName: (p) => p,
    loadEarlier,
  })

  // Bug 1: Waterfall with background full-history preload hides manual .fm-ai-load-earlier button cleanly
  react.reset()
  const waterfallTree = AiUnitView({ win, isActiveUnit: true })
  react.flushEffects()
  assert.equal(
    findAll(waterfallTree, (n) => hasClass(n, 'fm-ai-load-earlier')).length,
    0,
    'Waterfall must NOT render manual .fm-ai-load-earlier button when background full-history preload handles history seamlessly',
  )

  // Bug 2: Enable phase chapters and toggle Timeline -> auto-sync must fire even when conv.hasMore was false!
  chaptersEnabled = true
  const timelineBtn = findAll(
    waterfallTree,
    (n) => n.type === 'button' && n.props && n.props['data-ai-action'] === 'timeline-mode',
  )[0]
  assert.ok(timelineBtn, 'timeline toggle button present')
  timelineBtn.props.onClick()

  react.reset()
  AiUnitView({ win, isActiveUnit: true })
  react.flushEffects()
  await new Promise((r) => setTimeout(r, 10))

  assert.equal(loadCalls.length, 1, 'Bug 2: entering Timeline must auto-invoke background loadEarlier')
  assert.deepEqual(loadCalls[0], { id: 'u-df', opts: { background: true } })

  // Re-render Timeline after auto-sync populated turn #1: TimelineView now sees turn #1 and hasMore=false!
  react.reset()
  const tlTree = AiUnitView({ win, isActiveUnit: true })
  react.flushEffects()
  const tlNode = findAll(tlTree, (n) => n.type === FakeTimeline)[0]
  timelinePropsSeen = tlNode ? tlNode.props : null
  assert.ok(timelinePropsSeen, 'TimelineView rendered')
  assert.equal(timelinePropsSeen.hasMore, false, 'hasMore clears once historyExhausted=true')
  assert.ok(
    timelinePropsSeen.turns.some((t) => t && t.turn === 1),
    'TimelineView receives loaded turn #1 so chapter 01 can expand and edit',
  )

  // Switch back to Waterfall: once turn #1 is loaded & exhausted, 加载更早 button disappears cleanly.
  timelineBtn.props.onClick()
  react.reset()
  const waterfallAfter = AiUnitView({ win, isActiveUnit: true })
  assert.equal(
    findAll(waterfallAfter, (n) => hasClass(n, 'fm-ai-load-earlier')).length,
    0,
    '加载更早 button hides cleanly once history is fully loaded',
  )
}

console.log('ai-history-pagination.unit.mjs PASS (4 cases)')

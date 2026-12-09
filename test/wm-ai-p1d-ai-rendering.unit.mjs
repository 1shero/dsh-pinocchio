/**
 * Stage 2 (P1 Wave 2B-2b) AI rendering, virtualizer, row ordering, reply notifier,
 * turn search, phase client/editor/controller, sidechat float & interaction history tests.
 *
 * Run with: `node test/wm-ai-p1d-ai-rendering.unit.mjs`
 */
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import path from 'node:path'

import { createProcessFollowState, stepProcessScroll } from '../src/ai/group-body.js'
import { createAiInteractionHistory, AI_HISTORY_STORAGE_KEY } from '../src/ai/interaction-history.js'
import { applyTurnTails } from '../src/ai/native-rows.js'
import { createPhaseClient } from '../src/ai/phase-client.js'
import { createPhaseEditDraft, splitDraftAfter, splitDraftOpenTail } from '../src/ai/phase-editor.js'
import { bindPhaseUnitHandlers } from '../src/ai/phase-unit-controller.js'
import { collectViewedSessionIds, isOrdinaryUserSession } from '../src/ai/reply-notifier.js'
import { computeAlignedScrollTop } from '../src/ai/row-virtualizer.js'
import { chronologicalRows } from '../src/ai/rows.js'
import { createSidechatEntryButton } from '../src/ai/sidechat-entry.js'
import { clampFloatBounds, openOrFocusFloat } from '../src/ai/sidechat-float-model.js'
import { createSidechatFloatLayer } from '../src/ai/sidechat-float.js'
import { createTurnSearchBar } from '../src/ai/turn-search.js'
import { createWindowViewState } from '../src/windows/view-state.js'

const REPO_ROOT = path.resolve(import.meta.dirname, '..')

function h(type, props, ...children) {
  return {
    type,
    props: props || {},
    children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false),
  }
}

function collectVnodes(node, pred, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const child of node) collectVnodes(child, pred, out)
    return out
  }
  if (pred(node)) out.push(node)
  if (node.children) collectVnodes(node.children, pred, out)
  return out
}

function makeHookReact() {
  const states = []
  const refs = []
  const effects = []
  let sIdx = 0
  let rIdx = 0
  let eIdx = 0

  function depsChanged(prev, next) {
    if (!prev || !next || prev.length !== next.length) return true
    for (let i = 0; i < prev.length; i += 1) {
      if (!Object.is(prev[i], next[i])) return true
    }
    return false
  }

  return {
    api: {
      Fragment: 'fragment',
      memo: (fn) => fn,
      useState(init) {
        const i = sIdx++
        if (i >= states.length) states.push(typeof init === 'function' ? init() : init)
        const set = (next) => {
          states[i] = typeof next === 'function' ? next(states[i]) : next
        }
        return [states[i], set]
      },
      useRef(init) {
        const i = rIdx++
        if (i >= refs.length) refs.push({ current: init })
        return refs[i]
      },
      useEffect(fn, deps) {
        const i = eIdx++
        const prev = effects[i]
        if (!prev || depsChanged(prev.deps, deps)) {
          effects[i] = { fn, deps, cleanup: prev ? prev.cleanup : null, dirty: true }
        }
      },
      useMemo: (fn) => fn(),
      useCallback: (fn) => fn,
    },
    render(fn, props) {
      sIdx = 0
      rIdx = 0
      eIdx = 0
      const tree = fn(props)
      for (const slot of effects) {
        if (slot && slot.dirty) {
          slot.dirty = false
          if (typeof slot.cleanup === 'function') slot.cleanup()
          slot.cleanup = slot.fn()
        }
      }
      return tree
    },
    unmount() {
      for (const slot of effects) {
        if (slot && typeof slot.cleanup === 'function') slot.cleanup()
      }
    },
  }
}

const cases = []
function test(name, fn) {
  cases.push({ name, fn })
}

test('group-body: stepProcessScroll smooth-scroll ticks preserve following while scroll-up pauses', () => {
  const follow = createProcessFollowState({ live: true })
  stepProcessScroll(follow, { scrollTop: 0, clientHeight: 400, scrollHeight: 800 }, 'open')
  assert.equal(follow.following, true)

  // Content grows to scrollHeight=1100 (floor=700)
  const resize = stepProcessScroll(follow, { scrollTop: 400, clientHeight: 400, scrollHeight: 1100 }, 'resize')
  assert.equal(resize.behavior, 'smooth')
  assert.equal(resize.scrollTo, 700)

  // Intermediate browser smooth-scroll frames [480, 560] stay in smoothRange and keep following=true
  const mid1 = stepProcessScroll(follow, { scrollTop: 480, clientHeight: 400, scrollHeight: 1100 }, 'scroll')
  assert.equal(mid1.following, true)
  const mid2 = stepProcessScroll(follow, { scrollTop: 560, clientHeight: 400, scrollHeight: 1100 }, 'scroll')
  assert.equal(mid2.following, true)

  // Reader scrolling upward outside smoothRange pauses auto-follow
  const up = stepProcessScroll(follow, { scrollTop: 220, clientHeight: 400, scrollHeight: 1100 }, 'scroll')
  assert.equal(up.following, false)
})

test('native-rows: tool/process-only turn emits turn-tail when changes/commits exist', () => {
  const rows = [
    { kind: 'user', key: 'u1', turn: 1, seq: 1, text: 'run' },
    {
      kind: 'tool',
      key: 'tool:1',
      turn: 1,
      seq: 2,
      name: 'write_file',
      arguments: { path: 'a.js', content: 'console.log(1)\n' },
      status: 'done',
    },
  ]
  const res = applyTurnTails(rows, {
    source: rows,
    changes: { 1: 42 },
  })
  assert.ok(res.tails.length >= 1, 'tool-only turn with file change should emit a turn-tail row')
  assert.equal(res.rows[res.rows.length - 1].kind, 'turn-tail')
})

test('rows.js: chronologicalRows produces a strictly transitive total order across all permutations', () => {
  const items = [
    { kind: 'assistant', key: 't2', turn: 2, time: 100, seq: 10 },
    { kind: 'notice', key: 'mid', turn: 0, time: 150, seq: 15 },
    { kind: 'assistant', key: 't1', turn: 1, time: 200, seq: 20 },
  ]
  const perms = [
    [items[0], items[1], items[2]],
    [items[0], items[2], items[1]],
    [items[1], items[0], items[2]],
    [items[1], items[2], items[0]],
    [items[2], items[0], items[1]],
    [items[2], items[1], items[0]],
  ]
  const baseline = chronologicalRows(perms[0]).map((r) => r.key)
  for (const perm of perms) {
    const out = chronologicalRows(perm).map((r) => r.key)
    assert.deepEqual(out, baseline, 'all 6 permutations must converge to identical total order')
  }
})

test('row-virtualizer: computeAlignedScrollTop honors safeTop for align=start', () => {
  const top = computeAlignedScrollTop({
    currentTop: 100,
    flowTop: 200,
    flowHeight: 500,
    targetTop: 400,
    targetHeight: 60,
    align: 'start',
    safeTop: 54,
    maxScrollTop: 1000,
  })
  // currentTop(100) + relTop(400-200=200) - idealRelTop(54) = 246
  assert.equal(top, 246)
})

test('view-state & unit-view: forced scrollToEnd clears unpinned scrollMemory + lifecycle guards', async () => {
  const vs = createWindowViewState()
  const node = {
    isConnected: true,
    scrollTop: 50,
    scrollHeight: 900,
    clientHeight: 400,
    addEventListener() {},
    removeEventListener() {},
  }
  vs.flowNodes.set('w1', node)
  vs.scrollMemory.set('ai|w1|s1', { top: 50, pinned: false })
  vs.scrollToEnd('w1', true)
  assert.equal(vs.scrollMemory.get('ai|w1|s1').pinned, true, 'forced scrollToEnd resets stale unpinned scrollMemory')

  const src = await fsp.readFile(path.join(REPO_ROOT, 'src', 'ai', 'unit-view.js'), 'utf8')
  assert.match(src, /cancelAnimationFrame\(frameRef\.current\)/, 'bindFlow(null) cancels frameRef')
  assert.match(src, /old\.__fmScrollBound\s*=\s*false/, 'bindFlow(null) resets __fmScrollBound')
  assert.match(src, /thumbDragCleanupRef/, 'dragThumb tracks cleanup ref for unmount')
  assert.match(src, /decoratedRowMemoRef/, 'decoratedFlowRows uses dedicated reconcileRows memo')
  assert.match(
    src,
    /effectiveCompactMode,\s*[\r\n]+\s*foldLongUserPref,\s*[\r\n]+\s*pureFloatMode,\s*[\r\n]+\s*forkAtSeq/,
    'userDisplayByKey tracks effectiveCompactMode/pureFloatMode/forkAtSeq',
  )
})

test('reply-notifier: internal workspace/toaster-runs/supervisor-router paths filtered and minimized windows skipped', () => {
  assert.equal(isOrdinaryUserSession({ sessionId: 's1', cwd: 'D:/dsh/internal-workspace/a' }), false)
  assert.equal(isOrdinaryUserSession({ sessionId: 's2', cwd: 'D:/dsh/toaster-runs/run-1' }), false)
  assert.equal(isOrdinaryUserSession({ sessionId: 's3', cwd: 'D:/dsh/supervisor-router' }), false)
  assert.equal(isOrdinaryUserSession({ sessionId: 's4', cwd: 'D:/projects/app' }), true)

  const viewed = collectViewedSessionIds({
    state: {
      managerOpen: false,
      windows: [
        { id: 'w-min', minimized: true },
        { id: 'w-vis', minimized: false },
      ],
    },
    panelRuntime: {
      stateWindow: () => ({ panels: { ai: { hidden: false } } }),
      activeSessionOf: (id) => (id === 'w-min' ? 's-min' : 's-vis'),
      unitsOfWindow: (id) => [{ sessionId: id === 'w-min' ? 's-min' : 's-vis', visible: true }],
    },
  })
  assert.equal(viewed.has('s-min'), false, 'minimized windows must not mark session viewed')
  assert.equal(viewed.has('s-vis'), true)
})

test('turn-search: session switch preserves background completion while explicit cancel discards late results', async () => {
  const hook = makeHookReact()
  const searchStateBySession = new Map([
    [
      's1',
      {
        query: '',
        aiOpen: true,
        aiPrompt: 'find a',
        aiState: { loading: false, query: '', mode: '', matches: [], error: '', cached: false },
      },
    ],
    [
      's2',
      {
        query: '',
        aiOpen: false,
        aiPrompt: '',
        aiState: { loading: false, query: '', mode: '', matches: [], error: '', cached: false },
      },
    ],
  ])
  const turnSummaryClient = {
    getSearchState: (sid) =>
      searchStateBySession.get(sid) || {
        query: '',
        aiOpen: false,
        aiPrompt: '',
        aiState: { loading: false, query: '', mode: '', matches: [], error: '', cached: false },
      },
    setSearchState: (sid, patch) => {
      const cur = searchStateBySession.get(sid) || {}
      searchStateBySession.set(sid, Object.assign({}, cur, patch))
    },
    subscribeSearch: () => () => {},
  }
  let resolveSearch = null
  const { TurnSearchBar } = createTurnSearchBar({
    h,
    React: hook.api,
    primitives: {},
    rpc: async (method) => {
      if (method === 'aiTurnSearch') {
        return new Promise((r) => {
          resolveSearch = r
        })
      }
      return { items: [] }
    },
  })

  let tree = hook.render(TurnSearchBar, { sessionId: 's1', turns: [{ turn: 1, seq: 1 }], turnSummaryClient })
  const runBtn = collectVnodes(tree, (n) => n.props && n.props.className === 'fm-ai-search-ai-run')[0]
  const pSearch = runBtn.props.onClick()
  assert.equal(searchStateBySession.get('s1').aiState.loading, true)

  // Switch to s2 while s1's search is in-flight
  tree = hook.render(TurnSearchBar, { sessionId: 's2', turns: [{ turn: 1, seq: 1 }], turnSummaryClient })
  resolveSearch({ ok: true, mode: 'ai', matches: [{ turn: 1, reason: 'hit' }] })
  await pSearch
  assert.equal(
    searchStateBySession.get('s1').aiState.loading,
    false,
    'switching away must still let s1 search settle loading=false',
  )
  assert.equal(searchStateBySession.get('s1').aiState.matches.length, 1)

  // Now explicitly cancel while a search on s2 is in-flight, even after unmount
  tree = hook.render(TurnSearchBar, { sessionId: 's2', turns: [{ turn: 1, seq: 1 }], turnSummaryClient })
  const aiToggle = collectVnodes(
    tree,
    (n) => n.props && typeof n.props.className === 'string' && n.props.className.includes('fm-ai-search-ai-btn'),
  )[0]
  aiToggle.props.onClick()
  tree = hook.render(TurnSearchBar, { sessionId: 's2', turns: [{ turn: 1, seq: 1 }], turnSummaryClient })
  const input2 = collectVnodes(tree, (n) => n.props && n.props.className === 'fm-ai-search-ai-input')[0]
  input2.props.onChange({ target: { value: 'find b' } })
  tree = hook.render(TurnSearchBar, { sessionId: 's2', turns: [{ turn: 1, seq: 1 }], turnSummaryClient })
  const runBtn2 = collectVnodes(tree, (n) => n.props && n.props.className === 'fm-ai-search-ai-run')[0]
  const cancelBtn2 = collectVnodes(tree, (n) => n.props && n.props['data-ai-search-close'] === '1')[0]
  const pCancelled = runBtn2.props.onClick()
  cancelBtn2.props.onClick()
  hook.unmount()
  resolveSearch({ ok: true, mode: 'ai', matches: [{ turn: 1, reason: 'stale' }] })
  await pCancelled
  assert.equal(
    searchStateBySession.get('s2').aiState.matches.length,
    0,
    'explicit cancel discards late search even if unmounted',
  )
})

test('phase-client, sidechat-entry, phase-unit-controller & phase-editor: pollGen, anchors, commit wait & unique ids', async () => {
  // 1. pollGen invalidation on cancelOrganize & cached anchors reuse
  let hydrateAnchors = null
  const pc = createPhaseClient({
    pollIntervalMs: 10,
    rpc: async (method, req) => {
      if (method === 'aiPhaseGet') {
        hydrateAnchors = req.loadedTurnAnchors
        return { ok: true, phases: [], rejections: [] }
      }
      if (method === 'aiPhaseOrganizeHistory') {
        return { ok: true, job: { status: 'running', stageLabel: 'run' } }
      }
      if (method === 'aiPhaseOrganizeStatus') {
        await new Promise((r) => setTimeout(r, 30))
        return { ok: true, job: { status: 'done', addedCount: 2, includePhases: true } }
      }
      return { ok: true }
    },
  })
  const sampleAnchors = [{ seq: 10, startSeq: 10, endSeq: 12, answerHash: 'h' }]
  await pc.hydrate('s1', sampleAnchors)
  hydrateAnchors = null

  const { PhaseIncrementalButton } = createSidechatEntryButton({ h })
  const btn = PhaseIncrementalButton({ activeSessionId: 's1', phaseClient: pc, loadedTurnAnchors: sampleAnchors })
  btn.props.onClick({ stopPropagation() {} })
  await new Promise((r) => setTimeout(r, 15))
  // Cancel mid-poll -> pollGen invalidates in-flight status poll before hydrate
  await pc.cancelOrganize('s1')
  await new Promise((r) => setTimeout(r, 40))
  assert.equal(hydrateAnchors, null, 'cancelled organize poll must not trigger late hydrate')

  // ensureChapterLoaded respects hasMore:false
  let loads = 0
  const loadedOk = await pc.ensureChapterLoaded({
    sessionId: 's1',
    targetStartSeq: 2,
    getLoadedMinSeq: () => 50,
    loadEarlier: async () => {
      loads += 1
      return { ok: true, hasMore: false, oldestSeq: 40, added: 1 }
    },
  })
  assert.equal(loadedOk, false)
  assert.equal(loads, 1)
  pc.dispose()

  // jumpToTurn waits a tick when added>0 before React updates turnsRef
  const turnsRef = { current: [{ turn: 10, seq: 100, anchorKey: 'a10' }] }
  const jumped = []
  const ctrl = bindPhaseUnitHandlers(
    {},
    {
      win: { id: 'w1' },
      sessionId: 's1',
      enabled: true,
      collapsedIds: new Set(),
      allCollapsed: false,
      closedPhases: [],
      phases: [],
      turns: turnsRef.current,
      minTurn: 10,
      maxTurn: 10,
      hasEarlier: true,
      refs: [
        { current: null },
        { current: [] },
        { current: { map: new Map() } },
        { current: null },
        { current: 's1' },
        { current: 100 },
        { current: 100 },
        turnsRef,
      ],
      actions: [
        () => {},
        () => {},
        (k, opts) => jumped.push({ k, opts }),
        () => 1,
        () => [],
        async () => {
          setTimeout(() => {
            turnsRef.current = [{ turn: 2, seq: 20, anchorKey: 'a2' }].concat(turnsRef.current)
          }, 0)
          return { ok: true, hasMore: false, oldestSeq: 20, added: 1 }
        },
        () => {},
      ],
      setters: [() => {}, () => {}, () => {}, () => {}, () => {}, () => {}, () => {}],
    },
  )
  await ctrl.jumpToTurn(2)
  assert.equal(jumped.length, 1)
  assert.equal(jumped[0].k, 'a2')

  // phase-editor unique ids across re-splits
  const draft = createPhaseEditDraft([{ phaseId: 'ph-1', ordinal: 1, startTurn: 1, endTurn: 5, loaded: true }])
  const existingConflict = createPhaseEditDraft([
    { phaseId: 'ph-1', ordinal: 1, startTurn: 1, endTurn: 5, loaded: true },
    { phaseId: 'ph-split-2-5', ordinal: 2, startTurn: 6, endTurn: 8, loaded: true },
  ])
  const split = splitDraftAfter(existingConflict, 2)
  assert.equal(split.phases[1].phaseId, 'ph-split-2-5-2')
  const tailSplit = splitDraftOpenTail(
    createPhaseEditDraft([
      { phaseId: 'ph-1', ordinal: 1, startTurn: 1, endTurn: 5, loaded: true },
      { phaseId: 'ph-tail-6-8', ordinal: 2, startTurn: 1, endTurn: 5, loaded: true },
    ]),
    8,
    1,
    10,
  )
  assert.equal(tailSplit.phases[2].phaseId, 'ph-tail-6-8-2')
})

test('sidechat-float & app.js: LRU skips promoting/ai.sending/ai.pending, bounds clamp & shield wiring', async () => {
  const floats = [
    { sessionId: 'sc1', lastInteractedAt: 1, zIndex: 9640, promoting: true },
    { sessionId: 'sc2', lastInteractedAt: 2, zIndex: 9641, ai: { sending: true } },
    { sessionId: 'sc3', lastInteractedAt: 3, zIndex: 9642, ai: { pending: [{ id: 'p1' }] } },
  ]
  const blocked = openOrFocusFloat(floats, { sessionId: 'sc4' })
  assert.equal(blocked.ok, false)
  assert.equal(blocked.reason, 'all-busy')

  const clamped = clampFloatBounds({ left: 1200, top: 750, width: 1500, height: 900 }, 1000, 600)
  assert.ok(clamped.width <= 984 && clamped.height <= 552 && clamped.left <= 880 && clamped.top <= 540)

  const appSrc = await fsp.readFile(path.join(REPO_ROOT, 'src', 'app.js'), 'utf8')
  const layerIdx = appSrc.indexOf('function ensureRealSidechatFloatLayer')
  assert.ok(layerIdx >= 0)
  assert.match(appSrc.slice(layerIdx, layerIdx + 1200), /shield:\s*dragShield/)

  const floatSrc = await fsp.readFile(path.join(REPO_ROOT, 'src', 'ai', 'sidechat-float.js'), 'utf8')
  assert.match(floatSrc, /shield\.show\(\)/)
  assert.match(floatSrc, /window\.addEventListener\(['"]blur['"],\s*finish\)/)
})

test('interaction-history: hydrateFromSql keeps in-memory startup items & retries on migrate failure', async () => {
  const store = new Map()
  store.set(AI_HISTORY_STORAGE_KEY, JSON.stringify([{ id: 'leg-1', title: 'Legacy', resolvedAt: 10 }]))
  const fakeStorage = {
    getItem: (k) => store.get(k) || null,
    removeItem: (k) => store.delete(k),
  }
  const st = {
    aiInteractionHistory: [{ id: 'boot-1', title: 'Startup', resolvedAt: 50 }],
  }
  const ih = createAiInteractionHistory({
    getState: () => st,
    patch: (next) => Object.assign(st, next),
    getStorage: () => fakeStorage,
    rpc: async () => ({ ok: false }),
  })
  const merged = await ih.hydrateFromSql([{ id: 'sql-1', title: 'Sql', resolvedAt: 30 }])
  assert.deepEqual(
    merged.map((x) => x.id),
    ['boot-1', 'sql-1', 'leg-1'],
    'hydrateFromSql merges startup, SQL and legacy items cleanly',
  )
  assert.ok(store.has(AI_HISTORY_STORAGE_KEY), 'failed notifInteractionSave preserves legacy localStorage')
})

let passed = 0
for (const entry of cases) {
  await entry.fn()
  passed += 1
  console.log('  PASS  ' + entry.name)
}
console.log(`\n[wm-ai-p1d-ai-rendering.unit] PASS ${passed}/${cases.length} cases`)

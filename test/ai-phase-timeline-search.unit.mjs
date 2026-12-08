// Unit tests for Wave 1.5 Timeline chapter tree / video-editor track & Search phase pills.
import assert from 'node:assert/strict'
import { createTimelineView } from '../src/ai/timeline-view.js'
import { createTurnSearchBar } from '../src/ai/turn-search.js'

let passed = 0
const failures = []

function run(name, fn) {
  try {
    fn()
    passed += 1
  } catch (error) {
    failures.push(`${name}: ${error && error.stack ? error.stack : String(error)}`)
  }
}

const h = (type, props, ...children) => ({
  type,
  props: props || {},
  children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false),
})

function makeReactStub() {
  const states = []
  const refs = []
  const effectDeps = []
  const pendingEffects = []
  let idx = 0
  let refIdx = 0
  let effIdx = 0
  return {
    begin() {
      idx = 0
      refIdx = 0
      effIdx = 0
      pendingEffects.length = 0
    },
    flushEffects() {
      const list = pendingEffects.splice(0, pendingEffects.length)
      for (const fn of list) fn()
    },
    useState(init) {
      const i = idx++
      if (i >= states.length) states.push(typeof init === 'function' ? init() : init)
      const setter = (next) => {
        states[i] = typeof next === 'function' ? next(states[i]) : next
      }
      return [states[i], setter]
    },
    useRef(init) {
      const i = refIdx++
      if (i >= refs.length) refs.push({ current: init })
      return refs[i]
    },
    useEffect(fn, deps) {
      const i = effIdx++
      const prev = effectDeps[i]
      const changed =
        prev === undefined ||
        !Array.isArray(deps) ||
        prev.length !== deps.length ||
        deps.some((d, k) => !Object.is(d, prev[k]))
      effectDeps[i] = Array.isArray(deps) ? deps.slice() : null
      if (changed && typeof fn === 'function') pendingEffects.push(fn)
    },
  }
}

function findAll(node, pred, out = []) {
  if (!node || typeof node !== 'object') return out
  if (pred(node)) out.push(node)
  for (const c of node.children || []) findAll(c, pred, out)
  return out
}

const sampleTurns = [
  {
    turn: 6,
    seq: 60,
    userExcerpt: '实现引擎',
    title22: '完成阶段引擎',
    fullText: '完整引擎实现',
    changedCount: 2,
    added: 50,
    deleted: 10,
  },
  {
    turn: 7,
    seq: 70,
    userExcerpt: '修复边界',
    title22: '',
    fullText: '## 边界修复\n已定位越界问题并补齐回归单测，保障连续性护栏。',
    changedCount: 1,
    added: 12,
    deleted: 4,
  },
  {
    turn: 8,
    seq: 80,
    userExcerpt: '新话题开始',
    title22: '',
    fullText: '开始讨论全新桌面动效优化方案与弹簧参数。',
    changedCount: 0,
    added: 0,
    deleted: 0,
  },
]

const samplePhases = [
  {
    phaseId: 'ph-1',
    ordinal: 1,
    startTurn: 1,
    endTurn: 5,
    startSeq: 10,
    endSeq: 50,
    phaseType: 'research',
    title18: '调研视口竞态',
    status: 'done',
    oneLine36: '明确移除视口懒压',
    recap200: '完整调研结论。',
    titleManual: false,
    boundaryLocked: false,
    frozen: true,
    loaded: false,
    inherited: false,
  },
  {
    phaseId: 'ph-2',
    ordinal: 2,
    startTurn: 6,
    endTurn: 7,
    startSeq: 60,
    endSeq: 70,
    phaseType: 'implement',
    title18: '实现阶段引擎',
    status: 'done',
    oneLine36: '完成主逻辑与单测',
    recap200: '实现阶段引擎全部逻辑并测试通过。',
    titleManual: true,
    boundaryLocked: true,
    frozen: true,
    loaded: true,
    inherited: false,
  },
]

run(
  'TimelineView phaseChaptersEnabled=false renders flat Wave 1 list with 22-char fallback and zero chapter chrome',
  () => {
    const React = makeReactStub()
    const { TimelineView } = createTimelineView({ h, React })
    React.begin()
    const tree = TimelineView({
      turns: sampleTurns,
      phases: samplePhases,
      phaseChaptersEnabled: false,
      totalTurns: 8,
      loadedFromTurn: 6,
    })
    const json = JSON.stringify(tree)
    assert.ok(!json.includes('fm-tl-chapter'), 'must NOT render chapter cards when phaseChaptersEnabled=false')
    assert.ok(!json.includes('✏️ 编辑'), 'must NOT render edit button when phaseChaptersEnabled=false')
    assert.ok(json.includes('边界修复'), 'uncompressed turn must use deterministic 22-char truncation')
  },
)

run(
  'TimelineView browse mode renders unloaded SQLite headers, pencil SVG (no 已完成/未加载原文), and neutral ongoing group',
  () => {
    const React = makeReactStub()
    const { TimelineView } = createTimelineView({ h, React })
    const loadCalls = []
    React.begin()
    const tree = TimelineView({
      turns: sampleTurns,
      phases: samplePhases,
      phaseChaptersEnabled: true,
      totalTurns: 8,
      loadedFromTurn: 6,
      onLoadEarlierChapter: (p) => loadCalls.push(p.phaseId),
    })
    const json = JSON.stringify(tree)
    assert.ok(json.includes('fm-tl-chapter'), 'must render chapter tree cards')
    assert.ok(json.includes('调研视口竞态'), 'must render unloaded SQLite chapter header at top')
    assert.ok(!json.includes('未加载原文'), 'must NOT display redundant 未加载原文 badge')
    assert.ok(!json.includes('已完成'), 'must NOT display redundant 已完成 badge')
    assert.ok(!json.includes('🔒'), 'must replace lock badge with pencil SVG')
    assert.ok(json.includes('fm-tl-user-pencil'), 'must render pencil SVG for user-defined chapter')
    assert.ok(json.includes('进行中'), 'must render trailing neutral 进行中 group for turn #8')

    // Clicking unloaded chapter head triggers expand -> clicking recap card directly triggers onLoadEarlierChapter (zero extra buttons!)
    const ctxEvents = []
    const unloadedBtn = findAll(tree, (n) => n.props && n.props['data-tl-chapter-head'] === 'ph-1')[0]
    assert.ok(unloadedBtn)
    unloadedBtn.props.onClick()
    React.begin()
    const tree2 = TimelineView({
      turns: sampleTurns,
      phases: samplePhases,
      phaseChaptersEnabled: true,
      totalTurns: 8,
      loadedFromTurn: 6,
      onLoadEarlierChapter: (p) => loadCalls.push(p.phaseId),
      onPhaseContextMenu: (d) => ctxEvents.push(d),
    })
    const tree2Json = JSON.stringify(tree2)
    assert.equal(tree2Json.includes('加载并定位原文'), false, 'must NOT show lazy-load button text')
    assert.equal(tree2Json.includes('跳转至主对话'), false, 'must NOT show jump-to-main button')
    const recapCard = findAll(tree2, (n) => n.props && n.props['data-tl-load-earlier'] === 'ph-1')[0]
    assert.ok(recapCard, 'unloaded recap card itself must directly trigger seamless load & jump')
    recapCard.props.onClick()
    assert.deepEqual(loadCalls, ['ph-1'])

    // Right-click on timeline chapter passes source='timeline' and working onToggleExpand callback
    const chCard = findAll(tree2, (n) => n.props && String(n.props.className || '').includes('fm-tl-chapter'))[0]
    chCard.props.onContextMenu({ preventDefault() {}, stopPropagation() {}, clientX: 90, clientY: 100 })
    assert.equal(ctxEvents.length, 1)
    assert.equal(ctxEvents[0].source, 'timeline')
    assert.equal(ctxEvents[0].isOpen, true)
    assert.equal(typeof ctxEvents[0].onToggleExpand, 'function')
  },
)

run('TimelineView explicit edit mode supports tail split/cap, release 0-Token save & pure-button dock', () => {
  const React = makeReactStub()
  const { TimelineView } = createTimelineView({ h, React })
  const committed = []
  const props = {
    turns: sampleTurns,
    phases: samplePhases,
    phaseChaptersEnabled: true,
    totalTurns: 8,
    loadedFromTurn: 6,
    onCommitEdit: (plan) => committed.push(plan),
  }

  React.begin()
  const browseTree = TimelineView(props)
  const browseDock = findAll(browseTree, (n) => n.props && n.props['data-tl-edit-dock'] !== undefined)[0]
  assert.ok(
    browseDock &&
      browseDock.props['data-tl-edit-dock'] === '0' &&
      !String(browseDock.props.className || '').includes('is-visible'),
    'dock stays mounted and hidden in browse mode for smooth Apple enter/exit slide',
  )
  const ongoingCard = findAll(browseTree, (n) => n.props && n.props['data-tl-ongoing'] === '1')[0]
  assert.ok(
    ongoingCard &&
      findAll(ongoingCard, (n) => String((n.props && n.props.className) || '').includes('fm-tl-ch-headbar')).length ===
        1,
    'ongoing chapter header must use unified .fm-tl-ch-headbar hover wrapper',
  )
  const editBtn = findAll(browseTree, (n) => n.props && n.props['data-tl-action'] === 'enter-edit')[0]
  assert.ok(editBtn, 'expected ✏️ 编辑 button in browse mode')
  editBtn.props.onClick()

  React.begin()
  const editTree = TimelineView(props)
  const editJson = JSON.stringify(editTree)
  assert.ok(editJson.includes('fm-ed-track'), 'must enter bookmark editor track mode')
  assert.ok(editJson.includes('fm-ed-dock'), 'must render pure-button floating bottom dock')
  const editDock = findAll(editTree, (n) => n.props && n.props['data-tl-edit-dock'] === '1')[0]
  assert.ok(
    editDock && String(editDock.props.className || '').includes('is-visible'),
    'dock must add .is-visible in edit mode',
  )
  assert.ok(editJson.includes('闭合末尾阶段'), 'must include bottom manual cap button for ongoing tail')

  // Click release last closed chapter -> 0 affected -> confirm button commits cleanly with needsAi=false
  const releaseBtn = findAll(editTree, (n) => n.props && n.props['data-tl-action'] === 'release-tail')[0]
  assert.ok(releaseBtn)
  releaseBtn.props.onClick()

  React.begin()
  const afterRelTree = TimelineView(props)
  const confirmBtn = findAll(afterRelTree, (n) => n.props && n.props['data-tl-action'] === 'confirm-edit')[0]
  assert.ok(confirmBtn)
  assert.ok(JSON.stringify(confirmBtn).includes('确认保存'))
  confirmBtn.props.onClick()
  assert.equal(committed.length, 1)
  assert.equal(committed[0].needsAi, false)
})

run('TurnSearchBar attaches phase pills when phaseChaptersEnabled=true and hides them when false', () => {
  const React = makeReactStub()
  const primitives = { renderIcon: (name) => h('i', { 'data-icon': name }) }
  const savedSearch = {
    query: '边界',
    aiOpen: true,
    aiPrompt: '边界',
    aiState: {
      loading: false,
      query: '边界',
      mode: 'ai',
      cached: false,
      error: '',
      matches: [{ turn: 7, reason: '边界修复相关' }],
    },
  }
  const fakeSummaryClient = {
    getSearchState: () => savedSearch,
    setSearchState: () => {},
  }
  const { TurnSearchBar } = createTurnSearchBar({ h, React, primitives, rpc: async () => ({ items: [] }) })

  React.begin()
  const treeOn = TurnSearchBar({
    sessionId: 's1',
    turns: sampleTurns,
    phases: samplePhases,
    phaseChaptersEnabled: true,
    turnSummaryClient: fakeSummaryClient,
  })
  const onJson = JSON.stringify(treeOn)
  assert.ok(onJson.includes('fm-ph-pill'), 'expected chapter pill on search results when enabled')
  assert.ok(onJson.includes('实现阶段引擎'), 'expected owning chapter title pill')

  const React2 = makeReactStub()
  const { TurnSearchBar: TurnSearchBar2 } = createTurnSearchBar({
    h,
    React: React2,
    primitives,
    rpc: async () => ({ items: [] }),
  })
  React2.begin()
  const treeOff = TurnSearchBar2({
    sessionId: 's1',
    turns: sampleTurns,
    phases: samplePhases,
    phaseChaptersEnabled: false,
    turnSummaryClient: fakeSummaryClient,
  })
  assert.ok(!JSON.stringify(treeOff).includes('fm-ph-pill'), 'must hide chapter pills when phaseChaptersEnabled=false')
})

// ---------------------------------------------------------------------------
// Case 5: Edit mode FLIP targets only turns & dividers (never .fm-ed-block containers)
// ---------------------------------------------------------------------------
run('timeline edit mode never attaches data-flip-id to .fm-ed-block containers', () => {
  const React = makeReactStub()
  const { TimelineView } = createTimelineView({ h, React })
  const baseProps = {
    sessionId: 's-flip',
    turns: sampleTurns,
    phases: samplePhases,
    loadedFromTurn: 1,
    totalTurns: 9,
    phaseChaptersEnabled: true,
    onCommitEdit: () => {},
  }
  React.begin()
  const browseTree = TimelineView(baseProps)
  const enterBtn = findAll(browseTree, (n) => n.props && n.props['data-tl-action'] === 'enter-edit')[0]
  assert.ok(enterBtn)
  enterBtn.props.onClick()
  React.begin()
  const editTree = TimelineView(baseProps)

  const blocks = findAll(editTree, (n) => String((n.props && n.props.className) || '').includes('fm-ed-block'))
  assert.ok(blocks.length >= 2, 'expected closed + ongoing blocks in edit mode')
  for (const blk of blocks) {
    assert.equal(
      blk.props['data-flip-id'],
      undefined,
      'must NOT attach data-flip-id on .fm-ed-block (prevents bottom-border & stationary-turn jump)',
    )
  }
  const turnRows = findAll(editTree, (n) => String((n.props && n.props.className) || '').includes('fm-ed-turn-row'))
  assert.ok(turnRows.length > 0 && turnRows.every((r) => Boolean(r.props['data-flip-id'])), 'turn rows keep FLIP ids')
  const dividers = findAll(editTree, (n) => String((n.props && n.props.className) || '').includes('fm-ed-divider-wrap'))
  assert.ok(dividers.length > 0 && dividers.every((d) => Boolean(d.props['data-flip-id'])), 'dividers keep FLIP ids')
})

// ---------------------------------------------------------------------------
// Case 6: Timeline full-history sync unlocks unloaded chapter expand, toggle-all & edit mode
// ---------------------------------------------------------------------------
run('timeline sync unlocks unloaded chapters for toggle-all, turn display & deferred edit entry', () => {
  const React = makeReactStub()
  const { TimelineView } = createTimelineView({ h, React })
  const phasesWithUnloaded = [
    {
      phaseId: 'ph-0',
      ordinal: 1,
      phaseType: 'research',
      title18: '早期逆向勘察',
      status: 'done',
      oneLine36: '提取类图与模型',
      recap200: '早期 1-3 轮工作回顾',
      startTurn: 1,
      endTurn: 3,
      startSeq: 10,
      endSeq: 30,
      loaded: false,
    },
    samplePhases[0],
  ]

  // While syncing: toggle-all includes unloaded chapter; clicking 编辑 enters pending sync state.
  const syncingProps = {
    sessionId: 's-sync',
    turns: sampleTurns.filter((t) => t.turn >= 4),
    phases: phasesWithUnloaded,
    loadedFromTurn: 4,
    totalTurns: 9,
    hasMore: true,
    historySyncing: true,
    phaseChaptersEnabled: true,
    onCommitEdit: () => {},
  }
  React.begin()
  const tree1 = TimelineView(syncingProps)
  assert.equal(
    JSON.stringify(tree1).includes('同步更早历史中'),
    false,
    'topbar stays clean without routine syncing hint',
  )
  const toggleAllBtn = findAll(tree1, (n) => n.props && n.props['data-tl-action'] === 'toggle-all')[0]
  assert.ok(toggleAllBtn)
  toggleAllBtn.props.onClick()
  const editBtn = findAll(tree1, (n) => n.props && n.props['data-tl-action'] === 'enter-edit')[0]
  assert.ok(editBtn)
  editBtn.props.onClick()

  React.begin()
  const tree2 = TimelineView(syncingProps)
  const ph0Card = findAll(tree2, (n) => String((n.props && n.props.className) || '').includes('fm-tl-chapter'))[0]
  assert.ok(String(ph0Card.props.className).includes('is-open'), 'toggle-all must expand unloaded chapter too')
  assert.ok(JSON.stringify(ph0Card).includes('正在同步本章历史轮次'), 'expanded syncing chapter shows syncing note')
  const editBtnPending = findAll(tree2, (n) => n.props && n.props['data-tl-action'] === 'enter-edit')[0]
  assert.ok(JSON.stringify(editBtnPending).includes('同步中'), 'edit button shows 同步中… while waiting for sync')

  // Once turns 1..3 arrive and historySyncing finishes: auto-enters Edit Mode with ph-0 fully editable!
  const earlyTurns = [
    { turn: 1, seq: 10, userExcerpt: '逆向勘察', title22: '提取 RTTI 类图', fullText: '完成 RTTI', changedCount: 0 },
    { turn: 2, seq: 20, userExcerpt: '继续分析', title22: '比对符号表', fullText: '完成比对', changedCount: 0 },
    { turn: 3, seq: 30, userExcerpt: '输出模型', title22: '解析类型库', fullText: '完成类型库', changedCount: 0 },
  ]
  const syncedProps = Object.assign({}, syncingProps, {
    turns: earlyTurns.concat(sampleTurns),
    loadedFromTurn: 1,
    hasMore: false,
    historySyncing: false,
  })
  React.begin()
  TimelineView(syncedProps)
  React.flushEffects()
  React.begin()
  const editTree = TimelineView(syncedProps)
  const edPh0 = findAll(editTree, (n) => n.props && n.props['data-ed-phase'] === 'ph-0')[0]
  assert.ok(edPh0, 'once turns arrive, ph-0 must become fully editable even before SQLite loaded flag flips')

  // Partial span coverage (chapter #1-#5 when loadedFromTurn=3 and hasMore=true) must NOT prematurely unlock Edit Mode.
  const ReactPartial = makeReactStub()
  const { TimelineView: TimelineViewPartial } = createTimelineView({ h, React: ReactPartial })
  const partialProps = {
    sessionId: 's-partial',
    turns: [{ turn: 3, seq: 30, userExcerpt: '中段', title22: '第3轮', fullText: '第3轮', changedCount: 0 }],
    phases: [Object.assign({}, phasesWithUnloaded[0], { startTurn: 1, endTurn: 5, loaded: false })],
    loadedFromTurn: 3,
    totalTurns: 5,
    hasMore: true,
    historySyncing: false,
    phaseChaptersEnabled: true,
    onCommitEdit: () => {},
  }
  ReactPartial.begin()
  const pTree1 = TimelineViewPartial(partialProps)
  const pEditBtn = findAll(pTree1, (n) => n.props && n.props['data-tl-action'] === 'enter-edit')[0]
  pEditBtn.props.onClick()
  ReactPartial.begin()
  const pEditTree = TimelineViewPartial(partialProps)
  assert.equal(
    findAll(pEditTree, (n) => n.props && n.props['data-ed-phase'] === 'ph-0').length,
    0,
    'partially loaded chapter must stay read-only in edit mode until startTurn is loaded',
  )

  // Safety-cap fallback button shows when capped with remaining hasMore.
  let resumed = 0
  const React2 = makeReactStub()
  const { TimelineView: TimelineView2 } = createTimelineView({ h, React: React2 })
  React2.begin()
  const cappedTree = TimelineView2(
    Object.assign({}, syncingProps, {
      historySyncing: false,
      historySyncCapped: true,
      hasMore: true,
      onResumeHistorySync: () => {
        resumed += 1
      },
    }),
  )
  const resumeBtn = findAll(cappedTree, (n) => n.props && n.props['data-tl-action'] === 'resume-sync')[0]
  assert.ok(resumeBtn, 'capped sync must expose 继续加载更早 button')
  resumeBtn.props.onClick()
  assert.equal(resumed, 1)
})

if (failures.length > 0) {
  console.error(`ai-phase-timeline-search.unit.mjs FAILED (${passed} passed, ${failures.length} failed):`)
  for (const f of failures) console.error(' -', f)
  process.exit(1)
}
console.log(`ai-phase-timeline-search.unit.mjs PASS (${passed} cases)`)

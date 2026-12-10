import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEFAULT_SETTINGS, mergeSettingsPatch, sanitizeSettings } from '../src/core/settings-schema.js'
import {
  BOOKMARK_DOCK_BREAKPOINT,
  BOOKMARK_DRAWER_DEFAULT_W,
  BOOKMARK_DRAWER_EDIT_MAX_W,
  BOOKMARK_DRAWER_MAX_W,
  BOOKMARK_DRAWER_MIN_W,
  BOOKMARK_SPINE_ONGOING_ID,
  clampBookmarkDrawerWidth,
  computeSpineCalloutPlacement,
  computeSpineTicks,
  createBookmarkSpine,
  createBookmarkSpineCalloutHost,
  createSpineCalloutStore,
  renderBookmarkSpineCallout,
  resolveBookmarkDrawerLayout,
  resolveReadingAnchor,
  sameSpineCallout,
} from '../src/ai/bookmark-drawer.js'
import { createTimelineView } from '../src/ai/timeline-view.js'
import { createTurnSearchBar } from '../src/ai/turn-search.js'
import { createWindowViewState } from '../src/windows/view-state.js'
import { createConversationReducer } from '../src/ai/conversation.js'
import { bindWaterfallStickyHeader } from '../src/ai/phase-sticky-collapse.js'
import {
  bindPhaseUnitHandlers,
  reconcilePhasesLoadedWithMinSeq,
  startTimelineHistoryAutoSync,
} from '../src/ai/phase-unit-controller.js'
import { createSessionActions } from '../src/ai/session-actions.js'
import { createAiUnitView } from '../src/ai/unit-view.js'
import {
  AI_CONTENT_MAX_WIDTH,
  FLOW_VIRTUAL_OVERSCAN,
  computeAlignedScrollTop,
  computeReadingColumnWidth,
  computeRowWindow,
  planSmoothScroll,
} from '../src/ai/row-virtualizer.js'
import { deriveRows } from '../src/ai/rows.js'
import { foldedTurnSet, groupTurnProcesses, isTurnProcessHidden } from '../src/ai/turn-fold.js'
import { processActivity, processTitle } from '../src/ai/process-summary.js'
import { contextInjectionModel } from '../src/ai/native-rows.js'
import { computeFloatingAnchorPlacement, createRowsView } from '../src/ai/rows-view.js'
import { AI_CSS } from '../src/ui/styles/ai.js'
import { OVERLAYS_CSS } from '../src/ui/styles-overlays.js'
import { LIGHT_THEME_CSS as LIGHT_CSS } from '../src/ui/styles-light.js'

const h = (type, props, ...children) => ({
  type,
  props: Object.assign({}, props || {}, {
    children: children.length <= 1 ? children[0] : children,
  }),
})

function makeReactStub() {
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
    reset() {
      sIdx = 0
      rIdx = 0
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
        return [
          states[i],
          (next) => {
            states[i] = typeof next === 'function' ? next(states[i]) : next
          },
        ]
      },
      useRef(init) {
        const i = rIdx++
        if (i >= refs.length) refs.push({ current: init })
        return refs[i]
      },
      useEffect(fn, deps) {
        const i = eIdx++
        if (i >= effects.length || depsChanged(effects[i].deps, deps)) {
          effects[i] = { fn, deps, dirty: true, cleanup: effects[i] ? effects[i].cleanup : null }
        }
      },
      useLayoutEffect() {},
      useMemo(fn) {
        return fn()
      },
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

let passed = 0
async function run(name, fn) {
  await fn()
  passed += 1
  console.log('ok - ' + name)
}

await run('settings-schema: panelTimelineBookmarkDrawer defaults true, sanitizes false, merges patches', () => {
  assert.equal(DEFAULT_SETTINGS.ai.panelTimelineBookmarkDrawer, true)
  assert.equal(sanitizeSettings({}).ai.panelTimelineBookmarkDrawer, true)
  assert.equal(sanitizeSettings({ ai: { panelTimelineBookmarkDrawer: false } }).ai.panelTimelineBookmarkDrawer, false)
  const merged = mergeSettingsPatch(DEFAULT_SETTINGS, { ai: { panelTimelineBookmarkDrawer: false } })
  assert.equal(merged.ai.panelTimelineBookmarkDrawer, false)
  const restored = mergeSettingsPatch(merged, { ai: { panelTimelineBookmarkDrawer: true } })
  assert.equal(restored.ai.panelTimelineBookmarkDrawer, true)
})

await run('resolveBookmarkDrawerLayout: Scheme A overlay vs docked breakpoint, edit expansion & spine inset', () => {
  assert.equal(BOOKMARK_DOCK_BREAKPOINT, 660)
  assert.equal(BOOKMARK_DRAWER_DEFAULT_W, 276)
  assert.equal(BOOKMARK_DRAWER_MIN_W, 236)
  assert.equal(BOOKMARK_DRAWER_MAX_W, 420)
  assert.equal(BOOKMARK_DRAWER_EDIT_MAX_W, 440)

  // Narrow column -> overlay sheet + scrim, no splitter
  const narrowOpen = resolveBookmarkDrawerLayout({
    workspaceWidth: 420,
    drawerOpen: true,
    drawerWidth: 276,
    editMode: false,
  })
  assert.equal(narrowOpen.mode, 'overlay')
  assert.equal(narrowOpen.visible, true)
  assert.equal(narrowOpen.showScrim, true)
  assert.equal(narrowOpen.showSplitter, false)
  assert.equal(narrowOpen.spineVisible, false)
  assert.equal(narrowOpen.spineInsetReserved, true)
  assert.equal(narrowOpen.flowBaseLeftPx, 22)

  // Exact breakpoint 660px -> docked side-by-side + splitter, no scrim
  const wideOpen = resolveBookmarkDrawerLayout({
    workspaceWidth: 660,
    drawerOpen: true,
    drawerWidth: 276,
    editMode: false,
  })
  assert.equal(wideOpen.mode, 'docked')
  assert.equal(wideOpen.visible, true)
  assert.equal(wideOpen.showScrim, false)
  assert.equal(wideOpen.showSplitter, true)
  assert.equal(wideOpen.widthPx, 276)
  assert.equal(wideOpen.spineInsetReserved, false)
  assert.equal(wideOpen.flowBaseLeftPx, 10)

  // Outer workspace width 700px stays docked even with 276px drawer (no oscillation!)
  const docked700 = resolveBookmarkDrawerLayout({
    workspaceWidth: 700,
    drawerOpen: true,
    drawerWidth: 276,
    editMode: false,
  })
  assert.equal(docked700.mode, 'docked')
  assert.equal(docked700.widthPx, 276)

  // Clamping width in docked mode respects 52% cap and [236, 420]
  assert.equal(clampBookmarkDrawerWidth(500, 700), Math.floor(700 * 0.52))
  assert.equal(clampBookmarkDrawerWidth(120, 900), 236)
  assert.equal(clampBookmarkDrawerWidth(500, 1200), 420)

  // Edit mode expansion: 100% in overlay, min(440, floor(w * 0.58)) in docked without splitter
  const narrowEdit = resolveBookmarkDrawerLayout({
    workspaceWidth: 420,
    drawerOpen: true,
    drawerWidth: 276,
    editMode: true,
  })
  assert.equal(narrowEdit.mode, 'overlay')
  assert.equal(narrowEdit.editExpanded, true)
  assert.equal(narrowEdit.widthCss, '100%')

  const wideEdit = resolveBookmarkDrawerLayout({
    workspaceWidth: 900,
    drawerOpen: true,
    drawerWidth: 276,
    editMode: true,
  })
  assert.equal(wideEdit.mode, 'docked')
  assert.equal(wideEdit.editExpanded, true)
  assert.equal(wideEdit.showSplitter, false)
  assert.equal(wideEdit.widthPx, 440)

  // Closed state with content -> spine visible + 22px flow left inset
  const closed = resolveBookmarkDrawerLayout({
    workspaceWidth: 420,
    drawerOpen: false,
    drawerWidth: 276,
    editMode: false,
    hasContent: true,
  })
  assert.equal(closed.visible, false)
  assert.equal(closed.spineVisible, true)
  assert.equal(closed.flowBaseLeftPx, 22)

  // Closed state without content -> spine hidden + 10px standard inset
  const closedEmpty = resolveBookmarkDrawerLayout({
    workspaceWidth: 420,
    drawerOpen: false,
    drawerWidth: 276,
    editMode: false,
    hasContent: false,
  })
  assert.equal(closedEmpty.spineVisible, false)
  assert.equal(closedEmpty.flowBaseLeftPx, 10)
})

await run('computeSpineTicks: proportional heights, 20+ chapter scaling, ongoing dot & flat mode', () => {
  const phases = [
    { phaseId: 'ph-1', ordinal: 1, title18: '调研', phaseType: 'research', startTurn: 1, endTurn: 1, loaded: false },
    {
      phaseId: 'ph-2',
      ordinal: 2,
      title18: '核心实现',
      phaseType: 'implement',
      startTurn: 2,
      endTurn: 9,
      loaded: true,
    },
  ]
  const turns = Array.from({ length: 11 }, (_, i) => ({ turn: i + 1, seq: (i + 1) * 10 }))

  const res = computeSpineTicks(phases, turns, 'ph-2', true)
  assert.equal(res.hasOngoing, true)
  assert.equal(res.ticks.length, 3)
  assert.equal(res.ticks[0].id, 'ph-1')
  assert.equal(res.ticks[0].loaded, false)
  assert.equal(res.ticks[1].id, 'ph-2')
  assert.equal(res.ticks[1].isReading, true)
  assert.ok(res.ticks[1].heightPx > res.ticks[0].heightPx, '8-turn chapter tick is taller than 1-turn tick')
  assert.ok(res.ticks[0].heightPx >= 10 && res.ticks[1].heightPx <= 32)
  assert.equal(res.ticks[2].id, BOOKMARK_SPINE_ONGOING_ID)
  assert.equal(res.ticks[2].isOngoing, true)

  // 25 chapters -> total height bounded cleanly <= 240px
  const manyPhases = Array.from({ length: 25 }, (_, i) => ({
    phaseId: `ph-${i + 1}`,
    ordinal: i + 1,
    title18: `第 ${i + 1} 章`,
    phaseType: 'implement',
    startTurn: i * 2 + 1,
    endTurn: i * 2 + 2,
    loaded: true,
  }))
  const manyRes = computeSpineTicks(manyPhases, [], '', true)
  const totalH = manyRes.ticks.reduce((sum, t) => sum + t.heightPx, 0)
  assert.ok(totalH <= 240, `expected total tick height <= 240, got ${totalH}`)

  // phaseChaptersEnabled=false -> no chapter color ticks
  const flatRes = computeSpineTicks(phases, turns, 'ph-2', false)
  assert.equal(flatRes.ticks.length, 0)
})

await run('resolveReadingAnchor: prefers stickyPhaseId, falls back to visible rows and ongoing tail', () => {
  const phases = [
    { phaseId: 'ph-1', startTurn: 1, endTurn: 3 },
    { phaseId: 'ph-2', startTurn: 4, endTurn: 6 },
  ]
  const turns = [
    { turn: 1, seq: 10 },
    { turn: 4, seq: 40 },
    { turn: 7, seq: 70 },
  ]

  const fromSticky = resolveReadingAnchor({
    stickyPhaseId: 'ph-2',
    visibleRows: [{ rowKey: 'seq:40', ownerPhaseId: 'ph-2', turn: 4 }],
    phases,
    turns,
  })
  assert.deepEqual(fromSticky, { activePhaseId: 'ph-2', activeTurn: 4 })

  const fromRow = resolveReadingAnchor({
    stickyPhaseId: '',
    visibleRows: [{ rowKey: 'seq:10', ownerPhaseId: 'ph-1', turn: 1 }],
    phases,
    turns,
  })
  assert.deepEqual(fromRow, { activePhaseId: 'ph-1', activeTurn: 1 })

  const fromOngoing = resolveReadingAnchor({
    stickyPhaseId: '',
    visibleRows: [{ rowKey: 'seq:70', ownerPhaseId: '', turn: 7 }],
    phases,
    turns,
  })
  assert.deepEqual(fromOngoing, { activePhaseId: BOOKMARK_SPINE_ONGOING_ID, activeTurn: 7 })
})

await run('computeSpineCalloutPlacement clamps top within viewport bounds', () => {
  const topEdge = computeSpineCalloutPlacement({
    tickRect: { right: 40, top: 4, height: 16 },
    viewportHeight: 600,
    calloutHeight: 120,
  })
  assert.ok(topEdge.left >= 48)
  assert.ok(topEdge.top >= 8)

  const bottomEdge = computeSpineCalloutPlacement({
    tickRect: { right: 40, top: 580, height: 16 },
    viewportHeight: 600,
    calloutHeight: 120,
  })
  assert.ok(bottomEdge.top <= 600 - 120 - 8)
})

await run('BookmarkSpine separates open-drawer button from jump-only color ticks', () => {
  const react = makeReactStub()
  const { BookmarkSpine } = createBookmarkSpine({ h, React: react.api })
  const events = []
  const ph1 = {
    phaseId: 'ph-1',
    ordinal: 1,
    title18: '调研',
    phaseType: 'research',
    startTurn: 1,
    endTurn: 2,
    loaded: true,
  }
  const ph2 = {
    phaseId: 'ph-2',
    ordinal: 2,
    title18: '实现',
    phaseType: 'implement',
    startTurn: 3,
    endTurn: 5,
    loaded: true,
  }
  const turns = Array.from({ length: 6 }, (_, i) => ({ turn: i + 1, seq: (i + 1) * 10 }))

  react.reset()
  const tree = BookmarkSpine({
    phases: [ph1, ph2],
    turns,
    activePhaseId: 'ph-2',
    phaseChaptersEnabled: true,
    hydratingPhaseId: '',
    onOpenDrawer: () => events.push({ type: 'open' }),
    onJumpChapter: (ph) => events.push({ type: 'jump', phaseId: ph.phaseId }),
    onJumpOngoing: () => events.push({ type: 'ongoing' }),
  })

  const openBtn = findAll(tree, (n) => n.props && n.props['data-bm-action'] === 'open-drawer')[0]
  assert.ok(openBtn, 'top outline open button must exist')
  openBtn.props.onClick({ stopPropagation() {} })
  assert.deepEqual(events, [{ type: 'open' }])

  const ph2Tick = findAll(tree, (n) => n.props && n.props['data-bm-tick'] === 'ph-2')[0]
  assert.ok(ph2Tick, 'chapter ph-2 color tick must exist')
  ph2Tick.props.onClick({ stopPropagation() {} })
  assert.deepEqual(events, [{ type: 'open' }, { type: 'jump', phaseId: 'ph-2' }])

  const ongoingTick = findAll(tree, (n) => n.props && n.props['data-bm-tick'] === BOOKMARK_SPINE_ONGOING_ID)[0]
  assert.ok(ongoingTick, 'ongoing tail dot must exist')
  ongoingTick.props.onClick({ stopPropagation() {} })
  assert.deepEqual(events, [{ type: 'open' }, { type: 'jump', phaseId: 'ph-2' }, { type: 'ongoing' }])
})

function hasClass(node, cls) {
  return Boolean(
    node && node.props && typeof node.props.className === 'string' && node.props.className.split(/\s+/).includes(cls),
  )
}

await run(
  'TimelineView drawerMode: preserves chapter-head toggle-only click, recap/turn jumps & reading highlights',
  () => {
    const react = makeReactStub()
    const { TimelineView } = createTimelineView({ h, React: react.api })
    const chapterJumps = []
    const turnJumps = []
    const ph1 = {
      phaseId: 'ph-1',
      ordinal: 1,
      title18: '逆向调研与协议',
      oneLine36: '梳理现有协议入口',
      recap200: '完成现有协议字段核对',
      phaseType: 'research',
      startTurn: 1,
      endTurn: 3,
      startSeq: 10,
      endSeq: 35,
      loaded: true,
    }
    const ph2 = {
      phaseId: 'ph-2',
      ordinal: 2,
      title18: '抽屉布局重构',
      oneLine36: '实现方案 A 双态抽屉',
      recap200: '窄列浮层、宽窗并排与拖拽调宽',
      phaseType: 'implement',
      startTurn: 4,
      endTurn: 6,
      startSeq: 40,
      endSeq: 65,
      loaded: true,
    }
    const turns = [
      {
        turn: 1,
        seq: 10,
        anchorKey: 'seq:10',
        title22: '检查协议字段',
        userExcerpt: '看看协议',
        fullText: '检查协议字段',
      },
      {
        turn: 4,
        seq: 40,
        anchorKey: 'seq:40',
        title22: '实现书签脊',
        userExcerpt: '左侧书签脊',
        fullText: '实现书签脊',
      },
      {
        turn: 6,
        seq: 60,
        anchorKey: 'seq:60',
        title22: '补全双态切换',
        userExcerpt: '660px 断点',
        fullText: '补全双态切换',
      },
    ]
    const baseProps = {
      sessionId: 's-drawer',
      turns,
      phases: [ph1, ph2],
      phaseChaptersEnabled: true,
      totalTurns: 6,
      loadedFromTurn: 1,
      drawerMode: true,
      drawerLayout: 'docked',
      activePhaseId: 'ph-2',
      activeTurn: 6,
      onSelectChapter: (p) => chapterJumps.push(p.phaseId),
      onSelectTurn: (t) => turnJumps.push(t.turn),
    }

    react.reset()
    const tree1 = TimelineView(baseProps)
    // Active reading chapter highlighted
    const ph2CardBefore = findAll(tree1, (n) => hasClass(n, 'fm-tl-chapter') && hasClass(n, 'is-reading'))
    assert.equal(ph2CardBefore.length, 1, 'activePhaseId chapter has .is-reading class')
    assert.equal(hasClass(ph2CardBefore[0], 'is-open'), false, 'ph-2 initially collapsed')

    // Clicking chapter head ONLY expands/collapses, NEVER jumps
    const ph2Head = findAll(tree1, (n) => n.props && n.props['data-tl-chapter-head'] === 'ph-2')[0]
    assert.ok(ph2Head)
    ph2Head.props.onClick()
    assert.equal(chapterJumps.length, 0, 'clicking chapter head must NEVER call onSelectChapter')
    assert.equal(turnJumps.length, 0, 'clicking chapter head must NEVER call onSelectTurn')

    react.reset()
    const tree2 = TimelineView(baseProps)
    const ph2CardOpen = findAll(tree2, (n) => hasClass(n, 'fm-tl-chapter') && hasClass(n, 'is-reading'))[0]
    assert.equal(hasClass(ph2CardOpen, 'is-open'), true, 'clicking chapter head toggles is-open')

    // Clicking expanded recap card jumps to chapter
    const recapBtn = findAll(tree2, (n) => n.props && n.props['data-tl-recap-jump'] === 'ph-2')[0]
    assert.ok(recapBtn)
    recapBtn.props.onClick()
    assert.deepEqual(chapterJumps, ['ph-2'])

    // Active turn highlighted + clicking turn jumps to turn
    const turn6Btn = findAll(
      tree2,
      (n) => n.props && n.props['data-turn'] === 6 && hasClass(n, 'fm-ai-timeline-item'),
    )[0]
    assert.ok(turn6Btn)
    assert.equal(hasClass(turn6Btn, 'is-reading-turn'), true, 'activeTurn item gets .is-reading-turn')
    turn6Btn.props.onClick()
    assert.deepEqual(turnJumps, [6])
  },
)

await run('TimelineView drawerMode: edit-mode callback, local filter, overlay auto-close footer & close button', () => {
  const react = makeReactStub()
  const { TimelineView } = createTimelineView({ h, React: react.api })
  const editChanges = []
  const autoCloseCalls = []
  let closedCount = 0

  const ph1 = {
    phaseId: 'ph-1',
    ordinal: 1,
    title18: '架构评审',
    oneLine36: '选定方案 A',
    recap200: '确认 660px 断点规则',
    phaseType: 'design',
    startTurn: 1,
    endTurn: 2,
    startSeq: 10,
    endSeq: 25,
    loaded: true,
  }
  const ph2 = {
    phaseId: 'ph-2',
    ordinal: 2,
    title18: '性能优化',
    oneLine36: '消除虚拟滚动重排',
    recap200: '缓存每行实测高度',
    phaseType: 'polish',
    startTurn: 3,
    endTurn: 4,
    startSeq: 30,
    endSeq: 45,
    loaded: true,
  }
  const turns = [
    {
      turn: 1,
      seq: 10,
      anchorKey: 'seq:10',
      title22: '比较三套方案',
      userExcerpt: '讨论空间策略',
      fullText: '方案 A B C',
    },
    { turn: 2, seq: 20, anchorKey: 'seq:20', title22: '拍板方案 A', userExcerpt: '就用方案 A', fullText: '拍板方案 A' },
    {
      turn: 3,
      seq: 30,
      anchorKey: 'seq:30',
      title22: '排查卡顿',
      userExcerpt: '滚轮掉帧',
      fullText: '检查 backdrop-filter',
    },
    { turn: 4, seq: 40, anchorKey: 'seq:40', title22: '验证帧率', userExcerpt: '复测流畅度', fullText: '60fps 稳定' },
  ]
  const makeProps = (overrides = {}) =>
    Object.assign(
      {
        sessionId: 's-drawer-2',
        turns,
        phases: [ph1, ph2],
        phaseChaptersEnabled: true,
        totalTurns: 4,
        loadedFromTurn: 1,
        drawerMode: true,
        drawerLayout: 'overlay',
        autoCloseOnJump: false,
        onToggleAutoCloseOnJump: (v) => autoCloseCalls.push(v),
        onEditModeChange: (v) => editChanges.push(v),
        onClose: () => {
          closedCount += 1
        },
        onCommitEdit: () => {},
      },
      overrides,
    )

  // Overlay layout shows auto-close checkbox & close button
  react.reset()
  const overlayTree = TimelineView(makeProps({ drawerLayout: 'overlay' }))
  react.flushEffects()
  const autoCloseInput = findAll(overlayTree, (n) => n.props && n.props['data-tl-auto-close'] === '1')[0]
  assert.ok(autoCloseInput, 'overlay drawer must render auto-close checkbox')
  autoCloseInput.props.onChange({ target: { checked: true } })
  assert.deepEqual(autoCloseCalls, [true])

  const closeBtn = findAll(overlayTree, (n) => n.props && n.props['data-tl-action'] === 'close-drawer')[0]
  assert.ok(closeBtn, 'drawer mode must render close button')
  closeBtn.props.onClick()
  assert.equal(closedCount, 1)

  // Docked layout hides auto-close checkbox
  react.reset()
  const dockedTree = TimelineView(makeProps({ drawerLayout: 'docked' }))
  assert.equal(findAll(dockedTree, (n) => n.props && n.props['data-tl-auto-close'] === '1').length, 0)

  // Local filter hides non-matching chapters, auto-expands matches, and restores prior collapse state when cleared
  const filterInput = findAll(dockedTree, (n) => n.props && n.props['data-tl-filter-input'] === '1')[0]
  assert.ok(filterInput, 'drawer mode must render local quick filter input')
  filterInput.props.onChange({ target: { value: '掉帧' } })

  react.reset()
  const filteredTree = TimelineView(makeProps({ drawerLayout: 'docked' }))
  const visibleHeads = findAll(filteredTree, (n) => n.props && n.props['data-tl-chapter-head'])
  assert.equal(visibleHeads.length, 1)
  assert.equal(visibleHeads[0].props['data-tl-chapter-head'], 'ph-2')
  const matchedCard = findAll(filteredTree, (n) => hasClass(n, 'fm-tl-chapter'))[0]
  assert.equal(hasClass(matchedCard, 'is-open'), true, 'filtered match auto-expands')

  // Clear filter restores ph-2 back to collapsed
  const filterInputAfter = findAll(filteredTree, (n) => n.props && n.props['data-tl-filter-input'] === '1')[0]
  filterInputAfter.props.onChange({ target: { value: '' } })
  react.reset()
  const clearedTree = TimelineView(makeProps({ drawerLayout: 'docked' }))
  const allChapters = findAll(clearedTree, (n) => hasClass(n, 'fm-tl-chapter'))
  assert.equal(allChapters.length, 2)
  assert.equal(hasClass(allChapters[1], 'is-open'), false, 'clearing filter restores prior collapsed state')

  // Entering edit mode notifies onEditModeChange(true) & hides filter bar; cancelling notifies false
  const editBtn = findAll(clearedTree, (n) => n.props && n.props['data-tl-action'] === 'enter-edit')[0]
  assert.ok(editBtn)
  editBtn.props.onClick()
  react.reset()
  const editTree = TimelineView(makeProps({ drawerLayout: 'docked' }))
  react.flushEffects()
  assert.equal(editChanges[editChanges.length - 1], true, 'entering edit mode calls onEditModeChange(true)')
  assert.equal(
    findAll(editTree, (n) => n.props && n.props['data-tl-filter-input'] === '1').length,
    0,
    'filter bar hides in edit mode',
  )

  const cancelBtn = findAll(editTree, (n) => n.props && n.props['data-tl-action'] === 'cancel-edit')[0]
  assert.ok(cancelBtn)
  cancelBtn.props.onClick()
  react.reset()
  TimelineView(makeProps({ drawerLayout: 'docked' }))
  react.flushEffects()
  assert.equal(editChanges[editChanges.length - 1], false, 'cancelling edit mode calls onEditModeChange(false)')
})

await run('TimelineView classic mode (drawerMode omitted) keeps zero drawer-only chrome', () => {
  const react = makeReactStub()
  const { TimelineView } = createTimelineView({ h, React: react.api })
  react.reset()
  const tree = TimelineView({
    sessionId: 's-classic',
    turns: [{ turn: 1, seq: 10, anchorKey: 'seq:10', title22: '首轮', userExcerpt: '你好', fullText: '首轮' }],
    phases: [],
    phaseChaptersEnabled: true,
    totalTurns: 1,
    loadedFromTurn: 1,
  })
  assert.equal(findAll(tree, (n) => n.props && n.props['data-tl-filter-input'] === '1').length, 0)
  assert.equal(findAll(tree, (n) => n.props && n.props['data-tl-action'] === 'close-drawer').length, 0)
  assert.equal(findAll(tree, (n) => n.props && n.props['data-tl-auto-close'] === '1').length, 0)
})

await run(
  'bindPhaseUnitHandlers: keepTimelineOnJump & per-call keepTimelineOpen preserve drawer open state',
  async () => {
    const makeCtrl = (keepTimelineOnJump) => {
      const timelineCalls = []
      const scrollCalls = []
      const rowHandlers = {}
      const ph = { phaseId: 'ph-2', startTurn: 3, endTurn: 5, loaded: true }
      const ctrl = bindPhaseUnitHandlers(rowHandlers, {
        win: { id: 'w1' },
        sessionId: 's1',
        phaseClient: null,
        setTip: () => {},
        flowNodes: new Map(),
        isFlowPinned: () => false,
        enabled: true,
        collapsedIds: new Set(['ph-2']),
        allCollapsed: false,
        closedPhases: [ph],
        phases: [ph],
        turns: [{ turn: 3, seq: 30, anchorKey: 'seq:30' }],
        minTurn: 1,
        maxTurn: 5,
        hasEarlier: false,
        preserveBeforeSeq: 0,
        inlineConfirm: null,
        organizeModal: null,
        timelineMode: true,
        keepTimelineOnJump,
        refs: [
          { current: { phaseId: null } },
          { current: [] },
          { current: { map: new Map() } },
          { current: null },
          { current: 's1' },
          { current: 1 },
          { current: 1 },
        ],
        actions: [
          () => {},
          () => {},
          (rowKey, opts) => scrollCalls.push({ rowKey, opts }),
          (n) => n,
          () => [],
          null,
          null,
        ],
        setters: [() => {}, () => {}, () => {}, () => {}, () => {}, () => {}, (v) => timelineCalls.push(v)],
      })
      return { ctrl, ph, timelineCalls, scrollCalls }
    }

    // Drawer mode (keepTimelineOnJump: true) -> never calls setTimeline(false), forwards keepTimelineOpen: true
    const drawer = makeCtrl(true)
    await drawer.ctrl.jumpChapter(drawer.ph)
    assert.deepEqual(drawer.timelineCalls, [], 'keepTimelineOnJump=true must not close drawer')
    assert.equal(drawer.scrollCalls[0].rowKey, 'phase-header:ph-2')
    assert.equal(drawer.scrollCalls[0].opts.keepTimelineOpen, true)

    // Classic mode (keepTimelineOnJump: false) -> calls setTimeline(false)
    const classic = makeCtrl(false)
    await classic.ctrl.jumpChapter(classic.ph)
    assert.deepEqual(classic.timelineCalls, [false], 'classic mode closes timeline on chapter jump')
    assert.equal(classic.scrollCalls[0].opts.keepTimelineOpen, false)

    // Per-call override (spine click) -> never closes/toggles timeline
    const spine = makeCtrl(false)
    await spine.ctrl.jumpChapter(spine.ph, { keepTimelineOpen: true })
    assert.deepEqual(spine.timelineCalls, [], 'per-call keepTimelineOpen=true never calls setTimeline')
    assert.equal(spine.scrollCalls[0].opts.keepTimelineOpen, true)
  },
)

await run(
  'session-actions loadEarlier(background:true): anchors mounted unpinned flow, preserves pinned flow',
  async () => {
    const reducer = createConversationReducer({ trace: () => {}, build: 'test' })
    const makeRecs = (turn, baseSeq) => [
      { event: { type: 'turn/start', seq: baseSeq, time: baseSeq * 1000, data: { turn } } },
      {
        event: {
          type: 'user/message',
          seq: baseSeq + 1,
          time: baseSeq * 1000 + 10,
          data: { source: { kind: 'user' }, content: [{ type: 'text', text: `问题 ${turn}` }] },
        },
      },
      {
        event: {
          type: 'assistant/message',
          seq: baseSeq + 2,
          time: baseSeq * 1000 + 20,
          data: { turn, message: { role: 'assistant', content: [{ type: 'text', text: `回答 ${turn}` }] } },
        },
      },
      {
        event: {
          type: 'turn/end',
          seq: baseSeq + 3,
          time: baseSeq * 1000 + 30,
          data: { turn, reason: { kind: 'ok' } },
        },
      },
    ]

    // Case A: mounted & unpinned -> preserves scrollTop via settle rAF
    const convUnpinned = reducer.createConversation('s-bg-1')
    reducer.applyFrame(convUnpinned, { type: 'snapshot', cursor: 200, hasMore: true, records: makeRecs(5, 100) })
    const win1 = { id: 'w-unpinned', ai: { sessionId: 's-bg-1', conv: convUnpinned } }
    let currentTop = 300
    let currentHeight = 1000
    let itemTopAfterPrepend = 120
    const fakeItem = {
      hidden: false,
      getAttribute: (k) => (k === 'data-row-key' ? 'seq:101' : 'user'),
      getBoundingClientRect: () => ({ top: itemTopAfterPrepend, bottom: itemTopAfterPrepend + 80, height: 80 }),
    }
    const fakeFlow = {
      isConnected: true,
      style: { overflowAnchor: '' },
      get scrollTop() {
        return currentTop
      },
      set scrollTop(v) {
        const diff = v - currentTop
        currentTop = v
        itemTopAfterPrepend -= diff
      },
      get scrollHeight() {
        return currentHeight
      },
      getBoundingClientRect: () => ({ top: 0, height: 400 }),
      querySelectorAll: () => [fakeItem],
      addEventListener: () => {},
      removeEventListener: () => {},
    }
    const rafQueue = []
    const prevRaf = globalThis.requestAnimationFrame
    globalThis.requestAnimationFrame = (cb) => {
      rafQueue.push(cb)
      return rafQueue.length
    }
    const pinnedCalls1 = []
    try {
      const actions1 = createSessionActions({
        getState: () => ({ windows: [win1] }),
        rpc: async () => {
          return { hasMore: false, records: makeRecs(1, 1) }
        },
        windowById: () => win1,
        patchWindow: () => {},
        patchWindowAi: (_id, p) => {
          // Simulate React committing prepended rows and shifting anchor down by 420px
          currentHeight = 1420
          itemTopAfterPrepend = 540
          Object.assign(win1.ai, p)
        },
        createConversation: reducer.createConversation,
        applyEvent: reducer.applyEvent,
        convCache: new Map(),
        polling: { start: () => {}, stop: () => {} },
        viewState: {
          isFlowPinned: () => false,
          setFlowPinned: (_id, v) => pinnedCalls1.push(v),
        },
        sessionMeta: new Map(),
        samePath: (a, b) => a === b,
        loadSessions: async () => {},
        loadWorkspaces: async () => {},
        isDeletedWorkspacePath: () => false,
        debugLog: () => {},
        describeError: (e) => String(e),
        setTip: () => {},
        flowNodes: new Map([['w-unpinned', fakeFlow]]),
      })
      await actions1.loadEarlier('w-unpinned', { background: true })
      assert.ok(rafQueue.length > 0, 'mounted unpinned flow must schedule anchor-settle rAF on background prepend')
      while (rafQueue.length > 0) rafQueue.shift()()
      assert.equal(currentTop, 720, 'scrollTop compensated by +420px to keep visible row anchored')

      // Case B: mounted & bottom-pinned -> must NOT unpin or hijack scrollTop
      const convPinned = reducer.createConversation('s-bg-2')
      reducer.applyFrame(convPinned, { type: 'snapshot', cursor: 200, hasMore: true, records: makeRecs(5, 100) })
      const win2 = { id: 'w-pinned', ai: { sessionId: 's-bg-2', conv: convPinned } }
      const pinnedCalls2 = []
      let flow2Top = 600
      const fakeFlow2 = {
        isConnected: true,
        style: { overflowAnchor: '' },
        get scrollTop() {
          return flow2Top
        },
        set scrollTop(v) {
          flow2Top = v
        },
        scrollHeight: 1000,
        getBoundingClientRect: () => ({ top: 0, height: 400 }),
        querySelectorAll: () => [fakeItem],
        addEventListener: () => {},
        removeEventListener: () => {},
      }
      const actions2 = createSessionActions({
        getState: () => ({ windows: [win2] }),
        rpc: async () => ({ hasMore: false, records: makeRecs(1, 1) }),
        windowById: () => win2,
        patchWindow: () => {},
        patchWindowAi: (_id, p) => Object.assign(win2.ai, p),
        createConversation: reducer.createConversation,
        applyEvent: reducer.applyEvent,
        convCache: new Map(),
        polling: { start: () => {}, stop: () => {} },
        viewState: {
          isFlowPinned: () => true,
          setFlowPinned: (_id, v) => pinnedCalls2.push(v),
        },
        sessionMeta: new Map(),
        samePath: (a, b) => a === b,
        loadSessions: async () => {},
        loadWorkspaces: async () => {},
        isDeletedWorkspacePath: () => false,
        debugLog: () => {},
        describeError: (e) => String(e),
        setTip: () => {},
        flowNodes: new Map([['w-pinned', fakeFlow2]]),
      })
      await actions2.loadEarlier('w-pinned', { background: true })
      assert.deepEqual(pinnedCalls2, [], 'bottom-pinned flow must NEVER be unpinned by background auto-sync')
      assert.equal(rafQueue.length, 0, 'bottom-pinned flow skips unpinned anchor settle')
    } finally {
      globalThis.requestAnimationFrame = prevRaf
    }
  },
)

await run('bindWaterfallStickyHeader: supports baseLeftPx=22 spine inset and onSync scrollspy callback', () => {
  const prevWin = globalThis.window
  const scrollListeners = []
  globalThis.window = {
    addEventListener: () => {},
    removeEventListener: () => {},
    requestAnimationFrame: (cb) => {
      cb()
      return 1
    },
    cancelAnimationFrame: () => {},
  }
  try {
    const barEl = {
      getAttribute: (k) => (k === 'data-phase-sticky' ? 'ph-1' : null),
      getBoundingClientRect: () => ({ height: 38 }),
      style: {},
    }
    const slot = { style: {}, firstElementChild: barEl }
    const shell = { getBoundingClientRect: () => ({ left: 100, right: 500, top: 0, height: 400 }) }
    const flow = {
      parentElement: shell,
      offsetWidth: 400,
      clientWidth: 400,
      style: {},
      getBoundingClientRect: () => ({ left: 100, right: 500, top: 0, height: 400 }),
      querySelector: (sel) => {
        if (sel.includes('phase-header:ph-1')) return { getBoundingClientRect: () => ({ top: -40 }) }
        if (sel.includes('phase-footer:ph-1')) return { getBoundingClientRect: () => ({ bottom: 260 }) }
        return null
      },
      addEventListener: (evt, fn) => {
        if (evt === 'scroll') scrollListeners.push(fn)
      },
      removeEventListener: () => {},
    }
    const stickySlotRef = { current: slot }
    const stickyStateRef = { current: { phaseId: null, isAlt: false } }
    const stickyMountedRef = { current: { phaseId: 'ph-1', isAlt: false } }
    const syncStickyRef = { current: null }
    let syncCount = 0
    const rows = [
      { kind: 'phase-header', phase: { phaseId: 'ph-1', title18: '调研' }, isAlt: false },
      { kind: 'phase-footer', phase: { phaseId: 'ph-1' } },
    ]
    const cleanup = bindWaterfallStickyHeader(
      flow,
      true,
      false,
      rows,
      { start: 0, end: 2 },
      [stickySlotRef, stickyStateRef, stickyMountedRef, syncStickyRef],
      () => {},
      {
        baseLeftPx: 22,
        onSync: () => {
          syncCount += 1
        },
      },
    )
    assert.equal(slot.style.left, '22px', 'sticky slot aligns with 22px bookmark spine flow padding')
    assert.ok(syncCount >= 1, 'onSync invoked during syncSticky')
    if (cleanup) cleanup()

    // Flat mode (enabled=false) still fires onSync on init & scroll so flat drawer Scrollspy works
    let flatSyncCount = 0
    scrollListeners.length = 0
    const cleanupFlat = bindWaterfallStickyHeader(
      flow,
      false,
      false,
      [],
      { start: 0, end: 0 },
      [stickySlotRef, stickyStateRef, stickyMountedRef, syncStickyRef],
      () => {},
      {
        baseLeftPx: 22,
        onSync: () => {
          flatSyncCount += 1
        },
      },
    )
    assert.equal(flatSyncCount, 1, 'flat mode invokes onSync on init')
    assert.equal(scrollListeners.length, 1, 'flat mode binds passive scroll listener for onSync')
    scrollListeners[0]()
    assert.equal(flatSyncCount, 2, 'flat mode invokes onSync on scroll')
    if (cleanupFlat) cleanupFlat()
  } finally {
    globalThis.window = prevWin
  }
})

function makeFullHookReact() {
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
        return [
          states[i],
          (next) => {
            states[i] = typeof next === 'function' ? next(states[i]) : next
          },
        ]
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
          effects[i] = { fn, deps, dirty: true, cleanup: effects[i] ? effects[i].cleanup : null }
        }
      },
      useLayoutEffect() {},
    },
  }
}

function expandComponents(node) {
  if (!node || typeof node !== 'object') return node
  if (Array.isArray(node)) return node.map(expandComponents)
  if (typeof node.type === 'function' && node.type.name === 'BookmarkSpine') {
    return expandComponents(node.type(node.props || {}))
  }
  const nextChildren =
    node.props && node.props.children !== undefined ? expandComponents(node.props.children) : undefined
  return {
    type: node.type,
    props: Object.assign({}, node.props || {}, nextChildren !== undefined ? { children: nextChildren } : {}),
  }
}

function makeUnitTestHarness({ bookmarkDrawerSetting = true, panelWidth = 420 } = {}) {
  const react = makeFullHookReact()
  const savedSettings = []
  let capturedTimelineProps = null
  function StubTimeline(props) {
    capturedTimelineProps = props
    return h('div', { className: 'stub-timeline', 'data-stub-drawer': props.drawerMode ? '1' : '0' })
  }
  const ph1 = {
    phaseId: 'ph-1',
    ordinal: 1,
    title18: '架构设计',
    oneLine36: '选定方案 A',
    phaseType: 'design',
    startTurn: 1,
    endTurn: 1,
    startSeq: 1,
    endSeq: 3,
    loaded: true,
  }
  const win = {
    id: 'win-bm-1',
    path: 'D:/demo',
    ai: {
      sessionId: 'sess-bm-1',
      busy: false,
      loading: false,
      conv: {
        sessionId: 'sess-bm-1',
        rows: [
          { key: 'seq:1', kind: 'user', seq: 1, turn: 1, text: '讨论架构', time: 1000 },
          { key: 'seq:2', kind: 'assistant', seq: 2, turn: 1, text: '采用方案 A 抽屉布局', time: 2000 },
        ],
        hasMore: false,
        earliestSeq: 1,
      },
    },
  }
  const flowNodes = new Map()
  const scrollMemory = new Map()
  const phaseClient = {
    subscribe: () => () => {},
    hydrate: async () => {},
    getSessionState: () => ({ phases: [ph1], organizeJob: null, staleLegacyCount: 0 }),
  }
  const { AiUnitView } = createAiUnitView({
    h,
    React: react.api,
    rowsView: {
      Row: () => null,
      primitives: {},
      renderMarkdown: () => null,
    },
    TimelineView: StubTimeline,
    TurnSearchBar: () => null,
    flowNodes,
    scrollMemory,
    setFlowPinned: () => {},
    isFlowPinned: () => false,
    phaseClient,
    getSettings: () => ({
      ai: {
        panelPhaseChaptersEnabled: true,
        panelTimelineBookmarkDrawer: bookmarkDrawerSetting,
      },
    }),
    saveAiSettings: (patch) => savedSettings.push(patch),
    getDragSelection: () => [],
    setDropTarget: () => {},
    clearDropTarget: () => {},
    hideDropTip: () => {},
    references: { add: () => {} },
    focusWindowInput: () => {},
    setTip: () => {},
    baseName: (p) => p,
    loadEarlier: async () => ({ ok: true, hasMore: false }),
  })
  const render = (extraProps = {}) => {
    capturedTimelineProps = null
    react.reset()
    const raw = AiUnitView(Object.assign({ win, isActiveUnit: true, panelWidth }, extraProps))
    return expandComponents(raw)
  }
  return {
    react,
    win,
    ph1,
    savedSettings,
    scrollMemory,
    render,
    getTimelineProps: () => capturedTimelineProps,
    StubTimeline,
  }
}

await run(
  'AiUnitView bookmarkDrawer=true: renders workspace, spine, persistent flow, setting toggle & docked/overlay modes',
  () => {
    // Narrow (420px) -> overlay
    const narrow = makeUnitTestHarness({ bookmarkDrawerSetting: true, panelWidth: 420 })
    const t0 = narrow.render()
    const ws = findAll(t0, (n) => hasClass(n, 'fm-ai-workspace'))[0]
    assert.ok(ws, 'bookmark drawer mode mounts .fm-ai-workspace')
    assert.equal(ws.props['data-bm-layout'], 'overlay')
    assert.equal(findAll(t0, (n) => n.props && n.props['data-bm-spine'] === '1').length, 1, 'spine visible when closed')
    assert.equal(findAll(t0, (n) => hasClass(n, 'fm-ai-flow-shell')).length, 1, 'flow shell mounted')

    // Open settings menu and verify toggle
    const gearBtn = findAll(t0, (n) => n.props && n.props['data-ai-action'] === 'ai-settings')[0]
    gearBtn.props.onClick()
    const tSettings = narrow.render()
    const bmToggle = findAll(tSettings, (n) => n.props && n.props['data-ai-setting'] === 'timeline-bookmark-drawer')[0]
    assert.ok(bmToggle, 'settings menu renders timeline-bookmark-drawer toggle')
    assert.equal(bmToggle.props['aria-checked'], 'true')
    bmToggle.props.onClick()
    assert.deepEqual(narrow.savedSettings, [{ panelTimelineBookmarkDrawer: false }])

    // Open drawer via spine top button -> TimelineView(drawerMode: true) mounts WHILE flow-shell & toggle-all-phases stay mounted!
    const openBtn = findAll(t0, (n) => n.props && n.props['data-bm-action'] === 'open-drawer')[0]
    assert.ok(openBtn)
    openBtn.props.onClick({ stopPropagation() {} })
    const tOpen = narrow.render()
    assert.equal(
      findAll(tOpen, (n) => hasClass(n, 'fm-ai-flow-shell')).length,
      1,
      'flow shell stays mounted when drawer opens',
    )
    assert.equal(findAll(tOpen, (n) => hasClass(n, 'fm-bm-scrim')).length, 1, 'overlay drawer shows scrim')
    assert.equal(findAll(tOpen, (n) => hasClass(n, 'fm-bm-splitter')).length, 0, 'overlay drawer has no splitter')
    assert.equal(
      findAll(tOpen, (n) => n.props && n.props['data-ai-action'] === 'toggle-all-phases').length,
      1,
      'topbar toggle-all-phases stays available while bookmark drawer is open',
    )
    const tlNode = findAll(tOpen, (n) => n.type === narrow.StubTimeline)[0]
    assert.ok(tlNode, 'TimelineView mounted inside drawer')
    assert.equal(tlNode.props.drawerMode, true)
    assert.equal(tlNode.props.drawerLayout, 'overlay')

    // Wide (760px) -> docked + splitter, no scrim
    const wide = makeUnitTestHarness({ bookmarkDrawerSetting: true, panelWidth: 760 })
    const w0 = wide.render()
    assert.equal(findAll(w0, (n) => hasClass(n, 'fm-ai-workspace'))[0].props['data-bm-layout'], 'docked')
    findAll(w0, (n) => n.props && n.props['data-bm-action'] === 'open-drawer')[0].props.onClick({
      stopPropagation() {},
    })
    const wOpen = wide.render()
    assert.equal(findAll(wOpen, (n) => hasClass(n, 'fm-bm-splitter')).length, 1, 'docked drawer renders width splitter')
    assert.equal(findAll(wOpen, (n) => hasClass(n, 'fm-bm-scrim')).length, 0, 'docked drawer has no scrim')
    const wTl = findAll(wOpen, (n) => n.type === wide.StubTimeline)[0]
    assert.equal(wTl.props.drawerLayout, 'docked')
  },
)

await run('AiUnitView collapsed spine tick click jumps directly WITHOUT opening drawer', async () => {
  const harness = makeUnitTestHarness({ bookmarkDrawerSetting: true, panelWidth: 420 })
  const t0 = harness.render()
  const ph1Tick = findAll(t0, (n) => n.props && n.props['data-bm-tick'] === 'ph-1')[0]
  assert.ok(ph1Tick, 'spine color tick for ph-1 rendered')
  ph1Tick.props.onClick({ stopPropagation() {} })
  await new Promise((r) => setTimeout(r, 0))
  const tAfter = harness.render()
  assert.equal(
    findAll(tAfter, (n) => n.type === harness.StubTimeline).length,
    0,
    'clicking spine tick must NOT open drawer',
  )
  assert.equal(
    harness.scrollMemory.get('ai|win-bm-1|sess-bm-1')?.pinned,
    false,
    'clicking spine tick still jumps waterfall and unpins flow',
  )
})

await run(
  'AiUnitView bookmarkDrawer=false falls back cleanly to classic mutually-exclusive fullscreen TimelineView',
  () => {
    const classic = makeUnitTestHarness({ bookmarkDrawerSetting: false, panelWidth: 760 })
    const t0 = classic.render()
    assert.equal(
      findAll(t0, (n) => hasClass(n, 'fm-ai-workspace')).length,
      0,
      'classic mode renders no .fm-ai-workspace',
    )
    assert.equal(findAll(t0, (n) => n.props && n.props['data-bm-spine'] === '1').length, 0, 'classic mode hides spine')
    assert.equal(findAll(t0, (n) => hasClass(n, 'fm-ai-flow-shell')).length, 1)

    const headTlBtn = findAll(t0, (n) => n.props && n.props['data-ai-action'] === 'timeline-mode')[0]
    headTlBtn.props.onClick()
    const tClassicOpen = classic.render()
    assert.equal(
      findAll(tClassicOpen, (n) => hasClass(n, 'fm-ai-flow-shell')).length,
      0,
      'classic mode replaces flow shell',
    )
    const tlNode = findAll(tClassicOpen, (n) => n.type === classic.StubTimeline)[0]
    assert.ok(tlNode)
    assert.equal(Boolean(tlNode.props.drawerMode), false)
  },
)

await run('AiUnitView keyboard shortcuts: [ toggles drawer (ignores inputs) and Esc closes overlay only', () => {
  const narrow = makeUnitTestHarness({ bookmarkDrawerSetting: true, panelWidth: 420 })
  const t0 = narrow.render()
  const root = t0
  let prevented = 0
  // Inside INPUT -> ignored
  root.props.onKeyDown({
    key: '[',
    target: { tagName: 'INPUT' },
    preventDefault: () => {
      prevented += 1
    },
    stopPropagation: () => {},
  })
  assert.equal(prevented, 0, '[ inside INPUT must not be hijacked')
  assert.equal(findAll(narrow.render(), (n) => n.type === narrow.StubTimeline).length, 0)

  // Non-input -> opens drawer
  root.props.onKeyDown({
    key: '[',
    target: { tagName: 'DIV' },
    preventDefault: () => {
      prevented += 1
    },
    stopPropagation: () => {},
  })
  assert.equal(prevented, 1)
  const tOpen = narrow.render()
  assert.equal(findAll(tOpen, (n) => n.type === narrow.StubTimeline).length, 1, '[ opens drawer')

  // Esc closes overlay drawer
  tOpen.props.onKeyDown({
    key: 'Escape',
    target: { tagName: 'DIV' },
    preventDefault: () => {},
    stopPropagation: () => {},
  })
  assert.equal(findAll(narrow.render(), (n) => n.type === narrow.StubTimeline).length, 0, 'Esc closes overlay drawer')

  // Docked drawer stays open on Esc
  const wide = makeUnitTestHarness({ bookmarkDrawerSetting: true, panelWidth: 760 })
  const w0 = wide.render()
  w0.props.onKeyDown({ key: '[', target: { tagName: 'DIV' }, preventDefault: () => {}, stopPropagation: () => {} })
  const wOpen = wide.render()
  assert.equal(findAll(wOpen, (n) => n.type === wide.StubTimeline).length, 1)
  wOpen.props.onKeyDown({
    key: 'Escape',
    target: { tagName: 'DIV' },
    preventDefault: () => {},
    stopPropagation: () => {},
  })
  assert.equal(
    findAll(wide.render(), (n) => n.type === wide.StubTimeline).length,
    1,
    'Esc does not close docked drawer',
  )
})

await run(
  'app.js & ui-overlays chunk: lazy PhaseOrganizeModal export, dragShield injection & .fm-ai typeahead guard',
  async () => {
    const dir = path.dirname(fileURLToPath(import.meta.url))
    const appSrc = fs.readFileSync(path.join(dir, '..', 'src', 'app.js'), 'utf8')
    const overlaysMod = await import('../src/chunks/ui-overlays.js')
    assert.equal(
      typeof overlaysMod.createPhaseOrganizeModal,
      'function',
      'ui-overlays exports createPhaseOrganizeModal',
    )
    const { PhaseOrganizeModal } = overlaysMod.createPhaseOrganizeModal({ h })
    const modalTree = PhaseOrganizeModal({
      organizeModal: {
        mode: 'organize',
        scope: 'all',
        recentCount: 20,
        fromTurn: 1,
        estimatedTotal: 8,
        preserveManualLocks: true,
      },
      sessionId: 's-1',
      sessionPhases: [],
      effectivePhaseChaptersEnabled: true,
      setOrganizeModal: () => {},
      onSubmit: () => {},
    })
    assert.equal(findAll(modalTree, (n) => n.props && n.props['data-phase-modal-confirm'] === '1').length, 1)

    assert.ok(appSrc.includes('shield: dragShield'), 'app.js injects dragShield into createAiUnitView')
    assert.ok(appSrc.includes('LazyPhaseOrganizeModal'), 'app.js wires LazyPhaseOrganizeModal into createAiUnitView')
    assert.ok(
      appSrc.includes("closest('.fm-ai')") || appSrc.includes('closest(".fm-ai")'),
      'app.js guards file-list typeahead against events inside .fm-ai',
    )
  },
)

await run(
  '4-theme CSS guardrails: eager spine/callout/skeleton, lazy drawer polish, zero scrolling backdrop-filter & Light overrides',
  () => {
    // 1. Eager AI_CSS contains workspace, spine, tick, callout, and offscreen drawer skeleton (pitfalls.md #35)
    for (const sel of ['.fm-ai-workspace', '.fm-bm-spine', '.fm-bm-tick', '.fm-bm-callout', '.fm-bm-drawer']) {
      assert.ok(AI_CSS.includes(sel), `AI_CSS must include eager selector ${sel}`)
    }
    assert.equal(AI_CSS.includes('.fm-phase-modal-backdrop'), false, '.fm-phase-modal-* moved out of eager AI_CSS')

    // 2. Lazy OVERLAYS_CSS contains full drawer modes, splitter, reading highlights, filter bar & offloaded modal CSS
    for (const sel of [
      '.fm-bm-drawer.is-overlay',
      '.fm-bm-drawer.is-docked',
      '.fm-bm-splitter',
      '.fm-tl-chapter.is-reading',
      '.fm-ai-timeline-item.is-reading-turn',
      '.fm-tl-filter-row',
      '.fm-phase-modal-backdrop',
    ]) {
      assert.ok(OVERLAYS_CSS.includes(sel), `OVERLAYS_CSS must include ${sel}`)
    }

    // Zero backdrop-filter on scrolling cards/items & docked/closed drawer (pitfalls.md #24);
    // Glass overlay drawer container itself uses real frosted blur when open, and resets to none when closed.
    const checkNoScrollingBackdrop = (css, label) => {
      const blocks = css.split('}')
      for (const block of blocks) {
        const idx = block.indexOf('{')
        if (idx < 0) continue
        const selector = block.slice(0, idx)
        const body = block.slice(idx + 1)
        const isAllowedOpenGlassOverlay =
          /\[data-fm-theme="glass"\][^{]*\.fm-bm-drawer\.is-overlay(?!\.is-closed)/.test(selector)
        if (
          /\.fm-tl-chapter|\.fm-ai-timeline-item|\.fm-bm-drawer\.is-docked/.test(selector) ||
          (/\.fm-bm-drawer/.test(selector) && !isAllowedOpenGlassOverlay && !/\.is-closed/.test(selector))
        ) {
          assert.equal(
            /backdrop-filter/i.test(body),
            false,
            `${label}: must NOT apply backdrop-filter to ${selector.trim()}`,
          )
        }
      }
    }
    checkNoScrollingBackdrop(AI_CSS, 'AI_CSS')
    checkNoScrollingBackdrop(OVERLAYS_CSS, 'OVERLAYS_CSS')
    checkNoScrollingBackdrop(LIGHT_CSS, 'LIGHT_CSS')

    // 3. Light Solid & Light Glass overrides exist and spine ticks have readable opacity >= 0.6
    for (const sel of [
      '.fm-bm-spine',
      '.fm-bm-tick',
      '.fm-bm-drawer.is-overlay',
      '.fm-bm-drawer.is-docked',
      '.fm-bm-callout',
    ]) {
      assert.ok(LIGHT_CSS.includes(sel), `LIGHT_CSS must include Light override for ${sel}`)
    }
    const lightTickMatch = LIGHT_CSS.match(/\.fm-bm-tick\{[^}]*opacity:\s*([0-9.]+)/)
    assert.ok(lightTickMatch, 'LIGHT_CSS defines explicit .fm-bm-tick opacity')
    assert.ok(Number(lightTickMatch[1]) >= 0.6, `Light .fm-bm-tick opacity must be >= 0.6, got ${lightTickMatch[1]}`)
  },
)

await run('Audit Fix #1: spine callout hoists to .fm-root, clamps viewportWidth & dismisses on scroll', () => {
  // 1a. viewportWidth clamping prevents right-edge overflow
  const clampedRight = computeSpineCalloutPlacement({
    tickRect: { left: 260, right: 280, top: 120, height: 16 },
    viewportWidth: 320,
    viewportHeight: 600,
    calloutWidth: 228,
    calloutHeight: 116,
  })
  assert.ok(clampedRight.left >= 8, `left >= 8, got ${clampedRight.left}`)
  assert.ok(clampedRight.left + 228 <= 320 - 8, `callout fits inside viewportWidth=320, left=${clampedRight.left}`)

  // 1b. BookmarkSpine with calloutHoisted=true does NOT render .fm-bm-callout inside transformed .fm-bm-spine
  const { BookmarkSpine } = createBookmarkSpine({ h })
  const tick = {
    id: 'ph-1',
    ordinal: 1,
    title18: '调研',
    oneLine36: '结论',
    phaseType: 'research',
    typeLabel: '调研',
    turnCount: 2,
    loaded: true,
    isOngoing: false,
  }
  const hoistedTree = BookmarkSpine({
    phases: [
      { phaseId: 'ph-1', ordinal: 1, title18: '调研', phaseType: 'research', startTurn: 1, endTurn: 2, loaded: true },
    ],
    turns: [
      { turn: 1, seq: 10 },
      { turn: 2, seq: 20 },
    ],
    activePhaseId: 'ph-1',
    phaseChaptersEnabled: true,
    calloutHoisted: true,
    hoverState: { tick, left: 40, top: 100 },
    onHoverChange: () => {},
  })
  assert.equal(
    findAll(hoistedTree, (n) => n.props && n.props['data-bm-callout']).length,
    0,
    'hoisted mode must not render .fm-bm-callout inside transformed .fm-bm-spine',
  )
  const portalCallout = renderBookmarkSpineCallout(h, { tick, left: 40, top: 100 })
  assert.ok(
    portalCallout && portalCallout.props['data-bm-callout'] === 'ph-1',
    'shared callout renderer outputs .fm-bm-callout',
  )

  // 1c. Desktop & app.js wire top-level spineCallout into .fm-root
  const dir = path.dirname(fileURLToPath(import.meta.url))
  const desktopSrc = fs.readFileSync(path.join(dir, '..', 'src', 'desktop', 'desktop.js'), 'utf8')
  const appSrc = fs.readFileSync(path.join(dir, '..', 'src', 'app.js'), 'utf8')
  assert.ok(desktopSrc.includes('renderBookmarkSpineCallout'), 'desktop.js renders .fm-bm-callout at .fm-root level')
  assert.ok(appSrc.includes('setSpineCallout'), 'app.js passes setSpineCallout into createAiUnitView')
})

await run(
  'Audit Fix #2: background loadEarlier pins anchor across virtualization & re-checks bottom-pin after await',
  async () => {
    const reducer = createConversationReducer({ trace: () => {}, build: 'test' })
    const makeRecs = (turn, baseSeq) => [
      { event: { type: 'turn/start', seq: baseSeq, time: baseSeq * 1000, data: { turn } } },
      {
        event: {
          type: 'user/message',
          seq: baseSeq + 1,
          time: baseSeq * 1000 + 10,
          data: { source: { kind: 'user' }, content: [{ type: 'text', text: `问题 ${turn}` }] },
        },
      },
      {
        event: {
          type: 'assistant/message',
          seq: baseSeq + 2,
          time: baseSeq * 1000 + 20,
          data: { turn, message: { role: 'assistant', content: [{ type: 'text', text: `回答 ${turn}` }] } },
        },
      },
      {
        event: {
          type: 'turn/end',
          seq: baseSeq + 3,
          time: baseSeq * 1000 + 30,
          data: { turn, reason: { kind: 'ok' } },
        },
      },
    ]

    const viewState = createWindowViewState()
    assert.equal(typeof viewState.setPagingAnchorKey, 'function', 'viewState exposes setPagingAnchorKey')
    assert.equal(typeof viewState.getPagingAnchorKey, 'function', 'viewState exposes getPagingAnchorKey')

    const conv = reducer.createConversation('s-pin-1')
    reducer.applyFrame(conv, { type: 'snapshot', cursor: 200, hasMore: true, records: makeRecs(5, 100) })
    const win = { id: 'w-pin-1', ai: { sessionId: 's-pin-1', conv } }
    let seenPinDuringPatch = ''
    const fakeItem = {
      hidden: false,
      getAttribute: (k) => (k === 'data-row-key' ? 'seq:101' : 'user'),
      getBoundingClientRect: () => ({ top: 100, bottom: 180, height: 80 }),
    }
    const fakeFlow = {
      isConnected: true,
      style: { overflowAnchor: '' },
      scrollTop: 300,
      scrollHeight: 1000,
      clientHeight: 400,
      getBoundingClientRect: () => ({ top: 0, height: 400 }),
      querySelectorAll: () => [fakeItem],
      addEventListener: () => {},
      removeEventListener: () => {},
    }
    viewState.flowNodes.set('w-pin-1', fakeFlow)
    viewState.setFlowPinned('w-pin-1', false)

    const rafQueue = []
    const prevRaf = globalThis.requestAnimationFrame
    globalThis.requestAnimationFrame = (cb) => {
      rafQueue.push(cb)
      return rafQueue.length
    }
    try {
      const actions = createSessionActions({
        getState: () => ({ windows: [win] }),
        rpc: async () => ({ hasMore: false, records: makeRecs(1, 1) }),
        windowById: () => win,
        patchWindow: () => {},
        patchWindowAi: (_id, p) => {
          seenPinDuringPatch = viewState.getPagingAnchorKey('w-pin-1')
          Object.assign(win.ai, p)
        },
        createConversation: reducer.createConversation,
        applyEvent: reducer.applyEvent,
        convCache: new Map(),
        polling: { start: () => {}, stop: () => {} },
        viewState,
        sessionMeta: new Map(),
        samePath: (a, b) => a === b,
        loadSessions: async () => {},
        loadWorkspaces: async () => {},
        isDeletedWorkspacePath: () => false,
        debugLog: () => {},
        describeError: (e) => String(e),
        setTip: () => {},
        flowNodes: viewState.flowNodes,
      })
      await actions.loadEarlier('w-pin-1', { background: true })
      assert.equal(seenPinDuringPatch, 'seq:101', 'anchor key must be pinned BEFORE patchWindowAi runs virtualization')
      while (rafQueue.length > 0) rafQueue.shift()()
      assert.equal(viewState.getPagingAnchorKey('w-pin-1'), '', 'anchor pin cleared after settle finishes')

      // TOCTOU race: if user becomes pinned to bottom WHILE RPC is in-flight, settle must abort & stay pinned
      const convRace = reducer.createConversation('s-race')
      reducer.applyFrame(convRace, { type: 'snapshot', cursor: 200, hasMore: true, records: makeRecs(5, 100) })
      const winRace = { id: 'w-race', ai: { sessionId: 's-race', conv: convRace } }
      let pinnedFlag = false
      const unpinCalls = []
      const actionsRace = createSessionActions({
        getState: () => ({ windows: [winRace] }),
        rpc: async () => {
          pinnedFlag = true
          return { hasMore: false, records: makeRecs(1, 1) }
        },
        windowById: () => winRace,
        patchWindow: () => {},
        patchWindowAi: (_id, p) => Object.assign(winRace.ai, p),
        createConversation: reducer.createConversation,
        applyEvent: reducer.applyEvent,
        convCache: new Map(),
        polling: { start: () => {}, stop: () => {} },
        viewState: {
          isFlowPinned: () => pinnedFlag,
          setFlowPinned: (_id, v) => unpinCalls.push(v),
        },
        sessionMeta: new Map(),
        samePath: (a, b) => a === b,
        loadSessions: async () => {},
        loadWorkspaces: async () => {},
        isDeletedWorkspacePath: () => false,
        debugLog: () => {},
        describeError: (e) => String(e),
        setTip: () => {},
        flowNodes: new Map([['w-race', fakeFlow]]),
      })
      await actionsRace.loadEarlier('w-race', { background: true })
      assert.equal(rafQueue.length, 0, 'TOCTOU: must NOT schedule settle if user became pinned during await')
      assert.deepEqual(unpinCalls, [], 'TOCTOU: must NOT unpin user who scrolled to bottom during await')
    } finally {
      globalThis.requestAnimationFrame = prevRaf
    }
  },
)

await run(
  'Audit Fix #3: Esc dismisses strictly one layer at a time (filter -> settings/search/modal -> overlay drawer)',
  () => {
    const reactSearch = makeReactStub()
    const { TurnSearchBar } = createTurnSearchBar({ h, React: reactSearch.api, rpc: null })
    let searchClosed = 0
    let searchStopped = 0
    reactSearch.reset()
    const searchTree = TurnSearchBar({
      sessionId: 's-esc',
      turns: [],
      onClose: () => {
        searchClosed += 1
      },
    })
    const searchInput = findAll(searchTree, (n) => n.type === 'input' && hasClass(n, 'fm-ai-search-input'))[0]
    assert.ok(searchInput)
    searchInput.props.onKeyDown({
      key: 'Escape',
      preventDefault: () => {},
      stopPropagation: () => {
        searchStopped += 1
      },
    })
    assert.equal(searchClosed, 1)
    assert.equal(searchStopped, 1, 'TurnSearchBar Escape must stopPropagation')

    const reactTl = makeReactStub()
    const { TimelineView } = createTimelineView({ h, React: reactTl.api })
    const tlProps = {
      sessionId: 's-esc-tl',
      turns: [{ turn: 1, seq: 10, anchorKey: 'seq:10', title22: '测试', userExcerpt: '测试', fullText: '测试' }],
      phases: [],
      phaseChaptersEnabled: true,
      drawerMode: true,
      drawerLayout: 'overlay',
    }
    reactTl.reset()
    const tl1 = TimelineView(tlProps)
    const filterInp = findAll(tl1, (n) => n.props && n.props['data-tl-filter-input'] === '1')[0]
    filterInp.props.onChange({ target: { value: 'abc' } })
    reactTl.reset()
    const tl2 = TimelineView(tlProps)
    const filterInp2 = findAll(tl2, (n) => n.props && n.props['data-tl-filter-input'] === '1')[0]
    let filterStopped = 0
    filterInp2.props.onKeyDown({
      key: 'Escape',
      preventDefault: () => {},
      stopPropagation: () => {
        filterStopped += 1
      },
    })
    assert.equal(filterStopped, 1, '1st Esc on non-empty filter input clears filter & stops propagation')
    reactTl.reset()
    const tl3 = TimelineView(tlProps)
    assert.equal(findAll(tl3, (n) => n.props && n.props['data-tl-filter-input'] === '1')[0].props.value, '')

    const narrow = makeUnitTestHarness({ bookmarkDrawerSetting: true, panelWidth: 420 })
    const t0 = narrow.render()
    findAll(t0, (n) => n.props && n.props['data-bm-action'] === 'open-drawer')[0].props.onClick({
      stopPropagation() {},
    })
    findAll(t0, (n) => n.props && n.props['data-ai-action'] === 'ai-settings')[0].props.onClick()
    const tBothOpen = narrow.render()
    assert.equal(findAll(tBothOpen, (n) => hasClass(n, 'fm-ai-settings-menu')).length, 1)
    assert.equal(findAll(tBothOpen, (n) => n.type === narrow.StubTimeline).length, 1)

    tBothOpen.props.onKeyDown({
      key: 'Escape',
      target: { tagName: 'DIV' },
      preventDefault: () => {},
      stopPropagation: () => {},
    })
    const tAfterFirstEsc = narrow.render()
    assert.equal(
      findAll(tAfterFirstEsc, (n) => hasClass(n, 'fm-ai-settings-menu')).length,
      0,
      '1st Esc closes settings',
    )
    assert.equal(
      findAll(tAfterFirstEsc, (n) => n.type === narrow.StubTimeline).length,
      1,
      '1st Esc keeps overlay drawer open',
    )

    tAfterFirstEsc.props.onKeyDown({
      key: 'Escape',
      target: { tagName: 'DIV' },
      preventDefault: () => {},
      stopPropagation: () => {},
    })
    const tAfterSecondEsc = narrow.render()
    assert.equal(
      findAll(tAfterSecondEsc, (n) => n.type === narrow.StubTimeline).length,
      0,
      '2nd Esc closes overlay drawer',
    )
  },
)

await run(
  'Audit Fix #4 & #5: eager .fm-bm-drawer.is-overlay positioning, visibility delay & docked-closing spine guard',
  () => {
    assert.ok(
      /\.fm-bm-drawer\.is-overlay\{[^}]*position:absolute[^}]*left:0/.test(AI_CSS),
      'AI_CSS must position open .fm-bm-drawer.is-overlay absolutely to prevent first-open flex-flow shove',
    )
    assert.ok(
      /\.fm-bm-drawer\.is-overlay\.is-closed\{[^}]*visibility\s+0s\s+linear\s+\d+ms/.test(OVERLAYS_CSS + AI_CSS),
      'overlay close transition must delay visibility:hidden',
    )
    assert.ok(
      /\.fm-bm-drawer\.is-docked\.is-closed\{[^}]*visibility\s+0s\s+linear\s+\d+ms/.test(OVERLAYS_CSS + AI_CSS),
      'docked close transition must delay visibility:hidden',
    )
    const closingDocked = resolveBookmarkDrawerLayout({
      workspaceWidth: 760,
      drawerOpen: false,
      drawerClosing: true,
      drawerWidth: 276,
      editMode: false,
      hasContent: true,
    })
    assert.equal(
      closingDocked.spineVisible,
      false,
      'visual spine waits while docked drawer slides out (no Glass bleed)',
    )
    assert.equal(
      closingDocked.spineInsetReserved,
      true,
      'spine left inset is reserved immediately at t=0ms on close to prevent second horizontal shift',
    )
    assert.equal(
      closingDocked.flowBaseLeftPx,
      22,
      'flowBaseLeftPx switches to 22 immediately on close so spine mount at 260ms causes zero layout shift',
    )
  },
)

await run('Audit Fix #6: LazyNotificationCenterDrawer preserves eager .fm-nc-col shell & chunk error recovery', () => {
  const dir = path.dirname(fileURLToPath(import.meta.url))
  const appSrc = fs.readFileSync(path.join(dir, '..', 'src', 'app.js'), 'utf8')
  const start = appSrc.indexOf('function LazyNotificationCenterDrawer')
  const slice = appSrc.slice(start, start + 2400)
  assert.ok(
    slice.includes('useOverlayChunkWithFeedback'),
    'LazyNotificationCenterDrawer surfaces chunk error via toast',
  )
  assert.ok(slice.includes('data-fm-nc-drawer'), 'LazyNotificationCenterDrawer keeps eager .fm-nc-col shell')
  assert.ok(slice.includes('ErrorCard'), 'LazyNotificationCenterDrawer renders ErrorCard retry/close on chunk error')
})

await run(
  'Live UI Bug #1 & #2: overlay drawer z-index beats sticky bar & Glass overlay applies blur(28px) frosted backdrop',
  () => {
    const extractZ = (css, re, label) => {
      const m = css.match(re)
      assert.ok(m, `${label} must define z-index`)
      return Number(m[1])
    }
    const stickyZ = extractZ(AI_CSS, /\.fm-phase-sticky-slot\{[^}]*z-index:\s*(\d+)/, '.fm-phase-sticky-slot')
    const vscrollZ = extractZ(AI_CSS, /\.fm-ai-vscroll\{[^}]*z-index:\s*(\d+)/, '.fm-ai-vscroll')
    const scrimZ = extractZ(AI_CSS, /\.fm-bm-scrim\{[^}]*z-index:\s*(\d+)/, '.fm-bm-scrim')
    const eagerOverlayZ = extractZ(
      AI_CSS,
      /\.fm-bm-drawer\.is-overlay\{[^}]*z-index:\s*(\d+)/,
      'AI_CSS .fm-bm-drawer.is-overlay',
    )
    const lazyOverlayZ = extractZ(
      OVERLAYS_CSS,
      /\.fm-bm-drawer\.is-overlay\{[^}]*z-index:\s*(\d+)/,
      'OVERLAYS_CSS .fm-bm-drawer.is-overlay',
    )
    const modalZ = extractZ(
      OVERLAYS_CSS,
      /\.fm-phase-modal-backdrop\{[^}]*z-index:\s*(\d+)/,
      '.fm-phase-modal-backdrop',
    )
    assert.ok(vscrollZ > stickyZ, `vscroll z-index (${vscrollZ}) must exceed sticky bar (${stickyZ})`)
    assert.ok(scrimZ > vscrollZ, `scrim z-index (${scrimZ}) must exceed vscroll (${vscrollZ})`)
    assert.ok(scrimZ > stickyZ, `scrim z-index (${scrimZ}) must exceed sticky bar (${stickyZ})`)
    assert.ok(eagerOverlayZ > scrimZ, `eager overlay z-index (${eagerOverlayZ}) must exceed scrim (${scrimZ})`)
    assert.equal(lazyOverlayZ, eagerOverlayZ, 'lazy and eager overlay z-index must match')
    assert.ok(lazyOverlayZ < modalZ, `overlay z-index (${lazyOverlayZ}) must stay below modal (${modalZ})`)
    assert.ok(
      /\.fm-ai-workspace\s+\.fm-ai-flow-shell\{[^}]*z-index:\s*1\b/.test(AI_CSS),
      '.fm-ai-flow-shell inside workspace must establish low stacking context (z-index: 1)',
    )

    // Bug 2: Dark Glass & Light Glass overlay drawers use translucent frosted blur(28px) saturate(180%)
    const darkGlassOverlay = OVERLAYS_CSS.match(
      /\.fm-root\[data-fm-theme="glass"\]\s+\.fm-bm-drawer\.is-overlay\{([^}]+)\}/,
    )
    assert.ok(darkGlassOverlay, 'OVERLAYS_CSS must style Dark Glass .fm-bm-drawer.is-overlay')
    assert.ok(
      /backdrop-filter:blur\(28px\)\s*saturate\(180%\)/.test(darkGlassOverlay[1]),
      'Dark Glass overlay drawer must apply blur(28px) saturate(180%)',
    )
    assert.ok(
      /rgba\(\s*20\s*,\s*24\s*,\s*36\s*,\s*\.66\s*\)/.test(darkGlassOverlay[1]),
      'Dark Glass overlay drawer must use .66 dark translucent fill (not 8% --dsw-alias-bg-layer-1)',
    )

    const lightGlassOverlay = LIGHT_CSS.match(
      /\.fm-root\[data-fm-theme="glass"\]\[data-fm-appearance="light"\]\s+\.fm-bm-drawer\.is-overlay\{([^}]+)\}/,
    )
    assert.ok(lightGlassOverlay, 'LIGHT_CSS must style Light Glass .fm-bm-drawer.is-overlay')
    assert.ok(
      /backdrop-filter:blur\(28px\)\s*saturate\(180%\)/.test(lightGlassOverlay[1]),
      'Light Glass overlay drawer must apply blur(28px) saturate(180%)',
    )
    assert.ok(/\.70/.test(lightGlassOverlay[1]), 'Light Glass overlay drawer must use .70 translucent fill')

    // Closed Glass overlay disables backdrop-filter to avoid offscreen GPU cost
    assert.ok(
      /\.fm-bm-drawer\.is-overlay\.is-closed\{[^}]*backdrop-filter:none/.test(OVERLAYS_CSS + AI_CSS),
      'Closed overlay drawer must reset backdrop-filter:none',
    )

    // Dark Glass docked drawer gets crisp dark glass fill instead of 8% milky white
    const darkGlassDocked = OVERLAYS_CSS.match(
      /\.fm-root\[data-fm-theme="glass"\]\s+\.fm-bm-drawer\.is-docked\{([^}]+)\}/,
    )
    assert.ok(darkGlassDocked, 'OVERLAYS_CSS must style Dark Glass .fm-bm-drawer.is-docked')
    assert.equal(/backdrop-filter/i.test(darkGlassDocked[1]), false, 'Docked drawer must remain zero backdrop-filter')
  },
)

await run(
  'Live UI Bug #3: Scrollspy resolves atBottom ongoing/last chapter, seq-first matching & skips phase-seam rows',
  () => {
    const phases = [
      {
        phaseId: 'ph-1',
        ordinal: 1,
        title18: '设计',
        phaseType: 'design',
        startTurn: 1,
        endTurn: 4,
        startSeq: 1,
        endSeq: 20,
        loaded: true,
      },
      {
        phaseId: 'ph-2',
        ordinal: 2,
        title18: '打磨',
        phaseType: 'polish',
        startTurn: 5,
        endTurn: 10,
        startSeq: 21,
        endSeq: 50,
        loaded: true,
      },
      {
        phaseId: 'ph-3',
        ordinal: 3,
        title18: '讨论',
        phaseType: 'discuss',
        startTurn: 11,
        endTurn: 25,
        startSeq: 51,
        endSeq: 120,
        loaded: true,
      },
    ]
    const turns = [
      { turn: 1, seq: 5, startSeq: 1, endSeq: 5, anchorKey: 'seq:5' },
      { turn: 8, seq: 35, startSeq: 30, endSeq: 35, anchorKey: 'seq:35' },
      { turn: 25, seq: 118, startSeq: 110, endSeq: 120, anchorKey: 'seq:118' },
      { turn: 26, hostTurn: 8, seq: 130, startSeq: 125, endSeq: 135, anchorKey: 'seq:130' },
    ]

    // 3a. At bottom with ongoing tail -> ALWAYS lights up __ongoing__ even if sticky/top row is earlier chapter
    const bottomOngoing = resolveReadingAnchor({
      stickyPhaseId: 'ph-3',
      visibleRows: [{ rowKey: 'seq:118', ownerPhaseId: 'ph-3', seq: 118, turn: 25 }],
      phases,
      turns,
      atBottom: true,
    })
    assert.equal(bottomOngoing.activePhaseId, BOOKMARK_SPINE_ONGOING_ID)
    assert.equal(bottomOngoing.activeTurn, 26)

    // 3b. At bottom with NO ongoing tail -> lights up last closed chapter
    const bottomClosed = resolveReadingAnchor({
      stickyPhaseId: 'ph-2',
      visibleRows: [{ rowKey: 'seq:35', ownerPhaseId: 'ph-2', seq: 35, turn: 8 }],
      phases,
      turns: turns.slice(0, 3),
      atBottom: true,
    })
    assert.equal(bottomClosed.activePhaseId, 'ph-3')
    assert.equal(bottomClosed.activeTurn, 25)

    // 3c. Mid-scroll open-tail row whose raw hostTurn (8) collides with ph-2 (5..10), but seq (130) > lastClosed endSeq (120)
    const seqWins = resolveReadingAnchor({
      stickyPhaseId: '',
      visibleRows: [{ rowKey: 'seq:130', ownerPhaseId: '', seq: 130, turn: 8 }],
      phases,
      turns,
      atBottom: false,
    })
    assert.equal(
      seqWins.activePhaseId,
      BOOKMARK_SPINE_ONGOING_ID,
      'seq > lastClosed.endSeq must resolve to __ongoing__, not ph-2',
    )
    assert.equal(seqWins.activeTurn, 26, 'seq-resolved canonical turn must be 26, not raw hostTurn 8')

    // 3d. Skips metadata-less phase-seam divider row to inspect the actual content row below it
    const skipSeam = resolveReadingAnchor({
      stickyPhaseId: '',
      visibleRows: [
        { rowKey: 'phase-seam:ph-2', ownerPhaseId: '', seq: 0, turn: 0 },
        { rowKey: 'seq:118', ownerPhaseId: 'ph-3', seq: 118, turn: 25 },
      ],
      phases,
      turns,
      atBottom: false,
    })
    assert.equal(skipSeam.activePhaseId, 'ph-3')
    assert.equal(skipSeam.activeTurn, 25)

    // 3e. Ongoing dot active reading state overrides base .is-ongoing opacity & glows green (#30d158)
    assert.ok(
      /\.fm-bm-tick\.is-ongoing\.is-reading\{[^}]*opacity:1[^}]*#30d158/.test(AI_CSS),
      'ongoing dot .is-reading must restore opacity:1 and glow green #30d158',
    )
  },
)

await run(
  'Live UI Bug #4: spine hover callout survives re-render layout effects & matches prototype copy/geometry',
  () => {
    // 4a. Real dep-tracked useLayoutEffect harness simulating Desktop re-render when setSpineCallout patches store
    const slots = []
    const pendingLayouts = []
    let cursor = 0
    const depsEqual = (a, b) => {
      if (!a || !b || a.length !== b.length) return false
      for (let i = 0; i < a.length; i += 1) {
        if (!Object.is(a[i], b[i])) return false
      }
      return true
    }
    const reactApi = {
      useState(init) {
        const idx = cursor++
        if (idx >= slots.length) slots.push({ val: typeof init === 'function' ? init() : init })
        return [
          slots[idx].val,
          (next) => {
            slots[idx].val = typeof next === 'function' ? next(slots[idx].val) : next
          },
        ]
      },
      useRef(init) {
        const idx = cursor++
        if (idx >= slots.length) slots.push({ current: init })
        return slots[idx]
      },
      useMemo(fn, deps) {
        const idx = cursor++
        const prev = slots[idx]
        if (prev && depsEqual(prev.deps, deps)) return prev.val
        const val = fn()
        slots[idx] = { deps, val }
        return val
      },
      useCallback(fn) {
        return fn
      },
      useEffect() {},
      useLayoutEffect(fn, deps) {
        const idx = cursor++
        const prev = slots[idx]
        if (!prev || !depsEqual(prev.deps, deps)) {
          slots[idx] = { deps, cleanup: prev ? prev.cleanup : null }
          pendingLayouts.push({ idx, fn })
        }
      },
    }

    let globalCallout = null
    const listeners = new Map()
    const fakeFlow = {
      scrollTop: 0,
      scrollHeight: 600,
      clientHeight: 600,
      offsetWidth: 400,
      clientWidth: 400,
      style: {},
      getBoundingClientRect: () => ({ left: 0, right: 400, top: 0, bottom: 600, width: 400, height: 600 }),
      querySelectorAll: () => [],
      addEventListener: (t, fn) => listeners.set(t, fn),
      removeEventListener: (t) => listeners.delete(t),
    }
    const win = {
      id: 'win-hover-1',
      path: 'D:/demo',
      ai: {
        sessionId: 'sess-hover-1',
        busy: false,
        loading: false,
        conv: {
          sessionId: 'sess-hover-1',
          rows: [
            { key: 'seq:1', kind: 'user', seq: 1, turn: 1, text: '问题1', time: 1000 },
            { key: 'seq:2', kind: 'assistant', seq: 2, turn: 1, text: '回答1', time: 2000 },
          ],
          hasMore: false,
          earliestSeq: 1,
        },
      },
    }
    const ph1 = {
      phaseId: 'ph-h1',
      ordinal: 1,
      title18: '温度场实现与 Halo 守恒',
      oneLine36: '完成扩散循环、修 Z 轴伪影并 8 线程哈希一致',
      phaseType: 'implement',
      startTurn: 1,
      endTurn: 1,
      startSeq: 1,
      endSeq: 2,
      loaded: true,
    }
    const phaseStateObj = { phases: [ph1], organizeJob: null, staleLegacyCount: 0 }
    const flowNodes = new Map([['win-hover-1', fakeFlow]])
    const { AiUnitView } = createAiUnitView({
      h,
      React: reactApi,
      rowsView: { Row: () => null, primitives: { renderIcon: () => null }, renderMarkdown: () => null },
      TimelineView: () => null,
      TurnSearchBar: () => null,
      flowNodes,
      scrollMemory: new Map(),
      setFlowPinned: () => {},
      isFlowPinned: () => true,
      phaseClient: {
        subscribe: () => () => {},
        hydrate: async () => {},
        getSessionState: () => phaseStateObj,
      },
      setSpineCallout: (next) => {
        globalCallout = typeof next === 'function' ? next(globalCallout) : next
      },
      getSettings: () => ({ ai: { panelPhaseChaptersEnabled: true, panelTimelineBookmarkDrawer: true } }),
      saveAiSettings: () => {},
      getDragSelection: () => [],
      setDropTarget: () => {},
      clearDropTarget: () => {},
      hideDropTip: () => {},
      references: { add: () => {} },
      focusWindowInput: () => {},
      setTip: () => {},
      baseName: (p) => p,
      loadEarlier: async () => ({ ok: true, hasMore: false }),
    })

    const prevWin = globalThis.window
    globalThis.window = {
      innerWidth: 1200,
      innerHeight: 800,
      addEventListener() {},
      removeEventListener() {},
      requestAnimationFrame: (fn) => {
        fn()
        return 1
      },
      cancelAnimationFrame() {},
    }
    try {
      const renderAndFlush = () => {
        cursor = 0
        pendingLayouts.length = 0
        const tree = expandComponents(AiUnitView({ win, isActiveUnit: true, panelWidth: 420 }))
        while (pendingLayouts.length > 0) {
          const item = pendingLayouts.shift()
          const hook = slots[item.idx]
          if (hook && typeof hook.cleanup === 'function') hook.cleanup()
          const cleanup = item.fn()
          if (hook) hook.cleanup = typeof cleanup === 'function' ? cleanup : null
        }
        return tree
      }

      const tree0 = renderAndFlush()
      const tickBtn = findAll(tree0, (n) => n.props && n.props['data-bm-tick'] === 'ph-h1')[0]
      assert.ok(tickBtn, 'spine tick button must render')
      // Hover tick -> sets globalCallout -> triggers Desktop re-render -> flushes useLayoutEffect
      tickBtn.props.onPointerEnter({
        currentTarget: {
          getBoundingClientRect: () => ({ left: 6, right: 13, top: 200, height: 18 }),
          closest: () => ({ getBoundingClientRect: () => ({ left: 0, right: 18, top: 140, height: 120 }) }),
        },
      })
      assert.ok(globalCallout && globalCallout.tick && globalCallout.tick.id === 'ph-h1', 'hover sets globalCallout')
      // Simulate Desktop re-rendering AiUnitView due to store.patch({ spineCallout })
      renderAndFlush()
      assert.ok(
        globalCallout && globalCallout.tick && globalCallout.tick.id === 'ph-h1',
        'globalCallout must survive re-render and sticky useLayoutEffect without being synchronously wiped to null',
      )
      // Placement must clear the widened 24px hover spine edge (0 + 24 + gap >= 32)
      assert.ok(globalCallout.left >= 32, `callout left (${globalCallout.left}) must clear widened 24px spine`)
    } finally {
      globalThis.window = prevWin
    }

    // 4b. Callout copy matches prototype 图 4 and uses green polish pill for ongoing
    const chCallout = renderBookmarkSpineCallout(h, {
      tick: {
        id: 'ph-h1',
        ordinal: 3,
        title18: '温度场实现与 Halo 守恒',
        oneLine36: '完成扩散循环',
        phaseType: 'implement',
        typeLabel: '实现',
        turnCount: 3,
        loaded: true,
        isOngoing: false,
      },
      left: 34,
      top: 120,
    })
    assert.ok(
      JSON.stringify(chCallout).includes('点击直达本章（点顶部书签展开大纲）'),
      'chapter callout footer must include prototype hint copy',
    )
    const ongoingCallout = renderBookmarkSpineCallout(h, {
      tick: {
        id: BOOKMARK_SPINE_ONGOING_ID,
        ordinal: 0,
        title18: '进行中',
        oneLine36: '最近 1 轮未闭合对话',
        phaseType: 'ongoing',
        typeLabel: '进行中',
        turnCount: 1,
        loaded: true,
        isOngoing: true,
      },
      left: 34,
      top: 200,
    })
    const ongoingPill = findAll(ongoingCallout, (n) => hasClass(n, 'fm-ph-pill'))[0]
    assert.ok(hasClass(ongoingPill, 'fm-ph-type-polish'), 'ongoing callout pill uses green polish token')
  },
)

await run(
  'Live UI Bug #5: drawer compact typography matches prototype & "N 轮" aligns flush right with hover (i) swap',
  () => {
    // 5a. TimelineView marks closed chapter headbar with .has-info when rationale handler exists, never on ongoing
    const react = makeReactStub()
    const { TimelineView } = createTimelineView({ h, React: react.api })
    react.reset()
    const tree = TimelineView({
      sessionId: 's-bug5',
      turns: [
        { turn: 1, seq: 10, anchorKey: 'seq:10', title22: 'T1', userExcerpt: 'U1', fullText: 'A1' },
        { turn: 2, seq: 20, anchorKey: 'seq:20', title22: 'T2', userExcerpt: 'U2', fullText: 'A2' },
      ],
      phases: [
        {
          phaseId: 'ph-1',
          ordinal: 1,
          title18: '验收重构后的客户端',
          oneLine36: '验证完成',
          phaseType: 'debug',
          startTurn: 1,
          endTurn: 1,
          startSeq: 10,
          endSeq: 15,
          loaded: true,
        },
      ],
      phaseChaptersEnabled: true,
      drawerMode: true,
      drawerLayout: 'overlay',
      onShowPhaseRationale: () => {},
    })
    const headbars = findAll(tree, (n) => hasClass(n, 'fm-tl-ch-headbar'))
    assert.equal(headbars.length, 2, '1 closed chapter + 1 ongoing card')
    assert.equal(hasClass(headbars[0], 'has-info'), true, 'closed chapter headbar with rationale carries .has-info')
    assert.equal(hasClass(headbars[1], 'has-info'), false, 'ongoing card headbar must not carry .has-info')

    // 5b. Drawer-scoped CSS matches prototype sizes (12.5px title, 11px subtitle, 10px count, 17px ord/pill)
    //     while leaving classic fullscreen .fm-tl-ch-title (14px) untouched.
    assert.ok(
      /\.fm-tl-ch-title\{[^}]*font-size:14px/.test(OVERLAYS_CSS),
      'classic fullscreen .fm-tl-ch-title keeps 14px',
    )
    assert.ok(
      /\.fm-ai-timeline-shell\.is-drawer-shell\s+\.fm-tl-ch-title\{[^}]*font-size:12\.5px/.test(OVERLAYS_CSS),
      'drawer .fm-tl-ch-title uses prototype 12.5px',
    )
    assert.ok(
      /\.fm-ai-timeline-shell\.is-drawer-shell\s+\.fm-tl-ch-row2\{[^}]*font-size:11px/.test(OVERLAYS_CSS),
      'drawer .fm-tl-ch-row2 uses prototype 11px',
    )
    assert.ok(
      /\.fm-ai-timeline-shell\.is-drawer-shell\s+\.fm-tl-ch-range\{[^}]*font-size:10px/.test(OVERLAYS_CSS),
      'drawer .fm-tl-ch-range uses prototype 10px',
    )
    assert.ok(
      /\.fm-ai-timeline-shell\.is-drawer-shell\s+\.fm-phase-ord\{[^}]*height:17px[^}]*font-size:9\.5px/.test(
        OVERLAYS_CSS,
      ),
      'drawer .fm-phase-ord uses prototype 17px / 9.5px',
    )
    assert.ok(
      /\.fm-ai-timeline-shell\.is-drawer-shell\s+\.fm-phase-icon-btn\.is-tl-info\{[^}]*position:absolute/.test(
        OVERLAYS_CSS,
      ),
      'drawer (i) button is position:absolute so "N 轮" sits flush right on both closed & ongoing cards',
    )
    assert.ok(
      /\.fm-ai-timeline-shell\.is-drawer-shell\s+\.fm-tl-ch-headbar\.has-info:hover\s+\.fm-tl-ch-range/.test(
        OVERLAYS_CSS,
      ),
      'hovering drawer closed chapter swaps out "N 轮" for (i) button',
    )
  },
)

await run(
  'Smooth Glide & Virtualizer: planSmoothScroll, sticky-safe alignment, FLOW_VIRTUAL_OVERSCAN=8 & zero cross-range DOM explosion',
  () => {
    assert.equal(FLOW_VIRTUAL_OVERSCAN, 8, 'AI flow uses 8-row overscan to prevent fast-scroll blank gaps')

    // Short jump (<= 1.5 viewport) -> direct smooth glide
    const shortPlan = planSmoothScroll({
      currentTop: 1000,
      targetTop: 1320,
      viewportHeight: 600,
      maxScrollTop: 20000,
      reducedMotion: false,
    })
    assert.equal(shortPlan.mode, 'direct')
    assert.equal(shortPlan.prejumpTop, null)
    assert.equal(shortPlan.direction, 1)
    assert.ok(shortPlan.durationMs >= 180 && shortPlan.durationMs <= 340)

    // Long upward jump (> 1.5 viewport) -> directional prejump below target + 300ms glide up
    const longUp = planSmoothScroll({
      currentTop: 24000,
      targetTop: 120,
      viewportHeight: 600,
      maxScrollTop: 25000,
      reducedMotion: false,
    })
    assert.equal(longUp.mode, 'glide')
    assert.equal(longUp.direction, -1)
    assert.ok(longUp.prejumpTop > longUp.destTop && longUp.prejumpTop <= longUp.destTop + 480)
    assert.equal(longUp.durationMs, 300)

    // Long downward jump (> 1.5 viewport) -> directional prejump above target + 300ms glide down
    const longDown = planSmoothScroll({
      currentTop: 0,
      targetTop: 18000,
      viewportHeight: 600,
      maxScrollTop: 25000,
      reducedMotion: false,
    })
    assert.equal(longDown.mode, 'glide')
    assert.equal(longDown.direction, 1)
    assert.ok(longDown.prejumpTop < longDown.destTop && longDown.prejumpTop >= longDown.destTop - 480)

    // Reduced motion -> instant
    const reduced = planSmoothScroll({
      currentTop: 24000,
      targetTop: 120,
      viewportHeight: 600,
      maxScrollTop: 25000,
      reducedMotion: true,
    })
    assert.equal(reduced.mode, 'instant')
    assert.equal(reduced.durationMs, 0)

    // Sticky-safe alignment for short vs tall turns
    const shortTurnTop = computeAlignedScrollTop({
      currentTop: 1000,
      flowTop: 0,
      flowHeight: 600,
      targetTop: 200,
      targetHeight: 120,
      align: 'center',
      safeTop: 56,
      maxScrollTop: 5000,
    })
    // usableH = 600 - 56 - 12 = 532; idealRelTop = 56 + (532 - 120) / 2 = 262; raw = 1000 + 200 - 262 = 938
    assert.equal(shortTurnTop, 938, 'short turn centers inside unobstructed area below sticky bar')

    const tallTurnTop = computeAlignedScrollTop({
      currentTop: 1000,
      flowTop: 0,
      flowHeight: 600,
      targetTop: 200,
      targetHeight: 900,
      align: 'center',
      safeTop: 56,
      maxScrollTop: 5000,
    })
    // tall turn aligns top right below sticky bar: raw = 1000 + 200 - 56 = 1144
    assert.equal(tallTurnTop, 1144, 'tall turn aligns top below sticky bar instead of mid-paragraph')

    // Zero cross-range DOM explosion: jumping from bottom of 250-row list using prejumpTop mounts < 40 rows (NOT 250!)
    const bigRows = Array.from({ length: 250 }, (_, i) => ({ key: 'r-' + i, kind: 'assistant' }))
    const bigHeights = new Map(bigRows.map((r) => [r.key, 100]))
    const prewarmWin = computeRowWindow({
      rows: bigRows,
      scrollTop: longUp.prejumpTop,
      viewportHeight: 600,
      heights: bigHeights,
      overscan: FLOW_VIRTUAL_OVERSCAN,
      pinRowKey: 'r-1',
    })
    const mountedCount = prewarmWin.mounted.end - prewarmWin.mounted.start
    assert.ok(mountedCount < 40, `prewarm window must stay bounded (< 40 rows), got ${mountedCount}`)
    assert.ok(
      prewarmWin.mounted.start <= 1 && prewarmWin.mounted.end > 1,
      'target row r-1 is mounted in prewarm window',
    )
  },
)

await run(
  'Unified smooth navigation: Timeline onSelectTurn & phaseCtrl.jumpToTurn pass smooth:true + rAF glide cancels on wheel',
  () => {
    // 1. phaseCtrl.jumpToTurn passes smooth: true
    const capturedCalls = []
    const ctrl = bindPhaseUnitHandlers(
      {},
      {
        win: { id: 'w-smooth' },
        sessionId: 's-smooth',
        phaseClient: null,
        setTip: () => {},
        flowNodes: new Map(),
        isFlowPinned: () => false,
        enabled: true,
        collapsedIds: new Set(),
        allCollapsed: false,
        closedPhases: [],
        phases: [],
        turns: [{ turn: 5, seq: 50, anchorKey: 'seq:50' }],
        minTurn: 1,
        maxTurn: 5,
        hasEarlier: false,
        preserveBeforeSeq: 0,
        inlineConfirm: null,
        organizeModal: null,
        timelineMode: true,
        keepTimelineOnJump: true,
        refs: [
          { current: null },
          { current: [] },
          { current: { map: new Map() } },
          { current: null },
          { current: 's-smooth' },
          { current: 1 },
          { current: 1 },
        ],
        actions: [
          () => {},
          () => {},
          (key, opts) => capturedCalls.push({ key, opts }),
          () => 5,
          () => [],
          async () => {},
          () => {},
        ],
        setters: [() => {}, () => {}, () => {}, () => {}, () => {}, () => {}, () => {}],
      },
    )
    ctrl.jumpToTurn(5)
    assert.equal(capturedCalls.length, 1)
    assert.equal(capturedCalls[0].opts.smooth, true, 'jumpToTurn must pass smooth:true')

    // 2. AiUnitView onSelectTurn passes smooth:true (check source & live pendingJump smooth flag)
    const dir = path.dirname(fileURLToPath(import.meta.url))
    const uvSrc = fs.readFileSync(path.join(dir, '..', 'src', 'ai', 'unit-view.js'), 'utf8')
    const selectTurnSlice = uvSrc.slice(uvSrc.indexOf('onSelectTurn:'), uvSrc.indexOf('onSelectTurn:') + 380)
    assert.ok(selectTurnSlice.includes('smooth: true'), 'AiUnitView TimelineView onSelectTurn must pass smooth:true')
    const searchJumpSlice = uvSrc.slice(uvSrc.indexOf('onJumpToTurn:'), uvSrc.indexOf('onJumpToTurn:') + 700)
    assert.ok(searchJumpSlice.includes('smooth: true'), 'AiUnitView TurnSearchBar onJumpToTurn must pass smooth:true')
    const returnSlice = uvSrc.slice(
      uvSrc.indexOf('const returnToPreJump'),
      uvSrc.indexOf('const returnToPreJump') + 700,
    )
    assert.ok(returnSlice.includes('smooth: true'), 'AiUnitView returnToPreJump must pass smooth:true')
  },
)

await run(
  'Two-stage background full-history preload: defers past first paint, runs in waterfall without opening timeline & survives user wheel',
  async () => {
    // 1. Background auto-preload runs automatically in Waterfall after short deferMs without opening Timeline
    const loadCalls = []
    const reducer = createConversationReducer({ trace: () => {}, build: 'test' })
    const conv = reducer.createConversation('s-preload')
    for (const ev of [
      { type: 'turn/start', seq: 200, time: 1000, data: { turn: 20 } },
      {
        type: 'user/message',
        seq: 201,
        time: 1010,
        data: { source: { kind: 'user' }, content: [{ type: 'text', text: '最新问题' }] },
      },
      {
        type: 'assistant/message',
        seq: 202,
        time: 1020,
        data: { turn: 20, message: { role: 'assistant', content: [{ type: 'text', text: '最新回答' }] } },
      },
      { type: 'turn/end', seq: 203, time: 1030, data: { turn: 20 } },
    ]) {
      reducer.applyEvent(conv, ev)
    }
    conv.hasMore = true
    conv.earliestSeq = 200
    const win = { id: 'w-pre-1', path: 'D:/demo', ai: { sessionId: 's-preload', busy: false, loading: false, conv } }

    const slots = []
    const effects = []
    let cursor = 0
    const depsEq = (a, b) => a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i]))
    const reactApi = {
      useState(init) {
        const i = cursor++
        if (i >= slots.length) slots.push({ val: typeof init === 'function' ? init() : init })
        return [
          slots[i].val,
          (n) => {
            slots[i].val = typeof n === 'function' ? n(slots[i].val) : n
          },
        ]
      },
      useRef(init) {
        const i = cursor++
        if (i >= slots.length) slots.push({ current: init })
        return slots[i]
      },
      useMemo(fn, d) {
        const i = cursor++
        if (!slots[i] || !depsEq(slots[i].deps, d)) slots[i] = { deps: d, val: fn() }
        return slots[i].val
      },
      useCallback(fn) {
        return fn
      },
      useEffect(fn, d) {
        const i = cursor++
        if (!slots[i] || !depsEq(slots[i].deps, d)) {
          const prevClean = slots[i] ? slots[i].cleanup : null
          slots[i] = { deps: d, cleanup: prevClean }
          effects.push({ i, fn })
        }
      },
      useLayoutEffect() {},
    }
    const { AiUnitView } = createAiUnitView({
      h,
      React: reactApi,
      rowsView: { Row: () => null, primitives: { renderIcon: () => null }, renderMarkdown: () => null },
      TimelineView: () => null,
      TurnSearchBar: () => null,
      flowNodes: new Map(),
      scrollMemory: new Map(),
      setFlowPinned: () => {},
      isFlowPinned: () => true,
      phaseClient: { subscribe: () => () => {}, hydrate: async () => {}, getSessionState: () => ({ phases: [] }) },
      getSettings: () => ({ ai: { panelPhaseChaptersEnabled: true, panelTimelineBookmarkDrawer: true } }),
      saveAiSettings: () => {},
      getDragSelection: () => [],
      setDropTarget: () => {},
      clearDropTarget: () => {},
      hideDropTip: () => {},
      references: { add: () => {} },
      focusWindowInput: () => {},
      setTip: () => {},
      baseName: (p) => p,
      loadEarlier: async (id, opts) => {
        loadCalls.push({ id, opts })
        return { ok: true, hasMore: false, oldestSeq: 1, added: 4 }
      },
    })

    cursor = 0
    AiUnitView({ win, isActiveUnit: true, panelWidth: 420 })
    while (effects.length > 0) {
      const e = effects.shift()
      if (typeof slots[e.i].cleanup === 'function') slots[e.i].cleanup()
      const clean = e.fn()
      slots[e.i].cleanup = typeof clean === 'function' ? clean : null
    }
    assert.equal(loadCalls.length, 0, 'first paint (0ms) must NOT synchronously block on background preload')
    await new Promise((r) => setTimeout(r, 170))
    assert.equal(loadCalls.length, 1, 'Waterfall auto-preloads history in background after first-paint settle')
    assert.deepEqual(loadCalls[0], { id: 'w-pre-1', opts: { background: true } })

    // 2. Background loadEarlier survives user wheel during RPC await (does NOT abort preload)
    const convW = reducer.createConversation('s-wheel')
    reducer.applyFrame(convW, {
      type: 'snapshot',
      cursor: 200,
      hasMore: true,
      records: [
        { event: { type: 'turn/start', seq: 100, time: 1000, data: { turn: 5 } } },
        {
          event: {
            type: 'user/message',
            seq: 101,
            time: 1010,
            data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'q5' }] },
          },
        },
        {
          event: {
            type: 'assistant/message',
            seq: 102,
            time: 1020,
            data: { turn: 5, message: { role: 'assistant', content: [{ type: 'text', text: 'a5' }] } },
          },
        },
        { event: { type: 'turn/end', seq: 103, time: 1030, data: { turn: 5 } } },
      ],
    })
    const winW = { id: 'w-wheel', ai: { sessionId: 's-wheel', conv: convW } }
    const wheelListeners = []
    const fakeFlowW = {
      isConnected: true,
      scrollTop: 200,
      scrollHeight: 1200,
      clientHeight: 400,
      style: {},
      getBoundingClientRect: () => ({ top: 0, bottom: 400, height: 400 }),
      querySelectorAll: () => [
        {
          hidden: false,
          getAttribute: (k) => (k === 'data-row-key' ? 'seq:101' : 'user'),
          getBoundingClientRect: () => ({ top: 30, bottom: 90, height: 60 }),
        },
      ],
      querySelector: () => null,
      addEventListener: (ev, fn) => {
        if (ev === 'wheel') wheelListeners.push(fn)
      },
      removeEventListener: () => {},
    }
    const actionsW = createSessionActions({
      getState: () => ({ windows: [winW] }),
      rpc: async () => {
        // User scrolls wheel while RPC is in-flight!
        for (const fn of wheelListeners) fn()
        return {
          hasMore: false,
          records: [
            { event: { type: 'turn/start', seq: 1, time: 100, data: { turn: 1 } } },
            {
              event: {
                type: 'user/message',
                seq: 2,
                time: 110,
                data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'q1' }] },
              },
            },
            {
              event: {
                type: 'assistant/message',
                seq: 3,
                time: 120,
                data: { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'a1' }] } },
              },
            },
            { event: { type: 'turn/end', seq: 4, time: 130, data: { turn: 1 } } },
          ],
        }
      },
      windowById: () => winW,
      patchWindow: () => {},
      patchWindowAi: (_id, p) => Object.assign(winW.ai, p),
      createConversation: reducer.createConversation,
      applyEvent: reducer.applyEvent,
      convCache: new Map(),
      polling: { start: () => {}, stop: () => {} },
      viewState: {
        isFlowPinned: () => false,
        setFlowPinned: () => {},
        setPagingAnchorKey: () => {},
      },
      sessionMeta: new Map(),
      samePath: (a, b) => a === b,
      loadSessions: async () => {},
      loadWorkspaces: async () => {},
      isDeletedWorkspacePath: () => false,
      debugLog: () => {},
      describeError: (e) => String(e),
      setTip: () => {},
      flowNodes: new Map([['w-wheel', fakeFlowW]]),
    })
    const wheelRes = await actionsW.loadEarlier('w-wheel', { background: true })
    assert.equal(wheelRes.ok, true, 'background preload must NOT abort when user scrolls wheel during RPC await')
    assert.ok(wheelRes.added > 0, 'older rows still prepended despite user wheel during await')
  },
)

await run(
  'Two-tier responsive file-change pill: structured count/diff spans + tooltip + @container <380px / <300px breakpoints',
  () => {
    const react = makeReactStub()
    const { TimelineView } = createTimelineView({ h, React: react.api })
    react.reset()
    const tree = TimelineView({
      sessionId: 's-files-pill',
      turns: [
        {
          turn: 8,
          seq: 80,
          anchorKey: 'seq:80',
          title22: '导航与列宽两项回归',
          userExcerpt: '继续',
          fullText: '导航与列宽两项回归说明',
          changedCount: 13,
          added: 287,
          deleted: 16,
        },
      ],
      phases: [],
      phaseChaptersEnabled: false,
      drawerMode: true,
      drawerLayout: 'overlay',
    })
    const turnBtn = findAll(tree, (n) => hasClass(n, 'fm-ai-timeline-item'))[0]
    assert.ok(turnBtn, 'turn button rendered')
    assert.ok(
      String(turnBtn.props.title || '').includes('13') && String(turnBtn.props.title || '').includes('+287'),
      'turn button tooltip preserves full file-change stats when pill is hidden/compacted',
    )
    const pill = findAll(turnBtn, (n) => hasClass(n, 'fm-ai-timeline-files'))[0]
    assert.ok(pill, 'file-change pill rendered')
    assert.equal(findAll(pill, (n) => hasClass(n, 'fm-tl-files-cnt')).length, 1, 'renders .fm-tl-files-cnt span')
    assert.equal(findAll(pill, (n) => hasClass(n, 'fm-tl-files-diff')).length, 1, 'renders .fm-tl-files-diff span')

    // CSS container query two-tier responsive rules
    assert.ok(
      /\.fm-ai-timeline-shell\{[^}]*container-type:inline-size[^}]*container-name:fm-tl/.test(OVERLAYS_CSS),
      '.fm-ai-timeline-shell declares inline-size container fm-tl',
    )
    assert.ok(
      /@container\s+fm-tl\s*\(\s*max-width:\s*379px\s*\)\s*\{\s*\.fm-ai-timeline-files\s+\.fm-tl-files-diff\{display:none\}/.test(
        OVERLAYS_CSS,
      ),
      '300-379px tier hides diff numbers (.fm-tl-files-diff) leaving compact count',
    )
    assert.ok(
      /@container\s+fm-tl\s*\(\s*max-width:\s*299px\s*\)\s*\{\s*\.fm-ai-timeline-files\{display:none\}/.test(
        OVERLAYS_CSS,
      ),
      '<300px tier hides .fm-ai-timeline-files completely',
    )
  },
)

await run(
  'Seamless full-history UX: zero manual load-earlier buttons, solid spine ticks (no dashed/未加载), interrupted retry & async jumpToTurn',
  async () => {
    // 1. Spine ticks render solid even when phase.loaded === false, and callout omits "· 未加载"
    const { BookmarkSpine } = createBookmarkSpine({ h })
    const unloadedPhase = {
      phaseId: 'ph-early',
      ordinal: 1,
      title18: '早期架构',
      oneLine36: '确定边界',
      phaseType: 'design',
      startTurn: 1,
      endTurn: 3,
      startSeq: 1,
      endSeq: 30,
      loaded: false,
    }
    const spineTree = BookmarkSpine({
      phases: [unloadedPhase],
      turns: [{ turn: 10, seq: 100 }],
      activePhaseId: '',
      phaseChaptersEnabled: true,
    })
    const earlyTick = findAll(spineTree, (n) => n.props && n.props['data-bm-tick'] === 'ph-early')[0]
    assert.ok(earlyTick)
    assert.equal(hasClass(earlyTick, 'is-unloaded'), false, 'spine tick must render solid without .is-unloaded')
    assert.equal(
      AI_CSS.includes('.fm-bm-tick.is-unloaded'),
      false,
      'AI_CSS removes dashed .fm-bm-tick.is-unloaded rule',
    )
    assert.equal(
      OVERLAYS_CSS.includes('.fm-tl-chapter.is-unloaded'),
      false,
      'OVERLAYS_CSS removes .fm-tl-chapter.is-unloaded dimming rule',
    )
    const earlyCallout = renderBookmarkSpineCallout(h, {
      tick: {
        id: 'ph-early',
        ordinal: 1,
        title18: '早期架构',
        oneLine36: '确定边界',
        phaseType: 'design',
        typeLabel: '设计',
        turnCount: 3,
        loaded: false,
        isOngoing: false,
      },
      left: 34,
      top: 120,
    })
    assert.equal(JSON.stringify(earlyCallout).includes('未加载'), false, 'hover callout must omit "未加载"')

    // 2. TimelineView & TurnSearchBar omit manual "加载更早" buttons during normal browsing,
    //    and TimelineView shows "同步中断 · 重试" ONLY when historySyncCapped && hasMore.
    const reactTl = makeReactStub()
    const { TimelineView } = createTimelineView({ h, React: reactTl.api })
    reactTl.reset()
    const tlNormal = TimelineView({
      sessionId: 's-seamless',
      turns: [{ turn: 10, seq: 100, anchorKey: 'seq:100', title22: 'T10', userExcerpt: 'U10', fullText: 'A10' }],
      phases: [unloadedPhase],
      phaseChaptersEnabled: true,
      hasMore: true,
      historySyncing: true,
      historySyncCapped: false,
      drawerMode: true,
      drawerLayout: 'overlay',
      onLoadEarlier: () => {},
      onResumeHistorySync: () => {},
    })
    const tlNormalStr = JSON.stringify(tlNormal)
    assert.equal(tlNormalStr.includes('加载更早'), false, 'normal Timeline omits manual 加载更早 buttons')
    assert.equal(tlNormalStr.includes('同步更早历史中'), false, 'normal Timeline omits routine topbar sync hint')
    assert.equal(
      findAll(tlNormal, (n) => n.props && n.props['data-tl-action'] === 'resume-sync').length,
      0,
      'retry button hidden when sync is not interrupted',
    )

    reactTl.reset()
    const tlInterrupted = TimelineView({
      sessionId: 's-seamless',
      turns: [{ turn: 10, seq: 100, anchorKey: 'seq:100', title22: 'T10', userExcerpt: 'U10', fullText: 'A10' }],
      phases: [unloadedPhase],
      phaseChaptersEnabled: true,
      hasMore: true,
      historySyncing: false,
      historySyncCapped: true,
      drawerMode: true,
      drawerLayout: 'overlay',
      onResumeHistorySync: () => {},
    })
    const retryBtn = findAll(tlInterrupted, (n) => n.props && n.props['data-tl-action'] === 'resume-sync')[0]
    assert.ok(
      retryBtn && JSON.stringify(retryBtn).includes('同步中断 · 重试'),
      'interrupted sync shows subtle retry pill',
    )

    const reactS = makeReactStub()
    const { TurnSearchBar } = createTurnSearchBar({ h, React: reactS.api, rpc: null })
    reactS.reset()
    const sTree = TurnSearchBar({
      sessionId: 's-seamless',
      turns: [{ turn: 10, seq: 100, anchorKey: 'seq:100', title22: 'T10', userExcerpt: 'U10', fullText: 'A10' }],
      hasMore: true,
      onLoadEarlier: () => {},
      onJumpToTurn: () => {},
      onClose: () => {},
    })
    assert.equal(JSON.stringify(sTree).includes('加载更早'), false, 'TurnSearchBar omits manual 加载更早 button')

    // 3. phaseCtrl.jumpToTurn seamlessly auto-loads an unloaded turn instead of showing "请点击顶部‘加载更早’"
    const turnsRef = { current: [{ turn: 10, seq: 100, anchorKey: 'seq:100' }] }
    const jumps = []
    const tips = []
    const ctrl = bindPhaseUnitHandlers(
      {},
      {
        win: { id: 'w-seamless' },
        sessionId: 's-seamless',
        phaseClient: null,
        setTip: (msg) => tips.push(msg),
        flowNodes: new Map(),
        isFlowPinned: () => false,
        enabled: true,
        collapsedIds: new Set(),
        allCollapsed: false,
        closedPhases: [],
        phases: [unloadedPhase],
        turns: turnsRef.current,
        minTurn: 10,
        maxTurn: 10,
        hasEarlier: true,
        preserveBeforeSeq: 0,
        inlineConfirm: null,
        organizeModal: null,
        timelineMode: true,
        keepTimelineOnJump: true,
        refs: [
          { current: null },
          { current: [] },
          { current: { map: new Map() } },
          { current: null },
          { current: 's-seamless' },
          { current: 100 },
          { current: 100 },
          turnsRef,
        ],
        actions: [
          () => {},
          () => {},
          (key, opts) => jumps.push({ key, opts }),
          () => 2,
          () => [],
          async () => {
            turnsRef.current = [{ turn: 2, seq: 20, anchorKey: 'seq:20' }, ...turnsRef.current]
            return { ok: true, hasMore: false, oldestSeq: 1, added: 1 }
          },
          () => {},
        ],
        setters: [() => {}, () => {}, () => {}, () => {}, () => {}, () => {}, () => {}],
      },
    )
    await ctrl.jumpToTurn(2)
    assert.equal(jumps.length, 1, 'jumpToTurn auto-loaded turn #2 and scrolled smoothly')
    assert.equal(jumps[0].key, 'seq:20')
    assert.equal(jumps[0].opts.smooth, true)
    assert.deepEqual(tips, [], 'no obsolete "请点击顶部加载更早" toast emitted')

    // 4. startTimelineHistoryAutoSync marks failed:true when loadEarlier fails while hasMore remains true
    const syncStates = []
    startTimelineHistoryAutoSync(
      'w-fail',
      's-fail',
      true,
      async () => ({ ok: false, hasMore: true, oldestSeq: 50, added: 0 }),
      true,
      [{ current: 50 }, { current: 50 }, { current: true }],
      (updater) => {
        const prev = syncStates[syncStates.length - 1] || {
          sessionId: null,
          syncing: false,
          capped: false,
          failed: false,
          retryToken: 0,
        }
        syncStates.push(typeof updater === 'function' ? updater(prev) : updater)
      },
    )
    await new Promise((r) => setTimeout(r, 15))
    const finalSync = syncStates[syncStates.length - 1]
    assert.equal(finalSync.failed, true, 'failed background sync sets failed:true to reveal subtle retry pill')
  },
)

await run(
  'Q3 & Q4: mid-turn subagent/task/reminder messages fold as ContextInjectionRow inside ProcessGroup + TurnProcess anchors above Step 1',
  () => {
    // Light & Light Glass cover .fm-ai-context-body without backdrop-filter.
    assert.ok(LIGHT_CSS.includes('.fm-ai-context-body'), 'LIGHT_CSS themes .fm-ai-context-body')
    const ctxCss = AI_CSS.match(/\.fm-ai-context-body\{([^}]+)\}/)
    assert.ok(ctxCss && !/backdrop-filter/.test(ctxCss[1]), '.fm-ai-context-body has zero backdrop-filter')

    const reducer = createConversationReducer({ trace: () => {}, build: 'test' })
    const t0 = 1763661600000
    const conv = reducer.buildConversation('s-native-subagent', [
      { type: 'event', event: { seq: 1, type: 'turn/start', time: t0, data: { turn: 1 } } },
      { type: 'event', event: { seq: 2, type: 'step/start', time: t0 + 10, data: { turn: 1, step: 1 } } },
      {
        type: 'event',
        event: {
          seq: 3,
          type: 'user/message',
          time: t0 + 20,
          data: { id: 'u1', source: { kind: 'user' }, content: [{ type: 'text', text: '请调用子智能体修复。' }] },
        },
      },
      {
        type: 'event',
        event: {
          seq: 4,
          type: 'user/message',
          time: t0 + 25,
          data: { id: 'rt1', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'env info' }] },
        },
      },
      {
        type: 'event',
        event: {
          seq: 5,
          type: 'assistant/message',
          time: t0 + 1000,
          data: {
            turn: 1,
            message: {
              role: 'assistant',
              content: [
                { type: 'reasoning', text: 'We need fix issues found by tests using subagents.' },
                { type: 'text', text: '先按模块拆分修复范围，避免多个智能体改同一文件。' },
                { type: 'tool-call', id: 'c-sub1', name: 'subagent', arguments: '{"description":"修复 core"}' },
              ],
            },
          },
        },
      },
      {
        type: 'event',
        event: {
          seq: 6,
          type: 'tool/call',
          time: t0 + 1100,
          data: { turn: 1, callId: 'c-sub1', name: 'subagent', arguments: '{"description":"修复 core"}' },
        },
      },
      {
        type: 'event',
        event: {
          seq: 7,
          type: 'tool/result',
          time: t0 + 1200,
          data: {
            turn: 1,
            message: { role: 'tool', toolCallId: 'c-sub1', content: [{ type: 'text', text: 'started fix-core' }] },
          },
        },
      },
      {
        type: 'event',
        event: {
          seq: 8,
          type: 'tool/call',
          time: t0 + 1300,
          data: { turn: 1, callId: 'c-wait1', name: 'wait_agent', arguments: '{}' },
        },
      },
      {
        type: 'event',
        event: {
          seq: 9,
          type: 'tool/result',
          time: t0 + 5000,
          data: {
            turn: 1,
            message: { role: 'tool', toolCallId: 'c-wait1', content: [{ type: 'text', text: 'settled' }] },
          },
        },
      },
      { type: 'event', event: { seq: 10, type: 'step/start', time: t0 + 5100, data: { turn: 1, step: 2 } } },
      {
        type: 'event',
        event: {
          seq: 11,
          type: 'agent/inbox/spliced',
          time: t0 + 5110,
          data: {
            target: 'next-step',
            start: 0,
            removedCount: 0,
            inserted: [{ id: 'sub-msg-1', source: { kind: 'subagent-settled' } }],
          },
        },
      },
      {
        type: 'event',
        event: {
          seq: 12,
          type: 'agent/inbox/spliced',
          time: t0 + 5120,
          data: { target: 'next-step', start: 0, removedCount: 1, inserted: [] },
        },
      },
      {
        type: 'event',
        event: {
          seq: 13,
          type: 'user/message',
          time: t0 + 5130,
          data: {
            id: 'sub-msg-1',
            source: {
              kind: 'subagent-settled',
              form: 'notice',
              stopReason: 'completed',
              summary: 'Background subagent fix-core finished and will do no further work unless you send it more.',
            },
            content: [{ type: 'text', text: 'Background subagent fix-core finished.\nSummary: all core tests pass.' }],
          },
        },
      },
      {
        type: 'event',
        event: {
          seq: 14,
          type: 'user/message',
          time: t0 + 5140,
          data: {
            id: 'rem-1',
            source: { kind: 'repeat-tool-reminder', form: 'notice', summary: 'wait_agent × 3' },
            content: [{ type: 'text', text: 'You called wait_agent 3 times.' }],
          },
        },
      },
      {
        type: 'event',
        event: {
          seq: 15,
          type: 'assistant/message',
          time: t0 + 9000,
          data: {
            turn: 1,
            message: {
              role: 'assistant',
              content: [
                { type: 'reasoning', text: 'All done.' },
                { type: 'text', text: '全部模块已修复完成。' },
              ],
            },
          },
        },
      },
      {
        type: 'event',
        event: { seq: 16, type: 'turn/end', time: t0 + 9500, data: { turn: 1, reason: { kind: 'end' } } },
      },
      // Turn 2 woken independently by a background subagent via next-turn claim -> MUST stay `turn-trigger`.
      {
        type: 'event',
        event: {
          seq: 17,
          type: 'agent/inbox/spliced',
          time: t0 + 20000,
          data: {
            target: 'next-turn',
            start: 0,
            removedCount: 0,
            inserted: [{ id: 'wake-2', source: { kind: 'subagent-settled' } }],
          },
        },
      },
      {
        type: 'event',
        event: {
          seq: 18,
          type: 'agent/inbox/spliced',
          time: t0 + 20010,
          data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] },
        },
      },
      { type: 'event', event: { seq: 19, type: 'turn/start', time: t0 + 20020, data: { turn: 2 } } },
      { type: 'event', event: { seq: 20, type: 'step/start', time: t0 + 20030, data: { turn: 2, step: 1 } } },
      {
        type: 'event',
        event: {
          seq: 21,
          type: 'user/message',
          time: t0 + 20040,
          data: {
            id: 'wake-2',
            source: { kind: 'subagent-settled', stopReason: 'completed' },
            content: [{ type: 'text', text: 'Background subagent nightly finished.' }],
          },
        },
      },
      {
        type: 'event',
        event: {
          seq: 22,
          type: 'assistant/message',
          time: t0 + 21000,
          data: { turn: 2, message: { role: 'assistant', content: [{ type: 'text', text: '收到夜间任务结果。' }] } },
        },
      },
      {
        type: 'event',
        event: { seq: 23, type: 'turn/end', time: t0 + 21500, data: { turn: 2, reason: { kind: 'end' } } },
      },
    ])

    // 1. Mid-turn subagent-settled & repeat-tool-reminder are `context` rows (NOT `turn-trigger`), runtime-context stays hidden
    const turn1ContextRows = conv.rows.filter((r) => r.kind === 'context' && r.turn === 1)
    assert.equal(turn1ContextRows.length, 2, 'mid-turn subagent-settled + repeat-tool-reminder emit context rows')
    assert.equal(
      conv.rows.filter((r) => r.kind === 'turn-trigger').length,
      1,
      'only next-turn woken Turn 2 emits a standalone turn-trigger card',
    )
    assert.equal(
      conv.rows.some((r) => r.source && r.source.kind === 'runtime-context'),
      false,
      'bootstrap runtime-context remains hidden',
    )

    // 2. deriveRows + groupTurnProcesses: Turn 1 has turn-process ABOVE Step 1 reasoning (`已完成分析`) and intermediate reply,
    // and merges tools + subagent-settled + repeat-tool-reminder + final reasoning into ONE ProcessGroup.
    const derived = deriveRows(conv.rows, { foldLiveProcess: true, toolGroupThreshold: 0 })
    const grouped = groupTurnProcesses(derived, { busy: false })
    const t1Rows = grouped.rows.filter((r) => r.turn === 1 || r.key === 'seq:3')
    assert.deepEqual(
      t1Rows.map((r) => r.kind),
      ['user', 'turn-process', 'process', 'assistant', 'process', 'assistant'],
      'Turn 1 sequence matches native 图 2: user -> turn-process -> Step1 analysis -> intermediate reply -> merged process -> final answer',
    )
    assert.equal(t1Rows[3].key, 'seq:5', 'intermediate assistant reply preserves original seq key')
    assert.equal(t1Rows[5].key, 'seq:15', 'final assistant reply preserves original seq key')

    const step1ProcTitle = processTitle(processActivity(t1Rows[2].rows))
    assert.equal(step1ProcTitle, '已完成分析', 'Step 1 split reasoning renders as 已完成分析')
    const mainProcTitle = processTitle(processActivity(t1Rows[4].rows))
    assert.equal(
      mainProcTitle,
      '已协调子智能体并调用工具',
      'mixed tools + subagent-settled + repeat-tool-reminder group title excludes context noise',
    )
    assert.equal(
      processTitle(processActivity(turn1ContextRows)),
      '已注入上下文',
      'context-only group reports 已注入上下文',
    )

    // 3. Whole-turn folding hides BOTH Step 1 analysis AND merged process (with subagent-settled), keeping replies visible
    const folded = foldedTurnSet(
      grouped.rows.filter((r) => r.kind === 'turn-process'),
      {},
    )
    assert.equal(folded.has(1), true, 'closed Turn 1 defaults folded')
    assert.equal(isTurnProcessHidden(t1Rows[2], folded), true, 'Step 1 analysis folds under Turn 1')
    assert.equal(isTurnProcessHidden(t1Rows[3], folded), false, 'Step 1 intermediate reply stays visible')
    assert.equal(
      isTurnProcessHidden(t1Rows[4], folded),
      true,
      'merged process with subagent-settled folds under Turn 1',
    )
    assert.equal(isTurnProcessHidden(t1Rows[5], folded), false, 'final answer stays visible')

    // 4. contextInjectionModel + ContextInjectionRow render native 24px disclosure with producer & summary
    const ctxModel = contextInjectionModel(turn1ContextRows[0])
    assert.equal(ctxModel.title, '上下文注入')
    assert.equal(ctxModel.producerLabel, 'subagent-settled')
    assert.equal(
      ctxModel.summary,
      'Background subagent fix-core finished and will do no further work unless you send it more.',
    )
    const reactCtx = makeReactStub()
    const rowsView = createRowsView({
      h,
      React: reactCtx.api,
      rpc: () => Promise.resolve(null),
      markdownProvider: { renderMarkdown: (text) => [h('p', null, text)] },
      copyText: () => {},
    })
    reactCtx.reset()
    const ctxTree = rowsView.ContextInjectionRow({ row: turn1ContextRows[0] })
    const ctxJson = JSON.stringify(ctxTree)
    assert.ok(ctxJson.includes('上下文注入'), 'ContextInjectionRow shows native 上下文注入 title')
    assert.ok(ctxJson.includes('subagent-settled'), 'ContextInjectionRow shows producer kind')
    assert.ok(ctxJson.includes('Background subagent fix-core finished'), 'ContextInjectionRow shows notice summary')
    assert.ok(ctxJson.includes('fm-ai-context-body'), 'ContextInjectionRow renders bounded expandable body')
  },
)

await run(
  'Regression #185: chapter session keeps decoratedFlowRows & sticky useLayoutEffect stable without nested setState storm',
  () => {
    const states = []
    const refs = []
    const memos = []
    const callbacks = []
    const layoutEffects = []
    let sIdx = 0
    let rIdx = 0
    let mIdx = 0
    let cIdx = 0
    let lIdx = 0
    let layoutSetStateCalls = 0
    let inLayoutFlush = false
    let pendingSyncRender = false
    const depsDiff = (prev, next) => {
      if (!prev || !next || prev.length !== next.length) return true
      for (let i = 0; i < prev.length; i += 1) {
        if (!Object.is(prev[i], next[i])) return true
      }
      return false
    }
    const reactApi = {
      createElement: h,
      Fragment: Symbol.for('react.fragment'),
      useState(init) {
        const i = sIdx++
        if (i >= states.length) states.push(typeof init === 'function' ? init() : init)
        return [
          states[i],
          (next) => {
            const nextVal = typeof next === 'function' ? next(states[i]) : next
            states[i] = nextVal
            if (inLayoutFlush) {
              layoutSetStateCalls += 1
              // Mirror React 18 commit-phase dispatch: any setState(updater) during a nested
              // layout commit schedules a sync re-render when alternate.lanes !== NoLanes.
              pendingSyncRender = true
            }
          },
        ]
      },
      useRef(init) {
        const i = rIdx++
        if (i >= refs.length) refs.push({ current: init })
        return refs[i]
      },
      useMemo(fn, deps) {
        const i = mIdx++
        if (i >= memos.length || depsDiff(memos[i].deps, deps)) {
          memos[i] = { value: fn(), deps }
        }
        return memos[i].value
      },
      useCallback(fn, deps) {
        const i = cIdx++
        if (i >= callbacks.length || depsDiff(callbacks[i].deps, deps)) {
          callbacks[i] = { value: fn, deps }
        }
        return callbacks[i].value
      },
      useEffect() {},
      useLayoutEffect(fn, deps) {
        const i = lIdx++
        if (i >= layoutEffects.length || depsDiff(layoutEffects[i].deps, deps)) {
          layoutEffects[i] = {
            fn,
            deps,
            dirty: true,
            runCount: layoutEffects[i] ? layoutEffects[i].runCount : 0,
            cleanup: layoutEffects[i] ? layoutEffects[i].cleanup : null,
          }
        }
      },
    }

    const prevWindow = globalThis.window
    globalThis.window = {
      addEventListener() {},
      removeEventListener() {},
      requestAnimationFrame: (cb) => 1,
      cancelAnimationFrame() {},
      innerWidth: 1200,
      innerHeight: 800,
    }
    try {
      const ph1 = {
        phaseId: 'ph-old-1',
        ordinal: 1,
        title18: '历史阶段',
        oneLine36: '已闭合的更早章节',
        phaseType: 'implement',
        startTurn: 1,
        endTurn: 5,
        startSeq: 1,
        endSeq: 50,
        loaded: true,
      }
      const win = {
        id: 'win-185',
        path: 'D:/demo',
        ai: {
          sessionId: 'sess-185',
          busy: false,
          loading: false,
          conv: {
            sessionId: 'sess-185',
            rows: [
              { key: 'seq:100', kind: 'user', seq: 100, turn: 10, text: 'hello', time: 1000 },
              { key: 'seq:101', kind: 'assistant', seq: 101, turn: 10, text: 'world', time: 2000 },
            ],
            hasMore: true,
            earliestSeq: 100,
          },
        },
      }
      const mockItem = {
        hidden: false,
        getAttribute: (k) => (k === 'data-row-key' ? 'seq:100' : ''),
        getBoundingClientRect: () => ({ top: 10, bottom: 50, left: 0, right: 600, width: 600, height: 40 }),
      }
      const mockFlow = {
        parentElement: {
          getBoundingClientRect: () => ({ top: 0, bottom: 400, left: 0, right: 800, width: 800, height: 400 }),
        },
        scrollTop: 100,
        clientHeight: 400,
        clientWidth: 800,
        offsetWidth: 800,
        scrollHeight: 500,
        style: {},
        getBoundingClientRect: () => ({ top: 0, bottom: 400, left: 0, right: 800, width: 800, height: 400 }),
        querySelector: () => null,
        querySelectorAll: () => [mockItem],
        addEventListener() {},
        removeEventListener() {},
      }
      const flowNodes = new Map([['win-185', mockFlow]])
      const phaseList = [ph1]
      const { AiUnitView } = createAiUnitView({
        h,
        React: reactApi,
        rowsView: { Row: () => null, primitives: { renderIcon: () => null }, renderMarkdown: () => null },
        TimelineView: () => null,
        TurnSearchBar: () => null,
        flowNodes,
        scrollMemory: new Map(),
        setFlowPinned: () => {},
        isFlowPinned: () => true,
        phaseClient: {
          subscribe: () => () => {},
          hydrate: async () => {},
          getSessionState: () => ({ phases: phaseList, organizeJob: null, staleLegacyCount: 0 }),
        },
        getSettings: () => ({ ai: { panelPhaseChaptersEnabled: true, panelTimelineBookmarkDrawer: true } }),
        saveAiSettings: () => {},
        getDragSelection: () => [],
        setDropTarget: () => {},
        clearDropTarget: () => {},
        hideDropTip: () => {},
        references: { add: () => {} },
        focusWindowInput: () => {},
        setTip: () => {},
        baseName: (p) => p,
        loadEarlier: async () => ({ ok: true, hasMore: false }),
      })

      let passes = 0
      do {
        pendingSyncRender = false
        sIdx = rIdx = mIdx = cIdx = lIdx = 0
        AiUnitView({ win, isActiveUnit: true, panelWidth: 800 })
        inLayoutFlush = true
        for (const slot of layoutEffects) {
          if (slot && slot.dirty) {
            slot.dirty = false
            slot.runCount += 1
            if (typeof slot.cleanup === 'function') slot.cleanup()
            slot.cleanup = slot.fn()
          }
        }
        inLayoutFlush = false
        passes += 1
      } while (pendingSyncRender && passes < 55)

      assert.ok(
        passes < 10,
        `chapter session must settle cleanly without React #185 nested layout loop (ran ${passes} passes, layoutSetStateCalls=${layoutSetStateCalls})`,
      )

      // One extra unchanged re-render must NOT mark sticky useLayoutEffect dirty again.
      const beforeRuns = layoutEffects.map((e) => e.runCount)
      sIdx = rIdx = mIdx = cIdx = lIdx = 0
      AiUnitView({ win, isActiveUnit: true, panelWidth: 800 })
      const dirtyAfterNoopRender = layoutEffects.filter((e) => e && e.dirty).length
      assert.equal(dirtyAfterNoopRender, 0, 'unchanged re-render must leave all layout effects clean (zero churn)')
      assert.deepEqual(
        layoutEffects.map((e) => e.runCount),
        beforeRuns,
      )
      // Also verify when a loaded chapter actually overlaps the loaded rows (activePhases.length > 0):
      // sessionCollapseMode must keep decoratedFlowRows stable so sticky useLayoutEffect never re-runs on noop renders.
      const phActive = {
        phaseId: 'ph-active-1',
        ordinal: 2,
        title18: '当前已加载阶段',
        oneLine36: '含已加载行',
        phaseType: 'design',
        startTurn: 10,
        endTurn: 10,
        startSeq: 100,
        endSeq: 101,
        loaded: true,
      }
      phaseList.push(phActive)
      let activePasses = 0
      do {
        pendingSyncRender = false
        sIdx = rIdx = mIdx = cIdx = lIdx = 0
        AiUnitView({ win, isActiveUnit: true, panelWidth: 800 })
        inLayoutFlush = true
        for (const slot of layoutEffects) {
          if (slot && slot.dirty) {
            slot.dirty = false
            slot.runCount += 1
            if (typeof slot.cleanup === 'function') slot.cleanup()
            slot.cleanup = slot.fn()
          }
        }
        inLayoutFlush = false
        activePasses += 1
      } while (pendingSyncRender && activePasses < 55)
      assert.ok(activePasses < 10, `active chapter session must settle cleanly (ran ${activePasses} passes)`)
      sIdx = rIdx = mIdx = cIdx = lIdx = 0
      AiUnitView({ win, isActiveUnit: true, panelWidth: 800 })
      assert.equal(
        layoutEffects.filter((e) => e && e.dirty).length,
        0,
        'unchanged re-render with active chapters must leave all layout effects clean',
      )
    } finally {
      globalThis.window = prevWindow
    }
  },
)

await run(
  'Regression: single-unit window (isActiveUnit=false, isPrimaryUnit=true) still enables background history auto-sync',
  async () => {
    const react = makeFullHookReact()
    let loadCalls = 0
    const win = {
      id: 'win-single-sync',
      path: 'D:/demo',
      ai: {
        sessionId: 'sess-single-sync',
        busy: false,
        loading: false,
        conv: {
          sessionId: 'sess-single-sync',
          rows: [
            { key: 'seq:50', kind: 'user', seq: 50, turn: 5, text: 'q', time: 1000 },
            { key: 'seq:51', kind: 'assistant', seq: 51, turn: 5, text: 'a', time: 2000 },
          ],
          hasMore: true,
          earliestSeq: 50,
        },
      },
    }
    const { AiUnitView } = createAiUnitView({
      h,
      React: react.api,
      rowsView: { Row: () => null, primitives: { renderIcon: () => null }, renderMarkdown: () => null },
      TimelineView: () => null,
      TurnSearchBar: () => null,
      flowNodes: new Map(),
      scrollMemory: new Map(),
      setFlowPinned: () => {},
      isFlowPinned: () => true,
      phaseClient: {
        subscribe: () => () => {},
        hydrate: async () => {},
        getSessionState: () => ({ phases: [], organizeJob: null, staleLegacyCount: 0 }),
      },
      getSettings: () => ({ ai: { panelPhaseChaptersEnabled: true, panelTimelineBookmarkDrawer: true } }),
      saveAiSettings: () => {},
      getDragSelection: () => [],
      setDropTarget: () => {},
      clearDropTarget: () => {},
      hideDropTip: () => {},
      references: { add: () => {} },
      focusWindowInput: () => {},
      setTip: () => {},
      baseName: (p) => p,
      loadEarlier: async () => {
        loadCalls += 1
        return { ok: true, hasMore: false, oldestSeq: 1, added: 10 }
      },
    })
    react.reset()
    AiUnitView({ win, isActiveUnit: false, isPrimaryUnit: true, panelWidth: 800 })
    react.flushEffects()
    await new Promise((r) => setTimeout(r, 150))
    assert.ok(
      loadCalls >= 1,
      'single-unit window with isActiveUnit=false & isPrimaryUnit=true must auto-load earlier history',
    )
  },
)

await run(
  'Regression: buildProcessMembers preserves kind=context inside process groups so context-only groups render ContextInjectionRow',
  () => {
    const derived = deriveRows(
      [
        {
          kind: 'context',
          key: 'seq:10',
          seq: 10,
          turn: 1,
          source: { kind: 'subagent-settled', form: 'notice', summary: 'worker finished' },
          text: 'worker finished',
        },
      ],
      { foldProcess: true, foldLiveProcess: true, toolGroupThreshold: 0 },
    )
    assert.equal(derived.length, 1)
    assert.equal(derived[0].kind, 'process')
    assert.equal(derived[0].rows[0].kind, 'context', 'context member must keep kind=context (not assistant)')
    assert.equal(
      processTitle(processActivity(derived[0].rows)),
      '已注入上下文',
      'context-only process group derives 已注入上下文 from derived members',
    )
  },
)

await run('Q1: centered 800px reading column, sticky alignment & wide-pane constant width key', () => {
  assert.equal(AI_CONTENT_MAX_WIDTH, 800)
  assert.equal(
    computeReadingColumnWidth(1320, 32),
    800,
    'wide pane closed (spine visible) caps reading column width at 800px',
  )
  assert.equal(
    computeReadingColumnWidth(1044, 20),
    800,
    'wide pane with 276px docked drawer keeps reading column width identical at 800px (zero reflow)',
  )
  assert.equal(computeReadingColumnWidth(620, 20), 600, 'narrower pane tracks actual inner column width')
  assert.equal(computeReadingColumnWidth(0, 20), 0, 'zero container width yields 0')

  assert.ok(
    /\.fm-ai-flow\{[^}]*--fm-ai-content-max-w:800px/.test(AI_CSS),
    'AI_CSS declares --fm-ai-content-max-w:800px on .fm-ai-flow',
  )
  assert.ok(
    /\.fm-ai-flow>\.fm-ai-vitem[^{]*\{[^}]*max-width:var\(--fm-ai-content-max-w,800px\)[^}]*margin-left:auto[^}]*margin-right:auto/.test(
      AI_CSS,
    ),
    'AI_CSS centers waterfall items at max-width 800px while keeping .fm-ai-vscroll full-bleed',
  )
  assert.ok(
    /\.fm-ai-bubble\{[^}]*max-width:min\(calc\(var\(--fm-ai-content-max-w,800px\)\s*\*\s*0\.702\),82%\)/.test(AI_CSS),
    'user bubble aligns with native 70.2% / 82% max-width ratio',
  )
  assert.ok(
    /\.fm-phase-sticky-bar\{[^}]*max-width:var\(--fm-ai-content-max-w,800px\)[^}]*margin-left:auto[^}]*margin-right:auto/.test(
      AI_CSS,
    ),
    'sticky phase bar aligns to the exact centered 800px rail',
  )
  assert.ok(
    /\.fm-ai-vitem\.is-phase-collapsed\{margin-top:4px;margin-bottom:2px\}/.test(AI_CSS),
    'collapsed phase vitem keeps horizontal margin:auto intact',
  )
})

await run(
  'Q2: docked bookmark drawer eliminates per-frame width transitions & exits flex flow cleanly on close',
  () => {
    const dockedOpenRule = OVERLAYS_CSS.match(/\.fm-bm-drawer\.is-docked\{([^}]+)\}/)
    assert.ok(dockedOpenRule, 'OVERLAYS_CSS styles .fm-bm-drawer.is-docked')
    assert.equal(
      /transition:[^;]*\bwidth\b/.test(dockedOpenRule[1]),
      false,
      '.fm-bm-drawer.is-docked must NOT transition width per-frame',
    )
    const dockedClosedRule = AI_CSS.match(/\.fm-bm-drawer\.is-docked\.is-closed\{([^}]+)\}/)
    assert.ok(dockedClosedRule, 'AI_CSS styles .fm-bm-drawer.is-docked.is-closed')
    assert.equal(
      /transition:[^;]*\bwidth\b/.test(dockedClosedRule[1]),
      false,
      '.fm-bm-drawer.is-docked.is-closed must NOT transition width per-frame',
    )
    assert.ok(
      /position:absolute[^}]*transform:translateX\(-104%\)/.test(dockedClosedRule[1]),
      '.fm-bm-drawer.is-docked.is-closed exits flex flow immediately and glides out on GPU',
    )
    assert.ok(
      /@keyframes fm-bm-spine-in\{/.test(AI_CSS) && /\.fm-bm-spine\{[^}]*animation:fm-bm-spine-in/.test(AI_CSS),
      '.fm-bm-spine fades/glides in smoothly via GPU-only keyframes after drawer clears',
    )
    // Single-step close invariant: closing vs closed keep identical flowBaseLeftPx=22 in both docked & overlay modes
    const dockedClosing = resolveBookmarkDrawerLayout({
      workspaceWidth: 1200,
      drawerOpen: false,
      drawerClosing: true,
      drawerWidth: 276,
      editMode: false,
      hasContent: true,
    })
    const dockedClosed = resolveBookmarkDrawerLayout({
      workspaceWidth: 1200,
      drawerOpen: false,
      drawerClosing: false,
      drawerWidth: 276,
      editMode: false,
      hasContent: true,
    })
    assert.equal(dockedClosing.spineVisible, false)
    assert.equal(dockedClosed.spineVisible, true)
    assert.equal(dockedClosing.spineInsetReserved, true)
    assert.equal(dockedClosed.spineInsetReserved, true)
    assert.equal(dockedClosing.flowBaseLeftPx, dockedClosed.flowBaseLeftPx)
    assert.equal(dockedClosing.flowBaseLeftPx, 22)

    const overlayOpen = resolveBookmarkDrawerLayout({
      workspaceWidth: 520,
      drawerOpen: true,
      drawerClosing: false,
      drawerWidth: 276,
      editMode: false,
      hasContent: true,
    })
    const overlayClosing = resolveBookmarkDrawerLayout({
      workspaceWidth: 520,
      drawerOpen: false,
      drawerClosing: true,
      drawerWidth: 276,
      editMode: false,
      hasContent: true,
    })
    const overlayClosed = resolveBookmarkDrawerLayout({
      workspaceWidth: 520,
      drawerOpen: false,
      drawerClosing: false,
      drawerWidth: 276,
      editMode: false,
      hasContent: true,
    })
    assert.equal(overlayOpen.flowBaseLeftPx, 22, 'overlay open keeps 22px inset (zero background reflow)')
    assert.equal(overlayClosing.spineVisible, false, 'overlay closing hides spine until slide finishes')
    assert.equal(overlayClosing.flowBaseLeftPx, 22)
    assert.equal(overlayClosed.spineVisible, true)
    assert.equal(overlayClosed.flowBaseLeftPx, 22)
  },
)

await run(
  'Preload scroll continuity: zero 90-turn mount hitch, pre-paint anchor shift, active-wheel protection & pinned->wheel TOCTOU guard',
  async () => {
    const reducer = createConversationReducer({ trace: () => {}, build: 'test' })
    const makeRecsRange = (fromTurn, toTurn) => {
      const out = []
      for (let t = fromTurn; t <= toTurn; t += 1) {
        const base = t * 10
        out.push({ event: { type: 'turn/start', seq: base, time: base * 100, data: { turn: t } } })
        out.push({
          event: {
            type: 'user/message',
            seq: base + 1,
            time: base * 100 + 10,
            data: { source: { kind: 'user' }, content: [{ type: 'text', text: `问题 ${t}` }] },
          },
        })
        out.push({
          event: {
            type: 'assistant/message',
            seq: base + 2,
            time: base * 100 + 20,
            data: { turn: t, message: { role: 'assistant', content: [{ type: 'text', text: `回答 ${t}` }] } },
          },
        })
        out.push({ event: { type: 'turn/end', seq: base + 3, time: base * 100 + 30, data: { turn: t } } })
      }
      return out
    }

    // 1. Active wheel right after patchWindowAi must NOT abort mandatory pass-0 prepend offset (prevents jump to Turn 1)
    //    AND captureVisibleAnchor must prefer content row over migrating `phase-header`.
    const viewState = createWindowViewState()
    const conv1 = reducer.createConversation('s-wheel-jump')
    reducer.applyFrame(conv1, { type: 'snapshot', cursor: 900, hasMore: true, records: makeRecsRange(55, 60) })
    const win1 = { id: 'w-wheel-jump', ai: { sessionId: 's-wheel-jump', conv: conv1 } }
    let scrollTop1 = 220
    let scrollHeight1 = 1200
    let anchorTop1 = 90
    const wheelHandlers = []
    const phaseHeaderItem = {
      hidden: false,
      getAttribute: (k) => (k === 'data-row-key' ? 'phase-header:ph-5' : k === 'data-row-kind' ? 'phase-header' : ''),
      getBoundingClientRect: () => ({ top: 10, bottom: 50, height: 40 }),
    }
    const contentItem = {
      hidden: false,
      getAttribute: (k) => (k === 'data-row-key' ? 'seq:561' : k === 'data-row-kind' ? 'user' : ''),
      getBoundingClientRect: () => ({ top: anchorTop1, bottom: anchorTop1 + 60, height: 60 }),
    }
    const flow1 = {
      isConnected: true,
      style: { overflowAnchor: '' },
      get scrollTop() {
        return scrollTop1
      },
      set scrollTop(v) {
        const d = v - scrollTop1
        scrollTop1 = v
        anchorTop1 -= d
      },
      get scrollHeight() {
        return scrollHeight1
      },
      clientHeight: 400,
      getBoundingClientRect: () => ({ top: 0, bottom: 400, height: 400 }),
      querySelectorAll: () => [phaseHeaderItem, contentItem],
      addEventListener: (ev, fn) => {
        if (ev === 'wheel') wheelHandlers.push(fn)
      },
      removeEventListener: () => {},
    }
    viewState.flowNodes.set('w-wheel-jump', flow1)
    viewState.setFlowPinned('w-wheel-jump', false)

    const rafQueue = []
    const prevRaf = globalThis.requestAnimationFrame
    globalThis.requestAnimationFrame = (cb) => {
      rafQueue.push(cb)
      return rafQueue.length
    }
    let capturedAnchorKey = ''
    try {
      const actions = createSessionActions({
        getState: () => ({ windows: [win1] }),
        rpc: async () => ({ hasMore: false, records: makeRecsRange(1, 54) }),
        windowById: () => win1,
        patchWindow: () => {},
        patchWindowAi: (_id, p) => {
          capturedAnchorKey = viewState.getPagingAnchorKey('w-wheel-jump')
          scrollHeight1 = 10200
          anchorTop1 = 9090
          Object.assign(win1.ai, p)
        },
        createConversation: reducer.createConversation,
        applyEvent: reducer.applyEvent,
        convCache: new Map(),
        polling: { start: () => {}, stop: () => {} },
        viewState,
        sessionMeta: new Map(),
        samePath: (a, b) => a === b,
        loadSessions: async () => {},
        loadWorkspaces: async () => {},
        isDeletedWorkspacePath: () => false,
        debugLog: () => {},
        describeError: (e) => String(e),
        setTip: () => {},
        flowNodes: viewState.flowNodes,
      })
      await actions.loadEarlier('w-wheel-jump', { background: true })
      assert.equal(capturedAnchorKey, 'seq:561', 'captureVisibleAnchor prefers immutable content row over phase-header')
      // User keeps scrolling upward BEFORE rAF settle fires!
      for (const fn of wheelHandlers) fn({ deltaY: -100 })
      assert.equal(rafQueue.length, 1)
      rafQueue.shift()()
      assert.equal(
        scrollTop1,
        9220,
        'pass-0 mandatory prepend offset (+9000px) still applies despite active wheel so user never teleports to Turn 1',
      )
      assert.equal(rafQueue.length, 0, 'after pass-0 shift, cancelled wheel immediately stops further rAF settles')
    } finally {
      globalThis.requestAnimationFrame = prevRaf
    }

    // 2. AiUnitView virtualizer centering & synchronous pre-paint useLayoutEffect compensation
    const states2 = []
    const refs2 = []
    const layoutEffects2 = []
    let sIdx2 = 0
    let rIdx2 = 0
    let lIdx2 = 0
    const depsDiff2 = (a, b) => {
      if (!a || !b || a.length !== b.length) return true
      for (let i = 0; i < a.length; i += 1) {
        if (!Object.is(a[i], b[i])) return true
      }
      return false
    }
    const reactApi2 = {
      createElement: h,
      Fragment: Symbol.for('react.fragment'),
      useState(init) {
        const i = sIdx2++
        if (i >= states2.length) states2.push(typeof init === 'function' ? init() : init)
        return [
          states2[i],
          (next) => {
            states2[i] = typeof next === 'function' ? next(states2[i]) : next
          },
        ]
      },
      useRef(init) {
        const i = rIdx2++
        if (i >= refs2.length) refs2.push({ current: init })
        return refs2[i]
      },
      useEffect() {},
      useLayoutEffect(fn, deps) {
        const i = lIdx2++
        if (i >= layoutEffects2.length || depsDiff2(layoutEffects2[i].deps, deps)) {
          layoutEffects2[i] = { fn, deps, dirty: true, cleanup: layoutEffects2[i] ? layoutEffects2[i].cleanup : null }
        }
      },
      useMemo(fn) {
        return fn()
      },
      useCallback(fn) {
        return fn
      },
    }
    const flushLayout2 = () => {
      for (const slot of layoutEffects2) {
        if (slot && slot.dirty) {
          slot.dirty = false
          if (typeof slot.cleanup === 'function') slot.cleanup()
          slot.cleanup = slot.fn()
        }
      }
    }
    const vs2 = createWindowViewState()
    const conv2 = reducer.createConversation('s-virt-prepend')
    reducer.applyFrame(conv2, { type: 'snapshot', cursor: 900, hasMore: true, records: makeRecsRange(55, 60) })
    let vScrollTop = 180
    let vScrollHeight = 1400
    let vAnchorRectTop = 100
    let pinnedNow = false
    const vFlow = {
      isConnected: true,
      style: {},
      clientWidth: 1100,
      clientHeight: 400,
      get scrollTop() {
        return vScrollTop
      },
      set scrollTop(v) {
        const d = v - vScrollTop
        vScrollTop = v
        vAnchorRectTop -= d
      },
      get scrollHeight() {
        return vScrollHeight
      },
      getBoundingClientRect: () => ({ top: 0, bottom: 400, height: 400 }),
      querySelectorAll: () => [
        {
          hidden: false,
          getAttribute: (k) => (k === 'data-row-key' ? 'seq:561' : 'user'),
          getBoundingClientRect: () => ({ top: vAnchorRectTop, bottom: vAnchorRectTop + 60, height: 60 }),
        },
      ],
      addEventListener: () => {},
      removeEventListener: () => {},
    }
    vs2.flowNodes.set('w-virt', vFlow)
    const { AiUnitView } = createAiUnitView({
      h,
      React: reactApi2,
      rowsView: { Row: () => null, primitives: { renderIcon: () => null }, renderMarkdown: () => null },
      TimelineView: () => h('div'),
      TurnSearchBar: () => h('div'),
      flowNodes: vs2.flowNodes,
      setFlowPinned: (_id, v) => {
        pinnedNow = Boolean(v)
      },
      isFlowPinned: () => pinnedNow,
      getPagingAnchorKey: vs2.getPagingAnchorKey,
      getPagingAnchor: vs2.getPagingAnchor,
      markPagingAnchorApplied: vs2.markPagingAnchorApplied,
      subscribePagingAnchor: vs2.subscribePagingAnchor,
      getSettings: () => ({ ai: { panelTimelineBookmarkDrawer: true, panelPhaseChaptersEnabled: true } }),
      saveAiSettings: () => {},
      getDragSelection: () => [],
      setDropTarget: () => {},
      clearDropTarget: () => {},
      hideDropTip: () => {},
      references: { add: () => {} },
      focusWindowInput: () => {},
      setTip: () => {},
      baseName: (p) => p,
      loadEarlier: async () => ({ ok: true, hasMore: false }),
    })

    const renderUnit = (convArg) => {
      sIdx2 = rIdx2 = lIdx2 = 0
      return AiUnitView({
        win: {
          id: 'w-virt',
          ai: { sessionId: 's-virt-prepend', conv: convArg, loading: false, busy: false, pending: [] },
        },
        ai: { sessionId: 's-virt-prepend', conv: convArg, loading: false, busy: false, pending: [] },
        panelWidth: 1100,
        isPrimaryUnit: true,
      })
    }

    // Initial render settles at bottom, then user is unpinned at Turn 56 (`seq:561`)
    renderUnit(conv2)
    flushLayout2()
    pinnedNow = false
    vScrollTop = 180
    vAnchorRectTop = 100

    // Prepend 54 earlier turns (108 rows!) with active pagingAnchor pointing at `seq:561` (offset 100)
    const conv2Full = reducer.createConversation('s-virt-prepend')
    reducer.applyFrame(conv2Full, { type: 'snapshot', cursor: 900, hasMore: false, records: makeRecsRange(1, 60) })
    vs2.setPagingAnchorKey('w-virt', 'seq:561', {
      sessionId: 's-virt-prepend',
      offset: 100,
      top: 100,
      segment: true,
      prevScrollHeight: 1400,
      prevScrollTop: 180,
      wasPinned: false,
    })
    vScrollHeight = 14400
    vAnchorRectTop = 13100
    const treeAfterPrepend = renderUnit(conv2Full)
    const mountedItems = findAll(
      treeAfterPrepend,
      (n) =>
        n &&
        n.props &&
        typeof n.props['data-row-key'] === 'string' &&
        String(n.props.className || '').includes('fm-ai-vitem'),
    )
    assert.ok(
      mountedItems.length < 40,
      `virtualizer must center on pagingAnchor instead of mounting all 120 rows (mounted ${mountedItems.length})`,
    )
    assert.ok(
      mountedItems.some((n) => n.props['data-row-key'] === 'seq:561'),
      'anchor row seq:561 stays mounted inside bounded window',
    )
    assert.equal(
      mountedItems.some((n) => n.props['data-row-key'] === 'seq:11'),
      false,
      'Turn 1 (seq:11) is NOT mounted during background prepend while reading Turn 56',
    )

    // Synchronous pre-paint useLayoutEffect immediately compensates scrollTop (+13000px) & marks anchor applied
    flushLayout2()
    assert.equal(vScrollTop, 13180, 'useLayoutEffect synchronously shifts scrollTop by +13000px before paint')
    assert.equal(vs2.getPagingAnchor('w-virt').applied, true, 'pagingAnchor marked applied after pre-paint shift')

    // 3. Bottom-pinned flow: background prepend mounts ONLY bottom rows (never Turn 1!)
    pinnedNow = true
    const treePinned = renderUnit(conv2Full)
    const mountedPinned = findAll(
      treePinned,
      (n) =>
        n &&
        n.props &&
        typeof n.props['data-row-key'] === 'string' &&
        String(n.props.className || '').includes('fm-ai-vitem'),
    )
    assert.ok(
      mountedPinned.length < 40,
      `bottom-pinned prepend keeps mounted rows bounded (got ${mountedPinned.length})`,
    )
    assert.equal(
      mountedPinned.some((n) => n.props['data-row-key'] === 'seq:11'),
      false,
      'bottom-pinned flow NEVER swaps to Turn 1 during background preload',
    )

    // 4. TOCTOU: bottom-pinned safety anchor (`wasPinned: true`) still saves user if they wheel up before useLayoutEffect
    const conv2Full2 = reducer.createConversation('s-virt-prepend')
    reducer.applyFrame(conv2Full2, { type: 'snapshot', cursor: 901, hasMore: false, records: makeRecsRange(1, 60) })
    vs2.setPagingAnchorKey('w-virt', 'seq:561', {
      sessionId: 's-virt-prepend',
      offset: 100,
      top: 100,
      segment: true,
      prevScrollHeight: 1400,
      prevScrollTop: 1000,
      wasPinned: true,
      silent: true,
    })
    pinnedNow = false
    vScrollTop = 900
    vAnchorRectTop = 13100
    renderUnit(conv2Full2)
    flushLayout2()
    assert.equal(
      vScrollTop,
      13900,
      'wasPinned safety anchor still compensates +13000px if user wheeled up during commit microsecond',
    )
    assert.equal(vs2.getPagingAnchor('w-virt'), null, 'wasPinned safety anchor self-cleans silently once applied')
  },
)

await run(
  'Compact UI simplification: toolbar omits compact-mode, settings drop legacy lazy toggles, right-click exposes expand-all/collapse-all when cached',
  () => {
    const dir = path.dirname(fileURLToPath(import.meta.url))
    const appSrc = fs.readFileSync(path.join(dir, '..', 'src', 'app.js'), 'utf8')
    const unitSrc = fs.readFileSync(path.join(dir, '..', 'src', 'ai', 'unit-view.js'), 'utf8')
    const rowsSrc = fs.readFileSync(path.join(dir, '..', 'src', 'ai', 'rows-view.js'), 'utf8')

    // 1. Topbar omits compact-mode button; settings omit confusing/defunct toggles & manual load-earlier item
    assert.equal(unitSrc.includes("'data-ai-action': 'compact-mode'"), false, 'topbar removes compact-mode button')
    assert.equal(unitSrc.includes('默认开启精简回溯'), false, 'settings removes ambiguous 默认开启精简回溯 toggle')
    assert.equal(
      unitSrc.includes('自动压缩过长用户消息'),
      false,
      'settings removes defunct lazy 自动压缩过长用户消息 toggle',
    )
    assert.equal(unitSrc.includes('加载更早以纳入更多轮次'), false, 'settings removes manual load-earlier button')
    assert.equal(unitSrc.includes('临时精简保护'), false, 'defunct 临时精简保护 toast removed (keeps ↩ 回到跳转前)')
    assert.ok(unitSrc.includes('↩ 回到跳转前'), 'search jump return button preserved')

    // 2. Context menu registers 全部展开精简回复 & 全部收起精简回复 on ai-compact-message and rows-view wires both
    assert.ok(
      appSrc.includes("id: 'ai.compact.expand-all'") && appSrc.includes("label: '全部展开精简回复'"),
      'app.js registers 全部展开精简回复 in ai-compact-message context menu',
    )
    assert.ok(
      appSrc.includes("id: 'ai.compact.collapse-all'") && appSrc.includes("label: '全部收起精简回复'"),
      'app.js registers 全部收起精简回复 in ai-compact-message context menu',
    )
    assert.ok(
      rowsSrc.includes('onExpandAllCompact: props.onExpandAllCompact') &&
        rowsSrc.includes('onCollapseAllCompact: props.onCollapseAllCompact'),
      'rows-view forwards onExpandAllCompact/onCollapseAllCompact into message context menu payload',
    )

    // 3. Behavioral check: AiUnitView passes onExpandAllCompact when cached compact is showing, then onCollapseAllCompact after expanding all
    const reducer = createConversationReducer({ trace: () => {}, build: 'test' })
    const longReply = '这是一段超过四百字的历史助手长回复内容。'.repeat(28)
    const conv = reducer.createConversation('s-ctx-compact')
    reducer.applyFrame(conv, {
      type: 'snapshot',
      cursor: 50,
      hasMore: false,
      records: [
        { event: { type: 'turn/start', seq: 1, time: 1000, data: { turn: 1 } } },
        {
          event: {
            type: 'user/message',
            seq: 2,
            time: 1010,
            data: { source: { kind: 'user' }, content: [{ type: 'text', text: '问题1' }] },
          },
        },
        {
          event: {
            type: 'assistant/message',
            seq: 3,
            time: 1020,
            data: { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text: longReply }] } },
          },
        },
        { event: { type: 'turn/end', seq: 4, time: 1030, data: { turn: 1, reason: { kind: 'ok' } } } },
        { event: { type: 'turn/start', seq: 5, time: 2000, data: { turn: 2 } } },
        {
          event: {
            type: 'user/message',
            seq: 6,
            time: 2010,
            data: { source: { kind: 'user' }, content: [{ type: 'text', text: '问题2' }] },
          },
        },
        {
          event: {
            type: 'assistant/message',
            seq: 7,
            time: 2020,
            data: { turn: 2, message: { role: 'assistant', content: [{ type: 'text', text: '最新短回复' }] } },
          },
        },
        { event: { type: 'turn/end', seq: 8, time: 2030, data: { turn: 2, reason: { kind: 'ok' } } } },
      ],
    })
    let compactOverride = null
    const captured = []
    const reactCtx = makeReactStub()
    const { AiUnitView } = createAiUnitView({
      h,
      React: reactCtx.api,
      rowsView: {
        Row: (p) => {
          captured.push(p)
          return h('div', { 'data-row-stub': p.row && p.row.key })
        },
        primitives: { renderIcon: () => null },
        renderMarkdown: () => null,
      },
      TimelineView: () => h('div'),
      TurnSearchBar: () => h('div'),
      flowNodes: new Map(),
      turnSummaryClient: {
        subscribe: () => () => {},
        subscribeCompressEvents: () => () => {},
        hydrate: async () => {},
        getBatch: () => null,
        getViewState: () => ({
          compactModeOverride: compactOverride,
          expandedSeqs: new Set(),
          forcedCompactSeqs: new Set(),
          userExpandedSeqs: new Set(),
          userFoldedSeqs: new Set(),
          userForcedCompactSeqs: new Set(),
        }),
        setCompactMode: (_sid, v) => {
          compactOverride = Boolean(v)
        },
        getEntry: (_sid, seq) =>
          seq === 3 ? { status: 'ready', title22: '历史结论', summary200: '历史精简摘要内容' } : null,
      },
      getSettings: () => ({ ai: { panelTimelineBookmarkDrawer: true, panelPhaseChaptersEnabled: true } }),
      saveAiSettings: () => {},
      getDragSelection: () => [],
      setDropTarget: () => {},
      clearDropTarget: () => {},
      hideDropTip: () => {},
      references: { add: () => {} },
      focusWindowInput: () => {},
      setTip: () => {},
      baseName: (p) => p,
      loadEarlier: async () => ({ ok: true, hasMore: false }),
    })

    const renderNow = () => {
      captured.length = 0
      reactCtx.reset()
      return AiUnitView({
        win: { id: 'w-ctx', ai: { sessionId: 's-ctx-compact', conv, loading: false, busy: false, pending: [] } },
        ai: { sessionId: 's-ctx-compact', conv, loading: false, busy: false, pending: [] },
        panelWidth: 1000,
        isPrimaryUnit: true,
      })
    }

    // Initially Turn 1 is compact -> right-click exposes onExpandAllCompact (NOT onCollapseAllCompact)
    const tree1 = renderNow()
    assert.equal(findAll(tree1, (n) => n.props && n.props['data-ai-action'] === 'compact-mode').length, 0)
    const turn1Node = findAll(tree1, (n) => n && n.props && n.props.row && n.props.row.key === 'seq:3')[0]
    const turn1Props = turn1Node && turn1Node.props
    assert.ok(
      turn1Props && typeof turn1Props.onExpandAllCompact === 'function',
      'exposes 全部展开精简回复 when compact',
    )
    assert.equal(turn1Props.onCollapseAllCompact, null, 'hides 全部收起精简回复 when all cached are already compact')

    // Click 全部展开精简回复 -> now Turn 1 is expanded, right-click exposes onCollapseAllCompact!
    turn1Props.onExpandAllCompact()
    const tree2 = renderNow()
    const turn1ExpandedNode = findAll(tree2, (n) => n && n.props && n.props.row && n.props.row.key === 'seq:3')[0]
    const turn1Expanded = turn1ExpandedNode && turn1ExpandedNode.props
    assert.equal(turn1Expanded.onExpandAllCompact, null, 'hides 全部展开精简回复 once all expanded')
    assert.ok(typeof turn1Expanded.onCollapseAllCompact === 'function', 'exposes 全部收起精简回复 once expanded')
  },
)

await run(
  'Session-switch scroll preservation: flush outgoing anchor, isolate pin across sessions, survive loading & evicted deep-history preload, and abort stale settle()',
  async () => {
    const reducer = createConversationReducer({ trace: () => {}, build: 'test' })
    const makeRecs = (fromTurn, toTurn) => {
      const recs = []
      for (let t = fromTurn; t <= toTurn; t += 1) {
        const base = t * 10
        recs.push({ event: { type: 'turn/start', seq: base, time: t * 1000, data: { turn: t } } })
        recs.push({
          event: {
            type: 'user/message',
            seq: base + 1,
            time: t * 1000 + 1,
            data: { source: { kind: 'user' }, content: [{ type: 'text', text: '问题 ' + t }] },
          },
        })
        recs.push({
          event: {
            type: 'assistant/message',
            seq: base + 2,
            time: t * 1000 + 2,
            data: {
              turn: t,
              message: { role: 'assistant', content: [{ type: 'text', text: '回答内容 ' + t + ' ' + 'x'.repeat(80) }] },
            },
          },
        })
        recs.push({
          event: { type: 'turn/end', seq: base + 3, time: t * 1000 + 3, data: { turn: t, reason: { kind: 'ok' } } },
        })
      }
      return recs
    }

    const states = []
    const refs = []
    const layoutEffects = []
    let sIdx = 0
    let rIdx = 0
    let lIdx = 0
    const depsDiff = (a, b) => {
      if (!a || !b || a.length !== b.length) return true
      for (let i = 0; i < a.length; i += 1) {
        if (!Object.is(a[i], b[i])) return true
      }
      return false
    }
    const reactApi = {
      createElement: h,
      Fragment: Symbol.for('react.fragment'),
      useState(init) {
        const i = sIdx++
        if (i >= states.length) states.push(typeof init === 'function' ? init() : init)
        return [
          states[i],
          (next) => {
            states[i] = typeof next === 'function' ? next(states[i]) : next
          },
        ]
      },
      useRef(init) {
        const i = rIdx++
        if (i >= refs.length) refs.push({ current: init })
        return refs[i]
      },
      useEffect() {},
      useLayoutEffect(fn, deps) {
        const i = lIdx++
        if (i >= layoutEffects.length || depsDiff(layoutEffects[i].deps, deps)) {
          layoutEffects[i] = { fn, deps, dirty: true, cleanup: layoutEffects[i] ? layoutEffects[i].cleanup : null }
        }
      },
      useMemo(fn) {
        return fn()
      },
      useCallback(fn) {
        return fn
      },
    }
    const flushLayout = () => {
      for (const slot of layoutEffects) {
        if (slot && slot.dirty) {
          slot.dirty = false
          if (typeof slot.cleanup === 'function') slot.cleanup()
          slot.cleanup = slot.fn()
        }
      }
    }

    const vs = createWindowViewState()
    const listeners = new Map()
    let domScrollTop = 0
    let domScrollHeight = 12000
    let domItems = []
    const flowNode = {
      isConnected: true,
      style: {},
      clientWidth: 1000,
      clientHeight: 400,
      get scrollTop() {
        return domScrollTop
      },
      set scrollTop(v) {
        const maxTop = Math.max(0, domScrollHeight - 400)
        const next = Math.max(0, Math.min(maxTop, Number(v) || 0))
        const delta = next - domScrollTop
        domScrollTop = next
        for (const it of domItems) {
          if (it && typeof it.top === 'number') it.top -= delta
        }
      },
      get scrollHeight() {
        return domScrollHeight
      },
      getBoundingClientRect: () => ({ top: 0, bottom: 400, height: 400 }),
      querySelectorAll: () =>
        domItems.map((it) => ({
          hidden: false,
          getAttribute: (k) => (k === 'data-row-key' ? it.key : it.kind || 'user'),
          getBoundingClientRect: () => ({ top: it.top, bottom: it.top + (it.height || 80), height: it.height || 80 }),
        })),
      addEventListener: (ev, fn) => {
        if (!listeners.has(ev)) listeners.set(ev, [])
        listeners.get(ev).push(fn)
      },
      removeEventListener: (ev, fn) => {
        const arr = listeners.get(ev)
        if (!arr) return
        const idx = arr.indexOf(fn)
        if (idx >= 0) arr.splice(idx, 1)
      },
    }
    const fireDomEvent = (ev, payload = {}) => {
      for (const fn of (listeners.get(ev) || []).slice()) fn(payload)
    }

    const pendingRafs = new Map()
    let nextRafId = 1
    const savedGlobalRaf = globalThis.requestAnimationFrame
    const savedGlobalCaf = globalThis.cancelAnimationFrame
    globalThis.requestAnimationFrame = (cb) => {
      const id = nextRafId++
      pendingRafs.set(id, cb)
      return id
    }
    globalThis.cancelAnimationFrame = (id) => {
      pendingRafs.delete(id)
    }
    const flushRafs = () => {
      for (const [id, cb] of Array.from(pendingRafs.entries())) {
        pendingRafs.delete(id)
        cb()
      }
    }

    try {
      const { AiUnitView } = createAiUnitView({
        h,
        React: reactApi,
        rowsView: { Row: () => null, primitives: { renderIcon: () => null }, renderMarkdown: () => null },
        TimelineView: () => h('div'),
        TurnSearchBar: () => h('div'),
        flowNodes: vs.flowNodes,
        scrollMemory: vs.scrollMemory,
        setFlowPinned: vs.setFlowPinned,
        isFlowPinned: vs.isFlowPinned,
        getPagingAnchorKey: vs.getPagingAnchorKey,
        getPagingAnchor: vs.getPagingAnchor,
        markPagingAnchorApplied: vs.markPagingAnchorApplied,
        subscribePagingAnchor: vs.subscribePagingAnchor,
        getSettings: () => ({ ai: { panelTimelineBookmarkDrawer: true, panelPhaseChaptersEnabled: true } }),
        saveAiSettings: () => {},
        getDragSelection: () => [],
        setDropTarget: () => {},
        clearDropTarget: () => {},
        hideDropTip: () => {},
        references: { add: () => {} },
        focusWindowInput: () => {},
        setTip: () => {},
        baseName: (p) => p,
        loadEarlier: async () => ({ ok: true, hasMore: false }),
      })

      const renderSession = (sessionId, convArg, loading = false) => {
        sIdx = rIdx = lIdx = 0
        const tree = AiUnitView({
          win: { id: 'w-sw', ai: { sessionId, conv: convArg, loading, busy: false, pending: [] } },
          ai: { sessionId, conv: convArg, loading, busy: false, pending: [] },
          panelWidth: 1000,
          isPrimaryUnit: true,
        })
        const flowEl = findAll(
          tree,
          (n) =>
            n &&
            n.props &&
            String(n.props.className || '')
              .split(/\s+/)
              .includes('fm-ai-flow'),
        )[0]
        if (flowEl && typeof flowEl.props.ref === 'function' && !flowNode.__fmScrollBound) {
          flowEl.props.ref(flowNode)
        }
        return tree
      }

      const convAFull = reducer.createConversation('sess-A')
      reducer.applyFrame(convAFull, { type: 'snapshot', cursor: 600, hasMore: false, records: makeRecs(1, 60) })
      const convB = reducer.createConversation('sess-B')
      reducer.applyFrame(convB, { type: 'snapshot', cursor: 500, hasMore: false, records: makeRecs(1, 50) })

      // 1. Open Session A -> settles at bottom -> user scrolls up to Turn 20 (`seq:201`, offset 18)
      domScrollHeight = 12000
      domItems = [{ key: 'seq:601', kind: 'user', top: 320, height: 80 }]
      renderSession('sess-A', convAFull, false)
      flushLayout()
      renderSession('sess-A', convAFull, false)
      flushLayout()
      assert.equal(domScrollTop, 11600, 'Session A settles at physical bottom initially')

      fireDomEvent('wheel', { type: 'wheel', deltaY: -120 })
      domScrollTop = 3200
      domItems = [
        { key: 'phase-header:p1', kind: 'phase-header', top: 0, height: 34 },
        { key: 'seq:201', kind: 'user', top: 18, height: 80 },
      ]
      assert.equal(vs.isFlowPinned('w-sw'), false, 'Session A is unpinned after upward wheel')

      // 2. Switch from unpinned Session A -> never-visited Session B:
      //    - Synchronously flushes Session A's live DOM scroll + content anchor (`seq:201`, skipping phase-header!)
      //    - Resets viewState pin to true (with holdMs so browser scroll clamp during switch cannot unpin B!)
      //    - Settles Session B at bottom instead of inheriting Session A's 3200px!
      domScrollHeight = 10000
      renderSession('sess-B', convB, false)
      const savedA = vs.scrollMemory.get('ai|w-sw|sess-A')
      assert.ok(
        savedA && savedA.pinned === false && savedA.top === 3200,
        'Session A live scrollTop flushed synchronously on switch',
      )
      assert.equal(savedA.anchorKey, 'seq:201', 'outgoing flush prefers content row over phase-header')
      assert.equal(savedA.anchorOffset, 18, 'outgoing flush captures exact anchorOffset')
      flushLayout()
      // Simulate a browser scroll clamp firing right after switch while pinUntil hold is active
      fireDomEvent('scroll')
      flushRafs()
      assert.equal(
        vs.isFlowPinned('w-sw'),
        true,
        'Session B resets flow pin to true and resists synthetic scroll clamp',
      )
      assert.equal(domScrollTop, 9600, 'never-visited Session B lands at bottom (9600), not Session A scrollTop (3200)')

      // 3. Switch back to Session A while evicted from convCache (`loading: true`, empty rows):
      //    Must NOT clamp saved scroll to 0 or overwrite scrollMemory!
      //    Also simulate stale raw `savedA.top = 120` to prove anchorKey drives virtualizer window!
      vs.scrollMemory.set('ai|w-sw|sess-A', { top: 120, pinned: false, anchorKey: 'seq:201', anchorOffset: 18 })
      const convAEmpty = reducer.createConversation('sess-A')
      domScrollHeight = 400
      domScrollTop = 0
      domItems = []
      renderSession('sess-A', convAEmpty, true)
      flushLayout()
      fireDomEvent('scroll')
      flushRafs()
      assert.equal(
        vs.scrollMemory.get('ai|w-sw|sess-A').anchorKey,
        'seq:201',
        'loading empty state NEVER overwrites saved scrollMemory with top:0',
      )
      assert.equal(vs.isFlowPinned('w-sw'), false, 'incoming unpinned session unpins reused DOM node')

      // 4. Snapshot arrives with only recent turns 45..60 (`hasMore: true`, `seq:201` not loaded yet):
      //    Must keep waiting without clobbering scrollMemory!
      const convARecent = reducer.createConversation('sess-A')
      reducer.applyFrame(convARecent, { type: 'snapshot', cursor: 600, hasMore: true, records: makeRecs(45, 60) })
      domScrollHeight = 3200
      domScrollTop = 0
      domItems = [{ key: 'seq:451', kind: 'user', top: 0, height: 80 }]
      renderSession('sess-A', convARecent, false)
      flushLayout()
      assert.equal(
        vs.scrollMemory.get('ai|w-sw|sess-A').anchorKey,
        'seq:201',
        'deep-history wait preserves scrollMemory while target anchor is still unloaded',
      )

      // 5. Background loadEarlier delivers turns 1..60 (with a dummy pagingAnchor on Turn 45):
      //    Saved anchor restore MUST take precedence over dummy pagingAnchor, mount `seq:201` directly
      //    (NOT raw top=120 / Turn 1), refine DOM rect offset to 18px, and mark pagingAnchor superseded!
      vs.setPagingAnchorKey('w-sw', 'seq:451', {
        sessionId: 'sess-A',
        offset: 0,
        top: 0,
        segment: true,
        prevScrollHeight: 3200,
        prevScrollTop: 0,
        wasPinned: false,
      })
      domScrollHeight = 14000
      const treeRestored = renderSession('sess-A', convAFull, false)
      const mountedKeys = findAll(
        treeRestored,
        (n) =>
          n &&
          n.props &&
          typeof n.props['data-row-key'] === 'string' &&
          String(n.props.className || '').includes('fm-ai-vitem'),
      ).map((n) => n.props['data-row-key'])
      assert.ok(
        mountedKeys.includes('seq:201'),
        'virtualizer centers on saved anchorKey seq:201 (not stale raw top=120)',
      )
      assert.equal(mountedKeys.includes('seq:11'), false, 'Turn 1 is NOT mounted when restoring Turn 20')
      assert.ok(mountedKeys.length < 40, `restored virtual window stays bounded (mounted ${mountedKeys.length})`)

      // Simulate seq:201 being +42px off estimate at initial virtual targetTop -> pre-paint layout refines exact offset 18
      domItems = [{ key: 'seq:201', kind: 'user', top: 60, height: 80 }]
      flushLayout()
      assert.equal(
        domItems[0].top,
        18,
        'pre-paint useLayoutEffect refines flow.scrollTop so seq:201 lands at exact saved anchorOffset=18',
      )
      assert.equal(
        vs.getPagingAnchor('w-sw'),
        null,
        'saved-scroll restore supersedes and clears dummy pagingAnchor so loadEarlier settle() will not fight it',
      )

      // 6. Cross-session settle() safety: if Session A loadEarlier starts settle() rAF and user switches to Session B,
      //    settle() aborts without unpinning Session B or mutating Session B scrollTop!
      const vs3 = createWindowViewState()
      const convS1 = reducer.createConversation('s-old')
      reducer.applyFrame(convS1, { type: 'snapshot', cursor: 200, hasMore: true, records: makeRecs(10, 15) })
      const win3 = { id: 'w-cross', ai: { sessionId: 's-old', conv: convS1 } }
      let crossTop = 500
      let crossHeight = 2000
      const crossFlow = {
        isConnected: true,
        style: {},
        clientHeight: 400,
        get scrollTop() {
          return crossTop
        },
        set scrollTop(v) {
          crossTop = v
        },
        get scrollHeight() {
          return crossHeight
        },
        getBoundingClientRect: () => ({ top: 0, bottom: 400, height: 400 }),
        querySelectorAll: () => [
          {
            hidden: false,
            getAttribute: (k) => (k === 'data-row-key' ? 'seq:101' : 'user'),
            getBoundingClientRect: () => ({ top: 50, bottom: 130, height: 80 }),
          },
        ],
        addEventListener: () => {},
        removeEventListener: () => {},
      }
      vs3.flowNodes.set('w-cross', crossFlow)
      vs3.setFlowPinned('w-cross', false)
      const rafs = []
      const origRaf = globalThis.requestAnimationFrame
      globalThis.requestAnimationFrame = (cb) => {
        rafs.push(cb)
        return rafs.length
      }
      try {
        const actions3 = createSessionActions({
          getState: () => ({ windows: [win3] }),
          rpc: async () => ({ hasMore: false, records: makeRecs(1, 9) }),
          windowById: () => win3,
          patchWindow: () => {},
          patchWindowAi: (_id, p) => {
            crossHeight = 6000
            Object.assign(win3.ai, p)
          },
          createConversation: reducer.createConversation,
          applyEvent: reducer.applyEvent,
          convCache: new Map(),
          polling: { start: () => {}, stop: () => {} },
          viewState: vs3,
          sessionMeta: new Map(),
          samePath: (a, b) => a === b,
          loadSessions: async () => {},
          loadWorkspaces: async () => {},
          isDeletedWorkspacePath: () => false,
          debugLog: () => {},
          describeError: (e) => String(e),
          setTip: () => {},
          flowNodes: vs3.flowNodes,
        })
        await actions3.loadEarlier('w-cross', { background: true })
        assert.equal(rafs.length, 1, 'loadEarlier queued settle() rAF')
        // User switches window to Session B BEFORE settle() fires!
        win3.ai = { sessionId: 's-new', conv: reducer.createConversation('s-new') }
        vs3.setFlowPinned('w-cross', true, { holdMs: 1200 })
        crossTop = 9000
        vs3.setPagingAnchorKey('w-cross', 'seq:999', { sessionId: 's-new', offset: 0, wasPinned: false })
        rafs.shift()()
        assert.equal(vs3.isFlowPinned('w-cross'), true, 'stale Session A settle() MUST NOT unpin Session B')
        assert.equal(crossTop, 9000, 'stale Session A settle() MUST NOT mutate Session B scrollTop')
        assert.equal(
          vs3.getPagingAnchorKey('w-cross'),
          'seq:999',
          'stale Session A cleanup() MUST NOT wipe Session B paging anchor',
        )
      } finally {
        globalThis.requestAnimationFrame = origRaf
      }
    } finally {
      globalThis.requestAnimationFrame = savedGlobalRaf
      globalThis.cancelAnimationFrame = savedGlobalCaf
    }
  },
)

await run('Bookmark drawer zero-hitch open & medium-width (660..1096px) lockstep GPU docked close', () => {
  const dir = path.dirname(fileURLToPath(import.meta.url))
  const appSrc = fs.readFileSync(path.join(dir, '..', 'src', 'app.js'), 'utf8')
  const tlSrc = fs.readFileSync(path.join(dir, '..', 'src', 'ai', 'timeline-view.js'), 'utf8')

  // 1. CSS containment, stable overlay GPU transform layer, and `.is-docked.is-closed.is-closing` handoff
  assert.ok(
    /\.fm-bm-drawer\{[^}]*contain:layout style paint/.test(AI_CSS),
    '.fm-bm-drawer isolates layout/style/paint subtree to avoid pre-expand hitch',
  )
  assert.ok(
    /\.fm-bm-drawer\.is-docked\.is-closed\.is-closing\{[^}]*visibility:visible;border-right-width:1px;transition:none/.test(
      AI_CSS,
    ),
    'closing docked drawer hands off cleanly to synchronized WAAPI with border intact',
  )
  assert.ok(
    /\.fm-bm-drawer\.is-overlay\{[^}]*transform:translateX\(0\)/.test(OVERLAYS_CSS),
    '.fm-bm-drawer.is-overlay keeps stable translateX(0) GPU layer instead of transform:none',
  )
  assert.equal(
    tlSrc.includes('scrollIntoView('),
    false,
    'TimelineView scrolls list vertically via node.scrollTop instead of ancestor-scrolling scrollIntoView',
  )
  assert.ok(
    appSrc.includes('function prewarmOverlayChunk()') && appSrc.includes('MemoTimelineView'),
    'app.js prewarms ui-overlays chunk and memo-freezes closed drawer TimelineView',
  )

  // 2. Prewarm hooks on BookmarkSpine & topbar timeline button
  let prewarmCalls = 0
  const harness = makeUnitTestHarness({ bookmarkDrawerSetting: true, panelWidth: 720 })
  const { AiUnitView: PrewarmView } = createAiUnitView({
    h,
    React: makeReactStub().api,
    rowsView: { Row: () => null, primitives: { renderIcon: () => null }, renderMarkdown: () => null },
    TimelineView: () => h('div'),
    prewarmOverlayChunk: () => {
      prewarmCalls += 1
    },
    TurnSearchBar: () => h('div'),
    flowNodes: new Map(),
    getSettings: () => ({ ai: { panelTimelineBookmarkDrawer: true, panelPhaseChaptersEnabled: true } }),
    saveAiSettings: () => {},
    getDragSelection: () => [],
    setDropTarget: () => {},
    clearDropTarget: () => {},
    hideDropTip: () => {},
    references: { add: () => {} },
    focusWindowInput: () => {},
    setTip: () => {},
    baseName: (p) => p,
    loadEarlier: async () => ({ ok: true, hasMore: false }),
  })
  const convOne = createConversationReducer({ trace: () => {}, build: 'test' }).createConversation('s-prewarm')
  convOne.rows.push(
    { kind: 'user', key: 'seq:1', seq: 1, turn: 1, text: 'hello' },
    { kind: 'assistant', key: 'seq:2', seq: 2, turn: 1, blocks: [{ type: 'text', text: 'world' }] },
  )
  const prewarmTree = expandComponents(
    PrewarmView({
      win: { id: 'w-pre', ai: { sessionId: 's-prewarm', conv: convOne, loading: false, busy: false, pending: [] } },
      ai: { sessionId: 's-prewarm', conv: convOne, loading: false, busy: false, pending: [] },
      panelWidth: 720,
      isPrimaryUnit: true,
    }),
  )
  const spineNode = findAll(prewarmTree, (n) => n && n.props && n.props['data-bm-spine'] === '1')[0]
  const tlBtnNode = findAll(prewarmTree, (n) => n && n.props && n.props['data-ai-action'] === 'timeline-mode')[0]
  assert.ok(spineNode && typeof spineNode.props.onPointerEnter === 'function', 'spine exposes pointer-enter prewarm')
  assert.ok(tlBtnNode && typeof tlBtnNode.props.onPointerEnter === 'function', 'topbar timeline button prewarms')
  spineNode.props.onPointerEnter()
  tlBtnNode.props.onPointerEnter()
  assert.equal(prewarmCalls, 2, 'hovering spine or timeline button prewarms ui-overlays before click')
  assert.ok(harness)

  // 3. Behavioral medium-width (720px) docked close: drawer & flowShell animate 1:1 edge-to-edge on same WAAPI tick
  const states = []
  const refs = []
  const layoutEffects = []
  let sIdx = 0
  let rIdx = 0
  let lIdx = 0
  const depsDiff = (a, b) => {
    if (!a || !b || a.length !== b.length) return true
    for (let i = 0; i < a.length; i += 1) {
      if (!Object.is(a[i], b[i])) return true
    }
    return false
  }
  const reactApi = {
    createElement: h,
    Fragment: Symbol.for('react.fragment'),
    useState(init) {
      const i = sIdx++
      if (i >= states.length) states.push(typeof init === 'function' ? init() : init)
      return [
        states[i],
        (next) => {
          states[i] = typeof next === 'function' ? next(states[i]) : next
        },
      ]
    },
    useRef(init) {
      const i = rIdx++
      if (i >= refs.length) refs.push({ current: init })
      return refs[i]
    },
    useEffect() {},
    useLayoutEffect(fn, deps) {
      const i = lIdx++
      if (i >= layoutEffects.length || depsDiff(layoutEffects[i].deps, deps)) {
        layoutEffects[i] = { fn, deps, dirty: true, cleanup: layoutEffects[i] ? layoutEffects[i].cleanup : null }
      }
    },
    useMemo(fn) {
      return fn()
    },
    useCallback(fn) {
      return fn
    },
  }
  const flushLayout = () => {
    for (const slot of layoutEffects) {
      if (slot && slot.dirty) {
        slot.dirty = false
        if (typeof slot.cleanup === 'function') slot.cleanup()
        slot.cleanup = slot.fn()
      }
    }
  }

  const vs = createWindowViewState()
  const drawerAnims = []
  const shellAnims = []
  let drawerOpenNow = false
  const drawerNode = {
    getBoundingClientRect: () => ({ left: 0, width: 276, top: 0, height: 600 }),
    animate: (kf, opts) => {
      const rec = {
        kf,
        opts,
        cancelled: false,
        cancel() {
          this.cancelled = true
        },
      }
      drawerAnims.push(rec)
      return rec
    },
  }
  const flowShellNode = {
    getBoundingClientRect: () => ({
      left: drawerOpenNow ? 276 : 0,
      width: drawerOpenNow ? 444 : 720,
      top: 0,
      height: 600,
    }),
    animate: (kf, opts) => {
      const rec = {
        kf,
        opts,
        cancelled: false,
        cancel() {
          this.cancelled = true
        },
      }
      shellAnims.push(rec)
      return rec
    },
  }
  const flowNode = {
    isConnected: true,
    style: {},
    scrollTop: 0,
    scrollHeight: 1200,
    clientHeight: 600,
    clientWidth: 720,
    getBoundingClientRect: () => ({ left: drawerOpenNow ? 276 : 0, top: 0, bottom: 600, height: 600 }),
    querySelectorAll: () => [
      {
        hidden: false,
        getAttribute: (k) => (k === 'data-row-key' ? 'seq:1' : 'user'),
        getBoundingClientRect: () => ({
          left: drawerOpenNow ? 286 : 22,
          width: drawerOpenNow ? 424 : 688,
          top: 20,
          bottom: 100,
          height: 80,
        }),
      },
    ],
    addEventListener: () => {},
    removeEventListener: () => {},
  }
  vs.flowNodes.set('w-med', flowNode)

  const { AiUnitView: MedView } = createAiUnitView({
    h,
    React: reactApi,
    rowsView: { Row: () => null, primitives: { renderIcon: () => null }, renderMarkdown: () => null },
    TimelineView: () => h('div'),
    TurnSearchBar: () => h('div'),
    flowNodes: vs.flowNodes,
    scrollMemory: vs.scrollMemory,
    setFlowPinned: vs.setFlowPinned,
    isFlowPinned: vs.isFlowPinned,
    getSettings: () => ({ ai: { panelTimelineBookmarkDrawer: true, panelPhaseChaptersEnabled: true } }),
    saveAiSettings: () => {},
    getDragSelection: () => [],
    setDropTarget: () => {},
    clearDropTarget: () => {},
    hideDropTip: () => {},
    references: { add: () => {} },
    focusWindowInput: () => {},
    setTip: () => {},
    baseName: (p) => p,
    loadEarlier: async () => ({ ok: true, hasMore: false }),
  })

  const renderMed = () => {
    sIdx = rIdx = lIdx = 0
    const tree = expandComponents(
      MedView({
        win: { id: 'w-med', ai: { sessionId: 's-prewarm', conv: convOne, loading: false, busy: false, pending: [] } },
        ai: { sessionId: 's-prewarm', conv: convOne, loading: false, busy: false, pending: [] },
        panelWidth: 720,
        isPrimaryUnit: true,
      }),
    )
    const aside = findAll(tree, (n) => n && n.type === 'aside' && hasClass(n, 'fm-bm-drawer'))[0]
    const shell = findAll(tree, (n) => n && hasClass(n, 'fm-ai-flow-shell'))[0]
    if (aside && aside.props && aside.props.ref) aside.props.ref.current = drawerNode
    if (shell && shell.props && shell.props.ref) shell.props.ref.current = flowShellNode
    return tree
  }

  // Initial closed render (docked at 720px)
  const tClosed = renderMed()
  flushLayout()
  // Open docked drawer
  const openBtn = findAll(tClosed, (n) => n && n.props && n.props['data-bm-action'] === 'open-drawer')[0]
  openBtn.props.onClick({ stopPropagation() {} })
  drawerOpenNow = true
  const tOpen = renderMed()
  flushLayout()
  assert.equal(drawerAnims.length, 1, 'docked open triggers GPU slide-in on drawer')
  assert.equal(shellAnims.length, 0, 'medium-width docked open keeps flowShell anchored to right edge')

  // Close docked drawer at medium width (720px: reading column widens 424 -> 688, flowShell shifts left by 276px)
  const closeBtn = findAll(tOpen, (n) => n && n.props && n.props['data-ai-action'] === 'timeline-mode')[0]
  closeBtn.props.onClick()
  drawerOpenNow = false
  renderMed()
  flushLayout()
  assert.equal(drawerAnims.length, 2, 'medium-width docked close animates drawer off-screen via WAAPI')
  assert.equal(shellAnims.length, 1, 'medium-width docked close animates flowShell in 1:1 lockstep with drawer')
  assert.deepEqual(
    drawerAnims[1].kf.map((k) => k.transform),
    ['translateX(0)', 'translateX(-276px)'],
    'drawer translates 0 -> -276px',
  )
  assert.deepEqual(
    shellAnims[0].kf.map((k) => k.transform),
    ['translateX(276px)', 'translateX(0)'],
    'flowShell translates +276px -> 0 on the exact same tick so drawer NEVER overlaps messages',
  )
  assert.equal(
    drawerAnims[1].opts.duration,
    shellAnims[0].opts.duration,
    'drawer and flowShell share identical animation duration',
  )
  assert.equal(
    drawerAnims[1].opts.easing,
    shellAnims[0].opts.easing,
    'drawer and flowShell share identical easing curve',
  )
})

await run('Image 1 hint banner CSS & BookmarkSpine primary-turn alignment', () => {
  assert.ok(
    OVERLAYS_CSS.includes(
      '.fm-tl-org-banner.is-hint{flex-direction:column;align-items:flex-start;justify-content:flex-start;',
    ),
    'hint organize banner must stack button below text left-aligned',
  )
  assert.ok(
    OVERLAYS_CSS.includes('.fm-tl-org-banner.is-hint .fm-tl-org-text{flex:0 0 auto;width:100%}'),
    'hint organize banner text must take full width above button',
  )
  assert.ok(
    OVERLAYS_CSS.includes(
      '.fm-tl-org-banner{flex:0 0 auto;display:flex;align-items:center;justify-content:space-between;',
    ),
    'running organize banner keeps horizontal layout for Stop button',
  )

  const phases = [
    {
      phaseId: 'ph-unloaded',
      ordinal: 1,
      title18: '早期',
      phaseType: 'research',
      startTurn: 1,
      endTurn: 2,
      startSeq: 10,
      endSeq: 29,
      loaded: false,
    },
    {
      phaseId: 'ph-main',
      ordinal: 2,
      title18: '实现',
      phaseType: 'implement',
      startTurn: 3,
      endTurn: 6,
      startSeq: 30,
      endSeq: 69,
      loaded: true,
    },
  ]
  const turns = [
    { turn: 3, seq: 30, displayBadgeKind: 'turn', displayTurn: 1 },
    { turn: 4, seq: 40, displayBadgeKind: 'steer', displayTurn: 0 },
    { turn: 5, seq: 50, displayBadgeKind: 'subagent', displayTurn: 0 },
    { turn: 6, seq: 60, displayBadgeKind: 'job', displayTurn: 0 },
    { turn: 7, seq: 70, displayBadgeKind: 'turn', displayTurn: 2 },
    { turn: 8, seq: 80, displayBadgeKind: 'steer', displayTurn: 0 },
  ]
  const { ticks, hasOngoing } = computeSpineTicks(phases, turns, 'ph-main', true)
  assert.equal(hasOngoing, true)
  assert.equal(ticks[0].turnCount, 0, 'unloaded phase hides turnCount until hydrated')
  assert.equal(ticks[1].turnCount, 1, 'loaded phase counts only primary user turns')
  assert.equal(ticks[2].isOngoing, true)
  assert.equal(ticks[2].turnCount, 1, 'ongoing tail counts only primary user turns')

  const unloadedCallout = JSON.stringify(renderBookmarkSpineCallout(h, { tick: ticks[0], left: 24, top: 40 }))
  assert.equal(unloadedCallout.includes('0 轮'), false, 'unloaded callout omits 0 轮 prefix')
  const mainCallout = JSON.stringify(renderBookmarkSpineCallout(h, { tick: ticks[1], left: 24, top: 80 }))
  assert.ok(mainCallout.includes('1 轮 · '), 'loaded callout shows aligned primary turn count')
})

await run('reconcilePhasesLoadedWithMinSeq syncs loaded flags against live derivedRows min seq', () => {
  const raw = [
    { phaseId: 'p-early', startTurn: 1, endTurn: 2, startSeq: 10, endSeq: 80, loaded: false },
    { phaseId: 'p-mid', startTurn: 3, endTurn: 4, startSeq: 90, endSeq: 160, loaded: false },
    { phaseId: 'p-tail', startTurn: 5, endTurn: 6, startSeq: 170, endSeq: 240, loaded: true },
    { phaseId: 'p-noseq', startTurn: 7, endTurn: 8, startSeq: 0, endSeq: 0, loaded: true },
  ]
  assert.equal(reconcilePhasesLoadedWithMinSeq(raw, Infinity), raw, 'Infinity minSeq leaves array untouched')

  const afterLoadEarlier = reconcilePhasesLoadedWithMinSeq(raw, 10)
  assert.equal(afterLoadEarlier[0].loaded, true, 'p-early flips to loaded:true once liveMinSeq <= endSeq')
  assert.equal(afterLoadEarlier[1].loaded, true, 'p-mid flips to loaded:true once liveMinSeq <= endSeq')
  assert.equal(afterLoadEarlier[2].loaded, true)

  const partialWindow = reconcilePhasesLoadedWithMinSeq(afterLoadEarlier, 170)
  assert.equal(partialWindow[0].loaded, false, 'downgrades stale loaded:true when endSeq < liveMinSeq')
  assert.equal(partialWindow[1].loaded, false)
  assert.equal(partialWindow[2].loaded, true)
  assert.equal(partialWindow[3].loaded, true, 'seq-less fallback phase is preserved')
  assert.equal(reconcilePhasesLoadedWithMinSeq(partialWindow, 170), partialWindow, 'no-op returns same reference')
})

await run(
  'jumpChapter pages unloaded & partial chapters with preserveScroll:false, uses fresh scrollToRowKey ref & awaitRow',
  async () => {
    const loadCalls = []
    const staleScrollCalls = []
    const freshScrollCalls = []
    const rowHandlers = {}
    const minRef1 = { current: 300 }
    const earliestRef1 = { current: 300 }
    const collapsedIdsRef = { current: new Set(['p-unloaded']) }
    const decoratedRowsRef = { current: [] }
    const scrollToRowKeyRef = {
      current: (...args) => staleScrollCalls.push(args),
    }

    const ctrl = bindPhaseUnitHandlers(rowHandlers, {
      win: { id: 'w-spine' },
      sessionId: 's-spine',
      phaseClient: {
        async ensureChapterLoaded({ targetStartSeq, loadEarlier, getLoadedMinSeq }) {
          let guard = 0
          while (getLoadedMinSeq() > targetStartSeq && guard < 10) {
            guard += 1
            await loadEarlier()
          }
          return getLoadedMinSeq() <= targetStartSeq
        },
      },
      setTip: () => {},
      flowNodes: new Map(),
      isFlowPinned: () => false,
      enabled: true,
      collapsedIds: new Set(),
      allCollapsed: false,
      closedPhases: [],
      phases: [],
      turns: [],
      minTurn: 1,
      maxTurn: 10,
      hasEarlier: true,
      preserveBeforeSeq: 0,
      inlineConfirm: null,
      organizeModal: null,
      timelineMode: false,
      keepTimelineOnJump: true,
      refs: [
        { current: { phaseId: null } },
        decoratedRowsRef,
        { current: { map: new Map() } },
        { current: null },
        { current: 's-spine' },
        minRef1,
        earliestRef1,
        { current: [] },
        collapsedIdsRef,
      ],
      actions: [
        () => {},
        () => {},
        (...args) => scrollToRowKeyRef.current(...args),
        (n) => n,
        () => [],
        async (winId, opts) => {
          loadCalls.push({ winId, opts })
          minRef1.current = 50
          earliestRef1.current = 50
          // Simulate React updating scrollToRowKey & decoratedRowsRef after loadEarlier
          scrollToRowKeyRef.current = (rowKey, callOpts) => freshScrollCalls.push({ rowKey, callOpts })
          decoratedRowsRef.current = [{ kind: 'phase-header', key: 'phase-header:p-unloaded' }]
          return { ok: true, hasMore: false, oldestSeq: 50, added: 4 }
        },
        null,
      ],
      setters: [() => {}, () => {}, () => {}, () => {}, () => {}, () => {}, () => {}],
    })

    // Replace ref-reading closure via refs above? Note getLoadedMinSeq inside jumpChapter reads minSeqRef/earliestSeqRef:
    // keep them synced via loadEarlier side-effect so ensureChapterLoaded terminates cleanly.
    const origLoadCall = ctrl.jumpChapter({
      phaseId: 'p-unloaded',
      startTurn: 1,
      endTurn: 3,
      startSeq: 50,
      endSeq: 120,
      loaded: false,
    })
    assert.equal(loadCalls.length, 1, 'loadEarlier invoked immediately before await')
    assert.deepEqual(loadCalls[0], { winId: 'w-spine', opts: { background: true, preserveScroll: false } })
    await origLoadCall
    assert.equal(staleScrollCalls.length, 0, 'never invokes stale Render-0 scrollToRowKey closure')
    assert.equal(freshScrollCalls.length, 1, 'invokes updated scrollToRowKeyRef after paging')
    assert.equal(freshScrollCalls[0].rowKey, 'phase-header:p-unloaded')
    assert.equal(freshScrollCalls[0].callOpts.awaitRow, true)
    assert.equal(freshScrollCalls[0].callOpts.keepTimelineOpen, true)
    assert.equal(freshScrollCalls[0].callOpts.nextCollapsedIds.has('p-unloaded'), false)

    // Partial chapter (`loaded: true`, `startSeq: 100 < curMinSeq: 300`) still pages down to `startSeq: 100`
    const partialLoadCalls = []
    const partialScrolls = []
    const minRef = { current: 300 }
    const earliestRef = { current: 300 }
    const partialCtrl = bindPhaseUnitHandlers(
      {},
      {
        win: { id: 'w-partial' },
        sessionId: 's-partial',
        phaseClient: {
          async ensureChapterLoaded({ targetStartSeq, loadEarlier, getLoadedMinSeq }) {
            while (getLoadedMinSeq() > targetStartSeq) await loadEarlier()
            return true
          },
        },
        setTip: () => {},
        flowNodes: new Map(),
        isFlowPinned: () => false,
        enabled: true,
        collapsedIds: new Set(),
        allCollapsed: false,
        closedPhases: [],
        phases: [],
        turns: [],
        minTurn: 5,
        maxTurn: 10,
        hasEarlier: true,
        preserveBeforeSeq: 0,
        inlineConfirm: null,
        organizeModal: null,
        timelineMode: false,
        keepTimelineOnJump: true,
        refs: [
          { current: { phaseId: null } },
          { current: [{ kind: 'phase-header', key: 'phase-header:p-partial' }] },
          { current: { map: new Map() } },
          { current: null },
          { current: 's-partial' },
          minRef,
          earliestRef,
          { current: [] },
          { current: new Set() },
        ],
        actions: [
          () => {},
          () => {},
          (rowKey, callOpts) => partialScrolls.push({ rowKey, callOpts }),
          (n) => n,
          () => [],
          async (winId, opts) => {
            partialLoadCalls.push({ winId, opts })
            minRef.current = 80
            earliestRef.current = 80
            return { ok: true, hasMore: false, oldestSeq: 80, added: 2 }
          },
          null,
        ],
        setters: [() => {}, () => {}, () => {}, () => {}, () => {}, () => {}, () => {}],
      },
    )
    await partialCtrl.jumpChapter(
      { phaseId: 'p-partial', startTurn: 2, endTurn: 6, startSeq: 100, endSeq: 350, loaded: true },
      { keepTimelineOpen: true },
    )
    assert.equal(
      partialLoadCalls.length,
      1,
      'partial loaded chapter with startSeq < minSeq triggers ensureChapterLoaded',
    )
    assert.equal(partialScrolls[0].callOpts.awaitRow, true)

    // Verify unit-view.js & app.js wiring guards
    const unitViewSrc = fs.readFileSync(fileURLToPath(new URL('../src/ai/unit-view.js', import.meta.url)), 'utf8')
    const appSrc = fs.readFileSync(fileURLToPath(new URL('../src/app.js', import.meta.url)), 'utf8')
    assert.ok(appSrc.includes('setPagingAnchorKey: viewState.setPagingAnchorKey'), 'app.js passes setPagingAnchorKey')
    assert.ok(
      unitViewSrc.includes('reconcilePhasesLoadedWithMinSeq(rawSessionPhases, liveDerivedMinSeq)'),
      'unit-view reconciles loaded state with live derived min seq',
    )
    assert.ok(
      unitViewSrc.includes("stage: 'await-row'") && unitViewSrc.includes('decoratedFlowRows,\n        phaseTick,'),
      'unit-view keeps pendingJump in await-row until decoratedFlowRows & phaseTick commit',
    )
    assert.ok(
      unitViewSrc.includes("if (setPagingAnchorKey) setPagingAnchorKey(win.id, '')"),
      'scrollToRowKey clears stale pagingAnchorKey',
    )
    assert.ok(
      unitViewSrc.includes('if (setFlowPinned) setFlowPinned(win.id, false, { holdMs: 1200 })'),
      'jump holds flow unpinned across layout passes',
    )
  },
)

await run(
  'Spine callout isolation: dedicated store dedupes updates, skips pointer focus churn & avoids global Desktop store.patch',
  () => {
    // 1. Dedicated store dedupes structurally identical callouts and repeated clears
    const calloutStore = createSpineCalloutStore()
    let notifications = 0
    const unsub = calloutStore.subscribe(() => {
      notifications += 1
    })
    const makeSample = (overrides = {}) =>
      Object.assign(
        {
          winId: 'w-iso',
          left: 36,
          top: 120,
          tick: {
            id: 'ph-1',
            ordinal: 1,
            title18: '调研阶段',
            oneLine36: '梳理现有协议',
            phaseType: 'research',
            typeLabel: '调研',
            turnCount: 3,
            loaded: true,
            isOngoing: false,
          },
        },
        overrides,
      )

    calloutStore.set(makeSample())
    assert.equal(notifications, 1, 'initial set notifies once')
    assert.equal(sameSpineCallout(calloutStore.get(), makeSample()), true)

    calloutStore.set(makeSample())
    assert.equal(notifications, 1, 'identical callout with new object ref must not notify')

    calloutStore.set(makeSample({ top: 148 }))
    assert.equal(notifications, 2, 'changed position notifies subscribers')

    calloutStore.set(null)
    assert.equal(notifications, 3, 'clearing active callout notifies once')
    calloutStore.clear()
    assert.equal(notifications, 3, 'redundant clear must not notify')
    unsub()

    // 2. Isolated BookmarkSpineCalloutHost subscribes via useSyncExternalStore & respects hidden flag
    let subscribedStoreFn = null
    const hostReact = {
      useSyncExternalStore(sub, get) {
        subscribedStoreFn = sub
        return get()
      },
    }
    const { BookmarkSpineCalloutHost } = createBookmarkSpineCalloutHost({
      h,
      React: hostReact,
      store: calloutStore,
    })
    assert.equal(BookmarkSpineCalloutHost({ hidden: false }), null, 'empty store renders null')
    assert.equal(typeof subscribedStoreFn, 'function', 'host subscribes to isolated callout store')
    calloutStore.set(makeSample())
    const rendered = BookmarkSpineCalloutHost({ hidden: false })
    assert.ok(rendered && rendered.props['data-bm-callout'] === 'ph-1', 'host renders active callout')
    assert.equal(BookmarkSpineCalloutHost({ hidden: true }), null, 'host hides callout when managerOpen is true')
    calloutStore.dispose()

    // 3. BookmarkSpine suppresses redundant openCallout on pointerdown->focus, keeps keyboard :focus-visible
    const react = makeReactStub()
    const { BookmarkSpine } = createBookmarkSpine({ h, React: react.api })
    const hoverEvents = []
    const jumps = []
    const ph1 = {
      phaseId: 'ph-1',
      ordinal: 1,
      title18: '调研',
      phaseType: 'research',
      startTurn: 1,
      endTurn: 2,
      loaded: true,
    }
    const turns = [
      { turn: 1, seq: 10 },
      { turn: 2, seq: 20 },
    ]
    react.reset()
    const tree = BookmarkSpine({
      phases: [ph1],
      turns,
      activePhaseId: '',
      phaseChaptersEnabled: true,
      calloutHoisted: true,
      onHoverChange: (v) => hoverEvents.push(v),
      onJumpChapter: (ph) => jumps.push(ph.phaseId),
    })
    const tickBtn = findAll(tree, (n) => n.props && n.props['data-bm-tick'] === 'ph-1')[0]
    assert.ok(tickBtn)
    let rectReads = 0
    const fakeTarget = {
      getBoundingClientRect() {
        rectReads += 1
        return { left: 4, right: 20, top: 100, height: 18 }
      },
      closest() {
        return {
          getBoundingClientRect() {
            return { left: 0, right: 24, top: 80, height: 120 }
          },
        }
      },
      matches(sel) {
        return sel === ':focus-visible'
      },
    }

    // Hover -> opens callout once
    tickBtn.props.onPointerEnter({ currentTarget: fakeTarget })
    assert.equal(hoverEvents.length, 1)
    assert.equal(rectReads, 1)

    // Pointer press -> focus must NOT re-trigger openCallout or extra layout reads
    tickBtn.props.onPointerDown()
    tickBtn.props.onFocus({ currentTarget: fakeTarget })
    assert.equal(hoverEvents.length, 1, 'mousedown->focus must not re-fire openCallout')
    assert.equal(rectReads, 1, 'mousedown->focus must not force getBoundingClientRect layout read')

    // Click closes callout & jumps
    tickBtn.props.onClick({ stopPropagation() {} })
    assert.equal(hoverEvents.length, 2)
    assert.equal(hoverEvents[1], null, 'click closes callout')
    assert.deepEqual(jumps, ['ph-1'])

    // Keyboard focus (without pointerdown, :focus-visible=true) still opens callout
    tickBtn.props.onFocus({ currentTarget: fakeTarget })
    assert.equal(hoverEvents.length, 3, 'keyboard focus-visible still opens callout')
    assert.equal(hoverEvents[2].tick.id, 'ph-1')

    // 4. Wiring guard: app.js never patches global store with spineCallout, desktop.js mounts isolated host
    const appSrc = fs.readFileSync(fileURLToPath(new URL('../src/app.js', import.meta.url)), 'utf8')
    const desktopSrc = fs.readFileSync(fileURLToPath(new URL('../src/desktop/desktop.js', import.meta.url)), 'utf8')
    assert.ok(appSrc.includes('createSpineCalloutStore()'), 'app.js creates isolated spineCalloutStore')
    assert.ok(
      appSrc.includes('setSpineCallout: spineCalloutStore.set'),
      'app.js routes setSpineCallout to isolated store',
    )
    assert.equal(
      /patch\(\s*\{[^}]*spineCallout/.test(appSrc),
      false,
      'app.js must not patch global Desktop store for spineCallout',
    )
    assert.ok(
      desktopSrc.includes('createBookmarkSpineCalloutHost'),
      'desktop.js mounts isolated BookmarkSpineCalloutHost',
    )
  },
)

await run(
  'TurnUsagePill & PresentedFileCard portal to .fm-root with viewport clamping, flip-below, and scroll/resize auto-close',
  () => {
    // 1. Pure placement math: above-left default, viewport right-edge clamp, right-align, and flip-below
    const narrowUnitRight = computeFloatingAnchorPlacement({
      anchorRect: { left: 210, right: 320, top: 420, bottom: 446 },
      width: 300,
      height: 196,
      viewportWidth: 1280,
      viewportHeight: 720,
      align: 'left',
      prefer: 'above',
    })
    assert.equal(narrowUnitRight.placement, 'above')
    assert.equal(narrowUnitRight.left, 210, 'in wide viewport allows floating past narrow unit border unclipped')
    assert.equal(narrowUnitRight.top, 420 - 6 - 196)

    const rightEdgeClamped = computeFloatingAnchorPlacement({
      anchorRect: { left: 1080, right: 1180, top: 420, bottom: 446 },
      width: 300,
      height: 196,
      viewportWidth: 1280,
      viewportHeight: 720,
      align: 'left',
      prefer: 'above',
    })
    assert.equal(rightEdgeClamped.left, 1280 - 10 - 300, 'clamps strictly inside viewport right margin')

    const topTightFlip = computeFloatingAnchorPlacement({
      anchorRect: { left: 120, right: 220, top: 64, bottom: 90 },
      width: 280,
      height: 196,
      viewportWidth: 1280,
      viewportHeight: 720,
      align: 'left',
      prefer: 'above',
    })
    assert.equal(topTightFlip.placement, 'below', 'flips below trigger when top space is insufficient')
    assert.equal(topTightFlip.top, 96)

    const rightAlignedMenu = computeFloatingAnchorPlacement({
      anchorRect: { left: 60, right: 110, top: 380, bottom: 408 },
      width: 164,
      height: 176,
      viewportWidth: 1280,
      viewportHeight: 720,
      align: 'right',
      prefer: 'above',
    })
    assert.equal(rightAlignedMenu.left, 10, 'right-aligned menu clamps at viewport left margin when near left edge')

    // 2. Live portal wiring + scroll/resize/outside-pointerdown dismissal for TurnUsagePill & PresentedFileCard
    const prevDoc = globalThis.document
    const prevWin = globalThis.window
    const docListeners = new Map()
    const winListeners = new Map()
    const flowListeners = new Map()
    const addMap = (m, type, fn) => {
      if (!m.has(type)) m.set(type, new Set())
      m.get(type).add(fn)
    }
    const delMap = (m, type, fn) => {
      if (m.has(type)) m.get(type).delete(fn)
    }
    const fakeFlowEl = {
      addEventListener: (type, fn) => addMap(flowListeners, type, fn),
      removeEventListener: (type, fn) => delMap(flowListeners, type, fn),
    }
    const fakeRootEl = { className: 'fm-root' }
    globalThis.document = {
      querySelector: (sel) => (sel === '.fm-root' ? fakeRootEl : null),
      addEventListener: (type, fn) => addMap(docListeners, type, fn),
      removeEventListener: (type, fn) => delMap(docListeners, type, fn),
    }
    globalThis.window = {
      innerWidth: 1280,
      innerHeight: 720,
      addEventListener: (type, fn) => addMap(winListeners, type, fn),
      removeEventListener: (type, fn) => delMap(winListeners, type, fn),
    }

    try {
      const portals = []
      const fakeCreatePortal = (node, container) => {
        const entry = { __portal: true, node, container }
        portals.push(entry)
        return entry
      }

      function makeMiniReact() {
        const states = []
        const refs = []
        const effects = []
        let s = 0
        let r = 0
        let e = 0
        return {
          reset() {
            s = 0
            r = 0
            e = 0
          },
          flush() {
            for (const slot of effects) {
              if (slot && slot.dirty) {
                slot.dirty = false
                if (typeof slot.cleanup === 'function') slot.cleanup()
                slot.cleanup = slot.fn()
              }
            }
          },
          cleanupAll() {
            for (const slot of effects) {
              if (slot && typeof slot.cleanup === 'function') {
                slot.cleanup()
                slot.cleanup = null
              }
            }
            effects.length = 0
          },
          api: {
            createElement: h,
            Fragment: Symbol.for('react.fragment'),
            useState(init) {
              const i = s++
              if (!(i in states)) states[i] = typeof init === 'function' ? init() : init
              return [
                states[i],
                (next) => {
                  states[i] = typeof next === 'function' ? next(states[i]) : next
                },
              ]
            },
            useRef(init) {
              const i = r++
              if (!(i in refs)) refs[i] = { current: init }
              return refs[i]
            },
            useEffect(fn) {
              const i = e++
              if (!effects[i]) effects[i] = { fn, dirty: true, cleanup: null }
            },
            useLayoutEffect() {},
            useMemo(fn) {
              return fn()
            },
          },
        }
      }

      const mountDeep = (node) => {
        if (!node || typeof node !== 'object') return node
        if (node.__portal) return Object.assign({}, node, { node: mountDeep(node.node) })
        if (Array.isArray(node)) return node.map(mountDeep)
        if (typeof node.type === 'function') {
          return mountDeep(node.type(node.props || {}))
        }
        const props = node.props ? Object.assign({}, node.props) : {}
        if (props.children !== undefined) props.children = mountDeep(props.children)
        return Object.assign({}, node, { props })
      }

      const rt = makeMiniReact()
      const rowsView = createRowsView({ h, React: rt.api, createPortal: fakeCreatePortal })
      const sampleUsage = {
        totalTokens: 18597,
        uncachedInputTokens: 27,
        cacheReadTokens: 18570,
        cacheWriteTokens: 0,
        outputTokens: 150,
        routes: [{ provider: 'deepseek-official', model: 'deepseek-reasoner' }],
      }

      // 2a. TurnUsagePill portals into .fm-root and dismisses on scroll / outside pointerdown
      rt.reset()
      let tree = mountDeep(h(rowsView.TurnUsagePill, { usage: sampleUsage }))
      const usageTrigger = findAll(tree, (n) => hasClass(n, 'fm-ai-usage-trigger'))[0]
      assert.ok(usageTrigger, 'TurnUsagePill trigger renders')

      usageTrigger.props.onClick()
      portals.length = 0
      rt.reset()
      tree = mountDeep(h(rowsView.TurnUsagePill, { usage: sampleUsage }))
      const usageWrap = findAll(tree, (n) => hasClass(n, 'fm-ai-usage-wrap'))[0]
      const insidePopTarget = { kind: 'inside-pop' }
      const outsideTarget = { kind: 'outside' }
      usageWrap.props.ref.current = {
        getBoundingClientRect: () => ({ left: 260, right: 340, top: 400, bottom: 426 }),
        closest: (sel) => (sel === '.fm-ai-flow' ? fakeFlowEl : null),
        contains: () => false,
      }
      assert.equal(portals.length, 1, 'usage popover renders through createPortal')
      assert.equal(portals[0].container, fakeRootEl, 'usage popover portals into .fm-root')
      assert.ok(hasClass(portals[0].node, 'fm-ai-usage-popover') && hasClass(portals[0].node, 'is-portaled'))
      assert.ok(portals[0].node.props.style && portals[0].node.props.style.left && portals[0].node.props.style.top)
      portals[0].node.props.ref.current = {
        contains: (t) => t === insidePopTarget,
      }
      rt.flush()

      // Clicking inside portaled popover must NOT close it
      for (const fn of docListeners.get('pointerdown') || []) fn({ target: insidePopTarget })
      portals.length = 0
      rt.reset()
      mountDeep(h(rowsView.TurnUsagePill, { usage: sampleUsage }))
      assert.equal(portals.length, 1, 'pointerdown inside portaled popover keeps it open')

      // Scrolling .fm-ai-flow auto-closes the portaled popover
      assert.ok(
        flowListeners.get('scroll') && flowListeners.get('scroll').size > 0,
        'binds scroll listener on .fm-ai-flow',
      )
      for (const fn of flowListeners.get('scroll') || []) fn()
      portals.length = 0
      rt.reset()
      mountDeep(h(rowsView.TurnUsagePill, { usage: sampleUsage }))
      assert.equal(portals.length, 0, 'scrolling .fm-ai-flow closes usage popover')
      rt.cleanupAll()

      // 2b. PresentedFileCard menu portals into .fm-root and closes on outside pointerdown
      const rtCard = makeMiniReact()
      const cardRowsView = createRowsView({ h, React: rtCard.api, createPortal: fakeCreatePortal })
      const sampleFile = { path: 'docs/report.md', description: '说明' }
      rtCard.reset()
      let cardTree = mountDeep(h(cardRowsView.PresentedFileCard, { file: sampleFile, cwd: 'D:\\repo' }))
      const caretBtn = findAll(cardTree, (n) => hasClass(n, 'fm-delivered-split-caret'))[0]
      assert.ok(caretBtn, 'PresentedFileCard caret button renders')
      caretBtn.props.onClick({ stopPropagation() {} })
      portals.length = 0
      rtCard.reset()
      cardTree = mountDeep(h(cardRowsView.PresentedFileCard, { file: sampleFile, cwd: 'D:\\repo' }))
      assert.equal(portals.length, 1, 'delivered file menu renders through createPortal')
      assert.equal(portals[0].container, fakeRootEl, 'delivered file menu portals into .fm-root')
      assert.ok(hasClass(portals[0].node, 'fm-delivered-menu') && hasClass(portals[0].node, 'is-portaled'))
      rtCard.flush()
      for (const fn of docListeners.get('pointerdown') || []) fn({ target: outsideTarget })
      portals.length = 0
      rtCard.reset()
      mountDeep(h(cardRowsView.PresentedFileCard, { file: sampleFile, cwd: 'D:\\repo' }))
      assert.equal(portals.length, 0, 'outside pointerdown closes portaled delivered menu')
      rtCard.cleanupAll()

      // 2c. Without createPortal, TurnUsagePill falls back cleanly to inline rendering
      const rtInline = makeMiniReact()
      const inlineRowsView = createRowsView({ h, React: rtInline.api })
      rtInline.reset()
      const inlineClosed = mountDeep(h(inlineRowsView.TurnUsagePill, { usage: sampleUsage }))
      findAll(inlineClosed, (n) => hasClass(n, 'fm-ai-usage-trigger'))[0].props.onClick()
      rtInline.reset()
      const inlineOpen = mountDeep(h(inlineRowsView.TurnUsagePill, { usage: sampleUsage }))
      const inlinePop = findAll(inlineOpen, (n) => hasClass(n, 'fm-ai-usage-popover'))[0]
      assert.ok(inlinePop && !hasClass(inlinePop, 'is-portaled'), 'inline fallback renders without is-portaled')
    } finally {
      if (prevDoc === undefined) delete globalThis.document
      else globalThis.document = prevDoc
      if (prevWin === undefined) delete globalThis.window
      else globalThis.window = prevWin
    }

    // 3. CSS & wiring guards
    assert.ok(
      AI_CSS.includes('.fm-ai-usage-popover.is-portaled{position:fixed;') &&
        AI_CSS.includes('.fm-delivered-menu.is-portaled{position:fixed;'),
      'AI_CSS defines fixed portaled rules for usage popover and delivered menu',
    )
    const appSrc = fs.readFileSync(fileURLToPath(new URL('../src/app.js', import.meta.url)), 'utf8')
    const desktopSrc = fs.readFileSync(fileURLToPath(new URL('../src/desktop/desktop.js', import.meta.url)), 'utf8')
    assert.ok(/createRowsView\(\{[\s\S]*?createPortal/.test(appSrc), 'app.js injects createPortal into createRowsView')
    assert.ok(
      desktopSrc.includes('.fm-ai-usage-popover, .fm-delivered-menu'),
      'desktop.js ignores portaled usage popover & delivered menu in desktop context menu handler',
    )
  },
)

console.log(`ai-timeline-bookmark-drawer.unit.mjs PASS (${passed} cases)`)

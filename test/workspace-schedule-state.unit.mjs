// Unit tests for src/supervisor/workspace-schedule-state.js and src/supervisor/workspace-schedule-model.js.
import assert from 'node:assert/strict'
import {
  DEFAULT_WORKSPACE_SCHEDULE_UI,
  WORKSPACE_SCHEDULE_UI_KEY,
  loadWorkspaceScheduleUi,
  sanitizeWorkspaceScheduleUi,
  saveWorkspaceScheduleUi,
} from '../src/supervisor/workspace-schedule-state.js'
import {
  SCHEDULE_MIN_BLOCK_PX,
  SCHEDULE_MIN_VISUAL_MINUTES,
  SCHEDULE_PHASE_TYPES,
  SCHEDULE_PX_PER_HOUR,
  SCHEDULE_WS_SWATCHES,
  buildCompositeLeftStripBackground,
  buildFilteredMonthPips,
  computeDurationStats,
  computeHoverTooltipPosition,
  computeMergedStretches,
  computePopoverPosition,
  computeRequestWindowMs,
  computeVisibleStretchLabels,
  defaultWsSwatchKey,
  diffDaysIso,
  filterScheduleBlocks,
  findNearestVisibleDate,
  get3DayBucketEnd,
  getActiveWorkspaceIdsInWindow,
  getAgendaDates,
  getMonthGridDates,
  getVisibleDates,
  groupDayBlocksForGrid,
  normalizeCustomHexColor,
  packDayBlocks,
  resolveActiveMessagesAt,
  resolveBlockLabelPair,
  resolveBlockSessionLabel,
  resolveNextTempRevealedDates,
  resolveWsColorCss,
  scrubHighlightKey,
  shiftIsoDate,
  sortScheduleWorkspaces,
} from '../src/supervisor/workspace-schedule-model.js'

let passed = 0
const failures = []

async function run(name, fn) {
  try {
    await fn()
    passed += 1
  } catch (err) {
    failures.push(`${name}: ${err && err.stack ? err.stack : String(err)}`)
  }
}

function makeMemoryStorage() {
  const data = {}
  return {
    getItem(k) {
      return Object.hasOwn(data, k) ? data[k] : null
    },
    setItem(k, v) {
      data[k] = String(v)
    },
  }
}

await run('DEFAULT_WORKSPACE_SCHEDULE_UI matches v0.2.1 contract and round-trips safely', async () => {
  assert.equal(WORKSPACE_SCHEDULE_UI_KEY, 'fm.workspace-manager.schedule-ui.v1')
  assert.equal(DEFAULT_WORKSPACE_SCHEDULE_UI.surfaceMode, 'workspaces')
  assert.deepEqual(DEFAULT_WORKSPACE_SCHEDULE_UI.leftCollapsedByMode, { workspaces: false, schedule: false })
  assert.equal(DEFAULT_WORKSPACE_SCHEDULE_UI.span, '3day')
  assert.equal(DEFAULT_WORKSPACE_SCHEDULE_UI.layoutMode, 'vertical')
  assert.equal(DEFAULT_WORKSPACE_SCHEDULE_UI.transposedTableWidth, 400)
  assert.deepEqual(DEFAULT_WORKSPACE_SCHEDULE_UI.hiddenWeekdays, [])
  assert.equal(DEFAULT_WORKSPACE_SCHEDULE_UI.colorMode, 'workspace')
  assert.equal(DEFAULT_WORKSPACE_SCHEDULE_UI.gapMinutes, 30)
  assert.equal(DEFAULT_WORKSPACE_SCHEDULE_UI.showNight, false)
  assert.equal(DEFAULT_WORKSPACE_SCHEDULE_UI.includeArchived, true)
  assert.equal(DEFAULT_WORKSPACE_SCHEDULE_UI.hideShortBlocks, false)
  assert.equal(DEFAULT_WORKSPACE_SCHEDULE_UI.showMessageBadge, true)
  assert.equal(DEFAULT_WORKSPACE_SCHEDULE_UI.hideWeekMsgTime, true)
  assert.equal(DEFAULT_WORKSPACE_SCHEDULE_UI.blockLabelMode, 'session')
  assert.equal(DEFAULT_WORKSPACE_SCHEDULE_UI.agendaGranularity, 'block')
  assert.equal(DEFAULT_WORKSPACE_SCHEDULE_UI.includeSidechat, false)
  assert.equal(DEFAULT_WORKSPACE_SCHEDULE_UI.includeSubagent, false)
  assert.equal(DEFAULT_WORKSPACE_SCHEDULE_UI.includeInternal, null)
  assert.equal(DEFAULT_WORKSPACE_SCHEDULE_UI.sideCollapsed, null)
  assert.equal(DEFAULT_WORKSPACE_SCHEDULE_UI.sideTab, 'agenda')
  assert.equal(DEFAULT_WORKSPACE_SCHEDULE_UI.wsShowAll, false)
  assert.equal(DEFAULT_WORKSPACE_SCHEDULE_UI.wsSortKey, 'updatedAt')
  assert.equal(DEFAULT_WORKSPACE_SCHEDULE_UI.wsSortDir, 'desc')
  assert.deepEqual(DEFAULT_WORKSPACE_SCHEDULE_UI.hiddenWorkspaceIds, [])

  // Rejects bogus values and enforces 200-entry cap & valid swatch/hex whitelist on wsColorMap
  const hugeMap = {}
  for (let i = 0; i < 240; i += 1) {
    hugeMap[`ws-${i}`] = i % 3 === 0 ? 'teal' : i % 3 === 1 ? '#22AA88' : 'invalid-neon'
  }
  const clean = sanitizeWorkspaceScheduleUi({
    surfaceMode: 'bogus',
    leftCollapsedByMode: { workspaces: true, schedule: 'yes' },
    span: 'month',
    layoutMode: 'transposed',
    transposedTableWidth: 999,
    hiddenWeekdays: [0, 6, 9, -1, 6],
    colorMode: 'rainbow',
    gapMinutes: 45,
    hideShortBlocks: true,
    showMessageBadge: false,
    hideWeekMsgTime: false,
    blockLabelMode: 'workspace',
    agendaGranularity: 'message',
    includeInternal: true,
    sideTab: 'invalid',
    wsSortKey: 'random',
    wsSortDir: 'sideways',
    wsShowAll: true,
    wsColorMap: hugeMap,
    hiddenWorkspaceIds: [' ws-a ', '', 'ws-b', 'ws-a', null],
  })
  assert.equal(clean.surfaceMode, 'workspaces')
  assert.deepEqual(clean.leftCollapsedByMode, { workspaces: true, schedule: false })
  assert.equal(clean.span, '3day')
  assert.equal(clean.layoutMode, 'transposed')
  assert.equal(clean.transposedTableWidth, 560)
  assert.deepEqual(clean.hiddenWeekdays, [0, 6])
  assert.equal(clean.colorMode, 'workspace')
  assert.equal(clean.gapMinutes, 30)
  assert.equal(clean.hideShortBlocks, true)
  assert.equal(clean.showMessageBadge, false)
  assert.equal(clean.hideWeekMsgTime, false)
  assert.equal(clean.blockLabelMode, 'workspace')
  assert.equal(clean.agendaGranularity, 'message')
  assert.equal(clean.includeInternal, true)
  assert.equal(clean.sideTab, 'agenda')
  assert.equal(clean.wsSortKey, 'updatedAt')
  assert.equal(clean.wsSortDir, 'desc')
  assert.equal(clean.wsShowAll, true)
  assert.equal(Object.keys(clean.wsColorMap).length, 160)
  assert.ok(Object.values(clean.wsColorMap).every((v) => v === 'teal' || v === '#22aa88'))
  assert.deepEqual(clean.hiddenWorkspaceIds, ['ws-a', 'ws-b'])
  assert.deepEqual(sanitizeWorkspaceScheduleUi({ hiddenWorkspaceIds: 'not-an-array' }).hiddenWorkspaceIds, [])

  // Never allows hiding all 7 weekdays (caps at 6, keeping at least 1 day visible)
  assert.equal(sanitizeWorkspaceScheduleUi({ hiddenWeekdays: [0, 1, 2, 3, 4, 5, 6] }).hiddenWeekdays.length, 6)

  // Cap at 200 when >200 valid entries exist
  const valid250 = {}
  const hidden250 = []
  for (let i = 0; i < 250; i += 1) {
    valid250[`w-${i}`] = 'coral'
    hidden250.push(`w-${i}`)
  }
  assert.equal(Object.keys(sanitizeWorkspaceScheduleUi({ wsColorMap: valid250 }).wsColorMap).length, 200)
  assert.equal(sanitizeWorkspaceScheduleUi({ hiddenWorkspaceIds: hidden250 }).hiddenWorkspaceIds.length, 200)

  const storage = makeMemoryStorage()
  saveWorkspaceScheduleUi(storage, {
    ...clean,
    surfaceMode: 'schedule',
    span: 'week',
    colorMode: 'phase',
    hiddenWorkspaceIds: ['w2', 'w3'],
  })
  const loaded = loadWorkspaceScheduleUi(storage)
  assert.equal(loaded.surfaceMode, 'schedule')
  assert.equal(loaded.span, 'week')
  assert.equal(loaded.colorMode, 'phase')
  assert.deepEqual(loaded.hiddenWorkspaceIds, ['w2', 'w3'])
})

await run('Review Focus #4: fixed 3-day buckets anchored to todayIso across scrolling & navigation', async () => {
  const today = '2026-12-13'
  assert.equal(diffDaysIso('2026-12-10', today), -3)
  assert.equal(shiftIsoDate(today, -3), '2026-12-10')

  assert.equal(get3DayBucketEnd('2026-12-13', today), '2026-12-13')
  assert.equal(get3DayBucketEnd('2026-12-11', today), '2026-12-13')
  assert.equal(get3DayBucketEnd('2026-12-10', today), '2026-12-10')
  assert.equal(get3DayBucketEnd('2026-12-08', today), '2026-12-10')
  assert.equal(get3DayBucketEnd('2026-12-14', today), '2026-12-16')

  assert.deepEqual(getVisibleDates('2026-12-10', '3day', today), ['2026-12-08', '2026-12-09', '2026-12-10'])
  assert.deepEqual(getVisibleDates('2026-12-11', '3day', today), ['2026-12-11', '2026-12-12', '2026-12-13'])
  assert.deepEqual(getVisibleDates('2026-12-14', '3day', today), ['2026-12-14', '2026-12-15', '2026-12-16'])
  // Week view snaps to Mon-Sun (2026-12-13 is Sunday -> Mon 12/07 .. Sun 12/13)
  assert.deepEqual(getVisibleDates('2026-12-13', 'week', today), [
    '2026-12-07',
    '2026-12-08',
    '2026-12-09',
    '2026-12-10',
    '2026-12-11',
    '2026-12-12',
    '2026-12-13',
  ])
  assert.deepEqual(getVisibleDates('2026-12-13', 'day', today), ['2026-12-13'])

  const grid = getMonthGridDates(2026, 11) // December 2026 (0-indexed month)
  assert.equal(grid.length, 42)
  assert.equal(grid[0].iso, '2026-11-30') // Monday

  // Agenda date buffer must extend >= 21d before month start and >= 35d after month end so downward scroll never stalls before next month 1st
  const octAgenda = getAgendaDates(2026, 9, ['2026-10-28', '2026-10-29', '2026-10-30'])
  assert.equal(octAgenda[0], '2026-09-10')
  assert.equal(octAgenda[octAgenda.length - 1], '2026-12-05')
  assert.ok(octAgenda.includes('2026-11-01') && octAgenda.includes('2026-11-30'))
  // Year rollover (December 2026 -> January/February 2027)
  const decAgenda = getAgendaDates(2026, 11, ['2026-12-13'])
  assert.equal(decAgenda[0], '2026-11-10')
  assert.equal(decAgenda[decAgenda.length - 1], '2027-02-04')
  const win = computeRequestWindowMs(['2026-12-11', '2026-12-12', '2026-12-13'], 2026, 11)
  assert.ok(win.rangeStartMs < win.rangeEndMs)
  assert.ok(win.monthStartMs <= win.rangeStartMs)
  assert.ok(win.monthEndMs >= win.rangeEndMs)
  // monthStartMs..monthEndMs must span the full buffered getAgendaDates (-21d..+35d), not just 42-day mini-month grid
  const expectedStartMs = new Date(2026, 10, 10, 0, 0, 0, 0).getTime() // 2026-11-10
  const expectedEndMs = new Date(2027, 1, 5, 0, 0, 0, 0).getTime() - 1 // 2027-02-04 23:59:59.999
  assert.equal(win.monthStartMs, expectedStartMs, 'monthStartMs must align to full agenda leading buffer (2026-11-10)')
  assert.equal(win.monthEndMs, expectedEndMs, 'monthEndMs must align to full agenda trailing buffer (2027-02-04)')
})

await run('Review Focus #3: getActiveWorkspaceIdsInWindow ignores workspace checkbox visibility', async () => {
  const blocks = [
    {
      id: 'b1',
      workspaceId: 'w1',
      workspaceName: 'alpha',
      date: '2026-12-13',
      phaseType: 'implement',
      title: '实现 A',
      snippet: '',
      sessionTitle: 'A',
      archived: false,
      isShort: false,
      startMin: 540,
      endMin: 600,
    },
    {
      id: 'b2',
      workspaceId: 'w2',
      workspaceName: 'beta',
      date: '2026-12-13',
      phaseType: 'debug',
      title: '修复 B',
      snippet: '',
      sessionTitle: 'B',
      archived: false,
      isShort: false,
      startMin: 620,
      endMin: 660,
    },
    {
      id: 'b3',
      workspaceId: 'w3',
      workspaceName: 'gamma',
      date: '2026-12-05',
      phaseType: 'design',
      title: '旧日期 C',
      snippet: '',
      sessionTitle: 'C',
      archived: false,
      isShort: false,
      startMin: 600,
      endMin: 640,
    },
  ]

  // Even when w2 is unchecked in visibleWorkspaces, it stays in the active-in-window set!
  const filters = {
    visibleDates: ['2026-12-11', '2026-12-12', '2026-12-13'],
    visibleWorkspaces: { w1: true, w2: false, w3: true },
    visiblePhases: {
      design: true,
      implement: true,
      debug: true,
      polish: true,
      research: true,
      discuss: true,
      none: true,
    },
    includeArchived: true,
    hideShortBlocks: false,
    query: '',
  }
  const activeIds = getActiveWorkspaceIdsInWindow(blocks, filters)
  assert.equal(activeIds.has('w1'), true)
  assert.equal(activeIds.has('w2'), true, 'unchecked w2 must stay visible in active workspace list')
  assert.equal(activeIds.has('w3'), false, 'w3 has no blocks in 12/11-12/13')

  // Actual rendered blocks DO respect visibleWorkspaces checkbox
  const filtered = filterScheduleBlocks(blocks, filters)
  assert.deepEqual(
    filtered.map((b) => b.id),
    ['b1'],
  )
})

await run(
  'sorting, visual-bottom packing, duration union, mineral swatches and directional popover placement',
  async () => {
    assert.equal(SCHEDULE_PX_PER_HOUR, 66)
    assert.equal(SCHEDULE_MIN_BLOCK_PX, 42)
    assert.equal(SCHEDULE_MIN_VISUAL_MINUTES, 40)
    assert.equal(SCHEDULE_WS_SWATCHES.length, 16)
    assert.equal(SCHEDULE_PHASE_TYPES.length, 7)
    assert.ok(SCHEDULE_WS_SWATCHES.some((s) => s.key === defaultWsSwatchKey('d:/demo-repo')))

    // Null-last updatedAt sorting + Chinese-locale name sorting
    const sortedTime = sortScheduleWorkspaces(
      [
        { id: '1', name: '空时间', updatedAt: null, createdAt: null },
        { id: '2', name: '早更新', updatedAt: 100, createdAt: 50 },
        { id: '3', name: '晚更新', updatedAt: 200, createdAt: 40 },
      ],
      'updatedAt',
      'desc',
    )
    assert.deepEqual(
      sortedTime.map((w) => w.id),
      ['3', '2', '1'],
    )

    const sortedName = sortScheduleWorkspaces(
      [
        { id: 'a', name: 'zeta' },
        { id: 'b', name: 'alpha' },
      ],
      'name',
      'asc',
    )
    assert.deepEqual(
      sortedName.map((w) => w.id),
      ['b', 'a'],
    )

    // Pack adjacent 1-2m blocks into 2 columns
    const packed = packDayBlocks([
      { id: 's1', startMin: 1000, endMin: 1001 },
      { id: 's2', startMin: 1012, endMin: 1014 },
    ])
    assert.equal(packed[0].totalCols, 2)
    assert.equal(packed[1].totalCols, 2)
    assert.notEqual(packed[0].col, packed[1].col)

    const stats = computeDurationStats([
      { date: '2026-12-13', startMin: 540, endMin: 600 },
      { date: '2026-12-13', startMin: 580, endMin: 640 },
    ])
    assert.equal(stats.netMinutes, 100)
    assert.equal(stats.overlapMinutes, 20)

    // Directional popover placement: right when room exists, left when near right edge
    const stage = { left: 0, top: 0, width: 1000, height: 700 }
    const posRight = computePopoverPosition({ left: 100, right: 300, top: 120, bottom: 200 }, stage, 200)
    assert.equal(posRight.side, 'right')
    assert.ok(posRight.left >= 300)
    assert.ok(posRight.caretPos >= 20)

    const posLeft = computePopoverPosition({ left: 720, right: 960, top: 120, bottom: 200 }, stage, 840)
    assert.equal(posLeft.side, 'left')
    assert.ok(posLeft.left + 392 <= 720)
  },
)

await run(
  'groupDayBlocksForGrid merges sequential same-session chapters, respects silent gaps, keeps parallel sessions side-by-side, and computes gradient strip & tooltip bounds',
  async () => {
    // 6 sequential 10m chapters of s-main (19:50..20:50) + 1 after 90m silent gap (22:20..22:40) + 1 parallel session s-other (20:00..20:40)
    const dayBlocks = [
      {
        id: 'c1',
        sessionId: 's-main',
        workspaceId: 'w1',
        workspaceName: 'df',
        date: '2026-12-13',
        startMin: 1190,
        endMin: 1200,
        startSeq: 1,
        endSeq: 10,
        phaseType: 'design',
        turnCount: 2,
        title: '章1',
      },
      {
        id: 'c2',
        sessionId: 's-main',
        workspaceId: 'w1',
        workspaceName: 'df',
        date: '2026-12-13',
        startMin: 1200,
        endMin: 1215,
        startSeq: 11,
        endSeq: 20,
        phaseType: 'implement',
        turnCount: 3,
        title: '章2',
      },
      {
        id: 'c3',
        sessionId: 's-main',
        workspaceId: 'w1',
        workspaceName: 'df',
        date: '2026-12-13',
        startMin: 1215,
        endMin: 1230,
        startSeq: 21,
        endSeq: 30,
        phaseType: 'implement',
        turnCount: 3,
        title: '章3',
      },
      {
        id: 'c4',
        sessionId: 's-main',
        workspaceId: 'w1',
        workspaceName: 'df',
        date: '2026-12-13',
        startMin: 1230,
        endMin: 1240,
        startSeq: 31,
        endSeq: 40,
        phaseType: 'debug',
        turnCount: 2,
        title: '章4',
      },
      {
        id: 'c5',
        sessionId: 's-main',
        workspaceId: 'w1',
        workspaceName: 'df',
        date: '2026-12-13',
        startMin: 1340,
        endMin: 1360,
        startSeq: 41,
        endSeq: 50,
        phaseType: 'polish',
        turnCount: 2,
        title: '晚间续篇',
      },
      {
        id: 'o1',
        sessionId: 's-other',
        workspaceId: 'w2',
        workspaceName: 'docs',
        date: '2026-12-13',
        startMin: 1200,
        endMin: 1240,
        startSeq: 1,
        endSeq: 8,
        phaseType: 'research',
        turnCount: 4,
        title: '并行调研',
      },
    ]
    const grouped = groupDayBlocksForGrid(dayBlocks, 30)
    assert.equal(
      grouped.length,
      3,
      '4 sequential chapters -> 1 composite, 1 post-gap solo -> 1 single, 1 parallel -> 1 single',
    )

    const comp = grouped.find((g) => g.isComposite)
    assert.ok(comp)
    assert.equal(comp.blocks.length, 4)
    assert.equal(comp.startMin, 1190)
    assert.equal(comp.endMin, 1240)
    assert.equal(comp.dominantPhaseType, 'implement', 'implement has 30m > design 10m & debug 10m')
    assert.equal(comp.totalTurns, 10)

    const packed = packDayBlocks(grouped)
    const packedComp = packed.find((p) => p.isComposite)
    const packedOther = packed.find((p) => !p.isComposite && p.block.id === 'o1')
    const packedLate = packed.find((p) => !p.isComposite && p.block.id === 'c5')
    assert.equal(packedComp.totalCols, 2, 'only truly parallel sessions split columns (never 4-col staircase)')
    assert.equal(packedOther.totalCols, 2)
    assert.equal(packedLate.totalCols, 1)

    const grad = buildCompositeLeftStripBackground(comp.blocks, 'phase', 'var(--fm-sched-ws-teal)')
    assert.ok(
      grad.startsWith('linear-gradient(to bottom,') &&
        grad.includes('--fm-sched-ph-design') &&
        grad.includes('--fm-sched-ph-debug'),
    )
    assert.equal(
      buildCompositeLeftStripBackground(comp.blocks, 'workspace', 'var(--fm-sched-ws-teal)'),
      'var(--fm-sched-ws-teal)',
    )

    // Hover tooltip flips inside stage near bottom-right corner
    const tipNearEdge = computeHoverTooltipPosition(960, 660, { left: 0, top: 0, width: 1000, height: 700 })
    assert.ok(tipNearEdge.left + 264 <= 1000, 'tooltip must flip left near right edge')
    assert.ok(tipNearEdge.top + 92 <= 700, 'tooltip must flip up near bottom edge')
  },
)

await run(
  'v0.2.1 model helpers: custom hex contrast, weekday filtering, filtered pips, Hover-Swap & transposed stretches',
  async () => {
    // Custom hex + WCAG luminance clamping
    assert.equal(normalizeCustomHexColor('#3a9d8f'), '#3a9d8f')
    assert.equal(normalizeCustomHexColor('#3a9'), '#33aa99')
    assert.equal(normalizeCustomHexColor('not-a-color'), null)
    const presetCss = resolveWsColorCss({ id: 'w1', defaultSwatch: 'coral' }, {}, 'dark')
    assert.equal(presetCss.barCss, 'var(--fm-sched-ws-coral)')
    assert.equal(presetCss.isCustom, false)
    const clampedDark = resolveWsColorCss({ id: 'w1', defaultSwatch: 'coral' }, { w1: '#000000' }, 'dark')
    assert.equal(clampedDark.isCustom, true)
    assert.equal(clampedDark.barCss, '#000000')
    assert.ok(
      Boolean(normalizeCustomHexColor(clampedDark.textCss)) && clampedDark.textCss !== '#000000',
      'pure black text must be lifted on dark theme',
    )
    const clampedLight = resolveWsColorCss({ id: 'w1', defaultSwatch: 'coral' }, { w1: '#ffffff' }, 'light')
    assert.equal(clampedLight.isCustom, true)
    assert.equal(clampedLight.barCss, '#ffffff')
    assert.ok(
      Boolean(normalizeCustomHexColor(clampedLight.textCss)) && clampedLight.textCss !== '#ffffff',
      'pure white text must be darkened on light theme',
    )

    // Week-view weekday hiding & temporary reveal
    const week5 = getVisibleDates('2026-12-13', 'week', '2026-12-13', { hiddenWeekdays: [0, 6] })
    assert.deepEqual(week5, ['2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10', '2026-12-11'])
    const weekWithTemp = getVisibleDates('2026-12-13', 'week', '2026-12-13', {
      hiddenWeekdays: [0, 6],
      tempRevealedDates: ['2026-12-13'],
    })
    assert.deepEqual(weekWithTemp, ['2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10', '2026-12-11', '2026-12-13'])
    assert.equal(findNearestVisibleDate('2026-12-13', week5), '2026-12-11')
    assert.deepEqual(
      resolveNextTempRevealedDates({
        current: [],
        anchorDate: '2026-12-10',
        targetIso: '2026-12-13',
        span: 'week',
        hiddenWeekdays: [0, 6],
        allowReveal: true,
      }),
      ['2026-12-13'],
    )
    assert.deepEqual(
      resolveNextTempRevealedDates({
        current: ['2026-12-13'],
        anchorDate: '2026-12-10',
        targetIso: '2026-12-08',
        span: 'week',
        hiddenWeekdays: [0, 6],
        allowReveal: true,
      }),
      ['2026-12-13'],
    )

    // Hover-Swap label deduplication for untitled sessions (empty sessionTitle or sessionTitle === title)
    assert.equal(resolveBlockSessionLabel({ sessionTitle: '', title: '帮我查一下', workspaceName: 'DSH-OS' }), 'DSH-OS')
    assert.equal(
      resolveBlockSessionLabel({ sessionTitle: '帮我查一下', title: '帮我查一下', workspaceName: 'DSH-OS' }),
      'DSH-OS',
    )
    const pairNamed = resolveBlockLabelPair(
      { sessionTitle: '日程同步', title: '实现功能', workspaceName: 'DSH-OS' },
      'session',
    )
    assert.equal(pairNamed.primary, '日程同步')
    assert.equal(pairNamed.alternate, 'DSH-OS')
    assert.equal(pairNamed.canSwap, true)
    const pairWsMode = resolveBlockLabelPair(
      { sessionTitle: '日程同步', title: '实现功能', workspaceName: 'DSH-OS' },
      'workspace',
    )
    assert.equal(pairWsMode.primary, 'DSH-OS')
    assert.equal(pairWsMode.alternate, '日程同步')
    assert.equal(pairWsMode.canSwap, true)
    const pairUntitled = resolveBlockLabelPair(
      { sessionTitle: '', title: '帮我查一下', workspaceName: 'DSH-OS' },
      'session',
    )
    assert.equal(pairUntitled.primary, 'DSH-OS')
    assert.equal(pairUntitled.alternate, '')
    assert.equal(pairUntitled.canSwap, false)

    // Filtered mini-month pips align with workspace/phase/query filters
    const filteredPips = buildFilteredMonthPips(
      [
        {
          id: 'p1',
          date: '2026-12-13',
          workspaceId: 'w1',
          workspaceName: 'alpha',
          phaseType: 'design',
          title: '设计评审',
          snippet: '',
          sessionTitle: '设计评审',
          archived: false,
          isShort: false,
        },
        {
          id: 'p2',
          date: '2026-12-13',
          workspaceId: 'w2',
          workspaceName: 'beta',
          phaseType: 'debug',
          title: '修复崩溃',
          snippet: '',
          sessionTitle: '修复崩溃',
          archived: false,
          isShort: false,
        },
      ],
      { visibleWorkspaces: { w1: true, w2: false }, includeArchived: true, hideShortBlocks: false, query: '' },
    )
    assert.equal(filteredPips['2026-12-13'].length, 1)
    assert.equal(filteredPips['2026-12-13'][0].workspaceId, 'w1')

    // Transposed stretch merging, visible labels & active message scrub
    const stretches = computeMergedStretches(
      [
        { startMin: 540, endMin: 570 },
        { startMin: 560, endMin: 600 },
        { startMin: 700, endMin: 760 },
      ],
      480,
      1200,
    )
    assert.equal(stretches.length, 2)
    assert.equal(stretches[0].startMin, 540)
    assert.equal(stretches[0].endMin, 600)
    const labels = computeVisibleStretchLabels(stretches, 480, 1200)
    assert.equal(labels.length, 2)
    const activeMsgs = resolveActiveMessagesAt(
      [
        {
          id: 'b-m',
          startMin: 540,
          endMin: 600,
          messages: [
            { index: 1, startMin: 540, endMin: 560, userPreview: '第一条' },
            { index: 2, startMin: 570, endMin: 600, userPreview: '第二条' },
          ],
        },
      ],
      550,
      4,
    )
    assert.equal(activeMsgs.length, 1)
    assert.equal(activeMsgs[0].msgIdx, 1)
    assert.equal(scrubHighlightKey('b-m', 1), 'b-m#1')
  },
)

if (failures.length > 0) {
  console.error(`workspace-schedule-state.unit.mjs FAILED (${passed} passed, ${failures.length} failed):`)
  for (const f of failures) console.error(' -', f)
  process.exit(1)
}
console.log(`workspace-schedule-state.unit.mjs PASS (${passed} cases)`)

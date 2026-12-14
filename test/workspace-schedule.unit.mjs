// Unit tests for lib/workspace-schedule.js (pure Host schedule clustering, overnight split, Fork dedupe & packing).
import assert from 'node:assert/strict'
import {
  DEFAULT_MIN_VISUAL_MINUTES,
  DEFAULT_PX_PER_HOUR,
  MIN_BLOCK_PX,
  WS_SWATCH_KEYS,
  buildMonthPips,
  buildSessionScheduleBlocks,
  computeDurationStats,
  deduplicateCrossSessionTurns,
  defaultSwatchForWorkspaceKey,
  filterForkInheritedTurns,
  formatLocalIsoDate,
  localMinuteOfDay,
  packDayBlocks,
  splitOvernightTurn,
  splitTurnsBySilentGap,
  turnDedupFingerprint,
} from '../lib/workspace-schedule.js'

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

// Fixed UTC+8 offset (JS getTimezoneOffset() convention: -480)
const TZ_CN = -480
function tsCn(isoLocal) {
  return Date.parse(`${isoLocal}+08:00`)
}

await run('constants and deterministic FNV-1a workspace swatch hash', async () => {
  assert.equal(MIN_BLOCK_PX, 42)
  assert.equal(DEFAULT_PX_PER_HOUR, 66)
  assert.equal(DEFAULT_MIN_VISUAL_MINUTES, 40)
  assert.deepEqual(WS_SWATCH_KEYS, ['teal', 'ochre', 'indigo', 'terracotta', 'moss', 'plum', 'umber', 'steel'])

  const a1 = defaultSwatchForWorkspaceKey('d:/demo-repo')
  const a2 = defaultSwatchForWorkspaceKey('d:/demo-repo')
  assert.equal(a1, a2)
  assert.ok(WS_SWATCH_KEYS.includes(a1))

  // Distinct workspace keys should span multiple swatches deterministically
  const seen = new Set(
    ['d:/a', 'd:/b', 'd:/c', 'd:/d', 'd:/e', 'd:/f', 'd:/g', 'd:/h', 'd:/i', 'd:/j', 'd:/k', 'd:/l'].map((k) =>
      defaultSwatchForWorkspaceKey(k),
    ),
  )
  assert.ok(seen.size >= 4)
})

await run('15/30/60 minute silent-gap clustering splits accurately', async () => {
  const turns = [
    {
      seq: 1,
      startSeq: 1,
      endSeq: 1,
      turn: 1,
      startTs: tsCn('2026-12-13T09:00:00'),
      endTs: tsCn('2026-12-13T09:10:00'),
    },
    // 22m gap -> splits under 15m, merges under 30m & 60m
    {
      seq: 2,
      startSeq: 2,
      endSeq: 2,
      turn: 2,
      startTs: tsCn('2026-12-13T09:32:00'),
      endTs: tsCn('2026-12-13T09:40:00'),
    },
    // 45m gap -> splits under 15m & 30m, merges under 60m
    {
      seq: 3,
      startSeq: 3,
      endSeq: 3,
      turn: 3,
      startTs: tsCn('2026-12-13T10:25:00'),
      endTs: tsCn('2026-12-13T10:40:00'),
    },
  ]

  assert.equal(splitTurnsBySilentGap(turns, 15, TZ_CN).length, 3)
  assert.equal(splitTurnsBySilentGap(turns, 30, TZ_CN).length, 2)
  assert.equal(splitTurnsBySilentGap(turns, 60, TZ_CN).length, 1)
})

await run('Review Focus #1: midnight-straddling single turn splits into valid day segments', async () => {
  const overnight = {
    seq: 5,
    startSeq: 4,
    endSeq: 5,
    turn: 1,
    startTs: tsCn('2026-12-12T23:50:00'),
    endTs: tsCn('2026-12-13T00:15:00'),
    userPreview: '跨午夜长构建任务',
    replyPreview: '凌晨完成构建并通过全部测试',
    fileCount: 2,
    files: ['a.js', 'b.js'],
    isInFlight: false,
  }

  assert.equal(formatLocalIsoDate(overnight.startTs, TZ_CN), '2026-12-12')
  assert.equal(localMinuteOfDay(overnight.startTs, TZ_CN), 1430)

  const segs = splitOvernightTurn(overnight, TZ_CN)
  assert.equal(segs.length, 2)
  assert.equal(segs[0].date, '2026-12-12')
  assert.equal(segs[0].startMin, 1430)
  assert.equal(segs[0].endMin, 1440)
  assert.equal(segs[1].date, '2026-12-13')
  assert.equal(segs[1].startMin, 0)
  assert.equal(segs[1].endMin, 15)

  const blocks = buildSessionScheduleBlocks({
    session: { id: 's-night', title: '夜间构建', archived: false, running: false },
    workspace: { id: 'w1', name: 'dsh-pinocchio', path: 'd:/demo-repo' },
    turns: [overnight],
    phases: [],
    gapMinutes: 30,
    tzOffsetMin: TZ_CN,
  })
  assert.equal(blocks.length, 2)
  for (const b of blocks) {
    assert.ok(b.startMin >= 0 && b.startMin < b.endMin && b.endMin <= 1440)
    assert.ok(b.endMin >= b.startMin + 1)
  }
  assert.equal(blocks[0].date, '2026-12-12')
  assert.equal(blocks[0].startMin, 1430)
  assert.equal(blocks[0].endMin, 1440)
  assert.equal(blocks[1].date, '2026-12-13')
  assert.equal(blocks[1].startMin, 0)
  assert.equal(blocks[1].endMin, 15)
})

await run(
  'Stage 0 cold-start title & snippet fallback rules (meaningful prompt, short prompt, turn summary, in-flight)',
  async () => {
    const baseSession = { id: 's-raw', title: '工作日程原型设计讨论', archived: false, running: true }
    const ws = { id: 'w1', name: 'dsh-pinocchio', path: 'd:/demo-repo' }

    // 1) Meaningful prompt >= 6 chars + cached turn_summaries.summary_200 wins over replyPreview
    const b1 = buildSessionScheduleBlocks({
      session: baseSession,
      workspace: ws,
      turns: [
        {
          seq: 10,
          startSeq: 9,
          endSeq: 10,
          turn: 1,
          startTs: tsCn('2026-12-13T10:00:00'),
          endTs: tsCn('2026-12-13T10:25:00'),
          userPreview: '排查 Windows 透明玻璃模糊嵌套掉帧原因并修复',
          replyPreview: '普通回复预览文本',
          fileCount: 1,
          files: ['src/ui/styles-supervisor.js'],
          isInFlight: false,
        },
      ],
      phases: [],
      summariesBySeq: new Map([[10, { title22: '短标题', summary200: '单轮摘要：定位并移除嵌套 backdrop-filter。' }]]),
      gapMinutes: 30,
      tzOffsetMin: TZ_CN,
    })
    assert.equal(b1.length, 1)
    assert.equal(b1[0].kind, 'raw')
    assert.equal(b1[0].phaseType, 'none')
    assert.equal(b1[0].title, '排查 Windows 透明玻璃模糊嵌套掉帧原因并修复')
    assert.equal(b1[0].snippet, '单轮摘要：定位并移除嵌套 backdrop-filter。')

    // 2) Short prompt < 6 chars falls back to session.title; in-flight without reply shows '正在处理中…'
    const b2 = buildSessionScheduleBlocks({
      session: baseSession,
      workspace: ws,
      turns: [
        {
          seq: 20,
          startSeq: 19,
          endSeq: 20,
          turn: 2,
          startTs: tsCn('2026-12-13T14:00:00'),
          endTs: tsCn('2026-12-13T14:01:00'),
          userPreview: '继续',
          replyPreview: '',
          fileCount: 0,
          files: [],
          isInFlight: true,
        },
      ],
      phases: [],
      gapMinutes: 30,
      tzOffsetMin: TZ_CN,
    })
    assert.equal(b2.length, 1)
    assert.equal(b2[0].title, '工作日程原型设计讨论')
    assert.equal(b2[0].snippet, '正在处理中…')
    assert.equal(b2[0].isLive, true)
    assert.equal(b2[0].isShort, false, 'live turn must not be flagged as isShort')
  },
)

await run('Stage 1 phase auto-upgrade, intra-phase silent gap split & trailing raw open tail', async () => {
  const turns = [
    {
      seq: 10,
      startSeq: 9,
      endSeq: 10,
      turn: 1,
      startTs: tsCn('2026-12-13T09:00:00'),
      endTs: tsCn('2026-12-13T09:20:00'),
      userPreview: '第一轮架构设计',
      replyPreview: '第一轮完成',
      fileCount: 1,
      files: ['a.js'],
      isInFlight: false,
    },
    // Same phase, 45m gap -> splits into part 1/2 and part 2/2 with shared groupKey
    {
      seq: 20,
      startSeq: 19,
      endSeq: 20,
      turn: 2,
      startTs: tsCn('2026-12-13T10:05:00'),
      endTs: tsCn('2026-12-13T10:35:00'),
      userPreview: '第二轮继续细化设计',
      replyPreview: '第二轮完成',
      fileCount: 2,
      files: ['a.js', 'b.js'],
      isInFlight: false,
    },
    // Trailing uncovered open tail -> Stage 0 raw block
    {
      seq: 30,
      startSeq: 29,
      endSeq: 30,
      turn: 3,
      startTs: tsCn('2026-12-13T11:20:00'),
      endTs: tsCn('2026-12-13T11:45:00'),
      userPreview: '开始写日程模块的单元测试代码',
      replyPreview: '已编写首批测试并确认红灯',
      fileCount: 1,
      files: ['test/x.mjs'],
      isInFlight: false,
    },
  ]
  const phases = [
    {
      phaseId: 'ph-design-1',
      startTurn: 1,
      endTurn: 2,
      startSeq: 9,
      endSeq: 20,
      phaseType: 'design',
      title18: '日程双色与交互规格',
      oneLine36: '定稿工作日程双色体系与网格布局',
      recap200: '完整规格说明',
      schemaVersion: 2,
    },
  ]

  const blocks = buildSessionScheduleBlocks({
    session: { id: 's-ph', title: '日程迭代', archived: false, running: false },
    workspace: { id: 'w1', name: 'dsh-pinocchio', path: 'd:/demo-repo' },
    turns,
    phases,
    gapMinutes: 30,
    tzOffsetMin: TZ_CN,
  })
  assert.equal(blocks.length, 3)
  assert.equal(blocks[0].kind, 'phase')
  assert.equal(blocks[0].phaseId, 'ph-design-1')
  assert.equal(blocks[0].phaseType, 'design')
  assert.equal(blocks[0].title, '日程双色与交互规格')
  assert.equal(blocks[0].partIdx, 1)
  assert.equal(blocks[0].partTotal, 2)

  assert.equal(blocks[1].kind, 'phase')
  assert.equal(blocks[1].groupKey, blocks[0].groupKey)
  assert.equal(blocks[1].partIdx, 2)
  assert.equal(blocks[1].partTotal, 2)

  assert.equal(blocks[2].kind, 'raw')
  assert.equal(blocks[2].phaseId, null)
  assert.equal(blocks[2].phaseType, 'none')
  assert.equal(blocks[2].title, '开始写日程模块的单元测试代码')
  assert.equal(blocks[2].snippet, '已编写首批测试并确认红灯')
})

await run('Review Focus #2: Fork dedupe by forkAtSeq and NULL-cutoff createdAt fallback', async () => {
  const turns = [
    {
      seq: 5,
      startSeq: 4,
      endSeq: 5,
      turn: 1,
      startTs: tsCn('2026-12-13T09:00:00'),
      endTs: tsCn('2026-12-13T09:05:00'),
    },
    {
      seq: 10,
      startSeq: 9,
      endSeq: 10,
      turn: 2,
      startTs: tsCn('2026-12-13T09:10:00'),
      endTs: tsCn('2026-12-13T09:15:00'),
    },
    {
      seq: 15,
      startSeq: 14,
      endSeq: 15,
      turn: 3,
      startTs: tsCn('2026-12-13T10:00:00'),
      endTs: tsCn('2026-12-13T10:10:00'),
    },
  ]

  // Exact forkAtSeq = 10 drops seq <= 10
  const bySeq = filterForkInheritedTurns(turns, { forkAtSeq: 10, childCreatedAt: tsCn('2026-12-13T09:50:00') })
  assert.equal(bySeq.inheritedCount, 2)
  assert.deepEqual(
    bySeq.turns.map((t) => t.seq),
    [15],
  )

  // Historical NULL forkAtSeq falls back to startTs >= childCreatedAt - 2000
  const byTs = filterForkInheritedTurns(turns, {
    forkAtSeq: null,
    childCreatedAt: tsCn('2026-12-13T10:00:01'),
    hasForkLineage: true,
  })
  assert.equal(byTs.inheritedCount, 2)
  assert.deepEqual(
    byTs.turns.map((t) => t.seq),
    [15],
  )
})

await run(
  'deduplicateCrossSessionTurns: global cross-workspace fork dedupe with earliest-source ownership priority',
  async () => {
    const t1 = {
      seq: 10,
      startSeq: 1,
      endSeq: 10,
      turn: 1,
      startTs: tsCn('2026-12-13T09:00:00'),
      endTs: tsCn('2026-12-13T09:10:00'),
      userPreview: '实现核心引擎第一阶段',
    }
    const t2 = {
      seq: 20,
      startSeq: 11,
      endSeq: 20,
      turn: 2,
      startTs: tsCn('2026-12-13T09:30:00'),
      endTs: tsCn('2026-12-13T09:45:00'),
      userPreview: '继续扩展功能第二阶段',
    }
    const t3 = {
      seq: 30,
      startSeq: 21,
      endSeq: 30,
      turn: 3,
      startTs: tsCn('2026-12-13T10:00:00'),
      endTs: tsCn('2026-12-13T10:15:00'),
      userPreview: '第三个分支的独立任务',
    }
    const tSide = {
      seq: 25,
      startSeq: 11,
      endSeq: 25,
      turn: 2,
      startTs: tsCn('2026-12-13T09:50:00'),
      endTs: tsCn('2026-12-13T09:55:00'),
      userPreview: '侧支尝试另一种实现',
    }

    assert.equal(turnDedupFingerprint(t1), turnDedupFingerprint({ ...t1, seq: 99, startSeq: 88 }))

    // Pattern X: 3-way checkpoint fork chain with NO session_forks and identical createdAt -> smallest asOfSeq owns inherited prefix
    const chainMap = deduplicateCrossSessionTurns([
      {
        sessionId: 's3',
        createdAt: tsCn('2026-12-13T09:00:00'),
        asOfSeq: 30,
        turnCount: 3,
        archived: false,
        isSidechat: false,
        turns: [t1, t2, t3],
      },
      {
        sessionId: 's1',
        createdAt: tsCn('2026-12-13T09:00:00'),
        asOfSeq: 10,
        turnCount: 1,
        archived: true,
        isSidechat: false,
        turns: [t1],
      },
      {
        sessionId: 's2',
        createdAt: tsCn('2026-12-13T09:00:00'),
        asOfSeq: 20,
        turnCount: 2,
        archived: false,
        isSidechat: false,
        turns: [t1, t2],
      },
    ])
    assert.deepEqual(
      chainMap.get('s1').map((t) => t.seq),
      [10],
    )
    assert.deepEqual(
      chainMap.get('s2').map((t) => t.seq),
      [20],
    )
    assert.deepEqual(
      chainMap.get('s3').map((t) => t.seq),
      [30],
    )

    // Pattern Y: side-branch fork where original parent (earlier createdAt) kept working past child's asOfSeq
    const sideMap = deduplicateCrossSessionTurns([
      {
        sessionId: 'parent-main',
        createdAt: tsCn('2026-12-13T08:59:00'),
        asOfSeq: 200,
        turnCount: 20,
        archived: false,
        isSidechat: false,
        turns: [t1, t2, t3],
      },
      {
        sessionId: 'child-branch',
        createdAt: tsCn('2026-12-13T09:48:00'),
        asOfSeq: 25,
        turnCount: 2,
        archived: false,
        isSidechat: false,
        turns: [t1, tSide],
      },
    ])
    assert.deepEqual(
      sideMap.get('parent-main').map((t) => t.seq),
      [10, 20, 30],
    )
    assert.deepEqual(
      sideMap.get('child-branch').map((t) => t.seq),
      [25],
    )

    // Explicit fork ancestor beats clock skew & non-Sidechat beats Sidechat
    const explicitMap = deduplicateCrossSessionTurns([
      {
        sessionId: 'child-early-clock',
        createdAt: tsCn('2026-12-13T08:00:00'),
        asOfSeq: 10,
        turnCount: 1,
        archived: false,
        isSidechat: false,
        parentSessionId: 'real-parent',
        turns: [t1, t3],
      },
      {
        sessionId: 'real-parent',
        createdAt: tsCn('2026-12-13T09:00:00'),
        asOfSeq: 20,
        turnCount: 2,
        archived: false,
        isSidechat: false,
        turns: [t1, t2],
      },
      {
        sessionId: 'sidechat-copy',
        createdAt: tsCn('2026-12-13T07:00:00'),
        asOfSeq: 10,
        turnCount: 1,
        archived: false,
        isSidechat: true,
        turns: [t1],
      },
    ])
    assert.deepEqual(
      explicitMap.get('real-parent').map((t) => t.seq),
      [10, 20],
    )
    assert.deepEqual(
      explicitMap.get('child-early-clock').map((t) => t.seq),
      [30],
    )
    assert.deepEqual(
      explicitMap.get('sidechat-copy').map((t) => t.seq),
      [],
    )

    // Identical cross-workspace copy: unarchived wins over archived, exactly 1 copy kept globally
    const copyMap = deduplicateCrossSessionTurns([
      {
        sessionId: 'copy-arch',
        createdAt: tsCn('2026-12-13T09:00:00'),
        asOfSeq: 10,
        turnCount: 1,
        archived: true,
        isSidechat: false,
        turns: [t1],
      },
      {
        sessionId: 'copy-live',
        createdAt: tsCn('2026-12-13T09:00:00'),
        asOfSeq: 10,
        turnCount: 1,
        archived: false,
        isSidechat: false,
        turns: [t1],
      },
    ])
    assert.deepEqual(
      copyMap.get('copy-live').map((t) => t.seq),
      [10],
    )
    assert.deepEqual(
      copyMap.get('copy-arch').map((t) => t.seq),
      [],
    )

    // Review Important #3: strict transitivity & order-independence across all 6 permutations (no cycle!)
    const permItems = [
      { sessionId: 'x-zero', createdAt: 0, asOfSeq: 15, turnCount: 1, archived: false, isSidechat: false, turns: [t1] },
      {
        sessionId: 'y-early',
        createdAt: 100,
        asOfSeq: 20,
        turnCount: 2,
        archived: false,
        isSidechat: false,
        turns: [t1],
      },
      {
        sessionId: 'z-late',
        createdAt: 200,
        asOfSeq: 10,
        turnCount: 1,
        archived: false,
        isSidechat: false,
        turns: [t1],
      },
    ]
    const perms = [
      [0, 1, 2],
      [0, 2, 1],
      [1, 0, 2],
      [1, 2, 0],
      [2, 0, 1],
      [2, 1, 0],
    ]
    for (const p of perms) {
      const res = deduplicateCrossSessionTurns(p.map((i) => permItems[i]))
      assert.deepEqual(
        res.get('y-early').map((t) => t.seq),
        [10],
        `order ${p.join(',')} must deterministically pick y-early`,
      )
      assert.equal(res.get('x-zero').length, 0)
      assert.equal(res.get('z-late').length, 0)
    }

    // Ancestor pruning + total order across all 6 permutations & multi-hop lineage through hidden intermediate parent
    const triItems = [
      { sessionId: 'gp', createdAt: 200, asOfSeq: 20, turnCount: 2, archived: false, isSidechat: false, turns: [t1] },
      {
        sessionId: 'gc',
        createdAt: 100,
        asOfSeq: 10,
        turnCount: 1,
        archived: false,
        isSidechat: false,
        parentSessionId: 'hidden-mid',
        turns: [t1],
      },
      { sessionId: 'cp', createdAt: 150, asOfSeq: 15, turnCount: 1, archived: false, isSidechat: false, turns: [t1] },
    ]
    const parentGraph = new Map([
      ['gc', 'hidden-mid'],
      ['hidden-mid', 'gp'],
    ])
    for (const p of perms) {
      const res = deduplicateCrossSessionTurns(
        p.map((i) => triItems[i]),
        { parentBySessionId: parentGraph },
      )
      // gc is pruned as descendant of gp; between gp(200) and cp(150), cp wins deterministically in all 6 orders
      assert.deepEqual(
        res.get('cp').map((t) => t.seq),
        [10],
        `ancestor-pruned order ${p.join(',')} must deterministically pick cp`,
      )
      assert.equal(res.get('gc').length, 0)
    }

    // Grandparent beats grandchild directly even when intermediate parent is hidden
    const gpRes = deduplicateCrossSessionTurns([triItems[0], triItems[1]], { parentBySessionId: parentGraph })
    assert.deepEqual(
      gpRes.get('gp').map((t) => t.seq),
      [10],
    )
    assert.equal(gpRes.get('gc').length, 0)

    // In-flight parent turn (endTs === startTs) deduplicates cleanly against settled fork copy
    const t1InFlight = { ...t1, endTs: t1.startTs }
    assert.equal(turnDedupFingerprint(t1), turnDedupFingerprint(t1InFlight))
  },
)

await run('isShort flag, union computeDurationStats, visual-bottom packDayBlocks and buildMonthPips', async () => {
  const shortBlocks = buildSessionScheduleBlocks({
    session: { id: 's-short', title: '快问快答', archived: true, running: false },
    workspace: { id: 'w1', name: 'dsh-pinocchio', path: 'd:/demo-repo' },
    turns: [
      {
        seq: 1,
        startSeq: 1,
        endSeq: 1,
        turn: 1,
        startTs: tsCn('2026-12-13T16:40:00'),
        endTs: tsCn('2026-12-13T16:41:00'),
        userPreview: '查看当前 Git 分支状态',
        replyPreview: '当前位于 main 分支。',
        fileCount: 0,
        files: [],
        isInFlight: false,
      },
    ],
    phases: [],
    gapMinutes: 30,
    tzOffsetMin: TZ_CN,
  })
  assert.equal(shortBlocks.length, 1)
  assert.equal(shortBlocks[0].isShort, true)
  assert.equal(shortBlocks[0].durationMin, 1)

  // Union duration with overlapping blocks on the same day
  const stats = computeDurationStats([
    { date: '2026-12-13', startMin: 540, endMin: 600 }, // 60m (09:00-10:00)
    { date: '2026-12-13', startMin: 570, endMin: 630 }, // 60m (09:30-10:30) -> union 90m, overlap 30m
    { date: '2026-12-14', startMin: 600, endMin: 620 }, // 20m -> total net 110m, raw 140m
  ])
  assert.equal(stats.netMinutes, 110)
  assert.equal(stats.rawMinutes, 140)
  assert.equal(stats.overlapMinutes, 30)

  // Visual-bottom packing: 16:40-16:41 (1000..1001) and 16:52-16:54 (1012..1014) overlap visually under 40m visual height
  const packed = packDayBlocks(
    [
      { id: 'b1', startMin: 1000, endMin: 1001 },
      { id: 'b2', startMin: 1012, endMin: 1014 },
      { id: 'b3', startMin: 1100, endMin: 1120 },
    ],
    DEFAULT_MIN_VISUAL_MINUTES,
  )
  const p1 = packed.find((x) => x.id === 'b1')
  const p2 = packed.find((x) => x.id === 'b2')
  const p3 = packed.find((x) => x.id === 'b3')
  assert.equal(p1.totalCols, 2)
  assert.equal(p2.totalCols, 2)
  assert.notEqual(p1.col, p2.col)
  assert.equal(p3.totalCols, 1)
  assert.equal(p3.col, 0)

  // Month pips dedupe (workspaceId, phaseType) per date
  const pips = buildMonthPips([
    { date: '2026-12-13', workspaceId: 'w1', phaseType: 'design' },
    { date: '2026-12-13', workspaceId: 'w1', phaseType: 'design' },
    { date: '2026-12-13', workspaceId: 'w1', phaseType: 'implement' },
    { date: '2026-12-13', workspaceId: 'w2', phaseType: 'none' },
  ])
  assert.equal(pips['2026-12-13'].length, 3)
})

if (failures.length > 0) {
  console.error(`workspace-schedule.unit.mjs FAILED (${passed} passed, ${failures.length} failed):`)
  for (const f of failures) console.error(' -', f)
  process.exit(1)
}
console.log(`workspace-schedule.unit.mjs PASS (${passed} cases)`)

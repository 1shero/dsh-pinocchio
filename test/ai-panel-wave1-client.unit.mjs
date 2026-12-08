// Unit tests for Wave 1 client modules: turn-summary-client, turn-search, timeline-view,
// rowOffsetByKey and applyTurnTails memberKeys/singleAssistantBlock.
import assert from 'node:assert/strict'
import { computeTurnAnswerHash } from '../lib/ai-turn-summary-service.js'
import { applyTurnTails } from '../src/ai/native-rows.js'
import { rowOffsetByKey } from '../src/ai/row-virtualizer.js'
import {
  AUTO_COMPRESS_MIN_CHARS,
  createTurnSummaryClient,
  extractTimelineTurns,
  fallbackTitle22,
  sha1HexUtf8,
  turnAnswerHash,
} from '../src/ai/turn-summary-client.js'
import { createTurnSearchBar, filterTurnsLocally } from '../src/ai/turn-search.js'
import { createTimelineView } from '../src/ai/timeline-view.js'

let passed = 0
const failures = []

async function run(name, fn) {
  try {
    await fn()
    passed += 1
  } catch (error) {
    failures.push(`${name}: ${error && error.stack ? error.stack : String(error)}`)
  }
}

await run('Review Focus #2: pure JS UTF-8 SHA-1 matches Node crypto 100% on ASCII, CJK, CRLF and emoji', async () => {
  const samples = [
    '',
    'hello world',
    '  你好世界\r\n第二行测试  \r\n',
    '🚀🎯 多字节表情与中文混合\n\n· 项目一\n· 项目二',
    '长文本哈希一致性校验：'.repeat(500),
  ]
  for (const sample of samples) {
    assert.equal(turnAnswerHash(sample), computeTurnAnswerHash(sample))
  }
  assert.equal(sha1HexUtf8('abc'), 'a9993e364706816aba3e25717850c26c9cd0d89d')
  assert.equal(AUTO_COMPRESS_MIN_CHARS, 400)
})

await run('rowOffsetByKey respects hidden rows, measured heights and returns exact offset', async () => {
  const rows = [
    { key: 'u1', kind: 'user', text: 'q1' },
    { key: 'p1', kind: 'process' },
    { key: 'a1', kind: 'assistant', text: 'ans1' },
    { key: 'u2', kind: 'user', text: 'q2' },
    { key: 'a2', kind: 'assistant', text: 'ans2' },
  ]
  const heights = new Map([
    ['u1', 50],
    ['a1', 140],
    ['u2', 60],
    ['a2', 200],
  ])
  const hit = rowOffsetByKey({
    rows,
    rowKey: 'a2',
    heights,
    isRowHidden: (row) => row.key === 'p1',
  })
  assert.deepEqual(hit, { index: 4, top: 250, height: 200, totalHeight: 450 })
  assert.equal(rowOffsetByKey({ rows, rowKey: 'missing', heights }), null)
})

await run('applyTurnTails exposes memberKeys and singleAssistantBlock accurately', async () => {
  const rows = [
    { kind: 'user', key: 'seq:1', seq: 1, text: 'hi' },
    { kind: 'assistant', key: 'seq:2', seq: 2, turn: 1, blocks: [{ type: 'text', text: '段一' }] },
    { kind: 'tool', key: 'call:1', turn: 1, name: 'read', status: 'ok' },
    { kind: 'assistant', key: 'seq:4', seq: 4, turn: 1, blocks: [{ type: 'text', text: '段二' }] },
    { kind: 'user', key: 'seq:5', seq: 5, text: 'next' },
    { kind: 'assistant', key: 'seq:6', seq: 6, turn: 2, blocks: [{ type: 'text', text: '单段回复' }] },
  ]
  const res = applyTurnTails(rows, { source: rows })
  assert.equal(res.tails.length, 2)
  assert.deepEqual(res.tails[0].memberKeys, ['seq:2', 'seq:4'])
  assert.equal(res.tails[0].singleAssistantBlock, false)
  assert.equal(res.tails[0].text, '段一\n\n段二')
  assert.deepEqual(res.tails[1].memberKeys, ['seq:6'])
  assert.equal(res.tails[1].singleAssistantBlock, true)
})

await run('Review Focus #3: turnSummaryClient isolates sessions on async race and dedupes requests', async () => {
  let reqCount = 0
  let resolveSlow = null
  let changes = 0
  const client = createTurnSummaryClient({
    rpc: async (action, payload) => {
      if (action === 'aiTurnSummaryRequest') {
        reqCount += 1
        return new Promise((resolve) => {
          resolveSlow = () =>
            resolve({
              ok: true,
              status: 'ready',
              summary: {
                seq: payload.seq,
                turn: payload.turn,
                answerHash: turnAnswerHash(payload.text),
                title22: '延迟返回 s1 结论',
                summary200: '延迟返回 s1 摘要',
              },
            })
        })
      }
      if (action === 'aiTurnSummaryGet') {
        return {
          ok: true,
          summaries: {
            20: {
              seq: 20,
              turn: 1,
              answerHash: payload.items[0].answerHash,
              title22: 's2 已有缓存',
              summary200: 's2 已有缓存摘要',
            },
          },
        }
      }
      return { ok: true }
    },
    onChange: () => {
      changes += 1
    },
  })

  const longA = 'S1回复内容'.repeat(100)
  const longB = 'S2回复内容'.repeat(100)
  const hashA = turnAnswerHash(longA)
  const hashB = turnAnswerHash(longB)

  // Duplicate concurrent requests for same (s1, seq:10, hashA) fire only 1 RPC.
  const p1 = client.requestOne({ sessionId: 's1', seq: 10, turn: 1, text: longA })
  const p2 = client.requestOne({ sessionId: 's1', seq: 10, turn: 1, text: longA })
  assert.equal(reqCount, 1)
  assert.equal(client.getEntry('s1', 10, hashA).status, 'loading')

  // Switch to s2 and hydrate before s1 finishes.
  await client.hydrate('s2', [{ seq: 20, answerHash: hashB }])
  assert.equal(client.getEntry('s2', 20, hashB).title22, 's2 已有缓存')

  // Resolve slow s1 request: must populate s1 only, never corrupt s2.
  resolveSlow()
  await Promise.all([p1, p2])
  assert.equal(client.getEntry('s1', 10, hashA).title22, '延迟返回 s1 结论')
  assert.equal(client.getEntry('s2', 20, hashB).title22, 's2 已有缓存')
  assert.equal(client.getEntry('s2', 10, hashA), null)
  assert.ok(changes > 0)
})

await run(
  'filterTurnsLocally matches user, fullText, summary, title and changedFiles; extractTimelineTurns builds clean items',
  async () => {
    const derivedRows = [
      { kind: 'user', key: 'seq:1', seq: 1, text: '帮我排查 WASM SQLite 损坏恢复\n补充说明', time: 1000 },
      {
        kind: 'assistant',
        key: 'seq:2',
        seq: 2,
        turn: 1,
        blocks: [{ type: 'text', text: '已完成损坏备份并重建空库。' }],
      },
      { kind: 'user', key: 'seq:3', seq: 3, text: '把 diff 接到右栏预览', time: 2000 },
      { kind: 'assistant', key: 'seq:4', seq: 4, turn: 2, blocks: [{ type: 'text', text: '长回复：'.repeat(120) }] },
    ]
    const turnTails = applyTurnTails(derivedRows, { source: derivedRows })
    const t2Hash = turnAnswerHash(turnTails.tails[1].text)
    const summaryLookup = (seq, hash) =>
      seq === 4 && hash === t2Hash
        ? { status: 'ready', title22: '右栏默认进入 Diff 视图', summary200: '右栏默认进入 Diff 视图\n\n· 支持切换原文' }
        : null
    const changedMeta = new Map([
      [2, { total: 2, added: 35, deleted: 8, files: ['src/preview/panel.js', 'lib/ai-turn-diff.js'] }],
    ])

    const turns = extractTimelineTurns({
      derivedRows,
      turnTails,
      getSummary: summaryLookup,
      changedMeta,
    })
    assert.equal(turns.length, 2)
    assert.equal(turns[0].userExcerpt, '帮我排查 WASM SQLite 损坏恢复')
    assert.equal(turns[0].title22, fallbackTitle22('已完成损坏备份并重建空库。'))
    assert.equal(turns[0].hasCache, false)
    assert.equal(turns[1].title22, '右栏默认进入 Diff 视图')
    assert.equal(turns[1].hasCache, true)
    assert.equal(turns[1].changedCount, 2)
    assert.equal(turns[1].added, 35)
    assert.equal(turns[1].deleted, 8)

    const byFile = filterTurnsLocally(turns, 'ai-turn-diff.js')
    assert.equal(byFile.length, 1)
    assert.equal(byFile[0].turn, 2)

    const byMultiToken = filterTurnsLocally(turns, 'WASM 损坏')
    assert.equal(byMultiToken.length, 1)
    assert.equal(byMultiToken[0].turn, 1)

    const zeroHits = filterTurnsLocally(turns, '完全不存在的关键词')
    assert.equal(zeroHits.length, 0)

    // Verify TimelineView and TurnSearchBar factories mount cleanly with minimal h/React stub.
    const h = (type, props, ...children) => ({ type, props: props || {}, children: children.flat() })
    const ReactStub = {
      useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
      useEffect: () => {},
      useRef: (v) => ({ current: v }),
    }
    const primitivesStub = { renderIcon: (name) => h('svg', { 'data-icon': name }) }
    const { TimelineView } = createTimelineView({ h, React: ReactStub, primitives: primitivesStub })
    const tree = TimelineView({
      turns,
      hasMore: true,
      onLoadEarlier: () => {},
      onSelectTurn: () => {},
    })
    const flatText = JSON.stringify(tree)
    assert.equal(flatText.includes('加载更早以纳入更多轮次'), false, 'flat Timeline omits manual load-earlier button')
    assert.ok(flatText.includes('右栏默认进入 Diff 视图'))

    const { TurnSearchBar } = createTurnSearchBar({
      h,
      React: ReactStub,
      primitives: primitivesStub,
      rpc: async () => ({ ok: true, matches: [] }),
    })
    const searchTree = TurnSearchBar({
      sessionId: 's1',
      turns,
      hasMore: true,
      onLoadEarlier: () => {},
      onJumpToTurn: () => {},
      onClose: () => {},
    })
    assert.ok(JSON.stringify(searchTree).includes('AI 精选'))
  },
)

if (failures.length > 0) {
  console.error(`ai-panel-wave1-client unit: ${failures.length} failed`)
  for (const failure of failures) console.error('  FAIL ' + failure)
  process.exit(1)
}
console.log(`ai-panel-wave1-client unit: ${passed} checks passed`)

// Unit & contract tests for cross-page historical turn jump (src/ai/unit-view.js) & src/app.js callback wiring.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { executePaginatedTurnJump } from '../src/ai/unit-view.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const appSource = fs.readFileSync(path.join(ROOT, 'src/app.js'), 'utf8')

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

await run('executePaginatedTurnJump: immediate hit on already-loaded turn makes 0 loadEarlier calls', async () => {
  let loadCalls = 0
  let scrolled = null
  const ok = await executePaginatedTurnJump({
    targetTurn: 5,
    targetSeq: 50,
    waitMs: 0,
    getState: () => ({
      timelineTurns: [{ turn: 5, seq: 50, startSeq: 48, endSeq: 50, anchorKey: 'row-50' }],
      visibleDerivedRows: [],
      hasMore: true,
      oldestSeq: 48,
      seeding: false,
    }),
    loadEarlier: async () => {
      loadCalls += 1
    },
    scrollToMatch: (m) => {
      scrolled = m
    },
  })
  assert.equal(ok, true)
  assert.equal(loadCalls, 0)
  assert.deepEqual(scrolled, { key: 'row-50', turn: 5, seq: 50 })
})

await run(
  'executePaginatedTurnJump: historical turn on page 3 triggers 2 loadEarlier calls and matches by targetSeq',
  async () => {
    const pages = [
      {
        timelineTurns: [{ turn: 30, seq: 300, startSeq: 295, endSeq: 300, anchorKey: 'row-300' }],
        visibleDerivedRows: [],
        hasMore: true,
        oldestSeq: 295,
        seeding: false,
      },
      {
        timelineTurns: [
          { turn: 20, seq: 200, startSeq: 195, endSeq: 200, anchorKey: 'row-200' },
          { turn: 30, seq: 300, startSeq: 295, endSeq: 300, anchorKey: 'row-300' },
        ],
        visibleDerivedRows: [],
        hasMore: true,
        oldestSeq: 195,
        seeding: false,
      },
      {
        timelineTurns: [
          { turn: 10, seq: 100, startSeq: 95, endSeq: 100, anchorKey: 'row-100' },
          { turn: 20, seq: 200, startSeq: 195, endSeq: 200, anchorKey: 'row-200' },
        ],
        visibleDerivedRows: [],
        hasMore: false,
        oldestSeq: 95,
        seeding: false,
      },
    ]
    let idx = 0
    let loadCalls = 0
    let scrolled = null
    const ok = await executePaginatedTurnJump({
      targetTurn: 10,
      targetSeq: 98, // falls inside [95, 100]
      waitMs: 0,
      getState: () => pages[idx],
      loadEarlier: async () => {
        loadCalls += 1
        idx = Math.min(pages.length - 1, idx + 1)
      },
      scrollToMatch: (m) => {
        scrolled = m
      },
    })
    assert.equal(ok, true)
    assert.equal(loadCalls, 2)
    assert.equal(scrolled.key, 'row-100')
    assert.equal(scrolled.turn, 10)
  },
)

await run('executePaginatedTurnJump: stops on hasMore=false or maxPages cap and invokes onFallbackOldest', async () => {
  let loadCalls = 0
  let fallbackTarget = null
  let oldest = 1000
  const ok = await executePaginatedTurnJump({
    targetTurn: 1,
    targetSeq: 1,
    maxPages: 4,
    waitMs: 0,
    getState: () => ({
      timelineTurns: [{ turn: 50, seq: oldest, startSeq: oldest - 5, endSeq: oldest, anchorKey: `row-${oldest}` }],
      visibleDerivedRows: [],
      hasMore: true,
      oldestSeq: oldest,
      seeding: false,
    }),
    loadEarlier: async () => {
      loadCalls += 1
      oldest -= 50
    },
    onFallbackOldest: (m) => {
      fallbackTarget = m
    },
  })
  assert.equal(ok, false)
  assert.equal(loadCalls, 4)
  assert.ok(fallbackTarget && fallbackTarget.key === 'row-800')

  // Non-decreasing oldestSeq terminates immediately after 1 stalled page
  let stallCalls = 0
  const ok2 = await executePaginatedTurnJump({
    targetTurn: 1,
    targetSeq: 1,
    maxPages: 20,
    waitMs: 0,
    getState: () => ({
      timelineTurns: [{ turn: 10, seq: 100, startSeq: 95, endSeq: 100, anchorKey: 'row-100' }],
      visibleDerivedRows: [],
      hasMore: true,
      oldestSeq: 95,
      seeding: false,
    }),
    loadEarlier: async () => {
      stallCalls += 1
    },
  })
  assert.equal(ok2, false)
  assert.equal(stallCalls, 1)
})

await run(
  'src/app.js wires focusOrOpenWorkspaceSession(path, sessionId, opts), 5s pendingTurnJump (off panelState), true archive & sidechat callbacks',
  async () => {
    assert.ok(
      /function focusOrOpenWorkspaceSession\s*\(\s*path\s*,\s*sessionId\s*,\s*opts\s*=\s*null\s*\)/.test(appSource),
      'focusOrOpenWorkspaceSession must accept optional 3rd opts argument',
    )
    assert.ok(appSource.includes('pendingTurnJumps'), 'src/app.js must track pendingTurnJumps outside panelState')
    assert.equal(
      /panelState\s*[\.\[]['"]?pendingTurnJump/.test(appSource),
      false,
      'pendingTurnJump must NEVER be written to panelState',
    )

    const wmBlockMatch = /mod\.createWorkspaceManager\(\{([\s\S]*?)return realWorkspaceManager/.exec(appSource)
    assert.ok(wmBlockMatch, 'src/app.js must call mod.createWorkspaceManager({...})')
    const wmBlock = wmBlockMatch[1]
    assert.ok(
      wmBlock.includes('onArchiveSession:') && wmBlock.includes('sessionMenu.archiveSessionItem'),
      'must wire onArchiveSession via sessionMenu.archiveSessionItem',
    )
    assert.ok(
      wmBlock.includes('onUnarchiveSession:') && wmBlock.includes('sessionMenu.unarchiveSessionItem'),
      'must wire onUnarchiveSession via sessionMenu.unarchiveSessionItem',
    )
    assert.ok(
      wmBlock.includes('onOpenSidechat:') && wmBlock.includes('openSidechatFloatRecord'),
      'must wire onOpenSidechat via openSidechatFloatRecord',
    )
  },
)

await run(
  'Review Critical #1: app.js resolves unit.id via panelRuntime.unitsOfWindow/activeUnitOf; unit-view waits >300ms for cold seed and uses convEarliestSeqRef',
  async () => {
    const unitViewSource = fs.readFileSync(path.join(ROOT, 'src/ai/unit-view.js'), 'utf8')
    // app.js must resolve unit ID (e.g. win-1:ai-1) via unitsOfWindow / activeUnitOf instead of rawWindow(k)?.ai?.sessionId
    assert.ok(
      appSource.includes('panelRuntime.unitsOfWindow') && appSource.includes('activeUnitOf('),
      'app.js must resolve AI unit IDs cleanly for turn jumps',
    )
    assert.equal(
      /rawWindow\([^)]*\)\??\.ai\??\.sessionId/.test(
        appSource.slice(appSource.indexOf('pendingTurnJumps') - 200, appSource.indexOf('pendingTurnJumps') + 900),
      ),
      false,
      'flushTurnJump must NOT read deprecated rawWindow(k).ai.sessionId',
    )
    // unit-view.js must track convEarliestSeqRef (not loadedMinSeqRef) for oldestSeq & conv.historyExhausted (not dead ai.seeded)
    const snapLine = /turnJumpSnapRef\.current\s*=\s*\{[\s\S]*?\}/.exec(unitViewSource)
    assert.ok(snapLine, 'unit-view.js must populate turnJumpSnapRef.current')
    assert.ok(
      snapLine[0].includes('convEarliestSeqRef'),
      'oldestSeq must use convEarliestSeqRef to avoid tool-only page stall (pitfalls.md #43)',
    )
    assert.equal(snapLine[0].includes('ai.seeded'), false, 'must not depend on non-existent ai.seeded property')

    // Cold seed wait: should tolerate >6 ticks (e.g. 12 ticks) while seeding=true before succeeding
    let ticks = 0
    let jumped = null
    const ok = await executePaginatedTurnJump({
      targetTurn: 3,
      targetSeq: 30,
      waitMs: 1,
      getState: () => {
        ticks += 1
        if (ticks <= 10) {
          return { timelineTurns: [], visibleDerivedRows: [], hasMore: false, oldestSeq: 0, seeding: true }
        }
        return {
          timelineTurns: [{ turn: 3, seq: 30, startSeq: 28, endSeq: 30, anchorKey: 'row-30' }],
          visibleDerivedRows: [],
          hasMore: false,
          oldestSeq: 28,
          seeding: false,
        }
      },
      scrollToMatch: (m) => {
        jumped = m
      },
    })
    assert.equal(ok, true, 'must wait past 6 ticks for cold session seed')
    assert.equal(jumped && jumped.key, 'row-30')
  },
)

if (failures.length > 0) {
  console.error(`workspace-schedule-jump.unit.mjs FAILED (${passed} passed, ${failures.length} failed):`)
  for (const f of failures) console.error(' -', f)
  process.exit(1)
}
console.log(`workspace-schedule-jump.unit.mjs PASS (${passed} cases)`)

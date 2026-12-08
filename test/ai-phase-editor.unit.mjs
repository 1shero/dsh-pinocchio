// Unit tests for src/ai/phase-editor.js (Wave 1.5 pure video-editor boundary state machine).
import assert from 'node:assert/strict'
import {
  PHASE_TYPES,
  buildEditCommitPlan,
  createPhaseEditDraft,
  getOpenTailRange,
  mergeDraftAt,
  moveDraftBoundary,
  moveDraftLastClosedBoundary,
  releaseDraftLastClosed,
  setDraftTitle,
  splitDraftAfter,
  splitDraftOpenTail,
  truncateRawTo22,
} from '../src/ai/phase-editor.js'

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

run('truncateRawTo22 strips markdown/fences deterministically and caps at 22 chars', () => {
  assert.equal(truncateRawTo22(''), '（无正文结论）')
  const raw = '## 排查 **视口竞态**\n```js\nconst x = 1\n```\n已定位到 [unit-view.js](file:///a) 并彻底移除滚动懒压。'
  const out = truncateRawTo22(raw)
  assert.ok(!out.includes('```') && !out.includes('**') && !out.includes('##'))
  assert.ok(out.endsWith('…'))
  assert.equal(Array.from(out).length, 23) // 22 chars + '…'
  assert.equal(truncateRawTo22('短结论'), '短结论')
})

run('getOpenTailRange computes trailing open range cleanly', () => {
  const closed = [
    { phaseId: 'p1', startTurn: 1, endTurn: 5, loaded: false },
    { phaseId: 'p2', startTurn: 6, endTurn: 21, loaded: true },
  ]
  assert.deepEqual(getOpenTailRange(closed, 11, 26), { startTurn: 22, endTurn: 26, count: 5 })
  assert.equal(getOpenTailRange(closed, 11, 21), null)
  assert.deepEqual(getOpenTailRange([], 45, 64), { startTurn: 45, endTurn: 64, count: 20 })
})

run('splitDraftOpenTail, releaseDraftLastClosed, moveDraftLastClosedBoundary & unloaded guard', () => {
  assert.equal(PHASE_TYPES.design.label, '设计')
  const base = createPhaseEditDraft([
    {
      phaseId: 'p1',
      ordinal: 1,
      startTurn: 1,
      endTurn: 5,
      startSeq: 10,
      endSeq: 50,
      loaded: false,
      frozen: true,
      title18: '未加载章',
    },
    {
      phaseId: 'p2',
      ordinal: 2,
      startTurn: 6,
      endTurn: 10,
      startSeq: 60,
      endSeq: 100,
      loaded: true,
      frozen: true,
      title18: '手填章',
      titleManual: true,
      boundaryLocked: true,
    },
    {
      phaseId: 'p3',
      ordinal: 3,
      startTurn: 11,
      endTurn: 15,
      startSeq: 110,
      endSeq: 150,
      loaded: true,
      frozen: true,
      title18: '第三章',
      titleManual: false,
      boundaryLocked: false,
    },
  ])

  // Split mid-way inside open tail (#16..#20) at #18 -> creates 1 pending closed chapter #16..#18; #19..#20 stay open
  const d1 = splitDraftOpenTail(base, 18, 6, 20)
  assert.equal(d1.dirtyCuts, true)
  assert.equal(d1.phases.length, 4)
  assert.equal(d1.phases[3].startTurn, 16)
  assert.equal(d1.phases[3].endTurn, 18)
  assert.equal(d1.phases[3].affected, true)
  assert.equal(d1.phases[3].frozen, true)
  assert.deepEqual(getOpenTailRange(d1.phases, 6, 20), { startTurn: 19, endTurn: 20, count: 2 })

  // Manual cap at very last turn (#20) -> openTail becomes null
  const d2 = splitDraftOpenTail(d1, 20, 6, 20)
  assert.equal(d2.phases.length, 5)
  assert.equal(getOpenTailRange(d2.phases, 6, 20), null)

  // Release last closed chapter from clean draft -> 0 affected chapters -> needsAi === false (0 Token save!)
  const dRel = releaseDraftLastClosed(base)
  assert.equal(dRel.phases.length, 2)
  assert.equal(dRel.dirtyCuts, true)
  const relPlan = buildEditCommitPlan(dRel)
  assert.equal(relPlan.needsAi, false)
  assert.equal(relPlan.affectedSpans.length, 0)

  // Guard: releasing unloaded earlier chapter MUST be rejected (returns null)
  const unloadedOnly = createPhaseEditDraft([base.phases[0]])
  assert.equal(releaseDraftLastClosed(unloadedOnly), null)

  // Move last closed boundary down to totalTurns caps tail; up above startTurn releases it!
  const dDown = moveDraftLastClosedBoundary(base, 20, 20)
  assert.equal(dDown.phases[2].endTurn, 20)
  assert.equal(getOpenTailRange(dDown.phases, 6, 20), null)
  const dUpRelease = moveDraftLastClosedBoundary(base, 10, 20)
  assert.equal(dUpRelease.phases.length, 2)
  assert.equal(buildEditCommitPlan(dUpRelease).needsAi, false)
})

run('splitDraftAfter, mergeDraftAt, moveDraftBoundary & titleManual preservation', () => {
  const base = createPhaseEditDraft([
    {
      phaseId: 'p1',
      ordinal: 1,
      startTurn: 1,
      endTurn: 5,
      startSeq: 10,
      endSeq: 50,
      loaded: true,
      frozen: true,
      title18: '手填A',
      titleManual: true,
    },
    {
      phaseId: 'p2',
      ordinal: 2,
      startTurn: 6,
      endTurn: 10,
      startSeq: 60,
      endSeq: 100,
      loaded: true,
      frozen: true,
      title18: '自动B',
      titleManual: false,
    },
  ])

  // Title-only edit => needsAi === false (0 Token!)
  const tOnly = setDraftTitle(base, 'p2', '新手动B')
  assert.equal(tOnly.dirtyCuts, false)
  assert.equal(tOnly.dirtyTitles, true)
  assert.equal(buildEditCommitPlan(tOnly).needsAi, false)

  // Split inside p1 at #3 preserves p1's manual title, blanks lower chapter
  const split = splitDraftAfter(base, 3)
  assert.equal(split.phases.length, 3)
  assert.equal(split.phases[0].title18, '手填A')
  assert.equal(split.phases[0].titleManual, true)
  assert.equal(split.phases[1].title18, '')
  const splitPlan = buildEditCommitPlan(split)
  assert.equal(splitPlan.needsAi, true)
  assert.equal(splitPlan.affectedSpans.length, 2)
  assert.equal(splitPlan.affectedSpans[0].manualTitle, '手填A')
  assert.equal(splitPlan.affectedSpans[1].manualTitle, '')

  // Move boundary past p1.startTurn auto-merges empty chapter cleanly
  const collapsed = moveDraftBoundary(base, 0, 0)
  assert.equal(collapsed.phases.length, 1)
  assert.equal(collapsed.phases[0].startTurn, 1)
  assert.equal(collapsed.phases[0].endTurn, 10)

  // Explicit mergeAt
  const merged = mergeDraftAt(base, 0)
  assert.equal(merged.phases.length, 1)
  assert.equal(merged.phases[0].affected, true)
})

if (failures.length > 0) {
  console.error(`ai-phase-editor.unit.mjs FAILED (${passed} passed, ${failures.length} failed):`)
  for (const f of failures) console.error(' -', f)
  process.exit(1)
}
console.log(`ai-phase-editor.unit.mjs PASS (${passed} cases)`)

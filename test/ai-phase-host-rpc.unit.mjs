// Unit tests for Wave 1.5 Host RPC action-catalog registration & strict privacy redaction.
import assert from 'node:assert/strict'
import { hasAction, summarizeAction } from '../lib/action-catalog.js'

const PHASE_ACTIONS = [
  'aiPhaseGet',
  'aiPhaseOrganizeHistory',
  'aiPhaseOrganizeStatus',
  'aiPhaseOrganizeCancel',
  'aiPhaseDetectBoundary',
  'aiPhaseSummarizeSpan',
  'aiPhaseSaveManual',
  'aiPhaseRejectCut',
]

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

run('all 8 aiPhase* actions are registered in ACTION_NAMES', () => {
  for (const name of PHASE_ACTIONS) {
    assert.equal(hasAction(name), true, `expected hasAction('${name}') === true`)
  }
})

run('summarizeAction strictly redacts prompts, replies, titles, and recaps for all 8 aiPhase* RPCs', () => {
  const SECRET = 'SUPER_SECRET_USER_TEXT_991'
  const payloads = {
    aiPhaseGet: { sessionId: 's1', loadedTurnAnchors: [{ seq: 10, answerHash: 'h1', fullText: SECRET }] },
    aiPhaseOrganizeHistory: {
      sessionId: 's1',
      scope: 'recent',
      recentCount: 20,
      preserveManualLocks: true,
      includePhases: true,
      manualTitle: SECRET,
    },
    aiPhaseOrganizeStatus: { sessionId: 's1' },
    aiPhaseOrganizeCancel: { sessionId: 's1' },
    aiPhaseDetectBoundary: {
      sessionId: 's1',
      lastCutTurn: 10,
      turns: [{ turn: 11, userText: SECRET, fullText: SECRET }],
    },
    aiPhaseSummarizeSpan: {
      sessionId: 's1',
      spans: [{ phaseId: 'ph-1', startTurn: 1, endTurn: 5, manualTitle: SECRET }],
      turns: [{ turn: 1, fullText: SECRET }],
    },
    aiPhaseSaveManual: {
      sessionId: 's1',
      op: 'edit-titles',
      phases: [{ phaseId: 'ph-1', title18: SECRET, recap200: SECRET }],
    },
    aiPhaseRejectCut: { sessionId: 's1', cutAfterSeq: 40, reason: SECRET },
  }

  for (const name of PHASE_ACTIONS) {
    const summary = summarizeAction(name, payloads[name])
    assert.ok(summary && typeof summary === 'object', `expected summary object for ${name}`)
    assert.equal(summary.sessionId, 's1')
    const json = JSON.stringify(summary)
    assert.ok(!json.includes(SECRET), `privacy leak detected in summarizeAction('${name}'): ${json}`)
  }

  const diffSummary = summarizeAction('aiTurnDiff', {
    sessionId: 's1',
    seq: 60,
    startSeq: 20,
    endSeq: 60,
    turns: [2, 3, 4, 5, 6],
    filePath: SECRET,
  })
  assert.equal(diffSummary.startSeq, 20)
  assert.equal(diffSummary.endSeq, 60)
  assert.ok(!JSON.stringify(diffSummary).includes(SECRET))
})

if (failures.length > 0) {
  console.error(`ai-phase-host-rpc.unit.mjs FAILED (${passed} passed, ${failures.length} failed):`)
  for (const f of failures) console.error(' -', f)
  process.exit(1)
}
console.log(`ai-phase-host-rpc.unit.mjs PASS (${passed} cases)`)

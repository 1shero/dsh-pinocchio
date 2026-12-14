// Unit & contract tests for Host RPC registration, opLog redaction, fork cutoff fix & archived tail-cap gate.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { hasAction, mutationScope, summarizeAction } from '../lib/action-catalog.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const indexSource = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8')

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

await run(
  'action-catalog registers workspaceSchedule & workspaceScheduleDetail with redacted summaries and non-mutating scope',
  async () => {
    assert.equal(hasAction('workspaceSchedule'), true)
    assert.equal(hasAction('workspaceScheduleDetail'), true)
    assert.equal(mutationScope('workspaceSchedule'), null)
    assert.equal(mutationScope('workspaceScheduleDetail'), null)

    const sumSched = summarizeAction('workspaceSchedule', {
      rangeStartMs: 1700000000000,
      rangeEndMs: 1700086400000,
      gapMinutes: 30,
      includeArchived: true,
      hideShortBlocks: false,
      includeSidechat: true,
      includeSubagent: false,
      includeInternal: true,
      query: 'TOP_SECRET_SEARCH_QUERY',
      prompt: 'TOP_SECRET_PROMPT',
      title: 'TOP_SECRET_TITLE',
    })
    assert.deepEqual(sumSched, {
      rangeStartMs: 1700000000000,
      rangeEndMs: 1700086400000,
      gapMinutes: 30,
      includeArchived: true,
      hideShortBlocks: false,
      includeSidechat: true,
      includeSubagent: false,
      includeInternal: true,
    })
    assert.equal(JSON.stringify(sumSched).includes('TOP_SECRET'), false)

    const sumDetail = summarizeAction('workspaceScheduleDetail', {
      sessionId: 'sess-123',
      startSeq: 10,
      endSeq: 25,
      phaseId: 'ph-1',
      reply: 'TOP_SECRET_REPLY',
      userText: 'TOP_SECRET_PROMPT',
    })
    assert.deepEqual(sumDetail, {
      sessionId: 'sess-123',
      startSeq: 10,
      endSeq: 25,
      hasPhaseId: true,
    })
    assert.equal(JSON.stringify(sumDetail).includes('TOP_SECRET'), false)
  },
)

await run('index.js gates workspaceSchedule & workspaceScheduleDetail behind workspaceManagerActive()', async () => {
  const schedCase = /case 'workspaceSchedule':\s*\{([\s\S]*?)\n    \}/.exec(indexSource)
  assert.ok(schedCase, 'index.js must handle case workspaceSchedule')
  assert.ok(schedCase[1].includes('!workspaceManagerActive()'), 'workspaceSchedule must check workspaceManagerActive()')
  assert.ok(schedCase[1].includes('disabled: true'), 'workspaceSchedule must return disabled: true when component off')
  assert.ok(
    schedCase[1].includes('workspaceScheduleService.getSchedule'),
    'workspaceSchedule must delegate to workspaceScheduleService',
  )
  assert.ok(schedCase[1].includes('includeInternal:'), 'workspaceSchedule RPC must forward includeInternal flag')
  assert.ok(
    indexSource.includes('allWorkspaceViewsForSchedule') && indexSource.includes('internalWorkspaceIds:'),
    'workspaceScheduleService must receive unfiltered workspace views & dynamic internalWorkspaceIds independent of global showInternalWorkspaces',
  )

  const detailCase = /case 'workspaceScheduleDetail':\s*\{([\s\S]*?)\n    \}/.exec(indexSource)
  assert.ok(detailCase, 'index.js must handle case workspaceScheduleDetail')
  assert.ok(
    detailCase[1].includes('!workspaceManagerActive()'),
    'workspaceScheduleDetail must check workspaceManagerActive()',
  )
  assert.ok(
    detailCase[1].includes('disabled: true'),
    'workspaceScheduleDetail must return disabled: true when component off',
  )
  assert.ok(
    detailCase[1].includes('workspaceScheduleService.getScheduleDetail'),
    'workspaceScheduleDetail must delegate to workspaceScheduleService',
  )
})

await run(
  'Review Focus #2 & #5: sessionFork resolves parent latest seq when atSeq omitted; aiPhaseOrganizeHistory gates allowTailCap by archivedSessionIds',
  async () => {
    const forkCase = /case 'sessionFork':\s*\{([\s\S]*?)\n    \}/.exec(indexSource)
    assert.ok(forkCase, 'index.js must handle case sessionFork')
    assert.ok(
      forkCase[1].includes('resolvedForkAtSeq') && forkCase[1].includes('api.events'),
      'sessionFork must resolve latest parent seq when body.atSeq is omitted before recordFork',
    )

    const phaseCase = /case 'aiPhaseOrganizeHistory':\s*\{([\s\S]*?)\n    \}/.exec(indexSource)
    assert.ok(phaseCase, 'index.js must handle case aiPhaseOrganizeHistory')
    assert.ok(
      phaseCase[1].includes('archivedSessionIds') && phaseCase[1].includes('allowTailCap'),
      'aiPhaseOrganizeHistory must gate allowTailCap strictly against workspaceSnapshot.archivedSessionIds',
    )
  },
)

if (failures.length > 0) {
  console.error(`workspace-schedule-host-rpc.unit.mjs FAILED (${passed} passed, ${failures.length} failed):`)
  for (const f of failures) console.error(' -', f)
  process.exit(1)
}
console.log(`workspace-schedule-host-rpc.unit.mjs PASS (${passed} cases)`)

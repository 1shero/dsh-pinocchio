// Unit tests for Wave 1.5 v2 src/ai/phase-client.js (one-click incremental check, Gazette resilient poll, reattach & manual edits).
import assert from 'node:assert/strict'
import { createPhaseClient } from '../src/ai/phase-client.js'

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

await run(
  'startIncrementalCheck routes live progress via Notification Center upsertTask & in-place settleTask',
  async () => {
    const rpcCalls = []
    const upsertedTasks = []
    const settledTasks = []
    let pollAttempt = 0
    let savedPhases = []

    const client = createPhaseClient({
      pollIntervalMs: 12,
      maxPollErrors: 3,
      notificationCenter: {
        upsertTask(job, opts) {
          upsertedTasks.push({ job, opts })
        },
        settleTask(jobId, spec) {
          settledTasks.push({ jobId, spec })
        },
      },
      async rpc(action, payload) {
        rpcCalls.push({ action, payload })
        if (action === 'aiPhaseOrganizeHistory') {
          return {
            ok: true,
            job: {
              sessionId: payload.sessionId,
              scope: 'incremental',
              status: 'running',
              stage: 'thinking',
              stageLabel: 'Agent 深度思考分块中…',
              modelLabel: 'DeepSeek Flash 4.1',
              fromTurn: 1,
              toTurn: 4,
              startedAt: Date.now() - 3000,
            },
          }
        }
        if (action === 'aiPhaseOrganizeStatus') {
          pollAttempt += 1
          if (pollAttempt === 1) throw new Error('transient network blip')
          if (pollAttempt === 2) {
            return {
              ok: true,
              job: {
                sessionId: payload.sessionId,
                scope: 'incremental',
                status: 'running',
                stage: 'inspecting',
                stageLabel: 'Agent 正在复核第 #4 轮原文…',
                modelLabel: 'DeepSeek Flash 4.1',
                fromTurn: 1,
                toTurn: 4,
                startedAt: Date.now() - 8000,
              },
            }
          }
          savedPhases = [{ phaseId: 'ph-1-3', ordinal: 1, startTurn: 1, endTurn: 3, title18: '新增章节', loaded: true }]
          return {
            ok: true,
            job: {
              sessionId: payload.sessionId,
              scope: 'incremental',
              status: 'done',
              addedCount: 1,
              phaseCount: 1,
              includePhases: true,
              modelLabel: 'DeepSeek Flash 4.1',
              message: '已新增 1 个章节，右键章头可查看依据',
            },
          }
        }
        if (action === 'aiPhaseGet') {
          return { ok: true, phases: savedPhases, rejections: [], inherited: false }
        }
        return { ok: true }
      },
    })

    try {
      const res = await client.startIncrementalCheck('s1', { workspaceId: 'w1' })
      assert.equal(res.ok, true)
      assert.equal(rpcCalls[0].action, 'aiPhaseOrganizeHistory')
      assert.equal(rpcCalls[0].payload.scope, 'incremental')

      for (let i = 0; i < 40; i += 1) {
        if (!client.getSessionState('s1').organizeJob) break
        await new Promise((r) => setTimeout(r, 15))
      }

      const st = client.getSessionState('s1')
      assert.equal(st.organizeJob, null)
      assert.equal(st.phases.length, 1)
      assert.equal(st.phases[0].title18, '新增章节')
      assert.ok(upsertedTasks.length >= 2)
      assert.equal(upsertedTasks[0].job.jobId, 'phase-org:s1')
      assert.equal(upsertedTasks[0].job.status, 'running')
      assert.equal(upsertedTasks[0].job.cancellable, true)
      assert.ok(upsertedTasks[0].job.currentName.includes('DeepSeek Flash 4.1'))
      assert.equal(typeof upsertedTasks[0].opts.onCancel, 'function')
      assert.ok(upsertedTasks[1].job.detailText.includes('复核第 #4 轮原文'))
      assert.equal(settledTasks.length, 1)
      assert.equal(settledTasks[0].jobId, 'phase-org:s1')
      assert.equal(settledTasks[0].spec.status, 'done')
      assert.ok(settledTasks[0].spec.detailText.includes('已新增 1 个章节'))
      // Auto per-turn triggerIncrementalDetect is removed in v2
      assert.equal(typeof client.triggerIncrementalDetect, 'undefined')
    } finally {
      client.dispose()
    }
  },
)

await run('hydrate auto-reattaches to an in-flight Host Agent organize job', async () => {
  let polls = 0
  const client = createPhaseClient({
    pollIntervalMs: 12,
    async rpc(action, payload) {
      if (action === 'aiPhaseGet') {
        return { ok: true, phases: [], rejections: [], inherited: false }
      }
      if (action === 'aiPhaseOrganizeStatus') {
        polls += 1
        if (polls <= 2) {
          return {
            ok: true,
            job: {
              sessionId: payload.sessionId,
              status: 'running',
              stage: 'thinking',
              stageLabel: 'Agent 深度思考中…',
            },
          }
        }
        return {
          ok: true,
          job: { sessionId: payload.sessionId, status: 'done', addedCount: 0, message: '未发现新话题切换，暂未切分' },
        }
      }
      return { ok: true }
    },
  })

  try {
    await client.hydrate('s-reattach')
    await new Promise((r) => setTimeout(r, 10))
    assert.ok(client.getSessionState('s-reattach').organizeJob)
    for (let i = 0; i < 40; i += 1) {
      if (!client.getSessionState('s-reattach').organizeJob) break
      await new Promise((r) => setTimeout(r, 15))
    }
    assert.equal(client.getSessionState('s-reattach').organizeJob, null)
    assert.ok(polls >= 3)
  } finally {
    client.dispose()
  }
})

await run('releaseLastClosed (0-token), commitInlinePhases & ensureChapterLoaded paging guard', async () => {
  const actions = []
  const client = createPhaseClient({
    async rpc(action, payload) {
      actions.push(action)
      if (action === 'aiPhaseGet') {
        return {
          ok: true,
          phases: [
            { phaseId: 'p1', startTurn: 1, endTurn: 2, startSeq: 10, endSeq: 20, loaded: false },
            { phaseId: 'p2', startTurn: 3, endTurn: 4, startSeq: 30, endSeq: 40, loaded: true },
          ],
          rejections: [],
          inherited: false,
        }
      }
      if (action === 'aiPhaseSaveManual') return { ok: true, phases: payload.phases }
      if (action === 'aiPhaseSummarizeSpan') {
        return {
          ok: true,
          phases: [
            {
              phaseId: 'p2',
              startTurn: 3,
              endTurn: 4,
              title18: '更新后标题',
              rationale: {
                source: 'manual',
                cutSummary: '由用户手动设定',
                confidence: 'high',
                clues: [],
                inspectedTurns: [],
              },
            },
          ],
        }
      }
      return { ok: true }
    },
  })

  try {
    await client.hydrate('s2')
    const rel = await client.releaseLastClosed({ sessionId: 's2', preserveUnloadedBeforeSeq: 30 })
    assert.equal(rel.ok, true)
    assert.equal(client.getSessionState('s2').phases.length, 1)
    assert.equal(actions.includes('aiPhaseSummarizeSpan'), false)

    // Cannot release unloaded earlier chapter
    const blocked = await client.releaseLastClosed({ sessionId: 's2' })
    assert.equal(blocked, null)

    // ensureChapterLoaded pages until target reached and stops on stall
    let minSeq = 50
    let loadCalls = 0
    const reached = await client.ensureChapterLoaded({
      sessionId: 's2',
      targetStartSeq: 20,
      getLoadedMinSeq: () => minSeq,
      loadEarlier: async () => {
        loadCalls += 1
        minSeq -= 20
      },
    })
    assert.equal(reached, true)
    assert.equal(loadCalls, 2)
  } finally {
    client.dispose()
  }
})

await run(
  'schedulePoll keeps fresher hydrate anchors instead of clobbering with stale startOrganize anchors, bypasses inflight on done, and synchronous done hydrates',
  async () => {
    const staleAnchors = [{ seq: 3530, startSeq: 3520, endSeq: 3540, answerHash: 'h-tail' }]
    const fullAnchors = [
      { seq: 50, startSeq: 10, endSeq: 80, answerHash: 'h-early' },
      { seq: 3530, startSeq: 3520, endSeq: 3540, answerHash: 'h-tail' },
    ]
    const phaseGetPayloads = []
    let pollStep = 0
    let resolvePreDoneGet = null
    let syncDoneGetCount = 0

    const client = createPhaseClient({
      pollIntervalMs: 12,
      async rpc(action, payload) {
        if (action === 'aiPhaseOrganizeHistory') {
          if (payload.sessionId === 's-sync') {
            return {
              ok: true,
              job: {
                sessionId: 's-sync',
                scope: 'auto',
                status: 'done',
                addedCount: 1,
                includePhases: true,
              },
            }
          }
          return {
            ok: true,
            job: { sessionId: payload.sessionId, scope: 'auto', status: 'running' },
          }
        }
        if (action === 'aiPhaseOrganizeStatus') {
          pollStep += 1
          return {
            ok: true,
            job: {
              sessionId: payload.sessionId,
              scope: 'auto',
              status: pollStep === 1 ? 'running' : 'done',
              addedCount: pollStep === 1 ? 0 : 2,
              includePhases: true,
            },
          }
        }
        if (action === 'aiPhaseGet') {
          if (payload.sessionId === 's-sync') {
            syncDoneGetCount += 1
            return {
              ok: true,
              phases: [{ phaseId: 'p-sync', startTurn: 1, endTurn: 2, startSeq: 10, endSeq: 20, loaded: true }],
              rejections: [],
              inherited: false,
            }
          }
          phaseGetPayloads.push(payload.loadedTurnAnchors)
          // First call with fullAnchors stays in-flight until after poll #2 finishes
          if (phaseGetPayloads.length === 1) {
            return await new Promise((resolve) => {
              resolvePreDoneGet = () =>
                resolve({
                  ok: true,
                  phases: [],
                  rejections: [],
                  inherited: false,
                })
            })
          }
          return {
            ok: true,
            phases: [
              { phaseId: 'p-early', startTurn: 1, endTurn: 2, startSeq: 10, endSeq: 80, loaded: true },
              { phaseId: 'p-tail', startTurn: 3, endTurn: 4, startSeq: 3520, endSeq: 3540, loaded: true },
            ],
            rejections: [],
            inherited: false,
          }
        }
        return { ok: true }
      },
    })

    try {
      await client.startOrganize('s-race', { loadedTurnAnchors: staleAnchors })
      // Wait for poll #1 (`running`) which used to clobber `lastAnchorsBySession` back to `staleAnchors`
      await new Promise((r) => setTimeout(r, 20))

      // Simulate `loadEarlier` delivering full anchors while organize is still running (and leaving an inflight `aiPhaseGet`)
      const inflightHydrate = client.hydrate('s-race', fullAnchors)
      // Simulate transient empty `hydrate('s-race', [])` which must NOT erase remembered `fullAnchors`
      await client.hydrate('s-race', [])

      // Let poll #2 run and see `status: 'done'`
      await new Promise((r) => setTimeout(r, 40))
      if (resolvePreDoneGet) resolvePreDoneGet()
      await inflightHydrate

      const lastPayload = phaseGetPayloads[phaseGetPayloads.length - 1]
      assert.ok(phaseGetPayloads.length >= 2, 'post-done hydrate bypasses pre-done inflight rpc')
      assert.deepEqual(
        lastPayload,
        fullAnchors,
        'done hydrate uses fresher fullAnchors rather than stale initial anchors',
      )
      assert.equal(client.getSessionState('s-race').phases.length, 2)

      // Synchronous `status: 'done'` in startOrganize also triggers hydrate
      await client.startOrganize('s-sync', { loadedTurnAnchors: fullAnchors })
      assert.equal(syncDoneGetCount, 1, 'synchronous done job triggers aiPhaseGet hydrate')
      assert.equal(client.getSessionState('s-sync').phases[0].phaseId, 'p-sync')
    } finally {
      client.dispose()
    }
  },
)

await run(
  'schedulePoll settles Notification Center task when Host returns job: null mid-run (e.g. Host plugin reload)',
  async () => {
    const upsertedTasks = []
    const settledTasks = []
    let pollStep = 0

    const client = createPhaseClient({
      pollIntervalMs: 10,
      notificationCenter: {
        upsertTask(job, opts) {
          upsertedTasks.push({ job, opts })
        },
        settleTask(jobId, spec) {
          settledTasks.push({ jobId, spec })
        },
      },
      async rpc(action, payload) {
        if (action === 'aiPhaseOrganizeHistory') {
          return {
            ok: true,
            job: {
              sessionId: payload.sessionId,
              scope: 'all',
              status: 'running',
              stage: 'thinking',
              stageLabel: 'Agent 深度思考分块中…',
              modelLabel: 'DeepSeek-V4.1-Flash',
              fromTurn: 1,
              toTurn: 12,
              startedAt: Date.now() - 2000,
            },
          }
        }
        if (action === 'aiPhaseOrganizeStatus') {
          pollStep += 1
          // Host reloaded/disposed -> organizeJobs map reset -> returns job: null
          return { ok: true, job: null }
        }
        return { ok: true }
      },
    })

    try {
      await client.startOrganize('s-reload', { workspaceId: 'w1' })
      assert.equal(upsertedTasks.length, 1)
      assert.equal(upsertedTasks[0].job.status, 'running')

      for (let i = 0; i < 30; i += 1) {
        if (pollStep >= 1 && !client.getSessionState('s-reload').organizeJob) break
        await new Promise((r) => setTimeout(r, 10))
      }

      const st = client.getSessionState('s-reload')
      assert.equal(st.organizeJob, null, 'organizeJob must be cleared when Host returns job: null')
      assert.equal(
        settledTasks.length,
        1,
        'Notification Center task MUST be settled when Host returns job: null instead of staying stuck in running',
      )
      assert.equal(settledTasks[0].jobId, 'phase-org:s-reload')
      assert.equal(settledTasks[0].spec.status, 'error')
      assert.ok(settledTasks[0].spec.currentName.includes('DeepSeek-V4.1-Flash'))
    } finally {
      client.dispose()
    }
  },
)

if (failures.length > 0) {
  console.error(`ai-phase-client.unit.mjs FAILED (${passed} passed, ${failures.length} failed):`)
  for (const f of failures) console.error(' -', f)
  process.exit(1)
}
console.log(`ai-phase-client.unit.mjs PASS (${passed} cases)`)

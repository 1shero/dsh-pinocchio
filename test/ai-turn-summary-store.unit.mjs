// Unit tests for lib/ai-turn-summary-store.js (Wave 1 WASM SQLite cache & fork lineage).
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createAiTurnSummaryStore, SCHEDULE_INDEX_SCHEMA_VERSION } from '../lib/ai-turn-summary-store.js'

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

const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'fm-turn-summary-store-'))

try {
  await run('session-scoped upsert and on-demand lookup', async () => {
    const dir = path.join(root, 'basic')
    const store = createAiTurnSummaryStore({ getSummaryDir: async () => dir })
    try {
      const dbPath = await store.getDbPath()
      assert.equal(dbPath, path.join(dir, 'turn-summaries.db'))

      await store.upsertSummary({
        sessionId: 's1',
        seq: 10,
        turn: 1,
        answerHash: 'hash-a',
        promptHash: 'prompt-1',
        title22: '完成第一轮梳理',
        summary200: '完成第一轮梳理\n\n· 列出核心入口文件',
        modelId: 'deepseek-flash',
      })
      await store.upsertSummary({
        sessionId: 's2',
        seq: 10,
        turn: 1,
        answerHash: 'hash-b',
        promptHash: 'prompt-1',
        title22: '另一个会话的结论',
        summary200: '另一个会话的结论\n\n· 互不干扰',
        modelId: 'deepseek-flash',
      })

      const hit = await store.getSummaries({
        sessionId: 's1',
        promptHash: 'prompt-1',
        items: [{ seq: 10, answerHash: 'hash-a' }],
      })
      assert.equal(hit.size, 1)
      const row = hit.get(10)
      assert.equal(row.title22, '完成第一轮梳理')
      assert.equal(row.summary200, '完成第一轮梳理\n\n· 列出核心入口文件')
      assert.equal(row.inheritedFrom, null)

      const wrongHash = await store.getSummaries({
        sessionId: 's1',
        promptHash: 'prompt-1',
        items: [{ seq: 10, answerHash: 'hash-b' }],
      })
      assert.equal(wrongHash.size, 0)

      const wrongPrompt = await store.getSummaries({
        sessionId: 's1',
        promptHash: 'prompt-2',
        items: [{ seq: 10, answerHash: 'hash-a' }],
      })
      assert.equal(wrongPrompt.size, 0)
    } finally {
      await store.close()
    }

    // Reopen fresh instance from disk to prove atomic persistence.
    const reopened = createAiTurnSummaryStore({ getSummaryDir: async () => dir })
    try {
      const hit = await reopened.getSummaries({
        sessionId: 's1',
        promptHash: 'prompt-1',
        items: [{ seq: 10, answerHash: 'hash-a' }],
      })
      assert.equal(hit.size, 1)
      assert.equal(hit.get(10).title22, '完成第一轮梳理')
    } finally {
      await reopened.close()
    }
  })

  await run('single and multi-hop fork lineage sharing with seq remap and cycle guard', async () => {
    const dir = path.join(root, 'forks')
    const store = createAiTurnSummaryStore({ getSummaryDir: async () => dir })
    try {
      await store.upsertSummary({
        sessionId: 's1',
        seq: 12,
        turn: 2,
        answerHash: 'hash-inherited',
        promptHash: 'p1',
        title22: '祖先会话结论',
        summary200: '祖先会话结论\n\n· 来自 s1 的缓存',
        modelId: 'flash',
      })
      await store.upsertSummary({
        sessionId: 's1',
        seq: 18,
        turn: 3,
        answerHash: 'hash-shared',
        promptHash: 'p1',
        title22: 's1 旧版结论',
        summary200: 's1 旧版结论',
        modelId: 'flash',
      })
      await store.upsertSummary({
        sessionId: 's2',
        seq: 18,
        turn: 3,
        answerHash: 'hash-shared',
        promptHash: 'p1',
        title22: 's2 更近祖先结论',
        summary200: 's2 更近祖先结论',
        modelId: 'flash',
      })

      await store.recordFork({ childSessionId: 's2', parentSessionId: 's1', forkAtSeq: 20, isSidechat: false })
      await store.recordFork({ childSessionId: 's3', parentSessionId: 's2', forkAtSeq: 30, isSidechat: true })

      const forkInfo = await store.getForkInfo('s3')
      assert.equal(forkInfo.parentSessionId, 's2')
      assert.equal(forkInfo.forkAtSeq, 30)
      assert.equal(forkInfo.isSidechat, true)

      // Query from grandchild s3 with remapped seq=5 still hits s1 via answer_hash anchor.
      const hits = await store.getSummaries({
        sessionId: 's3',
        promptHash: 'p1',
        items: [
          { seq: 5, answerHash: 'hash-inherited' },
          { seq: 18, answerHash: 'hash-shared' },
          { seq: 40, answerHash: 'hash-diverged-new-turn' },
        ],
      })
      assert.equal(hits.size, 2)
      assert.equal(hits.get(5).title22, '祖先会话结论')
      assert.equal(hits.get(5).inheritedFrom, 's1')
      // Closer ancestor s2 wins over older ancestor s1.
      assert.equal(hits.get(18).title22, 's2 更近祖先结论')
      assert.equal(hits.get(18).inheritedFrom, 's2')
      assert.equal(hits.has(40), false)

      // Cycle guard: circular parent links must terminate safely within maxDepth.
      await store.recordFork({ childSessionId: 'cyc-a', parentSessionId: 'cyc-b', forkAtSeq: 10, isSidechat: false })
      await store.recordFork({ childSessionId: 'cyc-b', parentSessionId: 'cyc-a', forkAtSeq: 10, isSidechat: false })
      const lineage = await store.getLineage('cyc-a', 32)
      assert.ok(lineage.length <= 2)
      assert.equal(lineage[0].sessionId, 'cyc-a')
    } finally {
      await store.close()
    }
  })

  await run('corrupt db fail-closed backup and rebuild', async () => {
    const dir = path.join(root, 'corrupt')
    await fsp.mkdir(dir, { recursive: true })
    const dbFile = path.join(dir, 'turn-summaries.db')
    await fsp.writeFile(dbFile, Buffer.from('not-a-valid-sqlite-database-file'))

    const logs = []
    const store = createAiTurnSummaryStore({
      getSummaryDir: async () => dir,
      now: () => 1700000000123,
      onLog: (entry) => logs.push(entry),
    })
    try {
      const empty = await store.getSummaries({
        sessionId: 's1',
        promptHash: 'p1',
        items: [{ seq: 1, answerHash: 'a' }],
      })
      assert.equal(empty.size, 0)
      const names = await fsp.readdir(dir)
      assert.ok(names.some((n) => n.startsWith('turn-summaries.db.corrupt.')))
      assert.ok(logs.some((e) => e.event === 'turn-summary-db-corrupt-rebuilt'))

      await store.upsertSummary({
        sessionId: 's1',
        seq: 1,
        turn: 1,
        answerHash: 'a',
        promptHash: 'p1',
        title22: '重建后正常写入',
        summary200: '重建后正常写入',
        modelId: 'flash',
      })
      const after = await store.getSummaries({
        sessionId: 's1',
        promptHash: 'p1',
        items: [{ seq: 1, answerHash: 'a' }],
      })
      assert.equal(after.get(1).title22, '重建后正常写入')
    } finally {
      await store.close()
    }
  })

  await run('Review Focus #1: reset() after cacheClear prevents in-memory resurrection', async () => {
    const dir = path.join(root, 'cache-clear')
    const store = createAiTurnSummaryStore({ getSummaryDir: async () => dir })
    try {
      await store.upsertSummary({
        sessionId: 's1',
        seq: 1,
        turn: 1,
        answerHash: 'h1',
        promptHash: 'p1',
        title22: '应被清空的旧数据',
        summary200: '应被清空的旧数据',
        modelId: 'flash',
      })
      // Simulate cacheClear deleting the summary directory on disk.
      await fsp.rm(dir, { recursive: true, force: true })
      await store.reset()

      await store.upsertSummary({
        sessionId: 's2',
        seq: 2,
        turn: 1,
        answerHash: 'h2',
        promptHash: 'p1',
        title22: '清空后的新数据',
        summary200: '清空后的新数据',
        modelId: 'flash',
      })

      const oldHit = await store.getSummaries({
        sessionId: 's1',
        promptHash: 'p1',
        items: [{ seq: 1, answerHash: 'h1' }],
      })
      assert.equal(oldHit.size, 0)

      const newHit = await store.getSummaries({
        sessionId: 's2',
        promptHash: 'p1',
        items: [{ seq: 2, answerHash: 'h2' }],
      })
      assert.equal(newHit.size, 1)
      assert.equal(newHit.get(2).title22, '清空后的新数据')
    } finally {
      await store.close()
    }
  })

  await run('schedule index: replace, window query, batch phases/summaries/forks, purge and reset', async () => {
    assert.equal(SCHEDULE_INDEX_SCHEMA_VERSION, 1)
    const dir = path.join(root, 'schedule-index')
    const store = createAiTurnSummaryStore({ getSummaryDir: async () => dir })
    try {
      const manyFiles = Array.from({ length: 20 }, (_, i) => `src/file-${i}.js`)
      await store.replaceScheduleSessionTurns({
        sessionId: 'sched-s1',
        workspaceKey: 'd:/proj-a',
        asOfSeq: 40,
        hasInFlight: false,
        turns: [
          {
            seq: 10,
            startSeq: 9,
            endSeq: 10,
            turn: 1,
            startTs: 1700000000000,
            endTs: 1700000600000,
            userPreview: '  第一轮   需求  ' + '字'.repeat(200),
            replyPreview: '  第一轮回复  ' + '答'.repeat(300),
            fileCount: 20,
            files: manyFiles.concat(['src/file-0.js']),
            isInFlight: false,
          },
          {
            seq: 40,
            startSeq: 38,
            endSeq: 40,
            turn: 2,
            startTs: 1700003600000,
            endTs: 1700004200000,
            userPreview: '第二轮排查问题',
            replyPreview: '第二轮修复完成',
            files: ['src/app.js'],
            isInFlight: false,
          },
        ],
      })
      await store.replaceScheduleSessionTurns({
        sessionId: 'sched-s2',
        workspaceKey: 'd:/proj-b',
        asOfSeq: 12,
        hasInFlight: true,
        turns: [
          {
            seq: 12,
            startSeq: 11,
            endSeq: 12,
            turn: 1,
            startTs: 1700007200000,
            endTs: 1700007500000,
            userPreview: '正在运行任务',
            replyPreview: '',
            files: [],
            isInFlight: true,
          },
        ],
      })

      const metas = await store.getScheduleSessionMetas(['sched-s1', 'sched-s2', 'missing'])
      assert.equal(metas.size, 2)
      const m1 = metas.get('sched-s1')
      assert.equal(m1.asOfSeq, 40)
      assert.equal(m1.turnCount, 2)
      assert.equal(m1.minTs, 1700000000000)
      assert.equal(m1.maxTs, 1700004200000)
      assert.equal(m1.hasInFlight, false)
      assert.equal(m1.schemaVersion, 1)
      assert.equal(metas.get('sched-s2').hasInFlight, true)

      // Window overlaps turn 1 of sched-s1 only
      const win1 = await store.getScheduleTurnsInWindow({
        sessionIds: ['sched-s1', 'sched-s2'],
        startMs: 1700000500000,
        endMs: 1700001000000,
      })
      assert.equal(win1.length, 1)
      assert.equal(win1[0].sessionId, 'sched-s1')
      assert.equal(win1[0].seq, 10)
      assert.ok(Array.from(win1[0].userPreview).length <= 160)
      assert.ok(Array.from(win1[0].replyPreview).length <= 240)
      assert.equal(win1[0].files.length, 16)
      assert.equal(win1[0].fileCount, 20)

      // Batch phases (v2 only, excludes legacy v1), summaries and forks
      await store.replacePhasesInRange({
        sessionId: 'sched-s1',
        fromSeq: 1,
        toSeq: 50,
        phases: [
          {
            phaseId: 'ph-1',
            ordinal: 1,
            startTurn: 1,
            endTurn: 2,
            startSeq: 9,
            endSeq: 40,
            phaseType: 'implement',
            title18: '完成核心实现',
            oneLine36: '完成两轮核心开发',
            recap200: '完整总结',
            schemaVersion: 2,
          },
        ],
      })
      await store.upsertSummary({
        sessionId: 'sched-s1',
        seq: 40,
        turn: 2,
        answerHash: 'ah40',
        promptHash: 'ph40',
        title22: '修复并验证通过',
        summary200: '第二轮缓存摘要200字内容',
        modelId: 'flash',
      })
      await store.recordFork({
        childSessionId: 'sched-s2',
        parentSessionId: 'sched-s1',
        forkAtSeq: 10,
        isSidechat: false,
      })

      const phasesMap = await store.getScheduleSessionsPhases(['sched-s1', 'sched-s2'])
      assert.equal(phasesMap.get('sched-s1').length, 1)
      assert.equal(phasesMap.get('sched-s1')[0].title18, '完成核心实现')
      assert.equal(phasesMap.has('sched-s2'), false)

      const sumMap = await store.getScheduleSessionsSummaries(['sched-s1', 'sched-s2'])
      assert.equal(sumMap.get('sched-s1').get(40).summary200, '第二轮缓存摘要200字内容')

      const forkMap = await store.getScheduleForkMap(['sched-s1', 'sched-s2'])
      assert.equal(forkMap.has('sched-s1'), false)
      assert.equal(forkMap.get('sched-s2').parentSessionId, 'sched-s1')
      assert.equal(forkMap.get('sched-s2').forkAtSeq, 10)
      assert.equal(forkMap.get('sched-s2').isSidechat, false)

      // purgeSessionsData deletes schedule rows for sched-s1 only
      await store.purgeSessionsData(['sched-s1'])
      const afterPurgeMetas = await store.getScheduleSessionMetas(['sched-s1', 'sched-s2'])
      assert.equal(afterPurgeMetas.has('sched-s1'), false)
      assert.equal(afterPurgeMetas.has('sched-s2'), true)
      const afterPurgeTurns = await store.getScheduleTurnsInWindow({
        sessionIds: ['sched-s1', 'sched-s2'],
        startMs: 1700000000000,
        endMs: 1700009000000,
      })
      assert.equal(afterPurgeTurns.length, 1)
      assert.equal(afterPurgeTurns[0].sessionId, 'sched-s2')

      // reset() clears all schedule index rows cleanly
      await store.reset()
      const afterResetMetas = await store.getScheduleSessionMetas(['sched-s1', 'sched-s2'])
      assert.equal(afterResetMetas.size, 0)

      // Batch write replaces multiple sessions atomically in one transaction
      await store.replaceScheduleSessionsBatch([
        {
          sessionId: 'batch-1',
          workspaceKey: 'd:/demo',
          asOfSeq: 12,
          hasInFlight: false,
          turns: [
            {
              seq: 12,
              startSeq: 1,
              endSeq: 12,
              turn: 1,
              startTs: 1700010000000,
              endTs: 1700010600000,
              userPreview: 'b1',
              replyPreview: 'r1',
              fileCount: 0,
              files: [],
            },
          ],
        },
        {
          sessionId: 'batch-2',
          workspaceKey: 'd:/demo',
          asOfSeq: 24,
          hasInFlight: true,
          turns: [
            {
              seq: 24,
              startSeq: 1,
              endSeq: 24,
              turn: 1,
              startTs: 1700020000000,
              endTs: 1700020600000,
              userPreview: 'b2',
              replyPreview: 'r2',
              fileCount: 1,
              files: ['a.js'],
              isInFlight: true,
            },
          ],
        },
      ])
      const batchMetas = await store.getScheduleSessionMetas(['batch-1', 'batch-2'])
      assert.equal(batchMetas.get('batch-1')?.asOfSeq, 12)
      assert.equal(batchMetas.get('batch-2')?.hasInFlight, true)
    } finally {
      await store.close()
    }
  })
} finally {
  await fsp.rm(root, { recursive: true, force: true })
}

if (failures.length > 0) {
  console.error(`ai-turn-summary-store unit: ${failures.length} failed`)
  for (const failure of failures) console.error('  FAIL ' + failure)
  process.exit(1)
}
console.log(`ai-turn-summary-store unit: ${passed} checks passed`)

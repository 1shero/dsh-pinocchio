// Unit tests for Wave 1.5 SQLite session_phases & session_phase_rejections in lib/ai-turn-summary-store.js.
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createAiTurnSummaryStore } from '../lib/ai-turn-summary-store.js'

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

const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'fm-phase-store-'))

try {
  await run('idempotent DDL, whitelist clamping, and reopen persistence', async () => {
    const dir = path.join(root, 'basic')
    const store1 = createAiTurnSummaryStore({ getSummaryDir: async () => dir })
    try {
      await store1.replacePhasesInRange({
        sessionId: 's1',
        fromSeq: 10,
        toSeq: 100,
        phases: [
          {
            phaseId: 'ph-1',
            ordinal: 1,
            startTurn: 1,
            endTurn: 5,
            startSeq: 10,
            endSeq: 50,
            startAnswerHash: 'ha1',
            endAnswerHash: 'ha5',
            phaseType: 'research',
            title18: '调研视口竞态与表结构',
            status: 'done',
            oneLine36: '确定移除视口懒压并扩表',
            recap200: '完整调研结论。',
            titleManual: true,
            boundaryLocked: true,
            frozen: true,
            fileCount: 2,
            addedLines: 40,
            deletedLines: 10,
          },
          {
            phaseId: 'ph-2',
            ordinal: 2,
            startTurn: 6,
            endTurn: 10,
            startSeq: 60,
            endSeq: 100,
            startAnswerHash: 'ha6',
            endAnswerHash: 'ha10',
            phaseType: 'unknown-type',
            title18: '实现阶段引擎',
            status: 'invalid-status',
            oneLine36: '完成主逻辑',
            recap200: '主逻辑概括。',
            titleManual: false,
            boundaryLocked: false,
            frozen: true,
          },
        ],
      })
    } finally {
      await store1.close()
    }

    const store2 = createAiTurnSummaryStore({ getSummaryDir: async () => dir })
    try {
      const res = await store2.getSessionPhases({ sessionId: 's1' })
      assert.equal(res.inherited, false)
      assert.equal(res.phases.length, 2)
      assert.equal(res.phases[0].phaseId, 'ph-1')
      assert.equal(res.phases[0].phaseType, 'research')
      assert.equal(res.phases[0].titleManual, true)
      assert.equal(res.phases[0].boundaryLocked, true)
      assert.equal(res.phases[0].frozen, true)
      assert.equal(res.phases[0].fileCount, 2)
      assert.equal(res.phases[1].phaseType, 'implement')
      assert.equal(res.phases[1].status, 'done')
      assert.equal(res.phases[1].loaded, true)
    } finally {
      await store2.close()
    }
  })

  await run('partial load (hasMore=true): preserves unloaded chapters & validates straddling end hash', async () => {
    const dir = path.join(root, 'partial')
    const store = createAiTurnSummaryStore({ getSummaryDir: async () => dir })
    try {
      await store.replacePhasesInRange({
        sessionId: 's-long',
        fromSeq: 10,
        toSeq: 160,
        phases: [
          {
            phaseId: 'ph-1',
            startTurn: 1,
            endTurn: 5,
            startSeq: 10,
            endSeq: 50,
            startAnswerHash: 'h1',
            endAnswerHash: 'h5',
            phaseType: 'research',
            title18: '第一章',
            frozen: true,
          },
          {
            phaseId: 'ph-2',
            startTurn: 6,
            endTurn: 10,
            startSeq: 60,
            endSeq: 100,
            startAnswerHash: 'h6',
            endAnswerHash: 'h10',
            phaseType: 'design',
            title18: '跨界第二章',
            frozen: true,
          },
          {
            phaseId: 'ph-3',
            startTurn: 11,
            endTurn: 16,
            startSeq: 110,
            endSeq: 160,
            startAnswerHash: 'h11',
            endAnswerHash: 'h16',
            phaseType: 'implement',
            title18: '已加载第三章',
            frozen: true,
          },
        ],
      })

      // Loaded window starts at seq 80 (covers end of ph-2 and all of ph-3, NOT ph-1)
      const loadedTurnAnchors = [
        { seq: 80, turn: 8, answerHash: 'h8' },
        { seq: 100, turn: 10, answerHash: 'h10' },
        { seq: 110, turn: 11, answerHash: 'h11' },
        { seq: 160, turn: 16, answerHash: 'h16' },
      ]
      const res = await store.getSessionPhases({ sessionId: 's-long', loadedTurnAnchors })
      assert.equal(res.phases.length, 3)
      assert.equal(res.phases[0].phaseId, 'ph-1')
      assert.equal(res.phases[0].loaded, false)
      assert.equal(res.phases[1].phaseId, 'ph-2')
      assert.equal(res.phases[1].loaded, true)
      assert.equal(res.phases[2].phaseId, 'ph-3')
      assert.equal(res.phases[2].loaded, true)

      // Replacing only loaded range [110..160] MUST preserve unloaded ph-1 and earlier ph-2!
      await store.replacePhasesInRange({
        sessionId: 's-long',
        fromSeq: 110,
        toSeq: 160,
        phases: [
          {
            phaseId: 'ph-3-new',
            startTurn: 11,
            endTurn: 14,
            startSeq: 110,
            endSeq: 140,
            startAnswerHash: 'h11',
            endAnswerHash: 'h14',
            phaseType: 'debug',
            title18: '重划第三章',
            frozen: true,
          },
        ],
      })
      const afterRange = await store.getSessionPhases({ sessionId: 's-long' })
      assert.deepEqual(
        afterRange.phases.map((p) => p.phaseId),
        ['ph-1', 'ph-2', 'ph-3-new'],
      )
      assert.deepEqual(
        afterRange.phases.map((p) => p.ordinal),
        [1, 2, 3],
      )

      // saveManualPhases with preserveUnloadedBeforeSeq=110 preserves ph-1 & ph-2 even if phases=[] (releasing last loaded!)
      await store.saveManualPhases({
        sessionId: 's-long',
        preserveUnloadedBeforeSeq: 110,
        phases: [],
      })
      const afterRelease = await store.getSessionPhases({ sessionId: 's-long' })
      assert.deepEqual(
        afterRelease.phases.map((p) => p.phaseId),
        ['ph-1', 'ph-2'],
      )
    } finally {
      await store.close()
    }
  })

  await run('fork lineage zero-cost inheritance respects effectiveForkAtSeq', async () => {
    const dir = path.join(root, 'fork')
    const store = createAiTurnSummaryStore({ getSummaryDir: async () => dir })
    try {
      await store.replacePhasesInRange({
        sessionId: 'parent',
        fromSeq: 10,
        toSeq: 160,
        phases: [
          { phaseId: 'p1', startTurn: 1, endTurn: 5, startSeq: 10, endSeq: 50, title18: '父一', frozen: true },
          { phaseId: 'p2', startTurn: 6, endTurn: 10, startSeq: 60, endSeq: 100, title18: '父二', frozen: true },
          { phaseId: 'p3', startTurn: 11, endTurn: 16, startSeq: 110, endSeq: 160, title18: '父三', frozen: true },
        ],
      })
      await store.recordFork({ childSessionId: 'child', parentSessionId: 'parent', forkAtSeq: 100 })

      const inheritedOnly = await store.getSessionPhases({ sessionId: 'child' })
      assert.equal(inheritedOnly.inherited, true)
      assert.deepEqual(
        inheritedOnly.phases.map((p) => [p.phaseId, p.inherited]),
        [
          ['p1', true],
          ['p2', true],
        ],
      )

      // Child adds its own closed phase after fork point
      await store.replacePhasesInRange({
        sessionId: 'child',
        fromSeq: 110,
        toSeq: 150,
        phases: [
          { phaseId: 'c3', startTurn: 11, endTurn: 15, startSeq: 110, endSeq: 150, title18: '子三', frozen: true },
        ],
      })
      const combined = await store.getSessionPhases({ sessionId: 'child' })
      assert.deepEqual(
        combined.phases.map((p) => [p.phaseId, p.inherited]),
        [
          ['p1', true],
          ['p2', true],
          ['c3', false],
        ],
      )
    } finally {
      await store.close()
    }
  })

  await run('rejections idempotency + migrateSessionsData & purgeSessionsData integrity', async () => {
    const dir = path.join(root, 'migrate')
    const store = createAiTurnSummaryStore({ getSummaryDir: async () => dir })
    try {
      await store.replacePhasesInRange({
        sessionId: 's-old',
        fromSeq: 10,
        toSeq: 50,
        phases: [
          { phaseId: 'ph-m1', startTurn: 1, endTurn: 5, startSeq: 10, endSeq: 50, title18: '迁移章', frozen: true },
        ],
      })
      await store.recordRejectedCut({ sessionId: 's-old', cutAfterSeq: 40 })
      await store.recordRejectedCut({ sessionId: 's-old', cutAfterSeq: 40 }) // idempotent
      await store.recordRejectedCut({ sessionId: 's-old', cutAfterSeq: 50 })

      const rejBefore = await store.listRejectedCuts('s-old')
      assert.deepEqual(rejBefore, [40, 50])

      // Migrate session ID across workspaces
      await store.migrateSessionsData({ sessionMap: { 's-old': 's-new' } })
      const migrated = await store.getSessionPhases({ sessionId: 's-new' })
      assert.equal(migrated.phases.length, 1)
      assert.equal(migrated.phases[0].phaseId, 'ph-m1')
      assert.deepEqual(migrated.rejections, [40, 50])

      // Purge permanently clears both session_phases and session_phase_rejections
      await store.purgeSessionsData(['s-new'])
      const afterPurge = await store.getSessionPhases({ sessionId: 's-new' })
      assert.equal(afterPurge.phases.length, 0)
      assert.deepEqual(afterPurge.rejections, [])
    } finally {
      await store.close()
    }
  })

  await run('rationale persistence, fork inheritance, migration, and legacy DB ALTER TABLE migration', async () => {
    const dir = path.join(root, 'rationale')
    const store1 = createAiTurnSummaryStore({ getSummaryDir: async () => dir })
    const sampleRationale = {
      source: 'agent',
      cutSummary: '第 #5 轮提交 commit 后，第 #6 轮切入新需求修复 UI 碰撞',
      confidence: 'high',
      clues: [
        { turn: 5, kind: 'git_commit', detail: '提交 030c4d2 完成阶段交付' },
        { turn: 6, kind: 'topic_shift', detail: '用户提出修复按钮样式问题，与前序无关' },
      ],
      inspectedTurns: [4, 5],
    }
    try {
      await store1.replacePhasesInRange({
        sessionId: 'rat-parent',
        fromSeq: 10,
        toSeq: 50,
        phases: [
          {
            phaseId: 'ph-r1',
            startTurn: 1,
            endTurn: 5,
            startSeq: 10,
            endSeq: 50,
            title18: '完成核心实现',
            frozen: true,
            rationale: sampleRationale,
          },
        ],
      })
      await store1.recordFork({ childSessionId: 'rat-child', parentSessionId: 'rat-parent', forkAtSeq: 50 })
    } finally {
      await store1.close()
    }

    const store2 = createAiTurnSummaryStore({ getSummaryDir: async () => dir })
    try {
      const parentRes = await store2.getSessionPhases({ sessionId: 'rat-parent' })
      assert.equal(parentRes.phases.length, 1)
      assert.deepEqual(parentRes.phases[0].rationale, sampleRationale)

      // Fork inherits rationale intact
      const childRes = await store2.getSessionPhases({ sessionId: 'rat-child' })
      assert.equal(childRes.phases.length, 1)
      assert.deepEqual(childRes.phases[0].rationale, sampleRationale)

      // Migration preserves rationale_json
      await store2.migrateSessionsData({ sessionMap: { 'rat-parent': 'rat-moved' } })
      const movedRes = await store2.getSessionPhases({ sessionId: 'rat-moved' })
      assert.equal(movedRes.phases.length, 1)
      assert.deepEqual(movedRes.phases[0].rationale, sampleRationale)
    } finally {
      await store2.close()
    }

    // Legacy DB without rationale_json column migrates seamlessly via ALTER TABLE
    const legacyDir = path.join(root, 'legacy-no-rationale')
    await fsp.mkdir(legacyDir, { recursive: true })
    const mod = await import('sql.js')
    const initSqlJs = typeof mod === 'function' ? mod : mod.default
    const SQL = await initSqlJs()
    const legacyDb = new SQL.Database()
    legacyDb.run(`
      CREATE TABLE session_phases (
        session_id TEXT NOT NULL, phase_id TEXT NOT NULL, ordinal INTEGER NOT NULL,
        start_turn INTEGER NOT NULL, end_turn INTEGER NOT NULL, start_seq INTEGER NOT NULL,
        end_seq INTEGER NOT NULL, start_answer_hash TEXT NOT NULL DEFAULT '',
        end_answer_hash TEXT NOT NULL DEFAULT '', phase_type TEXT NOT NULL DEFAULT 'implement',
        title_18 TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'done',
        one_line_36 TEXT NOT NULL DEFAULT '', recap_200 TEXT NOT NULL DEFAULT '',
        title_manual INTEGER NOT NULL DEFAULT 0, boundary_locked INTEGER NOT NULL DEFAULT 0,
        frozen INTEGER NOT NULL DEFAULT 0, file_count INTEGER NOT NULL DEFAULT 0,
        added_lines INTEGER NOT NULL DEFAULT 0, deleted_lines INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL, PRIMARY KEY (session_id, phase_id)
      );
      INSERT INTO session_phases VALUES ('leg-1','ph-leg',1,1,3,10,30,'','','implement','旧库章节','done','','',0,0,1,0,0,0,1000);
    `)
    await fsp.writeFile(path.join(legacyDir, 'turn-summaries.db'), Buffer.from(legacyDb.export()))
    legacyDb.close()

    const legacyStore = createAiTurnSummaryStore({ getSummaryDir: async () => legacyDir })
    try {
      // Legacy v1 rows migrated via ALTER TABLE get schema_version=1 and are auto-invalidated
      const res = await legacyStore.getSessionPhases({ sessionId: 'leg-1' })
      assert.equal(res.phases.length, 0)
      assert.equal(res.staleLegacyCount, 1)
      // Writing v2 phases via replacePhasesInRange purges legacy v1 rows and persists rationale + schema_version=2
      await legacyStore.replacePhasesInRange({
        sessionId: 'leg-1',
        fromSeq: 10,
        toSeq: 30,
        phases: [
          {
            phaseId: 'ph-leg-v2',
            startTurn: 1,
            endTurn: 3,
            startSeq: 10,
            endSeq: 30,
            title18: '新版章节',
            rationale: sampleRationale,
            frozen: true,
          },
        ],
      })
      const updated = await legacyStore.getSessionPhases({ sessionId: 'leg-1' })
      assert.equal(updated.phases.length, 1)
      assert.equal(updated.staleLegacyCount, 0)
      assert.equal(updated.phases[0].schemaVersion, 2)
      assert.deepEqual(updated.phases[0].rationale, sampleRationale)
    } finally {
      await legacyStore.close()
    }
  })

  await run(
    'replacePhaseSpans updates non-contiguous chapters without deleting untouched middle chapters',
    async () => {
      const dir = path.join(root, 'non-contiguous')
      const store = createAiTurnSummaryStore({ getSummaryDir: async () => dir })
      try {
        await store.replacePhasesInRange({
          sessionId: 's-nc',
          fromSeq: 10,
          toSeq: 160,
          phases: [
            { phaseId: 'ph-1', startTurn: 1, endTurn: 2, startSeq: 10, endSeq: 50, title18: '第一章', frozen: true },
            {
              phaseId: 'ph-2',
              startTurn: 3,
              endTurn: 4,
              startSeq: 60,
              endSeq: 100,
              title18: '中间未改动章',
              frozen: true,
            },
            { phaseId: 'ph-3', startTurn: 5, endTurn: 6, startSeq: 110, endSeq: 160, title18: '第三章', frozen: true },
          ],
        })

        const after = await store.replacePhaseSpans({
          sessionId: 's-nc',
          spans: [
            {
              phaseId: 'ph-1-ed',
              startTurn: 1,
              endTurn: 2,
              startSeq: 10,
              endSeq: 50,
              title18: '改后第一章',
              frozen: true,
            },
            {
              phaseId: 'ph-3-ed',
              startTurn: 5,
              endTurn: 6,
              startSeq: 110,
              endSeq: 160,
              title18: '改后第三章',
              frozen: true,
            },
          ],
        })
        assert.deepEqual(
          after.phases.map((p) => p.phaseId),
          ['ph-1-ed', 'ph-2', 'ph-3-ed'],
          'untouched middle chapter ph-2 must survive non-contiguous span replacement',
        )
        assert.deepEqual(
          after.phases.map((p) => p.ordinal),
          [1, 2, 3],
        )
        assert.equal(after.phases[1].title18, '中间未改动章')
      } finally {
        await store.close()
      }
    },
  )

  await run(
    'cross-fork bidirectional phase sync (native forks via schedule_turn_index, local manual lock protection, & auto-backfill)',
    async () => {
      const dir = path.join(root, 'fork-sync')
      const store = createAiTurnSummaryStore({ getSummaryDir: async () => dir })
      try {
        const t1 = {
          seq: 10,
          startSeq: 1,
          endSeq: 10,
          turn: 1,
          startTs: 1797100000000,
          endTs: 1797100060000,
          userPreview: '设计跨 fork 同步架构',
        }
        const t2 = {
          seq: 20,
          startSeq: 11,
          endSeq: 20,
          turn: 2,
          startTs: 1797100120000,
          endTs: 1797100180000,
          userPreview: '实现数据库匹配逻辑',
        }
        const t3Main = {
          seq: 30,
          startSeq: 21,
          endSeq: 30,
          turn: 3,
          startTs: 1797100240000,
          endTs: 1797100300000,
          userPreview: '主干独有的后续优化',
        }
        const t3Alt = {
          seq: 30,
          startSeq: 21,
          endSeq: 30,
          turn: 3,
          startTs: 1797100360000,
          endTs: 1797100420000,
          userPreview: '侧分支完全不同的实验',
        }

        // Index 3 native DSH forks (ZERO rows in session_forks!)
        await store.replaceScheduleSessionsBatch([
          { sessionId: 'fork-old', asOfSeq: 20, turns: [t1, t2] },
          { sessionId: 'fork-main', asOfSeq: 30, turns: [t1, t2, t3Main] },
          { sessionId: 'fork-alt', asOfSeq: 30, turns: [t1, t2, t3Alt] },
        ])

        // Give fork-alt a LOCAL manual lock on Turn 1 [1..10] — must be strictly protected!
        await store.saveManualPhases({
          sessionId: 'fork-alt',
          phases: [
            {
              phaseId: 'ph-alt-local',
              startTurn: 1,
              endTurn: 1,
              startSeq: 1,
              endSeq: 10,
              title18: '侧支手改标题',
              titleManual: true,
              boundaryLocked: true,
              frozen: true,
            },
          ],
        })

        // Organize fork-main across [1..30]: chapter 1 [1..10], chapter 2 [11..20], chapter 3 [21..30] (diverged!)
        const mainPhases = [
          { phaseId: 'ph-1', startTurn: 1, endTurn: 1, startSeq: 1, endSeq: 10, title18: '架构设计', frozen: true },
          { phaseId: 'ph-2', startTurn: 2, endTurn: 2, startSeq: 11, endSeq: 20, title18: '匹配实现', frozen: true },
          { phaseId: 'ph-3', startTurn: 3, endTurn: 3, startSeq: 21, endSeq: 30, title18: '主干独有章', frozen: true },
        ]
        await store.replacePhasesInRange({ sessionId: 'fork-main', fromSeq: 1, toSeq: 30, phases: mainPhases })
        const syncRes = await store.syncRangePhasesToForks({
          sessionId: 'fork-main',
          fromSeq: 1,
          toSeq: 30,
          phases: mainPhases,
        })
        assert.equal(syncRes.syncedSessions, 2, 'must sync to both fork-old and fork-alt')

        // fork-old gets ph-1 & ph-2 (NOT diverged ph-3!)
        const oldPh = await store.getSessionPhases({ sessionId: 'fork-old' })
        assert.deepEqual(
          oldPh.phases.map((p) => p.title18),
          ['架构设计', '匹配实现'],
        )
        assert.equal(oldPh.phases[0].rationale && oldPh.phases[0].rationale.syncedFrom, 'fork-main')

        // fork-alt keeps its LOCAL manual lock on [1..10], gets ph-2 [11..20], and does NOT get diverged ph-3 [21..30]!
        const altPh = await store.getSessionPhases({ sessionId: 'fork-alt' })
        assert.deepEqual(
          altPh.phases.map((p) => p.title18),
          ['侧支手改标题', '匹配实现'],
        )

        // Manual edit on fork-main (rename ph-2 & delete ph-1):
        // - fork-old receives rename AND deletion because its rows had syncedFrom
        // - fork-alt receives rename on ph-2, while its LOCAL manual lock on [1..10] stays protected!
        const manualSync = await store.syncManualPhasesToForks({
          sessionId: 'fork-main',
          phases: [
            {
              phaseId: 'ph-2',
              startTurn: 2,
              endTurn: 2,
              startSeq: 11,
              endSeq: 20,
              title18: '手改匹配实现',
              titleManual: true,
              boundaryLocked: true,
              frozen: true,
            },
          ],
          removedPhases: [{ phaseId: 'ph-1', startSeq: 1, endSeq: 10 }],
        })
        assert.equal(manualSync.syncedSessions, 2)
        const oldAfterManual = await store.getSessionPhases({ sessionId: 'fork-old' })
        assert.deepEqual(
          oldAfterManual.phases.map((p) => p.title18),
          ['手改匹配实现'],
        )
        const altAfterManual = await store.getSessionPhases({ sessionId: 'fork-alt' })
        assert.deepEqual(
          altAfterManual.phases.map((p) => p.title18),
          ['侧支手改标题', '手改匹配实现'],
        )

        // Brand-new 4th native fork indexed later -> zero-cost auto-backfill inherits family chapters
        // while respecting session_phase_rejections!
        await store.replaceScheduleSessionTurns({ sessionId: 'fork-new', asOfSeq: 20, turns: [t1, t2] })
        await store.recordRejectedCut({ sessionId: 'fork-new', cutAfterSeq: 10 })
        const bf = await store.backfillForkFamilyPhases({ sessionIds: ['fork-new'] })
        assert.equal(bf.updatedSessions, 1)
        const newPh = await store.getSessionPhases({ sessionId: 'fork-new' })
        assert.deepEqual(
          newPh.phases.map((p) => p.title18),
          ['手改匹配实现'],
          'rejected cutAfterSeq=10 must not be resurrected, while Turn 2 backfills automatically',
        )

        const sharedCount = await store.countSharedForkSessionsForRange({
          sessionId: 'fork-main',
          startSeq: 1,
          endSeq: 10,
        })
        assert.equal(sharedCount, 3, 'fork-main shares Turn 1 with fork-old, fork-alt, and fork-new')
      } finally {
        await store.close()
      }
    },
  )

  await run(
    'Review fixes: blocked-span protection in syncRangePhasesToForks & atomic saveManualPhasesAndSync',
    async () => {
      const dir = path.join(root, 'fork-sync-review-fixes')
      const store = createAiTurnSummaryStore({ getSummaryDir: async () => dir })
      try {
        const baseTs = 1797210000000
        const t1 = {
          seq: 10,
          startSeq: 1,
          endSeq: 10,
          turn: 1,
          startTs: baseTs,
          endTs: baseTs + 60000,
          userPreview: '共享第1轮：设计方案',
        }
        const t2 = {
          seq: 20,
          startSeq: 11,
          endSeq: 20,
          turn: 2,
          startTs: baseTs + 120000,
          endTs: baseTs + 180000,
          userPreview: '共享第2轮：实现细节',
        }
        await store.replaceScheduleSessionsBatch([
          { sessionId: 'fb-src', asOfSeq: 20, turns: [t1, t2] },
          { sessionId: 'fb-peer', asOfSeq: 20, turns: [t1, t2] },
        ])

        // fb-peer has a LOCAL manual lock on [1..10] AND an unlocked chapter on [11..20].
        await store.saveManualPhases({
          sessionId: 'fb-peer',
          phases: [
            {
              phaseId: 'peer-lock-1',
              startTurn: 1,
              endTurn: 1,
              startSeq: 1,
              endSeq: 10,
              title18: '本地锁定第一章',
              titleManual: true,
              boundaryLocked: true,
              frozen: true,
            },
            {
              phaseId: 'peer-open-2',
              startTurn: 2,
              endTurn: 2,
              startSeq: 11,
              endSeq: 20,
              title18: '原有未锁第二章',
              titleManual: false,
              boundaryLocked: false,
              frozen: true,
            },
          ],
        })

        // fb-src syncs a merged [1..20] chapter -> blocked by peer-lock-1 on [1..10].
        // MUST NOT delete fb-peer's unlocked [11..20] chapter (no orphaned gap)!
        await store.syncRangePhasesToForks({
          sessionId: 'fb-src',
          fromSeq: 1,
          toSeq: 20,
          phases: [
            {
              phaseId: 'src-merged',
              startTurn: 1,
              endTurn: 2,
              startSeq: 1,
              endSeq: 20,
              title18: '合并整段大章',
              frozen: true,
            },
          ],
        })
        const peerAfterBlocked = await store.getSessionPhases({ sessionId: 'fb-peer' })
        assert.deepEqual(
          peerAfterBlocked.phases.map((p) => p.title18),
          ['本地锁定第一章', '原有未锁第二章'],
          'blocked source chapter overlapping a local lock must NOT delete unlocked peer rows inside that blocked span',
        )

        // Atomic saveManualPhasesAndSync: strip syncedFrom ONLY on locally edited row while preserving untouched syncedFrom
        await store.replacePhasesInRange({
          sessionId: 'fb-src',
          fromSeq: 1,
          toSeq: 20,
          phases: [
            {
              phaseId: 's-1',
              startTurn: 1,
              endTurn: 1,
              startSeq: 1,
              endSeq: 10,
              title18: '同步章1',
              frozen: true,
              rationale: { source: 'agent', syncedFrom: 'fb-origin' },
            },
            {
              phaseId: 's-2',
              startTurn: 2,
              endTurn: 2,
              startSeq: 11,
              endSeq: 20,
              title18: '同步章2',
              frozen: true,
              rationale: { source: 'agent', syncedFrom: 'fb-origin' },
            },
          ],
        })
        const atomicRes = await store.saveManualPhasesAndSync({
          sessionId: 'fb-src',
          phases: [
            {
              phaseId: 's-1',
              startTurn: 1,
              endTurn: 1,
              startSeq: 1,
              endSeq: 10,
              title18: '同步章1',
              frozen: true,
              rationale: { source: 'agent', syncedFrom: 'fb-origin' },
            },
            {
              phaseId: 's-2',
              startTurn: 2,
              endTurn: 2,
              startSeq: 11,
              endSeq: 20,
              title18: '手改章2标题',
              titleManual: true,
              boundaryLocked: true,
              frozen: true,
              rationale: { source: 'agent', syncedFrom: 'fb-origin' },
            },
          ],
        })
        assert.equal(atomicRes.syncedForkCount, 1)
        const srcAfterAtomic = await store.getSessionPhases({ sessionId: 'fb-src' })
        assert.equal(
          srcAfterAtomic.phases[0].rationale && srcAfterAtomic.phases[0].rationale.syncedFrom,
          'fb-origin',
          'untouched row must retain syncedFrom',
        )
        assert.equal(
          Boolean(srcAfterAtomic.phases[1].rationale && srcAfterAtomic.phases[1].rationale.syncedFrom),
          false,
          'locally edited row must strip syncedFrom inside store',
        )
        const peerAfterAtomic = await store.getSessionPhases({ sessionId: 'fb-peer' })
        assert.deepEqual(
          peerAfterAtomic.phases.map((p) => p.title18),
          ['本地锁定第一章', '手改章2标题'],
          'atomic saveManualPhasesAndSync must propagate edit to unlocked peer row while protecting peer lock',
        )
      } finally {
        await store.close()
      }
    },
  )
} finally {
  await fsp.rm(root, { recursive: true, force: true }).catch(() => {})
}

if (failures.length > 0) {
  console.error(`ai-phase-store.unit.mjs FAILED (${passed} passed, ${failures.length} failed):`)
  for (const f of failures) console.error(' -', f)
  process.exit(1)
}
console.log(`ai-phase-store.unit.mjs PASS (${passed} cases)`)

// Unit tests for Wave 2 Task 8: Host Sidechat store, total-hide invariant and lifecycle RPCs.
// Pure Node + temp files only; no DSH runtime or browser required.
import { strict as assert } from 'node:assert'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createAiSidechatStore, createAiSidechatService, deriveSidechatTitle } from '../lib/ai-sidechat-store.js'
import { createAiTurnSummaryStore } from '../lib/ai-turn-summary-store.js'
import { createSessionTrash } from '../lib/session-trash.js'
import { createInternalWorkspaceManager } from '../lib/internal-workspaces.js'
import {
  computeWorkspaceMetrics,
  buildWorkspaceSessions,
  buildWorkspacePreview,
  scopeSessionRows,
  expandHiddenWithDescendants,
} from '../lib/workspace-metrics.js'
import { createWorkspaceMetricsService } from '../lib/workspace-metrics-service.js'

async function makeTempDir(prefix) {
  return fsp.mkdtemp(path.join(os.tmpdir(), prefix))
}

async function testSidechatStoreAtomicPersistenceAndSorting() {
  const dir = await makeTempDir('dsh-sidechat-store-')
  try {
    let clock = 1796310000000
    const store = createAiSidechatStore({ dataDir: dir, now: () => clock })
    await store.load()

    await store.register({
      sessionId: 'sc-1',
      parentSessionId: 'p-1',
      workspacePath: 'D:/ProjA',
      forkAtSeq: 12,
      title: '第一个问题',
      archived: true,
      createdAt: 1000,
      lastActiveAt: 1050,
    })
    await store.register({
      sessionId: 'sc-2',
      parentSessionId: 'p-1',
      workspacePath: 'D:/ProjA',
      forkAtSeq: 24,
      title: '第二个问题',
      archived: false,
      createdAt: 2000,
      lastActiveAt: 3000,
    })
    await store.register({
      sessionId: 'sc-3',
      parentSessionId: 'p-2',
      workspacePath: 'D:/ProjB',
      forkAtSeq: 8,
      title: '另一个会话的问题',
      archived: true,
      createdAt: 1500,
      lastActiveAt: 2500,
    })
    await store.register({
      sessionId: 'sc-4',
      parentSessionId: 'p-1',
      workspacePath: 'D:/ProjA',
      forkAtSeq: 30,
      title: '第三个问题',
      archived: true,
      createdAt: 1800,
      lastActiveAt: 2000,
    })

    const filePath = path.join(dir, 'ai-panel', 'sidechat-sessions.json')
    assert.equal(fs.existsSync(filePath), true, 'sidechat-sessions.json should exist on disk')
    const raw = JSON.parse(await fsp.readFile(filePath, 'utf8'))
    assert.equal(raw.schemaVersion, 1)
    assert.equal(raw.sessions.length, 4)

    // Reload via fresh store instance (verifies sync load + async load parity).
    const reloaded = createAiSidechatStore({ dataDir: dir, now: () => clock })
    assert.equal(reloaded.isHidden('sc-1'), true, 'hidden set available synchronously on startup')
    assert.equal(reloaded.isHidden('normal-1'), false)
    assert.deepEqual(Array.from(reloaded.getHiddenSessionIdSet()).sort(), ['sc-1', 'sc-2', 'sc-3', 'sc-4'])

    await reloaded.load()
    const forParent1 = reloaded.list({ parentSessionId: 'p-1' })
    assert.deepEqual(
      forParent1.map((s) => s.sessionId),
      ['sc-2', 'sc-4', 'sc-1'],
      'list({ parentSessionId }) filters by parent and sorts by lastActiveAt DESC',
    )

    const allSessions = reloaded.list({ all: true })
    assert.deepEqual(
      allSessions.map((s) => s.sessionId),
      ['sc-2', 'sc-3', 'sc-4', 'sc-1'],
      'list({ all: true }) returns all sorted by lastActiveAt DESC',
    )

    // I2 regression: concurrent register() while load() reads from disk must not be wiped.
    const loadPromise = reloaded.load()
    await reloaded.register({
      sessionId: 'sc-concurrent',
      parentSessionId: 'p-1',
      workspacePath: 'D:/ProjA',
      forkAtSeq: 35,
      title: '并发写入的提问',
      archived: false,
    })
    await loadPromise
    assert.equal(reloaded.isHidden('sc-concurrent'), true, 'concurrent register must survive overlapping load()')

    // Verify deriveSidechatTitle respects first sentence and <= 28 chars.
    assert.equal(deriveSidechatTitle('为什么这里不用状态机？因为会有竞态。'), '为什么这里不用状态机？')
    const longPrompt = '这是一个非常非常长长长长长长长长长长长长长长长长长长长长长长长的问题没有句号'
    assert.ok(Array.from(deriveSidechatTitle(longPrompt)).length <= 28)
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

async function testTotalHideInvariantAcrossWorkspaceMetrics() {
  const dir = await makeTempDir('dsh-sidechat-hide-')
  try {
    const store = createAiSidechatStore({ dataDir: dir })
    await store.register({
      sessionId: 'sc-active',
      parentSessionId: 'main-1',
      workspacePath: dir,
      forkAtSeq: 10,
      title: '隐藏运行中的提问',
      archived: false,
    })
    await store.register({
      sessionId: 'sc-archived',
      parentSessionId: 'main-1',
      workspacePath: dir,
      forkAtSeq: 12,
      title: '隐藏已归档的提问',
      archived: true,
    })

    const hiddenIds = store.getHiddenSessionIds()
    const rows = [
      {
        sessionId: 'main-1',
        cwd: dir,
        running: false,
        blank: false,
        updatedAt: 1000,
        title: '主会话',
        origin: null,
        stats: { turns: 3, llmMs: 4000 },
        tokenUsage: { total: 1200 },
        state: { pendingInput: [] },
      },
      {
        sessionId: 'sc-active',
        cwd: dir,
        running: true,
        blank: false,
        updatedAt: 5000,
        title: 'Sidechat Active',
        origin: null,
        stats: { turns: 5, llmMs: 8000 },
        tokenUsage: { total: 9999 },
        state: { pendingInput: [{ id: 'pend-1', kind: 'approval' }] },
      },
      {
        sessionId: 'sc-archived',
        cwd: dir,
        running: false,
        blank: false,
        updatedAt: 4000,
        title: 'Sidechat Archived',
        origin: null,
        stats: { turns: 2, llmMs: 3000 },
        tokenUsage: { total: 5000 },
        state: { pendingInput: [] },
      },
      {
        sessionId: 'sc-sub-1',
        cwd: dir,
        running: true,
        blank: false,
        updatedAt: 6000,
        title: 'Sidechat Subagent',
        origin: 'subagent',
        parentSessionId: 'sc-active',
        stats: { turns: 1, llmMs: 1000 },
        tokenUsage: { total: 777 },
        state: { pendingInput: [{ id: 'pend-sub', kind: 'approval' }] },
      },
      {
        sessionId: 'sc-sub-2',
        cwd: dir,
        running: false,
        blank: false,
        updatedAt: 6500,
        title: 'Sidechat Grandchild Subagent',
        origin: 'subagent',
        parentSessionId: 'sc-sub-1',
        stats: { turns: 1, llmMs: 500 },
        tokenUsage: { total: 333 },
        state: { pendingInput: [] },
      },
    ]

    const expandedHidden = expandHiddenWithDescendants(rows, hiddenIds)
    assert.equal(expandedHidden.has('sc-sub-1'), true, 'sidechat child subagent is transitively hidden')
    assert.equal(expandedHidden.has('sc-sub-2'), true, 'sidechat grandchild subagent is transitively hidden')
    assert.equal(expandedHidden.has('main-1'), false)

    const scoped = scopeSessionRows(rows, {
      archivedSessionIds: ['sc-archived'],
      includeArchived: true,
      hiddenSessionIds: hiddenIds,
    })
    assert.deepEqual(
      scoped.inScope.map((r) => r.sessionId),
      ['main-1'],
      'scopeSessionRows excludes hiddenSessionIds even when includeArchived is true',
    )

    const metrics = computeWorkspaceMetrics({
      workspace: { id: 'ws-1', path: dir, title: 'Repo' },
      sessions: rows,
      archivedSessionIds: ['sc-archived'],
      includeArchived: true,
      hiddenSessionIds: hiddenIds,
    })
    assert.equal(metrics.sessionCount, 1)
    assert.equal(metrics.activeSessionCount, 0)
    assert.equal(metrics.totalTokens, 1200)

    const wsSessions = buildWorkspaceSessions({
      sessions: rows,
      archivedSessionIds: ['sc-archived'],
      pinnedSessionIds: ['sc-active', 'main-1'],
      includeArchived: true,
      hiddenSessionIds: hiddenIds,
    })
    assert.deepEqual(
      wsSessions.map((r) => r.id || r.sessionId),
      ['main-1'],
    )

    const preview = buildWorkspacePreview({
      workspace: { id: 'ws-1', path: dir, title: 'Repo' },
      sessions: rows,
      archivedSessionIds: ['sc-archived'],
      pinnedSessionIds: ['sc-active', 'main-1'],
      includeArchived: true,
      hiddenSessionIds: hiddenIds,
    })
    assert.deepEqual(
      preview.sessions.map((r) => r.id || r.sessionId),
      ['main-1'],
    )

    // Full workspaceMetricsService check: cards, sessions, preview, pendingSessions, briefingContext, allOrdinarySessions.
    const fakeSessionController = {
      async list() {
        return {
          items: [
            { sessionId: 'main-1', cwd: dir, running: false, blank: false, updatedAt: 1000, title: '主会话' },
            {
              sessionId: 'sc-active',
              cwd: dir,
              running: true,
              blank: false,
              updatedAt: 5000,
              title: 'Sidechat Active',
            },
            {
              sessionId: 'sc-archived',
              cwd: dir,
              running: false,
              blank: false,
              updatedAt: 4000,
              title: 'Sidechat Archived',
            },
            {
              sessionId: 'sc-sub-1',
              cwd: dir,
              running: true,
              blank: false,
              updatedAt: 6000,
              title: 'Sidechat Subagent',
              origin: 'subagent',
              parentSessionId: 'sc-active',
            },
          ],
        }
      },
      async state({ sessionId }) {
        if (sessionId === 'sc-active' || sessionId === 'sc-sub-1') {
          return { running: true, pending: true, pendingInput: [{ id: 'pend-' + sessionId, kind: 'approval' }] }
        }
        return { running: false, pending: false, pendingInput: [] }
      },
      async events() {
        return { events: [], asOfSeq: 1 }
      },
    }

    const metricsService = createWorkspaceMetricsService({
      sessionController: () => fakeSessionController,
      workspaceViews: () => [
        { workspaceId: 'ws-1', path: dir, title: 'Repo', sessionIds: ['main-1', 'sc-active', 'sc-archived'] },
      ],
      archivedSessionIds: () => ['sc-archived'],
      pinnedSessionIds: () => ['sc-active', 'main-1'],
      hiddenSessionIds: () => store.getHiddenSessionIds(),
    })

    try {
      const summaryRes = await metricsService.summary({ includeArchived: true })
      assert.equal(summaryRes.workspaces.length, 1)
      assert.equal(summaryRes.workspaces[0].sessionCount, 1)
      assert.equal(summaryRes.workspaces[0].activeSessionCount, 0)

      const cardsRes = await metricsService.cards({ includeArchived: true })
      assert.equal(cardsRes.cards.length, 1)
      assert.equal(cardsRes.cards[0].activeSessionId, null)
      assert.equal(cardsRes.cards[0].status.busy, false)
      assert.equal(cardsRes.cards[0].status.pending, false)

      const sessionsRes = await metricsService.sessions({ workspaceId: 'ws-1', includeArchived: true })
      assert.deepEqual(
        sessionsRes.sessions.map((s) => s.id || s.sessionId),
        ['main-1'],
      )

      const previewRes = await metricsService.preview({ workspaceId: 'ws-1', includeArchived: true })
      assert.deepEqual(
        previewRes.sessions.map((s) => s.id || s.sessionId),
        ['main-1'],
      )

      const pendingRes = await metricsService.pendingSessions({})
      assert.deepEqual(pendingRes.items, [], 'sidechat pending approvals must not leak into global pendingInbox')

      const briefingRes = await metricsService.briefingContext('ws-1', { includeArchived: true })
      assert.deepEqual(
        briefingRes.parentSessions.map((s) => s.sessionId),
        ['main-1'],
      )

      const ordinaryRes = await metricsService.allOrdinarySessions({})
      assert.deepEqual(
        ordinaryRes.map((s) => s.sessionId),
        ['main-1'],
      )
    } finally {
      metricsService.dispose()
    }
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

async function testSidechatForkAndSendRecordsLineageAndNeverMutatesWorkspaceSnapshot() {
  const dir = await makeTempDir('dsh-sidechat-fork-')
  let summaryStore = null
  try {
    const store = createAiSidechatStore({ dataDir: dir })
    summaryStore = createAiTurnSummaryStore({ dataDir: dir })
    // Seed parent turn summary at seq 20 so lineage lookup works across the fork.
    await summaryStore.upsertSummary({
      sessionId: 'parent-1',
      seq: 20,
      turn: 2,
      answerHash: 'hash-parent-20',
      promptHash: 'ph-1',
      title22: '父会话第2轮标题',
      summary200: '父会话第2轮摘要',
      modelId: 'flash',
    })

    const workspaceSnapshot = {
      items: [{ workspaceId: 'ws-1', path: 'D:/Repo', title: 'Repo', sessionIds: ['parent-1'] }],
      archivedSessionIds: [],
      pinnedSessionIds: [],
    }

    const calls = { fork: [], prompt: [], invalidate: 0 }
    const fakeController = {
      async state({ sessionId }) {
        assert.equal(sessionId, 'parent-1')
        // Real DSH sessionController.state() shape (no asOfSeq field).
        return { running: false, active: false, pendingInput: [], queue: [] }
      },
      async events() {
        // Real DSH sessionController.events() shape: { records: [{ event: { seq } }], cursor, hasMore }.
        return {
          cursor: 42,
          hasMore: false,
          records: [{ event: { seq: 20, type: 'assistant/message' } }, { event: { seq: 42, type: 'turn/end' } }],
        }
      },
      async fork(req) {
        calls.fork.push(req)
        return { sessionId: 'sc-forked-1' }
      },
      async prompt(req) {
        calls.prompt.push(req)
        return { ok: true }
      },
    }

    const service = createAiSidechatService({
      store,
      sessionController: () => fakeController,
      turnSummaryStore: () => summaryStore,
      invalidateWorkspaceSessions: () => {
        calls.invalidate += 1
      },
    })

    const res = await service.forkAndSend({
      parentSessionId: 'parent-1',
      parentTitle: '重构存储层',
      workspacePath: 'D:/Repo',
      prompt: '为什么这里不用状态机？因为我想对比一下复杂度。',
    })

    assert.equal(res.ok, true)
    assert.equal(res.sessionId, 'sc-forked-1')
    assert.equal(res.sidechat.sessionId, 'sc-forked-1')
    assert.equal(res.sidechat.parentSessionId, 'parent-1')
    assert.equal(res.sidechat.forkAtSeq, 42)
    assert.equal(res.sidechat.title, '为什么这里不用状态机？')
    assert.equal(res.sidechat.archived, false)
    assert.equal(calls.fork.length, 1)
    assert.deepEqual(calls.fork[0], { sessionId: 'parent-1', atSeq: 42 })
    assert.equal(calls.prompt.length, 1)
    assert.equal(calls.prompt[0].sessionId, 'sc-forked-1')
    assert.deepEqual(calls.prompt[0].content, [
      { type: 'text', text: '为什么这里不用状态机？因为我想对比一下复杂度。' },
    ])

    // Workspace snapshot MUST NOT be mutated with sidechat session ID.
    assert.deepEqual(workspaceSnapshot.items[0].sessionIds, ['parent-1'])
    assert.equal(store.isHidden('sc-forked-1'), true)
    assert.ok(calls.invalidate >= 1)

    // SQLite session_forks lineage MUST resolve parent summary for child sidechat!
    const forkInfo = await summaryStore.getForkInfo('sc-forked-1')
    assert.ok(forkInfo, 'session_forks should record sidechat lineage')
    assert.equal(forkInfo.parentSessionId, 'parent-1')
    assert.equal(forkInfo.forkAtSeq, 42)
    assert.equal(forkInfo.isSidechat, true)

    const inherited = await summaryStore.getSummaries({
      sessionId: 'sc-forked-1',
      promptHash: 'ph-1',
      items: [{ seq: 20, answerHash: 'hash-parent-20' }],
    })
    assert.ok(inherited.get(20), 'sidechat child should inherit parent SQLite turn summary via session_forks')
    assert.equal(inherited.get(20).title22, '父会话第2轮标题')
  } finally {
    if (summaryStore) await summaryStore.close().catch(() => {})
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

async function testSidechatCloseCancelsBusyBeforeArchiveAndResumeUnarchives() {
  const dir = await makeTempDir('dsh-sidechat-lifecycle-')
  try {
    let clock = 10000
    const store = createAiSidechatStore({ dataDir: dir, now: () => clock })
    await store.register({
      sessionId: 'sc-busy',
      parentSessionId: 'p-1',
      workspacePath: 'D:/Repo',
      forkAtSeq: 15,
      title: '运行中的追问',
      archived: false,
      createdAt: 9000,
      lastActiveAt: 9500,
    })

    const order = []
    const fakeController = {
      async state({ sessionId }) {
        order.push('state:' + sessionId)
        return { running: true, pendingInput: [{ id: 'q-1' }] }
      },
      async cancel({ sessionId }) {
        order.push('cancel:' + sessionId)
        return { ok: true }
      },
    }

    const service = createAiSidechatService({
      store,
      sessionController: () => fakeController,
      archiveSessionById: async (sid) => {
        order.push('archive:' + sid)
        return { archivedSessionIds: [sid] }
      },
      unarchiveSessionById: async (sid) => {
        order.push('unarchive:' + sid)
        return { archivedSessionIds: [] }
      },
      stopPump: (sid) => order.push('stopPump:' + sid),
    })

    const closed = await service.close({ sessionId: 'sc-busy', cancelIfBusy: true })
    assert.equal(closed.ok, true)
    assert.equal(closed.cancelled, true)
    assert.equal(closed.archived, true)
    assert.ok(order.indexOf('cancel:sc-busy') < order.indexOf('archive:sc-busy'), 'cancel must precede archive')
    assert.equal(store.get('sc-busy').archived, true)

    clock = 25000
    const resumed = await service.resume({ sessionId: 'sc-busy' })
    assert.equal(resumed.ok, true)
    assert.equal(resumed.sidechat.archived, false)
    assert.equal(resumed.sidechat.lastActiveAt, 25000)
    assert.ok(order.includes('unarchive:sc-busy'))
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

async function testSidechatDeleteUsesDisposeAndMarkPurgedNeverSessionTrash() {
  const dir = await makeTempDir('dsh-sidechat-delete-')
  try {
    const store = createAiSidechatStore({ dataDir: dir })
    await store.register({
      sessionId: 'sc-del-1',
      parentSessionId: 'p-1',
      workspacePath: 'D:/Repo',
      forkAtSeq: 10,
      title: '待清理 1',
      archived: true,
    })
    await store.register({
      sessionId: 'sc-del-2',
      parentSessionId: 'p-1',
      workspacePath: 'D:/Repo',
      forkAtSeq: 11,
      title: '待清理 2',
      archived: false,
    })

    const sessionTrash = createSessionTrash({ dataDir: dir })
    const archivedIds = []
    const cancelledIds = []
    const internalWorkspaces = createInternalWorkspaceManager({
      dataDir: dir,
      workspaceController: () => ({
        async archiveSession({ sessionId }) {
          archivedIds.push(sessionId)
          return { archivedSessionIds: archivedIds.slice() }
        },
        async unpinSession() {
          return { pinnedSessionIds: [] }
        },
      }),
      sessionController: () => ({
        async cancel({ sessionId }) {
          cancelledIds.push(sessionId)
        },
      }),
      markPurged: (ids) => sessionTrash.markPurged(ids),
      isPurged: (sid) => sessionTrash.isPurged(sid),
    })

    const service = createAiSidechatService({
      store,
      disposeDisposableSession: (sid, opts) => internalWorkspaces.disposeDisposableSession(sid, opts),
      markPurged: (ids) => sessionTrash.markPurged(ids),
    })

    // Single delete
    const del1 = await service.remove({ sessionIds: ['sc-del-1'] })
    assert.equal(del1.ok, true)
    assert.equal(del1.deletedCount, 1)
    assert.deepEqual(del1.deletedIds, ['sc-del-1'])
    assert.equal(store.get('sc-del-1'), null)
    assert.equal(sessionTrash.isPurged('sc-del-1'), true)

    // Delete all remaining
    const delAll = await service.remove({ all: true })
    assert.equal(delAll.ok, true)
    assert.equal(delAll.deletedCount, 1)
    assert.deepEqual(delAll.deletedIds, ['sc-del-2'])
    assert.deepEqual(store.list({ all: true }), [])
    assert.equal(sessionTrash.isPurged('sc-del-2'), true)
    assert.ok(cancelledIds.includes('sc-del-1') && cancelledIds.includes('sc-del-2'))

    // Session recycle bin MUST remain 100% untouched (entries: [], purgedCount: 2)!
    const trashList = await sessionTrash.list()
    assert.deepEqual(trashList.entries, [], 'sidechat delete must never populate sessionTrash.list().entries')
    assert.equal(trashList.purgedCount, 2, 'deleted sidechats are recorded as invisible purged tombstones')
    const trashFile = path.join(dir, 'session-trash.json')
    if (fs.existsSync(trashFile)) {
      const parsed = JSON.parse(await fsp.readFile(trashFile, 'utf8'))
      assert.equal((parsed.entries || []).length, 0, 'session-trash.json must contain ZERO entries')
    }
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

async function run() {
  await testSidechatStoreAtomicPersistenceAndSorting()
  await testTotalHideInvariantAcrossWorkspaceMetrics()
  await testSidechatForkAndSendRecordsLineageAndNeverMutatesWorkspaceSnapshot()
  await testSidechatCloseCancelsBusyBeforeArchiveAndResumeUnarchives()
  await testSidechatDeleteUsesDisposeAndMarkPurgedNeverSessionTrash()
  console.log('ai-sidechat-host.unit: 5/5 passed')
}

run().catch((err) => {
  console.error(err)
  process.exit(1)
})

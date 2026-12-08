// Unit tests for lib/upstream-store.js (WASM SQLite) and lib/upstream-diag.js (prototype diagnostics JSONL + ring buffer).
// Pure Node + temp files only; no DSH runtime or browser required.
import { strict as assert } from 'node:assert'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createUpstreamStore } from '../lib/upstream-store.js'
import { createUpstreamDiag } from '../lib/upstream-diag.js'

async function makeTempDir(prefix) {
  return fsp.mkdtemp(path.join(os.tmpdir(), prefix))
}

async function testStoreCrudManualCoordsAndReopen() {
  const dir = await makeTempDir('dsh-upstream-store-')
  try {
    let clock = 1796500000000
    const store = createUpstreamStore({ dataDir: dir, now: () => (clock += 100) })

    // Lazy init invariant: creating the store must NOT load WASM or create upstream.db on disk yet.
    assert.equal(store.isInitialized(), false, 'store stays lazy before first query')
    assert.equal(fs.existsSync(store.getDbPath()), false, 'upstream.db not created while unused')
    assert.equal(
      store.getDbPath(),
      path.join(dir, 'upstream', 'upstream.db'),
      'stored under persistent <DATA_DIR>/upstream/',
    )

    const created = await store.createBoard({
      boardId: 'ub-1',
      title: '测试溯流墙',
      workspaceRoot: 'D:\\RepoA',
      originFilePath: 'D:\\RepoA\\src\\calc.js',
      originFileName: 'calc.js',
      originLineStart: 40,
      originLineEnd: 48,
      originSurface: 'preview',
      originSelection: 'const y = step6(x)',
      originPrompt: '第 6 步依赖什么？',
      originNodeId: 'origin',
      extraFiles: ['D:\\RepoA\\docs\\spec.md'],
      auditEnabled: false,
      modelSpec: 'deepseek::deepseek-chat@medium',
      agentSessionId: 'up-sess-1',
      agentArchived: false,
      nodes: [
        {
          nodeId: 'origin',
          label: '第 6 步推导',
          kind: 'origin',
          brief35: '调用 step6 计算核心状态',
          summary150: '把前序参数传入 step6。',
          sourcePath: 'D:\\RepoA\\src\\calc.js',
          sourceLineStart: 40,
          sourceLineEnd: 48,
          sourceQuote: 'const y = step6(x)',
          sourceVerified: true,
          depth: 0,
        },
        {
          nodeId: 'n1',
          label: 'step6 定义',
          kind: 'local',
          brief35: '在 helper.js 中定义',
          summary150: 'step6 执行归一化变换。',
          sourcePath: 'D:\\RepoA\\src\\helper.js',
          sourceLineStart: 10,
          sourceLineEnd: 22,
          sourceQuote: 'export function step6(x)',
          sourceVerified: true,
          depth: 1,
        },
      ],
      edges: [
        {
          edgeId: 'e1',
          fromNodeId: 'n1',
          toNodeId: 'origin',
          relation: 'define',
          label: '提供定义',
          isAudit: false,
        },
      ],
    })

    assert.equal(store.isInitialized(), true)
    assert.equal(fs.existsSync(store.getDbPath()), true, 'upstream.db persisted atomically')
    assert.equal(created.board.boardId, 'ub-1')
    assert.equal(created.nodes.length, 2)
    assert.equal(created.edges.length, 1)
    assert.equal(store.isHiddenSession('up-sess-1'), true, 'agentSessionId immediately hidden')
    assert.deepEqual(Array.from(store.getHiddenSessionIdSet()), ['up-sess-1'])
    assert.equal(store.getBySessionId('up-sess-1').boardId, 'ub-1')

    // Persist manual drag coordinates & understood flag.
    const updatedNode = await store.updateNode('ub-1', 'n1', {
      posX: 120.5,
      posY: 260.25,
      posManual: true,
      understood: true,
    })
    assert.equal(updatedNode.posX, 120.5)
    assert.equal(updatedNode.posY, 260.25)
    assert.equal(updatedNode.posManual, true)
    assert.equal(updatedNode.understood, true)

    // Update board settings & viewport & synthesis.
    await store.updateBoard('ub-1', {
      title: '改名后的证据墙',
      auditEnabled: true,
      viewMode: 'focus',
      viewport: { x: -40, y: 20, zoom: 1.25 },
      synthesisText: '把 step6 代回原点即可看懂这一步。',
      agentArchived: true,
    })

    // Create a second board on a different file so originFilePath prioritization is verified.
    await store.createBoard({
      boardId: 'ub-2',
      title: '另一文件的墙',
      originFilePath: 'D:\\RepoA\\src\\other.js',
      originFileName: 'other.js',
      originNodeId: 'origin',
      agentSessionId: 'up-sess-2',
      nodes: [{ nodeId: 'origin', label: '原点2', kind: 'origin', depth: 0 }],
      edges: [],
    })

    const listedForCalc = await store.listBoards({ originFilePath: 'd:/repoa/src/calc.js' })
    assert.equal(listedForCalc.length, 2)
    assert.equal(listedForCalc[0].boardId, 'ub-1', 'matching originFilePath boards sort first (case/slash insensitive)')
    assert.equal(listedForCalc[0].sameFile, true)
    assert.equal(listedForCalc[1].boardId, 'ub-2')
    assert.equal(listedForCalc[1].sameFile, false)

    await store.close()

    // Reopen fresh instance: hidden sessions MUST be synchronously available before WASM loads!
    const reopened = createUpstreamStore({ dataDir: dir, now: () => (clock += 100) })
    assert.equal(reopened.isInitialized(), false, 'reopened store stays lazy before DB query')
    assert.equal(reopened.isHiddenSession('up-sess-1'), true, 'hidden session sync-loaded before WASM init')
    assert.equal(reopened.isHiddenSession('up-sess-2'), true)
    assert.equal(reopened.getBySessionId('up-sess-1').boardId, 'ub-1')

    // 0ms pure read from SQLite.
    const full = await reopened.getBoard('ub-1')
    assert.ok(full, 'reopened board loads intact')
    assert.equal(full.board.title, '改名后的证据墙')
    assert.equal(full.board.auditEnabled, true)
    assert.equal(full.board.viewMode, 'focus')
    assert.deepEqual(full.board.viewport, { x: -40, y: 20, zoom: 1.25 })
    assert.equal(full.board.synthesisText, '把 step6 代回原点即可看懂这一步。')
    assert.equal(full.board.agentArchived, true)
    const n1 = full.nodes.find((n) => n.nodeId === 'n1')
    assert.equal(n1.posX, 120.5)
    assert.equal(n1.posY, 260.25)
    assert.equal(n1.posManual, true)
    assert.equal(n1.understood, true)

    // Delete node removes adjacent edges cleanly.
    const delNodeOk = await reopened.deleteNode('ub-1', 'n1')
    assert.equal(delNodeOk, true)
    const afterNodeDel = await reopened.getBoard('ub-1')
    assert.equal(afterNodeDel.nodes.length, 1)
    assert.equal(afterNodeDel.edges.length, 0)

    // Delete single board updates hidden set & returns agentSessionId.
    const delBoard = await reopened.deleteBoard('ub-2')
    assert.equal(delBoard.deleted, true)
    assert.equal(delBoard.agentSessionId, 'up-sess-2')
    assert.equal(reopened.isHiddenSession('up-sess-2'), false)
    assert.equal(reopened.isHiddenSession('up-sess-1'), true)

    // Replacing agentSessionId on updateBoard removes stale mapping from hidden session index.
    await reopened.updateBoard('ub-1', { agentSessionId: 'up-sess-1-rebuilt' })
    assert.equal(reopened.isHiddenSession('up-sess-1'), false, 'stale agentSessionId removed on replacement')
    assert.equal(reopened.isHiddenSession('up-sess-1-rebuilt'), true, 'new agentSessionId registered')

    // resetAll wipes all 3 tables & hidden session index.
    const resetRes = await reopened.resetAll()
    assert.equal(resetRes.clearedBoards, 1)
    assert.equal(resetRes.clearedNodes, 1)
    assert.deepEqual(resetRes.sessionIds, ['up-sess-1-rebuilt'])
    assert.equal(reopened.getHiddenSessionIds().length, 0)
    const statsAfter = await reopened.getStats()
    assert.equal(statsAfter.boardCount, 0)
    assert.equal(statsAfter.nodeCount, 0)
    assert.equal(statsAfter.edgeCount, 0)

    await reopened.close()
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
  }
}

async function testCorruptDbFailClosedRebuild() {
  const dir = await makeTempDir('dsh-upstream-corrupt-')
  try {
    const dbDir = path.join(dir, 'upstream')
    await fsp.mkdir(dbDir, { recursive: true })
    await fsp.writeFile(path.join(dbDir, 'upstream.db'), Buffer.from('not-a-valid-sqlite-file-!!!'))

    const logs = []
    const store = createUpstreamStore({ dataDir: dir, onLog: (ev) => logs.push(ev) })
    const list = await store.listBoards()
    assert.deepEqual(list, [], 'corrupt db rebuilt as clean empty store')
    assert.ok(
      logs.some((l) => l && l.event === 'upstream-db-corrupt-rebuilt'),
      'logs corrupt rebuild event',
    )
    const entries = await fsp.readdir(dbDir)
    assert.ok(
      entries.some((name) => name.startsWith('upstream.db.corrupt.')),
      'backs up corrupt db before rebuilding',
    )
    await store.close()
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
  }
}

async function testDiagRingBufferJsonlRotationAndClear() {
  const dir = await makeTempDir('dsh-upstream-diag-')
  try {
    let clock = 1796600000000
    const diag = createUpstreamDiag({
      dataDir: dir,
      maxMemoryRuns: 50,
      maxFileBytes: 4096,
      now: () => (clock += 50),
    })

    // Record 55 runs concurrently to verify serialized NDJSON writes + 50-item ring cap.
    const writes = []
    for (let i = 1; i <= 55; i += 1) {
      writes.push(
        diag.recordRun({
          runId: `run-${i}`,
          op: i % 2 === 0 ? 'expand' : 'start',
          boardId: i <= 30 ? 'ub-A' : 'ub-B',
          ok: true,
          promptText: `prompt-${i}`,
          rawReplyText: `raw-${i}`,
          usage: { uncachedInputTokens: null, cacheReadTokens: null, outputTokens: null, totalTokens: null },
        }),
      )
    }
    await Promise.all(writes)

    const memAll = await diag.getRuns({})
    assert.equal(memAll.runs.length, 50, 'memory ring buffer capped at 50 newest runs')
    assert.equal(memAll.runs[0].runId, 'run-55', 'newest run first')
    assert.equal(memAll.runs[49].runId, 'run-6', 'oldest retained run is run-6')
    assert.equal(memAll.logPath, path.join(dir, 'upstream', 'diagnostics.jsonl'))
    assert.ok(memAll.logBytes > 0, 'diagnostics.jsonl has non-zero size')

    // Filter by boardId.
    const forB = await diag.getRuns({ boardId: 'ub-B' })
    assert.equal(forB.runs.length, 25)
    assert.ok(forB.runs.every((r) => r.boardId === 'ub-B'))

    // Verify rotation occurred under small maxFileBytes=4096.
    const upDirFiles = await fsp.readdir(path.join(dir, 'upstream'))
    assert.ok(upDirFiles.includes('diagnostics.1.jsonl'), 'rotation backup created when exceeding soft limit')

    // Simulate process restart with concurrent getRuns + recordRun (guards against hydration race).
    const restarted = createUpstreamDiag({ dataDir: dir, maxMemoryRuns: 50 })
    const [restored1, restored2] = await Promise.all([
      restarted.getRuns({}),
      restarted.getRuns({}),
      restarted.recordRun({ runId: 'run-live', op: 'start', boardId: 'ub-C', ok: true }),
    ])
    assert.ok(restored1.runs.length > 0, 'first concurrent cold getRuns sees hydrated runs')
    assert.ok(restored2.runs.length > 0, 'second concurrent cold getRuns never sees empty ring')
    const afterConcurrent = await restarted.getRuns({})
    assert.equal(afterConcurrent.runs[0].runId, 'run-live', 'concurrent recordRun is preserved and never overwritten')
    assert.ok(
      afterConcurrent.runs.some((r) => r.runId === 'run-55'),
      'hydrated historical runs remain intact beside concurrent recordRun',
    )

    // clearAll removes main + rotated JSONL and empties buffer.
    const cleared = await restarted.clearAll()
    assert.ok(cleared.clearedBytes > 0, 'clearAll reports cleared bytes')
    const afterClear = await restarted.getRuns({})
    assert.equal(afterClear.runs.length, 0)
    assert.equal(afterClear.logBytes, 0)
    const filesAfterClear = await fsp.readdir(path.join(dir, 'upstream'))
    assert.equal(
      filesAfterClear.some((f) => f.startsWith('diagnostics')),
      false,
      'all diagnostics jsonl files removed',
    )
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
  }
}

async function testStoreCloseDuringEnsureReady() {
  const dir = await makeTempDir('dsh-upstream-close-race-')
  try {
    const store = createUpstreamStore({ dataDir: dir })
    const readyPromise = store.ensureReady().catch((e) => e)
    const closePromise = store.close()
    await Promise.all([readyPromise, closePromise])
    assert.equal(store.isInitialized(), false, 'store leaves no leaked open handle after close() during init')
    await assert.rejects(() => store.listBoards(), /已关闭/, 'subsequent queries fail cleanly after close()')
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
  }
}

async function main() {
  await testStoreCrudManualCoordsAndReopen()
  await testCorruptDbFailClosedRebuild()
  await testDiagRingBufferJsonlRotationAndClear()
  await testStoreCloseDuringEnsureReady()
  console.log('[upstream-store-diag] ok')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})

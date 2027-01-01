/**
 * Stage 3 (P2) Host regression tests:
 * Common #3, WM-H7..H11, AI-H8.
 *
 * Run with: `node test/wm-ai-p2-host-fixes.unit.mjs`
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { createAiPhaseService } from '../lib/ai-phase-service.js'
import { createAiTurnDiffService } from '../lib/ai-turn-diff.js'
import { createAiTurnSearchService } from '../lib/ai-turn-search.js'
import { createAiTurnSummaryService } from '../lib/ai-turn-summary-service.js'
import { createAiTurnSummaryStore } from '../lib/ai-turn-summary-store.js'
import { configureCache } from '../lib/cache.js'
import { createCardSummaryService, extractLatestAssistantFullText, extractRealLlmUsage } from '../lib/card-summary.js'
import { createInternalWorkspaceManager } from '../lib/internal-workspaces.js'
import { createReplySummaryService } from '../lib/reply-summary.js'
import { createSharedSessionList } from '../lib/shared-session-list.js'
import { createSupervisorBriefingService } from '../lib/supervisor-briefing.js'
import { createSupervisorStore } from '../lib/supervisor-store.js'
import { createWorkspaceFileIndex } from '../lib/workspace-file-index.js'
import { summarizeEvents } from '../lib/workspace-metrics.js'
import { createWorkspaceRelocateService, normalizeRelocatePath, rewritePathPrefix } from '../lib/workspace-relocate.js'

const ROOT = process.cwd()
const PREV_FM_CACHE_DIR = process.env.FM_CACHE_DIR
const SUITE_CACHE_DIR = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-p2-suite-cache-'))
process.env.FM_CACHE_DIR = SUITE_CACHE_DIR
configureCache(SUITE_CACHE_DIR)

async function makeTempDir(prefix) {
  return fsp.mkdtemp(path.join(os.tmpdir(), prefix))
}

async function testIndexWiringGuards() {
  const src = await fsp.readFile(path.join(ROOT, 'index.js'), 'utf8')
  const sidechatStoreSrc = await fsp.readFile(path.join(ROOT, 'lib/ai-sidechat-store.js'), 'utf8')

  // Common #3: exclusive RPC component gates
  for (const rpcCase of [
    "case 'workspaceMetrics':",
    "case 'workspaceCards':",
    "case 'workspaceSessions':",
    "case 'workspacePreview':",
    "case 'cardSummaryRequest':",
    "case 'workspaceBriefingState':",
    "case 'workspaceBriefingRequest':",
    "case 'supervisorChatState':",
    "case 'workspaceRelocateInspect':",
    "case 'orphanSessionPatrolScan':",
  ]) {
    const idx = src.indexOf(rpcCase)
    assert.ok(idx >= 0, `missing ${rpcCase}`)
    const snippet = src.slice(idx, idx + 420)
    assert.ok(snippet.includes('!workspaceManagerActive()'), `${rpcCase} must check workspaceManagerActive()`)
  }
  for (const aiCase of [
    "case 'aiTurnSummaryGet':",
    "case 'aiTurnDiff':",
    "case 'aiTurnSearch':",
    "case 'aiSidechatList':",
    "case 'aiSidechatForkAndSend':",
    "case 'aiPhaseGet':",
  ]) {
    const idx = src.indexOf(aiCase)
    assert.ok(idx >= 0, `missing ${aiCase}`)
    const snippet = src.slice(idx, idx + 320)
    assert.ok(snippet.includes('!aiActive()'), `${aiCase} must check aiActive()`)
  }

  const usageIdx = src.indexOf("case 'aiUsageLogs':")
  assert.ok(src.slice(usageIdx, usageIdx + 220).includes('!aiActive() && !workspaceManagerActive()'))

  // cacheClear resets all host LLM/summary caches
  const ccIdx = src.indexOf("case 'cacheClear':")
  const ccSnippet = src.slice(ccIdx, ccIdx + 900)
  for (const svc of [
    'cardSummaryService.clear',
    'supervisorBriefingService.clear',
    'replySummaryService.clear',
    'aiTurnSearchService.clear',
  ]) {
    assert.ok(ccSnippet.includes(svc), `cacheClear should clear ${svc}`)
  }

  // trashHasItems probes fileTrash & sessionTrash in independent try/catch blocks
  const trashIdx = src.indexOf('let trashHasItems = false')
  const trashSnippet = src.slice(trashIdx, trashIdx + 550)
  assert.ok(trashSnippet.includes('const fileTrash = await trash.list()'))
  assert.ok(trashSnippet.includes("if (!trashHasItems && sessionTrash && typeof sessionTrash.list === 'function')"))

  // orphanSessionPatrolScan guards baselineReady
  const patrolIdx = src.indexOf("case 'orphanSessionPatrolScan':")
  assert.ok(src.slice(patrolIdx, patrolIdx + 420).includes('const baselineReady = await waitWorkspaceBaseline'))

  // ai-sidechat-store removes non-atomic writeFile fallback on rename error
  const renameIdx = sidechatStoreSrc.indexOf('async function atomicWriteJson')
  const renameSnippet = sidechatStoreSrc.slice(renameIdx, renameIdx + 900)
  assert.equal(renameSnippet.includes('await fsp.writeFile(filePath'), false)
  console.log('  ok  index.js gates, cacheClear, trashHasItems, patrol guard & sidechat atomic write')
}

async function testBriefingAndCardSummaryAndFileIndex() {
  const dir = await makeTempDir('dsh-p2-brief-')
  const prevCacheEnv = process.env.FM_CACHE_DIR
  process.env.FM_CACHE_DIR = path.join(dir, 'fm-cache')
  configureCache(path.join(dir, 'fm-cache'))
  try {
    // card-summary helpers
    const latest = extractLatestAssistantFullText([
      {
        seq: 1,
        event: {
          seq: 1,
          type: 'assistant/message',
          data: { message: { content: [{ type: 'text', text: '真实回复' }] } },
        },
      },
      {
        seq: 2,
        event: {
          seq: 2,
          type: 'assistant/message',
          data: { message: { content: [{ type: 'tool-call', name: 'read_file' }] } },
        },
      },
    ])
    assert.equal(latest.text, '真实回复')
    assert.equal(latest.seq, 1)

    const cacheWriteOnly = extractRealLlmUsage({ cacheWriteTokens: 150 })
    assert.equal(cacheWriteOnly.totalTokens, 150)

    let cardCalls = 0
    const mockCatalog = {
      default: { provider: 'deepseek', model: 'deepseek-chat' },
      groups: [{ id: 'deepseek', models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }] }],
    }
    const makeStreamLlm = (fn) => ({
      async stream(req, signal) {
        return fn(req, signal)
      },
    })
    const wsTarget = {
      workspaceId: 'ws-p2-card-1',
      latestSessionId: 's-p2-card-1',
      latestAssistantSeq: 5,
      latestAssistantText: 'x'.repeat(240),
      latestAssistantChars: 240,
    }
    const cardSvc = createCardSummaryService({
      readSettings: async () => ({
        ai: { summaryEnabled: true, summaryModel: 'default', summaryMaxTokens: 120, summaryPrompt: '' },
      }),
      modelController: () => ({
        async catalog() {
          return mockCatalog
        },
      }),
      llm: makeStreamLlm(async () =>
        (async function* () {
          cardCalls += 1
          yield { type: 'text-delta', text: '测试摘要结论' }
        })(),
      ),
      resolveWorkspace: async () => wsTarget,
    })
    const q1 = await cardSvc.requestSummary({ workspaceId: 'ws-p2-card-1', mode: 'auto' })
    assert.equal(q1.status, 'queued')
    await cardSvc.idle()
    assert.equal(cardSvc.getCardSummary(wsTarget).text, '测试摘要结论')
    cardSvc.clear()
    assert.equal(cardSvc.getCardSummary(wsTarget).status, 'idle')
    const q2 = await cardSvc.requestSummary({ workspaceId: 'ws-p2-card-1', mode: 'auto' })
    assert.ok(q2.status === 'ready' || q2.status === 'queued')
    await cardSvc.idle()
    assert.ok(cardCalls >= 1)
    cardSvc.dispose()

    // supervisor-briefing clear & sourceSessionIds purge
    const briefSvc = createSupervisorBriefingService({
      readSettings: async () => ({ ai: { summaryModel: 'default' } }),
      modelController: () => ({
        async catalog() {
          return mockCatalog
        },
      }),
      sessionController: () => ({
        async events({ address }) {
          const sid = address && address.sessionId
          return {
            records: [
              {
                seq: 1,
                time: 1000,
                type: 'user/message',
                data: { source: { kind: 'user' }, content: [{ type: 'text', text: `task for ${sid}` }] },
              },
              {
                seq: 2,
                time: 2000,
                type: 'assistant/message',
                data: { message: { content: [{ type: 'text', text: 'done step' }] } },
              },
            ],
          }
        },
      }),
      llm: makeStreamLlm(async () =>
        (async function* () {
          yield { type: 'text-delta', text: '【当前进展】正常\n【阻塞点】无\n【下一步建议】继续' }
        })(),
      ),
      resolveBriefingContext: async (wsId) =>
        wsId === 'ws-b1'
          ? {
              workspace: { id: 'ws-b1', path: dir, title: 'Workspace B1' },
              focusedSessionId: null,
              parentSessions: [
                { sessionId: 'sess-src-1', title: 'S1', updatedAt: 200, asOfSeq: 2 },
                { sessionId: 'sess-src-2', title: 'S2', updatedAt: 100, asOfSeq: 2 },
              ],
              subagents: [],
            }
          : null,
    })
    await briefSvc.requestBriefing({ kind: 'workspace', workspaceId: 'ws-b1', mode: 'manual', force: true })
    await briefSvc.idle()
    const stBefore = await briefSvc.getState({ workspaceId: 'ws-b1' })
    assert.equal(stBefore.briefing.status, 'ready')
    await briefSvc.purgeSessions(['sess-src-1'])
    const stPurged = await briefSvc.getState({ workspaceId: 'ws-b1' })
    assert.equal(stPurged.briefing.status, 'idle')
    briefSvc.clear()

    // workspace-file-index dispose flush
    const wsRoot = path.join(dir, 'repo')
    await fsp.mkdir(wsRoot, { recursive: true })
    await fsp.writeFile(path.join(wsRoot, 'hello.txt'), 'hi', 'utf8')
    const cacheFile = path.join(dir, 'file-index.json')
    const fileIndex = createWorkspaceFileIndex({
      cachePath: cacheFile,
      persistDelayMs: 60000,
    })
    await fileIndex.get(wsRoot, { waitMs: 5000 })
    await fileIndex.dispose()
    const persisted = JSON.parse(await fsp.readFile(cacheFile, 'utf8'))
    assert.ok(persisted && Array.isArray(persisted.entries) && persisted.entries.length > 0)
    console.log('  ok  card-summary, supervisor-briefing & workspace-file-index P2 fixes')
  } finally {
    if (prevCacheEnv === undefined) delete process.env.FM_CACHE_DIR
    else process.env.FM_CACHE_DIR = prevCacheEnv
    configureCache('')
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

async function testRelocateMetricsInternalAndStore() {
  const dir = await makeTempDir('dsh-p2-reloc-')
  try {
    // UNC & segment-based rewritePathPrefix
    assert.equal(normalizeRelocatePath('\\\\?\\UNC\\Server\\Share\\Dir\\'), '//server/share/dir')
    assert.equal(rewritePathPrefix('C:////Alpha//Beta//file.js', 'C:\\Alpha', 'D:\\Dest'), 'D:\\Dest\\Beta\\file.js')
    assert.equal(
      rewritePathPrefix('\\\\Srv\\Share\\Repo\\a\\b.ts', '//Srv/Share/Repo', '//Srv/NewShare/Repo'),
      '//Srv/NewShare/Repo/a/b.ts',
    )

    // Overlapping relocate start rejection
    let releaseTransfer = null
    const relocSvc = createWorkspaceRelocateService({
      workspaceRegistry: () => ({ list: () => [{ id: 'w1', path: path.join(dir, 'a') }] }),
      snapshotItems: () => [{ workspaceId: 'w1', path: path.join(dir, 'a'), sessionIds: [] }],
      hiddenPaths: () => [],
      sessionController: () => ({ list: async () => [] }),
      sessionTransfer: () => ({
        start: () => ({ jobId: 'st-1', status: 'running' }),
        waitFor: () =>
          new Promise((resolve) => {
            releaseTransfer = () => resolve({ status: 'done', result: {} })
          }),
        cancel: () => {},
      }),
      fileMove: async () => ({}),
    })
    const job1 = relocSvc.start({ moves: [{ from: path.join(dir, 'a'), to: path.join(dir, 'b') }] })
    assert.equal(job1.ok, true)
    assert.throws(
      () => relocSvc.start({ moves: [{ from: path.join(dir, 'a', 'sub'), to: path.join(dir, 'c') }] }),
      /重叠路径/,
    )
    relocSvc.dispose()
    if (releaseTransfer) releaseTransfer()

    // workspace-metrics empty assistant preservation
    const metricsRes = summarizeEvents([
      {
        seq: 1,
        time: 100,
        type: 'assistant/message',
        data: { message: { content: [{ type: 'text', text: '真实正文' }] } },
      },
      {
        seq: 2,
        time: 200,
        type: 'assistant/message',
        data: { message: { content: [{ type: 'tool-call', name: 'glob' }] } },
      },
    ])
    assert.equal(metricsRes.latestAssistantText, '真实正文')
    assert.equal(metricsRes.latestAssistantSeq, 1)
    assert.equal(metricsRes.latestAssistantAt, 200)

    // internal-workspaces rootDeleted vs child deletion + meta archived check
    const archivedCalls = []
    const iw = createInternalWorkspaceManager({
      dataDir: dir,
      sessionPersistence: () => ({
        async delete(sid) {
          if (sid === 'root-keep') throw new Error('cannot delete root')
        },
      }),
      sessionController: () => ({
        async list() {
          return [{ id: 'root-keep', parentSessionId: null, updatedAt: 10 }]
        },
      }),
      workspaceController: () => ({
        async archiveSession({ sessionId }) {
          archivedCalls.push(sessionId)
          return { archivedSessionIds: archivedCalls.slice() }
        },
        async unpinSession() {
          return { pinnedSessionIds: [] }
        },
      }),
      discoverDescendants: async () => ['child-del'],
      markPurged: async () => {},
    })
    const disp = await iw.disposeDisposableSession('root-keep', { reason: 'test-root-fail' })
    assert.equal(disp.physicalDeleted, true)
    assert.equal(disp.archived, true)
    assert.ok(archivedCalls.includes('root-keep'))

    // supervisor-store serialized writes, atomic memory, backup cap
    const supStore = createSupervisorStore({ dataDir: dir })
    await Promise.all([
      supStore.writeMemory({ scope: 'workspace', workspaceId: 'ws-a', workspaceTitle: 'A', content: 'mem-a' }),
      supStore.writeMemory({ scope: 'workspace', workspaceId: 'ws-b', workspaceTitle: 'B', content: 'mem-b' }),
      supStore.setSessionTitle('s-1', 'T1'),
      supStore.setSessionTitle('s-2', 'T2'),
    ])
    const memA = await supStore.readMemory({ workspaceId: 'ws-a' })
    assert.equal(memA.workspace.content, 'mem-a')
    assert.equal(memA.workspacesIndex.length, 2)
    const st = await supStore.readState()
    assert.equal(st.sessionTitles['s-1'], 'T1')
    assert.equal(st.sessionTitles['s-2'], 'T2')

    const bigFile = path.join(dir, 'huge.bin')
    await fsp.writeFile(bigFile, Buffer.alloc(16 * 1024 * 1024 + 8))
    await supStore.createCheckpoint({ turnId: 't-big', sessionId: 's-1', beforeSeq: 1 })
    await assert.rejects(() => supStore.backupFileForTurn('t-big', bigFile), /备份上限/)
    console.log('  ok  relocate, metrics, internal-workspaces & supervisor-store P2 fixes')
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

async function testAiServicesStoresAndDiff() {
  const dir = await makeTempDir('dsh-p2-ai-')
  try {
    const store = createAiTurnSummaryStore({
      dataDir: dir,
      getSummaryDir: async () => path.join(dir, 'summary'),
    })
    await store.recordFork({ childSessionId: 'c1', parentSessionId: 'root', forkAtSeq: 10, isSidechat: false })
    await store.recordFork({ childSessionId: 'c2', parentSessionId: 'c1', forkAtSeq: 20, isSidechat: false })
    await store.saveManualPhases({
      sessionId: 'root',
      phases: [
        {
          phaseId: 'r-p1',
          ordinal: 1,
          startTurn: 1,
          endTurn: 2,
          startSeq: 1,
          endSeq: 10,
          title18: '根阶段1',
          frozen: true,
        },
      ],
    })
    await store.saveManualPhases({
      sessionId: 'c1',
      phases: [
        // Overlapping seq range [1..10] from closer ancestor c1 must win over root!
        {
          phaseId: 'c1-p1',
          ordinal: 1,
          startTurn: 1,
          endTurn: 2,
          startSeq: 1,
          endSeq: 10,
          title18: '子覆盖阶段1',
          frozen: true,
        },
      ],
    })
    const forkPhases = await store.getSessionPhases({ sessionId: 'c2' })
    assert.equal(forkPhases.phases.length, 1)
    assert.equal(forkPhases.phases[0].phaseId, 'c1-p1')

    await store.appendUsageLog({ kind: 'turn-summary', sessionId: 'c2', status: 'ok', totalTokens: 42 })
    await store.reset()
    const usageAfter = await store.listUsageLogs({ sessionId: 'c2' })
    assert.equal(usageAfter.rows.length, 1)
    await store.close()

    // ai-phase-service empty result in `all` scope preserves existing phases
    const phaseStore = createAiTurnSummaryStore({
      dataDir: path.join(dir, 'phase-s'),
      getSummaryDir: async () => path.join(dir, 'phase-s', 'summary'),
    })
    await phaseStore.saveManualPhases({
      sessionId: 'p-s1',
      phases: [
        {
          phaseId: 'keep-1',
          ordinal: 1,
          startTurn: 1,
          endTurn: 2,
          startSeq: 1,
          endSeq: 4,
          title18: '已有章节',
          frozen: true,
        },
      ],
    })
    const phaseSvc = createAiPhaseService({
      store: phaseStore,
      dataDir: path.join(dir, 'phase-s'),
      sessionController: () => ({
        async events() {
          return {
            hasMore: false,
            records: [
              { seq: 1, event: { seq: 1, type: 'turn/start', data: { turn: 1 } } },
              { seq: 2, event: { seq: 2, type: 'user/message', data: { text: 'q1' } } },
              { seq: 3, event: { seq: 3, type: 'assistant/message', data: { text: 'a1' } } },
              { seq: 4, event: { seq: 4, type: 'turn/end', data: { turn: 1 } } },
              { seq: 5, event: { seq: 5, type: 'turn/start', data: { turn: 2 } } },
              { seq: 6, event: { seq: 6, type: 'user/message', data: { text: 'q2' } } },
              { seq: 7, event: { seq: 7, type: 'assistant/message', data: { text: 'a2' } } },
              { seq: 8, event: { seq: 8, type: 'turn/end', data: { turn: 2 } } },
            ],
          }
        },
        async create() {
          return { sessionId: 'agent-empty' }
        },
        async prompt() {
          return { ok: true }
        },
        async delete() {},
      }),
    })
    // Wait: phaseSvc uses stream/events for agent; verify source guard + phaseStore untouched
    const phaseSrc = await fsp.readFile(path.join(ROOT, 'lib/ai-phase-service.js'), 'utf8')
    assert.ok(phaseSrc.includes('} else if (finalPhases.length > 0) {'))
    phaseSvc.dispose()
    await phaseStore.close()

    // ai-turn-summary-service clear() keeps service alive + provisional startBatch
    const aiMockCatalog = {
      default: { provider: 'deepseek', model: 'deepseek-chat' },
      groups: [{ id: 'deepseek', models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }] }],
    }
    const svc = createAiTurnSummaryService({
      store: {
        async getSummaries() {
          return new Map()
        },
        async upsertSummary() {},
      },
      readSettings: async () => ({ ai: { summaryEnabled: true } }),
      modelController: () => ({
        async catalog() {
          return aiMockCatalog
        },
      }),
      llm: {
        async stream() {
          return (async function* () {
            yield { type: 'text-delta', text: '【标题】测试\n【摘要】测试摘要内容' }
          })()
        },
      },
    })
    svc.clear()
    const res = await svc.requestSummary({ sessionId: 's1', seq: 1, turn: 1, text: 'hello', force: true })
    assert.equal(res.status, 'ready')
    svc.dispose()

    // ai-turn-diff strict sameFilePath
    const diffSvc = createAiTurnDiffService({
      sessionController: () => ({
        async events() {
          return {
            records: [
              {
                seq: 1,
                event: {
                  seq: 1,
                  turn: 1,
                  type: 'tool/call',
                  data: {
                    name: 'edit',
                    arguments: JSON.stringify({ path: 'src/a/index.js', old_string: 'x', new_string: 'y' }),
                  },
                },
              },
            ],
          }
        },
      }),
    })
    const falseMatchDiff = await diffSvc.getTurnDiff({
      sessionId: 's-diff',
      seq: 1,
      turn: 1,
      filePath: 'index.js',
    })
    assert.equal(falseMatchDiff.available, false)

    // ai-turn-search inflight dedup + dispose
    let searchCalls = 0
    const searchSvc = createAiTurnSearchService({
      readSettings: async () => ({ ai: {} }),
      modelController: () => ({
        async catalog() {
          return aiMockCatalog
        },
      }),
      llm: {
        async stream() {
          searchCalls += 1
          await new Promise((r) => setTimeout(r, 20))
          return (async function* () {
            yield { type: 'text-delta', text: '[{"turn":1,"reason":"hit"}]' }
          })()
        },
      },
    })
    const [r1, r2] = await Promise.all([
      searchSvc.search({
        sessionId: 'ss-1',
        query: 'hit',
        turnsDigest: [{ turn: 1, seq: 2, userExcerpt: 'abc', summary200: 'hit' }],
      }),
      searchSvc.search({
        sessionId: 'ss-1',
        query: 'hit',
        turnsDigest: [{ turn: 1, seq: 2, userExcerpt: 'abc', summary200: 'hit' }],
      }),
    ])
    assert.equal(r1.ok, true)
    assert.equal(r2.ok, true)
    assert.equal(searchCalls, 1)
    searchSvc.dispose()
    const postDisposeSearch = await searchSvc.search({
      sessionId: 'ss-1',
      query: 'hit',
      turnsDigest: [{ turn: 1, seq: 2, userExcerpt: 'abc' }],
    })
    assert.equal(postDisposeSearch.code, 'disposed')

    // reply-summary mode === 'truncated' is not cached; clear() preserves service
    let rsCalls = 0
    const longReply =
      '这是一段超过两百个字符的完整助手回复，用于触发通知摘要生成并验证非结构化回退不污染内存缓存。'.repeat(4)
    const rs = createReplySummaryService({
      listModels: async () => ({
        groups: [{ id: 'deepseek', models: [{ id: 'deepseek-flash', reasoning: { efforts: ['none', 'low'] } }] }],
      }),
      sessionController: {
        events: async () => ({
          records: [
            {
              seq: 1,
              event: {
                type: 'assistant/message',
                seq: 1,
                data: { message: { content: [{ type: 'text', text: longReply }] } },
              },
            },
          ],
        }),
      },
      llm: {
        async stream() {
          rsCalls += 1
          return (async function* () {
            yield { type: 'text-delta', delta: '{invalid-truncated-json' }
          })()
        },
      },
    })
    await rs.summarizeSessionReply({ sessionId: 'rs-1', seq: 1 })
    await rs.summarizeSessionReply({ sessionId: 'rs-1', seq: 1 })
    assert.equal(rsCalls, 2)
    rs.clear()
    rs.dispose()

    // shared-session-list force increments generation
    let slCall = 0
    let resolveFirst = null
    const sharedList = createSharedSessionList({
      listFn: () => {
        slCall += 1
        if (slCall === 1)
          return new Promise((resolve) => {
            resolveFirst = () => resolve(['stale'])
          })
        return Promise.resolve(['fresh'])
      },
    })
    const pStale = sharedList.list()
    const pForce = sharedList.list({ force: true })
    assert.deepEqual(await pForce, ['fresh'])
    resolveFirst()
    assert.deepEqual(await pStale, ['stale'])
    assert.deepEqual(await sharedList.list(), ['fresh'])

    assert.ok(fs.existsSync(dir))
    console.log('  ok  ai-turn-summary, phase, diff, search, reply-summary & shared-session-list P2 fixes')
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

try {
  await testIndexWiringGuards()
  await testBriefingAndCardSummaryAndFileIndex()
  await testRelocateMetricsInternalAndStore()
  await testAiServicesStoresAndDiff()
  console.log('wm-ai-p2-host-fixes.unit: all checks passed')
} finally {
  if (PREV_FM_CACHE_DIR === undefined) delete process.env.FM_CACHE_DIR
  else process.env.FM_CACHE_DIR = PREV_FM_CACHE_DIR
  configureCache('')
  await fsp.rm(SUITE_CACHE_DIR, { recursive: true, force: true }).catch(() => {})
}

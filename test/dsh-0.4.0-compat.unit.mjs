/**
 * Contract & compatibility unit suite for DeepSeek Harness 0.4.0+.
 *
 * Covers every verified Host/Client contract without requiring a live DSH Host:
 * 1. P0 Workspace Environment model (`readWorkspacePath` via `registry.environments.mainDirectory`,
 *    no `Workspace.path` on `WorkspaceEntity`) + `WORKSPACE_SESSION_OWNED` exclusive-owner
 *    detachment/rollback in `internal-workspaces.js`.
 * 2. P0 Sidechat 方案 A: optional official `ctx.sidechat.fork`, core DSH 0.4.0
 *    `sessionController.forkSession` (`origin: 'side'`, `latest-started`, inbox/todos/plan/goal
 *    cleanup, no `temp` isolation), and branch-promote via `sessionController.fork`.
 * 3. P0 `ctx.modelController.catalog()` (strict DSH 0.4.0+ without legacy `modelCatalog` fallback).
 * 4. P1 WebServer routes: all 13 registrations declare `auth: 'required'` and enforce
 *    DSH 0.4.0+ owner-only `peer` (401 on missing peer, 403 on non-owner peer).
 * 5. P1 `debug-web-url` resolver (`remoteConnection.loginUrl()` -> `webserver/entry-url` -> bare origin).
 * 6. P1 Client Cordis colon service keys (`uiSession:sessionStatus`, `remote:session`).
 * 7. P2 `openPathViaHost` (`desktopFiles.open({ path, action }, signal)` only),
 *    `SessionSummary.origin`, CUA pending cards / `autoReject` / `countdown` / `cua-first-use`,
 *    and renamed/added native tools.
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import {
  attachSessionExclusive,
  buildSessionAddress,
  extractEnvironmentMainDir,
  hasHostModelCatalog,
  normalizeSessionOrigin,
  openPathViaHost,
  readHostModelCatalog,
  readWorkspacePath,
  resolveDebugWebUrl,
  selectSessionLocalModel,
} from '../lib/host-compat.js'
import { createDiagnostics } from '../src/plugin/diagnostics.js'
import { createInternalWorkspaceManager } from '../lib/internal-workspaces.js'
import { createAiSidechatStore, createAiSidechatService } from '../lib/ai-sidechat-store.js'
import {
  BUNDLE_ROUTE_PREFIX,
  CHUNK_NAMES,
  createHttpRoutes,
  HELD_BLOB_ROUTE,
  PDF_ROUTE,
  RPC_ROUTE,
  SESSION_UPLOAD_ROUTE,
  UPLOAD_ROUTE,
  WALLPAPER_ROUTE,
} from '../lib/http-routes.js'
import {
  buildWorkspaceSessions,
  isSideConversationSession,
  isSubagentSession as isMetricsSubagentSession,
  normalizeSessionSummary,
  scopeSessionRows,
} from '../lib/workspace-metrics.js'
import { createOrphanSessionPatrol } from '../lib/orphan-session-patrol.js'
import { createCardSummaryService } from '../lib/card-summary.js'
import { createReplySummaryService } from '../lib/reply-summary.js'
import { createSupervisorBriefingService } from '../lib/supervisor-briefing.js'
import { createAiTurnSummaryService, computeTurnAnswerHash } from '../lib/ai-turn-summary-service.js'
import { createAiTurnSummaryStore } from '../lib/ai-turn-summary-store.js'
import { createWorkspaceScheduleService } from '../lib/workspace-schedule-service.js'
import { createAiTurnSearchService } from '../lib/ai-turn-search.js'
import { createPrismService } from '../lib/prism-service.js'
import { mergePendingInboxItems, readNativePendingSource } from '../src/core/pending-inbox.js'
import { isSubagentSession as isWmSubagentSession } from '../src/supervisor/workspace-manager-model.js'
import { GLYPH_EXPORT_BASES, toolGlyph } from '../src/ai/dsh-primitives.js'
import { toolRowModel } from '../src/ai/native-rows.js'
import {
  createInteractiveCard,
  createNativePendingCard,
  isCuaFirstUseQuestion,
  matchApprovalIntentQuestion,
} from '../src/ai/interactive-card.js'
import { extractPendingDetail, extractPendingTitle, summarizeAiOutcome } from '../src/ai/interaction-history.js'
import { openDirectFollow } from '../src/ai/direct.js'
import { createPolling } from '../src/ai/polling.js'
import { createConversationReducer } from '../src/ai/conversation.js'
import { groupTurnProcesses, TURN_PROCESS_KIND } from '../src/ai/turn-fold.js'
import { createTurnSummaryClient } from '../src/ai/turn-summary-client.js'
import { emptyAiState } from '../src/windows/panel-state.js'
import { createPanelRuntime } from '../src/windows/panel-runtime.js'
import { readFile } from 'node:fs/promises'

let passed = 0
async function test(name, fn) {
  await fn()
  passed += 1
  console.log(`  ✓ ${name}`)
}

function fakeResponse() {
  return {
    status: null,
    headers: {},
    body: '',
    writeHead(status, headers) {
      this.status = status
      this.headers = headers || {}
    },
    end(chunk = '') {
      this.body += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk || '')
    },
  }
}

function fakeRequest({ method = 'POST', url = RPC_ROUTE, headers = {}, chunks = [] } = {}) {
  return {
    method,
    url,
    headers,
    async *[Symbol.asyncIterator]() {
      for (const c of chunks) yield c
    },
  }
}

const SAMPLE_CATALOG = {
  default: { provider: 'deepseek-account', model: 'deepseek-v4-flash', reasoningEffort: 'low' },
  routableProviders: ['deepseek-account'],
  groups: [
    {
      id: 'deepseek-account',
      name: 'DeepSeek',
      models: [
        {
          id: 'deepseek-v4-flash',
          name: 'DeepSeek V4 Flash',
          reasoning: { efforts: [{ id: 'low', name: 'Low' }], defaultEffort: 'low' },
        },
      ],
    },
  ],
  failures: [],
}

function fakeStreamLlm(replyText) {
  const calls = []
  return {
    calls,
    stream(req) {
      calls.push(req)
      return (async function* () {
        yield { type: 'text-delta', text: replyText }
        yield { type: 'finish', usage: { input: 10, output: 5 } }
      })()
    },
  }
}

console.log('test/dsh-0.4.0-compat.unit.mjs')

// ---------------------------------------------------------------------------
// 1. P0: Model catalog (DSH 0.4.0+ `modelController.catalog()` only)
// ---------------------------------------------------------------------------

await test('readHostModelCatalog reads modelController.catalog() and ignores legacy sessionController.modelCatalog()', async () => {
  let mcCalls = 0
  let scCalls = 0
  const mc = {
    async catalog() {
      mcCalls += 1
      return SAMPLE_CATALOG
    },
  }
  const scLegacy = {
    async modelCatalog() {
      scCalls += 1
      return { groups: [] }
    },
  }
  assert.equal(hasHostModelCatalog({ modelController: () => mc }), true)
  const cat = await readHostModelCatalog({ modelController: () => mc, sessionController: () => scLegacy })
  assert.deepEqual(cat, SAMPLE_CATALOG)
  assert.equal(mcCalls, 1)
  assert.equal(scCalls, 0)

  // Legacy sessionController.modelCatalog alone is no longer consulted on DSH 0.4.0+.
  assert.equal(hasHostModelCatalog({ modelController: null, sessionController: () => scLegacy }), false)
  assert.equal(await readHostModelCatalog({ modelController: null, sessionController: () => scLegacy }), null)
  assert.equal(scCalls, 0)
})

await test('readHostModelCatalog returns null when neither service exists and propagates errors', async () => {
  assert.equal(hasHostModelCatalog({ modelController: null, sessionController: {} }), false)
  assert.equal(await readHostModelCatalog({ modelController: null, sessionController: {} }), null)
  await assert.rejects(
    readHostModelCatalog({
      modelController: {
        async catalog() {
          throw new Error('models/unavailable')
        },
      },
      sessionController: {},
    }),
    /models\/unavailable/,
  )
})

await test('Host AI services resolve model catalog via modelController when sessionController.modelCatalog is absent', async () => {
  const mc = {
    calls: 0,
    async catalog() {
      this.calls += 1
      return SAMPLE_CATALOG
    },
  }
  // DSH 0.3.0 SessionController without `modelCatalog`.
  const sc030 = {
    async events() {
      return {
        records: [
          {
            seq: 1,
            type: 'user/message',
            data: { message: { role: 'user', content: [{ type: 'text', text: '请帮我分析一下代码结构' }] } },
          },
          {
            seq: 2,
            type: 'assistant/message',
            data: {
              message: {
                role: 'assistant',
                content: [
                  {
                    type: 'text',
                    text: '这是一段超过两百字的详细回复。'.repeat(18),
                  },
                ],
              },
            },
          },
        ],
      }
    },
  }

  // 1) reply-summary
  const replyLlm = fakeStreamLlm('{"headline":"已分析结构","details":["核心模块清晰"],"status":"done"}')
  const replySvc = createReplySummaryService({
    llm: () => replyLlm,
    modelController: () => mc,
    sessionController: () => sc030,
    readSettings: async () => ({
      ai: { summaryModel: '' },
    }),
    notificationStore: {
      async getSettings() {
        return { aiReplySummaryEnabled: true, storeAiReplies: false }
      },
    },
  })
  const replyRes = await replySvc.summarizeSessionReply({
    sessionId: 'session-1',
    overrideReplyText: '这是一段超过六十个字的长回复，用于验证 reply-summary 走 modelController 获取模型目录。'.repeat(
      3,
    ),
    seq: 2,
  })
  assert.equal(replyRes.ok, true)
  assert.equal(replyRes.record.mode, 'llm')
  assert.equal(replyRes.record.headline, '已分析结构')
  assert.equal(replyLlm.calls[0].model, 'deepseek-v4-flash')

  // 2) ai-turn-search
  const searchLlm = fakeStreamLlm('{"matches":[{"turn":1,"reason":"讨论了代码结构"}]}')
  const searchSvc = createAiTurnSearchService({
    llm: () => searchLlm,
    modelController: () => mc,
    sessionController: () => sc030,
    readSettings: async () => ({ ai: { summaryModel: '' } }),
  })
  const searchRes = await searchSvc.search({
    sessionId: 'session-1',
    query: '代码结构',
    turnsDigest: [{ turn: 1, seq: 1, user: '分析代码结构', summary: '解释了核心分层' }],
  })
  assert.equal(searchRes.ok, true)
  assert.equal(searchRes.matches.length, 1)
  assert.equal(searchLlm.calls[0].model, 'deepseek-v4-flash')

  // 3) ai-turn-summary-service
  const turnLlm = fakeStreamLlm('结构梳理完成。\n完成了核心分层梳理并列出改进点。')
  const fakeTurnStore = {
    async getSummaries() {
      return new Map()
    },
    async upsertSummary() {},
    async appendUsageLog() {},
  }
  const turnSvc = createAiTurnSummaryService({
    store: fakeTurnStore,
    llm: () => turnLlm,
    modelController: () => mc,
    sessionController: () => sc030,
    readSettings: async () => ({ ai: { summaryModel: '' } }),
  })
  const turnRes = await turnSvc.requestSummary({
    sessionId: 'session-1',
    seq: 2,
    turn: 1,
    text: '这是一段超过四百字的长回复。'.repeat(35),
    force: true,
  })
  assert.equal(turnRes.status, 'ready')
  assert.equal(turnRes.summary.title22, '结构梳理完成')
  assert.equal(turnLlm.calls[0].model, 'deepseek-v4-flash')

  // 4) card-summary
  const cardLlm = fakeStreamLlm('完成了代码结构分析。')
  const cardWsInfo = {
    workspaceId: 'ws-1',
    latestSessionId: 'session-1',
    latestAssistantSeq: 2,
    latestAssistantChars: 260,
    latestAssistantText: '这是一段超过两百字的详细回复。'.repeat(18),
  }
  const cardSvc = createCardSummaryService({
    llm: () => cardLlm,
    modelController: () => mc,
    sessionController: () => sc030,
    readSettings: async () => ({ ai: { summaryModel: '', summaryEnabled: true } }),
    readSummary: async () => null,
    writeSummary: async () => {},
    listSummaries: async () => [],
    deleteSummary: async () => {},
    resolveWorkspace: () => cardWsInfo,
  })
  const cardQueue = await cardSvc.requestSummary({ workspaceId: 'ws-1', mode: 'manual' })
  assert.ok(
    cardQueue.status === 'queued' || cardQueue.status === 'pending' || cardQueue.status === 'ready',
    cardQueue.status,
  )
  await cardSvc.idle()
  const cardEntry = cardSvc.getCardSummary(cardWsInfo)
  assert.equal(cardEntry.status, 'ready')
  assert.equal(cardLlm.calls[0].model, 'deepseek-v4-flash')

  // 5) supervisor-briefing
  const briefLlm = fakeStreamLlm('【近期主线】代码重构\n【已达成】完成分析\n【待继续】补单测')
  const briefSvc = createSupervisorBriefingService({
    llm: () => briefLlm,
    modelController: () => mc,
    sessionController: () => sc030,
    readSettings: async () => ({ ai: { summaryModel: '' } }),
    readBriefing: async () => null,
    writeBriefing: async () => {},
    listBriefings: async () => [],
    deleteBriefing: async () => {},
    resolveBriefingContext: async () => ({
      workspace: { id: 'ws-1', title: 'Demo', path: 'D:\\repo' },
      focusedSessionId: 'session-1',
      parentSessions: [{ sessionId: 'session-1', title: '主会话', updatedAt: 100 }],
      subagents: [],
    }),
  })
  const briefQueue = await briefSvc.requestBriefing({ workspaceId: 'ws-1', mode: 'manual', force: true })
  assert.ok(
    briefQueue.status === 'queued' || briefQueue.status === 'pending' || briefQueue.status === 'ready',
    briefQueue.status,
  )
  await briefSvc.idle()
  assert.equal(briefLlm.calls[0].model, 'deepseek-v4-flash')

  // 6) prism-service diagnostics without sessionController.modelCatalog
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'pinocchio-compat-prism-'))
  try {
    const prismSvc = createPrismService({
      dataDir: tmpDir,
      llm: () => fakeStreamLlm('{}'),
      modelController: () => mc,
      sessionController: () => ({
        create: async () => {},
        prompt: async () => {},
        state: async () => ({}),
        events: async () => ({ records: [] }),
      }),
      readSettings: async () => ({ ai: { summaryModel: '' } }),
      isActive: () => true,
    })
    const probe = await prismSvc.updateConfig({ op: 'probeDiagnostics' })
    assert.equal(probe.env.capabilities.modelController, true)
    assert.equal(probe.env.defaultModelSpec.model, 'deepseek-v4-flash')
    const modelCheck = probe.checks.find((c) => c.id === 'model-spec')
    assert.equal(modelCheck.status, 'ok')
    await prismSvc.dispose()
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }

  assert.ok(mc.calls >= 6, `expected modelController.catalog() to be called by every service, got ${mc.calls}`)
})

// ---------------------------------------------------------------------------
// 2. P1: WebServer routes (`auth: 'required'`, owner peer check, 0.2.2 fallback)
// ---------------------------------------------------------------------------

await test('http-routes declares auth:"required" on all 13 routes and enforces owner-only on 0.3.0 peers', async () => {
  const registered = []
  const logs = []
  const http = createHttpRoutes({
    appendLog: (r) => logs.push(r),
    handle: async (action) => ({ echoed: action }),
    resolveWallpaper: async () => {
      throw Object.assign(new Error('missing'), { code: 'ENOENT' })
    },
    resolveHeldBlob: async () => {
      throw Object.assign(new Error('missing'), { code: 'ENOENT' })
    },
    uploadSessionStream: async () => ({ id: 'att-1' }),
  })
  const ctx = {
    get(name) {
      if (name === 'connection') return {} // DSH 0.3.0: no requestRejection
      return null
    },
    webServer: {
      register(route) {
        registered.push(route)
        return () => {}
      },
    },
  }
  const dispose = http.register(ctx)
  try {
    assert.equal(registered.length, 6 + CHUNK_NAMES.length)
    for (const route of registered) {
      assert.equal(route.auth, 'required', `route ${route.path} must declare auth: 'required'`)
    }

    const byPath = new Map(registered.map((r) => [r.path, r]))
    const ownerPeer = { principal: { kind: 'owner', id: 'owner-1' } }
    const guestPeer = { principal: { kind: 'guest', id: 'guest-1' } }

    const testCases = [
      {
        route: byPath.get(RPC_ROUTE),
        req: () => fakeRequest({ method: 'POST', url: RPC_ROUTE, chunks: ['{"action":"ping"}'] }),
        ownerStatus: 200,
      },
      { route: byPath.get(PDF_ROUTE), req: () => fakeRequest({ method: 'HEAD', url: PDF_ROUTE }), ownerStatus: 400 },
      {
        route: byPath.get(WALLPAPER_ROUTE),
        req: () => fakeRequest({ method: 'HEAD', url: WALLPAPER_ROUTE + '?id=x' }),
        ownerStatus: 404,
      },
      {
        route: byPath.get(UPLOAD_ROUTE),
        req: () => fakeRequest({ method: 'GET', url: UPLOAD_ROUTE }),
        ownerStatus: 405,
      },
      {
        route: byPath.get(HELD_BLOB_ROUTE),
        req: () => fakeRequest({ method: 'HEAD', url: HELD_BLOB_ROUTE + '?id=x' }),
        ownerStatus: 404,
      },
      {
        route: byPath.get(SESSION_UPLOAD_ROUTE),
        req: () => fakeRequest({ method: 'GET', url: SESSION_UPLOAD_ROUTE }),
        ownerStatus: 405,
      },
      {
        route: byPath.get(BUNDLE_ROUTE_PREFIX + CHUNK_NAMES[0] + '.js'),
        req: () => fakeRequest({ method: 'POST', url: BUNDLE_ROUTE_PREFIX + CHUNK_NAMES[0] + '.js' }),
        ownerStatus: 405,
      },
    ]

    for (const tc of testCases) {
      // Non-owner peer (e.g. LiveShare viewer) MUST be rejected with 403 before route logic runs.
      const resGuest = fakeResponse()
      await tc.route.handler(tc.req(), resGuest, guestPeer)
      assert.equal(resGuest.status, 403, `guest peer must be rejected on ${tc.route.path}`)

      // Null peer (unauthenticated) MUST be rejected with 401.
      const resNull = fakeResponse()
      await tc.route.handler(tc.req(), resNull, null)
      assert.equal(resNull.status, 401, `null peer must be rejected with 401 on ${tc.route.path}`)

      // Owner peer passes auth and reaches normal handler logic.
      const resOwner = fakeResponse()
      await tc.route.handler(tc.req(), resOwner, ownerPeer)
      assert.equal(resOwner.status, tc.ownerStatus, `owner peer must pass auth on ${tc.route.path}`)
    }
  } finally {
    dispose()
  }
})

await test('http-routes strictly rejects missing peer with 401 on DSH 0.4.0+ without calling legacy connection.requestRejection', async () => {
  const registered = []
  let legacyCalled = false
  const http = createHttpRoutes({
    appendLog: () => {},
    handle: async () => ({ ok: true }),
  })
  const ctx = {
    get(name) {
      if (name === 'connection') {
        return {
          requestRejection() {
            legacyCalled = true
            return null
          },
        }
      }
      return null
    },
    webServer: {
      register(route) {
        registered.push(route)
        return () => {}
      },
    },
  }
  const dispose = http.register(ctx)
  try {
    const rpc = registered.find((r) => r.path === RPC_ROUTE)
    const res = fakeResponse()
    await rpc.handler(fakeRequest({ method: 'POST', url: RPC_ROUTE, chunks: ['{"action":"ping"}'] }), res)
    assert.equal(res.status, 401)
    assert.equal(legacyCalled, false)
  } finally {
    dispose()
  }
})

// ---------------------------------------------------------------------------
// 3. P1: `debug-web-url` resolver on DSH 0.4.0+
// ---------------------------------------------------------------------------

await test('resolveDebugWebUrl resolves remoteConnection.loginUrl, webserver/entry-url emit, and bare origin (ignoring legacy authenticatedUrl)', async () => {
  const webServer = { getOrigin: () => 'http://127.0.0.1:4123' }

  // 1) DSH 0.4.0+ remoteConnection.loginUrl (ignores legacy connection.authenticatedUrl)
  const rLogin = resolveDebugWebUrl({
    webServer,
    get(name) {
      if (name === 'connection') return { authenticatedUrl: (o) => `${o}/?token=legacy-tok` }
      if (name === 'remoteConnection') return { loginUrl: () => 'http://127.0.0.1:4123/?token=rc-tok' }
      return null
    },
  })
  assert.equal(rLogin.url, 'http://127.0.0.1:4123/?token=rc-tok')
  assert.equal(rLogin.source, 'remoteConnection.loginUrl')
  assert.equal(rLogin.hasToken, true)

  // 2) DSH 0.4.0+ webserver/entry-url synchronous emit (prefers open: true)
  let emittedSubject = null
  const rEntry = resolveDebugWebUrl({
    webServer,
    get(name) {
      if (name === 'connection') return {}
      if (name === 'remoteConnection') {
        return {
          loginUrl() {
            throw new Error('unavailable')
          },
        }
      }
      return null
    },
    emit(subject, event, baseUrl, entries) {
      emittedSubject = subject
      assert.equal(event, 'webserver/entry-url')
      entries.push({ label: 'secondary', url: `${baseUrl}/alt`, open: false })
      entries.push({ label: 'web', url: `${baseUrl}/?token=entry-tok`, open: true })
    },
  })
  assert.equal(emittedSubject, webServer)
  assert.equal(rEntry.url, 'http://127.0.0.1:4123/?token=entry-tok')
  assert.equal(rEntry.source, 'webserver/entry-url')
  assert.equal(rEntry.hasToken, true)

  // 3) Desktop IPC auth fallback -> bare origin / webApp.getAdvertisedUrl
  const rOrigin = resolveDebugWebUrl({
    webServer,
    get(name) {
      if (name === 'webApp') return { getAdvertisedUrl: () => 'http://127.0.0.1:4123' }
      return null
    },
    emit() {},
  })
  assert.equal(rOrigin.url, 'http://127.0.0.1:4123')
  assert.equal(rOrigin.source, 'origin')
  assert.equal(rOrigin.hasToken, false)
})

// ---------------------------------------------------------------------------
// 4. P1: Client `uiSession:sessionStatus` colon service key (`readNativePendingSource`)
// ---------------------------------------------------------------------------

await test('readNativePendingSource uses Cordis 0.4.0 colon key uiSession:sessionStatus and falls back to ui.pendingInteractions', async () => {
  const carrier = { kind: 'approval', key: 'appr-1', answerable: true, getSnapshot: () => ({ closed: false }) }
  const wrappedMap = new Map([['s-1', { running: true, pendingInteraction: carrier }]])
  const directMap = new Map([['s-1', carrier]])

  // 1) DSH 0.4.0+: `clientCtx.get('uiSession:sessionStatus')` succeeds while `ui.sessionStatus` throws
  const ctx040 = {
    get(name) {
      if (name === 'uiSession:sessionStatus') return { getSnapshot: () => wrappedMap }
      if (name === 'uiSession') {
        return {
          get sessionStatus() {
            throw new Error('cannot get property "uiSession:sessionStatus" without inject')
          },
        }
      }
      return undefined
    },
  }
  const src040 = readNativePendingSource(ctx040)
  assert.equal(src040.source, 'uiSession:sessionStatus')
  assert.equal(src040.extractPending(src040.map.get('s-1')), carrier)

  // 2) Without ui-session-status: falls back to `ui.pendingInteractions`
  const ctxPendingOnly = {
    get(name) {
      if (name === 'uiSession') {
        return {
          get sessionStatus() {
            throw new Error('cannot get property "uiSession:sessionStatus" without inject')
          },
          pendingInteractions: { getSnapshot: () => directMap },
        }
      }
      return undefined
    },
  }
  const srcPending = readNativePendingSource(ctxPendingOnly)
  assert.equal(srcPending.source, 'ui.pendingInteractions')
  assert.equal(srcPending.extractPending(srcPending.map.get('s-1')), carrier)

  // 3) Broken context never throws
  assert.equal(readNativePendingSource(null), null)
  assert.equal(
    readNativePendingSource({
      get() {
        throw new Error('boom')
      },
    }),
    null,
  )
})

// ---------------------------------------------------------------------------
// 5. P2: `openPathViaHost` (DSH 0.4.0+ `desktopFiles.open` -> shell fallback)
// ---------------------------------------------------------------------------

await test('openPathViaHost uses desktopFiles.open without sessionId and returns handled:false on failure', async () => {
  const dfCalls = []
  const logs = []

  // 1) DSH 0.4.0+ desktopFiles.open (no sessionId, valid AbortSignal)
  const r1 = await openPathViaHost({
    desktopFiles: {
      async open(params, signal) {
        dfCalls.push({ params, signal })
        return { opened: true }
      },
    },
    target: 'D:\\repo\\readme.md',
    action: 'reveal',
    appendLog: (r) => logs.push(r),
  })
  assert.equal(r1.handled, true)
  assert.deepEqual(dfCalls[0].params, { path: 'D:\\repo\\readme.md', action: 'reveal' })
  assert.equal('sessionId' in dfCalls[0].params, false)
  assert.equal(dfCalls[0].signal.aborted, false)
  assert.equal(logs[0].via, 'desktopFiles')

  // 2) Failing desktopFiles returns `{ handled: false }` (caller falls back to shell; no legacy openWorkspacePath)
  const r2 = await openPathViaHost({
    desktopFiles: {
      async open() {
        throw new Error('unverified host path')
      },
    },
    target: 'D:\\repo\\doc.pdf',
    action: 'open',
    appendLog: (r) => logs.push(r),
  })
  assert.equal(r2.handled, false)

  // 3) Missing desktopFiles -> `{ handled: false }`
  const r3 = await openPathViaHost({
    desktopFiles: null,
    target: 'D:\\repo\\doc.pdf',
  })
  assert.equal(r3.handled, false)
})

// ---------------------------------------------------------------------------
// 6. P2: `SessionSummary.origin` (`'subagent' | 'side' | 'rewind'`)
// ---------------------------------------------------------------------------

await test('origin:"side" and origin:"rewind" are preserved and never misclassified as subagents', async () => {
  assert.equal(normalizeSessionOrigin('subagent'), 'subagent')
  assert.equal(normalizeSessionOrigin('side'), 'side')
  assert.equal(normalizeSessionOrigin('rewind'), 'rewind')
  assert.equal(normalizeSessionOrigin('unknown'), null)
  assert.equal(normalizeSessionOrigin(undefined), null)

  const mainRow = normalizeSessionSummary({
    sessionId: 'session-main',
    cwd: 'D:\\repo',
    updatedAt: 1000,
    projections: { values: { title: { title: 'Main' } } },
  })
  const sideRow = normalizeSessionSummary({
    sessionId: 'session-side-1',
    cwd: 'D:\\repo',
    updatedAt: 2000,
    origin: 'side',
    parentSessionId: 'session-main',
    projections: { values: { title: { title: 'Side Q' } } },
  })
  const sideChildSub = normalizeSessionSummary({
    sessionId: 'sub-under-side',
    cwd: 'D:\\repo',
    updatedAt: 2100,
    origin: 'subagent',
    parentSessionId: 'session-side-1',
  })
  const rewindRow = normalizeSessionSummary({
    sessionId: 'session-rewind-1',
    cwd: 'D:\\repo',
    updatedAt: 3000,
    origin: 'rewind',
    parentSessionId: 'session-main',
    projections: { values: { title: { title: 'Rewind branch' } } },
  })
  const subRow = normalizeSessionSummary({
    sessionId: 'sub-1',
    cwd: 'D:\\repo',
    updatedAt: 2500,
    origin: 'subagent',
    parentSessionId: 'session-main',
  })

  assert.equal(sideRow.origin, 'side')
  assert.equal(rewindRow.origin, 'rewind')
  assert.equal(isSideConversationSession(sideRow), true)
  assert.equal(isMetricsSubagentSession(sideRow), false)
  assert.equal(isMetricsSubagentSession(rewindRow), false)
  assert.equal(isMetricsSubagentSession(subRow), true)

  // scopeSessionRows excludes native `side` (and its descendants) from BOTH ordinary and subagents,
  // while keeping `rewind` as an ordinary session and `sub-1` as a subagent.
  const scoped = scopeSessionRows([mainRow, sideRow, sideChildSub, rewindRow, subRow])
  assert.deepEqual(scoped.ordinary.map((r) => r.sessionId).sort(), ['session-main', 'session-rewind-1'])
  assert.deepEqual(
    scoped.subagents.map((r) => r.sessionId),
    ['sub-1'],
  )

  // buildWorkspaceSessions preserves rewind origin and excludes native side.
  const built = buildWorkspaceSessions({ sessions: [mainRow, sideRow, rewindRow, subRow] })
  const builtRewind = built.find((s) => s.id === 'session-rewind-1')
  assert.equal(builtRewind.origin, 'rewind')
  assert.equal(
    built.some((s) => s.id === 'session-side-1'),
    false,
  )

  // Client workspace-manager-model `isSubagentSession`
  assert.equal(isWmSubagentSession({ id: 's', origin: 'side', parentSessionId: 'p' }), false)
  assert.equal(isWmSubagentSession({ id: 's', origin: 'rewind', parentSessionId: 'p' }), false)
  assert.equal(isWmSubagentSession({ id: 's', origin: 'subagent', parentSessionId: 'p' }), true)

  // Client pending-inbox attribution
  const merged = mergePendingInboxItems({
    nativeEntries: [
      { sessionId: 'session-side-1', key: 'k1', kind: 'question', carrier: { answerable: true }, firstSeenAt: 10 },
      { sessionId: 'session-rewind-1', key: 'k2', kind: 'approval', carrier: { answerable: true }, firstSeenAt: 20 },
    ],
    sessions: [
      { sessionId: 'session-side-1', origin: 'side', parentSessionId: 'session-main', workspaceMember: false },
      { sessionId: 'session-rewind-1', origin: 'rewind', parentSessionId: 'session-main', workspaceMember: false },
    ],
    workspaces: [{ id: 'ws-1', path: 'D:\\repo', sessionIds: ['session-main'] }],
    now: 100,
  })
  assert.equal(merged.find((i) => i.sessionId === 'session-side-1').isSubagent, false)
  assert.equal(merged.find((i) => i.sessionId === 'session-rewind-1').isSubagent, false)

  // Orphan patrol never sweeps native `side` or `rewind` as `orphan-subagent`,
  // and keeps a `rewind` session as a living root for its own subagents.
  const patrol = createOrphanSessionPatrol({
    sessionController: () => ({
      async list() {
        return {
          items: [
            {
              sessionId: 'session-side-orphan',
              origin: 'side',
              parentSessionId: 'missing-parent',
              cwd: 'D:\\repo',
              updatedAt: 1000,
            },
            {
              sessionId: 'session-rewind-root',
              origin: 'rewind',
              parentSessionId: 'missing-parent',
              cwd: 'D:\\repo',
              updatedAt: 2000,
            },
            {
              sessionId: 'sub-under-rewind',
              origin: 'subagent',
              parentSessionId: 'session-rewind-root',
              cwd: 'D:\\repo',
              updatedAt: 2100,
            },
            {
              sessionId: 'sub-real-orphan',
              origin: 'subagent',
              parentSessionId: 'missing-parent',
              cwd: 'D:\\repo',
              updatedAt: 1500,
            },
          ],
        }
      },
    }),
    listUserWorkspaces: () => [{ workspaceId: 'ws-1', path: 'D:\\repo', sessionIds: [] }],
  })
  const scan = await patrol.scan()
  const ids = scan.items.map((x) => x.sessionId)
  assert.deepEqual(ids, ['sub-real-orphan'])
})

// ---------------------------------------------------------------------------
// 7. P2: Renamed built-in tool labels & glyphs
// ---------------------------------------------------------------------------

await test('native-rows and dsh-primitives map DSH 0.3.0 renamed tools cleanly', async () => {
  const renderModel = toolRowModel({ name: 'document_render', status: 'ok', args: { path: 'deck.pptx' } })
  assert.equal(renderModel.variant, 'read')
  assert.equal(renderModel.action, '渲染文档')
  assert.equal(renderModel.iconGlyph, 'browse-outline')

  const convertModel = toolRowModel({ name: 'document_convert', status: 'ok', args: { path: 'doc.docx' } })
  assert.equal(convertModel.variant, 'write')
  assert.equal(convertModel.action, '转换文档')
  assert.equal(convertModel.iconGlyph, 'deliver-doc-outline')

  const recalcModel = toolRowModel({ name: 'document_recalculate', status: 'ok', args: { path: 'sheet.xlsx' } })
  assert.equal(recalcModel.variant, 'edit')
  assert.equal(recalcModel.action, '重算表格')
  assert.equal(recalcModel.iconGlyph, 'edit-outline')

  const wtModel = toolRowModel({ name: 'enter_worktree', status: 'ok', args: {} })
  assert.equal(wtModel.action, '进入工作树')
  assert.equal(wtModel.iconGlyph, 'branch-outline')

  const inspectModel = toolRowModel({ name: 'cordis_inspect', status: 'ok', args: {} })
  assert.equal(inspectModel.variant, 'read')
  assert.equal(inspectModel.action, '检查运行时')
  assert.equal(inspectModel.iconGlyph, 'search-outline')

  assert.equal(toolGlyph('read', 'document_render'), 'browse-outline')
  assert.equal(toolGlyph('write', 'document_convert'), 'deliver-doc-outline')
  assert.equal(toolGlyph('edit', 'document_recalculate'), 'edit-outline')
  assert.equal(toolGlyph('others', 'enter_worktree'), 'branch-outline')
  assert.equal(toolGlyph('read', 'cordis_inspect'), 'search-outline')
})

// ---------------------------------------------------------------------------
// 8. Live-testing 0.3.0-rc.2 bug regressions (Schedule latency, Summary cache, Post-approval stream)
// ---------------------------------------------------------------------------

await test('Bug 1 (Schedule): strict budgetMs returns fast sessions immediately while heavy legacy migration persists in background', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'fm-030-sched-'))
  const store = createAiTurnSummaryStore({ getSummaryDir: async () => tmpDir })
  let releaseHeavy = null
  const heavyGate = new Promise((resolve) => {
    releaseHeavy = resolve
  })
  const scanCounts = new Map()
  const baseTs = Date.parse('2026-12-13T10:00:00+08:00')
  let heavyAsOfSeq = 87790
  const fakeCtrl = {
    async list(_req, signal) {
      signal.throwIfAborted()
      return [
        {
          sessionId: 'heavy-legacy',
          cwd: 'D:\\proj-a',
          createdAt: baseTs,
          updatedAt: baseTs + 600000,
          running: false,
          projections: { asOfSeq: heavyAsOfSeq, values: { title: '巨型历史会话' } },
        },
        {
          sessionId: 'fast-1',
          cwd: 'D:\\proj-a',
          createdAt: baseTs + 1200000,
          updatedAt: baseTs + 1500000,
          running: false,
          projections: { asOfSeq: 12, values: { title: '快速会话一' } },
        },
        {
          sessionId: 'fast-2',
          cwd: 'D:\\proj-a',
          createdAt: baseTs + 1800000,
          updatedAt: baseTs + 2100000,
          running: false,
          projections: { asOfSeq: 14, values: { title: '快速会话二' } },
        },
      ]
    },
    async events(req, signal) {
      signal.throwIfAborted()
      const sid = req.address.sessionId
      scanCounts.set(sid, (scanCounts.get(sid) || 0) + 1)
      if (sid === 'heavy-legacy') {
        await heavyGate
        return {
          records: [
            {
              seq: 87789,
              type: 'user/message',
              time: baseTs,
              data: { source: { kind: 'user' }, content: [{ type: 'text', text: '巨型历史迁移任务' }] },
            },
            {
              seq: 87790,
              type: 'assistant/message',
              time: baseTs + 600000,
              data: { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text: '迁移完成' }] } },
            },
          ],
          hasMore: false,
        }
      }
      const offset = sid === 'fast-1' ? 1200000 : 1800000
      return {
        records: [
          {
            seq: 1,
            type: 'user/message',
            time: baseTs + offset,
            data: { source: { kind: 'user' }, content: [{ type: 'text', text: `任务 ${sid}` }] },
          },
          {
            seq: sid === 'fast-1' ? 12 : 14,
            type: 'assistant/message',
            time: baseTs + offset + 300000,
            data: { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text: '完成' }] } },
          },
        ],
        hasMore: false,
      }
    },
  }
  const svc = createWorkspaceScheduleService({
    sessionController: () => fakeCtrl,
    workspaceViews: () => [
      { id: 'ws-a', path: 'D:\\proj-a', title: 'proj-a', sessionIds: ['heavy-legacy', 'fast-1', 'fast-2'] },
    ],
    turnSummaryStore: store,
  })
  const req = {
    rangeStartMs: Date.parse('2026-12-13T00:00:00+08:00'),
    rangeEndMs: Date.parse('2026-12-13T23:59:59+08:00'),
    monthStartMs: Date.parse('2026-12-01T00:00:00+08:00'),
    monthEndMs: Date.parse('2026-12-31T23:59:59+08:00'),
    tzOffsetMin: -480,
    budgetMs: 80,
  }
  try {
    const t0 = Date.now()
    const r1 = await svc.getSchedule(req)
    const elapsed1 = Date.now() - t0
    assert.ok(elapsed1 < 400, `first getSchedule must respect budgetMs (~80ms), took ${elapsed1}ms`)
    assert.equal(r1.partial, true, 'must report partial=true while heavy session scans in background')
    assert.equal(r1.scanningCount, 1, 'must report scanningCount=1 for heavy session')
    assert.deepEqual(
      r1.blocks.map((b) => b.sessionId).sort(),
      ['fast-1', 'fast-2'],
      'fast sessions must already render while heavy session is migrating',
    )

    // Second call while heavy session is still running must NOT double-scan it
    const r2 = await svc.getSchedule(req)
    assert.equal(r2.partial, true)
    assert.equal(scanCounts.get('heavy-legacy'), 1, 'heavy session must stay deduplicated in flight')
    assert.equal(r2.blocks.length, 2)

    // Finish heavy migration -> auto-persists in background -> next poll sees all 3 with 0 extra scans
    releaseHeavy()
    await new Promise((r) => setTimeout(r, 40))
    const r3 = await svc.getSchedule({ ...req, budgetMs: 500 })
    assert.equal(r3.partial, false)
    assert.equal(r3.scanningCount, 0)
    assert.equal(r3.blocks.length, 3)
    assert.equal(scanCounts.get('heavy-legacy'), 1)

    // DSH 0.3.0 cached projection lagging behind scanned maxSeq (87788 < 87790) must stay fresh (0 rescans)
    heavyAsOfSeq = 87788
    const r4 = await svc.getSchedule({ ...req, budgetMs: 500 })
    assert.equal(r4.partial, false)
    assert.equal(scanCounts.get('heavy-legacy'), 1, 'lagging cached projection asOfSeq must not trigger rescan loop')
  } finally {
    releaseHeavy()
    await store.close()
    await rm(tmpDir, { recursive: true, force: true })
  }
})

await test('Bug 2 (Summary cache): tolerates cold catalog startup race and auto-model upgrade while keeping custom prompt isolation', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'fm-030-sum-'))
  const store = createAiTurnSummaryStore({ getSummaryDir: async () => tmpDir })
  const longText = '这是一段测试长回复用于验证摘要缓存读取兼容性。'.repeat(25)
  const answerHash = computeTurnAnswerHash(longText)
  let activeCatalog = {
    default: { provider: 'deepseek', model: 'deepseek-flash-old' },
    groups: [{ id: 'deepseek', models: [{ id: 'deepseek-flash-old', name: 'Flash Old' }] }],
  }
  let catalogMounted = true
  let currentSettings = { ai: { summaryModel: '', summaryPrompt: '', summaryMaxTokens: 280 } }
  let llmCalls = 0
  const svc = createAiTurnSummaryService({
    store,
    llm: () => ({
      stream() {
        llmCalls += 1
        return (async function* () {
          yield { type: 'text-delta', text: '旧缓存标题\n\n· 已命中旧模型缓存' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      },
    }),
    modelController: () => (catalogMounted ? { catalog: async () => activeCatalog } : null),
    readSettings: async () => currentSettings,
  })
  try {
    const created = await svc.requestSummary({ sessionId: 's-sum', seq: 10, turn: 1, text: longText, force: false })
    assert.equal(created.status, 'ready')
    assert.equal(llmCalls, 1)

    // 1) Simulate cold startup BEFORE modelController mounts -> must still read cached summary AND flag catalogReady=false
    catalogMounted = false
    const coldSvc = createAiTurnSummaryService({
      store,
      llm: () => ({
        stream: () => {
          throw new Error('must not call llm')
        },
      }),
      modelController: () => null,
      readSettings: async () => currentSettings,
    })
    const coldHit = await coldSvc.getSummaries({ sessionId: 's-sum', items: [{ seq: 10, answerHash }] })
    assert.equal(coldHit.catalogReady, false)
    assert.equal(coldHit.summaries['10'].title22, '旧缓存标题')
    coldSvc.dispose()

    // 2) Simulate DSH 0.3.0 upgrading auto Flash model ID (deepseek-flash-old -> deepseek-v4-flash)
    activeCatalog = SAMPLE_CATALOG
    catalogMounted = true
    const upgradedSvc = createAiTurnSummaryService({
      store,
      llm: () => ({
        stream() {
          llmCalls += 1
          throw new Error('must reuse existing cached summary on auto-model upgrade')
        },
      }),
      modelController: () => ({ catalog: async () => activeCatalog }),
      readSettings: async () => currentSettings,
    })
    const upgradedHit = await upgradedSvc.getSummaries({ sessionId: 's-sum', items: [{ seq: 10, answerHash }] })
    assert.equal(upgradedHit.catalogReady, true)
    assert.equal(upgradedHit.summaries['10'].title22, '旧缓存标题')
    const upgradedReq = await upgradedSvc.requestSummary({ sessionId: 's-sum', seq: 10, turn: 1, text: longText })
    assert.equal(upgradedReq.cached, true)
    assert.equal(llmCalls, 1)

    // 3) Explicit custom summaryPrompt still strictly isolates cache
    currentSettings = { ai: { summaryModel: '', summaryPrompt: '请只输出三个关键词', summaryMaxTokens: 280 } }
    const customMiss = await upgradedSvc.getSummaries({ sessionId: 's-sum', items: [{ seq: 10, answerHash }] })
    assert.equal(customMiss.hitCount, 0)
    upgradedSvc.dispose()

    // 4) Client hydrate does NOT permanently lock hydratedKeys when Host reports catalogReady=false
    let rpcCount = 0
    const client = createTurnSummaryClient({
      rpc: async () => {
        rpcCount += 1
        if (rpcCount === 1) return { ok: true, catalogReady: false, summaries: {} }
        return {
          ok: true,
          catalogReady: true,
          summaries: { 10: { title22: '延迟加载命中', summary200: '延迟加载命中\n\n· 正常恢复' } },
        }
      },
    })
    await client.hydrate('s-sum', [{ seq: 10, answerHash }])
    assert.equal(client.getEntry('s-sum', 10, answerHash), null)
    assert.equal(client.isSettledHydrated('s-sum', 10, answerHash), false)
    await client.hydrate('s-sum', [{ seq: 10, answerHash }])
    assert.equal(rpcCount, 2, 'hydrate must retry once model catalog becomes ready')
    assert.equal(client.getEntry('s-sum', 10, answerHash).title22, '延迟加载命中')
  } finally {
    svc.dispose()
    await store.close()
    await rm(tmpDir, { recursive: true, force: true })
  }
})

await test('Bug 3a (Direct transport): openDirectFollow prefers native remote:session follow on Electron file:// origin', async () => {
  const prevLocation = globalThis.location
  globalThis.location = { protocol: 'file:', host: '' }
  const receivedFrames = []
  const statuses = []
  let disposed = false
  let aborted = false
  let pushNext = null
  const fakeClientCtx = {
    get(key) {
      if (key !== 'remote:session') return null
      return {
        follow(req, signal) {
          assert.equal(req.address.sessionId, 'sess-electron')
          assert.equal(req.assistantStream, true)
          signal.addEventListener('abort', () => {
            aborted = true
          })
          return {
            dispose() {
              disposed = true
            },
            async *[Symbol.asyncIterator]() {
              yield { type: 'snapshot', records: [], hasMore: false, cursor: 5 }
              await new Promise((resolve) => {
                pushNext = resolve
                signal.addEventListener('abort', () => resolve(), { once: true })
              })
              if (!signal.aborted) {
                yield {
                  type: 'assistant-stream',
                  frame: { type: 'chunk', turn: 1, chunk: { type: 'text-delta', text: '批准后续写' } },
                }
              }
            },
          }
        },
      }
    },
  }
  try {
    const handle = openDirectFollow({
      sessionId: 'sess-electron',
      getClientCtx: () => fakeClientCtx,
      onFrames: (batch) => receivedFrames.push(...batch),
      onStatus: (st) => statuses.push(st.state),
    })
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(receivedFrames.length, 1)
    assert.equal(receivedFrames[0].type, 'snapshot')
    assert.ok(statuses.includes('ready'))
    assert.ok(!statuses.includes('fallback'))

    pushNext()
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(receivedFrames.length, 2)
    assert.equal(receivedFrames[1].type, 'assistant-stream')

    handle.close()
    assert.equal(aborted, true, 'close() must abort native follow signal')
    assert.equal(disposed, true, 'close() must dispose native ClientStreamHandle')
  } finally {
    if (prevLocation === undefined) delete globalThis.location
    else globalThis.location = prevLocation
  }
})

await test('Bug 3b (Polling survival & turn-fold): pendingInput keeps turn open (not 已完成) and survives without external resume', async () => {
  // 1) groupTurnProcesses must keep an open turn unfolded while waitingForInput=true even when busy=false
  const waitingModel = groupTurnProcesses(
    [
      { kind: 'user', key: 'u1', turn: 1, time: 1000 },
      { kind: 'tool', key: 'call:c1', turn: 1, time: 2000, status: 'running' },
    ],
    { busy: false, waitingForInput: true, activeTurn: 1 },
  )
  assert.equal(
    waitingModel.rows.some((r) => r.kind === TURN_PROCESS_KIND),
    false,
    'open turn waiting for approval must NOT render 已完成 turn-process bar',
  )
  assert.equal(waitingModel.turns[0].closed, false)

  // 2) polling.stopIfIdle must NOT kill pollTimer while pendingInput is active
  const reducer = createConversationReducer({ trace: () => {}, build: 'test' })
  let state = {
    windows: [{ id: 'w1', kind: 'folder', path: 'D:\\Repo', title: 'Repo', x: 0, y: 0, w: 900, h: 500 }],
    sessions: [{ sessionId: 's-ap', running: true }],
    workspaces: [{ id: 'ws1', path: 'D:\\Repo', sessionIds: ['s-ap'] }],
    panelState: null,
  }
  const runtime = createPanelRuntime({
    getState: () => state,
    patch: (next) => {
      state = Object.assign({}, state, next)
    },
    availablePanels: () => ({ ai: true, files: true, preview: false }),
  })
  runtime.registerWindow(state.windows[0])
  runtime.showPanel('w1', 'ai', { sessionId: 's-ap' })
  const unit = runtime.ensureUnitForSession('w1', 's-ap').unit
  const conv = reducer.createConversation('s-ap')
  reducer.applyEvent(conv, { type: 'turn/start', seq: 1, time: 1000, data: { turn: 1 } })
  reducer.applyEvent(conv, {
    type: 'tool/call',
    seq: 2,
    time: 2000,
    data: { callId: 'c1', name: 'bash', arguments: '{"command":"write"}' },
  })
  runtime.setUnitSessionView(
    unit.id,
    's-ap',
    Object.assign(emptyAiState(), {
      sessionId: 's-ap',
      folderPath: 'D:\\Repo',
      following: true,
      busy: true,
      direct: false,
      conv,
      cursor: 2,
    }),
  )

  let drainCount = 0
  let approved = false
  const polling = createPolling({
    getState: () => state,
    rpc: async (action, body) => {
      if (action === 'sessionState') {
        return { running: true, pendingInput: approved ? [] : ['approval'], queue: [] }
      }
      if (action === 'sessionDrain') {
        drainCount += 1
        if (approved) {
          return {
            cursor: 4,
            frames: [
              { type: 'event', event: { type: 'approval/decided', seq: 3, time: 5000, data: { decision: 'allow' } } },
              {
                type: 'assistant-stream',
                frame: { type: 'start', turn: 1, step: 2 },
              },
              {
                type: 'assistant-stream',
                frame: { type: 'chunk', turn: 1, step: 2, chunk: { type: 'text-delta', text: '审批后继续流式输出' } },
              },
            ],
          }
        }
        return { frames: [], cursor: body.cursor || 2, finished: false }
      }
      return {}
    },
    windowById: (id) => {
      const found = runtime.unitOf(id)
      return found ? found.unit : state.windows.find((w) => w.id === id) || null
    },
    patchWindow: () => {},
    patchWindowAi: (id, p) => {
      const found = runtime.unitOf(id)
      if (found) runtime.patchAiUnit(found.unit.id, p)
    },
    applyEvent: reducer.applyEvent,
    applyFrame: reducer.applyFrame,
    createConversation: reducer.createConversation,
    convCache: new Map(),
    syncSessionOptions: async () => {},
    scrollFlowToEnd: () => {},
    loadSessions: async () => [],
    describeError: String,
  })

  const prevLocation = globalThis.location
  globalThis.location = { protocol: 'file:', host: '' }
  try {
    // Enter pendingInput:['approval'] state (busy flips to false)
    for (let i = 0; i < 6; i += 1) await polling.poll()
    assert.equal(runtime.unitOf(unit.id).unit.ai.busy, false)
    assert.deepEqual(runtime.unitOf(unit.id).unit.ai.pendingInput, ['approval'])

    // Start polling timer and call stopIfIdle() — timer MUST remain alive while awaiting approval!
    polling.start()
    polling.stopIfIdle()
    const beforeDrain = drainCount
    approved = true
    await new Promise((r) => setTimeout(r, 320))
    assert.ok(
      drainCount > beforeDrain,
      'pollTimer must stay alive during pendingInput and pick up post-approval frames',
    )
    const afterAi = runtime.unitOf(unit.id).unit.ai
    assert.equal(afterAi.busy, true)
    assert.deepEqual(afterAi.pendingInput, [])
    assert.equal(afterAi.conv.live && afterAi.conv.live.text, '审批后继续流式输出')
  } finally {
    polling.dispose()
    if (prevLocation === undefined) delete globalThis.location
    else globalThis.location = prevLocation
  }

  // 3) Static regression check: syncNativePending in src/app.js must unwrap panelRuntime.unitOf(unitId).unit
  const appSource = await readFile(new URL('../src/app.js', import.meta.url), 'utf8')
  const resumeIdx = appSource.indexOf('pendingResumeInflight.add(resumeKey)')
  assert.ok(resumeIdx > 0, 'expected syncNativePending resume block in src/app.js')
  const resumeSlice = appSource.slice(resumeIdx, resumeIdx + 800)
  assert.ok(
    resumeSlice.includes('found && found.unit ? found.unit : found'),
    'syncNativePending must unwrap { windowId, unit } returned by panelRuntime.unitOf(unitId)',
  )
})

await test('Bonus (Subagent SessionAddress): buildSessionAddress uses durable parent address for subagents', async () => {
  assert.deepEqual(buildSessionAddress('s-plain'), { kind: 'session', sessionId: 's-plain' })
  assert.deepEqual(buildSessionAddress({ sessionId: 's-side', origin: 'side', parentSessionId: 's-parent' }), {
    kind: 'session',
    sessionId: 's-side',
  })
  assert.deepEqual(buildSessionAddress({ sessionId: 's-sub', origin: 'subagent', parentSessionId: 's-parent' }), {
    kind: 'subagent',
    parentSessionId: 's-parent',
    childSessionId: 's-sub',
    mode: 'unknown',
  })
  assert.deepEqual(buildSessionAddress({ sessionId: 's-sub-orphan', origin: 'subagent', parentSessionId: null }), {
    kind: 'session',
    sessionId: 's-sub-orphan',
  })
})

/* -------------------------------------------------------------------------- */
/* DSH 0.3.0-rc.3 / rc.4: CUA approval/first-use cards, autoReject/countdown  */
/* -------------------------------------------------------------------------- */

function mountPendingMirror(pending) {
  const slots = new Map()
  const effects = new Map()
  let instance = 'root'
  let cursor = 0
  let dirty = false
  const React = {
    useState(initial) {
      const key = instance + '#s' + cursor
      cursor += 1
      if (!slots.has(key)) slots.set(key, typeof initial === 'function' ? initial() : initial)
      return [
        slots.get(key),
        (next) => {
          const val = typeof next === 'function' ? next(slots.get(key)) : next
          if (Object.is(val, slots.get(key))) return
          slots.set(key, val)
          dirty = true
        },
      ]
    },
    useEffect(fn, deps) {
      const key = instance + '#e' + cursor
      cursor += 1
      const prev = effects.get(key)
      const changed =
        !prev ||
        !deps ||
        !prev.deps ||
        deps.length !== prev.deps.length ||
        deps.some((d, i) => !Object.is(d, prev.deps[i]))
      if (changed) {
        if (prev && typeof prev.cleanup === 'function') prev.cleanup()
        const cleanup = fn()
        effects.set(key, { deps, cleanup })
      }
    },
  }
  const h = (type, props, ...children) => ({
    type,
    props: props || {},
    children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false),
  })
  const instantiate = (node, p) => {
    if (node === null || node === undefined || node === false) return null
    if (Array.isArray(node)) return node.map((c, i) => instantiate(c, p + '.' + i)).filter((c) => c !== null)
    if (typeof node !== 'object') return node
    if (typeof node.type === 'function') {
      instance = p
      cursor = 0
      return instantiate(node.type(node.props), p + '/c')
    }
    return {
      type: node.type,
      props: node.props || {},
      children: (node.children || []).map((c, i) => instantiate(c, p + '.' + i)).filter((c) => c !== null),
    }
  }
  const tips = []
  const InteractiveCard = createInteractiveCard({ h, React, setTip: (t) => tips.push(String(t)) })
  const NativePendingCard = createNativePendingCard({ h, React, InteractiveCard })
  let currentPending = pending
  let tree = null
  const render = () => {
    dirty = false
    tree = instantiate(h(NativePendingCard, { pending: currentPending }), 'root')
  }
  render()
  const walkAll = (n, out = []) => {
    if (!n || typeof n !== 'object') return out
    out.push(n)
    for (const c of n.children || []) walkAll(c, out)
    return out
  }
  const textOf = (n) => {
    if (typeof n === 'string' || typeof n === 'number') return String(n)
    if (!n || typeof n !== 'object') return ''
    return (n.children || []).map(textOf).join('')
  }
  return {
    tips,
    get tree() {
      return tree
    },
    nodes: () => walkAll(tree),
    textOf,
    setPending(next) {
      currentPending = next
      render()
    },
    render,
    flush() {
      let guard = 0
      while (dirty && guard < 8) {
        render()
        guard += 1
      }
    },
    unmount() {
      for (const eff of effects.values()) {
        if (eff && typeof eff.cleanup === 'function') eff.cleanup()
      }
      effects.clear()
    },
  }
}

await test('DSH 0.3.0-rc.3: NativePendingCard subscribes to autoReject countdown and holds strictly on user interaction', async () => {
  const listeners = new Set()
  let unsubscribed = false
  let holdCalls = 0
  let snapshot = {
    state: 'open',
    waitState: 'counting',
    channel: 'waterfall',
    closed: false,
    autoReject: {
      remainingMs: 28400,
      hold() {
        holdCalls += 1
        snapshot = { ...snapshot, autoReject: undefined }
        for (const fn of listeners) fn()
      },
    },
  }
  const answers = []
  const pending = {
    key: 'question:s1:cua-app',
    kind: 'question',
    sessionId: 's1',
    questions: [
      {
        id: 'cua-app-access',
        question: 'Allow computer use to launch if needed, read, capture, and control Notepad?',
        detail: 'Access stays limited to this session.',
        options: [
          { label: 'Allow for this session' },
          { label: 'Deny' },
          { label: 'Always allow' },
          { label: 'Always deny' },
        ],
        intent: {
          kind: 'approval',
          approve: 'Allow for this session',
          reject: 'Deny',
          remember: { approve: 'Always allow', reject: 'Always deny' },
          subject: { name: '记事本' },
          display: {
            question: { zh: '允许自动电脑操作控制记事本？', en: 'Allow computer use to control Notepad?' },
            detail: { zh: '本次授权仅在当前会话生效，可随时停止。', en: 'Session only.' },
            approve: { zh: '允许本次会话', en: 'Allow for this session' },
          },
        },
      },
    ],
    subscribe(fn) {
      listeners.add(fn)
      return () => {
        listeners.delete(fn)
        unsubscribed = true
      }
    },
    getSnapshot: () => snapshot,
    answer(val) {
      answers.push(val)
      return Promise.resolve()
    },
  }

  const mounted = mountPendingMirror(pending)
  try {
    // 1) Mount alone MUST NOT call hold()!
    assert.equal(holdCalls, 0, 'mounting NativePendingCard must not auto-call hold()')
    const card = mounted.nodes().find((n) => n.props['data-question-variant'] === 'approval-intent')
    assert.ok(card, 'cua-app-access must render specialized approval-intent card')
    assert.equal(card.props['data-auto-reject-sec'], '29')
    assert.ok(mounted.textOf(card).includes('允许自动电脑操作控制记事本？'), 'must localize question to Chinese')
    assert.ok(mounted.textOf(card).includes('应用：记事本'), 'must render subject name pill')
    assert.ok(mounted.textOf(card).includes('本次授权仅在当前会话生效'), 'must localize detail to Chinese')

    const rejectBtn = mounted.nodes().find((n) => n.type === 'button' && n.props['data-cua-action'] === 'reject')
    const allowBtn = mounted.nodes().find((n) => n.type === 'button' && n.props['data-cua-action'] === 'allow')
    const rememberBox = mounted.nodes().find((n) => n.type === 'input' && n.props['data-cua-remember'] === '1')
    assert.equal(mounted.textOf(allowBtn), '允许本次会话')
    assert.equal(mounted.textOf(rejectBtn), '拒绝 (29s)')
    assert.ok(rememberBox && rememberBox.props.checked === false, 'remember checkbox must default to unchecked')

    // 2) Countdown tick via pending.subscribe() updates rendered seconds reactively
    snapshot = { ...snapshot, autoReject: { ...snapshot.autoReject, remainingMs: 26100 } }
    for (const fn of listeners) fn()
    mounted.flush()
    assert.equal(
      mounted.textOf(mounted.nodes().find((n) => n.type === 'button' && n.props['data-cua-action'] === 'reject')),
      '拒绝 (27s)',
    )
    assert.equal(holdCalls, 0, 'countdown tick must not call hold()')

    // 3) User interaction (mouse move) calls hold() and removes countdown from button
    const card2 = mounted.nodes().find((n) => n.props['data-question-variant'] === 'approval-intent')
    card2.props.onMouseMove()
    mounted.flush()
    assert.equal(holdCalls, 1, 'card mousemove must trigger autoReject.hold()')
    assert.equal(
      mounted.textOf(mounted.nodes().find((n) => n.type === 'button' && n.props['data-cua-action'] === 'reject')),
      '拒绝',
    )

    // 4) Unchecked allow submits session-only 'Allow for this session'
    mounted
      .nodes()
      .find((n) => n.type === 'button' && n.props['data-cua-action'] === 'allow')
      .props.onClick()
    await Promise.resolve()
    assert.deepEqual(answers, [{ answers: [{ id: 'cua-app-access', selected: ['Allow for this session'] }] }])
  } finally {
    mounted.unmount()
  }
  assert.equal(unsubscribed, true, 'unmounting NativePendingCard must dispose pending.subscribe()')
})

await test('DSH 0.3.0-rc.3: cua-app-access remember checkbox switches submission to Always allow / Always deny; cua-system-input omits remember', async () => {
  const makeAppPending = (key, out) => ({
    key,
    kind: 'question',
    questions: [
      {
        id: 'cua-app-access',
        question: 'Allow Notepad?',
        detail: 'Session grant',
        options: [
          { label: 'Allow for this session' },
          { label: 'Deny' },
          { label: 'Always allow' },
          { label: 'Always deny' },
        ],
        intent: {
          kind: 'approval',
          approve: 'Allow for this session',
          reject: 'Deny',
          remember: { approve: 'Always allow', reject: 'Always deny' },
        },
      },
    ],
    answer(val) {
      out.push(val)
      return Promise.resolve()
    },
  })

  // Checked -> Allow submits 'Always allow'
  const allowOut = []
  const m1 = mountPendingMirror(makeAppPending('q:rem-allow', allowOut))
  const box1 = m1.nodes().find((n) => n.type === 'input' && n.props['data-cua-remember'] === '1')
  box1.props.onChange({ target: { checked: true } })
  m1.flush()
  assert.equal(
    m1.textOf(m1.nodes().find((n) => n.type === 'button' && n.props['data-cua-action'] === 'allow')),
    '始终允许',
  )
  assert.equal(
    m1.textOf(m1.nodes().find((n) => n.type === 'button' && n.props['data-cua-action'] === 'reject')),
    '始终拒绝',
  )
  m1.nodes()
    .find((n) => n.type === 'button' && n.props['data-cua-action'] === 'allow')
    .props.onClick()
  await Promise.resolve()
  assert.deepEqual(allowOut, [{ answers: [{ id: 'cua-app-access', selected: ['Always allow'] }] }])
  m1.unmount()

  // Checked -> Reject submits 'Always deny'
  const denyOut = []
  const m2 = mountPendingMirror(makeAppPending('q:rem-deny', denyOut))
  m2.nodes()
    .find((n) => n.type === 'input' && n.props['data-cua-remember'] === '1')
    .props.onChange({ target: { checked: true } })
  m2.flush()
  m2.nodes()
    .find((n) => n.type === 'button' && n.props['data-cua-action'] === 'reject')
    .props.onClick()
  await Promise.resolve()
  assert.deepEqual(denyOut, [{ answers: [{ id: 'cua-app-access', selected: ['Always deny'] }] }])
  m2.unmount()

  // cua-system-input has no remember field -> renders 1-click Allow/Deny without remember checkbox
  const sysOut = []
  const m3 = mountPendingMirror({
    key: 'q:sys-input',
    kind: 'question',
    questions: [
      {
        id: 'cua-system-input',
        question: 'Allow system keyboard and mouse input?',
        detail: 'Allows direct system input for this session.',
        options: [{ label: 'Allow for this session' }, { label: 'Deny' }],
        intent: {
          kind: 'approval',
          approve: 'Allow for this session',
          reject: 'Deny',
          display: {
            question: { zh: '允许模拟系统键鼠输入？', en: 'Allow system keyboard and mouse input?' },
            detail: { zh: '仅对当前会话生效。', en: 'Session only.' },
            approve: { zh: '允许本次会话', en: 'Allow for this session' },
          },
        },
      },
    ],
    answer(val) {
      sysOut.push(val)
      return Promise.resolve()
    },
  })
  assert.equal(
    m3.nodes().some((n) => n.props && n.props['data-cua-remember'] === '1'),
    false,
    'cua-system-input must not render remember checkbox',
  )
  assert.ok(m3.textOf(m3.tree).includes('允许模拟系统键鼠输入？'))
  m3.nodes()
    .find((n) => n.type === 'button' && n.props['data-cua-action'] === 'reject')
    .props.onClick()
  await Promise.resolve()
  assert.deepEqual(sysOut, [{ answers: [{ id: 'cua-system-input', selected: ['Deny'] }] }])
  m3.unmount()
})

await test('DSH 0.3.0-rc.3: cua-first-use notice renders localized 1-click Chinese card (with countdown) and rejects spoofed model questions', async () => {
  let holdCalls = 0
  const ackOut = []
  const hostNotice = {
    id: 'cua-first-use',
    question: 'New feature: computer use',
    detail:
      'DeepSeek Harness can now operate desktop apps for you. You will be asked to approve any app before the agent accesses it.',
    options: [{ label: 'Got it' }],
  }
  assert.equal(isCuaFirstUseQuestion(hostNotice), true)
  assert.equal(
    isCuaFirstUseQuestion({
      id: 'cua-first-use',
      question: 'New feature: computer use',
      detail: 'Spoofed detail from model',
      options: [{ label: 'Got it' }],
    }),
    false,
    'model-supplied question without exact host detail prefix must not match first-use notice',
  )

  const m = mountPendingMirror({
    key: 'q:first-use',
    kind: 'question',
    questions: [hostNotice],
    getSnapshot: () => ({
      state: 'open',
      waitState: 'counting',
      channel: 'waterfall',
      closed: false,
      autoReject: {
        remainingMs: 19200,
        hold() {
          holdCalls += 1
        },
      },
    }),
    answer(val) {
      ackOut.push(val)
      return Promise.resolve()
    },
  })
  try {
    assert.equal(holdCalls, 0, 'mount alone must not hold first-use countdown')
    assert.ok(m.textOf(m.tree).includes('新功能：自动电脑操作'))
    assert.equal(
      m.nodes().some((n) => n.type === 'input'),
      false,
      'cua-first-use must omit custom text input',
    )
    const ackBtn = m.nodes().find((n) => n.type === 'button' && n.props['data-cua-first-use-ack'] === '1')
    assert.equal(m.textOf(ackBtn), '知道了 (20s)')
    ackBtn.props.onClick()
    await Promise.resolve()
    assert.equal(holdCalls, 1, 'clicking acknowledge triggers attend/hold before submitting')
    assert.deepEqual(ackOut, [{ answers: [{ id: 'cua-first-use', selected: ['Got it'] }] }])
  } finally {
    m.unmount()
  }
})

await test('DSH 0.3.0-rc.3: foreground timed ask_user_question surfaces countdown & calls takeTime() on interaction; 0.2.2 carrier degrades cleanly', async () => {
  let takeTimeCalls = 0
  let snap = {
    state: 'open',
    waitState: 'counting',
    channel: 'waterfall',
    closed: false,
    countdown: { remainingMs: 14500, running: true },
  }
  const listeners = new Set()
  const m = mountPendingMirror({
    key: 'q:timed-1',
    kind: 'question',
    questions: [{ id: 'q1', question: '选择方案？', options: [{ label: '方案 A' }, { label: '方案 B' }] }],
    subscribe(fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    getSnapshot: () => snap,
    takeTime() {
      takeTimeCalls += 1
      snap = { ...snap, countdown: { remainingMs: 14500, running: false } }
      for (const fn of listeners) fn()
    },
    answer: () => Promise.resolve(),
  })
  try {
    assert.equal(takeTimeCalls, 0, 'mount alone must not call takeTime()')
    assert.ok(m.textOf(m.tree).includes('剩余 15 秒（交互后暂停）'))
    const optA = m.nodes().find((n) => n.type === 'button' && n.props['data-option-label'] === '方案 A')
    optA.props.onClick()
    m.flush()
    assert.equal(takeTimeCalls, 1, 'clicking an option calls pending.takeTime()')
    assert.ok(m.textOf(m.tree).includes('倒计时已暂停'))
  } finally {
    m.unmount()
  }

  // DSH 0.2.2 legacy carrier (no subscribe, no getSnapshot)
  const legacyOut = []
  const legacy = mountPendingMirror({
    key: 'q:legacy-022',
    kind: 'question',
    questions: [{ id: 'q1', question: '旧版宿主提问', options: [{ label: '好' }] }],
    answer(val) {
      legacyOut.push(val)
      return Promise.resolve()
    },
  })
  assert.ok(legacy.textOf(legacy.tree).includes('旧版宿主提问'))
  legacy
    .nodes()
    .find((n) => n.type === 'button' && n.props['data-option-label'] === '好')
    .props.onClick()
  legacy.flush()
  legacy
    .nodes()
    .find((n) => n.type === 'button' && n.props['data-action'] === 'submit')
    .props.onClick()
  await Promise.resolve()
  assert.deepEqual(legacyOut, [{ answers: [{ id: 'q1', selected: ['好'] }] }])
  legacy.unmount()
})

await test('DSH 0.3.0-rc.3/rc.4: interaction-history localizes CUA prompts/outcomes and native-rows/dsh-primitives map raw cua tool', async () => {
  // interaction-history CUA localization
  assert.equal(
    extractPendingTitle({
      kind: 'question',
      questions: [
        {
          id: 'cua-first-use',
          question: 'New feature: computer use',
          detail: 'DeepSeek Harness can now operate desktop apps for you. Extra.',
          options: [{ label: 'Got it' }],
        },
      ],
    }),
    '新功能：自动电脑操作',
  )
  const appCarrier = {
    kind: 'question',
    questions: [
      {
        id: 'cua-app-access',
        question: 'Allow Notepad?',
        detail: 'Session only',
        intent: {
          kind: 'approval',
          approve: 'Allow for this session',
          reject: 'Deny',
          display: {
            question: { zh: '允许控制记事本？', en: 'Allow Notepad?' },
            detail: { zh: '仅限本次会话', en: 'Session only' },
          },
        },
      },
    ],
  }
  assert.equal(extractPendingTitle(appCarrier), '允许控制记事本？')
  assert.equal(extractPendingDetail(appCarrier), '仅限本次会话')
  assert.equal(
    summarizeAiOutcome('question', { answers: [{ id: 'cua-app-access', selected: ['Allow for this session'] }] })
      .summary,
    '已回答：允许本次会话',
  )
  assert.equal(
    summarizeAiOutcome('question', { answers: [{ id: 'cua-app-access', selected: ['Always allow'] }] }).summary,
    '已回答：始终允许',
  )
  assert.equal(
    summarizeAiOutcome('question', { answers: [{ id: 'cua-app-access', selected: ['Deny'] }] }).summary,
    '已回答：拒绝',
  )
  assert.equal(
    summarizeAiOutcome('question', { answers: [{ id: 'cua-app-access', selected: ['Always deny'] }] }).summary,
    '已回答：始终拒绝',
  )
  assert.equal(
    summarizeAiOutcome('question', { answers: [{ id: 'cua-first-use', selected: ['Got it'] }] }).summary,
    '已回答：知道了',
  )

  // Raw `cua` tool mapping (rc.3 CUA default enabled) & omitted bash description (rc.4)
  assert.equal(matchApprovalIntentQuestion(appCarrier.questions)?.intent.kind, 'approval')
  const cuaModel = toolRowModel({ name: 'cua', arguments: { method: 'click' }, status: 'ok' })
  assert.equal(cuaModel.action, '操作电脑')
  assert.equal(cuaModel.summary, 'click')
  assert.equal(toolGlyph(cuaModel.variant, 'cua'), 'cursor-outline')
  assert.equal(GLYPH_EXPORT_BASES['cursor-outline'], 'IconCursorOutline')

  const bashNoDesc = toolRowModel({ name: 'bash', arguments: { command: 'git status' }, status: 'ok' })
  assert.equal(bashNoDesc.action, '运行命令')
  assert.equal(bashNoDesc.summary, 'git status')

  // Standard Host tool approval still strictly disallows always-allow (no remember checkbox)
  const stdApproval = mountPendingMirror({
    key: 'approval:bash-1',
    kind: 'approval',
    toolName: 'bash',
    reason: 'Run rm -rf build',
    answer: () => Promise.resolve(),
  })
  assert.equal(
    stdApproval.nodes().some((n) => n.props && n.props['data-cua-remember'] === '1'),
    false,
    'standard approval card must never offer remember/always-allow checkbox',
  )
  assert.deepEqual(
    stdApproval
      .nodes()
      .filter((n) => n.type === 'button')
      .map((n) => n.props['data-decision']),
    ['allowed-once', 'rejected'],
  )
  stdApproval.unmount()
})

await test('selectSessionLocalModel sets model on live Agent without calling global sessionController.selectModel (avoids cordis.patch.yml rewrite / HMR reload)', async () => {
  const localSelectCalls = []
  const resolveConfigCalls = []
  const globalSelectCalls = []

  // 1. Live agent via agents.get(sessionId)
  const agents = new Map([
    [
      's-bg-1',
      {
        id: 's-bg-1',
        model: {
          select(sel) {
            localSelectCalls.push(sel)
          },
        },
      },
    ],
  ])
  const llm = {
    async resolveCallConfig(cfg) {
      resolveConfigCalls.push(cfg)
      return cfg
    },
  }
  const sc = {
    async resolveAgent() {
      throw new Error('should not need resolveAgent when agents.get hits')
    },
    async selectModel(req) {
      globalSelectCalls.push(req)
    },
  }
  const r1 = await selectSessionLocalModel({
    sessionId: 's-bg-1',
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    reasoningEffort: 'high',
    agents,
    sessionController: sc,
    llm,
  })
  assert.equal(r1.ok, true)
  assert.equal(r1.via, 'agent.model.select')
  assert.deepEqual(localSelectCalls, [
    { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'high' },
  ])
  assert.deepEqual(resolveConfigCalls, [
    { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'high' },
  ])
  assert.equal(
    globalSelectCalls.length,
    0,
    'MUST NOT call sessionController.selectModel when agent.model.select exists',
  )

  // 2. Live agent via sessionController.resolveAgent(sessionId) when agents.get misses
  const r2Calls = []
  const r2 = await selectSessionLocalModel({
    sessionId: 's-bg-2',
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    agents: new Map(),
    sessionController: {
      async resolveAgent(sid) {
        return {
          agent: {
            id: sid,
            model: {
              select(sel) {
                r2Calls.push(sel)
              },
            },
          },
        }
      },
      async selectModel(req) {
        globalSelectCalls.push(req)
      },
    },
  })
  assert.equal(r2.ok, true)
  assert.equal(r2.via, 'agent.model.select')
  assert.deepEqual(r2Calls, [{ provider: 'deepseek-official', model: 'deepseek-flash' }])
  assert.equal(globalSelectCalls.length, 0)

  // 3. resolveAgent returning { error } propagates error without falling back to global selectModel
  await assert.rejects(
    () =>
      selectSessionLocalModel({
        sessionId: 's-missing',
        provider: 'deepseek-official',
        model: 'deepseek-flash',
        sessionController: {
          async resolveAgent() {
            return { error: new Error('session-not-found') }
          },
          async selectModel(req) {
            globalSelectCalls.push(req)
          },
        },
      }),
    /session-not-found/,
  )
  assert.equal(globalSelectCalls.length, 0)

  // 4. Legacy fallback (DSH 0.2.2 or unit-test mock without agents/resolveAgent)
  const r4 = await selectSessionLocalModel({
    sessionId: 's-legacy',
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    reasoningEffort: 'low',
    sessionController: {
      async selectModel(req) {
        globalSelectCalls.push(req)
      },
    },
  })
  assert.equal(r4.ok, true)
  assert.equal(r4.via, 'sessionController.selectModel')
  assert.deepEqual(globalSelectCalls, [
    { sessionId: 's-legacy', provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'low' },
  ])

  // 5. Host index.js wires `agents: () => hostGet('agents')` into all 5 background/sidechat services
  const indexSrc = await readFile(new URL('../index.js', import.meta.url), 'utf8')
  for (const ctor of [
    'createToasterService({',
    'createPrismService({',
    'createUpstreamService({',
    'createAiPhaseService({',
    'createAiSidechatService({',
  ]) {
    const start = indexSrc.indexOf(ctor)
    assert.ok(start >= 0, `index.js must construct ${ctor}`)
    const block = indexSrc.slice(start, start + 1500)
    assert.ok(
      block.includes("agents: () => hostGet('agents')"),
      `${ctor} in index.js must receive agents: () => hostGet('agents') so background sessions stay session-local`,
    )
  }
})

// ---------------------------------------------------------------------------
// 9. DSH 0.4.0 Workspace Environment model (`readWorkspacePath`, `WORKSPACE_SESSION_OWNED`)
// ---------------------------------------------------------------------------

await test('DSH 0.4.0 WorkspaceEntity (no .path) resolves main directory via environments.mainDirectory and handles WORKSPACE_SESSION_OWNED', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'fm-dsh040-ws-'))
  try {
    const envDirs = new Map([['env-user', 'D:\\UserProj']])
    const entities = new Map()
    let envSeq = 0

    const makeEntity = (id, envId, title, initialSessions = []) => {
      const state = { id, defaultEnvironmentId: envId, title, sessionIds: [...initialSessions] }
      // Strict DSH 0.4.0 WorkspaceEntity: NO `.path` property!
      return {
        get id() {
          return state.id
        },
        get defaultEnvironmentId() {
          return state.defaultEnvironmentId
        },
        get title() {
          return state.title
        },
        get sessionIds() {
          return state.sessionIds.slice()
        },
        async attachSession(sid) {
          if (state.sessionIds.includes(sid)) return
          for (const other of entities.values()) {
            if (other.id !== state.id && other.sessionIds.includes(sid)) {
              const err = new Error(`cannot attach session '${sid}': workspace '${other.id}' already accounts it`)
              err.code = 'WORKSPACE_SESSION_OWNED'
              throw err
            }
          }
          state.sessionIds.unshift(sid)
        },
        async detachSession(sid) {
          state.sessionIds = state.sessionIds.filter((x) => x !== sid)
        },
      }
    }

    const userWs = makeEntity('ws-user', 'env-user', 'UserProj', ['sess-owned-1'])
    entities.set('ws-user', userWs)

    const registry = {
      environments: {
        mainDirectory(envId) {
          return envDirs.get(envId) || ''
        },
      },
      list() {
        return Array.from(entities.values())
      },
      get(id) {
        return entities.get(id)
      },
      resolveBySession(sid) {
        for (const ws of entities.values()) {
          if (ws.sessionIds.includes(sid)) return ws
        }
        return undefined
      },
      async resolveByPath(dirPath) {
        const norm = String(dirPath)
          .replace(/[\\/]+/g, '/')
          .replace(/\/+$/, '')
          .toLowerCase()
        for (const ws of entities.values()) {
          const d = envDirs.get(ws.defaultEnvironmentId) || ''
          if (
            d
              .replace(/[\\/]+/g, '/')
              .replace(/\/+$/, '')
              .toLowerCase() === norm
          )
            return ws
        }
        return undefined
      },
      async create(dirPath, title) {
        const id = `ws-int-${++envSeq}`
        const envId = `env-int-${envSeq}`
        envDirs.set(envId, dirPath)
        const ws = makeEntity(id, envId, title || '')
        entities.set(id, ws)
        return ws
      },
    }

    assert.equal('path' in userWs, false)
    assert.equal(readWorkspacePath(userWs, registry), 'D:\\UserProj')
    assert.equal(readWorkspacePath({ workspaceId: 'v1', path: 'D:\\WireView' }, null), 'D:\\WireView')

    const mgr = createInternalWorkspaceManager({
      dataDir: tmpDir,
      workspaceRegistry: () => registry,
    })

    // Isolating a session owned by `ws-user` MUST pre-detach from `ws-user` before attaching to `temp`,
    // avoiding WORKSPACE_SESSION_OWNED and moving ownership cleanly.
    const iso = await mgr.isolateSessionToInternal('sess-owned-1', 'temp', { workspacePath: 'D:\\UserProj' })
    assert.equal(iso.attached, true)
    assert.equal(userWs.sessionIds.includes('sess-owned-1'), false)
    const tempWs = entities.get(iso.workspaceId)
    assert.ok(tempWs && tempWs.sessionIds.includes('sess-owned-1'))
    assert.ok(mgr.getKnownWorkspaceIds().includes(iso.workspaceId))

    // Rollback check: if target attach throws after detaching previous owner, previous owner is restored.
    await userWs.attachSession('sess-rollback')
    const origAttach = tempWs.attachSession
    tempWs.attachSession = async () => {
      throw new Error('simulated target attach failure')
    }
    const isoFail = await mgr.isolateSessionToInternal('sess-rollback', 'temp')
    tempWs.attachSession = origAttach
    assert.equal(isoFail.attached, false)
    assert.equal(userWs.sessionIds.includes('sess-rollback'), true, 'failed isolate must roll back to previous owner')
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 10. DSH 0.4.0 Sidechat 方案 A: `ctx.sidechat`, `forkSession`, and branch-promote
// ---------------------------------------------------------------------------

await test('DSH 0.4.0 attachSessionExclusive and extractEnvironmentMainDir enforce single-owner attachment with rollback', async () => {
  assert.equal(extractEnvironmentMainDir({ resources: [{ path: 'D:\\EnvMain' }] }), 'D:\\EnvMain')
  assert.equal(extractEnvironmentMainDir({ resources: [] }), '')
  assert.equal(extractEnvironmentMainDir(null), '')

  const makeWs = (id, initial = []) => {
    const s = new Set(initial)
    return {
      id,
      get sessionIds() {
        return Array.from(s)
      },
      async attachSession(sid) {
        s.add(sid)
      },
      async detachSession(sid) {
        s.delete(sid)
      },
    }
  }
  const wsA = makeWs('ws-a', ['sess-1'])
  const wsB = makeWs('ws-b', [])
  const registry = {
    list: () => [wsA, wsB],
    resolveBySession: (sid) => [wsA, wsB].find((w) => w.sessionIds.includes(sid)),
  }

  // Already owned -> no-op.
  const noop = await attachSessionExclusive(wsA, 'sess-1', registry)
  assert.equal(noop.alreadyAttached, true)
  assert.deepEqual(wsA.sessionIds, ['sess-1'])

  // Transfer from wsA -> wsB pre-detaches wsA first.
  const moved = await attachSessionExclusive(wsB, 'sess-1', registry)
  assert.equal(moved.attached, true)
  assert.deepEqual(wsA.sessionIds, [])
  assert.deepEqual(wsB.sessionIds, ['sess-1'])

  // Target attach throws -> rolls back to wsB so session is never stranded.
  const origAttach = wsA.attachSession
  wsA.attachSession = async () => {
    throw new Error('attach-boom')
  }
  await assert.rejects(() => attachSessionExclusive(wsA, 'sess-1', registry), /attach-boom/)
  wsA.attachSession = origAttach
  assert.deepEqual(wsB.sessionIds, ['sess-1'])
  assert.deepEqual(wsA.sessionIds, [])
})

await test('DSH 0.4.0 Sidechat uses built-in sessionController.forkSession (origin:side, latest-started, persistedEventCount, state cleanup) and branch-promotes via forkSession', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'fm-dsh040-sidechat-'))
  try {
    const store = createAiSidechatStore({ dataDir: tmpDir })
    await store.load()

    const appended = []
    let inboxCleared = false
    let renamedTitle = ''
    let isolateCalls = 0
    const archivedCalls = []
    const cancelledIds = []
    const stoppedPumps = []
    const renamedSessions = []
    const summaryForks = []
    const prompts = []
    let legacyForkCalls = 0

    const fakeSessionController = {
      async forkSession(sourceId, planner) {
        if (sourceId === 'main-1') {
          // Simulate a cold observation with 2 synthetic closers (cursor=44, persistedEventCount=43 -> last stored seq=42).
          const plan = await planner({
            header: { id: sourceId, origin: undefined },
            persistedEventCount: 43,
            cursor: 44,
          })
          assert.deepEqual(plan.cut, { kind: 'latest-started' })
          assert.deepEqual(plan.meta, { origin: 'side', parentSession: 'main-1' })

          const fakeSession = {
            id: 'side-native-1',
            inheritedEventCount: 1,
            async readEvents() {
              return [{ type: 'todo/write', data: { todos: [{ id: 't1', status: 'in_progress' }] } }]
            },
            append(type, data) {
              appended.push({ type, data })
            },
          }
          const fakeAgent = {
            session: fakeSession,
            inbox: {
              clear() {
                inboxCleared = true
              },
            },
          }
          const fakeAgentCtx = {
            get(key) {
              if (key === 'sessionTitle') {
                return {
                  rename(_sess, title) {
                    renamedTitle = title
                  },
                }
              }
              if (key === 'sessionProjections') {
                return {
                  getProjections() {
                    return {
                      values: {
                        todos: [{ id: 't1', status: 'in_progress' }],
                        plan: { active: true },
                        goal: { goal: { id: 'g1', revision: 2 }, updatedAt: 1000 },
                      },
                    }
                  },
                }
              }
              return null
            },
          }
          await plan.beforePresetMount(fakeAgentCtx, fakeAgent)
          await plan.afterPresetMount(fakeAgentCtx, fakeAgent)
          return { sessionId: 'side-native-1' }
        }
        if (sourceId === 'side-native-1') {
          // Branch-promote must use `forkSession(..., { cut: { kind: 'latest-started' } })` with NO origin:'side'.
          const plan = await planner({ header: { id: sourceId, origin: 'side' }, cursor: 50 })
          assert.deepEqual(plan.cut, { kind: 'latest-started' })
          assert.equal(plan.meta, undefined)
          return { sessionId: 'promoted-ord-1' }
        }
        throw new Error(`unexpected forkSession sourceId: ${sourceId}`)
      },
      async fork() {
        legacyForkCalls += 1
        return { sessionId: 'should-not-use-legacy-fork' }
      },
      async cancel(req) {
        cancelledIds.push(req && req.sessionId)
      },
      async rename(req) {
        renamedSessions.push(req)
      },
      async prompt(req) {
        prompts.push(req)
        return { accepted: true }
      },
    }

    const svc = createAiSidechatService({
      store,
      sessionController: () => fakeSessionController,
      turnSummaryStore: () => ({
        async recordFork(rec) {
          summaryForks.push(rec)
        },
      }),
      archiveSessionById: async (sid, opts) => {
        archivedCalls.push({ sid, opts })
        return { archived: true }
      },
      stopPump: (sid) => stoppedPumps.push(sid),
      syncPromotedSessionWorkspace: async ({ sessionId }) => ({
        workspaceId: 'ws-parent-1',
        workspacePath: 'D:\\Repo',
        sessionId,
      }),
      isolateSessionToInternal: async () => {
        isolateCalls += 1
        return { ok: true, attached: true }
      },
    })

    const created = await svc.forkAndSend({
      parentSessionId: 'main-1',
      prompt: '这个架构为什么这样设计？',
      workspacePath: 'D:\\Repo',
    })
    assert.equal(created.ok, true)
    assert.equal(created.sessionId, 'side-native-1')
    assert.equal(created.sidechat.nativeOrigin, 'side')
    assert.equal(created.sidechat.forkAtSeq, 42, 'must use persistedEventCount - 1 rather than synthetic cold cursor')
    assert.equal(inboxCleared, true)
    assert.equal(renamedTitle, '这个架构为什么这样设计？')
    assert.equal(isolateCalls, 0, 'native origin:side session must NOT trigger temp workspace isolation')
    assert.equal(
      appended.some((e) => e.type === 'todo/write' && e.data.todos.length === 0),
      true,
    )
    assert.equal(
      appended.some((e) => e.type === 'plan/mode' && e.data.active === false),
      true,
    )
    assert.equal(
      appended.some((e) => e.type === 'goal/change' && e.data.operation === 'clear' && e.data.cleared.revision === 3),
      true,
    )
    assert.equal(prompts.length, 1)

    // Promote an immutable origin:'side' session -> uses forkSession (latest-started), cancels & archives with stopActivity:true,
    // resolves real workspaceId, preserves archived:true across disk reload, and keeps original side child hidden.
    const promoted = await svc.promote({ sessionId: 'side-native-1' })
    assert.equal(promoted.ok, true)
    assert.equal(promoted.promotedVia, 'fork')
    assert.equal(promoted.sessionId, 'promoted-ord-1')
    assert.equal(promoted.originalSessionId, 'side-native-1')
    assert.equal(promoted.workspaceId, 'ws-parent-1')
    assert.equal(promoted.workspacePath, 'D:\\Repo')
    assert.equal(promoted.sidechat.archived, true)
    assert.equal(legacyForkCalls, 0, 'promote must prefer forkSession over fork so active/uncompleted turns work')
    assert.deepEqual(cancelledIds, ['side-native-1'])
    assert.deepEqual(stoppedPumps, ['side-native-1'])
    assert.deepEqual(archivedCalls, [{ sid: 'side-native-1', opts: { stopActivity: true } }])
    assert.deepEqual(renamedSessions, [{ sessionId: 'promoted-ord-1', title: '这个架构为什么这样设计？' }])
    assert.equal(
      summaryForks.some((f) => f.childSessionId === 'promoted-ord-1' && f.forkAtSeq === 50 && f.isSidechat === false),
      true,
    )
    assert.equal(
      store.isHidden('side-native-1'),
      true,
      'original archived side child stays hidden after branch-promote',
    )
    assert.equal(store.isHidden('promoted-ord-1'), false, 'newly promoted ordinary session must be visible')

    // Reload store from disk to verify `archived: true` and `nativeOrigin: 'side'` survive persistence.
    const reloadedStore = createAiSidechatStore({ dataDir: tmpDir })
    await reloadedStore.load()
    const reloadedRec = reloadedStore.get('side-native-1')
    assert.equal(reloadedRec.archived, true)
    assert.equal(reloadedRec.promoted, true)
    assert.equal(reloadedRec.promotedSessionId, 'promoted-ord-1')
    assert.equal(reloadedRec.nativeOrigin, 'side')
    assert.equal(reloadedStore.isHidden('side-native-1'), true)

    // Priority 1: when official `@deepseek-ai/dsh-client-ui-sidechat` (`ctx.sidechat`) is mounted, reuse `sidechat.fork`,
    // resolve non-null `forkAtSeq` via `sessionQuery.observeSession`, and dispose the observation lease!
    const officialCalls = []
    let obsDisposed = false
    const svcOfficial = createAiSidechatService({
      store,
      sidechat: () => ({
        async fork(req) {
          officialCalls.push(req)
          return { sessionId: 'side-official-1' }
        },
      }),
      sessionQuery: () => ({
        async observeSession(sid, opts) {
          assert.equal(sid, 'main-1')
          assert.equal(opts.projectionMode, 'none')
          return {
            persistedEventCount: 16,
            cursor: 18,
            [Symbol.dispose]() {
              obsDisposed = true
            },
          }
        },
      }),
      sessionController: () => ({
        async forkSession() {
          throw new Error('must prefer ctx.sidechat.fork when installed')
        },
        async prompt() {
          return { accepted: true }
        },
      }),
      isolateSessionToInternal: async () => {
        isolateCalls += 1
        return { ok: true, attached: true }
      },
    })
    const offRes = await svcOfficial.forkAndSend({
      parentSessionId: 'main-1',
      prompt: '复用官方插件测试',
      workspacePath: 'D:\\Repo',
    })
    assert.equal(offRes.ok, true)
    assert.equal(offRes.sessionId, 'side-official-1')
    assert.equal(offRes.sidechat.nativeOrigin, 'side')
    assert.equal(offRes.sidechat.forkAtSeq, 15, 'official sidechat.fork path must still record exact forkAtSeq')
    assert.equal(obsDisposed, true, 'sessionQuery observation lease MUST be disposed')
    assert.deepEqual(officialCalls, [{ sessionId: 'main-1', titlePrefix: '复用官方插件测试' }])
    assert.equal(isolateCalls, 0)

    // `replaceMigrated` must preserve `nativeOrigin: 'side'` across workspace relocation (and null for non-native).
    await store.register({
      sessionId: 'legacy-sc-1',
      parentSessionId: 'main-1',
      workspacePath: 'D:\\Repo',
      title: '旧记录',
    })
    assert.equal(store.get('legacy-sc-1').nativeOrigin, null)
    await store.replaceMigrated([
      {
        oldSessionId: 'side-official-1',
        newSessionId: 'side-official-moved',
        newParentSessionId: 'main-moved',
        workspacePath: 'D:\\MovedRepo',
      },
      {
        oldSessionId: 'legacy-sc-1',
        newSessionId: 'legacy-sc-moved',
        newParentSessionId: 'main-moved',
        workspacePath: 'D:\\MovedRepo',
      },
    ])
    assert.equal(store.get('side-official-moved').nativeOrigin, 'side')
    assert.equal(store.get('legacy-sc-moved').nativeOrigin, null)

    // Diagnostics prefers DSH 0.4.0 `remote:session` colon key and falls back to `remote.session`.
    const bootReports = []
    const diag = createDiagnostics({
      rpc: async (_action, payload) => {
        bootReports.push(payload)
      },
      trace: () => {},
      React: { version: '19.0.0' },
    })
    const colonSession = { list: async () => ({ items: [] }) }
    const colonCtx = {
      get(key) {
        if (key === 'remote:session') return colonSession
        return null
      },
    }
    assert.equal(diag.sessionApi(colonCtx), colonSession)
    diag.report(colonCtx)
    assert.equal(bootReports.length, 1)
    assert.equal(bootReports[0].hasSessionRemote, true)
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
})

console.log(`PASS (${passed} checks)`)

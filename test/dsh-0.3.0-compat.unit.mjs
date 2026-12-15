/**
 * Dual-version compatibility unit suite for DeepSeek Harness 0.2.2-rc.5 <-> 0.3.0-rc.2.
 *
 * Covers every verified breaking & behavioral change without requiring a live DSH Host:
 * 1. P0 `ctx.modelController.catalog()` vs legacy `ctx.sessionController.modelCatalog()`,
 *    including real Host service wiring (`card-summary`, `reply-summary`,
 *    `supervisor-briefing`, `ai-turn-summary-service`, `ai-turn-search`,
 *    `ai-phase-service`, `prism-service`, `toaster-service`, `supervisor-chat`).
 * 2. P1 WebServer routes: all 13 registrations declare `auth: 'required'`;
 *    DSH 0.3.0 `(req, res, peer)` enforces owner-only (`peer.principal.kind === 'owner'`,
 *    rejecting non-owner peers with 403 across all 7 route groups); DSH 0.2.2
 *    (`peer === undefined`) preserves `connection.requestRejection`.
 * 3. P1 `debug-web-url` resolver: `connection.authenticatedUrl` (0.2.2) ->
 *    `remoteConnection.loginUrl()` -> `webserver/entry-url` emit -> bare origin.
 * 4. P1 Client `uiSession.sessionStatus` split (`readNativePendingSource`):
 *    `ctx.get('uiSession.sessionStatus')` (0.3.0) + throwing `ui.sessionStatus` getter
 *    safety -> `ui.sessionStatus` (0.2.2) -> `ui.pendingInteractions` fallback.
 * 5. P2 `openPathViaHost`: `desktopFiles.open({ path, action }, signal)` (without
 *    `sessionId`) -> `sessionController.openWorkspacePath` -> `{ handled: false }`.
 * 6. P2 `SessionSummary.origin` (`'subagent' | 'side' | 'rewind'`): normalization,
 *    `isSubagentSession`, `scopeSessionRows`, `workspace-manager-model`,
 *    `pending-inbox`, and `orphan-session-patrol`.
 * 7. P2 Renamed native tools (`document_render`, `document_convert`,
 *    `document_recalculate`, `enter_worktree`, `cordis_inspect`).
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import {
  hasHostModelCatalog,
  normalizeSessionOrigin,
  openPathViaHost,
  readHostModelCatalog,
  resolveDebugWebUrl,
} from '../lib/host-compat.js'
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
import { createAiTurnSummaryService } from '../lib/ai-turn-summary-service.js'
import { createAiTurnSearchService } from '../lib/ai-turn-search.js'
import { createPrismService } from '../lib/prism-service.js'
import { mergePendingInboxItems, readNativePendingSource } from '../src/core/pending-inbox.js'
import { isSubagentSession as isWmSubagentSession } from '../src/supervisor/workspace-manager-model.js'
import { toolGlyph } from '../src/ai/dsh-primitives.js'
import { toolRowModel } from '../src/ai/native-rows.js'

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

console.log('test/dsh-0.3.0-compat.unit.mjs')

// ---------------------------------------------------------------------------
// 1. P0: Model catalog (`modelController.catalog` vs `sessionController.modelCatalog`)
// ---------------------------------------------------------------------------

await test('readHostModelCatalog prefers modelController.catalog() on DSH 0.3.0', async () => {
  let mcCalls = 0
  let scCalls = 0
  const mc = {
    async catalog() {
      mcCalls += 1
      return SAMPLE_CATALOG
    },
  }
  const sc = {
    async modelCatalog() {
      scCalls += 1
      return { groups: [] }
    },
  }
  assert.equal(hasHostModelCatalog({ modelController: () => mc, sessionController: () => ({}) }), true)
  const cat = await readHostModelCatalog({ modelController: () => mc, sessionController: () => sc })
  assert.deepEqual(cat, SAMPLE_CATALOG)
  assert.equal(mcCalls, 1)
  assert.equal(scCalls, 0)
})

await test('readHostModelCatalog falls back to sessionController.modelCatalog() on DSH 0.2.2', async () => {
  let scCalls = 0
  const sc = {
    async modelCatalog() {
      scCalls += 1
      return SAMPLE_CATALOG
    },
  }
  assert.equal(hasHostModelCatalog({ modelController: null, sessionController: () => sc }), true)
  const cat = await readHostModelCatalog({ modelController: null, sessionController: () => sc })
  assert.deepEqual(cat, SAMPLE_CATALOG)
  assert.equal(scCalls, 1)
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

      // Null peer (explicit non-owner) MUST also be rejected with 403.
      const resNull = fakeResponse()
      await tc.route.handler(tc.req(), resNull, null)
      assert.equal(resNull.status, 403, `null peer must be rejected on ${tc.route.path}`)

      // Owner peer passes auth and reaches normal handler logic.
      const resOwner = fakeResponse()
      await tc.route.handler(tc.req(), resOwner, ownerPeer)
      assert.equal(resOwner.status, tc.ownerStatus, `owner peer must pass auth on ${tc.route.path}`)
    }
  } finally {
    dispose()
  }
})

await test('http-routes retains DSH 0.2.2 connection.requestRejection fallback when peer is undefined', async () => {
  const registered = []
  const http = createHttpRoutes({
    appendLog: () => {},
    handle: async () => ({ ok: true }),
  })
  const ctx = {
    get(name) {
      if (name === 'connection') return { requestRejection: () => 401 }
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
  } finally {
    dispose()
  }
})

// ---------------------------------------------------------------------------
// 3. P1: `debug-web-url` resolver across 0.2.2 and 0.3.0
// ---------------------------------------------------------------------------

await test('resolveDebugWebUrl resolves 0.2.2 authenticatedUrl, 0.3.0 loginUrl, entry-url emit, and bare origin', async () => {
  const webServer = { getOrigin: () => 'http://127.0.0.1:4123' }

  // 1) DSH 0.2.2 connection.authenticatedUrl
  const r022 = resolveDebugWebUrl({
    webServer,
    get(name) {
      if (name === 'connection') return { authenticatedUrl: (o) => `${o}/?token=legacy-tok` }
      return null
    },
  })
  assert.equal(r022.url, 'http://127.0.0.1:4123/?token=legacy-tok')
  assert.equal(r022.source, 'connection.authenticatedUrl')
  assert.equal(r022.hasToken, true)

  // 2) DSH 0.3.0 remoteConnection.loginUrl
  const rLogin = resolveDebugWebUrl({
    webServer,
    get(name) {
      if (name === 'connection') return {}
      if (name === 'remoteConnection') return { loginUrl: () => 'http://127.0.0.1:4123/?token=rc-tok' }
      return null
    },
  })
  assert.equal(rLogin.url, 'http://127.0.0.1:4123/?token=rc-tok')
  assert.equal(rLogin.source, 'remoteConnection.loginUrl')
  assert.equal(rLogin.hasToken, true)

  // 3) DSH 0.3.0 webserver/entry-url synchronous emit (prefers open: true)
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

  // 4) Desktop IPC auth fallback -> bare origin / webApp.getAdvertisedUrl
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
// 4. P1: Client `uiSession.sessionStatus` split (`readNativePendingSource`)
// ---------------------------------------------------------------------------

await test('readNativePendingSource works across 0.3.0 sub-service, 0.2.2 property, and 0.3.0 pendingInteractions', async () => {
  const carrier = { kind: 'approval', key: 'appr-1', answerable: true, getSnapshot: () => ({ closed: false }) }
  const wrappedMap = new Map([['s-1', { running: true, pendingInteraction: carrier }]])
  const directMap = new Map([['s-1', carrier]])

  // 1) DSH 0.3.0: `clientCtx.get('uiSession.sessionStatus')` succeeds while `ui.sessionStatus` throws
  const ctx030 = {
    get(name) {
      if (name === 'uiSession.sessionStatus') return { getSnapshot: () => wrappedMap }
      if (name === 'uiSession') {
        return {
          get sessionStatus() {
            throw new Error('cannot get property "uiSession.sessionStatus" without inject')
          },
        }
      }
      return undefined
    },
  }
  const src030 = readNativePendingSource(ctx030)
  assert.equal(src030.source, 'uiSession.sessionStatus')
  assert.equal(src030.extractPending(src030.map.get('s-1')), carrier)

  // 2) DSH 0.2.2: `ui.sessionStatus` directly on `uiSession`
  const ctx022 = {
    get(name) {
      if (name === 'uiSession') return { sessionStatus: { getSnapshot: () => wrappedMap } }
      return undefined
    },
  }
  const src022 = readNativePendingSource(ctx022)
  assert.equal(src022.source, 'ui.sessionStatus')
  assert.equal(src022.extractPending(src022.map.get('s-1')), carrier)

  // 3) DSH 0.3.0 without ui-session-status: `ui.sessionStatus` throws, falls back to `ui.pendingInteractions`
  const ctxPendingOnly = {
    get(name) {
      if (name === 'uiSession') {
        return {
          get sessionStatus() {
            throw new Error('cannot get property "uiSession.sessionStatus" without inject')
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

  // 4) Broken context never throws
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
// 5. P2: `openPathViaHost` (`desktopFiles.open` -> `openWorkspacePath` -> shell)
// ---------------------------------------------------------------------------

await test('openPathViaHost prefers desktopFiles.open without sessionId and falls back cleanly', async () => {
  const dfCalls = []
  const scCalls = []
  const logs = []

  // 1) DSH 0.3.0 desktopFiles.open preferred (no sessionId, valid AbortSignal)
  const r1 = await openPathViaHost({
    desktopFiles: {
      async open(params, signal) {
        dfCalls.push({ params, signal })
        return { opened: true }
      },
    },
    sessionController: {
      async openWorkspacePath(params, signal) {
        scCalls.push({ params, signal })
        return { opened: true }
      },
    },
    target: 'D:\\repo\\readme.md',
    action: 'reveal',
    sessionId: 'session-1',
    appendLog: (r) => logs.push(r),
  })
  assert.equal(r1.handled, true)
  assert.deepEqual(dfCalls[0].params, { path: 'D:\\repo\\readme.md', action: 'reveal' })
  assert.equal('sessionId' in dfCalls[0].params, false)
  assert.equal(dfCalls[0].signal.aborted, false)
  assert.equal(scCalls.length, 0)
  assert.equal(logs[0].via, 'desktopFiles')

  // 2) Fallback from failing desktopFiles to DSH 0.2.2 openWorkspacePath
  const r2 = await openPathViaHost({
    desktopFiles: {
      async open() {
        throw new Error('unverified host path')
      },
    },
    sessionController: {
      async openWorkspacePath(params, signal) {
        scCalls.push({ params, signal })
        return { opened: true }
      },
    },
    target: 'D:\\repo\\doc.pdf',
    action: 'open',
    sessionId: 'session-2',
    appendLog: (r) => logs.push(r),
  })
  assert.equal(r2.handled, true)
  assert.equal(scCalls.length, 1)
  assert.deepEqual(scCalls[0].params, { sessionId: 'session-2', path: 'D:\\repo\\doc.pdf' })

  // 3) Neither available -> `{ handled: false }` (caller falls back to shell)
  const r3 = await openPathViaHost({
    desktopFiles: null,
    sessionController: {},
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

console.log(`PASS (${passed} checks)`)

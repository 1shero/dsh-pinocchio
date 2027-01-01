// Unit tests for Upstream Evidence Board Host wiring:
// - Pluggable component toggle (`pinocchio-upstream`), manifests & exports
// - Action catalog 1:1 registration & strict privacy redaction (zero leak to log.jsonl)
// - Hidden session invariant across workspace metrics & orphan patrol whitelist
// - Component disabled gate & independence from pinocchio-ai
// - >256KB centered line-window preview helper (`readTextLineWindow`)
import { strict as assert } from 'node:assert'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Readable } from 'node:stream'
import { upstreamActive, setUpstreamActive } from '../lib/upstream.js'
import { setAiActive } from '../lib/ai.js'
import { apply as applyUpstreamComponent } from '../lib/upstream-component.js'
import { createUpstreamStore } from '../lib/upstream-store.js'
import { ACTION_NAMES, hasAction, summarizeAction } from '../lib/action-catalog.js'
import { createOrphanSessionPatrol } from '../lib/orphan-session-patrol.js'
import {
  computeWorkspaceMetrics,
  buildWorkspaceSessions,
  buildWorkspacePreview,
  scopeSessionRows,
} from '../lib/workspace-metrics.js'
import { createWorkspaceMetricsService } from '../lib/workspace-metrics-service.js'
import { readTextLineWindow, TEXT_LIMIT } from '../lib/preview.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const pkgRoot = path.resolve(here, '..')

const EXPECTED_UPSTREAM_ACTIONS = [
  'upstreamBoardList',
  'upstreamBoardGet',
  'upstreamBoardStart',
  'upstreamBoardExpand',
  'upstreamBoardSynthesize',
  'upstreamBoardAudit',
  'upstreamBoardUpdate',
  'upstreamBoardStatus',
  'upstreamBoardCancel',
  'upstreamBoardClose',
  'upstreamBoardDelete',
  'upstreamDiagGet',
  'upstreamDiagProbe',
  'upstreamResetAll',
]

async function testComponentToggleAndManifests() {
  setUpstreamActive(false)
  assert.equal(upstreamActive(), false, 'upstreamActive starts false')

  let cleanup = null
  applyUpstreamComponent({
    effect(factory) {
      cleanup = factory()
    },
  })
  assert.equal(upstreamActive(), true, 'apply(ctx) enables upstream component')
  assert.equal(typeof cleanup, 'function', 'apply(ctx) registers disposal callback')
  cleanup()
  assert.equal(upstreamActive(), false, 'disposal disables upstream component')

  const pkg = JSON.parse(fs.readFileSync(path.join(pkgRoot, 'package.json'), 'utf8'))
  assert.equal(pkg.exports['./upstream'], './lib/upstream-component.js', 'package.json exports ./upstream')

  const patch = fs.readFileSync(path.join(pkgRoot, 'cordis.patch.yml'), 'utf8')
  assert.ok(patch.includes('id: pinocchio-upstream'), 'cordis.patch.yml registers pinocchio-upstream')
  assert.ok(patch.includes("name: 'dsh-pinocchio/upstream'"), 'cordis.patch.yml points to dsh-pinocchio/upstream')

  const releaseScript = fs.readFileSync(path.join(pkgRoot, 'scripts', 'build-release.mjs'), 'utf8')
  assert.ok(releaseScript.includes('pinocchio-upstream'), 'build-release.mjs documents upstream component')
  assert.ok(releaseScript.includes('九个条目'), 'build-release.mjs documents all 9 components')

  const checkImports = fs.readFileSync(path.join(pkgRoot, 'scripts', 'check-imports.mjs'), 'utf8')
  assert.ok(checkImports.includes("['upstream', 2]"), 'check-imports.mjs registers upstream at Layer 2')
}

async function testActionCatalogAndLogRedaction() {
  for (const name of EXPECTED_UPSTREAM_ACTIONS) {
    assert.equal(hasAction(name), true, `ACTION_NAMES includes ${name}`)
    assert.ok(ACTION_NAMES.includes(name), `ACTION_NAMES lists ${name}`)
  }

  const secretSelection = 'SECRET_SELECTION_TEXT_XYZ_999'
  const secretPrompt = 'SECRET_USER_QUESTION_ABC_888'
  const secretRawReply = 'SECRET_MODEL_RAW_REPLY_777'

  const startSum = summarizeAction('upstreamBoardStart', {
    boardId: 'ub-1',
    originFilePath: 'D:\\Repo\\secret.js',
    selectedText: secretSelection,
    originPrompt: secretPrompt,
    contextBefore: 'SECRET_BEFORE_CONTEXT',
    contextAfter: 'SECRET_AFTER_CONTEXT',
    rawReplyText: secretRawReply,
  })
  const startJson = JSON.stringify(startSum)
  assert.equal(startJson.includes(secretSelection), false, 'start summary never logs selectedText')
  assert.equal(startJson.includes(secretPrompt), false, 'start summary never logs originPrompt')
  assert.equal(startJson.includes('SECRET_BEFORE_CONTEXT'), false, 'start summary never logs context')

  const expandSum = summarizeAction('upstreamBoardExpand', {
    boardId: 'ub-1',
    targetNodeId: 'n1',
    userQuestion: secretPrompt,
  })
  assert.equal(JSON.stringify(expandSum).includes(secretPrompt), false, 'expand summary never logs userQuestion')
  assert.equal(expandSum.boardId, 'ub-1')
  assert.equal(expandSum.targetNodeId, 'n1')

  const diagSum = summarizeAction('upstreamDiagGet', {
    boardId: 'ub-1',
    promptText: secretPrompt,
    rawReplyText: secretRawReply,
  })
  assert.equal(JSON.stringify(diagSum).includes(secretPrompt), false, 'diagGet summary never logs promptText')
  assert.equal(JSON.stringify(diagSum).includes(secretRawReply), false, 'diagGet summary never logs rawReplyText')

  const updateSum = summarizeAction('upstreamBoardUpdate', {
    boardId: 'ub-1',
    op: 'moveNode',
    title: 'SECRET_TITLE',
  })
  assert.equal(updateSum.boardId, 'ub-1')
  assert.equal(updateSum.op, 'moveNode')
  assert.equal(JSON.stringify(updateSum).includes('SECRET_TITLE'), false)

  // Verify index.js gates every upstream RPC on upstreamActive() and NOT aiActive().
  const indexSrc = fs.readFileSync(path.join(pkgRoot, 'index.js'), 'utf8')
  assert.ok(indexSrc.includes('upstream: upstreamActive()'), 'info exposes upstream: upstreamActive()')
  assert.ok(indexSrc.includes('upstreamSessionIds'), 'index.js exposes upstreamSessionIds')
  assert.ok(indexSrc.includes('upstreamStore.isHiddenSession'), 'isHiddenSessionId merges upstreamStore')
  assert.ok(indexSrc.includes('isUpstreamSessionId'), 'orphanSessionPatrol receives isUpstreamSessionId whitelist')
  for (const name of EXPECTED_UPSTREAM_ACTIONS) {
    assert.ok(indexSrc.includes(`case '${name}':`), `index.js dispatches ${name}`)
  }
}

async function testHiddenSessionInvariantAndOrphanPatrolWhitelist() {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-upstream-hide-'))
  try {
    const store = createUpstreamStore({ dataDir: dir })
    await store.createBoard({
      boardId: 'ub-hide-1',
      title: '隐藏墙',
      workspaceRoot: 'D:\\UserProj',
      originFilePath: 'D:\\UserProj\\app.js',
      originFileName: 'app.js',
      agentSessionId: 'up-hidden-1',
      agentArchived: false,
      nodes: [{ nodeId: 'origin', label: '原点', kind: 'origin', depth: 0 }],
      edges: [],
    })
    await store.createBoard({
      boardId: 'ub-hide-2',
      title: '归档隐藏墙',
      workspaceRoot: 'D:\\UserProj',
      originFilePath: 'D:\\UserProj\\app.js',
      originFileName: 'app.js',
      agentSessionId: 'up-hidden-archived',
      agentArchived: true,
      nodes: [{ nodeId: 'origin', label: '原点', kind: 'origin', depth: 0 }],
      edges: [],
    })

    const hiddenIds = store.getHiddenSessionIds()
    assert.ok(hiddenIds.includes('up-hidden-1'))
    assert.ok(hiddenIds.includes('up-hidden-archived'))

    const rawSessions = [
      { sessionId: 'normal-1', cwd: 'D:\\UserProj', updatedAt: 3000, running: false },
      { sessionId: 'up-hidden-1', cwd: 'D:\\UserProj', updatedAt: 4000, running: true },
      {
        sessionId: 'up-hidden-1-sub',
        cwd: 'D:\\UserProj',
        origin: 'subagent',
        parentSessionId: 'up-hidden-1',
        updatedAt: 4100,
        running: false,
      },
      { sessionId: 'up-hidden-archived', cwd: 'D:\\UserProj', updatedAt: 2000, running: false },
    ]
    const workspaces = [
      {
        workspaceId: 'ws-1',
        path: 'D:\\UserProj',
        title: 'UserProj',
        sessionIds: ['normal-1', 'up-hidden-1', 'up-hidden-archived'],
      },
    ]

    // 1. workspace-metrics pure helpers completely exclude upstream sessions & their subagents
    const scoped = scopeSessionRows(rawSessions, {
      archivedSessionIds: ['up-hidden-archived'],
      includeArchived: true,
      hiddenSessionIds: hiddenIds,
    })
    assert.deepEqual(
      scoped.inScope.map((r) => r.sessionId),
      ['normal-1'],
      'scopeSessionRows excludes upstream session, archived upstream session & its subagent',
    )
    assert.deepEqual(scoped.subagents, [], 'scopeSessionRows excludes upstream subagents')

    const metrics = computeWorkspaceMetrics({
      workspace: workspaces[0],
      sessions: rawSessions,
      archivedSessionIds: ['up-hidden-archived'],
      includeArchived: true,
      hiddenSessionIds: hiddenIds,
    })
    assert.equal(metrics.sessionCount, 1, 'workspaceMetrics counts only normal session')

    const wsSessions = buildWorkspaceSessions({
      sessions: rawSessions,
      archivedSessionIds: ['up-hidden-archived'],
      includeArchived: true,
      hiddenSessionIds: hiddenIds,
    })
    assert.deepEqual(
      wsSessions.map((s) => s.id || s.sessionId),
      ['normal-1'],
      'workspaceSessions excludes upstream sessions',
    )

    const preview = buildWorkspacePreview({
      workspace: workspaces[0],
      sessions: rawSessions,
      archivedSessionIds: ['up-hidden-archived'],
      includeArchived: true,
      hiddenSessionIds: hiddenIds,
    })
    assert.deepEqual(
      preview.sessions.map((s) => s.id || s.sessionId),
      ['normal-1'],
      'workspacePreview excludes upstream sessions',
    )

    // 2. workspaceMetricsService end-to-end filtering
    const metricsSvc = createWorkspaceMetricsService({
      sessionController: () => ({ list: async () => ({ items: rawSessions }) }),
      workspaceViews: () => workspaces,
      archivedSessionIds: () => ['up-hidden-archived'],
      hiddenSessionIds: () => store.getHiddenSessionIds(),
    })
    const svcSummary = await metricsSvc.summary({ includeArchived: true })
    assert.equal(svcSummary.workspaces[0].sessionCount, 1, 'workspaceMetricsService summary excludes upstream sessions')
    assert.equal(
      svcSummary.workspaces[0].activeSessionCount,
      0,
      'running upstream session never marks workspace active',
    )
    const svcCards = await metricsSvc.cards({ includeArchived: true })
    assert.equal(svcCards.cards.length, 1)
    assert.equal(svcCards.cards[0].activeSessionId, null, 'workspaceCards never points activeSessionId at upstream')
    assert.equal(svcCards.cards[0].status.busy, false, 'workspaceCards never marks workspace busy for upstream')
    const svcSessions = await metricsSvc.sessions({ workspaceId: 'ws-1', includeArchived: true })
    assert.deepEqual(
      svcSessions.sessions.map((s) => s.id || s.sessionId),
      ['normal-1'],
      'workspaceMetricsService.sessions excludes upstream sessions',
    )
    const svcPreview = await metricsSvc.preview({ workspaceId: 'ws-1', includeArchived: true })
    assert.deepEqual(
      svcPreview.sessions.map((s) => s.id || s.sessionId),
      ['normal-1'],
      'workspaceMetricsService.preview excludes upstream sessions',
    )
    const svcBriefing = await metricsSvc.briefingContext('ws-1', { includeArchived: true })
    assert.deepEqual(
      svcBriefing.parentSessions.map((s) => s.sessionId),
      ['normal-1'],
      'supervisor briefingContext excludes upstream sessions',
    )
    const svcOrdinary = await metricsSvc.allOrdinarySessions({})
    assert.deepEqual(
      svcOrdinary.map((s) => s.sessionId),
      ['normal-1'],
      'allOrdinarySessions excludes upstream sessions',
    )
    metricsSvc.dispose()

    // 3. orphan-session-patrol MUST whitelist upstream sessions and their subagent children
    const patrol = createOrphanSessionPatrol({
      dataDir: dir,
      sessionController: () => ({ list: async () => ({ items: rawSessions }) }),
      workspaceViews: () => [
        { workspaceId: 'ws-1', path: 'D:\\UserProj', title: 'UserProj', sessionIds: ['normal-1'] },
      ],
      archivedSessionIds: () => ['up-hidden-archived'],
      isUpstreamSessionId: (sid) => Boolean(store.getBySessionId(sid)),
    })
    const scanRes = await patrol.scan()
    assert.equal(scanRes.ok, true)
    assert.equal(
      scanRes.items.some((it) => it.sessionId.startsWith('up-hidden')),
      false,
      'orphan patrol never flags upstream sessions or their child subagents as orphans',
    )

    await store.close()
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
  }
}

async function testLargeFileCenteredLineWindow() {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-upstream-win-'))
  try {
    const bigPath = path.join(dir, 'novel.txt')
    // Generate > 300 KB text file (~5000 lines, ~70 bytes each)
    const totalLines = 5000
    const lines = Array.from(
      { length: totalLines },
      (_, i) => `Line ${String(i + 1).padStart(5, '0')}: ${'x'.repeat(58)}`,
    )
    await fsp.writeFile(bigPath, lines.join('\n'), 'utf8')
    const stat = await fsp.stat(bigPath)
    assert.ok(stat.size > TEXT_LIMIT, 'test fixture exceeds TEXT_LIMIT (256 KB)')

    const win = await readTextLineWindow(bigPath, 4500, 4505, { radius: 200 })
    assert.equal(win.windowed, true)
    assert.equal(win.lineOffset, 4300, 'starts 200 lines before target 4500')
    assert.equal(win.totalLines, totalLines)
    const outLines = win.text.split('\n')
    assert.equal(outLines[0].startsWith('Line 04300:'), true, 'first line matches lineOffset')
    assert.equal(outLines[200].startsWith('Line 04500:'), true, 'target line sits at exact offset')
    assert.equal(outLines[outLines.length - 1].startsWith('Line 04705:'), true, 'ends 200 lines after targetLineEnd')

    // Clamping when target exceeds totalLines
    const clamped = await readTextLineWindow(bigPath, 99999, 99999, { radius: 50 })
    assert.equal(clamped.windowed, true)
    assert.equal(clamped.totalLines, totalLines)
    assert.ok(clamped.lineOffset >= 1 && clamped.lineOffset <= totalLines)
    assert.ok(clamped.text.includes('Line 05000:'), 'clamped window reaches end of file cleanly')
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
  }
}

async function testLiveHostDisabledGateAndAiIndependence() {
  const tempLocalAppData = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-upstream-host-live-'))
  const prevLocalAppData = process.env.LOCALAPPDATA
  process.env.LOCALAPPDATA = tempLocalAppData
  const cleanups = []
  try {
    const routes = new Map()
    const fakeSessionController = {
      create: async () => ({ sessionId: 'live-sess-1' }),
      prompt: async () => ({ ok: true }),
      state: async () => ({ running: false, pendingInput: [] }),
      events: async () => ({ records: [] }),
      cancel: async () => ({ ok: true }),
      list: async () => ({ items: [] }),
    }
    const fakeWebServer = {
      register(spec) {
        routes.set(spec.path, spec.handler)
        return () => routes.delete(spec.path)
      },
    }
    const fakeCtx = {
      webServer: fakeWebServer,
      get(name) {
        if (name === 'webServer') return fakeWebServer
        if (name === 'sessionController') return fakeSessionController
        if (name === 'permissionPresets') {
          return {
            catalog: () => ({ options: [{ value: 'ro-preset' }] }),
            resolve: () => ({ sandbox: 'read-only', approval: 'never' }),
            set: () => {},
          }
        }
        return null
      },
      effect(fn) {
        const stop = fn()
        if (typeof stop === 'function') cleanups.push(stop)
      },
      inject() {},
      on() {
        return () => {}
      },
    }

    const hostMod = await import('../index.js')
    hostMod.apply(fakeCtx)
    const rpcHandler = routes.get('/api/pinocchio/rpc')
    assert.equal(typeof rpcHandler, 'function', 'Host registered /api/pinocchio/rpc route')

    const callRpc = async (action, payload = {}) => {
      const bodyStr = JSON.stringify({ action, payload })
      const req = Readable.from([Buffer.from(bodyStr, 'utf8')])
      req.method = 'POST'
      req.url = '/api/pinocchio/rpc'
      req.headers = { 'content-type': 'application/json' }
      let statusCode = 200
      let chunks = ''
      const res = {
        statusCode: 200,
        headersSent: false,
        setHeader() {},
        writeHead(code) {
          statusCode = code
        },
        end(data) {
          if (data) chunks += Buffer.isBuffer(data) ? data.toString('utf8') : String(data)
        },
      }
      await rpcHandler(req, res, { principal: { kind: 'owner' } })
      const parsed = JSON.parse(chunks || '{}')
      assert.equal(parsed.ok, true, `RPC transport succeeded for ${action}: ${chunks}`)
      return { statusCode, body: parsed.value }
    }

    // 1. Upstream disabled: info.upstream === false, ALL 14 upstream* RPCs return { ok: false, disabled: true },
    //    and upstream.db MUST NOT be created on disk.
    setUpstreamActive(false)
    setAiActive(false)
    const infoOff = await callRpc('info')
    assert.equal(infoOff.body.upstream, false, 'info.upstream is false when component disabled')
    for (const action of EXPECTED_UPSTREAM_ACTIONS) {
      const r = await callRpc(action, { boardId: 'ub-1' })
      assert.equal(r.body.ok, false, `${action} rejected when disabled`)
      assert.equal(r.body.disabled, true, `${action} returns disabled:true when disabled`)
    }
    const dbFile = path.join(tempLocalAppData, 'dsh-pinocchio', 'upstream', 'upstream.db')
    assert.equal(fs.existsSync(dbFile), false, 'upstream.db NOT initialized when component disabled')

    // 2. Upstream enabled while AI panel is disabled (aiActive() === false): upstream works independently!
    setUpstreamActive(true)
    setAiActive(false)
    const infoOnAiOff = await callRpc('info')
    assert.equal(infoOnAiOff.body.upstream, true, 'info.upstream is true when enabled')
    assert.equal(infoOnAiOff.body.ai, false, 'info.ai remains false')
    const probeRes = await callRpc('upstreamDiagProbe', { cwd: tempLocalAppData })
    assert.equal(probeRes.body.ok, true, 'upstreamDiagProbe succeeds even when pinocchio-ai is disabled')
    assert.equal(probeRes.body.componentActive, true)
    assert.equal(probeRes.body.hostCapabilities.readonlyPresetId, 'ro-preset')
  } finally {
    setUpstreamActive(false)
    setAiActive(false)
    for (const fn of cleanups.reverse()) {
      try {
        fn()
      } catch {
        /* ignore */
      }
    }
    if (prevLocalAppData === undefined) delete process.env.LOCALAPPDATA
    else process.env.LOCALAPPDATA = prevLocalAppData
    await new Promise((r) => setTimeout(r, 50))
    await fsp.rm(tempLocalAppData, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }).catch(() => {})
  }
}

async function main() {
  await testComponentToggleAndManifests()
  await testActionCatalogAndLogRedaction()
  await testHiddenSessionInvariantAndOrphanPatrolWhitelist()
  await testLargeFileCenteredLineWindow()
  await testLiveHostDisabledGateAndAiIndependence()
  console.log('[upstream-host-wiring] ok')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})

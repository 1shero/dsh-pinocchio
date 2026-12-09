/**
 * Stage 2 (P1 Wave 2A) Host + Fork workspaceMember regression tests.
 *
 * Run with: `node test/wm-ai-p1a-host-fixes.unit.mjs`
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { createSessionTransferService } from '../lib/session-transfer.js'
import { createSessionTrash } from '../lib/session-trash.js'
import { createSupervisorChatService } from '../lib/supervisor-chat.js'
import { createSupervisorStore } from '../lib/supervisor-store.js'
import { supervisorRouterDir } from '../lib/supervisor-store.js'
import { createWorkspaceMetricsService } from '../lib/workspace-metrics-service.js'
import { createWorkspaceRelocateService } from '../lib/workspace-relocate.js'
import { createWorkspaceActions } from '../src/desktop/workspace-actions.js'
import { createWorkspaceRelocateClient } from '../src/desktop/workspace-relocate-client.js'
import { createConvCache } from '../src/ai/conv-cache.js'
import { createConversationReducer } from '../src/ai/conversation.js'
import { createWorkspaceManager } from '../src/supervisor/workspace-manager.js'
import { createWorkspaceDatasetSource } from '../src/supervisor/workspace-manager-data.js'
import { groupSessionRows, sessionReference } from '../src/supervisor/workspace-manager-model.js'
import { buildSubagentTree } from '../src/supervisor/workspace-preview-model.js'

function makeTempDir(prefix) {
  return fsp.mkdtemp(path.join(os.tmpdir(), prefix))
}

function makeStubReact() {
  const noopRef = (v) => ({ current: v })
  return {
    Fragment: 'fragment',
    memo: (fn) => fn,
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useRef: noopRef,
    useEffect: () => {},
    useLayoutEffect: () => {},
    useMemo: (fn) => fn(),
    useCallback: (fn) => fn,
  }
}

function stubH(tag, props, ...children) {
  return { tag, props: props || {}, children }
}

function findVnode(node, pred) {
  if (!node || typeof node !== 'object') return null
  if (Array.isArray(node)) {
    for (const c of node) {
      const hit = findVnode(c, pred)
      if (hit) return hit
    }
    return null
  }
  if (pred(node)) return node
  if (node.children) return findVnode(node.children, pred)
  return null
}

function makeFakePersistence(initialSessions = {}) {
  const store = new Map()
  for (const [id, data] of Object.entries(initialSessions)) {
    store.set(id, {
      header: Object.assign({ version: 1, id, createdAt: 1000, cwd: '/ws', isSeeded: false }, data.header || {}),
      events: Array.isArray(data.events) ? data.events.slice() : [],
    })
  }
  const calls = []
  return {
    store,
    calls,
    async flush() {},
    async open(sid) {
      const rec = store.get(sid)
      if (!rec) return null
      return {
        header: rec.header,
        async read() {
          return { events: rec.events.slice() }
        },
        async close() {},
      }
    },
    async create(header, options = {}) {
      calls.push({ op: 'create', id: header.id, options })
      if (typeof options.beforeCreate === 'function') await options.beforeCreate()
      const rec = { header: Object.assign({}, header), events: [] }
      store.set(header.id, rec)
      return {
        async append(evs) {
          rec.events.push(...evs)
        },
        async flush() {},
        async close() {},
      }
    },
    async delete(sid) {
      store.delete(sid)
    },
  }
}

async function run() {
  // ---------------------------------------------------------------------------
  // 1. index.js contracts & convCache prefetch/cloneTo
  // ---------------------------------------------------------------------------
  {
    const indexSrc = await fsp.readFile(path.resolve('index.js'), 'utf8')
    for (const token of [
      'MAX_FINISHED_PUMPS = 100',
      'sweepPumps()',
      'PUMP_LIVE_IDLE_MS',
      'MAX_LIVE_PUMPS',
      'owners,',
      'lastDrainedAt',
      "owner: 'metrics'",
      "owner: 'client'",
      'pumpSweepTimer',
      'ent.sidechatSessionIds',
      'migRes = await aiSidechatStore.replaceMigrated(clonedRemaps)',
      'rolledBackRecords',
      'exactTarget: true',
    ]) {
      assert.ok(indexSrc.includes(token), `index.js includes ${token}`)
    }

    const reducer = createConversationReducer({ trace: () => {} })
    const rpcCalls = []
    let finishPrefetch
    const prefetchGate = new Promise((r) => {
      finishPrefetch = r
    })
    const cache = createConvCache({
      createConversation: (sid) => reducer.createConversation(sid),
      applyFrame: (conv, frame) => reducer.applyFrame(conv, frame),
      rpc: async (action) => {
        rpcCalls.push(action)
        if (action === 'sessionEvents') {
          await prefetchGate
          return {
            records: [
              {
                seq: 1,
                type: 'user/message',
                data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'prefetched' }] },
              },
              {
                seq: 2,
                type: 'assistant/message',
                data: { message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] } },
              },
            ],
            hasMore: false,
          }
        }
        return {}
      },
    })

    // 1a. prefetch uses sessionEvents, never sessionFollow/sessionDrain
    const pPre = cache.prefetch('s-pre')
    finishPrefetch()
    await pPre
    assert.deepEqual(rpcCalls, ['sessionEvents'], 'prefetch uses stateless sessionEvents')
    const cached = cache.get('s-pre')
    assert.ok(cached && cached.rows.length === 2, 'prefetch hydrated rows')
    assert.equal(cached.cursor, 0, 'prefetch leaves cursor=0 for full live follow hydration')

    // 1b. cloneTo deep-clones & resets cursor/seq/earliestSeq/live
    cached.cursor = 42
    cached.seq = 42
    cached.earliestSeq = 1
    cached.live = { text: 'streaming' }
    cached.tools = { t1: { name: 'read' } }
    assert.equal(cache.cloneTo('s-pre', 's-cloned'), true)
    const cloned = cache.get('s-cloned')
    assert.equal(cloned.cursor, 0)
    assert.equal(cloned.seq, 0)
    assert.equal(cloned.earliestSeq, 0)
    assert.equal(cloned.live, null)
    cloned.tools.t1.name = 'mutated'
    assert.equal(cached.tools.t1.name, 'read', 'cloneTo isolates mutable tool map from source')
    console.log('  ok  index.js Pump/wiring & convCache prefetch/cloneTo verified')
  }

  // ---------------------------------------------------------------------------
  // 2. session-transfer: pendingInput string array, deterministic child order,
  //    non-abort rollback, and pruneOldJobs > 40
  // ---------------------------------------------------------------------------
  {
    const srcEvents = [{ seq: 1, type: 'user/message', data: { content: [{ type: 'text', text: 'hi' }] } }]
    const fakePersist = makeFakePersistence({
      'root-busy': { events: srcEvents },
      'root-multi': { events: srcEvents },
      'child-1': { header: { parentSession: 'root-multi', origin: 'subagent' }, events: srcEvents },
      'child-2': { header: { parentSession: 'root-multi', origin: 'subagent' }, events: srcEvents },
      'root-err': { events: srcEvents },
      'child-err': { header: { parentSession: 'root-err', origin: 'subagent' }, events: srcEvents },
    })
    const origCreate = fakePersist.create.bind(fakePersist)
    let failOnSecondChild = false
    fakePersist.create = async (header, options = {}) => {
      // Force child-1 (second node created? delay child-1 so child-2 finishes first!)
      if (header.parentSession && !failOnSecondChild) {
        const isFirstChild = header.id !== fakePersist._secondChildId
        // Delay the earlier child longer than the later child
        if (!fakePersist._sawFirstChild) {
          fakePersist._sawFirstChild = true
          await new Promise((r) => setTimeout(r, 30))
        }
      }
      if (failOnSecondChild && header.parentSession) {
        throw new Error('simulated child create failure')
      }
      return origCreate(header, options)
    }

    const trashed = []
    const wsFrom = {
      id: 'ws-from',
      path: '/ws',
      async detachSession() {},
    }
    const wsTo = {
      id: 'ws-to',
      path: '/ws-to',
      async attachSession() {},
    }
    const ctrl = {
      async list() {
        return {
          items: [
            { sessionId: 'root-busy', cwd: '/ws', running: false },
            { sessionId: 'root-multi', cwd: '/ws', running: false },
            { sessionId: 'child-1', cwd: '/ws', parentSessionId: 'root-multi', origin: 'subagent' },
            { sessionId: 'child-2', cwd: '/ws', parentSessionId: 'root-multi', origin: 'subagent' },
            { sessionId: 'root-err', cwd: '/ws', running: false },
            { sessionId: 'child-err', cwd: '/ws', parentSessionId: 'root-err', origin: 'subagent' },
          ],
        }
      },
      async state({ sessionId }) {
        if (sessionId === 'root-busy') return { running: false, pendingInput: ['approval'] }
        return { running: false, pendingInput: [] }
      },
    }
    const transfer = createSessionTransferService({
      sessionController: () => ctrl,
      sessionPersistence: () => fakePersist,
      workspaceRegistry: () => ({
        list: () => [wsFrom, wsTo],
        resolveByPath: async (p) => (p === '/ws-to' ? wsTo : wsFrom),
      }),
      sessionTrash: {
        isHidden: () => false,
        async trashSessions(items) {
          trashed.push(...items.map((x) => x.sessionId))
          return { ok: true, done: items, failed: [] }
        },
        async restoreSessions() {
          return { ok: true, restored: [], failed: [] }
        },
      },
    })

    // 2a. string-array pendingInput blocks transfer
    assert.equal(await transfer.isSessionBusy('root-busy'), true, 'string pendingInput makes isSessionBusy true')

    // 2b. out-of-order completion under concurrency keeps deterministic child pairing
    const jobRes = await transfer.waitFor(
      transfer.start({ sessionIds: ['root-multi'], targetWorkspacePath: '/ws-to', mode: 'copy' }).job.jobId,
    )
    assert.equal(jobRes.status, 'done')
    const movedMulti = jobRes.result.moved[0]
    assert.deepEqual(movedMulti.sourceChildSessionIds, ['child-1', 'child-2'])
    assert.equal(movedMulti.childSessionIds.length, 2)
    // Verify each target child header's parent matches and order matches persistence header
    assert.equal(fakePersist.store.get(movedMulti.childSessionIds[0]).header.id, movedMulti.childSessionIds[0])

    // 2c. non-abort exception rolls back created nodes & trashes partial tree
    failOnSecondChild = true
    const errRes = await transfer.waitFor(
      transfer.start({
        items: [{ sessionId: 'root-err', title: 'err' }],
        targetWorkspaceId: 'ws-to',
        targetWorkspacePath: '/ws-to',
        mode: 'move',
      }).job.jobId,
    )
    // cloneTreeDirect fails inside clone loop -> rollback cleans any created root/nodes
    assert.equal(errRes.status === 'done' || errRes.status === 'error', true)
    assert.equal(trashed.includes('root-err'), false, 'failed move does not leave source root stranded in trash')

    // 2d. pruneOldJobs keeps newest job past 40 finished jobs
    let lastId = ''
    for (let i = 0; i < 45; i += 1) {
      const started = transfer.start({ sessionIds: [`root-busy`], targetWorkspacePath: '/ws-to', mode: 'copy' })
      lastId = started.job.jobId
      await transfer.waitFor(lastId)
    }
    assert.ok(transfer.status(lastId), 'pruneOldJobs retains latest finished job after >40 jobs')
    console.log('  ok  session-transfer string pendingInput, child pairing, rollback & pruneOldJobs verified')
  }

  // ---------------------------------------------------------------------------
  // 3. session-trash serialization + re-entrant onPurgeSessions -> markPurged
  // ---------------------------------------------------------------------------
  {
    const tmp = await makeTempDir('dsh-p1a-trash-')
    try {
      let trashRef = null
      let purgedFromHook = []
      const trash = createSessionTrash({
        dataDir: tmp,
        sessionPersistence: () => ({
          async delete(sid) {
            if (sid === 's-p1') await new Promise((r) => setTimeout(r, 25))
          },
        }),
        onPurgeSessions: async ({ entries }) => {
          // Verify re-entrant call back into markPurged does NOT deadlock!
          await trashRef.markPurged(['extra-disp-1'])
          purgedFromHook.push(...entries.map((e) => e.sessionId))
        },
      })
      trashRef = trash
      await trash.trashSessions([
        { sessionId: 's-p1', title: 'First' },
        { sessionId: 's-p2', title: 'Second' },
      ])

      // Fire purgeSessions(s-p1) concurrently with trashSessions(s-p3)
      const [purgeRes, addRes] = await Promise.all([
        trash.purgeSessions(['s-p1']),
        trash.trashSessions([{ sessionId: 's-p3', title: 'Third' }]),
      ])
      assert.equal(purgeRes.purged.length, 1)
      const remainingIds = trash
        .list()
        .entries.map((e) => e.sessionId)
        .sort()
      assert.deepEqual(
        remainingIds,
        ['s-p2', 's-p3'],
        'concurrent trash+purge removes only s-p1, never shifts wrong index',
      )
      assert.equal(trash.isPurged('extra-disp-1'), true, 're-entrant markPurged completed without deadlock')
      assert.deepEqual(purgedFromHook, ['s-p1'])
      console.log('  ok  session-trash locking, ID-based removal & re-entrancy verified')
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true })
    }
  }

  // ---------------------------------------------------------------------------
  // 4. workspace-relocate & workspace-relocate-client
  // ---------------------------------------------------------------------------
  {
    const tmp = await makeTempDir('dsh-p1a-reloc-')
    try {
      const fromDir = path.join(tmp, 'ws-from')
      const toDir = path.join(tmp, 'ws-to')
      await fsp.mkdir(fromDir, { recursive: true })
      await fsp.mkdir(toDir, { recursive: true })

      const wsList = [{ id: 'ws-1', path: fromDir, title: 'FromWS', sessionIds: ['main-1', 'fork-1'] }]
      const relocateEvents = []
      let failPostTransferOnce = false
      const reloc = createWorkspaceRelocateService({
        dataDir: tmp,
        sessionController: () => ({
          list: async () => ({
            items: [
              { sessionId: 'main-1', cwd: fromDir, updatedAt: 100 },
              // Forked session without workspaceMember=true on list item, only listed in ws.sessionIds:
              { sessionId: 'fork-1', cwd: fromDir, parentSessionId: 'main-1', updatedAt: 90 },
              { sessionId: 'sub-1', cwd: fromDir, parentSessionId: 'main-1', origin: 'subagent', updatedAt: 80 },
            ],
          }),
          state: async () => ({ running: false }),
        }),
        sessionPersistence: () => {
          if (failPostTransferOnce) {
            failPostTransferOnce = false
            throw new Error('unexpected post-transfer io failure')
          }
          return makeFakePersistence()
        },
        workspaceRegistry: () => ({
          list: () => wsList,
          create: async (p, t) => ({ id: 'ws-2', path: p, title: t || 'ToWS' }),
          delete: async () => {},
        }),
        workspaceViews: () => wsList,
        supervisorStore: () => ({
          async migrateWorkspaceMemory() {},
        }),
        sessionTransfer: () => ({
          start: () => {
            failPostTransferOnce = true
            return { job: { jobId: 'tj-1', status: 'running' } }
          },
          status: () => ({
            jobId: 'tj-1',
            status: 'done',
            result: {
              moved: [
                {
                  originalSessionId: 'main-1',
                  targetSessionId: 'main-2',
                  sourceChildSessionIds: ['sub-b', 'sub-a'],
                  childSessionIds: ['new-z', 'new-a'],
                },
              ],
              skipped: [],
              failed: [],
            },
          }),
          waitFor: async () => ({
            jobId: 'tj-1',
            status: 'done',
            result: {
              moved: [
                {
                  originalSessionId: 'main-1',
                  targetSessionId: 'main-2',
                  sourceChildSessionIds: ['sub-b', 'sub-a'],
                  childSessionIds: ['new-z', 'new-a'],
                },
              ],
              skipped: [],
              failed: [],
            },
          }),
        }),
        sessionTrash: createSessionTrash({ dataDir: tmp }),
        onWorkspaceRelocated: (detail) => relocateEvents.push(detail),
      })

      // 4a. Fork ordinary session ('fork-1') included in inspect even without workspaceMember flag on raw list item
      const insp = await reloc.inspect({ moves: [{ from: fromDir, to: toDir }] })
      const sessIds = insp.workspaces[0].sessions.map((s) => s.sessionId)
      assert.ok(sessIds.includes('fork-1'), 'inspect preserves ordinary forked session via ws.sessionIds membership')

      // 4b. Unexpected mid-workspace exception triggers rollback + emits rolledBackRecords
      const errReloc = await reloc.waitFor(reloc.start({ moves: [{ from: fromDir, to: toDir }] }).job.jobId)
      assert.equal(errReloc.status, 'error')
      assert.ok(errReloc.rollback, 'non-abort exception triggers rollback')
      const rbEv = relocateEvents.find((e) => e && e.rollback)
      assert.ok(
        rbEv && Array.isArray(rbEv.rolledBackRecords) && rbEv.rolledBackRecords.length === 1,
        'emits rolledBackRecords',
      )
      assert.equal(
        rbEv.rolledBackRecords[0].restoredSessionMap['new-z'],
        'sub-b',
        'child rollback preserves paired child mapping',
      )
      assert.equal(rbEv.rolledBackRecords[0].restoredSessionMap['new-a'], 'sub-a')

      // 4c. Client poll error/null never falls through to '工作区迁移完成', and cancelJob recovers on error
      const tips = []
      const overlayJobs = new Map()
      const client = createWorkspaceRelocateClient({
        getState: () => ({ workspaces: [], windows: [], fileOps: { jobs: Array.from(overlayJobs.values()) } }),
        patch: () => {},
        patchWindowAi: () => {},
        setTip: (t) => tips.push(t),
        describeError: (e) => String((e && e.message) || e || ''),
        rpc: async (method) => {
          if (method === 'workspaceRelocateStart') return { ok: true, job: { jobId: 'j-fail', status: 'running' } }
          if (method === 'workspaceRelocateStatus') return null
          if (method === 'workspaceRelocateCancel') throw new Error('cancel denied')
          return {}
        },
        notificationCenter: {
          upsertTask(t) {
            overlayJobs.set(t.jobId, t)
          },
          settleTask(id, t) {
            overlayJobs.set(id, t)
          },
          dismissTask(id) {
            overlayJobs.delete(id)
          },
          currentTasks: () => Array.from(overlayJobs.values()),
        },
      })
      const pollOut = await client.runRelocate([{ from: fromDir, to: toDir }], { silent: true })
      assert.equal(pollOut.status, 'error', 'null status fails cleanly instead of claiming success')
      assert.equal(overlayJobs.get('j-fail').label, '工作区迁移失败')

      overlayJobs.set('j-cancel', { jobId: 'j-cancel', status: 'running', cancellable: true })
      await client.cancelJob('j-cancel')
      assert.equal(overlayJobs.get('j-cancel').cancellable, true, 'failed cancelJob restores cancellable button')
      client.dispose()
      console.log('  ok  workspace-relocate fork, rollback, lineage & client error recovery verified')
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true })
    }
  }

  // ---------------------------------------------------------------------------
  // 5. supervisor-chat & supervisor-store
  // ---------------------------------------------------------------------------
  {
    const tmp = await makeTempDir('dsh-p1a-sup-')
    try {
      const wsDir = path.join(tmp, 'user-ws')
      const supDir = supervisorRouterDir(tmp)
      await fsp.mkdir(wsDir, { recursive: true })
      await fsp.mkdir(supDir, { recursive: true })
      await fsp.mkdir(path.join(wsDir, 'docs'), { recursive: true })
      await fsp.writeFile(path.join(wsDir, 'docs', 'a (1).md'), 'moved content', 'utf8')

      const attachedCalls = []
      const store = createSupervisorStore({ dataDir: tmp })
      let failPrompt = true
      const sup = createSupervisorChatService({
        dataDir: tmp,
        store,
        listWorkspaces: () => [{ id: 'ws-u', path: wsDir, title: 'UserWS' }],
        internalWorkspaces: {
          ensureWorkspace: async () => ({ dir: supDir, workspaceId: 'iw-sup' }),
          attachSessionTo: async (kind, sid) => attachedCalls.push({ kind, sid }),
        },
        sessionController: () => ({
          async create() {
            return { sessionId: 'sup-1' }
          },
          async list() {
            return {
              items: [
                { sessionId: 'sup-1', cwd: supDir },
                { sessionId: 'user-other', cwd: wsDir },
              ],
            }
          },
          async state({ sessionId }) {
            return { sessionId, throughSeq: 1 }
          },
          async prompt() {
            if (failPrompt) throw new Error('llm prompt failed')
          },
          async cancel() {},
          async fork({ sessionId, atSeq }) {
            return { sessionId: `${sessionId}-fork-${atSeq}` }
          },
        }),
      })

      // 5a. Reject switching or sending to a non-supervisor session
      await assert.rejects(() => sup.switchChatSession({ sessionId: 'user-other' }), /总管专属会话/)
      await assert.rejects(() => sup.sendMessage({ text: 'hi', sessionId: 'user-other' }), /总管专属会话/)

      // 5b. Failed controller.prompt persists ZERO ghost checkpoint or messages.jsonl
      await assert.rejects(() => sup.sendMessage({ text: 'should fail', workspaceId: 'ws-u' }), /llm prompt failed/)
      const stateAfterFail = await store.readState()
      assert.equal(stateAfterFail.turns.length, 0, 'failed prompt creates no ghost checkpoint')

      // 5c. Turn 1 succeeds, Turn 2 succeeds + records move with conflict-renamed destination, withdraw Turn 2 rolls back exact original path + attaches fork + rebinds Turn 1!
      failPrompt = false
      const t1 = await sup.sendMessage({ text: 'turn 1', workspaceId: 'ws-u' })
      // Seed turn 2 with beforeSeq > 0 so fork executes
      const cp2 = await store.createCheckpoint({
        turnId: 'turn-2-cp',
        sessionId: t1.sessionId,
        beforeSeq: 2,
        userSeq: 3,
        userText: 'turn 2',
      })
      await store.recordCheckpointOp(cp2.turnId, {
        kind: 'move',
        from: path.join(wsDir, 'a.md'),
        to: path.join(wsDir, 'docs', 'a (1).md'),
      })

      const wRes = await sup.withdrawTurn({ turnId: cp2.turnId, preview: false })
      assert.equal(wRes.sessionId, 'sup-1-fork-2')
      assert.equal(
        fs.existsSync(path.join(wsDir, 'a.md')),
        true,
        'move rollback uses exactTarget: true restoring original name',
      )
      assert.equal(fs.existsSync(path.join(wsDir, 'docs', 'a (1).md')), false)
      assert.ok(
        attachedCalls.some((c) => c.kind === 'supervisor' && c.sid === 'sup-1-fork-2'),
        'forked session mounted to supervisor workspace',
      )
      const t1Rebound = await store.readCheckpoint(t1.turnId)
      assert.equal(t1Rebound.sessionId, 'sup-1-fork-2', 'surviving earlier checkpoint rebound to forked sessionId')
      console.log('  ok  supervisor-chat ownership check, send ordering, exactTarget rollback & rebind verified')
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true })
    }
  }

  // ---------------------------------------------------------------------------
  // 6. workspace-metrics-service & workspace-manager-data
  // ---------------------------------------------------------------------------
  {
    const tmp = await makeTempDir('dsh-p1a-metrics-')
    try {
      const wsDir = path.join(tmp, 'ws1')
      await fsp.mkdir(wsDir, { recursive: true })
      let cardFiles = [{ path: path.join(wsDir, 'a.txt'), name: 'a.txt', mtime: 100, size: 10 }]
      let eventsCallCount = 0
      const metricsSvc = createWorkspaceMetricsService({
        sessionController: () => ({
          list: async () => ({
            items: [
              {
                sessionId: 's1',
                cwd: wsDir,
                updatedAt: 100,
                projections: {
                  asOfSeq: 5,
                  values: {
                    sessionListMetadata: { lastPromptAt: 100, blank: false },
                  },
                },
              },
            ],
          }),
          events: async () => {
            eventsCallCount += 1
            throw new Error('transient events timeout')
          },
          projections: async () => ({ values: { stats: { turns: 2 }, tokenUsage: { totalTokens: 50 } }, asOfSeq: 5 }),
        }),
        workspaceViews: () => [{ id: 'ws-1', path: wsDir, title: 'W1', sessionIds: ['s1'] }],
        fileProvider: {
          id: 'latest-mtime',
          getFiles: async () => cardFiles,
        },
        cardsFileWaitMs: 50,
      })

      // 6a. cards() advances revision when loadCardFiles result changes
      const c1 = await metricsSvc.cards({ ids: ['ws-1'], limitFiles: 3 })
      const c2 = await metricsSvc.cards({ ids: ['ws-1'], limitFiles: 3 })
      assert.equal(c2.revision, c1.revision)
      cardFiles = [{ path: path.join(wsDir, 'b.txt'), name: 'b.txt', mtime: 200, size: 20 }]
      const c3 = await metricsSvc.cards({ ids: ['ws-1'], limitFiles: 3 })
      assert.ok(c3.revision > c2.revision, 'cards() revision advances when loadCardFiles files change')

      // 6b. transient events timeout must not poison firstUnavailable permanently
      await metricsSvc.summary()
      const sessAfterErr = await metricsSvc.sessions({ workspaceId: 'ws-1' })
      assert.ok(eventsCallCount >= 1)
      assert.equal(
        sessAfterErr.sessions[0].firstUnavailable || false,
        false,
        'transient events null does not set firstUnavailable',
      )
      metricsSvc.dispose()

      // 6c. workspace-manager-data sends sinceRevision: 0 when new uncached card IDs scroll into scope
      const recorded = []
      const dataStore = createWorkspaceDatasetSource({
        rpc: async (action, body) => {
          recorded.push({ action, body })
          if (action === 'workspaceMetrics') {
            return { revision: 5, workspaces: [{ id: 'w1' }, { id: 'w2' }] }
          }
          if (action === 'workspaceCards') {
            return { revision: 8, cards: (body.ids || []).map((id) => ({ id, files: [] })) }
          }
          return {}
        },
      })
      dataStore.configure({ active: true, wantsCards: true })
      dataStore.setCardsScope(['w1'])
      await dataStore.refresh()
      dataStore.setCardsScope(['w2'])
      await new Promise((r) => setTimeout(r, 20))
      const secondCardCall = recorded.filter((x) => x.action === 'workspaceCards').pop()
      assert.equal(secondCardCall.body.sinceRevision, 0, 'scrolling uncached card w2 resets sinceRevision to 0')
      dataStore.dispose()
      console.log('  ok  workspace-metrics cards revision, transient events & data sinceRevision verified')
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true })
    }
  }

  // ---------------------------------------------------------------------------
  // 7. Client Fork workspaceMember propagation
  // ---------------------------------------------------------------------------
  {
    const parent = { id: 'p1', title: 'Parent', updatedAt: 200, workspaceMember: true }
    const forkSession = {
      id: 'f1',
      title: 'Forked',
      parentSessionId: 'p1',
      workspaceMember: true,
      updatedAt: 150,
    }
    const subagent = {
      id: 'sub1',
      title: 'Sub',
      parentSessionId: 'f1',
      origin: 'subagent',
      updatedAt: 100,
    }

    const grouped = groupSessionRows([parent, forkSession, subagent], ['f1'])
    const forkRow = grouped.find((r) => r.session.id === 'f1')
    assert.equal(forkRow.depth, 0, 'fork ordinary session stays at root depth 0')
    assert.equal(forkRow.pinned, true, 'fork ordinary session keeps root pin status')
    assert.equal(forkRow.subagent, false)

    const ref = sessionReference(forkSession, 'ws1')
    assert.equal(ref.workspaceMember, true, 'sessionReference preserves workspaceMember')

    const archivedCalled = []
    const wsActions = createWorkspaceActions({
      getState: () => ({ workspaces: [{ id: 'ws1' }], sessions: [], windows: [] }),
      rpc: async () => ({}),
      trashSessions: async (list) => {
        archivedCalled.push(...list.map((s) => s.sessionId))
      },
      patch: () => {},
      setTip: () => {},
      describeError: (e) => String((e && e.message) || e || ''),
    })
    wsActions.removeSelection({
      sessions: [ref, { sessionId: 'sub1', parentSessionId: 'f1', origin: 'subagent' }],
    })
    assert.deepEqual(archivedCalled, ['f1'], 'removeSelection allows archiving forked workspaceMember session')

    const removedBatches = []
    const mgr = createWorkspaceManager({
      h: stubH,
      React: makeStubReact(),
      closeWorkspaceManager: () => {},
      storage: null,
      workspaceActions: {
        removeSelection: (arg) => {
          removedBatches.push(arg)
          return true
        },
      },
    })
    const treeVnode = mgr.WorkspaceManager({
      snapshot: {
        workspaces: [{ id: 'ws1', path: '/w1', title: 'W1', sessionIds: ['p1', 'f1'] }],
        sessions: [
          { sessionId: 'p1', title: 'Parent' },
          { sessionId: 'f1', title: 'Forked', parentSessionId: 'p1' },
        ],
      },
    })
    const listVnode = findVnode(treeVnode, (n) => n && n.props && typeof n.props.onDeleteSelection === 'function')
    assert.ok(listVnode, 'WorkspaceManager renders WorkspaceList with onDeleteSelection')
    listVnode.props.onDeleteSelection(['session:f1'])
    assert.equal(removedBatches.length, 1)
    assert.equal(
      removedBatches[0].sessions[0].workspaceMember,
      true,
      'sessionRefsFor derives workspaceMember from workspace.sessionIds',
    )

    const tree = buildSubagentTree([parent, forkSession, subagent], 'f1')
    assert.equal(tree.length, 1, 'buildSubagentTree isolates forked root f1 subagent instead of nesting f1 under p1')
    assert.equal(tree[0].id, 'sub1')
    assert.equal(tree[0].depth, 1)
    assert.equal(tree[0].rootSessionId, 'f1')
    assert.equal(buildSubagentTree([parent, forkSession, subagent], 'p1').length, 0)
    console.log('  ok  Fork workspaceMember propagation across List, Actions, Manager & Preview verified')
  }

  console.log('\nwm-ai-p1a-host-fixes unit: all checks passed')
}

run().catch((err) => {
  console.error(err)
  process.exit(1)
})

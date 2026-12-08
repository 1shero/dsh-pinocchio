/**
 * Comprehensive tests for:
 *  - Bug 1A: Moving a main session zero-LLM clones unpromoted Sidechats into target workspace (`cwd`),
 *    isolates cloned Sidechats, migrates `turn-summaries.db` forks/summaries, retires old copies,
 *    blocks on busy Sidechat, skips on copy, leaves promoted Sidechats untouched, and rolls back on cancel.
 *  - Bug 1B: Sidechat native workspace isolation on creation, clean handoff on promote, full workspace detach
 *    on trash/restore/purge/delete, and `relocate-undo-replaced` protection.
 *  - Toaster keep-3 archived agent session retention policy.
 *  - Imp #1: Sidechat float "源自..." button focuses or opens a brand-new window for the parent session.
 *  - Imp #2: Read-only Orphan Session Patrol (`orphan-subagent`, `orphan-sidechat`, `stray-toaster`, `stray-prism`,
 *    keep-3 archived limit for toaster & prism), interactive checkbox confirmation modal in Workspace Manager,
 *    and two-stage reversible Recycle Bin lifecycle (badges/reasons, lossless restore, full purge + `runDirs` cleanup).
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createAiSidechatStore, createAiSidechatService } from '../lib/ai-sidechat-store.js'
import { createAiTurnSummaryStore } from '../lib/ai-turn-summary-store.js'
import { createInternalWorkspaceManager, internalChildDir } from '../lib/internal-workspaces.js'
import {
  createOrphanSessionPatrol,
  extractDisposableRunDir,
  safeRemoveDisposableRunDir,
} from '../lib/orphan-session-patrol.js'
import { createSessionTransferService } from '../lib/session-transfer.js'
import { createSessionTrash } from '../lib/session-trash.js'
import { createToasterService } from '../lib/toaster-service.js'
import { createWorkspaceRelocateService } from '../lib/workspace-relocate.js'
import { createWorkspaceRelocateClient } from '../src/desktop/workspace-relocate-client.js'
import { createSidechatFloatLayer } from '../src/ai/sidechat-float.js'
import { createTrashBody } from '../src/ui/trash.js'
import { createWorkspaceSupervisorView } from '../src/supervisor/workspace-manager-view.js'
import { SUPERVISOR_CSS } from '../src/ui/styles-supervisor.js'
import { LIGHT_THEME_CSS } from '../src/ui/styles-light.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const pkgRoot = path.resolve(here, '..')

const tests = []
function test(name, fn) {
  tests.push({ name, fn })
}

function h(type, props, ...children) {
  return {
    type,
    props: props || {},
    children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false),
  }
}

function makeHookReact() {
  let states = []
  let refs = []
  let sIdx = 0
  let rIdx = 0
  return {
    reset() {
      sIdx = 0
      rIdx = 0
    },
    api: {
      useState(init) {
        const i = sIdx++
        if (states.length <= i) states.push(typeof init === 'function' ? init() : init)
        const setter = (val) => {
          states[i] = typeof val === 'function' ? val(states[i]) : val
        }
        return [states[i], setter]
      },
      useRef(init) {
        const i = rIdx++
        if (refs.length <= i) refs.push({ current: init })
        return refs[i]
      },
      useEffect() {},
      useLayoutEffect() {},
      useMemo(fn) {
        return fn()
      },
      useCallback(fn) {
        return fn
      },
      memo(c) {
        return c
      },
    },
  }
}

function walkTree(node, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const item of node) walkTree(item, out)
    return out
  }
  out.push(node)
  if (Array.isArray(node.children)) {
    for (const child of node.children) walkTree(child, out)
  }
  return out
}

function renderTree(node) {
  if (!node || typeof node !== 'object') return node
  if (Array.isArray(node)) return node.map(renderTree)
  if (typeof node.type === 'function') {
    return renderTree(node.type(Object.assign({}, node.props, { children: node.children })))
  }
  return {
    type: node.type,
    props: node.props || {},
    children: (node.children || []).map(renderTree),
  }
}

function hasClass(node, cls) {
  return Boolean(
    node && node.props && typeof node.props.className === 'string' && node.props.className.split(/\s+/).includes(cls),
  )
}

function textOf(node) {
  if (node === null || node === undefined || node === false) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (typeof node === 'object' && Array.isArray(node.children)) return node.children.map(textOf).join('')
  return ''
}

function makeFakeWorkspaceRegistry(initialWorkspaces = []) {
  const list = initialWorkspaces.map((w) => ({
    id: w.id,
    workspaceId: w.id,
    path: w.path,
    title: w.title || path.basename(w.path),
    sessionIds: (w.sessionIds || []).slice(),
    async attachSession(sid) {
      if (!this.sessionIds.includes(sid)) this.sessionIds.push(sid)
    },
    async detachSession(sid) {
      this.sessionIds = this.sessionIds.filter((x) => x !== sid)
    },
  }))
  const norm = (p) =>
    String(p || '')
      .replace(/[\\/]+/g, '/')
      .replace(/\/+$/, '')
      .toLowerCase()
  return {
    list: () => list.slice(),
    get: (id) => list.find((w) => w.id === id) || null,
    async resolveByPath(p) {
      const k = norm(p)
      return list.find((w) => norm(w.path) === k) || null
    },
    async create(p, title) {
      const existing = await this.resolveByPath(p)
      if (existing) return existing
      const created = {
        id: 'ws-' + (list.length + 1),
        workspaceId: 'ws-' + (list.length + 1),
        path: p,
        title: title || path.basename(p),
        sessionIds: [],
        async attachSession(sid) {
          if (!this.sessionIds.includes(sid)) this.sessionIds.push(sid)
        },
        async detachSession(sid) {
          this.sessionIds = this.sessionIds.filter((x) => x !== sid)
        },
      }
      list.push(created)
      return created
    },
  }
}

function makeFakePersistence(initialSessions = {}) {
  const store = new Map()
  for (const [id, data] of Object.entries(initialSessions)) {
    store.set(id, {
      header: Object.assign({ version: 4, id, createdAt: 1000, cwd: 'D:\\ws-a' }, data.header || {}),
      events: Array.isArray(data.events) ? data.events.slice() : [],
    })
  }
  return {
    store,
    async flush() {},
    async open(id) {
      const rec = store.get(id)
      if (!rec) {
        const err = new Error('ENOENT')
        err.code = 'ENOENT'
        throw err
      }
      return {
        header: rec.header,
        async read() {
          return { events: rec.events.slice() }
        },
        async close() {},
      }
    },
    async create(header) {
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
  }
}

test('Bug 1A: moving main session clones unpromoted Sidechats into target cwd, isolates them, migrates SQLite forks/summaries, retires old copies & blocks when busy', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fm-move-sidechat-'))
  try {
    const wsA = path.join(tmpDir, 'ws-a')
    const wsB = path.join(tmpDir, 'ws-b')
    fs.mkdirSync(wsA, { recursive: true })
    fs.mkdirSync(wsB, { recursive: true })

    const registry = makeFakeWorkspaceRegistry([
      { id: 'ws-a', path: wsA, sessionIds: ['main-1', 'sc-1', 'sc-prom'] },
      { id: 'ws-b', path: wsB, sessionIds: [] },
    ])
    const archivedIds = new Set()
    const wc = {
      async archiveSession({ sessionId }) {
        archivedIds.add(sessionId)
        return { archivedSessionIds: Array.from(archivedIds) }
      },
      async unarchiveSession({ sessionId }) {
        archivedIds.delete(sessionId)
        return { archivedSessionIds: Array.from(archivedIds) }
      },
      async unpinSession() {
        return { pinnedSessionIds: [] }
      },
    }
    const persistence = makeFakePersistence({
      'main-1': {
        header: { cwd: wsA },
        events: [{ seq: 0, time: 1000, type: 'user/message', data: { text: 'hello main' } }],
      },
      'sc-1': {
        header: { cwd: wsA },
        events: [{ seq: 0, time: 1001, type: 'user/message', data: { text: 'side question' } }],
      },
      'sc-prom': {
        header: { cwd: wsA },
        events: [{ seq: 0, time: 1002, type: 'user/message', data: { text: 'promoted q' } }],
      },
    })

    const sidechatStore = createAiSidechatStore({ dataDir: tmpDir })
    await sidechatStore.register({
      sessionId: 'sc-1',
      parentSessionId: 'main-1',
      workspacePath: wsA,
      title: 'Side Q',
      forkAtSeq: 2,
    })
    await sidechatStore.register({
      sessionId: 'sc-prom',
      parentSessionId: 'main-1',
      workspacePath: wsA,
      title: 'Promoted Q',
      forkAtSeq: 3,
    })
    await sidechatStore.markPromoted('sc-prom')

    const summaryStore = createAiTurnSummaryStore({
      getSummaryDir: async () => path.join(tmpDir, 'summary'),
      dataDir: path.join(tmpDir, 'usage'),
    })
    await summaryStore.upsertSummary({
      sessionId: 'main-1',
      seq: 1,
      turn: 1,
      answerHash: 'ah-main',
      promptHash: 'ph-1',
      title22: 'Main T1',
      summary200: 'Main summary',
      modelId: 'm1',
    })
    await summaryStore.upsertSummary({
      sessionId: 'sc-1',
      seq: 1,
      turn: 1,
      answerHash: 'ah-sc',
      promptHash: 'ph-1',
      title22: 'SC T1',
      summary200: 'SC summary',
      modelId: 'm1',
    })
    await summaryStore.recordFork({ childSessionId: 'sc-1', parentSessionId: 'main-1', forkAtSeq: 2, isSidechat: true })

    let busyIds = new Set(['sc-1'])
    const scApi = {
      async list() {
        return {
          items: Array.from(persistence.store.values()).map((r) => ({
            sessionId: r.header.id,
            cwd: r.header.cwd,
            running: busyIds.has(r.header.id),
          })),
        }
      },
      async state({ sessionId }) {
        return { running: busyIds.has(sessionId) }
      },
      async cancel() {},
    }

    const sessionTrash = createSessionTrash({
      dataDir: tmpDir,
      workspaceRegistry: () => registry,
      workspaceController: () => wc,
      sessionPersistence: () => persistence,
      archivedSessionIds: () => Array.from(archivedIds),
    })

    const iw = createInternalWorkspaceManager({
      dataDir: tmpDir,
      workspaceRegistry: () => registry,
      workspaceController: () => wc,
      sessionPersistence: () => persistence,
      sessionController: () => scApi,
      markPurged: (ids) => sessionTrash.markPurged(ids),
      isPurged: (sid) => sessionTrash.isPurged(sid),
    })

    const transfer = createSessionTransferService({
      sessionController: () => scApi,
      sessionPersistence: () => persistence,
      workspaceRegistry: () => registry,
      workspaceController: () => wc,
      sessionTrash,
      archivedSessionIds: () => Array.from(archivedIds),
      discoverSidechats: async (treeIds) => sidechatStore.listUnpromotedByParents(treeIds),
      isolateClonedSidechat: async (sid, opts) => iw.isolateSessionToInternal(sid, 'temp', opts),
      onSidechatsMigrated: async ({ moved, sidechatRemaps }) => {
        const cloned = sidechatRemaps.filter((r) => r.cloned && r.oldSessionId !== r.newSessionId)
        await sidechatStore.replaceMigrated(cloned)
        const sMap = new Map()
        for (const m of moved) sMap.set(m.originalSessionId, m.targetSessionId)
        const forkRemaps = []
        for (const r of cloned) {
          sMap.set(r.oldSessionId, r.newSessionId)
          forkRemaps.push({
            oldChildId: r.oldSessionId,
            newChildId: r.newSessionId,
            newParentId: r.newParentSessionId,
            forkAtSeq: r.record.forkAtSeq,
            isSidechat: true,
          })
        }
        await summaryStore.migrateSessionsData({ sessionMap: sMap, forkRemaps })
        for (const r of cloned) {
          await iw.disposeDisposableSession(r.oldSessionId, {
            reason: 'sidechat-move-retired',
            cancel: true,
            detachAllUserWorkspaces: true,
            workspacePath: r.record.workspacePath,
            attachFallbackKind: 'temp',
          })
          await summaryStore.purgeSessionsData([r.oldSessionId])
        }
      },
    })

    // 1) Busy unpromoted Sidechat blocks move cleanly before cloning!
    const blockedStart = transfer.start({
      mode: 'move',
      items: [{ sessionId: 'main-1', title: 'Main 1' }],
      targetWorkspaceId: 'ws-b',
      targetWorkspacePath: wsB,
    })
    const blockedDone = await transfer.waitFor(blockedStart.job.jobId)
    assert.equal(blockedDone.result.moved.length, 0)
    assert.equal(blockedDone.result.skipped[0].reason, 'busy-sidechat')
    assert.equal(sidechatStore.get('sc-1').parentSessionId, 'main-1', 'sidechat untouched when move blocked')

    // 2) Copy mode must NOT clone or touch sidechats!
    busyIds = new Set()
    const copyStart = transfer.start({
      mode: 'copy',
      items: [{ sessionId: 'main-1', title: 'Main 1' }],
      targetWorkspaceId: 'ws-b',
      targetWorkspacePath: wsB,
    })
    const copyDone = await transfer.waitFor(copyStart.job.jobId)
    assert.equal(copyDone.result.moved.length, 1)
    assert.equal(copyDone.result.sidechatRemaps.length, 0, 'copy mode does NOT clone sidechats')
    assert.equal(sidechatStore.get('sc-1').parentSessionId, 'main-1')

    // 3) Move mode clones unpromoted sc-1 -> newScId with cwd=wsB, isolates out of wsA & wsB, migrates SQLite, leaves sc-prom untouched!
    const moveStart = transfer.start({
      mode: 'move',
      items: [{ sessionId: 'main-1', title: 'Main 1' }],
      targetWorkspaceId: 'ws-b',
      targetWorkspacePath: wsB,
    })
    const moveDone = await transfer.waitFor(moveStart.job.jobId)
    assert.equal(moveDone.status, 'done')
    assert.equal(moveDone.result.moved.length, 1)
    const newMainId = moveDone.result.moved[0].targetSessionId
    const remaps = moveDone.result.sidechatRemaps
    assert.equal(remaps.length, 1, 'only unpromoted sc-1 migrated (promoted sc-prom excluded)')
    const newScId = remaps[0].newSessionId
    assert.notEqual(newScId, 'sc-1', 'sidechat cloned to a new sessionId')

    // Verify new persistence header.cwd === wsB!
    assert.equal(persistence.store.get(newScId).header.cwd, wsB, 'cloned sidechat header.cwd moved to wsB')
    // Verify neither wsA nor wsB holds sc-1 or newScId in native workspaceRegistry!
    assert.ok(!registry.get('ws-a').sessionIds.includes('sc-1'), 'old sc-1 detached from wsA')
    assert.ok(!registry.get('ws-b').sessionIds.includes(newScId), 'unpromoted cloned sidechat isolated from wsB')
    assert.ok(registry.get('ws-a').sessionIds.includes('sc-prom'), 'promoted sc-prom remains in wsA')
    assert.equal(sessionTrash.isPurged('sc-1'), true, 'old retired sc-1 tombstoned')

    // Verify sidechatStore & SQLite summaries/forks migrated!
    assert.equal(sidechatStore.get('sc-1'), null, 'old sc-1 removed from sidechatStore')
    const newRec = sidechatStore.get(newScId)
    assert.ok(newRec && newRec.parentSessionId === newMainId && newRec.workspacePath === wsB)
    const migratedFork = await summaryStore.getForkInfo(newScId)
    assert.ok(migratedFork && migratedFork.parentSessionId === newMainId && migratedFork.forkAtSeq === 2)
    const migratedMainSum = await summaryStore.getSummaries({
      sessionId: newMainId,
      items: [{ seq: 1, answerHash: 'ah-main' }],
      promptHash: 'ph-1',
    })
    assert.equal(migratedMainSum.size, 1, 'main turn summaries migrated to newMainId')
    const migratedScSum = await summaryStore.getSummaries({
      sessionId: newScId,
      items: [{ seq: 1, answerHash: 'ah-sc' }],
      promptHash: 'ph-1',
    })
    assert.equal(migratedScSum.size, 1, 'sidechat turn summaries migrated to newScId')

    await summaryStore.close()
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('Bug 1B: Sidechat isolates to internal temp on creation, handoffs cleanly on promote, detaches from user workspace on parent trash/purge & skips relocate-undo-replaced', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fm-sidechat-iso-'))
  try {
    const wsA = path.join(tmpDir, 'ws-a')
    fs.mkdirSync(wsA, { recursive: true })
    const registry = makeFakeWorkspaceRegistry([{ id: 'ws-a', path: wsA, sessionIds: ['main-1'] }])
    const archivedIds = new Set()
    const wc = {
      async archiveSession({ sessionId }) {
        archivedIds.add(sessionId)
        return { archivedSessionIds: Array.from(archivedIds) }
      },
      async unarchiveSession({ sessionId }) {
        archivedIds.delete(sessionId)
        return { archivedSessionIds: Array.from(archivedIds) }
      },
      async unpinSession() {
        return { pinnedSessionIds: [] }
      },
    }
    const scApi = {
      async fork() {
        // Simulate native DSH attaching the forked session into ws-a!
        await registry.get('ws-a').attachSession('sc-fresh')
        return { sessionId: 'sc-fresh' }
      },
      async prompt() {
        return { ok: true }
      },
      async state() {
        return { running: false }
      },
      async cancel() {},
    }
    const sidechatStore = createAiSidechatStore({ dataDir: tmpDir })
    const sessionTrash = createSessionTrash({
      dataDir: tmpDir,
      workspaceRegistry: () => registry,
      workspaceController: () => wc,
      archivedSessionIds: () => Array.from(archivedIds),
      discoverSidechats: async (treeIds) =>
        sidechatStore.listUnpromotedByParents(treeIds, { includeTrashed: true }).map((r) => r.sessionId),
      onTrashSidechats: async (ids, { workspacePath = '' } = {}) => {
        for (const id of ids) await iw.isolateSessionToInternal(id, 'temp', { archive: true, workspacePath })
        await sidechatStore.setTrashedByParent(ids, true)
      },
      onRestoreSidechats: async (ids) => {
        await sidechatStore.setTrashedByParent(ids, false)
      },
      onPurgeSessions: async ({ sidechatIds = [], allIds = [] }) => {
        for (const id of sidechatIds) {
          await iw.disposeDisposableSession(id, {
            reason: 'parent-purged',
            detachAllUserWorkspaces: true,
            attachFallbackKind: 'temp',
          })
        }
        await sidechatStore.remove(allIds)
      },
    })
    const iw = createInternalWorkspaceManager({
      dataDir: tmpDir,
      workspaceRegistry: () => registry,
      workspaceController: () => wc,
      sessionController: () => scApi,
      markPurged: (ids) => sessionTrash.markPurged(ids),
      isPurged: (sid) => sessionTrash.isPurged(sid),
    })

    const sidechatService = createAiSidechatService({
      store: sidechatStore,
      sessionController: () => scApi,
      archiveSessionById: async (sid) => wc.archiveSession({ sessionId: sid }),
      unarchiveSessionById: async (sid) => wc.unarchiveSession({ sessionId: sid }),
      isolateSessionToInternal: (sid, kind, opts) => iw.isolateSessionToInternal(sid, kind, opts),
      detachFromInternalTemp: (sid) => iw.detachSessionFromKind('temp', sid),
      detachFromUserWorkspaces: (sid, opts) => iw.detachSessionFromAllUserWorkspaces(sid, opts),
      attachSessionToWorkspace: async ({ sessionId }) => {
        await registry.get('ws-a').attachSession(sessionId)
        return { workspaceId: 'ws-a', workspacePath: wsA }
      },
      disposeDisposableSession: (sid, opts) => iw.disposeDisposableSession(sid, opts),
      markPurged: (ids) => sessionTrash.markPurged(ids),
      isSessionTrashedOrPurged: (sid) => sessionTrash.isHidden(sid),
    })

    // 1) forkAndSend isolates sc-fresh OUT of ws-a into internal temp immediately!
    const created = await sidechatService.forkAndSend({
      parentSessionId: 'main-1',
      prompt: 'Quick question',
      workspacePath: wsA,
    })
    assert.equal(created.ok, true)
    assert.ok(!registry.get('ws-a').sessionIds.includes('sc-fresh'), 'new unpromoted sidechat detached from ws-a')
    const tempWs = await iw.ensureWorkspace('temp')
    assert.ok(tempWs.entity.sessionIds.includes('sc-fresh'), 'new unpromoted sidechat isolated in internal temp')

    // 2) Legacy sidechat still attached to ws-a gets detached when parent is trashed & purged!
    await registry.get('ws-a').attachSession('sc-legacy')
    await sidechatStore.register({ sessionId: 'sc-legacy', parentSessionId: 'main-1', workspacePath: wsA })

    // relocate-undo-replaced must NOT trash sidechats!
    const undoRes = await sessionTrash.trashSessions(
      [{ sessionId: 'main-1', workspaceId: 'ws-a', workspacePath: wsA }],
      {
        reason: 'relocate-undo-replaced',
      },
    )
    assert.deepEqual(undoRes.done[0].sidechatSessionIds, [], 'relocate-undo-replaced skips sidechat trash')
    await sessionTrash.restoreSessions(['main-1'])

    // Real user trash detaches sc-legacy from ws-a and suspends both sc-fresh & sc-legacy!
    const trashRes = await sessionTrash.trashSessions([
      { sessionId: 'main-1', workspaceId: 'ws-a', workspacePath: wsA },
    ])
    assert.ok(trashRes.done[0].sidechatSessionIds.includes('sc-legacy'))
    assert.ok(trashRes.done[0].sidechatSessionIds.includes('sc-fresh'))
    assert.ok(!registry.get('ws-a').sessionIds.includes('sc-legacy'), 'sc-legacy detached from ws-a on parent trash')
    assert.ok(!registry.get('ws-a').sessionIds.includes('main-1'), 'main-1 detached from ws-a on trash')

    // Restore then promote sc-fresh -> leaves temp & attaches to ws-a!
    await sessionTrash.restoreSessions(['main-1'])
    const prom = await sidechatService.promote({ sessionId: 'sc-fresh' })
    assert.equal(prom.ok, true)
    assert.ok(registry.get('ws-a').sessionIds.includes('sc-fresh'), 'promoted sc-fresh attached to ws-a')
    assert.ok(!tempWs.entity.sessionIds.includes('sc-fresh'), 'promoted sc-fresh detached from internal temp')

    // Permanently purging main-1 removes sc-legacy cleanly while preserving promoted sc-fresh!
    await sessionTrash.trashSessions([{ sessionId: 'main-1', workspaceId: 'ws-a', workspacePath: wsA }])
    await sessionTrash.purgeSessions(['main-1'])
    assert.equal(sidechatStore.get('sc-legacy'), null, 'unpromoted sc-legacy purged with parent')
    assert.equal(sidechatStore.get('sc-fresh').promoted, true, 'promoted sc-fresh preserved after parent purge')
    assert.ok(registry.get('ws-a').sessionIds.includes('sc-fresh'), 'promoted sc-fresh remains in ws-a')
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('Imp #2 (Host): Orphan Session Patrol scans 4 categories with keep-3 toaster/prism retention, zero false positives & reversible Recycle Bin purge', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fm-orphan-patrol-'))
  try {
    const wsA = path.join(tmpDir, 'ws-a')
    const toasterDir = internalChildDir(tmpDir, 'toaster')
    const prismDir = internalChildDir(tmpDir, 'prism')
    const tempDir = internalChildDir(tmpDir, 'temp')
    const supDir = internalChildDir(tmpDir, 'supervisor')
    const strayToasterRunDir = path.join(toasterDir, 'runs', 'job-old-4')
    const strayPrismRunDir = path.join(prismDir, 'runs', 'run-unarchived')
    for (const d of [wsA, toasterDir, prismDir, tempDir, supDir, strayToasterRunDir, strayPrismRunDir]) {
      fs.mkdirSync(d, { recursive: true })
    }
    fs.writeFileSync(path.join(strayToasterRunDir, 'artifact.txt'), 'keep until purge', 'utf8')
    fs.writeFileSync(path.join(strayPrismRunDir, 'trace.txt'), 'keep until purge', 'utf8')

    // Safety guard on extractDisposableRunDir: NEVER allows workspace root dirs!
    assert.equal(extractDisposableRunDir(toasterDir, tmpDir), '', 'toaster root dir never eligible for rm')
    assert.equal(extractDisposableRunDir(prismDir, tmpDir), '', 'prism root dir never eligible for rm')
    assert.equal(extractDisposableRunDir(strayToasterRunDir, tmpDir), strayToasterRunDir, 'per-run dir eligible')

    const registry = makeFakeWorkspaceRegistry([
      { id: 'ws-a', path: wsA, sessionIds: ['root-live', 'root-archived'] },
      { id: 'ws-toast', path: toasterDir, sessionIds: ['t-1', 't-2', 't-3', 't-4', 't-unarch', 't-running'] },
      { id: 'ws-prism', path: prismDir, sessionIds: ['p-1', 'p-2', 'p-3', 'p-4', 'p-unarch', 'p-active'] },
      { id: 'ws-sup', path: supDir, sessionIds: ['sup-main'] },
      { id: 'ws-temp', path: tempDir, sessionIds: ['sc-live', 'sc-orphan-purged', 'sc-orphan-missing'] },
    ])
    const archivedIds = new Set(['root-archived', 't-1', 't-2', 't-3', 't-4', 'p-1', 'p-2', 'p-3', 'p-4'])
    const wc = {
      async archiveSession({ sessionId }) {
        archivedIds.add(sessionId)
        return { archivedSessionIds: Array.from(archivedIds) }
      },
      async unarchiveSession({ sessionId }) {
        archivedIds.delete(sessionId)
        return { archivedSessionIds: Array.from(archivedIds) }
      },
      async unpinSession() {
        return { pinnedSessionIds: [] }
      },
    }

    const sidechatStore = createAiSidechatStore({ dataDir: tmpDir })
    await sidechatStore.register({
      sessionId: 'sc-live',
      parentSessionId: 'root-live',
      workspacePath: wsA,
      title: 'Living Q',
    })
    await sidechatStore.register({
      sessionId: 'sc-orphan-purged',
      parentSessionId: 'root-purged',
      workspacePath: wsA,
      title: 'Orphan Purged Q',
    })
    await sidechatStore.register({
      sessionId: 'sc-orphan-missing',
      parentSessionId: 'root-gone',
      workspacePath: wsA,
      title: 'Orphan Missing Q',
    })

    const summaryStore = createAiTurnSummaryStore({
      getSummaryDir: async () => path.join(tmpDir, 'summary'),
      dataDir: path.join(tmpDir, 'usage'),
    })
    await summaryStore.upsertSummary({
      sessionId: 'sc-orphan-purged',
      seq: 1,
      turn: 1,
      answerHash: 'ah-1',
      promptHash: 'ph-1',
      title22: 'Orphan',
      summary200: 'Orphan sum',
      modelId: 'm1',
    })

    const deletedRunDirs = []
    const iw = createInternalWorkspaceManager({
      dataDir: tmpDir,
      workspaceRegistry: () => registry,
      workspaceController: () => wc,
      markPurged: (ids) => sessionTrash.markPurged(ids),
      isPurged: (sid) => sessionTrash.isPurged(sid),
    })

    const sessionTrash = createSessionTrash({
      dataDir: tmpDir,
      workspaceRegistry: () => registry,
      workspaceController: () => wc,
      archivedSessionIds: () => Array.from(archivedIds),
      onTrashOrphanEntry: async (entry) => {
        await iw.isolateSessionToInternal(entry.sessionId, 'temp', { archive: true })
        if (entry.orphanKind === 'orphan-sidechat') await sidechatStore.setTrashedByParent([entry.sessionId], true)
      },
      onRestoreOrphanEntry: async (entry) => {
        if (entry.orphanKind === 'orphan-sidechat') {
          await sidechatStore.setTrashedByParent([entry.sessionId], false)
        } else if (entry.internalKind) {
          if (entry.internalKind !== 'temp') await iw.detachSessionFromKind('temp', entry.sessionId)
          await iw.attachSessionTo(entry.internalKind, entry.sessionId)
        }
      },
      onPurgeSessions: async ({ allIds = [], entries = [] }) => {
        for (const ent of entries) {
          for (const d of ent.runDirs || []) {
            fs.rmSync(d, { recursive: true, force: true })
            deletedRunDirs.push(d)
          }
        }
        await sidechatStore.remove(allIds)
        await summaryStore.purgeSessionsData(allIds)
      },
    })
    await sessionTrash.markPurged(['root-purged'])

    const hostSessions = [
      { sessionId: 'root-live', cwd: wsA, title: 'Live Main', updatedAt: 500 },
      { sessionId: 'root-archived', cwd: wsA, title: 'Archived Main', updatedAt: 400 },
      {
        sessionId: 'sub-live',
        cwd: wsA,
        origin: 'subagent',
        parentSessionId: 'root-live',
        title: 'Live Sub',
        updatedAt: 500,
      },
      {
        sessionId: 'sub-archived-parent',
        cwd: wsA,
        origin: 'subagent',
        parentSessionId: 'root-archived',
        title: 'Sub of Archived',
        updatedAt: 400,
      },
      {
        sessionId: 'sub-orphan-purged',
        cwd: wsA,
        origin: 'subagent',
        parentSessionId: 'root-purged',
        title: 'Orphan Sub 1',
        updatedAt: 300,
      },
      {
        sessionId: 'sub-orphan-child',
        cwd: wsA,
        origin: 'subagent',
        parentSessionId: 'sub-orphan-purged',
        title: 'Nested Orphan Sub',
        updatedAt: 301,
      },
      {
        sessionId: 'sub-orphan-missing',
        cwd: wsA,
        origin: 'subagent',
        parentSessionId: 'nonexistent',
        title: 'Orphan Sub 2',
        updatedAt: 290,
      },
      { sessionId: 'sc-live', cwd: wsA, title: 'Living Q', updatedAt: 500 },
      { sessionId: 'sc-orphan-purged', cwd: wsA, title: 'Orphan Purged Q', updatedAt: 350 },
      { sessionId: 'sc-orphan-missing', cwd: wsA, title: 'Orphan Missing Q', updatedAt: 340 },
      { sessionId: 'sup-main', cwd: supDir, title: 'AI Supervisor', updatedAt: 999 },
      // Toaster: 4 archived (keep top 3: t-1, t-2, t-3; flag oldest t-4) + 1 unarchived (flag!) + 1 running (keep!)
      { sessionId: 't-1', cwd: toasterDir, title: 'T1', updatedAt: 900 },
      { sessionId: 't-2', cwd: toasterDir, title: 'T2', updatedAt: 800 },
      { sessionId: 't-3', cwd: toasterDir, title: 'T3', updatedAt: 700 },
      { sessionId: 't-4', cwd: strayToasterRunDir, title: 'T4 Oldest', updatedAt: 100 },
      { sessionId: 't-unarch', cwd: toasterDir, title: 'T Unarchived', updatedAt: 600 },
      { sessionId: 't-running', cwd: toasterDir, title: 'T Running', running: true, updatedAt: 950 },
      // Prism: 4 archived (keep top 3: p-1, p-2, p-3; flag oldest p-4) + 1 unarchived (flag!) + 1 active flight (keep!)
      { sessionId: 'p-1', cwd: prismDir, title: 'P1', updatedAt: 900 },
      { sessionId: 'p-2', cwd: prismDir, title: 'P2', updatedAt: 800 },
      { sessionId: 'p-3', cwd: prismDir, title: 'P3', updatedAt: 700 },
      { sessionId: 'p-4', cwd: prismDir, title: 'P4 Oldest', updatedAt: 100 },
      { sessionId: 'p-unarch', cwd: strayPrismRunDir, title: 'P Unarchived', updatedAt: 600 },
      { sessionId: 'p-active', cwd: prismDir, title: 'P Active Flight', updatedAt: 960 },
    ]

    const patrol = createOrphanSessionPatrol({
      dataDir: tmpDir,
      sessionController: () => ({ list: async () => ({ items: hostSessions }) }),
      workspaceRegistry: () => registry,
      sessionTrash,
      aiSidechatStore: sidechatStore,
      archivedSessionIds: () => Array.from(archivedIds),
      getActiveToasterSessionIds: () => ['t-running'],
      getActivePrismSessionIds: () => ['p-active'],
    })

    const scanRes = await patrol.scan()
    assert.equal(scanRes.ok, true)
    const foundIds = new Set(scanRes.items.map((x) => x.sessionId))

    // Positive detections across all 4 categories:
    assert.ok(foundIds.has('sub-orphan-purged'), 'orphan subagent (purged parent) found')
    assert.ok(foundIds.has('sub-orphan-missing'), 'orphan subagent (missing parent) found')
    assert.ok(!foundIds.has('sub-orphan-child'), 'nested child deduplicated under top-most orphan subagent')
    assert.ok(foundIds.has('sc-orphan-purged'), 'orphan sidechat (purged parent) found')
    assert.ok(foundIds.has('sc-orphan-missing'), 'orphan sidechat (missing parent) found')
    assert.ok(foundIds.has('t-4'), '4th oldest archived toaster flagged beyond keep-3')
    assert.ok(foundIds.has('t-unarch'), 'unarchived toaster run flagged')
    assert.ok(foundIds.has('p-4'), '4th oldest archived prism flagged beyond keep-3')
    assert.ok(foundIds.has('p-unarch'), 'unarchived prism run flagged')

    // Strict exclusions — ZERO false positives!
    for (const safeId of [
      'root-live',
      'root-archived',
      'sub-live',
      'sub-archived-parent',
      'sc-live',
      'sup-main',
      't-1',
      't-2',
      't-3',
      't-running',
      'p-1',
      'p-2',
      'p-3',
      'p-active',
    ]) {
      assert.ok(!foundIds.has(safeId), `safe/retained session MUST NOT be flagged: ${safeId}`)
    }
    assert.equal(scanRes.retainedCounts.toasterArchivedKept, 3)
    assert.equal(scanRes.retainedCounts.prismArchivedKept, 3)

    // Stage 1: Confirm moving selected items into Recycle Bin -> runDirs preserved on disk for lossless restore!
    const trashOut = await patrol.trashSelected(scanRes.items)
    assert.equal(trashOut.ok, true)
    assert.equal(trashOut.trashedCount, scanRes.items.length)
    assert.ok(fs.existsSync(strayToasterRunDir), 'runDir preserved while in Recycle Bin')
    assert.ok(fs.existsSync(strayPrismRunDir), 'prism runDir preserved while in Recycle Bin')

    // Re-scanning now reports 0 items (clean!)
    const rescan = await patrol.scan()
    assert.equal(rescan.items.length, 0, 'rescan after trashing is completely clean')

    // Lossless restore of a stray-prism item re-attaches it to internal prism workspace (does NOT create user workspace!)
    const wsCountBefore = registry.list().length
    await sessionTrash.restoreSessions(['p-unarch'])
    assert.equal(
      registry.list().length,
      wsCountBefore,
      'restoring internal prism session never creates bogus user workspace',
    )
    assert.ok(registry.get('ws-prism').sessionIds.includes('p-unarch'), 'restored prism session back in internal prism')

    // Stage 2: Permanent purge deletes runDir on disk & cleans SQLite turn_summaries!
    await sessionTrash.purgeSessions(['t-4', 'sc-orphan-purged'])
    assert.ok(!fs.existsSync(strayToasterRunDir), 'stray toaster runDir deleted on permanent purge')
    assert.ok(deletedRunDirs.includes(strayToasterRunDir))
    assert.equal(sidechatStore.get('sc-orphan-purged'), null, 'orphan sidechat removed on permanent purge')
    const purgedSum = await summaryStore.getSummaries({
      sessionId: 'sc-orphan-purged',
      items: [{ seq: 1, answerHash: 'ah-1' }],
      promptHash: 'ph-1',
    })
    assert.equal(purgedSum.size, 0, 'orphan sidechat SQLite summaries purged on permanent delete')

    await summaryStore.close()
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('Toaster keep-3 archived agent session retention retains 3 most recent sessions via internalWorkspaces', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fm-toaster-keep3-'))
  try {
    const registry = makeFakeWorkspaceRegistry([])
    const archived = new Set()
    const purged = new Set()
    const wc = {
      async archiveSession({ sessionId }) {
        archived.add(sessionId)
        return { archivedSessionIds: Array.from(archived) }
      },
      async unpinSession() {
        return { pinnedSessionIds: [] }
      },
    }
    const iw = createInternalWorkspaceManager({
      dataDir: tmpDir,
      workspaceRegistry: () => registry,
      workspaceController: () => wc,
      sessionController: () => ({ list: async () => ({ items: [] }) }),
      markPurged: async (ids) => {
        for (const id of ids) purged.add(id)
      },
      isPurged: (id) => purged.has(id),
    })

    // Archive 4 consecutive toaster runs via archiveAndTrimSessions('toaster', ..., { keepArchived: 3 })
    for (const sid of ['toast-1', 'toast-2', 'toast-3', 'toast-4']) {
      await iw.archiveAndTrimSessions('toaster', sid, { keepArchived: 3, reason: 'job-done' })
    }
    assert.equal(purged.has('toast-1'), true, 'oldest 4th toaster session evicted and purged')
    assert.equal(purged.has('toast-2'), false, '3rd newest kept')
    assert.equal(purged.has('toast-3'), false, '2nd newest kept')
    assert.equal(purged.has('toast-4'), false, 'newest kept')

    // Verify toaster-service.js passes retainRecent:true & keepArchived:3 on job completion/error!
    const toasterSrc = fs.readFileSync(path.join(pkgRoot, 'lib/toaster-service.js'), 'utf8')
    assert.ok(toasterSrc.includes('retainRecent: true') && toasterSrc.includes('keepArchived: 3'))
    assert.equal(typeof createToasterService, 'function')
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('Imp #1 & #2 (Client UI): float origin jump works without parentWinId, TrashBody displays orphan badges/reasons, Workspace Manager opens interactive checkbox patrol modal', async () => {
  // 1) SidechatFloatCard origin button invokes onFocusParentWindow(float) even when parentWinId is empty!
  const react1 = makeHookReact()
  const originClicks = []
  const { SidechatFloatLayer } = createSidechatFloatLayer({
    h,
    React: react1.api,
    AiUnitView: () => h('div'),
    onFocusParentWindow: (fl) => originClicks.push(fl),
  })
  react1.reset()
  const floatTree = renderTree(
    h(SidechatFloatLayer, {
      floats: [
        {
          sessionId: 'sc-1',
          parentSessionId: 'main-closed',
          parentWinId: '',
          parentTitle: 'Closed Workspace Chat',
          workspacePath: 'D:\\closed-ws',
          bounds: { left: 20, top: 60, width: 420, height: 420 },
          zIndex: 9640,
        },
      ],
    }),
  )
  const originBtn = walkTree(floatTree).find((n) => hasClass(n, 'fm-sidechat-origin'))
  assert.ok(originBtn, 'origin button rendered')
  originBtn.props.onClick({ stopPropagation() {} })
  assert.equal(originClicks.length, 1, 'origin click fires even when parentWinId is empty')
  assert.equal(originClicks[0].parentSessionId, 'main-closed')

  // Verify app.js wires focusOrOpenSidechatParent with openWindow fallback + trashed guard + float parentWinId update
  const appSrc = fs.readFileSync(path.join(pkgRoot, 'src/app.js'), 'utf8')
  assert.ok(
    appSrc.includes('async function focusOrOpenSidechatParent(floatOrWinId)') &&
      appSrc.includes('targetWinId = openWindow(targetPath, { skipAttachSession: true })') &&
      appSrc.includes('原主会话已删除或在回收站中，无法跳转') &&
      appSrc.includes('function applySidechatMoveRemaps(detail)'),
    'app.js implements origin window creation fallback, trashed guard, and live move remap sync',
  )

  // 2) TrashBody displays orphan badge & reason cleanly
  const react2 = makeHookReact()
  const { TrashBody } = createTrashBody({
    h,
    React: react2.api,
    getState: () => ({
      trashTab: 'sessions',
      fileOps: [],
      trashedSessions: [
        {
          sessionId: 'sc-orph-1',
          title: '残留提问',
          orphanKind: 'orphan-sidechat',
          orphanReason: '所属主会话已永久删除',
          workspacePath: 'D:\\ws-a',
        },
        {
          sessionId: 't-orph-4',
          title: '面包机旧任务',
          orphanKind: 'stray-toaster',
          orphanReason: '超出最近 3 条排障保留限额的面包机历史会话',
          workspacePath: 'D:\\internal\\toaster',
        },
      ],
    }),
    patch: () => {},
    t: (k) => k,
    mutations: {},
    loadTrash: () => {},
    getDeletedWorkspaces: () => [],
    baseName: (p) => p,
  })
  react2.reset()
  const trashTree = renderTree(h(TrashBody, { win: { id: 'trash', entries: [] } }))
  const trashText = textOf(trashTree)
  assert.ok(trashText.includes('孤儿 Sidechat'), 'TrashBody renders orphan-sidechat badge')
  assert.ok(trashText.includes('所属主会话已永久删除'), 'TrashBody renders orphanReason')
  assert.ok(trashText.includes('面包机残留'), 'TrashBody renders stray-toaster badge')

  // 3) Workspace Manager button upgraded to orphan patrol + interactive checkbox confirmation modal!
  const react3 = makeHookReact()
  const trashedSubmitted = []
  const scanItems = [
    {
      sessionId: 'sub-1',
      title: 'Subagent A',
      orphanKind: 'orphan-subagent',
      orphanLabel: '孤儿子智能体',
      orphanReason: '父会话已永久删除',
      workspacePath: 'D:\\ws-a',
    },
    {
      sessionId: 't-old',
      title: 'Toaster #4',
      orphanKind: 'stray-toaster',
      orphanLabel: '面包机残留',
      orphanReason: '超出最近 3 条排障保留限额的面包机历史会话',
      workspacePath: 'D:\\data\\toaster',
    },
  ]
  const { SupervisorView } = createWorkspaceSupervisorView({
    h,
    React: react3.api,
    storage: null,
    onScanOrphanSessions: async () => ({
      ok: true,
      items: scanItems,
      counts: { total: 2, orphanSubagent: 1, orphanSidechat: 0, strayToaster: 1, strayPrism: 0 },
      retainedCounts: { toasterArchivedKept: 3, prismArchivedKept: 2 },
    }),
    onTrashOrphanSessions: async (selected) => {
      trashedSubmitted.push(selected)
      return { ok: true, trashedCount: selected.length }
    },
  })
  const renderSup = () => {
    react3.reset()
    return renderTree(
      h(SupervisorView, {
        snapshot: { workspaces: [], info: { workspaceMetrics: true }, settings: {} },
        viewMode: 'card',
      }),
    )
  }
  const t0 = renderSup()
  // Open summary settings panel so the patrol button renders
  const settingsBtn = walkTree(t0).find((n) => n.props && n.props['data-fm-wm-summary-settings-btn'] === '1')
  assert.ok(settingsBtn, 'settings button found')
  settingsBtn.props.onClick({ stopPropagation() {} })
  const t1 = renderSup()
  const patrolBtn = walkTree(t1).find((n) => n.props && n.props['data-fm-wm-cleanup-disposable'] === '1')
  assert.ok(patrolBtn, 'patrol button keeps data-fm-wm-cleanup-disposable selector')
  assert.ok(textOf(patrolBtn).includes('巡查清理孤儿会话'), 'button text upgraded')
  assert.ok(!String(patrolBtn.props.title || '').includes('未转正'), 'outdated 未转正 toaster copy removed')

  // Trigger scan & await resolution -> modal renders both rows checked by default!
  patrolBtn.props.onClick()
  await new Promise((r) => setTimeout(r, 15))
  const t2 = renderSup()
  const modal = walkTree(t2).find((n) => n.props && n.props['data-fm-orphan-patrol-modal'] === '1')
  assert.ok(modal, 'orphan patrol confirmation modal opened')
  const modalText = textOf(modal)
  assert.ok(modalText.includes('孤儿子智能体') && modalText.includes('父会话已永久删除'))
  assert.ok(modalText.includes('面包机残留') && modalText.includes('面包机 3 条 · 棱镜 2 条'))

  // Uncheck the second row so ONLY 1 item is confirmed!
  const row2 = walkTree(modal).find((n) => n.props && n.props['data-fm-orphan-row'] === 't-old')
  const cb2 = walkTree(row2).find((n) => n.type === 'input' && n.props.type === 'checkbox')
  cb2.props.onChange()
  const t3 = renderSup()
  const confirmBtn = walkTree(t3).find((n) => n.props && n.props['data-fm-orphan-confirm'] === '1')
  assert.ok(textOf(confirmBtn).includes('移入回收站 (1)'), 'button updates count to 1 selected')
  confirmBtn.props.onClick()
  await new Promise((r) => setTimeout(r, 15))
  assert.equal(trashedSubmitted.length, 1)
  assert.deepEqual(
    trashedSubmitted[0].map((x) => x.sessionId),
    ['sub-1'],
    'ONLY user-checked item submitted to Recycle Bin',
  )

  // Verify 4-state theme CSS for patrol modal (including qualified primary confirm CTA & scrollbar)
  assert.ok(SUPERVISOR_CSS.includes('.fm-orphan-patrol-card{'), 'Dark Solid CSS present')
  assert.ok(
    SUPERVISOR_CSS.includes('.fm-wm[data-fm-wm-theme="glass"] .fm-orphan-patrol-card{'),
    'Dark Glass CSS present',
  )
  assert.ok(SUPERVISOR_CSS.includes('.fm-wm-btn.fm-orphan-patrol-confirm{'), 'Dark Solid confirm button qualified')
  assert.ok(
    SUPERVISOR_CSS.includes('.fm-wm[data-fm-wm-theme="glass"] .fm-wm-btn.fm-orphan-patrol-confirm{'),
    'Dark Glass confirm button qualified',
  )
  assert.ok(
    SUPERVISOR_CSS.includes('.fm-orphan-patrol-list::-webkit-scrollbar{'),
    'unified 5px scrollbar includes patrol list',
  )
  assert.ok(LIGHT_THEME_CSS.includes('.fm-orphan-patrol-card{'), 'Light Solid & Light Glass CSS present')
  assert.ok(LIGHT_THEME_CSS.includes('.fm-wm-btn.fm-orphan-patrol-confirm{'), 'Light confirm button qualified')
  assert.ok(LIGHT_THEME_CSS.includes('.fm-orphan-patrol-bar{color:#334155}'), 'Light bar text color set')
})

test('Review C1 & C2: safeRemoveDisposableRunDir blocks traversal/symlinks, sessionTrash RPC strips untrusted fields, and archiveAndTrimSessions protects Stage-1 trashed runs', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fm-review-c1c2-'))
  try {
    const toasterRuns = path.join(internalChildDir(tmpDir, 'toaster'), 'runs')
    const validRun = path.join(toasterRuns, 'job-ok-1')
    const outsideDir = path.join(tmpDir, 'outside-victim')
    fs.mkdirSync(validRun, { recursive: true })
    fs.mkdirSync(outsideDir, { recursive: true })
    fs.writeFileSync(path.join(validRun, 'tmp.txt'), 'ok', 'utf8')
    fs.writeFileSync(path.join(outsideDir, 'precious.txt'), 'keep', 'utf8')

    // Reject relative, traversal, root, and outside paths
    assert.equal(extractDisposableRunDir('runs/job-ok-1', tmpDir), '', 'relative path rejected')
    assert.equal(
      extractDisposableRunDir(path.join(toasterRuns, '..', '..', 'outside-victim'), tmpDir),
      '',
      'traversal path rejected',
    )
    assert.equal(await safeRemoveDisposableRunDir(outsideDir, tmpDir), false, 'outside dir untouched')
    assert.ok(fs.existsSync(path.join(outsideDir, 'precious.txt')), 'outside victim intact')

    // Reject symlink/junction inside runs/ pointing outside
    const linkPath = path.join(toasterRuns, 'job-escape-link')
    let createdLink = false
    try {
      fs.symlinkSync(outsideDir, linkPath, 'junction')
      createdLink = true
    } catch {
      /* symlink creation may be restricted in some environments */
    }
    if (createdLink) {
      assert.equal(await safeRemoveDisposableRunDir(linkPath, tmpDir), false, 'junction/symlink escape blocked')
      assert.ok(fs.existsSync(path.join(outsideDir, 'precious.txt')), 'symlink target untouched')
    }

    // Valid per-run directory is deleted cleanly
    assert.equal(await safeRemoveDisposableRunDir(validRun, tmpDir), true, 'valid run dir removed')
    assert.ok(!fs.existsSync(validRun), 'valid run dir gone')

    // C1 Host boundary contract check in index.js
    const indexSrc = fs.readFileSync(path.join(pkgRoot, 'index.js'), 'utf8')
    assert.ok(
      indexSrc.includes('safeRemoveDisposableRunDir(dir, DATA_DIR)'),
      'index.js onPurgeSessions delegates runDir removal to safeRemoveDisposableRunDir',
    )
    assert.ok(
      indexSrc.includes("case 'sessionTrash': {") && indexSrc.includes('const safeItems = rawItems'),
      'index.js sessionTrash strips untrusted runDirs/orphanKind fields',
    )
    assert.ok(
      indexSrc.includes("if (entry.orphanKind === 'orphan-subagent')"),
      'index.js onRestoreOrphanEntry never attaches orphan-subagent to a user workspace',
    )

    // C2: archiveAndTrimSessions skips Stage-1 trashed runs (neither purges them nor counts them toward keep-3)
    const registry = makeFakeWorkspaceRegistry([])
    const archived = new Set()
    const purged = new Set()
    const trashed = new Set(['t-trashed'])
    const wc = {
      async archiveSession({ sessionId }) {
        archived.add(sessionId)
        return { archivedSessionIds: Array.from(archived) }
      },
      async unpinSession() {
        return { pinnedSessionIds: [] }
      },
    }
    const iw = createInternalWorkspaceManager({
      dataDir: tmpDir,
      workspaceRegistry: () => registry,
      workspaceController: () => wc,
      sessionController: () => ({ list: async () => ({ items: [] }) }),
      markPurged: async (ids) => {
        for (const id of ids) purged.add(id)
      },
      isPurged: (id) => purged.has(id),
      isTrashed: (id) => trashed.has(id),
    })
    for (const sid of ['t-trashed', 't-keep-1', 't-keep-2', 't-keep-3']) {
      await iw.archiveAndTrimSessions('toaster', sid, { keepArchived: 3, reason: 'job-done' })
    }
    assert.equal(purged.has('t-trashed'), false, 'Stage-1 Recycle Bin session is NEVER purged by keep-3 trim')
    assert.equal(purged.has('t-keep-1'), false, '3 live archived runs all stay kept when trashed run is excluded')
    assert.equal(purged.has('t-keep-2'), false)
    assert.equal(purged.has('t-keep-3'), false)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('Review C3 & C4: workspaceRelocate guards busy-sidechat and forwards sidechatRemaps to client; mid-clone cancel triggers onRollbackSidechats', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fm-review-c3c4-'))
  try {
    const wsA = path.join(tmpDir, 'ws-a')
    const wsB = path.join(tmpDir, 'ws-b')
    fs.mkdirSync(wsA, { recursive: true })
    fs.mkdirSync(wsB, { recursive: true })

    // 1) workspaceRelocateService.inspect() blocks when an unpromoted Sidechat is running!
    const registry = makeFakeWorkspaceRegistry([{ id: 'ws-a', path: wsA, sessionIds: ['main-1'] }])
    let sidechatRunning = true
    const sidechatStore = createAiSidechatStore({ dataDir: tmpDir })
    await sidechatStore.register({ sessionId: 'sc-busy', parentSessionId: 'main-1', workspacePath: wsA })

    const fakeTransfer = {
      async isSessionBusy(sid) {
        return sid === 'sc-busy' && sidechatRunning
      },
      start() {
        return {
          ok: true,
          job: {
            jobId: 'smv-fake',
            status: 'done',
            completedItems: 1,
            result: {
              ok: true,
              moved: [{ originalSessionId: 'main-1', targetSessionId: 'main-2' }],
              skipped: sidechatRunning ? [{ sessionId: 'main-1', reason: 'busy-sidechat' }] : [],
              failed: [],
              sidechatRemaps: sidechatRunning
                ? []
                : [
                    {
                      oldSessionId: 'sc-busy',
                      newSessionId: 'sc-moved',
                      newParentSessionId: 'main-2',
                      workspacePath: wsB,
                      cloned: true,
                    },
                  ],
            },
          },
        }
      },
      status() {
        return null
      },
      async waitFor() {
        return {
          status: 'done',
          result: {
            ok: !sidechatRunning,
            moved: sidechatRunning ? [] : [{ originalSessionId: 'main-1', targetSessionId: 'main-2' }],
            skipped: sidechatRunning ? [{ sessionId: 'main-1', reason: 'busy-sidechat' }] : [],
            failed: [],
            sidechatRemaps: sidechatRunning
              ? []
              : [
                  {
                    oldSessionId: 'sc-busy',
                    newSessionId: 'sc-moved',
                    newParentSessionId: 'main-2',
                    workspacePath: wsB,
                    cloned: true,
                  },
                ],
          },
        }
      },
    }

    const relocate = createWorkspaceRelocateService({
      dataDir: tmpDir,
      workspaceViews: () => [{ id: 'ws-a', workspaceId: 'ws-a', path: wsA, title: 'ws-a', sessionIds: ['main-1'] }],
      workspaceRegistry: () => registry,
      sessionController: () => ({
        list: async () => ({
          items: [
            { sessionId: 'main-1', cwd: wsA, running: false },
            { sessionId: 'sc-busy', cwd: wsA, running: sidechatRunning },
          ],
        }),
      }),
      sessionTransfer: () => fakeTransfer,
      discoverSidechats: async (treeIds) => sidechatStore.listUnpromotedByParents(treeIds),
      isHiddenSession: (sid) => sidechatStore.isHidden(sid),
    })

    const inspectBlocked = await relocate.inspect({ moves: [{ from: wsA, to: wsB }] })
    assert.equal(inspectBlocked.hasBusy, true, 'workspaceRelocate inspect blocks on running unpromoted Sidechat')

    // Even if inspect race missed it, busy-sidechat skip MUST preserve old workspace (never delete)!
    let deletedOld = false
    registry.delete = async () => {
      deletedOld = true
      return true
    }
    const relocateSkipGuard = createWorkspaceRelocateService({
      dataDir: tmpDir,
      workspaceViews: () => [{ id: 'ws-a', workspaceId: 'ws-a', path: wsA, title: 'ws-a', sessionIds: ['main-1'] }],
      workspaceRegistry: () => registry,
      sessionController: () => ({ list: async () => ({ items: [{ sessionId: 'main-1', cwd: wsA, running: false }] }) }),
      sessionTransfer: () => fakeTransfer,
    })
    const startedBlocked = relocateSkipGuard.start({ moves: [{ from: wsA, to: wsB }] })
    const doneBlocked = await relocateSkipGuard.waitFor(startedBlocked.job.jobId)
    assert.equal(deletedOld, false, 'old workspace NEVER deleted when session skipped with busy-sidechat')
    assert.equal(doneBlocked.result.failed.length, 1)

    // When idle, sidechatRemaps propagate cleanly onto job.result and workspaceRelocateClient invokes onSidechatRemaps!
    sidechatRunning = false
    const startedOk = relocate.start({ moves: [{ from: wsA, to: wsB }] })
    const doneOk = await relocate.waitFor(startedOk.job.jobId)
    assert.equal(doneOk.result.ok, true)
    assert.equal(doneOk.result.sidechatRemaps.length, 1)
    assert.equal(doneOk.result.sidechatRemaps[0].newSessionId, 'sc-moved')

    const clientRemaps = []
    const relocateClient = createWorkspaceRelocateClient({
      getState: () => ({ workspaces: [{ id: 'ws-a', path: wsA }], fileOps: [] }),
      patch: () => {},
      rpc: async (action) => {
        if (action === 'workspaceRelocateInspect') {
          return {
            ok: true,
            totalWorkspaces: 1,
            totalSessions: 0,
            workspaces: [{ oldWorkspaceId: 'ws-a', fromPath: wsA, toPath: wsB }],
          }
        }
        if (action === 'workspaceRelocateStart') {
          return { ok: true, job: { jobId: 'wmv-1', status: 'done', result: doneOk.result } }
        }
        return { ok: true }
      },
      onSidechatRemaps: (detail) => clientRemaps.push(detail),
    })
    await relocateClient.handleMovedPaths([{ from: wsA, to: wsB }])
    assert.equal(clientRemaps.length, 1, 'workspaceRelocateClient forwards sidechatRemaps to app sync')
    assert.equal(clientRemaps[0].sidechatRemaps[0].newSessionId, 'sc-moved')

    // 2) C4: Cancelling mid-Sidechat-clone captures already-created Sidechat IDs for onRollbackSidechats!
    const rollbackCalls = []
    const persistence = makeFakePersistence({
      'main-1': { header: { cwd: wsA }, events: [{ seq: 0, time: 1, type: 'user/message', data: { text: 'hi' } }] },
      'sc-1': { header: { cwd: wsA }, events: [{ seq: 0, time: 2, type: 'user/message', data: { text: 'q1' } }] },
    })
    let transferRef = null
    let activeJobId = ''
    let createCount = 0
    const origCreate = persistence.create.bind(persistence)
    persistence.create = async (header) => {
      const hdl = await origCreate(header)
      createCount += 1
      if (createCount === 2 && transferRef && activeJobId) {
        // Cancel immediately after creating the cloned Sidechat session node!
        transferRef.cancel(activeJobId)
      }
      return hdl
    }
    const wc = {
      async archiveSession() {
        return { archivedSessionIds: [] }
      },
      async unpinSession() {
        return { pinnedSessionIds: [] }
      },
    }
    const sessionTrash = createSessionTrash({
      dataDir: tmpDir,
      workspaceRegistry: () => registry,
      workspaceController: () => wc,
      sessionPersistence: () => persistence,
    })
    transferRef = createSessionTransferService({
      sessionController: () => ({
        list: async () => ({
          items: [
            { sessionId: 'main-1', cwd: wsA, running: false },
            { sessionId: 'sc-1', cwd: wsA, running: false },
          ],
        }),
        state: async () => ({ running: false }),
      }),
      sessionPersistence: () => persistence,
      workspaceRegistry: () => registry,
      workspaceController: () => wc,
      sessionTrash,
      discoverSidechats: async () => [{ sessionId: 'sc-1', parentSessionId: 'main-1', workspacePath: wsA }],
      onRollbackSidechats: async (payload) => rollbackCalls.push(payload),
    })
    const cancelStart = transferRef.start({
      mode: 'move',
      items: [{ sessionId: 'main-1', title: 'Main 1' }],
      targetWorkspaceId: 'ws-b',
      targetWorkspacePath: wsB,
    })
    activeJobId = cancelStart.job.jobId
    const cancelDone = await transferRef.waitFor(activeJobId)
    assert.equal(cancelDone.status, 'cancelled')
    assert.equal(rollbackCalls.length, 1, 'onRollbackSidechats invoked on mid-Sidechat-clone cancel')
    assert.ok(rollbackCalls[0].createdSidechatIds.length >= 1, 'partially created Sidechat ID captured and rolled back')
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('Review I2/I5/I6/M1/M2/M3/M4: patrol merges workspaceViews, rejects bogus orphanKind, promote rollback re-isolates, and modal cancels stale scans & reports partial failures', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fm-review-misc-'))
  try {
    const wsA = path.join(tmpDir, 'ws-a')
    const supDir = internalChildDir(tmpDir, 'supervisor')
    const toasterDir = internalChildDir(tmpDir, 'toaster')
    fs.mkdirSync(wsA, { recursive: true })
    fs.mkdirSync(supDir, { recursive: true })
    fs.mkdirSync(toasterDir, { recursive: true })

    // I2 + M1 + M2: workspaceViews merged even when workspaceRegistry.list() is empty; supervisor wins priority; invalid orphanKind returns explicit error
    const sidechatStore = createAiSidechatStore({ dataDir: tmpDir })
    await sidechatStore.register({ sessionId: 'sc-orphan', parentSessionId: 'gone-parent', workspacePath: wsA })
    const sessionTrash = createSessionTrash({ dataDir: tmpDir })
    const patrol = createOrphanSessionPatrol({
      dataDir: tmpDir,
      sessionController: () => ({
        list: async () => ({
          items: [
            { sessionId: 'sup-1', cwd: toasterDir, title: 'Supervisor in snapshot', updatedAt: 500 },
            { sessionId: 'sc-orphan', cwd: wsA, title: 'Orphan SC', updatedAt: 400 },
            {
              sessionId: 'sc-orphan-sub',
              cwd: wsA,
              origin: 'subagent',
              parentSessionId: 'sc-orphan',
              title: 'Nested Sub',
              updatedAt: 401,
            },
          ],
        }),
      }),
      workspaceRegistry: () => ({ list: () => [] }),
      workspaceViews: () => [{ id: 'ws-sup', path: supDir, sessionIds: ['sup-1'] }],
      sessionTrash,
      aiSidechatStore: sidechatStore,
    })
    const scan = await patrol.scan()
    const ids = new Set(scan.items.map((x) => x.sessionId))
    assert.ok(!ids.has('sup-1'), 'supervisor membership from workspaceViews protected over toaster path (M1 + I2)')
    assert.ok(ids.has('sc-orphan'), 'orphan sidechat detected')
    assert.ok(!ids.has('sc-orphan-sub'), 'subagent child of orphan sidechat folded into parent childSessionIds (M2)')
    const orphanScItem = scan.items.find((x) => x.sessionId === 'sc-orphan')
    assert.ok(orphanScItem.childSessionIds.includes('sc-orphan-sub'))

    const badTrash = await patrol.trashSelected([{ sessionId: 'x1', orphanKind: 'bogus-kind' }])
    assert.equal(badTrash.ok, false)
    assert.ok(typeof badTrash.error === 'string' && badTrash.error.length > 0, 'explicit error string on failure')

    // I6: promote() re-isolates back to internal temp if attachSessionToWorkspace throws!
    const isolatedCalls = []
    const svc = createAiSidechatService({
      store: sidechatStore,
      sessionController: () => ({}),
      detachFromInternalTemp: async () => {},
      isolateSessionToInternal: async (sid, kind, opts) => isolatedCalls.push({ sid, kind, opts }),
      attachSessionToWorkspace: async () => {
        throw new Error('attach boom')
      },
    })
    await sidechatStore.register({ sessionId: 'sc-prom-fail', parentSessionId: 'p1', workspacePath: wsA })
    const promFail = await svc.promote({ sessionId: 'sc-prom-fail' })
    assert.equal(promFail.ok, false, 'promote returns ok:false on attach failure')
    assert.ok(String(promFail.error || '').includes('attach boom'), 'error message surfaced')
    assert.equal(isolatedCalls.length, 1, 'promote failure re-isolates sidechat back into internal temp')
    assert.equal(isolatedCalls[0].sid, 'sc-prom-fail')

    // I5 + M3: stale scan dismissal does NOT resurrect closed modal; partial trash failure keeps failed rows visible!
    const react = makeHookReact()
    let resolveScan = null
    const { SupervisorView } = createWorkspaceSupervisorView({
      h,
      React: react.api,
      storage: null,
      onScanOrphanSessions: () =>
        new Promise((resolve) => {
          resolveScan = resolve
        }),
      onTrashOrphanSessions: async () => ({
        ok: true,
        trashedCount: 1,
        done: [{ sessionId: 'ok-1' }],
        failed: [{ sessionId: 'bad-2', error: '会话正在运行' }],
      }),
    })
    const renderSup = () => {
      react.reset()
      return renderTree(
        h(SupervisorView, {
          snapshot: { workspaces: [], info: { workspaceMetrics: true }, settings: {} },
          viewMode: 'card',
        }),
      )
    }
    const openBtn = walkTree(renderSup()).find((n) => n.props && n.props['data-fm-wm-summary-settings-btn'] === '1')
    openBtn.props.onClick({ stopPropagation() {} })
    const patrolBtn = walkTree(renderSup()).find((n) => n.props && n.props['data-fm-wm-cleanup-disposable'] === '1')
    patrolBtn.props.onClick()

    // Close modal BEFORE scan resolves
    const modalScanning = walkTree(renderSup()).find((n) => n.props && n.props['data-fm-orphan-patrol-modal'] === '1')
    const closeBtn = walkTree(modalScanning).find((n) => hasClass(n, 'fm-orphan-patrol-close'))
    closeBtn.props.onClick()
    resolveScan({
      ok: true,
      items: [
        { sessionId: 'late-1', orphanKind: 'orphan-subagent', orphanLabel: '孤儿子智能体', orphanReason: 'late' },
      ],
    })
    await new Promise((r) => setTimeout(r, 10))
    const afterLate = walkTree(renderSup()).find((n) => n.props && n.props['data-fm-orphan-patrol-modal'] === '1')
    assert.equal(afterLate, undefined, 'dismissed patrol modal is NOT resurrected by late scan response')

    // Re-open, resolve with 2 items, submit partial failure -> modal stays open with ONLY bad-2 + error message!
    const openBtn2 = walkTree(renderSup()).find((n) => n.props && n.props['data-fm-wm-summary-settings-btn'] === '1')
    openBtn2.props.onClick({ stopPropagation() {} })
    const patrolBtn2 = walkTree(renderSup()).find((n) => n.props && n.props['data-fm-wm-cleanup-disposable'] === '1')
    patrolBtn2.props.onClick()
    resolveScan({
      ok: true,
      items: [
        { sessionId: 'ok-1', orphanKind: 'orphan-subagent', orphanLabel: '孤儿子智能体', orphanReason: 'r1' },
        { sessionId: 'bad-2', orphanKind: 'stray-toaster', orphanLabel: '面包机残留', orphanReason: 'r2' },
      ],
    })
    await new Promise((r) => setTimeout(r, 10))
    const confirmBtn = walkTree(renderSup()).find((n) => n.props && n.props['data-fm-orphan-confirm'] === '1')
    confirmBtn.props.onClick()
    await new Promise((r) => setTimeout(r, 10))
    const afterPartial = walkTree(renderSup()).find((n) => n.props && n.props['data-fm-orphan-patrol-modal'] === '1')
    assert.ok(afterPartial, 'modal remains open on partial failure')
    assert.ok(textOf(afterPartial).includes('会话正在运行'), 'partial failure error displayed')
    assert.ok(
      walkTree(afterPartial).some((n) => n.props && n.props['data-fm-orphan-row'] === 'bad-2'),
      'failed row kept',
    )
    assert.ok(
      !walkTree(afterPartial).some((n) => n.props && n.props['data-fm-orphan-row'] === 'ok-1'),
      'succeeded row removed',
    )

    // I3 & M4: static contract on src/app.js for activateWindowUnit, nested float focus, folder kind check & stale parentWinId clear
    const appSrc = fs.readFileSync(path.join(pkgRoot, 'src/app.js'), 'utf8')
    assert.ok(!appSrc.includes('panelRuntime.setActiveUnit'), 'removed nonexistent panelRuntime.setActiveUnit')
    assert.ok(appSrc.includes('sessionActions.activateWindowUnit(w.id, hitUnit.id)'), 'uses real activateWindowUnit')
    assert.ok(appSrc.includes('focusSidechatFloat(openParentFloat.sessionId)'), 'handles nested Sidechat parent focus')
    assert.ok(appSrc.includes("parentCandidate.kind === 'folder'"), 'Priority 2 restricted to folder windows')
    assert.ok(appSrc.includes('const pathChanged = Boolean('), 'clears stale parentWinId when workspace path changes')
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

let passed = 0
let failed = 0
for (const t of tests) {
  try {
    await t.fn()
    console.log('  ok  ' + t.name)
    passed += 1
  } catch (error) {
    console.error('  FAIL ' + t.name)
    console.error(error)
    failed += 1
  }
}
console.log(`\nOrphan Patrol & Sidechat Lifecycle: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)

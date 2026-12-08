// Unit & integration tests for shared Session Transfer (Move / Copy / Promote),
// recursive subagent migration, cancellation + rollback, Session Recycle Bin,
// fast-path optimizations, `.fm-file-ops` result overlay, button protections,
// Trash `会话` tab, and session context-menu / Delete actions.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createSessionTrash } from '../lib/session-trash.js'
import {
  createSessionTransferService,
  extractCatalogChildIdsFromEvents,
  extractTitleFromEvents,
  prepareClonedEvents,
  rewriteSessionIdsInValue,
} from '../lib/session-transfer.js'
import { createWorkspaceMetricsService } from '../lib/workspace-metrics-service.js'
import { createFileOpOverlay, fileOpProgressModel } from '../src/ui/file-op-toast.js'
import { createTrashBody } from '../src/ui/trash.js'
import { createConvCache } from '../src/ai/conv-cache.js'
import { createSessionTransferClient } from '../src/ai/session-transfer-client.js'
import { createSessionTabs, truncateTabLabel } from '../src/ai/session-tabs.js'
import { createToasterPopover } from '../src/toaster/popover.js'
import { createContextMenuRegistry } from '../src/ui/context-menu.js'
import { registerWorkspaceContextMenus } from '../src/supervisor/context-menus.js'
import { createWorkspaceActions } from '../src/desktop/workspace-actions.js'

let checks = 0
function ok(label, cond) {
  assert.ok(cond, label)
  checks += 1
}
function eq(actual, expected, label) {
  assert.deepStrictEqual(actual, expected, label)
  checks += 1
}

function h(type, props, ...children) {
  return {
    type,
    props: props || {},
    children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false),
  }
}
function findAll(node, pred, out = []) {
  if (!node || typeof node !== 'object') return out
  if (pred(node)) out.push(node)
  for (const child of Array.isArray(node.children) ? node.children : []) findAll(child, pred, out)
  return out
}
function textOf(node) {
  if (node === null || node === undefined || node === false) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (typeof node === 'object') return (node.children || []).map(textOf).join('')
  return ''
}

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-fm-session-transfer-'))
const wsA = path.join(tempRoot, 'ws-a')
const wsB = path.join(tempRoot, 'ws-b')
fs.mkdirSync(wsA, { recursive: true })
fs.mkdirSync(wsB, { recursive: true })

try {
  // -------------------------------------------------------------------------
  // 1. Pure event helpers (ID rewriting + DSH v4 `time` envelope session/title)
  // -------------------------------------------------------------------------
  const sampleEvents = [
    { seq: 0, time: 1000, type: 'user/message', data: { content: [{ type: 'text', text: 'hello' }] } },
    { seq: 1, time: 1010, type: 'subagent/catalog', data: { childId: 'old-child-1', label: 'researcher' } },
    {
      seq: 2,
      time: 1020,
      type: 'session/title',
      data: { title: '原始标题', messageSeqs: [0], source: { kind: 'user' } },
    },
  ]
  eq(extractCatalogChildIdsFromEvents(sampleEvents), ['old-child-1'], 'extractCatalogChildIdsFromEvents finds childId')
  eq(extractTitleFromEvents(sampleEvents), '原始标题', 'extractTitleFromEvents folds latest session/title')

  const idMap = new Map([
    ['old-root', 'session-new-root'],
    ['old-child-1', 'new-child-1'],
  ])
  const rewritten = rewriteSessionIdsInValue(sampleEvents[1], idMap)
  eq(rewritten.data.childId, 'new-child-1', 'rewriteSessionIdsInValue remaps childId')

  const prep = prepareClonedEvents(sampleEvents, idMap, { overrideTitle: '🍞 总结 · demo.pdf', now: () => 2000 })
  eq(prep.embeddedTitle, true, 'prepareClonedEvents embeds overrideTitle directly')
  eq(prep.events.length, 4, 'prepareClonedEvents appends session/title event')
  eq(prep.events[3].type, 'session/title', 'appended event is session/title')
  eq(prep.events[3].time, 2000, 'embedded session/title writes required DSH `time` field')
  eq('timestamp' in prep.events[3], false, 'embedded session/title does not write invalid `timestamp` field on DSH v4')
  eq(prep.events[3].data.title, '🍞 总结 · demo.pdf', 'embedded session/title carries exact title')
  eq(prep.events[3].data.source.kind, 'user', 'embedded session/title is user-pinned')
  eq(prep.events[1].data.childId, 'new-child-1', 'embedded events keep remapped subagent childId')

  // -------------------------------------------------------------------------
  // 2. Session Recycle Bin (`lib/session-trash.js`)
  // -------------------------------------------------------------------------
  const trashDataDir = path.join(tempRoot, 'data-trash')
  const detachedCalls = []
  const attachedCalls = []
  let archivedSet = new Set(['s-archived-orig'])
  let pinnedSet = new Set(['s-root-1'])
  const busySessions = new Set(['s-busy-child'])
  const stoppedPumps = []

  const wsEntityA = {
    id: 'ws-a',
    path: wsA,
    title: 'Alpha',
    sessionIds: ['s-root-1', 's-archived-orig', 's-busy-root'],
    async attachSession(sid) {
      attachedCalls.push({ ws: 'ws-a', sid })
      if (!this.sessionIds.includes(sid)) this.sessionIds.push(sid)
    },
    async detachSession(sid) {
      detachedCalls.push({ ws: 'ws-a', sid })
      this.sessionIds = this.sessionIds.filter((id) => id !== sid)
    },
  }
  const wsEntityB = {
    id: 'ws-b',
    path: wsB,
    title: 'Beta',
    sessionIds: [],
    async attachSession(sid) {
      attachedCalls.push({ ws: 'ws-b', sid })
      if (!this.sessionIds.includes(sid)) this.sessionIds.push(sid)
    },
    async detachSession(sid) {
      detachedCalls.push({ ws: 'ws-b', sid })
      this.sessionIds = this.sessionIds.filter((id) => id !== sid)
    },
  }
  const mockRegistry = {
    get: (id) => (id === 'ws-a' ? wsEntityA : id === 'ws-b' ? wsEntityB : null),
    list: () => [wsEntityA, wsEntityB],
    resolveByPath: async (p) =>
      p.toLowerCase() === wsA.toLowerCase() ? wsEntityA : p.toLowerCase() === wsB.toLowerCase() ? wsEntityB : null,
    create: async (p) => ({
      id: 'ws-created',
      path: p,
      title: path.basename(p),
      sessionIds: [],
      attachSession: async () => {},
      detachSession: async () => {},
    }),
  }
  const mockWsController = {
    async archiveSession({ sessionId }) {
      archivedSet.add(sessionId)
      return { archivedSessionIds: Array.from(archivedSet) }
    },
    async unarchiveSession({ sessionId }) {
      archivedSet.delete(sessionId)
      return { archivedSessionIds: Array.from(archivedSet) }
    },
    async pinSession({ sessionId }) {
      pinnedSet.add(sessionId)
      return { pinnedSessionIds: Array.from(pinnedSet) }
    },
    async unpinSession({ sessionId }) {
      pinnedSet.delete(sessionId)
      return { pinnedSessionIds: Array.from(pinnedSet) }
    },
  }

  const sessionTrash = createSessionTrash({
    dataDir: trashDataDir,
    workspaceRegistry: () => mockRegistry,
    workspaceController: () => mockWsController,
    archivedSessionIds: () => Array.from(archivedSet),
    pinnedSessionIds: () => Array.from(pinnedSet),
    isSessionBusy: async (sid) => busySessions.has(sid),
    discoverDescendants: async (sid) =>
      sid === 's-root-1' ? ['s-sub-1', 's-sub-2'] : sid === 's-busy-root' ? ['s-busy-child'] : [],
    stopPump: (sid) => stoppedPumps.push(sid),
  })

  // Busy subagent blocks trashing the parent session.
  const busyRes = await sessionTrash.trashSessions([
    { sessionId: 's-busy-root', title: 'Busy Parent', workspaceId: 'ws-a', workspacePath: wsA },
  ])
  eq(busyRes.done.length, 0, 'trashing session with running subagent is blocked')
  eq(busyRes.failed.length, 1, 'blocked trash reports 1 failure')
  ok('busy subagent error explains why', busyRes.failed[0].error.includes('子智能体'))

  // Trashing idle pinned session hides root + all descendants, detaches, archives, unpins.
  const trashRes = await sessionTrash.trashSessions([
    { sessionId: 's-root-1', title: '主会话 1', workspaceId: 'ws-a', workspacePath: wsA },
  ])
  eq(trashRes.done.length, 1, 'trashing idle session succeeds')
  eq(sessionTrash.isHidden('s-root-1'), true, 'trashed root is hidden')
  eq(sessionTrash.isHidden('s-sub-1'), true, 'trashed child subagent is hidden')
  eq(sessionTrash.isHidden('s-sub-2'), true, 'trashed grandchild subagent is hidden')
  eq(pinnedSet.has('s-root-1'), false, 'trashed session unpinned in workspaceController')
  eq(wsEntityA.sessionIds.includes('s-root-1'), false, 'trashed session detached from workspace')
  ok('stopPump called for root and subagents', stoppedPumps.includes('s-root-1') && stoppedPumps.includes('s-sub-1'))

  // Reloading from disk preserves trashed entries and hidden set.
  const reloadedTrash = createSessionTrash({
    dataDir: trashDataDir,
    workspaceRegistry: () => mockRegistry,
    workspaceController: () => mockWsController,
  })
  eq(reloadedTrash.list().entries.length, 1, 'session-trash.json persists across reload')
  eq(reloadedTrash.isHidden('s-sub-2'), true, 'hidden child set persists across reload')

  // Restoring re-attaches, unarchives (wasArchived=false), re-pins (wasPinned=true), and unhides.
  const restoreRes = await sessionTrash.restoreSessions(['s-root-1'])
  eq(restoreRes.restored.length, 1, 'restoreSessions succeeds')
  eq(sessionTrash.isHidden('s-root-1'), false, 'restored root is visible again')
  eq(sessionTrash.isHidden('s-sub-1'), false, 'restored subagent is visible again')
  eq(pinnedSet.has('s-root-1'), true, 'restored session regains pinned status')
  eq(archivedSet.has('s-root-1'), false, 'restored active session is unarchived')
  eq(wsEntityA.sessionIds.includes('s-root-1'), true, 'restored session re-attached to workspace')

  // Trashing and restoring an originally-archived session preserves archived state.
  await sessionTrash.trashSessions([
    { sessionId: 's-archived-orig', title: 'Archived', workspaceId: 'ws-a', workspacePath: wsA },
  ])
  await sessionTrash.restoreSessions(['s-archived-orig'])
  eq(archivedSet.has('s-archived-orig'), true, 'restoring originally-archived session keeps it archived')

  // Permanent purge without native persistence.delete writes permanent tombstones.
  await sessionTrash.trashSessions([
    { sessionId: 's-root-1', title: '主会话 1', workspaceId: 'ws-a', workspacePath: wsA },
  ])
  const purgeRes = await sessionTrash.purgeSessions(['s-root-1'])
  eq(purgeRes.purged.length, 1, 'purgeSessions removes entry from Recycle Bin')
  eq(purgeRes.nativeDeleteSupported, false, 'reports nativeDeleteSupported=false when persistence.delete absent')
  eq(sessionTrash.list().entries.length, 0, 'Recycle Bin empty after purge')
  eq(sessionTrash.isHidden('s-root-1'), true, 'purged root stays permanently hidden')
  eq(sessionTrash.isHidden('s-sub-1'), true, 'purged subagent stays permanently hidden')

  // Permanent purge WITH native persistence.delete calls delete on root + all children.
  const nativeDeletedIds = []
  const nativeDeleteTrash = createSessionTrash({
    dataDir: path.join(tempRoot, 'data-trash-native'),
    workspaceRegistry: () => mockRegistry,
    workspaceController: () => mockWsController,
    sessionPersistence: () => ({
      async delete(id) {
        nativeDeletedIds.push(id)
      },
    }),
    discoverDescendants: async () => ['nd-child-1'],
  })
  await nativeDeleteTrash.trashSessions([{ sessionId: 'nd-root', title: 'Native Del', workspacePath: wsA }])
  const ndPurge = await nativeDeleteTrash.purgeSessions(['nd-root'])
  eq(ndPurge.nativeDeleteSupported, true, 'detects native persistence.delete')
  eq(nativeDeletedIds, ['nd-root', 'nd-child-1'], 'calls persistence.delete on root and subagents')

  // -------------------------------------------------------------------------
  // 3. Host `session-transfer.js`: recursive subagents, fast-path, copy, lock, cancel+rollback
  // -------------------------------------------------------------------------
  const storedSessions = new Map()
  let globalFlushCount = 0
  let renameCount = 0
  const coldSnapshots = []
  let createDelayMs = 0

  function seedStored(id, header, events) {
    storedSessions.set(id, {
      header: Object.assign({ version: 4, id, createdAt: 1000, isSeeded: false }, header),
      events,
    })
  }

  seedStored('root-tree', { cwd: wsA }, [
    { seq: 0, timestamp: 1000, type: 'user/message', data: { content: [{ type: 'text', text: 'analyze repo' }] } },
    { seq: 1, timestamp: 1010, type: 'subagent/catalog', data: { childId: 'child-1', label: 'worker-1' } },
    {
      seq: 2,
      timestamp: 1015,
      type: 'subagent/catalog',
      data: { childId: 'missing-external-child', label: 'external' },
    },
    {
      seq: 3,
      timestamp: 1020,
      type: 'session/title',
      data: { title: '递归树主会话', messageSeqs: [0], source: { kind: 'user' } },
    },
  ])
  seedStored('child-1', { cwd: wsA, parentSession: 'root-tree', origin: 'subagent', delegationDepth: 1 }, [
    { seq: 0, timestamp: 1011, type: 'user/message', data: { content: [{ type: 'text', text: 'subtask 1' }] } },
    { seq: 1, timestamp: 1012, type: 'subagent/catalog', data: { childId: 'grandchild-1', label: 'leaf' } },
  ])
  seedStored('grandchild-1', { cwd: wsA, parentSession: 'child-1', origin: 'subagent', delegationDepth: 2 }, [
    { seq: 0, timestamp: 1013, type: 'user/message', data: { content: [{ type: 'text', text: 'leaf work' }] } },
  ])
  seedStored('root-copy', { cwd: wsA }, [
    { seq: 0, timestamp: 2000, type: 'user/message', data: { content: [{ type: 'text', text: 'copy me' }] } },
    {
      seq: 1,
      timestamp: 2005,
      type: 'session/title',
      data: { title: '复制保留标题', messageSeqs: [0], source: { kind: 'user' } },
    },
  ])
  seedStored('root-busy-tree', { cwd: wsA }, [
    { seq: 0, timestamp: 3000, type: 'user/message', data: { content: [{ type: 'text', text: 'busy tree' }] } },
    { seq: 1, timestamp: 3001, type: 'subagent/catalog', data: { childId: 'child-running' } },
  ])
  seedStored('child-running', { cwd: wsA, parentSession: 'root-busy-tree', origin: 'subagent', delegationDepth: 1 }, [
    { seq: 0, timestamp: 3002, type: 'user/message', data: { content: [{ type: 'text', text: 'still streaming' }] } },
  ])

  const mockPersistence = {
    async flush() {
      globalFlushCount += 1
    },
    async open(id) {
      const rec = storedSessions.get(id)
      if (!rec) {
        const err = new Error('ENOENT: ' + id)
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
      if (createDelayMs > 0) await new Promise((r) => setTimeout(r, createDelayMs))
      const bucket = { header: Object.assign({}, header), events: [] }
      storedSessions.set(header.id, bucket)
      return {
        async append(evs) {
          bucket.events.push(...evs)
        },
        async flush() {},
        async close() {},
      }
    },
  }

  const mockProjectionCache = {
    coldSnapshot(header, base, events) {
      coldSnapshots.push({ id: header.id, count: events.length })
    },
  }

  const mockListItems = () =>
    Array.from(storedSessions.values()).map((rec) => ({
      sessionId: rec.header.id,
      cwd: rec.header.cwd,
      parentSessionId: rec.header.parentSession || null,
      origin: rec.header.origin || null,
      running: rec.header.id === 'child-running',
      updatedAt: rec.header.createdAt,
      projections: { values: { title: extractTitleFromEvents(rec.events) || null } },
    }))

  const mockSessionCtrl = {
    async list() {
      return { items: mockListItems() }
    },
    async state({ sessionId }) {
      return { running: sessionId === 'child-running', pendingInput: [] }
    },
    async rename() {
      renameCount += 1
    },
  }

  const transferTrash = createSessionTrash({
    dataDir: path.join(tempRoot, 'data-transfer-trash'),
    workspaceRegistry: () => mockRegistry,
    workspaceController: () => mockWsController,
  })
  pinnedSet = new Set(['root-tree'])
  wsEntityA.sessionIds = ['root-tree', 'root-copy', 'root-busy-tree']
  wsEntityB.sessionIds = []

  const transferSvc = createSessionTransferService({
    sessionController: () => mockSessionCtrl,
    sessionPersistence: () => mockPersistence,
    sessionProjectionCache: () => mockProjectionCache,
    workspaceRegistry: () => mockRegistry,
    workspaceController: () => mockWsController,
    sessionTrash: transferTrash,
    pinnedSessionIds: () => Array.from(pinnedSet),
  })

  // 3a. Recursive move (root -> child -> grandchild) + missing external child tolerance + pin carry-over + fast-path
  const startedMove = transferSvc.start({
    mode: 'move',
    sessionIds: ['root-tree'],
    targetWorkspaceId: 'ws-b',
    targetWorkspacePath: wsB,
    targetWorkspaceTitle: 'Beta',
  })
  eq(startedMove.ok, true, 'recursive move job starts')
  const moveDone = await transferSvc.waitFor(startedMove.job.jobId)
  eq(moveDone.status, 'done', 'recursive move finishes with status=done')
  eq(
    globalFlushCount,
    1,
    'runs single durability persistence.flush() barrier before reading root (no extra child flushes)',
  )
  eq(renameCount, 0, 'fast path skips redundant sessionController.rename()')
  const movedRoot = moveDone.result.moved[0]
  ok('cloned root session ID uses DSH session- prefix', /^session-/.test(movedRoot.targetSessionId))
  eq(movedRoot.attached, true, 'cloned root reports attached=true after workspace.attachSession')
  eq(movedRoot.hasTurn, true, 'cloned root reports hasTurn=true')
  eq(movedRoot.subagentCount, 2, 'recursively migrated child + grandchild (2 subagents)')
  eq(movedRoot.missingChildren, ['missing-external-child'], 'missing external subagent recorded and tolerated')
  eq(movedRoot.pinned, true, 'pinned status carried over to moved root session')
  eq(pinnedSet.has(movedRoot.targetSessionId), true, 'new root session pinned in workspaceController')
  eq(wsEntityB.sessionIds, [movedRoot.targetSessionId], 'only root attached to target workspace sessionIds')

  // Verify rewritten subagent lineage & catalog IDs on disk.
  const newRootStored = storedSessions.get(movedRoot.targetSessionId)
  const newChildId = newRootStored.events[1].data.childId
  ok(
    'root subagent/catalog childId rewritten to new bare UUID',
    newChildId && newChildId !== 'child-1' && !/^session-/.test(newChildId),
  )
  eq(newRootStored.events[2].data.childId, 'missing-external-child', 'missing external childId left intact')
  const newChildStored = storedSessions.get(newChildId)
  eq(newChildStored.header.parentSession, movedRoot.targetSessionId, 'new child parentSession points to new root')
  eq(newChildStored.header.cwd, wsB, 'new child cwd set to target workspace')
  eq(newChildStored.header.origin, 'subagent', 'new child retains subagent origin')
  const newGrandchildId = newChildStored.events[1].data.childId
  ok(
    'child subagent/catalog childId rewritten to new grandchild UUID',
    newGrandchildId && newGrandchildId !== 'grandchild-1',
  )
  const newGrandchildStored = storedSessions.get(newGrandchildId)
  eq(newGrandchildStored.header.parentSession, newChildId, 'new grandchild parentSession points to new child')
  eq(newGrandchildStored.header.delegationDepth, 2, 'new grandchild retains delegationDepth=2')

  // Verify source root + source subagents moved into Session Recycle Bin (not polluting archived!).
  eq(transferTrash.isHidden('root-tree'), true, 'source root moved to Session Recycle Bin after move')
  eq(transferTrash.isHidden('child-1'), true, 'source child moved to Session Recycle Bin after move')
  eq(transferTrash.isHidden('grandchild-1'), true, 'source grandchild moved to Session Recycle Bin after move')

  // 3b. Ctrl copy mode preserves source untouched & keeps original title
  const startedCopy = transferSvc.start({
    mode: 'copy',
    sessionIds: ['root-copy'],
    targetWorkspaceId: 'ws-b',
    targetWorkspacePath: wsB,
  })
  const copyDone = await transferSvc.waitFor(startedCopy.job.jobId)
  eq(copyDone.status, 'done', 'copy transfer succeeds')
  eq(copyDone.result.moved[0].title, '复制保留标题', 'copy preserves original title')
  eq(transferTrash.isHidden('root-copy'), false, 'copy leaves source session untouched')

  // 3c. Same-workspace guard & running-subagent guard
  const sameWsStart = transferSvc.start({
    mode: 'move',
    sessionIds: ['root-copy'],
    targetWorkspaceId: 'ws-a',
    targetWorkspacePath: wsA,
  })
  const sameWsDone = await transferSvc.waitFor(sameWsStart.job.jobId)
  eq(sameWsDone.result.skipped.length, 1, 'same-workspace move is blocked')
  eq(sameWsDone.result.skipped[0].reason, 'same-workspace', 'same-workspace skip reason recorded')

  const busyTreeStart = transferSvc.start({
    mode: 'move',
    sessionIds: ['root-busy-tree'],
    targetWorkspaceId: 'ws-b',
    targetWorkspacePath: wsB,
  })
  const busyTreeDone = await transferSvc.waitFor(busyTreeStart.job.jobId)
  eq(busyTreeDone.result.skipped.length, 1, 'running descendant subagent blocks parent move')
  eq(busyTreeDone.result.skipped[0].reason, 'busy', 'running descendant skip reason=busy')

  // 3d. Concurrency dedup + single-session Cancel & Rollback
  createDelayMs = 40
  let rollbackHookFired = false
  const cancelStart = transferSvc.start({
    mode: 'promote',
    items: [{ sessionId: 'root-copy', overrideTitle: '🍞 取消测试' }],
    targetWorkspaceId: 'ws-b',
    targetWorkspacePath: wsB,
    onRollback: () => {
      rollbackHookFired = true
    },
  })
  const dupStart = transferSvc.start({
    mode: 'promote',
    items: [{ sessionId: 'root-copy', overrideTitle: '🍞 取消测试' }],
    targetWorkspaceId: 'ws-b',
    targetWorkspacePath: wsB,
  })
  eq(dupStart.alreadyInFlight, true, 'concurrent duplicate start coalesces with in-flight job')
  eq(dupStart.job.jobId, cancelStart.job.jobId, 'dedup returns existing in-flight jobId')

  // Wait briefly until persistence.create runs then cancel mid-flight!
  await new Promise((r) => setTimeout(r, 15))
  transferSvc.cancel(cancelStart.job.jobId)
  const cancelledJob = await transferSvc.waitFor(cancelStart.job.jobId)
  createDelayMs = 0
  eq(cancelledJob.status, 'cancelled', 'single-session transfer supports mid-flight cancel')
  eq(rollbackHookFired, true, 'onRollback hook executed on cancel')
  eq(transferSvc.isSessionInFlight('root-copy'), false, 'in-flight lock released after cancel')

  // 3e. Pre-flush partial prefix regression: unflushed turn buffered in memory MUST be flushed before reading
  let flushedBuffered = false
  const bufferedEventsPreFlush = [{ seq: 0, time: 4000, type: 'model/selected', data: { model: 'deepseek' } }]
  const bufferedEventsPostFlush = [
    { seq: 0, time: 4000, type: 'model/selected', data: { model: 'deepseek' } },
    { seq: 1, time: 4001, type: 'turn/start', data: { turn: 1 } },
    { seq: 2, time: 4002, type: 'user/message', data: { content: [{ type: 'text', text: 'summarize pdf' }] } },
    { seq: 3, time: 4003, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'done' }] } } },
    { seq: 4, time: 4004, type: 'turn/end', data: { turn: 1 } },
  ]
  const bufferedStore = new Map()
  const bufferedPersistence = {
    async flush() {
      flushedBuffered = true
    },
    async open(id) {
      if (id !== 'session-recent-buffered') throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      return {
        header: { version: 4, id, createdAt: 4000, cwd: wsA, isSeeded: false },
        async read() {
          return { events: flushedBuffered ? bufferedEventsPostFlush.slice() : bufferedEventsPreFlush.slice() }
        },
        async close() {},
      }
    },
    async create(header) {
      const rec = { header: Object.assign({}, header), events: [] }
      bufferedStore.set(header.id, rec)
      return {
        async append(evs) {
          rec.events.push(...evs)
        },
        async flush() {},
        async close() {},
      }
    },
  }
  const bufferedSvc = createSessionTransferService({
    sessionController: () => ({ list: async () => ({ items: [] }), state: async () => ({ running: false }) }),
    sessionPersistence: () => bufferedPersistence,
    workspaceRegistry: () => mockRegistry,
    workspaceController: () => mockWsController,
    sessionTrash: transferTrash,
  })
  const bufJobStart = bufferedSvc.start({
    mode: 'promote',
    items: [{ sessionId: 'session-recent-buffered', overrideTitle: '📄 论文总结 · test.pdf' }],
    targetWorkspaceId: 'ws-b',
    targetWorkspacePath: wsB,
  })
  const bufDone = await bufferedSvc.waitFor(bufJobStart.job.jobId)
  eq(bufDone.status, 'done', 'buffered session promote succeeds')
  eq(flushedBuffered, true, 'flushes persistence before reading recent buffered session')
  const bufCloned = bufferedStore.get(bufDone.result.moved[0].targetSessionId)
  eq(bufCloned.events.length, 6, 'clones all 5 flushed events plus valid session/title event (never truncated prefix)')
  eq(bufCloned.events[5].type, 'session/title', 'appended title event present')
  ok('appended title event has numeric time field', typeof bufCloned.events[5].time === 'number')
  eq('timestamp' in bufCloned.events[5], false, 'appended title event never writes invalid timestamp field')
  bufferedSvc.dispose()

  // 3f. attachSession failure guard: never silently report success when Native DSH rejects attachment
  const failingWs = {
    id: 'ws-fail',
    path: wsB,
    title: 'FailWs',
    sessionIds: [],
    async attachSession() {
      throw new Error('cannot attach session: canonical cwd mismatch')
    },
    async detachSession() {},
  }
  const failAttachSvc = createSessionTransferService({
    sessionController: () => mockSessionCtrl,
    sessionPersistence: () => mockPersistence,
    workspaceRegistry: () => ({ get: () => failingWs, list: () => [failingWs], resolveByPath: async () => failingWs }),
    workspaceController: () => mockWsController,
    sessionTrash: transferTrash,
  })
  const failAttachStart = failAttachSvc.start({
    mode: 'copy',
    sessionIds: ['root-copy'],
    targetWorkspaceId: 'ws-fail',
    targetWorkspacePath: wsB,
  })
  const failAttachDone = await failAttachSvc.waitFor(failAttachStart.job.jobId)
  eq(
    failAttachDone.status,
    'error',
    'attachSession failure surfaces explicit error instead of silent Native DSH desync',
  )
  eq(failAttachDone.result.moved.length, 0, 'attachSession failure reports 0 moved sessions')
  ok(
    'attachSession failure message explains reason',
    String(failAttachDone.error || '').includes('无法将新会话同步到目标工作区'),
  )
  failAttachSvc.dispose()

  // -------------------------------------------------------------------------
  // 4. WorkspaceMetricsService hides trashed & purged sessions even when includeArchived=true
  // -------------------------------------------------------------------------
  const metricsSvc = createWorkspaceMetricsService({
    sessionController: () => mockSessionCtrl,
    workspaceViews: () => [{ id: 'ws-a', path: wsA, title: 'Alpha', sessionIds: ['root-tree', 'root-copy'] }],
    archivedSessionIds: () => ['root-tree'],
    hiddenSessionIds: () => transferTrash.hiddenIds(),
  })
  const wsSessionsResp = await metricsSvc.sessions({ workspaceId: 'ws-a', includeArchived: true })
  const visibleSessionIds = (wsSessionsResp.sessions || []).map((s) => s.id)
  eq(
    visibleSessionIds.includes('root-tree'),
    false,
    'trashed session hidden from workspaceSessions even with includeArchived=true',
  )
  eq(visibleSessionIds.includes('root-copy'), true, 'non-trashed session remains visible')
  metricsSvc.dispose()

  // -------------------------------------------------------------------------
  // 5. Client `.fm-file-ops` overlay terminal & progress states
  // -------------------------------------------------------------------------
  const runningModel = fileOpProgressModel({
    jobId: 'smv-1',
    label: '正在转正会话',
    status: 'running',
    phase: 'processing',
    totalItems: 3,
    completedItems: 1,
    detailText: '1 / 3 个节点',
  })
  eq(runningModel.cancellable, true, 'running session job is cancellable')
  eq(runningModel.percent, 33, 'running session job computes percent')

  const doneModel = fileOpProgressModel({
    jobId: 'smv-1',
    label: '已转正到 Beta',
    status: 'done',
    phase: 'done',
    detailText: '完整会话历史已导入',
  })
  eq(doneModel.terminal, true, 'done job marked terminal')
  eq(doneModel.dismissible, true, 'done job is dismissible')
  eq(doneModel.cancellable, false, 'done job hides cancel button')

  let dismissedId = ''
  const { FileOpOverlay } = createFileOpOverlay({ h })
  const overlayTree = FileOpOverlay({
    jobs: [{ jobId: 'smv-err', label: '移动会话失败', status: 'error', detailText: '正在运行中', visible: true }],
    onDismiss: (id) => {
      dismissedId = id
    },
  })
  const closeBtns = findAll(overlayTree, (n) => n.props && n.props['data-fm-file-op-dismiss'] === 'smv-err')
  eq(closeBtns.length, 1, 'error overlay card renders × dismiss button')
  closeBtns[0].props.onClick({ stopPropagation() {} })
  eq(dismissedId, 'smv-err', 'clicking × invokes onDismiss with jobId')

  // -------------------------------------------------------------------------
  // 6. Client `convCache.cloneTo` + `createSessionTransferClient` double-click protection & optimistic switch
  // -------------------------------------------------------------------------
  const convCache = createConvCache({
    rpc: async () => null,
    createConversation: (id) => ({ sessionId: id, rows: [] }),
    applyFrame: () => {},
  })
  convCache.set('s-old', { sessionId: 's-old', rows: [{ seq: 0, text: 'hello' }] })
  eq(convCache.cloneTo('s-old', 's-new'), true, 'convCache.cloneTo clones cached conversation')
  eq(convCache.get('s-new').rows[0].text, 'hello', 'cloned conversation preserves rows for 0ms paint')

  let clientState = {
    workspaces: [{ id: 'ws-b', path: wsB, title: 'Beta' }],
    sessions: [{ sessionId: 's-old', cwd: wsA, title: 'Old', running: false }],
    archivedIds: [],
    pinnedIds: [],
    windows: [
      { id: 'w1', kind: 'folder', path: wsA, title: 'Alpha' },
      { id: 'w2', kind: 'folder', path: wsB, title: 'Beta' },
    ],
    fileOps: [],
    transferringSessionIds: [],
    trashedSessions: [],
    toasts: [],
    dialog: null,
  }
  const clientPatch = (next) => {
    clientState = Object.assign({}, clientState, next)
  }
  let startRpcCalls = 0
  let releaseStatus = null
  const statusGate = new Promise((r) => {
    releaseStatus = r
  })
  const switchedWindows = []
  let nativeSyncCount = 0
  const clientTransfer = createSessionTransferClient({
    getState: () => clientState,
    patch: clientPatch,
    rpc: async (action, body) => {
      if (action === 'sessionMoveStart') {
        startRpcCalls += 1
        return {
          ok: true,
          job: {
            jobId: 'smv-c1',
            mode: body.mode,
            label: '正在转正会话',
            status: 'running',
            phase: 'processing',
            totalItems: 1,
            completedItems: 0,
          },
        }
      }
      if (action === 'sessionMoveStatus') {
        await statusGate
        return {
          jobId: 'smv-c1',
          mode: 'promote',
          status: 'done',
          phase: 'done',
          targetWorkspaceId: 'ws-b',
          targetWorkspacePath: wsB,
          targetWorkspaceTitle: 'Beta',
          result: {
            ok: true,
            mode: 'promote',
            moved: [
              {
                originalSessionId: 's-old',
                targetSessionId: 'session-new-1',
                workspaceId: 'ws-b',
                workspacePath: wsB,
                title: '🍞 Demo',
                attached: true,
                subagentCount: 0,
              },
            ],
            skipped: [],
            failed: [],
          },
        }
      }
      if (action === 'sessionTrash') {
        return {
          ok: true,
          done: [{ sessionId: 's-old', title: 'Old', workspacePath: wsA, childSessionIds: [] }],
          failed: [],
          entries: [{ sessionId: 's-old', title: 'Old', workspacePath: wsA, childSessionIds: [] }],
        }
      }
      return { ok: true }
    },
    convCache,
    switchWindowSession: async (winId, sid) => {
      switchedWindows.push({ winId, sid })
    },
    onNativeSync: () => {
      nativeSyncCount += 1
    },
    showAiPanel: () => {},
    bringToFront: () => {},
  })

  const firstProm = clientTransfer.promoteToasterSession(
    { sessionId: 's-old', title: '🍞 Demo' },
    clientState.windows[1],
  )
  eq(
    clientState.transferringSessionIds.includes('s-old'),
    true,
    'transferringSessionIds locked synchronously before RPC resolves',
  )
  ok(
    'floating .fm-file-ops card shown immediately without delay',
    clientState.fileOps.some((j) => j && j.visible === true),
  )
  const secondProm = await clientTransfer.promoteToasterSession(
    { sessionId: 's-old', title: '🍞 Demo' },
    clientState.windows[1],
  )
  eq(secondProm.alreadyInFlight, true, 'double-click blocked synchronously while promoting')
  eq(startRpcCalls, 1, 'double-click never fires a second sessionMoveStart RPC')
  eq(clientState.toasts.length, 0, 'uses .fm-file-ops overlay only, zero .fm-toasts popped')

  releaseStatus()
  await firstProm
  eq(clientState.transferringSessionIds.length, 0, 'transferringSessionIds cleared upon completion')
  eq(switchedWindows[0], { winId: 'w2', sid: 'session-new-1' }, 'optimistically switches target window to new session')
  const optimisticNew = clientState.sessions.find((s) => s.sessionId === 'session-new-1')
  ok('optimistically injects new session into state.sessions', Boolean(optimisticNew))
  eq(optimisticNew && optimisticNew.workspaceMember, true, 'optimistic session summary sets workspaceMember=true')
  ok(
    'optimistically adds targetSessionId to state.workspaces[].sessionIds',
    Array.isArray(clientState.workspaces[0].sessionIds) &&
      clientState.workspaces[0].sessionIds.includes('session-new-1'),
  )
  ok('triggers onNativeSync so Native DSH sidebar refreshes immediately', nativeSyncCount >= 1)

  // -------------------------------------------------------------------------
  // 7. Promote button disabled state (`SessionTabs` & `ToasterPopover`) + sole tab draggable
  // -------------------------------------------------------------------------
  const tabState = {
    sessions: [{ sessionId: 's-sole', cwd: wsA, title: 'Sole Tab', running: false }],
    windows: [{ id: 'w1', kind: 'folder', path: wsA }],
    transferringSessionIds: ['s-temp-1'],
  }
  const { SessionTabs } = createSessionTabs({
    h,
    getState: () => tabState,
    patch: () => {},
    samePath: (a, b) => String(a || '').toLowerCase() === String(b || '').toLowerCase(),
    sessionMeta: {
      folderSessions: () => tabState.sessions,
      archivedSessions: () => [],
      isPinned: () => false,
      isArchived: () => false,
      sessionLabel: (it) => it.title,
    },
    convCache: { prefetch: async () => {} },
    switchWindowSession: async () => {},
    isDeletedWorkspacePath: () => false,
    isSubagentSession: () => false,
    runtime: {
      stateWindow: () => ({ panels: { ai: { hidden: false } } }),
      unitsOfWindow: () => [{ id: 'u1', sessionId: 's-temp-1', ai: { busy: false } }],
      activeSessionOf: () => 's-temp-1',
      unitForSession: () => ({ id: 'u1', sessionId: 's-temp-1', ai: { busy: false } }),
    },
    findToasterSessionInfo: () => ({
      sessionId: 's-temp-1',
      toasterName: '总结机',
      toasterIcon: '🍞',
      label: 'a.pdf',
      promoted: false,
    }),
    onPromoteToasterSession: () => {},
    onCloseToasterSession: () => {},
  })
  const tabsTree = SessionTabs({ win: { id: 'w1', path: wsA } })
  const promoteBtns = findAll(tabsTree, (n) => n.props && n.props['data-fm-tab-promote'] === 's-temp-1')
  eq(promoteBtns.length, 0, 'SessionTabs v4 does not render temp toaster promote buttons')
  const soleTabs = findAll(tabsTree, (n) => n.props && n.props['data-fm-tab-session'] === 's-sole')
  eq(soleTabs[0].props.draggable, true, 'sole session tab is draggable for cross-window move / trash')

  // 7b. Session tab 30-character truncation (emoji-safe Unicode code points, bar-only, full tooltip)
  const shortTitle = '正好三十个字符的会话标题测试一二三四五六七八九十甲乙丙丁戊己'
  eq(Array.from(shortTitle).length, 30, 'fixture shortTitle has exact length 30')
  eq(truncateTabLabel(shortTitle), shortTitle, '30-char title is not truncated')
  const longEmojiTitle = '📄 论文总结 · Big Brain The Origins and Future of Human Intelligence.pdf'
  const truncatedEmoji = truncateTabLabel(longEmojiTitle)
  eq(
    truncatedEmoji,
    Array.from(longEmojiTitle).slice(0, 30).join('') + '...',
    'long title truncated to 30 Unicode chars + ...',
  )
  ok('emoji surrogate pair not split by truncation', truncatedEmoji.startsWith('📄 '))

  const longTabState = {
    sessions: [
      { sessionId: 'session-long-1', cwd: wsA, title: longEmojiTitle, running: false },
      { sessionId: 'session-arch-1', cwd: wsA, title: longEmojiTitle, running: false },
    ],
    windows: [{ id: 'w1', kind: 'folder', path: wsA }],
    transferringSessionIds: [],
  }
  const { SessionTabs: LongTabs } = createSessionTabs({
    h,
    getState: () => longTabState,
    patch: () => {},
    samePath: (a, b) => String(a || '').toLowerCase() === String(b || '').toLowerCase(),
    sessionMeta: {
      folderSessions: () => [longTabState.sessions[0]],
      archivedSessions: () => [longTabState.sessions[1]],
      isPinned: () => false,
      isArchived: () => false,
      sessionLabel: (it) => it.title,
    },
    convCache: { prefetch: async () => {} },
    switchWindowSession: async () => {},
    isDeletedWorkspacePath: () => false,
    isSubagentSession: () => false,
    runtime: {
      stateWindow: () => ({ panels: { ai: { hidden: false } } }),
      unitsOfWindow: () => [{ id: 'u1', sessionId: 'session-temp-long', ai: { busy: false } }],
      activeSessionOf: () => 'session-temp-long',
      unitForSession: () => ({ id: 'u1', sessionId: 'session-temp-long', ai: { busy: false } }),
    },
    findToasterSessionInfo: () => ({
      sessionId: 'session-temp-long',
      toasterName: '论文总结',
      toasterIcon: '📄',
      label: 'Big Brain The Origins and Future of Human Intelligence.pdf',
      promoted: false,
    }),
    onPromoteToasterSession: () => {},
    onCloseToasterSession: () => {},
  })
  const longTree = LongTabs({ win: { id: 'w1', path: wsA } })
  const longOrdinaryTab = findAll(longTree, (n) => n.props && n.props['data-fm-tab-session'] === 'session-long-1')[0]
  const longOrdinaryLabel = findAll(longOrdinaryTab, (n) => n.props && n.props.className === 'fm-tab-label')[0]
  eq(textOf(longOrdinaryLabel), truncatedEmoji, 'ordinary tab bar label truncated at 30 chars + ...')
  ok(
    'ordinary tab tooltip retains full untruncated title',
    String(longOrdinaryTab.props.title || '').includes(longEmojiTitle),
  )
  const longTempTabs = findAll(longTree, (n) => n.props && n.props['data-fm-tab-session'] === 'session-temp-long')
  eq(longTempTabs.length, 0, 'SessionTabs v4 omits temporary toaster session tabs')

  // -------------------------------------------------------------------------
  // 8. TrashBody 3rd tab (`会话`) + ContextMenu `删除会话` + WorkspaceActions Delete
  // -------------------------------------------------------------------------
  let trashState = {
    trashTab: 'sessions',
    trashedSessions: [
      { id: 'st-1', sessionId: 's-trashed', title: '已删会话', workspacePath: wsA, childSessionIds: ['c1', 'c2'] },
    ],
  }
  const purgedCalled = []
  const restoredCalled = []
  const { TrashBody } = createTrashBody({
    h,
    getState: () => trashState,
    patch: (p) => {
      trashState = Object.assign({}, trashState, p)
    },
    t: (k) => k,
    mutations: {},
    loadTrash: () => {},
    getDeletedWorkspaces: () => [],
    baseName: (p) => path.basename(p),
    restoreWorkspace: () => {},
    forgetWorkspace: () => {},
    restoreTrashedSessions: async (items) => restoredCalled.push(...items),
    purgeTrashedSessions: (items) => purgedCalled.push(...items),
    emptyTrashedSessions: () => {},
  })
  const trashTree = TrashBody({ win: { id: 'wt', entries: [] } })
  const sessionTabBtns = findAll(trashTree, (n) => n.props && n.props['data-fm-trash-tab'] === 'sessions')
  eq(sessionTabBtns.length, 1, 'TrashBody renders 会话 tab')
  const sessionRows = findAll(trashTree, (n) => n.props && n.props['data-fm-trash-session-row'] === 's-trashed')
  eq(sessionRows.length, 1, 'TrashBody lists trashed session row')
  ok('TrashBody renders subagent count badge', textOf(sessionRows[0]).includes('+2 子智能体'))

  // Context menu includes `删除会话` and does NOT include `移动到工作区…` (per Q11)
  const menuReg = createContextMenuRegistry({ getState: () => ({ info: {} }), patch: () => {} })
  const menuTrashed = []
  registerWorkspaceContextMenus(menuReg, {
    patch: () => {},
    sessionMenu: {
      togglePin: () => {},
      promptRenameSession: () => {},
      forkSessionItem: () => {},
      archiveSessionItem: () => {},
    },
    trashSessions: async (items) => menuTrashed.push(...items),
  })
  for (const surfaceKind of ['ai-panel', 'wm-center', 'wm-preview']) {
    const resolved = menuReg.resolve({
      target: { kind: 'session', session: { sessionId: 's-1', title: 'One' } },
      surface: { kind: surfaceKind },
      selection: { mode: 'single', count: 1, items: [{ sessionId: 's-1', title: 'One' }] },
    })
    ok(
      `surface ${surfaceKind} exposes session.delete`,
      resolved.some((it) => it && it.id === 'session.delete'),
    )
    ok(
      `surface ${surfaceKind} has no move-to-workspace menu item (Q11)`,
      !resolved.some((it) => it && String(it.label || '').includes('移动到工作区')),
    )
  }

  // WorkspaceActions Delete moves sessions directly into Session Recycle Bin when `trashSessions` is wired (Q15)
  const wmDeletedSessions = []
  const wmActions = createWorkspaceActions({
    getState: () => ({ windows: [] }),
    patch: () => {},
    rpc: async () => ({}),
    baseName: (p) => path.basename(p),
    samePath: (a, b) => String(a || '').toLowerCase() === String(b || '').toLowerCase(),
    loadWorkspaces: async () => {},
    setTip: () => {},
    describeError: (e) => String(e),
    resetWindowAi: () => {},
    focusOrOpenPath: () => {},
    trashSessions: async (items) => wmDeletedSessions.push(...items),
  })
  wmActions.removeSelection({ sessions: [{ sessionId: 's-del-1', title: 'Del Me' }] })
  eq(wmDeletedSessions.length, 1, 'WorkspaceManager Delete routes sessions to Session Recycle Bin (Q15)')
  eq(wmDeletedSessions[0].sessionId, 's-del-1', 'trashed exact selected session id')

  clientTransfer.dispose()
  transferSvc.dispose()

  console.log(`\nsession-transfer unit: ${checks} checks passed`)
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true })
}

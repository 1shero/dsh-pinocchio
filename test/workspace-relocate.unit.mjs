/**
 * Unit tests for Scheme A Workspace Relocation on folder move/rename:
 * 1. Pure path normalization, prefix rewriting, nested planning & title rules;
 * 2. Host `sessionTransferService` archived-session preservation + `skipEmpty`;
 * 3. Host `supervisorStore.migrateWorkspaceMemory` migration;
 * 4. Host `workspaceRelocateService`:
 *    - empty workspace silent relocation + supervisor memory migration
 *    - active + archived + subagent sessions relocated with pinned & archived flags
 *    - parent directory move relocating nested child workspaces
 *    - hard busy guard forbidding relocation when root OR descendant subagent is running/pending
 *    - pre-existing target workspace reuse (not deleted on rollback)
 *    - mid-flight cancellation + full rollback
 * 5. Client `workspaceRelocateClient` + `mutations` + `clipboard`:
 *    - zero RPCs for ordinary non-workspace moves/renames
 *    - preflight blocks rename & move when workspace has running session
 *    - empty workspace silently auto-relocates without modal dialog
 *    - workspace with sessions prompts Scheme A confirmation dialog (`同步迁移` / `暂不迁移`)
 *    - confirming runs job, updates workspaces/sessions, remaps open AI session & seen cursor
 */
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { createFileOpManager } from '../lib/file-ops.js'
import { createSessionTransferService } from '../lib/session-transfer.js'
import { createSessionTrash } from '../lib/session-trash.js'
import { createSupervisorStore } from '../lib/supervisor-store.js'
import {
  computeRelocatedTitle,
  createWorkspaceRelocateService,
  isSameOrChildPath,
  normalizeRelocatePath,
  planWorkspaceRelocations,
  rewritePathPrefix,
} from '../lib/workspace-relocate.js'
import {
  buildRelocateConfirmText,
  createWorkspaceRelocateClient,
  hasAffectedWorkspacePaths,
} from '../src/desktop/workspace-relocate-client.js'
import { createClipboard } from '../src/files/clipboard.js'
import { createMutations } from '../src/files/mutations.js'
import { baseName, dirName, samePath } from '../src/core/paths.js'
import { loadSeenMap, saveSeenMap } from '../src/supervisor/workspace-manager-seen.js'

let passed = 0
function ok(cond, label) {
  assert.ok(cond, label)
  passed += 1
}
function eq(actual, expected, label) {
  assert.deepEqual(actual, expected, label)
  passed += 1
}

function createMockHostHarness({
  dataDir,
  initialWorkspaces = [],
  initialSessions = [],
  archivedIds = [],
  pinnedIds = [],
}) {
  const archivedSet = new Set(archivedIds)
  const pinnedSet = new Set(pinnedIds)
  const storeSessions = new Map() // id -> { header, events, running, pendingInput, blank }
  const workspaces = new Map() // id -> entity
  let wsSeq = 0

  function makeWsEntity(ws) {
    const entity = {
      id: ws.id,
      workspaceId: ws.id,
      path: ws.path,
      title: ws.title || '',
      sessionIds: Array.isArray(ws.sessionIds) ? ws.sessionIds.slice() : [],
      async attachSession(sid) {
        if (!entity.sessionIds.includes(sid)) entity.sessionIds.push(sid)
      },
      async detachSession(sid) {
        entity.sessionIds = entity.sessionIds.filter((x) => x !== sid)
      },
    }
    return entity
  }

  for (const ws of initialWorkspaces) {
    workspaces.set(ws.id, makeWsEntity(ws))
  }

  for (const s of initialSessions) {
    storeSessions.set(s.id, {
      header: Object.assign(
        {
          version: 4,
          id: s.id,
          createdAt: s.createdAt || 1000,
          cwd: s.cwd,
          isSeeded: false,
          ...(s.parentSession ? { parentSession: s.parentSession, origin: 'subagent', delegationDepth: 1 } : {}),
        },
        s.header || {},
      ),
      events: Array.isArray(s.events)
        ? s.events.map((e) => JSON.parse(JSON.stringify(e)))
        : s.blank
          ? []
          : [
              { seq: 0, time: 1000, type: 'user/message', data: { content: [{ type: 'text', text: 'hi' }] } },
              {
                seq: 1,
                time: 1001,
                type: 'session/title',
                data: { title: s.title || `Title-${s.id}`, messageSeqs: [], source: { kind: 'user' } },
              },
            ],
      running: Boolean(s.running),
      pendingInput: s.pendingInput || null,
      blank: Boolean(s.blank),
      title: s.title || `Title-${s.id}`,
    })
  }

  const mockRegistry = {
    list: () => Array.from(workspaces.values()),
    get: (id) => workspaces.get(id) || null,
    resolveByPath: async (targetPath) => {
      const key = normalizeRelocatePath(targetPath)
      for (const ws of workspaces.values()) {
        if (normalizeRelocatePath(ws.path) === key) return ws
      }
      return null
    },
    create: async (targetPath, title) => {
      const existing = await mockRegistry.resolveByPath(targetPath)
      if (existing) return existing
      const id = `ws-new-${++wsSeq}`
      const entity = makeWsEntity({ id, path: targetPath, title: title || baseName(targetPath), sessionIds: [] })
      workspaces.set(id, entity)
      return entity
    },
    delete: async (id) => {
      return workspaces.delete(id)
    },
  }

  const mockController = {
    archiveSession: async ({ sessionId }) => {
      archivedSet.add(sessionId)
      return { archivedSessionIds: Array.from(archivedSet) }
    },
    unarchiveSession: async ({ sessionId }) => {
      archivedSet.delete(sessionId)
      return { archivedSessionIds: Array.from(archivedSet) }
    },
    pinSession: async ({ sessionId }) => {
      pinnedSet.add(sessionId)
      return { pinnedSessionIds: Array.from(pinnedSet) }
    },
    unpinSession: async ({ sessionId }) => {
      pinnedSet.delete(sessionId)
      return { pinnedSessionIds: Array.from(pinnedSet) }
    },
  }

  let createDelayMs = 0
  const mockPersistence = {
    flush: async () => {},
    open: async (id) => {
      const rec = storeSessions.get(id)
      if (!rec) {
        const err = new Error('ENOENT')
        err.code = 'ENOENT'
        throw err
      }
      return {
        header: rec.header,
        read: async () => ({ events: rec.events.slice() }),
        close: async () => {},
      }
    },
    create: async (header) => {
      if (createDelayMs > 0) await new Promise((r) => setTimeout(r, createDelayMs))
      const rec = { header: Object.assign({}, header), events: [], running: false, pendingInput: null, blank: false }
      storeSessions.set(header.id, rec)
      return {
        append: async (evs) => {
          rec.events.push(...evs)
        },
        flush: async () => {},
        close: async () => {},
      }
    },
  }

  const mockSessionCtrl = {
    list: async () => ({
      items: Array.from(storeSessions.values()).map((rec) => {
        const titleEv = rec.events
          .slice()
          .reverse()
          .find((e) => e && e.type === 'session/title')
        return {
          sessionId: rec.header.id,
          cwd: rec.header.cwd,
          running: rec.running,
          blank: rec.blank || rec.events.length === 0,
          updatedAt: rec.header.createdAt || 1000,
          origin: rec.header.origin || null,
          parentSessionId: rec.header.parentSession || null,
          projections: {
            values: {
              title: (titleEv && titleEv.data && titleEv.data.title) || rec.title || '',
            },
          },
        }
      }),
    }),
    state: async ({ sessionId }) => {
      const rec = storeSessions.get(sessionId)
      return {
        running: Boolean(rec && rec.running),
        pendingInput: (rec && rec.pendingInput) || [],
      }
    },
  }

  const sessionTrash = createSessionTrash({
    dataDir,
    workspaceRegistry: () => mockRegistry,
    workspaceController: () => mockController,
    sessionPersistence: () => mockPersistence,
    archivedSessionIds: () => Array.from(archivedSet),
    pinnedSessionIds: () => Array.from(pinnedSet),
  })

  const transfer = createSessionTransferService({
    sessionController: () => mockSessionCtrl,
    sessionPersistence: () => mockPersistence,
    workspaceRegistry: () => mockRegistry,
    workspaceController: () => mockController,
    sessionTrash,
    archivedSessionIds: () => Array.from(archivedSet),
    pinnedSessionIds: () => Array.from(pinnedSet),
    onWorkspaceStateChanged: (next) => {
      if (next && Array.isArray(next.archivedSessionIds)) {
        archivedSet.clear()
        for (const id of next.archivedSessionIds) archivedSet.add(id)
      }
      if (next && Array.isArray(next.pinnedSessionIds)) {
        pinnedSet.clear()
        for (const id of next.pinnedSessionIds) pinnedSet.add(id)
      }
    },
  })

  const supStore = createSupervisorStore({ dataDir })
  const relocatedEvents = []
  const existingDirs = new Set()

  const relocate = createWorkspaceRelocateService({
    dataDir,
    workspaceViews: () => mockRegistry.list(),
    workspaceRegistry: () => mockRegistry,
    workspaceController: () => mockController,
    sessionController: () => mockSessionCtrl,
    sessionPersistence: () => mockPersistence,
    sessionTransfer: () => transfer,
    sessionTrash,
    supervisorStore: () => supStore,
    archivedSessionIds: () => Array.from(archivedSet),
    pinnedSessionIds: () => Array.from(pinnedSet),
    onWorkspaceStateChanged: (next) => {
      if (next && Array.isArray(next.archivedSessionIds)) {
        archivedSet.clear()
        for (const id of next.archivedSessionIds) archivedSet.add(id)
      }
      if (next && Array.isArray(next.pinnedSessionIds)) {
        pinnedSet.clear()
        for (const id of next.pinnedSessionIds) pinnedSet.add(id)
      }
    },
    onWorkspaceRelocated: (ev) => relocatedEvents.push(ev),
    statDir: async (p) => existingDirs.size === 0 || existingDirs.has(normalizeRelocatePath(p)),
  })

  return {
    workspaces,
    storeSessions,
    archivedSet,
    pinnedSet,
    mockRegistry,
    mockController,
    sessionTrash,
    transfer,
    supStore,
    relocate,
    relocatedEvents,
    existingDirs,
    setCreateDelay: (ms) => {
      createDelayMs = ms
    },
  }
}

// =========================================================================
// 1. Pure path normalization, prefix rewriting, nested planning & titles
// =========================================================================
{
  eq(normalizeRelocatePath('\\\\?\\E:\\demo-project\\'), 'e:/demo-project', 'strips \\\\?\\ and trailing backslash')
  eq(normalizeRelocatePath('C:\\'), 'c:/', 'preserves drive root slash')
  ok(isSameOrChildPath('D:\\workspace\\demo-novel', 'D:\\workspace'), 'child matches parent')
  ok(!isSameOrChildPath('D:\\workspace2\\sub', 'D:\\workspace'), 'sibling prefix never matches parent')
  eq(
    rewritePathPrefix('D:\\workspace\\demo-novel', 'D:\\workspace', 'E:\\Work'),
    'E:\\Work\\demo-novel',
    'rewrites nested child keeping target separator style',
  )
  eq(
    rewritePathPrefix('E:\\demo-project', 'E:\\demo-project', 'C:\\Users\\demo\\Desktop\\demo-project'),
    'C:\\Users\\demo\\Desktop\\demo-project',
    'rewrites exact workspace root',
  )
  eq(
    computeRelocatedTitle(
      { path: 'E:\\demo-project', title: 'demo-project' },
      'E:\\demo-project',
      'E:\\demo-renamed',
      true,
    ),
    'demo-renamed',
    'default-named workspace title follows folder rename',
  )
  eq(
    computeRelocatedTitle(
      { path: 'E:\\demo-project', title: '自定义标题' },
      'E:\\demo-project',
      'E:\\demo-renamed',
      true,
    ),
    '自定义标题',
    'custom workspace title is preserved on folder rename',
  )
  const planned = planWorkspaceRelocations(
    [
      { id: 'ws-parent', path: 'D:\\workspace', title: 'workspace', sessionIds: [] },
      { id: 'ws-child', path: 'D:\\workspace\\demo-novel', title: 'demo-novel', sessionIds: [] },
      { id: 'ws-other', path: 'D:\\workspace2', title: 'workspace2', sessionIds: [] },
    ],
    [{ from: 'D:\\workspace', to: 'E:\\workspace' }],
  )
  eq(planned.length, 2, 'parent move matches both parent and nested child workspace, ignoring D:\\workspace2')
  eq(planned[0].oldWorkspaceId, 'ws-parent', 'shallowest parent planned first')
  eq(planned[1].toPath, 'E:\\workspace\\demo-novel', 'nested child target path rewritten cleanly')
}

// =========================================================================
// 2. Host: Empty workspace relocation + Supervisor memory migration
// =========================================================================
{
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'fm-ws-reloc-empty-'))
  try {
    const h = createMockHostHarness({
      dataDir: tmp,
      initialWorkspaces: [{ id: 'ws-empty', path: 'E:\\demo-project', title: 'demo-project', sessionIds: [] }],
      initialSessions: [{ id: 's-blank', cwd: 'E:\\demo-project', blank: true }],
    })
    await h.supStore.writeMemory({
      scope: 'workspace',
      workspaceId: 'ws-empty',
      workspaceTitle: 'demo-project',
      content: '# 记忆\n不要删除测试数据',
    })

    const moves = [{ from: 'E:\\demo-project', to: 'C:\\Users\\demo\\Desktop\\demo-project' }]
    const insp = await h.relocate.inspect({ moves })
    eq(insp.totalWorkspaces, 1, 'inspect finds 1 workspace')
    eq(insp.totalSessions, 0, 'blank-only workspace has 0 migratable sessions')
    eq(insp.blankSessions, 1, 'counts blank session separately')
    eq(insp.hasBusy, false, 'not busy')

    const started = h.relocate.start({ moves })
    const done = await h.relocate.waitFor(started.job.jobId)
    eq(done.status, 'done', 'empty workspace relocate succeeds')
    eq(done.result.ok, true, 'result ok')
    eq(done.result.relocated.length, 1, '1 workspace relocated')
    const newId = done.result.relocated[0].newWorkspaceId
    ok(!h.workspaces.has('ws-empty'), 'old empty workspace deleted')
    ok(h.workspaces.has(newId), 'new target workspace created')
    eq(h.workspaces.get(newId).path, 'C:\\Users\\demo\\Desktop\\demo-project', 'new workspace path matches desktop')

    const migratedMem = await h.supStore.readMemory({ workspaceId: newId })
    ok(
      migratedMem.workspace.exists && migratedMem.workspace.content.includes('不要删除测试数据'),
      'AI Supervisor workspace memory migrated to new workspaceId',
    )
  } finally {
    await fs.rm(tmp, { recursive: true, force: true })
  }
}

// =========================================================================
// 3. Host: Active + Archived + Pinned + Subagent sessions relocated cleanly
// =========================================================================
{
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'fm-ws-reloc-full-'))
  try {
    const h = createMockHostHarness({
      dataDir: tmp,
      initialWorkspaces: [
        { id: 'ws-a', path: 'E:\\demo-project', title: 'demo-project', sessionIds: ['s-active', 's-archived'] },
      ],
      initialSessions: [
        { id: 's-active', cwd: 'E:\\demo-project', title: '活跃会话' },
        { id: 'sub-1', cwd: 'E:\\demo-project', parentSession: 's-active', title: '子智能体' },
        { id: 's-archived', cwd: 'E:\\demo-project', title: '历史归档会话' },
      ],
      pinnedIds: ['s-active'],
      archivedIds: ['s-archived'],
    })

    const moves = [{ from: 'E:\\demo-project', to: 'C:\\Users\\demo\\Desktop\\demo-project-new' }]
    const insp = await h.relocate.inspect({ moves })
    eq(insp.totalSessions, 2, 'inspect counts both active and archived ordinary sessions')
    eq(insp.archivedSessions, 1, 'inspect reports archived count')
    eq(insp.workspaces[0].newTitle, 'demo-project-new', 'default title updates on rename')

    const started = h.relocate.start({ moves })
    const done = await h.relocate.waitFor(started.job.jobId)
    eq(done.status, 'done', 'full workspace relocate completes')
    eq(done.result.ok, true, 'result ok')
    const rel = done.result.relocated[0]
    eq(rel.migratedSessions, 2, 'migrated both active and archived sessions')
    eq(rel.archivedMigrated, 1, 'archived session count reported')
    eq(rel.title, 'demo-project-new', 'target workspace got renamed title')
    ok(!h.workspaces.has('ws-a'), 'old workspace deleted after clean migration')

    const newActiveId = done.result.sessionIdMap['s-active']
    const newArchivedId = done.result.sessionIdMap['s-archived']
    ok(Boolean(newActiveId) && Boolean(newArchivedId), 'sessionIdMap maps both sessions')
    eq(
      h.storeSessions.get(newActiveId).header.cwd,
      'C:\\Users\\demo\\Desktop\\demo-project-new',
      'active session cwd updated',
    )
    eq(
      h.storeSessions.get(newArchivedId).header.cwd,
      'C:\\Users\\demo\\Desktop\\demo-project-new',
      'archived session cwd updated',
    )
    ok(h.pinnedSet.has(newActiveId), 'pinned state preserved on new active session')
    ok(h.archivedSet.has(newArchivedId), 'archived state preserved on new archived session')
    ok(!h.archivedSet.has(newActiveId), 'active session stays non-archived')
    ok(h.sessionTrash.isHidden('s-active') && h.sessionTrash.isHidden('s-archived'), 'old sessions safely trashed')

    // Verify subagent was also cloned to new cwd with remapped parentSession.
    const clonedSub = Array.from(h.storeSessions.values()).find((rec) => rec.header.parentSession === newActiveId)
    ok(Boolean(clonedSub), 'descendant subagent cloned and linked to new parentSession')
    eq(clonedSub.header.cwd, 'C:\\Users\\demo\\Desktop\\demo-project-new', 'subagent cwd updated too')
  } finally {
    await fs.rm(tmp, { recursive: true, force: true })
  }
}

// =========================================================================
// 4. Host: Hard busy guard (running root OR running subagent OR pending approval)
// =========================================================================
{
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'fm-ws-reloc-busy-'))
  try {
    // 4a. Running subagent blocks whole workspace relocation!
    const h = createMockHostHarness({
      dataDir: tmp,
      initialWorkspaces: [{ id: 'ws-busy', path: 'D:\\Proj', title: 'Proj', sessionIds: ['s-root'] }],
      initialSessions: [
        { id: 's-root', cwd: 'D:\\Proj', running: false },
        { id: 's-child-run', cwd: 'D:\\Proj', parentSession: 's-root', running: true },
      ],
    })
    const moves = [{ from: 'D:\\Proj', to: 'E:\\Proj' }]
    const insp = await h.relocate.inspect({ moves })
    eq(insp.hasBusy, true, 'inspect detects busy descendant subagent')
    eq(insp.busySessions, 1, 'busySessions = 1')
    ok(insp.blockedReason.includes('禁止迁移工作区'), 'blocked reason clearly states relocation is forbidden')

    const started = h.relocate.start({ moves })
    const blocked = await h.relocate.waitFor(started.job.jobId)
    eq(blocked.status, 'blocked', 'start job hard-blocks on busy workspace')
    eq(blocked.result.reason, 'busy', 'result reason is busy')
    ok(h.workspaces.has('ws-busy'), 'old workspace completely untouched')
    eq(h.workspaces.size, 1, 'no target workspace created when blocked')

    // 4b. Pending approval on root also blocks!
    const h2 = createMockHostHarness({
      dataDir: tmp,
      initialWorkspaces: [{ id: 'ws-pend', path: 'D:\\Pend', title: 'Pend', sessionIds: ['s-pend'] }],
      initialSessions: [{ id: 's-pend', cwd: 'D:\\Pend', running: false, pendingInput: [{ id: 'req-1' }] }],
    })
    const insp2 = await h2.relocate.inspect({ paths: ['D:\\Pend'] })
    eq(insp2.hasBusy, true, 'pending approval counts as busy and forbids relocation')
  } finally {
    await fs.rm(tmp, { recursive: true, force: true })
  }
}

// =========================================================================
// 5. Host: Nested workspaces move together & mid-flight cancel rolls back cleanly
// =========================================================================
{
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'fm-ws-reloc-nested-'))
  try {
    const h = createMockHostHarness({
      dataDir: tmp,
      initialWorkspaces: [
        { id: 'ws-p', path: 'D:\\workspace', title: 'workspace', sessionIds: ['s-p1'] },
        { id: 'ws-c', path: 'D:\\workspace\\demo-novel', title: '示例小说', sessionIds: ['s-c1'] },
      ],
      initialSessions: [
        { id: 's-p1', cwd: 'D:\\workspace', title: '父工作区会话' },
        { id: 's-c1', cwd: 'D:\\workspace\\demo-novel', title: '子工作区会话' },
      ],
    })

    const moves = [{ from: 'D:\\workspace', to: 'E:\\workspace' }]
    const started = h.relocate.start({ moves })
    const done = await h.relocate.waitFor(started.job.jobId)
    eq(done.status, 'done', 'nested parent+child relocate succeeds')
    eq(done.result.relocated.length, 2, 'relocated both parent and child workspaces')
    ok(!h.workspaces.has('ws-p') && !h.workspaces.has('ws-c'), 'both old workspaces deleted')
    const paths = Array.from(h.workspaces.values()).map((w) => w.path)
    ok(paths.includes('E:\\workspace') && paths.includes('E:\\workspace\\demo-novel'), 'both new paths registered')

    // Cancel mid-flight test
    const hCancel = createMockHostHarness({
      dataDir: tmp + '-cancel',
      initialWorkspaces: [{ id: 'ws-1', path: 'D:\\Slow', title: 'Slow', sessionIds: ['s-1', 's-2', 's-3'] }],
      initialSessions: [
        { id: 's-1', cwd: 'D:\\Slow' },
        { id: 's-2', cwd: 'D:\\Slow' },
        { id: 's-3', cwd: 'D:\\Slow' },
      ],
    })
    hCancel.setCreateDelay(45)
    const cancelRun = hCancel.relocate.start({ moves: [{ from: 'D:\\Slow', to: 'E:\\Slow' }] })
    await new Promise((r) => setTimeout(r, 35))
    hCancel.relocate.cancel(cancelRun.job.jobId)
    const cancelled = await hCancel.relocate.waitFor(cancelRun.job.jobId)
    eq(cancelled.status, 'cancelled', 'mid-flight cancel transitions to cancelled')
    ok(hCancel.workspaces.has('ws-1'), 'old workspace preserved after cancellation')
    ok(
      !Array.from(hCancel.workspaces.values()).some((w) => w.path === 'E:\\Slow'),
      'newly created target workspace rolled back on cancel',
    )
    ok(!hCancel.sessionTrash.isHidden('s-1'), 'source session restored out of trash on cancel')
  } finally {
    await fs.rm(tmp, { recursive: true, force: true })
    await fs.rm(tmp + '-cancel', { recursive: true, force: true })
  }
}

// =========================================================================
// 6. Client: Scheme A flow (zero RPC on normal files, busy preflight block,
//    silent empty relocate, confirm dialog for sessions, open tab remap)
// =========================================================================
{
  let state = {
    workspaces: [
      { id: 'ws-empty', path: 'E:\\empty-ws', title: 'empty-ws', sessionIds: [] },
      { id: 'ws-busy', path: 'E:\\busy-ws', title: 'busy-ws', sessionIds: ['s-run'] },
      { id: 'ws-sess', path: 'E:\\demo-project', title: 'demo-project', sessionIds: ['s-1', 's-2'] },
    ],
    desktop: { path: 'C:\\Users\\demo\\Desktop', entries: [] },
    renaming: null,
    clipboard: null,
    selection: [],
    desktopSelection: [],
    windows: [],
    fileOps: [],
    dialog: null,
    tip: null,
  }
  const patch = (next) => {
    state = Object.assign({}, state, next)
  }
  const rpcCalls = []
  const switched = []
  let loadWsCount = 0
  let loadSessCount = 0
  const storageMap = new Map()
  const mockStorage = {
    getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => storageMap.set(k, String(v)),
  }
  saveSeenMap(mockStorage, { 'ws-sess': 42 })

  const convCache = new Map([['s-1', { sessionId: 's-1', rows: [{ text: 'hello' }] }]])

  const mockRpc = async (action, payload) => {
    rpcCalls.push({ action, payload })
    if (action === 'workspaceRelocateInspect') {
      const list = payload.moves || (payload.paths || []).map((p) => ({ from: p, to: '' }))
      const firstFrom = list[0] ? list[0].from : ''
      if (samePath(firstFrom, 'E:\\busy-ws')) {
        return {
          ok: true,
          totalWorkspaces: 1,
          totalSessions: 1,
          archivedSessions: 0,
          busySessions: 1,
          hasBusy: true,
          blockedReason: '工作区「busy-ws」存在 1 个正在运行或等待审批的会话，禁止迁移工作区',
          workspaces: [{ oldWorkspaceId: 'ws-busy', fromPath: 'E:\\busy-ws', busyCount: 1 }],
        }
      }
      if (samePath(firstFrom, 'E:\\empty-ws')) {
        return {
          ok: true,
          totalWorkspaces: 1,
          totalSessions: 0,
          archivedSessions: 0,
          busySessions: 0,
          hasBusy: false,
          workspaces: [
            {
              oldWorkspaceId: 'ws-empty',
              fromPath: 'E:\\empty-ws',
              toPath: list[0].to || 'C:\\Users\\demo\\Desktop\\empty-ws',
              oldTitle: 'empty-ws',
              sessionCount: 0,
            },
          ],
        }
      }
      if (samePath(firstFrom, 'E:\\demo-project')) {
        return {
          ok: true,
          totalWorkspaces: 1,
          totalSessions: 2,
          archivedSessions: 1,
          busySessions: 0,
          hasBusy: false,
          workspaces: [
            {
              oldWorkspaceId: 'ws-sess',
              fromPath: 'E:\\demo-project',
              toPath: list[0].to || 'C:\\Users\\demo\\Desktop\\demo-project',
              oldTitle: 'demo-project',
              sessionCount: 2,
              archivedCount: 1,
            },
          ],
        }
      }
      return { ok: true, totalWorkspaces: 0, totalSessions: 0, hasBusy: false, workspaces: [] }
    }
    if (action === 'workspaceRelocateStart') {
      const target = payload.moves[0].to
      const isEmpty = samePath(payload.moves[0].from, 'E:\\empty-ws')
      return {
        ok: true,
        job: {
          jobId: isEmpty ? 'wmv-empty-1' : 'wmv-sess-1',
          kind: 'workspaceRelocate',
          label: '正在同步迁移工作区',
          status: 'done',
          phase: 'done',
          result: {
            ok: true,
            relocated: [
              {
                oldWorkspaceId: isEmpty ? 'ws-empty' : 'ws-sess',
                newWorkspaceId: isEmpty ? 'ws-empty-new' : 'ws-sess-new',
                fromPath: payload.moves[0].from,
                toPath: target,
                title: baseName(target),
                migratedSessions: isEmpty ? 0 : 2,
              },
            ],
            failed: [],
            sessionIdMap: isEmpty ? {} : { 's-1': 's-1-new', 's-2': 's-2-new' },
            workspaceIdMap: isEmpty ? { 'ws-empty': 'ws-empty-new' } : { 'ws-sess': 'ws-sess-new' },
          },
        },
      }
    }
    if (action === 'rename') {
      return { destination: path.join(dirName(payload.path), payload.name) }
    }
    if (action === 'paste') {
      return {
        done: payload.sources.map((s) => ({
          source: s,
          destination: path.join(payload.destination, baseName(s)),
          moved: true,
        })),
        failed: [],
      }
    }
    return { ok: true }
  }

  const client = createWorkspaceRelocateClient({
    getState: () => state,
    patch,
    rpc: mockRpc,
    setTip: (msg) => patch({ tip: msg }),
    loadWorkspaces: async () => {
      loadWsCount += 1
    },
    loadSessions: async () => {
      loadSessCount += 1
    },
    runtime: {
      allAiUnits: () => [{ id: 'u1', hostWindowId: 'w1', sessionId: 's-1' }],
    },
    convCache,
    switchWindowSession: async (winId, sid) => {
      switched.push({ winId, sid })
    },
    getStorage: () => mockStorage,
  })

  // 6a. Fast in-memory check skips normal folders with ZERO RPCs.
  eq(hasAffectedWorkspacePaths(state.workspaces, ['D:\\普通文件夹']), false, 'ordinary folder not matched')
  eq(hasAffectedWorkspacePaths(state.workspaces, ['E:\\']), true, 'ancestor of workspace matched')
  const normalPre = await client.preflightMoveOrRename(['D:\\普通文件夹'])
  eq(normalPre.allowed, true, 'ordinary folder allowed')
  eq(rpcCalls.length, 0, 'ZERO RPCs issued for ordinary non-workspace folder')

  // 6b. Busy workspace blocks rename AND move BEFORE filesystem RPC runs!
  const mutations = createMutations({
    getState: () => state,
    patch,
    rpc: mockRpc,
    t: (k) => k,
    setTip: (msg) => patch({ tip: msg }),
    describeError: String,
    baseName,
    dirName,
    samePath,
    refreshPath: () => {},
    beforePathsMove: (paths) => client.preflightMoveOrRename(paths),
    onPathsMoved: (moves) => client.handleMovedPaths(moves),
    reportFailures: () => {},
    loadTrash: () => {},
  })
  patch({ renaming: { path: 'E:\\busy-ws', value: '改名后' } })
  await mutations.commitRename()
  ok(!rpcCalls.some((c) => c.action === 'rename'), 'busy workspace blocks rename BEFORE rpc("rename")')
  ok(String(state.tip || '').includes('禁止迁移工作区'), 'busy tip surfaced to user')

  const clipboard = createClipboard({
    getState: () => state,
    patch,
    rpc: mockRpc,
    t: (k) => k,
    setTip: (msg) => patch({ tip: msg }),
    describeError: String,
    baseName,
    dirName,
    samePath,
    refreshPath: () => {},
    beforePathsMove: (paths) => client.preflightMoveOrRename(paths),
    onPathsMoved: (moves) => client.handleMovedPaths(moves),
    reportFailures: () => {},
    entriesIn: () => [],
    pasteTarget: () => 'C:\\Users\\demo\\Desktop',
  })
  await clipboard.runPaste('C:\\Users\\demo\\Desktop', ['E:\\busy-ws'], 'move', 'rename')
  ok(!rpcCalls.some((c) => c.action === 'paste'), 'busy workspace blocks move BEFORE rpc("paste")')

  // 6c. Empty workspace silently auto-relocates without popping confirm dialog.
  patch({ dialog: null })
  const emptyRes = await client.handleMovedPaths([{ from: 'E:\\empty-ws', to: 'C:\\Users\\demo\\Desktop\\empty-ws' }])
  eq(emptyRes.mode, 'auto-empty', 'empty workspace triggers silent auto-relocate')
  eq(state.dialog, null, 'no modal dialog shown for empty workspace')
  ok(loadWsCount >= 1, 'loadWorkspaces refreshed after empty workspace sync')

  // 6d. Workspace with sessions opens Scheme A confirmation dialog (`同步迁移` / `暂不迁移`).
  const confirmText = buildRelocateConfirmText({
    totalWorkspaces: 1,
    totalSessions: 2,
    archivedSessions: 1,
    workspaces: [
      { oldTitle: 'demo-project', fromPath: 'E:\\demo-project', toPath: 'C:\\Users\\demo\\Desktop\\demo-project' },
    ],
  })
  ok(confirmText.includes('2 个会话') && confirmText.includes('含 1 个已归档'), 'confirm text reports active+archived')

  const sessRes = await client.handleMovedPaths([
    { from: 'E:\\demo-project', to: 'C:\\Users\\demo\\Desktop\\demo-project' },
  ])
  eq(sessRes.mode, 'confirm', 'workspace with sessions enters Scheme A confirm mode')
  ok(state.dialog && state.dialog.kind === 'confirm', 'confirm dialog opened')
  eq(state.dialog.confirmLabel, '同步迁移', 'primary button label is 同步迁移')
  eq(state.dialog.cancelLabel, '暂不迁移', 'cancel button label is 暂不迁移')

  // User confirms -> runs relocate, remaps open AI unit, migrates seen cursor & convCache!
  const beforeStartCount = rpcCalls.filter((c) => c.action === 'workspaceRelocateStart').length
  state.dialog.onConfirm()
  await new Promise((r) => setTimeout(r, 80))
  eq(
    rpcCalls.filter((c) => c.action === 'workspaceRelocateStart').length,
    beforeStartCount + 1,
    'confirming dialog starts workspaceRelocateStart',
  )
  eq(switched, [{ winId: 'w1', sid: 's-1-new' }], 'open AI window remapped to migrated sessionId')
  ok(convCache.has('s-1-new'), 'convCache warmed with new sessionId')
  eq(loadSeenMap(mockStorage)['ws-sess-new'], 42, 'seenMap unread cursor migrated to new workspaceId')
  ok(loadSessCount >= 2, 'loadSessions called after migration')
  client.dispose()
}

// =========================================================================
// 7. Undo / Redo Recycle Bin fast-restore + strict change detection + fallback
// =========================================================================
{
  // 7a & 7b & 7c: Unchanged Undo (A -> B -> A), Redo (A -> B), pin/archive flag sync,
  // and lineage persistence across service restart — always keeping ONLY 1 entry in Recycle Bin!
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'fm-ws-reloc-undo-'))
  try {
    const h = createMockHostHarness({
      dataDir: tmp,
      initialWorkspaces: [{ id: 'ws-a', path: 'E:\\demo-project', title: 'demo-project', sessionIds: ['s-1'] }],
      initialSessions: [
        { id: 's-1', cwd: 'E:\\demo-project', title: '原始会话' },
        { id: 'sub-1', cwd: 'E:\\demo-project', parentSession: 's-1', title: '子智能体' },
      ],
      pinnedIds: ['s-1'],
      archivedIds: [],
    })

    // Step 1: Forward move A -> B (clones s-1 -> s-1-new, trashes s-1).
    const fwdStart = h.relocate.start({
      moves: [{ from: 'E:\\demo-project', to: 'C:\\Users\\demo\\Desktop\\demo-project' }],
    })
    const fwdDone = await h.relocate.waitFor(fwdStart.job.jobId)
    eq(fwdDone.status, 'done', '7a: forward A -> B succeeds')
    const newSid = fwdDone.result.sessionIdMap['s-1']
    ok(Boolean(newSid) && newSid !== 's-1', '7a: forward move cloned to new sessionId')
    eq(h.sessionTrash.list().entries.length, 1, '7a: Recycle Bin has 1 entry after forward move')
    eq(h.sessionTrash.list().entries[0].sessionId, 's-1', '7a: original s-1 is in Recycle Bin')
    const storeCountAfterFwd = h.storeSessions.size

    // Toggle pin/archive on s-1-new at B WITHOUT altering conversation events!
    await h.mockController.archiveSession({ sessionId: newSid })
    await h.mockController.unpinSession({ sessionId: newSid })

    // Step 2: Undo B -> A via a fresh service instance (also verifies lineage file reload!).
    const relocateReloaded = createWorkspaceRelocateService({
      dataDir: tmp,
      workspaceViews: () => h.mockRegistry.list(),
      workspaceRegistry: () => h.mockRegistry,
      workspaceController: () => h.mockController,
      sessionController: () => ({
        list: async () => ({
          items: Array.from(h.storeSessions.values()).map((rec) => {
            const titleEv = rec.events
              .slice()
              .reverse()
              .find((e) => e && e.type === 'session/title')
            return {
              sessionId: rec.header.id,
              cwd: rec.header.cwd,
              running: rec.running,
              blank: rec.blank || rec.events.length === 0,
              updatedAt: rec.header.createdAt || 1000,
              origin: rec.header.origin || null,
              parentSessionId: rec.header.parentSession || null,
              projections: { values: { title: (titleEv && titleEv.data && titleEv.data.title) || rec.title || '' } },
            }
          }),
        }),
        state: async ({ sessionId }) => {
          const rec = h.storeSessions.get(sessionId)
          return { running: Boolean(rec && rec.running), pendingInput: (rec && rec.pendingInput) || [] }
        },
      }),
      sessionPersistence: () => ({
        flush: async () => {},
        open: async (id) => {
          const rec = h.storeSessions.get(id)
          if (!rec) {
            const err = new Error('ENOENT')
            err.code = 'ENOENT'
            throw err
          }
          return { header: rec.header, read: async () => ({ events: rec.events.slice() }), close: async () => {} }
        },
      }),
      sessionTransfer: () => h.transfer,
      sessionTrash: h.sessionTrash,
      supervisorStore: () => h.supStore,
      archivedSessionIds: () => Array.from(h.archivedSet),
      pinnedSessionIds: () => Array.from(h.pinnedSet),
      onWorkspaceStateChanged: (next) => {
        if (next && Array.isArray(next.archivedSessionIds)) {
          h.archivedSet.clear()
          for (const id of next.archivedSessionIds) h.archivedSet.add(id)
        }
        if (next && Array.isArray(next.pinnedSessionIds)) {
          h.pinnedSet.clear()
          for (const id of next.pinnedSessionIds) h.pinnedSet.add(id)
        }
      },
      statDir: async () => true,
    })

    const undoMoves = [{ from: 'C:\\Users\\demo\\Desktop\\demo-project', to: 'E:\\demo-project' }]
    const undoInsp = await relocateReloaded.inspect({ moves: undoMoves })
    eq(undoInsp.totalSessions, 1, '7a: undo inspect sees 1 session')
    eq(undoInsp.restorableSessions, 1, '7a: reloaded service detects 1 Recycle Bin restorable session')
    eq(undoInsp.workspaces[0].sessions[0].canRestoreFromTrash, true, '7a: session marked canRestoreFromTrash')
    eq(undoInsp.workspaces[0].sessions[0].restoreSessionId, 's-1', '7a: restoreSessionId points to original s-1')

    const undoStart = relocateReloaded.start({ moves: undoMoves })
    const undoDone = await relocateReloaded.waitFor(undoStart.job.jobId)
    eq(undoDone.status, 'done', '7a: undo B -> A succeeds')
    eq(undoDone.result.relocated[0].restoredSessions, 1, '7a: 1 session fast-restored from Recycle Bin')
    eq(undoDone.result.relocated[0].migratedSessions, 0, '7a: 0 sessions re-cloned')
    eq(undoDone.result.sessionIdMap[newSid], 's-1', '7a: sessionIdMap remaps back to original s-1')
    eq(h.storeSessions.size, storeCountAfterFwd, '7a: ZERO new session clones created in store')
    eq(h.sessionTrash.list().entries.length, 1, '7a: Recycle Bin STILL holds ONLY 1 entry (not 2!)')
    eq(h.sessionTrash.list().entries[0].sessionId, newSid, '7a: Recycle Bin holds replaced clone, not original')
    ok(!h.sessionTrash.isHidden('s-1') && !h.sessionTrash.isHidden('sub-1'), '7a: original root & subagent unhidden')
    ok(h.archivedSet.has('s-1'), '7c: updated archived=true synced onto restored original s-1')
    ok(!h.pinnedSet.has('s-1'), '7c: updated pinned=false synced onto restored original s-1')

    // Step 3: Redo A -> B uses reverse lineage to fast-restore newSid (still ONLY 1 entry in Recycle Bin!).
    const redoMoves = [{ from: 'E:\\demo-project', to: 'C:\\Users\\demo\\Desktop\\demo-project' }]
    const redoInsp = await relocateReloaded.inspect({ moves: redoMoves })
    eq(redoInsp.restorableSessions, 1, '7b: redo inspect detects reverse-lineage fast-restore')
    const redoStart = relocateReloaded.start({ moves: redoMoves })
    const redoDone = await relocateReloaded.waitFor(redoStart.job.jobId)
    eq(redoDone.status, 'done', '7b: redo A -> B succeeds')
    eq(redoDone.result.relocated[0].restoredSessions, 1, '7b: redo fast-restored without cloning')
    eq(redoDone.result.relocated[0].migratedSessions, 0, '7b: redo created 0 clones')
    eq(redoDone.result.sessionIdMap['s-1'], newSid, '7b: redo remaps s-1 back to newSid')
    eq(h.storeSessions.size, storeCountAfterFwd, '7b: ZERO extra clones even after A->B->A->B round-trip')
    eq(h.sessionTrash.list().entries.length, 1, '7b: Recycle Bin STILL has exactly 1 entry')
    eq(h.sessionTrash.list().entries[0].sessionId, 's-1', '7b: Recycle Bin holds s-1 again')
  } finally {
    await fs.rm(tmp, { recursive: true, force: true })
  }

  // 7d: Modified session after migration (new message OR subagent update) MUST NOT fast-restore stale original!
  const tmpMod = await fs.mkdtemp(path.join(os.tmpdir(), 'fm-ws-reloc-mod-'))
  try {
    const h = createMockHostHarness({
      dataDir: tmpMod,
      initialWorkspaces: [{ id: 'ws-a', path: 'E:\\Proj', title: 'Proj', sessionIds: ['s-msg', 's-sub'] }],
      initialSessions: [
        { id: 's-msg', cwd: 'E:\\Proj', title: '改消息会话' },
        { id: 's-sub', cwd: 'E:\\Proj', title: '改子代理会话' },
        { id: 'sub-child', cwd: 'E:\\Proj', parentSession: 's-sub', title: '子代理' },
      ],
    })
    const fwd = await h.relocate.waitFor(h.relocate.start({ moves: [{ from: 'E:\\Proj', to: 'D:\\Proj' }] }).job.jobId)
    const msgNewId = fwd.result.sessionIdMap['s-msg']
    const subNewId = fwd.result.sessionIdMap['s-sub']
    const subChildNew = Array.from(h.storeSessions.values()).find((r) => r.header.parentSession === subNewId)
    ok(Boolean(subChildNew), '7d: cloned subagent exists')

    // Mutate s-msg (new user message) AND subChildNew (new assistant event on subagent)!
    h.storeSessions.get(msgNewId).events.push({
      seq: 2,
      time: 2000,
      type: 'user/message',
      data: { content: [{ type: 'text', text: '迁移后的新对话！' }] },
    })
    subChildNew.events.push({
      seq: 2,
      time: 2005,
      type: 'assistant/message',
      data: { message: { role: 'assistant', content: [{ type: 'text', text: '子代理新回复' }] } },
    })

    const backMoves = [{ from: 'D:\\Proj', to: 'E:\\Proj' }]
    const insp = await h.relocate.inspect({ moves: backMoves })
    eq(insp.restorableSessions, 0, '7d: modified root AND modified subagent are both disqualified from fast-restore')

    const backDone = await h.relocate.waitFor(h.relocate.start({ moves: backMoves }).job.jobId)
    eq(backDone.status, 'done', '7d: fallback re-migration completes cleanly')
    eq(backDone.result.relocated[0].restoredSessions, 0, '7d: 0 sessions fast-restored')
    eq(backDone.result.relocated[0].migratedSessions, 2, '7d: both modified sessions fell back to re-clone')
    const msgFinalId = backDone.result.sessionIdMap[msgNewId]
    ok(msgFinalId !== 's-msg', '7d: re-cloned session does NOT overwrite with stale original s-msg')
    ok(
      h.storeSessions
        .get(msgFinalId)
        .events.some((e) => e.type === 'user/message' && JSON.stringify(e).includes('迁移后的新对话！')),
      '7d: post-migration message is fully preserved after fallback re-clone',
    )
  } finally {
    await fs.rm(tmpMod, { recursive: true, force: true })
  }

  // 7e & 7f: Purged Recycle Bin fallback + Mixed workspace (1 unchanged restored + 1 modified re-cloned)
  // + cancel rollback of mixed workspace!
  const tmpMix = await fs.mkdtemp(path.join(os.tmpdir(), 'fm-ws-reloc-mix-'))
  try {
    const h = createMockHostHarness({
      dataDir: tmpMix,
      initialWorkspaces: [
        { id: 'ws-a', path: 'E:\\Mix', title: 'Mix', sessionIds: ['s-clean', 's-dirty', 's-purged'] },
      ],
      initialSessions: [
        { id: 's-clean', cwd: 'E:\\Mix', title: '未变会话' },
        { id: 's-dirty', cwd: 'E:\\Mix', title: '已变会话' },
        { id: 's-purged', cwd: 'E:\\Mix', title: '回收站已清空会话' },
      ],
    })
    const fwd = await h.relocate.waitFor(h.relocate.start({ moves: [{ from: 'E:\\Mix', to: 'D:\\Mix' }] }).job.jobId)
    const cleanNew = fwd.result.sessionIdMap['s-clean']
    const dirtyNew = fwd.result.sessionIdMap['s-dirty']
    const purgedNew = fwd.result.sessionIdMap['s-purged']

    // Modify s-dirty; permanently purge s-purged from Recycle Bin; keep s-clean untouched.
    h.storeSessions.get(dirtyNew).events.push({
      seq: 2,
      time: 3000,
      type: 'session/title',
      data: { title: '重命名后的标题', messageSeqs: [], source: { kind: 'user' } },
    })
    await h.sessionTrash.purgeSessions(['s-purged'])

    const backMoves = [{ from: 'D:\\Mix', to: 'E:\\Mix' }]
    const insp = await h.relocate.inspect({ moves: backMoves })
    eq(insp.totalSessions, 3, '7f: mixed workspace sees all 3 sessions')
    eq(insp.restorableSessions, 1, '7e/7f: only unchanged s-clean qualifies (dirty + purged fall back)')

    // First test mid-flight cancel rollback during mixed workspace (restore runs first, clone is delayed & cancelled).
    h.setCreateDelay(55)
    const cancelRun = h.relocate.start({ moves: backMoves })
    await new Promise((r) => setTimeout(r, 30))
    h.relocate.cancel(cancelRun.job.jobId)
    const cancelled = await h.relocate.waitFor(cancelRun.job.jobId)
    eq(cancelled.status, 'cancelled', '7f: mixed workspace mid-flight cancel succeeds')
    ok(h.sessionTrash.isHidden('s-clean'), '7f: cancel rollback puts s-clean back in Recycle Bin')
    ok(!h.sessionTrash.isHidden(cleanNew), '7f: cancel rollback restores cleanNew back to active workspace D:\\Mix')

    // Now run the mixed undo to completion.
    h.setCreateDelay(0)
    const backDone = await h.relocate.waitFor(h.relocate.start({ moves: backMoves }).job.jobId)
    eq(backDone.status, 'done', '7f: mixed workspace undo succeeds')
    eq(backDone.result.relocated[0].restoredSessions, 1, '7f: 1 unchanged session fast-restored')
    eq(backDone.result.relocated[0].migratedSessions, 2, '7e/7f: modified + purged sessions seamlessly re-cloned')
    eq(backDone.result.sessionIdMap[cleanNew], 's-clean', '7f: unchanged session restored original id')
    ok(backDone.result.sessionIdMap[dirtyNew] !== 's-dirty', '7f: renamed session re-cloned')
    ok(backDone.result.sessionIdMap[purgedNew] !== 's-purged', '7e: purged-trash session re-cloned')
  } finally {
    await fs.rm(tmpMix, { recursive: true, force: true })
  }

  // 7g: Client confirmation copy reflects Recycle Bin fast-restore clearly.
  const allRestoreText = buildRelocateConfirmText({
    totalWorkspaces: 1,
    totalSessions: 2,
    restorableSessions: 2,
    archivedSessions: 0,
    workspaces: [{ oldTitle: 'demo-project', fromPath: 'C:\\Desktop\\demo-project', toPath: 'E:\\demo-project' }],
  })
  ok(
    allRestoreText.includes('直接从会话回收站恢复原会话，不重复克隆'),
    '7g: all-restorable confirm copy explains direct Recycle Bin restore',
  )
  const mixedRestoreText = buildRelocateConfirmText({
    totalWorkspaces: 1,
    totalSessions: 3,
    restorableSessions: 1,
    archivedSessions: 0,
    workspaces: [{ oldTitle: 'Mix', fromPath: 'D:\\Mix', toPath: 'E:\\Mix' }],
  })
  ok(
    mixedRestoreText.includes('其中 1 个未变更会话将直接从回收站恢复原会话，其余 2 个重新迁移'),
    '7g: mixed confirm copy distinguishes restored vs re-migrated counts',
  )
}

// =========================================================================
// 8. Latency & immediate feedback guarantees:
//    - single sessionController.list() + ZERO persistence.open/flush on inspect
//    - same-volume move skips recursive measureTree pre-scan
//    - client shows checking overlay when inspect > 80ms and dismisses cleanly
// =========================================================================
{
  // 8a. 12-session workspace inspect must call list() EXACTLY once and open/flush ZERO times!
  let listCalls = 0
  let openCalls = 0
  let flushCalls = 0
  const sessions12 = Array.from({ length: 12 }, (_, i) => ({
    sessionId: `s-fast-${i}`,
    cwd: 'E:\\FastWs',
    running: false,
    blank: false,
    projections: { values: { title: `会话 ${i}` } },
  }))
  const fastRelocate = createWorkspaceRelocateService({
    workspaceViews: () => [
      { id: 'ws-fast', path: 'E:\\FastWs', title: 'FastWs', sessionIds: sessions12.map((s) => s.sessionId) },
    ],
    sessionController: () => ({
      list: async () => {
        listCalls += 1
        return { items: sessions12 }
      },
      state: async () => ({ running: false, pendingInput: [] }),
    }),
    sessionPersistence: () => ({
      flush: async () => {
        flushCalls += 1
      },
      open: async () => {
        openCalls += 1
        throw new Error('should not read cold session logs during normal inspect')
      },
    }),
    sessionTransfer: () => ({
      isSessionBusy: async () => false,
      discoverDescendantIds: async () => {
        throw new Error('inspect must not invoke per-session discoverDescendantIds')
      },
    }),
  })
  const preRes = await fastRelocate.inspect({ paths: ['E:\\FastWs'], busyOnly: true })
  eq(preRes.hasBusy, false, '8a: busyOnly preflight succeeds')
  eq(listCalls, 1, '8a: preflight calls sessionController.list() EXACTLY once for 12 sessions')
  eq(openCalls, 0, '8a: preflight performs ZERO disk sessionPersistence.open() reads')
  eq(flushCalls, 0, '8a: preflight performs ZERO persistence.flush() calls')

  const fwdInsp = await fastRelocate.inspect({ moves: [{ from: 'E:\\FastWs', to: 'D:\\FastWs' }] })
  eq(fwdInsp.totalSessions, 12, '8a: forward inspect counts all 12 sessions')
  eq(listCalls, 2, '8a: forward inspect calls sessionController.list() EXACTLY once')
  eq(openCalls, 0, '8a: forward inspect performs ZERO disk opens when no Recycle Bin lineage hits')
  eq(flushCalls, 0, '8a: forward inspect performs ZERO flush calls')

  // 8b. Same-volume move skips recursive measureTree pre-scan; copy still scans!
  if (process.platform === 'win32') {
    const tmpVol = await fs.mkdtemp(path.join(os.tmpdir(), 'fm-same-vol-'))
    try {
      const srcDir = path.join(tmpVol, 'src-folder')
      const dstParent = path.join(tmpVol, 'dst-parent')
      await fs.mkdir(srcDir, { recursive: true })
      await fs.mkdir(dstParent, { recursive: true })
      await fs.writeFile(path.join(srcDir, 'a.txt'), 'hello', 'utf8')
      let measureCalls = 0
      const fops = createFileOpManager({
        measureTree: async () => {
          measureCalls += 1
          return { files: 1, bytes: 5, complete: true }
        },
        applyStep: async () => '',
      })
      const moveJob = fops.start({
        kind: 'paste',
        mode: 'move',
        sources: [srcDir],
        destination: dstParent,
        conflict: 'rename',
      })
      const moveDone = await fops.waitFor(moveJob.jobId)
      eq(moveDone.status, 'done', '8b: same-volume move succeeds')
      eq(measureCalls, 0, '8b: same-volume move skips recursive measureTree scan')

      const movedPath = path.join(dstParent, 'src-folder')
      const copyJob = fops.start({
        kind: 'paste',
        mode: 'copy',
        sources: [movedPath],
        destination: tmpVol,
        conflict: 'rename',
      })
      const copyDone = await fops.waitFor(copyJob.jobId)
      eq(copyDone.status, 'done', '8b: copy succeeds')
      eq(measureCalls, 1, '8b: copy still measures tree for byte progress')
      fops.dispose()
    } finally {
      await fs.rm(tmpVol, { recursive: true, force: true })
    }
  }

  // 8c. Client shows live checking overlay when inspect takes > 80ms and dismisses it cleanly.
  let slowState = {
    workspaces: [{ id: 'ws-slow', path: 'E:\\SlowWs', title: 'SlowWs', sessionIds: ['s-1'] }],
    fileOps: [],
    dialog: null,
    tip: null,
  }
  let sawCheckingCard = false
  let sawBusyOnlyFlag = false
  const slowClient = createWorkspaceRelocateClient({
    getState: () => slowState,
    patch: (next) => {
      slowState = Object.assign({}, slowState, next)
      if ((slowState.fileOps || []).some((j) => j && j.kind === 'workspaceRelocateChecking' && j.visible)) {
        sawCheckingCard = true
      }
    },
    rpc: async (action, payload) => {
      if (action === 'workspaceRelocateInspect') {
        if (payload && payload.busyOnly === true) sawBusyOnlyFlag = true
        await new Promise((r) => setTimeout(r, 120))
        return {
          ok: true,
          totalWorkspaces: 1,
          totalSessions: 1,
          restorableSessions: 0,
          archivedSessions: 0,
          busySessions: 0,
          hasBusy: false,
          workspaces: [{ oldWorkspaceId: 'ws-slow', fromPath: 'E:\\SlowWs', toPath: 'D:\\SlowWs', oldTitle: 'SlowWs' }],
        }
      }
      return { ok: true }
    },
  })
  await slowClient.preflightMoveOrRename(['E:\\SlowWs'])
  ok(sawBusyOnlyFlag, '8c: preflight passes busyOnly: true')
  ok(sawCheckingCard, '8c: slow inspect shows live checking overlay within ~80ms')
  eq(slowState.fileOps.length, 0, '8c: checking overlay dismissed cleanly when inspect finishes')
  slowClient.dispose()
}

console.log(`workspace-relocate.unit: ${passed} checks passed`)

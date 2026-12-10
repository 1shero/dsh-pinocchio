/**
 * Regression suite for:
 *  - Bug 1: Sidechat after parent session move (forked `parentSessionId` subagent-sweep exclusion,
 *    CoW delta fork inherited-prefix materialization & `forkAtSeq` remap, real-DSH canonical cwd
 *    mismatch fallback to target workspace + archive preservation, UnitView safety valve, and
 *    float stream `sessionEvents` seed / error settlement).
 *  - Bug 2: Unpinned AI scroll stability on panel reopen & tab switch (`.fm-ai-vscroll` -4px gap
 *    cancel, `polling.js` respecting saved unpinned scroll, `holdMs` on unpinned restore, and
 *    semantic anchor + Frame 1 `effectiveRowScrollTop` on tab switch).
 *  - Bug 3: Titlebar config flash suppression (`high` / `工作区修改`) during hydration and
 *    authoritative `modelSelection.next` precedence over historical `request/header` (`pro` vs `flash`),
 *    plus switch-out / switch-back cache & fresh permission override.
 *  - Change 1: Hide "顺便问" floating capsule when there is no active main session (`!activeSessionId`).
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createAiSidechatStore, createAiSidechatService } from '../lib/ai-sidechat-store.js'
import { createAiTurnSummaryStore } from '../lib/ai-turn-summary-store.js'
import { createInternalWorkspaceManager } from '../lib/internal-workspaces.js'
import { createSessionTransferService } from '../lib/session-transfer.js'
import { createSessionTrash } from '../lib/session-trash.js'
import { createConversationReducer } from '../src/ai/conversation.js'
import { createAiOptions } from '../src/ai/options.js'
import { createPolling } from '../src/ai/polling.js'
import { createRowsView } from '../src/ai/rows-view.js'
import { createAiUnitView } from '../src/ai/unit-view.js'
import { createSidechatBubble } from '../src/ai/sidechat-bubble.js'
import { AI_CSS } from '../src/ui/styles/ai.js'
import { emptyAiState } from '../src/windows/panel-state.js'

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

function makeReactStub() {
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

function expandTree(node) {
  if (!node || typeof node !== 'object') return node
  if (Array.isArray(node)) return node.map(expandTree)
  if (typeof node.type === 'function') {
    return expandTree(node.type(Object.assign({}, node.props, { children: node.children })))
  }
  return {
    type: node.type,
    props: node.props || {},
    children: (node.children || []).map(expandTree),
  }
}

function findAll(node, pred, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const item of node) findAll(item, pred, out)
    return out
  }
  if (pred(node)) out.push(node)
  if (Array.isArray(node.children)) {
    for (const child of node.children) findAll(child, pred, out)
  }
  return out
}

function normPath(p) {
  return String(p || '')
    .replace(/[\\/]+/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase()
}

function makeStrictCwdPersistence(initial = {}) {
  const store = new Map()
  for (const [id, rec] of Object.entries(initial)) {
    store.set(id, {
      header: Object.assign({ version: 4, id, createdAt: 1000, cwd: '' }, rec.header || {}),
      events: Array.isArray(rec.events) ? rec.events.map((e) => JSON.parse(JSON.stringify(e))) : [],
    })
  }
  return {
    store,
    async flush() {},
    async open(id) {
      const rec = store.get(id)
      if (!rec) {
        const err = new Error('ENOENT: ' + id)
        err.code = 'ENOENT'
        throw err
      }
      return {
        header: rec.header,
        async read() {
          return { events: rec.events.map((e) => JSON.parse(JSON.stringify(e))) }
        },
        async close() {},
      }
    },
    async create(header) {
      const rec = { header: Object.assign({}, header), events: [] }
      store.set(header.id, rec)
      return {
        async append(evs) {
          rec.events.push(...evs.map((e) => JSON.parse(JSON.stringify(e))))
        },
        async flush() {},
        async close() {},
      }
    },
  }
}

/** Real-DSH workspace registry enforcing canonical `cwd` matching on `attachSession`. */
function makeStrictCwdRegistry(persistence, initialWorkspaces = []) {
  const makeWs = (w) => ({
    id: w.id,
    workspaceId: w.id,
    path: w.path,
    title: w.title || path.basename(w.path),
    sessionIds: (w.sessionIds || []).slice(),
    async attachSession(sid) {
      const rec = persistence.store.get(sid)
      if (rec && rec.header && rec.header.cwd && normPath(rec.header.cwd) !== normPath(this.path)) {
        throw new Error('cannot attach session: canonical cwd mismatch')
      }
      if (!this.sessionIds.includes(sid)) this.sessionIds.push(sid)
    },
    async detachSession(sid) {
      this.sessionIds = this.sessionIds.filter((x) => x !== sid)
    },
  })
  const list = initialWorkspaces.map(makeWs)
  return {
    list: () => list.slice(),
    get: (id) => list.find((w) => w.id === id) || null,
    async resolveByPath(p) {
      const k = normPath(p)
      return list.find((w) => normPath(w.path) === k) || null
    },
    async create(p, title) {
      const existing = await this.resolveByPath(p)
      if (existing) return existing
      const created = makeWs({ id: 'ws-' + (list.length + 1), path: p, title })
      list.push(created)
      return created
    },
  }
}

test('Bug 1A & 1B: Parent move excludes forked Sidechat from subagents, materializes CoW delta fork, and archives in target workspace under real-DSH strict cwd check', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fm-bug1-'))
  try {
    const wsA = path.join(tmpDir, 'ws-a')
    const wsB = path.join(tmpDir, 'ws-b')
    fs.mkdirSync(wsA, { recursive: true })
    fs.mkdirSync(wsB, { recursive: true })

    const persistence = makeStrictCwdPersistence({
      'main-1': {
        header: { cwd: wsA },
        events: [
          {
            seq: 0,
            time: 1000,
            type: 'user/message',
            data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Parent Q1' }] },
          },
          { seq: 1, time: 1005, type: 'subagent/catalog', data: { childId: 'sub-real' } },
          {
            seq: 2,
            time: 1010,
            type: 'assistant/message',
            data: { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'Parent A1' }] } },
          },
          { seq: 3, time: 1020, type: 'turn/end', data: { turn: 1 } },
        ],
      },
      'sub-real': {
        header: { cwd: wsA, parentSession: 'main-1', origin: 'subagent', delegationDepth: 1 },
        events: [
          {
            seq: 0,
            time: 1006,
            type: 'user/message',
            data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Subagent task' }] },
          },
        ],
      },
      // Real-DSH CoW delta fork: carries `parentSession: 'main-1'` and ONLY post-fork events (seq 4..5)!
      'sc-delta': {
        header: { cwd: wsA, parentSession: 'main-1', forkAtSeq: 3 },
        events: [
          {
            seq: 4,
            time: 2000,
            type: 'user/message',
            data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Sidechat follow-up Q' }] },
          },
          {
            seq: 5,
            time: 2010,
            type: 'assistant/message',
            data: {
              turn: 2,
              message: { role: 'assistant', content: [{ type: 'text', text: 'Sidechat follow-up A' }] },
            },
          },
        ],
      },
      // Promoted sidechat also carries `parentSessionId: 'main-1'` in DSH list() and MUST NOT be swept as a subagent!
      'sc-prom': {
        header: { cwd: wsA, parentSession: 'main-1' },
        events: [
          {
            seq: 0,
            time: 3000,
            type: 'user/message',
            data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Promoted session' }] },
          },
        ],
      },
    })

    const registry = makeStrictCwdRegistry(persistence, [
      { id: 'ws-a', path: wsA, sessionIds: ['main-1', 'sc-delta', 'sc-prom'] },
      { id: 'ws-b', path: wsB, sessionIds: [] },
    ])
    const archivedIds = new Set(['sc-delta'])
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
      sessionId: 'sc-delta',
      parentSessionId: 'main-1',
      workspacePath: wsA,
      title: 'Sidechat follow-up Q',
      forkAtSeq: 3,
      archived: true,
    })
    await sidechatStore.register({
      sessionId: 'sc-prom',
      parentSessionId: 'main-1',
      workspacePath: wsA,
      title: 'Promoted session',
      forkAtSeq: 3,
    })
    await sidechatStore.markPromoted('sc-prom')

    const summaryStore = createAiTurnSummaryStore({
      getSummaryDir: async () => path.join(tmpDir, 'summary'),
      dataDir: path.join(tmpDir, 'usage'),
    })
    await summaryStore.recordFork({
      childSessionId: 'sc-delta',
      parentSessionId: 'main-1',
      forkAtSeq: 3,
      isSidechat: true,
    })

    // Real-DSH sessionController.list() reports parentSessionId on forked Sidechats too!
    const scApi = {
      async list() {
        return {
          items: Array.from(persistence.store.values()).map((r) => ({
            sessionId: r.header.id,
            cwd: r.header.cwd,
            parentSessionId: r.header.parentSession || null,
            origin: r.header.origin || undefined,
            workspaceMember: registry.list().some((w) => w.sessionIds.includes(r.header.id)),
            running: false,
          })),
        }
      },
      async state() {
        return { running: false }
      },
      async cancel() {},
      async fork() {
        persistence.store.set('sc-created', {
          header: { version: 4, id: 'sc-created', createdAt: 4000, cwd: wsA, parentSession: 'main-1' },
          events: [],
        })
        await registry.get('ws-a').attachSession('sc-created')
        return { sessionId: 'sc-created' }
      },
      async prompt() {
        return { ok: true }
      },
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

    // 1) Under real-DSH strict cwd check, forkAndSend MUST NOT detach sc-created from wsA when temp attach fails!
    const sidechatSvc = createAiSidechatService({
      store: sidechatStore,
      sessionController: () => scApi,
      turnSummaryStore: () => summaryStore,
      archiveSessionById: (sid) => wc.archiveSession({ sessionId: sid }),
      unarchiveSessionById: (sid) => wc.unarchiveSession({ sessionId: sid }),
      isolateSessionToInternal: (sid, kind, opts) => iw.isolateSessionToInternal(sid, kind, opts),
      isSessionTrashedOrPurged: (sid) => sessionTrash.isHidden(sid),
    })
    const created = await sidechatSvc.forkAndSend({
      parentSessionId: 'main-1',
      prompt: 'Quick check in wsA',
      workspacePath: wsA,
    })
    assert.equal(created.ok, true)
    assert.ok(
      registry.get('ws-a').sessionIds.includes('sc-created'),
      'strict cwd mismatch on internal temp keeps Sidechat attached to real wsA instead of stranding in 无工作区',
    )
    await sidechatStore.remove(['sc-created'])
    await registry.get('ws-a').detachSession('sc-created')
    persistence.store.delete('sc-created')

    const transfer = createSessionTransferService({
      sessionController: () => scApi,
      sessionPersistence: () => persistence,
      workspaceRegistry: () => registry,
      workspaceController: () => wc,
      sessionTrash,
      archivedSessionIds: () => Array.from(archivedIds),
      isSidechatSessionId: (sid) => Boolean(sidechatStore.get(sid)),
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
            forkAtSeq: r.forkAtSeq !== undefined ? r.forkAtSeq : r.record.forkAtSeq,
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
        }
      },
    })

    const start = transfer.start({
      mode: 'move',
      items: [{ sessionId: 'main-1', title: 'Main 1' }],
      targetWorkspaceId: 'ws-b',
      targetWorkspacePath: wsB,
    })
    const done = await transfer.waitFor(start.job.jobId)
    assert.equal(done.status, 'done')
    const movedMain = done.result.moved[0]
    assert.equal(
      movedMain.subagentCount,
      1,
      'ONLY real subagent sub-real cloned (sc-delta & sc-prom NOT swept as subagents)',
    )
    assert.deepEqual(movedMain.sourceChildSessionIds, ['sub-real'], 'sourceChildSessionIds excludes Sidechats')
    assert.equal(sessionTrash.isHidden('sc-prom'), false, 'promoted sc-prom NOT trashed with main-1')

    const remaps = done.result.sidechatRemaps
    assert.equal(remaps.length, 1)
    const newScId = remaps[0].newSessionId
    assert.notEqual(newScId, 'sc-delta')

    // 2) Cloned Sidechat materializes inherited prefix (0..3) + post-fork turns (4..5) + remapped subagent ID + accurate forkAtSeq = 3!
    const clonedSc = persistence.store.get(newScId)
    assert.equal(clonedSc.header.cwd, wsB, 'cloned Sidechat header.cwd moved to wsB')
    assert.ok(
      clonedSc.events.length >= 6,
      'CoW delta fork materialized with inherited parent events + post-fork events',
    )
    assert.equal(clonedSc.events[0].data.content[0].text, 'Parent Q1', 'inherited parent Q1 preserved')
    assert.equal(
      clonedSc.events[1].data.childId,
      movedMain.childSessionIds[0],
      'inherited subagent ID remapped to P2 subagent',
    )
    assert.equal(clonedSc.events[4].seq, 4, 'post-fork user question sits strictly after forkAtSeq')
    assert.equal(clonedSc.events[4].data.content[0].text, 'Sidechat follow-up Q')
    assert.equal(
      sidechatStore.get(newScId).forkAtSeq,
      3,
      'migrated Sidechat forkAtSeq matches materialized inherited boundary',
    )

    // 3) Under real-DSH strict cwd check, migrated Sidechat is attached & archived in target wsB (NOT lost in neither wsA nor wsB!)
    assert.ok(!registry.get('ws-a').sessionIds.includes('sc-delta'), 'old sc-delta removed from wsA')
    assert.ok(
      registry.get('ws-b').sessionIds.includes(newScId),
      'migrated Sidechat attached to target wsB when temp rejects cross-cwd',
    )
    assert.ok(archivedIds.has(newScId), 'migrated closed Sidechat preserved as archived in wsB')

    // 4) Entering migrated Sidechat via history (`aiSidechatList` + `aiSidechatResume`) succeeds cleanly!
    const listed = sidechatSvc.list({ parentSessionId: movedMain.targetSessionId })
    assert.equal(listed.sessions.length, 1)
    assert.equal(listed.sessions[0].sessionId, newScId)
    const resumed = await sidechatSvc.resume({ sessionId: newScId })
    assert.equal(resumed.ok, true, 'aiSidechatResume succeeds for migrated Sidechat')

    await summaryStore.close()
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('Bug 1D: seeded fork clones keep isSeeded=true with the inherited end-seed marker (DSH format v4 contract), for Sidechats and forked main sessions', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fm-bug1d-'))
  try {
    const wsA = path.join(tmpDir, 'ws-a')
    const wsB = path.join(tmpDir, 'ws-b')
    fs.mkdirSync(wsA, { recursive: true })
    fs.mkdirSync(wsB, { recursive: true })
    const userMsg = (seq, text) => ({
      seq,
      time: 1000 + seq,
      type: 'user/message',
      data: { source: { kind: 'user' }, content: [{ type: 'text', text }] },
    })
    const endSeed = (seq) => ({ seq, time: 1000 + seq, type: 'session/end-seed', data: { inherited: true } })
    const persistence = makeStrictCwdPersistence({
      // Main session that was itself created via "分支" (seeded fork of an older session).
      'main-seeded': {
        header: { cwd: wsA, isSeeded: true },
        events: [userMsg(0, 'grandparent Q'), endSeed(1), userMsg(2, 'main Q after branch')],
      },
      // Real DSH Sidechat fork: full copy of parent prefix + inherited marker + own turn.
      'sc-seeded': {
        header: { cwd: wsA, isSeeded: true },
        events: [
          userMsg(0, 'grandparent Q'),
          endSeed(1),
          userMsg(2, 'main Q after branch'),
          endSeed(3),
          userMsg(4, 'sidechat own Q'),
        ],
      },
    })
    // Enforce DSH's released format + toHeaderLine rules on every create/append (v2..v4).
    const origCreate = persistence.create.bind(persistence)
    const createOptsById = new Map()
    persistence.create = async (header, opts) => {
      if (
        header.isSeeded &&
        (opts?.inheritedEventCount === undefined ||
          !Number.isSafeInteger(opts.inheritedEventCount) ||
          opts.inheritedEventCount < 0)
      ) {
        throw new Error('seeded session header requires an inherited event count')
      }
      const cut = opts?.inheritedEventCount ?? 0
      if (!header.isSeeded && cut !== 0) {
        throw new Error('unseeded session header inherited event count must be 0')
      }
      createOptsById.set(header.id, { inheritedEventCount: opts?.inheritedEventCount })
      const handle = await origCreate(header, opts)
      return {
        async append(evs) {
          let lastMarker = -1
          for (let i = 0; i < evs.length; i += 1) {
            const e = evs[i]
            if (e && e.type === 'session/end-seed' && e.data && e.data.inherited === true) lastMarker = i
          }
          if (!header.isSeeded && lastMarker >= 0) {
            throw new Error('SessionFormatError: released v2 unseeded Session contains an inherited end-seed marker')
          }
          if (header.isSeeded && lastMarker !== cut) {
            throw new Error(
              `SessionFormatError: format v4 seeded header disagrees with its last inherited end-seed marker (cut=${cut}, lastMarker=${lastMarker})`,
            )
          }
          return handle.append(evs)
        },
        flush: () => handle.flush(),
        close: () => handle.close(),
      }
    }
    const registry = makeStrictCwdRegistry(persistence, [
      { id: 'ws-a', path: wsA, sessionIds: ['main-seeded'] },
      { id: 'ws-b', path: wsB, sessionIds: [] },
    ])
    const wc = {
      async archiveSession() {
        return { archivedSessionIds: [] }
      },
      async unarchiveSession() {
        return { archivedSessionIds: [] }
      },
      async unpinSession() {
        return { pinnedSessionIds: [] }
      },
    }
    const sidechatStore = createAiSidechatStore({ dataDir: tmpDir })
    await sidechatStore.register({
      sessionId: 'sc-seeded',
      parentSessionId: 'main-seeded',
      workspacePath: wsA,
      title: 'sidechat own Q',
      forkAtSeq: 2,
    })
    const scApi = {
      async list() {
        return {
          items: Array.from(persistence.store.values()).map((r) => ({
            sessionId: r.header.id,
            cwd: r.header.cwd,
            parentSessionId: r.header.id === 'sc-seeded' ? 'main-seeded' : null,
            running: false,
          })),
        }
      },
      async state() {
        return { running: false }
      },
    }
    const sessionTrash = createSessionTrash({
      dataDir: tmpDir,
      workspaceRegistry: () => registry,
      workspaceController: () => wc,
      sessionPersistence: () => persistence,
    })
    const remapsSeen = []
    const transfer = createSessionTransferService({
      sessionController: () => scApi,
      sessionPersistence: () => persistence,
      workspaceRegistry: () => registry,
      workspaceController: () => wc,
      sessionTrash,
      isSidechatSessionId: (sid) => Boolean(sidechatStore.get(sid)),
      discoverSidechats: async (treeIds) => sidechatStore.listUnpromotedByParents(treeIds),
      isolateClonedSidechat: async () => ({ attached: false }),
      onSidechatsMigrated: async ({ sidechatRemaps }) => {
        remapsSeen.push(...sidechatRemaps)
      },
    })
    const start = transfer.start({
      mode: 'move',
      items: [{ sessionId: 'main-seeded', title: 'Main seeded' }],
      targetWorkspaceId: 'ws-b',
      targetWorkspacePath: wsB,
    })
    const done = await transfer.waitFor(start.job.jobId)
    assert.equal(done.status, 'done', 'move of seeded main + seeded Sidechat succeeds: ' + (done.error || ''))
    const newMain = persistence.store.get(done.result.moved[0].targetSessionId)
    assert.equal(newMain.header.isSeeded, true, 'forked main session clone keeps isSeeded=true')
    assert.equal(
      createOptsById.get(newMain.header.id)?.inheritedEventCount,
      1,
      'forked main session create passes inheritedEventCount = seedCut',
    )
    assert.equal(remapsSeen.length, 1)
    assert.equal(remapsSeen[0].cloned, true, 'Sidechat cloned (not fallback)')
    const newSc = persistence.store.get(remapsSeen[0].newSessionId)
    assert.equal(newSc.header.isSeeded, true, 'Sidechat clone keeps isSeeded=true')
    assert.equal(
      createOptsById.get(newSc.header.id)?.inheritedEventCount,
      3,
      'Sidechat clone create passes inheritedEventCount = seedCut',
    )
    assert.equal(newSc.events.length, 6, 'seeded Sidechat cloned verbatim (+ title), no duplicated parent prefix')
    assert.equal(newSc.events[3].type, 'session/end-seed', 'inherited marker stays at its original dense index')
    assert.equal(remapsSeen[0].forkAtSeq, 3, 'migrated forkAtSeq = last inherited marker index')
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('Bug 1C: AiUnitView inheritedPartition safety valve never hides 100% of rows on stale forkAtSeq, and app.js Sidechat stream handles sessionEvents seed + drain errors', () => {
  const react = makeReactStub()
  const rowsView = createRowsView({ h, React: react.api, getMarkdownProvider: () => null, copyText: () => {} })
  const unitView = createAiUnitView({
    h,
    React: react.api,
    rowsView,
    flowNodes: new Map(),
    scrollMemory: new Map(),
    setFlowPinned: () => {},
    isFlowPinned: () => true,
    turnSummaryClient: {
      subscribe: () => () => {},
      hydrate: async () => ({}),
      getEntry: () => null,
      getBatch: () => null,
      getExpandedSeqs: () => new Set(),
      getForcedCompactSeqs: () => new Set(),
      getUserExpandedSeqs: () => new Set(),
      getUserForcedCompactSeqs: () => new Set(),
      getUserFoldedSeqs: () => new Set(),
      getSearchState: () => null,
    },
    getSettings: () => ({ ai: { panelCompactDefault: true } }),
    getDragSelection: () => [],
    setDropTarget: () => {},
    clearDropTarget: () => {},
    hideDropTip: () => {},
    references: { add: () => {} },
    focusWindowInput: () => {},
    setTip: () => {},
    baseName: (p) => String(p || ''),
    loadEarlier: () => {},
    forkAtMessage: async () => {},
    openInHost: () => {},
  })

  // Stale forkAtSeq = 99 larger than every row's seq (1, 2): safety valve keeps rows visible instead of blank float!
  const rows = [
    { key: 'seq:1', kind: 'user', seq: 1, turn: 1, text: 'Moved Sidechat Q' },
    { key: 'seq:2', kind: 'assistant', seq: 2, turn: 1, blocks: [{ type: 'text', text: 'Moved Sidechat A' }] },
  ]
  const win = {
    id: 'sidechat:sc-moved',
    path: 'D:/RepoB',
    ai: {
      sessionId: 'sc-moved',
      busy: false,
      loading: false,
      conv: { sessionId: 'sc-moved', rows, hasMore: false, live: null },
      rows,
    },
  }
  react.reset()
  const tree = expandTree(h(unitView.AiUnitView, { win, pureFloatMode: true, hideWindowChrome: true, forkAtSeq: 99 }))
  const vitems = findAll(
    tree,
    (n) => n.props && typeof n.props.className === 'string' && n.props.className.includes('fm-ai-vitem'),
  )
  assert.ok(vitems.length >= 2, 'stale forkAtSeq >= maxSeq must NOT hide 100% of Sidechat float rows')

  // Verify app.js Sidechat stream seeds via sessionEvents, surfaces drain errors, and merges resumed.sidechat.
  const appSrc = fs.readFileSync(path.join(pkgRoot, 'src/app.js'), 'utf8')
  assert.ok(
    appSrc.includes("rpc('sessionEvents', { sessionId: sid, maxMessages: 200 })"),
    'attachSidechatStream seeds via sessionEvents',
  )
  assert.ok(
    appSrc.includes('else if (batch && (batch.error || batch.finished))'),
    'drainOnce settles loading/error on finished or error batch',
  )
  assert.ok(
    appSrc.includes('activeRecord = Object.assign({}, activeRecord, resumed.sidechat)'),
    'openSidechatFloatRecord merges fresh resumed.sidechat',
  )
})

test('Bug 2: `.fm-ai-vscroll` lives outside `.fm-ai-flow` (0px flex shift & never clipped by sticky clipPath) & polling respects saved unpinned scroll unless user explicitly sent a message', async () => {
  assert.ok(
    AI_CSS.includes('.fm-ai-vscroll{position:absolute;top:0;right:0;bottom:0;width:0;z-index:26;'),
    '.fm-ai-vscroll is absolutely positioned in .fm-ai-flow-shell above .fm-phase-sticky-slot (0px shift in .fm-ai-flow)',
  )

  const reducer = createConversationReducer({ trace: () => {}, build: 'test' })
  const win = {
    id: 'win-1',
    ai: Object.assign(emptyAiState(), {
      sessionId: 'sess-1',
      following: true,
      conv: reducer.createConversation('sess-1'),
      pendingUserScroll: false,
    }),
  }
  const scrollCalls = []
  let savedUnpinned = true
  const polling = createPolling({
    getState: () => ({ windows: [win] }),
    rpc: async (action) => {
      if (action === 'sessionDrain') {
        return {
          cursor: 2,
          reset: true,
          frames: [
            {
              type: 'snapshot',
              cursor: 2,
              records: [
                {
                  seq: 1,
                  type: 'user/message',
                  data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] },
                },
              ],
            },
          ],
        }
      }
      return {}
    },
    windowById: (id) => (id === 'win-1' ? win : null),
    patchWindow: () => {},
    patchWindowAi: (_id, p) => Object.assign(win.ai, p),
    applyEvent: reducer.applyEvent,
    applyFrame: reducer.applyFrame,
    createConversation: reducer.createConversation,
    convCache: { set: () => {}, get: () => null },
    syncSessionOptions: async () => {},
    scrollFlowToEnd: (id, force) => scrollCalls.push({ id, force }),
    hasSavedUnpinnedScroll: () => savedUnpinned,
    loadSessions: async () => {},
    loadWorkspaces: async () => {},
    describeError: (e) => String(e),
  })

  // Unpinned tab drain with `batch.reset: true` MUST NOT force scrollToEnd!
  await polling.drain('win-1')
  assert.equal(scrollCalls.length, 0, 'drainWindow does NOT force scrollToEnd when tab has saved unpinned scroll')

  // When user sends a message (`pendingUserScroll: true`), MUST force scrollToEnd(true)!
  win.ai.pendingUserScroll = true
  await polling.drain('win-1')
  assert.equal(scrollCalls.length, 1)
  assert.equal(scrollCalls[0].force, true, 'explicit user send still forces scrollToEnd(true)')

  // Verify unit-view.js unpinned restore guards `holdMs: 1200`, `restoredSaved`, and semantic anchor capture.
  const unitViewSrc = fs.readFileSync(path.join(pkgRoot, 'src/ai/unit-view.js'), 'utf8')
  assert.ok(
    unitViewSrc.includes('setFlowPinned(win.id, false, { holdMs: 1200 })'),
    'unpinned restore passes holdMs to prevent near-bottom auto-repin',
  )
  assert.ok(
    unitViewSrc.includes(
      '!initialBottomRef.current.restoredSaved || (scrollInfo.top === 0 && scrollInfo.scrollHeight === 0)',
    ),
    'effectiveRowScrollTop uses saved top on Frame 1 of tab switch',
  )
  assert.ok(
    unitViewSrc.includes('initialBottomRef.current.restoredSaved'),
    'scrollMemory write guarded until restore completes',
  )
  polling.dispose()
})

test('Bug 3: Titlebar suppresses default high/工作区修改 flash while hydrating, prioritizes modelSelection.next over historical requestConfig, and preserves pro across session switch-out/back', async () => {
  const reducer = createConversationReducer({ trace: () => {}, build: 'test' })
  const state = {
    models: [
      {
        value: 'ds::flash',
        provider: 'ds',
        model: 'flash',
        label: 'Flash',
        providerName: 'DS',
        efforts: [
          { id: 'medium', name: 'medium' },
          { id: 'high', name: 'high' },
        ],
        defaultEffort: 'high',
      },
      {
        value: 'ds::pro',
        provider: 'ds',
        model: 'pro',
        label: 'Pro',
        providerName: 'DS',
        efforts: [
          { id: 'medium', name: 'medium' },
          { id: 'high', name: 'high' },
        ],
        defaultEffort: 'high',
      },
    ],
    defaultModelValue: 'ds::flash',
    permissions: [
      { value: 'workspace-write', mode: 'workspace-write', label: '工作区修改' },
      { value: 'danger-full-access', mode: 'danger-full-access', label: '完全权限' },
    ],
    defaultPermission: 'workspace-write',
  }

  const convStore = new Map()
  const convCache = { get: (k) => convStore.get(k) || null, set: (k, v) => convStore.set(k, v) }
  const rpcCalls = []
  let activeWin = { id: 'win-1', ai: Object.assign(emptyAiState(), { sessionId: 's1' }) }

  const makeOptions = () =>
    createAiOptions({
      getState: () => state,
      patch: (p) => Object.assign(state, p),
      patchWindowAi: (_id, p) => Object.assign(activeWin.ai, p),
      rpc: async (action, body) => {
        rpcCalls.push({ action, body })
        if (action === 'sessionSelectModel') {
          return {
            selected: { provider: body.provider, model: body.model, reasoningEffort: body.reasoningEffort || 'medium' },
          }
        }
        if (action === 'permissionSet') {
          return { current: body.name }
        }
        if (action === 'permissionState') {
          return { current: null }
        }
        return {}
      },
      windowById: (id) => (id === 'win-1' ? activeWin : null),
      localizedText: (x) => String(x || ''),
      setTip: () => {},
      describeError: (e) => String(e),
      convCache,
    })

  const opts = makeOptions()

  // Part A: While attaching or hydrating an existing session, MUST NOT flash default "high", "工作区修改", or "Flash"!
  const coldExistingAi = Object.assign(emptyAiState(), { sessionId: 's1' })
  assert.equal(opts.effortLabelOf(coldExistingAi), '', 'cold existing session does NOT flash default "high"')
  assert.equal(opts.permissionLabelOf(coldExistingAi), '', 'cold existing session does NOT flash default "工作区修改"')
  assert.equal(opts.effectiveModelValue(coldExistingAi), '', 'cold existing session does NOT flash default "ds::flash"')

  const attachingFolderAi = Object.assign(emptyAiState(), { sessionId: '', attachingSession: true })
  assert.equal(opts.effortLabelOf(attachingFolderAi), '', 'window attaching folder session does NOT flash "high"')
  assert.equal(
    opts.permissionLabelOf(attachingFolderAi),
    '',
    'window attaching folder session does NOT flash "工作区修改"',
  )

  // New blank session (no sessionId, not attaching) immediately displays real catalog defaults!
  const blankNewAi = Object.assign(emptyAiState(), { sessionId: '' })
  assert.equal(opts.modelLabelOf(opts.effectiveModelValue(blankNewAi)), 'Flash')
  assert.equal(opts.effortLabelOf(blankNewAi), 'high')
  assert.equal(opts.permissionLabelOf(blankNewAi), '工作区修改')

  // Part B: Session s1 ran turn 1 on `flash` (request/header) with `danger-full-access`.
  const conv1 = reducer.createConversation('s1')
  reducer.applyFrame(conv1, {
    type: 'snapshot',
    cursor: 2,
    projections: {
      values: {
        modelSelection: { lastUsed: { provider: 'ds', model: 'flash', reasoningEffort: 'medium' } },
        permissions: { currentValue: 'danger-full-access' },
      },
    },
    records: [
      {
        seq: 1,
        type: 'request/header',
        data: { header: { config: { provider: 'ds', model: 'flash', reasoningEffort: 'medium' } } },
      },
    ],
  })
  convCache.set('s1', conv1)
  activeWin.ai = Object.assign(emptyAiState(), { sessionId: 's1', conv: conv1 })
  await opts.syncSessionOptions('win-1', { source: 'snapshot' })
  assert.equal(activeWin.ai.model, 'ds::flash')
  assert.equal(activeWin.ai.effort, 'medium')
  assert.equal(activeWin.ai.permission, 'danger-full-access')
  assert.equal(opts.permissionLabelOf(activeWin.ai), '完全权限')

  // User changes model to `pro` (with effort `medium`) without running a new turn yet!
  await opts.applyAiOption('win-1', 'model', 'ds::pro')
  await opts.applyAiOption('win-1', 'effort', 'medium')
  assert.equal(activeWin.ai.model, 'ds::pro')
  assert.equal(activeWin.ai.effort, 'medium')

  // User switches OUT to s2 (rebinds unit with emptyAiState), then switches BACK to s1!
  activeWin.ai = Object.assign(emptyAiState(), { sessionId: 's2' })
  const initialForS1 = opts.resolveInitialOptions('s1', convCache.get('s1'), null)
  assert.equal(initialForS1.model, 'ds::pro', 'switch-back pre-hydrates pro immediately on Frame 0')
  assert.equal(initialForS1.effort, 'medium', 'switch-back pre-hydrates effort immediately on Frame 0')
  assert.equal(
    initialForS1.permission,
    'danger-full-access',
    'switch-back pre-hydrates permission immediately on Frame 0',
  )
  assert.equal(initialForS1.optionsSynced, true)
  assert.equal(initialForS1.permissionSynced, true)

  // Replay seedHistory (events only -> request/header = flash!) followed by fresh snapshot (modelSelection.next = pro + request/header = flash!)
  activeWin.ai = Object.assign(emptyAiState(), { sessionId: 's1', conv: conv1 }, initialForS1)
  await opts.syncSessionOptions('win-1', { source: 'events' })
  assert.equal(activeWin.ai.model, 'ds::pro', 'events seed with old request/header MUST NOT revert pro back to flash')

  const freshSnapshotConv = reducer.createConversation('s1')
  reducer.applyFrame(freshSnapshotConv, {
    type: 'snapshot',
    cursor: 2,
    projections: {
      values: {
        modelSelection: {
          next: { provider: 'ds', model: 'pro', reasoningEffort: 'medium' },
          lastUsed: { provider: 'ds', model: 'flash', reasoningEffort: 'high' },
        },
        permissions: { currentValue: 'workspace-write' },
      },
    },
    records: [
      {
        seq: 1,
        type: 'request/header',
        data: { header: { config: { provider: 'ds', model: 'flash', reasoningEffort: 'high' } } },
      },
    ],
  })
  activeWin.ai.conv = freshSnapshotConv
  await opts.syncSessionOptions('win-1', { source: 'snapshot' })
  assert.equal(
    activeWin.ai.model,
    'ds::pro',
    'authoritative modelSelection.next (pro) beats historical request/header (flash)',
  )
  assert.equal(activeWin.ai.effort, 'medium', 'authoritative modelSelection.next reasoningEffort wins')
  assert.equal(activeWin.ai.permission, 'workspace-write', 'fresh snapshot permission updates stale cached permission')

  // Even on a cold reload (empty in-memory cache), snapshot with modelSelection.next = pro + old request/header = flash MUST show pro!
  const coldOpts = makeOptions()
  activeWin.ai = Object.assign(emptyAiState(), { sessionId: 's1', conv: freshSnapshotConv })
  await coldOpts.syncSessionOptions('win-1', { source: 'snapshot' })
  assert.equal(
    activeWin.ai.model,
    'ds::pro',
    'cold reload honors Host modelSelection.next = pro over old request/header = flash',
  )

  // Verify applyFrame resets stale requestConfig on new snapshot without request/header.
  reducer.applyFrame(freshSnapshotConv, { type: 'snapshot', cursor: 0, records: [] })
  assert.equal(freshSnapshotConv.requestConfig, null, 'applyFrame resets requestConfig on snapshot')
})

test('Change 1: Sidechat floating capsule hidden when no active main session (new session / non-workspace cold start)', () => {
  const react = makeReactStub()
  const { SidechatEntryButton } = createSidechatBubble({ h, React: react.api })
  react.reset()
  assert.equal(
    expandTree(h(SidechatEntryButton, { activeSessionId: '', isArchivedSession: false })),
    null,
    'SidechatEntryButton renders null when activeSessionId is empty',
  )
  const frameSrc = fs.readFileSync(path.join(pkgRoot, 'src/windows/frame.js'), 'utf8')
  assert.ok(
    frameSrc.includes('Boolean(activeSessionIdForComposer) &&'),
    'frame.js gates sidechatFloatingEntry on activeSessionIdForComposer so wrapper is omitted too',
  )
})

let passed = 0
let failed = 0
for (const entry of tests) {
  try {
    await entry.fn()
    console.log('  PASS  ' + entry.name)
    passed += 1
  } catch (err) {
    console.error('  FAIL  ' + entry.name)
    console.error(err && err.stack ? err.stack : err)
    failed += 1
  }
}
console.log(`\nBugfixes Sidechat/Scroll/Options: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)

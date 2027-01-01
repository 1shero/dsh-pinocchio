/**
 * Shared Host Session Transfer service (Move / Copy / Promote).
 *
 * Generalizes zero-LLM-call native session history cloning (modeled on
 * `@deepseek-ai/dsh-deepseek-chat-import`) into a plugin-wide cancellable,
 * rollback-capable job engine:
 * - Recursively discovers and clones complete multi-level subagent trees,
 *   remapping `header.parentSession` and parent event `childId` references
 *   while gracefully tolerating missing/external subagent references.
 * - Guards against running or pending-approval roots AND descendant subagents.
 * - Eliminates serial latency bottlenecks:
 *     1. Skips global `persistence.flush()` unless first read is empty;
 *     2. Embeds `session/title` log-only events directly in `clonedEvents`
 *        instead of re-hydrating new sessions via `controller.rename()`;
 *     3. Runs independent clones with bounded concurrency (default 3);
 *     4. Returns full new session summaries immediately so the client can
 *        optimistically patch `state.sessions` and switch without waiting for
 *        a full `sessionController.list()` scan.
 * - Enforces per-`sessionId` concurrency deduplication locks.
 * - Supports mid-flight cancellation + full rollback on BOTH single and batch
 *   transfers: moves newly created target roots & subagents into `sessionTrash`
 *   and restores any already-retired source sessions.
 */
import crypto from 'node:crypto'
import { attachSessionExclusive, readWorkspacePath } from './host-compat.js'
import { rawFsp as fsp } from './raw-fs.js'
import { normalizePathKey, readProjectionTitle, readSubagentCatalog } from './workspace-metrics.js'

const MAX_FINISHED_JOBS = 40
const FINISHED_JOB_TTL_MS = 5 * 60 * 1000
const DEFAULT_CLONE_CONCURRENCY = 3

function cleanId(value) {
  return typeof value === 'string' || typeof value === 'number' ? String(value).trim() : ''
}

function finiteSeqOrNull(value) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null
}

function eventSeqNum(ev) {
  if (!ev || typeof ev !== 'object' || ev.seq === undefined || ev.seq === null) return null
  const n = Number(ev.seq)
  return Number.isFinite(n) ? n : null
}

function isSubagentIndexItem(item, isSidechatSessionId) {
  if (!item || typeof item !== 'object') return false
  const sid = cleanId(item.sessionId)
  if (!sid) return false
  if (typeof isSidechatSessionId === 'function' && isSidechatSessionId(sid)) return false
  if (item.origin === 'subagent') return true
  if (item.origin && item.origin !== 'subagent') return false
  if (item.workspaceMember === true) return false
  return Boolean(cleanId(item.parentSessionId))
}

function errorText(error) {
  return String((error && error.message) || error || '操作失败')
}

function makeTimeoutSignal(ms) {
  try {
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
      return AbortSignal.timeout(ms)
    }
  } catch {
    /* ignore */
  }
  return undefined
}

function isAbortError(error) {
  if (!error) return false
  if (error.name === 'AbortError' || error.code === 'ABORT_ERR' || error.code === 'SESSION_TRANSFER_ABORTED')
    return true
  return false
}

function createAbortError() {
  const err = new Error('操作已取消')
  err.name = 'AbortError'
  err.code = 'SESSION_TRANSFER_ABORTED'
  return err
}

function normalizePendingInput(raw) {
  if (!raw) return null
  if (Array.isArray(raw)) {
    if (raw.length === 0) return null
    const firstObj = raw.find((item) => item && typeof item === 'object')
    if (firstObj) return firstObj
    const firstStr = raw.find((item) => typeof item === 'string' && item.trim())
    return firstStr ? { kind: firstStr.trim() } : { kind: 'pending', count: raw.length }
  }
  if (typeof raw === 'string') return raw.trim() ? { kind: raw.trim() } : null
  if (typeof raw === 'object') {
    if (raw.pending === false) return null
    if (Array.isArray(raw.items)) return raw.items.length > 0 ? raw : null
    if (Array.isArray(raw.pending)) return raw.pending.length > 0 ? raw : null
    const values = Object.values(raw)
    if (values.length === 0) return null
    return values.some((v) => (Array.isArray(v) ? v.length > 0 : Boolean(v))) ? raw : null
  }
  return null
}

/** Extract referenced direct child session IDs from raw `subagent/catalog` events. */
export function extractCatalogChildIdsFromEvents(events) {
  const out = []
  const seen = new Set()
  const add = (candidate) => {
    const id = cleanId(candidate)
    if (!id || seen.has(id)) return
    seen.add(id)
    out.push(id)
  }
  for (const ev of Array.isArray(events) ? events : []) {
    if (!ev || typeof ev !== 'object') continue
    const type = String(ev.type || '')
    if (type !== 'subagent/catalog' && !type.startsWith('subagent/')) continue
    const data = ev.data && typeof ev.data === 'object' ? ev.data : ev
    add(data.childId)
    add(data.childSessionId)
    add(data.subagentSessionId)
    if (Array.isArray(data.entries)) {
      for (const entry of data.entries) {
        if (!entry || typeof entry !== 'object') continue
        add(entry.childId)
        add(entry.childSessionId)
        add(entry.id)
      }
    }
  }
  return out
}

/** Extract the latest folded session title from raw event logs (`session/title`). */
export function extractTitleFromEvents(events) {
  const list = Array.isArray(events) ? events : []
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const ev = list[index]
    if (!ev || ev.type !== 'session/title') continue
    const title = ev.data && typeof ev.data.title === 'string' ? ev.data.title.trim() : ''
    if (title) return title
  }
  return ''
}

/**
 * Deep-clone an event value while remapping any exact-match old session ID in
 * `idMap` to its new session ID. Because DSH session IDs are UUIDs (or unique
 * opaque identifiers in tests), exact string equality matching on object fields
 * safely rewrites `subagent/catalog` (`childId`, `entries[].childId`),
 * `childSessionId`, `parentSessionId`, and tool-result metadata across v0–v4.
 */
export function rewriteSessionIdsInValue(value, idMap, depth = 0) {
  if (depth > 32) return value
  if (typeof value === 'string') {
    return idMap.has(value) ? idMap.get(value) : value
  }
  if (Array.isArray(value)) {
    return value.map((item) => rewriteSessionIdsInValue(item, idMap, depth + 1))
  }
  if (value && typeof value === 'object') {
    const out = {}
    for (const [key, val] of Object.entries(value)) {
      out[key] = rewriteSessionIdsInValue(val, idMap, depth + 1)
    }
    return out
  }
  return value
}

/**
 * Prepare cloned events with normalized `seq`, remapped subagent IDs, and
 * optional embedded user-pinned `session/title` event (eliminating redundant
 * `sessionController.rename()` hydration round-trips).
 */
export function prepareClonedEvents(rawEvents, idMap, options = {}) {
  const nowTs = typeof options.now === 'function' ? options.now() : Date.now()
  const map = idMap instanceof Map ? idMap : new Map()
  const cloned = (Array.isArray(rawEvents) ? rawEvents : []).map((ev, index) => {
    const plain = JSON.parse(JSON.stringify(ev))
    const copy = map.size > 0 ? rewriteSessionIdsInValue(plain, map, 0) : plain
    if (copy && typeof copy === 'object') {
      copy.seq = index
    }
    return copy
  })

  const overrideTitle = typeof options.overrideTitle === 'string' ? options.overrideTitle.trim() : ''
  let embeddedTitle = false
  if (overrideTitle) {
    const existingTitle = extractTitleFromEvents(cloned)
    if (existingTitle === overrideTitle) {
      embeddedTitle = true
    } else {
      // DSH v4 `SessionEvent` envelopes require `time: number` (never `timestamp`).
      // Detect `time` first, falling back to `ts` / `timestamp` only for legacy fixtures.
      const sample = cloned[cloned.length - 1] || cloned[0] || null
      const tsField =
        sample && typeof sample === 'object'
          ? 'time' in sample
            ? 'time'
            : 'ts' in sample
              ? 'ts'
              : 'timestamp' in sample
                ? 'timestamp'
                : 'time'
          : 'time'
      const lastTs =
        sample && typeof sample === 'object' && Number.isFinite(Number(sample[tsField])) ? Number(sample[tsField]) : 0
      const titleEvent = {
        seq: cloned.length,
        [tsField]: Math.max(nowTs, lastTs),
        type: 'session/title',
        data: {
          title: overrideTitle,
          messageSeqs: [],
          source: { kind: 'user' },
        },
      }
      cloned.push(titleEvent)
      embeddedTitle = true
    }
  }
  return { events: cloned, embeddedTitle }
}

/**
 * Index of the LAST inherited fork seed marker (`session/end-seed` with
 * `data.inherited === true`) in a dense, renumbered event list, or -1.
 *
 * DSH session format contract (dsh-session-format-v1..v4 validators):
 * - a seeded (forked) Session MUST have `header.isSeeded: true` and its last
 *   inherited end-seed marker sits at seq === inheritedEventCount;
 * - an unseeded Session MUST NOT contain any inherited end-seed marker
 *   ("unseeded Session contains an inherited end-seed marker" => corrupt log).
 * Cloned headers therefore derive `isSeeded` from the cloned events.
 */
export function inheritedSeedCut(events) {
  const list = Array.isArray(events) ? events : []
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const ev = list[index]
    if (ev && ev.type === 'session/end-seed' && ev.data && ev.data.inherited === true) return index
  }
  return -1
}

/** Check whether an event log contains at least one conversation turn/message. */
function hasConversationEvents(events) {
  for (const ev of Array.isArray(events) ? events : []) {
    if (!ev || typeof ev !== 'object') continue
    if (ev.type === 'user/message' || ev.type === 'turn/start' || ev.type === 'assistant/message') {
      return true
    }
  }
  return false
}

/** Run `worker(item, index)` over `items` with bounded concurrency, respecting `signal`. */
async function runWithConcurrency(items, concurrency, signal, worker) {
  const limit = Math.max(1, Math.min(Number(concurrency) || DEFAULT_CLONE_CONCURRENCY, items.length || 1))
  let nextIndex = 0
  let abortedError = null
  const results = new Array(items.length)
  async function runner() {
    while (nextIndex < items.length) {
      if (abortedError) return
      if (signal && signal.aborted) {
        abortedError = createAbortError()
        return
      }
      const idx = nextIndex
      nextIndex += 1
      try {
        results[idx] = await worker(items[idx], idx)
      } catch (err) {
        if (!abortedError) abortedError = err
        return
      }
    }
  }
  const workers = []
  for (let i = 0; i < limit; i += 1) workers.push(runner())
  await Promise.allSettled(workers)
  if (abortedError) throw abortedError
  return results
}

export function createSessionTransferService(deps = {}) {
  const sessionController = typeof deps.sessionController === 'function' ? deps.sessionController : () => null
  const sessionPersistence = typeof deps.sessionPersistence === 'function' ? deps.sessionPersistence : () => null
  const sessionProjectionCache =
    typeof deps.sessionProjectionCache === 'function' ? deps.sessionProjectionCache : () => null
  const workspaceRegistry = typeof deps.workspaceRegistry === 'function' ? deps.workspaceRegistry : () => null
  const workspaceController = typeof deps.workspaceController === 'function' ? deps.workspaceController : () => null
  const sessionTrash = deps.sessionTrash || null
  const archivedSessionIds = typeof deps.archivedSessionIds === 'function' ? deps.archivedSessionIds : () => []
  const pinnedSessionIds = typeof deps.pinnedSessionIds === 'function' ? deps.pinnedSessionIds : () => []
  const onWorkspaceStateChanged =
    typeof deps.onWorkspaceStateChanged === 'function' ? deps.onWorkspaceStateChanged : () => {}
  const isSidechatSessionId = typeof deps.isSidechatSessionId === 'function' ? deps.isSidechatSessionId : () => false
  const discoverSidechats = typeof deps.discoverSidechats === 'function' ? deps.discoverSidechats : async () => []
  const isolateClonedSidechat =
    typeof deps.isolateClonedSidechat === 'function' ? deps.isolateClonedSidechat : async () => {}
  const onSidechatsMigrated = typeof deps.onSidechatsMigrated === 'function' ? deps.onSidechatsMigrated : async () => {}
  const onRollbackSidechats = typeof deps.onRollbackSidechats === 'function' ? deps.onRollbackSidechats : async () => {}
  const onMutated = typeof deps.onMutated === 'function' ? deps.onMutated : () => {}
  const onLog = typeof deps.onLog === 'function' ? deps.onLog : () => {}
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now()
  const concurrency = Math.max(1, Math.floor(Number(deps.concurrency) || DEFAULT_CLONE_CONCURRENCY))

  const jobs = new Map()
  const promises = new Map()
  const inFlightBySession = new Map() // originalSessionId -> jobId

  function snapshot(job) {
    if (!job) return null
    return {
      jobId: job.jobId,
      kind: job.kind,
      mode: job.mode,
      label: job.label,
      status: job.status,
      phase: job.phase,
      totalItems: job.totalItems,
      completedItems: job.completedItems,
      totalNodes: job.totalNodes,
      completedNodes: job.completedNodes,
      currentName: job.currentName,
      targetWorkspaceId: job.targetWorkspaceId || '',
      targetWorkspacePath: job.targetWorkspacePath || '',
      targetWorkspaceTitle: job.targetWorkspaceTitle || '',
      sessionIds: job.sessionIds.slice(),
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      result: job.result,
      rollback: job.rollback,
      error: job.error,
    }
  }

  function pruneOldJobs() {
    const cutoff = now() - FINISHED_JOB_TTL_MS
    const finished = []
    for (const job of jobs.values()) {
      if (job.finishedAt > 0) finished.push(job)
    }
    finished.sort((a, b) => a.finishedAt - b.finishedAt)
    let remaining = finished.length
    for (const job of finished) {
      if (job.finishedAt < cutoff || remaining > MAX_FINISHED_JOBS) {
        jobs.delete(job.jobId)
        promises.delete(job.jobId)
        remaining -= 1
      }
    }
  }

  async function resolveTargetWorkspaceEntity(workspaceId, workspacePath) {
    const registry = workspaceRegistry()
    if (!registry) return null
    const hasAttach = (ws) => Boolean(ws && typeof ws.attachSession === 'function')
    let fallbackHit = null
    const rememberHit = (ws) => {
      if (!ws) return null
      if (hasAttach(ws)) return ws
      if (!fallbackHit) fallbackHit = ws
      return null
    }
    if (workspaceId && typeof registry.get === 'function') {
      try {
        const ready = rememberHit(registry.get(String(workspaceId)))
        if (ready) return ready
      } catch {
        /* fall through */
      }
    }
    if (typeof registry.list === 'function') {
      try {
        const list = registry.list() || []
        if (workspaceId) {
          const ready = rememberHit(list.find((w) => w && String(w.id || w.workspaceId || '') === String(workspaceId)))
          if (ready) return ready
        }
        if (workspacePath) {
          const wantedKey = normalizePathKey(workspacePath)
          if (wantedKey) {
            const ready = rememberHit(
              list.find((w) => {
                const p = readWorkspacePath(w, registry)
                return Boolean(p && normalizePathKey(p) === wantedKey)
              }),
            )
            if (ready) return ready
          }
        }
      } catch {
        /* fall through */
      }
    }
    if (workspacePath && typeof registry.resolveByPath === 'function') {
      try {
        const ready = rememberHit(await registry.resolveByPath(workspacePath))
        if (ready) return ready
      } catch {
        /* fall through */
      }
    }
    if (workspacePath && typeof registry.create === 'function') {
      try {
        const ready = rememberHit(await registry.create(workspacePath))
        if (ready) return ready
      } catch {
        /* fall through */
      }
    }
    return fallbackHit
  }

  /**
   * Durable read: flush active write handles ONCE per transfer job before
   * reading the root session so recent buffered turns (`user/message`,
   * `assistant/message`) are never truncated into a `blank: true` clone.
   * Missing external subagent logs (`ENOENT` at depth > 0) never trigger extra flushes.
   */
  async function readStoredSession(persistence, sessionId, flushTracker, signal, options = {}) {
    if (signal && signal.aborted) throw createAbortError()
    const allowFlushOnMissing = options && options.allowFlushOnMissing === true
    const ensureFlushed = options && options.ensureFlushed === true
    const attemptRead = async () => {
      const handle = await persistence.open(sessionId, 'read', signal ? { signal } : undefined)
      try {
        const header = handle && handle.header ? handle.header : null
        const slice = typeof handle.read === 'function' ? await handle.read() : null
        const events = Array.isArray(slice && slice.events) ? slice.events : []
        return { header, events }
      } finally {
        if (handle && typeof handle.close === 'function') {
          await handle.close()
        }
      }
    }

    if (ensureFlushed && !flushTracker.flushed && typeof persistence.flush === 'function') {
      flushTracker.flushed = true
      try {
        await persistence.flush()
      } catch {
        /* best effort durability barrier */
      }
      if (signal && signal.aborted) throw createAbortError()
    }

    let firstError = null
    try {
      const first = await attemptRead()
      if (first.header && first.events.length > 0) return first
      if (first.header && (flushTracker.flushed || typeof persistence.flush !== 'function')) return first
    } catch (error) {
      if (isAbortError(error) || (signal && signal.aborted)) throw createAbortError()
      firstError = error
      // Missing external subagent logs must never trigger an expensive global durability flush.
      if (!allowFlushOnMissing && error && error.code === 'ENOENT') throw error
    }

    if (!flushTracker.flushed && typeof persistence.flush === 'function') {
      flushTracker.flushed = true
      try {
        await persistence.flush()
      } catch {
        /* best effort */
      }
      if (signal && signal.aborted) throw createAbortError()
      try {
        const retry = await attemptRead()
        if (retry.header) return retry
      } catch (retryError) {
        if (isAbortError(retryError) || (signal && signal.aborted)) throw createAbortError()
        throw retryError
      }
    }

    if (firstError) throw firstError
    return { header: null, events: [] }
  }

  /** Check whether a session is currently running or awaiting user approval/question. */
  async function isSessionBusy(sessionId, summaryMap) {
    const sid = cleanId(sessionId)
    if (!sid) return false
    const summary = summaryMap && summaryMap.get(sid)
    if (summary && summary.running === true) return true
    const controller = sessionController()
    if (controller && typeof controller.state === 'function') {
      try {
        const st = await controller.state({ sessionId: sid }, makeTimeoutSignal(4000))
        if (st && (st.running === true || st.busy === true || Boolean(normalizePendingInput(st.pendingInput)))) {
          return true
        }
      } catch {
        /* idle or cold session */
      }
    }
    return false
  }

  /**
   * Build summary lookup map ONCE per operation (never per node!).
   * Also indexes children by `parentSessionId` for instant tree expansion.
   */
  async function loadSessionIndex() {
    const byId = new Map()
    const childrenByParent = new Map()
    const controller = sessionController()
    if (!controller || typeof controller.list !== 'function') {
      return { byId, childrenByParent }
    }
    try {
      const res = await controller.list({}, makeTimeoutSignal(12000))
      const items = Array.isArray(res && res.items) ? res.items : []
      for (const item of items) {
        const sid = cleanId(item && item.sessionId)
        if (!sid) continue
        byId.set(sid, item)
        const pid = cleanId(item && item.parentSessionId)
        if (pid && isSubagentIndexItem(item, isSidechatSessionId)) {
          if (!childrenByParent.has(pid)) childrenByParent.set(pid, [])
          childrenByParent.get(pid).push(sid)
        }
      }
    } catch {
      /* best effort */
    }
    return { byId, childrenByParent }
  }

  /**
   * Recursively discover the full subagent descendant tree of `rootId`, reading
   * every existing local node once and caching `{ header, events }` so the clone
   * phase never reads the same log twice!
   */
  async function discoverAndReadTree(rootId, persistence, index, flushTracker, signal, options = {}) {
    const nodes = []
    const visited = new Set()
    const missingChildren = []
    const queue = [{ oldId: rootId, parentOldId: null, depth: 0 }]
    const rootEventsResolver =
      options && typeof options.rootEventsResolver === 'function' ? options.rootEventsResolver : null
    let resolvedRootMeta = null

    while (queue.length > 0) {
      if (signal && signal.aborted) throw createAbortError()
      const current = queue.shift()
      if (!current || !current.oldId || visited.has(current.oldId)) continue
      if (current.depth > 0 && isSidechatSessionId(current.oldId)) continue
      visited.add(current.oldId)

      let stored = null
      try {
        stored = await readStoredSession(persistence, current.oldId, flushTracker, signal, {
          allowFlushOnMissing: current.depth === 0,
          ensureFlushed: current.depth === 0,
        })
      } catch (error) {
        if (isAbortError(error) || (signal && signal.aborted)) throw createAbortError()
        if (current.depth === 0) throw error
        // Missing/external subagent log: tolerate gracefully without blocking root migration.
        missingChildren.push(current.oldId)
        continue
      }

      if (!stored || !stored.header || !Number.isFinite(Number(stored.header.version))) {
        if (current.depth === 0) {
          return { nodes: [], missingChildren, unavailable: true }
        }
        missingChildren.push(current.oldId)
        continue
      }
      let nodeEvents = stored.events
      let ownEventsForSubagentScan = stored.events
      let skipSubagentIds = null
      if (current.depth === 0 && rootEventsResolver) {
        const resolved = await rootEventsResolver({
          sessionId: current.oldId,
          header: stored.header,
          events: stored.events,
        })
        if (resolved && Array.isArray(resolved.events)) {
          nodeEvents = resolved.events
          resolvedRootMeta = resolved
          if (Array.isArray(resolved.ownEvents)) ownEventsForSubagentScan = resolved.ownEvents
          if (resolved.skipSubagentIds instanceof Set) skipSubagentIds = resolved.skipSubagentIds
        }
      }
      if (current.depth === 0 && nodeEvents.length === 0) {
        return { nodes: [], missingChildren, emptyRoot: true }
      }

      nodes.push({
        oldId: current.oldId,
        parentOldId: current.parentOldId,
        depth: current.depth,
        header: stored.header,
        events: nodeEvents,
      })

      // Union of child IDs from: (1) sessionController.list subagent parentSessionId,
      // (2) parent summary subagentCatalog projection, (3) raw `subagent/catalog` events.
      const isExcludedChild = (cid) =>
        Boolean(!cid || isSidechatSessionId(cid) || (skipSubagentIds && skipSubagentIds.has(cid)))
      const childSet = new Set()
      for (const cid of index.childrenByParent.get(current.oldId) || []) {
        if (!isExcludedChild(cid)) childSet.add(cid)
      }
      const summary = index.byId.get(current.oldId)
      const projValues = summary && summary.projections && summary.projections.values
      if (projValues) {
        for (const entry of readSubagentCatalog(projValues)) {
          if (entry && entry.id && !isExcludedChild(entry.id)) childSet.add(entry.id)
        }
      }
      for (const cid of extractCatalogChildIdsFromEvents(ownEventsForSubagentScan)) {
        if (!isExcludedChild(cid)) childSet.add(cid)
      }

      for (const cid of childSet) {
        if (!visited.has(cid)) {
          queue.push({ oldId: cid, parentOldId: current.oldId, depth: current.depth + 1 })
        }
      }
    }

    return { nodes, missingChildren, unavailable: false, emptyRoot: false, resolvedRootMeta }
  }

  /** Lightweight descendant ID discovery (used by `sessionTrash` too). */
  async function discoverDescendantIds(rootId) {
    const rid = cleanId(rootId)
    if (!rid) return []
    const index = await loadSessionIndex()
    const persistence = sessionPersistence()
    const flushTracker = { flushed: false }
    const descendants = []
    const visited = new Set([rid])
    const queue = [rid]

    while (queue.length > 0) {
      const curr = queue.shift()
      const childSet = new Set()
      for (const cid of index.childrenByParent.get(curr) || []) {
        if (!isSidechatSessionId(cid)) childSet.add(cid)
      }
      const summary = index.byId.get(curr)
      const projValues = summary && summary.projections && summary.projections.values
      if (projValues) {
        for (const entry of readSubagentCatalog(projValues)) {
          if (entry && entry.id && !isSidechatSessionId(entry.id)) childSet.add(entry.id)
        }
      }
      if (childSet.size === 0 && persistence && typeof persistence.open === 'function') {
        try {
          const stored = await readStoredSession(persistence, curr, flushTracker, null)
          if (stored && Array.isArray(stored.events)) {
            for (const cid of extractCatalogChildIdsFromEvents(stored.events)) {
              if (!isSidechatSessionId(cid)) childSet.add(cid)
            }
          }
        } catch {
          /* ignore */
        }
      }
      for (const cid of childSet) {
        if (visited.has(cid)) continue
        visited.add(cid)
        descendants.push(cid)
        queue.push(cid)
      }
    }
    return descendants
  }

  /**
   * Materialize a forked Sidechat's standalone event log and compute its
   * accurate post-renumbering `forkAtSeq`.
   *
   * Real DSH forks are SEEDED full copies: the child log holds the inherited
   * prefix followed by a `session/end-seed {inherited:true}` marker at
   * seq === inheritedEventCount. Such logs are cloned verbatim (the clone header
   * keeps `isSeeded: true`) and `forkAtSeq` becomes the marker index so every
   * post-fork row sits strictly after it. Only a marker-less log that is
   * provably delta-numbered (all seqs after the fork point) gets the parent
   * prefix prepended.
   */
  async function materializeSidechatRootEvents({ scId, scEvents, oldForkAtSeq, parentSnapshot, signal }) {
    const rawSc = Array.isArray(scEvents) ? scEvents : []
    const parentRawForSkip = parentSnapshot && parentSnapshot.idMap instanceof Map ? parentSnapshot.idMap : null
    const skipFromParent = new Set()
    if (parentRawForSkip) {
      for (const [oldSubId, newSubId] of parentRawForSkip.entries()) {
        if (oldSubId) skipFromParent.add(oldSubId)
        if (newSubId) skipFromParent.add(newSubId)
      }
    }
    const seedCut = inheritedSeedCut(rawSc)
    if (seedCut >= 0) {
      return {
        events: rawSc,
        ownEvents: rawSc.slice(seedCut + 1),
        skipSubagentIds: skipFromParent,
        forkAtSeq: seedCut > 0 ? seedCut : null,
        materialized: false,
      }
    }
    const forkSeq = finiteSeqOrNull(oldForkAtSeq)
    if (!forkSeq) {
      return { events: rawSc, forkAtSeq: null, materialized: false }
    }

    let minSeq = Infinity
    let hasLeFork = false
    let hasGtFork = false
    let lastInheritedIdx = -1
    for (let i = 0; i < rawSc.length; i += 1) {
      const s = eventSeqNum(rawSc[i])
      if (s === null) continue
      if (s < minSeq) minSeq = s
      if (s <= forkSeq) {
        hasLeFork = true
        lastInheritedIdx = i
      } else {
        hasGtFork = true
      }
    }

    const parentRaw = parentSnapshot && Array.isArray(parentSnapshot.rawEvents) ? parentSnapshot.rawEvents : []
    const pMap = parentRawForSkip
    const skipSubagentIds = skipFromParent
    const deltaBySeq = rawSc.length > 0 && minSeq !== Infinity && minSeq > forkSeq

    if (deltaBySeq) {
      let inheritedPrefix = []
      if (parentRaw.length > 0) {
        const prefixRaw = parentRaw.filter((ev) => {
          const s = eventSeqNum(ev)
          return s === null || s <= forkSeq
        })
        if (prefixRaw.length > 0) {
          inheritedPrefix =
            pMap && pMap.size > 0
              ? prefixRaw.map((ev) => rewriteSessionIdsInValue(JSON.parse(JSON.stringify(ev)), pMap, 0))
              : prefixRaw
        }
      }
      if (inheritedPrefix.length > 0) {
        const postFork = rawSc.filter((ev) => {
          const s = eventSeqNum(ev)
          return s === null || s > forkSeq
        })
        const merged = inheritedPrefix.concat(postFork)
        const nextForkSeq = inheritedPrefix.length - 1
        return {
          events: merged,
          ownEvents: postFork,
          skipSubagentIds,
          forkAtSeq: nextForkSeq > 0 ? nextForkSeq : null,
          materialized: true,
        }
      }
      const controller = sessionController()
      if (controller && typeof controller.events === 'function') {
        try {
          const evRes = await controller.events(
            { address: { kind: 'session', sessionId: scId }, maxMessages: 2000 },
            signal || makeTimeoutSignal(12000),
          )
          const records = Array.isArray(evRes && evRes.records)
            ? evRes.records
            : Array.isArray(evRes && evRes.events)
              ? evRes.events
              : []
          const logical = records
            .map((rec) =>
              rec && typeof rec === 'object' && rec.event && typeof rec.event === 'object' ? rec.event : rec,
            )
            .filter((ev) => ev && typeof ev === 'object' && ev.type)
          if (logical.length > 0) {
            let logicalForkIdx = -1
            for (let i = 0; i < logical.length; i += 1) {
              const s = eventSeqNum(logical[i])
              if (s !== null && s <= forkSeq) logicalForkIdx = i
            }
            const remappedLogical =
              pMap && pMap.size > 0
                ? logical.map((ev, idx) =>
                    idx <= logicalForkIdx ? rewriteSessionIdsInValue(JSON.parse(JSON.stringify(ev)), pMap, 0) : ev,
                  )
                : logical
            const ownPost = logicalForkIdx >= 0 ? remappedLogical.slice(logicalForkIdx + 1) : remappedLogical
            return {
              events: remappedLogical,
              ownEvents: ownPost,
              skipSubagentIds,
              forkAtSeq: logicalForkIdx > 0 && logicalForkIdx < remappedLogical.length - 1 ? logicalForkIdx : null,
              materialized: true,
            }
          }
        } catch {
          /* Fall back to stored raw events below. */
        }
      }
    }

    if (hasLeFork && hasGtFork && lastInheritedIdx >= 0) {
      const remappedFlat =
        pMap && pMap.size > 0
          ? rawSc.map((ev, idx) =>
              idx <= lastInheritedIdx ? rewriteSessionIdsInValue(JSON.parse(JSON.stringify(ev)), pMap, 0) : ev,
            )
          : rawSc
      return {
        events: remappedFlat,
        ownEvents: remappedFlat.slice(lastInheritedIdx + 1),
        skipSubagentIds,
        forkAtSeq: lastInheritedIdx > 0 ? lastInheritedIdx : null,
        materialized: false,
      }
    }
    return { events: rawSc, ownEvents: rawSc, skipSubagentIds, forkAtSeq: forkSeq, materialized: false }
  }

  /**
   * Clone a single tree (root + all local descendant subagents) into `targetCwd`.
   * Tracks every created node inside `createdCollector` immediately so mid-flight
   * cancellation can roll back cleanly.
   */
  async function cloneTreeDirect({
    originalSessionId,
    targetCwd,
    wsEntity,
    overrideTitle,
    index,
    flushTracker,
    signal,
    createdCollector,
    onNodeDone,
    onTreeSized,
    onRootSnapshot,
    rootEventsResolver,
    rootOrigin = '',
    rootParentSession = '',
    skipRunningGuard = false,
    attachToWorkspace = true,
    skipSameWorkspaceGuard = false,
  }) {
    const persistence = sessionPersistence()
    if (!persistence || typeof persistence.open !== 'function' || typeof persistence.create !== 'function') {
      return { ok: false, unavailable: true, error: '当前 Host 未提供 sessionPersistence 服务' }
    }

    const discovered = await discoverAndReadTree(originalSessionId, persistence, index, flushTracker, signal, {
      rootEventsResolver,
    })
    if (discovered.unavailable) {
      return { ok: false, unavailable: true, error: '无法读取源会话日志' }
    }
    if (discovered.emptyRoot) {
      return { ok: false, emptyRoot: true, error: '源会话暂无可迁移的消息记录' }
    }

    const { nodes, missingChildren, resolvedRootMeta } = discovered
    if (typeof onTreeSized === 'function') onTreeSized(nodes.length)

    // Verify neither root nor ANY descendant subagent is running or pending approval.
    if (!skipRunningGuard) {
      for (const node of nodes) {
        if (signal && signal.aborted) throw createAbortError()
        if (await isSessionBusy(node.oldId, index.byId)) {
          return {
            ok: false,
            blocked: true,
            reason: 'busy',
            error:
              node.depth === 0
                ? '会话正在运行或等待审批，请等待完成或停止后再移动'
                : '会话包含正在运行或等待审批的子智能体，请等待完成或停止后再移动',
          }
        }
      }
    }

    // Same-workspace guard (comparing canonical targetCwd vs source root header.cwd).
    const rootNode = nodes[0]
    if (
      !skipSameWorkspaceGuard &&
      rootNode &&
      rootNode.header &&
      rootNode.header.cwd &&
      targetCwd &&
      normalizePathKey(rootNode.header.cwd) === normalizePathKey(targetCwd)
    ) {
      return {
        ok: false,
        blocked: true,
        reason: 'same-workspace',
        error: '会话已在当前工作区中',
      }
    }

    // Pre-allocate new session IDs: ordinary root sessions use DSH's `session-<uuid>`
    // convention so File Manager tabs & DSH classifiers treat them as ordinary sessions;
    // child subagents keep bare UUIDs matching native DSH `SubagentAddress`.
    const idMap = new Map()
    for (const node of nodes) {
      idMap.set(node.oldId, node.depth === 0 ? `session-${crypto.randomUUID()}` : crypto.randomUUID())
    }

    const newRootId = idMap.get(originalSessionId)
    const cloneStartedAt = now()
    const projectionCache = sessionProjectionCache()
    const controller = sessionController()
    const rootCreatedIds = []
    const childNewIds = []

    const cloneOneNode = async (node) => {
      if (signal && signal.aborted) throw createAbortError()
      const newId = idMap.get(node.oldId)
      const isRoot = node.depth === 0
      const newParentId = node.parentOldId ? idMap.get(node.parentOldId) : undefined
      const srcHeader = node.header || {}

      const newHeader = {
        version: Number(srcHeader.version),
        id: newId,
        createdAt:
          Number.isFinite(Number(srcHeader.createdAt)) && Number(srcHeader.createdAt) > 0
            ? Number(srcHeader.createdAt)
            : now(),
        cwd: targetCwd,
        isSeeded: false,
      }
      if (!isRoot) {
        if (newParentId) newHeader.parentSession = newParentId
        newHeader.origin = srcHeader.origin || 'subagent'
        if (Number.isFinite(Number(srcHeader.delegationDepth))) {
          newHeader.delegationDepth = Number(srcHeader.delegationDepth)
        } else {
          newHeader.delegationDepth = node.depth
        }
      } else if (rootOrigin === 'side' || srcHeader.origin === 'side') {
        newHeader.origin = 'side'
        if (rootParentSession) newHeader.parentSession = rootParentSession
      }
      if (typeof srcHeader.agentPreset === 'string' && srcHeader.agentPreset) {
        newHeader.agentPreset = srcHeader.agentPreset
      }

      const { events: clonedEvents, embeddedTitle } = prepareClonedEvents(node.events, idMap, {
        overrideTitle: isRoot ? overrideTitle : '',
        now,
      })
      // Forked sessions (Sidechats, "分支" branches) carry an inherited end-seed
      // marker; DSH rejects such a log under an unseeded header as corrupt, and
      // `persistence.create` requires `options.inheritedEventCount` when `isSeeded: true`.
      const seedCut = inheritedSeedCut(clonedEvents)
      newHeader.isSeeded = seedCut >= 0

      const createOptions = { signal: signal || makeTimeoutSignal(20000) }
      if (seedCut >= 0) createOptions.inheritedEventCount = seedCut
      const dstHandle = await persistence.create(newHeader, createOptions)
      // Record immediately after create so mid-flight cancel can ALWAYS roll back.
      const record = {
        sessionId: newId,
        isRoot,
        workspaceId: wsEntity ? cleanId(wsEntity.id || wsEntity.workspaceId) : null,
        workspacePath: targetCwd,
        title: (isRoot && overrideTitle) || extractTitleFromEvents(clonedEvents) || '',
      }
      createdCollector.push(record)
      if (isRoot) rootCreatedIds.push(newId)
      else childNewIds.push(newId)

      try {
        await dstHandle.append(clonedEvents)
        await dstHandle.flush()
      } finally {
        await dstHandle.close()
      }

      if (signal && signal.aborted) throw createAbortError()

      let snapshotProj = null
      if (projectionCache && typeof projectionCache.coldSnapshot === 'function') {
        try {
          snapshotProj = await Promise.resolve(
            projectionCache.coldSnapshot(newHeader, seedCut >= 0 ? seedCut : 0, clonedEvents),
          )
        } catch {
          /* best effort */
        }
      }

      // Only fall back to `controller.rename` if an explicit overrideTitle was
      // requested AND we couldn't embed it cleanly in `clonedEvents`.
      if (isRoot && overrideTitle && !embeddedTitle && controller && typeof controller.rename === 'function') {
        try {
          await Promise.resolve(controller.rename({ sessionId: newId, title: overrideTitle }))
        } catch {
          /* best effort */
        }
      }

      if (typeof onNodeDone === 'function') onNodeDone(node)
      return {
        oldId: node.oldId,
        newId,
        isRoot,
        eventCount: clonedEvents.length,
        title:
          (isRoot && overrideTitle) ||
          readProjectionTitle(snapshotProj && snapshotProj.values) ||
          extractTitleFromEvents(clonedEvents) ||
          '',
      }
    }

    // Clone root first (or all with bounded concurrency — root first guarantees
    // parent exists before children reference it if any listener observes `create`).
    const rootRes = await cloneOneNode(rootNode)
    const childNodes = nodes.slice(1)
    const orderedSourceChildIds = []
    if (childNodes.length > 0) {
      await runWithConcurrency(childNodes, concurrency, signal, cloneOneNode)
      const createdChildSet = new Set(childNewIds)
      const orderedNewIds = []
      for (const childNode of childNodes) {
        const mapped = idMap.get(childNode.oldId)
        if (mapped && createdChildSet.has(mapped)) {
          orderedSourceChildIds.push(childNode.oldId)
          orderedNewIds.push(mapped)
        }
      }
      childNewIds.length = 0
      childNewIds.push(...orderedNewIds)
    }

    if (signal && signal.aborted) throw createAbortError()

    let attached = false
    let resolvedWs = attachToWorkspace ? wsEntity : null
    const registry = attachToWorkspace ? workspaceRegistry() : null
    if (attachToWorkspace && (!resolvedWs || typeof resolvedWs.attachSession !== 'function') && registry && targetCwd) {
      resolvedWs = await resolveTargetWorkspaceEntity(null, targetCwd)
    }
    if (attachToWorkspace && resolvedWs && typeof resolvedWs.attachSession === 'function') {
      try {
        await attachSessionExclusive(resolvedWs, newRootId, registry)
        attached = true
      } catch (error) {
        let retryError = error
        if (registry && typeof registry.resolveByPath === 'function' && targetCwd) {
          try {
            const byPath = await registry.resolveByPath(targetCwd)
            if (byPath && byPath !== resolvedWs && typeof byPath.attachSession === 'function') {
              await attachSessionExclusive(byPath, newRootId, registry)
              resolvedWs = byPath
              attached = true
              retryError = null
            }
          } catch (secondError) {
            retryError = secondError
          }
        }
        if (!attached && retryError) {
          const msg = errorText(retryError).slice(0, 200)
          onLog({
            event: 'session-transfer-attach-error',
            targetSessionId: newRootId,
            targetWorkspaceId: cleanId(resolvedWs.id || resolvedWs.workspaceId),
            targetCwd,
            message: msg,
          })
          // Never leave an unattached ghost session desynced from Native DSH: move it to Recycle Bin and report failure.
          if (sessionTrash && typeof sessionTrash.trashSessions === 'function') {
            await sessionTrash
              .trashSessions(
                [
                  {
                    sessionId: newRootId,
                    title: rootRes.title || newRootId.slice(0, 12),
                    workspaceId: cleanId(resolvedWs.id || resolvedWs.workspaceId) || null,
                    workspacePath: targetCwd,
                    childSessionIds: childNewIds,
                    skipDiscoverDescendants: true,
                    reason: 'attach-failed',
                  },
                ],
                { skipRunningGuard: true, reason: 'attach-failed' },
              )
              .catch(() => {})
          }
          return {
            ok: false,
            error: `无法将新会话同步到目标工作区：${msg}`,
          }
        }
      }
    }

    const hasTurn = hasConversationEvents(rootNode.events)
    onLog({
      event: 'session-transfer-clone-done',
      originalSessionId,
      targetSessionId: newRootId,
      workspaceId: resolvedWs ? cleanId(resolvedWs.id || resolvedWs.workspaceId) : null,
      eventCount: rootRes.eventCount,
      subagentCount: childNewIds.length,
      hasTurn,
      attached,
      elapsedMs: Math.max(0, now() - cloneStartedAt),
    })

    const oldSummary = index.byId.get(originalSessionId) || null
    const resolvedTitle =
      rootRes.title ||
      (overrideTitle && overrideTitle.trim()) ||
      readProjectionTitle(oldSummary && oldSummary.projections && oldSummary.projections.values) ||
      ''

    if (typeof onRootSnapshot === 'function') {
      try {
        onRootSnapshot({
          originalSessionId,
          targetSessionId: newRootId,
          rawEvents: rootNode.events,
          idMap,
          resolvedRootMeta,
        })
      } catch {
        /* best effort snapshot hook */
      }
    }

    const resolvedRootOrigin =
      rootOrigin === 'side' || (rootNode.header && rootNode.header.origin === 'side') ? 'side' : null

    return {
      ok: true,
      mode: 'native-clone',
      originalSessionId,
      targetSessionId: newRootId,
      workspaceId: resolvedWs ? cleanId(resolvedWs.id || resolvedWs.workspaceId) : null,
      workspacePath: targetCwd,
      title: resolvedTitle,
      rootOrigin: resolvedRootOrigin,
      eventCount: rootRes.eventCount,
      hasTurn,
      attached,
      subagentCount: childNewIds.length,
      childSessionIds: childNewIds,
      sourceChildSessionIds: orderedSourceChildIds.length > 0 ? orderedSourceChildIds : childNodes.map((n) => n.oldId),
      missingChildren,
      ...(resolvedRootMeta && 'forkAtSeq' in resolvedRootMeta ? { forkAtSeq: resolvedRootMeta.forkAtSeq } : {}),
      updatedAt: (oldSummary && Number(oldSummary.updatedAt)) || now(),
    }
  }

  /** Sort unpromoted sidechats topologically so parent sidechats clone before nested children. */
  function sortSidechatsForMigration(records) {
    const list = (Array.isArray(records) ? records : []).filter((r) => r && cleanId(r.sessionId))
    const byId = new Map(list.map((r) => [cleanId(r.sessionId), r]))
    const ordered = []
    const visited = new Set()
    const visit = (rec, stack = new Set()) => {
      const id = cleanId(rec && rec.sessionId)
      if (!id || visited.has(id) || stack.has(id)) return
      stack.add(id)
      const pid = cleanId(rec.parentSessionId)
      if (pid && byId.has(pid) && !visited.has(pid)) visit(byId.get(pid), stack)
      stack.delete(id)
      visited.add(id)
      ordered.push(rec)
    }
    for (const rec of list) visit(rec)
    return ordered
  }

  /** Roll back every created target session and restore any already-trashed source sessions. */
  async function rollbackTransfer({
    createdTrees,
    orphanCreatedNodes,
    createdSidechatIds,
    migratedOriginalSidechats,
    trashedSources,
    onRollback,
  }) {
    const rollback = { attempted: 0, reverted: 0, restoredSources: 0, failed: [] }

    // Group created roots with their children so Session Recycle Bin receives clean root entries.
    const handledIds = new Set()
    const trashTargets = []
    for (const tree of (createdTrees || []).slice().reverse()) {
      if (!tree || !tree.targetSessionId) continue
      handledIds.add(tree.targetSessionId)
      const cids = Array.isArray(tree.childSessionIds) ? tree.childSessionIds : []
      for (const c of cids) handledIds.add(c)
      trashTargets.push({
        sessionId: tree.targetSessionId,
        title: tree.title || tree.targetSessionId.slice(0, 12),
        workspaceId: tree.workspaceId || null,
        workspacePath: tree.workspacePath || '',
        childSessionIds: cids,
        skipDiscoverDescendants: true,
        reason: 'move-rollback',
      })
    }
    for (const node of (orphanCreatedNodes || []).slice().reverse()) {
      if (!node || !node.sessionId || handledIds.has(node.sessionId)) continue
      handledIds.add(node.sessionId)
      trashTargets.push({
        sessionId: node.sessionId,
        title: node.title || node.sessionId.slice(0, 12),
        workspaceId: node.workspaceId || null,
        workspacePath: node.workspacePath || '',
        childSessionIds: [],
        skipDiscoverDescendants: true,
        reason: 'move-rollback',
      })
    }

    rollback.attempted = trashTargets.length
    if (trashTargets.length > 0 && sessionTrash && typeof sessionTrash.trashSessions === 'function') {
      try {
        const res = await sessionTrash.trashSessions(trashTargets, {
          skipRunningGuard: true,
          reason: 'move-rollback',
        })
        rollback.reverted = Array.isArray(res && res.done) ? res.done.length : 0
        for (const f of (res && res.failed) || []) {
          rollback.failed.push({ sessionId: f.sessionId, error: f.error })
        }
      } catch (error) {
        rollback.failed.push({ error: errorText(error) })
      }
    }

    // Restore any source sessions that had already been moved to Session Recycle Bin.
    const restoreIds = (trashedSources || []).map((s) => cleanId(s && s.sessionId)).filter(Boolean)
    if (restoreIds.length > 0 && sessionTrash && typeof sessionTrash.restoreSessions === 'function') {
      try {
        const res = await sessionTrash.restoreSessions(restoreIds)
        rollback.restoredSources = Array.isArray(res && res.restored) ? res.restored.length : 0
        for (const f of (res && res.failed) || []) {
          rollback.failed.push({ sessionId: f.id, error: f.error })
        }
      } catch (error) {
        rollback.failed.push({ error: errorText(error) })
      }
    }

    const rollbackScIds = Array.from(new Set((createdSidechatIds || []).map(cleanId).filter(Boolean)))
    const restoreScRecs = Array.isArray(migratedOriginalSidechats) ? migratedOriginalSidechats : []
    if (rollbackScIds.length > 0 || restoreScRecs.length > 0) {
      try {
        await onRollbackSidechats({ createdSidechatIds: rollbackScIds, originalRecords: restoreScRecs })
      } catch (error) {
        rollback.failed.push({ error: errorText(error) })
      }
    }

    if (typeof onRollback === 'function') {
      try {
        await onRollback(rollback)
      } catch {
        /* best effort */
      }
    }

    return rollback
  }

  async function executeJob(job, spec) {
    const signal = job.abortController.signal
    const mode = job.mode // 'move' | 'copy' | 'promote'
    const flushTracker = { flushed: false }
    const createdNodes = []
    const createdTrees = []
    const createdSidechatIds = []
    const migratedOriginalSidechats = []
    const allSidechatRemaps = []
    const trashedSources = []
    const moved = []
    const skipped = []
    const failed = []

    try {
      const wsEntity = await resolveTargetWorkspaceEntity(spec.targetWorkspaceId, spec.targetWorkspacePath)
      let targetCwd = readWorkspacePath(wsEntity, workspaceRegistry()) || spec.targetWorkspacePath || ''
      if (!wsEntity && targetCwd) {
        try {
          targetCwd = await fsp.realpath(targetCwd)
        } catch {
          /* keep provided path */
        }
      }
      if (!targetCwd) {
        throw new Error('缺少目标工作区路径')
      }
      job.targetWorkspaceId = (wsEntity && cleanId(wsEntity.id || wsEntity.workspaceId)) || spec.targetWorkspaceId || ''
      job.targetWorkspacePath = targetCwd
      job.targetWorkspaceTitle = (wsEntity && wsEntity.title) || spec.targetWorkspaceTitle || ''

      if (signal.aborted || job.cancelRequested) throw createAbortError()

      const index = await loadSessionIndex()
      const archivedSet = new Set(
        Array.from(archivedSessionIds() || [])
          .map(cleanId)
          .filter(Boolean),
      )
      const pinnedSet = new Set(
        Array.from(pinnedSessionIds() || [])
          .map(cleanId)
          .filter(Boolean),
      )
      const wsCtrl = workspaceController()
      job.phase = 'processing'

      for (const entry of spec.items) {
        if (signal.aborted || job.cancelRequested) throw createAbortError()
        const sid = entry.sessionId
        const summary = index.byId.get(sid) || null
        job.currentName =
          entry.title ||
          readProjectionTitle(summary && summary.projections && summary.projections.values) ||
          sid.slice(0, 12)

        // When moving a session, pre-check any unpromoted Sidechats attached to it (or its subagents)
        // so a busy/pending Sidechat blocks cleanly before cloning anything.
        let unpromotedSidechats = []
        if (mode === 'move') {
          try {
            const subIds = await discoverDescendantIds(sid)
            const treeIdsForSc = [sid].concat(Array.isArray(subIds) ? subIds : [])
            const foundSc = await discoverSidechats(treeIdsForSc)
            unpromotedSidechats = sortSidechatsForMigration(foundSc)
          } catch {
            unpromotedSidechats = []
          }
          if (!spec.skipRunningGuard && unpromotedSidechats.length > 0) {
            let busySidechat = null
            for (const sc of unpromotedSidechats) {
              if (signal.aborted || job.cancelRequested) throw createAbortError()
              if (await isSessionBusy(sc.sessionId, index.byId)) {
                busySidechat = sc
                break
              }
            }
            if (busySidechat) {
              skipped.push({
                sessionId: sid,
                title: job.currentName,
                reason: 'busy-sidechat',
                error: '会话包含正在运行或等待审批的顺便提问，请等待完成或停止后再移动',
              })
              job.completedItems += 1
              continue
            }
          }
        }

        const sourceSnapshots = new Map()
        const cloneResult = await cloneTreeDirect({
          originalSessionId: sid,
          targetCwd,
          wsEntity,
          overrideTitle: entry.overrideTitle || '',
          index,
          flushTracker,
          signal,
          createdCollector: createdNodes,
          skipRunningGuard: spec.skipRunningGuard === true,
          onRootSnapshot: (snap) => {
            if (snap && snap.originalSessionId) sourceSnapshots.set(snap.originalSessionId, snap)
          },
          onTreeSized: (nodeCount) => {
            job.totalNodes += Math.max(0, nodeCount - 1)
          },
          onNodeDone: () => {
            job.completedNodes += 1
          },
        })

        if (signal.aborted || job.cancelRequested) throw createAbortError()

        if (!cloneResult.ok) {
          if (cloneResult.blocked) {
            skipped.push({
              sessionId: sid,
              title: job.currentName,
              reason: cloneResult.reason || 'blocked',
              error: cloneResult.error,
            })
          } else if (cloneResult.emptyRoot && spec.skipEmpty === true) {
            skipped.push({
              sessionId: sid,
              title: job.currentName,
              reason: 'empty',
              error: cloneResult.error,
            })
          } else {
            failed.push({
              sessionId: sid,
              title: job.currentName,
              unavailable: Boolean(cloneResult.unavailable),
              error: cloneResult.error || '迁移失败',
            })
          }
          job.completedItems += 1
          continue
        }

        // Carry over pinned state when source was pinned.
        const wasPinned = entry.wasPinned === true || pinnedSet.has(sid)
        if (wasPinned && wsCtrl && typeof wsCtrl.pinSession === 'function') {
          try {
            const pinRes = await wsCtrl.pinSession({ sessionId: cloneResult.targetSessionId })
            if (pinRes && Array.isArray(pinRes.pinnedSessionIds)) {
              onWorkspaceStateChanged({ pinnedSessionIds: pinRes.pinnedSessionIds })
            }
            cloneResult.pinned = true
          } catch {
            /* best effort */
          }
        }

        // Carry over archived state when migrating an entire workspace (or explicitly requested).
        const wasArchived = entry.wasArchived === true || (spec.preserveArchived === true && archivedSet.has(sid))
        if (wasArchived && wsCtrl && typeof wsCtrl.archiveSession === 'function') {
          try {
            const archRes = await wsCtrl.archiveSession({ sessionId: cloneResult.targetSessionId })
            if (archRes && Array.isArray(archRes.archivedSessionIds)) {
              onWorkspaceStateChanged({ archivedSessionIds: archRes.archivedSessionIds })
            }
            cloneResult.archived = true
          } catch {
            /* best effort */
          }
        }

        createdTrees.push(cloneResult)

        // Clone unpromoted Sidechats into `targetCwd` on `mode === 'move'` so their real `header.cwd`
        // moves cleanly to the target workspace while staying isolated from user native workspaces.
        const itemSidechatRemaps = []
        if (mode === 'move' && unpromotedSidechats.length > 0) {
          const parentRemap = new Map([[sid, cloneResult.targetSessionId]])
          const srcKids = Array.isArray(cloneResult.sourceChildSessionIds) ? cloneResult.sourceChildSessionIds : []
          const dstKids = Array.isArray(cloneResult.childSessionIds) ? cloneResult.childSessionIds : []
          const pairLen = Math.min(srcKids.length, dstKids.length)
          for (let i = 0; i < pairLen; i += 1) {
            if (srcKids[i] && dstKids[i]) parentRemap.set(srcKids[i], dstKids[i])
          }

          for (const sc of unpromotedSidechats) {
            if (signal.aborted || job.cancelRequested) throw createAbortError()
            const scId = cleanId(sc && sc.sessionId)
            if (!scId) continue
            const scCreatedNodes = []
            let scClone = null
            const scOldParentId = cleanId(sc.parentSessionId)
            const scOldForkSeq = finiteSeqOrNull(sc.forkAtSeq)
            const isNativeSide = sc.nativeOrigin === 'side'
            const newParentId = parentRemap.get(scOldParentId) || cloneResult.targetSessionId
            try {
              scClone = await cloneTreeDirect({
                originalSessionId: scId,
                targetCwd,
                wsEntity: null,
                overrideTitle: sc.title || '',
                index,
                flushTracker,
                signal,
                createdCollector: scCreatedNodes,
                skipRunningGuard: spec.skipRunningGuard === true,
                attachToWorkspace: false,
                skipSameWorkspaceGuard: true,
                rootOrigin: isNativeSide ? 'side' : '',
                rootParentSession: isNativeSide ? newParentId : '',
                rootEventsResolver: ({ events }) =>
                  materializeSidechatRootEvents({
                    scId,
                    scEvents: events,
                    oldForkAtSeq: scOldForkSeq,
                    parentSnapshot: sourceSnapshots.get(scOldParentId) || sourceSnapshots.get(sid) || null,
                    signal,
                  }),
                onRootSnapshot: (snap) => {
                  if (snap && snap.originalSessionId) sourceSnapshots.set(snap.originalSessionId, snap)
                },
              })
            } catch (scErr) {
              if (isAbortError(scErr) || signal.aborted || job.cancelRequested) {
                for (const n of scCreatedNodes) {
                  if (n && n.sessionId) createdSidechatIds.push(n.sessionId)
                }
                throw createAbortError()
              }
              scClone = null
            }
            if (scClone && scClone.ok && scClone.targetSessionId) {
              for (const n of scCreatedNodes) {
                if (n && n.sessionId) createdSidechatIds.push(n.sessionId)
              }
              const clonedNativeSide = isNativeSide || scClone.rootOrigin === 'side'
              const isoRes = clonedNativeSide
                ? null
                : await isolateClonedSidechat(scClone.targetSessionId, {
                    archive: sc.archived === true,
                    workspacePath: targetCwd,
                    reason: 'sidechat-move-clone-isolate',
                  }).catch(() => null)
              if (clonedNativeSide || !isoRes || isoRes.attached !== true) {
                // Native DSH 0.4.0 `origin: 'side'` sessions live directly in their parent's
                // target workspace (no internal `temp` isolation). For legacy non-native clones,
                // this also acts as the fallback when `temp` rejects cross-cwd attachment.
                let targetAttachWs = wsEntity
                if (!targetAttachWs || typeof targetAttachWs.attachSession !== 'function') {
                  targetAttachWs = await resolveTargetWorkspaceEntity(job.targetWorkspaceId, targetCwd).catch(
                    () => null,
                  )
                }
                if (targetAttachWs && typeof targetAttachWs.attachSession === 'function') {
                  await attachSessionExclusive(targetAttachWs, scClone.targetSessionId, workspaceRegistry()).catch(
                    (attachErr) => {
                      onLog({
                        event: 'sidechat-move-target-attach-warn',
                        sessionId: scClone.targetSessionId,
                        targetCwd,
                        message: errorText(attachErr).slice(0, 160),
                      })
                    },
                  )
                }
                if (sc.archived === true && wsCtrl && typeof wsCtrl.archiveSession === 'function') {
                  try {
                    const archRes = await wsCtrl.archiveSession({ sessionId: scClone.targetSessionId })
                    if (archRes && Array.isArray(archRes.archivedSessionIds)) {
                      onWorkspaceStateChanged({ archivedSessionIds: archRes.archivedSessionIds })
                    }
                  } catch {
                    /* best effort */
                  }
                }
              }
              parentRemap.set(scId, scClone.targetSessionId)
              const scSrcKids = Array.isArray(scClone.sourceChildSessionIds) ? scClone.sourceChildSessionIds : []
              const scDstKids = Array.isArray(scClone.childSessionIds) ? scClone.childSessionIds : []
              const scPairLen = Math.min(scSrcKids.length, scDstKids.length)
              for (let k = 0; k < scPairLen; k += 1) {
                if (scSrcKids[k] && scDstKids[k]) parentRemap.set(scSrcKids[k], scDstKids[k])
              }
              migratedOriginalSidechats.push(sc)
              const resolvedForkAtSeq = 'forkAtSeq' in scClone ? scClone.forkAtSeq : scOldForkSeq
              const remapEntry = {
                oldSessionId: scId,
                newSessionId: scClone.targetSessionId,
                oldParentSessionId: scOldParentId,
                newParentSessionId: newParentId,
                workspacePath: targetCwd,
                parentTitle: cloneResult.title || sc.parentTitle || '',
                forkAtSeq: resolvedForkAtSeq,
                nativeOrigin: clonedNativeSide ? 'side' : null,
                record: sc,
                childSessionIds: scClone.childSessionIds || [],
                sourceChildSessionIds: scClone.sourceChildSessionIds || [],
                cloned: true,
              }
              itemSidechatRemaps.push(remapEntry)
              allSidechatRemaps.push(remapEntry)
            } else {
              // If partial nodes were created before a non-abort clone failure, dispose them
              // immediately so they never leak when falling back to metadata-only remap.
              const partialIds = scCreatedNodes.map((n) => cleanId(n && n.sessionId)).filter(Boolean)
              if (partialIds.length > 0) {
                await onRollbackSidechats({ createdSidechatIds: partialIds, originalRecords: [] }).catch(() => {})
              }
              const remapEntry = {
                oldSessionId: scId,
                newSessionId: scId,
                oldParentSessionId: cleanId(sc.parentSessionId),
                newParentSessionId: newParentId,
                workspacePath: targetCwd,
                parentTitle: cloneResult.title || sc.parentTitle || '',
                nativeOrigin: isNativeSide ? 'side' : null,
                record: sc,
                childSessionIds: [],
                sourceChildSessionIds: [],
                cloned: false,
              }
              itemSidechatRemaps.push(remapEntry)
              allSidechatRemaps.push(remapEntry)
            }
          }
        }
        cloneResult.sidechatRemaps = itemSidechatRemaps

        // Source disposition:
        // - 'move': move source root + its subagent subtree into Session Recycle Bin
        // - 'copy' / 'promote': preserve source untouched
        if (mode === 'move' && sessionTrash && typeof sessionTrash.trashSessions === 'function') {
          if (signal.aborted || job.cancelRequested) throw createAbortError()
          const srcWsPath = entry.sourceWorkspacePath || (summary && typeof summary.cwd === 'string' ? summary.cwd : '')
          const srcWsId = entry.sourceWorkspaceId || null
          const trashRes = await sessionTrash.trashSessions(
            [
              {
                sessionId: sid,
                title: cloneResult.title || job.currentName,
                workspaceId: srcWsId,
                workspacePath: srcWsPath,
                wasPinned,
                childSessionIds: cloneResult.sourceChildSessionIds || [],
                skipDiscoverDescendants: true,
                reason: 'move-source',
              },
            ],
            { skipRunningGuard: true, reason: 'move-source' },
          )
          if (trashRes && Array.isArray(trashRes.done) && trashRes.done.length > 0) {
            trashedSources.push(trashRes.done[0])
          }
        }

        moved.push(cloneResult)
        job.completedItems += 1
      }

      if (signal.aborted || job.cancelRequested) throw createAbortError()

      if (typeof spec.onComplete === 'function' && moved.length > 0) {
        await spec.onComplete(moved)
      }

      if (mode === 'move' && moved.length > 0) {
        await onSidechatsMigrated({
          moved,
          sidechatRemaps: allSidechatRemaps,
          targetWorkspaceId: job.targetWorkspaceId,
          targetWorkspacePath: job.targetWorkspacePath,
        })
      }

      await Promise.resolve(
        onMutated({
          kind: mode,
          moved,
          sidechatRemaps: allSidechatRemaps,
          targetWorkspaceId: job.targetWorkspaceId,
          targetWorkspacePath: job.targetWorkspacePath,
        }),
      )

      job.status = moved.length === 0 && failed.length > 0 ? 'error' : 'done'
      job.phase = 'done'
      job.error = moved.length === 0 && failed.length > 0 ? failed[0].error : null
      job.finishedAt = now()
      job.result = {
        ok: moved.length > 0 || (failed.length === 0 && skipped.length > 0),
        mode,
        targetWorkspaceId: job.targetWorkspaceId,
        targetWorkspacePath: job.targetWorkspacePath,
        targetWorkspaceTitle: job.targetWorkspaceTitle,
        moved,
        sidechatRemaps: allSidechatRemaps,
        skipped,
        failed,
      }
    } catch (error) {
      if (isAbortError(error) || signal.aborted || job.cancelRequested) {
        job.status = 'rolling-back'
        job.phase = 'rolling-back'
        job.label =
          mode === 'promote' ? '正在取消转正并回滚…' : mode === 'copy' ? '正在取消复制并回滚…' : '正在取消移动并回滚…'
        const rollback = await rollbackTransfer({
          createdTrees,
          orphanCreatedNodes: createdNodes,
          createdSidechatIds,
          migratedOriginalSidechats,
          trashedSources,
          onRollback: spec.onRollback,
        })
        onMutated({ kind: 'rollback', rollback })
        job.rollback = rollback
        job.status = 'cancelled'
        job.phase = 'done'
        job.finishedAt = now()
        job.result = { ok: false, cancelled: true, mode, moved: [], skipped, failed, rollback }
      } else {
        // Unexpected failure mid-job: roll back any partially cloned targets / trashed sources.
        let rollback = null
        if (
          createdTrees.length > 0 ||
          createdNodes.length > 0 ||
          createdSidechatIds.length > 0 ||
          trashedSources.length > 0
        ) {
          job.status = 'rolling-back'
          job.phase = 'rolling-back'
          rollback = await rollbackTransfer({
            createdTrees,
            orphanCreatedNodes: createdNodes,
            createdSidechatIds,
            migratedOriginalSidechats,
            trashedSources,
            onRollback: spec.onRollback,
          })
          onMutated({ kind: 'rollback', rollback })
          job.rollback = rollback
        }
        job.status = 'error'
        job.phase = 'done'
        job.error = errorText(error)
        job.finishedAt = now()
        job.result = { ok: false, mode, moved: [], skipped, failed, rollback, error: job.error }
      }
    } finally {
      for (const sid of job.sessionIds) {
        if (inFlightBySession.get(sid) === job.jobId) {
          inFlightBySession.delete(sid)
        }
      }
      pruneOldJobs()
    }
  }

  /**
   * Start an asynchronous cancellable session transfer job (`move` | `copy` | `promote`).
   * Deduplicates against any currently in-flight transfer of the same `sessionId`.
   */
  function start(rawSpec = {}) {
    const mode = rawSpec.mode === 'copy' ? 'copy' : rawSpec.mode === 'promote' ? 'promote' : 'move'
    const rawItems = Array.isArray(rawSpec.items)
      ? rawSpec.items
      : Array.isArray(rawSpec.sessionIds)
        ? rawSpec.sessionIds
        : rawSpec.sessionId
          ? [rawSpec.sessionId]
          : []

    const normalized = []
    const seen = new Set()
    for (const raw of rawItems) {
      const obj = typeof raw === 'string' ? { sessionId: raw } : raw && typeof raw === 'object' ? raw : null
      const sid = cleanId(obj && (obj.sessionId || obj.id))
      if (!sid || seen.has(sid)) continue
      seen.add(sid)
      normalized.push({
        sessionId: sid,
        title: typeof obj.title === 'string' ? obj.title : '',
        overrideTitle: typeof obj.overrideTitle === 'string' ? obj.overrideTitle : '',
        sourceWorkspaceId: cleanId(obj.sourceWorkspaceId || obj.workspaceId) || null,
        sourceWorkspacePath:
          typeof obj.sourceWorkspacePath === 'string'
            ? obj.sourceWorkspacePath
            : typeof obj.cwd === 'string'
              ? obj.cwd
              : '',
        wasPinned: obj.wasPinned === true,
        wasArchived: obj.wasArchived === true,
      })
    }

    if (normalized.length === 0) {
      throw new Error('缺少要转移的会话')
    }

    // Per-sessionId concurrency dedup guard.
    const alreadyInFlight = []
    const freshItems = []
    for (const item of normalized) {
      const activeJobId = inFlightBySession.get(item.sessionId)
      if (activeJobId && jobs.has(activeJobId)) {
        alreadyInFlight.push({ sessionId: item.sessionId, jobId: activeJobId })
      } else {
        freshItems.push(item)
      }
    }

    if (freshItems.length === 0 && alreadyInFlight.length > 0) {
      const existingJob = jobs.get(alreadyInFlight[0].jobId)
      return {
        ok: true,
        alreadyInFlight: true,
        job: snapshot(existingJob),
      }
    }

    const jobId = 'smv-' + crypto.randomUUID()
    const targetName = String(rawSpec.targetWorkspaceTitle || '').trim()
    const initialLabel =
      mode === 'promote'
        ? '正在转正会话'
        : mode === 'copy'
          ? freshItems.length > 1
            ? `正在复制 ${freshItems.length} 个会话`
            : '正在复制会话'
          : freshItems.length > 1
            ? `正在移动 ${freshItems.length} 个会话`
            : targetName
              ? `正在移动会话到 ${targetName}`
              : '正在移动会话'

    const job = {
      jobId,
      kind: mode === 'promote' ? 'sessionPromote' : mode === 'copy' ? 'sessionCopy' : 'sessionMove',
      mode,
      label: initialLabel,
      status: 'running',
      phase: 'scanning',
      totalItems: freshItems.length,
      completedItems: 0,
      totalNodes: freshItems.length,
      completedNodes: 0,
      currentName: freshItems[0].title || '',
      targetWorkspaceId: cleanId(rawSpec.targetWorkspaceId || rawSpec.workspaceId),
      targetWorkspacePath: String(rawSpec.targetWorkspacePath || rawSpec.workspacePath || ''),
      targetWorkspaceTitle: targetName,
      sessionIds: freshItems.map((it) => it.sessionId),
      startedAt: now(),
      finishedAt: 0,
      result: null,
      rollback: null,
      error: null,
      cancelRequested: false,
      abortController: new AbortController(),
    }

    jobs.set(jobId, job)
    for (const sid of job.sessionIds) inFlightBySession.set(sid, jobId)

    const spec = {
      mode,
      items: freshItems,
      targetWorkspaceId: job.targetWorkspaceId,
      targetWorkspacePath: job.targetWorkspacePath,
      targetWorkspaceTitle: job.targetWorkspaceTitle,
      skipRunningGuard: rawSpec.skipRunningGuard === true,
      preserveArchived: rawSpec.preserveArchived === true,
      skipEmpty: rawSpec.skipEmpty === true,
      onComplete: rawSpec.onComplete,
      onRollback: rawSpec.onRollback,
    }

    const runPromise = Promise.resolve().then(() => executeJob(job, spec))
    promises.set(jobId, runPromise)

    return {
      ok: true,
      alreadyInFlight: false,
      skippedInFlight: alreadyInFlight,
      job: snapshot(job),
    }
  }

  function status(jobId) {
    if (jobId) {
      const job = jobs.get(cleanId(jobId))
      return job ? snapshot(job) : null
    }
    const list = []
    for (const job of jobs.values()) list.push(snapshot(job))
    return { jobs: list }
  }

  function cancel(jobId) {
    const job = jobs.get(cleanId(jobId))
    if (!job) return { ok: false, reason: 'not-found' }
    if (job.status === 'done' || job.status === 'cancelled' || job.status === 'error') {
      return { ok: true, job: snapshot(job) }
    }
    job.cancelRequested = true
    if (job.status === 'running') job.status = 'cancelling'
    try {
      job.abortController.abort()
    } catch {
      /* already aborted */
    }
    return { ok: true, job: snapshot(job) }
  }

  async function waitFor(jobId) {
    const p = promises.get(cleanId(jobId))
    if (p) await p
    return status(jobId)
  }

  function isSessionInFlight(sessionId) {
    const id = cleanId(sessionId)
    if (!id) return false
    const jid = inFlightBySession.get(id)
    return Boolean(jid && jobs.has(jid))
  }

  function dispose() {
    for (const job of jobs.values()) {
      if (job.status === 'running' || job.status === 'cancelling') {
        job.cancelRequested = true
        try {
          job.abortController.abort()
        } catch {
          /* ignore */
        }
      }
    }
  }

  return {
    start,
    status,
    cancel,
    waitFor,
    isSessionInFlight,
    discoverDescendantIds,
    isSessionBusy: (sid) => isSessionBusy(sid, null),
    dispose,
  }
}

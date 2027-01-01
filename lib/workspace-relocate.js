/**
 * Host-side Workspace Relocation service (triggered when a workspace directory
 * or a parent directory containing nested workspaces is moved or renamed).
 *
 * Design contract (Scheme A):
 * - Inspects affected workspaces and their ordinary sessions (both active AND
 *   archived), plus descendant subagents, without mutating anything.
 * - Hard busy guard: if ANY session (root or descendant subagent) in ANY
 *   affected workspace is running or awaiting approval, relocation is FORBIDDEN
 *   (`blocked: true, reason: 'busy'`). No target workspace is created and no
 *   old workspace is touched.
 * - Empty workspaces (0 non-blank sessions) relocate cleanly in milliseconds
 *   (create/reuse target workspace, migrate AI Supervisor memory, delete old).
 * - Workspaces with sessions reuse `sessionTransferService` (zero-LLM native
 *   log clone, recursive subagents, preserved titles, pinned AND archived flags),
 *   migrate AI Supervisor workspace memory, and delete the old workspace ONLY
 *   after every session succeeds cleanly.
 * - Undo/re-relocate optimization: records per-session relocation lineage with
 *   SHA-256 event+subagent tree fingerprints (`workspace-relocate-lineage.json`).
 *   When relocating back to a session's previous workspace path, if the
 *   migrated session is unchanged AND the original session in Session Recycle
 *   Bin is still intact, restores the original session directly from Recycle
 *   Bin and moves the replaced session into Recycle Bin (leaving 1 entry
 *   instead of 2, and zero redundant clones). Any content/subagent change or
 *   unavailable Recycle Bin entry falls back automatically to normal cloning.
 * - Cancellable mid-flight with full rollback of created target workspaces,
 *   cloned sessions, and restored Recycle Bin sessions.
 *
 * Zero module-level mutable state.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { readWorkspacePath } from './host-compat.js'
import { rawFsp as fsp } from './raw-fs.js'
import {
  groupSessionsByWorkspace,
  isSubagentSession,
  readProjectionTitle,
  readSubagentCatalog,
} from './workspace-metrics.js'

const MAX_FINISHED_JOBS = 40
const FINISHED_JOB_TTL_MS = 5 * 60 * 1000
const TRANSFER_POLL_MS = 30
const INSPECT_CONCURRENCY = 16
const LINEAGE_FILE = 'workspace-relocate-lineage.json'
const MAX_LINEAGE_ENTRIES = 500

function cleanId(value) {
  return typeof value === 'string' || typeof value === 'number' ? String(value).trim() : ''
}

function errorText(error) {
  return String((error && error.message) || error || '工作区迁移失败')
}

function leafNameOf(rawPath) {
  const clean = String(rawPath || '')
    .trim()
    .replace(/^\\\\\?\\/, '')
    .replace(/[\\/]+$/, '')
  if (!clean) return ''
  const parts = clean.split(/[\\/]+/).filter(Boolean)
  return parts.length > 0 ? parts[parts.length - 1] : clean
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

function createAbortError() {
  const err = new Error('工作区迁移已取消')
  err.name = 'AbortError'
  err.code = 'WORKSPACE_RELOCATE_ABORTED'
  return err
}

function isAbortError(error) {
  return Boolean(
    error && (error.name === 'AbortError' || error.code === 'ABORT_ERR' || error.code === 'WORKSPACE_RELOCATE_ABORTED'),
  )
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function mapConcurrent(items, limit, worker) {
  const list = Array.isArray(items) ? items : []
  if (list.length === 0) return []
  const max = Math.max(1, Math.min(Number(limit) || 1, list.length))
  const results = new Array(list.length)
  let nextIdx = 0
  const runners = Array.from({ length: max }, async () => {
    while (nextIdx < list.length) {
      const idx = nextIdx
      nextIdx += 1
      results[idx] = await worker(list[idx], idx)
    }
  })
  await Promise.all(runners)
  return results
}

function collectDescendantsFromIndex(rootId, allById, childrenByParent) {
  const rid = cleanId(rootId)
  if (!rid) return []
  const out = []
  const visited = new Set([rid])
  const queue = [rid]
  while (queue.length > 0) {
    const curr = queue.shift()
    const childSet = new Set()
    for (const cid of (childrenByParent && childrenByParent.get(curr)) || []) childSet.add(cid)
    const row = allById && allById.get(curr)
    const projValues = row && row.projections && row.projections.values
    if (projValues) {
      for (const entry of readSubagentCatalog(projValues)) {
        if (entry && entry.id) childSet.add(cleanId(entry.id))
      }
    }
    for (const cid of childSet) {
      if (!cid || visited.has(cid)) continue
      visited.add(cid)
      out.push(cid)
      queue.push(cid)
    }
  }
  return out
}

function uniqueIds(list) {
  const out = []
  const seen = new Set()
  for (const raw of Array.isArray(list) ? list : []) {
    const id = cleanId(raw)
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  return out
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return '[' + value.map((item) => (item === undefined ? 'null' : stableStringify(item))).join(',') + ']'
  }
  const keys = Object.keys(value).sort()
  const parts = []
  for (const key of keys) {
    if (value[key] === undefined) continue
    parts.push(JSON.stringify(key) + ':' + stableStringify(value[key]))
  }
  return '{' + parts.join(',') + '}'
}

function sha256Stable(value) {
  return crypto.createHash('sha256').update(stableStringify(value)).digest('hex')
}

function lineageKey(sessionId, sourceWorkspaceKey) {
  return `${cleanId(sessionId)}::${String(sourceWorkspaceKey || '')}`
}

async function atomicWriteJson(filePath, payload) {
  const dir = path.dirname(filePath)
  await fsp.mkdir(dir, { recursive: true })
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomUUID().slice(0, 6)}.tmp`
  await fsp.writeFile(tmp, JSON.stringify(payload, null, 2), 'utf8')
  try {
    await fsp.rename(tmp, filePath)
  } catch {
    try {
      await fsp.writeFile(filePath, JSON.stringify(payload, null, 2), 'utf8')
    } finally {
      await fsp.unlink(tmp).catch(() => {})
    }
  }
}

/**
 * Compute a deterministic SHA-256 fingerprint over a session's root events AND
 * all of its descendant subagent logs so any post-migration message, rename,
 * tool call, or subagent mutation is detected strictly.
 */
export async function computeSessionTreeFingerprint(sessionId, options = {}) {
  const sid = cleanId(sessionId)
  const persistence = options && options.persistence
  if (!sid || !persistence || typeof persistence.open !== 'function') return null

  const flushTracker = options && options.flushTracker
  if (flushTracker && !flushTracker.flushed && typeof persistence.flush === 'function') {
    flushTracker.flushed = true
    try {
      await persistence.flush()
    } catch {
      /* best effort durability barrier */
    }
  }

  let header = null
  let events = []
  try {
    const handle = await persistence.open(sid, 'read')
    try {
      header = handle && handle.header ? handle.header : null
      const slice = handle && typeof handle.read === 'function' ? await handle.read() : null
      events = Array.isArray(slice && slice.events) ? slice.events : []
    } finally {
      if (handle && typeof handle.close === 'function') {
        await handle.close()
      }
    }
  } catch {
    return null
  }

  if (!header || !Number.isFinite(Number(header.version))) return null

  let discovered = []
  if (typeof options.discoverDescendants === 'function') {
    try {
      discovered = (await options.discoverDescendants(sid)) || []
    } catch {
      discovered = []
    }
  }
  const childIds = uniqueIds(discovered.concat(Array.isArray(options.hintChildIds) ? options.hintChildIds : []))
    .filter((cid) => cid !== sid)
    .sort()

  const childDigests = []
  for (const cid of childIds) {
    try {
      const childHandle = await persistence.open(cid, 'read')
      try {
        const childSlice = childHandle && typeof childHandle.read === 'function' ? await childHandle.read() : null
        const childEvents = Array.isArray(childSlice && childSlice.events) ? childSlice.events : []
        childDigests.push({ id: cid, count: childEvents.length, digest: sha256Stable(childEvents) })
      } finally {
        if (childHandle && typeof childHandle.close === 'function') {
          await childHandle.close()
        }
      }
    } catch {
      childDigests.push({ id: cid, missing: true })
    }
  }

  const rootEventCount = events.length
  const rootDigest = sha256Stable(events)
  const treeDigest = sha256Stable({ rootEventCount, rootDigest, children: childDigests })
  return {
    sessionId: sid,
    cwd: typeof header.cwd === 'string' ? header.cwd : '',
    rootEventCount,
    rootDigest,
    childIds,
    childDigests,
    treeDigest,
  }
}

/**
 * Canonical Windows/POSIX comparison key: strips `\\?\`, folds slashes to `/`,
 * preserves UNC leading `//`, trims trailing `/` (keeping drive root `c:/`),
 * lowercases for case-insensitive Windows matching.
 */
export function normalizeRelocatePath(value) {
  let text = String(value == null ? '' : value).trim()
  if (/^\\\\\?\\UNC\\/i.test(text)) {
    text = '//' + text.slice(8)
  } else {
    text = text.replace(/^\\\\\?\\/, '')
  }
  if (!text) return ''
  text = text.replace(/\\/g, '/')
  const unc = text.slice(0, 2) === '//'
  text = text.replace(/\/{2,}/g, '/')
  if (unc) text = '/' + text
  while (text.length > 1 && text.endsWith('/')) {
    if (/^[a-zA-Z]:\/$/.test(text)) break
    text = text.slice(0, -1)
  }
  return text.toLowerCase()
}

/** True when `candidate` is `base` itself or strictly inside `base`. */
export function isSameOrChildPath(candidate, base) {
  const c = normalizeRelocatePath(candidate)
  const b = normalizeRelocatePath(base)
  if (!c || !b) return false
  if (c === b) return true
  const prefix = b.endsWith('/') ? b : b + '/'
  return c.startsWith(prefix)
}

/**
 * Rewrite `targetPath` when `fromPath` moved/renamed to `toPath`, keeping
 * `toPath`'s separator style for nested descendants. Returns `null` when
 * `targetPath` is outside `fromPath`.
 */
export function rewritePathPrefix(targetPath, fromPath, toPath) {
  const rawTarget = String(targetPath == null ? '' : targetPath).trim()
  const rawFrom = String(fromPath == null ? '' : fromPath).trim()
  const rawTo = String(toPath == null ? '' : toPath).trim()
  if (!rawTarget || !rawFrom || !rawTo) return null
  const normTarget = normalizeRelocatePath(rawTarget)
  const normFrom = normalizeRelocatePath(rawFrom)
  if (!normTarget || !normFrom) return null
  const sep = rawTo.includes('\\') && !rawTo.includes('/') ? '\\' : rawTo.includes('/') ? '/' : path.sep
  const trimTo =
    (rawTo.endsWith('\\') || rawTo.endsWith('/')) && !/^[a-zA-Z]:[\\/]$/.test(rawTo)
      ? rawTo.replace(/[\\/]+$/, '')
      : rawTo
  if (normTarget === normFrom) return trimTo
  const prefix = normFrom.endsWith('/') ? normFrom : normFrom + '/'
  if (!normTarget.startsWith(prefix)) return null
  const splitPreservingCaseSegments = (raw) => {
    let cleaned = String(raw == null ? '' : raw).trim()
    if (/^\\\\\?\\UNC\\/i.test(cleaned)) {
      cleaned = '//' + cleaned.slice(8)
    } else {
      cleaned = cleaned.replace(/^\\\\\?\\/, '')
    }
    return cleaned.split(/[\\/]+/).filter(Boolean)
  }
  const targetSegs = splitPreservingCaseSegments(rawTarget)
  const fromSegs = splitPreservingCaseSegments(rawFrom)
  const tailSegs = targetSegs.slice(fromSegs.length)
  if (tailSegs.length === 0) return trimTo
  const tail = tailSegs.join(sep)
  return trimTo.endsWith(sep) ? trimTo + tail : trimTo + sep + tail
}

/**
 * Determine the target workspace display title:
 * - Empty title -> new folder basename
 * - Exact folder rename whose old title matched the old folder basename -> follow new folder basename
 * - Custom user title (or nested child workspace) -> keep old title verbatim
 */
export function computeRelocatedTitle(workspace, fromPath, toPath, isExactMove) {
  const oldTitle = String((workspace && workspace.title) || '').trim()
  const oldLeaf = leafNameOf((workspace && workspace.path) || fromPath)
  const newLeaf = leafNameOf(toPath || (workspace && workspace.path))
  if (!oldTitle) return newLeaf
  if (isExactMove && oldLeaf && newLeaf && oldTitle.toLowerCase() === oldLeaf.toLowerCase()) {
    return newLeaf
  }
  return oldTitle
}

/**
 * Pure planner mapping registered workspaces against moved/renamed `{ from, to }`
 * pairs (or pre-flight `{ from, to: '' }` paths). Supports exact workspace root
 * moves and parent directory moves containing nested workspaces.
 */
export function planWorkspaceRelocations(workspaces, moves, options = {}) {
  const isHiddenPath = typeof options.isHiddenPath === 'function' ? options.isHiddenPath : () => false
  const pairs = (Array.isArray(moves) ? moves : [])
    .map((m) =>
      typeof m === 'string'
        ? { from: m.trim(), to: '' }
        : {
            from: String((m && m.from) || '').trim(),
            to: String((m && m.to) || '').trim(),
          },
    )
    .filter((m) => m.from && (!m.to || normalizeRelocatePath(m.from) !== normalizeRelocatePath(m.to)))
  if (pairs.length === 0) return []

  const planned = []
  const seenWsIds = new Set()
  for (const ws of Array.isArray(workspaces) ? workspaces : []) {
    if (!ws || typeof ws !== 'object' || !ws.path) continue
    if (isHiddenPath(ws.path)) continue
    const oldWorkspaceId = cleanId(ws.id || ws.workspaceId)
    if (!oldWorkspaceId || seenWsIds.has(oldWorkspaceId)) continue

    let bestPair = null
    let bestLen = -1
    for (const pair of pairs) {
      if (!isSameOrChildPath(ws.path, pair.from)) continue
      const len = normalizeRelocatePath(pair.from).length
      if (len > bestLen) {
        bestLen = len
        bestPair = pair
      }
    }
    if (!bestPair) continue

    const isExactMove = normalizeRelocatePath(ws.path) === normalizeRelocatePath(bestPair.from)
    const toPath = bestPair.to ? rewritePathPrefix(ws.path, bestPair.from, bestPair.to) : ''
    if (bestPair.to && (!toPath || normalizeRelocatePath(toPath) === normalizeRelocatePath(ws.path))) continue

    seenWsIds.add(oldWorkspaceId)
    planned.push({
      oldWorkspaceId,
      fromPath: ws.path,
      toPath: toPath || '',
      oldTitle: String(ws.title || '').trim(),
      newTitle: computeRelocatedTitle(ws, ws.path, toPath || ws.path, isExactMove),
      isExactMove,
      sessionIds: Array.isArray(ws.sessionIds) ? ws.sessionIds.slice() : [],
    })
  }

  // Deterministic order: shallowest paths first, then lexicographical.
  planned.sort((a, b) => {
    const depthDiff = normalizeRelocatePath(a.fromPath).length - normalizeRelocatePath(b.fromPath).length
    if (depthDiff !== 0) return depthDiff
    return normalizeRelocatePath(a.fromPath).localeCompare(normalizeRelocatePath(b.fromPath))
  })
  return planned
}

export function createWorkspaceRelocateService(deps = {}) {
  const dataDir = String(deps.dataDir || '')
  const lineagePath = dataDir ? path.join(dataDir, LINEAGE_FILE) : ''
  const workspaceViews = typeof deps.workspaceViews === 'function' ? deps.workspaceViews : () => []
  const workspaceRegistry = typeof deps.workspaceRegistry === 'function' ? deps.workspaceRegistry : () => null
  const workspaceController = typeof deps.workspaceController === 'function' ? deps.workspaceController : () => null
  const sessionController = typeof deps.sessionController === 'function' ? deps.sessionController : () => null
  const sessionPersistence = typeof deps.sessionPersistence === 'function' ? deps.sessionPersistence : () => null
  const sessionTransfer = typeof deps.sessionTransfer === 'function' ? deps.sessionTransfer : () => null
  const discoverSidechats = typeof deps.discoverSidechats === 'function' ? deps.discoverSidechats : async () => []
  const sessionTrash = deps.sessionTrash || null
  const supervisorStore = typeof deps.supervisorStore === 'function' ? deps.supervisorStore : () => null
  const archivedSessionIds = typeof deps.archivedSessionIds === 'function' ? deps.archivedSessionIds : () => []
  const pinnedSessionIds = typeof deps.pinnedSessionIds === 'function' ? deps.pinnedSessionIds : () => []
  const isHiddenPath = typeof deps.isHiddenPath === 'function' ? deps.isHiddenPath : () => false
  const isHiddenSession = typeof deps.isHiddenSession === 'function' ? deps.isHiddenSession : () => false
  const onWorkspaceStateChanged =
    typeof deps.onWorkspaceStateChanged === 'function' ? deps.onWorkspaceStateChanged : () => {}
  const onWorkspaceRelocated = typeof deps.onWorkspaceRelocated === 'function' ? deps.onWorkspaceRelocated : () => {}
  const onLog = typeof deps.onLog === 'function' ? deps.onLog : () => {}
  const statDir =
    typeof deps.statDir === 'function'
      ? deps.statDir
      : async (target) => {
          try {
            const st = await fsp.stat(target)
            return Boolean(st && typeof st.isDirectory === 'function' && st.isDirectory())
          } catch {
            return false
          }
        }
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now()

  const jobs = new Map()
  const promises = new Map()
  let lineageLoaded = false
  const lineage = new Map() // `${targetSessionId}::${sourceWorkspaceKey}` -> entry

  function normalizeLineageEntry(raw) {
    if (!raw || typeof raw !== 'object') return null
    const targetSessionId = cleanId(raw.targetSessionId)
    const sourceSessionId = cleanId(raw.sourceSessionId)
    const sourceWorkspacePath = String(raw.sourceWorkspacePath || '')
    const sourceWorkspaceKey = String(raw.sourceWorkspaceKey || normalizeRelocatePath(sourceWorkspacePath))
    const targetWorkspacePath = String(raw.targetWorkspacePath || '')
    const targetWorkspaceKey = String(raw.targetWorkspaceKey || normalizeRelocatePath(targetWorkspacePath))
    const targetTreeDigest = String(raw.targetTreeDigest || '')
    if (!targetSessionId || !sourceSessionId || !sourceWorkspaceKey || !targetTreeDigest) return null
    const childIdMap = {}
    if (raw.childIdMap && typeof raw.childIdMap === 'object') {
      for (const [k, v] of Object.entries(raw.childIdMap)) {
        const ck = cleanId(k)
        const cv = cleanId(v)
        if (ck && cv) childIdMap[ck] = cv
      }
    }
    return {
      targetSessionId,
      sourceSessionId,
      sourceWorkspacePath,
      sourceWorkspaceKey,
      targetWorkspacePath,
      targetWorkspaceKey,
      sourceTreeDigest: String(raw.sourceTreeDigest || ''),
      targetTreeDigest,
      sourceChildIds: uniqueIds(raw.sourceChildIds),
      targetChildIds: uniqueIds(raw.targetChildIds),
      ...(Object.keys(childIdMap).length > 0 ? { childIdMap } : {}),
      updatedAt: Number.isFinite(Number(raw.updatedAt)) && Number(raw.updatedAt) > 0 ? Number(raw.updatedAt) : now(),
    }
  }

  function loadLineageSync() {
    if (lineageLoaded) return
    lineageLoaded = true
    if (!lineagePath) return
    try {
      const raw = fs.readFileSync(lineagePath, 'utf8')
      const parsed = JSON.parse(raw)
      const list = Array.isArray(parsed && parsed.entries) ? parsed.entries : Array.isArray(parsed) ? parsed : []
      for (const item of list) {
        const entry = normalizeLineageEntry(item)
        if (!entry) continue
        lineage.set(lineageKey(entry.targetSessionId, entry.sourceWorkspaceKey), entry)
      }
    } catch {
      /* no lineage file yet */
    }
  }

  function trimLineageMap() {
    if (lineage.size <= MAX_LINEAGE_ENTRIES) return
    const entries = Array.from(lineage.entries()).sort((a, b) => (a[1].updatedAt || 0) - (b[1].updatedAt || 0))
    const overflow = lineage.size - MAX_LINEAGE_ENTRIES
    for (let i = 0; i < overflow; i += 1) {
      lineage.delete(entries[i][0])
    }
  }

  function recordLineageEntry(raw) {
    loadLineageSync()
    const entry = normalizeLineageEntry(raw)
    if (!entry) return ''
    const key = lineageKey(entry.targetSessionId, entry.sourceWorkspaceKey)
    lineage.delete(key)
    lineage.set(key, entry)
    trimLineageMap()
    return key
  }

  function removeLineageKey(key) {
    if (!key) return false
    loadLineageSync()
    return lineage.delete(key)
  }

  async function persistLineage() {
    if (!lineagePath) return
    loadLineageSync()
    trimLineageMap()
    await atomicWriteJson(lineagePath, { version: 1, entries: Array.from(lineage.values()) })
  }

  async function discoverDescendantsForFingerprint(sid) {
    const transfer = sessionTransfer()
    if (transfer && typeof transfer.discoverDescendantIds === 'function') {
      try {
        return (await transfer.discoverDescendantIds(sid)) || []
      } catch {
        return []
      }
    }
    return []
  }

  function buildTrashEntryMap() {
    const map = new Map()
    if (!sessionTrash || typeof sessionTrash.list !== 'function') return map
    try {
      const res = sessionTrash.list()
      const list = Array.isArray(res && res.entries) ? res.entries : []
      for (const entry of list) {
        const sid = cleanId(entry && entry.sessionId)
        if (sid && !map.has(sid)) map.set(sid, entry)
      }
    } catch {
      /* best effort */
    }
    return map
  }

  /**
   * Determine whether a session currently moving to `toPath` can be restored
   * directly from its original copy in Session Recycle Bin without re-cloning.
   * Requires:
   * 1. Matching relocation lineage pointing back to `toPath`;
   * 2. Original session is still present in Session Recycle Bin;
   * 3. Original session log is readable, non-empty, matches `toPath` cwd, and
   *    matches its recorded `sourceTreeDigest`;
   * 4. Current migrated session (root events + descendant subagents) is strictly
   *    unchanged (`curFp.treeDigest === entry.targetTreeDigest`).
   */
  async function checkTrashRestoreCandidate(curSession, toPath, ctx = {}) {
    loadLineageSync()
    const sid = cleanId(curSession && curSession.sessionId)
    const targetKey = normalizeRelocatePath(toPath)
    if (!sid || !targetKey) return { canRestore: false, reason: 'missing-target' }

    const entry = lineage.get(lineageKey(sid, targetKey))
    if (!entry) return { canRestore: false, reason: 'no-lineage' }

    const trashById = ctx.trashById || buildTrashEntryMap()
    const trashEntry = trashById.get(entry.sourceSessionId) || null
    if (!trashEntry) return { canRestore: false, reason: 'trash-missing' }

    const persistence = sessionPersistence()
    if (!persistence || typeof persistence.open !== 'function') {
      return { canRestore: false, reason: 'persistence-unavailable' }
    }

    const flushTracker = ctx.flushTracker || { flushed: false }
    const discoverFn =
      typeof ctx.discoverDescendants === 'function' ? ctx.discoverDescendants : discoverDescendantsForFingerprint
    const oldFp = await computeSessionTreeFingerprint(entry.sourceSessionId, {
      persistence,
      discoverDescendants: discoverFn,
      hintChildIds: uniqueIds((trashEntry.childSessionIds || []).concat(entry.sourceChildIds || [])),
      flushTracker,
    })
    if (!oldFp || oldFp.rootEventCount === 0) {
      return { canRestore: false, reason: 'source-unreadable' }
    }
    if (normalizeRelocatePath(oldFp.cwd) !== targetKey) {
      return { canRestore: false, reason: 'source-cwd-mismatch' }
    }
    if (entry.sourceTreeDigest && oldFp.treeDigest !== entry.sourceTreeDigest) {
      return { canRestore: false, reason: 'source-modified' }
    }

    const curFp = await computeSessionTreeFingerprint(sid, {
      persistence,
      discoverDescendants: discoverFn,
      hintChildIds: entry.targetChildIds || [],
      flushTracker,
    })
    if (!curFp || curFp.rootEventCount === 0) {
      return { canRestore: false, reason: 'current-unreadable' }
    }
    if (curFp.treeDigest !== entry.targetTreeDigest) {
      return { canRestore: false, reason: 'session-modified' }
    }

    return {
      canRestore: true,
      restoreSessionId: entry.sourceSessionId,
      lineageEntry: entry,
      trashEntry,
      curFp,
      oldFp,
    }
  }

  async function syncRestoredSessionFlags(sessionId, { wasArchived, wasPinned }) {
    const wsCtrl = workspaceController()
    if (!wsCtrl || !sessionId) return
    if (wasArchived) {
      if (typeof wsCtrl.archiveSession === 'function') {
        try {
          const res = await wsCtrl.archiveSession({ sessionId })
          if (res && Array.isArray(res.archivedSessionIds)) {
            onWorkspaceStateChanged({ archivedSessionIds: res.archivedSessionIds })
          }
        } catch {
          /* best effort */
        }
      }
    } else if (typeof wsCtrl.unarchiveSession === 'function') {
      try {
        const res = await wsCtrl.unarchiveSession({ sessionId })
        if (res && Array.isArray(res.archivedSessionIds)) {
          onWorkspaceStateChanged({ archivedSessionIds: res.archivedSessionIds })
        }
      } catch {
        /* best effort */
      }
    }
    if (wasPinned) {
      if (typeof wsCtrl.pinSession === 'function') {
        try {
          const res = await wsCtrl.pinSession({ sessionId })
          if (res && Array.isArray(res.pinnedSessionIds)) {
            onWorkspaceStateChanged({ pinnedSessionIds: res.pinnedSessionIds })
          }
        } catch {
          /* best effort */
        }
      }
    } else if (typeof wsCtrl.unpinSession === 'function') {
      try {
        const res = await wsCtrl.unpinSession({ sessionId })
        if (res && Array.isArray(res.pinnedSessionIds)) {
          onWorkspaceStateChanged({ pinnedSessionIds: res.pinnedSessionIds })
        }
      } catch {
        /* best effort */
      }
    }
  }

  function snapshot(job) {
    if (!job) return null
    return {
      jobId: job.jobId,
      kind: job.kind,
      label: job.label,
      status: job.status,
      phase: job.phase,
      totalItems: job.totalItems,
      completedItems: job.completedItems,
      totalWorkspaces: job.totalWorkspaces,
      completedWorkspaces: job.completedWorkspaces,
      currentName: job.currentName,
      detailText: job.detailText,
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

  async function listOrdinarySessionsByWorkspace(views) {
    const ctrl = sessionController()
    let rawItems = []
    if (ctrl && typeof ctrl.list === 'function') {
      try {
        const res = await ctrl.list({}, makeTimeoutSignal(12000))
        rawItems = Array.isArray(res && res.items) ? res.items : []
      } catch {
        rawItems = []
      }
    }
    const memberIds = new Set()
    for (const ws of Array.isArray(views) ? views : []) {
      for (const sid of Array.isArray(ws && ws.sessionIds) ? ws.sessionIds : []) {
        const cleanSid = cleanId(sid)
        if (cleanSid) memberIds.add(cleanSid)
      }
    }
    const annotatedItems = []
    const allById = new Map()
    const childrenByParent = new Map()
    for (const row of rawItems) {
      const sid = cleanId(row && row.sessionId)
      if (!sid) continue
      const annotatedRow =
        row.workspaceMember === true || memberIds.has(sid)
          ? Object.assign({}, row, { workspaceMember: true })
          : Object.assign({}, row)
      annotatedItems.push(annotatedRow)
      allById.set(sid, annotatedRow)
      const pid = cleanId(annotatedRow.parentSessionId)
      if (pid && isSubagentSession(annotatedRow)) {
        if (!childrenByParent.has(pid)) childrenByParent.set(pid, [])
        childrenByParent.get(pid).push(sid)
      }
    }
    const hiddenRootIds = new Set()
    for (const row of annotatedItems) {
      const sid = cleanId(row && row.sessionId)
      if (!sid) continue
      if (
        (sessionTrash && typeof sessionTrash.isHidden === 'function' && sessionTrash.isHidden(sid)) ||
        isHiddenSession(sid)
      ) {
        hiddenRootIds.add(sid)
      }
    }
    // Also hide any subagent descendants spawned by a hidden/Sidechat session.
    const hiddenAllIds = new Set(hiddenRootIds)
    const queue = Array.from(hiddenRootIds)
    while (queue.length > 0) {
      const cur = queue.pop()
      for (const childId of childrenByParent.get(cur) || []) {
        if (!hiddenAllIds.has(childId)) {
          hiddenAllIds.add(childId)
          queue.push(childId)
        }
      }
    }
    const isHiddenAny = (sid) =>
      Boolean(
        sid &&
        (hiddenAllIds.has(sid) ||
          (sessionTrash && typeof sessionTrash.isHidden === 'function' && sessionTrash.isHidden(sid)) ||
          isHiddenSession(sid)),
      )
    const visibleRows = annotatedItems.filter((row) => row && row.sessionId && !isHiddenAny(row.sessionId))
    const normalizedViews = views.map((ws) => ({
      id: cleanId(ws.id || ws.workspaceId),
      path: ws.path,
      title: ws.title || '',
      sessionIds: Array.isArray(ws.sessionIds) ? ws.sessionIds.filter((sid) => !isHiddenAny(sid)) : [],
    }))
    const grouped = groupSessionsByWorkspace(normalizedViews, visibleRows)
    return { groups: grouped.groups, visibleRows, allById, childrenByParent }
  }

  /**
   * Resolve busy status across all candidate root sessions and their live
   * descendant subagents using the single in-memory session index + bounded
   * parallel `isSessionBusy()` probes (zero extra `sessionController.list()`
   * calls and zero `.jsonl.zstd` disk decompression).
   */
  async function resolveBusyRootSet(rootRows, { allById, childrenByParent }) {
    const busyRoots = new Set()
    const transfer = sessionTransfer()
    const canProbeState = Boolean(transfer && typeof transfer.isSessionBusy === 'function')
    const treeByRoot = new Map()
    const idsToProbe = new Set()

    for (const row of rootRows) {
      const sid = cleanId(row && row.sessionId)
      if (!sid) continue
      const children = collectDescendantsFromIndex(sid, allById, childrenByParent)
      const treeIdSet = new Set([sid].concat(children))
      try {
        const scList = (await discoverSidechats(Array.from(treeIdSet))) || []
        for (const sc of Array.isArray(scList) ? scList : []) {
          const scId = cleanId(typeof sc === 'string' ? sc : sc && sc.sessionId)
          if (!scId || treeIdSet.has(scId)) continue
          treeIdSet.add(scId)
          for (const scChild of collectDescendantsFromIndex(scId, allById, childrenByParent)) {
            if (scChild) treeIdSet.add(scChild)
          }
        }
      } catch {
        /* best effort sidechat busy discovery */
      }
      const treeIds = Array.from(treeIdSet)
      let alreadyRunning = row.running === true
      if (!alreadyRunning) {
        for (const tid of treeIds) {
          if (tid === sid) continue
          const descRow = allById && allById.get(tid)
          if (descRow && descRow.running === true) {
            alreadyRunning = true
            break
          }
        }
      }
      if (alreadyRunning) {
        busyRoots.add(sid)
        continue
      }
      treeByRoot.set(sid, treeIds)
      if (canProbeState) {
        for (const tid of treeIds) idsToProbe.add(tid)
      }
    }

    if (canProbeState && idsToProbe.size > 0) {
      const probeList = Array.from(idsToProbe)
      const probeBusy = new Set()
      await mapConcurrent(probeList, INSPECT_CONCURRENCY, async (tid) => {
        try {
          if (await transfer.isSessionBusy(tid)) probeBusy.add(tid)
        } catch {
          /* best effort */
        }
      })
      for (const [rootId, treeIds] of treeByRoot.entries()) {
        if (treeIds.some((tid) => probeBusy.has(tid))) {
          busyRoots.add(rootId)
        }
      }
    }

    return busyRoots
  }

  /**
   * Internal inspect returning both the JSON-safe public payload and the live
   * session index so `executeJob` avoids re-listing sessions.
   */
  async function inspectInternal(input = {}) {
    const rawMoves = Array.isArray(input.moves)
      ? input.moves
      : Array.isArray(input.paths)
        ? input.paths.map((p) => ({ from: p, to: '' }))
        : []
    const busyOnly = input && input.busyOnly === true
    const views = Array.isArray(workspaceViews()) ? workspaceViews() : []
    const plans = planWorkspaceRelocations(views, rawMoves, { isHiddenPath })
    if (plans.length === 0) {
      return {
        allById: new Map(),
        childrenByParent: new Map(),
        result: {
          ok: true,
          workspaces: [],
          totalWorkspaces: 0,
          totalSessions: 0,
          restorableSessions: 0,
          archivedSessions: 0,
          blankSessions: 0,
          busySessions: 0,
          hasBusy: false,
          blockedReason: null,
        },
      }
    }

    const { groups, allById, childrenByParent } = await listOrdinarySessionsByWorkspace(views)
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

    const ordinaryByPlan = plans.map((plan) => {
      const wsRows = groups.get(plan.oldWorkspaceId) || []
      return wsRows.filter((row) => row && row.sessionId && !isSubagentSession(row))
    })
    const allOrdinaryRows = []
    for (const rows of ordinaryByPlan) {
      for (const row of rows) allOrdinaryRows.push(row)
    }

    const busyRoots = await resolveBusyRootSet(allOrdinaryRows, { allById, childrenByParent })

    const inspectFlushTracker = { flushed: false }
    const trashById = busyOnly ? new Map() : buildTrashEntryMap()
    const discoverFromIndex = (sid) => collectDescendantsFromIndex(sid, allById, childrenByParent)

    const inspected = []
    let totalSessions = 0
    let restorableSessions = 0
    let archivedSessions = 0
    let blankSessions = 0
    let busySessions = 0

    for (let pIdx = 0; pIdx < plans.length; pIdx += 1) {
      const plan = plans[pIdx]
      const ordinaryRows = ordinaryByPlan[pIdx]
      const migratable = []
      const busyList = []
      let wsRestorable = 0
      let wsArchived = 0
      let wsBlank = 0

      for (const row of ordinaryRows) {
        const sid = cleanId(row.sessionId)
        const title =
          readProjectionTitle(row.projections && row.projections.values) ||
          (typeof row.title === 'string' && row.title.trim()) ||
          sid.slice(0, 12)
        const wasArchived = archivedSet.has(sid)
        const wasPinned = pinnedSet.has(sid)
        const busy = busyRoots.has(sid)
        if (busy) {
          busyList.push({ sessionId: sid, title })
        }
        if (row.blank === true && !busy) {
          wsBlank += 1
          continue
        }
        if (wasArchived) wsArchived += 1
        migratable.push({
          sessionId: sid,
          title,
          wasArchived,
          wasPinned,
          canRestoreFromTrash: false,
          restoreSessionId: null,
          sourceWorkspaceId: plan.oldWorkspaceId,
          sourceWorkspacePath: plan.fromPath,
        })
      }

      if (!busyOnly && plan.toPath && migratable.length > 0 && trashById.size > 0) {
        const candidates = await mapConcurrent(migratable, INSPECT_CONCURRENCY, async (item) => {
          if (busyRoots.has(item.sessionId)) return { canRestore: false }
          return checkTrashRestoreCandidate(item, plan.toPath, {
            flushTracker: inspectFlushTracker,
            trashById,
            discoverDescendants: discoverFromIndex,
          })
        })
        const claimedRestoreIds = new Set()
        for (let i = 0; i < migratable.length; i += 1) {
          const cand = candidates[i]
          if (cand && cand.canRestore && cand.restoreSessionId && !claimedRestoreIds.has(cand.restoreSessionId)) {
            claimedRestoreIds.add(cand.restoreSessionId)
            migratable[i].canRestoreFromTrash = true
            migratable[i].restoreSessionId = cand.restoreSessionId
            wsRestorable += 1
          }
        }
      }

      totalSessions += migratable.length
      restorableSessions += wsRestorable
      archivedSessions += wsArchived
      blankSessions += wsBlank
      busySessions += busyList.length

      inspected.push({
        oldWorkspaceId: plan.oldWorkspaceId,
        fromPath: plan.fromPath,
        toPath: plan.toPath,
        oldTitle: plan.oldTitle,
        newTitle: plan.newTitle,
        isExactMove: plan.isExactMove,
        sessionCount: migratable.length,
        restorableCount: wsRestorable,
        activeSessionCount: Math.max(0, migratable.length - wsArchived),
        archivedCount: wsArchived,
        blankCount: wsBlank,
        busyCount: busyList.length,
        busySessions: busyList,
        sessions: migratable,
      })
    }

    const busyNames = inspected.filter((w) => w.busyCount > 0).map((w) => w.oldTitle || leafNameOf(w.fromPath))
    const hasBusy = busySessions > 0
    const blockedReason = hasBusy
      ? `工作区「${busyNames.join('、')}」存在 ${busySessions} 个正在运行或等待审批的会话，禁止迁移工作区，请先停止会话后再操作`
      : null

    return {
      allById,
      childrenByParent,
      result: {
        ok: true,
        workspaces: inspected,
        totalWorkspaces: inspected.length,
        totalSessions,
        restorableSessions,
        archivedSessions,
        blankSessions,
        busySessions,
        hasBusy,
        blockedReason,
      },
    }
  }

  /**
   * Inspect which registered workspaces are affected by `moves` or `paths`,
   * counting ordinary active + archived sessions and checking busy/running state
   * across every root session and descendant subagent.
   */
  async function inspect(input = {}) {
    const out = await inspectInternal(input)
    return out.result
  }

  async function findExistingWorkspaceAtPath(registry, targetPath) {
    const wantedKey = normalizeRelocatePath(targetPath)
    if (!wantedKey || !registry) return null
    if (typeof registry.resolveByPath === 'function') {
      try {
        const hit = await registry.resolveByPath(targetPath)
        const id = cleanId(hit && (hit.id || hit.workspaceId))
        const hitPath = readWorkspacePath(hit, registry)
        if (id && hitPath && normalizeRelocatePath(hitPath) === wantedKey) {
          return { id, path: hitPath, title: hit.title || '', entity: hit }
        }
      } catch {
        /* fall through */
      }
    }
    if (typeof registry.list === 'function') {
      try {
        const list = registry.list() || []
        const hit = list.find((w) => {
          const p = readWorkspacePath(w, registry)
          return Boolean(p && normalizeRelocatePath(p) === wantedKey)
        })
        const id = cleanId(hit && (hit.id || hit.workspaceId))
        const hitPath = readWorkspacePath(hit, registry)
        if (id) return { id, path: hitPath, title: hit.title || '', entity: hit }
      } catch {
        /* ignore */
      }
    }
    return null
  }

  async function rollbackCompletedWorkspaces(completedRecords) {
    const registry = workspaceRegistry()
    const rollback = {
      attempted: 0,
      reverted: 0,
      failed: [],
      revertedTargetIds: [],
      restoredWorkspaces: [],
      rolledBackRecords: [],
    }
    let lineageChanged = false
    for (const rec of (completedRecords || []).slice().reverse()) {
      rollback.attempted += 1
      try {
        // 1. Trash any sessions newly cloned by sessionTransfer.
        const movedList = Array.isArray(rec.movedSessions) ? rec.movedSessions : []
        const restoredList = Array.isArray(rec.restoredSessions) ? rec.restoredSessions : []
        const sourceIds = movedList.map((m) => cleanId(m.originalSessionId)).filter(Boolean)
        const createdSessionIds = movedList.map((m) => cleanId(m.targetSessionId)).filter(Boolean)
        const restoredCurrentIds = restoredList.map((r) => cleanId(r.currentSessionId)).filter(Boolean)
        const revSessionMap = {}
        for (const m of movedList) {
          if (!m || !m.originalSessionId || !m.targetSessionId) continue
          revSessionMap[m.targetSessionId] = m.originalSessionId
          const srcKids = Array.isArray(m.sourceChildSessionIds) ? m.sourceChildSessionIds : []
          const dstKids = Array.isArray(m.childSessionIds) ? m.childSessionIds : []
          const n = Math.min(srcKids.length, dstKids.length)
          for (let i = 0; i < n; i += 1) {
            if (dstKids[i] && srcKids[i]) revSessionMap[dstKids[i]] = srcKids[i]
          }
        }
        for (const r of restoredList) {
          if (!r || !r.currentSessionId || !r.restoredSessionId) continue
          revSessionMap[r.restoredSessionId] = r.currentSessionId
          if (r.childIdMap && typeof r.childIdMap === 'object') {
            for (const [curKid, resKid] of Object.entries(r.childIdMap)) {
              if (resKid && curKid) revSessionMap[resKid] = curKid
            }
          } else {
            const curKids = Array.isArray(r.currentChildIds) ? r.currentChildIds : []
            const resKids = Array.isArray(r.restoredChildIds) ? r.restoredChildIds : []
            if (curKids.length <= 1 && curKids[0] && resKids[0]) {
              revSessionMap[resKids[0]] = curKids[0]
            }
          }
        }

        if (createdSessionIds.length > 0 && sessionTrash && typeof sessionTrash.trashSessions === 'function') {
          await sessionTrash
            .trashSessions(
              movedList.map((m) => ({
                sessionId: m.targetSessionId,
                title: m.title || m.targetSessionId.slice(0, 12),
                workspaceId: rec.newWorkspaceId,
                workspacePath: rec.toPath,
                childSessionIds: Array.isArray(m.childSessionIds) ? m.childSessionIds : [],
                skipDiscoverDescendants: true,
                reason: 'workspace-relocate-rollback',
              })),
              { skipRunningGuard: true, reason: 'workspace-relocate-rollback' },
            )
            .catch(() => {})
        }

        // 2. Re-trash any original sessions that were fast-restored out of Recycle Bin.
        if (restoredList.length > 0 && sessionTrash && typeof sessionTrash.trashSessions === 'function') {
          await sessionTrash
            .trashSessions(
              restoredList.map((r) => ({
                sessionId: r.restoredSessionId,
                title: r.title || r.restoredSessionId.slice(0, 12),
                workspaceId: rec.newWorkspaceId,
                workspacePath: rec.toPath,
                wasArchived: r.origTrashWasArchived === true,
                wasPinned: r.origTrashWasPinned === true,
                childSessionIds: Array.isArray(r.restoredChildIds) ? r.restoredChildIds : [],
                skipDiscoverDescendants: true,
                reason: 'move-source',
              })),
              { skipRunningGuard: true, reason: 'move-source' },
            )
            .catch(() => {})
        }

        for (const m of movedList) {
          if (m && m.forwardLineageKey && removeLineageKey(m.forwardLineageKey)) {
            lineageChanged = true
          }
        }
        for (const r of restoredList) {
          if (r && r.reverseLineageKey && removeLineageKey(r.reverseLineageKey)) {
            lineageChanged = true
          }
        }

        const allRestoreBackIds = sourceIds.concat(restoredCurrentIds)
        if (rec.deletedOldWorkspace && registry && typeof registry.create === 'function') {
          const recreated = await registry.create(rec.fromPath, rec.oldTitle || undefined).catch(() => null)
          const recreatedId = cleanId(recreated && (recreated.id || recreated.workspaceId))
          if (recreatedId) {
            rollback.restoredWorkspaces.push({
              workspaceId: recreatedId,
              path: readWorkspacePath(recreated, registry) || rec.fromPath,
              title: (recreated && recreated.title) || rec.oldTitle || '',
              sessionIds: allRestoreBackIds,
            })
          }
        }
        if (allRestoreBackIds.length > 0 && sessionTrash && typeof sessionTrash.restoreSessions === 'function') {
          await sessionTrash.restoreSessions(allRestoreBackIds).catch(() => {})
        }
        for (const r of restoredList) {
          if (r && r.currentSessionId) {
            await syncRestoredSessionFlags(r.currentSessionId, {
              wasArchived: r.archived === true,
              wasPinned: r.pinned === true,
            })
          }
        }
        if (rec.createdTarget && rec.newWorkspaceId && registry && typeof registry.delete === 'function') {
          await registry.delete(rec.newWorkspaceId).catch(() => {})
          rollback.revertedTargetIds.push(rec.newWorkspaceId)
        }
        if (rec.fromPath && rec.toPath) {
          rollback.rolledBackRecords.push({
            fromPath: rec.fromPath,
            toPath: rec.toPath,
            oldWorkspaceId: rec.oldWorkspaceId || '',
            newWorkspaceId: rec.newWorkspaceId || '',
            restoredSessionMap: revSessionMap,
          })
        }
        rollback.reverted += 1
      } catch (error) {
        rollback.failed.push({ workspaceId: rec.oldWorkspaceId, error: errorText(error) })
      }
    }
    if (lineageChanged) {
      await persistLineage().catch(() => {})
    }
    return rollback
  }

  async function executeJob(job, rawMoves) {
    const signal = job.abortController.signal
    const completedRecords = []
    let activeRecord = null
    const relocated = []
    const failed = []
    const sessionIdMap = {}
    const workspaceIdMap = {}
    const allSidechatRemaps = []

    try {
      job.phase = 'scanning'
      job.detailText = '正在检查受影响的工作区与会话…'
      const inspectMeta = await inspectInternal({ moves: rawMoves, busyOnly: true })
      const inspected = inspectMeta.result
      const discoverFromJobIndex = (sid) =>
        collectDescendantsFromIndex(sid, inspectMeta.allById, inspectMeta.childrenByParent)
      if (signal.aborted || job.cancelRequested) throw createAbortError()

      if (inspected.totalWorkspaces === 0) {
        job.status = 'done'
        job.phase = 'done'
        job.finishedAt = now()
        job.detailText = '未涉及已注册工作区'
        job.result = { ok: true, relocated: [], failed: [], sessionIdMap, workspaceIdMap }
        return
      }

      if (inspected.hasBusy) {
        job.status = 'blocked'
        job.phase = 'done'
        job.error = inspected.blockedReason
        job.detailText = inspected.blockedReason
        job.finishedAt = now()
        job.result = {
          ok: false,
          blocked: true,
          reason: 'busy',
          error: inspected.blockedReason,
          busyWorkspaces: inspected.workspaces.filter((w) => w.busyCount > 0),
          relocated: [],
          failed: [],
          sessionIdMap,
          workspaceIdMap,
        }
        onLog({
          event: 'workspace-relocate-blocked-busy',
          workspaces: inspected.totalWorkspaces,
          busySessions: inspected.busySessions,
        })
        return
      }

      const registry = workspaceRegistry()
      if (!registry || typeof registry.create !== 'function') {
        throw new Error('workspaceRegistry 服务不可用')
      }

      job.totalWorkspaces = inspected.totalWorkspaces
      job.totalItems = Math.max(1, inspected.totalWorkspaces + inspected.totalSessions)
      job.phase = 'processing'

      const jobFlushTracker = { flushed: false }

      for (const ws of inspected.workspaces) {
        if (signal.aborted || job.cancelRequested) throw createAbortError()
        const wsLabel = ws.newTitle || leafNameOf(ws.toPath) || ws.oldTitle || ws.oldWorkspaceId
        job.currentName = wsLabel
        job.detailText =
          ws.sessionCount > 0
            ? `正在迁移工作区「${wsLabel}」（${ws.sessionCount} 个会话）…`
            : `正在同步工作区「${wsLabel}」路径…`

        if (!ws.toPath || !(await statDir(ws.toPath))) {
          failed.push({
            oldWorkspaceId: ws.oldWorkspaceId,
            fromPath: ws.fromPath,
            toPath: ws.toPath,
            error: '目标目录不存在，已保留原工作区',
          })
          job.completedWorkspaces += 1
          job.completedItems += 1 + ws.sessionCount
          continue
        }

        let targetWs = await findExistingWorkspaceAtPath(registry, ws.toPath)
        let createdTarget = false
        if (!targetWs) {
          const created = await registry.create(ws.toPath, ws.newTitle || undefined)
          const createdId = cleanId(created && (created.id || created.workspaceId))
          if (!createdId) {
            failed.push({
              oldWorkspaceId: ws.oldWorkspaceId,
              fromPath: ws.fromPath,
              toPath: ws.toPath,
              error: '无法在新路径创建工作区',
            })
            job.completedWorkspaces += 1
            job.completedItems += 1 + ws.sessionCount
            continue
          }
          targetWs = {
            id: createdId,
            path: readWorkspacePath(created, registry) || ws.toPath,
            title: (created && created.title) || ws.newTitle,
            entity: created,
          }
          createdTarget = true
        }

        const newWorkspaceId = targetWs.id
        const record = {
          oldWorkspaceId: ws.oldWorkspaceId,
          newWorkspaceId,
          fromPath: ws.fromPath,
          toPath: targetWs.path || ws.toPath,
          oldTitle: ws.oldTitle,
          newTitle: targetWs.title || ws.newTitle,
          createdTarget,
          deletedOldWorkspace: false,
          movedSessions: [],
          restoredSessions: [],
        }
        activeRecord = record

        let transferFailed = []
        let transferBusySkipped = []
        let lineageDirty = false
        const baseCompletedItems = job.completedItems

        if (ws.sessions.length > 0) {
          // Partition sessions right before execution: unchanged sessions with an intact
          // Recycle Bin original at `record.toPath` restore directly; everything else clones.
          const trashById = buildTrashEntryMap()
          const claimedRestoreIds = new Set()
          const restoreCandidates = []
          const cloneQueue = []

          const checkedCandidates =
            sessionTrash && typeof sessionTrash.restoreSessions === 'function' && trashById.size > 0
              ? await mapConcurrent(ws.sessions, INSPECT_CONCURRENCY, (s) =>
                  checkTrashRestoreCandidate(s, record.toPath, {
                    flushTracker: jobFlushTracker,
                    trashById,
                    discoverDescendants: discoverFromJobIndex,
                  }),
                )
              : ws.sessions.map(() => ({ canRestore: false }))

          for (let i = 0; i < ws.sessions.length; i += 1) {
            const s = ws.sessions[i]
            const cand = checkedCandidates[i]
            if (cand && cand.canRestore && cand.restoreSessionId && !claimedRestoreIds.has(cand.restoreSessionId)) {
              claimedRestoreIds.add(cand.restoreSessionId)
              restoreCandidates.push(Object.assign({ session: s }, cand))
            } else {
              cloneQueue.push(s)
            }
          }

          // Phase A: Direct Recycle Bin fast-restore for unchanged sessions.
          for (const cand of restoreCandidates) {
            if (signal.aborted || job.cancelRequested) {
              if (record.restoredSessions.length > 0 || createdTarget) {
                completedRecords.push(record)
              }
              throw createAbortError()
            }
            const s = cand.session
            job.currentName = s.title || cand.restoreSessionId.slice(0, 12)
            job.detailText = `正在从回收站恢复「${wsLabel}」原会话…`

            let restoredOk = false
            try {
              const restoreRes = await sessionTrash.restoreSessions([cand.restoreSessionId])
              restoredOk = Boolean(
                restoreRes &&
                Array.isArray(restoreRes.restored) &&
                restoreRes.restored.some((e) => e && e.sessionId === cand.restoreSessionId),
              )
            } catch {
              restoredOk = false
            }

            if (!restoredOk) {
              // Seamless fallback: if Recycle Bin restore fails, re-clone via sessionTransfer.
              cloneQueue.push(s)
              continue
            }

            if (targetWs.entity && typeof targetWs.entity.attachSession === 'function') {
              const attachedAlready =
                Array.isArray(targetWs.entity.sessionIds) && targetWs.entity.sessionIds.includes(cand.restoreSessionId)
              if (!attachedAlready) {
                await targetWs.entity.attachSession(cand.restoreSessionId).catch(() => {})
              }
            }

            await syncRestoredSessionFlags(cand.restoreSessionId, {
              wasArchived: s.wasArchived === true,
              wasPinned: s.wasPinned === true,
            })

            if (typeof sessionTrash.trashSessions === 'function') {
              await sessionTrash
                .trashSessions(
                  [
                    {
                      sessionId: s.sessionId,
                      title: s.title || s.sessionId.slice(0, 12),
                      workspaceId: ws.oldWorkspaceId,
                      workspacePath: ws.fromPath,
                      wasPinned: s.wasPinned === true,
                      wasArchived: s.wasArchived === true,
                      childSessionIds: Array.isArray(cand.curFp && cand.curFp.childIds) ? cand.curFp.childIds : [],
                      skipDiscoverDescendants: true,
                      reason: 'relocate-undo-replaced',
                    },
                  ],
                  { skipRunningGuard: true, reason: 'relocate-undo-replaced' },
                )
                .catch(() => {})
            }

            const priorEntry = cand.lineageEntry || null
            const revChildIdMap = {}
            if (priorEntry && priorEntry.childIdMap && typeof priorEntry.childIdMap === 'object') {
              for (const [targetKid, sourceKid] of Object.entries(priorEntry.childIdMap)) {
                if (targetKid && sourceKid) revChildIdMap[targetKid] = sourceKid
              }
            } else {
              const curKids = (cand.curFp && cand.curFp.childIds) || []
              const oldKids = (cand.oldFp && cand.oldFp.childIds) || []
              if (curKids.length === 1 && oldKids.length === 1 && curKids[0] && oldKids[0]) {
                revChildIdMap[curKids[0]] = oldKids[0]
              }
            }
            const pairedCurKids = Object.keys(revChildIdMap)
            const pairedResKids = pairedCurKids.map((k) => revChildIdMap[k])
            const reverseLineageKey = recordLineageEntry({
              targetSessionId: cand.restoreSessionId,
              sourceSessionId: s.sessionId,
              sourceWorkspacePath: ws.fromPath,
              sourceWorkspaceKey: normalizeRelocatePath(ws.fromPath),
              targetWorkspacePath: record.toPath,
              targetWorkspaceKey: normalizeRelocatePath(record.toPath),
              sourceTreeDigest: cand.curFp.treeDigest,
              targetTreeDigest: cand.oldFp.treeDigest,
              sourceChildIds: pairedCurKids.length > 0 ? pairedCurKids : cand.curFp.childIds || [],
              targetChildIds: pairedResKids.length > 0 ? pairedResKids : cand.oldFp.childIds || [],
              ...(pairedCurKids.length > 0 ? { childIdMap: revChildIdMap } : {}),
              updatedAt: now(),
            })
            if (reverseLineageKey) lineageDirty = true

            record.restoredSessions.push({
              currentSessionId: s.sessionId,
              restoredSessionId: cand.restoreSessionId,
              title: s.title,
              archived: s.wasArchived === true,
              pinned: s.wasPinned === true,
              origTrashWasArchived: Boolean(cand.trashEntry && cand.trashEntry.wasArchived === true),
              origTrashWasPinned: Boolean(cand.trashEntry && cand.trashEntry.wasPinned === true),
              currentChildIds: pairedCurKids.length > 0 ? pairedCurKids : cand.curFp.childIds || [],
              restoredChildIds: pairedResKids.length > 0 ? pairedResKids : cand.oldFp.childIds || [],
              ...(pairedCurKids.length > 0 ? { childIdMap: revChildIdMap } : {}),
              reverseLineageKey,
            })
            job.completedItems += 1
          }

          // Phase B: Standard zero-LLM clone for new/modified/non-restorable sessions.
          if (cloneQueue.length > 0) {
            const transfer = sessionTransfer()
            if (!transfer || typeof transfer.start !== 'function') {
              if (record.restoredSessions.length > 0 || createdTarget) {
                await rollbackCompletedWorkspaces([record]).catch(() => {})
              }
              failed.push({
                oldWorkspaceId: ws.oldWorkspaceId,
                fromPath: ws.fromPath,
                toPath: ws.toPath,
                error: '会话迁移服务不可用，已保留原工作区',
              })
              job.completedWorkspaces += 1
              job.completedItems = baseCompletedItems + 1 + ws.sessionCount
              continue
            }

            const started = transfer.start({
              mode: 'move',
              preserveArchived: true,
              skipEmpty: true,
              targetWorkspaceId: newWorkspaceId,
              targetWorkspacePath: record.toPath,
              targetWorkspaceTitle: record.newTitle,
              items: cloneQueue.map((s) => ({
                sessionId: s.sessionId,
                title: s.title,
                sourceWorkspaceId: ws.oldWorkspaceId,
                sourceWorkspacePath: ws.fromPath,
                wasPinned: s.wasPinned === true,
                wasArchived: s.wasArchived === true,
              })),
            })

            const childJobId = cleanId(started && started.job && started.job.jobId)
            if (!childJobId) {
              if (record.restoredSessions.length > 0 || createdTarget) {
                await rollbackCompletedWorkspaces([record]).catch(() => {})
              }
              failed.push({
                oldWorkspaceId: ws.oldWorkspaceId,
                fromPath: ws.fromPath,
                toPath: ws.toPath,
                error: '启动会话迁移任务失败，已保留原工作区',
              })
              job.completedWorkspaces += 1
              job.completedItems = baseCompletedItems + 1 + ws.sessionCount
              continue
            }

            const restoredDoneCount = record.restoredSessions.length
            job.activeTransferJobId = childJobId
            let childSnap = started.job
            while (
              childSnap &&
              (childSnap.status === 'running' ||
                childSnap.status === 'cancelling' ||
                childSnap.status === 'rolling-back')
            ) {
              if ((signal.aborted || job.cancelRequested) && childSnap.status === 'running') {
                transfer.cancel(childJobId)
              }
              const doneInClone = Math.min(cloneQueue.length, Number(childSnap.completedItems) || 0)
              job.completedItems = baseCompletedItems + restoredDoneCount + doneInClone
              if (childSnap.currentName) job.currentName = childSnap.currentName
              job.detailText = `正在迁移「${wsLabel}」会话（${restoredDoneCount + doneInClone} / ${ws.sessions.length}）…`
              await sleep(TRANSFER_POLL_MS)
              childSnap = transfer.status(childJobId)
            }
            if (typeof transfer.waitFor === 'function') {
              childSnap = (await transfer.waitFor(childJobId)) || childSnap
            }
            job.activeTransferJobId = ''

            const res = (childSnap && childSnap.result) || {}
            const movedList = Array.isArray(res.moved) ? res.moved : []
            if (movedList.length > 0) record.movedSessions = movedList

            if (!childSnap || childSnap.status === 'cancelled' || signal.aborted || job.cancelRequested) {
              if (record.restoredSessions.length > 0 || record.movedSessions.length > 0 || createdTarget) {
                completedRecords.push(record)
                activeRecord = null
              }
              throw createAbortError()
            }

            const skippedList = Array.isArray(res.skipped) ? res.skipped : []
            if (Array.isArray(res.sidechatRemaps) && res.sidechatRemaps.length > 0) {
              for (const rm of res.sidechatRemaps) {
                if (rm) allSidechatRemaps.push(rm)
              }
            }
            transferFailed = Array.isArray(res.failed) ? res.failed : []
            transferBusySkipped = skippedList.filter(
              (item) => item && (item.reason === 'busy' || item.reason === 'busy-sidechat'),
            )
            record.movedSessions = movedList

            // Record forward lineage fingerprints for cloned sessions so a future Undo
            // can fast-restore the trashed original if the clone remains unchanged.
            const persistence = sessionPersistence()
            if (persistence && typeof persistence.open === 'function' && movedList.length > 0) {
              const postFlushTracker = { flushed: true }
              await mapConcurrent(movedList, INSPECT_CONCURRENCY, async (m) => {
                if (!m || !m.originalSessionId || !m.targetSessionId) return
                const [oldFp, newFp] = await Promise.all([
                  computeSessionTreeFingerprint(m.originalSessionId, {
                    persistence,
                    discoverDescendants: discoverFromJobIndex,
                    hintChildIds: Array.isArray(m.sourceChildSessionIds) ? m.sourceChildSessionIds : [],
                    flushTracker: postFlushTracker,
                  }),
                  computeSessionTreeFingerprint(m.targetSessionId, {
                    persistence,
                    discoverDescendants: null,
                    hintChildIds: Array.isArray(m.childSessionIds) ? m.childSessionIds : [],
                    flushTracker: postFlushTracker,
                  }),
                ])
                if (newFp && newFp.treeDigest) {
                  const pairedSrcKids = Array.isArray(m.sourceChildSessionIds) ? m.sourceChildSessionIds : []
                  const pairedDstKids = Array.isArray(m.childSessionIds) ? m.childSessionIds : []
                  const fwdChildIdMap = {}
                  const pairLen = Math.min(pairedSrcKids.length, pairedDstKids.length)
                  for (let pi = 0; pi < pairLen; pi += 1) {
                    if (pairedDstKids[pi] && pairedSrcKids[pi]) {
                      fwdChildIdMap[pairedDstKids[pi]] = pairedSrcKids[pi]
                    }
                  }
                  const fwdKey = recordLineageEntry({
                    targetSessionId: m.targetSessionId,
                    sourceSessionId: m.originalSessionId,
                    sourceWorkspacePath: ws.fromPath,
                    sourceWorkspaceKey: normalizeRelocatePath(ws.fromPath),
                    targetWorkspacePath: record.toPath,
                    targetWorkspaceKey: normalizeRelocatePath(record.toPath),
                    sourceTreeDigest: oldFp ? oldFp.treeDigest : '',
                    targetTreeDigest: newFp.treeDigest,
                    sourceChildIds: pairedSrcKids.length > 0 ? pairedSrcKids : (oldFp && oldFp.childIds) || [],
                    targetChildIds: pairedDstKids.length > 0 ? pairedDstKids : newFp.childIds || [],
                    ...(Object.keys(fwdChildIdMap).length > 0 ? { childIdMap: fwdChildIdMap } : {}),
                    updatedAt: now(),
                  })
                  if (fwdKey) {
                    m.forwardLineageKey = fwdKey
                    lineageDirty = true
                  }
                }
              })
            }
          }
        }

        if (lineageDirty) {
          await persistLineage().catch(() => {})
        }

        if (transferBusySkipped.length > 0 || transferFailed.length > 0) {
          // Safety invariant: NEVER delete the old workspace when any session failed or hit busy.
          const errMsg =
            transferBusySkipped.length > 0
              ? `工作区「${wsLabel}」有 ${transferBusySkipped.length} 个会话正在运行，已保留原工作区`
              : (transferFailed[0] && transferFailed[0].error) || `工作区「${wsLabel}」部分会话迁移失败，已保留原工作区`
          failed.push({
            oldWorkspaceId: ws.oldWorkspaceId,
            newWorkspaceId,
            fromPath: ws.fromPath,
            toPath: record.toPath,
            migratedSessions: record.movedSessions.length,
            restoredSessions: record.restoredSessions.length,
            failedSessions: transferFailed.length,
            busySessions: transferBusySkipped.length,
            error: errMsg,
          })
          // Still record already-moved and already-restored sessions in map so client state remains coherent.
          for (const m of record.movedSessions) {
            if (m && m.originalSessionId && m.targetSessionId) {
              sessionIdMap[m.originalSessionId] = m.targetSessionId
            }
          }
          for (const r of record.restoredSessions) {
            if (r && r.currentSessionId && r.restoredSessionId) {
              sessionIdMap[r.currentSessionId] = r.restoredSessionId
            }
          }
          job.completedWorkspaces += 1
          job.completedItems = baseCompletedItems + 1 + ws.sessionCount
          activeRecord = null
          continue
        }

        // Migrate AI Supervisor workspace long-term memory (best effort).
        const supStore = supervisorStore()
        if (supStore && typeof supStore.migrateWorkspaceMemory === 'function') {
          await supStore.migrateWorkspaceMemory(ws.oldWorkspaceId, newWorkspaceId, record.newTitle).catch(() => {})
        }

        // Retire old workspace only after every session migrated or restored cleanly.
        if (newWorkspaceId !== ws.oldWorkspaceId && typeof registry.delete === 'function') {
          try {
            await registry.delete(ws.oldWorkspaceId)
            record.deletedOldWorkspace = true
          } catch (error) {
            onLog({
              event: 'workspace-relocate-delete-old-error',
              oldWorkspaceId: ws.oldWorkspaceId,
              message: errorText(error),
            })
          }
        }

        completedRecords.push(record)
        activeRecord = null
        workspaceIdMap[ws.oldWorkspaceId] = newWorkspaceId
        const migratedSessionIds = []
        for (const m of record.movedSessions) {
          if (m && m.originalSessionId && m.targetSessionId) {
            sessionIdMap[m.originalSessionId] = m.targetSessionId
            migratedSessionIds.push(m.targetSessionId)
          }
        }
        const restoredSessionMap = {}
        for (const r of record.restoredSessions) {
          if (r && r.currentSessionId && r.restoredSessionId) {
            sessionIdMap[r.currentSessionId] = r.restoredSessionId
            restoredSessionMap[r.currentSessionId] = r.restoredSessionId
            if (r.childIdMap && typeof r.childIdMap === 'object') {
              for (const [curKid, resKid] of Object.entries(r.childIdMap)) {
                if (curKid && resKid) restoredSessionMap[curKid] = resKid
              }
            } else {
              const curKids = Array.isArray(r.currentChildIds) ? r.currentChildIds : []
              const resKids = Array.isArray(r.restoredChildIds) ? r.restoredChildIds : []
              if (curKids.length <= 1 && curKids[0] && resKids[0]) {
                restoredSessionMap[curKids[0]] = resKids[0]
              }
            }
            migratedSessionIds.push(r.restoredSessionId)
          }
        }

        onWorkspaceRelocated({
          oldWorkspaceId: ws.oldWorkspaceId,
          newWorkspaceId,
          oldPath: ws.fromPath,
          fromPath: ws.fromPath,
          toPath: record.toPath,
          title: record.newTitle,
          sessionIds: migratedSessionIds,
          restoredSessionMap,
          deletedOldWorkspace: record.deletedOldWorkspace,
        })

        relocated.push({
          oldWorkspaceId: ws.oldWorkspaceId,
          newWorkspaceId,
          fromPath: ws.fromPath,
          toPath: record.toPath,
          title: record.newTitle,
          migratedSessions: record.movedSessions.length,
          restoredSessions: record.restoredSessions.length,
          archivedMigrated:
            record.movedSessions.filter((m) => m && m.archived === true).length +
            record.restoredSessions.filter((r) => r && r.archived === true).length,
          deletedOldWorkspace: record.deletedOldWorkspace,
        })

        job.completedWorkspaces += 1
        job.completedItems = baseCompletedItems + 1 + ws.sessionCount
      }

      if (signal.aborted || job.cancelRequested) throw createAbortError()

      const totalMigratedSessions = relocated.reduce((sum, item) => sum + item.migratedSessions, 0)
      const totalRestoredSessions = relocated.reduce((sum, item) => sum + item.restoredSessions, 0)
      job.status = relocated.length === 0 && failed.length > 0 ? 'error' : 'done'
      job.phase = 'done'
      job.finishedAt = now()
      job.error = relocated.length === 0 && failed.length > 0 ? failed[0].error : null
      job.detailText =
        failed.length > 0
          ? `已迁移 ${relocated.length} 个工作区，${failed.length} 个保留原状`
          : totalRestoredSessions > 0 && totalMigratedSessions > 0
            ? `已同步 ${relocated.length} 个工作区（恢复 ${totalRestoredSessions} 个原会话，迁移 ${totalMigratedSessions} 个会话）`
            : totalRestoredSessions > 0
              ? `已同步恢复 ${relocated.length} 个工作区与 ${totalRestoredSessions} 个原会话`
              : totalMigratedSessions > 0
                ? `已同步迁移 ${relocated.length} 个工作区与 ${totalMigratedSessions} 个会话`
                : `已同步 ${relocated.length} 个工作区路径`
      job.result = {
        ok: relocated.length > 0 && failed.length === 0,
        partial: relocated.length > 0 && failed.length > 0,
        relocated,
        failed,
        sessionIdMap,
        workspaceIdMap,
        sidechatRemaps: allSidechatRemaps,
      }
      onLog({
        event: 'workspace-relocate-done',
        relocated: relocated.length,
        failed: failed.length,
        sessions: totalMigratedSessions,
        restored: totalRestoredSessions,
      })
    } catch (error) {
      if (isAbortError(error) || signal.aborted || job.cancelRequested) {
        if (
          activeRecord &&
          !completedRecords.includes(activeRecord) &&
          (activeRecord.createdTarget ||
            activeRecord.restoredSessions.length > 0 ||
            activeRecord.movedSessions.length > 0)
        ) {
          completedRecords.push(activeRecord)
          activeRecord = null
        }
        job.status = 'rolling-back'
        job.phase = 'rolling-back'
        job.label = '正在取消工作区迁移并回滚…'
        job.detailText = '正在恢复原工作区与会话…'
        const rollback = await rollbackCompletedWorkspaces(completedRecords)
        onWorkspaceRelocated({
          rollback: true,
          revertedTargetIds: rollback.revertedTargetIds,
          restoredWorkspaces: rollback.restoredWorkspaces,
          rolledBackRecords: rollback.rolledBackRecords,
          ...(rollback.rolledBackRecords.length === 1
            ? {
                fromPath: rollback.rolledBackRecords[0].fromPath,
                toPath: rollback.rolledBackRecords[0].toPath,
                restoredSessionMap: rollback.rolledBackRecords[0].restoredSessionMap,
              }
            : {}),
        })
        job.rollback = rollback
        job.status = 'cancelled'
        job.phase = 'done'
        job.finishedAt = now()
        job.detailText = '已取消迁移并恢复原工作区'
        job.result = {
          ok: false,
          cancelled: true,
          relocated: [],
          failed,
          rollback,
          sessionIdMap: {},
          workspaceIdMap: {},
        }
      } else {
        let rollback = null
        if (
          activeRecord &&
          (activeRecord.createdTarget ||
            activeRecord.restoredSessions.length > 0 ||
            activeRecord.movedSessions.length > 0)
        ) {
          job.status = 'rolling-back'
          job.phase = 'rolling-back'
          rollback = await rollbackCompletedWorkspaces([activeRecord])
          onWorkspaceRelocated({
            rollback: true,
            revertedTargetIds: rollback.revertedTargetIds,
            restoredWorkspaces: rollback.restoredWorkspaces,
            rolledBackRecords: rollback.rolledBackRecords,
            ...(rollback.rolledBackRecords.length === 1
              ? {
                  fromPath: rollback.rolledBackRecords[0].fromPath,
                  toPath: rollback.rolledBackRecords[0].toPath,
                  restoredSessionMap: rollback.rolledBackRecords[0].restoredSessionMap,
                }
              : {}),
          })
          activeRecord = null
          job.rollback = rollback
        }
        job.status = 'error'
        job.phase = 'done'
        job.error = errorText(error)
        job.detailText = job.error
        job.finishedAt = now()
        job.result = {
          ok: false,
          error: job.error,
          relocated,
          failed,
          ...(rollback ? { rollback } : {}),
          sessionIdMap,
          workspaceIdMap,
          sidechatRemaps: allSidechatRemaps,
        }
      }
    } finally {
      job.activeTransferJobId = ''
      pruneOldJobs()
    }
  }

  function start(input = {}) {
    const rawMoves = Array.isArray(input.moves) ? input.moves : []
    if (rawMoves.length === 0) {
      throw new Error('缺少要迁移的工作区路径')
    }
    const incomingPaths = rawMoves.flatMap((m) => [m && m.from, m && m.to].filter(Boolean))
    for (const activeJob of jobs.values()) {
      if (!activeJob || (activeJob.status !== 'running' && activeJob.status !== 'cancelling')) continue
      const activePaths = Array.isArray(activeJob._watchedPaths) ? activeJob._watchedPaths : []
      for (const ap of activePaths) {
        for (const ip of incomingPaths) {
          if (isSameOrChildPath(ap, ip) || isSameOrChildPath(ip, ap)) {
            throw new Error('存在重叠路径的工作区迁移任务正在进行，请等待当前任务完成')
          }
        }
      }
    }
    const jobId = 'wmv-' + crypto.randomUUID()
    const job = {
      jobId,
      kind: 'workspaceRelocate',
      label: '正在同步迁移工作区',
      status: 'running',
      phase: 'scanning',
      totalItems: rawMoves.length,
      completedItems: 0,
      totalWorkspaces: rawMoves.length,
      completedWorkspaces: 0,
      currentName: leafNameOf(rawMoves[0] && (rawMoves[0].to || rawMoves[0].from)),
      detailText: '正在检查受影响的工作区与会话…',
      startedAt: now(),
      finishedAt: 0,
      result: null,
      rollback: null,
      error: null,
      cancelRequested: false,
      activeTransferJobId: '',
      _watchedPaths: incomingPaths,
      abortController: new AbortController(),
    }
    jobs.set(jobId, job)
    const runPromise = Promise.resolve().then(() => executeJob(job, rawMoves))
    promises.set(jobId, runPromise)
    return { ok: true, job: snapshot(job) }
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
    if (job.status === 'done' || job.status === 'cancelled' || job.status === 'error' || job.status === 'blocked') {
      return { ok: true, job: snapshot(job) }
    }
    job.cancelRequested = true
    if (job.status === 'running') job.status = 'cancelling'
    if (job.activeTransferJobId) {
      const transfer = sessionTransfer()
      if (transfer && typeof transfer.cancel === 'function') {
        try {
          transfer.cancel(job.activeTransferJobId)
        } catch {
          /* best effort */
        }
      }
    }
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

  function dispose() {
    for (const job of jobs.values()) {
      if (job.status === 'running' || job.status === 'cancelling') {
        job.cancelRequested = true
        if (job.activeTransferJobId) {
          const transfer = sessionTransfer()
          if (transfer && typeof transfer.cancel === 'function') {
            try {
              transfer.cancel(job.activeTransferJobId)
            } catch {
              /* ignore */
            }
          }
        }
        try {
          job.abortController.abort()
        } catch {
          /* ignore */
        }
      }
    }
  }

  return {
    inspect,
    start,
    status,
    cancel,
    waitFor,
    dispose,
  }
}

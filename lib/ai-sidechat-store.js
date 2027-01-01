/**
 * Host Sidechat ("顺便问一句") registry & lifecycle service (Wave 2).
 *
 * Persists `<DATA_DIR>/ai-panel/sidechat-sessions.json` (`schemaVersion: 1`)
 * with atomic temp-file + rename writes (including Windows NTFS retry) and a
 * serialized write queue.
 *
 * Total-hide invariant:
 *   Every registered Sidechat session ID is surfaced synchronously via
 *   `getHiddenSessionIds()` / `isHidden(sessionId)` from startup so Host
 *   metrics, session lists, cards, previews, briefing, toaster, pendingInbox,
 *   and client session tabs exclude them 100%.
 */
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { rawFs as fs, rawFsp as fsp } from './raw-fs.js'
import { normalizeSessionOrigin, selectSessionLocalModel } from './host-compat.js'
import { cancelSessionSafe } from './session-cancel.js'

const SCHEMA_VERSION = 1
const RELATIVE_DIR = 'ai-panel'
const FILE_NAME = 'sidechat-sessions.json'
const MAX_TITLE_CHARS = 28
const RETRYABLE_FS_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])

function cleanId(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function cleanText(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function finiteTs(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback
}

function finiteSeq(value) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null
}

/**
 * Derive a concise Sidechat title from the opening user prompt:
 * first sentence, trimmed of leading markdown punctuation, capped at 28 chars.
 */
export function deriveSidechatTitle(prompt) {
  const raw = String(prompt === undefined || prompt === null ? '' : prompt)
    .replace(/\r\n?/g, '\n')
    .trim()
  if (!raw) return '顺便问一句'
  const firstLine =
    raw
      .split('\n')
      .map((line) => line.replace(/^\s*(?:[#>*+-]|\d+\.)\s*/, '').trim())
      .find(Boolean) || ''
  if (!firstLine) return '顺便问一句'
  const match = firstLine.match(/^(.+?[。！？!?])(?:\s|$|[^\s])/)
  const candidate = (match ? match[1] : firstLine).replace(/\s+/g, ' ').trim()
  const chars = Array.from(candidate)
  if (chars.length <= MAX_TITLE_CHARS) return candidate
  return chars.slice(0, MAX_TITLE_CHARS - 1).join('') + '…'
}

function normalizeRecord(raw, fallbackNow) {
  if (!raw || typeof raw !== 'object') return null
  const sessionId = cleanId(raw.sessionId)
  if (!sessionId) return null
  const createdAt = finiteTs(raw.createdAt, fallbackNow)
  const lastActiveAt = finiteTs(raw.lastActiveAt, createdAt)
  const promoted = raw.promoted === true
  const promotedAt = promoted ? finiteTs(raw.promotedAt, lastActiveAt) : null
  const promotedSessionId = promoted ? cleanId(raw.promotedSessionId) || null : null
  const nativeOrigin = normalizeSessionOrigin(raw.nativeOrigin) === 'side' ? 'side' : null
  const trashedByParent = !promoted && raw.trashedByParent === true
  return {
    sessionId,
    parentSessionId: cleanId(raw.parentSessionId),
    parentTitle: cleanText(raw.parentTitle).slice(0, 80),
    workspacePath: typeof raw.workspacePath === 'string' ? raw.workspacePath : '',
    forkAtSeq: finiteSeq(raw.forkAtSeq),
    title: cleanText(raw.title) || '顺便问一句',
    nativeOrigin,
    archived: promoted ? (promotedSessionId ? raw.archived === true : false) : raw.archived === true,
    promoted,
    promotedAt,
    promotedSessionId,
    trashedByParent,
    createdAt,
    lastActiveAt,
  }
}

function normPathCompare(value) {
  const s = typeof value === 'string' ? value.trim() : ''
  if (!s) return ''
  return s
    .replace(/[\\/]+/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase()
}

function cloneRecord(rec) {
  return rec ? Object.assign({}, rec) : null
}

function compareByRecent(left, right) {
  const activeDiff = (right.lastActiveAt || 0) - (left.lastActiveAt || 0)
  if (activeDiff !== 0) return activeDiff
  const createdDiff = (right.createdAt || 0) - (left.createdAt || 0)
  if (createdDiff !== 0) return createdDiff
  return String(left.sessionId).localeCompare(String(right.sessionId))
}

function sleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    if (timer && typeof timer.unref === 'function') timer.unref()
  })
}

async function atomicWriteJson(filePath, payload) {
  const dir = path.dirname(filePath)
  await fsp.mkdir(dir, { recursive: true })
  const text = JSON.stringify(payload, null, 2)
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}.tmp`
  await fsp.writeFile(tempPath, text, 'utf8')
  let renamed = false
  let lastError = null
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      await fsp.rename(tempPath, filePath)
      renamed = true
      break
    } catch (error) {
      lastError = error
      if (!error || !RETRYABLE_FS_CODES.has(error.code) || attempt === 5) break
      await sleep(25 * (attempt + 1))
    }
  }
  if (!renamed) {
    await fsp.unlink(tempPath).catch(() => {})
    throw lastError || new Error('atomic rename failed')
  }
}

function parseStorePayload(rawText, fallbackNow) {
  const parsed = JSON.parse(rawText)
  const list = Array.isArray(parsed && parsed.sessions) ? parsed.sessions : []
  const map = new Map()
  for (const item of list) {
    const norm = normalizeRecord(item, fallbackNow)
    if (norm) map.set(norm.sessionId, norm)
  }
  return map
}

/**
 * Create the Host Sidechat JSON registry store.
 * Synchronously hydrates on construction so `isHidden` and `getHiddenSessionIds`
 * are active before the very first RPC or metrics scan.
 */
export function createAiSidechatStore(deps = {}) {
  const dataDir = String(deps.dataDir || '')
  const filePath = dataDir ? path.join(dataDir, RELATIVE_DIR, FILE_NAME) : ''
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now()
  const onLog = typeof deps.onLog === 'function' ? deps.onLog : () => {}

  const records = new Map()
  let writeChain = Promise.resolve()
  let mutationGen = 0

  function loadSync() {
    if (!filePath) return
    try {
      if (!fs.existsSync(filePath)) return
      const text = fs.readFileSync(filePath, 'utf8')
      const loaded = parseStorePayload(text, now())
      records.clear()
      for (const [sid, rec] of loaded) records.set(sid, rec)
    } catch (error) {
      onLog({
        event: 'ai-sidechat-store-load-error',
        message: String((error && error.message) || error).slice(0, 180),
      })
    }
  }

  loadSync()

  function snapshotPayload() {
    const sessions = Array.from(records.values()).sort(compareByRecent)
    return {
      schemaVersion: SCHEMA_VERSION,
      sessions,
    }
  }

  function schedulePersist() {
    if (!filePath) return Promise.resolve()
    const payload = snapshotPayload()
    const task = writeChain.then(
      () => atomicWriteJson(filePath, payload),
      () => atomicWriteJson(filePath, payload),
    )
    writeChain = task.catch((error) => {
      onLog({
        event: 'ai-sidechat-store-write-error',
        message: String((error && error.message) || error).slice(0, 180),
      })
    })
    return task
  }

  async function load() {
    const startGen = mutationGen
    await writeChain.catch(() => {})
    if (!filePath || mutationGen !== startGen) return list({ all: true })
    try {
      const text = await fsp.readFile(filePath, 'utf8')
      // Guard against concurrent register/markArchived/touch/remove while load() yielded.
      if (mutationGen !== startGen) return list({ all: true })
      const loaded = parseStorePayload(text, now())
      records.clear()
      for (const [sid, rec] of loaded) records.set(sid, rec)
    } catch (error) {
      if (!error || error.code !== 'ENOENT') {
        onLog({
          event: 'ai-sidechat-store-reload-error',
          message: String((error && error.message) || error).slice(0, 180),
        })
      }
    }
    return list({ all: true })
  }

  function list(options = {}) {
    const opts = options && typeof options === 'object' ? options : {}
    const parentId = cleanId(opts.parentSessionId)
    const all = opts.all === true || !parentId
    const includeTrashed = opts.includeTrashed === true
    const result = []
    for (const rec of records.values()) {
      if (!includeTrashed && rec.trashedByParent === true) continue
      if (!all && rec.parentSessionId !== parentId) continue
      result.push(cloneRecord(rec))
    }
    result.sort(compareByRecent)
    return result
  }

  function get(sessionId) {
    const sid = cleanId(sessionId)
    if (!sid) return null
    return cloneRecord(records.get(sid) || null)
  }

  async function register(entry) {
    const ts = now()
    const existing = entry && entry.sessionId ? records.get(cleanId(entry.sessionId)) : null
    const merged = Object.assign(
      {
        createdAt: existing ? existing.createdAt : ts,
        lastActiveAt: ts,
        archived: false,
      },
      existing || {},
      entry && typeof entry === 'object' ? entry : {},
    )
    const norm = normalizeRecord(merged, ts)
    if (!norm) throw new Error('无效的 Sidechat 会话记录（缺少 sessionId）')
    mutationGen += 1
    records.set(norm.sessionId, norm)
    await schedulePersist()
    return cloneRecord(norm)
  }

  async function markArchived(sessionId, archived) {
    const sid = cleanId(sessionId)
    const existing = sid ? records.get(sid) : null
    if (!existing) return null
    if (existing.promoted === true) return cloneRecord(existing)
    const isArchived = Boolean(archived)
    const next = Object.assign({}, existing, {
      archived: isArchived,
      lastActiveAt: isArchived ? existing.lastActiveAt : now(),
    })
    mutationGen += 1
    records.set(sid, next)
    await schedulePersist()
    return cloneRecord(next)
  }

  async function touch(sessionId, patch = {}) {
    const sid = cleanId(sessionId)
    const existing = sid ? records.get(sid) : null
    if (!existing) return null
    const extra = patch && typeof patch === 'object' ? patch : {}
    const next = Object.assign({}, existing, {
      lastActiveAt: now(),
      ...(typeof extra.title === 'string' && extra.title.trim() ? { title: extra.title.trim() } : {}),
      ...(typeof extra.parentTitle === 'string' && extra.parentTitle.trim()
        ? { parentTitle: extra.parentTitle.trim().slice(0, 80) }
        : {}),
      ...(typeof extra.archived === 'boolean' ? { archived: extra.archived } : {}),
    })
    mutationGen += 1
    records.set(sid, next)
    await schedulePersist()
    return cloneRecord(next)
  }

  async function remove(sessionIds) {
    const ids = Array.isArray(sessionIds) ? sessionIds : [sessionIds]
    const removed = []
    for (const rawId of ids) {
      const sid = cleanId(rawId)
      if (!sid) continue
      if (records.delete(sid)) removed.push(sid)
    }
    if (removed.length > 0) {
      mutationGen += 1
      await schedulePersist()
    }
    return removed
  }

  async function markPromoted(sessionId, patch = {}) {
    const sid = cleanId(sessionId)
    const existing = sid ? records.get(sid) : null
    if (!existing) return null
    const extra = patch && typeof patch === 'object' ? patch : {}
    const ts = now()
    const promotedSessionId =
      extra && typeof extra.promotedSessionId === 'string' && extra.promotedSessionId.trim()
        ? extra.promotedSessionId.trim()
        : existing.promotedSessionId || null
    const next = Object.assign({}, existing, {
      promoted: true,
      promotedAt: existing.promotedAt || ts,
      promotedSessionId,
      archived: Boolean(promotedSessionId && promotedSessionId !== sid),
      trashedByParent: false,
      lastActiveAt: ts,
      ...(typeof extra.workspacePath === 'string' && extra.workspacePath ? { workspacePath: extra.workspacePath } : {}),
    })
    mutationGen += 1
    records.set(sid, next)
    await schedulePersist()
    return cloneRecord(next)
  }

  function listUnpromotedByParents(parentSessionIds, options = {}) {
    const opts = options && typeof options === 'object' ? options : {}
    const includeTrashed = opts.includeTrashed === true
    const frontier = new Set(
      (Array.isArray(parentSessionIds) ? parentSessionIds : parentSessionIds ? [parentSessionIds] : [])
        .map(cleanId)
        .filter(Boolean),
    )
    if (frontier.size === 0) return []
    const matched = new Map()
    let expanded = true
    while (expanded) {
      expanded = false
      for (const rec of records.values()) {
        if (!rec || rec.promoted === true) continue
        if (!includeTrashed && rec.trashedByParent === true) continue
        if (matched.has(rec.sessionId)) continue
        if (rec.parentSessionId && frontier.has(rec.parentSessionId)) {
          matched.set(rec.sessionId, cloneRecord(rec))
          frontier.add(rec.sessionId)
          expanded = true
        }
      }
    }
    return Array.from(matched.values()).sort(compareByRecent)
  }

  async function setTrashedByParent(sessionIds, trashed) {
    const ids = Array.isArray(sessionIds) ? sessionIds : [sessionIds]
    const flag = Boolean(trashed)
    const updated = []
    for (const rawId of ids) {
      const sid = cleanId(rawId)
      const existing = sid ? records.get(sid) : null
      if (!existing || existing.promoted === true) continue
      if (existing.trashedByParent === flag) continue
      records.set(
        sid,
        Object.assign({}, existing, { trashedByParent: flag, archived: flag ? true : existing.archived }),
      )
      updated.push(sid)
    }
    if (updated.length > 0) {
      mutationGen += 1
      await schedulePersist()
    }
    return updated
  }

  async function remapParents(options = {}) {
    const opts = options && typeof options === 'object' ? options : {}
    const sessionMap = new Map()
    if (opts.sessionMap instanceof Map) {
      for (const [k, v] of opts.sessionMap.entries()) {
        const fromId = cleanId(k)
        const toId = cleanId(v)
        if (fromId && toId) sessionMap.set(fromId, toId)
      }
    } else if (opts.sessionMap && typeof opts.sessionMap === 'object') {
      for (const k of Object.keys(opts.sessionMap)) {
        const fromId = cleanId(k)
        const toId = cleanId(opts.sessionMap[k])
        if (fromId && toId) sessionMap.set(fromId, toId)
      }
    }
    const fromKey = normPathCompare(opts.fromWorkspacePath)
    const toPath = typeof opts.toWorkspacePath === 'string' ? opts.toWorkspacePath.trim() : ''
    let changed = 0
    for (const [sid, rec] of records.entries()) {
      if (!rec || rec.promoted === true) continue
      let nextParent = rec.parentSessionId
      let nextPath = rec.workspacePath
      let dirty = false
      if (sessionMap.size > 0 && nextParent && sessionMap.has(nextParent)) {
        nextParent = sessionMap.get(nextParent)
        dirty = true
        if (toPath) nextPath = toPath
      } else if (fromKey && toPath && normPathCompare(rec.workspacePath) === fromKey) {
        nextPath = toPath
        dirty = true
      }
      if (dirty) {
        records.set(
          sid,
          Object.assign({}, rec, {
            parentSessionId: nextParent,
            workspacePath: nextPath,
            ...(sessionMap.size > 0 && rec.parentSessionId && sessionMap.has(rec.parentSessionId)
              ? { trashedByParent: false }
              : {}),
          }),
        )
        changed += 1
      }
    }
    if (changed > 0) {
      mutationGen += 1
      await schedulePersist()
    }
    return { updatedCount: changed }
  }

  /**
   * Atomically replace migrated unpromoted Sidechat records after their native
   * sessions have been cloned into a moved parent session's target workspace.
   */
  async function replaceMigrated(remaps = []) {
    const listRemaps = Array.isArray(remaps) ? remaps : []
    const migrated = []
    for (const item of listRemaps) {
      if (!item || typeof item !== 'object') continue
      const oldId = cleanId(item.oldSessionId)
      const newId = cleanId(item.newSessionId)
      const newParentId = cleanId(item.newParentSessionId)
      if (!oldId || !newId || !newParentId) continue
      const prev = records.get(oldId) || item.record || null
      if (!prev || prev.promoted === true) continue
      const ts = now()
      const next = normalizeRecord(
        {
          sessionId: newId,
          parentSessionId: newParentId,
          parentTitle: typeof item.parentTitle === 'string' && item.parentTitle ? item.parentTitle : prev.parentTitle,
          workspacePath:
            typeof item.workspacePath === 'string' && item.workspacePath ? item.workspacePath : prev.workspacePath,
          forkAtSeq:
            item.forkAtSeq === null
              ? null
              : finiteSeq(item.forkAtSeq) !== null
                ? finiteSeq(item.forkAtSeq)
                : prev.forkAtSeq,
          title: prev.title,
          nativeOrigin:
            normalizeSessionOrigin(item.nativeOrigin) === 'side'
              ? 'side'
              : normalizeSessionOrigin(prev.nativeOrigin) === 'side'
                ? 'side'
                : null,
          archived: prev.archived === true,
          promoted: false,
          promotedAt: null,
          trashedByParent: false,
          createdAt: prev.createdAt || ts,
          lastActiveAt: prev.lastActiveAt || ts,
        },
        ts,
      )
      if (!next) continue
      records.delete(oldId)
      records.set(newId, next)
      migrated.push({ oldSessionId: oldId, newSessionId: newId, sidechat: cloneRecord(next) })
    }
    if (migrated.length > 0) {
      mutationGen += 1
      await schedulePersist()
    }
    return { updatedCount: migrated.length, migrated }
  }

  /** Roll back a cancelled move by removing newly cloned sidechats and restoring originals. */
  async function restoreMigrated({ createdIds = [], originalRecords = [] } = {}) {
    let changed = 0
    for (const rawId of Array.isArray(createdIds) ? createdIds : []) {
      const sid = cleanId(rawId)
      if (sid && records.delete(sid)) changed += 1
    }
    const ts = now()
    for (const rawRec of Array.isArray(originalRecords) ? originalRecords : []) {
      const norm = normalizeRecord(rawRec, ts)
      if (!norm) continue
      records.set(norm.sessionId, norm)
      changed += 1
    }
    if (changed > 0) {
      mutationGen += 1
      await schedulePersist()
    }
    return { restoredCount: changed }
  }

  function isRecordHidden(rec) {
    if (!rec) return false
    if (rec.promoted !== true) return true
    // Branch-promoted native `origin: 'side'` sessions create a separate ordinary
    // session (`promotedSessionId`); the original `side` child stays archived & hidden.
    return Boolean(rec.promotedSessionId && rec.promotedSessionId !== rec.sessionId)
  }

  function isHidden(sessionId) {
    const sid = cleanId(sessionId)
    const rec = sid ? records.get(sid) : null
    return isRecordHidden(rec)
  }

  function getHiddenSessionIdSet() {
    const set = new Set()
    for (const rec of records.values()) {
      if (isRecordHidden(rec)) set.add(rec.sessionId)
    }
    return set
  }

  function getHiddenSessionIds() {
    return Array.from(getHiddenSessionIdSet())
  }

  return {
    filePath,
    load,
    list,
    get,
    register,
    markArchived,
    markPromoted,
    listUnpromotedByParents,
    setTrashedByParent,
    remapParents,
    replaceMigrated,
    restoreMigrated,
    touch,
    remove,
    isHidden,
    getHiddenSessionIdSet,
    getHiddenSessionIds,
  }
}

/**
 * Resolve the latest completed seq of a parent session when `atSeq` is omitted.
 */
async function resolveLatestParentSeq(scApi, parentSessionId, timeoutSignal) {
  let candidate = null
  if (scApi && typeof scApi.state === 'function') {
    try {
      const st = await scApi.state({ sessionId: parentSessionId }, timeoutSignal ? timeoutSignal(8000) : undefined)
      const seqVal = finiteSeq(st && (st.asOfSeq ?? st.lastSeq ?? st.latestSeq ?? st.seq))
      if (seqVal) candidate = seqVal
    } catch {
      /* Fall back to events probe. */
    }
  }
  if (!candidate && scApi && typeof scApi.events === 'function') {
    try {
      const evRes = await scApi.events(
        { address: { kind: 'session', sessionId: parentSessionId }, maxMessages: 30 },
        timeoutSignal ? timeoutSignal(10000) : undefined,
      )
      const fromCursor = finiteSeq(evRes && (evRes.cursor ?? evRes.asOfSeq))
      if (fromCursor) candidate = fromCursor
      const list = Array.isArray(evRes && evRes.records)
        ? evRes.records
        : Array.isArray(evRes && evRes.events)
          ? evRes.events
          : []
      for (const rec of list) {
        const ev = rec && typeof rec === 'object' && rec.event && typeof rec.event === 'object' ? rec.event : rec
        const s = finiteSeq(ev && ev.seq) || finiteSeq(rec && rec.seq)
        if (s && (!candidate || s > candidate)) candidate = s
      }
    } catch {
      /* Fork can proceed without explicit atSeq if events cannot be read. */
    }
  }
  return candidate
}

/**
 * Host Sidechat lifecycle coordinator powering the 6 Sidechat RPCs:
 *   - aiSidechatList
 *   - aiSidechatForkAndSend
 *   - aiSidechatClose
 *   - aiSidechatResume
 *   - aiSidechatPromote
 *   - aiSidechatDelete
 */
export function createAiSidechatService(deps = {}) {
  const store = deps.store
  const getSessionController =
    typeof deps.sessionController === 'function' ? deps.sessionController : () => deps.sessionController || null
  const getSidechat = typeof deps.sidechat === 'function' ? deps.sidechat : () => deps.sidechat || null
  const getSessionQuery = typeof deps.sessionQuery === 'function' ? deps.sessionQuery : () => deps.sessionQuery || null
  const getSessionProjections =
    typeof deps.sessionProjections === 'function' ? deps.sessionProjections : () => deps.sessionProjections || null
  const getAgents = typeof deps.agents === 'function' ? deps.agents : () => deps.agents || null
  const getLlm = typeof deps.llm === 'function' ? deps.llm : () => deps.llm || null
  const getTurnSummaryStore =
    typeof deps.turnSummaryStore === 'function' ? deps.turnSummaryStore : () => deps.turnSummaryStore || null
  const archiveSessionById =
    typeof deps.archiveSessionById === 'function' ? deps.archiveSessionById : async () => ({ archived: true })
  const unarchiveSessionById =
    typeof deps.unarchiveSessionById === 'function' ? deps.unarchiveSessionById : async () => ({ archived: false })
  const attachSessionToWorkspace =
    typeof deps.attachSessionToWorkspace === 'function' ? deps.attachSessionToWorkspace : async () => ({})
  const syncPromotedSessionWorkspace =
    typeof deps.syncPromotedSessionWorkspace === 'function' ? deps.syncPromotedSessionWorkspace : null
  const isolateSessionToInternal =
    typeof deps.isolateSessionToInternal === 'function' ? deps.isolateSessionToInternal : async () => ({})
  const detachFromInternalTemp =
    typeof deps.detachFromInternalTemp === 'function' ? deps.detachFromInternalTemp : async () => {}
  const detachFromUserWorkspaces =
    typeof deps.detachFromUserWorkspaces === 'function' ? deps.detachFromUserWorkspaces : async () => {}
  const disposeDisposableSession =
    typeof deps.disposeDisposableSession === 'function' ? deps.disposeDisposableSession : null
  const markPurged = typeof deps.markPurged === 'function' ? deps.markPurged : async () => {}
  const isSessionTrashedOrPurged =
    typeof deps.isSessionTrashedOrPurged === 'function' ? deps.isSessionTrashedOrPurged : () => false
  const hasCustomArtifactPurger = typeof deps.purgeSessionArtifacts === 'function'
  const purgeSessionArtifacts = hasCustomArtifactPurger ? deps.purgeSessionArtifacts : async () => {}
  const stopPump = typeof deps.stopPump === 'function' ? deps.stopPump : () => {}
  const setPermissionPreset = typeof deps.setPermissionPreset === 'function' ? deps.setPermissionPreset : null
  const invalidateWorkspaceSessions =
    typeof deps.invalidateWorkspaceSessions === 'function' ? deps.invalidateWorkspaceSessions : () => {}
  const timeoutSignal = typeof deps.timeoutSignal === 'function' ? deps.timeoutSignal : null
  const onLog = typeof deps.onLog === 'function' ? deps.onLog : () => {}
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now()

  // Per-session async serialization queue preventing promote/close/resume/remove races.
  const sessionLocks = new Map()
  function withSessionLock(sessionId, fn) {
    const sid = cleanId(sessionId)
    if (!sid) return Promise.resolve().then(fn)
    const prev = sessionLocks.get(sid) || Promise.resolve()
    const next = prev.then(fn, fn)
    const cleanup = next.finally(() => {
      if (sessionLocks.get(sid) === cleanup) sessionLocks.delete(sid)
    })
    sessionLocks.set(sid, cleanup)
    return next
  }

  function requireController() {
    const api = getSessionController()
    if (!api) throw new Error('Session 服务不可用')
    return api
  }

  function list(options = {}) {
    if (!store) return { ok: true, sessions: [] }
    const opts = options && typeof options === 'object' ? options : {}
    const raw = store.list({
      parentSessionId: cleanId(opts.parentSessionId),
      all: opts.all === true,
    })
    const sessions = raw.filter((rec) => rec && !isSessionTrashedOrPurged(rec.sessionId))
    return {
      ok: true,
      sessions,
    }
  }

  function prepareSideChild(agentCtx, agent, initialTitle) {
    if (agent && agent.inbox && typeof agent.inbox.clear === 'function') {
      try {
        agent.inbox.clear()
      } catch {
        /* best effort inbox clear */
      }
    }
    const session = agent && agent.session
    if (!session || !initialTitle) return
    let titles = null
    try {
      titles = agentCtx && typeof agentCtx.get === 'function' ? agentCtx.get('sessionTitle') : null
    } catch {
      titles = null
    }
    if (titles && typeof titles.rename === 'function') {
      try {
        titles.rename(session, initialTitle)
        return
      } catch {
        /* fall back to direct title event */
      }
    }
    if (typeof session.append === 'function') {
      try {
        session.append('session/title', { title: initialTitle, messageSeqs: [], source: { kind: 'user' } })
      } catch {
        /* best effort */
      }
    }
  }

  async function clearInheritedSideState(agentCtx, agent) {
    const session = agent && agent.session
    if (!session || typeof session.append !== 'function') return
    let hasUnfinishedTodo = false
    if (typeof session.readEvents === 'function' && Number.isFinite(Number(session.inheritedEventCount))) {
      try {
        const inherited = await session.readEvents(0, session.inheritedEventCount)
        if (Array.isArray(inherited)) {
          for (let i = inherited.length - 1; i >= 0; i -= 1) {
            const ev = inherited[i]
            if (ev && ev.type === 'todo/write') {
              const todos = ev.data && Array.isArray(ev.data.todos) ? ev.data.todos : []
              hasUnfinishedTodo = todos.some((t) => t && t.status !== 'completed')
              break
            }
          }
        }
      } catch {
        /* best effort */
      }
    }
    const projSvc =
      (agentCtx &&
        typeof agentCtx.get === 'function' &&
        (() => {
          try {
            return agentCtx.get('sessionProjections')
          } catch {
            return null
          }
        })()) ||
      getSessionProjections()
    let values = {}
    if (projSvc && typeof projSvc.getProjections === 'function') {
      try {
        const res = projSvc.getProjections(session, ['todos', 'plan', 'goal'])
        if (res && res.values && typeof res.values === 'object') values = res.values
      } catch {
        /* best effort */
      }
    }
    const todos = Array.isArray(values.todos) ? values.todos : []
    if (todos.length > 0 || hasUnfinishedTodo) {
      try {
        session.append('todo/write', { todos: [] })
      } catch {
        /* ignore */
      }
    }
    const plan = values.plan
    if (plan && (plan.active === true || plan.pending === true)) {
      try {
        session.append('plan/mode', { active: false })
      } catch {
        /* ignore */
      }
    }
    const goal = values.goal
    if (goal && goal.goal && goal.goal.id) {
      try {
        session.append('goal/change', {
          kind: 'goal/change',
          version: 1,
          operation: 'clear',
          cleared: { id: goal.goal.id, revision: (Number(goal.goal.revision) || 0) + 1 },
          clearedAt: Math.max(now(), Number(goal.updatedAt) || 0),
        })
      } catch {
        /* ignore */
      }
    }
  }

  function extractObservedStoredSeq(source) {
    if (!source || typeof source !== 'object') return null
    // Cold observations carry `persistedEventCount` before in-memory interrupted-turn
    // synthetic closers; prefer `persistedEventCount - 1` so `forkAtSeq` never over-reports.
    if (source.persistedEventCount !== undefined && source.persistedEventCount !== null) {
      const persisted = Number(source.persistedEventCount)
      return Number.isFinite(persisted) && persisted > 1 ? Math.floor(persisted) - 1 : null
    }
    return finiteSeq(source.cursor)
  }

  async function resolveObservedStoredSeq(parentSessionId, scApi) {
    const query = getSessionQuery()
    if (query && typeof query.observeSession === 'function') {
      let obs = null
      try {
        obs = await query.observeSession(parentSessionId, {
          projectionMode: 'none',
          signal: timeoutSignal ? timeoutSignal(8000) : undefined,
        })
        const seq = extractObservedStoredSeq(obs)
        if (seq !== null) return seq
      } catch {
        /* fall back to controller probe */
      } finally {
        try {
          if (obs && typeof obs[Symbol.dispose] === 'function') obs[Symbol.dispose]()
          else if (obs && typeof obs.dispose === 'function') obs.dispose()
        } catch {
          /* ignore */
        }
      }
    }
    return resolveLatestParentSeq(scApi, parentSessionId, timeoutSignal)
  }

  async function forkAndSend(input = {}) {
    if (!store) throw new Error('Sidechat 存储未就绪')
    const scApi = requireController()
    const parentSessionId = cleanId(input.parentSessionId)
    const promptText = String(input.prompt === undefined || input.prompt === null ? '' : input.prompt).trim()
    if (!parentSessionId) return { ok: false, error: '缺少父会话 ID' }
    if (!promptText) return { ok: false, error: '提问内容不能为空' }

    const title = deriveSidechatTitle(promptText)
    const explicitSeq = finiteSeq(input.atSeq)
    const sidechatSvc = getSidechat()

    let forked = null
    let nativeOrigin = null
    let forkAtSeq = explicitSeq

    if (sidechatSvc && typeof sidechatSvc.fork === 'function' && !explicitSeq) {
      // Priority 1: reuse official `@deepseek-ai/dsh-client-ui-sidechat` Host service when installed.
      forkAtSeq = await resolveObservedStoredSeq(parentSessionId, scApi)
      forked = await sidechatSvc.fork({ sessionId: parentSessionId, titlePrefix: title })
      nativeOrigin = 'side'
    } else if (typeof scApi.forkSession === 'function') {
      // Priority 2: DSH 0.4.0+ built-in `sessionController.forkSession` with native `origin: 'side'`,
      // `latest-started` cut (works even mid-turn), and inherited inbox/todos/plan/goal cleanup.
      forked = await scApi.forkSession(parentSessionId, (source) => {
        const srcOrigin = source && source.header && source.header.origin
        if (srcOrigin === 'subagent') {
          throw new Error('子智能体会话不支持发起顺便提问')
        }
        if (srcOrigin === 'side') {
          throw new Error('顺便提问会话不支持嵌套发起')
        }
        if (!forkAtSeq) {
          forkAtSeq = extractObservedStoredSeq(source)
        }
        return {
          cut: explicitSeq ? { kind: 'exact', seq: explicitSeq } : { kind: 'latest-started' },
          meta: { origin: 'side', parentSession: parentSessionId },
          beforePresetMount: (agentCtx, agent) => prepareSideChild(agentCtx, agent, title),
          afterPresetMount: (agentCtx, agent) => clearInheritedSideState(agentCtx, agent),
        }
      })
      nativeOrigin = 'side'
    } else {
      // Minimal fallback for standalone unit mocks that only implement `scApi.fork()`.
      forkAtSeq = explicitSeq || (await resolveLatestParentSeq(scApi, parentSessionId, timeoutSignal))
      const forkReq = { sessionId: parentSessionId }
      if (forkAtSeq) forkReq.atSeq = forkAtSeq
      try {
        forked = await scApi.fork(forkReq)
      } catch (err) {
        if (!explicitSeq && forkReq.atSeq && /fork-unavailable/i.test(String((err && err.message) || err))) {
          forked = await scApi.fork({ sessionId: parentSessionId })
        } else {
          throw err
        }
      }
    }

    const childSessionId = cleanId(forked && forked.sessionId)
    if (!childSessionId) throw new Error('创建顺便提问分支失败（宿主未返回 sessionId）')

    const ts = now()
    // Register IMMEDIATELY before sending prompt so total-hide invariant holds from tick 0.
    const sidechat = await store.register({
      sessionId: childSessionId,
      parentSessionId,
      parentTitle: cleanText(input.parentTitle).slice(0, 80),
      workspacePath: typeof input.workspacePath === 'string' ? input.workspacePath : '',
      forkAtSeq,
      title,
      nativeOrigin,
      archived: false,
      createdAt: ts,
      lastActiveAt: ts,
    })

    // Native DSH 0.4.0 `origin: 'side'` sessions are automatically hidden from the
    // sidebar while staying attached to their parent workspace — no `temp` workspace
    // isolation hack needed. Only isolate legacy/mock non-side children.
    if (nativeOrigin !== 'side') {
      try {
        await isolateSessionToInternal(childSessionId, 'temp', {
          archive: false,
          workspacePath: typeof input.workspacePath === 'string' ? input.workspacePath : '',
          reason: 'sidechat-create-isolate',
        })
      } catch (error) {
        onLog({
          event: 'ai-sidechat-isolate-warn',
          sessionId: childSessionId,
          message: String((error && error.message) || error).slice(0, 160),
        })
      }
    }

    const summaryStore = getTurnSummaryStore()
    if (summaryStore && typeof summaryStore.recordFork === 'function') {
      try {
        await summaryStore.recordFork({
          childSessionId,
          parentSessionId,
          forkAtSeq,
          isSidechat: true,
        })
      } catch (error) {
        onLog({
          event: 'ai-sidechat-record-fork-warn',
          sessionId: childSessionId,
          message: String((error && error.message) || error).slice(0, 160),
        })
      }
    }

    if (input.provider && input.model) {
      try {
        await selectSessionLocalModel({
          sessionId: childSessionId,
          provider: String(input.provider),
          model: String(input.model),
          reasoningEffort: input.reasoningEffort ? String(input.reasoningEffort) : '',
          agents: getAgents,
          sessionController: scApi,
          llm: getLlm,
          signal: timeoutSignal ? timeoutSignal(10000) : null,
        })
      } catch (error) {
        onLog({
          event: 'ai-sidechat-select-model-warn',
          sessionId: childSessionId,
          message: String((error && error.message) || error).slice(0, 160),
        })
      }
    }

    if (input.permissionPreset && setPermissionPreset) {
      try {
        await setPermissionPreset(childSessionId, String(input.permissionPreset))
      } catch (error) {
        onLog({
          event: 'ai-sidechat-permission-warn',
          sessionId: childSessionId,
          message: String((error && error.message) || error).slice(0, 160),
        })
      }
    }

    const requestId = `sidechat-${randomUUID().slice(0, 12)}`
    try {
      await scApi.prompt(
        {
          sessionId: childSessionId,
          requestId,
          mode: 'queue',
          content: [{ type: 'text', text: promptText }],
        },
        timeoutSignal ? timeoutSignal(20000) : undefined,
      )
    } catch (error) {
      // Initial prompt failed: dispose the empty child session if possible, otherwise keep hidden in store.
      if (disposeDisposableSession) {
        try {
          await disposeDisposableSession(childSessionId, {
            reason: 'sidechat-init-failed',
            cancel: true,
            detachAllUserWorkspaces: true,
            workspacePath: typeof input.workspacePath === 'string' ? input.workspacePath : '',
            attachFallbackKind: 'temp',
          })
          await store.remove([childSessionId])
          if (summaryStore && typeof summaryStore.purgeSessionsData === 'function') {
            await summaryStore.purgeSessionsData([childSessionId]).catch(() => {})
          }
        } catch {
          await store.markArchived(childSessionId, true).catch(() => {})
        }
      } else {
        await store.markArchived(childSessionId, true).catch(() => {})
      }
      invalidateWorkspaceSessions()
      throw error
    }

    invalidateWorkspaceSessions()
    return { ok: true, sidechat, sessionId: childSessionId }
  }

  async function close(input = {}) {
    if (!store) return { ok: false, archived: false, cancelled: false, error: 'Sidechat 存储未就绪' }
    const sessionId = cleanId(input.sessionId)
    if (!sessionId) return { ok: false, archived: false, cancelled: false, error: '缺少会话 ID' }
    return withSessionLock(sessionId, async () => {
      const existing = store.get(sessionId)
      if (!existing) {
        return { ok: false, archived: false, cancelled: false, error: '未找到该提问会话' }
      }
      // Promoted sidechats are ordinary real sessions: closing must NEVER cancel or archive them.
      if (existing.promoted === true) {
        return { ok: true, archived: false, cancelled: false, promoted: true }
      }
      const cancelIfBusy = input.cancelIfBusy !== false

      let cancelled = false
      const scApi = getSessionController()
      if (cancelIfBusy && scApi && typeof scApi.cancel === 'function') {
        let busyOrPending = false
        if (typeof scApi.state === 'function') {
          try {
            const st = await scApi.state({ sessionId }, timeoutSignal ? timeoutSignal(6000) : undefined)
            busyOrPending = Boolean(
              st &&
              (st.running === true ||
                st.busy === true ||
                st.pending === true ||
                (Array.isArray(st.pendingInput) && st.pendingInput.length > 0) ||
                (Array.isArray(st.queue) && st.queue.length > 0)),
            )
          } catch {
            /* Best effort state probe. */
          }
        }
        if (busyOrPending) {
          try {
            await scApi.cancel({ sessionId }, timeoutSignal ? timeoutSignal(5000) : undefined)
            cancelled = true
          } catch (error) {
            onLog({
              event: 'ai-sidechat-close-cancel-warn',
              sessionId,
              message: String((error && error.message) || error).slice(0, 160),
            })
          }
        }
      }

      try {
        stopPump(sessionId)
      } catch {
        /* Best effort. */
      }

      let archived = false
      try {
        await archiveSessionById(sessionId)
        archived = true
      } catch (error) {
        onLog({
          event: 'ai-sidechat-close-archive-warn',
          sessionId,
          message: String((error && error.message) || error).slice(0, 160),
        })
      }

      await store.markArchived(sessionId, true)
      invalidateWorkspaceSessions()
      return { ok: true, archived, cancelled }
    })
  }

  async function resume(input = {}) {
    if (!store) return { ok: false, error: 'Sidechat 存储未就绪' }
    const sessionId = cleanId(input.sessionId)
    if (!sessionId) return { ok: false, error: '缺少会话 ID' }
    return withSessionLock(sessionId, async () => {
      const existing = store.get(sessionId)
      if (!existing) return { ok: false, error: '未找到该提问会话' }
      if (existing.trashedByParent === true || isSessionTrashedOrPurged(sessionId)) {
        return { ok: false, error: '该提问会话已进入回收站或被清理' }
      }

      try {
        await unarchiveSessionById(sessionId)
      } catch (error) {
        onLog({
          event: 'ai-sidechat-resume-unarchive-warn',
          sessionId,
          message: String((error && error.message) || error).slice(0, 160),
        })
      }

      const updated = await store.markArchived(sessionId, false)
      invalidateWorkspaceSessions()
      return { ok: true, sidechat: updated || existing }
    })
  }

  /**
   * Promote a Sidechat session into a full ordinary session:
   *  - Native DSH 0.4.0 `origin: 'side'` sessions (immutable header): branch-promotes
   *    via `sessionController.forkSession(..., { cut: { kind: 'latest-started' } })`
   *    into a brand-new ordinary session attached to the parent workspace, records
   *    SQLite turn-summary lineage, cancels & archives the original `side` child
   *    (`stopActivity: true`), and marks `promoted: true` + `promotedSessionId` +
   *    `archived: true` so the original `side` child stays archived & hidden.
   *  - Legacy non-native Sidechats: promotes in-place by unarchiving, detaching from
   *    internal `temp`, attaching to the parent workspace, and clearing hidden state.
   */
  async function promote(input = {}) {
    if (!store) return { ok: false, error: 'Sidechat 存储未就绪' }
    const sessionId = cleanId(input.sessionId)
    if (!sessionId) return { ok: false, error: '缺少会话 ID' }
    return withSessionLock(sessionId, async () => {
      const existing = store.get(sessionId)
      if (!existing) return { ok: false, error: '未找到该提问会话' }
      if (existing.trashedByParent === true || isSessionTrashedOrPurged(sessionId)) {
        return { ok: false, error: '该提问会话已随主会话进入回收站或被清理，无法转正' }
      }
      if (existing.promoted === true) {
        return {
          ok: true,
          alreadyPromoted: true,
          sidechat: existing,
          sessionId: existing.promotedSessionId || sessionId,
          originalSessionId: sessionId,
          workspacePath: existing.workspacePath || '',
        }
      }

      // Native DSH 0.4.0 `origin: 'side'` headers are immutable: promote by forking
      // an ordinary session (`origin: undefined`) via `forkSession` with `latest-started`
      // cut (works even mid-turn or before turn 1 completes) so it inherits full sidechat
      // history and lifts `sidechat:policy`, then cancel & archive the original `side` child.
      if (existing.nativeOrigin === 'side') {
        const scApi = requireController()
        let promotedSessionId = ''
        let promotedForkAtSeq = null
        try {
          const forked =
            typeof scApi.forkSession === 'function'
              ? await scApi.forkSession(sessionId, (source) => {
                  promotedForkAtSeq = extractObservedStoredSeq(source)
                  return { cut: { kind: 'latest-started' } }
                })
              : await scApi.fork({ sessionId })
          promotedSessionId = cleanId(forked && forked.sessionId)
          if (!promotedSessionId) throw new Error('宿主未返回转正后的会话 ID')
        } catch (error) {
          const msg = String((error && error.message) || error || '分支转正失败')
          onLog({
            event: 'ai-sidechat-promote-fork-error',
            sessionId,
            message: msg.slice(0, 160),
          })
          return { ok: false, error: '转正失败（创建普通会话异常）：' + msg }
        }

        if (existing.title && typeof scApi.rename === 'function') {
          await Promise.resolve(scApi.rename({ sessionId: promotedSessionId, title: existing.title })).catch(() => {})
        }

        const summaryStore = getTurnSummaryStore()
        if (summaryStore && typeof summaryStore.recordFork === 'function') {
          await Promise.resolve(
            summaryStore.recordFork({
              childSessionId: promotedSessionId,
              parentSessionId: sessionId,
              forkAtSeq: promotedForkAtSeq,
              isSidechat: false,
            }),
          ).catch(() => {})
        }

        await cancelSessionSafe(scApi, sessionId)
        try {
          stopPump(sessionId)
        } catch {
          /* ignore */
        }
        await archiveSessionById(sessionId, { stopActivity: true }).catch(() => {})

        let syncedWs = {}
        if (syncPromotedSessionWorkspace) {
          try {
            const res = await syncPromotedSessionWorkspace({
              sessionId: promotedSessionId,
              sourceSessionId: sessionId,
              parentSessionId: existing.parentSessionId,
              workspacePath: existing.workspacePath || '',
            })
            if (res && typeof res === 'object') syncedWs = res
          } catch {
            /* best effort snapshot sync */
          }
        }
        const resolvedWorkspaceId = syncedWs.workspaceId || null
        const resolvedWorkspacePath =
          typeof syncedWs.workspacePath === 'string' && syncedWs.workspacePath
            ? syncedWs.workspacePath
            : existing.workspacePath || ''

        const updated = await store.markPromoted(sessionId, {
          workspacePath: resolvedWorkspacePath,
          promotedSessionId,
        })
        if (!updated) return { ok: false, error: '提问会话已被移除，无法转正' }
        invalidateWorkspaceSessions()
        return {
          ok: true,
          sidechat: updated,
          sessionId: promotedSessionId,
          originalSessionId: sessionId,
          promotedVia: 'fork',
          workspaceId: resolvedWorkspaceId,
          workspacePath: resolvedWorkspacePath,
        }
      }

      try {
        await unarchiveSessionById(sessionId)
      } catch (error) {
        onLog({
          event: 'ai-sidechat-promote-unarchive-warn',
          sessionId,
          message: String((error && error.message) || error).slice(0, 160),
        })
      }

      let attached = {}
      try {
        // Leave internal `temp` isolation (and any stale legacy workspace attachment)
        // cleanly before attaching to the promoted session's target user workspace.
        await Promise.resolve(detachFromInternalTemp(sessionId)).catch(() => {})
        await Promise.resolve(detachFromUserWorkspaces(sessionId, { workspacePath: existing.workspacePath })).catch(
          () => {},
        )
        const res = await attachSessionToWorkspace({
          sessionId,
          parentSessionId: existing.parentSessionId,
          workspacePath: existing.workspacePath,
        })
        if (res && typeof res === 'object') attached = res
      } catch (error) {
        const msg = String((error && error.message) || error || '绑定工作区失败')
        onLog({
          event: 'ai-sidechat-promote-attach-error',
          sessionId,
          message: msg.slice(0, 160),
        })
        // Restore internal temp isolation so the unpromoted Sidechat is never stranded in "无工作区".
        await Promise.resolve(
          isolateSessionToInternal(sessionId, 'temp', {
            archive: existing.archived === true,
            workspacePath: existing.workspacePath || '',
            reason: 'sidechat-promote-attach-rollback',
          }),
        ).catch(() => {})
        return { ok: false, error: '转正失败（绑定工作区异常）：' + msg }
      }

      // Re-verify record was not concurrently trashed/removed during async awaits.
      const stillPresent = store.get(sessionId)
      if (!stillPresent || stillPresent.trashedByParent === true || isSessionTrashedOrPurged(sessionId)) {
        await Promise.resolve(
          isolateSessionToInternal(sessionId, 'temp', {
            archive: true,
            workspacePath: existing.workspacePath || '',
            reason: 'sidechat-promote-concurrent-trash-rollback',
          }),
        ).catch(() => {})
        return { ok: false, error: '提问会话已被移除或进入回收站，无法转正' }
      }

      const resolvedPath =
        typeof attached.workspacePath === 'string' && attached.workspacePath
          ? attached.workspacePath
          : stillPresent.workspacePath
      const updated = await store.markPromoted(sessionId, resolvedPath ? { workspacePath: resolvedPath } : {})
      if (!updated) return { ok: false, error: '提问会话已被移除，无法转正' }
      invalidateWorkspaceSessions()
      return {
        ok: true,
        sidechat: updated,
        sessionId,
        workspaceId: attached.workspaceId || null,
        workspacePath: resolvedPath || '',
      }
    })
  }

  async function remove(input = {}) {
    if (!store) return { ok: true, deletedCount: 0, deletedIds: [], skippedPromotedCount: 0 }
    const all = input && input.all === true
    const parentSessionId = cleanId(input && input.parentSessionId)
    let rawIds = []
    if (all) {
      rawIds = store.list({ all: true }).map((rec) => rec.sessionId)
    } else if (Array.isArray(input && input.sessionIds) && input.sessionIds.length > 0) {
      rawIds = Array.from(new Set(input.sessionIds.map(cleanId).filter(Boolean)))
    } else if (parentSessionId) {
      rawIds = store.list({ parentSessionId }).map((rec) => rec.sessionId)
    }

    const deletedIds = []
    const artifactIds = new Set()
    let skippedPromotedCount = 0
    const scApi = getSessionController()

    for (const sid of rawIds) {
      await withSessionLock(sid, async () => {
        const rec = store.get(sid)
        if (!rec) return
        if (rec.promoted === true) {
          skippedPromotedCount += 1
          return
        }
        try {
          if (disposeDisposableSession) {
            const dispRes = await disposeDisposableSession(sid, {
              reason: 'sidechat-delete',
              cancel: true,
              detachAllUserWorkspaces: true,
              workspacePath: rec.workspacePath || '',
              attachFallbackKind: 'temp',
            })
            if (dispRes && Array.isArray(dispRes.cleanedIds)) {
              for (const cid of dispRes.cleanedIds) {
                const clean = cleanId(cid)
                if (clean) artifactIds.add(clean)
              }
            }
          } else {
            await cancelSessionSafe(scApi, sid)
            try {
              stopPump(sid)
            } catch {
              /* ignore */
            }
            await archiveSessionById(sid).catch(() => {})
            await markPurged([sid]).catch(() => {})
          }
          // Guarantee invisible purge tombstone (idempotent; never writes session-trash.json).
          await markPurged([sid]).catch(() => {})
          deletedIds.push(sid)
          artifactIds.add(sid)
        } catch (error) {
          onLog({
            event: 'ai-sidechat-delete-warn',
            sessionId: sid,
            message: String((error && error.message) || error).slice(0, 160),
          })
        }
      })
    }

    if (deletedIds.length > 0) {
      await store.remove(deletedIds)
      const purgeList = Array.from(artifactIds)
      if (hasCustomArtifactPurger) {
        // Custom purger (index.js `purgeSessionPluginArtifacts`) already purges turn-summaries.db + caches once.
        await Promise.resolve(purgeSessionArtifacts(purgeList)).catch(() => {})
      } else {
        const summaryStore = getTurnSummaryStore()
        if (summaryStore && typeof summaryStore.purgeSessionsData === 'function') {
          await summaryStore.purgeSessionsData(purgeList).catch(() => {})
        }
      }
      invalidateWorkspaceSessions()
    }
    return { ok: true, deletedCount: deletedIds.length, deletedIds, skippedPromotedCount }
  }

  return {
    list,
    forkAndSend,
    close,
    resume,
    promote,
    remove,
  }
}

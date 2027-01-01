/**
 * Host Orphan & Stray Session Patrol service.
 *
 * Read-only `scan()` discovers 4 safe categories of leftover sessions without
 * touching any active, promoted, supervisor, or retained troubleshooting runs:
 *   1. `orphan-subagent`: subagent whose parent/root session is missing, trashed, or purged
 *   2. `orphan-sidechat`: unpromoted Sidechat whose parent session is missing, trashed, or purged
 *   3. `stray-toaster`:   unarchived toaster/temp runs OR archived toaster runs beyond keep-3
 *   4. `stray-prism`:     unarchived prism runs OR archived prism runs beyond keep-3
 *
 * Confirmed `trashSelected()` routes selected items into `sessionTrash` (reversible
 * Recycle Bin entry, preserving temp `runDirs` & SQLite caches until permanent purge).
 *
 * Zero module-level mutable state.
 */
import path from 'node:path'
import { readWorkspacePath } from './host-compat.js'
import { rawFsp as fsp } from './raw-fs.js'
import {
  internalChildDir,
  isAnyInternalPath,
  isAnyPrismRunPath,
  isAnySupervisorPath,
  isAnyToasterRunPath,
  isLegacyToasterRunPath,
} from './internal-workspaces.js'
import { readProjectionTitle } from './workspace-metrics.js'

export const ORPHAN_KEEP_ARCHIVED_LIMIT = 3

export const ORPHAN_KIND_LABELS = Object.freeze({
  'orphan-subagent': '孤儿子智能体',
  'orphan-sidechat': '孤儿 Sidechat',
  'stray-toaster': '面包机残留',
  'stray-prism': '棱镜残留',
})

const KIND_ORDER = Object.freeze({
  'orphan-subagent': 0,
  'orphan-sidechat': 1,
  'stray-toaster': 2,
  'stray-prism': 3,
})

function cleanId(value) {
  return typeof value === 'string' || typeof value === 'number' ? String(value).trim() : ''
}

function shortId(id) {
  const s = cleanId(id)
  if (!s) return '未知'
  return s.length > 14 ? s.slice(0, 12) + '…' : s
}

function normSlash(value) {
  const raw = String(value == null ? '' : value)
    .trim()
    .replace(/^\\\\\?\\/, '')
  if (!raw) return ''
  let resolved = raw
  try {
    resolved = path.resolve(raw)
  } catch {
    resolved = raw
  }
  let out = resolved.replace(/\\/g, '/').replace(/\/+/g, '/')
  while (out.length > 1 && out.endsWith('/')) {
    if (/^[a-zA-Z]:\/$/.test(out)) break
    out = out.slice(0, -1)
  }
  return out.toLowerCase()
}

function isInsideDir(targetPath, parentDir) {
  const target = normSlash(targetPath)
  const parent = normSlash(parentDir)
  if (!target || !parent) return false
  if (target === parent) return true
  const prefix = parent.endsWith('/') ? parent : parent + '/'
  return target.startsWith(prefix)
}

/**
 * Only return a resolved `runDir` eligible for recursive disk deletion when it is
 * strictly an absolute per-run child directory inside `.../runs/<runId>` or legacy
 * `toaster-runs/<jobId>`, NEVER a relative path, traversal, or workspace root dir.
 */
export function extractDisposableRunDir(cwdPath, dataDir) {
  const raw = typeof cwdPath === 'string' ? cwdPath.trim() : ''
  if (!raw || !dataDir || !path.isAbsolute(raw)) return ''
  const segments = raw.split(/[\\/]+/)
  if (segments.includes('..')) return ''
  const resolved = path.resolve(raw)
  const norm = normSlash(resolved)
  const safeRoots = [
    path.join(internalChildDir(dataDir, 'toaster'), 'runs'),
    path.join(internalChildDir(dataDir, 'temp'), 'runs'),
    path.join(internalChildDir(dataDir, 'prism'), 'runs'),
    path.resolve(dataDir, 'toaster-runs'),
  ]
  for (const root of safeRoots) {
    const rootNorm = normSlash(root)
    if (!rootNorm) continue
    const prefix = rootNorm.endsWith('/') ? rootNorm : rootNorm + '/'
    if (norm.startsWith(prefix) && norm.length > prefix.length) {
      return resolved
    }
  }
  return ''
}

/**
 * Safely delete a disposable per-run directory on disk after re-validating
 * absolute containment, non-symlink `lstat`, and resolved `realpath` containment.
 */
export async function safeRemoveDisposableRunDir(rawDir, dataDir) {
  const candidate = extractDisposableRunDir(rawDir, dataDir)
  if (!candidate) return false
  let stat = null
  try {
    stat = await fsp.lstat(candidate)
  } catch {
    return false
  }
  if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) return false
  let realTarget = ''
  try {
    realTarget = await fsp.realpath(candidate)
  } catch {
    return false
  }
  // Verify realpath also lies strictly inside one of the real safe roots (prevents junction escapes).
  const safeRoots = [
    path.join(internalChildDir(dataDir, 'toaster'), 'runs'),
    path.join(internalChildDir(dataDir, 'temp'), 'runs'),
    path.join(internalChildDir(dataDir, 'prism'), 'runs'),
    path.resolve(dataDir, 'toaster-runs'),
  ]
  const realTargetNorm = normSlash(realTarget)
  let contained = false
  for (const root of safeRoots) {
    let realRoot = root
    try {
      realRoot = await fsp.realpath(root)
    } catch {
      continue
    }
    const rootNorm = normSlash(realRoot)
    const prefix = rootNorm.endsWith('/') ? rootNorm : rootNorm + '/'
    if (realTargetNorm.startsWith(prefix) && realTargetNorm.length > prefix.length) {
      contained = true
      break
    }
  }
  if (!contained) return false
  await fsp.rm(candidate, { recursive: true, force: true })
  return true
}

function extractListedItems(raw) {
  if (Array.isArray(raw)) return raw
  if (raw && Array.isArray(raw.items)) return raw.items
  if (raw && Array.isArray(raw.sessions)) return raw.sessions
  return []
}

function sessionTimestamp(item, fallback = 0) {
  if (!item || typeof item !== 'object') return fallback
  const u = Number(item.updatedAt) || 0
  const c = Number(item.createdAt) || 0
  const l = Number(item.lastActiveAt) || 0
  return Math.max(u, c, l, fallback)
}

function resolveSessionTitle(item, fallback = '') {
  if (item && typeof item === 'object') {
    if (typeof item.title === 'string' && item.title.trim()) return item.title.trim()
    const projVals = item.projections && item.projections.values
    const fromProj = projVals ? readProjectionTitle(projVals) : ''
    if (fromProj) return fromProj
  }
  return fallback || '未命名会话'
}

export function createOrphanSessionPatrol(deps = {}) {
  const dataDir = String(deps.dataDir || '').trim()
  const sessionController = typeof deps.sessionController === 'function' ? deps.sessionController : () => null
  const workspaceRegistry = typeof deps.workspaceRegistry === 'function' ? deps.workspaceRegistry : () => null
  const workspaceViews = typeof deps.workspaceViews === 'function' ? deps.workspaceViews : () => []
  const sessionTrash = deps.sessionTrash || null
  const aiSidechatStore = deps.aiSidechatStore || null
  const archivedSessionIds = typeof deps.archivedSessionIds === 'function' ? deps.archivedSessionIds : () => []
  const getActiveToasterSessionIds =
    typeof deps.getActiveToasterSessionIds === 'function' ? deps.getActiveToasterSessionIds : () => []
  const getPromotedToasterSessionIds =
    typeof deps.getPromotedToasterSessionIds === 'function' ? deps.getPromotedToasterSessionIds : () => []
  const getActivePrismSessionIds =
    typeof deps.getActivePrismSessionIds === 'function' ? deps.getActivePrismSessionIds : () => []
  const isUpstreamSessionId = typeof deps.isUpstreamSessionId === 'function' ? deps.isUpstreamSessionId : () => false
  const isSessionBusy = typeof deps.isSessionBusy === 'function' ? deps.isSessionBusy : async () => false
  const timeoutSignal = typeof deps.timeoutSignal === 'function' ? deps.timeoutSignal : null
  const keepArchivedLimit =
    Number.isFinite(Number(deps.keepArchivedLimit)) && Number(deps.keepArchivedLimit) >= 0
      ? Math.floor(Number(deps.keepArchivedLimit))
      : ORPHAN_KEEP_ARCHIVED_LIMIT
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now()
  const onLog = typeof deps.onLog === 'function' ? deps.onLog : () => {}

  /** Read-only patrol scan returning all safely trashable orphan / stray sessions. */
  async function scan() {
    const scApi = sessionController()
    let rawItems = []
    if (scApi && typeof scApi.list === 'function') {
      try {
        const res = await scApi.list({}, timeoutSignal ? timeoutSignal(12000) : undefined)
        rawItems = extractListedItems(res)
      } catch (error) {
        onLog({
          event: 'orphan-patrol-list-error',
          message: String((error && error.message) || error).slice(0, 160),
        })
        return {
          ok: false,
          error: '无法读取会话列表：' + String((error && error.message) || error),
          items: [],
          counts: { total: 0, orphanSubagent: 0, orphanSidechat: 0, strayToaster: 0, strayPrism: 0 },
        }
      }
    }

    const byId = new Map()
    for (const item of rawItems) {
      const sid = cleanId(item && (item.sessionId || item.id))
      if (sid) byId.set(sid, item)
    }

    // Collect workspace membership split between user workspaces vs internal child workspaces.
    const userWsMemberIds = new Set()
    const wsInfoBySession = new Map()
    const internalMemberKind = new Map() // sid -> 'toaster' | 'prism' | 'temp' | 'supervisor'
    const registry = workspaceRegistry()
    const toasterDir = dataDir ? internalChildDir(dataDir, 'toaster') : ''
    const tempDir = dataDir ? internalChildDir(dataDir, 'temp') : ''
    const prismDir = dataDir ? internalChildDir(dataDir, 'prism') : ''
    const supervisorDir = dataDir ? internalChildDir(dataDir, 'supervisor') : ''

    const ingestWorkspaceList = (list) => {
      for (const ws of Array.isArray(list) ? list : []) {
        if (!ws) continue
        const wsId = cleanId(ws.id || ws.workspaceId)
        const wsPath = readWorkspacePath(ws, registry)
        const isInternal = Boolean(dataDir && wsPath && isAnyInternalPath(wsPath, dataDir))
        let intKind = ''
        if (isInternal) {
          if (isAnySupervisorPath(wsPath, dataDir)) intKind = 'supervisor'
          else if (isAnyPrismRunPath(wsPath, dataDir)) intKind = 'prism'
          else if (toasterDir && isInsideDir(wsPath, toasterDir)) intKind = 'toaster'
          else if (tempDir && isInsideDir(wsPath, tempDir)) intKind = 'temp'
        }
        for (const rawSid of Array.isArray(ws.sessionIds) ? ws.sessionIds : []) {
          const sid = cleanId(rawSid)
          if (!sid) continue
          if (isInternal) {
            // Never let a lower-priority internal kind overwrite 'supervisor' protection.
            if (intKind && internalMemberKind.get(sid) !== 'supervisor') {
              internalMemberKind.set(sid, intKind)
            }
          } else {
            userWsMemberIds.add(sid)
            if (!wsInfoBySession.has(sid)) {
              wsInfoBySession.set(sid, { workspaceId: wsId || null, workspacePath: wsPath })
            }
          }
        }
      }
    }
    try {
      ingestWorkspaceList(workspaceViews())
    } catch {
      /* best effort */
    }
    if (registry && typeof registry.list === 'function') {
      try {
        ingestWorkspaceList(registry.list() || [])
      } catch {
        /* best effort */
      }
    }

    const trashEntries =
      sessionTrash && typeof sessionTrash.list === 'function' ? sessionTrash.list().entries || [] : []
    const trashedIds = new Set()
    for (const entry of trashEntries) {
      if (!entry || !entry.sessionId) continue
      trashedIds.add(entry.sessionId)
      for (const cid of entry.childSessionIds || []) trashedIds.add(cid)
      for (const scid of entry.sidechatSessionIds || []) trashedIds.add(scid)
    }
    const isPurged = (sid) =>
      Boolean(sessionTrash && typeof sessionTrash.isPurged === 'function' && sessionTrash.isPurged(sid))
    const isHiddenTrash = (sid) =>
      Boolean(sessionTrash && typeof sessionTrash.isHidden === 'function' && sessionTrash.isHidden(sid)) ||
      trashedIds.has(sid)

    const sidechatList =
      aiSidechatStore && typeof aiSidechatStore.list === 'function'
        ? aiSidechatStore.list({ all: true, includeTrashed: true })
        : []
    const sidechatById = new Map()
    const unpromotedSidechatIds = new Set()
    for (const rec of sidechatList) {
      if (!rec || !rec.sessionId) continue
      sidechatById.set(rec.sessionId, rec)
      if (rec.promoted !== true) unpromotedSidechatIds.add(rec.sessionId)
    }

    const archivedSet = new Set(
      (Array.isArray(archivedSessionIds()) ? archivedSessionIds() : []).map(cleanId).filter(Boolean),
    )
    const activeToasterIds = new Set(
      (Array.isArray(getActiveToasterSessionIds()) ? getActiveToasterSessionIds() : []).map(cleanId).filter(Boolean),
    )
    const promotedToasterIds = new Set(
      (Array.isArray(getPromotedToasterSessionIds()) ? getPromotedToasterSessionIds() : [])
        .map(cleanId)
        .filter(Boolean),
    )
    const activePrismIds = new Set(
      (Array.isArray(getActivePrismSessionIds()) ? getActivePrismSessionIds() : []).map(cleanId).filter(Boolean),
    )

    // Classify every living ordinary root session (archived normal sessions ARE still living!).
    const livingRootIds = new Set()
    for (const [sid, item] of byId.entries()) {
      if (isHiddenTrash(sid) || isPurged(sid)) continue
      if (unpromotedSidechatIds.has(sid)) continue
      const cwd = typeof item.cwd === 'string' ? item.cwd : ''
      if (dataDir && cwd && isAnyInternalPath(cwd, dataDir)) continue
      if (internalMemberKind.has(sid) && !userWsMemberIds.has(sid)) continue
      if (item.origin === 'side') continue
      const isSub =
        item.origin === 'subagent' ||
        (item.origin !== 'rewind' && Boolean(cleanId(item.parentSessionId)) && !userWsMemberIds.has(sid))
      if (isSub) continue
      livingRootIds.add(sid)
    }

    /** Resolve whether a parent chain terminates at a living root or is orphaned (and why). */
    const checkParentChain = (startParentId) => {
      let cur = cleanId(startParentId)
      if (!cur) return { orphan: true, reason: '缺少所属主会话 ID（孤儿残留）', missingParentId: '' }
      const visited = new Set()
      while (cur) {
        if (visited.has(cur)) return { orphan: true, reason: '父会话链路异常（循环引用）', missingParentId: cur }
        visited.add(cur)
        if (livingRootIds.has(cur)) return { orphan: false }
        if (isPurged(cur)) {
          return { orphan: true, reason: `所属主会话（${shortId(cur)}）已永久删除`, missingParentId: cur }
        }
        if (trashedIds.has(cur)) {
          return { orphan: true, reason: `所属主会话（${shortId(cur)}）已移入回收站`, missingParentId: cur }
        }
        const scRec = sidechatById.get(cur)
        if (scRec && scRec.promoted !== true) {
          cur = cleanId(scRec.parentSessionId)
          continue
        }
        const item = byId.get(cur)
        if (!item) {
          return { orphan: true, reason: `所属主会话（${shortId(cur)}）不存在`, missingParentId: cur }
        }
        // Active toaster/prism/supervisor or whitelisted upstream board session is alive for its subagents.
        const cwd = typeof item.cwd === 'string' ? item.cwd : ''
        if (
          activeToasterIds.has(cur) ||
          activePrismIds.has(cur) ||
          Boolean(isUpstreamSessionId(cur)) ||
          item.running === true ||
          (dataDir && cwd && isAnySupervisorPath(cwd, dataDir)) ||
          internalMemberKind.get(cur) === 'supervisor'
        ) {
          return { orphan: false }
        }
        const nextParent = cleanId(item.parentSessionId)
        if (!nextParent) {
          if (dataDir && cwd && (isAnyToasterRunPath(cwd, dataDir) || isAnyPrismRunPath(cwd, dataDir))) {
            return { orphan: false } // Covered by stray-toaster / stray-prism if parent is stray
          }
          return { orphan: true, reason: `所属主会话（${shortId(cur)}）不可用`, missingParentId: cur }
        }
        cur = nextParent
      }
      return { orphan: true, reason: '所属主会话不存在（孤儿残留）', missingParentId: '' }
    }

    const candidates = new Map() // sessionId -> candidate record

    // 1) Orphan Sidechats (`orphan-sidechat`)
    const livingSidechatIds = new Set()
    for (const rec of sidechatList) {
      if (!rec || rec.promoted === true) continue
      const sid = cleanId(rec.sessionId)
      if (!sid || isHiddenTrash(sid) || isPurged(sid)) continue
      const hostItem = byId.get(sid) || null
      if (hostItem && hostItem.running === true) {
        livingSidechatIds.add(sid)
        continue
      }
      const check = checkParentChain(rec.parentSessionId)
      if (!check.orphan && rec.trashedByParent !== true) {
        livingSidechatIds.add(sid)
        continue
      }
      const reason = check.orphan ? check.reason : '顺便提问处于已挂起状态，但回收站中已无对应主会话记录'
      candidates.set(sid, {
        sessionId: sid,
        title: rec.title || resolveSessionTitle(hostItem, '顺便问一句'),
        orphanKind: 'orphan-sidechat',
        orphanLabel: ORPHAN_KIND_LABELS['orphan-sidechat'],
        orphanReason: reason,
        parentSessionId: cleanId(rec.parentSessionId),
        workspaceId: null,
        workspacePath: rec.workspacePath || (hostItem && typeof hostItem.cwd === 'string' ? hostItem.cwd : ''),
        internalKind: rec.nativeOrigin === 'side' ? '' : 'temp',
        runDirs: [],
        archived: rec.archived === true || archivedSet.has(sid),
        updatedAt: Math.max(Number(rec.lastActiveAt) || 0, sessionTimestamp(hostItem)),
      })
    }

    // 2) Orphan Subagents (`orphan-subagent`)
    const rawOrphanSubagents = new Map()
    for (const [sid, item] of byId.entries()) {
      if (isHiddenTrash(sid) || isPurged(sid) || candidates.has(sid)) continue
      if (Boolean(isUpstreamSessionId(sid))) continue
      if (item.running === true) continue
      if (userWsMemberIds.has(sid) || sidechatById.has(sid)) continue
      const cwd = typeof item.cwd === 'string' ? item.cwd : ''
      if (dataDir && cwd && isAnyInternalPath(cwd, dataDir)) continue
      const intKind = internalMemberKind.get(sid) || ''
      if (intKind === 'supervisor' || intKind === 'toaster' || intKind === 'prism') continue
      if (item.origin === 'side' || item.origin === 'rewind') continue
      const parentId = cleanId(item.parentSessionId)
      const isSub = item.origin === 'subagent' || Boolean(parentId)
      if (!isSub) continue
      if (parentId && livingSidechatIds.has(parentId)) continue
      const check = checkParentChain(parentId)
      if (!check.orphan) continue
      const wsInfo = wsInfoBySession.get(sid) || null
      rawOrphanSubagents.set(sid, {
        sessionId: sid,
        title: resolveSessionTitle(item, `子智能体 ${shortId(sid)}`),
        orphanKind: 'orphan-subagent',
        orphanLabel: ORPHAN_KIND_LABELS['orphan-subagent'],
        orphanReason: check.reason.replace(/^所属主会话/, '父会话'),
        parentSessionId: parentId,
        workspaceId: wsInfo ? wsInfo.workspaceId : null,
        workspacePath: cwd || (wsInfo ? wsInfo.workspacePath : ''),
        internalKind: '',
        runDirs: [],
        archived: archivedSet.has(sid) || item.archived === true,
        updatedAt: sessionTimestamp(item),
      })
    }
    // Keep top-most orphan subagents, attach nested subagent children to their top-most
    // orphan parent (including orphan Sidechats already in `candidates`), and break any cycles.
    const childrenByOrphanParent = new Map()
    for (const [sid, cand] of rawOrphanSubagents.entries()) {
      if (!cand.parentSessionId) continue
      if (!childrenByOrphanParent.has(cand.parentSessionId)) childrenByOrphanParent.set(cand.parentSessionId, [])
      childrenByOrphanParent.get(cand.parentSessionId).push(sid)
    }
    const collectSubagentDescendants = (rootId, coveredSet) => {
      const descendants = []
      const q = [rootId]
      const seenDesc = new Set([rootId])
      while (q.length > 0) {
        const cur = q.shift()
        for (const cid of childrenByOrphanParent.get(cur) || []) {
          if (seenDesc.has(cid)) continue
          seenDesc.add(cid)
          if (coveredSet) coveredSet.add(cid)
          descendants.push(cid)
          q.push(cid)
        }
      }
      return descendants
    }
    const coveredSubs = new Set()
    // First attach any orphan subagents whose parent is an orphan Sidechat already in `candidates`.
    for (const [parentSid, parentCand] of candidates.entries()) {
      const nested = collectSubagentDescendants(parentSid, coveredSubs)
      if (nested.length > 0) {
        parentCand.childSessionIds = Array.from(new Set((parentCand.childSessionIds || []).concat(nested)))
      }
    }
    // Then register top-most orphan subagents.
    for (const [sid, cand] of rawOrphanSubagents.entries()) {
      if (coveredSubs.has(sid)) continue
      if (
        cand.parentSessionId &&
        (rawOrphanSubagents.has(cand.parentSessionId) || candidates.has(cand.parentSessionId))
      ) {
        continue
      }
      coveredSubs.add(sid)
      const descendants = collectSubagentDescendants(sid, coveredSubs)
      if (descendants.length > 0) cand.childSessionIds = descendants
      candidates.set(sid, cand)
    }
    // Finally, deterministically break any residual parent-cycle among orphan subagents.
    for (const [sid, cand] of rawOrphanSubagents.entries()) {
      if (coveredSubs.has(sid)) continue
      coveredSubs.add(sid)
      const descendants = collectSubagentDescendants(sid, coveredSubs)
      if (descendants.length > 0) cand.childSessionIds = descendants
      candidates.set(sid, cand)
    }

    // 3) Stray Toaster & Temp sessions (`stray-toaster`, keeping 3 most recent archived toaster sessions)
    const toasterArchived = []
    const toasterUnarchivedOrTemp = []
    for (const [sid, item] of byId.entries()) {
      if (isHiddenTrash(sid) || isPurged(sid) || candidates.has(sid)) continue
      if (Boolean(isUpstreamSessionId(sid))) continue
      if (item.running === true) continue
      if (sidechatById.has(sid) || activeToasterIds.has(sid) || promotedToasterIds.has(sid)) continue
      if (userWsMemberIds.has(sid)) continue
      if (cleanId(item.parentSessionId)) continue
      const cwd = typeof item.cwd === 'string' ? item.cwd : ''
      const intKind = internalMemberKind.get(sid) || ''
      if (intKind === 'supervisor' || intKind === 'prism' || (dataDir && cwd && isAnySupervisorPath(cwd, dataDir))) {
        continue
      }
      const isLegacyToaster = Boolean(dataDir && cwd && isLegacyToasterRunPath(cwd, dataDir))
      const isToasterPath = Boolean(dataDir && cwd && toasterDir && isInsideDir(cwd, toasterDir))
      const isTempPath = Boolean(dataDir && cwd && tempDir && isInsideDir(cwd, tempDir))
      const isToasterOrTemp =
        isLegacyToaster || isToasterPath || isTempPath || intKind === 'toaster' || intKind === 'temp'
      if (!isToasterOrTemp) continue
      const isArchived = archivedSet.has(sid) || item.archived === true
      const runDir = extractDisposableRunDir(cwd, dataDir)
      const entry = {
        sessionId: sid,
        title: resolveSessionTitle(item, isTempPath ? `临时试运行 ${shortId(sid)}` : `面包机任务 ${shortId(sid)}`),
        orphanKind: 'stray-toaster',
        orphanLabel: ORPHAN_KIND_LABELS['stray-toaster'],
        orphanReason: '',
        parentSessionId: '',
        workspaceId: null,
        workspacePath: cwd || (intKind === 'temp' ? tempDir : toasterDir),
        internalKind: isTempPath || intKind === 'temp' ? 'temp' : 'toaster',
        runDirs: runDir ? [runDir] : [],
        archived: isArchived,
        updatedAt: sessionTimestamp(item),
        _isLegacy: isLegacyToaster,
        _isTemp: isTempPath || intKind === 'temp',
      }
      if (isArchived && !isLegacyToaster && !entry._isTemp) {
        toasterArchived.push(entry)
      } else {
        entry.orphanReason = isLegacyToaster
          ? '旧版面包机目录残留的一次性会话'
          : entry._isTemp
            ? isArchived
              ? '临时区已归档的一次性试运行会话'
              : '临时区异常中断未归档的试运行会话'
            : '异常中断未归档的面包机一次性会话'
        toasterUnarchivedOrTemp.push(entry)
      }
    }
    toasterArchived.sort((a, b) => b.updatedAt - a.updatedAt || a.sessionId.localeCompare(b.sessionId))
    const toasterArchivedKept = Math.min(keepArchivedLimit, toasterArchived.length)
    for (const item of toasterArchived.slice(keepArchivedLimit)) {
      item.orphanReason = `超出最近 ${keepArchivedLimit} 条排障保留限额的面包机历史会话`
      delete item._isLegacy
      delete item._isTemp
      candidates.set(item.sessionId, item)
    }
    for (const item of toasterUnarchivedOrTemp) {
      delete item._isLegacy
      delete item._isTemp
      candidates.set(item.sessionId, item)
    }

    // 4) Stray Prism sessions (`stray-prism`, keeping 3 most recent archived prism sessions)
    const prismArchived = []
    const prismUnarchived = []
    for (const [sid, item] of byId.entries()) {
      if (isHiddenTrash(sid) || isPurged(sid) || candidates.has(sid)) continue
      if (Boolean(isUpstreamSessionId(sid))) continue
      if (item.running === true) continue
      if (sidechatById.has(sid) || activePrismIds.has(sid)) continue
      if (userWsMemberIds.has(sid)) continue
      if (cleanId(item.parentSessionId)) continue
      const cwd = typeof item.cwd === 'string' ? item.cwd : ''
      const intKind = internalMemberKind.get(sid) || ''
      const isPrism = intKind === 'prism' || Boolean(dataDir && cwd && isAnyPrismRunPath(cwd, dataDir))
      if (!isPrism) continue
      const isArchived = archivedSet.has(sid) || item.archived === true
      const runDir = extractDisposableRunDir(cwd, dataDir)
      const entry = {
        sessionId: sid,
        title: resolveSessionTitle(item, `棱镜分析 ${shortId(sid)}`),
        orphanKind: 'stray-prism',
        orphanLabel: ORPHAN_KIND_LABELS['stray-prism'],
        orphanReason: '',
        parentSessionId: '',
        workspaceId: null,
        workspacePath: cwd || prismDir,
        internalKind: 'prism',
        runDirs: runDir ? [runDir] : [],
        archived: isArchived,
        updatedAt: sessionTimestamp(item),
      }
      if (isArchived) {
        prismArchived.push(entry)
      } else {
        entry.orphanReason = '异常中断未归档的棱镜一次性分析会话'
        prismUnarchived.push(entry)
      }
    }
    prismArchived.sort((a, b) => b.updatedAt - a.updatedAt || a.sessionId.localeCompare(b.sessionId))
    const prismArchivedKept = Math.min(keepArchivedLimit, prismArchived.length)
    for (const item of prismArchived.slice(keepArchivedLimit)) {
      item.orphanReason = `超出最近 ${keepArchivedLimit} 条排障保留限额的棱镜历史会话`
      candidates.set(item.sessionId, item)
    }
    for (const item of prismUnarchived) {
      candidates.set(item.sessionId, item)
    }

    const items = Array.from(candidates.values()).sort((a, b) => {
      const kDiff = (KIND_ORDER[a.orphanKind] ?? 99) - (KIND_ORDER[b.orphanKind] ?? 99)
      if (kDiff !== 0) return kDiff
      const tDiff = (b.updatedAt || 0) - (a.updatedAt || 0)
      if (tDiff !== 0) return tDiff
      return a.sessionId.localeCompare(b.sessionId)
    })

    const counts = {
      total: items.length,
      orphanSubagent: items.filter((x) => x.orphanKind === 'orphan-subagent').length,
      orphanSidechat: items.filter((x) => x.orphanKind === 'orphan-sidechat').length,
      strayToaster: items.filter((x) => x.orphanKind === 'stray-toaster').length,
      strayPrism: items.filter((x) => x.orphanKind === 'stray-prism').length,
    }

    onLog({
      event: 'orphan-patrol-scan',
      total: counts.total,
      orphanSubagent: counts.orphanSubagent,
      orphanSidechat: counts.orphanSidechat,
      strayToaster: counts.strayToaster,
      strayPrism: counts.strayPrism,
      toasterArchivedKept,
      prismArchivedKept,
    })

    return {
      ok: true,
      scannedAt: now(),
      keepArchivedLimit,
      items,
      counts,
      retainedCounts: {
        toasterArchivedKept,
        prismArchivedKept,
      },
    }
  }

  /** Move user-confirmed orphan patrol items safely into Session Recycle Bin. */
  async function trashSelected(rawItems) {
    if (!sessionTrash || typeof sessionTrash.trashSessions !== 'function') {
      return { ok: false, error: '会话回收站服务不可用', trashedCount: 0, done: [], failed: [] }
    }
    const list = Array.isArray(rawItems) ? rawItems : []
    const requestedIds = []
    const seen = new Set()
    for (const raw of list) {
      const sid = cleanId(typeof raw === 'string' ? raw : raw && (raw.sessionId || raw.id))
      if (!sid || seen.has(sid)) continue
      seen.add(sid)
      requestedIds.push(sid)
    }

    if (requestedIds.length === 0) {
      return {
        ok: true,
        trashedCount: 0,
        done: [],
        failed: [],
        entries: sessionTrash.list().entries,
      }
    }

    let scanRes = null
    try {
      scanRes = await scan()
    } catch {
      scanRes = null
    }
    if (!scanRes || !scanRes.ok || !Array.isArray(scanRes.items)) {
      return {
        ok: false,
        error: '孤儿会话重新校验失败',
        trashedCount: 0,
        done: [],
        failed: requestedIds.map((sessionId) => ({ sessionId, error: '孤儿会话重新校验失败' })),
        entries: sessionTrash.list().entries,
      }
    }

    const verifiedById = new Map()
    for (const item of scanRes.items) {
      const id = cleanId(item && item.sessionId)
      if (id) verifiedById.set(id, item)
    }

    const normalized = []
    const failed = []

    for (const sid of requestedIds) {
      const verified = verifiedById.get(sid)
      if (!verified) {
        failed.push({ sessionId: sid, error: '该会话当前不再是可清理孤儿候选，已跳过' })
        continue
      }
      try {
        if (await isSessionBusy(sid)) {
          failed.push({ sessionId: sid, error: '会话正在运行或等待审批，已跳过' })
          continue
        }
      } catch {
        /* best effort */
      }
      const safeRunDirs = (Array.isArray(verified.runDirs) ? verified.runDirs : [])
        .map((d) => extractDisposableRunDir(d, dataDir))
        .filter(Boolean)
      const verifiedKind = typeof verified.orphanKind === 'string' ? verified.orphanKind.trim() : ''
      const safeOrphanKind = Object.prototype.hasOwnProperty.call(ORPHAN_KIND_LABELS, verifiedKind) ? verifiedKind : ''
      if (!safeOrphanKind) {
        failed.push({ sessionId: sid, error: '无效的孤儿会话类型' })
        continue
      }
      const verifiedIntKind = typeof verified.internalKind === 'string' ? verified.internalKind.trim() : ''
      const safeInternalKind =
        verifiedIntKind === 'toaster' || verifiedIntKind === 'prism' || verifiedIntKind === 'temp'
          ? verifiedIntKind
          : ''
      normalized.push({
        sessionId: sid,
        title: String(verified.title || '').trim() || sid.slice(0, 12),
        workspaceId: cleanId(verified.workspaceId) || null,
        workspacePath: typeof verified.workspacePath === 'string' ? verified.workspacePath : '',
        wasArchived: verified.archived === true,
        childSessionIds: Array.isArray(verified.childSessionIds)
          ? verified.childSessionIds.map(cleanId).filter(Boolean)
          : [],
        orphanKind: safeOrphanKind,
        orphanReason: typeof verified.orphanReason === 'string' ? verified.orphanReason.trim().slice(0, 200) : '',
        internalKind: safeInternalKind,
        runDirs: safeRunDirs,
        reason: 'orphan-patrol',
      })
    }

    if (normalized.length === 0) {
      return {
        ok: failed.length === 0,
        ...(failed.length > 0 ? { error: (failed[0] && failed[0].error) || '所选会话当前无法移入回收站' } : {}),
        trashedCount: 0,
        done: [],
        failed,
        entries: sessionTrash.list().entries,
      }
    }

    const res = await sessionTrash.trashSessions(normalized, { reason: 'orphan-patrol' })
    const done = Array.isArray(res && res.done) ? res.done : []
    const allFailed = failed.concat(Array.isArray(res && res.failed) ? res.failed : [])

    onLog({
      event: 'orphan-patrol-trash',
      requested: normalized.length,
      trashedCount: done.length,
      failedCount: allFailed.length,
    })

    return {
      ok: done.length > 0 || allFailed.length === 0,
      ...(done.length === 0 && allFailed.length > 0
        ? { error: (allFailed[0] && allFailed[0].error) || '所选会话移入回收站失败' }
        : {}),
      trashedCount: done.length,
      done,
      failed: allFailed,
      entries: Array.isArray(res && res.entries) ? res.entries : sessionTrash.list().entries,
    }
  }

  return {
    scan,
    trashSelected,
  }
}

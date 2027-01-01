/**
 * Host-side persistent Session Recycle Bin & permanent purge ledger.
 *
 * Official DeepSeek Harness (`@deepseek-ai/dsh-session-persistence`) exposes
 * `create / open / stat / list / flush` without a native physical `delete()`
 * primitive, and deleting `.jsonl.zstd` files behind its back corrupts
 * `sessionProjectionCache` (upstream issue #12884).
 *
 * Therefore this module stays strictly inside documented Host service boundaries:
 * - Trash (`trashSessions`): detaches the session from its workspace
 *   (`workspace.detachSession`), archives + unpins it via `workspaceController`,
 *   stops any passive follow pump, and records the session + its subagent subtree
 *   in `<data>/session-trash.json` so every plugin view (including `已归档`)
 *   hides it while keeping one-click restore in Recycle Bin → `会话`.
 * - Restore (`restoreSessions`): re-attaches to the original workspace, restores
 *   prior archive/pin state, and removes the trash record (unhiding subagents).
 * - Permanent delete (`purgeSessions` / `empty`): calls
 *   `sessionPersistence.delete(id)` whenever a future DSH runtime provides it;
 *   otherwise detaches/archives/unpins and records the root + subagents in
 *   `<data>/purged-sessions.json` so they vanish permanently from all plugin views.
 */
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { attachSessionExclusive, readWorkspacePath } from './host-compat.js'
import { rawFsp as fsp } from './raw-fs.js'
import { normalizePathKey } from './workspace-metrics.js'

const TRASH_FILE = 'session-trash.json'
const PURGED_FILE = 'purged-sessions.json'

function cleanId(value) {
  return typeof value === 'string' || typeof value === 'number' ? String(value).trim() : ''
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

function normalizeEntry(raw) {
  if (!raw || typeof raw !== 'object') return null
  const sessionId = cleanId(raw.sessionId)
  if (!sessionId) return null
  const runDirs = uniqueIds(raw.runDirs)
  return {
    id: cleanId(raw.id) || `strash-${randomUUID().slice(0, 12)}`,
    sessionId,
    title: String(raw.title || '').trim() || sessionId.slice(0, 12),
    workspaceId: cleanId(raw.workspaceId) || null,
    workspacePath: typeof raw.workspacePath === 'string' ? raw.workspacePath : '',
    wasArchived: raw.wasArchived === true,
    wasPinned: raw.wasPinned === true,
    childSessionIds: uniqueIds(raw.childSessionIds),
    sidechatSessionIds: uniqueIds(raw.sidechatSessionIds),
    orphanKind: typeof raw.orphanKind === 'string' ? raw.orphanKind.trim() : '',
    orphanReason: typeof raw.orphanReason === 'string' ? raw.orphanReason.trim() : '',
    internalKind: typeof raw.internalKind === 'string' ? raw.internalKind.trim() : '',
    runDirs,
    trashedAt: Number.isFinite(Number(raw.trashedAt)) && Number(raw.trashedAt) > 0 ? Number(raw.trashedAt) : Date.now(),
    reason: typeof raw.reason === 'string' && raw.reason ? raw.reason : 'user',
  }
}

async function atomicWriteJson(filePath, payload) {
  const dir = path.dirname(filePath)
  await fsp.mkdir(dir, { recursive: true })
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${randomUUID().slice(0, 6)}.tmp`
  await fsp.writeFile(tmp, JSON.stringify(payload, null, 2), 'utf8')
  try {
    await fsp.rename(tmp, filePath)
  } catch (error) {
    // Windows rename can occasionally hit EPERM if AV briefly touches the target; fallback to copy+unlink.
    try {
      await fsp.writeFile(filePath, JSON.stringify(payload, null, 2), 'utf8')
    } finally {
      await fsp.unlink(tmp).catch(() => {})
    }
  }
}

export function createSessionTrash(deps = {}) {
  const dataDir = String(deps.dataDir || '')
  const trashPath = dataDir ? path.join(dataDir, TRASH_FILE) : ''
  const purgedPath = dataDir ? path.join(dataDir, PURGED_FILE) : ''
  const workspaceRegistry = typeof deps.workspaceRegistry === 'function' ? deps.workspaceRegistry : () => null
  const workspaceController = typeof deps.workspaceController === 'function' ? deps.workspaceController : () => null
  const sessionPersistence = typeof deps.sessionPersistence === 'function' ? deps.sessionPersistence : () => null
  const archivedSessionIds = typeof deps.archivedSessionIds === 'function' ? deps.archivedSessionIds : () => []
  const pinnedSessionIds = typeof deps.pinnedSessionIds === 'function' ? deps.pinnedSessionIds : () => []
  const isSessionBusy = typeof deps.isSessionBusy === 'function' ? deps.isSessionBusy : async () => false
  const discoverDescendants = typeof deps.discoverDescendants === 'function' ? deps.discoverDescendants : async () => []
  const discoverSidechats = typeof deps.discoverSidechats === 'function' ? deps.discoverSidechats : async () => []
  const onTrashSidechats = typeof deps.onTrashSidechats === 'function' ? deps.onTrashSidechats : async () => {}
  const onRestoreSidechats = typeof deps.onRestoreSidechats === 'function' ? deps.onRestoreSidechats : async () => {}
  const onTrashOrphanEntry = typeof deps.onTrashOrphanEntry === 'function' ? deps.onTrashOrphanEntry : async () => {}
  const onRestoreOrphanEntry =
    typeof deps.onRestoreOrphanEntry === 'function' ? deps.onRestoreOrphanEntry : async () => {}
  const onPurgeSessions = typeof deps.onPurgeSessions === 'function' ? deps.onPurgeSessions : async () => {}
  const stopPump = typeof deps.stopPump === 'function' ? deps.stopPump : () => {}
  const onWorkspaceStateChanged =
    typeof deps.onWorkspaceStateChanged === 'function' ? deps.onWorkspaceStateChanged : () => {}
  const onMutated = typeof deps.onMutated === 'function' ? deps.onMutated : () => {}
  const onLog = typeof deps.onLog === 'function' ? deps.onLog : () => {}
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now()

  let loaded = false
  let entries = []
  const trashedIds = new Set()
  const purgedIds = new Set()

  function rebuildTrashedSet() {
    trashedIds.clear()
    for (const entry of entries) {
      if (!entry || !entry.sessionId) continue
      trashedIds.add(entry.sessionId)
      for (const cid of entry.childSessionIds || []) {
        trashedIds.add(cid)
      }
      for (const scid of entry.sidechatSessionIds || []) {
        trashedIds.add(scid)
      }
    }
  }

  function loadSync() {
    if (loaded) return
    loaded = true
    if (trashPath) {
      try {
        const raw = fs.readFileSync(trashPath, 'utf8')
        const parsed = JSON.parse(raw)
        const list = Array.isArray(parsed && parsed.entries) ? parsed.entries : Array.isArray(parsed) ? parsed : []
        entries = list.map(normalizeEntry).filter(Boolean)
      } catch {
        entries = []
      }
    }
    if (purgedPath) {
      try {
        const raw = fs.readFileSync(purgedPath, 'utf8')
        const parsed = JSON.parse(raw)
        const list = Array.isArray(parsed && parsed.ids) ? parsed.ids : Array.isArray(parsed) ? parsed : []
        for (const id of uniqueIds(list)) purgedIds.add(id)
      } catch {
        /* no purged file yet */
      }
    }
    rebuildTrashedSet()
  }

  async function persistTrash() {
    if (!trashPath) return
    await atomicWriteJson(trashPath, { version: 1, entries })
  }

  async function persistPurged() {
    if (!purgedPath) return
    await atomicWriteJson(purgedPath, { version: 1, ids: Array.from(purgedIds) })
  }

  function isHidden(sessionId) {
    loadSync()
    const id = cleanId(sessionId)
    if (!id) return false
    return trashedIds.has(id) || purgedIds.has(id)
  }

  function isPurged(sessionId) {
    loadSync()
    const id = cleanId(sessionId)
    if (!id) return false
    return purgedIds.has(id)
  }

  function hiddenIds() {
    loadSync()
    const out = new Set(purgedIds)
    for (const id of trashedIds) out.add(id)
    return out
  }

  function list() {
    loadSync()
    const sorted = entries
      .slice()
      .sort((a, b) => (Number(b.trashedAt) || 0) - (Number(a.trashedAt) || 0))
      .map((entry) => ({
        ...entry,
        childSessionIds: (entry.childSessionIds || []).slice(),
        sidechatSessionIds: (entry.sidechatSessionIds || []).slice(),
        runDirs: (entry.runDirs || []).slice(),
      }))
    return { entries: sorted, purgedCount: purgedIds.size }
  }

  async function resolveWorkspaceEntity(workspaceId, workspacePath, createIfMissing = false) {
    const registry = workspaceRegistry()
    if (!registry) return null
    if (workspaceId && typeof registry.get === 'function') {
      try {
        const hit = registry.get(String(workspaceId))
        if (hit) return hit
      } catch {
        /* fall through */
      }
    }
    if (workspaceId && typeof registry.list === 'function') {
      try {
        const listWs = registry.list() || []
        const hit = listWs.find((w) => w && String(w.id || w.workspaceId || '') === String(workspaceId))
        if (hit) return hit
      } catch {
        /* fall through */
      }
    }
    if (workspacePath && typeof registry.resolveByPath === 'function') {
      try {
        const hit = await registry.resolveByPath(workspacePath)
        if (hit) return hit
      } catch {
        /* fall through */
      }
    }
    if (createIfMissing && workspacePath && typeof registry.create === 'function') {
      try {
        const created = await registry.create(workspacePath)
        if (created) return created
      } catch {
        /* fall through */
      }
    }
    return null
  }

  async function detachFromWorkspace(sessionId, workspaceId, workspacePath) {
    const registry = workspaceRegistry()
    if (!registry) return
    const candidates = []
    const exact = await resolveWorkspaceEntity(workspaceId, workspacePath, false)
    if (exact) candidates.push(exact)
    const wantedPathKey = workspacePath ? normalizePathKey(workspacePath) : ''
    if (typeof registry.list === 'function') {
      try {
        for (const ws of registry.list() || []) {
          if (!ws || candidates.includes(ws)) continue
          const hasMember = Array.isArray(ws.sessionIds) && ws.sessionIds.includes(sessionId)
          const sameId = workspaceId && String(ws.id || ws.workspaceId || '') === String(workspaceId)
          const wsPath = readWorkspacePath(ws, registry)
          const samePath = wantedPathKey && Boolean(wsPath && normalizePathKey(wsPath) === wantedPathKey)
          if (hasMember || sameId || samePath) {
            candidates.push(ws)
          }
        }
      } catch {
        /* ignore */
      }
    }
    for (const ws of candidates) {
      if (typeof ws.detachSession === 'function') {
        try {
          await ws.detachSession(sessionId)
        } catch (error) {
          onLog({
            event: 'session-trash-detach-warn',
            sessionId,
            message: String((error && error.message) || error).slice(0, 160),
          })
        }
      }
    }
  }

  let opChain = Promise.resolve()
  function withLock(fn) {
    const run = opChain.then(fn, fn)
    opChain = run.catch(() => {})
    return run
  }

  /**
   * Move one or more ordinary sessions (plus their recursive subagent subtrees)
   * into the plugin Session Recycle Bin.
   */
  async function trashSessions(items, options = {}) {
    return withLock(async () => {
      loadSync()
      const rawList = Array.isArray(items) ? items : items ? [items] : []
      const skipRunningGuard = options && options.skipRunningGuard === true
      const defaultReason = typeof options.reason === 'string' && options.reason ? options.reason : 'user'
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
      const controller = workspaceController()

      const done = []
      const failed = []
      let changed = false

      for (const rawItem of rawList) {
        const item =
          typeof rawItem === 'string' ? { sessionId: rawItem } : rawItem && typeof rawItem === 'object' ? rawItem : null
        const sid = cleanId(item && (item.sessionId || item.id))
        if (!sid) continue
        if (purgedIds.has(sid)) {
          failed.push({ sessionId: sid, error: '该会话已被永久删除' })
          continue
        }

        let childIds = uniqueIds(item.childSessionIds)
        if (childIds.length === 0 && item.skipDiscoverDescendants !== true) {
          try {
            const found = await discoverDescendants(sid)
            childIds = uniqueIds(found).filter((cid) => cid !== sid)
          } catch {
            childIds = []
          }
        }

        const itemReason = item.reason || defaultReason
        const isMoveSourceReason = itemReason === 'move-source' || itemReason === 'relocate-undo-replaced'
        const treeIds = [sid].concat(childIds)
        let sidechatIds = uniqueIds(item.sidechatSessionIds)
        // When a session is moved (`move-source` / `relocate-undo-replaced`), its unpromoted sidechats
        // are migrated/remapped to the target session instead of being trashed with the source.
        if (sidechatIds.length === 0 && !isMoveSourceReason) {
          try {
            const foundSc = await discoverSidechats(treeIds)
            sidechatIds = uniqueIds(foundSc).filter((scid) => !treeIds.includes(scid))
          } catch {
            sidechatIds = []
          }
        }
        if (!skipRunningGuard) {
          let busyHit = null
          for (const tid of treeIds) {
            try {
              if (await isSessionBusy(tid)) {
                busyHit = tid
                break
              }
            } catch {
              /* best effort */
            }
          }
          if (busyHit) {
            failed.push({
              sessionId: sid,
              error:
                busyHit === sid ? '会话正在运行或等待审批，无法删除' : '会话的子智能体正在运行或等待审批，无法删除',
            })
            continue
          }
        }

        const existing = entries.find((e) => e && e.sessionId === sid) || null
        const wasArchived = existing ? existing.wasArchived : item.wasArchived === true || archivedSet.has(sid)
        const wasPinned = existing ? existing.wasPinned : item.wasPinned === true || pinnedSet.has(sid)

        for (const tid of treeIds.concat(sidechatIds)) {
          try {
            stopPump(tid)
          } catch {
            /* ignore */
          }
        }

        if (sidechatIds.length > 0) {
          for (const scid of sidechatIds) {
            await detachFromWorkspace(
              scid,
              item.workspaceId || (existing && existing.workspaceId),
              item.workspacePath || (existing && existing.workspacePath),
            )
          }
          try {
            await onTrashSidechats(sidechatIds, {
              workspaceId: item.workspaceId || (existing && existing.workspaceId) || null,
              workspacePath: item.workspacePath || (existing && existing.workspacePath) || '',
            })
          } catch (error) {
            onLog({
              event: 'session-trash-sidechat-suspend-warn',
              sessionId: sid,
              message: String((error && error.message) || error).slice(0, 160),
            })
          }
        }

        await detachFromWorkspace(
          sid,
          item.workspaceId || (existing && existing.workspaceId),
          item.workspacePath || (existing && existing.workspacePath),
        )

        const entry = normalizeEntry({
          id: existing ? existing.id : `strash-${randomUUID().slice(0, 12)}`,
          sessionId: sid,
          title: String(item.title || (existing && existing.title) || '').trim() || sid.slice(0, 12),
          workspaceId: cleanId(item.workspaceId || (existing && existing.workspaceId)) || null,
          workspacePath: String(item.workspacePath || (existing && existing.workspacePath) || ''),
          wasArchived,
          wasPinned,
          childSessionIds: uniqueIds((existing ? existing.childSessionIds : []).concat(childIds)),
          sidechatSessionIds: uniqueIds((existing ? existing.sidechatSessionIds : []).concat(sidechatIds)),
          orphanKind: String(item.orphanKind || (existing && existing.orphanKind) || '').trim(),
          orphanReason: String(item.orphanReason || (existing && existing.orphanReason) || '').trim(),
          internalKind: String(item.internalKind || (existing && existing.internalKind) || '').trim(),
          runDirs: uniqueIds(
            (existing ? existing.runDirs : []).concat(Array.isArray(item.runDirs) ? item.runDirs : []),
          ),
          trashedAt: now(),
          reason: itemReason,
        })

        if (entry.orphanKind) {
          try {
            await onTrashOrphanEntry(entry)
          } catch (error) {
            onLog({
              event: 'session-trash-orphan-isolate-warn',
              sessionId: sid,
              message: String((error && error.message) || error).slice(0, 160),
            })
          }
        }

        if (controller) {
          if (typeof controller.archiveSession === 'function') {
            try {
              const res = await controller.archiveSession({ sessionId: sid })
              if (res && Array.isArray(res.archivedSessionIds)) {
                onWorkspaceStateChanged({ archivedSessionIds: res.archivedSessionIds })
              }
            } catch {
              /* best effort */
            }
          }
          if (wasPinned && typeof controller.unpinSession === 'function') {
            try {
              const res = await controller.unpinSession({ sessionId: sid })
              if (res && Array.isArray(res.pinnedSessionIds)) {
                onWorkspaceStateChanged({ pinnedSessionIds: res.pinnedSessionIds })
              }
            } catch {
              /* best effort */
            }
          }
        }

        entries = entries.filter((e) => e && e.sessionId !== sid)
        entries.unshift(entry)
        changed = true
        done.push(entry)
      }

      if (changed) {
        rebuildTrashedSet()
        await persistTrash()
        const mutatedIds = uniqueIds(
          done.flatMap((e) => [e.sessionId].concat(e.childSessionIds || []).concat(e.sidechatSessionIds || [])),
        )
        onMutated({ kind: 'trash', sessionIds: mutatedIds })
      }

      return { ok: true, done, failed, entries: list().entries }
    })
  }

  /** Restore one or more trashed sessions (and their subagent subtrees) back to their workspaces. */
  async function restoreSessions(identifiers) {
    return withLock(async () => {
      loadSync()
      const wanted = uniqueIds(Array.isArray(identifiers) ? identifiers : identifiers ? [identifiers] : [])
      const controller = workspaceController()
      const restored = []
      const failed = []
      let changed = false

      for (const token of wanted) {
        const idx = entries.findIndex((e) => e && (e.sessionId === token || e.id === token))
        if (idx < 0) {
          failed.push({ id: token, error: '回收站中未找到该会话' })
          continue
        }
        const entry = entries[idx]
        entries.splice(idx, 1)

        try {
          if (entry.orphanKind || entry.internalKind) {
            await onRestoreOrphanEntry(entry)
            if (controller && !entry.wasArchived && typeof controller.unarchiveSession === 'function') {
              const res = await controller.unarchiveSession({ sessionId: entry.sessionId }).catch(() => null)
              if (res && Array.isArray(res.archivedSessionIds)) {
                onWorkspaceStateChanged({ archivedSessionIds: res.archivedSessionIds })
              }
            }
          } else {
            const wsEntity = await resolveWorkspaceEntity(entry.workspaceId, entry.workspacePath, true)
            if (wsEntity && typeof wsEntity.attachSession === 'function') {
              await attachSessionExclusive(wsEntity, entry.sessionId, workspaceRegistry())
            }
            if (controller) {
              if (!entry.wasArchived && typeof controller.unarchiveSession === 'function') {
                const res = await controller.unarchiveSession({ sessionId: entry.sessionId }).catch(() => null)
                if (res && Array.isArray(res.archivedSessionIds)) {
                  onWorkspaceStateChanged({ archivedSessionIds: res.archivedSessionIds })
                }
              }
              if (entry.wasPinned && typeof controller.pinSession === 'function') {
                const res = await controller.pinSession({ sessionId: entry.sessionId }).catch(() => null)
                if (res && Array.isArray(res.pinnedSessionIds)) {
                  onWorkspaceStateChanged({ pinnedSessionIds: res.pinnedSessionIds })
                }
              }
            }
          }
          if (Array.isArray(entry.sidechatSessionIds) && entry.sidechatSessionIds.length > 0) {
            try {
              await onRestoreSidechats(entry.sidechatSessionIds)
            } catch (error) {
              onLog({
                event: 'session-trash-sidechat-restore-warn',
                sessionId: entry.sessionId,
                message: String((error && error.message) || error).slice(0, 160),
              })
            }
          }
          changed = true
          restored.push(entry)
        } catch (error) {
          // Put the entry back if restoring failed hard.
          if (!entries.some((e) => e && e.id === entry.id)) {
            entries.splice(Math.min(idx, entries.length), 0, entry)
          }
          failed.push({
            id: entry.sessionId,
            title: entry.title,
            error: String((error && error.message) || error || '恢复失败'),
          })
        }
      }

      if (changed) {
        rebuildTrashedSet()
        await persistTrash()
        onMutated({ kind: 'restore', sessionIds: restored.map((e) => e.sessionId) })
      }

      return { ok: true, restored, failed, entries: list().entries }
    })
  }

  /**
   * Permanently delete trashed sessions after explicit user confirmation.
   * Uses official `sessionPersistence.delete(id)` when the Host exposes it;
   * otherwise permanently removes from Recycle Bin and records tombstones in
   * `purged-sessions.json` so they never reappear in any plugin view.
   */
  async function purgeSessions(identifiers) {
    const persistence = sessionPersistence()
    const hasNativeDelete = Boolean(persistence && typeof persistence.delete === 'function')
    let cleanupPayload = null

    const lockResult = await withLock(async () => {
      loadSync()
      const wanted = uniqueIds(Array.isArray(identifiers) ? identifiers : identifiers ? [identifiers] : [])
      const controller = workspaceController()

      const purged = []
      const failed = []
      const purgedRootIds = []
      const purgedChildIds = []
      const purgedSidechatIds = []
      const purgedAllIds = []
      let physicalDeleted = 0
      let changed = false

      for (const token of wanted) {
        const idx = entries.findIndex((e) => e && (e.sessionId === token || e.id === token))
        if (idx < 0) {
          failed.push({ id: token, error: '回收站中未找到该会话' })
          continue
        }
        const entry = entries[idx]
        const childIds = uniqueIds(entry.childSessionIds)
        let sidechatIds = uniqueIds(entry.sidechatSessionIds)
        // Also pick up any unpromoted sidechats whose parent is in this tree (e.g. legacy trash entries).
        if (entry.reason !== 'move-source' && entry.reason !== 'relocate-undo-replaced') {
          try {
            const extraSc = await discoverSidechats([entry.sessionId].concat(childIds))
            sidechatIds = uniqueIds(sidechatIds.concat(extraSc || [])).filter(
              (scid) => scid !== entry.sessionId && !childIds.includes(scid),
            )
          } catch {
            /* best effort */
          }
        }
        const treeIds = [entry.sessionId].concat(childIds)
        const allIds = uniqueIds(treeIds.concat(sidechatIds))

        for (const tid of allIds) {
          try {
            stopPump(tid)
          } catch {
            /* ignore */
          }
        }

        if (hasNativeDelete) {
          for (const tid of allIds) {
            try {
              await persistence.delete(tid)
              physicalDeleted += 1
            } catch (error) {
              onLog({
                event: 'session-trash-native-delete-warn',
                sessionId: tid,
                message: String((error && error.message) || error).slice(0, 160),
              })
            }
          }
        } else {
          for (const tid of allIds) {
            await detachFromWorkspace(tid, entry.workspaceId, entry.workspacePath)
          }
          if (controller && typeof controller.archiveSession === 'function') {
            for (const tid of allIds) {
              await controller.archiveSession({ sessionId: tid }).catch(() => {})
            }
          }
        }

        for (const tid of allIds) purgedIds.add(tid)
        purgedRootIds.push(entry.sessionId)
        purgedChildIds.push(...childIds)
        purgedSidechatIds.push(...sidechatIds)
        purgedAllIds.push(...allIds)
        const liveIdx = entries.findIndex((e) => e && e.id === entry.id)
        if (liveIdx >= 0) entries.splice(liveIdx, 1)
        changed = true
        purged.push(entry)
      }

      if (changed) {
        rebuildTrashedSet()
        await persistTrash()
        await persistPurged()
        cleanupPayload = {
          rootIds: uniqueIds(purgedRootIds),
          childIds: uniqueIds(purgedChildIds),
          sidechatIds: uniqueIds(purgedSidechatIds),
          allIds: uniqueIds(purgedAllIds),
          entries: purged.slice(),
        }
      }

      return {
        ok: true,
        purged,
        physicalDeleted,
        nativeDeleteSupported: hasNativeDelete,
        failed,
        entries: list().entries,
      }
    })

    // Run external callbacks OUTSIDE the lock because `onPurgeSessions` can call
    // `internalWorkspaces.disposeDisposableSession` -> `sessionTrash.markPurged`.
    if (cleanupPayload) {
      try {
        await onPurgeSessions(cleanupPayload)
      } catch (error) {
        onLog({
          event: 'session-trash-purge-cleanup-warn',
          message: String((error && error.message) || error).slice(0, 160),
        })
      }
      onMutated({ kind: 'purge', sessionIds: cleanupPayload.allIds })
      lockResult.entries = list().entries
    }

    return lockResult
  }

  /**
   * Directly record permanent tombstones for disposable background sessions
   * (e.g. unpromoted toaster runs) without placing them into Recycle Bin.
   */
  async function markPurged(identifiers) {
    const wanted = uniqueIds(Array.isArray(identifiers) ? identifiers : identifiers ? [identifiers] : [])
    if (wanted.length === 0) return { ok: true, added: 0 }
    const added = await withLock(async () => {
      loadSync()
      let count = 0
      let trashChanged = false
      for (const sid of wanted) {
        if (!purgedIds.has(sid)) {
          purgedIds.add(sid)
          count += 1
        }
        const before = entries.length
        entries = entries.filter((e) => e && e.sessionId !== sid)
        if (entries.length !== before) trashChanged = true
      }
      if (trashChanged) {
        rebuildTrashedSet()
        await persistTrash()
      }
      if (count > 0) {
        await persistPurged()
      }
      return count
    })
    if (added > 0) {
      onMutated({ kind: 'purge', sessionIds: wanted })
    }
    return { ok: true, added }
  }

  async function empty() {
    const allIds = await withLock(() => {
      loadSync()
      return entries.map((e) => e.sessionId)
    })
    if (allIds.length === 0) {
      return { ok: true, cleared: 0, physicalDeleted: 0, entries: [] }
    }
    const res = await purgeSessions(allIds)
    return {
      ok: true,
      cleared: res.purged.length,
      physicalDeleted: res.physicalDeleted,
      nativeDeleteSupported: res.nativeDeleteSupported,
      failed: res.failed,
      entries: res.entries,
    }
  }

  return {
    load: loadSync,
    isHidden,
    isPurged,
    hiddenIds,
    list,
    trashSessions,
    restoreSessions,
    purgeSessions,
    markPurged,
    empty,
  }
}

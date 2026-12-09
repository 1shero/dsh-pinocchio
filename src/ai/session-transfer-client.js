// Shared client coordinator for Session Move / Copy / Toaster Promote & Session Recycle Bin.
//
// Responsibilities:
// - Drives cancellable, rollback-capable Host `sessionMoveStart/Status/Cancel` jobs;
// - Renders immediate floating progress & terminal result cards inside `.fm-file-ops`
//   (no `.fm-toasts` for transfer/promote flows);
// - Enforces per-`sessionId` in-flight guards mirrored to `state.transferringSessionIds`
//   so promote buttons and drag sources never double-fire;
// - Performs optimistic `state.sessions` + `convCache` updates so single-session
//   promotion/move switches the UI in ~100ms while full `loadSessions/loadWorkspaces`
//   sync runs in the background;
// - Owns Session Recycle Bin client flows (`trashSessions`, `restoreTrashedSessions`,
//   confirmed `purgeTrashedSessions` / `emptyTrashedSessions`).
// Zero module-level mutable state.
import { guard, guardAsync } from '../core/errors.js'

const POLL_INTERVAL_MS = 50
const DONE_AUTO_DISMISS_MS = 2200
const CANCELLED_AUTO_DISMISS_MS = 2600

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function cleanId(value) {
  return typeof value === 'string' || typeof value === 'number' ? String(value).trim() : ''
}

function baseNameOf(filePath) {
  const parts = String(filePath || '')
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .split('/')
  return parts[parts.length - 1] || String(filePath || '')
}

export function createSessionTransferClient(deps) {
  const getState = deps.getState
  const patch = deps.patch
  const rpc = deps.rpc
  const describeError =
    typeof deps.describeError === 'function' ? deps.describeError : (e) => String((e && e.message) || e || '操作失败')
  const samePath =
    typeof deps.samePath === 'function'
      ? deps.samePath
      : (a, b) => String(a || '').toLowerCase() === String(b || '').toLowerCase()
  const convCache = deps.convCache || null
  const runtime = deps.runtime || null
  const folderSessions = typeof deps.folderSessions === 'function' ? deps.folderSessions : () => []
  const switchWindowSession = typeof deps.switchWindowSession === 'function' ? deps.switchWindowSession : null
  const showAiPanel = typeof deps.showAiPanel === 'function' ? deps.showAiPanel : null
  const bringToFront = typeof deps.bringToFront === 'function' ? deps.bringToFront : null
  const loadSessions = typeof deps.loadSessions === 'function' ? deps.loadSessions : null
  const loadWorkspaces = typeof deps.loadWorkspaces === 'function' ? deps.loadWorkspaces : null
  const bumpManagerRefresh = typeof deps.bumpManagerRefresh === 'function' ? deps.bumpManagerRefresh : () => {}
  const onNativeSync = typeof deps.onNativeSync === 'function' ? deps.onNativeSync : null
  const onToasterPromoted = typeof deps.onToasterPromoted === 'function' ? deps.onToasterPromoted : () => {}
  const onSessionsMoved = typeof deps.onSessionsMoved === 'function' ? deps.onSessionsMoved : null
  const onTrashMutated = typeof deps.onTrashMutated === 'function' ? deps.onTrashMutated : null
  const getLiveConvForSession =
    typeof deps.getLiveConvForSession === 'function' ? deps.getLiveConvForSession : () => null
  const notificationCenter = deps.notificationCenter || null

  const activeTimers = new Map() // jobId -> timeoutId
  const transferringSet = new Set() // sessionId currently being moved/copied/promoted
  let noticeSeq = 0
  let disposed = false

  function currentJobs() {
    const list = getState && getState().fileOps
    return Array.isArray(list) ? list : []
  }

  function syncTransferringState() {
    patch({ transferringSessionIds: Array.from(transferringSet) })
  }

  function clearTimer(jobId) {
    const timer = activeTimers.get(jobId)
    if (timer) {
      clearTimeout(timer)
      activeTimers.delete(jobId)
    }
  }

  function upsertOverlayJob(job) {
    if (!job || !job.jobId) return
    if (notificationCenter && typeof notificationCenter.upsertTask === 'function') {
      notificationCenter.upsertTask(Object.assign({}, job, { visible: true }), {
        onCancel: job.cancellable ? cancelJob : undefined,
      })
      return
    }
    const list = currentJobs()
    const index = list.findIndex((item) => item && item.jobId === job.jobId)
    const entry = Object.assign({}, job, { visible: true })
    if (index < 0) {
      patch({ fileOps: list.concat([entry]) })
      return
    }
    const next = list.slice()
    next[index] = Object.assign({}, list[index], entry, { visible: true })
    patch({ fileOps: next })
  }

  function dismissJob(jobId) {
    const id = cleanId(jobId)
    if (!id) return
    clearTimer(id)
    if (notificationCenter && typeof notificationCenter.dismiss === 'function') {
      notificationCenter.dismiss(id)
      return
    }
    const list = currentJobs()
    if (!list.some((item) => item && item.jobId === id)) return
    patch({ fileOps: list.filter((item) => !item || item.jobId !== id) })
  }

  function scheduleDismiss(jobId, ms) {
    clearTimer(jobId)
    if (!Number.isFinite(ms) || ms <= 0) return
    const timer = setTimeout(() => {
      activeTimers.delete(jobId)
      dismissJob(jobId)
    }, ms)
    if (timer && typeof timer.unref === 'function') timer.unref()
    activeTimers.set(jobId, timer)
  }

  function settleOverlayJob(jobId, spec, fallbackMs = 0) {
    const opts = spec && typeof spec === 'object' ? spec : {}
    if (notificationCenter && typeof notificationCenter.settleTask === 'function') {
      notificationCenter.settleTask(
        jobId,
        Object.assign({}, opts, {
          label: opts.label || opts.title || '会话操作',
          detailText: opts.detailText !== undefined ? opts.detailText : opts.detail || '',
          autoDismissMs: fallbackMs,
        }),
      )
      return
    }
    upsertOverlayJob(
      Object.assign({}, opts, {
        jobId,
        label: opts.label || opts.title || '会话操作',
        detailText: opts.detailText !== undefined ? opts.detailText : opts.detail || '',
        phase: 'done',
        cancellable: false,
        dismissible: true,
        visible: true,
      }),
    )
    if (fallbackMs > 0) scheduleDismiss(jobId, fallbackMs)
  }

  function showNotice({ title, detail = '', status = 'done', currentName = '', autoDismissMs = 0 }) {
    if (notificationCenter && typeof notificationCenter.showNotice === 'function') {
      return notificationCenter.showNotice({
        idPrefix: 'snt',
        kind: 'sessionNotice',
        label: title || '会话操作',
        detailText: detail,
        currentName,
        status,
        autoDismissMs,
      })
    }
    const jobId = 'snt-' + Date.now().toString(36) + '-' + (noticeSeq += 1)
    upsertOverlayJob({
      jobId,
      kind: 'sessionNotice',
      label: title || '会话操作',
      status,
      phase: 'done',
      detailText: detail,
      currentName,
      cancellable: false,
      dismissible: true,
      visible: true,
    })
    if (autoDismissMs > 0) {
      scheduleDismiss(jobId, autoDismissMs)
    }
    return jobId
  }

  function isSessionTransferring(sessionId) {
    const sid = cleanId(sessionId)
    return Boolean(sid && transferringSet.has(sid))
  }

  /** Resolve workspaceId from in-memory `state.workspaces` first (avoids an extra `workspaceCreate` RPC). */
  function findWorkspaceByPathInMemory(targetPath) {
    if (!targetPath) return null
    const list = (getState && getState().workspaces) || []
    let best = null
    for (const ws of list) {
      if (!ws || !ws.path) continue
      if (samePath(ws.path, targetPath)) return ws
      const normWs = String(ws.path).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
      const normTarget = String(targetPath).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
      if (normTarget.startsWith(normWs + '/')) {
        if (!best || normWs.length > best.normLen) best = { ws, normLen: normWs.length }
      }
    }
    return best ? best.ws : null
  }

  function findWorkspaceByIdInMemory(workspaceId) {
    const wid = cleanId(workspaceId)
    if (!wid) return null
    const list = (getState && getState().workspaces) || []
    return list.find((ws) => ws && cleanId(ws.id) === wid) || null
  }

  function toOverlaySnapshot(job, extra = {}) {
    const totalNodes = Math.max(1, Number(job.totalNodes) || Number(job.totalItems) || 1)
    const completedNodes = Math.max(0, Number(job.completedNodes) || Number(job.completedItems) || 0)
    const totalItems = Math.max(1, Number(job.totalItems) || 1)
    const completedItems = Math.max(0, Number(job.completedItems) || 0)
    const isRunning = job.status === 'running'
    const isCancelling = job.status === 'cancelling' || job.status === 'rolling-back' || job.phase === 'rolling-back'
    let detailText = extra.detailText || ''
    if (!detailText) {
      if (isCancelling) {
        detailText = '正在取消并回滚已创建的会话…'
      } else if (job.phase === 'scanning') {
        detailText = '正在检查会话与子智能体…'
      } else if (totalItems > 1) {
        detailText =
          `${Math.min(completedItems, totalItems)} / ${totalItems} 个会话` +
          (totalNodes > totalItems ? `（${Math.min(completedNodes, totalNodes)} / ${totalNodes} 节点）` : '')
      } else if (totalNodes > 1) {
        detailText = `正在迁移主会话与子智能体（${Math.min(completedNodes, totalNodes)} / ${totalNodes}）`
      } else if (job.mode === 'promote') {
        detailText = '正在导入完整会话历史…'
      } else if (job.mode === 'copy') {
        detailText = '正在复制完整会话历史…'
      } else {
        detailText = '正在移动完整会话历史…'
      }
    }
    return Object.assign(
      {
        jobId: String(job.jobId),
        kind: job.kind || 'sessionMove',
        label: job.label || '正在处理会话',
        status: job.status || 'running',
        phase: job.phase || 'processing',
        totalItems: totalNodes > 1 ? totalNodes : totalItems,
        completedItems: totalNodes > 1 ? completedNodes : completedItems,
        totalFiles: 0,
        completedFiles: 0,
        totalBytes: 0,
        completedBytes: 0,
        scanComplete: job.phase !== 'scanning',
        currentName: job.currentName || '',
        detailText,
        cancellable: isRunning,
        dismissible: !isRunning && !isCancelling,
        visible: true,
      },
      extra,
    )
  }

  /** Optimistically copy conversation rows & patch `state.sessions` for instant 0ms switching. */
  function applyOptimisticMoveResult({ mode, moved, targetWorkspacePath }) {
    if (!Array.isArray(moved) || moved.length === 0) return
    const state = getState()
    const currentSessions = Array.isArray(state.sessions) ? state.sessions.slice() : []
    const removedOriginals = new Set()

    for (const item of moved) {
      if (!item || !item.targetSessionId) continue
      // Seed convCache so target window renders messages immediately with zero loading flash.
      if (convCache && typeof convCache.cloneTo === 'function') {
        const cloned = convCache.cloneTo(item.originalSessionId, item.targetSessionId)
        if (!cloned) {
          const liveConv = getLiveConvForSession(item.originalSessionId)
          if (liveConv && typeof convCache.set === 'function') {
            convCache.set(item.originalSessionId, liveConv)
            convCache.cloneTo(item.originalSessionId, item.targetSessionId)
          }
        }
      }
      if (mode === 'move' && item.originalSessionId) {
        removedOriginals.add(item.originalSessionId)
      }
      const cwd = item.workspacePath || targetWorkspacePath || ''
      const existingIdx = currentSessions.findIndex((s) => s && s.sessionId === item.targetSessionId)
      const summary = {
        sessionId: item.targetSessionId,
        cwd,
        running: false,
        blank: false,
        updatedAt: Number(item.updatedAt) || Date.now(),
        title: item.title || null,
        origin: null,
        parentSessionId: null,
        workspaceMember: true,
      }
      if (existingIdx >= 0) currentSessions[existingIdx] = Object.assign({}, currentSessions[existingIdx], summary)
      else currentSessions.unshift(summary)
    }

    const nextPatch = {
      sessions:
        removedOriginals.size > 0
          ? currentSessions.filter((s) => s && !removedOriginals.has(s.sessionId))
          : currentSessions,
    }
    if (Array.isArray(state.workspaces) && state.workspaces.length > 0) {
      let workspacesChanged = false
      const nextWorkspaces = state.workspaces.map((ws) => {
        if (!ws) return ws
        let sids = Array.isArray(ws.sessionIds) ? ws.sessionIds.slice() : []
        let wsChanged = false
        if (removedOriginals.size > 0) {
          const filtered = sids.filter((id) => !removedOriginals.has(id))
          if (filtered.length !== sids.length) {
            sids = filtered
            wsChanged = true
          }
        }
        const matchesTarget =
          (targetWorkspacePath && ws.path && samePath(ws.path, targetWorkspacePath)) ||
          moved.some((m) => m && m.workspaceId && cleanId(ws.id) === cleanId(m.workspaceId))
        if (matchesTarget) {
          for (const m of moved) {
            if (m && m.attached !== false && m.targetSessionId && !sids.includes(m.targetSessionId)) {
              sids.unshift(m.targetSessionId)
              wsChanged = true
            }
          }
        }
        if (wsChanged) {
          workspacesChanged = true
          return Object.assign({}, ws, { sessionIds: sids })
        }
        return ws
      })
      if (workspacesChanged) nextPatch.workspaces = nextWorkspaces
    }
    if (removedOriginals.size > 0) {
      const archived = Array.isArray(state.archivedIds) ? state.archivedIds : []
      const pinned = Array.isArray(state.pinnedIds) ? state.pinnedIds : []
      nextPatch.archivedIds = archived.filter((id) => !removedOriginals.has(id))
      let nextPinned = pinned.filter((id) => !removedOriginals.has(id))
      for (const item of moved) {
        if (item && item.pinned && item.targetSessionId && !nextPinned.includes(item.targetSessionId)) {
          nextPinned = [item.targetSessionId].concat(nextPinned)
        }
      }
      nextPatch.pinnedIds = nextPinned
    } else {
      const newlyPinned = moved.filter((m) => m && m.pinned && m.targetSessionId).map((m) => m.targetSessionId)
      if (newlyPinned.length > 0) {
        const pinned = Array.isArray(state.pinnedIds) ? state.pinnedIds.slice() : []
        for (const sid of newlyPinned) {
          if (!pinned.includes(sid)) pinned.unshift(sid)
        }
        nextPatch.pinnedIds = pinned
      }
    }
    patch(nextPatch)
  }

  /** Recover any open File Manager windows that were displaying a session that just moved away or was trashed. */
  function recoverWindowsShowingSessions(removedIds, excludeWinId = '') {
    const removedSet = new Set(Array.isArray(removedIds) ? removedIds.map(cleanId).filter(Boolean) : [])
    if (removedSet.size === 0 || !switchWindowSession) return
    const state = getState()
    for (const win of Array.isArray(state.windows) ? state.windows : []) {
      if (!win || win.kind === 'trash' || (excludeWinId && win.id === excludeWinId)) continue
      const activeSid =
        runtime && typeof runtime.activeSessionOf === 'function' ? cleanId(runtime.activeSessionOf(win.id)) : ''
      const units = runtime && typeof runtime.unitsOfWindow === 'function' ? runtime.unitsOfWindow(win.id) : []
      const matchingUnits = units.filter((u) => u && removedSet.has(cleanId(u.sessionId)))
      const survivingUnits = units.filter((u) => u && !removedSet.has(cleanId(u.sessionId)))
      const showingRemoved = (activeSid && removedSet.has(activeSid)) || matchingUnits.length > 0
      if (!showingRemoved) continue
      if (
        survivingUnits.length > 0 &&
        matchingUnits.length > 0 &&
        runtime &&
        typeof runtime.removeAiUnit === 'function'
      ) {
        for (const unit of matchingUnits) {
          if (unit && unit.id) runtime.removeAiUnit(unit.id)
        }
        if (activeSid && removedSet.has(activeSid)) {
          const afterSid = typeof runtime.activeSessionOf === 'function' ? cleanId(runtime.activeSessionOf(win.id)) : ''
          if (!afterSid || removedSet.has(afterSid)) {
            const fallbackSid = cleanId(survivingUnits[0] && survivingUnits[0].sessionId)
            if (fallbackSid) switchWindowSession(win.id, fallbackSid).catch(() => {})
          }
        }
        continue
      }
      const remaining = (folderSessions(win.path) || []).filter(
        (s) => s && s.sessionId && !removedSet.has(cleanId(s.sessionId)),
      )
      const nextSid = remaining.length > 0 && remaining[0] ? remaining[0].sessionId : ''
      switchWindowSession(win.id, nextSid).catch(() => {})
    }
  }

  function refreshInBackground() {
    if (onNativeSync) Promise.resolve(onNativeSync()).catch(() => {})
    if (loadSessions) Promise.resolve(loadSessions()).catch(() => {})
    if (loadWorkspaces) Promise.resolve(loadWorkspaces()).catch(() => {})
    bumpManagerRefresh()
  }

  /**
   * Core transfer runner (`move` | `copy` | `promote`).
   * Immediate `.fm-file-ops` card, single & batch cancel + rollback, optimistic UI switch.
   */
  async function startTransfer(options = {}) {
    const mode = options.mode === 'copy' ? 'copy' : options.mode === 'promote' ? 'promote' : 'move'
    const rawItems = Array.isArray(options.items)
      ? options.items
      : Array.isArray(options.sessionIds)
        ? options.sessionIds
        : options.sessionId
          ? [options.sessionId]
          : []
    const items = []
    const seen = new Set()
    for (const raw of rawItems) {
      const obj = typeof raw === 'string' ? { sessionId: raw } : raw && typeof raw === 'object' ? raw : null
      const sid = cleanId(obj && (obj.sessionId || obj.id))
      if (!sid || seen.has(sid)) continue
      seen.add(sid)
      items.push({
        sessionId: sid,
        title: typeof obj.title === 'string' ? obj.title : '',
        overrideTitle: typeof obj.overrideTitle === 'string' ? obj.overrideTitle : '',
        sourceWorkspaceId: cleanId(obj.sourceWorkspaceId || obj.workspaceId) || '',
        sourceWorkspacePath:
          typeof obj.sourceWorkspacePath === 'string'
            ? obj.sourceWorkspacePath
            : typeof obj.cwd === 'string'
              ? obj.cwd
              : '',
      })
    }
    if (items.length === 0) return null

    // Frontend double-click / concurrent transfer guard.
    const inFlightHits = items.filter((it) => transferringSet.has(it.sessionId))
    const freshItems = items.filter((it) => !transferringSet.has(it.sessionId))
    if (freshItems.length === 0) {
      showNotice({
        title: mode === 'promote' ? '会话正在转正中' : '会话正在转移中',
        detail: '请等待当前操作完成或点击取消',
        status: 'blocked',
        currentName: inFlightHits[0].title || '',
        autoDismissMs: 2400,
      })
      return { ok: false, alreadyInFlight: true }
    }

    const targetWin = options.targetWin || null
    let targetWorkspacePath = String(options.targetWorkspacePath || (targetWin && targetWin.path) || '').trim()
    let targetWorkspaceId = cleanId(options.targetWorkspaceId || options.workspaceId)
    let targetWorkspaceTitle = String(options.targetWorkspaceTitle || '').trim()

    if (!targetWorkspaceId && targetWorkspacePath) {
      const matched = findWorkspaceByPathInMemory(targetWorkspacePath)
      if (matched) {
        targetWorkspaceId = cleanId(matched.id)
        if (!targetWorkspaceTitle) targetWorkspaceTitle = matched.title || baseNameOf(matched.path)
      }
    } else if (targetWorkspaceId && !targetWorkspacePath) {
      const matched = findWorkspaceByIdInMemory(targetWorkspaceId)
      if (matched) {
        targetWorkspacePath = matched.path || ''
        if (!targetWorkspaceTitle) targetWorkspaceTitle = matched.title || baseNameOf(matched.path)
      }
    }
    if (!targetWorkspaceTitle && targetWorkspacePath) {
      targetWorkspaceTitle = baseNameOf(targetWorkspacePath)
    }

    if (!targetWorkspaceId && !targetWorkspacePath) {
      showNotice({
        title: mode === 'promote' ? '无法转正会话' : '无法移动会话',
        detail: '缺少目标工作区信息',
        status: 'error',
      })
      return null
    }

    // Immediate local lock before RPC round-trip so rapid double-clicks are blocked synchronously.
    const lockedIds = freshItems.map((it) => it.sessionId)
    for (const sid of lockedIds) transferringSet.add(sid)
    syncTransferringState()

    const placeholderId = 'smv-local-' + Date.now().toString(36) + '-' + (noticeSeq += 1)
    const pendingLabel =
      mode === 'promote'
        ? '正在转正会话'
        : mode === 'copy'
          ? freshItems.length > 1
            ? `正在复制 ${freshItems.length} 个会话`
            : '正在复制会话'
          : freshItems.length > 1
            ? `正在移动 ${freshItems.length} 个会话`
            : `正在移动会话到 ${targetWorkspaceTitle || '目标工作区'}`

    upsertOverlayJob({
      jobId: placeholderId,
      kind: mode === 'promote' ? 'sessionPromote' : mode === 'copy' ? 'sessionCopy' : 'sessionMove',
      label: pendingLabel,
      status: 'running',
      phase: 'scanning',
      totalItems: freshItems.length,
      completedItems: 0,
      currentName: freshItems[0].title || '',
      detailText: mode === 'promote' ? '正在导入完整会话历史…' : '正在准备迁移会话与子智能体…',
      cancellable: false,
      dismissible: false,
      visible: true,
    })

    let jobId = ''
    try {
      const startPayload =
        mode === 'promote'
          ? {
              mode: 'promote',
              sessionId: freshItems[0].sessionId,
              toasterId: options.toasterId || '',
              label: options.label || '',
              title: options.title || freshItems[0].title || '',
              workspaceId: targetWorkspaceId || undefined,
              targetWorkspaceId: targetWorkspaceId || undefined,
              workspacePath: targetWorkspacePath,
              targetWorkspacePath,
              workspaceKey: options.workspaceKey || '',
              targetWorkspaceTitle,
            }
          : {
              mode,
              items: freshItems,
              targetWorkspaceId: targetWorkspaceId || undefined,
              targetWorkspacePath,
              targetWorkspaceTitle,
            }

      const started = await rpc('sessionMoveStart', startPayload)
      dismissJob(placeholderId)

      if (!started || started.ok === false) {
        showNotice({
          title: mode === 'promote' ? '会话转正失败' : mode === 'copy' ? '复制会话失败' : '移动会话失败',
          detail: (started && started.error) || '任务启动失败',
          status: 'error',
        })
        return started
      }

      // Already promoted into this workspace: switch immediately and show brief info card.
      if (started.alreadyPromoted && started.promoted) {
        const targetSid = started.promoted.targetSessionId || started.promoted.sessionId
        if (targetWin && targetWin.id && targetSid && switchWindowSession) {
          if (bringToFront) bringToFront(targetWin.id)
          if (showAiPanel) showAiPanel(targetWin.id)
          switchWindowSession(targetWin.id, targetSid).catch(() => {})
        }
        onToasterPromoted({
          originalSessionId: freshItems[0].sessionId,
          promoted: started.promoted,
          win: targetWin,
        })
        showNotice({
          title: '已打开已转正的正式会话',
          detail: targetWorkspaceTitle ? `目标工作区：${targetWorkspaceTitle}` : '',
          status: 'done',
          autoDismissMs: DONE_AUTO_DISMISS_MS,
        })
        return started
      }

      const job = started.job
      if (!job || !job.jobId) {
        showNotice({
          title: mode === 'promote' ? '会话转正失败' : '移动会话失败',
          detail: '未返回有效的任务 ID',
          status: 'error',
        })
        return null
      }

      jobId = String(job.jobId)
      upsertOverlayJob(toOverlaySnapshot(job))

      let latest = job
      while (
        !disposed &&
        latest &&
        (latest.status === 'running' || latest.status === 'cancelling' || latest.status === 'rolling-back')
      ) {
        await sleep(POLL_INTERVAL_MS)
        if (disposed) break
        const next = await rpc('sessionMoveStatus', { jobId })
        if (disposed || !next) break
        latest = next
        if (latest.status === 'running' || latest.status === 'cancelling' || latest.status === 'rolling-back') {
          upsertOverlayJob(toOverlaySnapshot(latest))
        }
      }

      if (!latest) {
        dismissJob(jobId)
        return null
      }

      const res = latest.result || {}
      const moved = Array.isArray(res.moved) ? res.moved : []
      const skipped = Array.isArray(res.skipped) ? res.skipped : []
      const failed = Array.isArray(res.failed) ? res.failed : []
      const finalTargetPath = latest.targetWorkspacePath || targetWorkspacePath
      const finalTargetTitle = latest.targetWorkspaceTitle || targetWorkspaceTitle || baseNameOf(finalTargetPath)

      if (latest.status === 'cancelled') {
        const rb = latest.rollback || res.rollback || {}
        const rbParts = []
        if (rb.reverted > 0) rbParts.push(`已移入回收站 ${rb.reverted} 条新副本`)
        if (rb.restoredSources > 0) rbParts.push(`已还原 ${rb.restoredSources} 条原会话`)
        settleOverlayJob(
          jobId,
          toOverlaySnapshot(latest, {
            label: mode === 'promote' ? '已取消转正并回滚' : mode === 'copy' ? '已取消复制并回滚' : '已取消移动并回滚',
            status: 'cancelled',
            phase: 'done',
            detailText: rbParts.join(' · ') || '已中止并恢复原状',
            cancellable: false,
            dismissible: true,
          }),
          CANCELLED_AUTO_DISMISS_MS,
        )
        refreshInBackground()
        return latest
      }

      // Apply optimistic updates & instant window switch when at least 1 session succeeded.
      if (moved.length > 0) {
        applyOptimisticMoveResult({ mode, moved, targetWorkspacePath: finalTargetPath })
        if (mode === 'promote') {
          const first = moved[0]
          onToasterPromoted({
            originalSessionId: first.originalSessionId,
            promoted: {
              originalSessionId: first.originalSessionId,
              sessionId: first.targetSessionId,
              targetSessionId: first.targetSessionId,
              workspacePath: first.workspacePath || finalTargetPath,
              title: first.title,
              mode: first.mode || 'native-clone',
            },
            win: targetWin,
          })
        }
        // Window-to-window / Toaster promote: switch target window immediately and recover source windows!
        if (options.focusTargetWindow !== false && targetWin && targetWin.id && switchWindowSession) {
          const focusSid = moved[0].targetSessionId
          if (bringToFront) bringToFront(targetWin.id)
          if (showAiPanel) showAiPanel(targetWin.id)
          switchWindowSession(targetWin.id, focusSid).catch(() => {})
        }
        if (mode === 'move') {
          if (onSessionsMoved) {
            onSessionsMoved({
              mode,
              moved,
              sidechatRemaps: Array.isArray(res.sidechatRemaps) ? res.sidechatRemaps : [],
              targetWorkspacePath: finalTargetPath,
              targetWinId: targetWin ? targetWin.id : '',
            })
          }
          recoverWindowsShowingSessions(
            moved.map((m) => m.originalSessionId),
            targetWin ? targetWin.id : '',
          )
        }
        refreshInBackground()
      }

      // Build concise terminal card state inside `.fm-file-ops`.
      const totalSubagents = moved.reduce((acc, m) => acc + (Number(m && m.subagentCount) || 0), 0)
      if (moved.length > 0 && failed.length === 0 && skipped.length === 0) {
        const titleDone =
          mode === 'promote'
            ? `已转正到 ${finalTargetTitle}`
            : mode === 'copy'
              ? moved.length > 1
                ? `已复制 ${moved.length} 个会话到 ${finalTargetTitle}`
                : `已复制到 ${finalTargetTitle}`
              : moved.length > 1
                ? `已移动 ${moved.length} 个会话到 ${finalTargetTitle}`
                : `已移动到 ${finalTargetTitle}`
        const detailDone =
          totalSubagents > 0
            ? `含 ${totalSubagents} 个子智能体 · 零模型调用`
            : mode === 'promote'
              ? '完整会话历史已导入，可直接接着聊'
              : mode === 'copy'
                ? '原会话已保留'
                : '原会话已移入会话回收站'
        settleOverlayJob(
          jobId,
          toOverlaySnapshot(latest, {
            label: titleDone,
            status: 'done',
            phase: 'done',
            detailText: detailDone,
            currentName: moved.length === 1 ? moved[0].title || '' : '',
            cancellable: false,
            dismissible: true,
          }),
          DONE_AUTO_DISMISS_MS,
        )
      } else if (moved.length > 0) {
        const parts = [`成功 ${moved.length} 个`]
        if (skipped.length > 0) parts.push(`跳过 ${skipped.length} 个（${skipped[0].error || '已拦截'}）`)
        if (failed.length > 0) parts.push(`失败 ${failed.length} 个（${failed[0].error || '出错'}）`)
        upsertOverlayJob(
          toOverlaySnapshot(latest, {
            label: mode === 'copy' ? '部分会话复制完成' : '部分会话移动完成',
            status: failed.length > 0 ? 'error' : 'blocked',
            phase: 'done',
            detailText: parts.join(' · '),
            cancellable: false,
            dismissible: true,
          }),
        )
      } else if (skipped.length > 0 && failed.length === 0) {
        upsertOverlayJob(
          toOverlaySnapshot(latest, {
            label: mode === 'promote' ? '暂无法转正会话' : mode === 'copy' ? '暂无法复制会话' : '暂无法移动会话',
            status: 'blocked',
            phase: 'done',
            detailText: skipped[0].error || '目标会话当前不可移动',
            cancellable: false,
            dismissible: true,
          }),
        )
      } else {
        upsertOverlayJob(
          toOverlaySnapshot(latest, {
            label: mode === 'promote' ? '会话转正失败' : mode === 'copy' ? '复制会话失败' : '移动会话失败',
            status: 'error',
            phase: 'done',
            detailText: (failed[0] && failed[0].error) || latest.error || '操作失败',
            cancellable: false,
            dismissible: true,
          }),
        )
      }

      return latest
    } catch (error) {
      dismissJob(placeholderId)
      if (jobId) dismissJob(jobId)
      showNotice({
        title: mode === 'promote' ? '会话转正失败' : '移动会话失败',
        detail: describeError(error),
        status: 'error',
      })
      return null
    } finally {
      for (const sid of lockedIds) transferringSet.delete(sid)
      syncTransferringState()
    }
  }

  async function cancelJob(jobId) {
    const id = cleanId(jobId)
    if (!id) return null
    const existing = currentJobs().find((item) => item && item.jobId === id)
    if (existing) {
      upsertOverlayJob(
        Object.assign({}, existing, { status: 'cancelling', detailText: '正在取消并回滚…', cancellable: false }),
      )
    }
    try {
      return await rpc('sessionMoveCancel', { jobId: id })
    } catch {
      return null
    }
  }

  async function loadTrashedSessions() {
    try {
      const res = await rpc('sessionTrashList')
      const entries = Array.isArray(res && res.entries) ? res.entries : []
      patch({ trashedSessions: entries })
      return entries
    } catch {
      return (getState && getState().trashedSessions) || []
    }
  }

  /** Direct move to Session Recycle Bin (no confirm dialog per Q14). */
  async function trashSessions(rawItems, options = {}) {
    const list = (Array.isArray(rawItems) ? rawItems : rawItems ? [rawItems] : [])
      .map((item) => (typeof item === 'string' ? { sessionId: item } : item))
      .filter((item) => item && cleanId(item.sessionId || item.id))
      .map((item) => ({
        sessionId: cleanId(item.sessionId || item.id),
        title: String(item.title || item.sessionTitle || '').trim(),
        workspaceId: cleanId(item.workspaceId) || undefined,
        workspacePath: String(item.workspacePath || item.cwd || ''),
      }))
    if (list.length === 0) return null

    const jobId = 'snt-run-' + Date.now().toString(36) + '-' + (noticeSeq += 1)
    const runningLabel = list.length > 1 ? `正在删除 ${list.length} 个会话` : '正在删除会话'
    upsertOverlayJob({
      jobId,
      kind: 'sessionTrash',
      label: runningLabel,
      status: 'running',
      phase: 'deleting',
      totalItems: list.length,
      completedItems: 0,
      scanComplete: true,
      currentName: list[0].title || sessionItemTitle(list[0], list[0].sessionId),
      detailText: '正在移入会话回收站…',
      cancellable: false,
      visible: true,
    })

    try {
      const res = await rpc('sessionTrash', { items: list, reason: options.reason || 'user' })
      const done = Array.isArray(res && res.done) ? res.done : []
      const failed = Array.isArray(res && res.failed) ? res.failed : []
      const entries = Array.isArray(res && res.entries) ? res.entries : null

      if (done.length > 0) {
        const trashedSet = new Set(done.map((e) => e.sessionId))
        for (const e of done) {
          for (const cid of e.childSessionIds || []) trashedSet.add(cid)
          for (const scid of e.sidechatSessionIds || []) trashedSet.add(scid)
        }
        const st = getState()
        patch({
          sessions: (Array.isArray(st.sessions) ? st.sessions : []).filter((s) => s && !trashedSet.has(s.sessionId)),
          archivedIds: (Array.isArray(st.archivedIds) ? st.archivedIds : []).filter((id) => !trashedSet.has(id)),
          pinnedIds: (Array.isArray(st.pinnedIds) ? st.pinnedIds : []).filter((id) => !trashedSet.has(id)),
          ...(entries ? { trashedSessions: entries } : {}),
        })
        const trashedIdsList = Array.from(trashedSet)
        recoverWindowsShowingSessions(trashedIdsList)
        refreshInBackground()
        if (onTrashMutated) onTrashMutated({ kind: 'trash', sessionIds: trashedIdsList })
      } else if (entries) {
        patch({ trashedSessions: entries })
      }

      if (done.length > 0 && failed.length === 0) {
        settleOverlayJob(
          jobId,
          {
            kind: 'sessionTrash',
            title: done.length > 1 ? `已将 ${done.length} 个会话移入回收站` : '会话已移入回收站',
            detail: '可在回收站「会话」标签页恢复或永久删除',
            currentName: done.length === 1 ? done[0].title || '' : '',
            totalItems: list.length,
            completedItems: done.length,
            status: 'done',
          },
          DONE_AUTO_DISMISS_MS,
        )
      } else if (done.length > 0 && failed.length > 0) {
        settleOverlayJob(jobId, {
          kind: 'sessionTrash',
          title: `已移入回收站 ${done.length} 个，${failed.length} 个被拦截`,
          detail: failed[0].error || '部分会话正在运行中',
          totalItems: list.length,
          completedItems: done.length,
          status: 'blocked',
        })
      } else if (failed.length > 0) {
        settleOverlayJob(jobId, {
          kind: 'sessionTrash',
          title: '无法删除会话',
          detail: failed[0].error || '会话正在运行或等待审批',
          status: 'blocked',
        })
      } else {
        dismissJob(jobId)
      }
      return res
    } catch (error) {
      settleOverlayJob(jobId, {
        kind: 'sessionTrash',
        title: '删除会话失败',
        detail: describeError(error),
        status: 'error',
      })
      return null
    }
  }

  function sessionItemTitle(item, fallbackId) {
    if (item && typeof item === 'object' && item.title) return String(item.title)
    const clean = cleanId(fallbackId)
    return clean ? clean.slice(0, 12) : '会话'
  }

  async function restoreTrashedSessions(rawEntries) {
    const items = (Array.isArray(rawEntries) ? rawEntries : rawEntries ? [rawEntries] : []).filter(Boolean)
    const normalized = items
      .map((item) => {
        const sid = cleanId(typeof item === 'string' ? item : item && (item.sessionId || item.id))
        return sid ? { sid, title: sessionItemTitle(item, sid) } : null
      })
      .filter(Boolean)
    if (normalized.length === 0) return null
    const ids = normalized.map((entry) => entry.sid)
    const jobId = 'snt-run-' + Date.now().toString(36) + '-' + (noticeSeq += 1)
    const runningLabel = ids.length > 1 ? `正在恢复 ${ids.length} 个会话` : '正在恢复会话'
    upsertOverlayJob({
      jobId,
      kind: 'sessionTrashRestore',
      label: runningLabel,
      status: 'running',
      phase: 'processing',
      totalItems: ids.length,
      completedItems: 0,
      scanComplete: true,
      currentName: normalized[0].title,
      cancellable: false,
      visible: true,
    })
    try {
      let latestEntries = null
      const restored = []
      const failed = []
      let completed = 0
      if (normalized.length === 1) {
        const res = await rpc('sessionTrashRestore', { sessionIds: ids })
        if (Array.isArray(res && res.entries)) latestEntries = res.entries
        if (Array.isArray(res && res.restored)) restored.push(...res.restored)
        if (Array.isArray(res && res.failed)) failed.push(...res.failed)
        completed = 1
      } else {
        for (const entry of normalized) {
          upsertOverlayJob({
            jobId,
            kind: 'sessionTrashRestore',
            label: runningLabel,
            status: 'running',
            phase: 'processing',
            totalItems: ids.length,
            completedItems: completed,
            scanComplete: true,
            currentName: entry.title,
            cancellable: false,
            visible: true,
          })
          const res = await rpc('sessionTrashRestore', { sessionIds: [entry.sid] })
          if (Array.isArray(res && res.entries)) latestEntries = res.entries
          if (Array.isArray(res && res.restored)) restored.push(...res.restored)
          if (Array.isArray(res && res.failed)) failed.push(...res.failed)
          completed += 1
        }
      }
      if (Array.isArray(latestEntries)) patch({ trashedSessions: latestEntries })
      else loadTrashedSessions().catch(() => {})
      if (restored.length > 0) refreshInBackground()
      if (onTrashMutated) onTrashMutated({ kind: 'restore', sessionIds: restored.map((e) => e.sessionId) })
      if (restored.length > 0 && failed.length === 0) {
        settleOverlayJob(
          jobId,
          {
            kind: 'sessionTrashRestore',
            title: restored.length > 1 ? `已恢复 ${restored.length} 个会话` : '会话已恢复',
            detail:
              restored.length === 1 && restored[0].workspacePath
                ? `已放回 ${baseNameOf(restored[0].workspacePath)}`
                : '已还原到原工作区',
            currentName: restored.length === 1 ? restored[0].title || '' : '',
            status: 'done',
          },
          DONE_AUTO_DISMISS_MS,
        )
      } else if (failed.length > 0) {
        settleOverlayJob(
          jobId,
          {
            kind: 'sessionTrashRestore',
            title: restored.length > 0 ? `已恢复 ${restored.length} 个，${failed.length} 个失败` : '恢复会话失败',
            detail: failed[0].error || '恢复失败',
            status: 'error',
          },
          4500,
        )
      } else {
        dismissJob(jobId)
      }
      return { entries: latestEntries, restored, failed }
    } catch (error) {
      settleOverlayJob(
        jobId,
        { kind: 'sessionTrashRestore', title: '恢复会话失败', detail: describeError(error), status: 'error' },
        4500,
      )
      return null
    }
  }

  function confirmRestoreTrashedSessions(rawEntries) {
    const items = (Array.isArray(rawEntries) ? rawEntries : rawEntries ? [rawEntries] : []).filter(Boolean)
    if (items.length === 0) return
    const ids = items.map((it) => cleanId(typeof it === 'string' ? it : it.sessionId || it.id)).filter(Boolean)
    if (ids.length === 0) return
    const names = items
      .slice(0, 4)
      .map((it) => sessionItemTitle(it, typeof it === 'string' ? it : it.sessionId || it.id))
      .join('、')
    patch({
      dialog: {
        kind: 'confirm',
        title: ids.length > 1 ? `恢复 ${ids.length} 个会话` : '恢复会话',
        text:
          ids.length > 1
            ? `确定将选中的 ${ids.length} 个会话（${names}${items.length > 4 ? ' 等' : ''}）及其关联子智能体和插件附属内容恢复到原工作区吗？`
            : `确定将会话「${names}」及其关联子智能体和插件附属内容恢复到原工作区吗？`,
        confirmLabel: '恢复',
        onConfirm: async () => {
          await restoreTrashedSessions(items)
        },
      },
    })
  }

  function confirmPurgeTrashedSessions(rawEntries) {
    const items = (Array.isArray(rawEntries) ? rawEntries : rawEntries ? [rawEntries] : []).filter(Boolean)
    if (items.length === 0) return
    const normalized = items
      .map((it) => {
        const sid = cleanId(typeof it === 'string' ? it : it.sessionId || it.id)
        return sid ? { sid, title: sessionItemTitle(it, sid) } : null
      })
      .filter(Boolean)
    const ids = normalized.map((it) => it.sid)
    if (ids.length === 0) return
    const names = normalized
      .slice(0, 4)
      .map((it) => it.title)
      .join('、')
    patch({
      dialog: {
        kind: 'confirm',
        title: ids.length > 1 ? `永久删除 ${ids.length} 个会话` : '永久删除会话',
        text:
          (ids.length > 1
            ? `确定永久删除选中的 ${ids.length} 个会话（${names}${items.length > 4 ? ' 等' : ''}）及其关联子智能体和插件附属内容吗？`
            : `确定永久删除会话「${names}」及其关联子智能体和插件附属内容吗？`) +
          '\n此操作无法撤销，删除后将从插件全部视图永久清除。',
        confirmLabel: '永久删除',
        onConfirm: async () => {
          const jobId = 'snt-run-' + Date.now().toString(36) + '-' + (noticeSeq += 1)
          const runningLabel = ids.length > 1 ? `正在永久删除 ${ids.length} 个会话` : '正在永久删除会话'
          upsertOverlayJob({
            jobId,
            kind: 'sessionTrashPurge',
            label: runningLabel,
            status: 'running',
            phase: 'processing',
            totalItems: ids.length,
            completedItems: 0,
            scanComplete: true,
            currentName: normalized[0].title,
            cancellable: false,
            visible: true,
          })
          try {
            let latestRes = null
            const purged = []
            let completed = 0
            if (normalized.length === 1) {
              latestRes = await rpc('sessionTrashPurge', { sessionIds: ids })
              if (Array.isArray(latestRes && latestRes.purged)) purged.push(...latestRes.purged)
              completed = 1
            } else {
              for (const entry of normalized) {
                upsertOverlayJob({
                  jobId,
                  kind: 'sessionTrashPurge',
                  label: runningLabel,
                  status: 'running',
                  phase: 'processing',
                  totalItems: ids.length,
                  completedItems: completed,
                  scanComplete: true,
                  currentName: entry.title,
                  cancellable: false,
                  visible: true,
                })
                latestRes = await rpc('sessionTrashPurge', { sessionIds: [entry.sid] })
                if (Array.isArray(latestRes && latestRes.purged)) purged.push(...latestRes.purged)
                completed += 1
              }
            }
            if (Array.isArray(latestRes && latestRes.entries)) patch({ trashedSessions: latestRes.entries })
            else loadTrashedSessions().catch(() => {})
            refreshInBackground()
            if (onTrashMutated) {
              const purgedIds = new Set(ids)
              for (const p of purged) {
                if (p && p.sessionId) purgedIds.add(p.sessionId)
                for (const cid of (p && p.childSessionIds) || []) purgedIds.add(cid)
                for (const scid of (p && p.sidechatSessionIds) || []) purgedIds.add(scid)
              }
              onTrashMutated({ kind: 'purge', sessionIds: Array.from(purgedIds) })
            }
            const purgedCount = purged.length || ids.length
            settleOverlayJob(
              jobId,
              {
                kind: 'sessionTrashPurge',
                title: purgedCount > 1 ? `已永久删除 ${purgedCount} 个会话` : '会话已永久删除',
                detail:
                  latestRes && latestRes.nativeDeleteSupported
                    ? '已从持久化存储物理移除'
                    : '已从插件内永久清除且不可恢复',
                status: 'done',
              },
              DONE_AUTO_DISMISS_MS,
            )
          } catch (error) {
            settleOverlayJob(
              jobId,
              { kind: 'sessionTrashPurge', title: '永久删除会话失败', detail: describeError(error), status: 'error' },
              4500,
            )
          }
        },
      },
    })
  }

  function confirmEmptyTrashedSessions() {
    const entries = (getState && getState().trashedSessions) || []
    if (entries.length === 0) {
      showNotice({ title: '会话回收站已空', detail: '', status: 'done', autoDismissMs: 1600 })
      return
    }
    patch({
      dialog: {
        kind: 'confirm',
        title: `清空会话回收站（${entries.length} 个）`,
        text: `确定永久删除回收站中的全部 ${entries.length} 个会话及其关联子智能体和插件附属内容吗？此操作无法撤销。`,
        confirmLabel: '全部永久删除',
        onConfirm: async () => {
          const jobId = 'snt-run-' + Date.now().toString(36) + '-' + (noticeSeq += 1)
          upsertOverlayJob({
            jobId,
            kind: 'sessionTrashEmpty',
            label: '正在清空会话回收站',
            status: 'running',
            phase: 'processing',
            totalItems: entries.length,
            completedItems: 0,
            scanComplete: true,
            currentName: (entries[0] && entries[0].title) || '',
            cancellable: false,
            visible: true,
          })
          try {
            const res = await rpc('sessionTrashEmpty')
            patch({ trashedSessions: Array.isArray(res && res.entries) ? res.entries : [] })
            refreshInBackground()
            if (onTrashMutated) {
              const emptiedIds = new Set()
              for (const entry of entries) {
                if (entry && entry.sessionId) emptiedIds.add(entry.sessionId)
                for (const cid of (entry && entry.childSessionIds) || []) emptiedIds.add(cid)
                for (const scid of (entry && entry.sidechatSessionIds) || []) emptiedIds.add(scid)
              }
              onTrashMutated({ kind: 'empty', sessionIds: Array.from(emptiedIds) })
            }
            settleOverlayJob(
              jobId,
              {
                kind: 'sessionTrashEmpty',
                title: `已清空会话回收站（${Number(res && res.cleared) || entries.length} 个）`,
                detail: res && res.nativeDeleteSupported ? '已从持久化存储物理移除' : '已从插件内永久清除',
                status: 'done',
              },
              DONE_AUTO_DISMISS_MS,
            )
          } catch (error) {
            settleOverlayJob(
              jobId,
              { kind: 'sessionTrashEmpty', title: '清空会话回收站失败', detail: describeError(error), status: 'error' },
              4500,
            )
          }
        },
      },
    })
  }

  function dispose() {
    disposed = true
    for (const timer of activeTimers.values()) clearTimeout(timer)
    activeTimers.clear()
    transferringSet.clear()
  }

  return {
    moveSessions: (options) =>
      guardAsync('sessionTransfer.move', () => startTransfer(Object.assign({ mode: 'move' }, options)), null),
    copySessions: (options) =>
      guardAsync('sessionTransfer.copy', () => startTransfer(Object.assign({ mode: 'copy' }, options)), null),
    promoteToasterSession: (options, win) =>
      guardAsync(
        'sessionTransfer.promote',
        () =>
          startTransfer(
            Object.assign({}, options, {
              mode: 'promote',
              targetWin: win || options.targetWin || null,
            }),
          ),
        null,
      ),
    cancelJob: (jobId) => guardAsync('sessionTransfer.cancel', () => cancelJob(jobId), null),
    dismissJob: (jobId) => guard('sessionTransfer.dismiss', () => dismissJob(jobId), undefined),
    showNotice: (opts) => guard('sessionTransfer.notice', () => showNotice(opts), ''),
    isSessionTransferring: (sid) => guard('sessionTransfer.inFlight', () => isSessionTransferring(sid), false),
    loadTrashedSessions: () => guardAsync('sessionTrash.load', () => loadTrashedSessions(), []),
    trashSessions: (items, opts) => guardAsync('sessionTrash.trash', () => trashSessions(items, opts), null),
    restoreTrashedSessions: (entries) =>
      guardAsync('sessionTrash.restore', () => restoreTrashedSessions(entries), null),
    confirmRestoreTrashedSessions: (entries) =>
      guard('sessionTrash.confirmRestore', () => confirmRestoreTrashedSessions(entries), undefined),
    confirmPurgeTrashedSessions: (entries) =>
      guard('sessionTrash.purge', () => confirmPurgeTrashedSessions(entries), undefined),
    confirmEmptyTrashedSessions: () => guard('sessionTrash.empty', () => confirmEmptyTrashedSessions(), undefined),
    dispose,
  }
}

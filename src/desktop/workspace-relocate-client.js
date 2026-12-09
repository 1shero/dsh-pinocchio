// Client coordinator for Scheme A workspace relocation on folder move/rename.
//
// Responsibilities:
// - Fast in-memory pre-filter so moving/renaming ordinary non-workspace files
//   adds zero RPC overhead;
// - Pre-flight busy guard: blocks moving/renaming a workspace folder when any
//   session (or descendant subagent) inside it is running or awaiting approval;
// - Graded post-move linkage:
//     * Empty workspaces (0 non-blank sessions): silently auto-relocate;
//     * Workspaces with sessions (active + archived): confirm dialog ("同步迁移"
//       vs "暂不迁移"), then run cancellable Host `workspaceRelocateStart` job
//       with live `.fm-file-ops` progress card;
// - Synchronizes client `state.workspaces`, `state.sessions`, open AI unit
//   session IDs, `seenMap` read cursors, and Desktop/window refreshes.
//
// Zero module-level mutable state.
import { guardAsync } from '../core/errors.js'
import { baseName, dirName, isPathUnder, samePath } from '../core/paths.js'
import { loadSeenMap, saveSeenMap } from '../supervisor/workspace-manager-seen.js'

const POLL_INTERVAL_MS = 50
const CHECKING_SHOW_DELAY_MS = 80
const DONE_AUTO_DISMISS_MS = 2400
const BLOCKED_AUTO_DISMISS_MS = 5200
const CANCELLED_AUTO_DISMISS_MS = 2600

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function cleanId(value) {
  return typeof value === 'string' || typeof value === 'number' ? String(value).trim() : ''
}

/**
 * Fast in-memory filter: true only when at least one path in `paths` equals or
 * is an ancestor of a registered workspace root. Ordinary non-workspace files
 * and folders short-circuit here with zero RPCs.
 */
export function hasAffectedWorkspacePaths(workspaces, paths) {
  const wsList = Array.isArray(workspaces) ? workspaces : []
  const targets = Array.isArray(paths) ? paths.filter(Boolean) : []
  if (wsList.length === 0 || targets.length === 0) return false
  for (const ws of wsList) {
    if (!ws || !ws.path) continue
    for (const target of targets) {
      if (samePath(ws.path, target) || isPathUnder(target, ws.path)) return true
    }
  }
  return false
}

/** Build the Scheme A confirmation dialog copy from a Host inspect result. */
export function buildRelocateConfirmText(inspect) {
  const list = Array.isArray(inspect && inspect.workspaces) ? inspect.workspaces : []
  const totalWorkspaces = Number(inspect && inspect.totalWorkspaces) || list.length
  const totalSessions = Number(inspect && inspect.totalSessions) || 0
  const archivedSessions = Number(inspect && inspect.archivedSessions) || 0
  const restorableSessions = Math.min(totalSessions, Math.max(0, Number(inspect && inspect.restorableSessions) || 0))
  const recloneSessions = Math.max(0, totalSessions - restorableSessions)
  const archNote = archivedSessions > 0 ? `（含 ${archivedSessions} 个已归档）` : ''
  const trashHint =
    restorableSessions > 0 && recloneSessions === 0
      ? `（这 ${restorableSessions} 个会话未发生变更，将直接从会话回收站恢复原会话，不重复克隆）`
      : restorableSessions > 0
        ? `（其中 ${restorableSessions} 个未变更会话将直接从回收站恢复原会话，其余 ${recloneSessions} 个重新迁移）`
        : '（原会话将移入会话回收站以防丢失）'
  if (totalWorkspaces <= 1 && list[0]) {
    const ws = list[0]
    const label = ws.oldTitle || baseName(ws.fromPath) || ws.fromPath
    return (
      `目录「${label}」是工作区，包含 ${totalSessions} 个会话${archNote}。` +
      `是否将工作区及全部会话同步迁移到新路径？\n新路径：${ws.toPath}\n${trashHint}`
    )
  }
  const names = list
    .slice(0, 4)
    .map((ws) => ws.oldTitle || baseName(ws.fromPath))
    .filter(Boolean)
    .join('、')
  const more = list.length > 4 ? ` 等 ${list.length} 个` : ''
  return (
    `共涉及 ${totalWorkspaces} 个工作区（${names}${more}），合计 ${totalSessions} 个会话${archNote}。` +
    `是否将全部工作区及会话同步迁移到新路径？\n${trashHint}`
  )
}

export function createWorkspaceRelocateClient(deps) {
  const getState = deps.getState
  const patch = deps.patch
  const rpc = deps.rpc
  const setTip = typeof deps.setTip === 'function' ? deps.setTip : () => {}
  const describeError =
    typeof deps.describeError === 'function' ? deps.describeError : (e) => String((e && e.message) || e || '操作失败')
  const loadWorkspaces = typeof deps.loadWorkspaces === 'function' ? deps.loadWorkspaces : null
  const loadSessions = typeof deps.loadSessions === 'function' ? deps.loadSessions : null
  const bumpManagerRefresh = typeof deps.bumpManagerRefresh === 'function' ? deps.bumpManagerRefresh : () => {}
  const refreshPath = typeof deps.refreshPath === 'function' ? deps.refreshPath : () => {}
  const runtime = deps.runtime || null
  const convCache = deps.convCache || null
  const switchWindowSession = typeof deps.switchWindowSession === 'function' ? deps.switchWindowSession : null
  const onSidechatRemaps = typeof deps.onSidechatRemaps === 'function' ? deps.onSidechatRemaps : null
  const getStorage = typeof deps.getStorage === 'function' ? deps.getStorage : () => null
  const notificationCenter = deps.notificationCenter || null

  const activeTimers = new Map()
  let noticeSeq = 0
  let disposed = false

  function currentJobs() {
    const list = getState && getState().fileOps
    return Array.isArray(list) ? list : []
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
      notificationCenter.settleTask(jobId, Object.assign({}, opts, fallbackMs ? { autoDismissMs: fallbackMs } : {}))
      return
    }
    upsertOverlayJob(Object.assign({}, opts, { jobId, cancellable: false, dismissible: true }))
    if (fallbackMs > 0) scheduleDismiss(jobId, fallbackMs)
  }

  function showNotice({ title, detail = '', status = 'done', autoDismissMs = 0 }) {
    if (notificationCenter && typeof notificationCenter.showNotice === 'function') {
      return notificationCenter.showNotice({
        idPrefix: 'wnt',
        kind: 'workspaceRelocateNotice',
        label: title || '工作区同步',
        detailText: detail,
        status,
        autoDismissMs,
      })
    }
    const jobId = 'wnt-' + Date.now().toString(36) + '-' + (noticeSeq += 1)
    upsertOverlayJob({
      jobId,
      kind: 'workspaceRelocateNotice',
      label: title || '工作区同步',
      status,
      phase: 'done',
      detailText: detail,
      cancellable: false,
      dismissible: true,
      visible: true,
    })
    if (autoDismissMs > 0) scheduleDismiss(jobId, autoDismissMs)
    return jobId
  }

  /**
   * Show a lightweight floating checking card if a workspace inspect RPC takes
   * longer than `CHECKING_SHOW_DELAY_MS`, so drops on large workspaces never
   * feel silently stalled while instant (<80ms) inspects stay flicker-free.
   */
  async function withCheckingNotice(label, detail, fn) {
    const jobId = 'wck-' + Date.now().toString(36) + '-' + (noticeSeq += 1)
    let shown = false
    const timer = setTimeout(() => {
      activeTimers.delete(jobId)
      if (disposed) return
      shown = true
      upsertOverlayJob({
        jobId,
        kind: 'workspaceRelocateChecking',
        label,
        status: 'running',
        phase: 'scanning',
        detailText: detail,
        cancellable: false,
        dismissible: false,
        visible: true,
      })
    }, CHECKING_SHOW_DELAY_MS)
    if (timer && typeof timer.unref === 'function') timer.unref()
    activeTimers.set(jobId, timer)
    try {
      return await fn()
    } finally {
      clearTimer(jobId)
      if (shown) dismissJob(jobId)
    }
  }

  function migrateSeenCursors(workspaceIdMap) {
    if (!workspaceIdMap || typeof workspaceIdMap !== 'object') return
    const entries = Object.entries(workspaceIdMap)
    if (entries.length === 0) return
    const storage = getStorage()
    if (!storage) return
    try {
      const map = loadSeenMap(storage)
      let changed = false
      for (const [oldId, newId] of entries) {
        if (!oldId || !newId || oldId === newId) continue
        if (Object.prototype.hasOwnProperty.call(map, oldId) && !Object.prototype.hasOwnProperty.call(map, newId)) {
          map[newId] = map[oldId]
          changed = true
        }
      }
      if (changed) saveSeenMap(storage, map)
    } catch {
      /* best effort */
    }
  }

  async function syncClientAfterRelocate(result, moves) {
    const res = result && typeof result === 'object' ? result : {}
    migrateSeenCursors(res.workspaceIdMap)

    const sessionIdMap = res.sessionIdMap && typeof res.sessionIdMap === 'object' ? res.sessionIdMap : {}
    if (convCache && typeof convCache.get === 'function' && typeof convCache.set === 'function') {
      for (const [oldSid, newSid] of Object.entries(sessionIdMap)) {
        if (!oldSid || !newSid) continue
        if (typeof convCache.cloneTo === 'function') {
          if (!convCache.get(newSid)) convCache.cloneTo(oldSid, newSid)
        } else {
          const cached = convCache.get(oldSid)
          if (cached && !convCache.get(newSid)) {
            convCache.set(newSid, Object.assign({}, cached, { sessionId: newSid }))
          }
        }
      }
    }

    const sidechatRemaps = Array.isArray(res.sidechatRemaps) ? res.sidechatRemaps : []
    const movedFromMap = Object.entries(sessionIdMap)
      .filter(([oldSid, newSid]) => oldSid && newSid && oldSid !== newSid)
      .map(([originalSessionId, targetSessionId]) => ({ originalSessionId, targetSessionId }))
    if (onSidechatRemaps && (sidechatRemaps.length > 0 || movedFromMap.length > 0)) {
      const relocatedList = Array.isArray(res.relocated) ? res.relocated : []
      const singleToPath = relocatedList.length === 1 && relocatedList[0] ? String(relocatedList[0].toPath || '') : ''
      try {
        onSidechatRemaps({
          moved: movedFromMap,
          sidechatRemaps,
          targetWorkspacePath: singleToPath,
        })
      } catch {
        /* best effort client sidechat sync */
      }
    }

    if (loadWorkspaces) await loadWorkspaces().catch(() => {})
    if (loadSessions) await loadSessions().catch(() => {})
    bumpManagerRefresh()

    // Remap any open window AI units that were viewing a migrated old session.
    if (runtime && typeof runtime.allAiUnits === 'function' && switchWindowSession) {
      const remappedWin = new Set()
      for (const unit of runtime.allAiUnits()) {
        const oldSid = cleanId(unit && unit.sessionId)
        const newSid = oldSid ? cleanId(sessionIdMap[oldSid]) : ''
        const winId = cleanId(unit && unit.hostWindowId)
        if (!newSid || !winId || remappedWin.has(winId)) continue
        remappedWin.add(winId)
        switchWindowSession(winId, newSid).catch(() => {})
      }
    }

    const dirs = new Set()
    const state = getState() || {}
    if (state.desktop && state.desktop.path) dirs.add(state.desktop.path)
    for (const pair of Array.isArray(moves) ? moves : []) {
      if (pair && pair.from) dirs.add(dirName(pair.from))
      if (pair && pair.to) dirs.add(dirName(pair.to))
    }
    for (const dir of dirs) {
      if (dir) refreshPath(dir)
    }
  }

  /**
   * Pre-flight guard invoked BEFORE executing a folder move or rename.
   * Forbids moving/renaming a workspace folder when any session (or subagent)
   * inside it is running or awaiting approval.
   */
  async function preflightMoveOrRename(paths) {
    const list = (Array.isArray(paths) ? paths : paths ? [paths] : []).filter(Boolean)
    if (list.length === 0) return { allowed: true }
    const state = getState() || {}
    if (!hasAffectedWorkspacePaths(state.workspaces, list)) {
      return { allowed: true }
    }
    let inspectRes = null
    try {
      inspectRes = await withCheckingNotice('正在检查工作区', '正在确认工作区会话运行状态…', () =>
        rpc('workspaceRelocateInspect', { paths: list, busyOnly: true }),
      )
    } catch {
      // Older Host without workspaceRelocateInspect: never block basic file operations.
      return { allowed: true }
    }
    if (inspectRes && inspectRes.hasBusy) {
      const reason =
        inspectRes.blockedReason || '工作区存在正在运行或等待审批的会话，禁止迁移工作区，请先停止会话后再操作'
      patch({ tip: reason })
      showNotice({
        title: '禁止迁移工作区',
        detail: reason,
        status: 'blocked',
        autoDismissMs: BLOCKED_AUTO_DISMISS_MS,
      })
      return { allowed: false, reason: 'busy', inspect: inspectRes }
    }
    return { allowed: true, inspect: inspectRes }
  }

  /** Run Host `workspaceRelocateStart` job with `.fm-file-ops` progress & cancel support. */
  async function runRelocate(moves, options = {}) {
    const silent = options && options.silent === true
    const pairs = (Array.isArray(moves) ? moves : []).filter((m) => m && m.from && m.to)
    if (pairs.length === 0) return null

    let started = null
    try {
      started = await rpc('workspaceRelocateStart', { moves: pairs })
    } catch (error) {
      const msg = describeError(error)
      patch({ tip: msg })
      showNotice({ title: '工作区迁移失败', detail: msg, status: 'error' })
      return { ok: false, error: msg }
    }

    const job = started && started.job ? started.job : null
    const jobId = cleanId(job && job.jobId)
    if (!jobId) {
      const msg = (started && started.error) || '工作区迁移任务启动失败'
      setTip(msg)
      return { ok: false, error: msg }
    }

    if (!silent) {
      upsertOverlayJob(Object.assign({}, job, { cancellable: true, dismissible: false }))
    }

    let latest = job
    let consecutivePollErrors = 0
    let pollFailedError = null
    while (
      !disposed &&
      latest &&
      (latest.status === 'running' || latest.status === 'cancelling' || latest.status === 'rolling-back')
    ) {
      await sleep(POLL_INTERVAL_MS)
      if (disposed) break
      let next = null
      try {
        next = await rpc('workspaceRelocateStatus', { jobId })
        consecutivePollErrors = 0
      } catch (err) {
        consecutivePollErrors += 1
        if (consecutivePollErrors >= 3) {
          pollFailedError = err
          break
        }
        continue
      }
      if (!next) {
        pollFailedError = new Error('工作区迁移任务状态丢失')
        break
      }
      latest = next
      if (!silent || latest.status === 'cancelling' || latest.status === 'rolling-back') {
        upsertOverlayJob(
          Object.assign({}, latest, {
            cancellable: latest.status === 'running',
            dismissible:
              latest.status !== 'running' && latest.status !== 'cancelling' && latest.status !== 'rolling-back',
          }),
        )
      }
    }

    if (disposed) return null
    const result = (latest && latest.result) || {}
    if (!latest) return null

    if (latest.status === 'blocked') {
      const msg = latest.error || result.error || '工作区存在运行中会话，已禁止迁移工作区'
      patch({ tip: msg })
      settleOverlayJob(
        jobId,
        Object.assign({}, latest, {
          label: '已禁止迁移工作区',
          detailText: msg,
        }),
        BLOCKED_AUTO_DISMISS_MS,
      )
      return latest
    }

    if (latest.status === 'cancelled') {
      await syncClientAfterRelocate(result, pairs)
      settleOverlayJob(
        jobId,
        Object.assign({}, latest, {
          label: '已取消工作区迁移',
          detailText: latest.detailText || '已恢复原工作区',
        }),
        CANCELLED_AUTO_DISMISS_MS,
      )
      return latest
    }

    if (latest.status === 'error' || latest.status !== 'done' || pollFailedError) {
      await syncClientAfterRelocate(result, pairs)
      const msg =
        latest.error ||
        result.error ||
        (pollFailedError ? describeError(pollFailedError) : '') ||
        '工作区迁移状态同步失败'
      setTip(msg)
      settleOverlayJob(
        jobId,
        Object.assign({}, latest, {
          status: 'error',
          cancellable: false,
          dismissible: true,
          label: '工作区迁移失败',
          detailText: msg,
        }),
        0,
      )
      return Object.assign({}, latest, { status: 'error', error: msg })
    }

    await syncClientAfterRelocate(result, pairs)
    const relocatedList = Array.isArray(result.relocated) ? result.relocated : []
    const failedList = Array.isArray(result.failed) ? result.failed : []
    const migratedSessions = relocatedList.reduce((sum, item) => sum + (Number(item && item.migratedSessions) || 0), 0)
    const restoredSessions = relocatedList.reduce((sum, item) => sum + (Number(item && item.restoredSessions) || 0), 0)

    if (silent && failedList.length === 0) {
      dismissJob(jobId)
      if (relocatedList.length === 1) {
        const one = relocatedList[0]
        setTip(`工作区「${one.title || baseName(one.toPath)}」路径已同步`)
      } else if (relocatedList.length > 1) {
        setTip(`已同步 ${relocatedList.length} 个工作区路径`)
      }
      return latest
    }

    const summaryText =
      failedList.length > 0
        ? `已迁移 ${relocatedList.length} 个工作区，${failedList.length} 个保留原状`
        : restoredSessions > 0 && migratedSessions > 0
          ? `已同步 ${relocatedList.length} 个工作区（恢复 ${restoredSessions} 个原会话，迁移 ${migratedSessions} 个会话）`
          : restoredSessions > 0
            ? `已恢复 ${relocatedList.length} 个工作区，共 ${restoredSessions} 个原会话`
            : migratedSessions > 0
              ? `已迁移 ${relocatedList.length} 个工作区，共 ${migratedSessions} 个会话`
              : `已同步 ${relocatedList.length} 个工作区路径`
    settleOverlayJob(
      jobId,
      Object.assign({}, latest, {
        label: failedList.length > 0 ? '工作区部分迁移完成' : '工作区迁移完成',
        detailText: summaryText,
      }),
      DONE_AUTO_DISMISS_MS,
    )
    return latest
  }

  /**
   * Post-move handler invoked AFTER folder move/rename/undo/redo completes on disk:
   * - Empty workspaces: silently auto-relocate;
   * - Busy workspaces: block and notify;
   * - Workspaces with sessions: prompt Scheme A confirmation dialog.
   */
  async function handleMovedPaths(moves) {
    const pairs = (Array.isArray(moves) ? moves : []).filter((m) => m && m.from && m.to && !samePath(m.from, m.to))
    if (pairs.length === 0) return { handled: false }
    const state = getState() || {}
    if (
      !hasAffectedWorkspacePaths(
        state.workspaces,
        pairs.map((p) => p.from),
      )
    ) {
      return { handled: false }
    }

    let inspectRes = null
    try {
      inspectRes = await withCheckingNotice('正在同步工作区', '正在检测受影响的会话…', () =>
        rpc('workspaceRelocateInspect', { moves: pairs }),
      )
    } catch {
      return { handled: false }
    }
    if (!inspectRes || !inspectRes.ok || !inspectRes.totalWorkspaces) {
      return { handled: false }
    }

    if (inspectRes.hasBusy) {
      const reason = inspectRes.blockedReason || '工作区存在运行中会话，已禁止迁移工作区'
      patch({ tip: reason })
      showNotice({
        title: '已禁止迁移工作区',
        detail: reason,
        status: 'blocked',
        autoDismissMs: BLOCKED_AUTO_DISMISS_MS,
      })
      return { handled: true, blocked: true, inspect: inspectRes }
    }

    if ((Number(inspectRes.totalSessions) || 0) === 0) {
      const job = await runRelocate(pairs, { silent: true })
      return { handled: true, mode: 'auto-empty', inspect: inspectRes, job }
    }

    patch({
      dialog: {
        kind: 'confirm',
        title: '同步迁移工作区',
        text: buildRelocateConfirmText(inspectRes),
        confirmLabel: '同步迁移',
        cancelLabel: '暂不迁移',
        onConfirm: () => {
          runRelocate(pairs, { silent: false }).catch(() => {})
        },
      },
    })
    return { handled: true, mode: 'confirm', inspect: inspectRes }
  }

  async function cancelJob(jobId) {
    const id = cleanId(jobId)
    if (!id) return null
    const existing = currentJobs().find((item) => item && item.jobId === id)
    if (existing) {
      upsertOverlayJob(Object.assign({}, existing, { status: 'cancelling', cancellable: false }))
    }
    try {
      const res = await rpc('workspaceRelocateCancel', { jobId: id })
      if (!res || res.ok === false) {
        if (existing) {
          upsertOverlayJob(Object.assign({}, existing, { cancellable: true }))
        }
        setTip((res && res.error) || '取消迁移失败')
      }
      return res
    } catch (error) {
      if (existing) {
        upsertOverlayJob(Object.assign({}, existing, { cancellable: true }))
      }
      setTip(describeError(error))
      return null
    }
  }

  function dispose() {
    disposed = true
    for (const timer of activeTimers.values()) clearTimeout(timer)
    activeTimers.clear()
  }

  return {
    preflightMoveOrRename: (...args) =>
      guardAsync('desktop.workspaceRelocate.preflight', () => preflightMoveOrRename(...args), { allowed: true }),
    handleMovedPaths: (...args) =>
      guardAsync('desktop.workspaceRelocate.handleMoved', () => handleMovedPaths(...args), { handled: false }),
    runRelocate: (...args) => guardAsync('desktop.workspaceRelocate.run', () => runRelocate(...args), null),
    cancelJob: (...args) => guardAsync('desktop.workspaceRelocate.cancel', () => cancelJob(...args), null),
    dismissJob,
    dispose,
  }
}

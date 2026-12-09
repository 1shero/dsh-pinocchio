// Workspace list commands and the plugin-owned "deleted workspaces" trail.
import { guard, guardAsync } from '../core/errors.js'
import { isRootPath } from '../core/paths.js'
import { isSubagentSession } from '../supervisor/workspace-manager-model.js'

const WS_TRASH_KEY = 'dsh-file-manager.deleted-workspaces'

export function createWorkspaceActions(deps) {
  const getState = deps.getState
  const patch = deps.patch
  const rpc = deps.rpc
  const baseName = deps.baseName
  const samePath = deps.samePath
  const loadWorkspaces = deps.loadWorkspaces
  const loadSessions = typeof deps.loadSessions === 'function' ? deps.loadSessions : null
  const setTip = deps.setTip
  const describeError = deps.describeError
  const resetWindowAi = deps.resetWindowAi
  const focusOrOpenPath = deps.focusOrOpenPath
  const onWorkspaceCreated = typeof deps.onWorkspaceCreated === 'function' ? deps.onWorkspaceCreated : null
  const loadTrash = typeof deps.loadTrash === 'function' ? deps.loadTrash : null
  // The same Host RPC as the session tab menu (`sessionArchive`). The app
  // injects a wrapped version so the __FM_TEST__ dataset seam can record it
  // without a real workspace/session controller.
  const archiveSession =
    typeof deps.archiveSession === 'function'
      ? deps.archiveSession
      : (sessionId) => rpc('sessionArchive', { sessionId })
  const trashSessions = typeof deps.trashSessions === 'function' ? deps.trashSessions : null
  const notificationCenter = deps.notificationCenter || null

  let deletedWorkspaces = []
  const wsTimers = new Map()
  let wsSeq = 0

  function currentFileOps() {
    const st = getState && getState()
    const list = st && st.fileOps
    return Array.isArray(list) ? list : []
  }

  function upsertWsJob(job) {
    if (!job || !job.jobId) return
    if (notificationCenter && typeof notificationCenter.upsertTask === 'function') {
      notificationCenter.upsertTask(Object.assign({}, job, { visible: true }))
      return
    }
    const list = currentFileOps()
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

  function dismissWsJob(jobId) {
    const id = String(jobId || '')
    if (!id) return
    const timer = wsTimers.get(id)
    if (timer) {
      clearTimeout(timer)
      wsTimers.delete(id)
    }
    if (notificationCenter && typeof notificationCenter.dismiss === 'function') {
      notificationCenter.dismiss(id)
      return
    }
    const list = currentFileOps()
    if (!list.some((item) => item && item.jobId === id)) return
    patch({ fileOps: list.filter((item) => !item || item.jobId !== id) })
  }

  function scheduleWsDismiss(jobId, ms = 1800) {
    const timer = wsTimers.get(jobId)
    if (timer) clearTimeout(timer)
    if (!Number.isFinite(ms) || ms <= 0) return
    const nextTimer = setTimeout(() => {
      wsTimers.delete(jobId)
      dismissWsJob(jobId)
    }, ms)
    if (nextTimer && typeof nextTimer.unref === 'function') nextTimer.unref()
    wsTimers.set(jobId, nextTimer)
  }

  function settleWsJob(jobId, spec, fallbackMs) {
    const opts = spec && typeof spec === 'object' ? spec : {}
    if (notificationCenter && typeof notificationCenter.settleTask === 'function') {
      notificationCenter.settleTask(jobId, opts)
      return
    }
    upsertWsJob(
      Object.assign(
        {
          jobId,
          phase: 'done',
          cancellable: false,
          dismissible: true,
          visible: true,
        },
        opts,
      ),
    )
    scheduleWsDismiss(jobId, fallbackMs)
  }

  function refreshTrashWindows() {
    if (!loadTrash) return
    const st = getState && getState()
    for (const win of (st && st.windows) || []) {
      if (win && win.kind === 'trash') loadTrash(win.id)
    }
  }

  function persist() {
    try {
      localStorage.setItem(WS_TRASH_KEY, JSON.stringify(deletedWorkspaces))
    } catch (error) {
      /* Storage is optional. */
    }
  }

  /** Ask the mounted supervisor to refresh metrics/session rows immediately. */
  function bumpManagerRefresh() {
    try {
      const current = Number(getState().wmRefreshTick) || 0
      patch({ wmRefreshTick: current + 1 })
    } catch (error) {
      /* The data poll remains the fallback. */
    }
  }

  function load() {
    try {
      const raw = localStorage.getItem(WS_TRASH_KEY)
      const list = raw ? JSON.parse(raw) : []
      deletedWorkspaces = Array.isArray(list) ? list.filter((item) => item && item.path) : []
    } catch (error) {
      deletedWorkspaces = []
    }
  }

  function getDeleted() {
    return deletedWorkspaces
  }

  function isDeletedPath(path) {
    return deletedWorkspaces.some((workspace) => samePath(workspace.path, path))
  }

  /** A folder became a workspace again: drop its trash entry. */
  function clearTrashForPath(path) {
    const before = deletedWorkspaces.length
    deletedWorkspaces = deletedWorkspaces.filter((item) => !samePath(item.path, path))
    if (deletedWorkspaces.length !== before) {
      persist()
      patch({})
      return true
    }
    return false
  }

  function promptRenameWorkspace(workspace) {
    if (!workspace) return
    patch({
      dialog: {
        kind: 'input',
        title: '重命名工作区',
        value: workspace.title || baseName(workspace.path),
        onConfirm: async (title) => {
          try {
            await rpc('workspaceRename', { workspaceId: workspace.id, title })
            await loadWorkspaces()
            bumpManagerRefresh()
            setTip('工作区已重命名')
          } catch (error) {
            setTip(describeError(error))
          }
        },
      },
    })
  }

  function workspaceLabel(workspace) {
    return (workspace && (workspace.title || baseName(workspace.path))) || ''
  }

  /**
   * One delete, no dialog. Reused by the single and batch paths so both keep the
   * same Host call, trash trail entry and refresh behaviour.
   */
  async function deleteWorkspaceOne(workspace) {
    await rpc('workspaceDelete', { workspaceId: workspace.id })
    return {
      id: workspace.id,
      path: workspace.path,
      title: workspaceLabel(workspace),
      deletedAt: Date.now(),
    }
  }

  /** Drop the app windows that pointed at deleted workspace roots. */
  function resetWindowsForDeleted(deleted) {
    if (!Array.isArray(deleted) || deleted.length === 0) return
    for (const win of getState().windows) {
      if (!win.path) continue
      if (deleted.some((entry) => samePath(win.path, entry.path))) resetWindowAi(win.id)
    }
  }

  function removeWorkspace(workspace) {
    if (!workspace) return
    patch({
      dialog: {
        kind: 'confirm',
        title: '删除工作区',
        text: '将从工作区列表里移除「' + workspaceLabel(workspace) + '」。磁盘上的文件不会被删除。',
        confirmLabel: '删除',
        onConfirm: async () => {
          const name = workspaceLabel(workspace)
          const jobId = 'wsd-' + Date.now().toString(36) + '-' + (wsSeq += 1)
          upsertWsJob({
            jobId,
            kind: 'workspaceDelete',
            label: '正在删除工作区',
            status: 'running',
            phase: 'deleting',
            totalItems: 1,
            completedItems: 0,
            scanComplete: true,
            currentName: name,
            detailText: '正在移除工作区并移入回收站…',
            cancellable: false,
            visible: true,
          })
          try {
            const entry = await deleteWorkspaceOne(workspace)
            deletedWorkspaces = deletedWorkspaces.filter((item) => item.id !== workspace.id)
            deletedWorkspaces.unshift(entry)
            persist()
            patch({})
            await loadWorkspaces()
            bumpManagerRefresh()
            resetWindowsForDeleted([entry])
            settleWsJob(
              jobId,
              {
                kind: 'workspaceDelete',
                label: '工作区已移入回收站',
                status: 'done',
                totalItems: 1,
                completedItems: 1,
                detailText: '磁盘上的文件未被删除，可在回收站恢复',
                currentName: name,
              },
              1800,
            )
            if (!notificationCenter) setTip('工作区已移入回收站')
          } catch (error) {
            const errMsg = describeError(error)
            settleWsJob(
              jobId,
              {
                kind: 'workspaceDelete',
                label: '删除工作区失败',
                status: 'error',
                detailText: errMsg,
                currentName: name,
              },
              2600,
            )
            if (!notificationCenter) setTip(errMsg)
          }
        },
      },
    })
  }

  /**
   * Batch delete with ONE confirmation (M9.3 workspace supervisor). Each item
   * still goes through the same `workspaceDelete` RPC and trash trail as the
   * single-workspace command; a partial failure is reported instead of hidden.
   */
  function removeWorkspaces(list) {
    const items = (Array.isArray(list) ? list : []).filter((item) => item && item.id)
    if (items.length === 0) return false
    if (items.length === 1) {
      removeWorkspace(items[0])
      return true
    }
    const names = items.slice(0, 5).map(workspaceLabel).join('、') + (items.length > 5 ? ' 等' : '')
    patch({
      dialog: {
        kind: 'confirm',
        title: '删除 ' + items.length + ' 个工作区',
        text: '将从工作区列表里移除 ' + items.length + ' 个工作区：' + names + '。磁盘上的文件不会被删除。',
        confirmLabel: '删除',
        onConfirm: async () => {
          const jobId = 'wsd-' + Date.now().toString(36) + '-' + (wsSeq += 1)
          const label = '正在删除 ' + items.length + ' 个工作区'
          const deleted = []
          const failures = []
          let completed = 0
          for (const workspace of items) {
            const wsName = workspaceLabel(workspace)
            upsertWsJob({
              jobId,
              kind: 'workspaceDelete',
              label,
              status: 'running',
              phase: 'deleting',
              totalItems: items.length,
              completedItems: completed,
              scanComplete: true,
              currentName: wsName,
              cancellable: false,
              visible: true,
            })
            try {
              deleted.push(await deleteWorkspaceOne(workspace))
            } catch (error) {
              failures.push({ workspace, message: describeError(error) })
            }
            completed += 1
            upsertWsJob({
              jobId,
              kind: 'workspaceDelete',
              label,
              status: 'running',
              phase: 'deleting',
              totalItems: items.length,
              completedItems: completed,
              scanComplete: true,
              currentName: wsName,
              cancellable: false,
              visible: true,
            })
          }
          if (deleted.length > 0) {
            const ids = new Set(deleted.map((entry) => entry.id))
            deletedWorkspaces = deletedWorkspaces.filter((item) => !ids.has(item.id))
            for (let index = deleted.length - 1; index >= 0; index -= 1) deletedWorkspaces.unshift(deleted[index])
            persist()
            patch({})
            await loadWorkspaces()
            bumpManagerRefresh()
            resetWindowsForDeleted(deleted)
          }
          if (failures.length === 0) {
            const doneMsg = '已移入回收站：' + deleted.length + ' 个工作区'
            settleWsJob(
              jobId,
              {
                kind: 'workspaceDelete',
                label: doneMsg,
                status: 'done',
                totalItems: items.length,
                completedItems: items.length,
                detailText: '磁盘上的文件未被删除，可在回收站恢复',
              },
              1800,
            )
            if (!notificationCenter) setTip(doneMsg)
          } else if (deleted.length === 0) {
            const errMsg = '删除失败：' + failures[0].message
            settleWsJob(
              jobId,
              {
                kind: 'workspaceDelete',
                label: '删除工作区失败',
                status: 'error',
                detailText: failures[0].message,
              },
              2600,
            )
            if (!notificationCenter) setTip(errMsg)
          } else {
            const partialMsg =
              '已删除 ' + deleted.length + ' 个，' + failures.length + ' 个失败：' + failures[0].message
            settleWsJob(
              jobId,
              {
                kind: 'workspaceDelete',
                label: '部分工作区删除完成',
                status: 'error',
                detailText: partialMsg,
              },
              2600,
            )
            if (!notificationCenter) setTip(partialMsg)
          }
        },
      },
    })
    return true
  }

  function normalizeSessions(list) {
    const out = []
    const seen = new Set()
    for (const item of Array.isArray(list) ? list : []) {
      const value = item && typeof item === 'object' ? item : { sessionId: item }
      const sessionId = value.sessionId === undefined || value.sessionId === null ? '' : String(value.sessionId)
      if (!sessionId || seen.has(sessionId)) continue
      seen.add(sessionId)
      out.push({
        sessionId,
        title: String(value.title || sessionId),
        workspaceId: value.workspaceId === undefined || value.workspaceId === null ? null : String(value.workspaceId),
        parentSessionId: value.parentSessionId ? String(value.parentSessionId) : null,
        origin: value.origin === 'subagent' ? 'subagent' : null,
        workspaceMember: value.workspaceMember === true,
      })
    }
    return out
  }

  /**
   * Delete selected workspaces and archive selected ordinary Sessions with ONE
   * confirmation. The workspace half reuses `workspaceDelete` + the trash trail;
   * the session half reuses the Host `sessionArchive` RPC. Subagent Sessions are
   * filtered here as well as in the view/selection planner, so the archive
   * boundary does not depend on one caller. Empty targets are a no-op.
   */
  function removeSelection(input) {
    const source = input && typeof input === 'object' ? input : { sessionIds: input }
    const workspaces = (Array.isArray(source.workspaces) ? source.workspaces : []).filter(
      (workspace) => workspace && workspace.id,
    )
    // Never trust the caller to have removed subagents: the action layer owns
    // the archive boundary too, not just the React view / selection planner.
    const sessions = normalizeSessions(source.sessions || source.sessionIds).filter(
      (session) => !isSubagentSession(session),
    )
    if (workspaces.length === 0 && sessions.length === 0) return false
    if (sessions.length === 0) {
      if (workspaces.length === 1) {
        removeWorkspace(workspaces[0])
        return true
      }
      return removeWorkspaces(workspaces)
    }
    // Q15: when `trashSessions` is wired (and not inside legacy wmFixture mode),
    // Delete on sessions moves them directly into the Session Recycle Bin.
    if (trashSessions && !(getState() && getState().wmFixture)) {
      if (workspaces.length === 0) {
        trashSessions(sessions).catch(() => {})
        return true
      }
      const workspaceNames =
        workspaces.slice(0, 5).map(workspaceLabel).join('、') + (workspaces.length > 5 ? ' 等' : '')
      const sessionNames =
        sessions
          .slice(0, 5)
          .map((item) => item.title)
          .join('、') + (sessions.length > 5 ? ' 等' : '')
      patch({
        dialog: {
          kind: 'confirm',
          title: '删除 ' + workspaces.length + ' 个工作区并将 ' + sessions.length + ' 个会话移入回收站',
          text:
            '将从工作区列表里移除 ' +
            workspaces.length +
            ' 个工作区：' +
            workspaceNames +
            '（磁盘上的文件不会被删除），并将 ' +
            sessions.length +
            ' 个会话移入回收站：' +
            sessionNames +
            '。',
          confirmLabel: '删除',
          onConfirm: async () => {
            await trashSessions(sessions).catch(() => {})
            const jobId = 'wsd-' + Date.now().toString(36) + '-' + (wsSeq += 1)
            const wsLabelText = workspaces.length > 1 ? '正在删除 ' + workspaces.length + ' 个工作区' : '正在删除工作区'
            const deleted = []
            const failures = []
            let completed = 0
            for (const workspace of workspaces) {
              const wsName = workspaceLabel(workspace)
              upsertWsJob({
                jobId,
                kind: 'workspaceDelete',
                label: wsLabelText,
                status: 'running',
                phase: 'deleting',
                totalItems: workspaces.length,
                completedItems: completed,
                scanComplete: true,
                currentName: wsName,
                cancellable: false,
                visible: true,
              })
              try {
                deleted.push(await deleteWorkspaceOne(workspace))
              } catch (error) {
                failures.push({ label: wsName, message: describeError(error) })
              }
              completed += 1
              upsertWsJob({
                jobId,
                kind: 'workspaceDelete',
                label: wsLabelText,
                status: 'running',
                phase: 'deleting',
                totalItems: workspaces.length,
                completedItems: completed,
                scanComplete: true,
                currentName: wsName,
                cancellable: false,
                visible: true,
              })
            }
            if (deleted.length > 0) {
              const ids = new Set(deleted.map((entry) => entry.id))
              deletedWorkspaces = deletedWorkspaces.filter((item) => !ids.has(item.id))
              for (let index = deleted.length - 1; index >= 0; index -= 1) deletedWorkspaces.unshift(deleted[index])
              persist()
              patch({})
              await loadWorkspaces()
              bumpManagerRefresh()
              resetWindowsForDeleted(deleted)
            }
            if (failures.length === 0) {
              settleWsJob(
                jobId,
                {
                  kind: 'workspaceDelete',
                  label: deleted.length === 1 ? '工作区已移入回收站' : '已移入回收站：' + deleted.length + ' 个工作区',
                  status: 'done',
                  totalItems: workspaces.length,
                  completedItems: workspaces.length,
                  detailText: '磁盘上的文件未被删除，可在回收站恢复',
                  currentName: deleted.length === 1 ? workspaceLabel(deleted[0]) : '',
                },
                1800,
              )
            } else {
              const failMsg = '部分工作区删除失败：' + failures[0].message
              settleWsJob(
                jobId,
                {
                  kind: 'workspaceDelete',
                  label: deleted.length === 0 ? '删除工作区失败' : '部分工作区删除完成',
                  status: 'error',
                  detailText: failures[0].message,
                },
                2600,
              )
              if (!notificationCenter) setTip(failMsg)
            }
          },
        },
      })
      return true
    }
    const workspaceNames = workspaces.slice(0, 5).map(workspaceLabel).join('、') + (workspaces.length > 5 ? ' 等' : '')
    const sessionNames =
      sessions
        .slice(0, 5)
        .map((item) => item.title)
        .join('、') + (sessions.length > 5 ? ' 等' : '')
    const hasWorkspaces = workspaces.length > 0
    const title = hasWorkspaces
      ? '删除 ' + workspaces.length + ' 个工作区并归档 ' + sessions.length + ' 个会话'
      : '归档 ' + sessions.length + ' 个会话'
    const parts = []
    if (hasWorkspaces) {
      parts.push(
        '将从工作区列表里移除 ' + workspaces.length + ' 个工作区：' + workspaceNames + '。磁盘上的文件不会被删除。',
      )
    }
    parts.push('将归档 ' + sessions.length + ' 个普通会话：' + sessionNames + '。')
    patch({
      dialog: {
        kind: 'confirm',
        title,
        text: parts.join(''),
        confirmLabel: hasWorkspaces ? '删除并归档' : '归档',
        onConfirm: async () => {
          const total = sessions.length + workspaces.length
          const jobId = 'wsd-' + Date.now().toString(36) + '-' + (wsSeq += 1)
          const runKind = hasWorkspaces ? 'workspaceDelete' : 'sessionArchive'
          const runLabel = hasWorkspaces ? '正在删除工作区并归档会话' : '正在归档 ' + sessions.length + ' 个会话'
          const archived = []
          const deleted = []
          const failures = []
          let archivedIds = null
          let completed = 0
          for (const session of sessions) {
            upsertWsJob({
              jobId,
              kind: runKind,
              label: runLabel,
              status: 'running',
              phase: 'processing',
              totalItems: total,
              completedItems: completed,
              scanComplete: true,
              currentName: session.title,
              cancellable: false,
              visible: true,
            })
            try {
              const value = await archiveSession(session.sessionId)
              archived.push(session)
              if (value && Array.isArray(value.archivedSessionIds)) archivedIds = value.archivedSessionIds
            } catch (error) {
              failures.push({ label: session.title, message: describeError(error) })
            }
            completed += 1
          }
          for (const workspace of workspaces) {
            const wsName = workspaceLabel(workspace)
            upsertWsJob({
              jobId,
              kind: runKind,
              label: runLabel,
              status: 'running',
              phase: 'deleting',
              totalItems: total,
              completedItems: completed,
              scanComplete: true,
              currentName: wsName,
              cancellable: false,
              visible: true,
            })
            try {
              deleted.push(await deleteWorkspaceOne(workspace))
            } catch (error) {
              failures.push({ label: wsName, message: describeError(error) })
            }
            completed += 1
          }
          if (archivedIds) patch({ archivedIds })
          if (deleted.length > 0) {
            const ids = new Set(deleted.map((entry) => entry.id))
            deletedWorkspaces = deletedWorkspaces.filter((item) => !ids.has(item.id))
            for (let index = deleted.length - 1; index >= 0; index -= 1) deletedWorkspaces.unshift(deleted[index])
            persist()
            resetWindowsForDeleted(deleted)
          }
          if (deleted.length > 0 || archived.length > 0) {
            patch({})
            // Workspace roots must go back to yellow immediately; archived
            // Sessions are refreshed by the manager's revision poll / fixture
            // seam and must not trigger a workspace-registry reload.
            if (deleted.length > 0) await loadWorkspaces()
            if (archived.length > 0 && loadSessions) loadSessions().catch(() => {})
            bumpManagerRefresh()
          }
          const doneParts = []
          if (deleted.length > 0) doneParts.push('已删除 ' + deleted.length + ' 个工作区')
          if (archived.length > 0) doneParts.push('已归档 ' + archived.length + ' 个会话')
          if (failures.length === 0) {
            const summary = doneParts.join('，') || '没有可处理的选中项'
            settleWsJob(
              jobId,
              {
                kind: runKind,
                label: summary,
                status: 'done',
                totalItems: total,
                completedItems: total,
              },
              1800,
            )
            if (!notificationCenter) setTip(summary)
          } else if (doneParts.length === 0) {
            const errMsg = '操作失败：' + failures[0].message
            settleWsJob(
              jobId,
              {
                kind: runKind,
                label: '操作失败',
                status: 'error',
                detailText: failures[0].message,
              },
              2600,
            )
            if (!notificationCenter) setTip(errMsg)
          } else {
            const partialMsg = doneParts.join('，') + '，' + failures.length + ' 个失败：' + failures[0].message
            settleWsJob(
              jobId,
              {
                kind: runKind,
                label: '部分操作已完成',
                status: 'error',
                detailText: partialMsg,
              },
              2600,
            )
            if (!notificationCenter) setTip(partialMsg)
          }
        },
      },
    })
    return true
  }

  async function createWorkspaceAtPath(targetPath) {
    const cleanPath = String(targetPath || '').trim()
    if (!cleanPath) return null
    if (isRootPath(cleanPath)) {
      setTip('暂不支持将盘符根目录设为工作区，请选择具体文件夹')
      return null
    }
    try {
      const created = await rpc('workspaceCreate', { path: cleanPath })
      clearTrashForPath(cleanPath)
      await loadWorkspaces()
      bumpManagerRefresh()
      setTip('已设为工作区：' + baseName(cleanPath))
      if (onWorkspaceCreated) onWorkspaceCreated(cleanPath, created || null)
      return created || { path: cleanPath }
    } catch (error) {
      setTip(describeError(error))
      return null
    }
  }

  async function restoreWorkspace(entry) {
    if (!entry || !entry.path) return null
    return restoreWorkspaces([entry])
  }

  async function restoreWorkspaces(list) {
    const items = (Array.isArray(list) ? list : []).filter((item) => item && item.path)
    if (items.length === 0) return { restored: [], failed: [] }
    const jobId = 'wst-' + Date.now().toString(36) + '-' + (wsSeq += 1)
    const label = items.length > 1 ? '正在恢复 ' + items.length + ' 个工作区' : '正在恢复工作区'
    upsertWsJob({
      jobId,
      kind: 'workspaceTrashRestore',
      label,
      status: 'running',
      phase: 'processing',
      totalItems: items.length,
      completedItems: 0,
      scanComplete: true,
      currentName: workspaceLabel(items[0]),
      cancellable: false,
      visible: true,
    })
    const restored = []
    const failed = []
    let completed = 0
    for (const entry of items) {
      const name = workspaceLabel(entry)
      upsertWsJob({
        jobId,
        kind: 'workspaceTrashRestore',
        label,
        status: 'running',
        phase: 'processing',
        totalItems: items.length,
        completedItems: completed,
        scanComplete: true,
        currentName: name,
        cancellable: false,
        visible: true,
      })
      try {
        await rpc('workspaceCreate', { path: entry.path, title: entry.title })
        restored.push(entry)
      } catch (error) {
        failed.push({ entry, message: describeError(error) })
      }
      completed += 1
      upsertWsJob({
        jobId,
        kind: 'workspaceTrashRestore',
        label,
        status: 'running',
        phase: 'processing',
        totalItems: items.length,
        completedItems: completed,
        scanComplete: true,
        currentName: name,
        cancellable: false,
        visible: true,
      })
    }
    if (restored.length > 0) {
      const restoredIds = new Set(restored.map((item) => item.id).filter(Boolean))
      const restoredPaths = restored.map((item) => item.path)
      deletedWorkspaces = deletedWorkspaces.filter(
        (item) => !(restoredIds.has(item.id) || restoredPaths.some((p) => samePath(p, item.path))),
      )
      persist()
      patch({})
      await loadWorkspaces()
      bumpManagerRefresh()
      refreshTrashWindows()
    }
    if (failed.length === 0) {
      const doneMsg = restored.length === 1 ? '工作区已恢复' : '已恢复 ' + restored.length + ' 个工作区'
      settleWsJob(
        jobId,
        {
          kind: 'workspaceTrashRestore',
          label: doneMsg,
          status: 'done',
          totalItems: items.length,
          completedItems: items.length,
          detailText: '已恢复到工作区列表',
          currentName: restored.length === 1 ? workspaceLabel(restored[0]) : '',
        },
        1800,
      )
    } else if (restored.length === 0) {
      settleWsJob(
        jobId,
        {
          kind: 'workspaceTrashRestore',
          label: '恢复工作区失败',
          status: 'error',
          detailText: failed[0].message,
        },
        2600,
      )
    } else {
      const partialMsg = '已恢复 ' + restored.length + ' 个工作区，' + failed.length + ' 个失败'
      settleWsJob(
        jobId,
        {
          kind: 'workspaceTrashRestore',
          label: '部分工作区恢复完成',
          status: 'error',
          detailText: partialMsg,
        },
        2600,
      )
    }
    return { restored, failed }
  }

  function confirmRestoreWorkspaces(list) {
    const items = (Array.isArray(list) ? list : list ? [list] : []).filter((item) => item && item.path)
    if (items.length === 0) {
      setTip('没有选中工作区')
      return false
    }
    const names = items.slice(0, 4).map(workspaceLabel).join('、') + (items.length > 4 ? ' 等' : '')
    patch({
      dialog: {
        kind: 'confirm',
        title: items.length > 1 ? '恢复 ' + items.length + ' 个工作区' : '恢复工作区',
        text:
          items.length > 1
            ? '确定将选中的 ' + items.length + ' 个工作区（' + names + '）恢复到工作区列表吗？'
            : '确定将工作区「' + names + '」恢复到工作区列表吗？',
        confirmLabel: '恢复',
        onConfirm: async () => {
          await restoreWorkspaces(items)
        },
      },
    })
    return true
  }

  function forgetWorkspace(entry) {
    if (!entry) return
    return forgetWorkspaces([entry])
  }

  function forgetWorkspaces(list) {
    const items = (Array.isArray(list) ? list : []).filter((item) => item && (item.id || item.path))
    if (items.length === 0) return 0
    const jobId = 'wst-' + Date.now().toString(36) + '-' + (wsSeq += 1)
    const ids = new Set(items.map((item) => item.id).filter(Boolean))
    const paths = items.map((item) => item.path).filter(Boolean)
    const before = deletedWorkspaces.length
    deletedWorkspaces = deletedWorkspaces.filter(
      (item) => !(ids.has(item.id) || paths.some((p) => samePath(p, item.path))),
    )
    const removedCount = before - deletedWorkspaces.length
    if (removedCount > 0) {
      persist()
      patch({})
      bumpManagerRefresh()
      refreshTrashWindows()
    }
    const msg = removedCount <= 1 ? '已移除回收站记录' : '已移除 ' + removedCount + ' 条工作区回收记录'
    settleWsJob(
      jobId,
      {
        kind: 'workspaceTrashForget',
        label: msg,
        status: 'done',
        totalItems: items.length,
        completedItems: items.length,
        detailText: '已从回收站列表移除记录',
        currentName: items.length === 1 ? workspaceLabel(items[0]) : '',
      },
      1800,
    )
    return removedCount
  }

  function confirmForgetWorkspaces(list) {
    const items = (Array.isArray(list) ? list : list ? [list] : []).filter((item) => item && (item.id || item.path))
    if (items.length === 0) {
      setTip('没有选中工作区')
      return false
    }
    const names = items.slice(0, 4).map(workspaceLabel).join('、') + (items.length > 4 ? ' 等' : '')
    patch({
      dialog: {
        kind: 'confirm',
        title: items.length > 1 ? '移除 ' + items.length + ' 条工作区记录' : '移除工作区记录',
        text:
          items.length > 1
            ? '确定从回收站移除选中的 ' + items.length + ' 条工作区记录（' + names + '）吗？磁盘上的文件不会被删除。'
            : '确定从回收站移除工作区「' + names + '」的记录吗？磁盘上的文件不会被删除。',
        confirmLabel: '移除记录',
        onConfirm: () => {
          forgetWorkspaces(items)
        },
      },
    })
    return true
  }

  function emptyDeletedWorkspaces() {
    if (deletedWorkspaces.length === 0) return false
    const total = deletedWorkspaces.length
    patch({
      dialog: {
        kind: 'confirm',
        title: '清空工作区回收记录',
        text: '将清空全部 ' + total + ' 条已删除的工作区记录。磁盘上的文件与文件夹不会被删除。',
        confirmLabel: '清空记录',
        onConfirm: () => {
          const jobId = 'wst-' + Date.now().toString(36) + '-' + (wsSeq += 1)
          deletedWorkspaces = []
          persist()
          patch({})
          bumpManagerRefresh()
          refreshTrashWindows()
          settleWsJob(
            jobId,
            {
              kind: 'workspaceTrashEmpty',
              label: '已清空工作区回收记录',
              status: 'done',
              totalItems: total,
              completedItems: total,
              detailText: '共清除 ' + total + ' 条工作区记录',
            },
            1800,
          )
        },
      },
    })
    return true
  }

  function workspaceMenuItems(workspace) {
    return [
      { label: '打开此文件夹', onClick: () => focusOrOpenPath(workspace.path) },
      { label: '重命名', onClick: () => promptRenameWorkspace(workspace) },
      { label: '删除', onClick: () => removeWorkspace(workspace) },
    ]
  }

  const safe =
    (name, fn, fallback) =>
    (...args) =>
      guard('desktop.workspaces.' + name, () => fn(...args), fallback)
  return {
    load: safe('load', load, undefined),
    getDeleted: safe('getDeleted', getDeleted, []),
    isDeletedPath: safe('isDeleted', isDeletedPath, false),
    clearTrashForPath: safe('clearTrash', clearTrashForPath, false),
    promptRenameWorkspace: safe('renamePrompt', promptRenameWorkspace, undefined),
    removeWorkspace: safe('remove', removeWorkspace, undefined),
    removeWorkspaces: safe('removeMany', removeWorkspaces, false),
    removeSelection: safe('removeSelection', removeSelection, false),
    createWorkspaceAtPath: (...args) =>
      guardAsync('desktop.workspaces.createAtPath', () => createWorkspaceAtPath(...args), null),
    restoreWorkspace: (...args) => guardAsync('desktop.workspaces.restore', () => restoreWorkspace(...args), null),
    restoreWorkspaces: (...args) =>
      guardAsync('desktop.workspaces.restoreMany', () => restoreWorkspaces(...args), { restored: [], failed: [] }),
    confirmRestoreWorkspaces: safe('confirmRestoreMany', confirmRestoreWorkspaces, false),
    forgetWorkspace: safe('forget', forgetWorkspace, undefined),
    forgetWorkspaces: safe('forgetMany', forgetWorkspaces, 0),
    confirmForgetWorkspaces: safe('confirmForgetMany', confirmForgetWorkspaces, false),
    emptyDeletedWorkspaces: safe('emptyDeleted', emptyDeletedWorkspaces, false),
    dismissJob: safe('dismissJob', dismissWsJob, undefined),
    workspaceMenuItems: safe('menu', workspaceMenuItems, []),
  }
}

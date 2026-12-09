// Rename, trash and restore operations.
//
// These all mutate the file system through the host RPC. State changes stay in the
// app store; this service owns the command flow (optimistic rename state, failure
// reporting, refreshing affected folders).
import { guard, guardAsync } from '../core/errors.js'
import { pruneSelectionInState, remapSelectionInState, surfaceSelection } from './selection.js'

export function createMutations(deps) {
  const getState = deps.getState
  const patch = deps.patch
  const rpc = deps.rpc
  const t = deps.t
  const setTip = deps.setTip
  const describeError = deps.describeError
  const baseName = deps.baseName
  const dirName = deps.dirName
  const samePath =
    typeof deps.samePath === 'function'
      ? deps.samePath
      : (left, right) => String(left || '').toLowerCase() === String(right || '').toLowerCase()
  const refreshPath = deps.refreshPath
  const refreshHistoryState = typeof deps.refreshHistoryState === 'function' ? deps.refreshHistoryState : null
  const onFilesMutated = typeof deps.onFilesMutated === 'function' ? deps.onFilesMutated : null
  const onTrashMutated = typeof deps.onTrashMutated === 'function' ? deps.onTrashMutated : null
  const onPathsRemoved = typeof deps.onPathsRemoved === 'function' ? deps.onPathsRemoved : null
  const onPathsMoved = typeof deps.onPathsMoved === 'function' ? deps.onPathsMoved : null
  const beforePathsMove = typeof deps.beforePathsMove === 'function' ? deps.beforePathsMove : null
  const fileOps = deps.fileOps || null
  const reportFailures = deps.reportFailures
  const loadTrash = deps.loadTrash
  const debugLog = typeof deps.debugLog === 'function' ? deps.debugLog : () => {}
  const localTimers = new Map()
  let localSeq = 0

  function isManagedCenter() {
    return Boolean(fileOps && typeof fileOps.hasManagedCenter === 'function' && fileOps.hasManagedCenter())
  }

  function currentFileOps() {
    const list = getState().fileOps
    return Array.isArray(list) ? list : []
  }

  function upsertLocalJob(job) {
    if (!job || !job.jobId) return
    const list = currentFileOps()
    const index = list.findIndex((item) => item && item.jobId === job.jobId)
    if (index < 0) {
      patch({ fileOps: list.concat([job]) })
      return
    }
    const next = list.slice()
    next[index] = Object.assign({}, list[index], job, { visible: true })
    patch({ fileOps: next })
  }

  function removeLocalJob(jobId) {
    const timer = localTimers.get(jobId)
    if (timer) {
      clearTimeout(timer)
      localTimers.delete(jobId)
    }
    const list = currentFileOps()
    if (!list.some((item) => item && item.jobId === jobId)) return
    patch({ fileOps: list.filter((item) => !item || item.jobId !== jobId) })
  }

  function settleJob(jobId, spec) {
    const opts = spec && typeof spec === 'object' ? spec : {}
    if (fileOps && typeof fileOps.settle === 'function') {
      return fileOps.settle(jobId, opts)
    }
    const targetId = String(jobId || '') || 'fnt-' + Date.now().toString(36) + '-' + (localSeq += 1)
    const status = String(opts.status || 'done')
    upsertLocalJob({
      jobId: targetId,
      kind: opts.kind || 'fileNotice',
      label: opts.label || '文件操作',
      status,
      phase: 'done',
      detailText: opts.detailText || '',
      currentName: opts.currentName || '',
      cancellable: false,
      dismissible: true,
      visible: true,
    })
    const autoDismissMs =
      opts.autoDismissMs === 0
        ? 0
        : Number.isFinite(Number(opts.autoDismissMs)) && Number(opts.autoDismissMs) > 0
          ? Number(opts.autoDismissMs)
          : status === 'error' || status === 'blocked'
            ? 4500
            : 2400
    if (autoDismissMs > 0) {
      const prevTimer = localTimers.get(targetId)
      if (prevTimer) clearTimeout(prevTimer)
      const timer = setTimeout(() => {
        localTimers.delete(targetId)
        removeLocalJob(targetId)
      }, autoDismissMs)
      if (timer && typeof timer.unref === 'function') timer.unref()
      localTimers.set(targetId, timer)
    }
    return targetId
  }

  function showTrashNotice({ kind, label, detailText = '', currentName = '', status = 'done', autoDismissMs }) {
    if (fileOps && typeof fileOps.showNotice === 'function') {
      return fileOps.showNotice({ kind, label, detailText, currentName, status, autoDismissMs })
    }
    return settleJob('', { kind, label, detailText, currentName, status, autoDismissMs })
  }

  async function withLocalProgress(spec, task) {
    const jobId = 'fop-local-' + Date.now().toString(36) + '-' + (localSeq += 1)
    const base = {
      jobId,
      kind: spec.kind || 'trashOp',
      label: spec.label || '正在处理',
      status: 'running',
      phase: 'processing',
      totalItems: Number(spec.totalItems) || 0,
      completedItems: 0,
      scanComplete: true,
      currentName: String(spec.currentName || ''),
      cancellable: false,
      visible: true,
    }
    upsertLocalJob(base)
    let settled = false
    const update = (extra) => {
      upsertLocalJob(Object.assign({}, base, extra || {}, { jobId, visible: true }))
    }
    const settle = (doneSpec) => {
      settled = true
      return settleJob(jobId, Object.assign({ kind: base.kind }, doneSpec || {}))
    }
    try {
      return await task(update, settle, jobId)
    } finally {
      if (!settled) removeLocalJob(jobId)
    }
  }

  function refreshAllTrashWindows() {
    if (typeof loadTrash === 'function') {
      for (const win of getState().windows || []) {
        if (win && win.kind === 'trash') loadTrash(win.id)
      }
    }
    if (onTrashMutated) onTrashMutated()
  }

  function buildNamesMap(list) {
    const names = {}
    for (const item of list || []) {
      if (!item || !item.id) continue
      const label = item.name || (item.originalPath ? baseName(item.originalPath) : '') || String(item.id)
      names[String(item.id)] = String(label)
    }
    return names
  }

  function previewTrashItemNames(list) {
    const labels = (list || [])
      .slice(0, 4)
      .map((item) => (item && (item.name || (item.originalPath ? baseName(item.originalPath) : '') || item.id)) || '')
      .filter(Boolean)
    return labels.join('、') + ((list || []).length > 4 ? ' 等' : '')
  }

  function beginRename(entry) {
    if (!entry || !entry.path) return
    patch({ renaming: { path: entry.path, value: baseName(entry.path) } })
  }

  function cancelRename() {
    patch({ renaming: null })
  }

  async function commitRename() {
    const pending = getState().renaming
    if (!pending) return
    patch({ renaming: null })
    const name = String(pending.value === undefined || pending.value === null ? '' : pending.value).trim()
    debugLog('action-rename', { path: pending.path, name })
    if (!name || name === baseName(pending.path)) return
    if (beforePathsMove) {
      const check = await beforePathsMove([pending.path])
      if (check && check.allowed === false) return
    }
    try {
      const value = await rpc('rename', { path: pending.path, name })
      const destination = value && value.destination ? String(value.destination) : ''
      const parent = dirName(destination || pending.path)
      patch(Object.assign({ renaming: null }, remapSelectionInState(getState(), pending.path, destination, samePath)))
      if (destination && onPathsMoved) onPathsMoved([{ from: pending.path, to: destination }])
      refreshPath(parent)
      if (refreshHistoryState) refreshHistoryState()
      if (onFilesMutated) onFilesMutated()
    } catch (error) {
      setTip(describeError(error))
    }
  }

  function renameFocused(surfaceId) {
    const first = surfaceSelection(getState(), surfaceId)[0]
    if (!first) {
      setTip(t('nothingSelected'))
      return
    }
    beginRename({ path: first, name: baseName(first) })
  }

  async function trashPaths(rawPaths) {
    const paths = Array.isArray(rawPaths) ? rawPaths.filter(Boolean) : []
    if (paths.length === 0) {
      setTip(t('nothingSelected'))
      return
    }
    const managed = isManagedCenter()
    let activeJobId = ''
    try {
      let result = null
      if (fileOps && typeof fileOps.isSupported === 'function' && fileOps.isSupported()) {
        const job = await fileOps.run({ kind: 'trash', paths }, { keepOnComplete: managed })
        if (!job) throw new Error('删除任务启动失败')
        activeJobId = String(job.jobId || '')
        if (job.status === 'error') throw new Error(job.error || '删除失败')
        if (job.status === 'cancelled') {
          const rbFailed = Array.isArray(job.rollback && job.rollback.failed) ? job.rollback.failed : []
          const cancelText = '已取消删除并还原文件' + (rbFailed.length ? ' · 回滚失败 ' + rbFailed.length : '')
          if (managed && activeJobId) {
            settleJob(activeJobId, {
              kind: 'trash',
              status: 'cancelled',
              label: '已取消删除',
              detailText: cancelText,
            })
          } else {
            setTip(cancelText)
          }
          if (rbFailed.length > 0) {
            reportFailures('取消回滚失败', {
              failed: rbFailed.map((f) => ({
                path: (f && (f.path || f.id)) || '',
                error: (f && (f.error || f.message)) || '回滚失败',
              })),
            })
          }
          const rbFailedPaths = rbFailed.map((f) => f && (f.path || f.source || f.originalPath)).filter(Boolean)
          if (rbFailedPaths.length > 0) {
            patch(pruneSelectionInState(getState(), rbFailedPaths, samePath))
            if (onPathsRemoved) onPathsRemoved(rbFailedPaths)
          }
          const parents = new Set(paths.map(dirName))
          for (const parent of parents) refreshPath(parent)
          refreshAllTrashWindows()
          if (refreshHistoryState) refreshHistoryState()
          if (onFilesMutated) onFilesMutated()
          return
        }
        result = job.result || { done: [], failed: [] }
      } else {
        result = await rpc('trash', { paths })
      }
      const doneList = Array.isArray(result && result.done) ? result.done : []
      const failedList = Array.isArray(result && result.failed) ? result.failed : []
      const removedPaths =
        failedList.length === 0
          ? paths
          : doneList
              .map((item) =>
                typeof item === 'string' ? item : (item && (item.path || item.source || item.originalPath)) || '',
              )
              .filter(Boolean)
      patch(pruneSelectionInState(getState(), removedPaths, samePath))
      if (removedPaths.length > 0 && onPathsRemoved) onPathsRemoved(removedPaths)
      if (managed && activeJobId) {
        settleJob(activeJobId, {
          kind: 'trash',
          status: failedList.length > 0 ? 'error' : 'done',
          label: failedList.length > 0 ? '部分文件删除失败' : t('trashed') + ' ' + doneList.length + ' 项',
          detailText: failedList.length > 0 ? '失败 ' + failedList.length + ' 项' : '已移入回收站',
          currentName: paths.length === 1 ? baseName(paths[0]) : '',
        })
      } else {
        setTip(t('trashed') + ' ' + doneList.length + ' 项' + (failedList.length ? ' · 失败 ' + failedList.length : ''))
      }
      if (failedList.length > 0) reportFailures(t('deleteFailed'), result)
      const parents = new Set(paths.map(dirName))
      for (const parent of parents) refreshPath(parent)
      refreshAllTrashWindows()
      if (refreshHistoryState) refreshHistoryState()
      if (onFilesMutated) onFilesMutated()
    } catch (error) {
      const message = describeError(error)
      if (managed && activeJobId) {
        settleJob(activeJobId, {
          kind: 'trash',
          status: 'error',
          label: t('deleteFailed'),
          detailText: message,
        })
      } else {
        setTip(message)
      }
      patch({ dialog: { kind: 'confirm', title: t('deleteFailed'), text: message, confirmLabel: t('ok') } })
    }
  }

  async function trashSelection(surfaceId) {
    const paths = surfaceSelection(getState(), surfaceId).slice()
    return trashPaths(paths)
  }

  async function restoreTrash(item) {
    if (!item || !item.id) return
    let activeJobId = ''
    try {
      const names = buildNamesMap([item])
      const itemLabel = names[String(item.id)] || String(item.id)
      if (fileOps && typeof fileOps.isSupported === 'function' && fileOps.isSupported()) {
        const job = await fileOps.run(
          { kind: 'trashRestore', ids: [item.id], names },
          {
            showDelayMs: 0,
            keepOnComplete: true,
            placeholderLabel: '正在还原文件',
            totalItems: 1,
            currentName: itemLabel,
          },
        )
        if (!job) throw new Error('还原任务启动失败')
        activeJobId = String(job.jobId || '')
        if (job.status === 'error') throw new Error(job.error || '还原失败')
        if (job.status === 'cancelled') {
          settleJob(activeJobId, {
            kind: 'trashRestore',
            status: 'cancelled',
            label: '已取消还原',
            detailText: '已放回回收站',
            currentName: itemLabel,
          })
          if (item.originalPath) refreshPath(dirName(item.originalPath))
          refreshAllTrashWindows()
          if (refreshHistoryState) refreshHistoryState()
          if (onFilesMutated) onFilesMutated()
          return
        }
        const done = Array.isArray(job.result && job.result.done) ? job.result.done : []
        const failed = Array.isArray(job.result && job.result.failed) ? job.result.failed : []
        if (failed.length > 0 && done.length === 0) throw new Error(failed[0].error || '还原失败')
        const dest = (done[0] && done[0].destination) || item.originalPath || ''
        if (dest) refreshPath(dirName(dest))
        refreshAllTrashWindows()
        if (refreshHistoryState) refreshHistoryState()
        if (onFilesMutated) onFilesMutated()
        settleJob(activeJobId, {
          kind: 'trashRestore',
          label: '已还原文件',
          detailText: dest ? '已还原到 ' + dirName(dest) : '操作已完成',
          currentName: itemLabel,
          status: 'done',
        })
        return { done, failed }
      }
      return await withLocalProgress(
        { kind: 'trashRestore', label: '正在还原文件', totalItems: 1, currentName: itemLabel },
        async (_update, settle) => {
          try {
            const value = await rpc('trashRestore', { id: item.id })
            if (value && value.destination) refreshPath(dirName(value.destination))
            refreshAllTrashWindows()
            if (refreshHistoryState) refreshHistoryState()
            if (onFilesMutated) onFilesMutated()
            settle({
              label: '已还原文件',
              detailText: value && value.destination ? '已还原到 ' + dirName(value.destination) : '操作已完成',
              currentName: itemLabel,
              status: 'done',
            })
            return { done: [value], failed: [] }
          } catch (error) {
            const errMsg = describeError(error)
            settle({
              label: '还原文件失败',
              detailText: errMsg,
              currentName: itemLabel,
              status: 'error',
            })
            return { done: [], failed: [{ path: item.id, error: errMsg }] }
          }
        },
      )
    } catch (error) {
      const msg = describeError(error)
      if (activeJobId) {
        settleJob(activeJobId, {
          kind: 'trashRestore',
          label: '还原文件失败',
          detailText: msg,
          status: 'error',
        })
      } else {
        showTrashNotice({
          kind: 'trashRestore',
          label: '还原文件失败',
          detailText: msg,
          status: 'error',
        })
      }
      return { done: [], failed: [{ path: item.id, error: msg }] }
    }
  }

  async function restoreTrashItems(items) {
    const list = (Array.isArray(items) ? items : items ? [items] : []).filter((item) => item && item.id)
    if (list.length === 0) {
      setTip(t('nothingSelected'))
      return { done: [], failed: [] }
    }
    if (list.length === 1) {
      return restoreTrash(list[0])
    }
    const names = buildNamesMap(list)
    const firstLabel = names[String(list[0].id)] || list[0].id
    if (fileOps && typeof fileOps.isSupported === 'function' && fileOps.isSupported()) {
      let activeJobId = ''
      try {
        const job = await fileOps.run(
          { kind: 'trashRestore', ids: list.map((item) => item.id), names },
          {
            showDelayMs: 0,
            keepOnComplete: true,
            placeholderLabel: '正在还原文件',
            totalItems: list.length,
            currentName: firstLabel,
          },
        )
        if (!job) throw new Error('还原任务启动失败')
        activeJobId = String(job.jobId || '')
        if (job.status === 'error') throw new Error(job.error || '还原失败')
        if (job.status === 'cancelled') {
          const rbFailed = Array.isArray(job.rollback && job.rollback.failed) ? job.rollback.failed : []
          settleJob(activeJobId, {
            kind: 'trashRestore',
            status: 'cancelled',
            label: '已取消还原',
            detailText: '已放回回收站' + (rbFailed.length ? ' · 回滚失败 ' + rbFailed.length : ''),
          })
          if (rbFailed.length > 0 && reportFailures) reportFailures('取消回滚失败', { failed: rbFailed })
          for (const item of list) {
            if (item.originalPath) refreshPath(dirName(item.originalPath))
          }
          refreshAllTrashWindows()
          if (refreshHistoryState) refreshHistoryState()
          if (onFilesMutated) onFilesMutated()
          return { done: [], failed: [] }
        }
        const doneList = Array.isArray(job.result && job.result.done) ? job.result.done : []
        const failedList = Array.isArray(job.result && job.result.failed) ? job.result.failed : []
        const parents = new Set()
        for (const item of doneList) {
          if (item && item.destination) parents.add(dirName(item.destination))
        }
        for (const parent of parents) refreshPath(parent)
        refreshAllTrashWindows()
        if (refreshHistoryState) refreshHistoryState()
        if (onFilesMutated) onFilesMutated()
        settleJob(activeJobId, {
          kind: 'trashRestore',
          label: failedList.length > 0 ? '部分文件还原完成' : '已还原 ' + doneList.length + ' 项文件',
          detailText: failedList.length > 0 ? '失败 ' + failedList.length + ' 项' : '已还原到原位置',
          status: failedList.length > 0 ? 'error' : 'done',
        })
        if (failedList.length > 0 && reportFailures) {
          reportFailures('还原失败', {
            failed: failedList.map((f) => ({ path: f.id, error: f.error })),
          })
        }
        return { done: doneList.map((item) => item.id), failed: failedList }
      } catch (error) {
        const msg = describeError(error)
        if (activeJobId) {
          settleJob(activeJobId, {
            kind: 'trashRestore',
            label: '还原文件失败',
            detailText: msg,
            status: 'error',
          })
        } else {
          showTrashNotice({
            kind: 'trashRestore',
            label: '还原文件失败',
            detailText: msg,
            status: 'error',
          })
        }
        return { done: [], failed: [{ path: list[0].id, error: msg }] }
      }
    }
    const done = []
    const failed = []
    const parents = new Set()
    await withLocalProgress(
      { kind: 'trashRestore', label: '正在还原文件', totalItems: list.length, currentName: firstLabel },
      async (update, settle) => {
        let completed = 0
        for (const item of list) {
          const itemLabel = names[String(item.id)] || item.id
          update({ completedItems: completed, currentName: itemLabel })
          try {
            const value = await rpc('trashRestore', { id: item.id })
            done.push(item.id)
            if (value && value.destination) parents.add(dirName(value.destination))
          } catch (error) {
            failed.push({ path: item.name || item.id, error: describeError(error) })
          }
          completed += 1
          update({ completedItems: completed, currentName: itemLabel })
        }
        for (const parent of parents) refreshPath(parent)
        refreshAllTrashWindows()
        if (refreshHistoryState) refreshHistoryState()
        if (onFilesMutated) onFilesMutated()
        settle({
          label: failed.length > 0 ? '部分文件还原完成' : '已还原 ' + done.length + ' 项文件',
          detailText: failed.length > 0 ? '失败 ' + failed.length + ' 项' : '已还原到原位置',
          status: failed.length > 0 ? 'error' : 'done',
        })
      },
    )
    if (failed.length > 0 && reportFailures) reportFailures('还原失败', { failed })
    return { done, failed }
  }

  async function deleteTrashItems(items) {
    const list = (Array.isArray(items) ? items : items ? [items] : []).filter((item) => item && item.id)
    if (list.length === 0) {
      setTip(t('nothingSelected'))
      return { done: [], failed: [] }
    }
    const ids = list.map((item) => item.id)
    const names = buildNamesMap(list)
    const firstLabel = names[String(ids[0])] || ids[0]
    let activeJobId = ''
    try {
      let result = null
      if (fileOps && typeof fileOps.isSupported === 'function' && fileOps.isSupported()) {
        const job = await fileOps.run(
          { kind: 'trashDelete', ids, names },
          {
            showDelayMs: 0,
            keepOnComplete: true,
            placeholderLabel: '正在删除回收站项目',
            totalItems: list.length,
            currentName: firstLabel,
            cancellable: false,
          },
        )
        if (!job) throw new Error('删除任务启动失败')
        activeJobId = String(job.jobId || '')
        if (job.status === 'error') throw new Error(job.error || '删除失败')
        result = job.result || { done: [], failed: [] }
      } else {
        result = await withLocalProgress(
          { kind: 'trashDelete', label: '正在删除回收站项目', totalItems: list.length, currentName: firstLabel },
          async (_update, settle, jobId) => {
            activeJobId = jobId
            const res = await rpc('trashDelete', { ids })
            const done = Array.isArray(res && res.done) ? res.done : []
            const failed = Array.isArray(res && res.failed) ? res.failed : []
            settle({
              label: failed.length > 0 ? '部分删除完成' : '已删除 ' + done.length + ' 项回收站文件',
              detailText: failed.length > 0 ? '失败 ' + failed.length + ' 项' : '已移入系统回收站',
              currentName: done.length === 1 ? firstLabel : '',
              status: failed.length > 0 ? 'error' : 'done',
            })
            return res
          },
        )
        const done = Array.isArray(result && result.done) ? result.done : []
        const failed = Array.isArray(result && result.failed) ? result.failed : []
        refreshAllTrashWindows()
        if (onFilesMutated) onFilesMutated()
        if (failed.length > 0 && reportFailures) {
          reportFailures(t('deleteFailed'), {
            failed: failed.map((item) => ({ path: item.id, error: item.error || item.message })),
          })
        }
        return { done, failed }
      }
      const done = Array.isArray(result && result.done) ? result.done : []
      const failed = Array.isArray(result && result.failed) ? result.failed : []
      refreshAllTrashWindows()
      if (onFilesMutated) onFilesMutated()
      settleJob(activeJobId, {
        kind: 'trashDelete',
        label: failed.length > 0 ? '部分删除完成' : '已删除 ' + done.length + ' 项回收站文件',
        detailText: failed.length > 0 ? '失败 ' + failed.length + ' 项' : '已移入系统回收站',
        currentName: done.length === 1 ? firstLabel : '',
        status: failed.length > 0 ? 'error' : 'done',
      })
      if (failed.length > 0 && reportFailures) {
        reportFailures(t('deleteFailed'), {
          failed: failed.map((item) => ({ path: item.id, error: item.error || item.message })),
        })
      }
      return { done, failed }
    } catch (error) {
      const message = describeError(error)
      if (activeJobId) {
        settleJob(activeJobId, {
          kind: 'trashDelete',
          label: '删除回收站文件失败',
          detailText: message,
          status: 'error',
        })
      } else {
        showTrashNotice({
          kind: 'trashDelete',
          label: '删除回收站文件失败',
          detailText: message,
          status: 'error',
        })
      }
      return { done: [], failed: [{ id: list[0].id, message }] }
    }
  }

  function confirmRestoreTrashItems(items) {
    const list = (Array.isArray(items) ? items : items ? [items] : []).filter((item) => item && item.id)
    if (list.length === 0) {
      setTip(t('nothingSelected'))
      return false
    }
    const label = previewTrashItemNames(list)
    patch({
      dialog: {
        kind: 'confirm',
        title: list.length > 1 ? '还原 ' + list.length + ' 项文件' : '还原文件',
        text:
          list.length > 1
            ? '确定将选中的 ' + list.length + ' 项（' + label + '）还原到原位置吗？'
            : '确定将「' + label + '」还原到原位置吗？',
        confirmLabel: t('restore'),
        onConfirm: async () => {
          await restoreTrashItems(list)
        },
      },
    })
    return true
  }

  function confirmDeleteTrashItems(items) {
    const list = (Array.isArray(items) ? items : items ? [items] : []).filter((item) => item && item.id)
    if (list.length === 0) {
      setTip(t('nothingSelected'))
      return false
    }
    const label = previewTrashItemNames(list)
    patch({
      dialog: {
        kind: 'confirm',
        title: list.length > 1 ? '删除 ' + list.length + ' 项文件' : '删除回收站文件',
        text:
          list.length > 1
            ? '确定从回收站删除选中的 ' + list.length + ' 项（' + label + '）并移入系统回收站吗？'
            : '确定从回收站删除「' + label + '」并移入系统回收站吗？',
        confirmLabel: t('delete'),
        onConfirm: async () => {
          await deleteTrashItems(list)
        },
      },
    })
    return true
  }

  function emptyTrash() {
    patch({
      dialog: {
        kind: 'confirm',
        title: t('emptyTrash'),
        text: t('confirmEmpty'),
        confirmLabel: t('emptyTrash'),
        onConfirm: async () => {
          let activeJobId = ''
          try {
            let value = null
            if (fileOps && typeof fileOps.isSupported === 'function' && fileOps.isSupported()) {
              const job = await fileOps.run(
                { kind: 'trashEmpty' },
                { showDelayMs: 0, keepOnComplete: true, placeholderLabel: '正在清空回收站', cancellable: false },
              )
              if (!job) throw new Error('清空回收站失败')
              activeJobId = String(job.jobId || '')
              if (job.status === 'error') throw new Error(job.error || '清空回收站失败')
              value = job.result || { cleared: 0 }
              const cleared = Number(value && value.cleared) || 0
              refreshAllTrashWindows()
              if (onFilesMutated) onFilesMutated()
              settleJob(activeJobId, {
                kind: 'trashEmpty',
                label: '已清空文件回收站',
                detailText: '共清除 ' + cleared + ' 项',
                status: 'done',
              })
            } else {
              await withLocalProgress({ kind: 'trashEmpty', label: '正在清空回收站' }, async (_update, settle) => {
                try {
                  const res = await rpc('trashEmpty')
                  const cleared = Number(res && res.cleared) || 0
                  refreshAllTrashWindows()
                  if (onFilesMutated) onFilesMutated()
                  settle({
                    label: '已清空文件回收站',
                    detailText: '共清除 ' + cleared + ' 项',
                    status: 'done',
                  })
                } catch (error) {
                  settle({
                    label: '清空回收站失败',
                    detailText: describeError(error),
                    status: 'error',
                  })
                }
              })
            }
          } catch (error) {
            const msg = describeError(error)
            if (activeJobId) {
              settleJob(activeJobId, {
                kind: 'trashEmpty',
                label: '清空回收站失败',
                detailText: msg,
                status: 'error',
              })
            } else {
              showTrashNotice({
                kind: 'trashEmpty',
                label: '清空回收站失败',
                detailText: msg,
                status: 'error',
              })
            }
          }
        },
      },
    })
  }

  function dispose() {
    for (const timer of localTimers.values()) clearTimeout(timer)
    localTimers.clear()
  }

  return {
    beginRename: (...args) => guard('files.mutations.beginRename', () => beginRename(...args), undefined),
    cancelRename: (...args) => guard('files.mutations.cancelRename', () => cancelRename(...args), undefined),
    commitRename: (...args) => guardAsync('files.mutations.commitRename', () => commitRename(...args), null),
    renameFocused: (...args) => guard('files.mutations.renameFocused', () => renameFocused(...args), undefined),
    trashPaths: (...args) => guardAsync('files.mutations.trashPaths', () => trashPaths(...args), null),
    trashSelection: (...args) => guardAsync('files.mutations.trash', () => trashSelection(...args), null),
    restoreTrash: (...args) => guardAsync('files.mutations.restore', () => restoreTrash(...args), null),
    restoreTrashItems: (...args) => guardAsync('files.mutations.restoreMany', () => restoreTrashItems(...args), null),
    confirmRestoreTrashItems: (...args) =>
      guard('files.mutations.confirmRestoreMany', () => confirmRestoreTrashItems(...args), false),
    deleteTrashItems: (...args) => guardAsync('files.mutations.deleteTrash', () => deleteTrashItems(...args), null),
    confirmDeleteTrashItems: (...args) =>
      guard('files.mutations.confirmDeleteTrash', () => confirmDeleteTrashItems(...args), false),
    emptyTrash: (...args) => guard('files.mutations.emptyTrash', () => emptyTrash(...args), undefined),
    dispose,
  }
}

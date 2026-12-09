// Client-side runner for long-running cancellable Host file operations
// (`fileOpStart` / `fileOpStatus` / `fileOpCancel`).
//
// Shows the floating progress card only when an operation exceeds a short
// anti-flicker delay (120ms, or 60ms for large 20+ item batches) so instant
// same-drive operations stay completely quiet. Supports `keepOnComplete: true`
// + in-place `settle(jobId, spec)` so completed/cancelled tasks morph smoothly
// into a single unified outcome card without duplicate toasts.
import { guardAsync } from '../core/errors.js'

const DEFAULT_SHOW_DELAY_MS = 120
const LARGE_BATCH_SHOW_DELAY_MS = 60
const DEFAULT_POLL_INTERVAL_MS = 120
const FIRST_POLL_CAP_MS = 25
const SECOND_POLL_CAP_MS = 60

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export function createFileOpRunner(deps) {
  const getState = deps.getState
  const patch = deps.patch
  const rpc = deps.rpc
  const notificationCenter = deps.notificationCenter || null
  const showDelayMs = Number.isFinite(Number(deps.showDelayMs))
    ? Math.max(0, Number(deps.showDelayMs))
    : DEFAULT_SHOW_DELAY_MS
  const pollIntervalMs = Number.isFinite(Number(deps.pollIntervalMs))
    ? Math.max(10, Number(deps.pollIntervalMs))
    : DEFAULT_POLL_INTERVAL_MS

  const activeTimers = new Map()
  const cancelledPlaceholders = new Set()
  let disposed = false
  let noticeSeq = 0

  function isSupported() {
    const info = getState && getState().info
    return Boolean(info && info.fileOps === true)
  }

  function hasManagedCenter() {
    return Boolean(notificationCenter)
  }

  function currentJobs() {
    const list = getState && getState().fileOps
    return Array.isArray(list) ? list : []
  }

  function clearJobTimer(jobId) {
    const timer = activeTimers.get(jobId)
    if (timer) {
      clearTimeout(timer)
      activeTimers.delete(jobId)
    }
  }

  function upsertJob(job) {
    if (!job || !job.jobId) return
    if (notificationCenter && typeof notificationCenter.upsertTask === 'function') {
      notificationCenter.upsertTask(job, { onCancel: cancel })
      return
    }
    const list = currentJobs()
    const index = list.findIndex((item) => item && item.jobId === job.jobId)
    if (index < 0) {
      patch({ fileOps: list.concat([job]) })
      return
    }
    const existing = list[index]
    const merged = Object.assign({}, existing, job, {
      visible: Boolean(existing.visible || job.visible),
    })
    const next = list.slice()
    next[index] = merged
    patch({ fileOps: next })
  }

  function removeJob(jobId) {
    clearJobTimer(jobId)
    if (notificationCenter && typeof notificationCenter.dismiss === 'function') {
      notificationCenter.dismiss(jobId)
      return
    }
    const list = currentJobs()
    if (!list.some((item) => item && item.jobId === jobId)) return
    patch({ fileOps: list.filter((item) => !item || item.jobId !== jobId) })
  }

  function itemCountOf(params) {
    if (!params || typeof params !== 'object') return 0
    if (Array.isArray(params.sources)) return params.sources.length
    if (Array.isArray(params.paths)) return params.paths.length
    if (Array.isArray(params.ids)) return params.ids.length
    return 0
  }

  function settle(jobId, spec = {}) {
    const opts = spec && typeof spec === 'object' ? spec : {}
    const id = String(jobId || '')
    if (id) clearJobTimer(id)
    if (notificationCenter && typeof notificationCenter.settleTask === 'function') {
      return notificationCenter.settleTask(id, opts)
    }
    const targetId = id || 'fnt-' + Date.now().toString(36) + '-' + (noticeSeq += 1)
    const status = String(opts.status || 'done')
    const list = currentJobs()
    const index = list.findIndex((item) => item && item.jobId === targetId)
    const existing = index >= 0 ? list[index] : null
    const merged = Object.assign({}, existing || {}, {
      jobId: targetId,
      kind: String(opts.kind || (existing && existing.kind) || 'fileOp'),
      label: String(opts.label || opts.title || (existing && existing.label) || '操作完成'),
      status,
      phase: 'done',
      detailText: String(opts.detailText !== undefined ? opts.detailText : opts.detail || ''),
      currentName: String(opts.currentName !== undefined ? opts.currentName : (existing && existing.currentName) || ''),
      error: opts.error || '',
      cancellable: false,
      dismissible: opts.dismissible !== false,
      visible: true,
    })
    if (index < 0) {
      patch({ fileOps: list.concat([merged]) })
    } else {
      const next = list.slice()
      next[index] = merged
      patch({ fileOps: next })
    }
    const autoDismissMs =
      opts.autoDismissMs === 0
        ? 0
        : Number.isFinite(Number(opts.autoDismissMs)) && Number(opts.autoDismissMs) > 0
          ? Number(opts.autoDismissMs)
          : status === 'error' || status === 'blocked'
            ? 4500
            : 2400
    if (autoDismissMs > 0) {
      const timer = setTimeout(() => {
        activeTimers.delete(targetId)
        removeJob(targetId)
      }, autoDismissMs)
      if (timer && typeof timer.unref === 'function') timer.unref()
      activeTimers.set(targetId, timer)
    }
    return targetId
  }

  function showNotice(options) {
    const opts = options && typeof options === 'object' ? options : {}
    if (notificationCenter && typeof notificationCenter.showNotice === 'function') {
      return notificationCenter.showNotice(opts)
    }
    const jobId = 'fnt-' + Date.now().toString(36) + '-' + (noticeSeq += 1)
    const status = String(opts.status || 'done')
    const terminal = status === 'done' || status === 'error' || status === 'blocked' || status === 'cancelled'
    upsertJob({
      jobId,
      kind: String(opts.kind || 'fileNotice'),
      label: String(opts.label || opts.title || '文件操作'),
      status,
      phase: terminal ? 'done' : String(opts.phase || 'processing'),
      totalItems: Number(opts.totalItems) || 0,
      completedItems: Number(opts.completedItems) || 0,
      detailText: String(opts.detailText || opts.detail || ''),
      currentName: String(opts.currentName || ''),
      cancellable: opts.cancellable === true,
      dismissible: terminal || opts.dismissible === true,
      visible: true,
    })
    const autoDismissMs = Number(opts.autoDismissMs) || 0
    if (autoDismissMs > 0) {
      const timer = setTimeout(() => {
        activeTimers.delete(jobId)
        removeJob(jobId)
      }, autoDismissMs)
      if (timer && typeof timer.unref === 'function') timer.unref()
      activeTimers.set(jobId, timer)
    }
    return jobId
  }

  async function run(params, options) {
    const opts = options && typeof options === 'object' ? options : {}
    const keepOnComplete = opts.keepOnComplete === true
    const hasCustomDelay =
      Object.prototype.hasOwnProperty.call(opts, 'showDelayMs') && Number.isFinite(Number(opts.showDelayMs))
    const baseDelay = hasCustomDelay ? Math.max(0, Number(opts.showDelayMs)) : showDelayMs
    const delay = itemCountOf(params) >= 20 ? Math.min(baseDelay, LARGE_BATCH_SHOW_DELAY_MS) : baseDelay
    let placeholderId = ''
    if (delay === 0) {
      placeholderId = 'fop-local-' + Date.now().toString(36) + '-' + (noticeSeq += 1)
      upsertJob({
        jobId: placeholderId,
        kind: String((params && params.kind) || 'fileOp'),
        label: String(opts.placeholderLabel || '正在处理'),
        status: 'running',
        phase: 'processing',
        totalItems: Number(opts.totalItems) || itemCountOf(params),
        completedItems: 0,
        scanComplete: true,
        currentName: String(opts.currentName || ''),
        cancellable: opts.cancellable !== false,
        visible: true,
      })
    }

    let started = null
    try {
      started = await rpc('fileOpStart', params)
      if (!started || !started.jobId) {
        throw new Error('文件任务启动失败')
      }
    } catch (error) {
      if (placeholderId) {
        cancelledPlaceholders.delete(placeholderId)
        removeJob(placeholderId)
      }
      throw error
    }

    const jobId = String(started.jobId)
    const earlyCancelled = placeholderId && cancelledPlaceholders.has(placeholderId)
    if (placeholderId) cancelledPlaceholders.delete(placeholderId)
    upsertJob(Object.assign({}, started, { visible: delay === 0 || earlyCancelled }))
    if (placeholderId) removeJob(placeholderId)
    if (earlyCancelled) {
      rpc('fileOpCancel', { jobId }).catch(() => {})
    }

    if (delay > 0) {
      const timer = setTimeout(() => {
        activeTimers.delete(jobId)
        const live = currentJobs().find((item) => item && item.jobId === jobId)
        if (live && !live.visible) upsertJob(Object.assign({}, live, { visible: true }))
      }, delay)
      if (timer && typeof timer.unref === 'function') timer.unref()
      activeTimers.set(jobId, timer)
    }

    let latest = started
    let pollStep = 0
    let threw = false
    try {
      while (
        !disposed &&
        latest &&
        (latest.status === 'running' || latest.status === 'cancelling' || latest.status === 'rolling-back')
      ) {
        const waitMs =
          pollStep === 0
            ? Math.min(pollIntervalMs, FIRST_POLL_CAP_MS)
            : pollStep === 1
              ? Math.min(pollIntervalMs, SECOND_POLL_CAP_MS)
              : pollIntervalMs
        pollStep += 1
        await sleep(waitMs)
        if (disposed) break
        const next = await rpc('fileOpStatus', { jobId })
        if (!next || disposed) break
        latest = next
        const forceVisible = next.status === 'cancelling' || next.status === 'rolling-back'
        upsertJob(forceVisible ? Object.assign({}, next, { visible: true }) : next)
      }
      return latest
    } catch (error) {
      threw = true
      throw error
    } finally {
      clearJobTimer(jobId)
      if (!keepOnComplete || threw) {
        removeJob(jobId)
      }
    }
  }

  async function cancel(jobId) {
    const id = String(jobId || '')
    if (!id) return null
    const existing = currentJobs().find((item) => item && item.jobId === id)
    if (existing) {
      upsertJob(Object.assign({}, existing, { status: 'cancelling', visible: true }))
    }
    if (id.startsWith('fop-local-')) {
      cancelledPlaceholders.add(id)
      return { ok: true, pendingCancel: true }
    }
    try {
      return await rpc('fileOpCancel', { jobId: id })
    } catch (error) {
      return null
    }
  }

  function dispose() {
    disposed = true
    cancelledPlaceholders.clear()
    for (const timer of activeTimers.values()) clearTimeout(timer)
    activeTimers.clear()
  }

  return {
    isSupported,
    hasManagedCenter,
    run: (...args) => guardAsync('files.fileOps.run', () => run(...args), null),
    cancel: (...args) => guardAsync('files.fileOps.cancel', () => cancel(...args), null),
    settle,
    showNotice,
    dismiss: removeJob,
    dispose,
  }
}

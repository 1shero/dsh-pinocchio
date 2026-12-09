/**
 * Cancellable, progress-reporting, rollback-capable Host file operation jobs.
 *
 * Covers long-running file mutations (`paste` copy/move, `trash`, `undo`, `redo`,
 * `trashRestore`) so the UI can show a live floating progress window while large
 * directory trees or cross-volume transfers run, and cancelling mid-way aborts the
 * active transfer and rolls back every already-completed step in reverse order.
 */
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import {
  archive as defaultArchive,
  batchRenamePairs as defaultBatchRenamePairs,
  copyTree as defaultCopyTree,
  ensureDirectory as defaultEnsureDirectory,
  measureTree as defaultMeasureTree,
  safeRemove as defaultSafeRemove,
  uniqueDuplicatePath as defaultUniqueDuplicatePath,
  uniqueFolderPath as defaultUniqueFolderPath,
} from './core.js'
import { isAbortError } from './raw-fs.js'

const MAX_FINISHED_JOBS = 40
const FINISHED_JOB_TTL_MS = 5 * 60 * 1000

function errorText(error) {
  return String((error && error.message) || error || '操作失败')
}

function baseNameOf(target) {
  const value = String(target || '')
  if (!value) return ''
  return path.basename(value) || value
}

/**
 * Extract the canonical Windows drive or UNC share key (`c:` or `//host/share`).
 * Returns `''` on POSIX where a single `/` root can span multiple mount points.
 */
function volumeKeyOf(rawPath) {
  const text = String(rawPath || '')
    .trim()
    .replace(/^\\\\\?\\/, '')
    .replace(/\\/g, '/')
  if (!text) return ''
  const drive = /^([a-zA-Z]:)/.exec(text)
  if (drive) return drive[1].toLowerCase()
  const unc = /^(\/\/[^/]+\/[^/]+)/.exec(text)
  if (unc) return unc[1].toLowerCase()
  return ''
}

function isSameVolumeMove(mode, sources, destination) {
  if (mode !== 'move') return false
  const list = Array.isArray(sources) ? sources.filter(Boolean) : []
  if (list.length === 0 || !destination) return false
  const dstVol = volumeKeyOf(path.resolve(String(destination)))
  if (!dstVol) return false
  return list.every((src) => volumeKeyOf(path.resolve(String(src))) === dstVol)
}

export function createFileOpManager(deps) {
  const archiveFn = typeof deps.archive === 'function' ? deps.archive : defaultArchive
  const batchRenamePairs = typeof deps.batchRenamePairs === 'function' ? deps.batchRenamePairs : defaultBatchRenamePairs
  const copyTree = typeof deps.copyTree === 'function' ? deps.copyTree : defaultCopyTree
  const ensureDirectory = typeof deps.ensureDirectory === 'function' ? deps.ensureDirectory : defaultEnsureDirectory
  const measureTree = typeof deps.measureTree === 'function' ? deps.measureTree : defaultMeasureTree
  const safeRemove = typeof deps.safeRemove === 'function' ? deps.safeRemove : defaultSafeRemove
  const uniqueDuplicatePath =
    typeof deps.uniqueDuplicatePath === 'function' ? deps.uniqueDuplicatePath : defaultUniqueDuplicatePath
  const uniqueFolderPath = typeof deps.uniqueFolderPath === 'function' ? deps.uniqueFolderPath : defaultUniqueFolderPath
  const trash = deps.trash
  const history = deps.history || { undo: [], redo: [] }
  const pushHistory = typeof deps.pushHistory === 'function' ? deps.pushHistory : () => {}
  const historyEntry =
    typeof deps.historyEntry === 'function' ? deps.historyEntry : (kind, steps, label) => ({ kind, steps, label })
  const applyStep = deps.applyStep
  const beforeMutate = typeof deps.beforeMutate === 'function' ? deps.beforeMutate : () => {}
  const beginWrite = typeof deps.beginWrite === 'function' ? deps.beginWrite : () => {}
  const endWrite = typeof deps.endWrite === 'function' ? deps.endWrite : () => {}
  const onMutated = typeof deps.onMutated === 'function' ? deps.onMutated : () => {}
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now()

  function collectHistoryPreparePaths(steps, forward) {
    const out = []
    for (const step of Array.isArray(steps) ? steps : []) {
      if (!step) continue
      if (step.kind === 'rename' || step.kind === 'move') {
        const p = forward ? step.from : step.to
        if (p) out.push(p)
      } else if (step.kind === 'copy') {
        if (!forward && step.to) out.push(step.to)
      } else if (step.kind === 'trash') {
        if (forward && step.path) out.push(step.path)
      } else if (step.kind === 'mkdir' || step.kind === 'created') {
        if (!forward && step.path) out.push(step.path)
      } else if (step.kind === 'batchRename' && Array.isArray(step.pairs)) {
        for (const pair of step.pairs) {
          const p = forward ? pair.from : pair.to
          if (p) out.push(p)
        }
      }
    }
    return out
  }

  function recordHistoryStepMutation(step, forward, pathOut, detail) {
    if (!step || !detail) return
    if (!Array.isArray(detail.added)) detail.added = []
    if (step.kind === 'rename' || step.kind === 'move') {
      const from = forward ? step.from : step.to
      const to = pathOut || (forward ? step.to : step.from)
      if (from && to) detail.moved.push({ from, to })
    } else if (step.kind === 'batchRename' && Array.isArray(step.pairs)) {
      for (const pair of step.pairs) {
        const from = forward ? pair.from : pair.to
        const to = forward ? pair.to : pair.from
        if (from && to) detail.moved.push({ from, to })
      }
    } else if (step.kind === 'copy') {
      if (!forward) {
        const removed = pathOut || step.to
        if (removed) detail.deleted.push(removed)
      } else {
        const created = pathOut || step.to
        if (created) detail.added.push(created)
      }
    } else if (step.kind === 'created') {
      if (!forward && (pathOut || step.path)) detail.deleted.push(pathOut || step.path)
      else if (forward && (pathOut || step.path)) detail.added.push(pathOut || step.path)
    } else if (step.kind === 'trash') {
      if (forward && step.path) detail.deleted.push(step.path)
      else if (!forward) {
        const restored = pathOut || step.path
        if (restored) detail.added.push(restored)
      }
    } else if (step.kind === 'mkdir') {
      if (!forward && step.path) detail.deleted.push(step.path)
    }
  }

  const jobs = new Map()
  const promises = new Map()
  let historyChain = Promise.resolve()

  function enqueueHistoryTask(fn) {
    const run = historyChain.then(fn, fn)
    historyChain = run.catch(() => {})
    return run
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
      totalFiles: job.totalFiles,
      completedFiles: job.completedFiles,
      totalBytes: job.totalBytes,
      completedBytes: job.completedBytes,
      scanComplete: job.scanComplete,
      currentName: job.currentName,
      cancellable: job.cancellable !== false,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      result: job.result,
      rollback: job.rollback,
      error: job.error,
    }
  }

  function pruneOldJobs(keepJobId = '') {
    const cutoff = now() - FINISHED_JOB_TTL_MS
    const finished = []
    for (const job of jobs.values()) {
      if (job.finishedAt > 0) finished.push(job)
    }
    finished.sort((a, b) => a.finishedAt - b.finishedAt)
    let remaining = finished.length
    for (const job of finished) {
      if (keepJobId && job.jobId === keepJobId) continue
      if (job.finishedAt < cutoff || remaining > MAX_FINISHED_JOBS) {
        jobs.delete(job.jobId)
        promises.delete(job.jobId)
        remaining -= 1
      }
    }
  }

  function makeProgressCallback(job) {
    return (delta) => {
      if (!delta || typeof delta !== 'object') return
      const filesDelta = Number(delta.filesDelta) || 0
      const bytesDelta = Number(delta.bytesDelta) || 0
      if (filesDelta > 0) job.completedFiles += filesDelta
      if (bytesDelta > 0) job.completedBytes += bytesDelta
      if (job.completedFiles > job.totalFiles) job.totalFiles = job.completedFiles
      if (job.completedBytes > job.totalBytes) job.totalBytes = job.completedBytes
      if (delta.currentPath) job.currentName = baseNameOf(delta.currentPath)
    }
  }

  async function scanPaths(job, paths, signal) {
    job.phase = 'scanning'
    try {
      const measured = await measureTree(paths, { signal, maxMs: 400 })
      job.totalFiles = Math.max(job.totalItems, Number(measured.files) || 0)
      job.totalBytes = Math.max(0, Number(measured.bytes) || 0)
      job.scanComplete = measured.complete !== false
    } catch (error) {
      if (isAbortError(error) || (signal && signal.aborted)) throw error
      job.totalFiles = Math.max(1, job.totalItems)
      job.scanComplete = false
    }
  }

  async function trashPayloadPath(id) {
    if (!id || !trash) return ''
    if (typeof trash.storedPathOf === 'function') {
      try {
        return await trash.storedPathOf(id)
      } catch {
        return ''
      }
    }
    return trash.root ? path.join(trash.root, String(id)) : ''
  }

  async function runPaste(job, body) {
    const rawSources = Array.isArray(body.sources) ? body.sources : body.source ? [body.source] : []
    const sources = rawSources.map((s) => String(s || '').trim()).filter(Boolean)
    const destination = String(body.destination || '').trim()
    const mode = body.mode === 'move' || body.mode === 'cut' ? 'move' : 'copy'
    const conflict = body.conflict
    const signal = job.abortController.signal
    const onProgress = makeProgressCallback(job)

    if (!destination) throw new Error('paste: 缺少目标目录')
    if (sources.length === 0) throw new Error('paste: 缺少源路径')

    job.kind = mode
    job.label = mode === 'move' ? '正在移动' : '正在复制'
    job.totalItems = sources.length

    const done = []
    const failed = []
    const completedRecords = []
    let aborted = false

    const writeDirs = destination ? [destination] : []
    let writeSuppressed = false
    try {
      if (mode === 'move' && sources.length > 0) beforeMutate(sources)
      if (writeDirs.length > 0) {
        beginWrite(writeDirs)
        writeSuppressed = true
      }
      if (isSameVolumeMove(mode, sources, destination)) {
        // Same-volume move is an atomic O(1) rename; skip recursive directory tree measurement.
        job.totalFiles = Math.max(1, sources.length)
        job.totalBytes = 0
        job.scanComplete = true
      } else {
        await scanPaths(job, sources, signal)
      }
      job.phase = 'processing'
      for (const source of sources) {
        if (signal.aborted) {
          aborted = true
          break
        }
        job.currentName = baseNameOf(source)
        try {
          const item = await copyTree(source, destination, { mode, conflict, signal, onProgress })
          done.push(item)
          if (item && item.destination && item.source && !item.skipped) {
            completedRecords.push({ kind: item.moved ? 'move' : 'copy', from: item.source, to: item.destination })
          }
          job.completedItems += 1
        } catch (error) {
          if (isAbortError(error) || signal.aborted) {
            aborted = true
            break
          }
          failed.push({ path: source, error: errorText(error) })
          job.completedItems += 1
        }
      }
    } catch (error) {
      if (writeSuppressed) {
        writeSuppressed = false
        endWrite(writeDirs)
      }
      if (isAbortError(error) || signal.aborted) aborted = true
      else {
        if (mode === 'move') {
          const partialMoved = completedRecords
            .filter((rec) => rec && rec.kind === 'move')
            .map((rec) => ({ from: rec.from, to: rec.to }))
          await onMutated(sources.concat(destination ? [destination] : []), 'paths', {
            moved: partialMoved,
            deleted: [],
          })
        }
        throw error
      }
    } finally {
      if (writeSuppressed) {
        writeSuppressed = false
        endWrite(writeDirs)
      }
    }

    if (aborted || job.cancelRequested) {
      job.status = 'rolling-back'
      job.phase = 'rolling-back'
      job.label = mode === 'move' ? '正在取消移动并还原…' : '正在取消复制并清理…'
      const rollback = { attempted: completedRecords.length, reverted: 0, failed: [] }
      const stillMoved = []
      for (const rec of completedRecords.slice().reverse()) {
        job.currentName = baseNameOf(rec.to)
        try {
          if (rec.kind === 'copy') {
            await safeRemove(rec.to)
          } else {
            await copyTree(rec.to, rec.from, { mode: 'move', conflict: 'overwrite' })
          }
          rollback.reverted += 1
        } catch (error) {
          rollback.failed.push({ path: rec.to, error: errorText(error) })
          if (rec.kind === 'move') stillMoved.push({ from: rec.from, to: rec.to })
        }
      }
      await onMutated(sources.concat(destination ? [destination] : []), 'paths', { moved: stillMoved, deleted: [] })
      job.rollback = rollback
      job.status = 'cancelled'
      job.phase = 'done'
      job.finishedAt = now()
      job.result = { cancelled: true, mode, destination, done: [], failed, rollback }
      return
    }

    if (completedRecords.length > 0) {
      pushHistory(historyEntry('paste', completedRecords, mode === 'move' ? '移动' : '复制'))
    }
    const touched = sources.concat(
      destination ? [destination] : [],
      done.map((item) => item && item.destination).filter(Boolean),
    )
    const moved = completedRecords
      .filter((rec) => rec && rec.kind === 'move')
      .map((rec) => ({ from: rec.from, to: rec.to }))
    const added = completedRecords.map((rec) => rec && rec.to).filter(Boolean)
    await onMutated(touched, 'paths', { moved, deleted: [], added })
    job.status = 'done'
    job.phase = 'done'
    job.finishedAt = now()
    job.result = { mode, destination, done, failed }
  }

  async function runTrash(job, body) {
    const paths = Array.isArray(body.paths) ? body.paths : body.path ? [body.path] : []
    const signal = job.abortController.signal
    const onProgress = makeProgressCallback(job)

    job.kind = 'trash'
    job.label = '正在删除'
    job.totalItems = paths.length

    const done = []
    const failed = []
    let aborted = false

    try {
      if (paths.length > 0) beforeMutate(paths)
      await scanPaths(job, paths, signal)
      job.phase = 'processing'
      for (const target of paths) {
        if (signal.aborted) {
          aborted = true
          break
        }
        job.currentName = baseNameOf(target)
        try {
          const record = await trash.trash(target, { signal, onProgress })
          done.push(record)
          job.completedItems += 1
        } catch (error) {
          if (isAbortError(error) || signal.aborted) {
            aborted = true
            break
          }
          failed.push({ path: target, error: errorText(error) })
          job.completedItems += 1
        }
      }
    } catch (error) {
      if (isAbortError(error) || signal.aborted) aborted = true
      else {
        const partialDeleted = done.map((item) => item && (item.originalPath || item.path)).filter(Boolean)
        await onMutated(paths, 'all', { moved: [], deleted: partialDeleted })
        throw error
      }
    }

    if (aborted || job.cancelRequested) {
      job.status = 'rolling-back'
      job.phase = 'rolling-back'
      job.label = '正在取消删除并还原…'
      const rollback = { attempted: done.length, reverted: 0, failed: [] }
      const stillDeleted = []
      for (const record of done.slice().reverse()) {
        if (!record || !record.id) continue
        job.currentName = baseNameOf(record.originalPath || record.name)
        try {
          await trash.restore(record.id)
          rollback.reverted += 1
        } catch (error) {
          const orig = record.originalPath || record.path || record.name || record.id
          rollback.failed.push({ path: orig, error: errorText(error) })
          if (record.originalPath || record.path) stillDeleted.push(record.originalPath || record.path)
        }
      }
      await onMutated(paths, 'all', { moved: [], deleted: stillDeleted })
      job.rollback = rollback
      job.status = 'cancelled'
      job.phase = 'done'
      job.finishedAt = now()
      job.result = { cancelled: true, done: [], failed, rollback }
      return
    }

    const steps = done
      .filter((item) => item && item.id)
      .map((item) => ({ kind: 'trash', id: item.id, path: item.originalPath || item.path }))
    if (steps.length > 0) pushHistory(historyEntry('trash', steps, '删除'))
    const deleted = done.map((item) => item && (item.originalPath || item.path)).filter(Boolean)
    await onMutated(paths, 'all', { moved: [], deleted })
    job.status = 'done'
    job.phase = 'done'
    job.finishedAt = now()
    job.result = { done, failed }
  }

  async function runHistory(job, isUndo) {
    const stack = isUndo ? history.undo : history.redo
    const opposite = isUndo ? history.redo : history.undo
    const entry = stack.pop()
    if (!entry) {
      job.status = 'done'
      job.phase = 'done'
      job.finishedAt = now()
      job.result = { ok: false, reason: 'empty' }
      return
    }

    const signal = job.abortController.signal
    const onProgress = makeProgressCallback(job)
    const orderedSteps = isUndo ? entry.steps.slice().reverse() : entry.steps.slice()
    const forward = !isUndo

    job.kind = isUndo ? 'undo' : 'redo'
    job.label = (isUndo ? '正在撤销' : '正在重做') + (entry.label || '操作')
    job.totalItems = orderedSteps.length

    const scanTargets = []
    for (const step of orderedSteps) {
      if (!step) continue
      if (step.kind === 'move' || step.kind === 'copy') {
        if (forward && step._undoTrashId) {
          const p = await trashPayloadPath(step._undoTrashId)
          if (p) scanTargets.push(p)
        } else {
          const srcPath = forward ? step.from : step.to
          const dstPath = forward ? step.to : step.from
          if (step.kind === 'move' && isSameVolumeMove('move', [srcPath], dstPath)) {
            continue
          }
          scanTargets.push(srcPath)
        }
      } else if (step.kind === 'trash') {
        if (forward && step.path) {
          scanTargets.push(step.path)
        } else if (!forward && step.id) {
          const p = await trashPayloadPath(step.id)
          if (p) scanTargets.push(p)
        }
      }
    }

    const completedSteps = []
    const completedOutcomes = []
    const touched = []
    let aborted = false
    let runError = null

    try {
      const preparePaths = collectHistoryPreparePaths(orderedSteps, forward)
      if (preparePaths.length > 0) beforeMutate(preparePaths)
      if (scanTargets.length > 0) await scanPaths(job, scanTargets, signal)
      else {
        job.totalFiles = orderedSteps.length
        job.scanComplete = true
      }
      job.phase = 'processing'
      for (const step of orderedSteps) {
        if (signal.aborted) {
          aborted = true
          break
        }
        job.currentName = baseNameOf(step.to || step.path || step.from || '')
        try {
          const pathOut = await applyStep(step, forward, { signal, onProgress })
          completedSteps.push(step)
          completedOutcomes.push({ step, pathOut })
          if (pathOut) touched.push(pathOut)
          job.completedItems += 1
        } catch (error) {
          if (isAbortError(error) || signal.aborted) {
            aborted = true
            break
          }
          runError = error
          break
        }
      }
    } catch (error) {
      if (isAbortError(error) || signal.aborted) aborted = true
      else runError = error
    }

    if (aborted || job.cancelRequested) {
      job.status = 'rolling-back'
      job.phase = 'rolling-back'
      job.label = isUndo ? '正在取消撤销并恢复…' : '正在取消重做并恢复…'
      const rollback = { attempted: completedSteps.length, reverted: 0, failed: [] }
      const rollbackDetail = { moved: [], deleted: [] }
      for (const outcome of completedOutcomes.slice().reverse()) {
        const step = outcome.step
        job.currentName = baseNameOf(outcome.pathOut || step.from || step.path || step.to || '')
        try {
          const rollbackOpts =
            step && step.kind === 'trash' && !forward && outcome.pathOut ? { overridePath: outcome.pathOut } : {}
          const revertedPath = await applyStep(step, !forward, rollbackOpts)
          if (revertedPath) touched.push(revertedPath)
          rollback.reverted += 1
        } catch (error) {
          rollback.failed.push({
            path: outcome.pathOut || step.to || step.path || step.from || '',
            error: errorText(error),
          })
          recordHistoryStepMutation(step, forward, outcome.pathOut, rollbackDetail)
        }
      }
      // Restore the history entry to its original stack so the user can still retry later.
      stack.push(entry)
      await onMutated(touched, 'all', rollbackDetail)
      job.rollback = rollback
      job.status = 'cancelled'
      job.phase = 'done'
      job.finishedAt = now()
      job.result = { ok: false, cancelled: true, label: entry.label, paths: touched, rollback }
      return
    }

    if (runError) {
      // On an unexpected mid-batch error, roll back what already ran and preserve the history entry.
      const rollbackDetail = { moved: [], deleted: [] }
      for (const outcome of completedOutcomes.slice().reverse()) {
        try {
          const step = outcome.step
          const rollbackOpts =
            step && step.kind === 'trash' && !forward && outcome.pathOut ? { overridePath: outcome.pathOut } : {}
          await applyStep(step, !forward, rollbackOpts)
        } catch {
          recordHistoryStepMutation(outcome.step, forward, outcome.pathOut, rollbackDetail)
        }
      }
      stack.push(entry)
      await onMutated(touched, 'all', rollbackDetail)
      throw runError
    }

    opposite.push(entry)
    const detail = { moved: [], deleted: [], added: [] }
    for (const outcome of completedOutcomes) {
      recordHistoryStepMutation(outcome.step, forward, outcome.pathOut, detail)
    }
    await onMutated(touched, 'all', detail)
    job.status = 'done'
    job.phase = 'done'
    job.finishedAt = now()
    job.result = { ok: true, label: entry.label, paths: touched, moved: detail.moved }
  }

  async function runTrashRestore(job, body) {
    const ids = Array.isArray(body.ids) ? body.ids : body.id ? [body.id] : []
    const cleanIds = ids.map((id) => String(id || '').trim()).filter(Boolean)
    const namesMap = body && body.names && typeof body.names === 'object' ? body.names : null
    const signal = job.abortController.signal
    const onProgress = makeProgressCallback(job)

    job.kind = 'trashRestore'
    job.label = '正在还原文件'
    job.totalItems = cleanIds.length

    const done = []
    const failed = []
    let aborted = false

    try {
      const scanTargets = []
      for (const id of cleanIds) {
        const p = await trashPayloadPath(id)
        if (p) scanTargets.push(p)
      }
      if (scanTargets.length > 0) await scanPaths(job, scanTargets, signal)
      else {
        job.totalFiles = cleanIds.length
        job.scanComplete = true
      }
      job.phase = 'processing'

      for (const id of cleanIds) {
        if (signal.aborted) {
          aborted = true
          break
        }
        const payloadPath = namesMap && namesMap[id] ? '' : await trashPayloadPath(id)
        job.currentName = (namesMap && namesMap[id]) || baseNameOf(payloadPath) || id
        try {
          const res = await trash.restore(id, { signal, onProgress })
          done.push(Object.assign({ id }, res))
          job.completedItems += 1
        } catch (error) {
          if (isAbortError(error) || signal.aborted) {
            aborted = true
            break
          }
          failed.push({ id, error: errorText(error) })
          job.completedItems += 1
        }
      }
    } catch (error) {
      if (isAbortError(error) || signal.aborted) aborted = true
      else throw error
    }

    if (aborted || job.cancelRequested) {
      job.status = 'rolling-back'
      job.phase = 'rolling-back'
      job.label = '正在取消还原并放回回收站…'
      const rollback = { attempted: done.length, reverted: 0, failed: [] }
      for (const item of done.slice().reverse()) {
        if (!item || !item.destination) continue
        job.currentName = baseNameOf(item.destination)
        try {
          await trash.trash(item.destination)
          rollback.reverted += 1
        } catch (error) {
          rollback.failed.push({ path: item.destination, error: errorText(error) })
        }
      }
      job.rollback = rollback
      job.status = 'cancelled'
      job.phase = 'done'
      job.finishedAt = now()
      job.result = { cancelled: true, done: [], failed, rollback }
      await onMutated(done.map((item) => item.destination).filter(Boolean), 'all', {
        moved: [],
        deleted: [],
        added: [],
      })
      return
    }

    const restoredPaths = done.map((item) => item && item.destination).filter(Boolean)
    await onMutated(restoredPaths, 'all', { moved: [], deleted: [], added: restoredPaths })
    job.status = 'done'
    job.phase = 'done'
    job.finishedAt = now()
    job.result = { done, failed }
  }

  async function runTrashDelete(job, body) {
    const ids = Array.isArray(body.ids) ? body.ids : body.id ? [body.id] : []
    const cleanIds = ids.map((id) => String(id || '').trim()).filter(Boolean)
    const namesMap = body && body.names && typeof body.names === 'object' ? body.names : null

    job.kind = 'trashDelete'
    job.label = '正在删除回收站项目'
    job.cancellable = false
    job.totalItems = cleanIds.length
    job.scanComplete = true
    job.phase = 'processing'

    const done = []
    const failed = []

    for (const id of cleanIds) {
      const payloadPath = namesMap && namesMap[id] ? '' : await trashPayloadPath(id)
      job.currentName = (namesMap && namesMap[id]) || baseNameOf(payloadPath) || id
      try {
        const res = await trash.remove([id])
        const doneItems = Array.isArray(res && res.done) ? res.done : []
        const failedItems = Array.isArray(res && res.failed) ? res.failed : []
        done.push(...doneItems)
        failed.push(...failedItems)
      } catch (error) {
        failed.push({ id, message: errorText(error) })
      }
      job.completedItems += 1
    }

    job.status = 'done'
    job.phase = 'done'
    job.finishedAt = now()
    job.result = { done, failed }
  }

  async function runTrashEmpty(job) {
    job.kind = 'trashEmpty'
    job.label = '正在清空回收站'
    job.cancellable = false

    const listing = await trash.list()
    const entries = Array.isArray(listing && listing.entries) ? listing.entries : []
    job.totalItems = entries.length
    job.scanComplete = true
    job.phase = 'processing'

    for (const entry of entries) {
      const entryId = entry && entry.id ? String(entry.id) : ''
      job.currentName = (entry && entry.name) || entryId || ''
      if (trash.root && entryId) {
        await safeRemove(path.join(trash.root, entryId)).catch(() => {})
      }
      job.completedItems += 1
    }
    await trash.empty()

    job.status = 'done'
    job.phase = 'done'
    job.finishedAt = now()
    job.result = { cleared: entries.length }
  }

  async function runCompress(job, body) {
    const sources = Array.isArray(body.sources) ? body.sources : body.paths ? body.paths : body.path ? [body.path] : []
    const destDir = String(body.destDir || (sources[0] ? path.dirname(path.resolve(String(sources[0]))) : ''))
    const signal = job.abortController.signal

    job.kind = 'compress'
    job.label = '正在压缩为 ZIP'
    job.totalItems = sources.length

    let writeSuppressed = false
    let res = null
    let aborted = false
    try {
      if (destDir) {
        beginWrite([destDir])
        writeSuppressed = true
      }
      await scanPaths(job, sources, signal)
      job.phase = 'processing'
      job.currentName = baseNameOf(sources[0] || '')
      res = await archiveFn(sources[0] || '', {
        op: 'compress',
        sources,
        destDir,
        name: body.name,
        signal,
      })
      job.completedItems = sources.length
      job.completedFiles = job.totalFiles
      job.completedBytes = job.totalBytes
    } catch (error) {
      if (isAbortError(error) || signal.aborted) aborted = true
      else throw error
    } finally {
      if (writeSuppressed) {
        writeSuppressed = false
        endWrite([destDir])
      }
    }

    if (aborted || job.cancelRequested) {
      job.status = 'cancelled'
      job.phase = 'done'
      job.finishedAt = now()
      job.result = { cancelled: true }
      return
    }

    if (res && res.path) {
      pushHistory(historyEntry('compress', [{ kind: 'created', path: res.path }], '压缩'))
      await onMutated([destDir, res.path].filter(Boolean), 'paths', { moved: [], deleted: [], added: [res.path] })
    }
    job.status = 'done'
    job.phase = 'done'
    job.finishedAt = now()
    job.result = res
  }

  async function runExtract(job, body) {
    const archivePath = String(body.path || '')
    const mode = body.mode === 'here' ? 'here' : 'folder'
    const destDir = String(body.destDir || (archivePath ? path.dirname(path.resolve(archivePath)) : ''))
    const conflict = body.conflict
    const signal = job.abortController.signal

    job.kind = 'extract'
    job.label = '正在解压'
    job.totalItems = 1
    job.totalFiles = 1
    job.scanComplete = true
    job.phase = 'processing'
    job.currentName = baseNameOf(archivePath)

    let writeSuppressed = false
    let res = null
    let aborted = false
    try {
      if (destDir) {
        beginWrite([destDir])
        writeSuppressed = true
      }
      res = await archiveFn(archivePath, { op: 'extract', mode, destDir, conflict, signal })
      job.completedItems = 1
      job.completedFiles = 1
    } catch (error) {
      if (isAbortError(error) || signal.aborted) aborted = true
      else throw error
    } finally {
      if (writeSuppressed) {
        writeSuppressed = false
        endWrite([destDir])
      }
    }

    if (aborted || job.cancelRequested) {
      job.status = 'cancelled'
      job.phase = 'done'
      job.finishedAt = now()
      job.result = { cancelled: true }
      return
    }

    const createdPaths = Array.isArray(res && res.createdPaths) ? res.createdPaths.filter(Boolean) : []
    if (createdPaths.length > 0) {
      pushHistory(
        historyEntry(
          'extract',
          createdPaths.map((p) => ({ kind: 'created', path: p })),
          '解压',
        ),
      )
      await onMutated([destDir, ...createdPaths].filter(Boolean), 'paths', {
        moved: [],
        deleted: [],
        added: createdPaths,
      })
    }
    job.status = 'done'
    job.phase = 'done'
    job.finishedAt = now()
    job.result = res
  }

  async function runDuplicate(job, body) {
    const paths = Array.isArray(body.paths) ? body.paths : body.path ? [body.path] : []
    const signal = job.abortController.signal
    const onProgress = makeProgressCallback(job)

    job.kind = 'duplicate'
    job.label = '正在创建副本'
    job.totalItems = paths.length

    const done = []
    const failed = []
    const completedRecords = []
    const writeDirs = Array.from(new Set(paths.map((p) => path.dirname(path.resolve(String(p || '')))).filter(Boolean)))
    let writeSuppressed = false
    let aborted = false

    try {
      if (writeDirs.length > 0) {
        beginWrite(writeDirs)
        writeSuppressed = true
      }
      await scanPaths(job, paths, signal)
      job.phase = 'processing'
      for (const src of paths) {
        if (signal.aborted) {
          aborted = true
          break
        }
        job.currentName = baseNameOf(src)
        try {
          const targetPath = await uniqueDuplicatePath(src)
          const item = await copyTree(src, targetPath, { mode: 'copy', conflict: 'rename', signal, onProgress })
          done.push(item)
          if (item && item.destination && item.source && !item.skipped) {
            completedRecords.push({ kind: 'copy', from: item.source, to: item.destination })
          }
          job.completedItems += 1
        } catch (error) {
          if (isAbortError(error) || signal.aborted) {
            aborted = true
            break
          }
          failed.push({ path: src, error: errorText(error) })
          job.completedItems += 1
        }
      }
    } catch (error) {
      if (isAbortError(error) || signal.aborted) aborted = true
      else throw error
    } finally {
      if (writeSuppressed) {
        writeSuppressed = false
        endWrite(writeDirs)
      }
    }

    if (aborted || job.cancelRequested) {
      job.status = 'rolling-back'
      job.phase = 'rolling-back'
      job.label = '正在取消创建副本并清理…'
      const rollback = { attempted: completedRecords.length, reverted: 0, failed: [] }
      for (const rec of completedRecords.slice().reverse()) {
        try {
          await safeRemove(rec.to)
          rollback.reverted += 1
        } catch (error) {
          rollback.failed.push({ path: rec.to, error: errorText(error) })
        }
      }
      await onMutated(writeDirs, 'paths', { moved: [], deleted: [] })
      job.rollback = rollback
      job.status = 'cancelled'
      job.phase = 'done'
      job.finishedAt = now()
      job.result = { cancelled: true, done: [], failed, rollback }
      return
    }

    const createdPaths = completedRecords.map((rec) => rec.to).filter(Boolean)
    if (completedRecords.length > 0) {
      pushHistory(historyEntry('duplicate', completedRecords, '创建副本'))
    }
    await onMutated(writeDirs.concat(createdPaths), 'paths', { moved: [], deleted: [], added: createdPaths })
    job.status = 'done'
    job.phase = 'done'
    job.finishedAt = now()
    job.result = { done, createdPaths, failed }
  }

  async function runGroupIntoFolder(job, body) {
    const paths = Array.isArray(body.paths) ? body.paths.filter(Boolean) : []
    const dir = String(body.dir || (paths[0] ? path.dirname(path.resolve(String(paths[0]))) : ''))
    const signal = job.abortController.signal
    const onProgress = makeProgressCallback(job)

    job.kind = 'groupIntoFolder'
    job.label = '正在新建文件夹并移入'
    job.totalItems = paths.length

    if (!dir) throw new Error('缺少目标目录')
    const folderPath = await uniqueFolderPath(dir, body.name || '新建文件夹')
    const completedMoves = []
    const failed = []
    let folderCreated = false
    let writeSuppressed = false
    let aborted = false
    let mutatedBeforeThrow = false

    try {
      if (paths.length > 0) {
        beforeMutate(paths)
        mutatedBeforeThrow = true
      }
      beginWrite([dir, folderPath])
      writeSuppressed = true
      await ensureDirectory(folderPath)
      folderCreated = true
      job.totalFiles = Math.max(1, paths.length)
      job.scanComplete = true
      job.phase = 'processing'

      for (const src of paths) {
        if (signal.aborted) {
          aborted = true
          break
        }
        job.currentName = baseNameOf(src)
        try {
          const item = await copyTree(src, folderPath, { mode: 'move', conflict: 'rename', signal, onProgress })
          if (item && item.destination && item.source && !item.skipped) {
            completedMoves.push({ kind: 'move', from: item.source, to: item.destination })
          }
          job.completedItems += 1
        } catch (error) {
          if (isAbortError(error) || signal.aborted) {
            aborted = true
            break
          }
          failed.push({ path: src, error: errorText(error) })
          job.completedItems += 1
        }
      }
    } catch (error) {
      if (isAbortError(error) || signal.aborted) aborted = true
      else {
        if (writeSuppressed) {
          writeSuppressed = false
          endWrite([dir, folderPath])
        }
        if (mutatedBeforeThrow) {
          await onMutated([dir, folderPath], 'paths', { moved: [], deleted: [], added: [] })
        }
        throw error
      }
    } finally {
      if (writeSuppressed) {
        writeSuppressed = false
        endWrite([dir, folderPath])
      }
    }

    if (aborted || job.cancelRequested) {
      job.status = 'rolling-back'
      job.phase = 'rolling-back'
      job.label = '正在取消并还原…'
      const rollback = { attempted: completedMoves.length, reverted: 0, failed: [] }
      for (const rec of completedMoves.slice().reverse()) {
        try {
          await copyTree(rec.to, rec.from, { mode: 'move', conflict: 'overwrite' })
          rollback.reverted += 1
        } catch (error) {
          rollback.failed.push({ path: rec.to, error: errorText(error) })
        }
      }
      if (folderCreated && rollback.failed.length === 0) {
        await safeRemove(folderPath).catch(() => {})
      }
      await onMutated([dir, folderPath], 'paths', { moved: [], deleted: [] })
      job.rollback = rollback
      job.status = 'cancelled'
      job.phase = 'done'
      job.finishedAt = now()
      job.result = { cancelled: true, rollback }
      return
    }

    const historySteps = [{ kind: 'mkdir', path: folderPath }, ...completedMoves]
    pushHistory(historyEntry('groupIntoFolder', historySteps, '新建文件夹并移入'))
    const moved = completedMoves.map((rec) => ({ from: rec.from, to: rec.to }))
    await onMutated([dir, folderPath].concat(paths), 'paths', { moved, deleted: [], added: [folderPath] })
    job.status = 'done'
    job.phase = 'done'
    job.finishedAt = now()
    job.result = { folderPath, folderName: path.basename(folderPath), moved, failed }
  }

  async function runBatchRename(job, body) {
    const items = Array.isArray(body.items) ? body.items : Array.isArray(body.pairs) ? body.pairs : []
    job.kind = 'batchRename'
    job.label = '正在批量重命名'
    job.cancellable = false
    job.totalItems = items.length
    job.totalFiles = items.length
    job.scanComplete = true
    job.phase = 'processing'

    const sources = items.map((item) => item && item.from).filter(Boolean)
    const dirs = Array.from(new Set(sources.map((p) => path.dirname(path.resolve(String(p))))))
    if (sources.length > 0) beforeMutate(sources)
    if (dirs.length > 0) beginWrite(dirs)
    let res = null
    try {
      res = await batchRenamePairs(items)
    } catch (error) {
      if (dirs.length > 0) endWrite(dirs)
      if (sources.length > 0) await onMutated(dirs.concat(sources), 'paths', { moved: [], deleted: [], added: [] })
      throw error
    }
    if (dirs.length > 0) endWrite(dirs)
    const renamed = Array.isArray(res && res.renamed) ? res.renamed : []
    if (renamed.length > 0) {
      pushHistory(historyEntry('batchRename', [{ kind: 'batchRename', pairs: renamed }], '批量重命名'))
      await onMutated(
        dirs.concat(
          renamed.map((r) => r.from),
          renamed.map((r) => r.to),
        ),
        'paths',
        { moved: renamed, deleted: [], added: [] },
      )
    } else if (sources.length > 0) {
      await onMutated(dirs.concat(sources), 'paths', { moved: [], deleted: [], added: [] })
    }
    job.completedItems = renamed.length
    job.completedFiles = renamed.length
    job.status = 'done'
    job.phase = 'done'
    job.finishedAt = now()
    job.result = { renamed }
  }

  async function executeJob(job, body) {
    try {
      const kind = String((body && body.kind) || '')
      if (kind === 'paste') await runPaste(job, body)
      else if (kind === 'trash') await runTrash(job, body)
      else if (kind === 'undo') await enqueueHistoryTask(() => runHistory(job, true))
      else if (kind === 'redo') await enqueueHistoryTask(() => runHistory(job, false))
      else if (kind === 'trashRestore') await runTrashRestore(job, body)
      else if (kind === 'trashDelete') await runTrashDelete(job, body)
      else if (kind === 'trashEmpty') await runTrashEmpty(job)
      else if (kind === 'compress') await runCompress(job, body)
      else if (kind === 'extract') await runExtract(job, body)
      else if (kind === 'duplicate') await runDuplicate(job, body)
      else if (kind === 'groupIntoFolder') await runGroupIntoFolder(job, body)
      else if (kind === 'batchRename') await runBatchRename(job, body)
      else throw new Error('未知的文件任务类型: ' + kind)
    } catch (error) {
      job.status = 'error'
      job.phase = 'done'
      job.error = errorText(error)
      job.finishedAt = now()
    } finally {
      pruneOldJobs(job.jobId)
    }
  }

  function start(body) {
    const source = body && typeof body === 'object' ? body : {}
    const rawKind = String(source.kind || '')
    const allowed = new Set([
      'paste',
      'trash',
      'undo',
      'redo',
      'trashRestore',
      'trashDelete',
      'trashEmpty',
      'compress',
      'extract',
      'duplicate',
      'groupIntoFolder',
      'batchRename',
    ])
    if (!allowed.has(rawKind)) throw new Error('不支持的文件任务类型: ' + rawKind)
    const jobId = 'fop-' + randomUUID()
    const mode = source.mode === 'move' || source.mode === 'cut' ? 'move' : 'copy'
    const initialKind = rawKind === 'paste' ? mode : rawKind
    const initialLabel =
      initialKind === 'move'
        ? '正在移动'
        : initialKind === 'copy'
          ? '正在复制'
          : initialKind === 'trash'
            ? '正在删除'
            : initialKind === 'undo'
              ? '正在撤销'
              : initialKind === 'redo'
                ? '正在重做'
                : initialKind === 'trashDelete'
                  ? '正在删除回收站项目'
                  : initialKind === 'trashEmpty'
                    ? '正在清空回收站'
                    : initialKind === 'compress'
                      ? '正在压缩为 ZIP'
                      : initialKind === 'extract'
                        ? '正在解压'
                        : initialKind === 'duplicate'
                          ? '正在创建副本'
                          : initialKind === 'groupIntoFolder'
                            ? '正在新建文件夹并移入'
                            : initialKind === 'batchRename'
                              ? '正在批量重命名'
                              : '正在还原文件'
    const job = {
      jobId,
      kind: initialKind,
      label: initialLabel,
      status: 'running',
      phase: 'scanning',
      totalItems: 0,
      completedItems: 0,
      totalFiles: 0,
      completedFiles: 0,
      totalBytes: 0,
      completedBytes: 0,
      scanComplete: false,
      currentName: '',
      cancellable: rawKind !== 'trashDelete' && rawKind !== 'trashEmpty' && rawKind !== 'batchRename',
      startedAt: now(),
      finishedAt: 0,
      result: null,
      rollback: null,
      error: null,
      cancelRequested: false,
      abortController: new AbortController(),
    }
    jobs.set(jobId, job)
    const runPromise = Promise.resolve().then(() => executeJob(job, source))
    promises.set(jobId, runPromise)
    return snapshot(job)
  }

  function status(jobId) {
    if (jobId) {
      const job = jobs.get(String(jobId))
      return job ? snapshot(job) : null
    }
    const list = []
    for (const job of jobs.values()) list.push(snapshot(job))
    return { jobs: list }
  }

  function cancel(jobId) {
    const job = jobs.get(String(jobId || ''))
    if (!job) return { ok: false, reason: 'not-found' }
    if (job.status === 'done' || job.status === 'cancelled' || job.status === 'error') {
      return { ok: true, job: snapshot(job) }
    }
    job.cancelRequested = true
    if (job.status === 'running') job.status = 'cancelling'
    try {
      job.abortController.abort()
    } catch {
      /* AbortController already aborted. */
    }
    return { ok: true, job: snapshot(job) }
  }

  async function waitFor(jobId) {
    const p = promises.get(String(jobId || ''))
    if (p) await p
    return status(jobId)
  }

  function dispose() {
    for (const job of jobs.values()) {
      if (job.status === 'running' || job.status === 'cancelling') {
        job.cancelRequested = true
        try {
          job.abortController.abort()
        } catch {
          /* Ignore. */
        }
      }
    }
  }

  return { start, status, cancel, waitFor, dispose }
}

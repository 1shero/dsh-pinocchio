/**
 * Cancellable async folder/selection size & item-count scanner for Properties Pro.
 *
 * Immediately stats the requested top-level paths (`entriesMeta`) and launches
 * a bounded background walk backed by an `AbortController` so closing the
 * properties dialog cancels the walk instantly.
 */
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { isAbortError, rawFsp as fsp } from './raw-fs.js'

const MAX_FINISHED_JOBS = 24
const FINISHED_JOB_TTL_MS = 2 * 60 * 1000
const DEFAULT_MAX_MS = 25000
const DEFAULT_MAX_ENTRIES = 500000

export function createFolderStatsManager(deps = {}) {
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now()
  const maxMs = Number.isFinite(Number(deps.maxMs)) ? Math.max(50, Number(deps.maxMs)) : DEFAULT_MAX_MS
  const maxEntries = Number.isFinite(Number(deps.maxEntries))
    ? Math.max(10, Number(deps.maxEntries))
    : DEFAULT_MAX_ENTRIES
  const jobs = new Map()
  const promises = new Map()

  function snapshot(job) {
    if (!job) return null
    return {
      jobId: job.jobId,
      status: job.status,
      done: job.done,
      truncated: job.truncated,
      bytes: job.bytes,
      files: job.files,
      dirs: job.dirs,
      entriesMeta: job.entriesMeta,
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

  async function runJob(job, paths) {
    const signal = job.abortController.signal
    const startedAt = now()
    let visited = 0

    async function walk(entryPath, isTopLevel) {
      if (signal.aborted) return
      if (visited >= maxEntries || now() - startedAt > maxMs) {
        job.truncated = true
        return
      }
      let stat
      try {
        stat = await fsp.lstat(entryPath)
      } catch {
        return
      }
      visited += 1
      const isDir = !stat.isSymbolicLink() && stat.isDirectory()
      if (!isDir) {
        job.files += 1
        job.bytes += Number(stat.size) || 0
        return
      }
      if (!isTopLevel) job.dirs += 1
      let dirents
      try {
        dirents = await fsp.readdir(entryPath, { withFileTypes: true })
      } catch {
        return
      }
      for (const dirent of dirents) {
        if (signal.aborted) return
        if (visited >= maxEntries || now() - startedAt > maxMs) {
          job.truncated = true
          return
        }
        await walk(path.join(entryPath, dirent.name), false)
      }
    }

    try {
      for (const p of paths) {
        if (signal.aborted) break
        await walk(p, true)
        if (job.truncated) break
      }
      if (signal.aborted) {
        job.status = 'cancelled'
      } else {
        job.status = 'done'
      }
      job.done = true
      job.finishedAt = now()
    } catch (error) {
      if (isAbortError(error) || signal.aborted) {
        job.status = 'cancelled'
      } else {
        job.status = 'error'
        job.error = String((error && error.message) || error || '统计失败')
      }
      job.done = true
      job.finishedAt = now()
    } finally {
      pruneOldJobs(job.jobId)
    }
  }

  async function start(rawPaths) {
    const list = (Array.isArray(rawPaths) ? rawPaths : rawPaths ? [rawPaths] : [])
      .map((p) => String(p || '').trim())
      .filter(Boolean)
      .map((p) => path.resolve(p))
    const entriesMeta = []
    let hasDir = false
    for (const p of list) {
      try {
        const stat = await fsp.lstat(p)
        const isDir = !stat.isSymbolicLink() && stat.isDirectory()
        if (isDir) hasDir = true
        entriesMeta.push({
          path: p,
          name: path.basename(p) || p,
          dir: isDir,
          isSymlink: stat.isSymbolicLink(),
          size: isDir ? 0 : Number(stat.size) || 0,
          mtime: Number(stat.mtimeMs) || 0,
          birthtime: Number(stat.birthtimeMs) || 0,
        })
      } catch {
        // Skip vanished path.
      }
    }

    const jobId = 'fst-' + randomUUID()
    const job = {
      jobId,
      status: hasDir ? 'running' : 'done',
      done: !hasDir,
      truncated: false,
      bytes: hasDir ? 0 : entriesMeta.reduce((acc, item) => acc + (Number(item.size) || 0), 0),
      files: hasDir ? 0 : entriesMeta.length,
      dirs: entriesMeta.filter((item) => item.dir).length,
      entriesMeta,
      error: null,
      finishedAt: hasDir ? 0 : now(),
      abortController: new AbortController(),
    }
    jobs.set(jobId, job)
    if (hasDir) {
      // Count top-level dirs in `dirs` only when multi-select includes folders;
      // for a single folder, `dirs` represents subfolders inside it.
      job.dirs = list.length > 1 ? entriesMeta.filter((item) => item.dir).length : 0
      const p = Promise.resolve().then(() => runJob(job, list))
      promises.set(jobId, p)
    } else {
      pruneOldJobs(jobId)
    }
    return snapshot(job)
  }

  function status(jobId) {
    const job = jobs.get(String(jobId || ''))
    return job ? snapshot(job) : null
  }

  function cancel(jobId) {
    const job = jobs.get(String(jobId || ''))
    if (!job) return { ok: false, reason: 'not-found' }
    if (!job.done) {
      try {
        job.abortController.abort()
      } catch {
        /* ignore */
      }
      job.status = 'cancelled'
      job.done = true
      job.finishedAt = now()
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
      if (!job.done) {
        try {
          job.abortController.abort()
        } catch {
          /* ignore */
        }
        job.status = 'cancelled'
        job.done = true
      }
    }
    jobs.clear()
    promises.clear()
  }

  return { start, status, cancel, waitFor, dispose }
}

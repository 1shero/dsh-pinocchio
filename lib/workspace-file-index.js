/**
 * Bounded workspace file index (M9.3 backend).
 *
 * Only this module touches the filesystem for workspace statistics. It keeps a
 * per-workspace cache of the recursive regular-file count and the newest files,
 * excludes the noise directories the plan names, never follows symlinks, and
 * serializes actual directory scans through a small shared semaphore so 50+
 * workspaces cannot flood the Host with parallel walks.
 *
 * The cache is deliberately stale-while-revalidate: a card request can render
 * the last known files immediately while a background refresh catches up with
 * external changes. Plugin file mutations call `invalidate()` so the next
 * request sees their own changes first.
 */
import path from 'node:path'
import { rawFs, rawFsp as fsp } from './raw-fs.js'
import { rankCardFiles, DEFAULT_CARD_FILE_LIMIT, MAX_CARD_FILE_LIMIT } from './workspace-metrics.js'

const { readFileSync, writeFileSync, renameSync, mkdirSync } = rawFs

/** Directory names never descended into while counting workspace files. */
export const DEFAULT_EXCLUDED_DIRS = Object.freeze([
  '.git',
  '.hg',
  '.svn',
  'node_modules',
  '.cache',
  'cache',
  'Cache',
  '.npm',
  '.pnpm-store',
  '.yarn',
  '.turbo',
  '.next',
  '.nuxt',
  '.parcel-cache',
  '.pytest_cache',
  '__pycache__',
  '.venv',
  'venv',
  '.trash',
  '.dsh-trash',
  '$RECYCLE.BIN',
  'System Volume Information',
])

export const DEFAULT_FILE_TTL_MS = 10000
export const DEFAULT_SCAN_CONCURRENCY = 3
export const DEFAULT_MAX_KEEP_FILES = 32
export const DEFAULT_MAX_FILES = 200000
export const DEFAULT_CACHE_WRITE_MS = 5000
const ERROR_RETRY_MS = 2000

function pathKey(value) {
  let key = String(value == null ? '' : value)
    .trim()
    .replace(/\\/g, '/')
  if (!key) return ''
  key = key.replace(/\/+/g, '/')
  while (key.length > 1 && key.endsWith('/')) key = key.slice(0, -1)
  return key.toLowerCase()
}

function isSameOrInside(rootKey, targetKey) {
  if (!rootKey || !targetKey) return false
  if (rootKey === targetKey) return true
  return targetKey.startsWith(rootKey + '/')
}

function positiveInteger(value, fallback, max = Number.MAX_SAFE_INTEGER) {
  const number = Number(value)
  if (!Number.isFinite(number) || number < 1) return fallback
  return Math.min(max, Math.floor(number))
}

/**
 * Create a FIFO semaphore. The returned function runs one task at a time per
 * slot; rejected tasks release their slot.
 * @param {number} limit - concurrent tasks, at least 1.
 * @returns {(task: () => Promise<unknown>) => Promise<unknown>}
 */
export function createSemaphore(limit) {
  const max = positiveInteger(limit, 1)
  let active = 0
  const queue = []
  function pump() {
    while (active < max && queue.length > 0) {
      const job = queue.shift()
      active += 1
      Promise.resolve()
        .then(job.task)
        .then(job.resolve, job.reject)
        .finally(() => {
          active -= 1
          pump()
        })
    }
  }
  return function run(task) {
    return new Promise((resolve, reject) => {
      queue.push({ task, resolve, reject })
      pump()
    })
  }
}

function delay(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, Math.max(1, ms))
    if (timer.unref) timer.unref()
  })
}

function pendingResult() {
  return {
    ready: false,
    stale: false,
    fileCount: null,
    files: [],
    lastMtime: null,
    scannedAt: null,
    truncated: false,
    error: null,
  }
}

function insertNewest(list, file, limit) {
  if (limit <= 0) return
  const last = list[list.length - 1]
  if (list.length >= limit && last && file.mtime < last.mtime) return
  let index = list.length
  while (index > 0) {
    const previous = list[index - 1]
    if (previous.mtime > file.mtime) break
    if (previous.mtime === file.mtime && previous.name.localeCompare(file.name, 'zh') <= 0) break
    index -= 1
  }
  list.splice(index, 0, file)
  if (list.length > limit) list.length = limit
}

/**
 * Create a workspace file index.
 *
 * @param {object} [options]
 * @param {object} [options.fs] - `node:fs/promises` compatible adapter (tests).
 * @param {object} [options.path] - `node:path` compatible module (tests).
 * @param {() => number} [options.now]
 * @param {number} [options.ttlMs]
 * @param {number} [options.concurrency]
 * @param {number} [options.maxKeep]
 * @param {number} [options.maxFiles]
 * @param {Iterable<string>} [options.excludedDirs]
 * @param {string} [options.cachePath] - optional JSON snapshot on disk
 * @param {number} [options.cacheWriteMs] - debounce for the snapshot
 * @returns {object} index API.
 */
export function createWorkspaceFileIndex(options = {}) {
  const fs = options.fs || fsp
  const pathModule = options.path || path
  const now = typeof options.now === 'function' ? options.now : Date.now
  const ttlMs = positiveInteger(options.ttlMs, DEFAULT_FILE_TTL_MS)
  const maxKeep = positiveInteger(options.maxKeep, DEFAULT_MAX_KEEP_FILES)
  const maxFiles = positiveInteger(options.maxFiles, DEFAULT_MAX_FILES)
  const maxDepth = positiveInteger(options.maxDepth, 64)
  const cachePath = typeof options.cachePath === 'string' && options.cachePath ? options.cachePath : ''
  const cacheWriteMs = positiveInteger(options.cacheWriteMs, DEFAULT_CACHE_WRITE_MS, 60000)
  const excluded = new Set(
    Array.from(options.excludedDirs || DEFAULT_EXCLUDED_DIRS, (name) => String(name).toLowerCase()),
  )
  const runScan = createSemaphore(positiveInteger(options.concurrency, DEFAULT_SCAN_CONCURRENCY, 4))
  const entries = new Map()
  let persistTimer = 0
  let persistDirty = false

  function restoreCache() {
    if (!cachePath) return
    try {
      const raw = JSON.parse(readFileSync(cachePath, 'utf8'))
      const list = raw && Array.isArray(raw.entries) ? raw.entries : []
      for (const item of list.slice(0, 2000)) {
        if (!item || typeof item.root !== 'string' || !item.value) continue
        const key = pathKey(item.root)
        if (!key || !item.value || !Number.isFinite(Number(item.value.fileCount))) continue
        entries.set(key, {
          root: item.root,
          key,
          value: {
            fileCount: Math.max(0, Math.floor(Number(item.value.fileCount))),
            lastMtime: Number.isFinite(Number(item.value.lastMtime)) ? Number(item.value.lastMtime) : 0,
            files: Array.isArray(item.value.files) ? item.value.files.slice(0, maxKeep) : [],
            truncated: item.value.truncated === true,
            scannedAt: Number.isFinite(Number(item.value.scannedAt)) ? Number(item.value.scannedAt) : 0,
          },
          error: null,
          at: Number.isFinite(Number(item.at)) ? Number(item.at) : 0,
          scanPromise: null,
          controller: null,
        })
      }
    } catch {
      // Missing/corrupt cache is just a cold start.
    }
  }

  function persistNow() {
    if (!cachePath || !persistDirty) return
    persistDirty = false
    try {
      const list = []
      for (const entry of entries.values()) {
        if (!entry.value) continue
        list.push({
          root: entry.root,
          at: entry.at,
          value: {
            fileCount: entry.value.fileCount,
            lastMtime: entry.value.lastMtime,
            files: entry.value.files,
            truncated: entry.value.truncated,
            scannedAt: entry.value.scannedAt,
          },
        })
        if (list.length >= 2000) break
      }
      const directory = pathModule.dirname(cachePath)
      try {
        mkdirSync(directory, { recursive: true })
      } catch {
        /* best effort */
      }
      writeSeq += 1
      const temp = `${cachePath}.${process.pid}.${writeSeq}.tmp`
      writeFileSync(temp, JSON.stringify({ version: 1, savedAt: now(), entries: list }), 'utf8')
      renameSync(temp, cachePath)
    } catch {
      // Persistence must never break a scan.
    }
  }

  let disposed = false
  let writeSeq = 0

  function schedulePersist() {
    if (disposed || !cachePath) return
    persistDirty = true
    if (persistTimer) return
    persistTimer = setTimeout(() => {
      persistTimer = 0
      persistNow()
    }, cacheWriteMs)
    if (persistTimer.unref) persistTimer.unref()
  }

  restoreCache()

  async function scan(root, signal) {
    let fileCount = 0
    let lastMtime = 0
    let truncated = false
    const newest = []

    function throwIfAborted() {
      if (signal && signal.aborted) {
        const error = new Error('workspace file scan aborted')
        error.name = 'AbortError'
        throw error
      }
    }

    async function visit(directory, depth) {
      throwIfAborted()
      if (depth > maxDepth) return
      let dirents
      try {
        dirents = await fs.readdir(directory, { withFileTypes: true })
      } catch (error) {
        // An unreadable subdirectory contributes no files; an unreadable root
        // is a real failure the caller may display.
        if (depth === 0) throw error
        return
      }
      for (const dirent of dirents) {
        throwIfAborted()
        if (!dirent || typeof dirent.name !== 'string') continue
        // Symlinks (and Windows junctions) are never followed.
        if (typeof dirent.isSymbolicLink === 'function' && dirent.isSymbolicLink()) continue
        const full = pathModule.join(directory, dirent.name)
        if (typeof dirent.isDirectory === 'function' && dirent.isDirectory()) {
          if (excluded.has(dirent.name.toLowerCase())) continue
          await visit(full, depth + 1)
          if (truncated) return
          continue
        }
        if (typeof dirent.isFile === 'function' && dirent.isFile()) {
          let stat
          try {
            stat = await fs.stat(full)
          } catch {
            continue
          }
          if (!stat || (typeof stat.isFile === 'function' && !stat.isFile())) continue
          fileCount += 1
          if (fileCount > maxFiles) {
            truncated = true
            fileCount = maxFiles
            return
          }
          const mtime = Number(stat.mtimeMs)
          const size = Number(stat.size)
          const entry = {
            path: full,
            name: dirent.name,
            mtime: Number.isFinite(mtime) && mtime > 0 ? mtime : 0,
            size: Number.isFinite(size) && size > 0 ? size : 0,
          }
          if (entry.mtime > lastMtime) lastMtime = entry.mtime
          insertNewest(newest, entry, maxKeep)
        }
      }
    }

    await visit(root, 0)
    return {
      fileCount,
      lastMtime,
      files: newest,
      truncated,
      scannedAt: now(),
    }
  }

  function readyResult(entry, stale) {
    return {
      ready: true,
      stale,
      fileCount: entry.value.fileCount,
      files: entry.value.files.slice(0, maxKeep),
      lastMtime: entry.value.lastMtime,
      scannedAt: entry.value.scannedAt,
      truncated: entry.value.truncated,
      error: null,
    }
  }

  function errorResult(message) {
    return {
      ready: false,
      stale: false,
      fileCount: null,
      files: [],
      lastMtime: null,
      scannedAt: null,
      truncated: false,
      error: message,
    }
  }

  function start(entry) {
    if (entry.scanPromise) return entry.scanPromise
    const controller = typeof AbortController === 'function' ? new AbortController() : null
    entry.controller = controller
    entry.scanPromise = runScan(() => scan(entry.root, controller ? controller.signal : null))
      .then((value) => {
        entry.value = value
        entry.at = now()
        entry.error = null
        schedulePersist()
        return value
      })
      .catch((error) => {
        if (error && error.name === 'AbortError') return null
        entry.at = now()
        entry.error = String((error && error.message) || error).slice(0, 200)
        return null
      })
      .finally(() => {
        entry.scanPromise = null
        entry.controller = null
      })
    return entry.scanPromise
  }

  async function waitFor(entry, waitMs) {
    const timeout = Number(waitMs)
    if (!Number.isFinite(timeout) || timeout <= 0) return pendingResult()
    const racing = entry.scanPromise || start(entry)
    await Promise.race([racing, delay(timeout)])
    if (entry.value) return readyResult(entry, false)
    if (entry.error) return errorResult(entry.error)
    return pendingResult()
  }

  function invalidateAll() {
    for (const entry of entries.values()) {
      try {
        if (entry.controller) entry.controller.abort()
      } catch {
        // Best effort.
      }
    }
    entries.clear()
    persistDirty = true
    schedulePersist()
  }

  return {
    /**
     * Read or start one workspace scan.
     * @param {string} root - workspace root.
     * @param {{waitMs?: number}} [getOptions]
     * @returns {Promise<object>} stats or a pending/error result.
     */
    async get(root, getOptions = {}) {
      const normalized = pathKey(root)
      if (!normalized) return errorResult('empty workspace path')
      const waitMs = Number(getOptions.waitMs) || 0
      let entry = entries.get(normalized)
      if (!entry) {
        entry = {
          root: String(root),
          key: normalized,
          value: null,
          error: null,
          at: 0,
          scanPromise: null,
          controller: null,
        }
        entries.set(normalized, entry)
        start(entry)
        return waitFor(entry, waitMs)
      }
      const age = now() - entry.at
      if (entry.value) {
        if (age < ttlMs) return readyResult(entry, false)
        // Stale-while-revalidate: return the known files now, refresh behind.
        if (!entry.scanPromise) start(entry)
        return readyResult(entry, true)
      }
      if (entry.error) {
        if (age < ERROR_RETRY_MS) return errorResult(entry.error)
        entry.error = null
        entry.at = 0
      }
      if (!entry.scanPromise) start(entry)
      return waitFor(entry, waitMs)
    },

    /**
     * Read the current cached value without starting a scan.
     * @param {string} root
     * @returns {object|null}
     */
    peek(root) {
      const entry = entries.get(pathKey(root))
      return entry && entry.value ? readyResult(entry, false) : null
    },

    /**
     * Drop every cached workspace whose root contains (or is contained by) the
     * mutated path. Called by the plugin's own file mutations.
     * @param {string|string[]} target
     */
    invalidate(target) {
      const targets = (Array.isArray(target) ? target : [target]).map(pathKey).filter(Boolean)
      if (targets.length === 0) return
      for (const [key, entry] of entries) {
        const affected = targets.some((targetKey) => isSameOrInside(key, targetKey) || isSameOrInside(targetKey, key))
        if (!affected) continue
        try {
          if (entry.controller) entry.controller.abort()
        } catch {
          // Best effort.
        }
        entries.delete(key)
      }
      if (targets.length > 0) schedulePersist()
    },

    /** Drop every cached workspace (trash restore/empty, external bulk edits). */
    invalidateAll,

    /** Test/diagnostic hook: number of cached workspaces. */
    size() {
      return entries.size
    },

    /** Release scans and flush the last snapshot to disk. */
    dispose() {
      disposed = true
      if (persistTimer) {
        clearTimeout(persistTimer)
        persistTimer = 0
      }
      persistDirty = true
      persistNow()
      for (const entry of entries.values()) {
        if (entry && entry.controller) {
          try {
            entry.controller.abort('disposed')
          } catch {
            /* ignore abort */
          }
          entry.controller = null
        }
      }
      entries.clear()
    },
  }
}

/**
 * The default M9.3 card file provider: newest mtime, recursing the workspace
 * with the same exclusions as `fileCount`. M9.6 can replace this object without
 * changing the card payload.
 * @param {ReturnType<typeof createWorkspaceFileIndex>} index
 * @returns {{id:string, getFiles: (workspace: object|string, options?: object) => Promise<object[]>}}
 */
export function createLatestMtimeFileProvider(index) {
  return {
    id: 'latest-mtime',
    async getFiles(workspace, options = {}) {
      const root = typeof workspace === 'string' ? workspace : workspace && workspace.path
      if (!root) return []
      const limit = Math.min(
        MAX_CARD_FILE_LIMIT,
        Math.max(1, Math.floor(Number(options.limit) || DEFAULT_CARD_FILE_LIMIT)),
      )
      const stats = await index.get(root, { waitMs: options.waitMs || 0 })
      if (!stats || !stats.ready) return []
      return rankCardFiles(stats.files, limit)
    },
  }
}

/**
 * Lightweight directory fs.watch manager for open folder windows & Desktop.
 *
 * Keeps at most `maxWatchers` non-persistent `fs.watch` handles keyed by
 * normalized directory path, debounces bursts (`debounceMs`), bumps a numeric
 * revision per watched folder, and prunes watchers for paths no longer active.
 */
import path from 'node:path'
import { rawFs as fs } from './raw-fs.js'

const DEFAULT_DEBOUNCE_MS = 280
const DEFAULT_MAX_WATCHERS = 24

function pathKey(value) {
  const resolved = path.resolve(String(value || ''))
  return resolved.replace(/\\+$/, '').toLowerCase()
}

export function createDirWatchService(options = {}) {
  const debounceMs = Number.isFinite(Number(options.debounceMs))
    ? Math.max(10, Number(options.debounceMs))
    : DEFAULT_DEBOUNCE_MS
  const maxWatchers = Number.isFinite(Number(options.maxWatchers))
    ? Math.max(1, Number(options.maxWatchers))
    : DEFAULT_MAX_WATCHERS

  const watchers = new Map()
  let disposed = false

  function closeRecord(key) {
    const rec = watchers.get(key)
    if (!rec) return
    watchers.delete(key)
    if (rec.timer) {
      clearTimeout(rec.timer)
      rec.timer = null
    }
    if (rec.watcher) {
      try {
        rec.watcher.close()
      } catch {
        /* Best effort close. */
      }
      rec.watcher = null
    }
  }

  function ensureWatcher(rawPath) {
    if (disposed) return null
    const str = String(rawPath || '').trim()
    if (!str) return null
    const resolved = path.resolve(str)
    const key = pathKey(resolved)
    if (watchers.has(key)) return watchers.get(key)
    if (watchers.size >= maxWatchers) {
      const oldestKey = watchers.keys().next().value
      if (oldestKey !== undefined) closeRecord(oldestKey)
    }
    const rec = {
      key,
      path: resolved,
      revision: 1,
      timer: null,
      watcher: null,
    }
    try {
      const watcher = fs.watch(resolved, { persistent: false }, () => {
        if (disposed || !watchers.has(key)) return
        if (rec.timer) clearTimeout(rec.timer)
        rec.timer = setTimeout(() => {
          rec.timer = null
          if (!disposed && watchers.has(key)) rec.revision += 1
        }, debounceMs)
      })
      watcher.on('error', () => {
        // Directory deleted or became inaccessible; bump revision once and close safely.
        if (!disposed && watchers.has(key)) {
          rec.revision += 1
          try {
            watcher.close()
          } catch {
            /* ignore */
          }
          rec.watcher = null
        }
      })
      rec.watcher = watcher
    } catch {
      // Unwatchable location (permissions / missing dir): keep record without handle.
      rec.watcher = null
    }
    watchers.set(key, rec)
    return rec
  }

  function poll(activePaths, knownRevisions) {
    const requested = Array.isArray(activePaths) ? activePaths.filter((p) => typeof p === 'string' && p.trim()) : []
    const known = knownRevisions && typeof knownRevisions === 'object' ? knownRevisions : {}
    const activeKeys = new Set()
    const revisions = {}
    const changed = []

    for (const rawPath of requested) {
      const rec = ensureWatcher(rawPath)
      if (!rec) continue
      activeKeys.add(rec.key)
      revisions[rawPath] = rec.revision
      const prevRev = Number(known[rawPath])
      if (Number.isFinite(prevRev) && prevRev > 0 && rec.revision > prevRev) {
        changed.push(rawPath)
      }
    }

    for (const key of Array.from(watchers.keys())) {
      if (!activeKeys.has(key)) closeRecord(key)
    }

    return { revisions, changed }
  }

  function watchedCount() {
    return watchers.size
  }

  function dispose() {
    disposed = true
    for (const key of Array.from(watchers.keys())) closeRecord(key)
  }

  return {
    poll,
    watchedCount,
    dispose,
  }
}

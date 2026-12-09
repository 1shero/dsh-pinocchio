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
      lastFailedAt: 0,
    }
    attachHandle(rec)
    watchers.set(key, rec)
    return rec
  }

  function attachHandle(rec) {
    if (disposed || !rec) return
    try {
      const watcher = fs.watch(rec.path, { persistent: false }, () => {
        if (disposed || !watchers.has(rec.key)) return
        if (rec.timer) clearTimeout(rec.timer)
        rec.timer = setTimeout(() => {
          rec.timer = null
          if (!disposed && watchers.has(rec.key)) rec.revision += 1
        }, debounceMs)
      })
      watcher.on('error', () => {
        // Directory deleted or became inaccessible; bump revision once and close safely.
        if (!disposed && watchers.has(rec.key)) {
          rec.revision += 1
          rec.lastFailedAt = Date.now()
          try {
            watcher.close()
          } catch {
            /* ignore */
          }
          rec.watcher = null
        }
      })
      rec.watcher = watcher
      rec.lastFailedAt = 0
    } catch {
      // Unwatchable location (permissions / missing dir): keep record without handle.
      rec.watcher = null
      rec.lastFailedAt = Date.now()
    }
  }

  function ensureWatcherOrRecover(rawPath) {
    if (disposed) return null
    const str = String(rawPath || '').trim()
    if (!str) return null
    const resolved = path.resolve(str)
    const key = pathKey(resolved)
    const existing = watchers.get(key)
    if (existing) {
      if (!existing.watcher && Date.now() - (existing.lastFailedAt || 0) >= 3000) {
        attachHandle(existing)
      }
      return existing
    }
    return ensureWatcher(resolved)
  }

  function poll(activePaths, knownRevisions) {
    const requested = Array.isArray(activePaths) ? activePaths.filter((p) => typeof p === 'string' && p.trim()) : []
    const known = knownRevisions && typeof knownRevisions === 'object' ? knownRevisions : {}
    const ordered = []
    const seenKeys = new Set()
    for (const rawPath of requested) {
      const key = pathKey(rawPath)
      if (!key || seenKeys.has(key)) continue
      seenKeys.add(key)
      ordered.push({ rawPath, key })
    }
    // Preserve already-watched entries first so >maxWatchers never thrash existing revisions.
    ordered.sort((a, b) => (watchers.has(a.key) === watchers.has(b.key) ? 0 : watchers.has(a.key) ? -1 : 1))
    const active = ordered.slice(0, maxWatchers)
    const activeKeys = new Set(active.map((item) => item.key))

    for (const key of Array.from(watchers.keys())) {
      if (!activeKeys.has(key)) closeRecord(key)
    }

    const revisions = {}
    const changed = []
    for (const { rawPath } of active) {
      const rec = ensureWatcherOrRecover(rawPath)
      if (!rec) continue
      revisions[rawPath] = rec.revision
      const prevRev = Number(known[rawPath])
      if (Number.isFinite(prevRev) && prevRev > 0 && rec.revision > prevRev) {
        changed.push(rawPath)
      }
    }

    return { revisions, changed }
  }

  function releasePaths(rawPaths) {
    const list = Array.isArray(rawPaths) ? rawPaths : rawPaths ? [rawPaths] : []
    const targets = list.map((p) => pathKey(p)).filter(Boolean)
    if (targets.length === 0) return 0
    let released = 0
    for (const [key] of Array.from(watchers.entries())) {
      const matches = targets.some((t) => {
        if (t === key) return true
        const tPrefix = t.endsWith(path.sep) ? t : t + path.sep
        const kPrefix = key.endsWith(path.sep) ? key : key + path.sep
        return key.startsWith(tPrefix) || t.startsWith(kPrefix)
      })
      if (matches) {
        closeRecord(key)
        released += 1
      }
    }
    return released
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
    releasePaths,
    watchedCount,
    dispose,
  }
}

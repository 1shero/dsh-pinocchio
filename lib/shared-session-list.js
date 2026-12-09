/**
 * Host-side shared `sessionController.list` snapshot with in-flight deduplication
 * and short TTL cache (default 800 ms), reused by `sessionList`, `workspaceMetrics`,
 * and `pendingInbox` so concurrent/bursty polls share a single Host scan.
 */

export const DEFAULT_SESSION_LIST_TTL_MS = 800

/**
 * Compute a deterministic fingerprint across projected `sessionList` items.
 * Used to answer incremental `sessionList({ sinceRevision })` with `{ unchanged: true }`.
 * @param {Array<object>} items
 * @returns {string}
 */
export function computeSessionListFingerprint(items) {
  const list = Array.isArray(items) ? items : []
  const parts = new Array(list.length)
  for (let i = 0; i < list.length; i += 1) {
    const it = list[i]
    if (!it || typeof it !== 'object') {
      parts[i] = ''
      continue
    }
    parts[i] =
      String(it.sessionId || '') +
      '|' +
      String(it.updatedAt || 0) +
      '|' +
      (it.running ? '1' : '0') +
      '|' +
      (it.blank ? '1' : '0') +
      '|' +
      String(it.title || '') +
      '|' +
      String(it.origin || '') +
      '|' +
      String(it.parentSessionId || '') +
      '|' +
      (it.workspaceMember ? '1' : '0')
  }
  return list.length + ':' + parts.join('\u0001')
}

/**
 * @param {{
 *   listFn: () => Promise<object>,
 *   ttlMs?: number,
 *   now?: () => number,
 * }} options
 */
export function createSharedSessionList(options) {
  const listFn = options.listFn
  const ttlMs = Number(options.ttlMs) >= 0 ? Number(options.ttlMs) : DEFAULT_SESSION_LIST_TTL_MS
  const now = typeof options.now === 'function' ? options.now : () => Date.now()

  let cachedValue = null
  let cachedAt = 0
  let inFlight = null
  let generation = 0

  function list(opts = {}) {
    const force = Boolean(opts && opts.force)
    const ts = now()
    if (!force && cachedValue !== null && ts - cachedAt < ttlMs) {
      return Promise.resolve(cachedValue)
    }
    if (!force && inFlight) return inFlight

    if (force) generation += 1
    const gen = generation
    let rawPromise
    try {
      rawPromise = Promise.resolve(listFn())
    } catch (error) {
      return Promise.reject(error)
    }
    const promise = rawPromise
      .then((value) => {
        if (generation === gen) {
          cachedValue = value
          cachedAt = now()
        }
        return value
      })
      .finally(() => {
        if (inFlight === promise) inFlight = null
      })

    inFlight = promise
    return promise
  }

  function invalidate() {
    generation += 1
    cachedValue = null
    cachedAt = 0
    inFlight = null
  }

  return { list, invalidate }
}

/**
 * Wrap a Host `sessionController` with a Proxy that overrides only `list()`
 * to route through `sharedSessionList`, preserving exact receiver binding for
 * ES `#private` fields, getters, and WeakMap-backed methods on `api`.
 */
export function createSharedSessionProxy(api, sharedSessionList) {
  if (!api || (typeof api !== 'object' && typeof api !== 'function')) return null
  return new Proxy(api, {
    get(target, prop) {
      if (prop === 'list') {
        return (_params, _signal) => sharedSessionList.list()
      }
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

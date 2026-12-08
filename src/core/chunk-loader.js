/**
 * Factory-scoped lazy `<script>` chunk loader for the file manager client.
 *
 * Zero module-level mutable state: every cache, in-flight promise, ETag record
 * and idle handle belongs to the instance created by `src/app.js` and is torn
 * down on plugin reload.
 */

export const CHUNK_NAMES = Object.freeze([
  'shiki',
  'katex',
  'prism',
  'toaster',
  'workspace-manager',
  'theme-light',
  'ui-overlays',
])
export const DEFAULT_BUNDLE_BASE = '/api/pinocchio/bundle/'
const DEFAULT_TIMEOUT_MS = 15000

/**
 * @param {{
 *   requireFn?: (id: string) => unknown,
 *   baseUrl?: string,
 *   documentRef?: Document,
 *   fetchFn?: typeof fetch,
 *   globalRef?: object,
 *   requestIdle?: (cb: Function) => unknown,
 *   cancelIdle?: (handle: unknown) => void,
 *   timeoutMs?: number,
 * }} options
 */
export function createChunkLoader(options = {}) {
  const requireFn = typeof options.requireFn === 'function' ? options.requireFn : () => null
  const baseUrl = String(options.baseUrl || DEFAULT_BUNDLE_BASE)
  const doc = options.documentRef || (typeof document !== 'undefined' ? document : null)
  const fetchFn = typeof options.fetchFn === 'function' ? options.fetchFn : typeof fetch === 'function' ? fetch : null
  const globalRef = options.globalRef || globalThis
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : DEFAULT_TIMEOUT_MS

  const scheduleIdle =
    typeof options.requestIdle === 'function'
      ? options.requestIdle
      : typeof requestIdleCallback === 'function'
        ? (cb) => requestIdleCallback(cb, { timeout: 4000 })
        : (cb) => setTimeout(cb, 1200)
  const clearIdle =
    typeof options.cancelIdle === 'function'
      ? options.cancelIdle
      : typeof cancelIdleCallback === 'function'
        ? (handle) => cancelIdleCallback(handle)
        : (handle) => clearTimeout(handle)

  const cache = new Map()
  const inFlight = new Map()
  const etags = new Map()
  const seedingEtags = new Map()
  const versions = new Map()
  const invalidationListeners = new Set()
  let idleHandle = null
  let idleRunToken = 0
  let disposed = false

  function subscribeInvalidation(listener) {
    if (typeof listener !== 'function') return () => {}
    invalidationListeners.add(listener)
    return () => invalidationListeners.delete(listener)
  }

  function notifyInvalidation(name, nextEtag) {
    for (const listener of Array.from(invalidationListeners)) {
      try {
        listener(name, nextEtag)
      } catch {
        /* Subscriber errors must not break chunk revalidation. */
      }
    }
  }

  function seedChunkEtag(name) {
    if (disposed || !fetchFn || etags.has(name) || seedingEtags.has(name)) return
    let req = null
    try {
      req = Promise.resolve(
        fetchFn(baseUrl + name + '.js', {
          method: 'HEAD',
          credentials: 'same-origin',
          cache: 'no-cache',
        }),
      )
    } catch {
      return
    }
    const seedPromise = req
      .then((res) => {
        if (disposed || !res || !res.ok || !res.headers || typeof res.headers.get !== 'function') return
        const tag = String(res.headers.get('etag') || '').trim()
        if (tag && !etags.has(name)) etags.set(name, tag)
      })
      .catch(() => {
        /* Baseline ETag seeding is best effort. */
      })
      .finally(() => {
        if (seedingEtags.get(name) === seedPromise) seedingEtags.delete(name)
      })
    seedingEtags.set(name, seedPromise)
  }

  function isValidChunk(name) {
    return typeof name === 'string' && CHUNK_NAMES.indexOf(name) >= 0
  }

  function chunkUrl(name) {
    const ver = versions.get(name)
    return baseUrl + name + '.js' + (ver ? '?v=' + ver : '')
  }

  function getLoaded(name) {
    return cache.has(name) ? cache.get(name) : null
  }

  function loadChunk(name) {
    if (!isValidChunk(name)) {
      return Promise.reject(new Error('未知的资源分块：' + String(name)))
    }
    if (cache.has(name)) return Promise.resolve(cache.get(name))
    if (inFlight.has(name)) return inFlight.get(name)
    if (!doc || typeof doc.createElement !== 'function') {
      return Promise.reject(new Error('当前环境不支持动态加载分块：' + name))
    }

    const promise = new Promise((resolve, reject) => {
      const script = doc.createElement('script')
      script.async = true
      script.src = chunkUrl(name)
      let settled = false
      let timer = 0

      const cleanup = () => {
        if (timer) {
          clearTimeout(timer)
          timer = 0
        }
        script.onload = null
        script.onerror = null
      }

      const fail = (error) => {
        if (settled) return
        settled = true
        cleanup()
        try {
          if (typeof script.remove === 'function') script.remove()
          else if (script.parentNode) script.parentNode.removeChild(script)
        } catch {
          /* Best effort DOM cleanup. */
        }
        inFlight.delete(name)
        reject(error instanceof Error ? error : new Error(String(error || '分块加载失败')))
      }

      timer = setTimeout(() => {
        fail(new Error('加载分块超时：' + name))
      }, timeoutMs)
      if (timer && typeof timer.unref === 'function') timer.unref()

      script.onload = () => {
        if (settled) return
        settled = true
        cleanup()
        try {
          const registry = globalRef && globalRef.__fmChunks__
          const factory = registry && typeof registry[name] === 'function' ? registry[name] : null
          if (!factory) {
            throw new Error('分块未注册工厂函数：' + name)
          }
          const mod = factory(requireFn)
          inFlight.delete(name)
          if (!disposed) {
            cache.set(name, mod)
            seedChunkEtag(name)
          }
          resolve(mod)
        } catch (error) {
          try {
            if (typeof script.remove === 'function') script.remove()
            else if (script.parentNode) script.parentNode.removeChild(script)
          } catch {
            /* Best effort. */
          }
          inFlight.delete(name)
          reject(error instanceof Error ? error : new Error(String(error || '分块初始化失败')))
        }
      }

      script.onerror = () => {
        fail(new Error('加载分块失败：' + name))
      }

      const target = doc.head || doc.documentElement
      if (!target || typeof target.appendChild !== 'function') {
        fail(new Error('无法挂载分块脚本节点：' + name))
        return
      }
      target.appendChild(script)
    })

    inFlight.set(name, promise)
    return promise
  }

  /**
   * HEAD-check already loaded/known chunks so a hot-rebuilt Host bundle busts
   * cached factories and forces a fresh `?v=<etag>` fetch on next load.
   */
  async function revalidateChunks() {
    if (disposed || !fetchFn) return []
    const names = Array.from(new Set([...cache.keys(), ...etags.keys()]))
    const invalidated = []
    for (const name of names) {
      if (disposed) break
      const pendingSeed = seedingEtags.get(name)
      if (pendingSeed) {
        try {
          await pendingSeed
        } catch {
          /* Best effort. */
        }
      }
      if (disposed) break
      try {
        const res = await fetchFn(baseUrl + name + '.js', {
          method: 'HEAD',
          credentials: 'same-origin',
          cache: 'no-cache',
        })
        if (!res || !res.ok || !res.headers || typeof res.headers.get !== 'function') continue
        const nextEtag = String(res.headers.get('etag') || '').trim()
        if (!nextEtag) continue
        const prevEtag = etags.get(name) || ''
        if (!prevEtag) {
          etags.set(name, nextEtag)
          continue
        }
        if (prevEtag !== nextEtag) {
          etags.set(name, nextEtag)
          versions.set(name, encodeURIComponent(nextEtag))
          cache.delete(name)
          if (
            globalRef &&
            globalRef.__fmChunks__ &&
            Object.prototype.hasOwnProperty.call(globalRef.__fmChunks__, name)
          ) {
            delete globalRef.__fmChunks__[name]
          }
          invalidated.push(name)
          notifyInvalidation(name, nextEtag)
        }
      } catch {
        /* Revalidation is best effort. */
      }
    }
    return invalidated
  }

  function cancelIdlePrefetch() {
    idleRunToken += 1
    if (idleHandle !== null) {
      try {
        clearIdle(idleHandle)
      } catch {
        /* Best effort. */
      }
      idleHandle = null
    }
  }

  function scheduleIdlePrefetch(names = ['shiki', 'katex']) {
    if (disposed) return
    if (doc && doc.hidden === true) return
    const pending = (Array.isArray(names) ? names : []).filter(
      (name) => isValidChunk(name) && !cache.has(name) && !inFlight.has(name),
    )
    if (pending.length === 0) return
    cancelIdlePrefetch()
    const token = idleRunToken
    idleHandle = scheduleIdle(async () => {
      idleHandle = null
      for (const name of pending) {
        if (disposed || token !== idleRunToken) return
        if (doc && doc.hidden === true) return
        if (cache.has(name)) continue
        try {
          await loadChunk(name)
        } catch {
          /* Idle prefetch failures stay silent; on-demand callers retry. */
        }
      }
    })
  }

  function dispose() {
    disposed = true
    cancelIdlePrefetch()
    cache.clear()
    inFlight.clear()
    etags.clear()
    seedingEtags.clear()
    versions.clear()
    invalidationListeners.clear()
  }

  return {
    loadChunk,
    getLoaded,
    revalidateChunks,
    subscribeInvalidation,
    scheduleIdlePrefetch,
    cancelIdlePrefetch,
    dispose,
  }
}

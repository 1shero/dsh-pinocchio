/**
 * Shared LRU + TTL bounding utilities for long-lived Host Maps.
 * Zero dependencies; skips protected entries (e.g. active/running jobs) during eviction.
 */

/**
 * Refresh recency of `key` with `value` and evict oldest unprotected entries
 * until `map.size <= maxSize`.
 * @param {Map<any, any>} map
 * @param {any} key
 * @param {any} value
 * @param {number} maxSize
 * @param {(val: any, key: any) => boolean} [shouldKeep]
 * @returns {number} evicted count
 */
export function touchMapLru(map, key, value, maxSize, shouldKeep = null) {
  if (!map || typeof map.set !== 'function') return 0
  map.delete(key)
  map.set(key, value)
  const limit = Math.max(1, Math.floor(Number(maxSize) || 1))
  let evicted = 0
  if (map.size <= limit) return 0
  for (const [candidateKey, candidateVal] of Array.from(map.entries())) {
    if (map.size <= limit) break
    if (candidateKey === key) continue
    if (typeof shouldKeep === 'function' && shouldKeep(candidateVal, candidateKey)) continue
    map.delete(candidateKey)
    evicted += 1
  }
  return evicted
}

/**
 * Remove unprotected entries older than `maxAgeMs` from `map`.
 * @param {Map<any, any>} map
 * @param {number} maxAgeMs
 * @param {(val: any, key: any) => number} getTimestamp
 * @param {number} [nowMs]
 * @param {(val: any, key: any) => boolean} [shouldKeep]
 * @returns {number} pruned count
 */
export function pruneMapByTtl(map, maxAgeMs, getTimestamp, nowMs = Date.now(), shouldKeep = null) {
  if (!map || typeof map.entries !== 'function') return 0
  const cutoff = Number(nowMs) - Math.max(0, Number(maxAgeMs) || 0)
  let pruned = 0
  for (const [key, val] of Array.from(map.entries())) {
    if (typeof shouldKeep === 'function' && shouldKeep(val, key)) continue
    const ts = Number(typeof getTimestamp === 'function' ? getTimestamp(val, key) : 0) || 0
    if (ts < cutoff) {
      map.delete(key)
      pruned += 1
    }
  }
  return pruned
}

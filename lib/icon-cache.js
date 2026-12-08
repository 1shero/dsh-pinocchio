// Icon cache: a small in-memory LRU in front of a 200-file disk directory.
//
// Icons are the noisiest thing the panel asks for (one call per visible entry), and
// the shell worker is a PowerShell round trip. Keeping the last 200 icons on disk
// means a restart paints the familiar folders instantly instead of re-querying the
// shell for every one of them.
import { icoDir, keyFor, readIco, writeIco } from './cache.js'

const MEM_LIMIT = 20
const memory = new Map()
let hits = 0
let misses = 0

/** Diagnostics: how effective the two tiers are. */
export function iconCacheStats() {
  return { entries: memory.size, hits, misses }
}

/**
 * Return the icon for `key`, loading it only when neither tier has it.
 * @param {string} key stable identity (path plus size/mtime for files that change)
 * @param {() => Promise<{mime: string, bytes: string} | null>} loader
 * @returns {Promise<{mime: string, bytes: string} | null>}
 */
export async function cachedIcon(key, loader) {
  const name = keyFor(key)
  const hot = memory.get(name)
  if (hot) {
    memory.delete(name)
    memory.set(name, hot)
    hits += 1
    return hot
  }

  const stored = await readIco(name)
  if (stored && stored.length > 0) {
    const value = { mime: 'image/png', bytes: stored.toString('base64') }
    remember(name, value)
    hits += 1
    return value
  }

  misses += 1
  const value = await loader()
  if (!value || !value.bytes) return null
  remember(name, value)
  // Write through so the next start can skip the loader entirely.
  writeIco(name, Buffer.from(value.bytes, 'base64')).catch(() => {})
  return value
}

function remember(name, value) {
  memory.set(name, value)
  while (memory.size > MEM_LIMIT) memory.delete(memory.keys().next().value)
}

/** Clear the memory tier (disk entries stay). */
export function resetIconCache() {
  memory.clear()
}

/** Where icons live on disk, for diagnostics. */
export async function iconCacheDir() {
  return icoDir()
}

// Two-tier cache for Office previews, icons, thumbnails and M9.3-sum card AI
// summaries. Memory holds the hot entries; everything beyond that lives on disk
// so a long browsing session cannot grow the process.
//
// Privacy note: unlike `pic/`, `pdf/`, `ico/` and `thumb/` (which store media
// previews only), `summary/` stores message-derived plain-text card summaries
// (one JSON file per workspace). Clearing the cache removes `summary/` too.
//
// The cache directory is disposable: it is created on demand, and deleting it only
// means the next preview or card summary pays for a render/generation again.
import crypto from 'node:crypto'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { readSettings } from './settings.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const PACKAGE_ROOT = path.join(here, '..')

export const PIC_LIMIT = 50
// File-count budget for the converted-PDF tier. Not to be confused with the
// preview size limit (lib/preview.js PDF_LIMIT), which counts bytes.
export const PDF_FILE_LIMIT = 15

let dataDir = ''
let rootCache = null

/** Tell the cache where settings.json lives (called once by the host). */
export function configureCache(directory) {
  dataDir = String(directory || '')
  rootCache = null
}

async function customRoot() {
  if (dataDir) {
    try {
      const settings = await readSettings(dataDir)
      const value = String((settings && settings.cache && settings.cache.dir) || '').trim()
      if (value) return path.resolve(value)
    } catch (error) {
      /* fall through to the default */
    }
  }
  const fromEnv = String(process.env.FM_CACHE_DIR || '').trim()
  return fromEnv ? path.resolve(fromEnv) : ''
}

/** Cache root: an explicit setting wins, then the environment, then the package. */
export async function cacheRoot() {
  if (rootCache) return rootCache
  rootCache = (await customRoot()) || path.join(PACKAGE_ROOT, 'cache')
  return rootCache
}

/** Directory holding preview bitmaps. */
export async function picDir() {
  return path.join(await cacheRoot(), 'pic')
}

/** Directory holding converted PDFs. */
export async function pdfDir() {
  return path.join(await cacheRoot(), 'pdf')
}

/** Directory holding cached icons. */
export async function icoDir() {
  return path.join(await cacheRoot(), 'ico')
}

/** Directory holding cached image thumbnails. */
export async function thumbDir() {
  return path.join(await cacheRoot(), 'thumb')
}

/**
 * Directory holding M9.3-sum card AI summaries (one JSON file per workspace).
 * Contains text derived from assistant replies; cleared with the cache root.
 */
export async function summaryDir() {
  return path.join(await cacheRoot(), 'summary')
}

/**
 * Directory holding M9.5-S1 supervisor briefings & subagent progress summaries.
 * Contains text derived from session messages; cleared with the cache root.
 */
export async function briefingDir() {
  return path.join(await cacheRoot(), 'briefing')
}

/**
 * Directory holding M9.8 Prism disposable SQLite briefing cache (`prism-cache.db`).
 * Cleared alongside the rest of `cache/`.
 */
export async function prismCacheDir() {
  return path.join(await cacheRoot(), 'prism')
}

async function ensure(dir) {
  await fsp.mkdir(dir, { recursive: true })
  return dir
}

/** Stable file name for a cache key. */
export function keyFor(value) {
  return crypto.createHash('sha1').update(String(value)).digest('hex')
}

/** Write a bitmap (plus its metadata) into the disk tier and prune old entries. */
export async function writePic(key, buffer, meta) {
  const dir = await ensure(await picDir())
  const file = path.join(dir, key + '.png')
  await fsp.writeFile(file, buffer)
  await fsp.writeFile(path.join(dir, key + '.json'), JSON.stringify(meta || {})).catch(() => {})
  await prunePic()
  return file
}

/** Read a bitmap with its metadata from the disk tier, if present. */
export async function readPic(key) {
  try {
    const dir = await picDir()
    const buffer = await fsp.readFile(path.join(dir, key + '.png'))
    let meta = null
    try {
      meta = JSON.parse(await fsp.readFile(path.join(dir, key + '.json'), 'utf8'))
    } catch (error) {
      meta = null
    }
    return { buffer, meta }
  } catch (error) {
    return null
  }
}

/**
 * Keep at most `limit` entries in one cache directory, evicting the oldest first.
 *
 * All four disk tiers share this function so eviction order, the extension filter
 * and `keep` protection cannot drift apart. A keep-protected entry is neither
 * removed nor counted down: it stays and still counts toward `limit`, so pruning
 * removes extra unprotected entries to make room for it.
 *
 * @param {string} dir absolute cache directory
 * @param {{limit: number, extension: string, sidecar?: string, keep?: Iterable<string>}} options
 *   `extension` selects the entries the tier owns (e.g. '.png'); `sidecar` is the
 *   suffix of a companion file removed with an evicted entry (e.g. '.json');
 *   `keep` lists entry keys (file name without `extension`) pruning must not touch.
 * @returns {Promise<number>} number of removed entries; 0 when the directory or
 *   its listing is unavailable
 */
async function pruneDirectory(dir, options) {
  const limit = Number(options.limit) || 0
  const extension = options.extension
  const sidecar = options.sidecar || ''
  try {
    const names = (await fsp.readdir(dir)).filter((name) => name.endsWith(extension))
    if (names.length <= limit) return 0
    const protectedNames = new Set(Array.from(options.keep || [], (key) => key + extension))
    const stats = await Promise.all(
      names.map(async (name) => {
        const full = path.join(dir, name)
        try {
          const stat = await fsp.stat(full)
          return { full, name, time: stat.mtimeMs }
        } catch (error) {
          return null
        }
      }),
    )
    const files = stats.filter(Boolean).sort((a, b) => a.time - b.time)
    let removed = 0
    // Count entries that still stat: an entry that vanished between readdir and
    // stat is already gone and must not make us delete extra survivors.
    let remaining = files.length
    for (const file of files) {
      if (remaining <= limit) break
      if (protectedNames.has(file.name)) continue
      await fsp.rm(file.full, { force: true }).catch(() => {})
      if (sidecar) {
        const sibling = file.full.slice(0, file.full.length - extension.length) + sidecar
        await fsp.rm(sibling, { force: true }).catch(() => {})
      }
      removed += 1
      remaining -= 1
    }
    return removed
  } catch (error) {
    return 0
  }
}

/** Keep at most PIC_LIMIT bitmaps, oldest removed first (sidecar json goes too). */
export async function prunePic(limit = PIC_LIMIT) {
  return pruneDirectory(await picDir(), { limit, extension: '.png', sidecar: '.json' })
}

/** Path for a converted PDF inside the disk tier. */
export async function pdfPath(key) {
  const dir = await ensure(await pdfDir())
  return path.join(dir, key + '.pdf')
}

/** Remove the oldest PDFs beyond `limit`, keeping names listed in `keep`. */
export async function prunePdf(keep, limit = PDF_FILE_LIMIT) {
  return pruneDirectory(await pdfDir(), { limit, extension: '.pdf', keep })
}

/** Keep at most `limit` icons, oldest removed first. */
export const ICO_LIMIT = 200

export async function writeIco(key, buffer) {
  const dir = await ensure(await icoDir())
  const file = path.join(dir, key + '.png')
  await fsp.writeFile(file, buffer)
  await pruneIco()
  return file
}

export async function readIco(key) {
  try {
    return await fsp.readFile(path.join(await icoDir(), key + '.png'))
  } catch (error) {
    return null
  }
}

export async function pruneIco(limit = ICO_LIMIT) {
  return pruneDirectory(await icoDir(), { limit, extension: '.png' })
}

/** Keep at most `limit` thumbnails, oldest removed first. */
export const THUMB_LIMIT = 200

export async function writeThumb(key, buffer) {
  const dir = await ensure(await thumbDir())
  const file = path.join(dir, key + '.jpg')
  await fsp.writeFile(file, buffer)
  await pruneThumb()
  return file
}

export async function readThumb(key) {
  try {
    return await fsp.readFile(path.join(await thumbDir(), key + '.jpg'))
  } catch (error) {
    return null
  }
}

export async function pruneThumb(limit = THUMB_LIMIT) {
  return pruneDirectory(await thumbDir(), { limit, extension: '.jpg' })
}

/**
 * Persist one workspace's latest card summary atomically (one slot per
 * workspace: a new answer replaces the old file, no TTL or global cap).
 */
export async function writeSummary(workspaceId, record) {
  const dir = await ensure(await summaryDir())
  const file = path.join(dir, keyFor(workspaceId) + '.json')
  const temp = file + '.tmp'
  await fsp.writeFile(temp, JSON.stringify(record || {}), 'utf8')
  await fsp.rename(temp, file)
  return file
}

/** Read one workspace's persisted card summary, or null if absent/corrupt. */
export async function readSummary(workspaceId) {
  try {
    const file = path.join(await summaryDir(), keyFor(workspaceId) + '.json')
    const parsed = JSON.parse(await fsp.readFile(file, 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch (error) {
    return null
  }
}

/** Load every persisted workspace card summary on disk (used once at startup). */
export async function listSummaries() {
  try {
    const dir = await summaryDir()
    const names = (await fsp.readdir(dir)).filter((name) => name.endsWith('.json'))
    const out = []
    for (const name of names) {
      try {
        const parsed = JSON.parse(await fsp.readFile(path.join(dir, name), 'utf8'))
        if (parsed && typeof parsed === 'object' && typeof parsed.workspaceId === 'string' && parsed.workspaceId) {
          out.push(parsed)
        }
      } catch (error) {
        /* Corrupt entry is ignored and overwritten on the next summary. */
      }
    }
    return out
  } catch (error) {
    return []
  }
}

/** Remove one persisted card summary file in `cache/summary/` if present. */
export async function deleteSummary(slotKey) {
  try {
    const file = path.join(await summaryDir(), keyFor(slotKey) + '.json')
    await fsp.unlink(file)
  } catch (error) {
    /* Already absent. */
  }
}

/** Remove every persisted card summary file in `cache/summary/`. */
export async function clearSummaryCache() {
  try {
    await fsp.rm(await summaryDir(), { recursive: true, force: true })
  } catch (error) {
    /* Already absent. */
  }
}

/**
 * Persist one supervisor briefing or subagent progress summary atomically.
 */
export async function writeBriefing(slotKey, record) {
  const dir = await ensure(await briefingDir())
  const file = path.join(dir, keyFor(slotKey) + '.json')
  const temp = file + '.tmp'
  await fsp.writeFile(temp, JSON.stringify(record || {}), 'utf8')
  await fsp.rename(temp, file)
  return file
}

/** Read one persisted supervisor briefing, or null if absent/corrupt. */
export async function readBriefing(slotKey) {
  try {
    const file = path.join(await briefingDir(), keyFor(slotKey) + '.json')
    const parsed = JSON.parse(await fsp.readFile(file, 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch (error) {
    return null
  }
}

/** Load every persisted supervisor briefing on disk (used once at startup). */
export async function listBriefings() {
  try {
    const dir = await briefingDir()
    const names = (await fsp.readdir(dir)).filter((name) => name.endsWith('.json'))
    const out = []
    for (const name of names) {
      try {
        const parsed = JSON.parse(await fsp.readFile(path.join(dir, name), 'utf8'))
        if (
          parsed &&
          typeof parsed === 'object' &&
          ((typeof parsed.slotKey === 'string' && parsed.slotKey) ||
            (typeof parsed.workspaceId === 'string' && parsed.workspaceId))
        ) {
          out.push(parsed)
        }
      } catch (error) {
        /* Corrupt entry is ignored and overwritten on the next briefing. */
      }
    }
    return out
  } catch (error) {
    return []
  }
}

/** Remove one persisted supervisor briefing file in `cache/briefing/` if present. */
export async function deleteBriefing(slotKey) {
  try {
    const file = path.join(await briefingDir(), keyFor(slotKey) + '.json')
    await fsp.unlink(file)
  } catch (error) {
    /* Already absent. */
  }
}

/** Remove every persisted supervisor briefing file in `cache/briefing/`. */
export async function clearBriefingCache() {
  try {
    await fsp.rm(await briefingDir(), { recursive: true, force: true })
  } catch (error) {
    /* Already absent. */
  }
}

export const DISPOSABLE_CACHE_CATEGORIES = Object.freeze(['pic', 'pdf', 'ico', 'thumb', 'summary', 'briefing', 'prism'])

async function walkDirStats(dir) {
  let bytes = 0
  let files = 0
  let entries = []
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true })
  } catch {
    return { bytes: 0, files: 0 }
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      const child = await walkDirStats(full)
      bytes += child.bytes
      files += child.files
    } else if (entry.isFile()) {
      try {
        const info = await fsp.stat(full)
        bytes += Number(info.size) || 0
        files += 1
      } catch {
        /* Vanished concurrently. */
      }
    }
  }
  return { bytes, files }
}

/** Measure total disk usage across the disposable cache subdirectories. */
export async function getCacheStats() {
  const root = await cacheRoot()
  const categories = {}
  let bytes = 0
  let files = 0
  for (const name of DISPOSABLE_CACHE_CATEGORIES) {
    const stat = await walkDirStats(path.join(root, name))
    categories[name] = stat
    bytes += stat.bytes
    files += stat.files
  }
  return { dir: root, bytes, files, categories }
}

/** Remove all disposable cache subdirectories inside `cacheRoot()` safely. */
export async function clearAllCache() {
  const before = await getCacheStats()
  const root = before.dir
  const cleared = []
  for (const name of DISPOSABLE_CACHE_CATEGORIES) {
    try {
      await fsp.rm(path.join(root, name), { recursive: true, force: true })
      cleared.push(name)
    } catch {
      /* Already absent or locked. */
    }
  }
  const after = await getCacheStats()
  return {
    dir: root,
    clearedBytes: Math.max(0, before.bytes - after.bytes),
    clearedFiles: Math.max(0, before.files - after.files),
    remainingBytes: after.bytes,
    categories: cleared,
  }
}

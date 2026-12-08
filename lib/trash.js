/**
 * Trash bookkeeping for the file manager.
 *
 * Deletion never removes content: an entry is moved into
 * `<data>/trash/<uuid>/` and its original location is recorded in
 * `origin.json`, so it can always be restored. The move itself goes through
 * `core.copyTree`, which keeps the kernel seam intact.
 */
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { copyTree, ensureDirectory, moveToSystemTrash as defaultMoveToSystemTrash, safeRemove } from './core.js'
import { rawFsp as fsp } from './raw-fs.js'

const ORIGIN_FILE = 'origin.json'

export function createTrash(dataDirectory, options) {
  const trashRoot = path.join(dataDirectory, 'trash')
  const moveToOsTrash =
    options && typeof options.moveToSystemTrash === 'function' ? options.moveToSystemTrash : defaultMoveToSystemTrash

  async function ensureRoot() {
    await fsp.mkdir(trashRoot, { recursive: true })
  }

  async function readOrigin(dir) {
    try {
      const raw = await fsp.readFile(path.join(dir, ORIGIN_FILE), 'utf8')
      const record = JSON.parse(raw)
      return record && typeof record === 'object' ? record : null
    } catch {
      return null
    }
  }

  /** Move one path into the trash and record where it came from. */
  async function trash(target, options = {}) {
    const src = path.resolve(String(target || ''))
    const info = await fsp.lstat(src)
    await ensureRoot()
    const id = randomUUID()
    const dir = path.join(trashRoot, id)
    await fsp.mkdir(dir, { recursive: true })
    let moved
    try {
      moved = await copyTree(src, dir, {
        mode: 'move',
        conflict: 'rename',
        signal: options && options.signal ? options.signal : null,
        onProgress: options && typeof options.onProgress === 'function' ? options.onProgress : null,
      })
    } catch (error) {
      await safeRemove(dir).catch(() => {})
      throw error
    }
    const record = {
      id,
      name: path.basename(src),
      originalPath: src,
      trashedAt: Date.now(),
      storedPath: moved.destination,
      dir: info.isDirectory(),
      size: info.size,
    }
    await fsp.writeFile(path.join(dir, ORIGIN_FILE), JSON.stringify(record), 'utf8')
    return record
  }

  /** Every recoverable entry, newest first. Entries without a record are ignored. */
  async function list() {
    let names = []
    try {
      names = await fsp.readdir(trashRoot)
    } catch {
      return { root: trashRoot, entries: [] }
    }
    const entries = []
    for (const name of names) {
      const dir = path.join(trashRoot, name)
      const record = await readOrigin(dir)
      if (!record) continue
      entries.push({ ...record, storedPath: record.storedPath || path.join(dir, record.name || name) })
    }
    entries.sort((a, b) => (b.trashedAt || 0) - (a.trashedAt || 0))
    return { root: trashRoot, entries }
  }

  /** Move one entry back to its original location (renamed if that name is taken). */
  async function restore(id, options = {}) {
    const dir = path.join(trashRoot, String(id || ''))
    const record = await readOrigin(dir)
    if (!record) throw new Error('restore: 回收站条目不存在')
    const stored = record.storedPath || path.join(dir, record.name)
    await ensureDirectory(path.dirname(record.originalPath))
    const moved = await copyTree(stored, record.originalPath, {
      mode: 'move',
      conflict: 'rename',
      signal: options && options.signal ? options.signal : null,
      onProgress: options && typeof options.onProgress === 'function' ? options.onProgress : null,
    })
    await safeRemove(dir).catch(() => {})
    return { restored: true, destination: moved.destination, originalPath: record.originalPath }
  }

  /** Move one or more trashed entries into the OS Recycle Bin and remove their plugin records. */
  async function remove(ids) {
    const listIds = Array.isArray(ids) ? ids : ids ? [ids] : []
    const done = []
    const failed = []
    for (const rawId of listIds) {
      const id = String(rawId || '').trim()
      if (!id) continue
      const dir = path.join(trashRoot, id)
      try {
        const record = await readOrigin(dir)
        if (!record) throw new Error('回收站条目不存在')
        const stored = record.storedPath || path.join(dir, record.name || id)
        let storedExists = false
        try {
          await fsp.lstat(stored)
          storedExists = true
        } catch {
          storedExists = false
        }
        if (storedExists) {
          await moveToOsTrash(stored)
        }
        await safeRemove(dir)
        done.push({ id, name: record.name || id, originalPath: record.originalPath || '' })
      } catch (error) {
        failed.push({ id, message: String((error && error.message) || error || '删除失败') })
      }
    }
    return { done, failed }
  }

  /** Permanently remove everything in the trash; returns how many entries went. */
  async function empty() {
    const listing = await list()
    await safeRemove(trashRoot).catch(() => {})
    await ensureRoot()
    return { cleared: listing.entries.length }
  }

  /** Resolve the on-disk stored payload path for a trashed entry id (best effort). */
  async function storedPathOf(id) {
    const cleanId = String(id || '').trim()
    if (!cleanId) return ''
    const dir = path.join(trashRoot, cleanId)
    const record = await readOrigin(dir)
    if (!record) return ''
    return record.storedPath || (record.name ? path.join(dir, record.name) : dir)
  }

  return { root: trashRoot, trash, list, restore, remove, empty, storedPathOf }
}

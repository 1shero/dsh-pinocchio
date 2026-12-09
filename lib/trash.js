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
const PAYLOAD_DIR = 'payload'
const VALID_TRASH_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/

export function createTrash(dataDirectory, options) {
  const trashRoot = path.join(dataDirectory, 'trash')
  const resolvedRoot = path.resolve(trashRoot)
  const moveToOsTrash =
    options && typeof options.moveToSystemTrash === 'function' ? options.moveToSystemTrash : defaultMoveToSystemTrash

  async function ensureRoot() {
    await fsp.mkdir(trashRoot, { recursive: true })
  }

  function resolveEntryDir(id) {
    const cleanId = String(id || '').trim()
    if (!cleanId || !VALID_TRASH_ID_RE.test(cleanId)) {
      throw new Error('trash: 非法的回收站条目 ID')
    }
    const dir = path.resolve(resolvedRoot, cleanId)
    const rel = path.relative(resolvedRoot, dir)
    if (!rel || rel === '.' || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
      throw new Error('trash: 回收站条目路径越界')
    }
    return { cleanId, dir }
  }

  function resolveStoredPath(dir, record, fallbackName) {
    const resolvedDir = path.resolve(dir)
    const candidateRaw =
      record && typeof record.storedPath === 'string' && record.storedPath.trim()
        ? record.storedPath.trim()
        : path.join(resolvedDir, fallbackName || '')
    const resolvedStored = path.resolve(candidateRaw)
    const rel = path.relative(resolvedDir, resolvedStored)
    if (!rel || rel === '.' || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
      throw new Error('trash: 存储路径越界')
    }
    return resolvedStored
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
    const rawTarget = String(target || '').trim()
    if (!rawTarget) throw new Error('trash: 目标路径不能为空')
    const src = path.resolve(rawTarget)
    const info = await fsp.lstat(src)
    await ensureRoot()
    const id = randomUUID()
    const dir = path.join(trashRoot, id)
    const payloadDir = path.join(dir, PAYLOAD_DIR)
    await fsp.mkdir(payloadDir, { recursive: true })
    let moved
    try {
      moved = await copyTree(src, payloadDir, {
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
    try {
      await fsp.writeFile(path.join(dir, ORIGIN_FILE), JSON.stringify(record), 'utf8')
    } catch (error) {
      await copyTree(moved.destination, src, { mode: 'move', conflict: 'rename', exactTarget: true }).catch(() => {})
      await safeRemove(dir).catch(() => {})
      throw error
    }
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
      let safeStored = ''
      try {
        safeStored = resolveStoredPath(dir, record, record.name || name)
      } catch {
        continue
      }
      entries.push({ ...record, storedPath: safeStored })
    }
    entries.sort((a, b) => (b.trashedAt || 0) - (a.trashedAt || 0))
    return { root: trashRoot, entries }
  }

  /** Move one entry back to its original location (renamed if that name is taken). */
  async function restore(id, options = {}) {
    const { dir } = resolveEntryDir(id)
    const record = await readOrigin(dir)
    if (!record) throw new Error('restore: 回收站条目不存在')
    const stored = resolveStoredPath(dir, record, record.name)
    await ensureDirectory(path.dirname(record.originalPath))
    const moved = await copyTree(stored, record.originalPath, {
      mode: 'move',
      conflict: 'rename',
      exactTarget: true,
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
      try {
        const { dir } = resolveEntryDir(id)
        const record = await readOrigin(dir)
        if (!record) throw new Error('回收站条目不存在')
        const stored = resolveStoredPath(dir, record, record.name || id)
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
    let cleared = 0
    for (const entry of listing.entries) {
      const entryId = entry && entry.id ? String(entry.id) : ''
      if (!entryId) continue
      try {
        const { dir } = resolveEntryDir(entryId)
        await safeRemove(dir)
        cleared += 1
      } catch {
        /* best effort */
      }
    }
    await ensureRoot()
    return { cleared }
  }

  /** Resolve the on-disk stored payload path for a trashed entry id (best effort). */
  async function storedPathOf(id) {
    const cleanId = String(id || '').trim()
    if (!cleanId) return ''
    try {
      const { dir } = resolveEntryDir(cleanId)
      const record = await readOrigin(dir)
      if (!record) return ''
      return resolveStoredPath(dir, record, record.name)
    } catch {
      return ''
    }
  }

  return { root: trashRoot, trash, list, restore, remove, empty, storedPathOf }
}

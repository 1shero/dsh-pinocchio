/**
 * Host custom wallpaper store under `<DATA_DIR>/wallpapers/`.
 *
 * Owns disk persistence, image format/size validation, safe id generation and
 * file resolution for `/api/pinocchio/wallpaper`. All metadata writes are
 * atomic (`.tmp` + rename) and serialized per store instance.
 */
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { sanitizeWallpaperId } from '../src/core/settings-schema.js'

export const WALLPAPER_DIR_NAME = 'wallpapers'
export const WALLPAPER_INDEX_FILE = 'index.json'
export const MAX_WALLPAPER_BYTES = 20 * 1024 * 1024
export const WALLPAPER_ROUTE_PREFIX = '/api/pinocchio/wallpaper?id='

const MIME_TO_EXT = Object.freeze({
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/bmp': '.bmp',
  'image/avif': '.avif',
})

const EXT_TO_MIME = Object.freeze({
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
})

/** Detect the real image MIME type from magic bytes (never trust file name alone). */
export function detectImageMime(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return ''
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return 'image/png'
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg'
  if (buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x38) return 'image/gif'
  if (buffer[0] === 0x42 && buffer[1] === 0x4d) return 'image/bmp'
  if (
    buffer.length >= 12 &&
    buffer[0] === 0x52 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46 &&
    buffer[3] === 0x46 &&
    buffer[8] === 0x57 &&
    buffer[9] === 0x45 &&
    buffer[10] === 0x42 &&
    buffer[11] === 0x50
  ) {
    return 'image/webp'
  }
  if (buffer.length >= 12 && buffer[4] === 0x66 && buffer[5] === 0x74 && buffer[6] === 0x79 && buffer[7] === 0x70) {
    const brand = buffer.subarray(8, 12).toString('ascii')
    if (brand === 'avif' || brand === 'avis' || brand === 'mif1' || brand === 'msf1') return 'image/avif'
  }
  return ''
}

function cleanDisplayName(raw) {
  const base = String(raw || '')
    .replace(/[\0\r\n]/g, '')
    .split(/[\\/]+/)
    .pop()
  const trimmed = String(base || '')
    .trim()
    .slice(0, 120)
  return trimmed || '自定义壁纸'
}

function stripBase64Prefix(raw) {
  const text = String(raw || '').trim()
  const comma = text.indexOf(',')
  if (text.startsWith('data:') && comma >= 0) return text.slice(comma + 1).trim()
  return text
}

function toPublicItem(entry) {
  return {
    id: entry.id,
    name: entry.name,
    mime: entry.mime,
    size: entry.size,
    createdAt: entry.createdAt,
    url: WALLPAPER_ROUTE_PREFIX + encodeURIComponent(entry.id),
  }
}

export function createWallpaperStore(dataDir) {
  const dir = path.resolve(String(dataDir || '.'), WALLPAPER_DIR_NAME)
  const indexPath = path.join(dir, WALLPAPER_INDEX_FILE)
  let writeChain = Promise.resolve()

  function serialize(task) {
    const run = writeChain.then(task)
    writeChain = run.catch(() => {})
    return run
  }

  function safeFilePath(fileName) {
    const safe = String(fileName || '')
    if (!safe || safe.includes('/') || safe.includes('\\') || safe.includes('\0') || safe.includes('..')) {
      return ''
    }
    const resolved = path.resolve(dir, safe)
    if (!resolved.startsWith(dir + path.sep)) return ''
    return resolved
  }

  async function readIndex() {
    try {
      const raw = await fs.readFile(indexPath, 'utf8')
      const parsed = JSON.parse(raw)
      const list = Array.isArray(parsed && parsed.items) ? parsed.items : []
      const clean = []
      const seen = new Set()
      for (const item of list) {
        if (!item || typeof item !== 'object') continue
        const id = sanitizeWallpaperId(item.id)
        const file = typeof item.file === 'string' ? item.file.trim() : ''
        if (!id || seen.has(id) || !safeFilePath(file)) continue
        const ext = path.extname(file).toLowerCase()
        const mime = EXT_TO_MIME[ext] || ''
        if (!mime) continue
        seen.add(id)
        clean.push({
          id,
          file,
          name: cleanDisplayName(item.name || file),
          mime,
          size: Number.isFinite(Number(item.size)) && Number(item.size) >= 0 ? Math.round(Number(item.size)) : 0,
          createdAt: Number.isFinite(Number(item.createdAt)) ? Number(item.createdAt) : 0,
        })
      }
      return clean
    } catch {
      return []
    }
  }

  async function writeIndex(items) {
    await fs.mkdir(dir, { recursive: true })
    const temp = indexPath + '.tmp'
    await fs.writeFile(temp, JSON.stringify({ version: 1, items }, null, 2) + '\n', 'utf8')
    await fs.rename(temp, indexPath)
  }

  async function listPresentEntries() {
    const entries = await readIndex()
    const present = []
    for (const entry of entries) {
      const filePath = safeFilePath(entry.file)
      if (!filePath) continue
      try {
        const stat = await fs.stat(filePath)
        if (stat.isFile()) {
          present.push(Object.assign({}, entry, { size: stat.size }))
        }
      } catch {
        // Drop entries whose underlying file was removed externally.
      }
    }
    return present
  }

  async function list() {
    const entries = await listPresentEntries()
    return { items: entries.map(toPublicItem) }
  }

  function importWallpaper(payload) {
    return serialize(async () => {
      const source = payload && typeof payload === 'object' ? payload : {}
      const rawBase64 = stripBase64Prefix(source.data)
      if (!rawBase64) throw Object.assign(new Error('缺少图片数据'), { code: 'EBADREQ' })
      // Pre-check encoded length before allocating the decoded buffer (~4/3 ratio + whitespace slack).
      const maxEncoded = Math.ceil((MAX_WALLPAPER_BYTES * 4) / 3) + 1024
      if (rawBase64.length > maxEncoded) {
        throw Object.assign(new Error('图片不能超过 20 MB'), { code: 'ETOOBIG' })
      }
      const buffer = Buffer.from(rawBase64, 'base64')
      if (buffer.length === 0) throw Object.assign(new Error('图片内容为空'), { code: 'EBADREQ' })
      if (buffer.length > MAX_WALLPAPER_BYTES) {
        throw Object.assign(new Error('图片不能超过 20 MB'), { code: 'ETOOBIG' })
      }
      const detectedMime = detectImageMime(buffer)
      const declaredMime = String(source.mediaType || '')
        .trim()
        .toLowerCase()
      const mime = detectedMime || (MIME_TO_EXT[declaredMime] ? declaredMime : '')
      if (!detectedMime || !MIME_TO_EXT[mime]) {
        throw Object.assign(new Error('仅支持 PNG / JPG / WebP / GIF / BMP / AVIF 图片'), { code: 'EBADREQ' })
      }
      const ext = MIME_TO_EXT[mime]
      const id = 'wp-' + Date.now().toString(36) + '-' + crypto.randomUUID().slice(0, 8)
      const file = id + ext
      const filePath = safeFilePath(file)
      await fs.mkdir(dir, { recursive: true })
      const tempFile = filePath + '.tmp'
      await fs.writeFile(tempFile, buffer)
      await fs.rename(tempFile, filePath)

      const entry = {
        id,
        file,
        name: cleanDisplayName(source.name || file),
        mime,
        size: buffer.length,
        createdAt: Date.now(),
      }
      const existing = await listPresentEntries()
      const next = [entry].concat(existing.filter((item) => item.id !== id))
      await writeIndex(next)
      return {
        ok: true,
        item: toPublicItem(entry),
        items: next.map(toPublicItem),
      }
    })
  }

  function remove(rawId) {
    return serialize(async () => {
      const id = sanitizeWallpaperId(rawId)
      if (!id) throw Object.assign(new Error('无效壁纸 id'), { code: 'EBADREQ' })
      const existing = await listPresentEntries()
      const target = existing.find((entry) => entry.id === id) || null
      const next = existing.filter((entry) => entry.id !== id)
      if (target) {
        const filePath = safeFilePath(target.file)
        if (filePath) {
          try {
            await fs.unlink(filePath)
          } catch (error) {
            if (!error || error.code !== 'ENOENT') throw error
          }
        }
        await writeIndex(next)
      }
      return {
        ok: true,
        id,
        removed: Boolean(target),
        items: next.map(toPublicItem),
      }
    })
  }

  async function resolveFile(rawId) {
    const id = sanitizeWallpaperId(rawId)
    if (!id) throw Object.assign(new Error('缺少或无效壁纸 id'), { code: 'EBADREQ' })
    const entries = await readIndex()
    const target = entries.find((entry) => entry.id === id)
    if (!target) throw Object.assign(new Error('壁纸不存在'), { code: 'ENOENT' })
    const filePath = safeFilePath(target.file)
    if (!filePath) throw Object.assign(new Error('壁纸路径非法'), { code: 'EBADREQ' })
    const stat = await fs.stat(filePath)
    if (!stat.isFile()) throw Object.assign(new Error('壁纸不是文件'), { code: 'EBADREQ' })
    return {
      id: target.id,
      file: filePath,
      mime: target.mime,
      size: stat.size,
      name: target.name,
    }
  }

  return { dir, list, importWallpaper, remove, resolveFile }
}

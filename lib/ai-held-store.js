/**
 * Host-side permanent store for AI composer "Held Messages" (待发消息).
 *
 * Persists strictly under `<DATA_DIR>/ai-panel/held-messages/` (`index.json` +
 * `blobs/<blobId>.bin`), completely isolated from `lib/cache.js` (`cache/`), so
 * clearing caches never deletes held messages or their attachments.
 *
 * Attachment policy mirrors `deepseek-ai/deepseek-harness`:
 *   - Images (`image/png`, `image/jpeg`, `image/webp`, `image/gif`): follow
 *     Host `ctx.attachments.imageLimits` (defaults: 50 MiB per image, 20 images
 *     per message, 200 MiB aggregate per message, non-empty bytes).
 *   - Generic files (`kind === 'file'`): no artificial size or count cap, and
 *     0-byte empty files are valid.
 *
 * Zero module-level mutable state; all instance state lives inside the factory.
 */
import crypto, { randomUUID } from 'node:crypto'
import path from 'node:path'
import { rawFs as fs, rawFsp as fsp } from './raw-fs.js'

const SCHEMA_VERSION = 1
const RELATIVE_DIR = path.join('ai-panel', 'held-messages')
const INDEX_FILE = 'index.json'
const BLOBS_DIR = 'blobs'
const BLOB_ID_RE = /^[a-f0-9-]{8,64}$/i
const RETRYABLE_FS_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])

export const NATIVE_IMAGE_MEDIA_TYPES = Object.freeze(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
export const NATIVE_IMAGE_LIMITS = Object.freeze({
  maxImageBytes: 50 * 1024 * 1024,
  maxImagesPerMessage: 20,
  maxMessageImageBytes: 200 * 1024 * 1024,
  maxImagePixels: 64_000_000,
  maxImageDimension: 65_535,
  mediaTypes: NATIVE_IMAGE_MEDIA_TYPES,
})
export const MAX_HELD_ITEMS = 500
export const MAX_HELD_TEXT_CHARS = 200_000
const DEFAULT_SOFT_DELETE_TTL_MS = 15_000
const DEFAULT_ORPHAN_GRACE_MS = 60_000
const DEFAULT_REF_CHECK_TIMEOUT_MS = 1500
const MAX_REF_CHECK_PATHS = 64

function cleanStr(value) {
  return typeof value === 'string' ? value.trim() : value === undefined || value === null ? '' : String(value).trim()
}

function cleanTextPreserve(value) {
  return typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value)
}

function finiteTs(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback
}

function positiveInt(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback
}

function normalizeMediaType(value) {
  const s = cleanStr(value).toLowerCase()
  return s === 'image/jpg' ? 'image/jpeg' : s
}

function inferImageMediaType(name, declared) {
  const norm = normalizeMediaType(declared)
  if (norm) return norm
  const text = cleanStr(name)
  const dot = text.lastIndexOf('.')
  if (dot < 0) return ''
  const ext = text.slice(dot + 1).toLowerCase()
  if (ext === 'png') return 'image/png'
  if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg'
  if (ext === 'webp') return 'image/webp'
  if (ext === 'gif') return 'image/gif'
  return ''
}

function sanitizeFileName(raw, fallback = '附件') {
  const text = cleanStr(raw)
    .split(/[\\/]/)
    .pop()
    ?.replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
  return text ? text.slice(0, 200) : fallback
}

function normalizeReferences(list) {
  if (!Array.isArray(list)) return []
  const seen = new Set()
  const next = []
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue
    const rawPath = cleanStr(raw.path)
    if (!rawPath) continue
    const key = rawPath
      .replace(/[\\/]+/g, '\\')
      .replace(/\\+$/, '')
      .toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    const fallbackName =
      rawPath
        .split(/[\\/]+/)
        .filter(Boolean)
        .pop() || rawPath
    next.push({
      path: rawPath,
      name: cleanStr(raw.name) || fallbackName,
    })
  }
  return next
}

function normalizeAttachmentMeta(raw) {
  if (!raw || typeof raw !== 'object') return null
  const blobId = cleanStr(raw.blobId)
  if (!BLOB_ID_RE.test(blobId)) return null
  const name = sanitizeFileName(raw.name, '附件')
  const declared = inferImageMediaType(name, raw.mediaType)
  const kind =
    raw.kind === 'image' || (raw.kind !== 'file' && NATIVE_IMAGE_MEDIA_TYPES.includes(declared)) ? 'image' : 'file'
  const mediaType = kind === 'image' ? declared || 'image/png' : declared || 'application/octet-stream'
  const size = Number.isFinite(Number(raw.size)) && Number(raw.size) >= 0 ? Math.floor(Number(raw.size)) : 0
  const fingerprint = cleanStr(raw.fingerprint) || `${mediaType}:${size}:${blobId}`
  return { blobId, kind, name, mediaType, size, fingerprint }
}

function normalizeRecord(raw, fallbackNow) {
  if (!raw || typeof raw !== 'object') return null
  const id = cleanStr(raw.id)
  if (!id) return null
  const text = cleanTextPreserve(raw.text).slice(0, MAX_HELD_TEXT_CHARS)
  const references = normalizeReferences(raw.references)
  const attachments = Array.isArray(raw.attachments) ? raw.attachments.map(normalizeAttachmentMeta).filter(Boolean) : []
  if (!text.trim() && references.length === 0 && attachments.length === 0) return null
  const createdAt = finiteTs(raw.createdAt, fallbackNow)
  const updatedAt = finiteTs(raw.updatedAt, createdAt)
  return {
    id,
    text,
    references,
    attachments,
    sessionId: cleanStr(raw.sessionId),
    sessionTitle: cleanStr(raw.sessionTitle).slice(0, 120),
    workspacePath: cleanStr(raw.workspacePath),
    workspaceTitle: cleanStr(raw.workspaceTitle).slice(0, 120),
    pinned: raw.pinned === true,
    createdAt,
    updatedAt,
  }
}

function cloneRecord(rec) {
  if (!rec) return null
  return {
    ...rec,
    references: rec.references.map((r) => ({ ...r })),
    attachments: rec.attachments.map((a) => ({ ...a })),
  }
}

/** Retry sleep without `.unref()` so transient NTFS retry promises always settle (pitfalls.md #32). */
function retrySleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function renameWithRetry(src, dest) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      await fsp.rename(src, dest)
      return
    } catch (error) {
      if (!error || !RETRYABLE_FS_CODES.has(error.code) || attempt === 4) throw error
      await retrySleep(25 * (attempt + 1))
    }
  }
}

async function atomicWriteJson(filePath, payload) {
  const dir = path.dirname(filePath)
  await fsp.mkdir(dir, { recursive: true })
  const tmp = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
  const data = JSON.stringify(payload, null, 2)
  await fsp.writeFile(tmp, data, 'utf8')
  try {
    await renameWithRetry(tmp, filePath)
  } catch (error) {
    await fsp.unlink(tmp).catch(() => {})
    throw error
  }
}

function formatMiB(bytes) {
  const mb = Number(bytes) / (1024 * 1024)
  return (mb >= 10 ? Math.round(mb) : Number(mb.toFixed(1))) + ' MiB'
}

export function resolveEffectiveImageLimits(hostLimits) {
  const src = hostLimits && typeof hostLimits === 'object' ? hostLimits : {}
  let mediaTypes = NATIVE_IMAGE_MEDIA_TYPES
  if (Array.isArray(src.mediaTypes) && src.mediaTypes.length > 0) {
    const allowed = new Set(src.mediaTypes.map(normalizeMediaType))
    const filtered = NATIVE_IMAGE_MEDIA_TYPES.filter((t) => allowed.has(t))
    if (filtered.length > 0) mediaTypes = Object.freeze(filtered)
  }
  return Object.freeze({
    maxImageBytes: positiveInt(src.maxImageBytes, NATIVE_IMAGE_LIMITS.maxImageBytes),
    maxImagesPerMessage: positiveInt(src.maxImagesPerMessage, NATIVE_IMAGE_LIMITS.maxImagesPerMessage),
    maxMessageImageBytes: positiveInt(src.maxMessageImageBytes, NATIVE_IMAGE_LIMITS.maxMessageImageBytes),
    maxImagePixels: positiveInt(src.maxImagePixels, NATIVE_IMAGE_LIMITS.maxImagePixels),
    maxImageDimension: positiveInt(src.maxImageDimension, NATIVE_IMAGE_LIMITS.maxImageDimension),
    mediaTypes,
  })
}

export function validateHeldAttachments(attachments, hostLimits) {
  const list = Array.isArray(attachments) ? attachments : []
  const limits = resolveEffectiveImageLimits(hostLimits)
  const images = list.filter((a) => a && a.kind === 'image')
  if (images.length > limits.maxImagesPerMessage) {
    return {
      ok: false,
      code: 'TOO_MANY_IMAGES',
      error: `单条消息最多附加 ${limits.maxImagesPerMessage} 张图片`,
    }
  }
  let totalImageBytes = 0
  for (const img of images) {
    if (!limits.mediaTypes.includes(normalizeMediaType(img.mediaType))) {
      return {
        ok: false,
        code: 'UNSUPPORTED_IMAGE_TYPE',
        error: `图片「${img.name || '图片'}」格式不支持（仅 PNG/JPEG/WebP/GIF）`,
      }
    }
    const size = Number(img.size) || 0
    if (size <= 0) {
      return {
        ok: false,
        code: 'INVALID_IMAGE_DATA',
        error: `图片「${img.name || '图片'}」内容为空`,
      }
    }
    if (size > limits.maxImageBytes) {
      return {
        ok: false,
        code: 'IMAGE_TOO_LARGE',
        error: `图片「${img.name || '图片'}」超过单张上限 ${formatMiB(limits.maxImageBytes)}`,
      }
    }
    totalImageBytes += size
  }
  if (totalImageBytes > limits.maxMessageImageBytes) {
    return {
      ok: false,
      code: 'IMAGES_TOO_LARGE',
      error: `图片合计超过 ${formatMiB(limits.maxMessageImageBytes)} 上限`,
    }
  }
  return { ok: true, limits }
}

/**
 * Factory creating a Host held-messages store.
 *
 * @param {object} deps
 * @param {string} deps.dataDir Permanent Host data directory (`<DATA_DIR>`).
 * @param {() => object|null} [deps.getImageLimits] Live Host `attachments.imageLimits` accessor.
 * @param {number} [deps.softDeleteTtlMs] Retention window for soft-deleted undo items (default 15s).
 * @param {number} [deps.orphanGraceMs] Minimum age before startup orphan blob sweep deletes an unreferenced file.
 * @param {(event: object) => void} [deps.onLog] Optional diagnostic logger.
 */
export function createAiHeldStore(deps = {}) {
  const dataDir = cleanStr(deps.dataDir)
  const rootDir = dataDir ? path.join(dataDir, RELATIVE_DIR) : ''
  const indexPath = rootDir ? path.join(rootDir, INDEX_FILE) : ''
  const blobsDir = rootDir ? path.join(rootDir, BLOBS_DIR) : ''
  const getImageLimits = typeof deps.getImageLimits === 'function' ? deps.getImageLimits : () => null
  const softDeleteTtlMs = positiveInt(deps.softDeleteTtlMs, DEFAULT_SOFT_DELETE_TTL_MS)
  const orphanGraceMs = positiveInt(deps.orphanGraceMs, DEFAULT_ORPHAN_GRACE_MS)
  const onLog = typeof deps.onLog === 'function' ? deps.onLog : () => {}

  let loaded = false
  let revision = 0
  /** @type {Array<object>} */
  let items = []
  /** @type {Map<string, { item: object, undoToken: string, expiresAt: number, timer: any }>} */
  const softDeleted = new Map()
  /** @type {Map<string, object>} */
  const pendingBlobs = new Map()
  let writeQueue = Promise.resolve()

  function assertSafeBlobId(rawId) {
    const id = cleanStr(rawId)
    if (!BLOB_ID_RE.test(id)) {
      const err = new Error('非法的附件标识')
      err.code = 'EBADREQ'
      throw err
    }
    return id
  }

  function blobPathOf(rawId) {
    const id = assertSafeBlobId(rawId)
    if (!blobsDir) {
      const err = new Error('持久化目录未配置')
      err.code = 'ENOENT'
      throw err
    }
    const resolvedDir = path.resolve(blobsDir)
    const target = path.resolve(resolvedDir, `${id}.bin`)
    if (!target.startsWith(resolvedDir + path.sep)) {
      const err = new Error('非法的附件路径')
      err.code = 'EBADREQ'
      throw err
    }
    return target
  }

  function ensureLoadedSync() {
    if (loaded) return
    loaded = true
    if (!indexPath) return
    try {
      const raw = fs.readFileSync(indexPath, 'utf8')
      const parsed = JSON.parse(raw)
      if (!parsed || typeof parsed !== 'object') return
      revision =
        Number.isFinite(Number(parsed.revision)) && Number(parsed.revision) >= 0
          ? Math.floor(Number(parsed.revision))
          : 0
      const now = Date.now()
      const list = Array.isArray(parsed.items) ? parsed.items : []
      const seen = new Set()
      const next = []
      for (const entry of list) {
        const norm = normalizeRecord(entry, now)
        if (!norm || seen.has(norm.id)) continue
        seen.add(norm.id)
        next.push(norm)
      }
      items = next
    } catch (error) {
      if (!error || error.code !== 'ENOENT') {
        onLog({ event: 'held-store-load-error', message: String((error && error.message) || error).slice(0, 120) })
      }
    }
  }

  function isBlobReferenced(blobId) {
    if (pendingBlobs.has(blobId)) return true
    for (const item of items) {
      if (item.attachments.some((a) => a.blobId === blobId)) return true
    }
    for (const entry of softDeleted.values()) {
      if (entry.item.attachments.some((a) => a.blobId === blobId)) return true
    }
    return false
  }

  async function unlinkBlobsIfUnreferenced(blobIds) {
    if (!blobsDir || !Array.isArray(blobIds) || blobIds.length === 0) return
    for (const rawId of new Set(blobIds)) {
      if (!BLOB_ID_RE.test(String(rawId || ''))) continue
      if (isBlobReferenced(rawId)) continue
      try {
        await fsp.unlink(blobPathOf(rawId))
      } catch (error) {
        if (!error || error.code !== 'ENOENT') {
          onLog({ event: 'held-blob-unlink-error', message: String((error && error.message) || error).slice(0, 100) })
        }
      }
    }
  }

  function enqueueWrite(task) {
    const run = writeQueue.then(task, task)
    writeQueue = run.catch(() => {})
    return run
  }

  async function persistIndex() {
    if (!indexPath) return
    await atomicWriteJson(indexPath, {
      schemaVersion: SCHEMA_VERSION,
      revision,
      items,
    })
  }

  function currentLimits() {
    let raw = null
    try {
      raw = getImageLimits()
    } catch {
      raw = null
    }
    return resolveEffectiveImageLimits(raw)
  }

  /**
   * Stream raw binary bytes straight into `<DATA_DIR>/ai-panel/held-messages/blobs/<blobId>.bin`.
   * Zero base64 inflation, respects native DSH image limits for images and unlimited size (incl. 0-byte) for files.
   */
  async function saveBlobStream({ stream, name, mediaType, kind }) {
    ensureLoadedSync()
    if (!blobsDir) throw new Error('持久化目录未配置')
    if (!stream || typeof stream[Symbol.asyncIterator] !== 'function') {
      const err = new Error('缺少二进制流数据')
      err.code = 'EBADREQ'
      throw err
    }
    const cleanName = sanitizeFileName(name, '附件')
    const inferred = inferImageMediaType(cleanName, mediaType)
    const limits = currentLimits()
    const resolvedKind =
      kind === 'image' || (kind !== 'file' && NATIVE_IMAGE_MEDIA_TYPES.includes(inferred)) ? 'image' : 'file'
    const resolvedMediaType = resolvedKind === 'image' ? inferred : inferred || 'application/octet-stream'

    if (resolvedKind === 'image' && !limits.mediaTypes.includes(resolvedMediaType)) {
      const err = new Error(`图片「${cleanName}」格式不支持（仅 PNG/JPEG/WebP/GIF）`)
      err.code = 'EBADREQ'
      throw err
    }

    await fsp.mkdir(blobsDir, { recursive: true })
    const blobId = randomUUID()
    const finalPath = blobPathOf(blobId)
    const tempPath = `${finalPath}.${process.pid}.part`
    const out = fs.createWriteStream(tempPath)
    const hash = crypto.createHash('sha256')
    let streamErr = null
    out.on('error', (err) => {
      if (!streamErr) streamErr = err || new Error('附件写入失败')
    })

    let totalBytes = 0
    let tooLarge = false
    try {
      for await (const chunk of stream) {
        if (streamErr) throw streamErr
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        if (buf.length === 0) continue
        totalBytes += buf.length
        if (resolvedKind === 'image' && totalBytes > limits.maxImageBytes) {
          tooLarge = true
          break
        }
        hash.update(buf)
        if (!out.write(buf)) {
          await new Promise((resolve, reject) => {
            const onDrain = () => {
              out.off('error', onErr)
              resolve()
            }
            const onErr = (err) => {
              out.off('drain', onDrain)
              reject(err)
            }
            out.once('drain', onDrain)
            out.once('error', onErr)
          })
        }
      }
      if (streamErr) throw streamErr
      await new Promise((resolve, reject) => {
        const onFinish = () => {
          out.off('error', onErr)
          resolve()
        }
        const onErr = (err) => {
          out.off('finish', onFinish)
          reject(err)
        }
        out.once('finish', onFinish)
        out.once('error', onErr)
        out.end()
      })
    } catch (error) {
      try {
        out.destroy()
      } catch {
        /* ignore */
      }
      await fsp.unlink(tempPath).catch(() => {})
      throw error
    }

    if (tooLarge) {
      await fsp.unlink(tempPath).catch(() => {})
      const err = new Error(`图片「${cleanName}」超过单张上限 ${formatMiB(limits.maxImageBytes)}`)
      err.code = 'ETOOLARGE'
      throw err
    }
    if (resolvedKind === 'image' && totalBytes === 0) {
      await fsp.unlink(tempPath).catch(() => {})
      const err = new Error(`图片「${cleanName}」内容为空`)
      err.code = 'EBADREQ'
      throw err
    }

    try {
      await renameWithRetry(tempPath, finalPath)
    } catch (error) {
      await fsp.unlink(tempPath).catch(() => {})
      throw error
    }

    const digest = hash.digest('hex').slice(0, 16)
    const meta = {
      blobId,
      kind: resolvedKind,
      name: cleanName,
      mediaType: resolvedMediaType,
      size: totalBytes,
      fingerprint: `${resolvedMediaType}:${totalBytes}:${digest}`,
    }
    pruneStalePendingBlobs()
    pendingBlobs.set(blobId, { ...meta, createdAt: Date.now() })
    return { ...meta }
  }

  function pruneStalePendingBlobs(nowMs = Date.now(), maxAgeMs = Math.min(orphanGraceMs, 15 * 60 * 1000)) {
    for (const [bid, entry] of pendingBlobs.entries()) {
      if (!entry || nowMs - (Number(entry.createdAt) || 0) >= maxAgeMs) {
        pendingBlobs.delete(bid)
      }
    }
  }

  /**
   * Decode and persist an inline base64 attachment (fallback for small payloads / tests).
   */
  async function writeInlineAttachment(raw) {
    if (!raw || typeof raw !== 'object') {
      const err = new Error('附件格式无效')
      err.code = 'EBADREQ'
      throw err
    }
    const cleanName = sanitizeFileName(raw.name, '附件')
    const inferred = inferImageMediaType(cleanName, raw.mediaType)
    const resolvedKind =
      raw.kind === 'image' || (raw.kind !== 'file' && NATIVE_IMAGE_MEDIA_TYPES.includes(inferred)) ? 'image' : 'file'
    const encoded = typeof raw.data === 'string' ? raw.data : ''
    const bytes = Buffer.from(encoded, 'base64')
    if (bytes.toString('base64') !== encoded) {
      const err = new Error(`附件「${cleanName}」数据不是规范的 base64`)
      err.code = 'EBADREQ'
      throw err
    }
    async function* singleChunk() {
      if (bytes.length > 0) yield bytes
    }
    return saveBlobStream({
      stream: singleChunk(),
      name: cleanName,
      mediaType: raw.mediaType || inferred,
      kind: resolvedKind,
    })
  }

  /**
   * Resolve incoming attachment specs (either pre-streamed `blobId` refs or inline base64)
   * and return `{ metas, newlyCreatedIds }` so callers can roll back on index failure.
   */
  async function materializeAttachments(blobRefs, inlineAttachments) {
    const metas = []
    const newlyCreatedIds = []
    const seenBlobIds = new Set()

    const refs = Array.isArray(blobRefs) ? blobRefs : []
    for (const ref of refs) {
      const norm = normalizeAttachmentMeta(ref)
      if (!norm) {
        const err = new Error('无效的附件引用标识')
        err.code = 'EBADREQ'
        throw err
      }
      if (seenBlobIds.has(norm.blobId)) continue
      const pending = pendingBlobs.get(norm.blobId)
      const existing = pending || findAttachmentMetaByBlobId(norm.blobId)
      if (!existing) {
        // Verify file actually exists on disk before trusting client ref
        const filePath = blobPathOf(norm.blobId)
        const st = await fsp.stat(filePath)
        if (!st.isFile()) throw Object.assign(new Error('附件文件不存在'), { code: 'ENOENT' })
        metas.push({ ...norm, size: st.size })
      } else {
        metas.push({
          blobId: existing.blobId,
          kind: existing.kind,
          name: norm.name || existing.name,
          mediaType: existing.mediaType,
          size: existing.size,
          fingerprint: existing.fingerprint,
        })
      }
      seenBlobIds.add(norm.blobId)
    }

    const inlines = Array.isArray(inlineAttachments) ? inlineAttachments : []
    try {
      for (const inline of inlines) {
        const meta = await writeInlineAttachment(inline)
        newlyCreatedIds.push(meta.blobId)
        if (!seenBlobIds.has(meta.blobId)) {
          metas.push(meta)
          seenBlobIds.add(meta.blobId)
        }
      }
    } catch (error) {
      for (const id of newlyCreatedIds) {
        pendingBlobs.delete(id)
        await fsp.unlink(blobPathOf(id)).catch(() => {})
      }
      throw error
    }

    return { metas, newlyCreatedIds }
  }

  function findAttachmentMetaByBlobId(blobId) {
    for (const item of items) {
      const found = item.attachments.find((a) => a.blobId === blobId)
      if (found) return found
    }
    for (const entry of softDeleted.values()) {
      const found = entry.item.attachments.find((a) => a.blobId === blobId)
      if (found) return found
    }
    return null
  }

  function list(opts = {}) {
    ensureLoadedSync()
    const since = Number(opts && opts.sinceRevision)
    if (Number.isFinite(since) && since > 0 && since === revision) {
      return {
        ok: true,
        unchanged: true,
        revision,
      }
    }
    return {
      ok: true,
      revision,
      items: items.map(cloneRecord),
    }
  }

  function get(id) {
    ensureLoadedSync()
    const clean = cleanStr(id)
    const found = items.find((it) => it.id === clean)
    return found ? cloneRecord(found) : null
  }

  async function create(input = {}) {
    return enqueueWrite(async () => {
      ensureLoadedSync()
      if (items.length >= MAX_HELD_ITEMS) {
        throw Object.assign(new Error(`待发列表已达上限（${MAX_HELD_ITEMS} 条），请先清理部分条目`), {
          code: 'ELIMIT',
        })
      }
      const text = cleanTextPreserve(input.text)
      if (text.length > MAX_HELD_TEXT_CHARS) {
        throw Object.assign(new Error(`待发文本超过 ${MAX_HELD_TEXT_CHARS} 字符上限`), { code: 'EBADREQ' })
      }
      const references = normalizeReferences(input.references)
      const { metas, newlyCreatedIds } = await materializeAttachments(input.blobRefs, input.attachments)
      const rollbackNew = async () => {
        for (const id of newlyCreatedIds) {
          pendingBlobs.delete(id)
          await fsp.unlink(blobPathOf(id)).catch(() => {})
        }
        for (const meta of metas) {
          if (meta && pendingBlobs.has(meta.blobId)) {
            pendingBlobs.delete(meta.blobId)
            await unlinkBlobsIfUnreferenced([meta.blobId]).catch(() => {})
          }
        }
      }
      if (!text.trim() && references.length === 0 && metas.length === 0) {
        await rollbackNew()
        throw Object.assign(new Error('待发消息不能为空'), { code: 'EBADREQ' })
      }
      const check = validateHeldAttachments(metas, currentLimits())
      if (!check.ok) {
        await rollbackNew()
        throw Object.assign(new Error(check.error), { code: 'EBADREQ', reason: check.code })
      }
      const now = Date.now()
      const record = {
        id: 'held_' + randomUUID(),
        text,
        references,
        attachments: metas,
        sessionId: cleanStr(input.sessionId),
        sessionTitle: cleanStr(input.sessionTitle).slice(0, 120),
        workspacePath: cleanStr(input.workspacePath),
        workspaceTitle: cleanStr(input.workspaceTitle).slice(0, 120),
        pinned: input.pinned === true,
        createdAt: now,
        updatedAt: now,
      }
      const prevItems = items
      const prevRevision = revision
      items = items.concat([record])
      revision += 1
      try {
        await persistIndex()
      } catch (error) {
        items = prevItems
        revision = prevRevision
        await rollbackNew()
        throw error
      }
      for (const a of metas) pendingBlobs.delete(a.blobId)
      return { ok: true, revision, item: cloneRecord(record) }
    })
  }

  async function update(input = {}) {
    return enqueueWrite(async () => {
      ensureLoadedSync()
      const id = cleanStr(input.id)
      const index = items.findIndex((it) => it.id === id)
      if (index < 0) {
        throw Object.assign(new Error('待发消息不存在或已被移除'), { code: 'ENOENT' })
      }
      const current = items[index]
      const nextText = input.text !== undefined ? cleanTextPreserve(input.text) : current.text
      if (nextText.length > MAX_HELD_TEXT_CHARS) {
        throw Object.assign(new Error(`待发文本超过 ${MAX_HELD_TEXT_CHARS} 字符上限`), { code: 'EBADREQ' })
      }
      const nextRefs = input.references !== undefined ? normalizeReferences(input.references) : current.references

      const hasAttChange =
        Array.isArray(input.keepAttachmentIds) ||
        Array.isArray(input.addBlobRefs) ||
        Array.isArray(input.addAttachments)
      let nextAtts = current.attachments
      let removedBlobIds = []
      let newlyCreatedIds = []

      if (hasAttChange) {
        const keepSet = Array.isArray(input.keepAttachmentIds)
          ? new Set(input.keepAttachmentIds.map(cleanStr).filter(Boolean))
          : new Set(current.attachments.map((a) => a.blobId))
        const kept = current.attachments.filter((a) => keepSet.has(a.blobId))
        removedBlobIds = current.attachments.filter((a) => !keepSet.has(a.blobId)).map((a) => a.blobId)
        const materialized = await materializeAttachments(input.addBlobRefs, input.addAttachments)
        newlyCreatedIds = materialized.newlyCreatedIds
        const seen = new Set(kept.map((a) => a.blobId))
        nextAtts = kept.slice()
        for (const added of materialized.metas) {
          if (seen.has(added.blobId)) continue
          seen.add(added.blobId)
          nextAtts.push(added)
        }
      }

      const rollbackNew = async () => {
        for (const bid of newlyCreatedIds) {
          pendingBlobs.delete(bid)
          await fsp.unlink(blobPathOf(bid)).catch(() => {})
        }
        for (const meta of nextAtts) {
          if (meta && pendingBlobs.has(meta.blobId)) {
            pendingBlobs.delete(meta.blobId)
            await unlinkBlobsIfUnreferenced([meta.blobId]).catch(() => {})
          }
        }
      }

      if (!nextText.trim() && nextRefs.length === 0 && nextAtts.length === 0) {
        await rollbackNew()
        throw Object.assign(new Error('待发消息不能为空'), { code: 'EBADREQ' })
      }
      const check = validateHeldAttachments(nextAtts, currentLimits())
      if (!check.ok) {
        await rollbackNew()
        throw Object.assign(new Error(check.error), { code: 'EBADREQ', reason: check.code })
      }

      const updated = {
        ...current,
        text: nextText,
        references: nextRefs,
        attachments: nextAtts,
        pinned: input.pinned !== undefined ? input.pinned === true : current.pinned,
        sessionId: input.sessionId !== undefined ? cleanStr(input.sessionId) : current.sessionId,
        sessionTitle:
          input.sessionTitle !== undefined ? cleanStr(input.sessionTitle).slice(0, 120) : current.sessionTitle,
        workspacePath: input.workspacePath !== undefined ? cleanStr(input.workspacePath) : current.workspacePath,
        workspaceTitle:
          input.workspaceTitle !== undefined ? cleanStr(input.workspaceTitle).slice(0, 120) : current.workspaceTitle,
        updatedAt: Date.now(),
      }
      const prevItems = items
      const prevRevision = revision
      items = items.slice()
      items[index] = updated
      revision += 1
      try {
        await persistIndex()
      } catch (error) {
        items = prevItems
        revision = prevRevision
        await rollbackNew()
        throw error
      }
      for (const a of nextAtts) pendingBlobs.delete(a.blobId)
      if (removedBlobIds.length > 0) {
        await unlinkBlobsIfUnreferenced(removedBlobIds).catch(() => {})
      }
      return { ok: true, revision, item: cloneRecord(updated) }
    })
  }

  async function remove(input = {}) {
    return enqueueWrite(async () => {
      ensureLoadedSync()
      const id = cleanStr(typeof input === 'string' ? input : input.id)
      const soft = typeof input === 'object' && input !== null ? input.soft !== false : true
      const index = items.findIndex((it) => it.id === id)
      if (index < 0) {
        return { ok: true, revision, deleted: false }
      }
      const removed = items[index]
      const prevItems = items
      const prevRevision = revision
      items = items.slice(0, index).concat(items.slice(index + 1))
      revision += 1
      try {
        await persistIndex()
      } catch (error) {
        items = prevItems
        revision = prevRevision
        throw error
      }

      const blobIds = removed.attachments.map((a) => a.blobId)
      if (soft) {
        const existingSoft = softDeleted.get(id)
        if (existingSoft && existingSoft.timer) clearTimeout(existingSoft.timer)
        const undoToken = randomUUID()
        const timer = setTimeout(() => {
          const cur = softDeleted.get(id)
          if (!cur || cur.undoToken !== undoToken) return
          softDeleted.delete(id)
          unlinkBlobsIfUnreferenced(blobIds).catch(() => {})
        }, softDeleteTtlMs)
        if (timer && typeof timer.unref === 'function') timer.unref()
        softDeleted.set(id, {
          item: cloneRecord(removed),
          undoToken,
          expiresAt: Date.now() + softDeleteTtlMs,
          timer,
        })
        return { ok: true, revision, deleted: true, undoToken }
      }

      await unlinkBlobsIfUnreferenced(blobIds).catch(() => {})
      return { ok: true, revision, deleted: true }
    })
  }

  async function restore(input = {}) {
    return enqueueWrite(async () => {
      ensureLoadedSync()
      const id = cleanStr(typeof input === 'string' ? input : input.id)
      const undoToken = typeof input === 'object' && input !== null ? cleanStr(input.undoToken) : ''
      const entry = softDeleted.get(id)
      if (!entry || (undoToken && entry.undoToken !== undoToken)) {
        return { ok: false, reason: 'expired', error: '撤销已超时或条目不可恢复', revision }
      }
      if (entry.timer) clearTimeout(entry.timer)
      if (items.some((it) => it.id === id)) {
        softDeleted.delete(id)
        return { ok: true, revision, item: get(id) }
      }
      const prevItems = items
      const prevRevision = revision
      items = items.concat([cloneRecord(entry.item)])
      revision += 1
      try {
        await persistIndex()
      } catch (error) {
        items = prevItems
        revision = prevRevision
        throw error
      }
      softDeleted.delete(id)
      return { ok: true, revision, item: cloneRecord(entry.item) }
    })
  }

  /**
   * Resolve one stored blob for HTTP streaming (`GET /api/pinocchio/held-blob?id=...`)
   * or Host-side direct staging (`aiHeldStageForSession`).
   */
  async function resolveBlobFile(rawBlobId) {
    ensureLoadedSync()
    const blobId = assertSafeBlobId(rawBlobId)
    const meta = pendingBlobs.get(blobId) || findAttachmentMetaByBlobId(blobId)
    if (!meta) {
      const err = new Error('附件不存在')
      err.code = 'ENOENT'
      throw err
    }
    const file = blobPathOf(blobId)
    const st = await fsp.stat(file)
    if (!st.isFile()) {
      const err = new Error('附件不存在')
      err.code = 'ENOENT'
      throw err
    }
    return {
      file,
      blobId,
      kind: meta.kind,
      name: meta.name,
      mime: meta.mediaType || 'application/octet-stream',
      size: st.size,
      fingerprint: meta.fingerprint,
    }
  }

  /**
   * Non-blocking local path existence check with strict per-path timeout so
   * offline network drives or UNC shares never hang the RPC.
   */
  async function checkRefPaths(rawPaths, opts = {}) {
    const timeoutMs = positiveInt(opts.timeoutMs, DEFAULT_REF_CHECK_TIMEOUT_MS)
    const maxPaths = positiveInt(opts.maxPaths, MAX_REF_CHECK_PATHS)
    const list = Array.isArray(rawPaths) ? rawPaths : []
    const unique = []
    const seen = new Set()
    for (const raw of list) {
      const p = cleanStr(raw)
      if (!p) continue
      const key = p
        .replace(/[\\/]+/g, '\\')
        .replace(/\\+$/, '')
        .toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      unique.push(p)
      if (unique.length >= maxPaths) break
    }
    const exists = {}
    const checkOne = async (targetPath) => {
      let timer = null
      try {
        const outcome = await Promise.race([
          fsp.access(targetPath).then(
            () => 'ok',
            (err) => (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR') ? 'missing' : 'unknown'),
          ),
          new Promise((resolve) => {
            timer = setTimeout(() => resolve('timeout'), timeoutMs)
          }),
        ])
        if (outcome === 'ok') exists[targetPath] = true
        else if (outcome === 'missing') exists[targetPath] = false
      } finally {
        if (timer) clearTimeout(timer)
      }
    }
    const concurrency = Math.min(8, Math.max(1, unique.length))
    let cursor = 0
    await Promise.all(
      Array.from({ length: concurrency }, async () => {
        while (cursor < unique.length) {
          const next = unique[cursor]
          cursor += 1
          await checkOne(next)
        }
      }),
    )
    return { ok: true, exists }
  }

  /**
   * Best-effort startup garbage collection for orphaned `.bin` / `.part` files
   * older than `orphanGraceMs` inside `blobsDir`.
   */
  async function sweepOrphanBlobs(optsOrNow = Date.now()) {
    ensureLoadedSync()
    if (!blobsDir) return { removed: 0 }
    const nowMs =
      optsOrNow && typeof optsOrNow === 'object'
        ? Number(optsOrNow.nowMs) || Date.now()
        : Number(optsOrNow) || Date.now()
    const graceMs =
      optsOrNow && typeof optsOrNow === 'object' && Number.isFinite(Number(optsOrNow.minAgeMs))
        ? Math.max(0, Number(optsOrNow.minAgeMs))
        : orphanGraceMs
    pruneStalePendingBlobs(nowMs, graceMs)
    let entries
    try {
      entries = await fsp.readdir(blobsDir, { withFileTypes: true })
    } catch (error) {
      if (error && error.code === 'ENOENT') return { removed: 0 }
      throw error
    }
    let removed = 0
    for (const ent of entries) {
      if (!ent.isFile()) continue
      const name = ent.name
      let blobId = ''
      if (name.endsWith('.bin')) {
        blobId = name.slice(0, -4)
        if (BLOB_ID_RE.test(blobId) && isBlobReferenced(blobId)) continue
      } else if (!name.endsWith('.part')) {
        continue
      }
      const full = path.join(blobsDir, name)
      try {
        const st = await fsp.stat(full)
        if (nowMs - st.mtimeMs < graceMs) continue
        await fsp.unlink(full)
        removed += 1
      } catch {
        /* ignore races */
      }
    }
    return { removed }
  }

  function dispose() {
    for (const entry of softDeleted.values()) {
      if (entry && entry.timer) clearTimeout(entry.timer)
    }
    softDeleted.clear()
    pendingBlobs.clear()
  }

  return {
    rootDir,
    indexPath,
    blobsDir,
    list,
    get,
    create,
    update,
    remove,
    restore,
    saveBlobStream,
    resolveBlobFile,
    checkRefPaths,
    sweepOrphanBlobs,
    dispose,
  }
}

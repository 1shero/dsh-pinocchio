/**
 * HTTP transport for the Pinocchio Host half.
 *
 * `index.js` is the RPC dispatch/composition root and was also owning the two
 * browser-facing routes (`/api/pinocchio/pdf`, `/api/pinocchio/rpc`) plus
 * their response helpers. That made the composition root the only place with
 * transport details — status codes, headers, range parsing, auth wording — and
 * left them untestable without booting the Host. This module owns that boundary:
 * it validates the request, writes the response, and delegates every filesystem
 * operation to the injected `handle`/`lib/core` path (this file never owns file
 * IO beyond streaming the already-validated PDF).
 *
 * Inputs: `appendLog(record)` (owned by index.js), `handle(action, payload)`
 * (the RPC dispatcher), and the Host `ctx` at registration time.
 * Outputs: route registrations plus the pure `parseByteRange` helper.
 * Side effects: `webServer.register`, `appendLog`, response writes, and one
 * `createReadStream` per successful PDF body request.
 */
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { rawFs, rawFsp as fsp } from './raw-fs.js'

const { createReadStream, createWriteStream } = rawFs

export const RPC_ROUTE = '/api/pinocchio/rpc'
export const PDF_ROUTE = '/api/pinocchio/pdf'
export const WALLPAPER_ROUTE = '/api/pinocchio/wallpaper'
export const UPLOAD_ROUTE = '/api/pinocchio/upload'
export const HELD_BLOB_ROUTE = '/api/pinocchio/held-blob'
export const SESSION_UPLOAD_ROUTE = '/api/pinocchio/session-upload'
export const BUNDLE_ROUTE_PREFIX = '/api/pinocchio/bundle/'
export const MAX_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024
export const MAX_RPC_BODY_BYTES = 64 * 1024 * 1024
const UPLOAD_RESERVED_WIN_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i
export const CHUNK_NAMES = Object.freeze([
  'shiki',
  'katex',
  'prism',
  'toaster',
  'workspace-manager',
  'theme-light',
  'ui-overlays',
])

const DEFAULT_BUNDLE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// Only a frame/document embed may pull bytes: blocks <img>/fetch/CORS use.
const PDF_EMBED_DESTINATIONS = ['iframe', 'embed', 'object', 'document', 'frame']
// Custom wallpaper bytes are loaded by CSS background-image / <img> tags.
const WALLPAPER_DESTINATIONS = ['image', 'empty', 'document']
// Held-message blobs are loaded by <img> thumbnails or fetch() for composer hydration.
const HELD_BLOB_DESTINATIONS = ['image', 'empty']
// Lazy JS chunks are loaded via <script> tags or HEAD revalidation fetch.
const BUNDLE_DESTINATIONS = ['script', 'empty']

/**
 * Parse a single-range `Range` header into the byte slice to serve.
 *
 * Mirrors the browser contract the PDF viewer relies on: one range only,
 * `bytes=start-end`, open-ended `bytes=start-`, and suffix `bytes=-n`.
 * @param {number} size total file size in bytes
 * @param {string|undefined} header raw `Range` header value
 * @returns {{status: 200|206|416, start: number, end: number}} inclusive slice;
 *   `status: 416` means the caller must answer 416 and ignore `start`/`end`.
 */
export function parseByteRange(size, header) {
  const total = Number(size) || 0
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(header || '').trim())
  let start = 0
  let end = total - 1
  let status = 200
  if (match) {
    if (match[1] === '' && match[2] === '') return { status: 416, start, end }
    if (match[1] === '') {
      // Suffix range: last N bytes.
      const suffix = Math.min(total, Number(match[2]) || 0)
      start = Math.max(0, total - suffix)
    } else {
      start = Math.min(Number(match[1]) || 0, Math.max(0, total - 1))
      if (match[2] !== '') end = Math.min(Number(match[2]), total - 1)
    }
    if (start > end || start >= total) return { status: 416, start, end }
    status = 206
  }
  return { status, start, end }
}

/**
 * @param {{
 *   appendLog: (record: object) => void,
 *   handle: (action: string, payload: unknown) => Promise<unknown>,
 *   resolveWallpaper?: (id: string) => Promise<{file: string, mime: string, size: number, name?: string}>,
 * }} deps
 * @returns {{register: (ctx: object) => () => void, parseByteRange: typeof parseByteRange,
 *   sendJson: Function, sendStatus: Function, readBody: Function, resolvePdfPath: Function}}
 */
export function createHttpRoutes({
  appendLog,
  handle,
  resolveWallpaper,
  saveHeldBlob,
  resolveHeldBlob,
  uploadSessionStream,
  onUploaded,
  beforeOverwrite,
  beginWrite,
  endWrite,
  bundleDir = DEFAULT_BUNDLE_DIR,
}) {
  const etagByChunk = new Map()
  const uploadCommitQueues = new Map()

  function withDirUploadLock(dirKey, fn) {
    const prev = uploadCommitQueues.get(dirKey) || Promise.resolve()
    const run = prev.then(fn, fn)
    const tracked = run.catch(() => {})
    uploadCommitQueues.set(dirKey, tracked)
    tracked.finally(() => {
      if (uploadCommitQueues.get(dirKey) === tracked) uploadCommitQueues.delete(dirKey)
    })
    return run
  }

  function attachStreamCloseGuard(res, stream) {
    if (res && typeof res.on === 'function' && stream && typeof stream.destroy === 'function') {
      res.on('close', () => {
        if (!stream.destroyed) {
          try {
            stream.destroy()
          } catch {
            /* ignore */
          }
        }
      })
    }
  }
  function sendJson(res, status, value) {
    try {
      res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      })
      res.end(JSON.stringify(value))
    } catch (error) {
      appendLog({ event: 'send-error', message: String((error && error.message) || error) })
    }
  }

  /** Plain-text response for the streaming route (no JSON envelope). */
  function sendStatus(res, status) {
    try {
      res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
      res.end(String(status))
    } catch (error) {
      appendLog({ event: 'send-error', message: String((error && error.message) || error) })
    }
  }

  async function readBody(req) {
    const chunks = []
    let total = 0
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
      total += buf.length
      if (total > MAX_RPC_BODY_BYTES) {
        throw Object.assign(new Error('请求体过大'), { code: 'ETOOLARGE' })
      }
      chunks.push(buf)
    }
    return Buffer.concat(chunks).toString('utf8')
  }

  /**
   * Validate a path for the PDF route. Only absolute paths to an existing regular
   * file ending in `.pdf` are accepted: the route must never become a generic file
   * reader.
   * @param {string} raw query value
   * @returns {Promise<{file: string, size: number}>} resolved absolute path and size
   */
  async function resolvePdfPath(raw) {
    const value = String(raw || '')
    if (!value) throw Object.assign(new Error('缺少 path'), { code: 'EBADREQ' })
    if (value.indexOf('\0') >= 0) throw Object.assign(new Error('路径含空字节'), { code: 'EBADREQ' })
    if (!path.isAbsolute(value)) throw Object.assign(new Error('只接受绝对路径'), { code: 'EBADREQ' })
    const file = path.resolve(value)
    if (path.extname(file).toLowerCase() !== '.pdf') {
      throw Object.assign(new Error('只允许 PDF'), { code: 'EBADREQ' })
    }
    const stat = await fsp.stat(file)
    if (!stat.isFile()) throw Object.assign(new Error('不是文件'), { code: 'EBADREQ' })
    return { file, size: stat.size }
  }

  // Streamed PDF bytes for the embedded viewer: a GET route so the browser can
  // read the file directly (Range requests, no base64, no 32MB cap).
  async function servePdf(ctx, req, res) {
    try {
      // Same browser credential the RPC route relies on.
      const connection = ctx.get('connection')
      if (connection && typeof connection.requestRejection === 'function') {
        const rejection = connection.requestRejection({ headers: req.headers })
        if (rejection) {
          appendLog({ event: 'pdf-route-rejected', status: rejection })
          return sendStatus(res, rejection)
        }
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') return sendStatus(res, 405)
      const destination = String(req.headers['sec-fetch-dest'] || '')
      if (destination && PDF_EMBED_DESTINATIONS.indexOf(destination) < 0) {
        return sendStatus(res, 403)
      }

      const url = new URL(String(req.url || '/'), 'http://localhost')
      const { file, size } = await resolvePdfPath(url.searchParams.get('path') || '')

      // Single byte range is enough for a PDF viewer and keeps this simple.
      const range = parseByteRange(size, req.headers.range)
      if (range.status === 416) return sendStatus(res, 416)
      const { start, end, status } = range
      const contentLength = size === 0 || end < start ? 0 : end - start + 1

      const safeName = path.basename(file).replace(/["\\\r\n]/g, '_')
      const headers = {
        'content-type': 'application/pdf',
        'content-length': String(contentLength),
        'accept-ranges': 'bytes',
        // Inline viewing only: never a download, never sniffed as HTML.
        'content-disposition': `inline; filename*=UTF-8''${encodeURIComponent(safeName)}`,
        'x-content-type-options': 'nosniff',
        'cache-control': 'no-store',
        'content-security-policy': "default-src 'none'; object-src 'none'; frame-ancestors 'self'",
      }
      if (status === 206) headers['content-range'] = `bytes ${start}-${end}/${size}`
      res.writeHead(status, headers)
      if (req.method === 'HEAD' || contentLength === 0) return res.end()
      const stream = createReadStream(file, { start, end })
      stream.on('error', () => {
        try {
          res.destroy()
        } catch (error) {
          /* gone */
        }
      })
      attachStreamCloseGuard(res, stream)
      return stream.pipe(res)
    } catch (error) {
      const message = String((error && error.message) || error)
      appendLog({ event: 'pdf-route-error', message: message.slice(0, 120) })
      return sendStatus(res, error && error.code === 'ENOENT' ? 404 : 400)
    }
  }

  // A resource route is served as GET/HEAD only, so the RPC uses a handler
  // route: it owns the full Node request and accepts the POST body. The
  // request is authenticated with the host's own browser credential, the
  // same check the shipped API routes use.
  async function serveRpc(ctx, req, res) {
    try {
      const connection = ctx.get('connection')
      if (connection && typeof connection.requestRejection === 'function') {
        const rejection = connection.requestRejection({ headers: req.headers })
        if (rejection) {
          appendLog({ event: 'rpc-rejected', status: rejection, origin: String(req.headers.origin || '') })
          return sendJson(res, rejection, { ok: false, error: 'unauthorized' })
        }
      }
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' })
      const raw = await readBody(req)
      let body
      try {
        body = JSON.parse(raw)
      } catch {
        return sendJson(res, 400, { ok: false, error: 'bad json' })
      }
      if (!body || typeof body !== 'object') return sendJson(res, 400, { ok: false, error: 'bad body' })
      const value = await handle(body.action, body.payload)
      return sendJson(res, 200, { ok: true, value })
    } catch (error) {
      const message = String((error && error.message) || error)
      appendLog({ event: 'rpc-error', message })
      return sendJson(res, 200, { ok: false, error: message })
    }
  }

  // Streamed custom wallpaper bytes stored under DATA_DIR/wallpapers.
  async function serveWallpaper(ctx, req, res) {
    try {
      const connection = ctx.get('connection')
      if (connection && typeof connection.requestRejection === 'function') {
        const rejection = connection.requestRejection({ headers: req.headers })
        if (rejection) {
          appendLog({ event: 'wallpaper-route-rejected', status: rejection })
          return sendStatus(res, rejection)
        }
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') return sendStatus(res, 405)
      const destination = String(req.headers['sec-fetch-dest'] || '')
      if (destination && WALLPAPER_DESTINATIONS.indexOf(destination) < 0) {
        return sendStatus(res, 403)
      }
      if (typeof resolveWallpaper !== 'function') return sendStatus(res, 404)

      const url = new URL(String(req.url || '/'), 'http://localhost')
      const resolved = await resolveWallpaper(url.searchParams.get('id') || '')
      const headers = {
        'content-type': resolved.mime || 'application/octet-stream',
        'content-length': String(resolved.size),
        'x-content-type-options': 'nosniff',
        // Each imported wallpaper receives a unique immutable id.
        'cache-control': 'private, max-age=31536000, immutable',
        'content-security-policy': "default-src 'none'",
      }
      res.writeHead(200, headers)
      if (req.method === 'HEAD') return res.end()
      const stream = createReadStream(resolved.file)
      stream.on('error', () => {
        try {
          res.destroy()
        } catch (error) {
          /* gone */
        }
      })
      attachStreamCloseGuard(res, stream)
      return stream.pipe(res)
    } catch (error) {
      const message = String((error && error.message) || error)
      appendLog({ event: 'wallpaper-route-error', message: message.slice(0, 120) })
      return sendStatus(res, error && error.code === 'ENOENT' ? 404 : 400)
    }
  }

  // Streamed lazy JS chunks (`client-<name>.js`) under a strict allowlist with
  // Weak ETag / 304 and zero-body HEAD from stat.
  async function serveBundle(ctx, req, res) {
    try {
      const connection = ctx.get('connection')
      if (connection && typeof connection.requestRejection === 'function') {
        const rejection = connection.requestRejection({ headers: req.headers })
        if (rejection) {
          appendLog({ event: 'bundle-route-rejected', status: rejection })
          return sendStatus(res, rejection)
        }
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        appendLog({ event: 'bundle-route-rejected', status: 405, method: String(req.method || '') })
        return sendStatus(res, 405)
      }
      const destination = String(req.headers['sec-fetch-dest'] || '')
      if (destination && BUNDLE_DESTINATIONS.indexOf(destination) < 0) {
        appendLog({ event: 'bundle-route-rejected', status: 403, reason: 'bad-dest', dest: destination })
        return sendStatus(res, 403)
      }

      const rawPathname = new URL(String(req.url || '/'), 'http://localhost').pathname
      if (!rawPathname.startsWith(BUNDLE_ROUTE_PREFIX)) return sendStatus(res, 404)
      const tail = rawPathname.slice(BUNDLE_ROUTE_PREFIX.length)
      const match = /^([a-z0-9-]+)\.js$/.exec(tail)
      if (!match || CHUNK_NAMES.indexOf(match[1]) < 0) return sendStatus(res, 404)

      const chunkName = match[1]
      const file = path.join(bundleDir, 'client-' + chunkName + '.js')
      let stat = null
      try {
        stat = await fsp.stat(file)
      } catch (error) {
        if (error && error.code === 'ENOENT') {
          appendLog({ event: 'bundle-route-error', status: 404, reason: 'enoent', chunk: chunkName, file })
          return sendStatus(res, 404)
        }
        throw error
      }
      if (!stat || !stat.isFile()) return sendStatus(res, 404)

      const mtimeMs = Math.trunc(Number(stat.mtimeMs) || 0)
      const size = Number(stat.size) || 0
      const cached = etagByChunk.get(chunkName)
      let etag = cached && cached.mtimeMs === mtimeMs && cached.size === size ? cached.etag : ''
      if (!etag) {
        etag = `W/"${size}-${mtimeMs}"`
        etagByChunk.set(chunkName, { mtimeMs, size, etag })
      }

      const headers = {
        'content-type': 'application/javascript; charset=utf-8',
        'content-length': String(size),
        etag,
        'cache-control': 'no-cache',
        'x-content-type-options': 'nosniff',
      }
      const inm = String(req.headers['if-none-match'] || '').trim()
      if (inm && inm === etag) {
        res.writeHead(304, { etag, 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff' })
        return res.end()
      }
      res.writeHead(200, headers)
      if (req.method === 'HEAD') return res.end()
      const stream = createReadStream(file)
      stream.on('error', () => {
        try {
          res.destroy()
        } catch (error) {
          /* gone */
        }
      })
      attachStreamCloseGuard(res, stream)
      return stream.pipe(res)
    } catch (error) {
      const message = String((error && error.message) || error)
      appendLog({ event: 'bundle-route-error', message: message.slice(0, 120) })
      return sendStatus(res, error && error.code === 'ENOENT' ? 404 : 500)
    }
  }

  /**
   * Resolve and validate destination path for streaming external file upload.
   * Rejects path traversal (`..`), NUL bytes, non-absolute `destDir`, or
   * invalid filename characters.
   */
  async function resolveUploadTarget(destDirRaw, relPathRaw) {
    const destDirStr = String(destDirRaw || '').trim()
    const relRaw = String(relPathRaw || '').trim()
    if (!destDirStr) throw Object.assign(new Error('缺少目标目录'), { code: 'EBADREQ' })
    if (destDirStr.indexOf('\0') >= 0 || relRaw.indexOf('\0') >= 0) {
      throw Object.assign(new Error('路径含空字节'), { code: 'EBADREQ' })
    }
    if (!path.isAbsolute(destDirStr)) {
      throw Object.assign(new Error('目标目录必须为绝对路径'), { code: 'EBADREQ' })
    }
    const baseDir = path.resolve(destDirStr)
    const dirStat = await fsp.stat(baseDir)
    if (!dirStat.isDirectory()) throw Object.assign(new Error('目标不是目录'), { code: 'EBADREQ' })
    const realBaseDir = await fsp.realpath(baseDir)

    const normalizedRel = relRaw.replace(/\\/g, '/').replace(/^\/+/, '')
    if (!normalizedRel) throw Object.assign(new Error('缺少文件名'), { code: 'EBADREQ' })
    if (/^[a-zA-Z]:/.test(normalizedRel)) {
      throw Object.assign(new Error('相对路径非法'), { code: 'EBADREQ' })
    }
    const segments = normalizedRel.split('/').filter(Boolean)
    if (segments.length === 0) throw Object.assign(new Error('缺少文件名'), { code: 'EBADREQ' })
    for (const seg of segments) {
      if (
        seg === '.' ||
        seg === '..' ||
        /[\x00-\x1f:*?"<>|]/.test(seg) ||
        /[. ]$/.test(seg) ||
        UPLOAD_RESERVED_WIN_RE.test(seg)
      ) {
        throw Object.assign(new Error(`非法路径段: ${seg}`), { code: 'EBADREQ' })
      }
    }
    const target = path.resolve(baseDir, ...segments)
    const relCheck = path.relative(baseDir, target)
    if (!relCheck || relCheck === '..' || relCheck.startsWith('..' + path.sep) || path.isAbsolute(relCheck)) {
      throw Object.assign(new Error('路径越界'), { code: 'EBADREQ' })
    }
    // Reject symlinks/junctions inside baseDir that resolve outside realBaseDir.
    const realPrefix = realBaseDir.endsWith(path.sep) ? realBaseDir : realBaseDir + path.sep
    let walkCur = baseDir
    for (const seg of segments) {
      walkCur = path.join(walkCur, seg)
      try {
        const realSeg = await fsp.realpath(walkCur)
        if (realSeg !== realBaseDir && !realSeg.startsWith(realPrefix)) {
          throw Object.assign(new Error('路径越界（符号链接）'), { code: 'EBADREQ' })
        }
      } catch (err) {
        if (err && err.code === 'EBADREQ') throw err
        break
      }
    }
    return { baseDir, target, parentDir: path.dirname(target), name: segments[segments.length - 1] }
  }

  async function pickUniqueUploadTarget(target) {
    try {
      await fsp.lstat(target)
    } catch {
      return target
    }
    const dir = path.dirname(target)
    const ext = path.extname(target)
    const base = path.basename(target, ext)
    for (let i = 1; i < 1000; i += 1) {
      const candidate = path.join(dir, `${base} (${i})${ext}`)
      try {
        await fsp.lstat(candidate)
      } catch {
        return candidate
      }
    }
    throw new Error('无法生成不冲突的目标名')
  }

  async function closeWriteStreamSafely(out) {
    if (!out) return
    await new Promise((resolve) => {
      let settled = false
      const done = () => {
        if (settled) return
        settled = true
        resolve()
      }
      const timer = setTimeout(done, 1000)
      if (typeof timer.unref === 'function') timer.unref()
      out.once('close', () => {
        clearTimeout(timer)
        done()
      })
      try {
        out.destroy()
      } catch {
        clearTimeout(timer)
        done()
      }
    })
  }

  // Streamed external file upload (browser fallback when local path is unavailable).
  // Streams directly to a `.part` temp file up to MAX_UPLOAD_BYTES (2 GB) and
  // atomically renames into place, cleaning `.part` on error or client abort.
  async function serveUpload(ctx, req, res) {
    let tempFile = ''
    let writeSuppressedDir = ''
    try {
      const connection = ctx.get('connection')
      if (connection && typeof connection.requestRejection === 'function') {
        const rejection = connection.requestRejection({ headers: req.headers })
        if (rejection) {
          appendLog({ event: 'upload-route-rejected', status: rejection })
          return sendJson(res, rejection, { ok: false, error: 'unauthorized' })
        }
      }
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' })

      const url = new URL(String(req.url || '/'), 'http://localhost')
      const destDir = url.searchParams.get('destDir') || ''
      const relPath = url.searchParams.get('relPath') || url.searchParams.get('name') || ''
      const conflictRaw = String(url.searchParams.get('conflict') || 'rename')
      const conflict = conflictRaw === 'overwrite' || conflictRaw === 'skip' ? conflictRaw : 'rename'
      const declaredLen = Number(req.headers['content-length'])
      if (Number.isFinite(declaredLen) && declaredLen > MAX_UPLOAD_BYTES) {
        return sendJson(res, 413, { ok: false, error: '单文件超过 2GB 上传上限' })
      }

      const resolved = await resolveUploadTarget(destDir, relPath)
      await fsp.mkdir(resolved.parentDir, { recursive: true })

      let preStat = null
      try {
        preStat = await fsp.lstat(resolved.target)
      } catch {
        preStat = null
      }
      if (preStat) {
        if (conflict === 'skip') {
          let drained = 0
          for await (const chunk of req) {
            drained += Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(String(chunk || ''))
            if (drained > MAX_UPLOAD_BYTES) {
              return sendJson(res, 413, { ok: false, error: '单文件超过 2GB 上传上限' })
            }
          }
          return sendJson(res, 200, { ok: true, value: { path: resolved.target, skipped: true, bytes: 0 } })
        }
        if (conflict === 'overwrite' && preStat.isDirectory()) {
          throw Object.assign(new Error('不能用文件覆盖同名文件夹'), { code: 'EBADREQ' })
        }
      }

      tempFile = path.join(resolved.parentDir, `.dsh-upload-${randomUUID().slice(0, 8)}.part`)
      const out = createWriteStream(tempFile)
      let streamError = null
      const onOutError = (err) => {
        if (!streamError) streamError = err || new Error('写入失败')
      }
      out.on('error', onOutError)
      let written = 0
      let tooLarge = false
      try {
        for await (const chunk of req) {
          if (streamError) throw streamError
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
          written += buf.length
          if (written > MAX_UPLOAD_BYTES) {
            tooLarge = true
            break
          }
          if (!out.write(buf)) {
            await new Promise((resolveWrite, rejectWrite) => {
              const onDrain = () => {
                out.off('error', onErr)
                resolveWrite()
              }
              const onErr = (err) => {
                out.off('drain', onDrain)
                rejectWrite(err)
              }
              out.once('drain', onDrain)
              out.once('error', onErr)
            })
          }
        }
        if (streamError) throw streamError
        if (!tooLarge) {
          await new Promise((resolveClose, rejectClose) => {
            const onFinish = () => {
              out.off('error', onErr)
              resolveClose()
            }
            const onErr = (err) => {
              out.off('finish', onFinish)
              rejectClose(err)
            }
            out.once('finish', onFinish)
            out.once('error', onErr)
            out.end()
          })
        } else {
          await closeWriteStreamSafely(out)
        }
      } catch (streamErr) {
        await closeWriteStreamSafely(out)
        await fsp.unlink(tempFile).catch(() => {})
        tempFile = ''
        throw streamErr
      }

      if (tooLarge) {
        await fsp.unlink(tempFile).catch(() => {})
        tempFile = ''
        return sendJson(res, 413, { ok: false, error: '单文件超过 2GB 上传上限' })
      }

      const finalTarget = await withDirUploadLock(resolved.parentDir.toLowerCase(), async () => {
        if (typeof beginWrite === 'function') {
          beginWrite([resolved.parentDir])
          writeSuppressedDir = resolved.parentDir
        }
        let targetStat = null
        try {
          targetStat = await fsp.lstat(resolved.target)
        } catch {
          targetStat = null
        }
        let dest = resolved.target
        if (targetStat) {
          if (conflict === 'skip') {
            await fsp.unlink(tempFile).catch(() => {})
            tempFile = ''
            return { skipped: true, path: resolved.target }
          }
          if (conflict === 'rename') {
            dest = await pickUniqueUploadTarget(resolved.target)
          } else {
            if (targetStat.isDirectory()) {
              throw Object.assign(new Error('不能用文件覆盖同名文件夹'), { code: 'EBADREQ' })
            }
            if (typeof beforeOverwrite === 'function') beforeOverwrite([dest])
            await fsp.unlink(dest).catch(() => {})
          }
        }
        await fsp.rename(tempFile, dest)
        tempFile = ''
        return { skipped: false, path: dest }
      })

      if (writeSuppressedDir && typeof endWrite === 'function') {
        endWrite([writeSuppressedDir])
        writeSuppressedDir = ''
      }
      if (finalTarget.skipped) {
        return sendJson(res, 200, { ok: true, value: { path: finalTarget.path, skipped: true, bytes: 0 } })
      }
      if (typeof onUploaded === 'function') {
        try {
          await onUploaded({ path: finalTarget.path, dir: resolved.baseDir, bytes: written })
        } catch {
          /* best effort */
        }
      }
      return sendJson(res, 200, {
        ok: true,
        value: { path: finalTarget.path, name: path.basename(finalTarget.path), bytes: written, skipped: false },
      })
    } catch (error) {
      if (writeSuppressedDir && typeof endWrite === 'function') {
        endWrite([writeSuppressedDir])
        writeSuppressedDir = ''
      }
      if (tempFile) await fsp.unlink(tempFile).catch(() => {})
      const message = String((error && error.message) || error || '上传失败')
      appendLog({ event: 'upload-route-error', message: message.slice(0, 140) })
      const status =
        error && error.code === 'EBADREQ'
          ? 400
          : error && error.code === 'ENOENT'
            ? 404
            : error && error.code === 'ETOOLARGE'
              ? 413
              : 500
      return sendJson(res, status, { ok: false, error: message })
    }
  }

  // Streamed permanent held-message attachments: POST stores raw bytes to disk
  // without base64 JSON inflation; GET/HEAD serves thumbnails or composer blobs.
  async function serveHeldBlob(ctx, req, res) {
    try {
      const connection = ctx.get('connection')
      if (connection && typeof connection.requestRejection === 'function') {
        const rejection = connection.requestRejection({ headers: req.headers })
        if (rejection) {
          appendLog({ event: 'held-blob-route-rejected', status: rejection })
          return req.method === 'POST'
            ? sendJson(res, rejection, { ok: false, error: 'unauthorized' })
            : sendStatus(res, rejection)
        }
      }
      const url = new URL(String(req.url || '/'), 'http://localhost')
      if (req.method === 'POST') {
        if (typeof saveHeldBlob !== 'function') {
          return sendJson(res, 503, { ok: false, error: '待发附件存储服务未就绪' })
        }
        const blob = await saveHeldBlob({
          stream: req,
          name: url.searchParams.get('name') || '',
          mediaType: url.searchParams.get('mediaType') || '',
          kind: url.searchParams.get('kind') || '',
        })
        return sendJson(res, 200, { ok: true, blob, value: blob })
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') return sendStatus(res, 405)
      const destination = String(req.headers['sec-fetch-dest'] || '')
      if (destination && HELD_BLOB_DESTINATIONS.indexOf(destination) < 0) {
        return sendStatus(res, 403)
      }
      if (typeof resolveHeldBlob !== 'function') return sendStatus(res, 404)
      const resolved = await resolveHeldBlob(url.searchParams.get('id') || '')
      const safeMime =
        resolved.kind === 'image' && String(resolved.mime || '').startsWith('image/')
          ? resolved.mime
          : 'application/octet-stream'
      const headers = {
        'content-type': safeMime,
        'content-length': String(resolved.size),
        'x-content-type-options': 'nosniff',
        'cache-control': 'private, max-age=3600',
        'content-security-policy': "default-src 'none'",
      }
      res.writeHead(200, headers)
      if (req.method === 'HEAD') return res.end()
      const stream = createReadStream(resolved.file)
      stream.on('error', () => {
        try {
          res.destroy()
        } catch {
          /* gone */
        }
      })
      attachStreamCloseGuard(res, stream)
      return stream.pipe(res)
    } catch (error) {
      const message = String((error && error.message) || error || '待发附件读写失败')
      appendLog({ event: 'held-blob-route-error', code: String((error && error.code) || 'EIO') })
      const status =
        error && error.code === 'EBADREQ'
          ? 400
          : error && error.code === 'ENOENT'
            ? 404
            : error && error.code === 'ETOOLARGE'
              ? 413
              : 500
      return req.method === 'POST' ? sendJson(res, status, { ok: false, error: message }) : sendStatus(res, status)
    }
  }

  // Streamed session attachment upload bridging browser File/Blob straight to
  // Host `fileUploads.uploadImageStream` / `uploadStream` (bypasses 64 MiB JSON RPC).
  async function serveSessionUpload(ctx, req, res) {
    try {
      const connection = ctx.get('connection')
      if (connection && typeof connection.requestRejection === 'function') {
        const rejection = connection.requestRejection({ headers: req.headers })
        if (rejection) {
          appendLog({ event: 'session-upload-route-rejected', status: rejection })
          return sendJson(res, rejection, { ok: false, error: 'unauthorized' })
        }
      }
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' })
      if (typeof uploadSessionStream !== 'function') {
        return sendJson(res, 503, { ok: false, error: '宿主附件流式上传服务未就绪' })
      }
      const url = new URL(String(req.url || '/'), 'http://localhost')
      const sessionId = String(url.searchParams.get('sessionId') || '').trim()
      if (!sessionId) return sendJson(res, 400, { ok: false, error: '缺少 sessionId' })
      const value = await uploadSessionStream({
        sessionId,
        name: url.searchParams.get('name') || '',
        mediaType: url.searchParams.get('mediaType') || '',
        kind: url.searchParams.get('kind') || '',
        stream: req,
      })
      return sendJson(res, 200, { ok: true, value })
    } catch (error) {
      const message = String((error && error.message) || error || '附件上传失败')
      appendLog({ event: 'session-upload-route-error', message: message.slice(0, 140) })
      const status = error && error.code === 'EBADREQ' ? 400 : error && error.code === 'ETOOLARGE' ? 413 : 500
      return sendJson(res, status, { ok: false, error: message })
    }
  }

  /**
   * Register browser routes on the Host webServer.
   * @param {object} ctx Host plugin context carrying `webServer` and `connection`
   * @returns {() => void} disposer that unregisters all routes
   */
  function register(ctx) {
    const disposePdf = ctx.webServer.register({
      kind: 'exact',
      path: PDF_ROUTE,
      handler: (req, res) => servePdf(ctx, req, res),
    })
    const disposeRpc = ctx.webServer.register({
      kind: 'exact',
      path: RPC_ROUTE,
      handler: (req, res) => serveRpc(ctx, req, res),
    })
    const disposeWallpaper = ctx.webServer.register({
      kind: 'exact',
      path: WALLPAPER_ROUTE,
      handler: (req, res) => serveWallpaper(ctx, req, res),
    })
    const disposeUpload = ctx.webServer.register({
      kind: 'exact',
      path: UPLOAD_ROUTE,
      handler: (req, res) => serveUpload(ctx, req, res),
    })
    const disposeHeldBlob = ctx.webServer.register({
      kind: 'exact',
      path: HELD_BLOB_ROUTE,
      handler: (req, res) => serveHeldBlob(ctx, req, res),
    })
    const disposeSessionUpload = ctx.webServer.register({
      kind: 'exact',
      path: SESSION_UPLOAD_ROUTE,
      handler: (req, res) => serveSessionUpload(ctx, req, res),
    })
    // Register one exact handler route per allowlisted chunk: matches the
    // proven DSH `webServer.register({ kind: 'exact', ... })` contract used by
    // `/api/pinocchio/{pdf,rpc,wallpaper}` and avoids prefix trailing-slash
    // / `/api` prefix-ordering mismatches.
    const disposeBundles = CHUNK_NAMES.map((name) =>
      ctx.webServer.register({
        kind: 'exact',
        path: BUNDLE_ROUTE_PREFIX + name + '.js',
        handler: (req, res) => serveBundle(ctx, req, res),
      }),
    )
    return () => {
      disposePdf()
      disposeRpc()
      disposeWallpaper()
      disposeUpload()
      disposeHeldBlob()
      disposeSessionUpload()
      for (const disposeBundle of disposeBundles) disposeBundle()
    }
  }

  return { register, parseByteRange, sendJson, sendStatus, readBody, resolvePdfPath, resolveUploadTarget }
}

/**
 * Layer-2 OS external file drag-drop & AI panel smart drop/paste helpers.
 *
 * Pure classification logic (`classifyAiDropItems`, `isExternalFileDrag`,
 * `isImageDescriptor`) runs in Node without DOM; browser-facing helpers
 * (`resolveLocalFilePath`, `collectDroppedFileItems`, `uploadExternalFileStream`)
 * gracefully degrade when `window` or `FileSystemEntry` APIs are absent.
 */

export const AI_ATTACHMENT_MAX_BYTES = 50 * 1024 * 1024
export const IMAGE_EXTENSIONS = Object.freeze(['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'avif'])
export const UPLOAD_ENDPOINT = '/api/pinocchio/upload'
export const HELD_BLOB_ENDPOINT = '/api/pinocchio/held-blob'
export const SESSION_UPLOAD_ENDPOINT = '/api/pinocchio/session-upload'

function extOf(name) {
  const clean =
    String(name || '')
      .split(/[\\/]/)
      .pop() || ''
  const dot = clean.lastIndexOf('.')
  return dot > 0 ? clean.slice(dot + 1).toLowerCase() : ''
}

export function isImageDescriptor(item) {
  if (!item || typeof item !== 'object') return false
  const mime = String(item.type || '').toLowerCase()
  if (mime.startsWith('image/')) return true
  return IMAGE_EXTENSIONS.includes(extOf(item.name))
}

/**
 * True when a DOM DragEvent carries OS-level files (`Files`) rather than only
 * internal DSH file-manager drag items.
 */
export function isExternalFileDrag(event, hasInternalDrag = false) {
  if (hasInternalDrag) return false
  const dt = event && event.dataTransfer ? event.dataTransfer : null
  if (!dt) return false
  const types = Array.from(dt.types || [])
  if (types.includes('Files')) return true
  if (dt.files && dt.files.length > 0) return true
  return false
}

/**
 * Resolve a local filesystem path from an Electron / host-exposed `File` object,
 * returning `''` in standard browsers where local paths are hidden.
 */
export function resolveLocalFilePath(file, globalObj = typeof window !== 'undefined' ? window : null) {
  if (!file || typeof file !== 'object') return ''
  try {
    if (
      globalObj &&
      globalObj.electron &&
      globalObj.electron.webUtils &&
      typeof globalObj.electron.webUtils.getPathForFile === 'function'
    ) {
      const p = String(globalObj.electron.webUtils.getPathForFile(file) || '').trim()
      if (p) return p
    }
    if (globalObj && globalObj.dsh && typeof globalObj.dsh.getPathForFile === 'function') {
      const p = String(globalObj.dsh.getPathForFile(file) || '').trim()
      if (p) return p
    }
    if (globalObj && globalObj.api && typeof globalObj.api.getPathForFile === 'function') {
      const p = String(globalObj.api.getPathForFile(file) || '').trim()
      if (p) return p
    }
  } catch {
    /* fall back to file.path */
  }
  const direct = typeof file.path === 'string' ? file.path.trim() : ''
  if (direct && (/^[A-Za-z]:[\\/]/.test(direct) || direct.startsWith('/') || direct.startsWith('\\\\'))) {
    return direct
  }
  return ''
}

function readEntryFile(entry) {
  return new Promise((resolve) => {
    try {
      entry.file(
        (file) => resolve(file || null),
        () => resolve(null),
      )
    } catch {
      resolve(null)
    }
  })
}

function readAllDirectoryEntries(reader) {
  return new Promise((resolve) => {
    const all = []
    const step = () => {
      try {
        reader.readEntries(
          (batch) => {
            if (!batch || batch.length === 0) {
              resolve(all)
              return
            }
            all.push(...batch)
            step()
          },
          () => resolve(all),
        )
      } catch {
        resolve(all)
      }
    }
    step()
  })
}

/**
 * Collect dropped OS files/folders from a `DataTransfer`:
 *   - `localPaths`: Electron/Host-resolved local paths (fast native `fileOpStart` copy).
 *   - `streamFiles`: `{ file, relPath }` items for HTTP streaming upload fallback.
 */
export async function collectDroppedFileItems(dataTransfer, globalObj = typeof window !== 'undefined' ? window : null) {
  if (!dataTransfer) return { localPaths: [], streamFiles: [], hasDirectories: false }
  const localPaths = []
  const streamFiles = []
  let hasDirectories = false

  const rawFiles = Array.from(dataTransfer.files || [])
  const rawItems = Array.from(dataTransfer.items || [])

  // First check if every dropped top-level file exposes a local filesystem path.
  const topLocalPaths = rawFiles.map((file) => resolveLocalFilePath(file, globalObj)).filter(Boolean)
  if (rawFiles.length > 0 && topLocalPaths.length === rawFiles.length) {
    return { localPaths: topLocalPaths, streamFiles: [], hasDirectories: false }
  }

  // Otherwise inspect `webkitGetAsEntry` recursively so dropped folders preserve structure.
  const entries = []
  for (const item of rawItems) {
    if (item && typeof item.webkitGetAsEntry === 'function') {
      const entry = item.webkitGetAsEntry()
      if (entry) entries.push(entry)
    }
  }

  if (entries.length > 0) {
    const walkEntry = async (entry, prefix) => {
      if (!entry) return
      if (entry.isFile) {
        const file = await readEntryFile(entry)
        if (!file) return
        const local = resolveLocalFilePath(file, globalObj)
        if (local && !prefix) {
          localPaths.push(local)
        } else {
          streamFiles.push({ file, relPath: prefix ? `${prefix}/${file.name}` : file.name })
        }
      } else if (entry.isDirectory) {
        hasDirectories = true
        const reader = entry.createReader()
        const children = await readAllDirectoryEntries(reader)
        const nextPrefix = prefix ? `${prefix}/${entry.name}` : entry.name
        for (const child of children) {
          await walkEntry(child, nextPrefix)
        }
      }
    }
    for (const entry of entries) {
      await walkEntry(entry, '')
    }
    return { localPaths, streamFiles, hasDirectories }
  }

  for (const file of rawFiles) {
    const local = resolveLocalFilePath(file, globalObj)
    if (local) localPaths.push(local)
    else streamFiles.push({ file, relPath: file.name })
  }
  return { localPaths, streamFiles, hasDirectories }
}

/**
 * Pure smart dispatcher for files/images dropped or pasted into the AI panel / composer:
 *   1. Images (including pasted screenshots without localPath) <= Host maxImageBytes (default 50 MiB) -> `imageAttachments`
 *   2. Non-image items (or oversized images) with `localPath` -> `pathRefs` (`@` reference)
 *   3. Non-image items without `localPath` -> `fileAttachments` (DSH native: no generic file size cap)
 *   4. Oversized images without `localPath` -> `rejected`
 */
export function classifyAiDropItems(items, options = {}) {
  const maxImageBytes =
    Number.isFinite(Number(options && options.maxImageBytes)) && Number(options.maxImageBytes) > 0
      ? Math.floor(Number(options.maxImageBytes))
      : AI_ATTACHMENT_MAX_BYTES
  const imageAttachments = []
  const fileAttachments = []
  const pathRefs = []
  const rejected = []

  for (const raw of Array.isArray(items) ? items : []) {
    if (!raw || typeof raw !== 'object') continue
    const size = Math.max(0, Number(raw.size) || 0)
    const localPath = typeof raw.localPath === 'string' ? raw.localPath.trim() : ''
    const isImage = raw.isClipboardImage === true || isImageDescriptor(raw)

    if (isImage && size <= maxImageBytes) {
      imageAttachments.push(raw)
      continue
    }
    if (localPath) {
      pathRefs.push({ path: localPath, name: raw.name || localPath, dir: raw.dir === true })
      continue
    }
    if (!isImage) {
      fileAttachments.push(raw)
      continue
    }
    const maxMb = Math.round(maxImageBytes / (1024 * 1024))
    rejected.push({
      name: raw.name || '图片',
      size,
      reason: `图片超过 ${maxMb} MiB 上限且无法读取本地路径`,
    })
  }

  return { imageAttachments, fileAttachments, pathRefs, rejected }
}

/**
 * Stream a browser `File` / `Blob` directly to Host `/api/pinocchio/upload`.
 */
export async function uploadExternalFileStream({ destDir, relPath, file, conflict = 'rename', signal, fetchImpl }) {
  const doFetch = typeof fetchImpl === 'function' ? fetchImpl : fetch
  const qs = new URLSearchParams({
    destDir: String(destDir || ''),
    relPath: String(relPath || (file && file.name) || 'file'),
    conflict: conflict === 'overwrite' || conflict === 'skip' ? conflict : 'rename',
  })
  const res = await doFetch(`${UPLOAD_ENDPOINT}?${qs.toString()}`, {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream' },
    body: file,
    signal,
  })
  const json = await res.json().catch(() => null)
  if (!res.ok || !json || json.ok === false) {
    throw new Error((json && json.error) || `上传失败 (${res.status})`)
  }
  return json.value
}

/**
 * Stream a browser `File` / `Blob` directly to Host `/api/pinocchio/held-blob`.
 * Shared by both `src/ai/composer.js` and `src/app.js` (no base64 JSON inflation).
 */
export async function uploadHeldBlobStream({ body, name, mediaType, kind, signal, fetchImpl }) {
  const doFetch = typeof fetchImpl === 'function' ? fetchImpl : fetch
  const qs = new URLSearchParams({
    name: String(name || '附件'),
    kind: kind === 'image' ? 'image' : 'file',
  })
  if (mediaType) qs.set('mediaType', String(mediaType))
  const res = await doFetch(`${HELD_BLOB_ENDPOINT}?${qs.toString()}`, {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream' },
    body,
    signal,
  })
  const json = await res.json().catch(() => null)
  if (!res.ok || !json || json.ok === false) {
    throw new Error((json && json.error) || `附件写入失败 (${res.status})`)
  }
  return json.blob || json.value
}

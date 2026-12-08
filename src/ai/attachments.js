// Image attachments for the AI composer: bounded, deduplicated state plus the
// real prompt content the Host accepts.
//
// The wire shapes below were read from the shipped Host packages, not invented
// (see docs/wiki/ai-parallel/wave7/attachments.md for the full evidence):
//
// - `@deepseek-ai/dsh-api-session-controller` `SessionPromptRequest.content`
//   accepts `PromptContentPart`: `{type:'text',text}`, `{type:'image',mediaType,
//   data,name?}`, and `{type:'file',receiptId}`. `commands.prompt` resolves every
//   `file` receipt through `ctx.fileUploads.resolve`, checks the selected model's
//   image modality, calls `attachments.admitPromptContent` and only then
//   `fileUploads.bindPrompt(...)`. An accepted receipt therefore becomes a
//   durable image block in the user message — this is the model context.
// - `@deepseek-ai/dsh-client-file-upload` `uploadImageStream({sessionId, data,
//   mediaType, name})` stages one prompt image for that Session and returns
//   `{receiptId, image}`. `bindPrompt` fails with `FILE_NOT_STAGED` when the
//   receipt was never staged for the receiving Agent.
//
// Everything here is pure state: no module-level mutable state, no DOM. The
// browser reads a picked File through `readAttachmentFile`, the composer owns
// patching the window state, and the upload itself stays in composer.js.

/** Raster image formats accepted by the Host prompt endpoint. */
export const IMAGE_MEDIA_TYPES = Object.freeze(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

/**
 * Client-side memory bounds. The Host's own defaults are much larger (50 MiB
 * per image, 20 images, 200 MiB per message); a browser composer must not hold
 * that much base64, so the effective limits are the intersection of these caps
 * and whatever the Host reports.
 */
export const CLIENT_IMAGE_LIMITS = Object.freeze({
  maxImageBytes: 8 * 1024 * 1024,
  maxImagesPerMessage: 4,
  maxMessageImageBytes: 12 * 1024 * 1024,
  maxFileBytes: 8 * 1024 * 1024,
  maxFilesPerMessage: 4,
  maxMessageFileBytes: 12 * 1024 * 1024,
})

/** Effective limits when the Host reports none (still bounded by the client). */
export const DEFAULT_IMAGE_LIMITS = Object.freeze({
  ...CLIENT_IMAGE_LIMITS,
  mediaTypes: IMAGE_MEDIA_TYPES,
})

/** Status labels shown in the composer chip. */
export const ATTACHMENT_STATUS_LABELS = Object.freeze({
  ready: '待发送',
  uploading: '上传中…',
  uploaded: '已上传',
  error: '失败',
})

const EXTENSION_TYPES = Object.freeze({
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
})

function positiveInteger(value) {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : 0
}

/** Normalize one media type (the Host accepts the canonical JPEG spelling). */
export function normalizeMediaType(value) {
  const text = String(value === undefined || value === null ? '' : value)
    .trim()
    .toLowerCase()
  return text === 'image/jpg' ? 'image/jpeg' : text
}

/** Resolve the media type from the declared type, falling back to the extension. */
export function inferMediaType(name, declared) {
  const value = normalizeMediaType(declared)
  if (value) return value
  const text = String(name || '')
  const dot = text.lastIndexOf('.')
  if (dot < 0) return ''
  return EXTENSION_TYPES[text.slice(dot + 1).toLowerCase()] || ''
}

/**
 * Effective attachment limits: the Host's limits intersected with the client
 * memory caps. A Host media-type list only narrows the accepted formats.
 * @param {object|null} host accepted Host `attachments.imageLimits` shape.
 * @returns {{maxImageBytes:number,maxImagesPerMessage:number,maxMessageImageBytes:number,mediaTypes:readonly string[]}}
 */
export function resolveLimits(host) {
  const source = host && typeof host === 'object' ? host : {}
  const maxImageBytes = Math.min(
    positiveInteger(source.maxImageBytes) || CLIENT_IMAGE_LIMITS.maxImageBytes,
    CLIENT_IMAGE_LIMITS.maxImageBytes,
  )
  const maxImagesPerMessage = Math.min(
    positiveInteger(source.maxImagesPerMessage) || CLIENT_IMAGE_LIMITS.maxImagesPerMessage,
    CLIENT_IMAGE_LIMITS.maxImagesPerMessage,
  )
  const maxMessageImageBytes = Math.min(
    positiveInteger(source.maxMessageImageBytes) || CLIENT_IMAGE_LIMITS.maxMessageImageBytes,
    CLIENT_IMAGE_LIMITS.maxMessageImageBytes,
  )
  let mediaTypes = IMAGE_MEDIA_TYPES
  if (Array.isArray(source.mediaTypes) && source.mediaTypes.length > 0) {
    const accepted = new Set(source.mediaTypes.map(normalizeMediaType))
    mediaTypes = IMAGE_MEDIA_TYPES.filter((type) => accepted.has(type))
  }
  return Object.freeze({
    maxImageBytes,
    maxImagesPerMessage,
    maxMessageImageBytes,
    mediaTypes: Object.freeze(mediaTypes === IMAGE_MEDIA_TYPES ? mediaTypes.slice() : mediaTypes),
  })
}

/** Human byte size used by the chips and rejection messages. */
export function formatBytes(bytes) {
  const value = Number(bytes)
  if (!Number.isFinite(value) || value <= 0) return '0 B'
  if (value < 1024) return Math.round(value) + ' B'
  if (value < 1024 * 1024) {
    const kb = value / 1024
    return (kb < 10 ? kb.toFixed(1) : String(Math.round(kb))) + ' KB'
  }
  const mb = value / (1024 * 1024)
  return (mb < 10 ? mb.toFixed(1) : String(Math.round(mb))) + ' MB'
}

/**
 * Encode bytes as canonical base64. Canonical matters: the Host rejects
 * non-canonical base64 before storing an upload.
 * @param {Uint8Array} bytes
 * @returns {string}
 */
export function bytesToBase64(bytes) {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || [])
  const chunks = []
  const chunkSize = 0x8000
  for (let index = 0; index < view.length; index += chunkSize) {
    chunks.push(String.fromCharCode.apply(null, view.subarray(index, index + chunkSize)))
  }
  const binary = chunks.join('')
  if (typeof btoa === 'function') return btoa(binary)
  if (typeof Buffer !== 'undefined') return Buffer.from(view).toString('base64')
  throw new Error('当前环境无法编码图片数据')
}

/**
 * Read one browser File/Blob-like object into a candidate. The caller decides
 * the limits; this only reads and encodes.
 * @param {{name?:string,type?:string,size?:number,lastModified?:number,arrayBuffer:()=>Promise<ArrayBuffer>}} file
 * @returns {Promise<{name:string,mediaType:string,size:number,lastModified:number,data:string}>}
 */
export async function readAttachmentFile(file) {
  if (!file || typeof file.arrayBuffer !== 'function') {
    throw new Error('浏览器没有提供可读取的图片文件')
  }
  const buffer = await file.arrayBuffer()
  const bytes = new Uint8Array(buffer)
  const name = String(file.name || '').trim() || '附件'
  const mediaType = inferMediaType(name, file.type)
  return {
    kind: IMAGE_MEDIA_TYPES.indexOf(mediaType) >= 0 ? 'image' : 'file',
    name,
    mediaType: mediaType || 'application/octet-stream',
    size: bytes.byteLength,
    lastModified: Number(file.lastModified) || 0,
    data: bytesToBase64(bytes),
  }
}

/** FNV-1a over the encoded data; used only for O(1) duplicate detection. */
function digestOf(text) {
  let hash = 0x811c9dc5
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

function fingerprintOf(mediaType, size, data) {
  return mediaType + ':' + size + ':' + digestOf(data)
}

function listSize(list) {
  let total = 0
  for (const entry of list) {
    total += Number(entry && entry.size) || 0
  }
  return total
}

/**
 * Validate one candidate against the list it would join.
 * @param {object} candidate `{name, mediaType, size, data}`
 * @param {object[]} list current attachments
 * @param {object} limits effective limits
 * @returns {{ok:boolean,code?:string,error?:string,candidate?:object}}
 */
export function validateCandidate(candidate, list, limits) {
  const current = Array.isArray(list) ? list : []
  const name = String((candidate && candidate.name) || '').trim() || '附件'
  const inferred = inferMediaType(name, candidate && candidate.mediaType)
  const isImage = IMAGE_MEDIA_TYPES.indexOf(inferred) >= 0
  const mediaType = isImage ? inferred : inferred || 'application/octet-stream'
  const dataValue = typeof (candidate && candidate.data) === 'string' ? candidate.data : ''
  if (isImage && !dataValue) {
    return { ok: false, code: 'INVALID_IMAGE_DATA', error: '图片「' + name + '」内容为空或格式不可读' }
  }
  let size = Number(candidate && candidate.size)
  if (!Number.isFinite(size) || size < 0) size = Math.floor((dataValue.length * 3) / 4)
  if (size < 0) {
    return { ok: false, code: 'INVALID_FILE_DATA', error: '附件「' + name + '」内容为空' }
  }
  if (isImage && limits.mediaTypes.indexOf(mediaType) < 0) {
    return { ok: false, code: 'UNSUPPORTED_TYPE', error: '图片「' + name + '」类型不支持（仅 PNG/JPEG/WebP/GIF）' }
  }
  if (!isImage && mediaType.indexOf('image/') === 0) {
    return { ok: false, code: 'UNSUPPORTED_TYPE', error: '图片「' + name + '」类型不支持（仅 PNG/JPEG/WebP/GIF）' }
  }
  if (!isImage && size > (limits.maxFileBytes || CLIENT_IMAGE_LIMITS.maxFileBytes)) {
    return {
      ok: false,
      code: 'FILE_TOO_LARGE',
      error: '附件「' + name + '」超过单个上限 ' + formatBytes(limits.maxFileBytes || CLIENT_IMAGE_LIMITS.maxFileBytes),
    }
  }
  if (isImage && size > limits.maxImageBytes) {
    return {
      ok: false,
      code: 'IMAGE_TOO_LARGE',
      error: '图片「' + name + '」超过单张上限 ' + formatBytes(limits.maxImageBytes),
    }
  }
  const fingerprint = fingerprintOf(mediaType, size, dataValue)
  if (current.some((entry) => entry && entry.fingerprint === fingerprint)) {
    return { ok: false, code: 'DUPLICATE_ATTACHMENT', error: '「' + name + '」已经在待发送列表里' }
  }
  if (isImage && current.length >= limits.maxImagesPerMessage) {
    return {
      ok: false,
      code: 'TOO_MANY_IMAGES',
      error: '一条消息最多附加 ' + limits.maxImagesPerMessage + ' 张图片',
    }
  }
  if (
    !isImage &&
    current.filter((entry) => entry && entry.kind === 'file').length >=
      (limits.maxFilesPerMessage || CLIENT_IMAGE_LIMITS.maxFilesPerMessage)
  ) {
    return {
      ok: false,
      code: 'TOO_MANY_FILES',
      error: '一条消息最多附加 ' + (limits.maxFilesPerMessage || CLIENT_IMAGE_LIMITS.maxFilesPerMessage) + ' 个文件',
    }
  }
  if (isImage && listSize(current) + size > limits.maxMessageImageBytes) {
    return {
      ok: false,
      code: 'IMAGES_TOO_LARGE',
      error: '图片合计超过 ' + formatBytes(limits.maxMessageImageBytes) + ' 上限',
    }
  }
  if (!isImage) {
    const files = current.filter((entry) => entry && entry.kind === 'file')
    if (listSize(files) + size > (limits.maxMessageFileBytes || CLIENT_IMAGE_LIMITS.maxMessageFileBytes)) {
      return {
        ok: false,
        code: 'FILES_TOO_LARGE',
        error:
          '附件合计超过 ' +
          formatBytes(limits.maxMessageFileBytes || CLIENT_IMAGE_LIMITS.maxMessageFileBytes) +
          ' 上限',
      }
    }
  }
  return {
    ok: true,
    candidate: {
      kind: isImage ? 'image' : 'file',
      name,
      mediaType,
      size,
      data: dataValue,
      fingerprint,
      digest: digestOf(dataValue),
    },
  }
}

/**
 * Append candidates in order, enforcing limits and dedupe. Returns a new list;
 * the input is never mutated.
 * @param {object[]} list current attachments
 * @param {object[]} candidates candidates to add
 * @param {object} limits effective limits
 * @returns {{ok:boolean,list:object[],added:object[],rejected:object[]}}
 */
export function addCandidates(list, candidates, limits) {
  let next = Array.isArray(list) ? list.slice() : []
  const added = []
  const rejected = []
  for (const candidate of Array.isArray(candidates) ? candidates : []) {
    const verdict = validateCandidate(candidate, next, limits)
    if (!verdict.ok) {
      rejected.push({
        name: String((candidate && candidate.name) || '图片'),
        code: verdict.code,
        error: verdict.error,
      })
      continue
    }
    const entry = Object.assign({}, verdict.candidate, {
      id: verdict.candidate.fingerprint,
      status: 'ready',
      receiptId: null,
      image: null,
      error: '',
    })
    next = next.concat([entry])
    added.push(entry)
  }
  return { ok: added.length > 0 && rejected.length === 0, list: next, added, rejected }
}

/** Remove one attachment by id; returns the original array when none matched. */
export function removeById(list, id) {
  const current = Array.isArray(list) ? list : []
  const next = current.filter((entry) => !entry || entry.id !== id)
  return next.length === current.length ? current : next
}

/** Remove several attachments by id; returns the original array when none matched. */
export function removeByIds(list, ids) {
  const current = Array.isArray(list) ? list : []
  const wanted = ids instanceof Set ? ids : new Set(Array.isArray(ids) ? ids.map(String) : [])
  if (wanted.size === 0) return current
  const next = current.filter((entry) => !entry || !wanted.has(String(entry.id)))
  return next.length === current.length ? current : next
}

/** Replace one entry's status and fields, preserving identity for other entries. */
export function setAttachmentStatus(list, id, status, patch) {
  const current = Array.isArray(list) ? list : []
  let changed = false
  const next = current.map((entry) => {
    if (!entry || entry.id !== id) return entry
    changed = true
    return Object.assign({}, entry, patch || {}, { status })
  })
  return changed ? next : current
}

/** Mark one entry failed while keeping every other entry intact. */
export function markAttachmentError(list, id, message) {
  return setAttachmentStatus(list, id, 'error', { error: String(message || '图片上传失败') })
}

/** Mark every already-uploaded entry failed (a prompt-level rejection). */
export function markUploadedErrors(list, message) {
  const current = Array.isArray(list) ? list : []
  let changed = false
  const next = current.map((entry) => {
    if (!entry || !entry.receiptId) return entry
    changed = true
    return Object.assign({}, entry, { status: 'error', error: String(message || '图片发送失败') })
  })
  return changed ? next : current
}

/**
 * Apply one accepted Host upload. The encoded data is dropped here: the receipt
 * (plus the durable image reference) is all a later prompt needs, and keeping
 * every base64 payload alive until send is exactly the memory growth the limits
 * exist to prevent.
 */
export function applyUploadResult(list, id, result) {
  const current = Array.isArray(list) ? list : []
  const receiptId = String((result && result.receiptId) || '')
  if (!id || !receiptId) return current
  return current.map((entry) => {
    if (!entry || entry.id !== id) return entry
    return Object.assign({}, entry, {
      status: 'uploaded',
      receiptId,
      image: result && result.image && typeof result.image === 'object' ? result.image : null,
      error: '',
      data: '',
    })
  })
}

/**
 * Build the real `sessionPrompt` content array. Every attachment must already
 * have a Host receipt; the text part is omitted for an image-only prompt.
 * @returns {{ok:true,content:object[]}|{ok:false,code:string,error:string}}
 */
export function buildPromptContent(list, text) {
  const entries = Array.isArray(list) ? list : []
  const trimmed = String(text === undefined || text === null ? '' : text).trim()
  const parts = []
  for (const entry of entries) {
    if (!entry || !entry.receiptId) {
      return {
        ok: false,
        code: 'ATTACHMENT_NOT_UPLOADED',
        error: '附件「' + String((entry && entry.name) || '附件') + '」尚未上传到宿主，不能发送',
      }
    }
    parts.push({ type: 'file', receiptId: String(entry.receiptId) })
  }
  if (trimmed) parts.unshift({ type: 'text', text: trimmed })
  if (parts.length === 0) {
    return { ok: false, code: 'EMPTY_PROMPT', error: '请输入内容或添加图片' }
  }
  return { ok: true, content: parts }
}

/**
 * Render model for the composer chip row. No base64: the view only needs names,
 * sizes, statuses and errors.
 * @param {object[]} list attachments
 * @returns {object[]}
 */
export function attachmentView(list) {
  const entries = Array.isArray(list) ? list : []
  return entries
    .filter((entry) => entry && entry.id)
    .map((entry) => {
      const status =
        entry.status === 'uploading' || entry.status === 'uploaded' || entry.status === 'error' ? entry.status : 'ready'
      return {
        id: String(entry.id),
        kind: entry.kind === 'file' ? 'file' : 'image',
        name: String(entry.name || (entry.kind === 'file' ? '文件' : '图片')),
        mediaType: String(entry.mediaType || ''),
        size: Number(entry.size) || 0,
        sizeLabel: formatBytes(Number(entry.size) || 0),
        status,
        statusLabel: ATTACHMENT_STATUS_LABELS[status],
        error: String(entry.error || ''),
        uploaded: Boolean(entry.receiptId),
        receiptId: entry.receiptId ? String(entry.receiptId) : '',
      }
    })
}

/**
 * Map the Host's attachment failures to explicit user-facing text. This never
 * turns a failure into a success; it only explains which real constraint hit.
 */
export function describeAttachmentError(message) {
  const text = String(message === undefined || message === null ? '' : message)
  if (/does not support image/i.test(text) || /MODEL_DOES_NOT_SUPPORT_IMAGES/.test(text)) {
    return '当前模型不支持图片输入，请切换到支持图片的模型后再发送'
  }
  if (/not accepted by this deployment|UNSUPPORTED_IMAGE_TYPE/i.test(text)) {
    return '宿主不接受这种图片格式（仅 PNG/JPEG/WebP/GIF）'
  }
  if (/not uploaded for this session|FILE_NOT_STAGED/i.test(text)) {
    return '图片上传收据已失效（会话可能已经切换），请重新选择图片'
  }
  if (/exceeds the configured byte limit|IMAGE_TOO_LARGE|IMAGES_TOO_LARGE|TOO_MANY_IMAGES/i.test(text)) {
    return '图片超过宿主的大小或数量限制：' + text
  }
  if (/pixel|dimension|IMAGE_TOO_MANY_PIXELS|IMAGE_DIMENSION_TOO_LARGE/i.test(text)) {
    return '图片尺寸超过宿主限制：' + text
  }
  return text
}

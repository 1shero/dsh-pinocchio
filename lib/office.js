// Office preview through the LibreOfficeKit that ships with the DSH runtime
// (MPL-2.0). One long-lived converter renders the first page of a document to PNG,
// which the preview pane already knows how to display.
//
// The engine is a separate native process, so the converter is disposed after a
// period of inactivity: keeping it alive forever would hold a whole LibreOffice
// instance in memory.
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { pdfError, renderPdfPreview } from './pdf.js'
import { rtfToText } from './rtf.js'
import { keyFor, pdfPath, prunePdf, readPic, writePic } from './cache.js'
import { OFFICE_LIMIT } from './preview.js'

const EXTENSIONS = new Set(['doc', 'docx', 'odt', 'ppt', 'pptx', 'odp', 'xls', 'xlsx', 'ods'])
const SPREADSHEET_EXTENSIONS = new Set(['xls', 'xlsx', 'ods'])
const IDLE_MS = 90 * 1000
// Both caches are deliberately small: an entry is a base64 PNG (hundreds of KB to a
// couple of MB) or a converted PDF on disk. Five documents is enough for browsing a
// folder and keeps the process' retained memory low.
// Images stay hot in memory up to 8 entries; the rest go to the disk tier (20 more).
// Converted PDFs keep a 5-entry hot index; the disk tier holds up to 15 files.
const CACHE_LIMIT = 8
const PDF_CACHE_LIMIT = 5

let converterPromise = null
let converter = null
let idleTimer = null
let lastError = ''
const cache = new Map()
// Keyed by path + mtime + size, mapped to a converted PDF in the on-disk cache.
const pdfCache = new Map()

/** Which Office formats this platform can try to render. */
export function isOfficeFile(name) {
  const ext = String(name || '')
    .split('.')
    .pop()
    .toLowerCase()
  return EXTENSIONS.has(ext)
}

/** Last rendering failure, for diagnostics. */
export function officeError() {
  return lastError
}

// Both entry points validate the same way but answer differently: the PDF route
// returns an `{ok: false, reason}` envelope, the pane preview returns `null` and
// leaves the message in `lastError`. The wording is per entry and stays as is.
const PDF_ENTRY_MESSAGES = Object.freeze({
  unsupported: '不支持的格式',
  unreadable: '无法读取文件',
  notFile: '不是文件',
  tooLarge: '文件超过 64MB',
})

const PANE_ENTRY_MESSAGES = Object.freeze({
  unsupported: '不支持的格式',
  notFile: '不是文件',
  tooLarge: '文件超过 64MB，未生成预览',
})

/** Engine and filesystem messages are bounded before they reach logs or the UI. */
function errorText(error) {
  return String((error && error.message) || error).slice(0, 200)
}

/**
 * Validate a file for either Office entry point and derive its cache identity.
 *
 * The two entries share extension filtering, the byte ceiling (owned by
 * lib/preview.js) and the path + mtime + size key; only the failure wording
 * differs, so the shared part returns a tag and each entry translates it.
 *
 * @param {string} file
 * @returns {Promise<{ok: true, name: string, ext: string, key: string, hash: string}
 *   | {ok: false, failure: 'unsupported'|'unreadable'|'notFile'|'tooLarge', detail?: string}>}
 */
async function inspectOfficeFile(file) {
  const name = String(file || '')
  const ext = path.extname(name).slice(1).toLowerCase()
  if (!EXTENSIONS.has(ext)) return { ok: false, failure: 'unsupported' }
  let stat
  try {
    stat = await fsp.stat(name)
  } catch (error) {
    return { ok: false, failure: 'unreadable', detail: errorText(error) }
  }
  if (!stat.isFile()) return { ok: false, failure: 'notFile' }
  if (stat.size > OFFICE_LIMIT) return { ok: false, failure: 'tooLarge' }
  const key = name + ':' + stat.mtimeMs + ':' + stat.size
  return { ok: true, name, ext, key, hash: keyFor(key) }
}

/**
 * Candidate paths for the kit's entry module. DSH is an Electron app: the runtime
 * lives under `<app>/resources/app.asar.unpacked/dsh/node_modules/...`, but a plain
 * `node` run has no resources directory, so env/argv/executable roots are probed.
 */
function kitCandidates() {
  const roots = []
  const envDir = String(process.env.DSH_RESOURCES_DIR || '').trim()
  if (envDir) {
    roots.push(path.join(envDir, 'app.asar.unpacked'))
    roots.push(envDir)
  }
  for (const arg of process.argv) {
    if (typeof arg !== 'string') continue
    const asar = arg.indexOf('app.asar')
    if (asar > 0) {
      const root = arg.slice(0, asar + 'app.asar'.length)
      roots.push(root.replace(/app\.asar$/, 'app.asar.unpacked'))
    }
  }
  const exeDir = path.dirname(process.execPath || '')
  if (process.resourcesPath) roots.push(path.join(process.resourcesPath, 'app.asar.unpacked'))
  if (exeDir) roots.push(path.join(exeDir, 'resources', 'app.asar.unpacked'))
  const fileName = path.join('dsh', 'node_modules', '@deepseek-ai', 'libreoffice-kit', 'lib', 'index.js')
  return roots.map((root) => path.join(root, fileName))
}

async function loadKit() {
  for (const candidate of kitCandidates()) {
    try {
      await fsp.access(candidate)
    } catch (error) {
      continue
    }
    const module = await import(pathToFileURL(candidate).href)
    if (module && typeof module.createConverter === 'function') return module
  }
  throw new Error('未找到 LibreOffice 引擎')
}

function touchIdle() {
  if (idleTimer) clearTimeout(idleTimer)
  idleTimer = setTimeout(() => {
    dispose().catch(() => {})
  }, IDLE_MS)
  if (idleTimer.unref) idleTimer.unref()
}

async function getConverter() {
  if (converter) return converter
  if (!converterPromise) {
    converterPromise = (async () => {
      const module = await loadKit()
      const instance = await module.createConverter({ timeoutMs: 60000 })
      converter = instance
      return instance
    })().catch((error) => {
      lastError = String((error && error.message) || error).slice(0, 200)
      converterPromise = null
      return null
    })
  }
  return converterPromise
}

/** Drop the converter and cached pages; the next preview pays the cold start again. */
export async function dispose() {
  const instance = converter
  converter = null
  converterPromise = null
  cache.clear()
  if (idleTimer) {
    clearTimeout(idleTimer)
    idleTimer = null
  }
  if (instance) {
    try {
      await instance.dispose()
    } catch (error) {
      /* already gone */
    }
  }
}

/**
 * Remove scratch directories left behind by earlier sessions. Cheap and bounded: at
 * most one directory listing per hour.
 */
let sweptAt = 0
async function sweepLeftovers() {
  const now = Date.now()
  if (now - sweptAt < 60 * 60 * 1000) return
  sweptAt = now
  try {
    const entries = await fsp.readdir(os.tmpdir(), { withFileTypes: true })
    for (const entry of entries) {
      if (!entry.isDirectory() || !/^fm-office-/.test(entry.name)) continue
      const full = path.join(os.tmpdir(), entry.name)
      try {
        const stat = await fsp.stat(full)
        if (now - stat.mtimeMs > 2 * 60 * 60 * 1000) {
          await fsp.rm(full, { recursive: true, force: true })
        }
      } catch (error) {
        /* Another process may have removed it. */
      }
    }
  } catch (error) {
    /* Temp listings are best effort. */
  }
}

/**
 * Convert a whole Office document to PDF so the browser viewer can show every page.
 * Results are cached by path + mtime + size: converting on each click would cost
 * several seconds.
 * @param {string} file absolute path
 * @returns {Promise<{ok: boolean, pdfPath?: string, reason?: string}>}
 */
export async function officeToPdf(file) {
  await sweepLeftovers()
  const inspected = await inspectOfficeFile(file)
  if (!inspected.ok) return { ok: false, reason: PDF_ENTRY_MESSAGES[inspected.failure] }

  const { name, ext, key, hash } = inspected
  const cached = pdfCache.get(key)
  if (cached) {
    try {
      await fsp.access(cached)
      pdfCache.delete(key)
      pdfCache.set(key, cached)
      return { ok: true, pdfPath: cached }
    } catch (error) {
      pdfCache.delete(key)
    }
  }
  // Disk tier: a PDF converted earlier (possibly in a previous session).
  const storedPath = await pdfPath(hash)
  try {
    await fsp.access(storedPath)
    // Touch it so the oldest-first pruning keeps recently used files.
    const now = new Date()
    await fsp.utimes(storedPath, now, now).catch(() => {})
    pdfCache.set(key, storedPath)
    while (pdfCache.size > PDF_CACHE_LIMIT) pdfCache.delete(pdfCache.keys().next().value)
    return { ok: true, pdfPath: storedPath }
  } catch (error) {
    /* not converted yet */
  }

  const instance = await getConverter()
  if (!instance) return { ok: false, reason: lastError || 'LibreOffice 引擎不可用' }

  const workDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'fm-office-pdf-'))
  try {
    const staged = await stageInput(name, ext, workDir)
    // No page layout to convert. This is an ordinary answer, not a failure, but
    // the scratch directory must still go: the finally below owns it.
    if (staged.effective === 'rtf' || staged.effective === 'html' || staged.effective === 'txt') {
      return { ok: false, reason: '该文件没有可转换的版式（仅支持文本预览）' }
    }
    await instance.render({ inputPath: staged.inputPath, outputPath: storedPath })
    pdfCache.set(key, storedPath)
    while (pdfCache.size > PDF_CACHE_LIMIT) pdfCache.delete(pdfCache.keys().next().value)
    // The disk tier keeps the recently used PDFs and drops the rest.
    await prunePdf(Array.from(pdfCache.values(), (full) => path.basename(full, '.pdf')))
    touchIdle()
    return { ok: true, pdfPath: storedPath }
  } catch (error) {
    lastError = describeEngineError(error)
    return { ok: false, reason: lastError }
  } finally {
    fsp.rm(workDir, { recursive: true, force: true }).catch(() => {})
  }
}

/**
 * Render the first page of an Office document as PNG.
 * @param {string} file absolute path
 * @returns {Promise<{mime: string, bytes: string, pages: number, page: number, width: number, height: number} | null>}
 */
export async function renderOfficePreview(file) {
  const inspected = await inspectOfficeFile(file)
  if (!inspected.ok) {
    lastError = inspected.failure === 'unreadable' ? inspected.detail : PANE_ENTRY_MESSAGES[inspected.failure]
    return null
  }

  const { name, ext, key, hash } = inspected
  const hit = cache.get(key)
  if (hit) {
    // Refresh LRU order.
    cache.delete(key)
    cache.set(key, hit)
    return hit
  }
  // Disk tier: a previous session's render, decoded back into a data URL.
  const stored = await readPic(hash)
  if (stored && stored.meta) {
    const value = { kind: 'image', mime: 'image/png', bytes: stored.buffer.toString('base64'), ...stored.meta }
    await rememberImage(key, value, stored.buffer)
    return value
  }

  const instance = await getConverter()
  if (!instance) return null

  const workDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'fm-office-'))
  try {
    // The engine trusts the extension: a legacy name on RTF/HTML/OOXML content is
    // rejected outright. Sniff the bytes and hand it a correctly named copy.
    const staged = await stageInput(name, ext, workDir)
    const inputPath = staged.inputPath
    const usedExt = staged.effective

    let value = null
    if (usedExt === 'rtf' || usedExt === 'txt') {
      // The engine has no RTF input at all, so flatten the markup to text.
      const raw = await fsp.readFile(inputPath)
      value = { kind: 'text', text: rtfToText(raw).slice(0, 256 * 1024) }
    } else if (SPREADSHEET_EXTENSIONS.has(usedExt)) {
      // Direct data-area rendering produces a tiny bitmap for long tables (the
      // engine draws at natural scale), which is unreadable in the pane. Converting
      // to PDF first gives a full-page raster at a legible size.
      value = await renderViaPdf(instance, inputPath, workDir)
    } else {
      // renderImages insists on creating its own directory: hand it a child that
      // does not exist yet, otherwise it fails with EEXIST.
      try {
        value = await renderImages(instance, inputPath, workDir, { pages: [1] })
      } catch (error) {
        lastError = describeEngineError(error)
        value = await renderViaPdf(instance, inputPath, workDir)
      }
    }
    if (!value) return null
    if (value.kind === 'image') {
      const buffer = Buffer.from(value.bytes, 'base64')
      await rememberImage(key, value, buffer)
    } else {
      cache.set(key, value)
      while (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value)
    }
    touchIdle()
    return value
  } catch (error) {
    lastError = describeEngineError(error)
    return null
  } finally {
    fsp.rm(workDir, { recursive: true, force: true }).catch(() => {})
  }
}

const LEGACY_TO_OOXML = { doc: 'docx', xls: 'xlsx', ppt: 'pptx' }

/**
 * Keep the image cache at CACHE_LIMIT: anything older is spilled to the disk tier,
 * which holds up to PIC_LIMIT more entries. Memory therefore stays bounded even
 * after browsing hundreds of files.
 *
 * Writes are awaited: fire-and-forget writes raced with pruning, so the disk tier
 * could briefly hold fewer entries than expected.
 */
async function rememberImage(key, value, buffer) {
  cache.set(key, value)
  while (cache.size > CACHE_LIMIT) {
    const [oldKey, oldValue] = cache.entries().next().value
    cache.delete(oldKey)
    const oldBuffer = Buffer.from(oldValue.bytes, 'base64')
    await writePic(keyFor(oldKey), oldBuffer, {
      pages: oldValue.pages,
      page: oldValue.page,
      width: oldValue.width,
      height: oldValue.height,
    }).catch(() => {})
  }
  // The newest entry is also on disk, so it survives a restart without re-render.
  await writePic(keyFor(key), buffer, {
    pages: value.pages,
    page: value.page,
    width: value.width,
    height: value.height,
  }).catch(() => {})
}

/** First bytes tell us what the file really is: OLE, ZIP/OOXML, RTF or HTML. */
async function sniffKind(file) {
  const handle = await fsp.open(file, 'r')
  try {
    const buffer = Buffer.alloc(512)
    const { bytesRead } = await handle.read(buffer, 0, 512, 0)
    const head = buffer.subarray(0, bytesRead)
    if (
      head.length >= 8 &&
      head[0] === 0xd0 &&
      head[1] === 0xcf &&
      head[2] === 0x11 &&
      head[3] === 0xe0 &&
      head[4] === 0xa1 &&
      head[5] === 0xb1 &&
      head[6] === 0x1a &&
      head[7] === 0xe1
    )
      return 'ole'
    if (head.length >= 4 && head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x03 && head[3] === 0x04) return 'zip'
    const text = head
      .toString('latin1')
      .replace(/^\uFEFF|^\xEF\xBB\xBF/, '')
      .trimStart()
      .toLowerCase()
    if (text.startsWith('{\\rtf')) return 'rtf'
    if (text.startsWith('<html') || text.startsWith('<!doctype')) return 'html'
    return 'unknown'
  } catch (error) {
    return 'unknown'
  } finally {
    try {
      await handle.close()
    } catch (error) {
      /* already closed */
    }
  }
}

/** Pick the extension the engine should see, given what the bytes actually are. */
function effectiveExtension(ext, kind) {
  if (kind === 'zip' && LEGACY_TO_OOXML[ext]) return LEGACY_TO_OOXML[ext]
  if (kind === 'rtf') return 'rtf'
  if (kind === 'html') return 'html'
  return ext
}

/**
 * Give the engine an input whose name matches its bytes: a renamed RTF/HTML/OOXML
 * file is rejected otherwise. A copy is only needed when the sniffed extension
 * differs; `ext` is the original extension, the result's `effective` is the one
 * the engine will see.
 *
 * @param {string} file absolute path
 * @param {string} ext lower-cased extension without the dot
 * @param {string} workDir scratch directory the copy may live in
 * @returns {Promise<{inputPath: string, effective: string}>}
 */
async function stageInput(file, ext, workDir) {
  const sniffed = await sniffKind(file)
  const effective = effectiveExtension(ext, sniffed)
  if (effective === ext) return { inputPath: file, effective }
  const inputPath = path.join(workDir, 'input.' + effective)
  await fsp.copyFile(file, inputPath)
  return { inputPath, effective }
}

/** Turn engine internals into something a user can act on. */
function describeEngineError(error) {
  const message = String((error && error.message) || error)
  if (/OLE compound document/i.test(message)) {
    return '该文件不是 Word 97-2003 二进制文档（可能是 RTF/HTML 改名或已损坏）'
  }
  return message.slice(0, 200)
}

/** Ask the engine for page images (documents and presentations). */
async function renderImages(instance, file, workDir, selection) {
  const outputDir = path.join(workDir, 'pages-' + Date.now())
  await instance.renderImages(Object.assign({ inputPath: file, outputDir }, selection))
  const manifest = JSON.parse(await fsp.readFile(path.join(outputDir, 'manifest.json'), 'utf8'))
  const image = manifest && Array.isArray(manifest.images) ? manifest.images[0] : null
  if (!image || !image.path) throw new Error('引擎没有生成页面图像')
  const bytes = await fsp.readFile(image.path)
  return {
    kind: 'image',
    mime: 'image/png',
    bytes: bytes.toString('base64'),
    pages: Number(manifest.pageCount) || 1,
    page: Number(image.page) || 1,
    width: Number(image.width) || 0,
    height: Number(image.height) || 0,
  }
}

/** Convert to PDF, then rasterise page 1 with the existing PDFium worker. */
async function renderViaPdf(instance, file, workDir) {
  const pdfPath = path.join(workDir, 'out.pdf')
  await instance.render({ inputPath: file, outputPath: pdfPath })
  const rendered = await renderPdfPreview(pdfPath, { page: 1, maxWidth: 1000 })
  if (!rendered) {
    lastError = pdfError() || 'PDF 渲染失败'
    return null
  }
  return {
    mime: rendered.mime,
    bytes: rendered.bytes,
    pages: rendered.pages,
    page: rendered.page,
    width: rendered.width,
    height: rendered.height,
  }
}

/** Whether the engine can be found at all (used by the preview to explain itself). */
export async function officeAvailable() {
  try {
    await loadKit()
    return true
  } catch (error) {
    return false
  }
}

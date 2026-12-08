// Client for the PDF worker. Rendering happens off the main thread and the worker
// is recycled: PDFium's WebAssembly heap never shrinks, so a single long-lived
// renderer would accumulate tens of megabytes per previewed page.
import { Worker } from 'node:worker_threads'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const WORKER = path.join(here, 'pdf-worker.js')
const MAX_RENDERS_PER_WORKER = 6
const IDLE_TIMEOUT_MS = 60000
const REQUEST_TIMEOUT_MS = 15000

let worker = null
let nextId = 1
let pending = new Map()
let renders = 0
let idleTimer = null
let lastError = ''

/** Last rendering failure, for diagnostics. */
export function pdfError() {
  return lastError
}

function disposeWorker() {
  if (!worker) return
  try {
    worker.terminate()
  } catch (error) {
    /* already gone */
  }
  worker = null
  for (const entry of pending.values()) {
    clearTimeout(entry.timer)
    entry.resolve(null)
  }
  pending = new Map()
}

function touchIdle() {
  if (idleTimer) clearTimeout(idleTimer)
  idleTimer = setTimeout(() => {
    disposeWorker()
  }, IDLE_TIMEOUT_MS)
  if (idleTimer.unref) idleTimer.unref()
}

function startWorker() {
  if (worker) return worker
  renders = 0
  worker = new Worker(WORKER)
  worker.unref()
  worker.on('message', (message) => {
    const entry = pending.get(message.id)
    if (!entry) return
    pending.delete(message.id)
    clearTimeout(entry.timer)
    if (message.ok) {
      entry.resolve({
        mime: message.mime,
        bytes: message.bytes,
        pages: message.pages,
        page: message.page,
        width: message.width,
        height: message.height,
      })
    } else {
      lastError = message.error || 'PDF 渲染失败'
      entry.resolve(null)
    }
    touchIdle()
  })
  worker.on('error', (error) => {
    lastError = String((error && error.message) || error).slice(0, 200)
    disposeWorker()
  })
  worker.on('exit', () => {
    worker = null
  })
  return worker
}

/**
 * Render one page of a PDF as PNG through the worker.
 * @param {string} file absolute path
 * @param {{ page?: number, maxWidth?: number }} options
 */
export async function renderPdfPreview(file, options = {}) {
  const target = startWorker()
  if (!target) return null
  const id = nextId
  nextId += 1
  const value = await new Promise((resolve) => {
    const timer = setTimeout(() => {
      pending.delete(id)
      lastError = 'PDF 渲染超时'
      resolve(null)
    }, REQUEST_TIMEOUT_MS)
    pending.set(id, { resolve, timer })
    try {
      target.postMessage({ id, file, page: Number(options.page) || 1, maxWidth: Number(options.maxWidth) || 1000 })
    } catch (error) {
      clearTimeout(timer)
      pending.delete(id)
      lastError = String((error && error.message) || error).slice(0, 200)
      resolve(null)
    }
  })
  renders += 1
  // Recycle before the WASM heap grows large; the next preview pays ~100ms again.
  if (renders >= MAX_RENDERS_PER_WORKER) disposeWorker()
  touchIdle()
  return value
}

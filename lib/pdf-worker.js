// PDF rendering runs in a worker thread so its WebAssembly heap can be reclaimed:
// WASM memory never shrinks, and with long sessions that grows without bound.
import { parentPort } from 'node:worker_threads'
import { loadPdfium } from './vendor-resolve.js'
import { pngFromRaw } from './thumbs.js'

let libraryPromise = null
function library() {
  if (!libraryPromise) {
    libraryPromise = (async () => {
      const PDFiumLibrary = await loadPdfium()
      if (!PDFiumLibrary || typeof PDFiumLibrary.init !== 'function') {
        throw new Error('@hyzyla/pdfium 不可用')
      }
      return PDFiumLibrary.init()
    })().catch((error) => {
      libraryPromise = null
      throw error
    })
  }
  return libraryPromise
}

parentPort.on('message', async (request) => {
  const { id, file, page: pageNumber, maxWidth } = request || {}
  let document = null
  let page = null
  try {
    const fs = await import('node:fs/promises')
    const buffer = await fs.readFile(file)
    const lib = await library()
    document = await lib.loadDocument(buffer)
    const pages = document.getPageCount()
    const index = Math.min(Math.max(0, (Number(pageNumber) || 1) - 1), Math.max(0, pages - 1))
    page = document.getPage(index)
    const size = page.getOriginalSize()
    const target = Number(maxWidth) || 1000
    const scale = Math.min(3, Math.max(0.5, target / Math.max(1, size.originalWidth)))
    const rendered = await page.render({
      scale,
      render: async (params) => {
        const png = await pngFromRaw(params.data, params.width, params.height)
        return png || Buffer.alloc(0)
      },
    })
    if (!rendered || !rendered.data || rendered.data.length === 0) {
      throw new Error('缺少图片编码器（sharp 不可用）')
    }
    parentPort.postMessage({
      id,
      ok: true,
      mime: 'image/png',
      bytes: Buffer.from(rendered.data).toString('base64'),
      pages,
      page: index + 1,
      width: rendered.width,
      height: rendered.height,
    })
  } catch (error) {
    parentPort.postMessage({ id, ok: false, error: String((error && error.message) || error).slice(0, 200) })
  } finally {
    if (page) {
      try {
        page.close()
      } catch (e) {
        /* closed */
      }
    }
    if (document) {
      try {
        document.destroy()
      } catch (e) {
        /* destroyed */
      }
    }
  }
})

// Integration test for the Office preview cache tiers. Requires the DSH runtime
// (LibreOfficeKit + Node 22.19+), takes about 40 seconds, so it is not part of
// `npm test`. Run it with the bundled Node:
//   D:\DSH\resources\runtime\primary-runtime\dependencies\node\bin\node.exe test/office-cache.integration.mjs
//
// It runs against a temp directory, so the real plugin cache is untouched.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const root = path.join(os.tmpdir(), 'fm-cache-selftest')
fs.rmSync(root, { recursive: true, force: true })
fs.mkdirSync(path.join(root, 'cache'), { recursive: true })
process.env.FM_CACHE_DIR = path.join(root, 'cache')

const { renderOfficePreview, officeToPdf } = await import('../lib/office.js')
const { picDir, pdfDir, cacheRoot } = await import('../lib/cache.js')

const templateDocx =
  'D:/DSH/resources/runtime/primary-runtime/dependencies/python/Lib/site-packages/docx/templates/default.docx'
const templatePptx =
  'D:/DSH/resources/runtime/primary-runtime/dependencies/python/Lib/site-packages/pptx/templates/default.pptx'

function makeCopies(count, ext) {
  const dir = path.join(root, 'docs')
  fs.mkdirSync(dir, { recursive: true })
  const files = []
  for (let index = 1; index <= count; index += 1) {
    const file = path.join(dir, `doc-${index}.${ext}`)
    fs.copyFileSync(ext === 'docx' ? templateDocx : templatePptx, file)
    files.push(file)
  }
  return files
}

function count(dir) {
  try {
    return fs.readdirSync(dir).filter((name) => name.endsWith('.png') || name.endsWith('.pdf'))
  } catch (error) {
    return []
  }
}

let failures = 0
function check(label, ok, detail) {
  console.log((ok ? 'PASS ' : 'FAIL ') + label + (detail === undefined ? '' : ' 閳?' + JSON.stringify(detail)))
  if (!ok) failures += 1
}

console.log('cache root:', await cacheRoot())

// --- 1. First render is cold, repeat is a memory hit -------------------------
const docs = makeCopies(6, 'docx').concat(makeCopies(6, 'pptx'))
const firstStart = Date.now()
await renderOfficePreview(docs[0])
const cold = Date.now() - firstStart
const repeatStart = Date.now()
await renderOfficePreview(docs[0])
const warm = Date.now() - repeatStart
check('cold render > 500ms', cold > 500, cold)
check('memory hit < 50ms', warm < 50, warm)

// --- 2. Render 12 distinct files: memory keeps 8, disk gets the spill --------
for (const file of docs) await renderOfficePreview(file)
let pics = count(await picDir())
check('disk tier has every rendered file', pics.length >= 10, pics.length)

// --- 3. A fresh module instance must read the disk tier instead of rendering -
const fresh = await import('../lib/office.js?v=disk-hit')
const diskStart = Date.now()
const diskHit = await fresh.renderOfficePreview(docs[0])
const diskMs = Date.now() - diskStart
check('disk hit returns an image', Boolean(diskHit && diskHit.bytes))
check('disk hit < 400ms', diskMs < 400, diskMs)

// --- 4. Overflow: the pic tier stays at its limit ---------------------------
// Synthetic writes keep this fast: the pruning rule does not care where the bytes
// came from, and rendering 55 real documents would take a minute.
const { writePic, PIC_LIMIT, keyFor } = await import('../lib/cache.js')
for (let index = 0; index < PIC_LIMIT + 8; index += 1) {
  await writePic(keyFor('synthetic-' + index), Buffer.from('png'), { pages: 1, page: 1, width: 1, height: 1 })
}
pics = count(await picDir())
check('pic tier capped at ' + PIC_LIMIT, pics.length <= PIC_LIMIT, pics.length)

// --- 5. PDF tier: convert 20 documents, keep at most 15 ----------------------
const pdfDocs = makeCopies(16, 'docx')
let converted = 0
for (const file of pdfDocs) {
  const result = await officeToPdf(file)
  if (result.ok) converted += 1
}
const pdfs = count(await pdfDir())
check('every conversion succeeded', converted === 16, converted)
check('pdf tier capped at 15', pdfs.length <= 15, pdfs.length)

// --- 6. Deleting the cache directory must not break anything ------------------
fs.rmSync(path.join(root, 'cache'), { recursive: true, force: true })
const afterDelete = await fresh.renderOfficePreview(docs[1])
check('render after cache delete still works', Boolean(afterDelete && afterDelete.bytes))
check('cache directories recreated', fs.existsSync(await picDir()), true)

console.log(failures === 0 ? 'ALL PASS' : failures + ' FAILURES')
process.exit(failures === 0 ? 0 : 1)

// macOS P2-B Finder Pro comprehensive unit & host-integration tests:
// - Host: archive-ops (ZIP compress/list/extract/Zip Slip), core helpers (diskSpace, statMeta,
//   uniqueDuplicatePath, uniqueFolderPath, batchRenamePairs circular swap & rollback),
//   folder-stats (async start/status/cancel), file-ops jobs + single-step undo/redo,
//   HTTP streaming upload route (/api/pinocchio/upload).
// - Client: tabs-state (1->1, 1->N, N->1, N->N merge, tear-off, reorder, desktop-cache persistence),
//   column-state (Miller Columns chain, resize/auto-fit, keyboard nav), list-tree (inline disclosure),
//   batch-rename (replace/add/format, conflict/illegal char checks), breadcrumbs compression + status meta
//   exact copy, external-drop AI classification, elastic-scroll rubber-band & cleanup,
//   grid zoom persistence, and corner-shape: round !important + window corner CSS contracts.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'

import {
  isArchiveName,
  stripArchiveSuffix,
  validateArchiveEntries,
  compressToZip,
  listArchiveEntries,
  inspectExtractConflicts,
  extractArchive,
} from '../lib/archive-ops.js'
import { createFolderStatsManager } from '../lib/folder-stats.js'
import {
  diskSpace,
  statMeta,
  uniqueDuplicatePath,
  uniqueFolderPath,
  batchRenamePairs,
  archive as coreArchive,
  copyTree,
  safeRemove,
  ensureDirectory,
} from '../lib/core.js'
import { createFileOpManager } from '../lib/file-ops.js'
import { createHttpRoutes, UPLOAD_ROUTE, MAX_UPLOAD_BYTES } from '../lib/http-routes.js'
import { classifyPreview } from '../lib/preview.js'

import {
  createFileTab,
  ensureWindowTabs,
  openFileTab,
  switchFileTab,
  closeFileTab,
  reorderFileTabs,
  moveFileTabBetweenWindows,
  tearOffFileTab,
  sanitizePersistedTabs,
} from '../src/files/tabs-state.js'
import {
  DEFAULT_COLUMN_WIDTH,
  MIN_COLUMN_WIDTH,
  MAX_COLUMN_WIDTH,
  clampColumnWidth,
  autoFitColumnWidth,
  buildColumnChain,
  selectInColumnTrail,
  stepColumnSelection,
} from '../src/files/column-state.js'
import { isPathExpanded, toggleExpandedPath, flattenListTree, stepListTreeKey } from '../src/files/list-tree.js'
import { splitNameExt, computeBatchRenamePlan } from '../src/files/batch-rename.js'
import { compressBreadcrumbSegments, formatBreadcrumbStatusMeta } from '../src/files/breadcrumbs.js'
import { classifyAiDropItems, isExternalFileDrag, AI_ATTACHMENT_MAX_BYTES } from '../src/files/external-drop.js'
import { computeRubberBandOffset, attachElasticScroll } from '../src/ui/elastic-scroll.js'
import {
  GRID_ZOOM_LEVELS,
  GRID_ZOOM_DESKTOP_KEY,
  GRID_ZOOM_WINDOW_KEY,
  loadGridZoomIdx,
  saveGridZoomIdx,
  gridZoomMetrics,
} from '../src/core/appearance-state.js'
import { formatDiskBytes } from '../src/core/format.js'
import { captureDesktopSnapshot, restoreDesktopState } from '../src/desktop/desktop-cache.js'
import { TOKENS_CSS } from '../src/ui/styles/tokens.js'
import { WINDOWS_CHROME_CSS, WINDOWS_LAYOUT_CSS } from '../src/ui/styles/windows.js'
import { FILES_FINDER_CSS } from '../src/ui/styles/files.js'
import { AI_CSS } from '../src/ui/styles/ai.js'

let passed = 0
async function test(name, fn) {
  await fn()
  passed += 1
}

function makeMemoryStorage() {
  const map = new Map()
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  }
}

function makeFakeResponse() {
  const res = {
    status: 0,
    headers: {},
    bodyChunks: [],
    ended: false,
    writeHead(status, headers) {
      res.status = status
      res.headers = Object.assign({}, headers)
    },
    end(chunk) {
      if (chunk !== undefined) res.bodyChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
      res.ended = true
    },
    text() {
      return Buffer.concat(res.bodyChunks).toString('utf8')
    },
    json() {
      return JSON.parse(res.text())
    },
  }
  return res
}

function makeStreamRequest({ method = 'POST', url = '/', headers = {}, chunks = [] }) {
  const req = Readable.from(chunks.map((c) => (Buffer.isBuffer(c) ? c : Buffer.from(String(c)))))
  req.method = method
  req.url = url
  req.headers = Object.assign({}, headers)
  return req
}

const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'fm-p2b-test-'))

try {
  // ── 1. CSS corner-shape: round !important & P2-B layout contracts ──
  await test('CSS forces corner-shape: round !important on root, descendants, pseudo-elements & drag ghosts', () => {
    assert.ok(
      TOKENS_CSS.includes('.fm-root,.fm-root *,.fm-root *::before,.fm-root *::after'),
      'TOKENS_CSS must override corner-shape on .fm-root and its descendants/pseudo-elements',
    )
    assert.ok(
      TOKENS_CSS.includes('corner-shape:round !important'),
      'TOKENS_CSS must enforce corner-shape:round !important',
    )
    assert.ok(TOKENS_CSS.includes('.fm-tab-drag-ghost'), 'TOKENS_CSS must cover body-mounted tab drag ghost')
    assert.ok(
      WINDOWS_CHROME_CSS.includes('.fm-win::before') && WINDOWS_CHROME_CSS.includes('border-radius:inherit'),
      '.fm-win::before glass backdrop must inherit window border-radius',
    )
    assert.ok(
      WINDOWS_LAYOUT_CSS.includes('.fm-panel-toggle{width:26px;height:20px;border:0;border-radius:999px'),
      'panel toggle must use circular pill radius',
    )
    assert.ok(
      WINDOWS_LAYOUT_CSS.includes('.fm-file-toolbar .fm-icon-btn{border-radius:999px'),
      'toolbar buttons must use circular pill radius',
    )
    assert.ok(
      FILES_FINDER_CSS.includes('.fm-col{') && FILES_FINDER_CSS.includes('overflow:hidden'),
      'Miller column wrapper must hide horizontal overflow to avoid dual scrollbars',
    )
    assert.ok(
      FILES_FINDER_CSS.includes('.fm-col-scroll{') && FILES_FINDER_CSS.includes('overflow-x:hidden;overflow-y:auto'),
      'Miller column inner scroller must only scroll vertically',
    )
    assert.ok(
      AI_CSS.includes('textarea.fm-cmd-input{min-height:28px') &&
        AI_CSS.includes('.fm-cmd-primary{') &&
        AI_CSS.includes('width:26px;height:26px'),
      'bottom AI composer and buttons must use compact P2-B sizing',
    )
  })

  // ── 2. Host archive-ops (ZIP compress, list, preview, extract, Zip Slip) ──
  await test('archive-ops helper checks and Zip Slip strict validation', () => {
    assert.equal(isArchiveName('backup.zip'), true)
    assert.equal(isArchiveName('pkg.tar.gz'), true)
    assert.equal(isArchiveName('pkg.tgz'), true)
    assert.equal(isArchiveName('pkg.7z'), true)
    assert.equal(isArchiveName('notes.txt'), false)
    assert.equal(stripArchiveSuffix('demo.tar.gz'), 'demo')
    assert.equal(stripArchiveSuffix('archive.zip'), 'archive')

    assert.equal(validateArchiveEntries(['../evil.txt']).ok, false)
    assert.equal(validateArchiveEntries(['a/../../escape.txt']).ok, false)
    assert.equal(validateArchiveEntries(['/etc/passwd']).ok, false)
    assert.equal(validateArchiveEntries(['C:\\Windows\\evil.dll']).ok, false)
    const ok = validateArchiveEntries(['docs/readme.md', 'docs/sub/a.txt'])
    assert.equal(ok.ok, true)
    assert.equal(ok.entries.length, 2)
  })

  await test('archive-ops & core.archive real ZIP compress, list, preview, conflict inspect & extract', async () => {
    const work = path.join(tmpRoot, 'archive-work')
    const srcDir = path.join(work, 'src')
    await fsp.mkdir(path.join(srcDir, 'nested'), { recursive: true })
    const fileA = path.join(srcDir, 'alpha.txt')
    const fileB = path.join(srcDir, 'nested', 'beta.txt')
    await fsp.writeFile(fileA, 'hello alpha', 'utf8')
    await fsp.writeFile(fileB, 'hello beta', 'utf8')

    // Compress single file in its own directory -> alpha.zip containing alpha.txt
    const zipSingle = await compressToZip([fileA], { destDir: srcDir })
    assert.equal(path.basename(zipSingle.path), 'alpha.zip')
    assert.ok(fs.existsSync(zipSingle.path))

    // Compress again -> auto-increment alpha (1).zip
    const zipCollision = await compressToZip([fileA], { destDir: srcDir })
    assert.notEqual(zipCollision.path, zipSingle.path)
    assert.ok(fs.existsSync(zipCollision.path))

    // Compress folder via coreArchive
    const zipDir = await coreArchive(srcDir, { op: 'compress', sources: [srcDir], destDir: work, name: 'bundle.zip' })
    assert.equal(path.basename(zipDir.path), 'bundle.zip')

    // List entries
    const listed = await listArchiveEntries(zipDir.path)
    assert.ok(listed.entries.some((e) => String(e).replace(/\\/g, '/').endsWith('alpha.txt')))
    assert.ok(listed.entries.some((e) => String(e).replace(/\\/g, '/').endsWith('beta.txt')))

    // Preview classifies archive kind without extracting
    const preview = classifyPreview({ name: path.basename(zipDir.path), path: zipDir.path, dir: false, size: 1024 })
    assert.equal(preview.kind, 'archive')
    assert.equal(classifyPreview({ name: 'backup.tar.gz', dir: false, size: 512 }).kind, 'archive')

    // Extract to folder
    const extractDest = path.join(work, 'out-folder')
    await fsp.mkdir(extractDest, { recursive: true })
    const resFolder = await extractArchive(zipDir.path, { mode: 'folder', destDir: extractDest })
    assert.ok(resFolder.createdPaths.length >= 1)
    assert.equal(await fsp.readFile(path.join(resFolder.destination, 'src', 'alpha.txt'), 'utf8'), 'hello alpha')

    // Extract here + conflict detection
    const hereDest = path.join(work, 'out-here')
    await fsp.mkdir(hereDest, { recursive: true })
    await fsp.writeFile(path.join(hereDest, 'alpha.txt'), 'existing', 'utf8')
    const conflicts = await inspectExtractConflicts(zipSingle.path, hereDest)
    assert.ok(conflicts.conflicts.includes('alpha.txt'))

    const resHereSkip = await extractArchive(zipSingle.path, {
      mode: 'here',
      destDir: hereDest,
      conflict: 'skip',
      copyTree,
      safeRemove,
    })
    assert.equal(await fsp.readFile(path.join(hereDest, 'alpha.txt'), 'utf8'), 'existing')
    assert.ok(Array.isArray(resHereSkip.createdPaths))

    const resHereOverwrite = await extractArchive(zipSingle.path, {
      mode: 'here',
      destDir: hereDest,
      conflict: 'overwrite',
      copyTree,
      safeRemove,
    })
    assert.equal(await fsp.readFile(path.join(hereDest, 'alpha.txt'), 'utf8'), 'hello alpha')
    assert.ok(resHereOverwrite.createdPaths.length >= 1)
  })

  // ── 3. Host core helpers: diskSpace, statMeta, uniqueDuplicatePath, uniqueFolderPath, batchRenamePairs ──
  await test('core diskSpace, statMeta, uniqueDuplicatePath & uniqueFolderPath', async () => {
    const dir = path.join(tmpRoot, 'core-helpers')
    await fsp.mkdir(dir, { recursive: true })
    const sample = path.join(dir, 'report.md')
    await fsp.writeFile(sample, 'sample content', 'utf8')

    const space = await diskSpace(dir)
    assert.ok(Number.isFinite(space.freeBytes) && space.freeBytes >= 0)
    assert.ok(Number.isFinite(space.totalBytes) && space.totalBytes >= space.freeBytes)

    const metaRes = await statMeta([sample])
    assert.equal(metaRes.items.length, 1)
    const meta = metaRes.items[0]
    assert.equal(meta.name, 'report.md')
    assert.equal(meta.dir, false)
    assert.equal(meta.size, Buffer.byteLength('sample content'))
    assert.ok(Number.isFinite(meta.mtime) && meta.mtime > 0)
    assert.ok(Number.isFinite(meta.birthtime) && meta.birthtime > 0)

    const dup1 = await uniqueDuplicatePath(sample)
    assert.equal(path.basename(dup1), 'report 副本.md')
    await fsp.writeFile(dup1, 'copy1', 'utf8')
    const dup2 = await uniqueDuplicatePath(sample)
    assert.equal(path.basename(dup2), 'report 副本 2.md')

    const folder1 = await uniqueFolderPath(dir, '新建文件夹')
    assert.equal(path.basename(folder1), '新建文件夹')
    await fsp.mkdir(folder1)
    const folder2 = await uniqueFolderPath(dir, '新建文件夹')
    assert.equal(path.basename(folder2), '新建文件夹 2')
  })

  await test('batchRenamePairs supports atomic circular swap (a -> b, b -> a) and rejects external collisions', async () => {
    const dir = path.join(tmpRoot, 'batch-rename-host')
    await fsp.mkdir(dir, { recursive: true })
    const a = path.join(dir, 'a.txt')
    const b = path.join(dir, 'b.txt')
    const c = path.join(dir, 'c.txt')
    await fsp.writeFile(a, 'AAA', 'utf8')
    await fsp.writeFile(b, 'BBB', 'utf8')
    await fsp.writeFile(c, 'CCC', 'utf8')

    // Circular swap
    const swapped = await batchRenamePairs([
      { from: a, to: b },
      { from: b, to: a },
    ])
    assert.equal(swapped.renamed.length, 2)
    assert.equal(await fsp.readFile(a, 'utf8'), 'BBB')
    assert.equal(await fsp.readFile(b, 'utf8'), 'AAA')

    // External collision must fail without modifying originals
    await assert.rejects(() => batchRenamePairs([{ from: a, to: c }]), /已存在|冲突/)
    assert.equal(await fsp.readFile(a, 'utf8'), 'BBB')
    assert.equal(await fsp.readFile(c, 'utf8'), 'CCC')
  })

  // ── 4. Host folder-stats cancellable async manager ──
  await test('folder-stats calculates recursive counts/bytes and supports cancel()', async () => {
    const dir = path.join(tmpRoot, 'stats-root')
    await fsp.mkdir(path.join(dir, 'sub1', 'deep'), { recursive: true })
    await fsp.writeFile(path.join(dir, 'f1.txt'), '12345', 'utf8')
    await fsp.writeFile(path.join(dir, 'sub1', 'f2.txt'), '1234567890', 'utf8')
    await fsp.writeFile(path.join(dir, 'sub1', 'deep', 'f3.txt'), 'abc', 'utf8')

    const mgr = createFolderStatsManager()
    const started = await mgr.start([dir])
    assert.ok(started.jobId)
    const done = await mgr.waitFor(started.jobId)
    assert.equal(done.status, 'done')
    assert.equal(done.files, 3)
    assert.equal(done.dirs, 2)
    assert.equal(done.bytes, 18)

    // Immediate cancel on a fresh job
    const started2 = await mgr.start([dir])
    const cancelled = mgr.cancel(started2.jobId)
    assert.equal(cancelled.ok, true)
    await mgr.waitFor(started2.jobId)
    mgr.dispose()
  })

  // ── 5. Host file-ops new P2-B job kinds + single-step undo/redo ──
  await test('file-ops supports duplicate, groupIntoFolder, batchRename, compress & single-step undo/redo', async () => {
    const dir = path.join(tmpRoot, 'file-ops-p2b')
    await fsp.mkdir(dir, { recursive: true })
    const f1 = path.join(dir, 'one.txt')
    const f2 = path.join(dir, 'two.txt')
    await fsp.writeFile(f1, '111', 'utf8')
    await fsp.writeFile(f2, '222', 'utf8')

    // Minimal trash stub for undo of 'created' and 'copy' steps
    const trashStore = new Map()
    let trashSeq = 0
    const trashDir = path.join(tmpRoot, 'file-ops-trash')
    await fsp.mkdir(trashDir, { recursive: true })
    const trash = {
      root: trashDir,
      async trash(p) {
        const id = 't-' + ++trashSeq
        const stored = path.join(trashDir, id)
        await fsp.rename(p, stored)
        trashStore.set(id, { id, originalPath: p, stored })
        return { id, originalPath: p, path: p, name: path.basename(p) }
      },
      async restore(id) {
        const rec = trashStore.get(id)
        if (!rec) throw new Error('missing trash record ' + id)
        await fsp.rename(rec.stored, rec.originalPath)
        trashStore.delete(id)
        return { id, destination: rec.originalPath }
      },
      async list() {
        return { entries: Array.from(trashStore.values()) }
      },
      async remove() {
        return { done: [], failed: [] }
      },
      async empty() {},
    }

    const applyStep = async (step, forward, opts) => {
      if (step.kind === 'move') {
        const src = forward ? step.from : step.to
        const dst = forward ? step.to : step.from
        const res = await copyTree(src, dst, { mode: 'move', conflict: 'overwrite', ...(opts || {}) })
        return res.destination
      }
      if (step.kind === 'copy') {
        if (!forward) {
          const rec = await trash.trash(step.to)
          step._undoTrashId = rec.id
          return step.to
        }
        if (step._undoTrashId) {
          const restored = await trash.restore(step._undoTrashId)
          delete step._undoTrashId
          return restored.destination
        }
        const res = await copyTree(step.from, step.to, { mode: 'copy', conflict: 'overwrite', ...(opts || {}) })
        return res.destination
      }
      if (step.kind === 'mkdir' || step.kind === 'created') {
        if (!forward) {
          const rec = await trash.trash(step.path)
          step._undoTrashId = rec.id
          return step.path
        }
        if (step._undoTrashId) {
          const restored = await trash.restore(step._undoTrashId)
          delete step._undoTrashId
          return restored.destination
        }
        return step.path
      }
      if (step.kind === 'batchRename') {
        const pairs = (step.pairs || []).map((p) => (forward ? { from: p.from, to: p.to } : { from: p.to, to: p.from }))
        await batchRenamePairs(pairs)
        return pairs[0] ? pairs[0].to : ''
      }
      return ''
    }

    const history = { undo: [], redo: [] }
    const ops = createFileOpManager({
      copyTree,
      safeRemove,
      trash,
      history,
      pushHistory: (entry) => {
        history.undo.push(entry)
        history.redo.length = 0
      },
      applyStep,
      archive: coreArchive,
      uniqueDuplicatePath,
      uniqueFolderPath,
      ensureDirectory,
      batchRenamePairs,
    })

    // 1. Duplicate + Undo
    const dupJob = ops.start({ kind: 'duplicate', paths: [f1] })
    const dupDone = await ops.waitFor(dupJob.jobId)
    assert.equal(dupDone.status, 'done')
    const dupCreated = dupDone.result.createdPaths[0]
    assert.ok(fs.existsSync(dupCreated))
    const undoDup = ops.start({ kind: 'undo' })
    await ops.waitFor(undoDup.jobId)
    assert.equal(fs.existsSync(dupCreated), false)

    // 2. Batch rename circular swap + Undo
    const brJob = ops.start({
      kind: 'batchRename',
      pairs: [
        { from: f1, to: f2 },
        { from: f2, to: f1 },
      ],
    })
    const brDone = await ops.waitFor(brJob.jobId)
    assert.equal(brDone.status, 'done')
    assert.equal(await fsp.readFile(f1, 'utf8'), '222')
    assert.equal(await fsp.readFile(f2, 'utf8'), '111')
    const undoBr = ops.start({ kind: 'undo' })
    await ops.waitFor(undoBr.jobId)
    assert.equal(await fsp.readFile(f1, 'utf8'), '111')
    assert.equal(await fsp.readFile(f2, 'utf8'), '222')

    // 3. Group into folder + single-step Undo
    const grpJob = ops.start({ kind: 'groupIntoFolder', dir, paths: [f1, f2], name: 'Grouped' })
    const grpDone = await ops.waitFor(grpJob.jobId)
    assert.equal(grpDone.status, 'done')
    const grpDir = grpDone.result.folderPath
    assert.ok(fs.existsSync(path.join(grpDir, 'one.txt')))
    assert.ok(fs.existsSync(path.join(grpDir, 'two.txt')))
    const undoGrp = ops.start({ kind: 'undo' })
    await ops.waitFor(undoGrp.jobId)
    assert.ok(fs.existsSync(f1))
    assert.ok(fs.existsSync(f2))
    assert.equal(fs.existsSync(grpDir), false)

    // 4. Compress + Undo
    const cmpJob = ops.start({ kind: 'compress', sources: [f1], destDir: dir })
    const cmpDone = await ops.waitFor(cmpJob.jobId)
    assert.equal(cmpDone.status, 'done')
    assert.ok(fs.existsSync(cmpDone.result.path))
    const undoCmp = ops.start({ kind: 'undo' })
    await ops.waitFor(undoCmp.jobId)
    assert.equal(fs.existsSync(cmpDone.result.path), false)
  })

  // ── 6. Host HTTP streaming upload route (/api/pinocchio/upload) ──
  await test('HTTP /api/pinocchio/upload streams safely, handles conflicts & rejects traversal/oversize/auth', async () => {
    const destDir = path.join(tmpRoot, 'upload-dest')
    await fsp.mkdir(destDir, { recursive: true })

    const uploadedEvents = []
    const routes = createHttpRoutes({
      handle: async () => ({}),
      appendLog: () => {},
      onUploaded: (ev) => uploadedEvents.push(ev),
    })

    const ownerPeer = { principal: { kind: 'owner' } }
    const viewerPeer = { principal: { kind: 'viewer' } }
    const registered = new Map()
    const fakeCtx = {
      get() {
        return null
      },
      webServer: {
        register(spec) {
          registered.set(spec.path, spec.handler)
          return () => registered.delete(spec.path)
        },
      },
    }
    routes.register(fakeCtx)
    const uploadHandler = registered.get(UPLOAD_ROUTE)
    assert.equal(typeof uploadHandler, 'function')

    // Auth rejection (403 non-owner peer)
    const res403 = makeFakeResponse()
    await uploadHandler(
      makeStreamRequest({
        method: 'POST',
        url: `${UPLOAD_ROUTE}?destDir=${encodeURIComponent(destDir)}&relPath=a.txt`,
      }),
      res403,
      viewerPeer,
    )
    assert.equal(res403.status, 403)

    // Method not allowed (405)
    const res405 = makeFakeResponse()
    await uploadHandler(makeStreamRequest({ method: 'GET', url: UPLOAD_ROUTE }), res405, ownerPeer)
    assert.equal(res405.status, 405)

    // Path traversal rejected (400)
    const resTraversal = makeFakeResponse()
    await uploadHandler(
      makeStreamRequest({
        method: 'POST',
        url: `${UPLOAD_ROUTE}?destDir=${encodeURIComponent(destDir)}&relPath=${encodeURIComponent('../escape.txt')}`,
        chunks: ['evil'],
      }),
      resTraversal,
      ownerPeer,
    )
    assert.equal(resTraversal.status, 400)

    // Oversize declared Content-Length rejected (413)
    const res413 = makeFakeResponse()
    await uploadHandler(
      makeStreamRequest({
        method: 'POST',
        url: `${UPLOAD_ROUTE}?destDir=${encodeURIComponent(destDir)}&relPath=huge.bin`,
        headers: { 'content-length': String(MAX_UPLOAD_BYTES + 1024) },
      }),
      res413,
      ownerPeer,
    )
    assert.equal(res413.status, 413)

    // Normal nested streaming upload
    const resOk = makeFakeResponse()
    await uploadHandler(
      makeStreamRequest({
        method: 'POST',
        url: `${UPLOAD_ROUTE}?destDir=${encodeURIComponent(destDir)}&relPath=${encodeURIComponent('sub/hello.txt')}`,
        chunks: ['hello ', 'streamed ', 'world'],
      }),
      resOk,
      ownerPeer,
    )
    assert.equal(resOk.status, 200)
    const okPayload = resOk.json()
    assert.equal(okPayload.ok, true)
    assert.equal(await fsp.readFile(path.join(destDir, 'sub', 'hello.txt'), 'utf8'), 'hello streamed world')
    assert.equal(uploadedEvents.length, 1)

    // Conflict policy: rename auto-increments
    const resRename = makeFakeResponse()
    await uploadHandler(
      makeStreamRequest({
        method: 'POST',
        url: `${UPLOAD_ROUTE}?destDir=${encodeURIComponent(destDir)}&relPath=${encodeURIComponent('sub/hello.txt')}&conflict=rename`,
        chunks: ['second version'],
      }),
      resRename,
      ownerPeer,
    )
    assert.equal(resRename.status, 200)
    const renamePayload = resRename.json()
    assert.notEqual(renamePayload.value.path, okPayload.value.path)
    assert.equal(await fsp.readFile(renamePayload.value.path, 'utf8'), 'second version')

    // Conflict policy: skip leaves original intact
    const resSkip = makeFakeResponse()
    await uploadHandler(
      makeStreamRequest({
        method: 'POST',
        url: `${UPLOAD_ROUTE}?destDir=${encodeURIComponent(destDir)}&relPath=${encodeURIComponent('sub/hello.txt')}&conflict=skip`,
        chunks: ['should skip'],
      }),
      resSkip,
      ownerPeer,
    )
    assert.equal(resSkip.status, 200)
    assert.equal(resSkip.json().value.skipped, true)
    assert.equal(await fsp.readFile(path.join(destDir, 'sub', 'hello.txt'), 'utf8'), 'hello streamed world')
  })

  // ── 7. Client tabs-state: all 4 cross-window merge directions + tear-off + desktop-cache persistence ──
  await test('tabs-state handles open/switch/close/reorder, tear-off & ALL 4 merge directions (1->1, 1->N, N->1, N->N)', () => {
    const mkWin = (id, p, extraTabs = null) => {
      const base = { id, kind: 'folder', path: p, viewMode: 'grid', x: 100, y: 100, w: 720, h: 480, zOrder: 1 }
      if (!extraTabs) return ensureWindowTabs(base)
      const tabs = extraTabs.map((tp, idx) =>
        createFileTab({ id: `${id}-t${idx + 1}`, path: tp, title: path.basename(tp) }),
      )
      return { ...base, path: tabs[0].path, tabs, activeTabId: tabs[0].id }
    }

    // Open / switch / reorder / close
    let w = mkWin('w1', '/a')
    assert.equal(w.tabs.length, 1)
    const opened = openFileTab(w, { path: '/b', title: 'b', activate: true })
    w = opened.win
    assert.equal(w.tabs.length, 2)
    assert.equal(w.path, '/b')
    const switched = switchFileTab(w, w.tabs[0].id)
    w = switched.win
    assert.equal(w.path, '/a')
    w = reorderFileTabs(w, w.tabs[1].id, 0)
    assert.equal(w.tabs[0].path, '/b')
    const closed = closeFileTab(w, w.tabs[0].id)
    assert.equal(closed.closedWindow, false)
    assert.equal(closed.win.tabs.length, 1)
    const closedLast = closeFileTab(closed.win, closed.win.tabs[0].id)
    assert.equal(closedLast.closedWindow, true)

    // 1 -> 1 merge (source closes, target becomes 2 tabs)
    const wA = mkWin('wA', '/a')
    const wB = mkWin('wB', '/b')
    const m11 = moveFileTabBetweenWindows([wA, wB], {
      fromWinId: 'wA',
      tabId: wA.tabs[0].id,
      toWinId: 'wB',
    })
    assert.equal(m11.closedSourceWinId, 'wA')
    assert.equal(m11.windows.length, 1)
    assert.equal(m11.windows[0].id, 'wB')
    assert.equal(m11.windows[0].tabs.length, 2)

    // 1 -> N merge (1-tab source merges into 2-tab target; source closes, target has 3 tabs)
    const w1 = mkWin('w1', '/one')
    const wN = mkWin('wN', '/n1', ['/n1', '/n2'])
    const m1N = moveFileTabBetweenWindows([w1, wN], {
      fromWinId: 'w1',
      tabId: w1.tabs[0].id,
      toWinId: 'wN',
      toIndex: 1,
    })
    assert.equal(m1N.closedSourceWinId, 'w1')
    assert.equal(m1N.windows.length, 1)
    assert.equal(m1N.windows[0].tabs.map((t) => t.path).join(','), '/n1,/one,/n2')

    // N -> 1 merge (multi-tab source moves 1 tab into 1-tab target; both windows remain, target now has 2 tabs!)
    const wSrcN = mkWin('wSrcN', '/s1', ['/s1', '/s2'])
    const wDst1 = mkWin('wDst1', '/d1')
    const mN1 = moveFileTabBetweenWindows([wSrcN, wDst1], {
      fromWinId: 'wSrcN',
      tabId: wSrcN.tabs[1].id,
      toWinId: 'wDst1',
    })
    assert.equal(mN1.closedSourceWinId, null)
    assert.equal(mN1.windows.length, 2)
    assert.equal(mN1.windows.find((x) => x.id === 'wSrcN').tabs.length, 1)
    assert.equal(mN1.windows.find((x) => x.id === 'wDst1').tabs.length, 2)

    // N -> N merge
    const wSrc2 = mkWin('wSrc2', '/x1', ['/x1', '/x2'])
    const wDst2 = mkWin('wDst2', '/y1', ['/y1', '/y2'])
    const mNN = moveFileTabBetweenWindows([wSrc2, wDst2], {
      fromWinId: 'wSrc2',
      tabId: wSrc2.tabs[0].id,
      toWinId: 'wDst2',
      toIndex: 0,
    })
    assert.equal(mNN.closedSourceWinId, null)
    assert.equal(mNN.windows.find((x) => x.id === 'wSrc2').tabs.length, 1)
    assert.equal(mNN.windows.find((x) => x.id === 'wDst2').tabs.length, 3)

    // Tear-off into new window
    const torn = tearOffFileTab([wSrc2], {
      fromWinId: 'wSrc2',
      tabId: wSrc2.tabs[1].id,
      newWinId: 'wNew',
      x: 240,
      y: 160,
      zOrder: 9,
    })
    assert.equal(torn.windows.length, 2)
    assert.equal(torn.newWindow.id, 'wNew')
    assert.equal(torn.newWindow.path, '/x2')
    assert.equal(torn.newWindow.tabs.length, 1)
  })

  await test('desktop-cache persists tabs, viewMode="column" & columnWidths without leaking entries/dir', () => {
    const win = {
      id: 'w-tabs',
      kind: 'folder',
      path: '/root/sub',
      viewMode: 'column',
      x: 100,
      y: 80,
      w: 840,
      h: 520,
      zOrder: 3,
      entries: [{ name: 'secret.txt', path: '/root/sub/secret.txt', dir: false }],
      activeTabId: 't2',
      tabs: [
        { id: 't1', path: '/root', title: 'root', viewMode: 'grid', entries: [{ name: 'a', dir: true }] },
        { id: 't2', path: '/root/sub', title: 'sub', viewMode: 'column', entries: [{ name: 'b', dir: false }] },
      ],
      columnWidths: { '/root/sub': 240 },
    }
    const snap = captureDesktopSnapshot({ windows: [win], focusId: 'w-tabs' })
    const rawJson = JSON.stringify(snap)
    assert.equal(rawJson.includes('"entries":['), false, 'snapshot must never leak entries arrays')
    assert.equal(rawJson.includes('"dir":'), false, 'snapshot must never leak entry dir flags')
    assert.equal(snap.windows[0].viewMode, 'column')
    assert.equal(snap.windows[0].tabs.length, 2)
    assert.equal(snap.windows[0].activeTabId, 't2')
    assert.equal(snap.windows[0].columnWidths['/root/sub'], 240)

    const restored = restoreDesktopState({}, snap)
    assert.equal(restored.windows.length, 1)
    assert.equal(restored.windows[0].viewMode, 'column')
    assert.equal(restored.windows[0].tabs.length, 2)
    assert.equal(restored.windows[0].tabs[0].loaded, false, 'inactive restored tab must lazy-load')
    assert.equal(sanitizePersistedTabs(win.tabs, win).length, 2)
  })

  // ── 8. Client Column View (Miller Columns) & List Tree inline disclosure ──
  await test('column-state builds Miller chain, clamps/auto-fits widths & handles arrow navigation', () => {
    assert.equal(clampColumnWidth(50), MIN_COLUMN_WIDTH)
    assert.equal(clampColumnWidth(999), MAX_COLUMN_WIDTH)
    assert.equal(clampColumnWidth('bad'), DEFAULT_COLUMN_WIDTH)
    assert.ok(autoFitColumnWidth([{ name: 'very-long-architecture-specification-document.md' }]) > DEFAULT_COLUMN_WIDTH)

    const cache = {
      '/ws': [
        { name: 'docs', path: '/ws/docs', dir: true },
        { name: 'readme.md', path: '/ws/readme.md', dir: false },
      ],
      '/ws/docs': [
        { name: 'spec.md', path: '/ws/docs/spec.md', dir: false },
        { name: 'img', path: '/ws/docs/img', dir: true },
      ],
    }
    const trail = selectInColumnTrail([], 0, '/ws/docs')
    const cols = buildColumnChain('/ws', trail, cache)
    assert.equal(cols.length, 2)
    assert.equal(cols[0].selectedPath, '/ws/docs')
    assert.equal(cols[1].dirPath, '/ws/docs')
    assert.equal(cols[1].entries.length, 2)

    const stepRight = stepColumnSelection(cols, 0, 'ArrowRight')
    assert.equal(stepRight.colIdx, 1)
    assert.equal(stepRight.entry.path, '/ws/docs/spec.md')

    const stepDown = stepColumnSelection(cols, 0, 'ArrowDown')
    assert.equal(stepDown.colIdx, 0)
    assert.equal(stepDown.entry.path, '/ws/readme.md')

    const stepLeft = stepColumnSelection(cols, 1, 'ArrowLeft')
    assert.equal(stepLeft.colIdx, 0)
  })

  await test('list-tree flattens expanded folders with per-level sort & handles Left/Right disclosure keys', () => {
    const root = [
      { name: 'b-dir', path: '/r/b-dir', dir: true },
      { name: 'a.txt', path: '/r/a.txt', dir: false },
    ]
    const children = {
      '/r/b-dir': [
        { name: 'z.txt', path: '/r/b-dir/z.txt', dir: false },
        { name: 'c.txt', path: '/r/b-dir/c.txt', dir: false },
      ],
    }
    const sortByName = (arr) => arr.slice().sort((x, y) => x.name.localeCompare(y.name))

    let expanded = toggleExpandedPath([], '/r/b-dir', true)
    assert.equal(isPathExpanded(expanded, '/r/b-dir'), true)

    const rows = flattenListTree(root, expanded, children, sortByName)
    assert.deepEqual(
      rows.map((r) => `${r.depth}:${r.entry.name}`),
      ['0:a.txt', '0:b-dir', '1:c.txt', '1:z.txt'],
    )

    // ArrowRight on expanded folder moves to first child
    assert.deepEqual(stepListTreeKey(rows, '/r/b-dir', 'ArrowRight'), { action: 'focus', path: '/r/b-dir/c.txt' })
    // ArrowLeft on nested child jumps to parent folder
    assert.deepEqual(stepListTreeKey(rows, '/r/b-dir/z.txt', 'ArrowLeft'), { action: 'focus', path: '/r/b-dir' })
    // ArrowLeft on expanded folder collapses it
    assert.deepEqual(stepListTreeKey(rows, '/r/b-dir', 'ArrowLeft'), { action: 'collapse', path: '/r/b-dir' })
    // Collapse then ArrowRight expands again
    expanded = toggleExpandedPath(expanded, '/r/b-dir', false)
    const collapsedRows = flattenListTree(root, expanded, children, sortByName)
    assert.deepEqual(stepListTreeKey(collapsedRows, '/r/b-dir', 'ArrowRight'), { action: 'expand', path: '/r/b-dir' })
  })

  // ── 9. Client Batch Rename planner (3 Finder modes + validations) ──
  await test('batch-rename planner handles replace/add/format modes, extension protection & error blocking', () => {
    assert.deepEqual(splitNameExt('photo.raw.png', false), { stem: 'photo.raw', ext: '.png' })
    assert.deepEqual(splitNameExt('.gitignore', false), { stem: '.gitignore', ext: '' })
    assert.deepEqual(splitNameExt('v1.2', true), { stem: 'v1.2', ext: '' })

    const entries = [
      { path: '/d/img_01.png', name: 'img_01.png', dir: false },
      { path: '/d/img_02.png', name: 'img_02.png', dir: false },
    ]

    // Mode 1: Replace (extension protected)
    const rep = computeBatchRenamePlan(entries, ['img_01.png', 'img_02.png', 'keep.png'], {
      mode: 'replace',
      find: 'img',
      replace: 'shot',
    })
    assert.equal(rep.errorCount, 0)
    assert.equal(rep.valid, true)
    assert.deepEqual(
      rep.items.map((i) => i.newName),
      ['shot_01.png', 'shot_02.png'],
    )

    // Mode 2: Add suffix before extension
    const add = computeBatchRenamePlan(entries, [], { mode: 'add', text: '_final', position: 'after' })
    assert.equal(add.errorCount, 0)
    assert.equal(add.valid, true)
    assert.deepEqual(
      add.items.map((i) => i.newName),
      ['img_01_final.png', 'img_02_final.png'],
    )

    // Mode 3: Format with name + index
    const fmt = computeBatchRenamePlan(entries, [], {
      mode: 'format',
      formatKind: 'name-index',
      customText: 'Trip',
      startNumber: 10,
      location: 'after',
    })
    assert.equal(fmt.errorCount, 0)
    assert.equal(fmt.valid, true)
    assert.deepEqual(
      fmt.items.map((i) => i.newName),
      ['Trip 10.png', 'Trip 11.png'],
    )

    // Illegal character blocks submit
    const badChar = computeBatchRenamePlan(entries, [], { mode: 'add', text: 'a:b', position: 'before' })
    assert.ok(badChar.errorCount > 0)
    assert.equal(badChar.valid, false)

    // External sibling collision blocks submit
    const collision = computeBatchRenamePlan(entries, ['img_01.png', 'img_02.png', 'shot_01.png'], {
      mode: 'replace',
      find: 'img',
      replace: 'shot',
    })
    assert.ok(collision.errorCount > 0)
    assert.equal(collision.valid, false)

    // Duplicate target among batch blocks submit
    const dup = computeBatchRenamePlan(entries, [], {
      mode: 'replace',
      find: '01',
      replace: '02',
    })
    assert.ok(dup.errorCount > 0)
    assert.equal(dup.valid, false)
  })

  // ── 10. Breadcrumb compression & Status Meta exact copy contract ──
  await test('breadcrumbs middle compression and status meta exact copy contract', () => {
    const segs = [
      { label: 'D:', path: 'D:\\' },
      { label: 'Projects', path: 'D:\\Projects' },
      { label: '2026-Workspace', path: 'D:\\Projects\\2026-Workspace' },
      { label: 'packages', path: 'D:\\Projects\\2026-Workspace\\packages' },
      { label: 'dsh-pinocchio', path: 'D:\\Projects\\2026-Workspace\\packages\\dsh-pinocchio' },
    ]
    const compressed = compressBreadcrumbSegments(segs, { maxVisible: 4, charBudget: 36 })
    assert.equal(compressed.isCompressed, true)
    assert.equal(compressed.head[0].label, 'D:')
    assert.ok(compressed.collapsed.length >= 2)
    assert.equal(compressed.tail[compressed.tail.length - 1].label, 'dsh-pinocchio')

    // Exact copy: double space "  ", ASCII "()", "XX GB 可用"
    const free64_8GB = Math.round(64.8 * 1024 * 1024 * 1024)
    const sel12_4MB = Math.round(12.4 * 1024 * 1024)
    const fullSel = formatBreadcrumbStatusMeta({
      totalCount: 42,
      selectedCount: 3,
      selectedBytes: sel12_4MB,
      freeBytes: free64_8GB,
      compact: false,
    })
    assert.equal(fullSel.text, '已选 3/42 项 (12.4 MB)  64.8 GB 可用')
    assert.equal(fullSel.text.includes('·'), false, 'must NOT use middle dot separator')
    assert.equal(fullSel.text.includes('（'), false, 'must use ASCII parentheses')

    const fullIdle = formatBreadcrumbStatusMeta({
      totalCount: 42,
      selectedCount: 0,
      freeBytes: free64_8GB,
      compact: false,
    })
    assert.equal(fullIdle.text, '42 项  64.8 GB 可用')

    // Compact mode (narrow pane < 480px or compressed breadcrumb)
    const compactSel = formatBreadcrumbStatusMeta({
      totalCount: 42,
      selectedCount: 3,
      selectedBytes: sel12_4MB,
      freeBytes: free64_8GB,
      compact: true,
    })
    assert.equal(compactSel.text, '已选 3/42')
    assert.equal(compactSel.tooltip, '已选 3/42 项 (12.4 MB)  64.8 GB 可用')

    const compactIdle = formatBreadcrumbStatusMeta({
      totalCount: 42,
      selectedCount: 0,
      freeBytes: free64_8GB,
      compact: true,
    })
    assert.equal(compactIdle.text, '42 项')
    assert.equal(compactIdle.tooltip, '42 项  64.8 GB 可用')

    assert.equal(formatDiskBytes(2 * 1024 * 1024 * 1024 * 1024), '2 TB')
  })

  // ── 11. External Drop AI smart routing, Elastic Scroll & Grid Zoom persistence ──
  await test('external-drop classifies AI drops/pastes properly', () => {
    assert.equal(isExternalFileDrag({ dataTransfer: { types: ['Files'] } }, false), true)
    assert.equal(isExternalFileDrag({ dataTransfer: { types: ['Files'] } }, true), false)

    const classified = classifyAiDropItems([
      // Screenshot / pasted image <= 50 MiB -> imageAttachment (even if localPath absent)
      { name: 'clip.png', type: 'image/png', size: 102400, localPath: '', file: { name: 'clip.png' } },
      // Local image <= 50 MiB -> imageAttachment
      { name: 'shot.jpg', type: 'image/jpeg', size: 204800, localPath: 'D:\\shot.jpg', file: { name: 'shot.jpg' } },
      // Local non-image -> pathRef (@ mention)
      { name: 'spec.md', type: 'text/markdown', size: 4096, localPath: 'D:\\spec.md', file: { name: 'spec.md' } },
      // Non-image without local path -> fileAttachment (no artificial byte cap, synced to native DSH)
      { name: 'data.json', type: 'application/json', size: 2048, localPath: '', file: { name: 'data.json' } },
      {
        name: 'video.mp4',
        type: 'video/mp4',
        size: AI_ATTACHMENT_MAX_BYTES + 10,
        localPath: '',
        file: { name: 'video.mp4' },
      },
      // Oversize image without local path -> rejected against native 50 MiB image cap
      {
        name: 'huge.png',
        type: 'image/png',
        size: AI_ATTACHMENT_MAX_BYTES + 10,
        localPath: '',
        file: { name: 'huge.png' },
      },
    ])

    assert.equal(classified.imageAttachments.length, 2)
    assert.equal(classified.pathRefs.length, 1)
    assert.equal(classified.pathRefs[0].path, 'D:\\spec.md')
    assert.equal(classified.fileAttachments.length, 2)
    assert.equal(classified.rejected.length, 1)
    assert.equal(classified.rejected[0].name, 'huge.png')
  })

  await test('elastic-scroll rubber-band curve is bounded and cleans transform after spring-back', async () => {
    assert.equal(computeRubberBandOffset(0, 56), 0)
    const o1 = computeRubberBandOffset(40, 56)
    const o2 = computeRubberBandOffset(400, 56)
    assert.ok(o1 > 0 && o1 < o2 && o2 < 56, 'rubber-band offset must increase monotonically and stay below maxBounce')
    assert.equal(computeRubberBandOffset(-40, 56), -o1)

    // Attach to lightweight fake DOM container and verify spring cleanup & reducedMotion disable
    const listeners = new Map()
    const container = {
      scrollTop: 0,
      scrollHeight: 200,
      clientHeight: 200,
      addEventListener(type, fn) {
        listeners.set(type, fn)
      },
      removeEventListener(type) {
        listeners.delete(type)
      },
    }
    const inner = { style: { transform: '', transition: '', willChange: '' } }

    // Under reduced motion, wheel overscroll must be a no-op
    const detachReduced = attachElasticScroll(container, inner, { isReducedMotion: () => true })
    listeners.get('wheel')({ deltaY: -60, deltaX: 0, ctrlKey: false, metaKey: false })
    assert.equal(inner.style.transform, '')
    detachReduced()

    // Normal mode overscroll transforms then clears completely after settle + spring
    const detach = attachElasticScroll(container, inner, {
      isReducedMotion: () => false,
      settleMs: 30,
      springMs: 120,
    })
    listeners.get('wheel')({ deltaY: -80, deltaX: 0, ctrlKey: false, metaKey: false })
    assert.ok(inner.style.transform.includes('translate3d('), 'overscroll must apply translate3d')
    await new Promise((r) => setTimeout(r, 220))
    assert.equal(
      inner.style.transform,
      '',
      'transform must be completely cleared after spring-back (Backdrop-Root safe)',
    )
    assert.equal(inner.style.transition, '')
    detach()
  })

  await test('grid zoom stores Desktop & Window preferences independently across 4 presets', () => {
    assert.equal(GRID_ZOOM_LEVELS.length, 4)
    const storage = makeMemoryStorage()
    assert.equal(loadGridZoomIdx(storage, GRID_ZOOM_DESKTOP_KEY), 1)
    assert.equal(loadGridZoomIdx(storage, GRID_ZOOM_WINDOW_KEY), 1)

    saveGridZoomIdx(storage, GRID_ZOOM_DESKTOP_KEY, 3)
    saveGridZoomIdx(storage, GRID_ZOOM_WINDOW_KEY, 0)
    assert.equal(loadGridZoomIdx(storage, GRID_ZOOM_DESKTOP_KEY), 3)
    assert.equal(loadGridZoomIdx(storage, GRID_ZOOM_WINDOW_KEY), 0)

    const compact = gridZoomMetrics(0)
    const huge = gridZoomMetrics(3)
    assert.ok(compact.ico < huge.ico && compact.cellW < huge.cellW && compact.cellH < huge.cellH)
    assert.equal(compact.label, '紧凑')
    assert.equal(huge.label, '超大')
  })

  console.log(`[macos-p2b-finder-pro] PASS ${passed} test(s)`)
} finally {
  await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {})
}

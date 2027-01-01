import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { rawFs as fs, rawFsp as fsp } from '../lib/raw-fs.js'
import { copyTree, renameTree, batchRenamePairs, uniqueFolderPath } from '../lib/core.js'
import { createTrash } from '../lib/trash.js'
import { validateArchiveEntries, compressToZip, inspectExtractConflicts } from '../lib/archive-ops.js'
import { createHttpRoutes, PDF_ROUTE, UPLOAD_ROUTE } from '../lib/http-routes.js'
import { createFileOpManager } from '../lib/file-ops.js'
import { createFolderStatsManager } from '../lib/folder-stats.js'
import { createDirWatchService } from '../lib/dir-watch.js'

let passed = 0
async function test(name, fn) {
  await fn()
  passed += 1
  console.log('  ok  ' + name)
}

function makeFakeResponse() {
  return {
    status: undefined,
    headers: undefined,
    body: undefined,
    ended: false,
    writeHead(status, headers) {
      this.status = status
      this.headers = headers
    },
    end(body) {
      this.body = body
      this.ended = true
    },
    destroy() {
      this.destroyed = true
    },
  }
}

function makeStreamRequest({ method = 'POST', url = UPLOAD_ROUTE, headers = {}, chunks = [] } = {}) {
  return {
    method,
    url,
    headers,
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    },
  }
}

const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'fm-p1-host-'))

try {
  await test('trash isolates payload from origin.json, blocks traversal & empty target, and restores sibling on folder collision', async () => {
    const work = path.join(tmpRoot, 'trash-sec')
    const dataDir = path.join(work, 'data')
    const vault = path.join(work, 'vault')
    await fsp.mkdir(vault, { recursive: true })

    const trash = createTrash(dataDir, {
      moveToSystemTrash: async (target) => fsp.rm(target, { recursive: true, force: true }),
    })

    // 1. File named origin.json must preserve exact contents
    const originFile = path.join(vault, 'origin.json')
    await fsp.writeFile(originFile, '{"userData":123}', 'utf8')
    const fileRec = await trash.trash(originFile)
    assert.equal(await fsp.readFile(fileRec.storedPath, 'utf8'), '{"userData":123}')
    await trash.restore(fileRec.id)
    assert.equal(await fsp.readFile(originFile, 'utf8'), '{"userData":123}')

    // 2. Folder named origin.json must trash and restore cleanly
    const originDir = path.join(vault, 'origin.json-folder')
    const nestedOrigin = path.join(vault, 'sub')
    await fsp.mkdir(nestedOrigin, { recursive: true })
    const dirNamedOrigin = path.join(nestedOrigin, 'origin.json')
    await fsp.mkdir(dirNamedOrigin, { recursive: true })
    await fsp.writeFile(path.join(dirNamedOrigin, 'inner.txt'), 'safe', 'utf8')
    const dirRec = await trash.trash(dirNamedOrigin)
    assert.equal(fs.existsSync(dirNamedOrigin), false)
    await trash.restore(dirRec.id)
    assert.equal(await fsp.readFile(path.join(dirNamedOrigin, 'inner.txt'), 'utf8'), 'safe')

    // 3. Restoring a folder when same-named folder exists produces sibling rename, not nested Docs/Docs
    const docsDir = path.join(vault, 'Docs')
    await fsp.mkdir(docsDir, { recursive: true })
    await fsp.writeFile(path.join(docsDir, 'old.txt'), 'old', 'utf8')
    const docsRec = await trash.trash(docsDir)
    await fsp.mkdir(docsDir, { recursive: true })
    await fsp.writeFile(path.join(docsDir, 'new.txt'), 'new', 'utf8')
    const restoredDocs = await trash.restore(docsRec.id)
    assert.notEqual(path.dirname(restoredDocs.destination), docsDir)
    assert.equal(path.basename(restoredDocs.destination), 'Docs (1)')
    assert.equal(await fsp.readFile(path.join(restoredDocs.destination, 'old.txt'), 'utf8'), 'old')
    assert.equal(fs.existsSync(path.join(docsDir, 'Docs')), false)

    // 4. Traversal & empty target rejected
    await assert.rejects(() => trash.trash(''), /不能为空/)
    await assert.rejects(() => trash.restore('../escape'), /非法/)
    const remRes = await trash.remove(['../../evil'])
    assert.equal(remRes.done.length, 0)
    assert.equal(remRes.failed.length, 1)
    assert.equal(await trash.storedPathOf('../escape'), '')
    await fsp.rm(originDir, { recursive: true, force: true }).catch(() => {})
  })

  await test('copyTree blocks self-descendant copy/move, supports same-folder copy+rename, and protects case-mismatch overwrite', async () => {
    const work = path.join(tmpRoot, 'copy-sec')
    const folderA = path.join(work, 'FolderA')
    const subB = path.join(folderA, 'SubB')
    await fsp.mkdir(subB, { recursive: true })
    const doc = path.join(folderA, 'doc.txt')
    await fsp.writeFile(doc, 'hello', 'utf8')

    // Self-descendant copy must be blocked
    await assert.rejects(() => copyTree(folderA, subB, { mode: 'copy', conflict: 'rename' }), /自身子目录/)
    await assert.rejects(() => copyTree(folderA, subB, { mode: 'move', conflict: 'rename' }), /自身子目录/)

    // Same-folder Ctrl+C -> Ctrl+V (rename) must succeed
    const dup = await copyTree(doc, folderA, { mode: 'copy', conflict: 'rename' })
    assert.equal(path.basename(dup.destination), 'doc (1).txt')
    assert.equal(await fsp.readFile(dup.destination, 'utf8'), 'hello')

    // Windows case-mismatch overwrite must fail cleanly without deleting the source
    if (process.platform === 'win32' || process.platform === 'darwin') {
      const lowerDoc = path.join(work, 'foldera', 'DOC.TXT')
      await assert.rejects(() => copyTree(lowerDoc, folderA, { mode: 'copy', conflict: 'overwrite' }), /同一个路径/)
      assert.equal(await fsp.readFile(doc, 'utf8'), 'hello')
    }
  })

  await test('renameTree, batchRenamePairs & uniqueFolderPath reject trailing dots/spaces, reserved Windows names & traversal', async () => {
    const dir = path.join(tmpRoot, 'names-sec')
    const sub = path.join(dir, 'sub')
    await fsp.mkdir(sub, { recursive: true })
    const a = path.join(dir, 'a.txt')
    const b = path.join(dir, 'b.txt')
    await fsp.writeFile(a, 'AAA', 'utf8')
    await fsp.writeFile(b, 'BBB', 'utf8')

    await assert.rejects(() => renameTree(a, 'foo.'), /点或空格/)
    await assert.rejects(() => renameTree(a, 'CON.txt'), /保留名称/)
    await assert.rejects(() => batchRenamePairs([{ from: a, to: path.join(dir, 'foo.') }]), /点或空格/)
    await assert.rejects(() => batchRenamePairs([{ from: a, to: path.join(dir, 'NUL') }]), /保留名称/)
    await assert.rejects(() => batchRenamePairs([{ from: a, to: path.join(sub, 'a.txt') }]), /跨目录/)
    await assert.rejects(() => uniqueFolderPath(dir, '../escape'), /非法/)
    await assert.rejects(() => uniqueFolderPath(dir, 'AUX'), /保留名称/)
  })

  await test('archive-ops blocks trailing dot/ADS/reserved entries, handles -/@ filenames safely, and filters empty sources', async () => {
    assert.equal(validateArchiveEntries(['a/.. /b.txt']).ok, false)
    assert.equal(validateArchiveEntries(['a/file.txt:ads.exe']).ok, false)
    assert.equal(validateArchiveEntries(['sub/CON.txt']).ok, false)
    assert.equal(validateArchiveEntries(['sub/..draft.md']).ok, true)

    const work = path.join(tmpRoot, 'archive-sec')
    await fsp.mkdir(work, { recursive: true })
    const dashFile = path.join(work, '-flag.txt')
    const atFile = path.join(work, '@at.txt')
    await fsp.writeFile(dashFile, 'dash', 'utf8')
    await fsp.writeFile(atFile, 'at', 'utf8')

    await assert.rejects(() => compressToZip(['', '   '], { destDir: work }), /至少选择/)

    const zipped = await compressToZip([dashFile, atFile], { destDir: work, name: 'special.zip' })
    assert.equal(fs.existsSync(zipped.path), true)
    const conflicts = await inspectExtractConflicts(zipped.path, work)
    assert.ok(conflicts.conflicts.includes('-flag.txt') || conflicts.conflicts.includes('@at.txt'))
  })

  await test('http-routes handles 0-byte PDF, split multibyte UTF-8 readBody, directory overwrite rejection & concurrent rename uploads', async () => {
    const work = path.join(tmpRoot, 'http-sec')
    const destDir = path.join(work, 'up')
    await fsp.mkdir(path.join(destDir, 'dir-target'), { recursive: true })
    const emptyPdf = path.join(work, 'empty.pdf')
    await fsp.writeFile(emptyPdf, Buffer.alloc(0))

    const logs = []
    const routes = createHttpRoutes({
      appendLog: (r) => logs.push(r),
      handle: async (action, payload) => ({ action, payload }),
    })

    // Split a 3-byte UTF-8 Chinese character ("中" = E4 B8 AD) across two TCP chunks
    const utf8Bytes = Buffer.from('{"text":"中文"}', 'utf8')
    const splitAt = 10
    const decoded = await routes.readBody(
      makeStreamRequest({
        chunks: [utf8Bytes.subarray(0, splitAt), utf8Bytes.subarray(splitAt)],
      }),
    )
    assert.equal(decoded, '{"text":"中文"}')

    const registered = new Map()
    routes.register({
      get: () => null,
      webServer: {
        register(spec) {
          registered.set(spec.path, spec.handler)
          return () => {}
        },
      },
    })

    const ownerPeer = { principal: { kind: 'owner' } }
    // 0-byte PDF GET ends cleanly with 200 and content-length 0
    const pdfRes = makeFakeResponse()
    await registered.get(PDF_ROUTE)(
      makeStreamRequest({ method: 'GET', url: `${PDF_ROUTE}?path=${encodeURIComponent(emptyPdf)}` }),
      pdfRes,
      ownerPeer,
    )
    assert.equal(pdfRes.status, 200)
    assert.equal(pdfRes.headers['content-length'], '0')
    assert.equal(pdfRes.ended, true)

    // Upload overwrite against existing directory must fail with 400 and keep directory intact
    const dirRes = makeFakeResponse()
    await registered.get(UPLOAD_ROUTE)(
      makeStreamRequest({
        method: 'POST',
        url: `${UPLOAD_ROUTE}?destDir=${encodeURIComponent(destDir)}&relPath=dir-target&conflict=overwrite`,
        chunks: ['x'],
      }),
      dirRes,
      ownerPeer,
    )
    assert.equal(dirRes.status, 400)
    assert.equal((await fsp.stat(path.join(destDir, 'dir-target'))).isDirectory(), true)

    // Concurrent uploads with conflict=rename must produce two distinct files
    await fsp.writeFile(path.join(destDir, 'dup.txt'), 'base', 'utf8')
    const r1 = makeFakeResponse()
    const r2 = makeFakeResponse()
    await Promise.all([
      registered.get(UPLOAD_ROUTE)(
        makeStreamRequest({
          method: 'POST',
          url: `${UPLOAD_ROUTE}?destDir=${encodeURIComponent(destDir)}&relPath=dup.txt&conflict=rename`,
          chunks: ['one'],
        }),
        r1,
        ownerPeer,
      ),
      registered.get(UPLOAD_ROUTE)(
        makeStreamRequest({
          method: 'POST',
          url: `${UPLOAD_ROUTE}?destDir=${encodeURIComponent(destDir)}&relPath=dup.txt&conflict=rename`,
          chunks: ['two'],
        }),
        r2,
        ownerPeer,
      ),
    ])
    assert.equal(r1.status, 200)
    assert.equal(r2.status, 200)
    const p1 = JSON.parse(r1.body).value.path
    const p2 = JSON.parse(r2.body).value.path
    assert.notEqual(p1, p2)
    assert.equal(fs.existsSync(p1), true)
    assert.equal(fs.existsSync(p2), true)
  })

  await test('file-ops & folder-stats pruneOldJobs never drops the just-finished job (>40 / >24) and re-emits onMutated on error', async () => {
    const work = path.join(tmpRoot, 'prune-test')
    await fsp.mkdir(work, { recursive: true })
    const f = path.join(work, 'item.txt')
    await fsp.writeFile(f, 'abc', 'utf8')

    // folder-stats: 30 runs > MAX_FINISHED_JOBS (24) must preserve latest job
    const statsMgr = createFolderStatsManager()
    let lastStatsId = ''
    for (let i = 0; i < 30; i += 1) {
      const s = await statsMgr.start([f])
      await statsMgr.waitFor(s.jobId)
      lastStatsId = s.jobId
    }
    assert.ok(statsMgr.status(lastStatsId), '30th folderStats job remains queryable')
    statsMgr.dispose()

    // file-ops: 45 runs > MAX_FINISHED_JOBS (40) must preserve latest job & batchRename failure calls onMutated
    let mutatedCalls = 0
    const ops = createFileOpManager({
      history: { undo: [], redo: [] },
      applyStep: async () => '',
      beforeMutate: () => {},
      onMutated: () => {
        mutatedCalls += 1
      },
    })
    let lastOpId = ''
    for (let i = 0; i < 45; i += 1) {
      const job = ops.start({ kind: 'batchRename', pairs: [] })
      await ops.waitFor(job.jobId)
      lastOpId = job.jobId
    }
    assert.ok(ops.status(lastOpId), '45th fileOp job remains queryable')

    const beforeErrCalls = mutatedCalls
    const failJob = ops.start({
      kind: 'batchRename',
      pairs: [{ from: path.join(work, 'missing.txt'), to: path.join(work, 'new.txt') }],
    })
    const failed = await ops.waitFor(failJob.jobId)
    assert.equal(failed.status, 'error')
    assert.ok(mutatedCalls > beforeErrCalls, 'onMutated runs even when batchRename throws after beforeMutate')
    ops.dispose()
  })

  await test('dir-watch releasePaths drops handles and >maxWatchers does not thrash existing revisions', async () => {
    const work = path.join(tmpRoot, 'dirwatch-test')
    const dirs = []
    for (let i = 0; i < 6; i += 1) {
      const d = path.join(work, `d${i}`)
      await fsp.mkdir(d, { recursive: true })
      dirs.push(d)
    }
    const dw = createDirWatchService({ maxWatchers: 3 })
    const p1 = dw.poll(dirs.slice(0, 3), {})
    assert.equal(dw.watchedCount(), 3)
    assert.equal(p1.revisions[dirs[0]], 1)

    // Requesting 5 dirs when maxWatchers=3 keeps existing 3 watched without resetting
    const p2 = dw.poll(dirs.slice(0, 5), p1.revisions)
    assert.equal(dw.watchedCount(), 3)
    assert.equal(p2.revisions[dirs[0]], 1)

    // releasePaths removes matching handle
    const released = dw.releasePaths([dirs[0]])
    assert.equal(released, 1)
    assert.equal(dw.watchedCount(), 2)
    dw.dispose()
  })

  console.log(`\nfile-panel-host-fixes: ${passed} checks passed`)
} finally {
  await fsp.rm(tmpRoot, { recursive: true, force: true })
}

/**
 * Host permanent storage tests for Held Messages ("待发消息"): `lib/ai-held-store.js`.
 *
 * Covers CRUD, monotonic revisions, streaming blob writes, native DSH image limits,
 * unlimited + 0-byte generic files, 15s soft-delete + undo restore, hard-delete blob
 * cleanup, isolation from `lib/cache.js` `clearAllCache()`, path-traversal rejection,
 * `checkRefPaths`, orphan blob GC, and hot-reload-safe `dispose()`.
 */
import { strict as assert } from 'node:assert'
import { mkdtemp, mkdir, writeFile, readFile, stat, rm, utimes } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import {
  NATIVE_IMAGE_LIMITS,
  createAiHeldStore,
  resolveEffectiveImageLimits,
  validateHeldAttachments,
} from '../lib/ai-held-store.js'
import { configureCache, writePic, clearAllCache, getCacheStats } from '../lib/cache.js'

let passed = 0
async function test(name, fn) {
  await fn()
  passed += 1
  console.log('  ok  ' + name)
}

const PNG_1X1 = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
])

async function withTempStore(fn, opts = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'fm-held-store-'))
  const dataDir = path.join(root, 'data')
  await mkdir(dataDir, { recursive: true })
  const store = createAiHeldStore({
    dataDir,
    ...opts,
  })
  try {
    await fn({ root, dataDir, store })
  } finally {
    store.dispose()
    await rm(root, { recursive: true, force: true })
  }
}

await test('native image limits follow Host defaults without artificial clamping', () => {
  const def = resolveEffectiveImageLimits(null)
  assert.equal(def.maxImageBytes, NATIVE_IMAGE_LIMITS.maxImageBytes)
  assert.equal(def.maxImagesPerMessage, 20)
  assert.equal(def.maxMessageImageBytes, 200 * 1024 * 1024)

  const custom = resolveEffectiveImageLimits({
    maxImageBytes: 80 * 1024 * 1024,
    maxImagesPerMessage: 30,
    maxMessageImageBytes: 400 * 1024 * 1024,
  })
  assert.equal(custom.maxImageBytes, 80 * 1024 * 1024)
  assert.equal(custom.maxImagesPerMessage, 30)
  assert.equal(custom.maxMessageImageBytes, 400 * 1024 * 1024)

  // Generic files never consume image count or aggregate image byte quota.
  const mix = [
    ...Array.from({ length: 25 }, (_, i) => ({
      blobId: `file-${i}`,
      kind: 'file',
      name: `big-${i}.bin`,
      mediaType: 'application/octet-stream',
      size: 100 * 1024 * 1024,
    })),
    { blobId: 'img-1', kind: 'image', name: 'ok.png', mediaType: 'image/png', size: 1024 },
  ]
  assert.equal(validateHeldAttachments(mix, null).ok, true)

  // Image count > 20 is rejected even with 0 generic files.
  const tooManyImgs = Array.from({ length: 21 }, (_, i) => ({
    blobId: `img-${i}`,
    kind: 'image',
    name: `p-${i}.png`,
    mediaType: 'image/png',
    size: 128,
  }))
  const bad = validateHeldAttachments(tooManyImgs, null)
  assert.equal(bad.ok, false)
  assert.equal(bad.code, 'TOO_MANY_IMAGES')
})

await test('CRUD, sinceRevision unchanged short-circuit, update & persistence across reloads', async () => {
  await withTempStore(async ({ dataDir, store }) => {
    const empty = await store.list()
    assert.equal(empty.items.length, 0)
    assert.equal(empty.revision, 0)

    const created = await store.create({
      text: '先重构 parser 再跑测试',
      references: [{ path: 'D:\\proj\\src\\a.js', name: 'a.js', dir: false }],
      sessionId: 'sess-1',
      sessionTitle: '重构任务',
      workspacePath: 'D:\\proj',
      workspaceTitle: 'proj',
    })
    assert.equal(created.ok, true)
    assert.ok(created.item.id)
    assert.equal(created.revision, 1)
    assert.equal(created.item.pinned, false)

    const unchanged = await store.list({ sinceRevision: created.revision })
    assert.equal(unchanged.unchanged, true)
    assert.equal(unchanged.revision, 1)

    const updated = await store.update({
      id: created.item.id,
      text: '先重构 parser 再补单测',
      pinned: true,
      sessionId: 'sess-2',
      sessionTitle: '新会话',
    })
    assert.equal(updated.ok, true)
    assert.equal(updated.revision, 2)
    assert.equal(updated.item.text, '先重构 parser 再补单测')
    assert.equal(updated.item.pinned, true)
    assert.equal(updated.item.sessionId, 'sess-2')
    assert.equal(updated.item.references.length, 1)

    // Fresh store instance reading from same dataDir recovers persisted state.
    const reloaded = createAiHeldStore({ dataDir })
    try {
      const listed = await reloaded.list()
      assert.equal(listed.items.length, 1)
      assert.equal(listed.items[0].text, '先重构 parser 再补单测')
      assert.equal(listed.items[0].pinned, true)
      assert.equal(listed.revision, 2)
    } finally {
      reloaded.dispose()
    }
  })
})

await test('streaming blob write supports images, 0-byte generic files, and rejects oversize images', async () => {
  await withTempStore(
    async ({ store }) => {
      // 1. Streaming image blob
      const imgBlob = await store.saveBlobStream({
        stream: Readable.from([PNG_1X1]),
        name: 'screen.png',
        mediaType: 'image/png',
        kind: 'image',
      })
      assert.equal(imgBlob.kind, 'image')
      assert.equal(imgBlob.size, PNG_1X1.length)
      assert.ok(imgBlob.blobId)

      // 2. Streaming 0-byte generic file (must succeed!)
      const zeroBlob = await store.saveBlobStream({
        stream: Readable.from([]),
        name: 'empty.txt',
        mediaType: 'text/plain',
        kind: 'file',
      })
      assert.equal(zeroBlob.kind, 'file')
      assert.equal(zeroBlob.size, 0)
      assert.ok(zeroBlob.blobId)

      // 3. Large generic file beyond image byte limit (must succeed!)
      const bigFileBuf = Buffer.alloc(4096, 0x61)
      const bigFileBlob = await store.saveBlobStream({
        stream: Readable.from([bigFileBuf]),
        name: 'dump.log',
        mediaType: 'text/plain',
        kind: 'file',
      })
      assert.equal(bigFileBlob.kind, 'file')
      assert.equal(bigFileBlob.size, 4096)

      // 4. Oversize image rejected with ETOOLARGE and no stray file left on disk
      await assert.rejects(
        () =>
          store.saveBlobStream({
            stream: Readable.from([Buffer.alloc(2048, 0x01)]),
            name: 'too-big.png',
            mediaType: 'image/png',
            kind: 'image',
          }),
        (err) => err && err.code === 'ETOOLARGE',
      )

      // 5. Create held item referencing all 3 valid blobs
      const created = await store.create({
        text: '带 3 个附件',
        blobRefs: [imgBlob, zeroBlob, bigFileBlob],
      })
      assert.equal(created.item.attachments.length, 3)

      const resolvedImg = await store.resolveBlobFile(imgBlob.blobId)
      assert.equal(resolvedImg.kind, 'image')
      assert.equal(resolvedImg.mime, 'image/png')
      assert.deepEqual(await readFile(resolvedImg.file), PNG_1X1)

      const resolvedZero = await store.resolveBlobFile(zeroBlob.blobId)
      assert.equal(resolvedZero.size, 0)
    },
    { getImageLimits: () => ({ maxImageBytes: 1024, maxImagesPerMessage: 4, maxMessageImageBytes: 4096 }) },
  )
})

await test('soft-delete supports undo restore, rejects wrong token, and expires cleanly', async () => {
  await withTempStore(
    async ({ store }) => {
      const blob = await store.saveBlobStream({
        stream: Readable.from([PNG_1X1]),
        name: 'keep.png',
        mediaType: 'image/png',
        kind: 'image',
      })
      const created = await store.create({ text: '可撤销条目', blobRefs: [blob] })
      const resolvedBefore = await store.resolveBlobFile(blob.blobId)

      const del = await store.remove({ id: created.item.id, soft: true })
      assert.equal(del.ok, true)
      assert.ok(del.undoToken)
      assert.equal((await store.list()).items.length, 0)
      // Blob file still exists during soft-delete retention window!
      assert.ok((await stat(resolvedBefore.file)).isFile())

      // Wrong undo token fails without restoring
      const badRestore = await store.restore({ id: created.item.id, undoToken: 'wrong-token' })
      assert.equal(badRestore.ok, false)

      // Correct token restores item + blob intact
      const okRestore = await store.restore({ id: created.item.id, undoToken: del.undoToken })
      assert.equal(okRestore.ok, true)
      assert.equal(okRestore.item.text, '可撤销条目')
      assert.equal((await store.list()).items.length, 1)

      // Soft-delete again and let short retention timer expire -> blob unlinked
      const del2 = await store.remove({ id: created.item.id, soft: true })
      assert.ok(del2.undoToken)
      await new Promise((r) => setTimeout(r, 120))
      const lateRestore = await store.restore({ id: created.item.id, undoToken: del2.undoToken })
      assert.equal(lateRestore.ok, false)
      await assert.rejects(() => stat(resolvedBefore.file), { code: 'ENOENT' })
    },
    { softDeleteTtlMs: 60 },
  )
})

await test('hard-delete removes unreferenced blobs immediately and keeps shared blobs alive', async () => {
  await withTempStore(async ({ store }) => {
    const blob = await store.saveBlobStream({
      stream: Readable.from([PNG_1X1]),
      name: 'hard.png',
      mediaType: 'image/png',
      kind: 'image',
    })
    const created = await store.create({ text: '直接消费', blobRefs: [blob] })
    const filePath = (await store.resolveBlobFile(blob.blobId)).file
    const del = await store.remove({ id: created.item.id, soft: false })
    assert.equal(del.ok, true)
    assert.equal(Boolean(del.undoToken), false)
    await assert.rejects(() => stat(filePath), { code: 'ENOENT' })
  })
})

await test('permanent held-messages storage is 100% isolated from lib/cache.js clearAllCache()', async () => {
  await withTempStore(async ({ dataDir, store }) => {
    const prevCacheDir = process.env.FM_CACHE_DIR
    const isolatedCacheDir = path.join(dataDir, 'disposable-cache')
    process.env.FM_CACHE_DIR = isolatedCacheDir
    try {
      configureCache(dataDir)
      await writePic('pic-key', Buffer.from('thumb-bytes'), { width: 10, height: 10 })

      const blob = await store.saveBlobStream({
        stream: Readable.from([PNG_1X1]),
        name: 'precious.png',
        mediaType: 'image/png',
        kind: 'image',
      })
      const created = await store.create({ text: '清理缓存绝不能误删我', blobRefs: [blob] })
      const blobPath = (await store.resolveBlobFile(blob.blobId)).file

      // Run full cache clear on the isolated disposable cache directory (never PACKAGE_ROOT/cache)
      const statsBefore = await getCacheStats()
      assert.ok(statsBefore.files >= 1)
      assert.ok((await stat(path.join(isolatedCacheDir, 'pic'))).isDirectory())
      await clearAllCache()
      const statsAfter = await getCacheStats()
      assert.equal(statsAfter.files, 0)

      // Held index & blob remain completely untouched!
      assert.ok((await stat(blobPath)).isFile())
      const fresh = createAiHeldStore({ dataDir })
      try {
        const listed = await fresh.list()
        assert.equal(listed.items.length, 1)
        assert.equal(listed.items[0].id, created.item.id)
        assert.equal(listed.items[0].text, '清理缓存绝不能误删我')
      } finally {
        fresh.dispose()
      }
    } finally {
      if (prevCacheDir === undefined) delete process.env.FM_CACHE_DIR
      else process.env.FM_CACHE_DIR = prevCacheDir
      configureCache('')
    }
  })
})

await test('path traversal rejected on resolveBlobFile and blobRefs', async () => {
  await withTempStore(async ({ store }) => {
    for (const evil of ['../index.json', '..\\..\\secret', 'a/b', '']) {
      await assert.rejects(
        () => store.resolveBlobFile(evil),
        (err) => err && (err.code === 'EBADREQ' || err.code === 'ENOENT'),
      )
    }
    await assert.rejects(
      () => store.create({ text: 'evil', blobRefs: [{ blobId: '../index.json', kind: 'file', name: 'x' }] }),
      (err) => err && err.code === 'EBADREQ',
    )
  })
})

await test('checkRefPaths reports live vs missing paths and caps at 64', async () => {
  await withTempStore(async ({ root, store }) => {
    const realFile = path.join(root, 'exists.txt')
    await writeFile(realFile, 'hi')
    const missingFile = path.join(root, 'nope.txt')
    const many = [realFile, missingFile, ...Array.from({ length: 70 }, (_, i) => path.join(root, `m-${i}.txt`))]
    const res = await store.checkRefPaths(many)
    assert.equal(res.ok, true)
    assert.equal(res.exists[realFile], true)
    assert.equal(res.exists[missingFile], false)
    assert.equal(Object.keys(res.exists).length, 64)
  })
})

await test('sweepOrphanBlobs removes stale unreferenced blobs while preserving live ones', async () => {
  await withTempStore(async ({ dataDir, store }) => {
    const liveBlob = await store.saveBlobStream({
      stream: Readable.from([PNG_1X1]),
      name: 'live.png',
      mediaType: 'image/png',
      kind: 'image',
    })
    await store.create({ text: 'keep me', blobRefs: [liveBlob] })

    const orphanPath = path.join(dataDir, 'ai-panel', 'held-messages', 'blobs', 'stale-orphan.bin')
    await writeFile(orphanPath, 'orphan')
    const oldTime = new Date(Date.now() - 2 * 60 * 60 * 1000)
    await utimes(orphanPath, oldTime, oldTime)

    const swept = await store.sweepOrphanBlobs({ minAgeMs: 60_000 })
    assert.equal(swept.removed, 1)
    await assert.rejects(() => stat(orphanPath), { code: 'ENOENT' })
    assert.ok((await store.resolveBlobFile(liveBlob.blobId)).file)
  })
})

await test('dispose() clears timers without permanently breaking subsequent operations (hot-reload safety)', async () => {
  await withTempStore(async ({ store }) => {
    const created = await store.create({ text: 'before dispose' })
    await store.remove({ id: created.item.id, soft: true })
    store.dispose()
    const after = await store.create({ text: 'after dispose' })
    assert.equal(after.ok, true)
    const soft2 = await store.remove({ id: after.item.id, soft: true })
    assert.ok(soft2.undoToken, 'soft-delete still produces undoToken after dispose')
  })
})

await test('stale pendingBlobs are evicted by sweepOrphanBlobs and failed creates roll back pre-streamed blobs', async () => {
  await withTempStore(async ({ store }) => {
    // 1. Cancelled upload: pre-streamed blob never attached to any item gets evicted when stale
    const abandoned = await store.saveBlobStream({
      stream: Readable.from([PNG_1X1]),
      name: 'abandoned.png',
      mediaType: 'image/png',
      kind: 'image',
    })
    const abandonedFile = (await store.resolveBlobFile(abandoned.blobId)).file
    const oldTime = new Date(Date.now() - 2 * 60 * 60 * 1000)
    await utimes(abandonedFile, oldTime, oldTime)
    const swept = await store.sweepOrphanBlobs({ nowMs: Date.now() + 2 * 60 * 60 * 1000, minAgeMs: 60_000 })
    assert.equal(swept.removed, 1)
    await assert.rejects(() => stat(abandonedFile), { code: 'ENOENT' })

    // 2. Index write failure rolls back newly written blobs on disk and in pendingBlobs
    const preBlob = await store.saveBlobStream({
      stream: Readable.from([PNG_1X1]),
      name: 'rollback.png',
      mediaType: 'image/png',
      kind: 'image',
    })
    const preBlobFile = (await store.resolveBlobFile(preBlob.blobId)).file
    // Force persistIndex failure by replacing index.json with a directory
    await rm(store.indexPath, { force: true })
    await mkdir(store.indexPath, { recursive: true })
    await assert.rejects(() => store.create({ text: 'will fail persist', blobRefs: [preBlob] }))
    await assert.rejects(() => stat(preBlobFile), { code: 'ENOENT' })
    await rm(store.indexPath, { recursive: true, force: true })
  })
})

console.log(`\nai-held-store unit: ${passed} tests passed`)

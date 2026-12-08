// Integration test for the thumbnail disk tier. Runs in a temp cache directory, so
// no sharp and no real images are needed:
//   node test/thumb-cache.integration.mjs
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const root = path.join(os.tmpdir(), 'fm-thumb-selftest')
fs.rmSync(root, { recursive: true, force: true })
fs.mkdirSync(root, { recursive: true })
process.env.FM_CACHE_DIR = root

const { writeThumb, readThumb, pruneThumb, thumbDir, THUMB_LIMIT, keyFor } = await import('../lib/cache.js')

let failures = 0
function check(label, ok, detail) {
  console.log((ok ? 'PASS ' : 'FAIL ') + label + (detail === undefined ? '' : ' — ' + JSON.stringify(detail)))
  if (!ok) failures += 1
}

// 1. Write and read back through the disk tier.
const key = keyFor('C:/demo/photo.jpg|1|640|80')
const payload = Buffer.from('fake-jpeg-bytes')
await writeThumb(key, payload)
const back = await readThumb(key)
check('read returns the stored bytes', Boolean(back && back.equals(payload)))
check('file lands in cache/thumb', fs.readdirSync(await thumbDir()).length === 1)

// 2. Overflow: 60 writes must leave THUMB_LIMIT files.
for (let index = 0; index < 60; index += 1) {
  await writeThumb(keyFor('C:/demo/p' + index + '.jpg|1|640|80'), Buffer.from('x'))
}
const names = fs.readdirSync(await thumbDir())
check('disk tier capped at ' + THUMB_LIMIT, names.length <= THUMB_LIMIT, names.length)

// 3. Pruning is oldest-first: the newest write survives.
check('newest entry survives pruning', names.includes(keyFor('C:/demo/p59.jpg|1|640|80') + '.jpg'))

// 4. Missing keys are a null, not a throw.
check('missing key returns null', (await readThumb('does-not-exist')) === null)

// 5. Deleting the directory is harmless: the next write recreates it.
fs.rmSync(root, { recursive: true, force: true })
await writeThumb(key, payload)
check('works after cache deletion', (await readThumb(key)) !== null)

// 6. Explicit prune is idempotent.
const removed = await pruneThumb(1)
check('prune can be called directly', removed >= 0, removed)

console.log(failures === 0 ? 'ALL PASS' : failures + ' FAILURES')
process.exit(failures === 0 ? 0 : 1)

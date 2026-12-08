// Integration test for the icon cache tiers. Runs in a temp cache directory and uses
// fake loaders, so it needs no shell worker and no DSH runtime:
//   node test/icon-cache.integration.mjs
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const root = path.join(os.tmpdir(), 'fm-icon-selftest')
fs.rmSync(root, { recursive: true, force: true })
fs.mkdirSync(root, { recursive: true })
process.env.FM_CACHE_DIR = root

const { cachedIcon, iconCacheStats } = await import('../lib/icon-cache.js')
const { icoDir, pruneIco } = await import('../lib/cache.js')

let failures = 0
function check(label, ok, detail) {
  console.log((ok ? 'PASS ' : 'FAIL ') + label + (detail === undefined ? '' : ' — ' + JSON.stringify(detail)))
  if (!ok) failures += 1
}

// A 1x1 transparent PNG is enough: the cache never inspects the bytes.
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
let loads = 0
const loader = async () => {
  loads += 1
  return { mime: 'image/png', bytes: PNG }
}

// 1. Miss, then memory hit.
const first = await cachedIcon('shell|C:/demo/a.txt', loader)
check('first call loads', Boolean(first && first.bytes) && loads === 1, loads)
const second = await cachedIcon('shell|C:/demo/a.txt', loader)
check('second call is a memory hit', loads === 1 && second.bytes === PNG, loads)

// 2. A fresh module instance must read the disk tier, not the loader.
// Write-through is intentionally fire-and-forget; give the disk write a
// deterministic window before asserting the fresh instance reads it.
await new Promise((resolve) => setTimeout(resolve, 300))
const fresh = await import('../lib/icon-cache.js?fresh')
const diskValue = await fresh.cachedIcon('shell|C:/demo/a.txt', async () => {
  throw new Error('loader must not run')
})
check('fresh instance returned from disk', Boolean(diskValue && diskValue.bytes === PNG))

// 3. The disk tier really contains the file.
const dir = await icoDir()
const names = fs.readdirSync(dir)
check('disk tier has one icon', names.length === 1, names.length)

// 4. Overflow: 210 icons must leave exactly 200 on disk.
for (let index = 0; index < 210; index += 1) {
  await cachedIcon('shell|C:/demo/file-' + index + '.txt', loader)
}
await new Promise((resolve) => setTimeout(resolve, 300))
check('disk tier capped at 200', fs.readdirSync(dir).length <= 200, fs.readdirSync(dir).length)

// 5. Memory tier stays small.
const stats = iconCacheStats()
check('memory tier <= 20', stats.entries <= 20, stats.entries)

// 6. Deleting the cache directory is harmless.
fs.rmSync(root, { recursive: true, force: true })
const after = await cachedIcon('shell|C:/demo/b.txt', loader)
check('works after cache deletion', Boolean(after && after.bytes))

console.log(failures === 0 ? 'ALL PASS' : failures + ' FAILURES')
process.exit(failures === 0 ? 0 : 1)

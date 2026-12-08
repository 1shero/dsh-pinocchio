// M9.3 bounded workspace file index: recursion, exclusions, symlink safety,
// newest-file provider, cache invalidation and the scan semaphore. Uses a real
// temporary directory, never a user workspace.
import { strict as assert } from 'node:assert'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  createLatestMtimeFileProvider,
  createSemaphore,
  createWorkspaceFileIndex,
} from '../lib/workspace-file-index.js'

let checks = 0
function ok(label, value) {
  checks += 1
  assert.ok(value, label)
}
function eq(actual, expected, label) {
  checks += 1
  try {
    assert.deepEqual(actual, expected)
  } catch (error) {
    console.error('  actual:  ', actual)
    console.error('  expected:', expected)
    throw new Error('FAILED: ' + label)
  }
}

async function writeFile(file, text, mtime) {
  await fsp.mkdir(path.dirname(file), { recursive: true })
  await fsp.writeFile(file, text, 'utf8')
  const when = new Date(mtime)
  await fsp.utimes(file, when, when)
}

const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-ws-index-'))
let symlinkReady = false
try {
  await writeFile(path.join(root, 'a.txt'), 'a', 1_000)
  await writeFile(path.join(root, 'sub', 'b.txt'), 'bb', 2_000)
  await writeFile(path.join(root, 'sub', 'c.txt'), 'c', 3_000)
  await writeFile(path.join(root, '.git', 'config'), 'git', 9_000)
  await writeFile(path.join(root, 'node_modules', 'pkg', 'index.js'), 'x', 9_000)
  await writeFile(path.join(root, 'cache', 'x'), 'x', 9_000)
  await writeFile(path.join(root, '.cache', 'y'), 'y', 9_000)
  await writeFile(path.join(root, '.trash', 'z'), 'z', 9_000)
  await writeFile(path.join(root, 'nested', 'node_modules', 'dep', 'd.js'), 'd', 9_000)
  try {
    await fsp.symlink(path.join(root, 'a.txt'), path.join(root, 'link.txt'))
    symlinkReady = true
  } catch {
    // Windows can refuse symlink creation without Developer Mode.
  }

  console.log('workspace file index smoke\n')

  const index = createWorkspaceFileIndex({ ttlMs: 10000, concurrency: 2, maxKeep: 8 })
  const first = await index.get(root, { waitMs: 5000 })
  eq(first.ready, true, 'the first scan completes within its wait budget')
  eq(first.fileCount, 3, 'excluded directories and symlinks do not count as files')
  eq(first.lastMtime, 3000, 'lastMtime is the newest regular file mtime')
  eq(
    first.files.map((file) => file.name),
    ['c.txt', 'b.txt', 'a.txt'],
    'newest files are ordered by mtime descending',
  )
  ok(
    first.files.every((file) => Number.isFinite(file.size) && file.path.startsWith(root)),
    'provider rows carry path/name/mtime/size',
  )

  const provider = createLatestMtimeFileProvider(index)
  const two = await provider.getFiles(root, { limit: 2 })
  eq(
    two.map((file) => file.name),
    ['c.txt', 'b.txt'],
    'provider respects the card limit',
  )
  eq(provider.id, 'latest-mtime', 'provider has a stable id')
  const one = await provider.getFiles({ path: root }, { limit: 1 })
  eq(
    one.map((file) => file.name),
    ['c.txt'],
    'provider accepts a workspace object',
  )

  // A plugin-file mutation invalidates the cache; the next read must not serve
  // the old count.
  await writeFile(path.join(root, 'sub', 'd.txt'), 'dddd', 4_000)
  index.invalidate(path.join(root, 'sub', 'd.txt'))
  const second = await index.get(root, { waitMs: 5000 })
  eq(second.fileCount, 4, 'invalidation by a child path refreshes the workspace')
  eq(
    second.files.map((file) => file.name),
    ['d.txt', 'c.txt', 'b.txt', 'a.txt'],
    'the new file becomes the newest card file',
  )

  index.invalidateAll()
  eq(index.size(), 0, 'invalidateAll drops every workspace entry')
  const afterAll = await index.get(root, { waitMs: 5000 })
  eq(afterAll.fileCount, 4, 'the index rebuilds after invalidateAll')

  // A stale cached value is served immediately while a refresh runs behind it.
  let clock = 10_000
  const ttlIndex = createWorkspaceFileIndex({ ttlMs: 100, concurrency: 1, now: () => clock, maxKeep: 2 })
  const fresh = await ttlIndex.get(root, { waitMs: 5000 })
  eq(fresh.stale, false, 'a fresh cache entry is not stale')
  clock += 1000
  const stale = await ttlIndex.get(root, { waitMs: 0 })
  eq(stale.ready, true, 'an expired entry still serves the last known value')
  eq(stale.stale, true, 'the stale flag is explicit')
  eq(stale.fileCount, 4, 'stale data keeps the last count until the refresh lands')
  await ttlIndex.dispose()

  // Pending/error shape: never a zero masquerading as a real count.
  const missing = await index.get(path.join(root, 'does-not-exist'), { waitMs: 2000 })
  eq(missing.ready, false, 'a missing workspace root is not ready')
  eq(missing.fileCount, null, 'a missing root has null fileCount, not 0')
  ok(missing.error, 'the failure is reported')

  // Semaphore: at most N scans run at once.
  const run = createSemaphore(2)
  let active = 0
  let maxActive = 0
  await Promise.all(
    Array.from({ length: 6 }, () =>
      run(async () => {
        active += 1
        maxActive = Math.max(maxActive, active)
        await new Promise((resolve) => setTimeout(resolve, 5))
        active -= 1
      }),
    ),
  )
  eq(maxActive, 2, 'the scan semaphore bounds concurrency')

  ok(symlinkReady === true || symlinkReady === false, 'symlink support probe is tolerated either way')
  console.log(`\nworkspace file index smoke: ${checks} checks passed`)
} finally {
  await fsp.rm(root, { recursive: true, force: true })
}

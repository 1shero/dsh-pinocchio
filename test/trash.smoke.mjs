/**
 * Rename and trash smoke test — run with `node test/trash.smoke.mjs`.
 *
 * Covers the M2 host-side behaviour: in-place rename (including the conflict
 * guard) and the full trash lifecycle (trash → list → restore → empty),
 * against a throwaway tree that is removed afterwards.
 */
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { strict as assert } from 'node:assert'
import { renameTree } from '../lib/core.js'
import { createTrash } from '../lib/trash.js'

let checks = 0
function ok(label, value) {
  checks += 1
  if (!value) throw new Error('FAILED: ' + label)
  console.log('  ok  ' + label)
}

async function exists(target) {
  try {
    await stat(target)
    return true
  } catch {
    return false
  }
}

const base = await mkdtemp(path.join(tmpdir(), 'fm-trash-'))
try {
  const vault = path.join(base, 'vault')
  await mkdir(vault, { recursive: true })
  const systemTrashed = []
  const trash = createTrash(path.join(base, 'data'), {
    moveToSystemTrash: async (target) => {
      systemTrashed.push(target)
      await rm(target, { recursive: true, force: true })
    },
  })

  // rename ------------------------------------------------------------
  await writeFile(path.join(vault, 'a.txt'), 'a', 'utf8')
  const renamed = await renameTree(path.join(vault, 'a.txt'), 'b.txt')
  ok('rename moves the file', (await exists(path.join(vault, 'b.txt'))) === true)
  ok('rename removes the old name', (await exists(path.join(vault, 'a.txt'))) === false)
  ok('rename reports the new path', renamed.destination === path.join(vault, 'b.txt'))

  const same = await renameTree(path.join(vault, 'b.txt'), 'b.txt')
  ok('rename to the same name is a no-op', same.unchanged === true)

  await writeFile(path.join(vault, 'c.txt'), 'c', 'utf8')
  await assert.rejects(() => renameTree(path.join(vault, 'c.txt'), 'b.txt'), /已存在/)
  ok('rename refuses to overwrite by default', true)

  await assert.rejects(() => renameTree(path.join(vault, 'c.txt'), 'bad:name.txt'), /非法字符/)
  ok('rename rejects illegal characters', true)

  await renameTree(path.join(vault, 'b.txt'), 'B.txt')
  ok('case-only rename is allowed', (await readdir(vault)).includes('B.txt'))

  // trash lifecycle ---------------------------------------------------
  await writeFile(path.join(vault, 'x.txt'), 'x', 'utf8')
  const record = await trash.trash(path.join(vault, 'x.txt'))
  ok('trash removes the original', (await exists(path.join(vault, 'x.txt'))) === false)
  ok('trash keeps the content', (await readFile(record.storedPath, 'utf8')) === 'x')
  ok('trash records the original path', record.originalPath === path.join(vault, 'x.txt'))

  const listing = await trash.list()
  ok('trash lists one entry', listing.entries.length === 1)
  ok('trash entry keeps its name', listing.entries[0].name === 'x.txt')

  const restored = await trash.restore(record.id)
  ok('restore reports success', restored.restored === true)
  ok('restore puts the file back', (await exists(path.join(vault, 'x.txt'))) === true)
  ok('restore empties the trash', (await trash.list()).entries.length === 0)

  // restoring onto an existing name renames instead of clobbering -----
  const second = await trash.trash(path.join(vault, 'x.txt'))
  await writeFile(path.join(vault, 'x.txt'), 'newer', 'utf8')
  const back = await trash.restore(second.id)
  ok('restore avoids clobbering', back.destination.endsWith('x (1).txt'))
  ok('restore kept both files', (await readFile(path.join(vault, 'x.txt'), 'utf8')) === 'newer')

  // remove (move plugin trash item to OS Recycle Bin) -----------------
  await writeFile(path.join(vault, 'sys-del.txt'), 'sys', 'utf8')
  const sysRec = await trash.trash(path.join(vault, 'sys-del.txt'))
  const removed = await trash.remove([sysRec.id])
  ok(
    'remove reports done entry',
    removed.done.length === 1 && removed.done[0].id === sysRec.id && removed.failed.length === 0,
  )
  ok(
    'remove forwards stored file to OS recycle bin',
    systemTrashed.length === 1 && systemTrashed[0] === sysRec.storedPath,
  )
  ok('remove deletes plugin trash record', (await trash.list()).entries.length === 0)

  // empty -------------------------------------------------------------
  await trash.trash(path.join(vault, 'x (1).txt'))
  await trash.trash(path.join(vault, 'B.txt'))
  const cleared = await trash.empty()
  ok('empty reports how many it cleared', cleared.cleared === 2)
  ok('empty leaves the trash empty', (await trash.list()).entries.length === 0)
  ok('empty did not touch the vault', (await exists(path.join(vault, 'c.txt'))) === true)

  console.log('\ntrash smoke: ' + checks + ' checks passed')
} finally {
  await rm(base, { recursive: true, force: true })
}

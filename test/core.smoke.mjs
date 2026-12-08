/**
 * Kernel smoke test — run with `node test/core.smoke.mjs`.
 *
 * Exercises every function of lib/core.js against a throwaway tree under the
 * OS temp directory, then removes it. No plugin, profile or browser involved.
 */
import { mkdtemp, mkdir, writeFile, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { strict as assert } from 'node:assert'
import { roots, listTree, copyTree, thumb, index, archive, ensureDirectory } from '../lib/core.js'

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

const base = await mkdtemp(path.join(tmpdir(), 'fm-core-'))
try {
  await mkdir(path.join(base, 'src', 'nested'), { recursive: true })
  await mkdir(path.join(base, 'dst'), { recursive: true })
  await writeFile(path.join(base, 'src', 'a.txt'), 'hello', 'utf8')
  await writeFile(path.join(base, 'src', 'b.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
  await writeFile(path.join(base, 'src', 'nested', 'c.md'), '# c', 'utf8')

  const env = roots()
  ok('roots exposes a desktop directory', typeof env.desktop === 'string' && env.desktop.length > 0)
  ok('roots exposes at least one drive', Array.isArray(env.drives) && env.drives.length > 0)

  const listing = await listTree(path.join(base, 'src'))
  ok('listTree returns three entries', listing.entries.length === 3)
  ok('listTree puts directories first', listing.entries[0].dir === true && listing.entries[0].name === 'nested')
  ok('listTree reports file size', listing.entries.find((entry) => entry.name === 'a.txt').size === 5)

  // Regression: mkdir on an existing volume root returns EPERM on Windows,
  // which used to break every copy whose destination was a drive root.
  await ensureDirectory(path.parse(base).root)
  ok('ensureDirectory tolerates an existing volume root', true)
  await ensureDirectory(path.join(base, 'made', 'deep'))
  ok('ensureDirectory creates nested directories', (await stat(path.join(base, 'made', 'deep'))).isDirectory())

  const copy = await copyTree(path.join(base, 'src'), path.join(base, 'dst'))
  ok('copy lands inside an existing directory', copy.destination === path.join(base, 'dst', 'src'))
  ok('copy produced a directory', (await stat(copy.destination)).isDirectory())
  ok('copy kept the nested file', (await readFile(path.join(copy.destination, 'nested', 'c.md'), 'utf8')) === '# c')

  const renamed = await copyTree(path.join(base, 'src'), path.join(base, 'dst'))
  ok('rename conflict picks a new name', renamed.destination.endsWith('src (1)'))

  const skipped = await copyTree(path.join(base, 'src'), path.join(base, 'dst'), { conflict: 'skip' })
  ok('skip conflict reports skipped', skipped.skipped === true)

  const moved = await copyTree(path.join(base, 'src', 'a.txt'), path.join(base, 'moved.txt'), { mode: 'move' })
  ok('move reports moved', moved.moved === true)
  ok('move removed the source', (await exists(path.join(base, 'src', 'a.txt'))) === false)
  ok('move created the target', (await exists(path.join(base, 'moved.txt'))) === true)

  const image = await thumb(path.join(base, 'src', 'b.png'))
  ok('thumb reports the image mime', image.mime === 'image/png')
  ok('thumb returns base64 bytes', typeof image.bytes === 'string' && image.bytes.length > 0)

  const walk = await index(base)
  ok('index finds entries', walk.entries.length >= 3)
  ok('index is not truncated', walk.truncated === false)
  const found = await index(base, { query: 'c.md' })
  ok(
    'index query keeps only matching names',
    found.entries.length > 0 && found.entries.every((entry) => entry.name === 'c.md'),
  )
  const shallow = await index(base, { maxDepth: 0 })
  ok(
    'index honours the depth bound',
    shallow.entries.every((entry) => entry.depth === 0),
  )

  const zipped = await archive(path.join(base, 'moved.txt'), { op: 'compress', destDir: base })
  ok('archive compress creates a zip file', zipped && zipped.path.endsWith('.zip') && (await exists(zipped.path)))
  const listed = await archive(zipped.path, { op: 'list' })
  ok('archive list reads zip entries', listed.totalEntries >= 1 && listed.entries.some((e) => e.includes('moved.txt')))
  const extracted = await archive(zipped.path, { op: 'extract', mode: 'folder', destDir: base })
  ok('archive extract unpacks into folder', extracted && (await exists(path.join(extracted.destination, 'moved.txt'))))

  console.log('\ncore smoke: ' + checks + ' checks passed')
} finally {
  await rm(base, { recursive: true, force: true })
}

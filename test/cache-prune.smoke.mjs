// Disk-tier pruning runs on plain files under a temp FM_CACHE_DIR, so this suite
// needs neither sharp nor the desktop runtime:
//   node test/cache-prune.smoke.mjs
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const root = path.join(os.tmpdir(), 'fm-cache-prune-' + process.pid)
await fsp.rm(root, { recursive: true, force: true })
await fsp.mkdir(root, { recursive: true })
process.env.FM_CACHE_DIR = root

const cache = await import('../lib/cache.js')

let passed = 0
const failures = []
function check(label, condition, detail) {
  if (condition) {
    passed += 1
    return
  }
  failures.push(label + (detail === undefined ? '' : ' — ' + JSON.stringify(detail)))
}

async function names(dir) {
  try {
    return (await fsp.readdir(dir)).sort()
  } catch (error) {
    return []
  }
}

/**
 * Create `files` inside `directory` with distinct, increasing mtimes, oldest first.
 * Pruning is oldest-first, so the explicit times make the expected survivors exact
 * instead of depending on filesystem timestamp resolution.
 */
async function seed(directory, files) {
  await fsp.mkdir(directory, { recursive: true })
  const base = Date.now() - files.length * 1000 - 60000
  for (let index = 0; index < files.length; index += 1) {
    const file = path.join(directory, files[index])
    await fsp.writeFile(file, 'entry-' + index)
    const time = new Date(base + index * 1000)
    await fsp.utimes(file, time, time)
  }
}

function sequence(prefix, count, extension) {
  return Array.from({ length: count }, (_, index) => prefix + index + extension)
}

// 1. pic: bitmaps and their json sidecars are evicted together, oldest first.
{
  const dir = await cache.picDir()
  const bitmaps = sequence('pic-', 10, '.png')
  await seed(dir, bitmaps.concat(bitmaps.map((name) => name.replace(/\.png$/, '.json'))))

  const removed = await cache.prunePic(4)
  check('pic removes the overflow', removed === 6, removed)
  const left = await names(dir)
  const pngs = left.filter((name) => name.endsWith('.png'))
  const jsons = left.filter((name) => name.endsWith('.json'))
  check('pic converges to the limit', pngs.length === 4, pngs)
  check('pic keeps the newest bitmaps', pngs.join(',') === 'pic-6.png,pic-7.png,pic-8.png,pic-9.png', pngs)
  check('pic drops sidecars with their bitmap', jsons.length === 4 && jsons.includes('pic-9.json'), jsons)
  check('pic prune is idempotent', (await cache.prunePic(4)) === 0)
}

// 2. pdf: a kept key survives and still counts toward the limit.
{
  const dir = await cache.pdfDir()
  await seed(dir, sequence('pdf-', 10, '.pdf'))

  const removed = await cache.prunePdf(['pdf-0', 'pdf-1'], 3)
  check('pdf removes the overflow', removed === 7, removed)
  const left = await names(dir)
  check('pdf converges to the limit', left.length === 3, left)
  check('pdf keeps protected oldest files', left.includes('pdf-0.pdf') && left.includes('pdf-1.pdf'), left)
  check('pdf keeps the newest file', left.includes('pdf-9.pdf'), left)
  check('pdf prune is idempotent', (await cache.prunePdf([], 3)) === 0)
}

// 3. pdf: protection must not decrement `remaining`. Five files with a limit of four
// and two protected oldest entries may evict exactly one file; a decremented counter
// would evict a second, unprotected file.
{
  const dir = await cache.pdfDir()
  await fsp.rm(dir, { recursive: true, force: true })
  await seed(dir, sequence('guard-', 5, '.pdf'))

  const removed = await cache.prunePdf(['guard-0', 'guard-1'], 4)
  check('kept entries do not shrink the target', removed === 1, removed)
  const left = await names(dir)
  check(
    'kept entries stay counted',
    left.length === 4 && left.includes('guard-0.pdf') && left.includes('guard-1.pdf'),
    left,
  )
}

// 4. ico
{
  const dir = await cache.icoDir()
  await seed(dir, sequence('ico-', 8, '.png'))

  const removed = await cache.pruneIco(3)
  check('ico removes the overflow', removed === 5, removed)
  const left = await names(dir)
  check('ico converges to the limit', left.length === 3 && left.includes('ico-7.png'), left)
  check('ico prune is idempotent', (await cache.pruneIco(3)) === 0)
}

// 5. thumb: only the tier's own extension is evicted; foreign files are left alone.
{
  const dir = await cache.thumbDir()
  await seed(dir, sequence('thumb-', 8, '.jpg'))
  await fsp.writeFile(path.join(dir, 'readme.txt'), 'not a cache entry')

  const removed = await cache.pruneThumb(3)
  check('thumb removes the overflow', removed === 5, removed)
  const left = await names(dir)
  check('thumb converges to the limit', left.filter((name) => name.endsWith('.jpg')).length === 3, left)
  check('thumb keeps the newest image', left.includes('thumb-7.jpg'), left)
  check('thumb leaves foreign files alone', left.includes('readme.txt'), left)
  check('thumb prune is idempotent', (await cache.pruneThumb(3)) === 0)
}

// 6. Public surface: limits keep their names and values; the deleted helpers stay
// gone, and the PDF file-count limit is not confused with the byte limit.
check('default limits unchanged', cache.PIC_LIMIT === 50 && cache.ICO_LIMIT === 200 && cache.THUMB_LIMIT === 200, [
  cache.PIC_LIMIT,
  cache.ICO_LIMIT,
  cache.THUMB_LIMIT,
])
check('pdf file count limit renamed', cache.PDF_FILE_LIMIT === 15, cache.PDF_FILE_LIMIT)
check('no byte limit in the cache module', !('PDF_LIMIT' in cache))
check('dead cacheSize removed', !('cacheSize' in cache))
check(
  'four prune exports kept',
  ['prunePic', 'prunePdf', 'pruneIco', 'pruneThumb'].every((name) => typeof cache[name] === 'function'),
)

// 7. A missing cache directory is a zero, not a throw (the cache is disposable).
await fsp.rm(root, { recursive: true, force: true })
const missing = await Promise.all([cache.prunePic(1), cache.prunePdf([], 1), cache.pruneIco(1), cache.pruneThumb(1)])
check(
  'missing directories report zero removals',
  missing.every((value) => value === 0),
  missing,
)

if (failures.length > 0) {
  console.error('cache prune smoke: ' + failures.length + ' failed')
  for (const failure of failures) console.error('  FAIL ' + failure)
  process.exit(1)
}
console.log('cache prune smoke: ' + passed + ' checks passed')

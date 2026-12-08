// Reports the built client bundle size against the recorded baseline.
// Informational only: the split is meant to keep behaviour, not to chase bytes.
import { readFile, writeFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..')
const client = path.join(root, 'client.js')
const baselineFile = path.join(here, 'size-baseline.json')

let bytes = 0
try {
  bytes = (await stat(client)).size
} catch (error) {
  console.error('[size] client.js missing — run `npm run build` first')
  process.exit(1)
}

const kb = (value) => (value / 1024).toFixed(1) + ' KB'

if (process.argv.includes('--write-baseline')) {
  await writeFile(
    baselineFile,
    JSON.stringify({ clientBytes: bytes, recordedAt: new Date().toISOString() }, null, 2) + '\n',
    'utf8',
  )
  console.log('[size] baseline written: ' + kb(bytes))
  process.exit(0)
}

let baseline = null
try {
  baseline = JSON.parse(await readFile(baselineFile, 'utf8'))
} catch (error) {
  if (error.code !== 'ENOENT') throw error
}

if (!baseline) {
  console.log('[size] ' + kb(bytes) + ' (no baseline yet; run with --write-baseline)')
  process.exit(0)
}

const delta = bytes - baseline.clientBytes
const percent = baseline.clientBytes === 0 ? 0 : (delta / baseline.clientBytes) * 100
const sign = delta >= 0 ? '+' : ''
console.log(
  `[size] ${kb(bytes)} (baseline ${kb(baseline.clientBytes)}, ${sign}${kb(delta)}, ${sign}${percent.toFixed(2)}%)`,
)

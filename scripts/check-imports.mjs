// Fails on import cycles and on layering violations inside src/.
//
// Both `import` statements and `export … from` re-exports create module edges:
// `export * from './x.js'` and `export { a } from './x.js'` load x.js exactly
// like an import, so they resolve, layer-check and cycle-check the same way.
//
// Layers (lower may never import higher):
//   0 core      — no plugin dependencies
//   1 ui        — shared presentation helpers
//   2 features  — windows, files, preview, ai, desktop
//   3 app       — app.js / index.js wiring
import { readFile, readdir } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const srcRoot = path.resolve(here, '..', 'src')

const LAYERS = new Map([
  ['core', 0],
  ['ui', 1],
  ['windows', 2],
  ['files', 2],
  ['preview', 2],
  ['ai', 2],
  ['desktop', 2],
  ['supervisor', 2],
  ['toaster', 2],
  ['prism', 2],
  ['upstream', 2],
  ['chunks', 3],
])

function layerOf(relative) {
  const parts = relative.split('/')
  if (parts[0] === 'app.js' || parts[0] === 'index.js') return 3
  return LAYERS.has(parts[0]) ? LAYERS.get(parts[0]) : 0
}

async function walk(dir) {
  const out = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...(await walk(full)))
    else if (entry.name.endsWith('.js')) out.push(full)
  }
  return out
}

const files = await walk(srcRoot)
const rel = (file) => path.relative(srcRoot, file).replace(/\\/g, '/')

const IMPORT_RE = /^\s*import\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/gm
// `export *`, `export * as ns` and `export { … }` (possibly multi-line) forms.
const REEXPORT_RE = /^\s*export\s+(?:\*\s*(?:as\s+[A-Za-z0-9_$]+\s*)?|\{[^}]*\}\s*)from\s*['"]([^'"]+)['"]/gm
const EDGE_SOURCES = [
  { pattern: IMPORT_RE, kind: 'import', verb: 'imports' },
  { pattern: REEXPORT_RE, kind: 're-export', verb: 're-exports' },
]

const edges = new Map()
const problems = []
let importEdges = 0
let reexportEdges = 0

for (const file of files) {
  const text = await readFile(file, 'utf8')
  const targets = []
  for (const { pattern, kind, verb } of EDGE_SOURCES) {
    for (const match of text.matchAll(pattern)) {
      const spec = match[1]
      if (!spec.startsWith('.')) continue
      const target = path.resolve(path.dirname(file), spec)
      if (!target.endsWith('.js')) continue
      targets.push(target)
      if (kind === 'import') importEdges += 1
      else reexportEdges += 1
      if (!files.includes(target)) {
        problems.push(`${rel(file)}: ${verb} missing file ${rel(target)}`)
        continue
      }
      const fromLayer = layerOf(rel(file))
      const toLayer = layerOf(rel(target))
      if (toLayer > fromLayer) {
        problems.push(`${rel(file)} (layer ${fromLayer}) ${verb} ${rel(target)} (layer ${toLayer})`)
      }
    }
  }
  edges.set(file, targets)
}

// Depth-first cycle detection with a path for the message.
const WHITE = 0
const GRAY = 1
const BLACK = 2
const color = new Map(files.map((file) => [file, WHITE]))
const stack = []

function visit(file) {
  color.set(file, GRAY)
  stack.push(file)
  for (const next of edges.get(file) || []) {
    if (color.get(next) === GRAY) {
      const from = stack.indexOf(next)
      problems.push('cycle: ' + stack.slice(from).map(rel).concat(rel(next)).join(' → '))
    } else if (color.get(next) === WHITE) {
      visit(next)
    }
  }
  stack.pop()
  color.set(file, BLACK)
}

for (const file of files) if (color.get(file) === WHITE) visit(file)

if (problems.length > 0) {
  console.error('[imports] ' + problems.length + ' problem(s):')
  for (const problem of problems) console.error('  - ' + problem)
  process.exit(1)
}
console.log(
  `[imports] ok: ${files.length} files, ${importEdges} import edge(s), ${reexportEdges} re-export edge(s), no cycles, no upward imports`,
)

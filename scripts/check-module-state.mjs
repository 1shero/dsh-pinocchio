// Fails when an extracted module keeps mutable state at module scope.
//
// State belongs to the instance created by app.js (store, caches, drag state…)
// and is passed in through a factory. A top-level `let` or `new Map/Set/WeakMap`
// silently creates a singleton that survives remounts and breaks test isolation.
//
// Existing exceptions (pre-dating the split) live in scripts/state-allowlist.json;
// that list must only shrink. An entry whose file is gone, or whose file no longer
// matches the rules below, is reported as a stale entry and fails the check.
import { readFile, readdir } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..')
const srcRoot = path.join(root, 'src')

const allowlistPath = path.join(here, 'state-allowlist.json')
let allowlist = {}
try {
  allowlist = JSON.parse(await readFile(allowlistPath, 'utf8'))
} catch (error) {
  if (error.code !== 'ENOENT') throw error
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

// The single rule set used for both the check and the allowlist staleness check.
function scanModuleState(relative, text) {
  const found = []
  const lines = text.split('\n')
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    if (!/^[A-Za-z_$]/.test(line)) continue // only column-0 declarations
    if (/^(let|var)\s/.test(line)) {
      found.push(`${relative}:${index + 1}: top-level mutable declaration: ${line.trim().slice(0, 80)}`)
    } else if (/^const\s+[A-Za-z0-9_$]+\s*=\s*new\s+(Map|Set|WeakMap|WeakSet)\b/.test(line)) {
      found.push(`${relative}:${index + 1}: top-level singleton collection: ${line.trim().slice(0, 80)}`)
    }
  }
  return found
}

const files = await walk(srcRoot)
const present = new Set()
const findingsByFile = new Map()
const problems = []
for (const file of files) {
  const relative = path.relative(srcRoot, file).replace(/\\/g, '/')
  present.add(relative)
  // app.js and index.js own the composition root; they are allowed to create state.
  const findings =
    relative === 'app.js' || relative === 'index.js' ? [] : scanModuleState(relative, await readFile(file, 'utf8'))
  findingsByFile.set(relative, findings)
  // Allowlisted files stay exempt, but are still scanned so stale entries surface.
  if (allowlist[relative]) continue
  problems.push(...findings)
}

const stale = []
for (const entry of Object.keys(allowlist)) {
  if (!present.has(entry)) {
    stale.push(`${entry}: stale allowlist entry — file does not exist`)
  } else if (findingsByFile.get(entry).length === 0) {
    stale.push(`${entry}: stale allowlist entry — file has no module-level state under the current rules`)
  }
}

if (problems.length > 0) {
  console.error('[state] ' + problems.length + ' module-level state problem(s):')
  for (const problem of problems) console.error('  - ' + problem)
  console.error(
    '[state] move this state into a factory created by app.js, or document it in scripts/state-allowlist.json',
  )
}
if (stale.length > 0) {
  console.error('[state] ' + stale.length + ' stale allowlist entry(ies):')
  for (const entry of stale) console.error('  - ' + entry)
  console.error('[state] remove stale entries from scripts/state-allowlist.json; the list must only shrink')
}
if (problems.length > 0 || stale.length > 0) process.exit(1)
console.log(`[state] ok: ${files.length} files, no module-level mutable state`)

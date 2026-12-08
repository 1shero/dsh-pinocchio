// Fails when lib/action-catalog.js ACTION_NAMES and the Host dispatch switch
// disagree.
//
// The action vocabulary used to exist in three places (the dispatch switch, the
// op-log summary switch and the mutation sets). lib/action-catalog.js is now the
// single list; this guard keeps index.js's switch labels honest: a case missing
// from ACTION_NAMES, an ACTION_NAMES entry with no case, or a duplicate case
// label all fail. Read-only — no file is modified.
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ACTION_NAMES } from '../lib/action-catalog.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const indexPath = path.join(path.resolve(here, '..'), 'index.js')
const lines = (await readFile(indexPath, 'utf8')).split('\n')

// The dispatch switch must be the only `switch (action)` in index.js; requiring
// exactly one keeps this guard from silently checking the wrong block.
const switchLines = []
for (let index = 0; index < lines.length; index += 1) {
  if (/^\s*switch\s*\(\s*action\s*\)\s*\{/.test(lines[index])) switchLines.push(index)
}
if (switchLines.length !== 1) {
  console.error(`[action-catalog] expected exactly one \`switch (action) {\` in index.js, found ${switchLines.length}`)
  process.exit(1)
}

const switchLine = switchLines[0]
const switchIndent = (lines[switchLine].match(/^\s+/) || [''])[0].length
const caseIndent = switchIndent + 2

// Collect the labels of the cases that sit directly in the dispatch switch.
// Deeply indented `case` labels (a nested switch) and the default branch are
// not part of the action vocabulary.
const labels = []
let closed = false
for (let index = switchLine + 1; index < lines.length; index += 1) {
  const line = lines[index]
  const indent = (line.match(/^\s+/) || [''])[0].length
  if (indent === switchIndent && /^\s*\}\s*$/.test(line)) {
    closed = true
    break
  }
  if (indent !== caseIndent) continue
  const match = line.match(/^\s*case\s+(['"])([^'"]+)\1\s*:/)
  if (match) labels.push(match[2])
}
if (!closed) {
  console.error('[action-catalog] could not find the closing brace of the dispatch switch')
  process.exit(1)
}

const problems = []
const occurrences = new Map()
for (const label of labels) occurrences.set(label, (occurrences.get(label) || 0) + 1)
for (const [label, count] of occurrences) {
  if (count > 1) problems.push(`index.js has ${count} dispatch cases named '${label}'`)
}

const catalog = new Set()
for (const name of ACTION_NAMES) {
  if (typeof name !== 'string' || name === '') {
    problems.push(`ACTION_NAMES contains an invalid entry: ${JSON.stringify(name)}`)
    continue
  }
  if (catalog.has(name)) problems.push(`ACTION_NAMES lists '${name}' more than once`)
  catalog.add(name)
}
for (const label of occurrences.keys()) {
  if (!catalog.has(label)) problems.push(`index.js dispatch case '${label}' is missing from ACTION_NAMES`)
}
for (const name of catalog) {
  if (!occurrences.has(name)) problems.push(`ACTION_NAMES entry '${name}' has no index.js dispatch case`)
}

if (problems.length > 0) {
  console.error(`[action-catalog] ${problems.length} problem(s):`)
  for (const problem of problems) console.error('  - ' + problem)
  process.exit(1)
}
console.log(`[action-catalog] ok: ${labels.length} actions match lib/action-catalog.js`)

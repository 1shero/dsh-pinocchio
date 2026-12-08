// Guards every manifest the Host parses at startup.
//
// `readProfileManifest` / `readPackageManifest` call a bare `JSON.parse`, so a
// UTF-8 BOM (EF BB BF) is fatal before the web server exists — the window opens
// but nothing loads and the log only says `Unexpected token '﻿'`.
// The BOM comes from Windows PowerShell 5.1 writers, e.g.
// `ConvertTo-Json | Set-Content` or `Out-File -Encoding utf8` (both also
// re-indent the file to `"key":  "value"`).
//
//   node scripts/check-manifests.mjs            repo scope (wired into npm test)
//   node scripts/check-manifests.mjs --profile  also the live profile + its links
//   node scripts/check-manifests.mjs --profile --fix   strip BOMs in place
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const pkgRoot = path.resolve(here, '..')
const repoRoot = pkgRoot

const flags = new Set(process.argv.slice(2))
const withProfile = flags.has('--profile')
const fix = flags.has('--fix')

const BOM = Buffer.from([0xef, 0xbb, 0xbf])
// file -> 'json' | 'yaml'; YAML tolerates a BOM but there is no reason to keep one.
const targets = new Map()

function addTarget(file, kind) {
  if (existsSync(file)) targets.set(file, kind)
}

function listEntries(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
      .map((entry) => path.join(dir, entry.name))
  } catch {
    return []
  }
}

// Repo scope: root package manifests plus every built release artifact.
// release/ is gitignored, so a fresh clone simply has nothing to scan here.
addTarget(path.join(repoRoot, 'package.json'), 'json')
addTarget(path.join(repoRoot, 'cordis.patch.yml'), 'yaml')
for (const dir of listEntries(path.join(repoRoot, 'release'))) {
  addTarget(path.join(dir, 'package.json'), 'json')
  addTarget(path.join(dir, 'cordis.patch.yml'), 'yaml')
}

// Profile scope: the manifest loaded first, plus everything it links to — the
// same set `collectInstallationScopePackages` walks at boot.
if (withProfile) {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  for (const profileDir of listEntries(path.join(home, 'profiles'))) {
    const manifestPath = path.join(profileDir, 'package.json')
    addTarget(manifestPath, 'json')
    addTarget(path.join(profileDir, 'cordis.patch.yml'), 'yaml')
    let manifest
    try {
      manifest = JSON.parse(readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, ''))
    } catch {
      continue // reported by the main loop
    }
    const dependencies = manifest.dependencies || {}
    for (const name of Object.keys(dependencies)) {
      addTarget(path.join(profileDir, 'node_modules', name, 'package.json'), 'json')
      const link = /^(?:link|file):(.*)$/.exec(String(dependencies[name]))
      if (link) addTarget(path.join(path.resolve(profileDir, link[1]), 'package.json'), 'json')
    }
  }
}

const problems = []
const fixed = []
for (const [file, kind] of [...targets.entries()].sort()) {
  const shown = path.relative(repoRoot, file) || file
  const raw = readFileSync(file)
  const hasBom = raw.length >= 3 && raw.subarray(0, 3).equals(BOM)
  const body = hasBom ? raw.subarray(3) : raw
  if (hasBom && fix) {
    writeFileSync(file, body)
    fixed.push(shown)
  } else if (hasBom) {
    problems.push(shown + ': starts with a UTF-8 BOM (EF BB BF)')
  }
  if (kind === 'json') {
    try {
      JSON.parse(body.toString('utf8'))
    } catch (error) {
      problems.push(shown + ': JSON.parse failed — ' + error.message)
    }
  }
}

for (const file of fixed) console.log('[manifests] fixed ' + file)
if (problems.length > 0) {
  console.error('[manifests] ' + problems.length + ' problem(s):')
  for (const problem of problems) console.error('  - ' + problem)
  console.error('[manifests] the Host parses these with a bare JSON.parse: rewrite them as')
  console.error('[manifests] UTF-8 without BOM, then restart the app (npm run fix:bom repairs BOMs).')
  process.exit(1)
}
console.log(
  '[manifests] ok: ' +
    targets.size +
    ' manifests' +
    (withProfile ? ' (repo + profile)' : ' (repo)') +
    ', no BOM, every JSON parses' +
    (fixed.length > 0 ? ', ' + fixed.length + ' fixed' : ''),
)

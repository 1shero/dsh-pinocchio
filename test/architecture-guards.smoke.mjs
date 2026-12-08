// Regression checks for the structure guards themselves.
//
// Each case copies a real guard into a temp fixture; both guards resolve `src/`
// and `state-allowlist.json` relative to their own location, so fixtures need no
// repository paths and the real source tree is never read or written:
//   node test/architecture-guards.smoke.mjs
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const scriptsRoot = path.join(here, '..', 'scripts')
const GUARDS = ['check-imports.mjs', 'check-module-state.mjs']
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fm-guards-'))

let failures = 0
function check(label, ok, detail) {
  console.log((ok ? 'PASS ' : 'FAIL ') + label + (detail === undefined ? '' : ' — ' + JSON.stringify(detail)))
  if (!ok) failures += 1
}

let fixtureCount = 0
function makeFixture(sourceFiles, allowlist) {
  fixtureCount += 1
  const dir = path.join(root, 'fixture-' + fixtureCount)
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true })
  for (const guard of GUARDS) {
    fs.copyFileSync(path.join(scriptsRoot, guard), path.join(dir, 'scripts', guard))
  }
  for (const [name, text] of Object.entries(sourceFiles)) {
    const full = path.join(dir, 'src', name)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, text)
  }
  if (allowlist) {
    fs.writeFileSync(path.join(dir, 'scripts', 'state-allowlist.json'), JSON.stringify(allowlist, null, 2))
  }
  return dir
}

function runGuard(dir, guard) {
  const result = spawnSync(process.execPath, [path.join(dir, 'scripts', guard)], {
    cwd: dir,
    encoding: 'utf8',
    env: Object.assign({}, process.env, { NODE_NO_WARNINGS: '1' }),
  })
  return { status: result.status, stdout: result.stdout || '', stderr: result.stderr || '' }
}

try {
  // 1. Clean tree: `export … from` counts as a re-export edge, multi-line braces
  // and bare (non-relative) specifiers must not break parsing.
  const clean = makeFixture({
    'core/a.js':
      "import { b } from './b.js'\nexport * from 'shiki'\nexport * as helpers from './d.js'\nexport {\n  c,\n} from './c.js'\n",
    'core/b.js': 'export const b = 1\n',
    'core/c.js': 'export const c = 1\n',
    'core/d.js': 'export const d = 1\n',
  })
  const cleanImports = runGuard(clean, 'check-imports.mjs')
  check('clean fixture passes', cleanImports.status === 0, cleanImports.stderr)
  check(
    'clean fixture reports import edge count',
    cleanImports.stdout.includes('1 import edge(s)'),
    cleanImports.stdout,
  )
  check(
    'clean fixture reports re-export edge count',
    cleanImports.stdout.includes('2 re-export edge(s)'),
    cleanImports.stdout,
  )

  // 2. `export … from` to a missing file is a failure, not a skipped edge.
  const missing = makeFixture({ 'core/a.js': "export * from './missing.js'\n" })
  const missingImports = runGuard(missing, 'check-imports.mjs')
  check('missing re-export target fails', missingImports.status === 1)
  check(
    'missing re-export target is named',
    missingImports.stderr.includes('re-exports missing file'),
    missingImports.stderr,
  )

  // 3. A cycle made only of re-exports is still a cycle.
  const cycle = makeFixture({
    'core/a.js': "export * from './b.js'\n",
    'core/b.js': "export { value } from './a.js'\n",
  })
  const cycleImports = runGuard(cycle, 'check-imports.mjs')
  check('re-export cycle fails', cycleImports.status === 1)
  check('re-export cycle is reported', cycleImports.stderr.includes('cycle:'), cycleImports.stderr)

  // 4. Re-exports respect the same layer direction as imports.
  const upward = makeFixture({
    'core/a.js': "export { x } from '../ui/b.js'\n",
    'ui/b.js': 'export const x = 1\n',
  })
  const upwardImports = runGuard(upward, 'check-imports.mjs')
  check('upward re-export fails', upwardImports.status === 1)
  check(
    'upward re-export names both layers',
    upwardImports.stderr.includes('(layer 0) re-exports ui/b.js (layer 1)'),
    upwardImports.stderr,
  )

  // 5. Allowlist entry for a removed file is stale and fails the check.
  const goneEntry = makeFixture({ 'core/a.js': 'export const a = 1\n' }, { 'core/gone.js': 'removed module' })
  const goneState = runGuard(goneEntry, 'check-module-state.mjs')
  check('allowlist entry for a missing file fails', goneState.status === 1)
  check('missing allowlist entry is called stale', goneState.stderr.includes('stale allowlist entry'), goneState.stderr)

  // 6. Allowlist entry whose file no longer matches any rule is stale too.
  const cleanEntry = makeFixture({ 'core/clean.js': 'export const clean = 1\n' }, { 'core/clean.js': 'old exception' })
  const cleanState = runGuard(cleanEntry, 'check-module-state.mjs')
  check('allowlist entry with zero hits fails', cleanState.status === 1)
  check(
    'zero-hit allowlist entry is called stale',
    cleanState.stderr.includes('stale allowlist entry'),
    cleanState.stderr,
  )

  // 7. A matching allowlist entry still exempts real module-level state
  // (the ai/test-mux.js case).
  const exempt = makeFixture(
    { 'core/test-mux.js': 'const sockets = new Set()\nexport { sockets }\n' },
    { 'core/test-mux.js': 'test-only shared socket set' },
  )
  const exemptState = runGuard(exempt, 'check-module-state.mjs')
  check('matching allowlist entry stays exempt', exemptState.status === 0, exemptState.stderr)

  // 8. Unlisted module-level state keeps failing, so the exemption did not widen.
  const unlisted = makeFixture({ 'core/state.js': 'const sockets = new Set()\nexport { sockets }\n' })
  const unlistedState = runGuard(unlisted, 'check-module-state.mjs')
  check('unlisted module-level state fails', unlistedState.status === 1)
  check(
    'unlisted state is named',
    unlistedState.stderr.includes('top-level singleton collection'),
    unlistedState.stderr,
  )
} finally {
  fs.rmSync(root, { recursive: true, force: true })
}

console.log(failures === 0 ? 'ALL PASS' : failures + ' FAILURES')
process.exit(failures === 0 ? 0 : 1)

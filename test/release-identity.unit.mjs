/**
 * Unit tests for dual-mode release builder (`npm run release` canonical + `npm run release:coexist`).
 */
import { strict as assert } from 'node:assert'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  resolveReleasePlan,
  rewriteCordisPatch,
  buildReleaseManifest,
  buildInstallDoc,
} from '../scripts/build-release.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const pkgRoot = path.resolve(here, '..')
const pkg = JSON.parse(fs.readFileSync(path.join(pkgRoot, 'package.json'), 'utf8'))
const cordisPatch = fs.readFileSync(path.join(pkgRoot, 'cordis.patch.yml'), 'utf8')
const releaseScriptSrc = fs.readFileSync(path.join(pkgRoot, 'scripts', 'build-release.mjs'), 'utf8')

const COMPONENTS = [
  'pinocchio',
  'pinocchio-selftest',
  'pinocchio-thumbs',
  'pinocchio-preview',
  'pinocchio-ai',
  'pinocchio-workspace-manager',
  'pinocchio-balance',
  'pinocchio-toaster',
  'pinocchio-prism',
  'pinocchio-upstream',
]

const tests = []
function test(name, fn) {
  tests.push({ name, fn })
}

test('resolveReleasePlan resolves canonical public identity by default (coexist: false)', () => {
  const plan = resolveReleasePlan(pkg, { coexist: false })
  assert.equal(plan.coexist, false)
  assert.equal(plan.basePackageName, 'dsh-pinocchio')
  assert.equal(plan.packageName, 'dsh-pinocchio')
  assert.equal(plan.idSuffix, '')
  assert.equal(plan.outDirName, `dsh-pinocchio-${pkg.version}`)

  const implicitDefault = resolveReleasePlan(pkg)
  assert.deepEqual(implicitDefault, plan)
})

test('resolveReleasePlan resolves side-by-side dev identity for coexist: true', () => {
  const plan = resolveReleasePlan(pkg, { coexist: true })
  assert.equal(plan.coexist, true)
  assert.equal(plan.basePackageName, 'dsh-pinocchio')
  assert.equal(plan.packageName, 'dsh-pinocchio-release')
  assert.equal(plan.idSuffix, '-release')
  assert.equal(plan.outDirName, `dsh-pinocchio-${pkg.version}-release`)
})

test('rewriteCordisPatch preserves canonical pinocchio* IDs and dsh-pinocchio names in default mode', () => {
  const plan = resolveReleasePlan(pkg, { coexist: false })
  const out = rewriteCordisPatch(cordisPatch, plan)
  assert.equal(out, cordisPatch)
  for (const id of COMPONENTS) {
    assert.ok(out.includes(`id: ${id}`), `canonical patch retains id: ${id}`)
  }
  assert.ok(out.includes("name: 'dsh-pinocchio'"), 'canonical patch retains dsh-pinocchio')
  assert.equal(out.includes('-release'), false, 'canonical patch does not append -release')
})

test('rewriteCordisPatch appends -release to every pinocchio* ID and swaps package name in coexist mode', () => {
  const plan = resolveReleasePlan(pkg, { coexist: true })
  const out = rewriteCordisPatch(cordisPatch, plan)
  for (const id of COMPONENTS) {
    assert.ok(out.includes(`id: ${id}-release`), `coexist patch rewrites id: ${id}-release`)
    const bareIdRe = new RegExp(`id:\\s+${id}\\r?\\n`)
    assert.equal(bareIdRe.test(out), false, `coexist patch must not leave un-suffixed id: ${id}`)
  }
  assert.ok(out.includes("name: 'dsh-pinocchio-release'"), 'coexist patch swaps root package name')
  assert.ok(out.includes("name: 'dsh-pinocchio-release/upstream'"), 'coexist patch swaps subpath exports')
  assert.equal(/'dsh-pinocchio(?:\/|')/.test(out), false, 'coexist patch must not leave base package name')
})

test('buildReleaseManifest emits publishable metadata in default mode and private: true in coexist mode', () => {
  const canonicalPlan = resolveReleasePlan(pkg, { coexist: false })
  const canonicalManifest = buildReleaseManifest(pkg, canonicalPlan)
  assert.equal(canonicalManifest.name, 'dsh-pinocchio')
  assert.equal(canonicalManifest.version, pkg.version)
  assert.equal(canonicalManifest.private, false)
  assert.equal(canonicalManifest.type, 'module')
  assert.equal(canonicalManifest.description, pkg.description)
  assert.equal(canonicalManifest.license, pkg.license)
  assert.equal(canonicalManifest.author, pkg.author)
  assert.deepEqual(canonicalManifest.repository, pkg.repository)
  assert.deepEqual(canonicalManifest.bugs, pkg.bugs)
  assert.equal(canonicalManifest.homepage, pkg.homepage)
  assert.deepEqual(canonicalManifest.engines, pkg.engines)
  assert.deepEqual(canonicalManifest.exports, pkg.exports)
  assert.equal(canonicalManifest.exports?.['./package.json'], './package.json')
  assert.equal(canonicalManifest.exports?.['./locale/*.json'], './locale/*.json')
  assert.deepEqual(canonicalManifest.dsh, pkg.dsh)
  assert.equal(canonicalManifest.scripts, undefined, 'release manifest omits build-time scripts')
  assert.equal(canonicalManifest.devDependencies, undefined, 'release manifest omits devDependencies')

  const coexistPlan = resolveReleasePlan(pkg, { coexist: true })
  const coexistManifest = buildReleaseManifest(pkg, coexistPlan)
  assert.equal(coexistManifest.name, 'dsh-pinocchio-release')
  assert.equal(coexistManifest.version, pkg.version)
  assert.equal(coexistManifest.private, true)
  assert.deepEqual(coexistManifest.engines, pkg.engines)
  assert.deepEqual(coexistManifest.exports, pkg.exports)
  assert.deepEqual(coexistManifest.dsh, pkg.dsh)
})

test('buildInstallDoc documents Pinocchio Desktop, routes, data dir, and all 10 components for both modes', () => {
  for (const coexist of [false, true]) {
    const plan = resolveReleasePlan(pkg, { coexist })
    const doc = buildInstallDoc(plan)
    assert.ok(doc.includes('匹诺曹桌面（DSH Pinocchio）'), 'INSTALL.md includes Pinocchio Desktop brand title')
    assert.ok(doc.includes(`release/${plan.outDirName}`), 'INSTALL.md includes root-relative release path')
    assert.equal(doc.includes('packages/'), false, 'INSTALL.md must not reference old packages/ monorepo path')
    assert.ok(doc.includes('/api/pinocchio/rpc'), 'INSTALL.md references /api/pinocchio/rpc')
    assert.ok(doc.includes('%LOCALAPPDATA%\\dsh-pinocchio\\'), 'INSTALL.md references %LOCALAPPDATA%\\dsh-pinocchio\\')
    assert.ok(doc.includes('vendor/@hyzyla/pdfium'), 'INSTALL.md references vendor/@hyzyla/pdfium')
    assert.ok(doc.includes('vendor/sql.js'), 'INSTALL.md references vendor/sql.js')
    assert.ok(doc.includes('0.2.2-rc.5'), 'INSTALL.md documents tested DSH version baseline')
    assert.ok(doc.includes('尚未针对 macOS / Linux'), 'INSTALL.md states Windows-only adaptation scope')
    assert.ok(doc.includes('DeepSeek-Balance-Whale-Widget'), 'INSTALL.md credits DeepSeek-Balance-Whale-Widget')
    assert.equal(doc.includes('node_modules/@hyzyla/pdfium'), false, 'INSTALL.md omits node_modules/@hyzyla/pdfium')
    assert.equal(doc.includes('node_modules/sql.js'), false, 'INSTALL.md omits node_modules/sql.js')
    assert.ok(doc.includes(plan.packageName), 'INSTALL.md includes target package name')
    assert.equal(doc.includes('file-manager'), false, 'INSTALL.md must not contain legacy component ids')
    for (const id of COMPONENTS) {
      assert.ok(doc.includes(`\`${id}${plan.idSuffix}\``), `INSTALL.md documents component ${id}${plan.idSuffix}`)
    }
  }
})

test('build-release.mjs uses root repoRoot, copies docs/locale/vendor, and drops node_modules/skills', () => {
  assert.equal(releaseScriptSrc.includes("path.resolve(pkgRoot, '..', '..')"), false, 'no nested monorepo repoRoot')
  assert.equal(releaseScriptSrc.includes("'skills'"), false, 'skills copying logic must be removed')
  assert.ok(releaseScriptSrc.includes("'README.md'"), 'build-release.mjs handles README.md')
  assert.ok(releaseScriptSrc.includes("'LICENSE'"), 'build-release.mjs handles LICENSE')
  assert.ok(releaseScriptSrc.includes("'THIRD_PARTY_NOTICES.md'"), 'build-release.mjs handles THIRD_PARTY_NOTICES.md')
  assert.ok(releaseScriptSrc.includes("'locale'"), 'build-release.mjs copies locale/')
  assert.ok(releaseScriptSrc.includes("'vendor'"), 'build-release.mjs copies runtime deps into vendor/')
  assert.ok(releaseScriptSrc.includes("path.join(sqlSrc, 'LICENSE')"), 'build-release.mjs copies sql.js LICENSE')
  assert.equal(releaseScriptSrc.includes("outDir, 'node_modules'"), false, 'release output must not use node_modules/')
  assert.ok(releaseScriptSrc.includes('--coexist'), 'build-release.mjs parses --coexist flag')
})

test('lib/vendor-resolve.js resolves sql.js (WASM init + query) and @hyzyla/pdfium offline from vendor/ with zero node_modules', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pinocchio-offline-vendor-'))
  try {
    fs.mkdirSync(path.join(tmpRoot, 'lib'), { recursive: true })
    fs.mkdirSync(path.join(tmpRoot, 'locale'), { recursive: true })
    fs.mkdirSync(path.join(tmpRoot, 'vendor', 'sql.js', 'dist'), { recursive: true })
    fs.mkdirSync(path.join(tmpRoot, 'vendor', '@hyzyla'), { recursive: true })

    fs.writeFileSync(
      path.join(tmpRoot, 'package.json'),
      JSON.stringify({ name: 'dsh-pinocchio', version: pkg.version, type: 'module' }, null, 2) + '\n',
      'utf8',
    )
    fs.copyFileSync(path.join(pkgRoot, 'lib', 'vendor-resolve.js'), path.join(tmpRoot, 'lib', 'vendor-resolve.js'))
    fs.copyFileSync(path.join(pkgRoot, 'locale', 'zh.json'), path.join(tmpRoot, 'locale', 'zh.json'))
    fs.copyFileSync(path.join(pkgRoot, 'locale', 'en.json'), path.join(tmpRoot, 'locale', 'en.json'))

    // Simulated trimmed sql.js under vendor/sql.js (mirrors scripts/build-release.mjs)
    const sqlSrc = path.join(pkgRoot, 'node_modules', 'sql.js')
    const sqlDst = path.join(tmpRoot, 'vendor', 'sql.js')
    fs.copyFileSync(path.join(sqlSrc, 'package.json'), path.join(sqlDst, 'package.json'))
    fs.copyFileSync(path.join(sqlSrc, 'dist', 'sql-wasm.js'), path.join(sqlDst, 'dist', 'sql-wasm.js'))
    fs.copyFileSync(path.join(sqlSrc, 'dist', 'sql-wasm.wasm'), path.join(sqlDst, 'dist', 'sql-wasm.wasm'))

    // Simulated trimmed @hyzyla/pdfium under vendor/@hyzyla/pdfium (mirrors scripts/build-release.mjs)
    const pdfDst = path.join(tmpRoot, 'vendor', '@hyzyla', 'pdfium')
    fs.cpSync(path.join(pkgRoot, 'node_modules', '@hyzyla', 'pdfium'), pdfDst, { recursive: true, dereference: true })
    const pdfDist = path.join(pdfDst, 'dist')
    const dead = /^(pdfium\.wasm\.base64-|index\.(cjs|esm\.base64|esm\.cdn|esm\.browser|esm\.worker)\.)|\.d\.(ts|cts)$/
    for (const name of fs.readdirSync(pdfDist)) {
      if (dead.test(name)) fs.rmSync(path.join(pdfDist, name), { force: true, recursive: true })
    }
    const pdfDistVendor = path.join(pdfDist, 'vendor')
    if (fs.existsSync(pdfDistVendor)) {
      for (const name of fs.readdirSync(pdfDistVendor)) {
        if (/\.d\.(ts|cts)$/.test(name)) fs.rmSync(path.join(pdfDistVendor, name), { force: true })
      }
    }

    assert.equal(fs.existsSync(path.join(tmpRoot, 'node_modules')), false, 'offline sandbox has no node_modules/')

    const probeScript = `
      import { strict as assert } from 'node:assert'
      import path from 'node:path'
      import { loadSqlJs, resolveSqlWasmDir, loadPdfium } from './lib/vendor-resolve.js'

      let sqlMissing = false
      try { await import('sql.js') } catch (e) { sqlMissing = e.code === 'ERR_MODULE_NOT_FOUND' }
      assert.equal(sqlMissing, true, 'sql.js must not resolve from node_modules in offline sandbox')

      let pdfMissing = false
      try { await import('@hyzyla/pdfium') } catch (e) { pdfMissing = e.code === 'ERR_MODULE_NOT_FOUND' }
      assert.equal(pdfMissing, true, '@hyzyla/pdfium must not resolve from node_modules in offline sandbox')

      const wasmDir = resolveSqlWasmDir()
      assert.equal(wasmDir, path.resolve('vendor', 'sql.js', 'dist'))

      const initSqlJs = await loadSqlJs()
      assert.equal(typeof initSqlJs, 'function')
      const SQL = await initSqlJs({ locateFile: (file) => path.join(wasmDir, file) })
      const db = new SQL.Database()
      db.run("CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT); INSERT INTO items VALUES (1, 'offline-vendor-ok');")
      const res = db.exec('SELECT label FROM items WHERE id = 1')
      assert.equal(res[0]?.values?.[0]?.[0], 'offline-vendor-ok')
      db.close()

      const PDFiumLibrary = await loadPdfium()
      assert.equal(typeof PDFiumLibrary?.init, 'function')
      const pdfLib = await PDFiumLibrary.init()
      assert.equal(typeof pdfLib?.loadDocument, 'function')
      pdfLib.destroy()
      console.log('OFFLINE_VENDOR_OK')
    `
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', probeScript], {
      cwd: tmpRoot,
      encoding: 'utf8',
    })
    assert.equal(
      run.status,
      0,
      `offline vendor probe failed (status=${run.status}):\nSTDOUT:\n${run.stdout}\nSTDERR:\n${run.stderr}`,
    )
    assert.ok(run.stdout.includes('OFFLINE_VENDOR_OK'))
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  }
})

let failed = 0
for (const { name, fn } of tests) {
  try {
    await fn()
    console.log(`[release-identity] PASS ${name}`)
  } catch (error) {
    failed += 1
    console.error(`[release-identity] FAIL ${name}`)
    console.error(error?.stack || error)
  }
}

console.log(`[release-identity] ${tests.length - failed}/${tests.length} passed`)
if (failed > 0) process.exit(1)

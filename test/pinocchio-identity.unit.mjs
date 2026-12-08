/**
 * Contract & PII-sanitization guard for the `dsh-pinocchio` brand identity.
 */
import { strict as assert } from 'node:assert'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { RPC_ROUTE, PDF_ROUTE, WALLPAPER_ROUTE, UPLOAD_ROUTE, BUNDLE_ROUTE_PREFIX } from '../lib/http-routes.js'
import { WORKSPACE_MANAGER_SLOT, WORKSPACE_SUPERVISOR_SLOT } from '../src/supervisor/workspace-manager.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const pkgRoot = path.resolve(here, '..')

const tests = []
function test(name, fn) {
  tests.push({ name, fn })
}

function readRel(relPath) {
  return fs.readFileSync(path.join(pkgRoot, relPath), 'utf8')
}

function collectScanFiles() {
  const files = []
  for (const top of ['index.js', 'build.mjs']) {
    const abs = path.join(pkgRoot, top)
    if (fs.existsSync(abs)) files.push(top)
  }
  const walkDir = (relDir) => {
    const absDir = path.join(pkgRoot, relDir)
    if (!fs.existsSync(absDir)) return
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
      const rel = `${relDir}/${entry.name}`
      if (entry.isDirectory()) {
        walkDir(rel)
      } else if (rel !== 'test/pinocchio-identity.unit.mjs') {
        files.push(rel)
      }
    }
  }
  walkDir('lib')
  walkDir('src')
  walkDir('test')

  const scriptsDir = path.join(pkgRoot, 'scripts')
  if (fs.existsSync(scriptsDir)) {
    for (const entry of fs.readdirSync(scriptsDir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('.mjs')) {
        files.push(`scripts/${entry.name}`)
      }
    }
  }
  return files
}

test('package.json declares dsh-pinocchio metadata, split dependencies, and release files', () => {
  const pkg = JSON.parse(readRel('package.json'))
  assert.equal(pkg.name, 'dsh-pinocchio')
  assert.equal(pkg.version, '0.7.3')
  assert.equal(pkg.private, false)
  assert.equal(pkg.license, 'MIT')
  assert.equal(pkg.author, '1shero')
  assert.equal(
    pkg.description,
    'Pinocchio Desktop (匹诺曹桌面) — A native desktop file manager & AI workbench inside DeepSeek Harness',
  )
  assert.deepEqual(pkg.keywords, [
    'dsh',
    'dsh-plugin',
    'deepseek-harness',
    'pinocchio',
    'file-manager',
    'desktop',
    'workspace',
  ])
  assert.equal(pkg.repository?.url, 'git+https://github.com/1shero/dsh-pinocchio.git')
  assert.equal(pkg.bugs?.url, 'https://github.com/1shero/dsh-pinocchio/issues')
  assert.equal(pkg.homepage, 'https://github.com/1shero/dsh-pinocchio#readme')
  assert.equal(pkg.engines?.node, '>=22', 'package.json must declare engines.node >=22')
  assert.equal(pkg.exports?.['./package.json'], './package.json', 'exports must expose ./package.json')
  assert.equal(pkg.exports?.['./locale/*.json'], './locale/*.json', 'exports must expose ./locale/*.json')
  assert.equal(pkg.scripts?.['release:coexist'], 'node scripts/build-release.mjs --coexist')

  const req = createRequire(import.meta.url)
  const expectedPkgPath = path.join(pkgRoot, 'package.json')
  assert.equal(fileURLToPath(import.meta.resolve('dsh-pinocchio/package.json')), expectedPkgPath)
  assert.equal(req.resolve('dsh-pinocchio/package.json'), expectedPkgPath)
  for (const loc of ['zh.json', 'en.json']) {
    const expectedLocPath = path.join(pkgRoot, 'locale', loc)
    assert.equal(fileURLToPath(import.meta.resolve(`dsh-pinocchio/locale/${loc}`)), expectedLocPath)
    assert.equal(req.resolve(`dsh-pinocchio/locale/${loc}`), expectedLocPath)
  }

  assert.deepEqual(Object.keys(pkg.dependencies || {}).sort(), ['@hyzyla/pdfium', 'sql.js'])
  const movedDevDeps = [
    '@shikijs/engine-javascript',
    '@shikijs/engine-oniguruma',
    'katex',
    'mdast-util-from-markdown',
    'mdast-util-gfm',
    'micromark',
    'micromark-extension-gfm',
    'shiki',
  ]
  for (const dep of movedDevDeps) {
    assert.ok(pkg.devDependencies?.[dep], `devDependencies should include ${dep}`)
  }

  assert.ok(Array.isArray(pkg.files), 'pkg.files must be an array')
  assert.equal(
    pkg.files.some((entry) => String(entry).includes('skills')),
    false,
    'pkg.files must exclude skills',
  )
  for (const required of [
    '!client-*.next.js',
    'lib/**/*.ps1',
    'LICENSE',
    'README.md',
    'THIRD_PARTY_NOTICES.md',
    'CHANGELOG.md',
  ]) {
    assert.ok(pkg.files.includes(required), `pkg.files must include ${required}`)
  }
})

test('cordis.patch.yml registers all 10 pinocchio entries without legacy names', () => {
  const patch = readRel('cordis.patch.yml')
  const expected = [
    ['pinocchio', 'dsh-pinocchio'],
    ['pinocchio-selftest', 'dsh-pinocchio/selftest'],
    ['pinocchio-thumbs', 'dsh-pinocchio/thumbs'],
    ['pinocchio-preview', 'dsh-pinocchio/preview'],
    ['pinocchio-ai', 'dsh-pinocchio/ai'],
    ['pinocchio-workspace-manager', 'dsh-pinocchio/workspace-manager'],
    ['pinocchio-balance', 'dsh-pinocchio/balance'],
    ['pinocchio-toaster', 'dsh-pinocchio/toaster'],
    ['pinocchio-prism', 'dsh-pinocchio/prism'],
    ['pinocchio-upstream', 'dsh-pinocchio/upstream'],
  ]
  for (const [id, name] of expected) {
    const entryRe = new RegExp(`-\\s+id:\\s+${id}\\r?\\n\\s+name:\\s+'${name}'`)
    assert.ok(entryRe.test(patch), `cordis.patch.yml must register id: ${id} -> '${name}'`)
  }
  assert.equal(patch.includes('file-manager'), false, 'cordis.patch.yml must not contain file-manager')
  assert.equal(
    patch.includes('@local/dsh-file-manager'),
    false,
    'cordis.patch.yml must not contain @local/dsh-file-manager',
  )
})

test('lib/http-routes.js exports /api/pinocchio/* route constants', () => {
  assert.equal(RPC_ROUTE, '/api/pinocchio/rpc')
  assert.equal(PDF_ROUTE, '/api/pinocchio/pdf')
  assert.equal(WALLPAPER_ROUTE, '/api/pinocchio/wallpaper')
  assert.equal(UPLOAD_ROUTE, '/api/pinocchio/upload')
  assert.equal(BUNDLE_ROUTE_PREFIX, '/api/pinocchio/bundle/')
})

test('source files implement dsh-pinocchio data dirs, routes, slots, locale, and titles', () => {
  const indexJs = readRel('index.js')
  assert.ok(indexJs.includes("path.join(base, 'dsh-pinocchio')"), 'index.js must use dsh-pinocchio data dir')
  assert.equal(indexJs.includes('@local/dsh-file-manager'), false, 'index.js must not hardcode legacy package name')

  const balanceServiceJs = readRel('lib/balance-service.js')
  assert.ok(
    balanceServiceJs.includes("path.join(base, 'dsh-pinocchio')"),
    'lib/balance-service.js must use dsh-pinocchio data dir',
  )

  const repairScript = readRel('scripts/repair-seeded-sessions.mjs')
  assert.ok(
    repairScript.includes("path.join(base, 'dsh-pinocchio', 'session-repair-backups')"),
    'scripts/repair-seeded-sessions.mjs must use dsh-pinocchio backup dir',
  )

  const previewActions = readRel('src/preview/actions.js')
  assert.ok(previewActions.includes("'api/pinocchio/pdf?path='"), 'src/preview/actions.js must use api/pinocchio/pdf')

  const replyNotifier = readRel('src/ai/reply-notifier.js')
  assert.ok(replyNotifier.includes("'/dsh-pinocchio/toasters'"), 'reply-notifier must check /dsh-pinocchio/toasters')
  assert.ok(
    replyNotifier.includes("'/dsh-pinocchio/supervisor'"),
    'reply-notifier must check /dsh-pinocchio/supervisor',
  )

  assert.equal(WORKSPACE_MANAGER_SLOT, 'pinocchio.workspace-manager')
  assert.equal(WORKSPACE_SUPERVISOR_SLOT, 'pinocchio.workspace-manager.ai')

  const internalWs = readRel('lib/internal-workspaces.js')
  assert.ok(
    internalWs.includes("title: '匹诺曹桌面（内部）'"),
    'lib/internal-workspaces.js must use Pinocchio root title',
  )

  for (const lensPath of ['lib/prism-lenses/briefing.js', 'lib/prism-lenses/gazette.js']) {
    const lens = readRel(lensPath)
    assert.ok(lens.includes('匹诺曹桌面（DSH Pinocchio）'), `${lensPath} must use Pinocchio brand label`)
    assert.equal(lens.includes('DSH 文件管理器'), false, `${lensPath} must not contain legacy brand label`)
  }

  const zh = JSON.parse(readRel('locale/zh.json'))
  const en = JSON.parse(readRel('locale/en.json'))
  assert.equal(zh.meta?.title, '匹诺曹桌面')
  assert.equal(en.meta?.title, 'DSH Pinocchio Desktop')

  const appJs = readRel('src/app.js')
  assert.ok(appJs.includes("const ROUTE = '/api/pinocchio/rpc'"), 'src/app.js must use /api/pinocchio/rpc')
  assert.ok(appJs.includes('[dsh-pinocchio]'), 'src/app.js must use [dsh-pinocchio] console prefix')
  assert.ok(appJs.includes("'pinocchio.ai'"), 'src/app.js must register pinocchio.ai slot')
  assert.ok(appJs.includes("'pinocchio.preview'"), 'src/app.js must register pinocchio.preview slot')
  assert.ok(
    appJs.includes("'pinocchio.workspace-manager'"),
    'src/app.js must register pinocchio.workspace-manager slot',
  )
  assert.ok(
    appJs.includes("'pinocchio.workspace-manager.ai'"),
    'src/app.js must register pinocchio.workspace-manager.ai slot',
  )
  assert.ok(appJs.includes("'pinocchio.' + kind"), 'src/app.js must prefix slot kinds with pinocchio.')
  assert.ok(appJs.includes("localeService.register('pinocchio'"), 'src/app.js must register pinocchio locale')
  assert.ok(appJs.includes("localeService.bind('pinocchio')"), 'src/app.js must bind pinocchio locale')

  const chunkLoader = readRel('src/core/chunk-loader.js')
  assert.ok(
    chunkLoader.includes("DEFAULT_BUNDLE_BASE = '/api/pinocchio/bundle/'"),
    'src/core/chunk-loader.js must use /api/pinocchio/bundle/',
  )

  const wallpaperState = readRel('src/desktop/wallpaper-state.js')
  assert.ok(
    wallpaperState.includes("WALLPAPER_ROUTE_PREFIX = '/api/pinocchio/wallpaper?id='"),
    'src/desktop/wallpaper-state.js must use /api/pinocchio/wallpaper?id=',
  )
  assert.ok(
    wallpaperState.includes("LEGACY_WALLPAPER_KEY = 'dsh-file-manager.wallpaper'"),
    'src/desktop/wallpaper-state.js must preserve localStorage key',
  )

  const externalDrop = readRel('src/files/external-drop.js')
  assert.ok(
    externalDrop.includes("UPLOAD_ENDPOINT = '/api/pinocchio/upload'"),
    'src/files/external-drop.js must use /api/pinocchio/upload',
  )

  const frameJs = readRel('src/windows/frame.js')
  assert.ok(frameJs.includes("'pinocchio.ai'"), 'src/windows/frame.js must use pinocchio.ai slot')
  assert.ok(frameJs.includes("'pinocchio.preview'"), 'src/windows/frame.js must use pinocchio.preview slot')
})

test('zero legacy routes, legacy package names, or PII paths across scoped source and test files', () => {
  const forbidden = [
    { label: 'api/file-manager', re: /api\/file-manager/i },
    { label: '@local/dsh-file-manager', re: /@local\/dsh-file-manager/i },
    { label: 'non-localStorage dsh-file-manager', re: /dsh-file-manager(?![.])/i },
    { label: 'C:\\Users\\MSN', re: /C:[\\\/]+Users[\\\/]+MSN/i },
    { label: 'D:\\DSH-OS', re: /D:[\\\/]+DSH-OS/i },
    { label: '面包测试', re: /面包测试/ },
    { label: '192.168.', re: /192\.168\./ },
    { label: '@163.com', re: /@163\.com/i },
    { label: '@gmail.com', re: /@gmail\.com/i },
  ]

  const hits = []
  for (const rel of collectScanFiles()) {
    const lines = readRel(rel).split(/\r?\n/)
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]
      for (const { label, re } of forbidden) {
        if (re.test(line)) {
          hits.push(`${rel}:${i + 1} [${label}]: ${line.trim().slice(0, 120)}`)
        }
      }
    }
  }

  assert.deepEqual(hits, [], `Unexpected legacy/PII occurrences:\n${hits.join('\n')}`)
})

test('built client.js and chunks embed dsh-pinocchio id and /api/pinocchio/ routes', () => {
  const clientJs = readRel('client.js')
  assert.ok(clientJs.slice(0, 200).includes('id: "dsh-pinocchio"'), 'client.js must embed id: "dsh-pinocchio"')
  assert.ok(clientJs.includes('/api/pinocchio/rpc'), 'client.js must contain /api/pinocchio/rpc')
  assert.equal(/\/?api\/file-manager\//i.test(clientJs), false, 'client.js must not contain api/file-manager/')

  for (const entry of fs.readdirSync(pkgRoot, { withFileTypes: true })) {
    if (!entry.isFile() || !/^client-.*\.js$/.test(entry.name) || entry.name.endsWith('.next.js')) continue
    const chunkText = readRel(entry.name)
    assert.equal(/\/?api\/file-manager\//i.test(chunkText), false, `${entry.name} must not contain api/file-manager/`)
  }
})

let failed = 0
for (const { name, fn } of tests) {
  try {
    await fn()
    console.log(`[pinocchio-identity] PASS ${name}`)
  } catch (error) {
    failed += 1
    console.error(`[pinocchio-identity] FAIL ${name}`)
    console.error(error?.stack || error)
  }
}

console.log(`[pinocchio-identity] ${tests.length - failed}/${tests.length} passed`)
if (failed > 0) process.exit(1)

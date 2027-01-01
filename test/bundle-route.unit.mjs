/**
 * Unit & contract tests for the `/api/pinocchio/bundle/<name>.js` Host route
 * (and, from Tasks 3-4 onward, chunk build artifact verification).
 */
import { mkdtemp, writeFile, rm, readFile } from 'node:fs/promises'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { EventEmitter } from 'node:events'
import { createHttpRoutes, BUNDLE_ROUTE_PREFIX, CHUNK_NAMES } from '../lib/http-routes.js'
import { createLazyChunkShell } from '../src/ui/lazy-chunk-shell.js'
import { SHARED_CSS, DESKTOP_CSS } from '../src/ui/styles.js'
import { CORE_SHARED_CSS, DESKTOP_CSS as CORE_DESKTOP_CSS } from '../src/ui/styles-core.js'
import { PRISM_CSS } from '../src/ui/styles-prism.js'
import { TOASTER_CSS } from '../src/ui/styles-toaster.js'
import { SUPERVISOR_CSS } from '../src/ui/styles-supervisor.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const pkgRoot = path.resolve(here, '..')

let passed = 0
const failures = []
function check(name, condition, detail) {
  if (condition) {
    passed += 1
    return
  }
  failures.push(name + (detail === undefined ? '' : ' — ' + JSON.stringify(detail)))
}

function fakeResponse() {
  const res = new EventEmitter()
  res.status = undefined
  res.headers = undefined
  res.body = ''
  res.ended = false
  res.writeHead = (status, headers) => {
    res.status = status
    res.headers = headers
  }
  res.write = (chunk) => {
    res.body += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk || '')
    return true
  }
  res.end = (chunk) => {
    if (chunk !== undefined) {
      res.body += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
    }
    res.ended = true
    res.emit('finish')
  }
  res.destroy = () => {
    res.destroyed = true
    res.emit('close')
  }
  return res
}

function fakeRequest({ method = 'GET', url = BUNDLE_ROUTE_PREFIX + 'shiki.js', headers = {} } = {}) {
  return { method, url, headers }
}

const OWNER_PEER = { principal: { kind: 'owner' } }

async function dispatchBundle(route, req, peer = OWNER_PEER) {
  const res = fakeResponse()
  const done = new Promise((resolve) => {
    res.once('finish', resolve)
    res.once('close', resolve)
  })
  await route.handler(req, res, peer)
  if (!res.ended) await done
  return res
}

check('bundle-prefix-constant', BUNDLE_ROUTE_PREFIX === '/api/pinocchio/bundle/', BUNDLE_ROUTE_PREFIX)
check(
  'chunk-names-allowlist',
  Array.isArray(CHUNK_NAMES) &&
    CHUNK_NAMES.length === 7 &&
    ['shiki', 'katex', 'prism', 'toaster', 'workspace-manager', 'theme-light', 'ui-overlays'].every((n) =>
      CHUNK_NAMES.includes(n),
    ),
  CHUNK_NAMES,
)

const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'fm-bundle-route-'))
try {
  const shikiBody =
    ';(function(){globalThis.__fmChunks__=globalThis.__fmChunks__||{};globalThis.__fmChunks__["shiki"]=function(){return {ok:1}};})();\n'
  await writeFile(path.join(tmpDir, 'client-shiki.js'), shikiBody, 'utf8')

  function makeHarness({ connection } = {}) {
    const routes = []
    const logs = []
    const router = createHttpRoutes({
      appendLog: (rec) => logs.push(rec),
      handle: async () => null,
      bundleDir: tmpDir,
    })
    const ctx = {
      get: (name) => (name === 'connection' ? connection : undefined),
      webServer: {
        register: (route) => {
          routes.push(route)
          return () => {
            const idx = routes.indexOf(route)
            if (idx >= 0) routes.splice(idx, 1)
          }
        },
      },
    }
    const dispose = router.register(ctx)
    return {
      routes,
      logs,
      dispose,
      bundleRoutes: routes.filter((r) => typeof r.path === 'string' && r.path.startsWith(BUNDLE_ROUTE_PREFIX)),
      bundleRoute: routes.find((r) => r.path === BUNDLE_ROUTE_PREFIX + 'shiki.js'),
    }
  }

  const h = makeHarness()
  check(
    'bundle-routes-registered-exact-per-chunk',
    h.bundleRoutes.length === CHUNK_NAMES.length &&
      CHUNK_NAMES.every((name) =>
        h.bundleRoutes.some((r) => r.kind === 'exact' && r.path === BUNDLE_ROUTE_PREFIX + name + '.js'),
      ),
    h.bundleRoutes.map((r) => [r.kind, r.path]),
  )
  check(
    'bundle-no-trailing-slash-prefix-route',
    !h.routes.some((r) => r.kind === 'prefix' && typeof r.path === 'string' && r.path.endsWith('/')),
    h.routes.map((r) => [r.kind, r.path]),
  )

  // Auth rejection (DSH 0.4.0+ missing peer -> 401)
  const unauth = makeHarness()
  const res401 = await dispatchBundle(unauth.bundleRoute, fakeRequest(), null)
  check('bundle-auth-401', res401.status === 401, res401.status)
  check(
    'bundle-auth-logged',
    unauth.logs.some((l) => l.event === 'bundle-route-rejected' && l.status === 401),
  )

  // Method gate
  const res405 = await dispatchBundle(h.bundleRoute, fakeRequest({ method: 'POST' }))
  check('bundle-post-405', res405.status === 405, res405.status)

  // Fetch destination gate (must also log diagnostic breadcrumb)
  const res403 = await dispatchBundle(h.bundleRoute, fakeRequest({ headers: { 'sec-fetch-dest': 'document' } }))
  check('bundle-bad-dest-403', res403.status === 403, res403.status)
  check(
    'bundle-bad-dest-logged',
    h.logs.some((l) => l.event === 'bundle-route-rejected' && l.status === 403),
    h.logs,
  )

  // Path traversal & allowlist rejections
  for (const bad of [
    BUNDLE_ROUTE_PREFIX + '../index.js',
    BUNDLE_ROUTE_PREFIX + '%2e%2e/index.js',
    BUNDLE_ROUTE_PREFIX + 'unknown.js',
    BUNDLE_ROUTE_PREFIX + 'shiki.js.map',
    BUNDLE_ROUTE_PREFIX + 'shiki',
    BUNDLE_ROUTE_PREFIX + 'nested/shiki.js',
  ]) {
    const r = await dispatchBundle(h.bundleRoute, fakeRequest({ url: bad }))
    check('bundle-rejects-bad-path:' + bad, r.status === 404, r.status)
  }

  // Missing allowlisted file returns 404
  const resMissing = await dispatchBundle(h.bundleRoute, fakeRequest({ url: BUNDLE_ROUTE_PREFIX + 'katex.js' }))
  check('bundle-missing-chunk-404', resMissing.status === 404, resMissing.status)

  // GET 200 with script dest, headers, weak ETag, exact body
  const resGet = await dispatchBundle(
    h.bundleRoute,
    fakeRequest({ url: BUNDLE_ROUTE_PREFIX + 'shiki.js?v=1', headers: { 'sec-fetch-dest': 'script' } }),
  )
  check('bundle-get-200', resGet.status === 200, resGet.status)
  check(
    'bundle-get-content-type',
    resGet.headers['content-type'] === 'application/javascript; charset=utf-8',
    resGet.headers,
  )
  check('bundle-get-nosniff', resGet.headers['x-content-type-options'] === 'nosniff', resGet.headers)
  check('bundle-get-cache-control', resGet.headers['cache-control'] === 'no-cache', resGet.headers)
  check('bundle-get-weak-etag', /^W\/"\d+-\d+"$/.test(String(resGet.headers.etag || '')), resGet.headers.etag)
  check('bundle-get-body-exact', resGet.body === shikiBody, resGet.body.length)

  // Conditional GET with If-None-Match -> 304 empty body
  const res304 = await dispatchBundle(h.bundleRoute, fakeRequest({ headers: { 'if-none-match': resGet.headers.etag } }))
  check('bundle-etag-304', res304.status === 304 && res304.body === '', { status: res304.status, body: res304.body })

  // HEAD returns 200 with exact content-length & etag, empty body
  const resHead = await dispatchBundle(h.bundleRoute, fakeRequest({ method: 'HEAD' }))
  check('bundle-head-200', resHead.status === 200, resHead.status)
  check(
    'bundle-head-headers-no-body',
    resHead.headers['content-length'] === String(Buffer.byteLength(shikiBody)) &&
      resHead.headers.etag === resGet.headers.etag &&
      resHead.body === '',
    { headers: resHead.headers, body: resHead.body },
  )

  h.dispose()
  check('bundle-route-disposed', h.routes.length === 0, h.routes.length)
} finally {
  await rm(tmpDir, { recursive: true, force: true })
}

// --- Built chunk artifact & CSS split assertions (Tasks 3 & 4) --------------
{
  const mainFile = path.join(pkgRoot, 'client.js')
  for (const name of CHUNK_NAMES) {
    const chunkFile = path.join(pkgRoot, `client-${name}.js`)
    check('artifact-chunk-exists:' + name, fs.existsSync(chunkFile))
    if (fs.existsSync(chunkFile)) {
      const txt = await readFile(chunkFile, 'utf8')
      check(
        'artifact-chunk-registers-global:' + name,
        txt.includes(`__fmChunks__[${JSON.stringify(name)}]`) || txt.includes(`__fmChunks__['${name}']`),
      )
    }
  }
  if (fs.existsSync(mainFile)) {
    const stat = fs.statSync(mainFile)
    const mainTxt = await readFile(mainFile, 'utf8')
    check('artifact-main-under-2100kb', stat.size <= 2100 * 1024, Math.round(stat.size / 1024) + ' KB')
    check('artifact-main-no-katex-parser', !mainTxt.includes('KaTeX parse error'))
    check('artifact-main-no-shiki-onig', !mainTxt.includes('source.tsx') && !mainTxt.includes('onig.wasm'))
  }

  // Split CSS modules compose back into SHARED_CSS and keep Gazette perf invariants
  check(
    'styles-split-nonempty',
    CORE_SHARED_CSS.length > 5000 &&
      PRISM_CSS.length > 10000 &&
      TOASTER_CSS.length > 10000 &&
      SUPERVISOR_CSS.length > 10000,
    {
      core: CORE_SHARED_CSS.length,
      prism: PRISM_CSS.length,
      toaster: TOASTER_CSS.length,
      supervisor: SUPERVISOR_CSS.length,
    },
  )
  check(
    'styles-barrel-includes-all-subsystems',
    SHARED_CSS.includes(PRISM_CSS.slice(0, 80)) &&
      DESKTOP_CSS.includes(TOASTER_CSS.slice(0, 80)) &&
      DESKTOP_CSS.includes(SUPERVISOR_CSS.slice(0, 80)),
  )
  const gazetteMatches = PRISM_CSS.match(/\.gazette-[^{}]*\{[^}]*\}/g) || []
  check(
    'styles-prism-gazette-no-backdrop-or-content-visibility',
    gazetteMatches.length > 0 && gazetteMatches.every((rule) => !/backdrop-filter|content-visibility/i.test(rule)),
    gazetteMatches.filter((r) => /backdrop-filter|content-visibility/i.test(r)).slice(0, 3),
  )

  // LazyChunkShell renders loading, error+retry, and ready transitions
  const h = (type, props, ...children) => ({ type, props: props || {}, children: children.flat() })
  let stateVal = null
  const effects = []
  let hookIdx = 0
  const states = []
  const prevDepsArr = []
  const fakeReact = {
    useState(init) {
      const idx = hookIdx++
      if (!(idx in states)) states[idx] = typeof init === 'function' ? init() : init
      return [
        states[idx],
        (next) => {
          states[idx] = typeof next === 'function' ? next(states[idx]) : next
        },
      ]
    },
    useEffect(fn, deps) {
      const idx = hookIdx++
      const prev = prevDepsArr[idx]
      const changed = !prev || !deps || deps.length !== prev.length || deps.some((d, i) => d !== prev[i])
      if (changed) {
        prevDepsArr[idx] = deps ? deps.slice() : null
        effects.push(fn)
      }
    },
  }
  let attempts = 0
  let loaded = null
  const mountedStyles = []
  const shell = createLazyChunkShell({
    h,
    React: fakeReact,
    chunkLoader: {
      getLoaded: () => loaded,
      loadChunk: async () => {
        attempts += 1
        if (attempts === 1) throw new Error('chunk 503')
        loaded = { ok: true, PRISM_CSS: '.fm-prism-test{}' }
        return loaded
      },
    },
    mountChunkStyle: (name, css) => mountedStyles.push({ name, css }),
  })
  const renderUse = () => {
    hookIdx = 0
    effects.length = 0
    stateVal = shell.useChunk('prism', { enabled: true, cssKey: 'PRISM_CSS' })
    for (const fn of effects) fn()
    return stateVal
  }
  renderUse()
  await new Promise((r) => setTimeout(r, 10))
  const afterFail = renderUse()
  check(
    'lazy-shell-error-after-failure',
    afterFail.status === 'error' && afterFail.error.includes('chunk 503'),
    afterFail,
  )
  const errNode = shell.ErrorCard({ label: '棱镜', error: afterFail.error, onRetry: afterFail.retry })
  check('lazy-shell-error-card-has-retry', JSON.stringify(errNode).includes('重试'))
  afterFail.retry()
  renderUse()
  await new Promise((r) => setTimeout(r, 10))
  const afterRetry = renderUse()
  check(
    'lazy-shell-recovers-after-retry',
    afterRetry.status === 'ready' && afterRetry.mod && afterRetry.mod.ok === true,
    afterRetry,
  )
  check('lazy-shell-mounts-chunk-css', mountedStyles.length === 1 && mountedStyles[0].name === 'prism', mountedStyles)
}

// 9. Review Fix #4 & #5: Eager CSS rules live directly in styles-core.js (not masked by barrel styles.js)
{
  check('core-shared-css-has-fm-spin-keyframes', CORE_SHARED_CSS.includes('@keyframes fm-spin'))
  check(
    'core-shared-css-has-prism-spectrum-tab',
    CORE_SHARED_CSS.includes('.prism-spectrum-tab{') && CORE_SHARED_CSS.includes('.prism-spectrum-tab.active{'),
  )
  check(
    'core-desktop-css-has-toaster-led-rules',
    CORE_DESKTOP_CSS.includes('.fm-toaster-led{') &&
      CORE_DESKTOP_CSS.includes('@keyframes fm-toaster-led-fast') &&
      CORE_DESKTOP_CSS.includes('@keyframes fm-toaster-led-pulse'),
  )
  check('prism-css-no-duplicate-spectrum-tab', !PRISM_CSS.includes('.prism-spectrum-tab{'))
  check('toaster-css-no-duplicate-led-rule', !TOASTER_CSS.includes('.fm-toaster-led{'))

  // Review Fix #1: app.js mountChunkStyle updates existing node + ensureReal* rebuilds on new mod identity
  const appSrc = fs.readFileSync(path.join(pkgRoot, 'src', 'app.js'), 'utf8')
  check(
    'app-mountChunkStyle-updates-existing-style-node',
    appSrc.includes('chunkStyleNodes.get(name)') && appSrc.includes('textContent = String(css)'),
  )
  check(
    'app-ensureReal-singletons-keyed-on-mod-identity',
    appSrc.includes('realToasterMod === mod') &&
      appSrc.includes('realPrismMod === mod') &&
      appSrc.includes('realWorkspaceManagerMod === mod'),
  )
}

if (failures.length > 0) {
  console.error('bundle-route unit: ' + failures.length + ' failed')
  for (const failure of failures) console.error('  FAIL ' + failure)
  process.exit(1)
}
console.log('bundle-route unit: ' + passed + ' checks passed')

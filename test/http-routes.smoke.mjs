/**
 * Module test for the extracted HTTP boundary: `lib/http-routes.js`.
 *
 * No DSH runtime, no profile and no listening server: the routes are registered
 * on a fake Host context, then driven with fake Node `req`/`res` objects. The
 * streamed GET body is not exercised here (it would need a real socket); the
 * route's HEAD/status/header paths and the pure range parser are.
 */
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  createHttpRoutes,
  parseByteRange,
  RPC_ROUTE,
  PDF_ROUTE,
  WALLPAPER_ROUTE,
  UPLOAD_ROUTE,
  HELD_BLOB_ROUTE,
  SESSION_UPLOAD_ROUTE,
  BUNDLE_ROUTE_PREFIX,
  CHUNK_NAMES,
} from '../lib/http-routes.js'

let passed = 0
const failures = []
function check(name, condition, detail) {
  if (condition) {
    passed += 1
    return
  }
  failures.push(name + (detail === undefined ? '' : ' — ' + JSON.stringify(detail)))
}

const PDF_BYTES = Buffer.from('%PDF-1.4\n', 'utf8')

async function rejectsWith(promise, expected) {
  try {
    await promise
  } catch (error) {
    return error.code === expected.code && error.message === expected.message
  }
  return false
}

async function rejectsCode(promise, expectedCode) {
  try {
    await promise
  } catch (error) {
    return error.code === expectedCode
  }
  return false
}

// --- parseByteRange: the single-range contract the PDF viewer relies on ------

{
  const full = parseByteRange(100, undefined)
  check('range-none-full', full.status === 200 && full.start === 0 && full.end === 99, full)

  const blank = parseByteRange(100, '')
  check('range-empty-header-full', blank.status === 200 && blank.start === 0 && blank.end === 99, blank)

  const normal = parseByteRange(100, 'bytes=10-19')
  check('range-normal', normal.status === 206 && normal.start === 10 && normal.end === 19, normal)

  const openEnded = parseByteRange(100, 'bytes=90-')
  check('range-open-ended', openEnded.status === 206 && openEnded.start === 90 && openEnded.end === 99, openEnded)

  const clampEnd = parseByteRange(100, 'bytes=90-200')
  check('range-end-clamped', clampEnd.status === 206 && clampEnd.start === 90 && clampEnd.end === 99, clampEnd)

  const suffix = parseByteRange(100, 'bytes=-10')
  check('range-suffix', suffix.status === 206 && suffix.start === 90 && suffix.end === 99, suffix)

  const bigSuffix = parseByteRange(100, 'bytes=-500')
  check('range-suffix-clamped', bigSuffix.status === 206 && bigSuffix.start === 0 && bigSuffix.end === 99, bigSuffix)

  const emptySuffix = parseByteRange(100, 'bytes=-')
  check('range-empty-suffix-416', emptySuffix.status === 416, emptySuffix)

  const pastEnd = parseByteRange(100, 'bytes=200-300')
  // The existing route clamps an out-of-range start to the last byte instead of
  // rejecting it; the extractor must keep that behavior, not "fix" it.
  check('range-start-past-end-clamped', pastEnd.status === 206 && pastEnd.start === 99 && pastEnd.end === 99, pastEnd)

  const suffixZero = parseByteRange(100, 'bytes=-0')
  check('range-zero-suffix-416', suffixZero.status === 416, suffixZero)

  const reversed = parseByteRange(100, 'bytes=30-10')
  check('range-start-gt-end-416', reversed.status === 416, reversed)

  const zero = parseByteRange(0, undefined)
  check('range-zero-size-200-empty-slice', zero.status === 200 && zero.start === 0 && zero.end === -1, zero)
  check('range-zero-size-with-range-416', parseByteRange(0, 'bytes=0-0').status === 416)

  const malformed = parseByteRange(100, 'items=0-1')
  check(
    'range-malformed-header-full',
    malformed.status === 200 && malformed.start === 0 && malformed.end === 99,
    malformed,
  )

  const padded = parseByteRange(100, '  bytes=5-9  ')
  check('range-header-trimmed', padded.status === 206 && padded.start === 5 && padded.end === 9, padded)
}

// --- shared helpers: response writing + body reading + PDF path validation ---

const logs = []
const http = createHttpRoutes({ appendLog: (record) => logs.push(record), handle: async () => null })

{
  const res = fakeResponse()
  http.sendJson(res, 200, { ok: true, value: 7 })
  check('sendJson-status', res.status === 200)
  check('sendJson-content-type', res.headers['content-type'] === 'application/json; charset=utf-8', res.headers)
  check('sendJson-cache-control', res.headers['cache-control'] === 'no-store', res.headers)
  check('sendJson-body', res.body === '{"ok":true,"value":7}', res.body)
}

{
  const res = fakeResponse()
  http.sendStatus(res, 416)
  check('sendStatus-status', res.status === 416)
  check('sendStatus-content-type', res.headers['content-type'] === 'text/plain; charset=utf-8', res.headers)
  check('sendStatus-cache-control', res.headers['cache-control'] === 'no-store', res.headers)
  check('sendStatus-body', res.body === '416', res.body)
}

{
  const failing = {
    writeHead() {
      throw new Error('socket gone')
    },
    end() {},
  }
  logs.length = 0
  http.sendJson(failing, 200, { ok: true })
  http.sendStatus(failing, 500)
  check(
    'send-failure-is-logged-not-thrown',
    logs.length === 2 && logs.every((entry) => entry.event === 'send-error'),
    logs,
  )
  check('send-failure-keeps-message', logs[0].message === 'socket gone', logs[0])
}

{
  const req = fakeRequest({ chunks: ['{"action":', '"ping"}'] })
  const raw = await http.readBody(req)
  check('readBody-concatenates-chunks', raw === '{"action":"ping"}', raw)
}

const base = await mkdtemp(path.join(os.tmpdir(), 'fm-http-routes-'))
try {
  const pdfPath = path.join(base, 'sample.pdf')
  await writeFile(pdfPath, PDF_BYTES)
  await mkdir(path.join(base, 'directory.pdf'))

  check('pdf-path-empty', await rejectsWith(http.resolvePdfPath(''), { code: 'EBADREQ', message: '缺少 path' }))
  check(
    'pdf-path-relative',
    await rejectsWith(http.resolvePdfPath('notes.pdf'), { code: 'EBADREQ', message: '只接受绝对路径' }),
  )
  check(
    'pdf-path-nul',
    await rejectsWith(http.resolvePdfPath('C:\\a\0.pdf'), { code: 'EBADREQ', message: '路径含空字节' }),
  )
  check(
    'pdf-path-not-pdf',
    await rejectsWith(http.resolvePdfPath(path.join(base, 'notes.txt')), { code: 'EBADREQ', message: '只允许 PDF' }),
  )
  check('pdf-path-missing', await rejectsCode(http.resolvePdfPath(path.join(base, 'missing.pdf')), 'ENOENT'))
  check(
    'pdf-path-directory',
    await rejectsWith(http.resolvePdfPath(path.join(base, 'directory.pdf')), { code: 'EBADREQ', message: '不是文件' }),
  )

  const resolved = await http.resolvePdfPath(pdfPath)
  check('pdf-path-normal-file', resolved.file === pdfPath && resolved.size === PDF_BYTES.length, resolved)
} finally {
  await rm(base, { recursive: true, force: true })
}

// --- RPC route: status codes, auth wording and dispatch envelope ------------

function fakeResponse() {
  return {
    status: undefined,
    headers: undefined,
    body: undefined,
    writeHead(status, headers) {
      this.status = status
      this.headers = headers
    },
    end(body) {
      this.body = body
    },
    destroy() {
      this.destroyed = true
    },
  }
}

function fakeRequest({ method = 'POST', url = RPC_ROUTE, headers = {}, chunks = [] } = {}) {
  return {
    method,
    url,
    headers,
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield Buffer.from(chunk)
    },
  }
}

function makeHarness({
  connection,
  handle,
  resolveWallpaper,
  saveHeldBlob,
  resolveHeldBlob,
  uploadSessionStream,
} = {}) {
  const harnessLogs = []
  const handleCalls = []
  const routes = []
  const routeHandler =
    handle ||
    (async (action, payload) => {
      handleCalls.push({ action, payload })
      return { echo: action }
    })
  const router = createHttpRoutes({
    appendLog: (record) => harnessLogs.push(record),
    handle: routeHandler,
    resolveWallpaper,
    saveHeldBlob,
    resolveHeldBlob,
    uploadSessionStream,
  })
  const ctx = {
    get(name) {
      return name === 'connection' ? connection : undefined
    },
    webServer: {
      register(route) {
        routes.push(route)
        return () => {
          const index = routes.indexOf(route)
          if (index >= 0) routes.splice(index, 1)
        }
      },
    },
  }
  const dispose = router.register(ctx)
  return {
    router,
    logs: harnessLogs,
    handleCalls,
    routes,
    dispose,
    rpcRoute: routes.find((route) => route.path === RPC_ROUTE),
    pdfRoute: routes.find((route) => route.path === PDF_ROUTE),
    wallpaperRoute: routes.find((route) => route.path === WALLPAPER_ROUTE),
    uploadRoute: routes.find((route) => route.path === UPLOAD_ROUTE),
    heldBlobRoute: routes.find((route) => route.path === HELD_BLOB_ROUTE),
    sessionUploadRoute: routes.find((route) => route.path === SESSION_UPLOAD_ROUTE),
  }
}

const OWNER_PEER = { principal: { kind: 'owner' } }
const VIEWER_PEER = { principal: { kind: 'viewer' } }

async function callRpc(harness, request, peer = OWNER_PEER) {
  const res = fakeResponse()
  await harness.rpcRoute.handler(request, res, peer)
  return res
}

{
  const harness = makeHarness()
  const exactRoutes = harness.routes.filter((route) => route.kind === 'exact')
  const expectedBundlePaths = CHUNK_NAMES.map((name) => BUNDLE_ROUTE_PREFIX + name + '.js')
  check(
    'rpc-registers-exact-routes-including-all-chunks',
    harness.routes.length === 6 + CHUNK_NAMES.length &&
      exactRoutes.length === 6 + CHUNK_NAMES.length &&
      expectedBundlePaths.every((p) => exactRoutes.some((r) => r.path === p)),
    harness.routes.map((route) => [route.kind, route.path]),
  )
  check('rpc-registers-pdf-path', harness.pdfRoute !== undefined)
  check('rpc-registers-wallpaper-path', harness.wallpaperRoute !== undefined)
  check('rpc-registers-upload-path', harness.uploadRoute !== undefined)
  check('rpc-registers-held-blob-path', harness.heldBlobRoute !== undefined)
  check('rpc-registers-session-upload-path', harness.sessionUploadRoute !== undefined)
  harness.dispose()
  check('dispose-unregisters-all-routes', harness.routes.length === 0, harness.routes.length)

  const fresh = makeHarness()
  const res = await callRpc(fresh, fakeRequest({ method: 'GET' }))
  check('rpc-405-status', res.status === 405)
  check('rpc-405-body', res.body === '{"ok":false,"error":"method not allowed"}', res.body)
  check('rpc-405-handler-not-called', fresh.handleCalls.length === 0)
}

{
  const harness = makeHarness()
  const res = await callRpc(harness, fakeRequest({ headers: { origin: 'https://evil.example' } }), VIEWER_PEER)
  check('rpc-auth-rejection-status', res.status === 403)
  check('rpc-auth-rejection-body', res.body === '{"ok":false,"error":"unauthorized"}', res.body)
  check(
    'rpc-auth-rejection-logged',
    harness.logs.length === 1 &&
      harness.logs[0].event === 'rpc-rejected' &&
      harness.logs[0].status === 403 &&
      harness.logs[0].origin === 'https://evil.example',
    harness.logs,
  )

  // The rejection check runs before the method gate: a GET is rejected too.
  const rejectedGet = await callRpc(harness, fakeRequest({ method: 'GET' }), VIEWER_PEER)
  check('rpc-auth-rejection-precedes-method', rejectedGet.status === 403)
}

{
  const harness = makeHarness()
  const badJson = await callRpc(harness, fakeRequest({ chunks: ['{"action":'] }))
  check('rpc-bad-json-status', badJson.status === 400)
  check('rpc-bad-json-body', badJson.body === '{"ok":false,"error":"bad json"}', badJson.body)

  const badBody = await callRpc(harness, fakeRequest({ chunks: ['42'] }))
  check('rpc-bad-body-status', badBody.status === 400)
  check('rpc-bad-body-body', badBody.body === '{"ok":false,"error":"bad body"}', badBody.body)
  check('rpc-bad-body-handler-not-called', harness.handleCalls.length === 0)
}

{
  const harness = makeHarness()
  const res = await callRpc(harness, fakeRequest({ chunks: ['{"action":"ping","payload":{"x":1}}'] }))
  check('rpc-success-status', res.status === 200)
  check('rpc-success-body', res.body === '{"ok":true,"value":{"echo":"ping"}}', res.body)
  check(
    'rpc-success-dispatches',
    harness.handleCalls.length === 1 &&
      harness.handleCalls[0].action === 'ping' &&
      harness.handleCalls[0].payload.x === 1,
    harness.handleCalls,
  )
}

{
  const harness = makeHarness({
    handle: async () => {
      throw new Error('boom')
    },
  })
  const res = await callRpc(harness, fakeRequest({ chunks: ['{"action":"explode"}'] }))
  check('rpc-handler-error-status-200', res.status === 200)
  check('rpc-handler-error-body', res.body === '{"ok":false,"error":"boom"}', res.body)
  check(
    'rpc-handler-error-logged',
    harness.logs.length === 1 && harness.logs[0].event === 'rpc-error' && harness.logs[0].message === 'boom',
    harness.logs,
  )
}

// --- PDF route: method/destination/auth gates and HEAD headers -------------

async function withPdfFixture(run) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fm-http-pdf-'))
  try {
    const file = path.join(dir, 'doc.pdf')
    await writeFile(file, PDF_BYTES)
    return await run(file)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

async function callPdf(harness, request, peer = OWNER_PEER) {
  const res = fakeResponse()
  await harness.pdfRoute.handler(request, res, peer)
  return res
}

await withPdfFixture(async (file) => {
  const harness = makeHarness()

  const wrongMethod = await callPdf(harness, fakeRequest({ method: 'POST', url: PDF_ROUTE }))
  check('pdf-405-status', wrongMethod.status === 405)
  check('pdf-405-body', wrongMethod.body === '405', wrongMethod.body)

  const wrongDestination = await callPdf(
    harness,
    fakeRequest({
      method: 'HEAD',
      url: PDF_ROUTE + '?path=' + encodeURIComponent(file),
      headers: { 'sec-fetch-dest': 'image' },
    }),
  )
  check('pdf-destination-403', wrongDestination.status === 403)

  const missingPath = await callPdf(harness, fakeRequest({ method: 'HEAD', url: PDF_ROUTE }))
  check('pdf-missing-path-400', missingPath.status === 400)
  check(
    'pdf-missing-path-logged',
    harness.logs.some((entry) => entry.event === 'pdf-route-error' && entry.message === '缺少 path'),
    harness.logs,
  )

  const head = await callPdf(
    harness,
    fakeRequest({
      method: 'HEAD',
      url: PDF_ROUTE + '?path=' + encodeURIComponent(file),
      headers: {},
    }),
  )
  check('pdf-head-status-200', head.status === 200)
  check('pdf-head-content-type', head.headers['content-type'] === 'application/pdf', head.headers)
  check('pdf-head-content-length', head.headers['content-length'] === String(PDF_BYTES.length), head.headers)
  check('pdf-head-accept-ranges', head.headers['accept-ranges'] === 'bytes', head.headers)
  check(
    'pdf-head-disposition-inline',
    head.headers['content-disposition'] === "inline; filename*=UTF-8''doc.pdf",
    head.headers['content-disposition'],
  )
  check('pdf-head-nosniff', head.headers['x-content-type-options'] === 'nosniff', head.headers)
  check('pdf-head-cache-control', head.headers['cache-control'] === 'no-store', head.headers)
  check(
    'pdf-head-csp',
    head.headers['content-security-policy'] === "default-src 'none'; object-src 'none'; frame-ancestors 'self'",
    head.headers['content-security-policy'],
  )
  check('pdf-head-no-content-range', head.headers['content-range'] === undefined)
  check('pdf-head-no-body', head.body === undefined, head.body)

  const ranged = await callPdf(
    harness,
    fakeRequest({
      method: 'HEAD',
      url: PDF_ROUTE + '?path=' + encodeURIComponent(file),
      headers: { range: 'bytes=2-4' },
    }),
  )
  check('pdf-head-range-status-206', ranged.status === 206)
  check(
    'pdf-head-range-content-range',
    ranged.headers['content-range'] === 'bytes 2-4/' + PDF_BYTES.length,
    ranged.headers,
  )
  check('pdf-head-range-content-length', ranged.headers['content-length'] === '3', ranged.headers)

  const unsatisfiable = await callPdf(
    harness,
    fakeRequest({
      method: 'HEAD',
      url: PDF_ROUTE + '?path=' + encodeURIComponent(file),
      headers: { range: 'bytes=5-2' },
    }),
  )
  check('pdf-head-range-416', unsatisfiable.status === 416)
  check('pdf-head-range-416-body', unsatisfiable.body === '416', unsatisfiable.body)
})

{
  const harness = makeHarness()
  const res = await callPdf(harness, fakeRequest({ method: 'HEAD', url: PDF_ROUTE }), null)
  check('pdf-auth-rejection-status', res.status === 401)
  check('pdf-auth-rejection-body', res.body === '401', res.body)
  check(
    'pdf-auth-rejection-logged',
    harness.logs.length === 1 && harness.logs[0].event === 'pdf-route-rejected' && harness.logs[0].status === 401,
    harness.logs,
  )
}

// --- Wallpaper route: auth, method, destination, HEAD headers --------------

{
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fm-http-wall-'))
  try {
    const file = path.join(dir, 'wp-1.png')
    await writeFile(file, pngBytes)
    const harness = makeHarness({
      resolveWallpaper: async (id) => {
        if (id === 'wp-1') return { id, file, mime: 'image/png', size: pngBytes.length, name: 'bg.png' }
        if (id === 'missing') throw Object.assign(new Error('not found'), { code: 'ENOENT' })
        throw Object.assign(new Error('bad id'), { code: 'EBADREQ' })
      },
    })
    const callWall = async (request, peer = OWNER_PEER) => {
      const res = fakeResponse()
      await harness.wallpaperRoute.handler(request, res, peer)
      return res
    }
    check('wall-405-post', (await callWall(fakeRequest({ method: 'POST', url: WALLPAPER_ROUTE }))).status === 405)
    check(
      'wall-403-bad-dest',
      (
        await callWall(
          fakeRequest({
            method: 'HEAD',
            url: WALLPAPER_ROUTE + '?id=wp-1',
            headers: { 'sec-fetch-dest': 'script' },
          }),
        )
      ).status === 403,
    )
    check(
      'wall-404-missing',
      (await callWall(fakeRequest({ method: 'HEAD', url: WALLPAPER_ROUTE + '?id=missing' }))).status === 404,
    )
    check(
      'wall-400-bad-id',
      (await callWall(fakeRequest({ method: 'HEAD', url: WALLPAPER_ROUTE + '?id=bad' }))).status === 400,
    )
    const okHead = await callWall(
      fakeRequest({
        method: 'HEAD',
        url: WALLPAPER_ROUTE + '?id=wp-1',
        headers: { 'sec-fetch-dest': 'image' },
      }),
    )
    check('wall-head-200', okHead.status === 200)
    check('wall-head-mime', okHead.headers['content-type'] === 'image/png', okHead.headers)
    check('wall-head-length', okHead.headers['content-length'] === String(pngBytes.length), okHead.headers)
    check('wall-head-nosniff', okHead.headers['x-content-type-options'] === 'nosniff', okHead.headers)
    check(
      'wall-head-immutable-cache',
      String(okHead.headers['cache-control'] || '').includes('immutable'),
      okHead.headers,
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }

  const unauthHarness = makeHarness()
  const unauthRes = fakeResponse()
  await unauthHarness.wallpaperRoute.handler(
    fakeRequest({ method: 'HEAD', url: WALLPAPER_ROUTE + '?id=wp-1' }),
    unauthRes,
    VIEWER_PEER,
  )
  check('wall-auth-rejection-403', unauthRes.status === 403)

  const noResolverHarness = makeHarness()
  const noRes = fakeResponse()
  await noResolverHarness.wallpaperRoute.handler(
    fakeRequest({ method: 'HEAD', url: WALLPAPER_ROUTE + '?id=wp-1' }),
    noRes,
    OWNER_PEER,
  )
  check('wall-no-resolver-404', noRes.status === 404)
}

// --- held-blob & session-upload streaming routes ----------------------------

{
  const savedCalls = []
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fm-held-route-'))
  try {
    const imgFile = path.join(dir, 'img.png')
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    await writeFile(imgFile, pngBytes)
    const harness = makeHarness({
      saveHeldBlob: async (opts) => {
        savedCalls.push({ name: opts.name, mediaType: opts.mediaType, kind: opts.kind })
        return { blobId: 'b-1', kind: opts.kind || 'file', name: opts.name, size: 8, fingerprint: 'fp-1' }
      },
      resolveHeldBlob: async (id) => {
        if (id === 'b-1') return { file: imgFile, size: pngBytes.length, mime: 'image/png', kind: 'image' }
        const err = new Error('not found')
        err.code = 'ENOENT'
        throw err
      },
      uploadSessionStream: async (opts) => ({
        receiptId: 'rcpt-stream-1',
        sessionId: opts.sessionId,
        kind: opts.kind || 'file',
      }),
    })
    const callHeld = async (req, peer = OWNER_PEER) => {
      const res = fakeResponse()
      await harness.heldBlobRoute.handler(req, res, peer)
      return res
    }
    const callUpload = async (req, peer = OWNER_PEER) => {
      const res = fakeResponse()
      await harness.sessionUploadRoute.handler(req, res, peer)
      return res
    }

    const postRes = await callHeld(
      fakeRequest({
        method: 'POST',
        url: HELD_BLOB_ROUTE + '?name=shot.png&mediaType=image%2Fpng&kind=image',
        chunks: [pngBytes],
      }),
    )
    check('held-blob-post-200', postRes.status === 200)
    check('held-blob-post-body', JSON.parse(postRes.body).value.blobId === 'b-1', postRes.body)
    check('held-blob-post-params', savedCalls.length === 1 && savedCalls[0].name === 'shot.png')

    const headImg = await callHeld(
      fakeRequest({
        method: 'HEAD',
        url: HELD_BLOB_ROUTE + '?id=b-1',
        headers: { 'sec-fetch-dest': 'image' },
      }),
    )
    check('held-blob-head-image-200', headImg.status === 200)
    check('held-blob-head-mime', headImg.headers['content-type'] === 'image/png', headImg.headers)
    check('held-blob-head-nosniff', headImg.headers['x-content-type-options'] === 'nosniff')
    check('held-blob-head-csp', headImg.headers['content-security-policy'] === "default-src 'none'")

    const headFetch = await callHeld(
      fakeRequest({
        method: 'HEAD',
        url: HELD_BLOB_ROUTE + '?id=b-1',
        headers: { 'sec-fetch-dest': 'empty' },
      }),
    )
    check('held-blob-head-empty-dest-200', headFetch.status === 200)

    const headBlocked = await callHeld(
      fakeRequest({
        method: 'HEAD',
        url: HELD_BLOB_ROUTE + '?id=b-1',
        headers: { 'sec-fetch-dest': 'document' },
      }),
    )
    check('held-blob-dest-document-403', headBlocked.status === 403)

    const headMissing = await callHeld(fakeRequest({ method: 'HEAD', url: HELD_BLOB_ROUTE + '?id=missing' }))
    check('held-blob-missing-404', headMissing.status === 404)

    const putMethod = await callHeld(fakeRequest({ method: 'PUT', url: HELD_BLOB_ROUTE }))
    check('held-blob-405', putMethod.status === 405)

    // Session streaming upload route
    const upOk = await callUpload(
      fakeRequest({
        method: 'POST',
        url: SESSION_UPLOAD_ROUTE + '?sessionId=sess-1&name=big.bin&kind=file',
        chunks: [Buffer.from('abc')],
      }),
    )
    check('session-upload-post-200', upOk.status === 200)
    check('session-upload-receipt', JSON.parse(upOk.body).value.receiptId === 'rcpt-stream-1', upOk.body)

    const upNoSid = await callUpload(
      fakeRequest({ method: 'POST', url: SESSION_UPLOAD_ROUTE + '?name=big.bin&kind=file' }),
    )
    check('session-upload-missing-sid-400', upNoSid.status === 400)

    const upGet = await callUpload(fakeRequest({ method: 'GET', url: SESSION_UPLOAD_ROUTE + '?sessionId=sess-1' }))
    check('session-upload-405', upGet.status === 405)

    const unauthHeld = makeHarness()
    const unauthPost = fakeResponse()
    await unauthHeld.heldBlobRoute.handler(
      fakeRequest({ method: 'POST', url: HELD_BLOB_ROUTE }),
      unauthPost,
      VIEWER_PEER,
    )
    check('held-blob-auth-403', unauthPost.status === 403)
    const unauthUp = fakeResponse()
    await unauthHeld.sessionUploadRoute.handler(
      fakeRequest({ method: 'POST', url: SESSION_UPLOAD_ROUTE }),
      unauthUp,
      VIEWER_PEER,
    )
    check('session-upload-auth-403', unauthUp.status === 403)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

// --- summary ----------------------------------------------------------------

if (failures.length > 0) {
  console.error('http routes smoke: ' + failures.length + ' failed')
  for (const failure of failures) console.error('  FAIL ' + failure)
  process.exit(1)
}
console.log('http routes smoke: ' + passed + ' checks passed')

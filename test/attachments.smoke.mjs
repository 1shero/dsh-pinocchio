/**
 * Attachment state, limits, prompt payload and failure smoke test — run with
 * `node test/attachments.smoke.mjs`.
 *
 * The state module is pure; the composer is exercised with a fake Host bridge so
 * the exact `sessionUploadImage` → `sessionPrompt` sequence and the real content
 * blocks can be asserted without React, Playwright or a live Host.
 */
import { strict as assert } from 'node:assert'
import {
  ATTACHMENT_STATUS_LABELS,
  CLIENT_IMAGE_LIMITS,
  DEFAULT_IMAGE_LIMITS,
  addCandidates,
  applyUploadResult,
  attachmentView,
  buildPromptContent,
  bytesToBase64,
  describeAttachmentError,
  formatBytes,
  inferMediaType,
  markAttachmentError,
  markUploadedErrors,
  normalizeMediaType,
  readAttachmentFile,
  removeById,
  removeByIds,
  resolveLimits,
  setAttachmentStatus,
  validateCandidate,
} from '../src/ai/attachments.js'
import { createComposer } from '../src/ai/composer.js'

let checks = 0
function ok(label, value) {
  checks += 1
  if (!value) throw new Error('FAILED: ' + label)
  console.log('  ok  ' + label)
}
function eq(label, actual, expected) {
  try {
    assert.deepEqual(actual, expected)
  } catch (error) {
    throw new Error('FAILED: ' + label + '\n' + error.message)
  }
  checks += 1
  console.log('  ok  ' + label)
}

/* --------------------------------------------------------------------- */
/* pure limits / encoding                                                */
/* --------------------------------------------------------------------- */

eq('client caps bound the default limits', resolveLimits(null).maxImageBytes, CLIENT_IMAGE_LIMITS.maxImageBytes)
eq('default limits accept the four Host image types', resolveLimits(null).mediaTypes, [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
])
eq(
  'smaller Host limits win',
  resolveLimits({
    maxImageBytes: 1024,
    maxImagesPerMessage: 2,
    maxMessageImageBytes: 2048,
    mediaTypes: ['image/png'],
  }),
  {
    maxImageBytes: 1024,
    maxImagesPerMessage: 2,
    maxMessageImageBytes: 2048,
    maxImagePixels: CLIENT_IMAGE_LIMITS.maxImagePixels,
    maxImageDimension: CLIENT_IMAGE_LIMITS.maxImageDimension,
    mediaTypes: ['image/png'],
  },
)
const hugeHost = resolveLimits({
  maxImageBytes: 50 * 1024 * 1024,
  maxImagesPerMessage: 20,
  maxMessageImageBytes: 200 * 1024 * 1024,
})
eq('larger Host limits stay under the client memory cap', hugeHost.maxImageBytes, CLIENT_IMAGE_LIMITS.maxImageBytes)
eq('client image count caps the Host count', hugeHost.maxImagesPerMessage, CLIENT_IMAGE_LIMITS.maxImagesPerMessage)
eq('empty Host media list keeps the client types', resolveLimits({ mediaTypes: [] }).mediaTypes, [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
])
eq('Host media list narrows the accepted types', resolveLimits({ mediaTypes: ['image/png', 'image/bmp'] }).mediaTypes, [
  'image/png',
])
eq(
  'default image limits carry the client caps',
  DEFAULT_IMAGE_LIMITS.maxMessageImageBytes,
  CLIENT_IMAGE_LIMITS.maxMessageImageBytes,
)
eq('asset labels are stable', ATTACHMENT_STATUS_LABELS.uploaded, '已上传')

eq('normalizeMediaType maps the loose JPEG spelling', normalizeMediaType('image/jpg'), 'image/jpeg')
eq('inferMediaType keeps a declared type', inferMediaType('x.bin', 'image/webp'), 'image/webp')
eq('inferMediaType falls back to the extension', inferMediaType('x.PNG', ''), 'image/png')
eq('inferMediaType handles jpeg', inferMediaType('x.jpeg', ''), 'image/jpeg')
eq('unknown extensions stay unknown', inferMediaType('x.txt', ''), '')

eq('formatBytes shows bytes', formatBytes(512), '512 B')
eq('formatBytes shows kilobytes', formatBytes(2048), '2.0 KB')
eq('formatBytes shows megabytes', formatBytes(2 * 1024 * 1024), '2.0 MB')

const encoded = bytesToBase64(Uint8Array.from([0x89, 0x50, 0x4e, 0x47]))
eq('bytesToBase64 is canonical', encoded, 'iVBORw==')

function imageFile(name, bytes, type = 'image/png', lastModified = 123) {
  const data = Uint8Array.from(bytes)
  return {
    name,
    type,
    size: data.byteLength,
    lastModified,
    async arrayBuffer() {
      return data.slice().buffer
    },
  }
}

const readCandidate = await readAttachmentFile(imageFile('shot.png', [1, 2, 3, 4]))
eq('readAttachmentFile keeps the file name', readCandidate.name, 'shot.png')
eq('readAttachmentFile uses the declared type', readCandidate.mediaType, 'image/png')
eq('readAttachmentFile measures the real bytes', readCandidate.size, 4)
eq('readAttachmentFile encodes canonical base64', readCandidate.data, 'AQIDBA==')
eq('readAttachmentFile keeps lastModified', readCandidate.lastModified, 123)

const fileCandidate = await readAttachmentFile({
  name: 'notes.txt',
  type: 'text/plain',
  size: 2,
  lastModified: 456,
  async arrayBuffer() {
    return Uint8Array.from([0x68, 0x69]).buffer
  },
})
eq('readAttachmentFile marks a non-image as file', fileCandidate.kind, 'file')
eq('readAttachmentFile keeps the text media type', fileCandidate.mediaType, 'text/plain')
eq('readAttachmentFile encodes file bytes', fileCandidate.data, 'aGk=')
const fileVerdict = validateCandidate(fileCandidate, [], DEFAULT_IMAGE_LIMITS)
eq('a non-image file passes validation', fileVerdict.ok, true)
eq('a file keeps its kind', fileVerdict.candidate.kind, 'file')
const filePayload = buildPromptContent([{ kind: 'file', name: 'notes.txt', receiptId: 'r-file' }], '看看附件')
eq('a file receipt becomes a prompt file block', filePayload.content[1], { type: 'file', receiptId: 'r-file' })
eq('a file prompt keeps its text block', filePayload.content[0].type, 'text')
const extensionCandidate = await readAttachmentFile(imageFile('shot.webp', [9, 8], '', 0))
eq('readAttachmentFile infers a missing type from the name', extensionCandidate.mediaType, 'image/webp')

/* --------------------------------------------------------------------- */
/* pure attachment state                                                 */
/* --------------------------------------------------------------------- */

const stateLimits = resolveLimits({
  maxImageBytes: 1000,
  maxImagesPerMessage: 2,
  maxMessageImageBytes: 1500,
  mediaTypes: ['image/png', 'image/jpeg'],
})
function candidate(name, size, data, mediaType = 'image/png') {
  return { name, size, data, mediaType }
}
const first = candidate('one.png', 600, 'AAAA')
const second = candidate('two.png', 600, 'BBBB')
const third = candidate('three.png', 500, 'CCCC')

const one = validateCandidate(first, [], stateLimits)
ok('a valid candidate passes validation', one.ok === true)
eq('a valid candidate gets a stable fingerprint', one.candidate.fingerprint.length > 0, true)

const added = addCandidates([], [first, second], stateLimits)
eq('two candidates are added', added.list.length, 2)
ok('fully accepted add reports ok', added.ok === true)
eq(
  'entries start ready',
  added.list.map((entry) => entry.status),
  ['ready', 'ready'],
)
eq(
  'entries carry a local id',
  added.list.every((entry) => typeof entry.id === 'string' && entry.id.length > 0),
  true,
)

const duplicate = addCandidates(added.list, [candidate('copy.png', 600, 'AAAA')], stateLimits)
eq('the same bytes are deduplicated', duplicate.list.length, 2)
eq('dedupe reports the reason', duplicate.rejected[0].code, 'DUPLICATE_ATTACHMENT')
ok('dedupe does not report success', duplicate.ok === false)

const tooMany = addCandidates(added.list, [third], stateLimits)
eq('the image-count limit is enforced', tooMany.rejected[0].code, 'TOO_MANY_IMAGES')
eq('a rejected add leaves the list unchanged', tooMany.list.length, 2)

const tooLarge = validateCandidate(candidate('big.png', 1001, 'ZZZZ'), [], stateLimits)
eq('the per-image byte limit is enforced', tooLarge.code, 'IMAGE_TOO_LARGE')
const unsupported = validateCandidate(candidate('photo.bmp', 10, 'ZZZZ', 'image/bmp'), [], stateLimits)
eq('the media type limit is enforced', unsupported.code, 'UNSUPPORTED_TYPE')
const empty = validateCandidate(candidate('empty.png', 0, ''), [], stateLimits)
eq('empty image data is refused', empty.code, 'INVALID_IMAGE_DATA')

const aggregateLimits = resolveLimits({
  maxImageBytes: 1000,
  maxImagesPerMessage: 3,
  maxMessageImageBytes: 1500,
  mediaTypes: ['image/png'],
})
const aggregate = addCandidates([first], [second, third], aggregateLimits)
eq('the aggregate byte limit is enforced', aggregate.rejected[0].code, 'IMAGES_TOO_LARGE')
eq('aggregate rejection keeps the accepted first image', aggregate.list.length, 2)

const removed = removeById(added.list, added.list[0].id)
eq('removeById drops exactly one entry', removed.length, 1)
ok('removeById keeps the same array on a miss', removeById(added.list, 'missing') === added.list)
eq(
  'removeByIds drops several entries',
  removeByIds(
    added.list,
    added.list.map((entry) => entry.id),
  ).length,
  0,
)
ok('removeByIds keeps the same array on an empty id set', removeByIds(added.list, []) === added.list)

const uploaded = applyUploadResult(added.list, added.list[0].id, {
  receiptId: 'receipt-1',
  image: { attachmentId: 'a1' },
})
eq('an accepted upload records its receipt', uploaded[0].receiptId, 'receipt-1')
eq('an accepted upload drops the base64 payload', uploaded[0].data, '')
eq('an accepted upload marks the chip uploaded', uploaded[0].status, 'uploaded')
eq('an accepted upload keeps the durable image ref', uploaded[0].image.attachmentId, 'a1')
ok('an unrelated entry is untouched by an upload result', uploaded[1] === added.list[1])
ok('a receipt-less upload result changes nothing', applyUploadResult(added.list, added.list[0].id, {}) === added.list)

const failed = markAttachmentError(added.list, added.list[1].id, '宿主拒绝')
eq('a failed entry keeps its retryable data', failed[1].data, 'BBBB')
eq('a failed entry carries the reason', failed[1].error, '宿主拒绝')
const promptFailed = markUploadedErrors(uploaded, '模型不支持图片')
eq('prompt-level rejection marks only uploaded entries', promptFailed.map((entry) => entry.status).sort(), [
  'error',
  'ready',
])
eq('uploaded chip keeps its receipt after a prompt rejection', promptFailed[0].receiptId, 'receipt-1')
ok(
  'setAttachmentStatus keeps the list identity on a miss',
  setAttachmentStatus(added.list, 'missing', 'error') === added.list,
)

const view = attachmentView(uploaded)
eq('attachmentView hides base64', Object.prototype.hasOwnProperty.call(view[0], 'data'), false)
eq('attachmentView formats the size', view[0].sizeLabel, '600 B')
eq('attachmentView labels the status', view[0].statusLabel, '已上传')
eq('attachmentView exposes uploaded state', view[0].uploaded, true)

/* --------------------------------------------------------------------- */
/* prompt payload                                                        */
/* --------------------------------------------------------------------- */

eq('text-only content is unchanged', buildPromptContent([], ' hello '), {
  ok: true,
  content: [{ type: 'text', text: 'hello' }],
})
const payload = buildPromptContent([uploaded[0]], 'look')
eq('payload is text followed by real receipt parts', payload, {
  ok: true,
  content: [
    { type: 'text', text: 'look' },
    { type: 'file', receiptId: 'receipt-1' },
  ],
})
const imageOnly = buildPromptContent([uploaded[0]], '   ')
eq('an image-only prompt has no empty text part', imageOnly, {
  ok: true,
  content: [{ type: 'file', receiptId: 'receipt-1' }],
})
const notUploaded = buildPromptContent(added.list, 'look')
eq('an un-uploaded image cannot produce a prompt', notUploaded.code, 'ATTACHMENT_NOT_UPLOADED')
eq('an empty prompt is refused', buildPromptContent([], '').code, 'EMPTY_PROMPT')

eq(
  'model rejection is explained',
  describeAttachmentError('Model "x" does not support image input.'),
  '当前模型不支持图片输入，请切换到支持图片的模型后再发送',
)
eq(
  'stale receipt is explained',
  describeAttachmentError('File was not uploaded for this session.'),
  '图片上传收据已失效（会话可能已经切换），请重新选择图片',
)
eq(
  'unsupported image type is explained',
  describeAttachmentError('Image type image/bmp is not accepted by this deployment.'),
  '宿主不接受这种图片格式（仅 PNG/JPEG/WebP/GIF）',
)
eq('unrelated errors pass through', describeAttachmentError('host down'), 'host down')

/* --------------------------------------------------------------------- */
/* composer: upload then prompt                                          */
/* --------------------------------------------------------------------- */

const HOST_LIMITS = {
  maxImageBytes: 1024 * 1024,
  maxImagesPerMessage: 4,
  maxMessageImageBytes: 4 * 1024 * 1024,
  mediaTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
}

function createHarness(options = {}) {
  const state = {
    windows: [
      {
        id: 'w1',
        path: 'D:\\work',
        input: options.input === undefined ? '' : options.input,
        ai: {
          sessionId: options.sessionId === undefined ? 's1' : options.sessionId,
          busy: false,
          following: options.sessionId !== null,
          cursor: 0,
          conv: null,
          references: [],
          attachments: [],
        },
      },
    ],
  }
  const rpcCalls = []
  const tips = []
  let uploadCount = 0
  const handlers = {
    sessionPrompt: async () => ({ accepted: true }),
    sessionCreate: async () => ({ sessionId: 's-new' }),
    sessionFollow: async () => ({ ok: true }),
    sessionUploadImage: async () => {
      uploadCount += 1
      return { receiptId: 'r' + uploadCount, image: { attachmentId: 'a' + uploadCount } }
    },
    sessionUploadFile: async () => {
      uploadCount += 1
      return { receiptId: 'f' + uploadCount, file: { attachmentId: 'f' + uploadCount } }
    },
  }
  function onRpc(action, handler) {
    handlers[action] = handler
  }
  async function rpc(action, body) {
    rpcCalls.push({ action, body })
    const handler = handlers[action]
    if (!handler) throw new Error('unexpected rpc ' + action)
    return handler(body)
  }
  function windowById(id) {
    return state.windows.find((win) => win.id === id) || null
  }
  function patchWindow(id, next) {
    const index = state.windows.findIndex((win) => win.id === id)
    if (index < 0) return
    state.windows[index] = Object.assign({}, state.windows[index], next)
  }
  function patchWindowAi(id, patchAi) {
    const win = windowById(id)
    if (!win) return
    patchWindow(id, { ai: Object.assign({}, win.ai, patchAi) })
  }
  const polling = {
    started: 0,
    directStarted: 0,
    start() {
      this.started += 1
    },
    startDirect() {
      this.directStarted += 1
    },
    async drain() {},
    async refreshQueue() {
      return null
    },
  }
  const composer = createComposer({
    getState: () => state,
    rpc,
    windowById,
    patchWindow,
    patchWindowAi,
    createConversation: (sessionId) => ({
      sessionId,
      rows: [],
      tools: {},
      live: null,
      cursor: 0,
      seq: 0,
      hasMore: false,
    }),
    polling,
    loadSessions: async () => [],
    loadWorkspaces: async () => [],
    aiOptions: { applyPendingAiOptions: async () => {} },
    ensureWorkspaceFor: async () => 'ws1',
    setTip: (text) => tips.push(String(text)),
    describeError: (error) => String((error && error.message) || error),
    debugLog: () => {},
    newRequestId: (() => {
      let counter = 0
      return () => 'req-' + ++counter
    })(),
    attachmentInfo: () => {
      if (options.capability === false) return { available: false, upload: false, prompt: false, limits: null }
      return {
        available: true,
        upload: true,
        prompt: true,
        limits: options.limits || HOST_LIMITS,
      }
    },
  })
  return { state, windowById, patchWindow, patchWindowAi, rpcCalls, tips, polling, composer, onRpc }
}

function attachmentsOf(harness) {
  return harness.windowById('w1').ai.attachments || []
}

const harness = createHarness({ input: '看图' })
const addResult = await harness.composer.addAttachmentFiles('w1', [
  imageFile('one.png', [1, 2, 3, 4]),
  imageFile('two.jpg', [5, 6, 7], 'image/jpeg'),
])
ok('picking two images succeeds', addResult.ok === true)
eq('the attachments are in the composer state', attachmentsOf(harness).length, 2)
eq(
  'both chips are ready',
  attachmentView(attachmentsOf(harness)).map((item) => item.statusLabel),
  ['待发送', '待发送'],
)
ok('picking an image does not send a prompt', harness.rpcCalls.length === 0)

let attachmentAtPrompt = null
harness.onRpc('sessionPrompt', async () => {
  attachmentAtPrompt = attachmentsOf(harness).slice()
  return { accepted: true }
})
await harness.composer.submitWindowInput('w1')
eq(
  'the upload happens before the prompt',
  harness.rpcCalls.map((call) => call.action),
  ['sessionUploadImage', 'sessionUploadImage', 'sessionPrompt'],
)
const firstUpload = harness.rpcCalls[0].body
eq('upload addresses the prompt Session', firstUpload.sessionId, 's1')
eq('upload carries the declared media type', firstUpload.mediaType, 'image/png')
eq('upload carries the display name', firstUpload.name, 'one.png')
eq('upload carries canonical base64', firstUpload.data, bytesToBase64(Uint8Array.from([1, 2, 3, 4])))
const content = harness.rpcCalls.find((call) => call.action === 'sessionPrompt').body.content
eq('the prompt carries real receipt-backed image blocks', content, [
  { type: 'text', text: '看图' },
  { type: 'file', receiptId: 'r1' },
  { type: 'file', receiptId: 'r2' },
])
eq(
  'the composer releases base64 as soon as the Host stages it',
  attachmentAtPrompt.map((entry) => entry.data),
  ['', ''],
)
eq('the accepted prompt clears the chips', attachmentsOf(harness).length, 0)
eq('the input is cleared', harness.windowById('w1').input, '')
eq('the prompt is acknowledged', harness.windowById('w1').ai.pending[0].accepted, true)
eq('the prompt clears the previous error', harness.windowById('w1').ai.error, null)

/* --------------------------------------------------------------------- */
/* composer: non-image file receipt                                       */
/* --------------------------------------------------------------------- */

function textFile(name, text) {
  const data = new TextEncoder().encode(text)
  return {
    name,
    type: 'text/plain',
    size: data.byteLength,
    async arrayBuffer() {
      return data.slice().buffer
    },
  }
}

const fileHarness = createHarness({ input: '读附件' })
const fileAdd = await fileHarness.composer.addAttachmentFiles('w1', [textFile('notes.txt', 'hello')])
ok('picking a text file succeeds', fileAdd.ok === true)
eq('the file gets a file chip', attachmentView(attachmentsOf(fileHarness))[0].kind, 'file')
await fileHarness.composer.submitWindowInput('w1')
eq(
  'a file uses the real file-upload RPC',
  fileHarness.rpcCalls.map((call) => call.action),
  ['sessionUploadFile', 'sessionPrompt'],
)
const fileUpload = fileHarness.rpcCalls[0].body
eq('file upload carries the display name', fileUpload.name, 'notes.txt')
eq('file upload carries canonical base64', fileUpload.data, bytesToBase64(new TextEncoder().encode('hello')))
eq('file upload does not invent a media type', Object.prototype.hasOwnProperty.call(fileUpload, 'mediaType'), false)
eq('the file prompt carries a receipt-backed file block', fileHarness.rpcCalls[1].body.content, [
  { type: 'text', text: '读附件' },
  { type: 'file', receiptId: 'f1' },
])
eq('the accepted file prompt clears the chip', attachmentsOf(fileHarness).length, 0)

/* --------------------------------------------------------------------- */
/* composer: failures are explicit                                       */
/* --------------------------------------------------------------------- */

const noReceipt = createHarness({ input: 'no receipt' })
await noReceipt.composer.addAttachmentFiles('w1', [imageFile('x.png', [1, 2, 3])])
noReceipt.onRpc('sessionUploadImage', async () => ({}))
await noReceipt.composer.submitWindowInput('w1')
eq(
  'a receipt-less upload never reaches sessionPrompt',
  noReceipt.rpcCalls.some((call) => call.action === 'sessionPrompt'),
  false,
)
eq('the failed chip stays visible', attachmentsOf(noReceipt).length, 1)
eq('the failed chip is marked error', attachmentsOf(noReceipt)[0].status, 'error')
ok('the failure explains the missing receipt', String(noReceipt.windowById('w1').ai.error).includes('receiptId'))
eq('the typed text is restored', noReceipt.windowById('w1').input, 'no receipt')
eq('no pending row is left behind', (noReceipt.windowById('w1').ai.pending || []).length, 0)

const uploadThrows = createHarness({ input: 'blocked' })
await uploadThrows.composer.addAttachmentFiles('w1', [imageFile('x.png', [1, 2, 3])])
uploadThrows.onRpc('sessionUploadImage', async () => {
  throw new Error('Image type image/png is not accepted by this deployment.')
})
await uploadThrows.composer.submitWindowInput('w1')
eq(
  'a blocked upload never reaches sessionPrompt',
  uploadThrows.rpcCalls.some((call) => call.action === 'sessionPrompt'),
  false,
)
ok('the blocked upload is explained', String(uploadThrows.windowById('w1').ai.error).includes('不接受这种图片格式'))
eq('the blocked chip is marked error', attachmentsOf(uploadThrows)[0].status, 'error')
eq('the blocked text is restored', uploadThrows.windowById('w1').input, 'blocked')

const promptRejects = createHarness({ input: 'model no image' })
await promptRejects.composer.addAttachmentFiles('w1', [imageFile('x.png', [1, 2, 3])])
promptRejects.onRpc('sessionPrompt', async () => {
  throw new Error('Model "text-only" does not support image input.')
})
await promptRejects.composer.submitWindowInput('w1')
ok('a model rejection is explained', String(promptRejects.windowById('w1').ai.error).includes('当前模型不支持图片输入'))
eq('a rejected prompt keeps the image chip', attachmentsOf(promptRejects).length, 1)
eq('the rejected image keeps its Host receipt', attachmentsOf(promptRejects)[0].receiptId, 'r1')
eq('the rejected image keeps retry state', attachmentsOf(promptRejects)[0].status, 'error')
eq('a rejected prompt restores the text', promptRejects.windowById('w1').input, 'model no image')

// Retrying uses the receipt already staged for this Session: no second upload.
let retryUploads = 0
promptRejects.onRpc('sessionUploadImage', async () => {
  retryUploads += 1
  return { receiptId: 'should-not-happen' }
})
promptRejects.onRpc('sessionPrompt', async () => ({ accepted: true }))
await promptRejects.composer.submitWindowInput('w1')
eq('retry reuses the existing receipt', retryUploads, 0)
eq(
  'retry sends the receipt-backed content',
  promptRejects.rpcCalls.filter((call) => call.action === 'sessionPrompt').pop().body.content,
  [
    { type: 'text', text: 'model no image' },
    { type: 'file', receiptId: 'r1' },
  ],
)
eq('retry success clears the chips', attachmentsOf(promptRejects).length, 0)

const partial = createHarness({ input: 'two images' })
await partial.composer.addAttachmentFiles('w1', [imageFile('one.png', [1, 2, 3]), imageFile('two.png', [4, 5, 6])])
let partialUploads = 0
partial.onRpc('sessionUploadImage', async () => {
  partialUploads += 1
  if (partialUploads === 2) throw new Error('upload transport failed')
  return { receiptId: 'part-1', image: { attachmentId: 'p1' } }
})
await partial.composer.submitWindowInput('w1')
eq(
  'a partial upload still never sends a prompt',
  partial.rpcCalls.some((call) => call.action === 'sessionPrompt'),
  false,
)
eq('the first image keeps its receipt', attachmentsOf(partial)[0].receiptId, 'part-1')
eq('the second image is the failed one', attachmentsOf(partial)[1].status, 'error')
eq('the failed prompt text is restored', partial.windowById('w1').input, 'two images')

/* --------------------------------------------------------------------- */
/* composer: new session, capability, limits, removal                    */
/* --------------------------------------------------------------------- */

const newSession = createHarness({ input: 'first', sessionId: null })
await newSession.composer.addAttachmentFiles('w1', [imageFile('first.png', [7, 8, 9])])
let newSessionUpload = null
newSession.onRpc('sessionUploadImage', async (body) => {
  newSessionUpload = body
  return { receiptId: 'new-1', image: { attachmentId: 'n1' } }
})
await newSession.composer.submitWindowInput('w1')
eq('a new Session is created before the upload', newSession.rpcCalls[0].action, 'sessionCreate')
eq('the image is uploaded to the created Session', newSessionUpload.sessionId, 's-new')
eq(
  'the created Session gets the prompt',
  newSession.rpcCalls.find((call) => call.action === 'sessionPrompt').body.sessionId,
  's-new',
)

const blockedHost = createHarness({ input: 'text only', capability: false })
const blockedAdd = await blockedHost.composer.addAttachmentFiles('w1', [imageFile('x.png', [1])])
ok('an incapable Host reports the picker blocked', blockedAdd.blocked === true && blockedAdd.ok === false)
eq('a blocked picker adds no chip', attachmentsOf(blockedHost).length, 0)
eq('a blocked picker calls no RPC', blockedHost.rpcCalls.length, 0)
ok(
  'a blocked picker explains why',
  blockedHost.tips.some((tip) => tip.includes('宿主')),
)
// Even if an entry somehow exists, submit refuses before touching the wire.
blockedHost.windowById('w1').ai.attachments = [
  {
    id: 'orphan',
    name: 'x.png',
    mediaType: 'image/png',
    size: 1,
    data: 'AA==',
    receiptId: null,
    status: 'ready',
  },
]
await blockedHost.composer.submitWindowInput('w1')
eq(
  'an incapable Host never gets a sessionPrompt',
  blockedHost.rpcCalls.some((call) => call.action === 'sessionPrompt'),
  false,
)
eq('a blocked send keeps the typed text', blockedHost.windowById('w1').input, 'text only')

const limited = createHarness({
  input: 'too big',
  limits: { maxImageBytes: 8, maxImagesPerMessage: 4, maxMessageImageBytes: 32, mediaTypes: ['image/png'] },
})
const tooBigAdd = await limited.composer.addAttachmentFiles('w1', [imageFile('big.png', new Uint8Array(9).fill(1))])
eq('the composer rejects an oversized image', tooBigAdd.ok, false)
eq('an oversized image adds no chip', attachmentsOf(limited).length, 0)
ok('the size limit is explained', String(tooBigAdd.error).includes('超过单张上限'))

const duplicateHarness = createHarness({ input: '' })
await duplicateHarness.composer.addAttachmentFiles('w1', [imageFile('same.png', [4, 4, 4])])
const duplicateAdd = await duplicateHarness.composer.addAttachmentFiles('w1', [imageFile('same.png', [4, 4, 4])])
eq('the composer deduplicates the same file', attachmentsOf(duplicateHarness).length, 1)
eq('the duplicate is reported', duplicateAdd.rejected[0].code, 'DUPLICATE_ATTACHMENT')

const removedHarness = createHarness({ input: 'text only' })
await removedHarness.composer.addAttachmentFiles('w1', [imageFile('gone.png', [1, 2])])
const removeResult = removedHarness.composer.removeAttachment('w1', attachmentsOf(removedHarness)[0].id)
ok('the remove action succeeds', removeResult.ok === true)
eq('the removed chip is gone', attachmentsOf(removedHarness).length, 0)
await removedHarness.composer.submitWindowInput('w1')
eq(
  'removed images upload nothing',
  removedHarness.rpcCalls.filter((call) => call.action === 'sessionUploadImage').length,
  0,
)
eq(
  'removed images leave a text-only prompt',
  removedHarness.rpcCalls.find((call) => call.action === 'sessionPrompt').body.content,
  [{ type: 'text', text: 'text only' }],
)

const imageOnlyHarness = createHarness({ input: '' })
await imageOnlyHarness.composer.addAttachmentFiles('w1', [imageFile('only.png', [3, 2, 1])])
let pendingAtImageOnly = null
imageOnlyHarness.onRpc('sessionPrompt', async () => {
  pendingAtImageOnly = (imageOnlyHarness.windowById('w1').ai.pending || []).slice()
  return { accepted: true }
})
await imageOnlyHarness.composer.submitWindowInput('w1')
eq(
  'an image-only prompt carries no text block',
  imageOnlyHarness.rpcCalls.find((call) => call.action === 'sessionPrompt').body.content,
  [{ type: 'file', receiptId: 'r1' }],
)
eq('the optimistic row names the image instead of going blank', pendingAtImageOnly[0].text, '🖼 only.png')

const textOnlyHarness = createHarness({ input: 'hello' })
await textOnlyHarness.composer.submitWindowInput('w1')
eq(
  'text-only dispatch does not touch the upload endpoint',
  textOnlyHarness.rpcCalls.map((call) => call.action),
  ['sessionPrompt'],
)
eq('text-only content stays exactly one text block', textOnlyHarness.rpcCalls[0].body.content, [
  { type: 'text', text: 'hello' },
])

/* --------------------------------------------------------------------- */
/* DSH native limit alignment (Spec §7.4)                                */
/* --------------------------------------------------------------------- */

eq('native default single-image limit is 50 MiB', CLIENT_IMAGE_LIMITS.maxImageBytes, 50 * 1024 * 1024)
eq('native default max images per message is 20', CLIENT_IMAGE_LIMITS.maxImagesPerMessage, 20)
eq('native default aggregate image bytes is 200 MiB', CLIENT_IMAGE_LIMITS.maxMessageImageBytes, 200 * 1024 * 1024)
const customHostLimits = resolveLimits({
  maxImageBytes: 80 * 1024 * 1024,
  maxImagesPerMessage: 32,
  maxMessageImageBytes: 300 * 1024 * 1024,
  maxImagePixels: 100_000_000,
  maxImageDimension: 80_000,
})
eq(
  'higher custom Host image byte limit passes through without clamping',
  customHostLimits.maxImageBytes,
  80 * 1024 * 1024,
)
eq('higher custom Host image count passes through without clamping', customHostLimits.maxImagesPerMessage, 32)
eq(
  'higher custom Host aggregate image limit passes through without clamping',
  customHostLimits.maxMessageImageBytes,
  300 * 1024 * 1024,
)
eq('custom Host maxImagePixels passes through', customHostLimits.maxImagePixels, 100_000_000)
eq('custom Host maxImageDimension passes through', customHostLimits.maxImageDimension, 80_000)

// Generic files never consume image quota and 0-byte empty files are allowed.
const zeroByteFile = await readAttachmentFile({
  name: 'empty.txt',
  type: 'text/plain',
  size: 0,
  lastModified: 1,
  async arrayBuffer() {
    return new Uint8Array(0).buffer
  },
})
const zeroVerdict = validateCandidate(zeroByteFile, [], stateLimits)
eq('0-byte generic file passes validation', zeroVerdict.ok, true)
eq('0-byte generic file stays kind=file', zeroVerdict.candidate.kind, 'file')

const manyFiles = Array.from({ length: 5 }, (_, idx) => ({
  id: 'f-' + idx,
  kind: 'file',
  name: `f${idx}.bin`,
  mediaType: 'application/octet-stream',
  size: 5000,
  fingerprint: 'fp-file-' + idx,
}))
const imgAfterFiles = validateCandidate(
  { kind: 'image', name: 'ok.png', mediaType: 'image/png', size: 100, data: 'AQID' },
  manyFiles,
  resolveLimits({ maxImageBytes: 1000, maxImagesPerMessage: 1, maxMessageImageBytes: 200 }),
)
eq('existing generic files never consume image count or byte quota', imgAfterFiles.ok, true)

/* --------------------------------------------------------------------- */
/* summary                                                               */
/* --------------------------------------------------------------------- */

console.log('\nattachments smoke: ' + checks + ' checks passed')

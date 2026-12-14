/**
 * Composer attachment flow module test — run with
 * `node test/composer-attachments.smoke.mjs`.
 *
 * The factory is exercised with a fake window store and a fake Host bridge, so
 * capability gating, picker limits/dedupe, removal and every upload/build
 * failure path are deterministic. No React, browser, network or real Host is
 * involved.
 */
import { strict as assert } from 'node:assert'
import { createComposerAttachments } from '../src/ai/composer-attachments.js'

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
async function rejectionOf(promise) {
  try {
    await promise
  } catch (error) {
    return error
  }
  throw new Error('FAILED: expected a rejection')
}

const HOST_LIMITS = {
  maxImageBytes: 1024 * 1024,
  maxImagesPerMessage: 4,
  maxMessageImageBytes: 4 * 1024 * 1024,
  mediaTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
}

function imageFile(name, bytes, type = 'image/png') {
  const data = Uint8Array.from(bytes)
  return {
    name,
    type,
    size: data.byteLength,
    async arrayBuffer() {
      return data.slice().buffer
    },
  }
}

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

function createHarness(options = {}) {
  const windowRecord = {
    id: 'w1',
    path: 'D:\\work',
    ai: {
      sessionId: options.sessionId === undefined ? 's1' : options.sessionId,
      attachments: Array.isArray(options.attachments) ? options.attachments.slice() : [],
    },
  }
  const store = { windows: options.closed ? [] : [windowRecord] }
  const rpcCalls = []
  const tips = []
  const patches = []
  let uploadCount = 0
  const handlers = {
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
    return store.windows.find((win) => win.id === id) || null
  }
  function aiOfWindow(win) {
    return win && win.ai ? win.ai : null
  }
  function patchWindowAi(id, patch) {
    const win = windowById(id)
    if (!win) return
    patches.push({ id, patch })
    win.ai = Object.assign({}, win.ai, patch)
  }
  function setTip(text) {
    tips.push(String(text))
  }
  function attachmentInfo() {
    if (options.capabilityThrows) throw new Error('capability probe failed')
    if (options.capability === false) return { available: false, upload: false, prompt: false, limits: null }
    if (options.capability && typeof options.capability === 'object') return options.capability
    return { available: true, upload: true, prompt: true, limits: options.limits || HOST_LIMITS }
  }
  const attachments = createComposerAttachments({
    rpc,
    windowById,
    aiOfWindow,
    patchWindowAi,
    setTip,
    describeError: (error) => String((error && error.message) || error),
    attachmentInfo,
  })
  return { window: windowRecord, store, rpcCalls, tips, patches, attachments, onRpc }
}

function attachmentsOf(harness) {
  return harness.window.ai.attachments || []
}

/* --------------------------------------------------------------------- */
/* capability and picker failures                                        */
/* --------------------------------------------------------------------- */

const closed = createHarness({ closed: true })
eq('a closed window refuses to add', await closed.attachments.addAttachmentFiles('w1', [imageFile('x.png', [1])]), {
  ok: false,
  blocked: false,
  error: '窗口已关闭',
  added: [],
  rejected: [],
})
eq('a closed window refuses removal', await closed.attachments.removeAttachment('w1', 'x'), {
  ok: false,
  error: '窗口已关闭',
})
eq('a closed window refuses clearing', await closed.attachments.clearAttachments('w1'), {
  ok: false,
  error: '窗口已关闭',
})
eq('a closed window never calls the upload endpoint', closed.rpcCalls.length, 0)

const incapable = createHarness({ capability: false })
const blockedPick = await incapable.attachments.addAttachmentFiles('w1', [imageFile('x.png', [1])])
eq('a missing Host capability blocks the picker', blockedPick, {
  ok: false,
  blocked: true,
  reason: 'host-attachment-unavailable',
  error: '宿主没有可用的附件上传通道，附件不能进入模型上下文',
  added: [],
  rejected: [],
})
eq('a blocked picker adds no chip', attachmentsOf(incapable).length, 0)
eq('a blocked picker calls no RPC', incapable.rpcCalls.length, 0)
ok('a blocked picker explains why', incapable.tips.includes('宿主没有可用的附件上传通道，附件不能进入模型上下文'))

const throwingProbe = createHarness({ capabilityThrows: true })
const probeBlocked = await throwingProbe.attachments.addAttachmentFiles('w1', [imageFile('x.png', [1])])
ok('a throwing capability probe is treated as unavailable', probeBlocked.blocked === true && probeBlocked.ok === false)
eq('a throwing probe still calls no RPC', throwingProbe.rpcCalls.length, 0)

incapable.window.ai.attachments = [
  {
    id: 'orphan',
    kind: 'image',
    name: 'x.png',
    mediaType: 'image/png',
    size: 4,
    data: 'AQIDBA==',
    receiptId: null,
    status: 'ready',
    error: '',
  },
]
const blockedPrepare = await rejectionOf(incapable.attachments.preparePromptContent('w1', 's1', 'hi'))
eq('prepare reports a missing capability as blocked', blockedPrepare.blocked, true)
eq('a blocked prepare explains why', blockedPrepare.message, '宿主没有可用的图片上传通道，图片没有发送')
eq('a blocked prepare calls no RPC', incapable.rpcCalls.length, 0)

const picker = createHarness()
eq('an empty pick is refused', await picker.attachments.addAttachmentFiles('w1', []), {
  ok: false,
  blocked: false,
  error: '没有选择附件',
  added: [],
  rejected: [],
})
eq('a non-iterable selection is treated as empty', await picker.attachments.addAttachmentFiles('w1', null), {
  ok: false,
  blocked: false,
  error: '没有选择附件',
  added: [],
  rejected: [],
})
eq('an empty pick never calls the upload endpoint', picker.rpcCalls.length, 0)

/* --------------------------------------------------------------------- */
/* add, dedupe and limits                                                */
/* --------------------------------------------------------------------- */

const adding = createHarness()
const addResult = await adding.attachments.addAttachmentFiles('w1', [
  imageFile('one.png', [1, 2, 3, 4]),
  imageFile('two.jpg', [5, 6, 7], 'image/jpeg'),
])
eq('picking two images succeeds', addResult.ok, true)
eq('both ids are reported as added', addResult.added.length, 2)
eq('both chips are stored', attachmentsOf(adding).length, 2)
eq(
  'new chips are ready to send',
  attachmentsOf(adding).map((entry) => entry.status),
  ['ready', 'ready'],
)
eq('picking does not upload', adding.rpcCalls.length, 0)
ok(
  'picking activates the composer panel',
  adding.patches.some((item) => item.patch.active === true),
)

const duplicateAdd = await adding.attachments.addAttachmentFiles('w1', [imageFile('one.png', [1, 2, 3, 4])])
eq('the same bytes are deduplicated', attachmentsOf(adding).length, 2)
eq('dedupe reports the reason code', duplicateAdd.rejected[0].code, 'DUPLICATE_ATTACHMENT')
eq('dedupe reports the reason text', duplicateAdd.rejected[0].error, '「one.png」已经在待发送列表里')
ok('a deduplicated pick is not a success', duplicateAdd.ok === false && duplicateAdd.added.length === 0)
ok(
  'dedupe shows the first rejection as a tip',
  adding.tips.some((tip) => tip.includes('已经在待发送列表里')),
)

const partialAdd = await adding.attachments.addAttachmentFiles('w1', [
  imageFile('three.png', [8, 9]),
  imageFile('one.png', [1, 2, 3, 4]),
])
eq('a mixed pick still adds the unique file', partialAdd.added.length, 1)
eq('a mixed pick reports the duplicate', partialAdd.rejected[0].code, 'DUPLICATE_ATTACHMENT')
ok('a mixed pick is not reported as full success', partialAdd.ok === false)
eq('the mixed pick keeps the accepted chip', attachmentsOf(adding).length, 3)

const countLimited = createHarness({ limits: { ...HOST_LIMITS, maxImagesPerMessage: 2 } })
await countLimited.attachments.addAttachmentFiles('w1', [imageFile('a.png', [1]), imageFile('b.png', [2])])
const countReject = await countLimited.attachments.addAttachmentFiles('w1', [imageFile('c.png', [3])])
eq('the image-count limit is enforced', countReject.rejected[0].code, 'TOO_MANY_IMAGES')
eq('the count rejection keeps the existing chips', attachmentsOf(countLimited).length, 2)
eq('the count rejection explains the cap', countReject.error, '一条消息最多附加 2 张图片')

const sizeLimited = createHarness({ limits: { ...HOST_LIMITS, maxImageBytes: 4 } })
const sizeReject = await sizeLimited.attachments.addAttachmentFiles('w1', [imageFile('big.png', [1, 2, 3, 4, 5])])
eq('the per-image byte limit is enforced', sizeReject.rejected[0].code, 'IMAGE_TOO_LARGE')
eq('the size rejection keeps no chip', attachmentsOf(sizeLimited).length, 0)
eq('the size rejection explains the cap', sizeReject.error, '图片「big.png」超过单张上限 4 B')

const typeLimited = createHarness({ limits: { ...HOST_LIMITS, mediaTypes: ['image/png'] } })
const typeReject = await typeLimited.attachments.addAttachmentFiles('w1', [imageFile('photo.bmp', [1], 'image/bmp')])
eq('the media-type limit is enforced', typeReject.rejected[0].code, 'UNSUPPORTED_TYPE')
eq(
  'the type rejection explains the accepted formats',
  typeReject.error,
  '图片「photo.bmp」类型不支持（仅 PNG/JPEG/WebP/GIF）',
)

const brokenRead = createHarness()
const readReject = await brokenRead.attachments.addAttachmentFiles('w1', [
  {
    name: 'broken.png',
    type: 'image/png',
    size: 3,
    async arrayBuffer() {
      throw new Error('disk read failed')
    },
  },
])
eq('a read failure is reported', readReject.rejected[0].code, 'READ_FAILED')
eq('a read failure keeps the cause', readReject.error, '读取图片「broken.png」失败：disk read failed')
eq('a read failure adds no chip', attachmentsOf(brokenRead).length, 0)

/* --------------------------------------------------------------------- */
/* removal, clear and the moved list helpers                             */
/* --------------------------------------------------------------------- */

const removing = createHarness()
const removeAdd = await removing.attachments.addAttachmentFiles('w1', [
  imageFile('keep.png', [1]),
  imageFile('drop.png', [2]),
])
const removedId = removeAdd.added[1]
eq('removing a chip succeeds', await removing.attachments.removeAttachment('w1', removedId), {
  ok: true,
  removed: removedId,
})
eq('removing a chip drops exactly one entry', attachmentsOf(removing).length, 1)
eq('removing a missing chip is explicit', await removing.attachments.removeAttachment('w1', removedId), {
  ok: false,
  error: '图片不在待发送列表里',
})
eq('clearing the composer empties the list', await removing.attachments.clearAttachments('w1'), { ok: true })
eq('clearing leaves no chip', attachmentsOf(removing).length, 0)
eq('a missing window has no attachment list', removing.attachments.attachmentListOf(null), [])

eq(
  'the pending bubble names images',
  removing.attachments.attachmentPendingText([
    { kind: 'image', name: 'one.png' },
    { kind: 'image', name: 'two.png' },
  ]),
  '🖼 one.png、two.png',
)
eq(
  'the pending bubble names files',
  removing.attachments.attachmentPendingText([{ kind: 'file', name: 'notes.txt' }]),
  '📎 notes.txt',
)
eq('the pending bubble has a fallback', removing.attachments.attachmentPendingText([]), '📎 附件')

const tabSwitch = createHarness({
  sessionId: 's2',
  attachments: [
    {
      id: 'a1',
      kind: 'image',
      name: 'one.png',
      mediaType: 'image/png',
      size: 1,
      data: 'AA==',
      receiptId: null,
      status: 'ready',
      error: '',
    },
  ],
})
tabSwitch.attachments.removeSentAttachments('w1', 's1', ['a1'])
eq('a session switch keeps the visible composer chips', attachmentsOf(tabSwitch).length, 1)
tabSwitch.attachments.removeSentAttachments('w1', 's2', ['a1'])
eq('the sent session removes its own chips', attachmentsOf(tabSwitch).length, 0)

/* --------------------------------------------------------------------- */
/* preparePromptContent: upload then content                             */
/* --------------------------------------------------------------------- */

const sending = createHarness()
await sending.attachments.addAttachmentFiles('w1', [imageFile('one.png', [1, 2, 3, 4]), textFile('notes.txt', 'hello')])
const content = await sending.attachments.preparePromptContent('w1', 's1', ' 看图 ')
eq('the prompt content puts text first', content[0], { type: 'text', text: '看图' })
eq('the prompt content carries real receipt blocks', content, [
  { type: 'text', text: '看图' },
  { type: 'file', receiptId: 'r1' },
  { type: 'file', receiptId: 'f2' },
])
eq(
  'the uploads stay in picker order',
  sending.rpcCalls.map((call) => call.action),
  ['sessionUploadImage', 'sessionUploadFile'],
)
const imageUpload = sending.rpcCalls[0].body
eq('image upload addresses the prompt session', imageUpload.sessionId, 's1')
eq('image upload carries the media type', imageUpload.mediaType, 'image/png')
eq('image upload carries the name', imageUpload.name, 'one.png')
eq('image upload carries canonical base64', imageUpload.data, 'AQIDBA==')
const fileUpload = sending.rpcCalls[1].body
eq('file upload carries the name', fileUpload.name, 'notes.txt')
eq('file upload does not invent a media type', Object.prototype.hasOwnProperty.call(fileUpload, 'mediaType'), false)
eq('file upload carries canonical base64', fileUpload.data, 'aGVsbG8=')
eq(
  'accepted uploads release the base64',
  attachmentsOf(sending).map((entry) => entry.data),
  ['', ''],
)
eq(
  'accepted uploads mark the chips uploaded',
  attachmentsOf(sending).map((entry) => entry.status),
  ['uploaded', 'uploaded'],
)
eq(
  'accepted uploads keep their receipts',
  attachmentsOf(sending).map((entry) => entry.receiptId),
  ['r1', 'f2'],
)

const imageOnly = createHarness()
await imageOnly.attachments.addAttachmentFiles('w1', [imageFile('only.png', [7])])
const imageOnlyContent = await imageOnly.attachments.preparePromptContent('w1', 's1', '   ')
eq('an image-only prompt has no empty text block', imageOnlyContent, [{ type: 'file', receiptId: 'r1' }])

const textOnly = createHarness()
const textContent = await textOnly.attachments.preparePromptContent('w1', 's1', 'hi')
eq('text-only content is one text block', textContent, [{ type: 'text', text: 'hi' }])
eq('text-only prepare never uploads', textOnly.rpcCalls.length, 0)

const staged = createHarness({
  attachments: [
    {
      id: 'staged',
      kind: 'image',
      name: 'old.png',
      mediaType: 'image/png',
      size: 4,
      data: '',
      receiptId: 'r-old',
      status: 'uploaded',
      error: '',
    },
  ],
})
eq(
  'a staged receipt is reused without a second upload',
  await staged.attachments.preparePromptContent('w1', 's1', ''),
  [{ type: 'file', receiptId: 'r-old' }],
)
eq('receipt reuse makes no RPC call', staged.rpcCalls.length, 0)

const uploadLimited = createHarness({
  limits: { ...HOST_LIMITS, maxImageBytes: 4 },
  attachments: [
    {
      id: 'big',
      kind: 'image',
      name: 'big.png',
      mediaType: 'image/png',
      size: 10,
      data: 'AQIDBA==',
      receiptId: null,
      status: 'ready',
      error: '',
    },
  ],
})
const prepareLimit = await rejectionOf(uploadLimited.attachments.preparePromptContent('w1', 's1', 'hi'))
eq('prepare enforces the per-image limit', prepareLimit.message, '图片「big.png」超过单张上限 4 B')
eq('a prepare limit failure names the attachment', prepareLimit.attachmentId, 'big')
eq('a prepare limit failure uploads nothing', uploadLimited.rpcCalls.length, 0)

/* --------------------------------------------------------------------- */
/* preparePromptContent: explicit failures                               */
/* --------------------------------------------------------------------- */

const missingReceipt = createHarness()
const missingAdd = await missingReceipt.attachments.addAttachmentFiles('w1', [imageFile('x.png', [1, 2, 3])])
missingReceipt.onRpc('sessionUploadImage', async () => ({}))
const missingError = await rejectionOf(missingReceipt.attachments.preparePromptContent('w1', 's1', 'hi'))
eq(
  'a receipt-less reply fails the prompt',
  missingError.message,
  '宿主没有确认附件上传（缺少 receiptId），附件没有进入模型上下文',
)
eq('a receipt-less reply names the attachment', missingError.attachmentId, missingAdd.added[0])
eq('a receipt-less reply is not a capability block', missingError.blocked, undefined)
eq('a receipt-less reply leaves the chip uploading', attachmentsOf(missingReceipt)[0].status, 'uploading')
eq('a receipt-less reply keeps the retryable data', attachmentsOf(missingReceipt)[0].data, 'AQID')

const uploadThrows = createHarness()
const throwsAdd = await uploadThrows.attachments.addAttachmentFiles('w1', [imageFile('x.png', [1, 2, 3])])
uploadThrows.onRpc('sessionUploadImage', async () => {
  throw new Error('Image type image/png is not accepted by this deployment.')
})
const mappedError = await rejectionOf(uploadThrows.attachments.preparePromptContent('w1', 's1', 'hi'))
eq('a Host upload error is mapped for the user', mappedError.message, '宿主不接受这种图片格式（仅 PNG/JPEG/WebP/GIF）')
eq('a mapped upload error names the attachment', mappedError.attachmentId, throwsAdd.added[0])
eq('a mapped upload error leaves the chip uploading', attachmentsOf(uploadThrows)[0].status, 'uploading')

const transportThrows = createHarness()
await transportThrows.attachments.addAttachmentFiles('w1', [imageFile('x.png', [1])])
transportThrows.onRpc('sessionUploadImage', async () => {
  throw new Error('transport down')
})
const transportError = await rejectionOf(transportThrows.attachments.preparePromptContent('w1', 's1', 'hi'))
eq('an unrelated upload error passes through', transportError.message, 'transport down')

const released = createHarness({
  attachments: [
    {
      id: 'released',
      kind: 'image',
      name: 'gone.png',
      mediaType: 'image/png',
      size: 4,
      data: '',
      receiptId: null,
      status: 'ready',
      error: '',
    },
  ],
})
const releasedError = await rejectionOf(released.attachments.preparePromptContent('w1', 's1', 'hi'))
eq('released local data is explained', releasedError.message, '附件「gone.png」的本地数据已释放，请重新选择')
eq('released local data names the attachment', releasedError.attachmentId, 'released')
eq('released local data uploads nothing', released.rpcCalls.length, 0)

const emptyPrompt = createHarness()
const emptyError = await rejectionOf(emptyPrompt.attachments.preparePromptContent('w1', 's1', '   '))
eq('an empty prompt is refused while building content', emptyError.message, '请输入内容或添加图片')
eq('an empty prompt uploads nothing', emptyPrompt.rpcCalls.length, 0)

/* --------------------------------------------------------------------- */
/* native generic file support, zero-byte files & touchComposer isolation */
/* --------------------------------------------------------------------- */

const noFileCap = createHarness({
  capability: { available: true, files: false, imageLimits: { maxImageBytes: 1024, maxImagesPerMessage: 4 } },
})
const noFileAdd = await noFileCap.attachments.addAttachmentFiles('w1', [
  {
    name: 'doc.txt',
    type: 'text/plain',
    size: 2,
    async arrayBuffer() {
      return Uint8Array.from([65, 66]).buffer
    },
  },
])
eq('generic file rejected when capability.files is false', noFileAdd.ok, false)
eq('generic file rejection code is UPLOAD_UNAVAILABLE', noFileAdd.rejected[0].code, 'UPLOAD_UNAVAILABLE')

const zeroFileHarness = createHarness()
const zeroAdded = await zeroFileHarness.attachments.addAttachmentFiles('w1', [
  {
    name: 'empty.txt',
    type: 'text/plain',
    size: 0,
    async arrayBuffer() {
      return new Uint8Array(0).buffer
    },
  },
])
eq('0-byte generic file can be picked in composer', zeroAdded.ok, true)
const zeroPrepared = await zeroFileHarness.attachments.preparePromptContent('w1', 's1', 'check empty')
eq('0-byte generic file uploads cleanly via sessionUploadFile', zeroPrepared[1], {
  type: 'file',
  receiptId: 'f1',
})

const isolatedHarness = createHarness()
await isolatedHarness.attachments.addAttachmentFiles('w1', [imageFile('main.png', [9, 8, 7])])
const preStaged = await isolatedHarness.attachments.preparePromptContent('w1', 's1', 'from held', {
  touchComposer: false,
  preStagedReceipts: [{ receiptId: 'held-rcpt-1', name: 'held.png', kind: 'image' }],
})
eq('touchComposer:false builds prompt from preStagedReceipts', preStaged, [
  { type: 'text', text: 'from held' },
  { type: 'file', receiptId: 'held-rcpt-1' },
])
eq('touchComposer:false leaves live composer attachments untouched', attachmentsOf(isolatedHarness).length, 1)
eq('touchComposer:false leaves live composer status ready', attachmentsOf(isolatedHarness)[0].status, 'ready')

/* --------------------------------------------------------------------- */
/* summary                                                               */
/* --------------------------------------------------------------------- */

console.log('\ncomposer attachments smoke: ' + checks + ' checks passed')

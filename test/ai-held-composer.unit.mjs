/**
 * Composer integration tests for Held Messages ("待发消息"):
 * - `stashComposerToHeld` (preserves autoFolderRef, clears auto-draft, rollback on RPC error, streaming blob upload)
 * - `loadHeldIntoComposer` (auto-stash main composer, blob hydration, TOCTOU abort, soft-delete undo)
 * - `submitHeldMessage` (strict composer isolation even on same-fingerprint attachment, idle/busy QueueDock,
 *   Host accept vs failure retention, window closed retention, slash command safety, archived & drive-root guards)
 * - `Alt+Enter` keyboard shortcut in `composer-bar.js` (precedes `/` and `@` menus; absent on Sidechat)
 */
import { strict as assert } from 'node:assert'
import { createComposer } from '../src/ai/composer.js'
import { createComposerBar } from '../src/ai/composer-bar.js'
import { createWorkspaceQueues } from '../src/ai/send-queue.js'

let passed = 0
async function test(name, fn) {
  await fn()
  passed += 1
  console.log('  ok  ' + name)
}

function makeHarness(overrides = {}) {
  const rpcCalls = []
  const tips = []
  const heldEvents = []
  const blobUploads = []
  const clearedDrafts = []
  const savedDrafts = []
  const handlers = new Map()
  const win = {
    id: 'w1',
    path: overrides.winPath || 'D:\\proj\\alpha',
    workspaceId: overrides.workspaceId !== undefined ? overrides.workspaceId : 'ws-1',
    newSessionMode: Boolean(overrides.newSessionMode),
    input: overrides.input !== undefined ? overrides.input : '',
    ai: {
      active: true,
      sessionId: overrides.sessionId !== undefined ? overrides.sessionId : 'sess-1',
      busy: Boolean(overrides.busy),
      references: overrides.references || [],
      autoFolderRef: overrides.autoFolderRef || '',
      attachments: overrides.attachments || [],
      pending: [],
      rows: [],
      ...(overrides.aiExtra || {}),
    },
  }
  const state = {
    sessions: overrides.sessions || [{ sessionId: 'sess-1', title: '主会话', workspacePath: 'D:\\proj\\alpha' }],
    workspaces: overrides.workspaces || [{ id: 'ws-1', path: 'D:\\proj\\alpha', title: 'Alpha' }],
    archivedIds: overrides.archivedIds || [],
    info: {
      attachments: overrides.attachmentCap || {
        available: true,
        files: true,
        fileStream: true,
        limits: {
          maxImageBytes: 50 * 1024 * 1024,
          maxImagesPerMessage: 20,
          maxMessageImageBytes: 200 * 1024 * 1024,
        },
      },
    },
  }
  let winClosed = false
  const windowById = (id) => (!winClosed && id === 'w1' ? win : null)
  const patchWindow = (id, patch) => {
    if (id === 'w1') Object.assign(win, patch)
  }
  const patchWindowAi = (id, patch) => {
    if (id === 'w1') Object.assign(win.ai, patch)
  }
  const rpc = async (action, body) => {
    rpcCalls.push({ action, body })
    if (handlers.has(action)) return handlers.get(action)(body)
    if (action === 'aiHeldCreate') {
      return {
        ok: true,
        revision: rpcCalls.length,
        item: {
          id: 'held-new-' + rpcCalls.length,
          text: body.text || '',
          references: body.references || [],
          attachments: body.blobRefs || [],
        },
      }
    }
    if (action === 'aiHeldDelete') return { ok: true, revision: rpcCalls.length, undoToken: body.soft ? 'undo-1' : '' }
    if (action === 'aiHeldStageForSession') {
      return { ok: true, receipts: [{ receiptId: 'staged-rcpt-1', name: 'img.png', kind: 'image' }] }
    }
    if (action === 'sessionPrompt') return { accepted: true }
    if (action === 'sessionCreate') return { sessionId: 'sess-created' }
    if (action === 'aiSlashCatalog') {
      return {
        ok: true,
        skills: [],
        commands: [
          { name: 'compact', description: 'compact', input: null },
          { name: 'goal', description: 'goal', input: { hint: '<text>' } },
        ],
      }
    }
    return { ok: true }
  }
  let seq = 0
  const composer = createComposer({
    getState: () => state,
    rpc,
    windowById,
    patchWindow,
    patchWindowAi,
    createConversation: () => ({ rows: [], live: null }),
    polling: {
      start: () => {},
      startDirect: () => {},
      drain: async () => {},
      kickSync: () => {},
      markPromptSubmitted: () => {},
      scheduleSync: () => {},
    },
    loadSessions: async () => [],
    loadWorkspaces: async () => [],
    aiOptions: {
      promptOptionPayload: () => ({}),
      effectiveModelValue: () => '',
      effectivePermissionValue: () => '',
      effectiveEffortValue: () => '',
      syncSessionOptions: () => {},
    },
    ensureWorkspaceFor: async () => {},
    setTip: (msg) => tips.push(String(msg)),
    describeError: (e) => String((e && e.message) || e),
    debugLog: () => {},
    newRequestId: () => 'req-' + ++seq,
    drafts: {
      save: (k, d) => savedDrafts.push({ k, d }),
      clear: (k) => clearedDrafts.push(k),
      read: () => null,
    },
    draftKeyForWindow: () => 'draft:w1',
    ...(overrides.queues ? { queues: overrides.queues } : {}),
    attachmentInfo: () => state.info.attachments,
    slashSkills: () => true,
    slashCommands: () => true,
    uploadHeldBlob: async (opts) => {
      blobUploads.push(opts)
      return {
        blobId: 'stream-blob-' + blobUploads.length,
        kind: opts.kind,
        name: opts.name,
        mediaType: opts.mediaType || 'application/octet-stream',
        size: (opts.body && opts.body.size) || 4,
        fingerprint: 'fp-stream-' + blobUploads.length,
      }
    },
    fetchImpl: overrides.fetchImpl || null,
    onHeldChanged: (evt) => heldEvents.push(evt),
  })
  return {
    win,
    state,
    composer,
    rpcCalls,
    tips,
    heldEvents,
    blobUploads,
    clearedDrafts,
    savedDrafts,
    closeWindow: () => {
      winClosed = true
    },
    onRpc: (action, fn) => handlers.set(action, fn),
  }
}

await test('stashComposerToHeld preserves autoFolderRef, clears auto-draft, streams File blobs & handles RPC error', async () => {
  const h = makeHarness({
    input: '稍后让 AI 跑一下回归',
    autoFolderRef: 'D:\\proj\\alpha',
    references: [
      { path: 'D:\\proj\\alpha', name: 'alpha', dir: true },
      { path: 'D:\\proj\\alpha\\src\\a.js', name: 'a.js', dir: false },
    ],
    attachments: [
      {
        id: 'att-1',
        kind: 'image',
        name: 'shot.png',
        mediaType: 'image/png',
        size: 10,
        file: new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'image/png' }),
        data: '',
        fingerprint: 'fp-1',
        status: 'ready',
      },
    ],
  })

  // First simulate RPC failure -> composer MUST remain untouched!
  h.onRpc('aiHeldCreate', async () => ({ ok: false, error: 'disk full' }))
  const failed = await h.composer.stashComposerToHeld('w1')
  assert.equal(failed.ok, false)
  assert.equal(h.win.input, '稍后让 AI 跑一下回归')
  assert.equal(h.win.ai.attachments.length, 1)
  assert.equal(h.clearedDrafts.length, 0)

  // Now let RPC succeed
  h.onRpc('aiHeldCreate', async (body) => ({
    ok: true,
    revision: 7,
    item: { id: 'held-7', text: body.text, references: body.references, attachments: body.blobRefs },
  }))
  const ok = await h.composer.stashComposerToHeld('w1')
  assert.equal(ok.ok, true)
  assert.equal(h.win.input, '')
  assert.equal(h.win.ai.attachments.length, 0)
  // autoFolderRef preserved in composer, stripped from held references!
  assert.equal(h.win.ai.autoFolderRef, 'D:\\proj\\alpha')
  assert.deepEqual(
    h.win.ai.references.map((r) => r.path),
    ['D:\\proj\\alpha'],
  )
  const createCall = h.rpcCalls.filter((c) => c.action === 'aiHeldCreate').pop()
  assert.deepEqual(
    createCall.body.references.map((r) => r.path),
    ['D:\\proj\\alpha\\src\\a.js'],
  )
  assert.equal(createCall.body.blobRefs.length, 1)
  assert.equal(createCall.body.sessionId, 'sess-1')
  assert.equal(createCall.body.workspacePath, 'D:\\proj\\alpha')
  assert.equal(h.clearedDrafts.length, 1)
  assert.equal(h.heldEvents[0].kind, 'create')
})

await test('stashComposerToHeld binds detached in plain folder and workspace-only in + 新建会话', async () => {
  const plain = makeHarness({
    winPath: 'D:\\random\\plain',
    workspaceId: '',
    sessionId: '',
    input: '普通文件夹备忘',
    workspaces: [{ id: 'ws-1', path: 'D:\\proj\\alpha', title: 'Alpha' }],
  })
  const resPlain = await plain.composer.stashComposerToHeld('w1')
  assert.equal(resPlain.ok, true)
  const plainBody = plain.rpcCalls.find((c) => c.action === 'aiHeldCreate').body
  assert.equal(plainBody.sessionId, '')
  assert.equal(plainBody.workspacePath, '')

  const newSess = makeHarness({
    winPath: 'D:\\proj\\alpha',
    workspaceId: 'ws-1',
    sessionId: 'sess-1',
    newSessionMode: true,
    input: '新会话待发',
  })
  const resNew = await newSess.composer.stashComposerToHeld('w1')
  assert.equal(resNew.ok, true)
  const newBody = newSess.rpcCalls.find((c) => c.action === 'aiHeldCreate').body
  assert.equal(newBody.sessionId, '')
  assert.equal(newBody.workspacePath, 'D:\\proj\\alpha')
})

await test('loadHeldIntoComposer auto-stashes main composer, hydrates blobs into File, soft-deletes & guards TOCTOU', async () => {
  const fetchedUrls = []
  const h = makeHarness({
    input: '原本写了一半的话',
    autoFolderRef: 'D:\\proj\\alpha',
    references: [{ path: 'D:\\proj\\alpha', name: 'alpha', dir: true }],
    fetchImpl: async (url) => {
      fetchedUrls.push(String(url))
      return {
        ok: true,
        async blob() {
          return new Blob([new Uint8Array([9, 8, 7])], { type: 'image/png' })
        },
      }
    },
  })
  const heldItem = {
    id: 'held-load-1',
    text: '载入的新待发',
    references: [{ path: 'D:\\proj\\alpha\\b.ts', name: 'b.ts', dir: false }],
    attachments: [
      { blobId: 'b-99', kind: 'image', name: 'pic.png', mediaType: 'image/png', size: 3, fingerprint: 'fp-99' },
    ],
  }
  const res = await h.composer.loadHeldIntoComposer('w1', heldItem)
  assert.equal(res.ok, true)
  assert.equal(fetchedUrls[0], '/api/pinocchio/held-blob?id=b-99')
  // Original composer content was auto-stashed first
  assert.equal(h.rpcCalls.filter((c) => c.action === 'aiHeldCreate').length, 1)
  assert.equal(h.rpcCalls.find((c) => c.action === 'aiHeldCreate').body.text, '原本写了一半的话')
  // Composer now holds loaded text, merged refs (autoFolderRef kept), and standalone File (no heldBlobId dependency!)
  assert.equal(h.win.input, '载入的新待发')
  assert.equal(h.win.ai.references.length, 2)
  assert.equal(h.win.ai.attachments.length, 1)
  assert.ok(h.win.ai.attachments[0].file, 'hydrated attachment carries standalone File/Blob immune to 15s GC')
  assert.equal(h.win.ai.attachments[0].heldBlobId, undefined)
  // Held item soft-deleted with undo
  const delCall = h.rpcCalls.find((c) => c.action === 'aiHeldDelete')
  assert.deepEqual(delCall.body, { id: 'held-load-1', soft: true })
  assert.equal(
    h.heldEvents.some((e) => e.kind === 'delete' && e.undoToken === 'undo-1'),
    true,
  )

  // TOCTOU guard: if user switches session mid-stash, abort without overwriting or deleting held item!
  const toctou = makeHarness({ input: '旧内容' })
  toctou.onRpc('aiHeldCreate', async () => {
    toctou.win.ai.sessionId = 'sess-switched'
    return { ok: true, revision: 2, item: { id: 'stashed-1', text: '旧内容' } }
  })
  const aborted = await toctou.composer.loadHeldIntoComposer('w1', { id: 'held-x', text: '不应覆盖' })
  assert.equal(aborted.ok, false)
  assert.equal(toctou.rpcCalls.filter((c) => c.action === 'aiHeldDelete').length, 0)

  // TOCTOU guard #2: if user switches session DURING blob fetch, abort BEFORE auto-stashing new session's input!
  const fetchToctou = makeHarness({
    input: '新会话正在写的内容',
    fetchImpl: async () => {
      fetchToctou.win.ai.sessionId = 'sess-other'
      return {
        ok: true,
        async blob() {
          return new Blob([new Uint8Array([1, 2])], { type: 'image/png' })
        },
      }
    },
  })
  const abortedPreStash = await fetchToctou.composer.loadHeldIntoComposer('w1', {
    id: 'held-fetch-toctou',
    text: '不应覆盖',
    attachments: [{ blobId: 'b-1', kind: 'image', name: 'a.png', mediaType: 'image/png', size: 2 }],
  })
  assert.equal(abortedPreStash.ok, false)
  assert.equal(
    fetchToctou.rpcCalls.filter((c) => c.action === 'aiHeldCreate').length,
    0,
    'new session input NOT stashed',
  )
  assert.equal(fetchToctou.win.input, '新会话正在写的内容')
  assert.equal(fetchToctou.rpcCalls.filter((c) => c.action === 'aiHeldDelete').length, 0)
})

await test('submitHeldMessage isolates main composer even with identical attachment fingerprint & sends via busy QueueDock', async () => {
  const h = makeHarness({
    input: '主输入框正在写别的问题',
    busy: true,
    references: [{ path: 'D:\\proj\\alpha\\main.js', name: 'main.js', dir: false }],
    attachments: [
      {
        id: 'fp-SAME',
        kind: 'image',
        name: 'same.png',
        mediaType: 'image/png',
        size: 16,
        data: 'AQID',
        fingerprint: 'fp-SAME',
        status: 'ready',
      },
    ],
  })
  const heldItem = {
    id: 'held-send-1',
    text: '顺便查一下日志',
    references: [{ path: 'D:\\proj\\alpha\\log.txt', name: 'log.txt', dir: false }],
    attachments: [
      { blobId: 'b-same', kind: 'image', name: 'same.png', mediaType: 'image/png', size: 16, fingerprint: 'fp-SAME' },
    ],
  }
  const res = await h.composer.submitHeldMessage('w1', heldItem)
  assert.equal(res.ok, true)

  // Staged via Host zero-copy RPC, sent as mode: 'queue' on busy session, then hard-deleted
  const stageCall = h.rpcCalls.find((c) => c.action === 'aiHeldStageForSession')
  assert.deepEqual(stageCall.body, { id: 'held-send-1', sessionId: 'sess-1' })
  const promptCall = h.rpcCalls.find((c) => c.action === 'sessionPrompt')
  assert.equal(promptCall.body.mode, 'queue')
  assert.equal(
    promptCall.body.content.some((b) => b.type === 'file' && b.receiptId === 'staged-rcpt-1'),
    true,
  )
  const delCall = h.rpcCalls.find((c) => c.action === 'aiHeldDelete')
  assert.deepEqual(delCall.body, { id: 'held-send-1', soft: false })

  // Main composer is 100% untouched (same input, same refs, same fingerprint attachment still status='ready')!
  assert.equal(h.win.input, '主输入框正在写别的问题')
  assert.equal(h.win.ai.references.length, 1)
  assert.equal(h.win.ai.attachments.length, 1)
  assert.equal(h.win.ai.attachments[0].id, 'fp-SAME')
  assert.equal(h.win.ai.attachments[0].status, 'ready')
})

await test('submitHeldMessage retains held item on Host failure, closed window, archived, drive root & missing file cap', async () => {
  // 1. Host rejects sessionPrompt -> held item NOT deleted
  const failHost = makeHarness({ input: 'keep composer' })
  failHost.onRpc('sessionPrompt', async () => ({ accepted: false, error: 'rate limited' }))
  const r1 = await failHost.composer.submitHeldMessage('w1', { id: 'h-fail', text: '试发' })
  assert.equal(r1.ok, false)
  assert.equal(failHost.rpcCalls.filter((c) => c.action === 'aiHeldDelete').length, 0)
  assert.equal(failHost.win.input, 'keep composer')

  // 2. Window closed while held send waits in per-session chain -> aborts before sessionPrompt & retains held item
  const closedMid = makeHarness({ sessionId: 'sess-1' })
  let releaseFirst = null
  let firstPromptSeen = false
  closedMid.onRpc('sessionPrompt', async () => {
    if (!firstPromptSeen) {
      firstPromptSeen = true
      await new Promise((r) => {
        releaseFirst = r
      })
    }
    return { accepted: true }
  })
  const pFirst = closedMid.composer.submitHeldMessage('w1', { id: 'h-first', text: '第一条' })
  const pSecond = closedMid.composer.submitHeldMessage('w1', { id: 'h-closed', text: '第二条窗口关闭' })
  // Wait a microtask for first prompt to enter RPC, then close window and finish first
  await new Promise((r) => setTimeout(r, 10))
  closedMid.closeWindow()
  releaseFirst()
  const rFirst = await pFirst
  const r2 = await pSecond
  assert.equal(rFirst.ok, true)
  assert.equal(r2.ok, false)
  assert.equal(closedMid.rpcCalls.filter((c) => c.action === 'aiHeldDelete' && c.body.id === 'h-closed').length, 0)

  // 3. Archived session blocked
  const archived = makeHarness({ archivedIds: ['sess-1'] })
  const r3 = await archived.composer.submitHeldMessage('w1', { id: 'h-arch', text: '归档' })
  assert.equal(r3.ok, false)
  assert.equal(archived.rpcCalls.length, 0)

  // 4. Drive root blocked when no active session (Pitfall #55)
  const driveRoot = makeHarness({ winPath: 'C:\\', workspaceId: '', sessionId: '' })
  const r4 = await driveRoot.composer.submitHeldMessage('w1', { id: 'h-root', text: '盘符根' })
  assert.equal(r4.ok, false)
  assert.equal(driveRoot.rpcCalls.length, 0)

  // 5. Generic file blocked when Host capability.files === false
  const noFileCap = makeHarness({
    attachmentCap: { available: true, files: false, limits: {} },
  })
  const r5 = await noFileCap.composer.submitHeldMessage('w1', {
    id: 'h-nofile',
    text: '',
    attachments: [{ blobId: 'b1', kind: 'file', name: 'a.txt', size: 1 }],
  })
  assert.equal(r5.ok, false)
  assert.equal(noFileCap.rpcCalls.length, 0)

  // 6. File-only Host capability (available: false, files: true) allows generic file sends while blocking images
  const fileOnly = makeHarness({
    attachmentCap: { available: false, files: true, limits: {} },
  })
  fileOnly.onRpc('aiHeldStageForSession', async () => ({
    ok: true,
    receipts: [{ receiptId: 'file-only-rcpt', name: 'doc.txt', kind: 'file' }],
  }))
  const r6File = await fileOnly.composer.submitHeldMessage('w1', {
    id: 'h-file-only',
    text: '',
    attachments: [{ blobId: 'b-f', kind: 'file', name: 'doc.txt', size: 4 }],
  })
  assert.equal(r6File.ok, true)
  const r6Img = await fileOnly.composer.submitHeldMessage('w1', {
    id: 'h-img-blocked',
    text: '',
    attachments: [{ blobId: 'b-i', kind: 'image', name: 'pic.png', size: 4 }],
  })
  assert.equal(r6Img.ok, false)

  // 7. Cancelled queued held job settles cleanly without deadlocking sendingHeldIds
  const sharedQueues = createWorkspaceQueues()
  const qHarness = makeHarness({ queues: sharedQueues })
  sharedQueues.setRunner((k, e) => qHarness.composer.runQueuedSend(k, e))
  let releaseBlocker = null
  sharedQueues.enqueue('session:sess-1', {
    requestId: 'blocker',
    sessionId: 'sess-other',
    text: 'busy',
    job: () =>
      new Promise((r) => {
        releaseBlocker = r
      }),
  })
  const pendingSend = qHarness.composer.submitHeldMessage('w1', { id: 'h-cancel-q', text: '排队中被取消' })
  await new Promise((r) => setTimeout(r, 10))
  const pendingList = sharedQueues.pending('session:sess-1')
  assert.equal(pendingList.length, 1)
  sharedQueues.cancel('session:sess-1', pendingList[0].id)
  const cancelRes = await pendingSend
  assert.equal(cancelRes.ok, false)
  assert.equal(qHarness.rpcCalls.filter((c) => c.action === 'aiHeldDelete').length, 0)
  releaseBlocker()
  sharedQueues.complete('session:sess-1')
  const retryRes = await qHarness.composer.submitHeldMessage('w1', { id: 'h-cancel-q', text: '重试发送' })
  assert.equal(retryRes.ok, true)
})

await test('submitHeldMessage slash command safety (Spec C3)', async () => {
  const h = makeHarness()

  // 1. Command requiring args (`hint && bare`) -> prompts user & retains held item
  const needArgs = await h.composer.submitHeldMessage('w1', { id: 'h-goal', text: '/goal' })
  assert.equal(needArgs.ok, false)
  assert.equal(needArgs.needsArgs, true)
  assert.equal(h.rpcCalls.filter((c) => c.action === 'aiHeldDelete').length, 0)

  // 2. Command returns result.kind === 'error' -> retains held item!
  h.onRpc('aiSlashExecute', async () => ({
    ok: true,
    accepted: true,
    result: { kind: 'error', text: 'nothing to compact' },
  }))
  const slashErr = await h.composer.submitHeldMessage('w1', { id: 'h-compact-err', text: '/compact' })
  assert.equal(slashErr.ok, false)
  assert.equal(h.rpcCalls.filter((c) => c.action === 'aiHeldDelete').length, 0)

  // 3. Command returns result.kind === 'success' -> hard-deletes held item!
  h.onRpc('aiSlashExecute', async () => ({ ok: true, accepted: true, result: { kind: 'success', text: '已压缩' } }))
  const slashOk = await h.composer.submitHeldMessage('w1', { id: 'h-compact-ok', text: '/compact' })
  assert.equal(slashOk.ok, true)
  assert.equal(h.rpcCalls.filter((c) => c.action === 'aiHeldDelete' && c.body.id === 'h-compact-ok').length, 1)

  // 4. Slash text WITH references/attachments falls through to normal prompt (never runs slash)
  const prevSlashCalls = h.rpcCalls.filter((c) => c.action === 'aiSlashExecute').length
  const withRef = await h.composer.submitHeldMessage('w1', {
    id: 'h-slash-ref',
    text: '/compact',
    references: [{ path: 'D:\\proj\\alpha\\a.js', name: 'a.js' }],
  })
  assert.equal(withRef.ok, true)
  assert.equal(h.rpcCalls.filter((c) => c.action === 'aiSlashExecute').length, prevSlashCalls)
})

await test('Alt+Enter in composer-bar triggers onStashHeld before slash/mention menus and is absent on Sidechat', () => {
  const h = (type, props, ...children) => ({
    type,
    props: props || {},
    children: children.flat(Infinity).filter(Boolean),
  })
  const fakeReact = {
    useRef: (v) => ({ current: v }),
    useState: (v) => [typeof v === 'function' ? v() : v, () => {}],
    useEffect: () => {},
    useLayoutEffect: () => {},
    useMemo: (fn) => fn(),
    useCallback: (fn) => fn,
  }
  const walk = (node, out = []) => {
    if (!node || typeof node !== 'object') return out
    if (Array.isArray(node)) {
      for (const n of node) walk(n, out)
      return out
    }
    out.push(node)
    if (Array.isArray(node.children)) walk(node.children, out)
    return out
  }

  let stashed = 0
  let submitted = 0
  let slashKeyCalls = 0
  const bar = createComposerBar({
    h,
    React: fakeReact,
    getState: () => ({}),
    submitWindowInput: () => {
      submitted += 1
    },
    onStashHeld: () => {
      stashed += 1
    },
    slashView: () => ({ open: true, items: [{ id: 'c:1', name: 'compact' }], index: 0 }),
    slashKeyDown: () => {
      slashKeyCalls += 1
      return { handled: true }
    },
  })
  const rendered = bar.useComposerBar({
    enabled: true,
    targetId: 'w1',
    activeSessionId: 'sess-1',
    inputText: '/com',
    composerState: {},
    activeAi: { sessionId: 'sess-1' },
  })
  const ta = walk(rendered.nodes).find((n) => n.type === 'textarea')
  assert.ok(ta, 'composer renders textarea')

  // Alt+Enter intercepts BEFORE slash menu!
  let prevented = false
  ta.props.onKeyDown({
    key: 'Enter',
    altKey: true,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    isComposing: false,
    preventDefault() {
      prevented = true
    },
    stopPropagation() {},
  })
  assert.equal(prevented, true)
  assert.equal(stashed, 1)
  assert.equal(slashKeyCalls, 0)
  assert.equal(submitted, 0)

  // Sidechat composer bar (no onStashHeld passed) ignores Alt+Enter
  const sidechatBar = createComposerBar({
    h,
    React: fakeReact,
    getState: () => ({}),
    submitWindowInput: () => {
      submitted += 1
    },
  })
  const scRendered = sidechatBar.useComposerBar({
    enabled: true,
    targetId: 'sc:1',
    activeSessionId: 'sc-1',
    inputText: 'sidechat question',
    composerState: {},
    activeAi: { sessionId: 'sc-1' },
  })
  const scTa = walk(scRendered.nodes).find((n) => n.type === 'textarea')
  let scPrevented = false
  scTa.props.onKeyDown({
    key: 'Enter',
    altKey: true,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    isComposing: false,
    preventDefault() {
      scPrevented = true
    },
    stopPropagation() {},
  })
  assert.equal(scPrevented, true, 'Alt+Enter is safely swallowed on Sidechat without submitting')
  assert.equal(stashed, 1, 'Sidechat never triggers held stash')
  assert.equal(submitted, 0)
})

console.log(`\nai-held-composer unit: ${passed} tests passed`)

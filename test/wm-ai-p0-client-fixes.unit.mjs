/**
 * Stage 1 (P0) client crash, XSS URL sanitization, supervisor isolation,
 * polling state sync & composer attachment snapshot/rollback regression tests.
 *
 * Run with: `node test/wm-ai-p0-client-fixes.unit.mjs`
 */
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import path from 'node:path'

import { createComposer } from '../src/ai/composer.js'
import { createConversationReducer } from '../src/ai/conversation.js'
import { captureWaterfallFlipSnapshot } from '../src/ai/phase-sticky-collapse.js'
import { createPolling } from '../src/ai/polling.js'
import { createRowsView } from '../src/ai/rows-view.js'
import { matchTurnForUserRow } from '../src/supervisor/workspace-supervisor-model.js'

function collectVnodes(node, pred, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const child of node) collectVnodes(child, pred, out)
    return out
  }
  if (pred(node)) out.push(node)
  if (node.children) collectVnodes(node.children, pred, out)
  return out
}

function makeStubReact() {
  const noopRef = (v) => ({ current: v })
  return {
    Fragment: 'fragment',
    memo: (fn) => fn,
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useRef: noopRef,
    useEffect: () => {},
    useLayoutEffect: () => {},
    useMemo: (fn) => fn(),
    useCallback: (fn) => fn,
  }
}

function stubH(tag, props, ...children) {
  return { tag, props: props || {}, children }
}

async function run() {
  // ---------------------------------------------------------------------------
  // 7. captureWaterfallFlipSnapshot under prefers-reduced-motion: reduce
  // ---------------------------------------------------------------------------
  {
    const prevWin = globalThis.window
    globalThis.window = { matchMedia: () => ({ matches: true }) }
    try {
      const snap = captureWaterfallFlipSnapshot(
        {
          querySelectorAll: () => [],
          getBoundingClientRect: () => ({ top: 0 }),
        },
        'expand',
        'phase-1',
      )
      assert.equal(snap, null, 'reduced motion returns null without ReferenceError')
      console.log('  ok  phase-sticky-collapse reduced-motion guard verified')
    } finally {
      if (prevWin === undefined) delete globalThis.window
      else globalThis.window = prevWin
    }
  }

  // ---------------------------------------------------------------------------
  // 8. rows-view buildWebProps & renderWebFallback URL sanitization
  // ---------------------------------------------------------------------------
  {
    // 8a. Primitive WebBlock receives sanitized URLs in buildWebProps
    const baseRowsView = createRowsView({
      h: stubH,
      React: makeStubReact(),
      rpc: async () => null,
    })
    const WebBlockStub = function WebBlockStub(p) {
      return stubH('web-block', p)
    }
    const rowsViewWithWebBlock = createRowsView({
      h: stubH,
      React: makeStubReact(),
      rpc: async () => null,
      primitives: Object.assign({}, baseRowsView.primitives, { WebBlock: WebBlockStub }),
    })
    const searchRow = {
      kind: 'tool',
      name: 'web_search',
      done: true,
      isError: false,
      status: 'ok',
      arguments: JSON.stringify({ query: 'test' }),
      result: '',
      meta: {
        sources: [
          { url: 'javascript:alert(1)', title: 'Bad JS Link', snippet: 'bad' },
          { url: 'https://example.com/docs', title: 'Safe Docs', snippet: 'good' },
        ],
      },
    }
    const fetchRow = {
      kind: 'tool',
      name: 'web_fetch',
      done: true,
      isError: false,
      status: 'ok',
      arguments: JSON.stringify({ url: 'data:text/html,<script>1</script>' }),
      result: 'HTTP 200',
      meta: { url: 'javascript:alert(2)', statusCode: 200 },
    }
    const searchPrimTree = rowsViewWithWebBlock.ToolRow({ row: searchRow, cwd: '/repo' })
    const webSearchBlock = collectVnodes(
      searchPrimTree,
      (n) => n.tag === WebBlockStub && n.props && n.props.kind === 'search',
    )[0]
    assert.ok(webSearchBlock, 'buildWebProps feeds search primitive')
    assert.equal(webSearchBlock.props.sources[0].url, '', 'javascript: URL stripped in buildWebProps search sources')
    assert.equal(webSearchBlock.props.sources[1].url, 'https://example.com/docs')

    const fetchPrimTree = rowsViewWithWebBlock.ToolRow({ row: fetchRow, cwd: '/repo' })
    const webFetchBlock = collectVnodes(
      fetchPrimTree,
      (n) => n.tag === WebBlockStub && n.props && n.props.kind === 'fetch',
    )[0]
    assert.ok(webFetchBlock, 'buildWebProps feeds fetch primitive')
    assert.equal(webFetchBlock.props.url, '', 'javascript: URL stripped in buildWebProps fetch meta.url')

    // 8b. Fallback renderer without WebBlock renders safe <a> and degrades unsafe URLs to <span>
    const searchNode = baseRowsView.ToolRow({ row: searchRow, cwd: '/repo' })
    const searchAnchors = collectVnodes(searchNode, (n) => n.tag === 'a')
    assert.equal(searchAnchors.length, 1, 'only safe https source renders as <a>')
    assert.equal(searchAnchors[0].props.href, 'https://example.com/docs')
    assert.equal(
      collectVnodes(searchNode, (n) => n.tag === 'a' && /javascript:/i.test(String(n.props.href || ''))).length,
      0,
      'javascript: URL never renders inside <a href>',
    )
    const fallbackSpans = collectVnodes(searchNode, (n) => n.tag === 'span' && n.props.className === 'fm-ai-link')
    assert.equal(fallbackSpans.length, 1, 'sanitized unsafe source degrades to <span>')

    const fetchNode = baseRowsView.ToolRow({ row: fetchRow, cwd: '/repo' })
    assert.equal(collectVnodes(fetchNode, (n) => n.tag === 'a').length, 0, 'unsafe web_fetch never renders <a>')
    console.log('  ok  rows-view web_fetch & web_search URL sanitization verified')
  }

  // ---------------------------------------------------------------------------
  // 9. workspace-supervisor sessionId turn isolation
  // ---------------------------------------------------------------------------
  {
    const turns = [
      { turnId: 't-old', sessionId: 'sup-1', userSeq: 1, userText: 'hello', refs: [{ kind: 'file', id: 'old.js' }] },
      { turnId: 't-new', sessionId: 'sup-2', userSeq: 1, userText: 'hello', refs: [{ kind: 'file', id: 'new.js' }] },
    ]
    const matched = matchTurnForUserRow({ kind: 'user', seq: 1, text: 'hello' }, turns, 0, 'sup-2')
    assert.equal(matched && matched.turnId, 't-new', 'matchTurnForUserRow filters out stale sessionId turn')

    const chatSrc = await fsp.readFile(path.resolve('src/supervisor/workspace-supervisor-chat.js'), 'utf8')
    assert.ok(chatSrc.includes('matchTurnForUserRow(row, activeTurns, userRowCounter, activeSid)'))
    assert.ok(chatSrc.includes('String(t.sessionId).trim() === activeSid'))
    console.log('  ok  workspace-supervisor activeTurns sessionId isolation verified')
  }

  // ---------------------------------------------------------------------------
  // 10. polling cursor isolation, non-destructive reset & monotonic cursor
  // ---------------------------------------------------------------------------
  {
    const prevWs = globalThis.WebSocket
    const prevLoc = globalThis.location
    const prevSetTimeout = globalThis.setTimeout
    const wsInstances = []
    globalThis.location = { protocol: 'http:', host: '127.0.0.1:9999' }
    globalThis.WebSocket = class FakeWs {
      constructor(url) {
        this.url = url
        this.readyState = 1
        this.sent = []
        wsInstances.push(this)
      }
      send(raw) {
        this.sent.push(JSON.parse(raw))
      }
      close() {
        this.readyState = 3
      }
    }

    try {
      const convReducer = createConversationReducer({ trace: () => {} })
      const existingConv = convReducer.createConversation('s1')
      existingConv.rows.push({ kind: 'user', key: 'seq:1', seq: 1, text: 'kept' })
      existingConv.live = { phase: 'streaming', text: 'partial' }

      const win = {
        id: 'w1',
        kind: 'ai',
        ai: {
          sessionId: 's1',
          conv: existingConv,
          cursor: 10,
          pending: [],
          direct: false,
          directState: '',
          busy: true,
        },
      }
      const patchWindowAi = (id, patch) => {
        if (id === 'w1') Object.assign(win.ai, patch)
      }
      const convCache = new Map([['s1', existingConv]])
      let nextDrainBatch = { frames: [], reset: true, cursor: 0 }

      const polling = createPolling({
        getState: () => ({ windows: [win] }),
        rpc: async (method) => {
          if (method === 'sessionDrain') return nextDrainBatch
          if (method === 'sessionQueue') return { queue: [] }
          if (method === 'sessions') return { sessions: [] }
          return {}
        },
        windowById: (id) => (id === 'w1' ? win : null),
        patchWindow: () => {},
        patchWindowAi,
        applyEvent: (c, ev) => {
          c.cursor = Math.max(Number(c.cursor) || 0, Number(ev.seq) || 0)
        },
        applyFrame: (c, fr) => {
          if (fr && fr.type === 'event' && fr.event) {
            c.cursor = Math.max(Number(c.cursor) || 0, Number(fr.event.seq) || 0)
          }
        },
        createConversation: (sid) => convReducer.createConversation(sid),
        convCache,
        syncSessionOptions: async () => {},
        scrollFlowToEnd: () => {},
        loadSessions: async () => {},
        describeError: (e) => String((e && e.message) || e || ''),
      })

      // 10a. batch.reset && !hasSnapshotFrame keeps existing conversation rows & clears only live
      await polling.drain('w1', 's1')
      assert.equal(win.ai.conv.rows.length, 1, 'non-snapshot reset preserves rendered rows')
      assert.equal(win.ai.conv.live, null, 'non-snapshot reset clears stale conv.live')

      // 10b. monotonic cursor on !batch.reset
      win.ai.cursor = 10
      nextDrainBatch = {
        frames: [{ type: 'event', event: { seq: 6, type: 'assistant/message' } }],
        reset: false,
        cursor: 6,
      }
      await polling.drain('w1', 's1')
      assert.equal(win.ai.cursor, 10, 'cursor does not regress on non-reset drain batch')

      // 10c. direct follow failDirect resets cursor to 0 for poll recovery & flushDirect preserves poll cursor
      win.ai.cursor = 12
      polling.startDirect('w1', 's1')
      assert.equal(wsInstances.length, 1)
      const ws = wsInstances[0]
      if (ws.onopen) ws.onopen()
      const followStreamId = ws.sent[0] && ws.sent[0].streamId
      assert.ok(followStreamId, 'direct follow sent open frame')
      if (ws.onmessage) {
        ws.onmessage({
          data: JSON.stringify({
            type: 'item',
            streamId: followStreamId,
            value: { type: 'event', event: { seq: 99, type: 'turn/start', data: {} } },
          }),
        })
      }
      // Wait past DIRECT_FLUSH_MS (16ms) so flushDirect runs
      await new Promise((r) => prevSetTimeout(r, 35))
      assert.equal(win.ai.cursor, 12, 'flushDirect does not overwrite poll cursor with conv.cursor')
      if (ws.onmessage) {
        ws.onmessage({
          data: JSON.stringify({
            type: 'error',
            streamId: followStreamId,
            error: { message: 'ws broken' },
          }),
        })
      }
      assert.equal(win.ai.direct, false)
      assert.equal(win.ai.directState, 'poll')
      assert.equal(win.ai.cursor, 0, 'failDirect resets cursor to 0 for full poll resync')
      polling.dispose()
      console.log('  ok  polling cursor & non-destructive reset behavior verified')
    } finally {
      if (prevWs === undefined) delete globalThis.WebSocket
      else globalThis.WebSocket = prevWs
      if (prevLoc === undefined) delete globalThis.location
      else globalThis.location = prevLoc
    }
  }

  // ---------------------------------------------------------------------------
  // 11. composer attachment snapshotting, immediate detach & rollback restore
  // ---------------------------------------------------------------------------
  {
    const win = {
      id: 'w-comp',
      kind: 'ai',
      path: '/ws',
      input: 'send with file',
      ai: {
        sessionId: 's-comp',
        busy: false,
        references: [],
        attachments: [
          {
            id: 'att-1',
            kind: 'image',
            name: 'shot.png',
            mediaType: 'image/png',
            size: 4,
            data: 'AQIDBA==',
            status: 'ready',
            error: '',
            receiptId: '',
          },
        ],
        pending: [],
      },
    }
    let rejectPrompt = true
    const uploadedNames = []
    let resolveUpload
    const uploadStarted = new Promise((r) => {
      resolveUpload = r
    })
    let finishUpload
    const uploadGate = new Promise((r) => {
      finishUpload = r
    })
    const composer = createComposer({
      getState: () => ({ windows: [win], focusedWindowId: 'w-comp' }),
      windowById: (id) => (id === 'w-comp' ? win : null),
      patchWindow: (id, patch) => {
        if (id === 'w-comp') Object.assign(win, patch)
      },
      patchWindowAi: (id, patch) => {
        if (id === 'w-comp') Object.assign(win.ai, patch)
      },
      attachmentInfo: () => ({
        available: true,
        limits: { maxImages: 4, maxImageBytes: 1024 * 1024, maxFileBytes: 1024 * 1024, mediaTypes: ['image/png'] },
      }),
      rpc: async (method, body) => {
        if (method === 'sessionUploadImage') {
          uploadedNames.push(body && body.name)
          if (body && body.name === 'shot.png') {
            resolveUpload()
            await uploadGate
            return { receiptId: 'rcpt-1', image: { width: 10, height: 10 } }
          }
          return { receiptId: 'rcpt-2', image: { width: 10, height: 10 } }
        }
        if (method === 'sessionPrompt') {
          if (rejectPrompt) throw new Error('prompt failed')
          return { ok: true }
        }
        return {}
      },
      setTip: () => {},
      describeError: (e) => String((e && e.message) || e || ''),
      debugLog: () => {},
      newRequestId: () => 'req-' + Math.random().toString(16).slice(2),
      aiOptions: () => ({}),
      ensureWorkspaceFor: async () => 'ws-1',
      loadSessions: async () => {},
      loadWorkspaces: async () => {},
      isSessionArchived: () => false,
      createConversation: (sid) => ({ sessionId: sid || 's-comp', rows: [], cursor: 0 }),
      polling: { start: () => {}, startDirect: () => {}, drain: async () => {}, refreshQueue: async () => {} },
      drafts: { load: () => null, save: () => {}, clear: () => {} },
    })

    const submitPromise = composer.submitWindowInput('w-comp')
    await Promise.race([
      uploadStarted,
      new Promise((_, reject) => {
        const timer = setTimeout(() => reject(new Error('uploadStarted timeout')), 1500)
        if (typeof timer.unref === 'function') timer.unref()
      }),
    ])
    // While Prompt A (att-1) is uploading, user picks att-2 and submits Prompt B:
    // att-1 is claimed in-flight, so Prompt B must only upload att-2 (and must not duplicate att-1).
    win.ai.attachments = win.ai.attachments.concat([
      {
        id: 'att-2',
        kind: 'image',
        name: 'second.png',
        mediaType: 'image/png',
        size: 4,
        data: 'BQYHCA==',
        status: 'ready',
        error: '',
        receiptId: '',
      },
    ])
    win.input = 'second send'
    rejectPrompt = false
    const secondPromise = composer.submitWindowInput('w-comp')
    await secondPromise
    assert.deepEqual(
      uploadedNames,
      ['shot.png', 'second.png'],
      'concurrent Prompt B uploads only newly added att-2 and never steals/duplicates in-flight att-1',
    )

    // Simulate draft attachment list being wiped before Prompt A fails -> rollback restores att-1 with rcpt-1
    win.ai.attachments = []
    rejectPrompt = true
    finishUpload()
    await submitPromise
    assert.equal(win.ai.attachments.length, 1, 'failed send restores snapshot attachment back to draft')
    assert.equal(win.ai.attachments[0].id, 'att-1')
    assert.equal(win.ai.attachments[0].receiptId, 'rcpt-1', 'restored attachment retains uploaded receiptId')

    // Now succeed on retry and confirm attachments stay removed without re-uploading rcpt-1
    rejectPrompt = false
    win.input = 'retry'
    await composer.submitWindowInput('w-comp')
    assert.equal(win.ai.attachments.length, 0, 'successful retry consumes restored attachment cleanly')
    assert.deepEqual(uploadedNames, ['shot.png', 'second.png'], 'retry reuses restored receiptId without re-upload')
    console.log('  ok  composer attachment snapshot, in-flight claim & failure rollback verified')
  }

  console.log('\nwm-ai-p0-client-fixes unit: all checks passed')
}

run().catch((err) => {
  console.error(err)
  process.exit(1)
})

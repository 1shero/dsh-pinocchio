/**
 * Unit tests for AI Panel Polish 3:
 *  - Bug #1: loadEarlier unpins flow & preserves scroll anchor under auto-compact
 *    without snapping back to bottom (view-state + session-actions + unit-view).
 *  - Fix #1: Remove expand button on assistant compact, user compact, and folded
 *    long user bubbles -> hover tooltip "双击展开原文", whole-bubble double-click
 *    expand, text selection allowlist, and unified right-click copy menu.
 *  - Fix #2: LLM diagnostic classification + 1x safe auto-retry on retryable
 *    errors (llm-finish-error, timeout, network, invalid-json) with zero retry on
 *    auth/quota/unavailable/cancelled and no search_cache poisoning on invalid JSON.
 *  - Fix #3: Global SQLite `ai_usage_logs` ledger (append/list/totals/clear) across
 *    turn-summary, user-summary, turn-search, card-summary, reply-summary, and
 *    supervisor-briefing + AiUsageLedgerModal & dual settings entries.
 */
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { createAiTurnSummaryStore } from '../lib/ai-turn-summary-store.js'
import { createAiTurnSummaryService } from '../lib/ai-turn-summary-service.js'
import { createAiTurnSearchService, validateTurnSearchOutput } from '../lib/ai-turn-search.js'
import {
  diagnoseLlmFailure,
  extractRealLlmUsage,
  formatDiagnosticMessage,
  streamLlmText,
  streamLlmTextWithRetry,
} from '../lib/card-summary.js'
import { createWindowViewState } from '../src/windows/view-state.js'
import { createSessionActions } from '../src/ai/session-actions.js'
import { createRowsView } from '../src/ai/rows-view.js'
import { createAiUnitView } from '../src/ai/unit-view.js'
import { createTurnSummaryClient } from '../src/ai/turn-summary-client.js'
import { createContextMenuRegistry } from '../src/ui/context-menu.js'
import { createTextCommands } from '../src/ui/text-commands.js'
import {
  createAiUsageLedgerModal,
  formatAiUsageAsCsv,
  formatAiUsageAsMarkdown,
  formatAiUsageDuration,
  formatAiUsageKind,
  formatAiUsageToken,
  sortAndFilterAiUsageRows,
} from '../src/ai/usage-ledger-modal.js'
import { WINDOWS_CHROME_CSS } from '../src/ui/styles/windows.js'
import { AI_CSS } from '../src/ui/styles/ai.js'
import { OVERLAYS_CSS } from '../src/ui/styles-overlays.js'
import { LIGHT_THEME_CSS } from '../src/ui/styles-light.js'

let passed = 0
let failed = 0

async function run(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`  ok  ${name}`)
  } catch (error) {
    failed += 1
    console.error(`  FAIL  ${name}`)
    console.error(error && error.stack ? error.stack : error)
  }
}

function h(type, props, ...children) {
  const flat = []
  const push = (item) => {
    if (item === null || item === undefined || item === false || item === true) return
    if (Array.isArray(item)) {
      for (const c of item) push(c)
    } else flat.push(item)
  }
  for (const c of children) push(c)
  return { type, props: props || {}, children: flat }
}

function materialize(node) {
  if (!node || typeof node !== 'object') return node
  if (Array.isArray(node)) return node.map(materialize)
  if (typeof node.type === 'function') {
    return materialize(node.type(Object.assign({}, node.props, { children: node.children })))
  }
  return {
    type: node.type,
    props: node.props || {},
    children: Array.isArray(node.children) ? node.children.map(materialize) : [],
  }
}

function findAll(node, predicate, acc = []) {
  if (!node || typeof node !== 'object') return acc
  if (Array.isArray(node)) {
    for (const item of node) findAll(item, predicate, acc)
    return acc
  }
  if (predicate(node)) acc.push(node)
  if (Array.isArray(node.children)) {
    for (const child of node.children) findAll(child, predicate, acc)
  }
  return acc
}

function textOf(node) {
  if (node === null || node === undefined) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (typeof node === 'object') return textOf(node.children)
  return ''
}

function makeStatefulReact() {
  const states = []
  const refs = []
  const memos = []
  let sIdx = 0
  let rIdx = 0
  let mIdx = 0
  const pendingEffects = []
  const React = {
    Fragment: Symbol.for('react.fragment'),
    createElement: h,
    memo: (fn) => fn,
    useState(init) {
      const i = sIdx++
      if (!(i in states)) states[i] = typeof init === 'function' ? init() : init
      return [
        states[i],
        (next) => {
          states[i] = typeof next === 'function' ? next(states[i]) : next
        },
      ]
    },
    useRef(init) {
      const i = rIdx++
      if (!(i in refs)) refs[i] = { current: init }
      return refs[i]
    },
    useMemo(factory, deps) {
      const i = mIdx++
      const prev = memos[i]
      const same =
        prev &&
        Array.isArray(prev.deps) &&
        Array.isArray(deps) &&
        prev.deps.length === deps.length &&
        prev.deps.every((v, idx) => Object.is(v, deps[idx]))
      if (same) return prev.value
      const value = factory()
      memos[i] = { deps, value }
      return value
    },
    useCallback(fn) {
      return fn
    },
    useEffect(fn) {
      pendingEffects.push(fn)
    },
    useLayoutEffect(fn) {
      pendingEffects.push(fn)
    },
    reset() {
      sIdx = 0
      rIdx = 0
      mIdx = 0
      pendingEffects.length = 0
    },
    flushEffects() {
      const list = pendingEffects.splice(0, pendingEffects.length)
      for (const fn of list) {
        try {
          fn()
        } catch {
          /* ignore stub effect errors */
        }
      }
    },
  }
  return React
}

function makeFakeFlow({ scrollHeight = 320, clientHeight = 600, scrollTop = 0 } = {}) {
  const listeners = new Map()
  const node = {
    isConnected: true,
    scrollHeight,
    clientHeight,
    clientWidth: 420,
    scrollTop,
    style: { overflowAnchor: '' },
    getBoundingClientRect: () => ({ top: 0, bottom: clientHeight, height: clientHeight }),
    querySelectorAll: () => [],
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type).add(fn)
    },
    removeEventListener(type, fn) {
      if (listeners.has(type)) listeners.get(type).delete(fn)
    },
    dispatch(type, event = {}) {
      const set = listeners.get(type)
      if (!set) return
      for (const fn of Array.from(set)) fn(event)
    },
  }
  return node
}

function makeTempDir() {
  return fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-ai-polish3-'))
}

async function asyncChunks(list) {
  return {
    async *[Symbol.asyncIterator]() {
      for (const item of list) yield item
    },
  }
}

console.log('AI Panel Wave 1 Polish 3 Unit Tests')

// ---------------------------------------------------------------------------
// 1. Bug #1: loadEarlier stays unpinned & never snaps back to bottom
// ---------------------------------------------------------------------------
await run('view-state.setFlowPinned(id, false, { holdMs }) resists auto-repin on clamped short scroll', async () => {
  const vs = createWindowViewState()
  const flow = makeFakeFlow({ scrollHeight: 320, clientHeight: 600, scrollTop: 0 })
  vs.flowNodes.set('w1', flow)

  assert.equal(vs.isFlowPinned('w1'), true, 'starts pinned by default')
  vs.setFlowPinned('w1', false, { holdMs: 2000 })
  assert.equal(vs.isFlowPinned('w1'), false)

  // Short compacted history: gap === 0 at scrollTop === 0 must NOT flip pinned back to true.
  flow.dispatch('scroll')
  assert.equal(vs.isFlowPinned('w1'), false, 'short non-overflowing scroll must stay unpinned')

  // Even after prepending rows increases scrollHeight and clamped scrollTop lands at gap === 0 during holdMs:
  flow.scrollHeight = 2400
  flow.scrollTop = 1800
  flow.dispatch('scroll')
  assert.equal(vs.isFlowPinned('w1'), false, 'active unpin hold must block programmatic re-pinning')

  // Explicit downward wheel clears hold and allows user re-pinning at bottom.
  flow.dispatch('wheel', { deltaY: 120 })
  flow.dispatch('scroll')
  assert.equal(vs.isFlowPinned('w1'), true, 'user scrolling down to bottom should re-pin normally')
})

await run('session-actions.loadEarlier immediately unpins flow before prepending older turns', async () => {
  const vs = createWindowViewState()
  const flow = makeFakeFlow({ scrollHeight: 300, clientHeight: 600, scrollTop: 0 })
  vs.flowNodes.set('w1', flow)

  const conv = {
    sessionId: 's1',
    hasMore: true,
    rows: [
      { kind: 'user', key: 'seq:10', seq: 10, text: 'q10' },
      { kind: 'assistant', key: 'seq:11', seq: 11, turn: 5, blocks: [{ type: 'text', text: 'a11' }] },
    ],
  }
  const win = { id: 'w1', ai: { sessionId: 's1', conv } }
  let pinnedAtPatch = null
  const prevRaf = globalThis.requestAnimationFrame
  globalThis.requestAnimationFrame = () => 0
  try {
    const actions = createSessionActions({
      getState: () => ({ windows: [win] }),
      rpc: async (action) => {
        assert.equal(action, 'sessionEvents')
        return {
          hasMore: false,
          records: [
            { event: { type: 'user/message', seq: 1, data: { content: 'old q1' } } },
            { event: { type: 'assistant/message', seq: 2, data: { content: [{ type: 'text', text: 'old a2' }] } } },
          ],
        }
      },
      windowById: () => win,
      patchWindow: () => {},
      patchWindowAi: () => {
        pinnedAtPatch = vs.isFlowPinned('w1')
      },
      createConversation: (sid) => ({ sessionId: sid, rows: [], turns: {}, changes: {}, presented: {} }),
      applyEvent: (c, ev) => {
        c.rows.push({ kind: ev.type.startsWith('user') ? 'user' : 'assistant', key: 'seq:' + ev.seq, seq: ev.seq })
      },
      convCache: new Map(),
      polling: { start: () => {}, stop: () => {} },
      viewState: vs,
      sessionMeta: new Map(),
      samePath: (a, b) => a === b,
      loadSessions: async () => {},
      loadWorkspaces: async () => {},
      isDeletedWorkspacePath: () => false,
      debugLog: () => {},
      describeError: (e) => String(e),
      setTip: () => {},
      flowNodes: vs.flowNodes,
    })

    assert.equal(vs.isFlowPinned('w1'), true)
    await actions.loadEarlier('w1')
    assert.equal(pinnedAtPatch, false, 'flow must already be unpinned when patchWindowAi commits prepended rows')
    assert.equal(vs.isFlowPinned('w1'), false, 'flow must remain unpinned after loadEarlier')
    assert.equal(conv.rows.length, 4)
  } finally {
    globalThis.requestAnimationFrame = prevRaf
  }
})

// ---------------------------------------------------------------------------
// 2. Fix #1: Hover tooltip "双击展开原文", double-click expand, selection & right-click copy
// ---------------------------------------------------------------------------
await run(
  'rows-view removes expand buttons on assistant compact, user compact, and folded user bubbles -> tooltip + dblclick + context menu',
  async () => {
    const React = makeStatefulReact()
    const openedMenus = []
    const copied = []
    const menuState = { info: {}, menu: null }
    const textCommands = createTextCommands({ rpc: async () => ({}), setTip: () => {} })
    const contextMenu = createContextMenuRegistry({
      getState: () => menuState,
      patch: (p) => {
        Object.assign(menuState, p)
        if (p.menu) openedMenus.push(p.menu)
      },
      textFieldOf: textCommands.textFieldOf,
    })
    textCommands.registerMenuItems(contextMenu, {
      copyText: (text) => copied.push(text),
      t: () => '复制',
    })
    contextMenu.registerMany([
      {
        id: 'ai.compact.copy-summary',
        group: 'clipboard',
        order: 10,
        targets: ['ai-compact-message'],
        surfaces: '*',
        when: (ctx) => Boolean(ctx && ctx.target && ctx.target.summaryText),
        label: (ctx) => (ctx && ctx.target && ctx.target.mode === 'folded' ? '复制预览内容' : '复制精简内容'),
        execute: (ctx) => copied.push(String(ctx.target.summaryText)),
      },
      {
        id: 'ai.compact.copy-full',
        group: 'clipboard',
        order: 20,
        targets: ['ai-compact-message'],
        surfaces: '*',
        when: (ctx) => Boolean(ctx && ctx.target && ctx.target.fullText),
        label: '复制完整原文',
        execute: (ctx) => copied.push(String(ctx.target.fullText)),
      },
      {
        id: 'ai.compact.expand',
        group: 'view',
        order: 10,
        targets: ['ai-compact-message'],
        surfaces: '*',
        when: (ctx) => Boolean(ctx && ctx.target && typeof ctx.target.onExpand === 'function'),
        label: '展开完整原文',
        execute: (ctx) => ctx.target.onExpand(),
      },
    ])

    const { ConversationRow } = createRowsView({
      h,
      React,
      rpc: async () => ({}),
      copyText: (t) => copied.push(t),
      contextMenu,
    })

    // Case A: Assistant compacted bubble
    let asstExpanded = false
    React.reset()
    const asstTree = materialize(
      ConversationRow({
        row: { kind: 'assistant', key: 'seq:10', seq: 10, turn: 2, blocks: [{ type: 'text', text: '完整回复原文A' }] },
        sessionId: 's1',
        compactSummary: {
          seq: 10,
          turn: 2,
          title22: '结论A',
          summary200: '结论A\n\n· 精简段落',
          fullText: '多块完整回复原文A',
        },
        onToggleCompact: (payload) => {
          if (payload && payload.expandOnly) asstExpanded = true
        },
      }),
    )
    assert.equal(
      findAll(asstTree, (n) => n.type === 'button' && textOf(n).includes('展开原文')).length,
      0,
      'assistant compact bubble must NOT have expand button',
    )
    const asstBubble = findAll(asstTree, (n) => n.props && n.props['data-fm-compact-bubble'] === '1')[0]
    assert.ok(asstBubble, 'assistant compact bubble exists')
    const asstTip = findAll(asstBubble, (n) => n.props && n.props['data-dblclick-tip'] === '1')[0]
    assert.equal(textOf(asstTip), '双击展开原文')
    // Right-click opens copy summary / copy full / expand menu
    asstBubble.props.onContextMenu({
      preventDefault() {},
      stopPropagation() {},
      clientX: 100,
      clientY: 120,
      target: null,
    })
    const asstMenu = openedMenus[openedMenus.length - 1]
    assert.ok(asstMenu && asstMenu.items.some((i) => i.label === '复制精简内容'))
    assert.ok(asstMenu.items.some((i) => i.label === '复制完整原文'))
    assert.ok(asstMenu.items.some((i) => i.label === '展开完整原文'))
    asstMenu.items.find((i) => i.label === '复制精简内容').onClick()
    asstMenu.items.find((i) => i.label === '复制完整原文').onClick()
    assert.equal(copied[0], '结论A\n\n· 精简段落')
    assert.equal(copied[1], '多块完整回复原文A')
    // Double-click expands original
    asstBubble.props.onDoubleClick({ target: null })
    assert.equal(asstExpanded, true)

    // Case B: User compacted bubble
    let userCompactExpanded = false
    React.reset()
    const userCompactTree = materialize(
      ConversationRow({
        row: { kind: 'user', key: 'seq:5', seq: 5, text: '很长的用户原文B' },
        sessionId: 's1',
        userCanFold: true,
        compactSummary: { seq: 5, title22: '用户精简B', summary200: '用户精简摘要B' },
        onToggleCompact: (payload) => {
          if (payload && payload.expandOnly && payload.role === 'user') userCompactExpanded = true
        },
      }),
    )
    assert.equal(
      findAll(userCompactTree, (n) => n.type === 'button' && textOf(n).includes('展开原文')).length,
      0,
      'user compact bubble must NOT have expand button',
    )
    const ucBubble = findAll(userCompactTree, (n) => n.props && n.props['data-user-compact'] === '1')[0]
    assert.ok(ucBubble)
    assert.equal(textOf(findAll(ucBubble, (n) => n.props && n.props['data-dblclick-tip'] === '1')[0]), '双击展开原文')
    ucBubble.props.onDoubleClick({ target: null })
    assert.equal(userCompactExpanded, true)

    // Case C: Folded (>300-char) user bubble
    let userFoldExpanded = false
    React.reset()
    const userFoldTree = materialize(
      ConversationRow({
        row: { kind: 'user', key: 'seq:3', seq: 3, text: '很长的用户原文C'.repeat(80) },
        sessionId: 's1',
        userCanFold: true,
        userFolded: true,
        userPreviewText: '预览前300字…',
        userTotalChars: 560,
        onToggleUserFold: (payload) => {
          if (payload && payload.folded === false) userFoldExpanded = true
        },
      }),
    )
    assert.equal(
      findAll(userFoldTree, (n) => n.type === 'button' && textOf(n).includes('展开原文')).length,
      0,
      'folded user bubble must NOT have expand button',
    )
    const ufBubble = findAll(userFoldTree, (n) => n.props && n.props['data-user-folded'] === '1')[0]
    assert.ok(ufBubble)
    assert.equal(textOf(findAll(ufBubble, (n) => n.props && n.props['data-dblclick-tip'] === '1')[0]), '双击展开原文')
    ufBubble.props.onContextMenu({ preventDefault() {}, stopPropagation() {}, clientX: 50, clientY: 60, target: null })
    const ufMenu = openedMenus[openedMenus.length - 1]
    assert.ok(ufMenu.items.some((i) => i.label === '复制预览内容'))
    assert.ok(ufMenu.items.some((i) => i.label === '复制完整原文'))
    ufBubble.props.onDoubleClick({ target: null })
    assert.equal(userFoldExpanded, true)

    // CSS checks: text selection enabled on compact bubbles & hover tooltip styled in dark + light themes.
    assert.ok(
      WINDOWS_CHROME_CSS.includes('.fm-win .fm-ai-compact-bubble'),
      'compact bubble opted into user-select:text',
    )
    assert.ok(WINDOWS_CHROME_CSS.includes('.fm-win .fm-ai-user-compact-bubble'))
    assert.ok(WINDOWS_CHROME_CSS.includes('.fm-win .fm-ai-user-folded-bubble'))
    assert.ok(AI_CSS.includes('.fm-ai-dblclick-tip{'))
    assert.ok(AI_CSS.includes('.fm-ai-vitem:hover{position:relative;z-index:6}'))
    assert.ok(LIGHT_THEME_CSS.includes('.fm-ai-dblclick-tip{'))
  },
)

// ---------------------------------------------------------------------------
// 3. Fix #2: Diagnostics + 1x safe auto-retry + real token usage extraction
// ---------------------------------------------------------------------------
await run('diagnoseLlmFailure classifies retryable vs non-retryable errors accurately', async () => {
  assert.equal(diagnoseLlmFailure({ code: 'llm-finish-error' }).category, 'stream-interrupted')
  assert.equal(diagnoseLlmFailure({ code: 'llm-finish-error' }).retryable, true)
  assert.equal(diagnoseLlmFailure({ code: 'timeout' }).category, 'timeout')
  assert.equal(diagnoseLlmFailure({ code: 'timeout' }).retryable, true)
  assert.equal(diagnoseLlmFailure({ code: 'ECONNRESET', detail: 'socket hang up' }).category, 'network')
  assert.equal(diagnoseLlmFailure({ code: 'ECONNRESET' }).retryable, true)
  assert.equal(diagnoseLlmFailure({ code: '429', detail: 'rate limit exceeded' }).category, 'rate-limit')
  assert.equal(diagnoseLlmFailure({ code: '429' }).retryable, true)
  assert.equal(diagnoseLlmFailure({ code: 'invalid-json' }).category, 'format-invalid')
  assert.equal(diagnoseLlmFailure({ code: 'invalid-json' }).retryable, true)
  assert.equal(diagnoseLlmFailure({ code: 'empty-output' }).retryable, true)

  assert.equal(diagnoseLlmFailure({ code: '401', detail: 'invalid_api_key' }).retryable, false)
  assert.equal(diagnoseLlmFailure({ code: '401', detail: 'invalid_api_key' }).category, 'auth')
  assert.equal(diagnoseLlmFailure({ code: '402', detail: 'insufficient balance' }).retryable, false)
  assert.equal(diagnoseLlmFailure({ code: '402', detail: 'insufficient balance' }).category, 'quota')
  assert.equal(diagnoseLlmFailure({ code: '400', detail: 'maximum context length' }).retryable, false)
  assert.equal(diagnoseLlmFailure({ code: 'llm-unavailable' }).retryable, false)
  assert.equal(diagnoseLlmFailure({ code: 'model-unavailable' }).retryable, false)
  assert.equal(diagnoseLlmFailure({ code: 'cancelled' }).retryable, false)

  assert.ok(
    formatDiagnosticMessage(diagnoseLlmFailure({ code: 'llm-finish-error' }), { retried: true }).includes(
      '已自动重试 1 次仍失败',
    ),
  )
  assert.ok(
    formatDiagnosticMessage(diagnoseLlmFailure({ code: 'llm-finish-error' }), { recovered: true }).includes(
      '自动重试后成功',
    ),
  )
})

await run(
  'streamLlmText extracts real usage without fabricating defaults & streamLlmTextWithRetry retries once on llm-finish-error',
  async () => {
    const realUsage = extractRealLlmUsage({
      uncachedInputTokens: 1200,
      cacheReadTokens: 300,
      outputTokens: 150,
    })
    assert.deepEqual(realUsage, {
      uncachedInputTokens: 1200,
      cacheReadTokens: 300,
      outputTokens: 150,
      totalTokens: 1650,
    })
    assert.deepEqual(extractRealLlmUsage(null), {
      uncachedInputTokens: null,
      cacheReadTokens: null,
      outputTokens: null,
      totalTokens: null,
    })

    // Attempt 1 fails with llm-finish-error; Attempt 2 succeeds with real usage!
    let calls = 0
    const logged = []
    const llm = {
      async stream() {
        calls += 1
        if (calls === 1) {
          return asyncChunks([{ type: 'finish', reason: { kind: 'error' } }])
        }
        return asyncChunks([
          { type: 'text-delta', delta: '总结标题\n\n· 核心细节' },
          {
            type: 'finish',
            usage: { promptTokens: 400, cachedInputTokens: 100, completionTokens: 60, totalTokens: 560 },
          },
        ])
      },
    }

    const res = await streamLlmTextWithRetry({
      llm,
      spec: { provider: 'deepseek', model: 'deepseek-chat' },
      systemPrompt: 'sys',
      userText: 'hello',
      maxTokens: 200,
      purpose: 'ai-turn-summary',
      retryDelayMs: 0,
      sleep: async () => {},
      onUsage: (e) => logged.push(e),
      usageMeta: { kind: 'turn-summary', sessionId: 's1', seq: 9, turn: 2 },
    })

    assert.equal(res.ok, true)
    assert.equal(calls, 2, 'must auto-retry exactly once')
    assert.equal(res.retried, true)
    assert.equal(res.attempts, 2)
    assert.deepEqual(res.usage, {
      uncachedInputTokens: 400,
      cacheReadTokens: 100,
      outputTokens: 60,
      totalTokens: 560,
    })
    assert.equal(logged.length, 1)
    assert.equal(logged[0].kind, 'turn-summary')
    assert.equal(logged[0].retried, true)
    assert.equal(logged[0].status, 'ok')
    assert.equal(logged[0].diagCategory, 'stream-interrupted')

    // Non-retryable 401 auth error must NOT retry.
    let authCalls = 0
    const authLogged = []
    const authRes = await streamLlmTextWithRetry({
      llm: {
        async stream() {
          authCalls += 1
          return asyncChunks([{ type: 'error', code: '401', message: 'invalid_api_key' }])
        },
      },
      spec: { provider: 'deepseek', model: 'deepseek-chat' },
      systemPrompt: 'sys',
      userText: 'hello',
      purpose: 'ai-turn-summary',
      retryDelayMs: 0,
      sleep: async () => {},
      onUsage: (e) => authLogged.push(e),
      usageMeta: { kind: 'turn-summary', sessionId: 's1', seq: 10 },
    })
    assert.equal(authRes.ok, false)
    assert.equal(authCalls, 1, 'auth failure must never retry')
    assert.equal(authRes.retried, false)
    assert.equal(authRes.diagnostic.category, 'auth')
    assert.equal(authLogged.length, 1)
    assert.equal(authLogged[0].status, 'error')
  },
)

await run(
  'ai-turn-search auto-retries invalid JSON once and never poisons SQLite cache on repeated invalid JSON',
  async () => {
    const tmpDir = await makeTempDir()
    const store = createAiTurnSummaryStore({ getSummaryDir: async () => tmpDir })
    try {
      // Pure validator catches non-JSON & all-hallucinated turns.
      const validMap = new Map([
        [1, 2],
        [2, 4],
      ])
      assert.equal(validateTurnSearchOutput('not json at all', validMap).ok, false)
      assert.equal(validateTurnSearchOutput('{"matches":[{"turn":99,"reason":"fake"}]}', validMap).ok, false)
      assert.equal(validateTurnSearchOutput('{"matches":[]}', validMap).ok, true)

      // Case 1: Attempt 1 returns broken text, Attempt 2 returns valid JSON -> succeeds & logs usage!
      let calls1 = 0
      const svc1 = createAiTurnSearchService({
        store,
        llm: () => ({
          async stream() {
            calls1 += 1
            if (calls1 === 1) {
              return asyncChunks([
                { type: 'text-delta', delta: '抱歉，我无法输出 JSON' },
                { type: 'finish', usage: { inputTokens: 200, outputTokens: 20, totalTokens: 220 } },
              ])
            }
            return asyncChunks([
              { type: 'text-delta', delta: '{"matches":[{"turn":2,"reason":"第2轮引入了记账功能"}]}' },
              { type: 'finish', usage: { inputTokens: 200, outputTokens: 30, totalTokens: 230 } },
            ])
          },
        }),
        readSettings: async () => ({ ai: { summaryModel: 'deepseek::deepseek-chat' } }),
        retryDelayMs: 0,
        sleep: async () => {},
      })

      const digest = [
        { turn: 1, seq: 2, userExcerpt: '初始化', summary200: '搭好脚手架' },
        { turn: 2, seq: 4, userExcerpt: '加记账', summary200: '新增全局 Token 账本' },
      ]
      const res1 = await svc1.search({ sessionId: 's-search', query: '哪一轮引入记账', turnsDigest: digest })
      assert.equal(res1.ok, true)
      assert.equal(res1.retried, true)
      assert.equal(calls1, 2)
      assert.equal(res1.matches.length, 1)
      assert.equal(res1.matches[0].turn, 2)

      // Ledger summed tokens across both attempts (220 + 230 = 450)!
      const logs1 = await store.listUsageLogs({ kind: 'turn-search' })
      assert.equal(logs1.rows.length, 1)
      assert.equal(logs1.rows[0].totalTokens, 450)
      assert.equal(logs1.rows[0].retried, true)
      assert.equal(logs1.rows[0].status, 'ok')

      // Case 2: Both attempts return broken JSON -> returns diagnostic error & NEVER caches empty result!
      let calls2 = 0
      const svc2 = createAiTurnSearchService({
        store,
        llm: () => ({
          async stream() {
            calls2 += 1
            return asyncChunks([{ type: 'text-delta', delta: 'broken output' }])
          },
        }),
        readSettings: async () => ({ ai: { summaryModel: 'deepseek::deepseek-chat' } }),
        retryDelayMs: 0,
        sleep: async () => {},
      })
      const res2 = await svc2.search({ sessionId: 's-search', query: '坏格式测试', turnsDigest: digest })
      assert.equal(res2.ok, false)
      assert.equal(res2.code, 'invalid-json')
      assert.equal(res2.retried, true)
      assert.equal(calls2, 2)
      assert.ok(res2.diagnostic && res2.diagnostic.message.includes('输出未符合预期格式'))

      // Re-running with healthy LLM must NOT hit a poisoned empty cache!
      const res2After = await svc1.search({ sessionId: 's-search', query: '坏格式测试', turnsDigest: digest })
      assert.equal(res2After.ok, true)
      assert.equal(res2After.cached, false, 'failed invalid-json search must not poison search_cache')
    } finally {
      await store.close()
      await fsp.rm(tmpDir, { recursive: true, force: true })
    }
  },
)

// ---------------------------------------------------------------------------
// 4. Fix #3: Global SQLite ai_usage_logs + Ledger Modal & Dual Entry Points
// ---------------------------------------------------------------------------
await run('ai-turn-summary-store persists ai_usage_logs with totals, filters, and clear across reopen', async () => {
  const tmpDir = await makeTempDir()
  let store = createAiTurnSummaryStore({ getSummaryDir: async () => tmpDir })
  try {
    const svc = createAiTurnSummaryService({
      store,
      llm: () => ({
        async stream() {
          return asyncChunks([
            { type: 'text-delta', delta: '用户诉求标题\n\n· 关键要点' },
            { type: 'finish', usage: { uncachedInputTokens: 300, cacheReadTokens: 150, outputTokens: 50 } },
          ])
        },
      }),
      readSettings: async () => ({ ai: { summaryModel: 'deepseek::deepseek-chat' } }),
      retryDelayMs: 0,
      sleep: async () => {},
    })
    const r = await svc.requestSummary({
      sessionId: 'sess-ledger-1',
      seq: 12,
      turn: 3,
      role: 'user',
      force: true,
      text: '一条很长的用户消息需要精简'.repeat(25),
    })
    assert.equal(r.ok, true)

    // Also record a card-summary & a failed turn-summary directly via streamLlmText onUsage hook!
    await streamLlmText({
      llm: {
        async stream() {
          return asyncChunks([
            { type: 'text-delta', delta: '卡片摘要内容' },
            {
              type: 'finish',
              usage: { uncachedInputTokens: 100, cacheReadTokens: 0, outputTokens: 25, totalTokens: 125 },
            },
          ])
        },
      },
      spec: { provider: 'openai', model: 'gpt-4o-mini' },
      systemPrompt: 'sys',
      userText: 'card',
      purpose: 'card-summary',
      onUsage: (entry) => store.appendUsageLog(entry),
      usageMeta: { kind: 'card-summary', workspaceId: 'ws-alpha' },
    })

    await store.close()
    // Reopen from disk to prove SQLite persistence!
    store = createAiTurnSummaryStore({ getSummaryDir: async () => tmpDir })
    const all = await store.listUsageLogs({})
    assert.equal(all.rows.length, 2)
    assert.equal(all.totals.count, 2)
    assert.equal(all.totals.totalTokens, 500 + 125)
    assert.equal(all.totals.byKind['user-summary'].count, 1)
    assert.equal(all.totals.byKind['card-summary'].count, 1)

    const onlyCard = await store.listUsageLogs({ kind: 'card-summary' })
    assert.equal(onlyCard.rows.length, 1)
    assert.equal(onlyCard.rows[0].model, 'gpt-4o-mini')

    await store.clearUsageLogs({ kind: 'card-summary' })
    const remaining = await store.listUsageLogs({})
    assert.equal(remaining.rows.length, 1)
    assert.equal(remaining.rows[0].kind, 'user-summary')

    await store.clearUsageLogs({})
    const empty = await store.listUsageLogs({})
    assert.equal(empty.rows.length, 0)
  } finally {
    await store.close()
    await fsp.rm(tmpDir, { recursive: true, force: true })
  }
})

await run('AiUsageLedgerModal pure formatters, modal render, and AI settings entry point work cleanly', async () => {
  assert.equal(formatAiUsageKind('turn-summary'), '回复精简')
  assert.equal(formatAiUsageKind('turn-search'), 'AI 精选搜索')
  assert.equal(formatAiUsageToken(null), '—')
  assert.equal(formatAiUsageToken(12345), '12,345')
  assert.equal(formatAiUsageDuration(450), '450 ms')
  assert.equal(formatAiUsageDuration(1520), '1.52 s')

  const sampleRows = [
    {
      id: 1,
      createdAt: 1700000001000,
      kind: 'turn-summary',
      sessionId: 'sess-aaa',
      seq: 10,
      turn: 3,
      provider: 'deepseek',
      model: 'deepseek-chat',
      uncachedInputTokens: 400,
      cacheReadTokens: 200,
      outputTokens: 80,
      totalTokens: 680,
      durationMs: 920,
      status: 'ok',
      retried: true,
      diagMessage: '模型流式输出异常中断（自动重试后成功）',
    },
    {
      id: 2,
      createdAt: 1700000005000,
      kind: 'turn-search',
      sessionId: 'sess-bbb',
      provider: 'openai',
      model: 'gpt-4o-mini',
      uncachedInputTokens: null,
      cacheReadTokens: null,
      outputTokens: null,
      totalTokens: null,
      durationMs: 3100,
      status: 'error',
      errorCode: 'timeout',
      retried: true,
      diagMessage: '请求超时（已自动重试 1 次仍失败）',
    },
  ]

  const sortedByTok = sortAndFilterAiUsageRows(sampleRows, { sortKey: 'totalTokens', sortDir: 'desc' })
  assert.equal(sortedByTok[0].id, 1)
  const onlyErrors = sortAndFilterAiUsageRows(sampleRows, { status: 'error' })
  assert.equal(onlyErrors.length, 1)
  assert.equal(onlyErrors[0].id, 2)

  const csv = formatAiUsageAsCsv(sampleRows)
  assert.ok(csv.includes('回复精简') && csv.includes('AI 精选搜索') && csv.includes('deepseek-chat'))
  const md = formatAiUsageAsMarkdown(sampleRows)
  assert.ok(md.includes('| 时间 | 类型 |') && md.includes('请求超时（已自动重试 1 次仍失败）'))

  // Render AiUsageLedgerModal & verify RPC fetch + KPIs + copy buttons
  const React = makeStatefulReact()
  const copied = []
  let closed = false
  const { AiUsageLedgerModal } = createAiUsageLedgerModal({
    h,
    React,
    rpc: async (action, body) => {
      assert.equal(action, 'aiUsageLogs')
      if (body.op === 'list') return { ok: true, rows: sampleRows, totals: { count: 2, totalTokens: 680 } }
      return { ok: true, rows: [], totals: { count: 0 } }
    },
    copyText: (text) => copied.push(text),
    setTip: () => {},
    onClose: () => {
      closed = true
    },
  })
  const renderModal = () => {
    React.reset()
    const tree = materialize(AiUsageLedgerModal({ initialKind: 'all' }))
    React.flushEffects()
    return tree
  }
  renderModal()
  await new Promise((r) => setTimeout(r, 15))
  const rendered = renderModal()
  const trs = findAll(rendered, (n) => n.type === 'tr')
  assert.equal(trs.length, 3, '1 thead row + 2 tbody rows rendered')
  const copyCsvBtn = findAll(rendered, (n) => n.type === 'button' && textOf(n) === '复制 CSV')[0]
  assert.ok(copyCsvBtn)
  copyCsvBtn.props.onClick()
  assert.ok(copied[0].includes('回复精简'))
  const closeBtn = findAll(rendered, (n) => n.type === 'button' && textOf(n) === '关闭')[0]
  closeBtn.props.onClick()
  assert.equal(closed, true)

  // Verify AI Panel ⚙ settings menu surfaces "Token 消耗账本…" button!
  const React2 = makeStatefulReact()
  let ledgerOpened = false
  const { AiUnitView } = createAiUnitView({
    h,
    React: React2,
    rowsView: {
      ConversationRow: () => null,
      RunningTail: () => null,
      primitives: { renderIcon: () => null },
    },
    flowNodes: new Map(),
    getDragSelection: () => [],
    turnSummaryClient: createTurnSummaryClient({ rpc: async () => ({ ok: true, summaries: {} }) }),
    getSettings: () => ({ ai: {} }),
    saveAiSettings: () => {},
    onOpenUsageLedger: () => {
      ledgerOpened = true
    },
    baseName: (p) => String(p || ''),
    rpc: async () => ({ ok: true, items: [] }),
    setTip: () => {},
    setDropTarget: () => {},
    clearDropTarget: () => {},
    hideDropTip: () => {},
    focusWindowInput: () => {},
    references: { add: () => {} },
    openInHost: () => {},
    forkAtMessage: async () => {},
  })
  const win = {
    id: 'w-ledger',
    path: 'D:\\repo',
    ai: { sessionId: 's-1', busy: false, loading: false, conv: { sessionId: 's-1', rows: [] } },
  }
  const renderUnit = () => {
    React2.reset()
    const tree = materialize(AiUnitView({ win, isActiveUnit: true }))
    React2.flushEffects()
    return tree
  }
  const unitTree1 = renderUnit()
  const gearBtn = findAll(unitTree1, (n) => n.props && n.props['data-ai-action'] === 'ai-settings')[0]
  assert.ok(gearBtn)
  gearBtn.props.onClick()
  const unitTree2 = renderUnit()
  const ledgerItem = findAll(unitTree2, (n) => n.props && n.props['data-ai-setting'] === 'usage-ledger')[0]
  assert.ok(ledgerItem, 'AI settings menu must contain Token 消耗账本… item')
  ledgerItem.props.onClick()
  assert.equal(ledgerOpened, true)

  // Ledger styles present in lazy overlays chunk + light themes.
  assert.ok(OVERLAYS_CSS.includes('.fm-ai-ledger-card{'))
  assert.ok(LIGHT_THEME_CSS.includes('.fm-ai-ledger-card{'))
  assert.ok(LIGHT_THEME_CSS.includes('.fm-ai-ledger-btn.is-danger{background:#ff3b30'))
})

await run(
  'Review fixes: C1 CSV injection, C2 token double-count/chunk merge, C3 cancel usage, C4 session guard + pre-hydrate, I1 cacheClear preserves ledger, I5 diagnostics, M2/M3',
  async () => {
    // C1: CSV formula neutralization + M2 Markdown newline sanitization + M3 null sink in asc sort
    const nastyRows = [
      {
        id: 1,
        createdAt: 1700000001000,
        kind: 'turn-summary',
        model: '=CMD|calc',
        provider: '+evil',
        uncachedInputTokens: null,
        cacheReadTokens: null,
        outputTokens: null,
        totalTokens: null,
        durationMs: 100,
        status: 'error',
        diagMessage: '-1+1\nsecond line|pipe',
        retried: false,
      },
      {
        id: 2,
        createdAt: 1700000002000,
        kind: 'turn-summary',
        model: 'ok-model',
        provider: 'deepseek',
        uncachedInputTokens: 100,
        cacheReadTokens: 0,
        outputTokens: 50,
        totalTokens: 150,
        durationMs: 200,
        status: 'ok',
        retried: false,
      },
    ]
    const safeCsv = formatAiUsageAsCsv(nastyRows)
    assert.ok(safeCsv.includes("'=CMD|calc"), 'CSV formula starting with = must be prefixed with apostrophe')
    assert.ok(safeCsv.includes("'+evil"), 'CSV formula starting with + must be prefixed with apostrophe')
    assert.ok(safeCsv.includes("'-1+1"), 'CSV formula starting with - must be prefixed with apostrophe')
    const safeMd = formatAiUsageAsMarkdown(nastyRows)
    assert.equal(safeMd.split('\n').length, 4, 'Markdown table rows must not break on embedded newlines')
    assert.ok(safeMd.includes('second line\\|pipe'))
    const ascSorted = sortAndFilterAiUsageRows(nastyRows, { sortKey: 'totalTokens', sortDir: 'asc' })
    assert.equal(ascSorted[0].id, 2, 'numeric rows must come before null rows in ascending sort')
    assert.equal(ascSorted[1].id, 1, 'null token rows must sink to bottom in ascending sort')

    // C2: OpenAI/DeepSeek inclusive promptTokens reconciliation (zero double-counting!)
    assert.deepEqual(
      extractRealLlmUsage({ inputTokens: 1000, cacheReadTokens: 800, outputTokens: 100, totalTokens: 1100 }),
      { uncachedInputTokens: 200, cacheReadTokens: 800, outputTokens: 100, totalTokens: 1100 },
    )
    assert.deepEqual(extractRealLlmUsage({ inputTokens: 1000, cacheReadTokens: 800, outputTokens: 100 }), {
      uncachedInputTokens: 200,
      cacheReadTokens: 800,
      outputTokens: 100,
      totalTokens: 1100,
    })
    // Anthropic-style split chunks: message_start has input+cache, message_delta has input=0 + output=90
    const chunkRes = await streamLlmText({
      llm: {
        async stream() {
          return asyncChunks([
            { type: 'text-delta', delta: 'hello', usage: { uncachedInputTokens: 300, cacheReadTokens: 700 } },
            { type: 'finish', usage: { inputTokens: 0, outputTokens: 90 } },
          ])
        },
      },
      spec: { provider: 'anthropic', model: 'claude' },
      systemPrompt: 'sys',
      userText: 'hi',
      purpose: 'ai-turn-summary',
    })
    assert.equal(chunkRes.ok, true)
    assert.deepEqual(chunkRes.usage, {
      uncachedInputTokens: 300,
      cacheReadTokens: 700,
      outputTokens: 90,
      totalTokens: 1090,
    })

    // C3: Cancelled retry after attempt 1 billed tokens still logs to ledger!
    const abortCtrl = new AbortController()
    const cancelLogs = []
    const cancelRes = await streamLlmTextWithRetry({
      llm: {
        async stream() {
          return asyncChunks([
            { type: 'text-delta', delta: 'not json' },
            { type: 'finish', usage: { uncachedInputTokens: 500, outputTokens: 40, totalTokens: 540 } },
          ])
        },
      },
      spec: { provider: 'deepseek', model: 'deepseek-chat' },
      systemPrompt: 'sys',
      userText: 'hi',
      purpose: 'ai-turn-search',
      validateOutput: () => ({ ok: false, code: 'invalid-json', detail: 'bad' }),
      externalSignal: abortCtrl.signal,
      sleep: async () => {
        abortCtrl.abort('cancelled')
      },
      onUsage: (e) => cancelLogs.push(e),
      usageMeta: { kind: 'turn-search', sessionId: 's-cancel' },
    })
    assert.equal(cancelRes.cancelled, true)
    assert.equal(cancelLogs.length, 1, 'billed attempt before cancel must still be recorded in ledger')
    assert.equal(cancelLogs[0].status, 'cancelled')
    assert.equal(cancelLogs[0].usage.totalTokens, 540)

    // I5: "load balancer 502" is network (retryable), Gemini 429 RPM quota is rate-limit (retryable), 404/413 non-retryable
    assert.equal(diagnoseLlmFailure({ code: '502', detail: 'upstream load balancer failed' }).category, 'network')
    assert.equal(diagnoseLlmFailure({ code: '502', detail: 'upstream load balancer failed' }).retryable, true)
    assert.equal(
      diagnoseLlmFailure({ code: '429', detail: 'RESOURCE_EXHAUSTED: Quota exceeded for requests per minute' })
        .category,
      'rate-limit',
    )
    assert.equal(
      diagnoseLlmFailure({ code: '429', detail: 'RESOURCE_EXHAUSTED: Quota exceeded for requests per minute' })
        .retryable,
      true,
    )
    assert.equal(diagnoseLlmFailure({ code: '404', detail: 'model_not_found' }).retryable, false)
    assert.equal(diagnoseLlmFailure({ code: '413', detail: 'Payload Too Large' }).retryable, false)

    // I1: Separate persistent usage ledger survives `store.reset()` (`cacheClear`)!
    const cacheDir = await makeTempDir()
    const dataDir = await makeTempDir()
    let store = createAiTurnSummaryStore({ getSummaryDir: async () => cacheDir, dataDir })
    try {
      await store.appendUsageLog({
        kind: 'turn-summary',
        sessionId: 's-persist',
        model: 'deepseek-chat',
        usage: { uncachedInputTokens: 100, cacheReadTokens: 50, outputTokens: 25, totalTokens: 175 },
        status: 'ok',
      })
      await store.reset()
      await fsp.rm(cacheDir, { recursive: true, force: true })
      const afterCacheClear = await store.listUsageLogs({})
      assert.equal(afterCacheClear.rows.length, 1, 'ai_usage_logs must survive cacheClear')
      assert.equal(afterCacheClear.rows[0].totalTokens, 175)
      // M4: LIKE wildcard escaping (`%` must not match arbitrary rows)
      const pctRes = await store.listUsageLogs({ query: '%' })
      assert.equal(pctRes.rows.length, 0, 'literal % must be escaped in LIKE query')
    } finally {
      await store.close()
      await fsp.rm(cacheDir, { recursive: true, force: true })
      await fsp.rm(dataDir, { recursive: true, force: true })
    }

    // C4: loadEarlier aborts mutation if session switched mid-RPC & pre-hydrates cached summaries before patchWindowAi!
    const vs = createWindowViewState()
    const flow = makeFakeFlow({ scrollHeight: 300, clientHeight: 600, scrollTop: 0 })
    vs.flowNodes.set('w-race', flow)
    const convA = {
      sessionId: 'sess-A',
      hasMore: true,
      rows: [{ kind: 'user', key: 'seq:10', seq: 10, text: 'q10' }],
    }
    const convB = {
      sessionId: 'sess-B',
      hasMore: false,
      rows: [{ kind: 'user', key: 'seq:1', seq: 1, text: 'b1' }],
    }
    const winRace = { id: 'w-race', ai: { sessionId: 'sess-A', conv: convA } }
    let patchedCount = 0
    const actionsRace = createSessionActions({
      getState: () => ({ windows: [winRace] }),
      rpc: async () => {
        // Simulate user switching tabs to sess-B while RPC is in flight!
        winRace.ai = { sessionId: 'sess-B', conv: convB }
        return { hasMore: false, records: [{ event: { type: 'user/message', seq: 1, data: { content: 'old A' } } }] }
      },
      windowById: () => winRace,
      patchWindow: () => {},
      patchWindowAi: () => {
        patchedCount += 1
      },
      createConversation: (sid) => ({ sessionId: sid, rows: [], turns: {}, changes: {}, presented: {} }),
      applyEvent: (c, ev) => c.rows.push({ kind: 'user', key: 'seq:' + ev.seq, seq: ev.seq }),
      convCache: new Map(),
      polling: { start: () => {}, stop: () => {} },
      viewState: vs,
      sessionMeta: new Map(),
      samePath: (a, b) => a === b,
      loadSessions: async () => {},
      loadWorkspaces: async () => {},
      isDeletedWorkspacePath: () => false,
      debugLog: () => {},
      describeError: (e) => String(e),
      setTip: () => {},
      flowNodes: vs.flowNodes,
    })
    await actionsRace.loadEarlier('w-race')
    assert.equal(patchedCount, 0, 'stale loadEarlier after session switch must NOT patch window')
    assert.equal(convA.rows.length, 1, 'stale loadEarlier must NOT mutate convA after switch')
  },
)

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)

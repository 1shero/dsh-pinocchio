// Unit tests for Wave 2 Task 10: reply action bar order, pureFloatMode, inherited context fold,
// context-menu text-selection on sidechat float, verbatim bring-to-main (no auto-send + clipboard fallback),
// and disabled entry button tooltip when no active session.
import assert from 'node:assert/strict'
import { createRowsView } from '../src/ai/rows-view.js'
import { createAiUnitView } from '../src/ai/unit-view.js'
import { createSidechatBubble } from '../src/ai/sidechat-bubble.js'
import { bringVerbatimTextToMain } from '../src/ai/sidechat-float.js'
import { READABLE_TEXT_SELECTOR, createContextMenuRegistry, detectSurfaceFromDom } from '../src/ui/context-menu.js'
import { AI_CSS } from '../src/ui/styles/ai.js'
import { LIGHT_THEME_CSS } from '../src/ui/styles-light.js'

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

function createStatefulReact() {
  const states = []
  const refs = []
  let sIdx = 0
  let rIdx = 0
  return {
    reset() {
      sIdx = 0
      rIdx = 0
    },
    useState(initial) {
      const i = sIdx++
      if (!(i in states)) {
        states[i] = typeof initial === 'function' ? initial() : initial
      }
      const setState = (next) => {
        states[i] = typeof next === 'function' ? next(states[i]) : next
      }
      return [states[i], setState]
    },
    useRef(initial) {
      const i = rIdx++
      if (!(i in refs)) refs[i] = { current: initial }
      return refs[i]
    },
    useEffect() {},
    useLayoutEffect() {},
    useMemo(fn) {
      return fn()
    },
    useCallback(fn) {
      return fn
    },
    memo(fn) {
      return fn
    },
  }
}

function expandTree(node) {
  if (!node || typeof node !== 'object') return node
  if (typeof node.type === 'function') {
    return expandTree(node.type(node.props || {}))
  }
  return {
    type: node.type,
    props: node.props || {},
    children: (node.children || []).map(expandTree).filter((c) => c !== null && c !== undefined),
  }
}

function findAll(node, pred, out = []) {
  if (!node || typeof node !== 'object') return out
  if (pred(node)) out.push(node)
  for (const child of node.children || []) findAll(child, pred, out)
  return out
}

function textOf(node) {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (!node || typeof node !== 'object') return ''
  return (node.children || []).map(textOf).join('')
}

function testReplyActionBarOrder() {
  const React = createStatefulReact()
  const rowsView = createRowsView({
    h,
    React,
    getMarkdownProvider: () => null,
    copyText: () => {},
  })

  // 1. Normal mode: [ sidechat, copy, fork ] in exact order (bottom toggle-compact removed).
  const sidechatClicks = []
  const normalTree = expandTree(
    h(rowsView.TurnTailRow, {
      row: {
        key: 'tail-1',
        turn: 2,
        seq: 18,
        forkSeq: 18,
        text: '这是一条完整的助手回复正文',
        presented: [],
        commits: [],
      },
      sessionId: 'main-1',
      compactState: { active: false, status: 'idle', hasCache: false },
      onToggleCompact: () => {},
      onSidechat: (payload) => sidechatClicks.push(payload),
      onFork: () => {},
    }),
  )
  const actionButtons = findAll(normalTree, (n) => n.type === 'button' && n.props && n.props['data-ai-action'])
  assert.deepEqual(
    actionButtons.map((b) => b.props['data-ai-action']),
    ['sidechat', 'copy', 'fork'],
    'TurnTailRow must render [sidechat, copy, fork] in exact order',
  )
  // Sidechat button uses crisp SVG icon (no placeholder text box).
  const sidechatBtn = actionButtons[0]
  assert.ok(findAll(sidechatBtn, (n) => n.type === 'svg').length >= 1, 'sidechat button renders SVG icon')
  sidechatBtn.props.onClick({
    stopPropagation: () => {},
    currentTarget: { getBoundingClientRect: () => ({ left: 100, top: 200, width: 24, height: 24 }) },
  })
  assert.equal(sidechatClicks.length, 1)
  assert.equal(sidechatClicks[0].seq, 18)
  assert.equal(sidechatClicks[0].turn, 2)

  // 2. pureFloatMode: [ bring-to-main, copy ] ONLY (no sidechat, no fork, no popout/open-host).
  const brought = []
  const floatTree = expandTree(
    h(rowsView.TurnTailRow, {
      row: {
        key: 'tail-f1',
        turn: 1,
        seq: 5,
        forkSeq: 5,
        text: '浮窗回复原文  \n第二行',
        presented: [],
        commits: [],
      },
      sessionId: 'sc-1',
      pureFloatMode: true,
      onToggleCompact: () => {},
      onSidechat: () => {},
      onFork: () => {},
      onBringToMain: (raw) => brought.push(raw),
    }),
  )
  const floatButtons = findAll(floatTree, (n) => n.type === 'button' && n.props && n.props['data-ai-action'])
  assert.deepEqual(
    floatButtons.map((b) => b.props['data-ai-action']),
    ['bring-to-main', 'copy'],
    'pureFloatMode TurnTailRow renders [bring-to-main, copy] only',
  )
  floatButtons[0].props.onClick({ stopPropagation: () => {} })
  assert.deepEqual(brought, ['浮窗回复原文  \n第二行'], 'bring-to-main passes full verbatim text')

  // Verify no popout or open-host buttons appear anywhere in float mode.
  const forbiddenIcons = findAll(
    floatTree,
    (n) => n.props && (n.props['data-fm-icon'] === 'popout' || n.props['data-fm-icon'] === 'open-host'),
  )
  assert.equal(forbiddenIcons.length, 0)
}

function testContextMenuTextSelectionOnSidechatFloat() {
  assert.ok(
    READABLE_TEXT_SELECTOR.includes('.fm-sidechat-float'),
    'READABLE_TEXT_SELECTOR must include .fm-sidechat-float',
  )

  const floatEl = {
    nodeType: 1,
    getAttribute(name) {
      if (name === 'data-sidechat-session-id') return 'sc-99'
      if (name === 'data-parent-win-id') return 'win-main-7'
      if (name === 'data-parent-session-id') return 'sess-parent-7'
      return ''
    },
    closest(selector) {
      return selector.includes('.fm-sidechat-float') ? floatEl : null
    },
  }
  const textSpan = {
    nodeType: 1,
    closest(selector) {
      if (selector.includes('.fm-sidechat-float')) return floatEl
      return null
    },
  }

  const fakeEvent = { target: textSpan, clientX: 320, clientY: 260 }
  const surface = detectSurfaceFromDom(fakeEvent, { windows: [] })
  assert.equal(surface.kind, 'sidechat-float')
  assert.equal(surface.sidechatSessionId, 'sc-99')
  assert.equal(surface.parentWinId, 'win-main-7')

  const registry = createContextMenuRegistry({
    getState: () => ({ info: { ai: true }, windows: [] }),
    patch: () => {},
  })
  const calls = []
  registry.register({
    id: 'sidechat.bring-to-main',
    group: 'ai',
    order: 5,
    targets: ['text-selection'],
    surfaces: ['sidechat-float'],
    when: (ctx) => Boolean(ctx && ctx.target && ctx.target.text),
    label: '带入主对话',
    execute: (ctx) => {
      calls.push({
        parentWinId: ctx.surface.parentWinId,
        sidechatSessionId: ctx.surface.sidechatSessionId,
        text: ctx.target.text,
      })
    },
  })

  const ctx = registry.resolveContext(fakeEvent, {
    target: { kind: 'text-selection', text: '  状态机在这个分支里没有必要  ' },
  })
  assert.equal(ctx.target.kind, 'text-selection')
  assert.equal(ctx.surface.kind, 'sidechat-float')
  assert.equal(ctx.target.rawText, '  状态机在这个分支里没有必要  ')
  const items = registry.resolve(ctx)
  const bringItem = items.find((it) => it && it.id === 'sidechat.bring-to-main')
  assert.ok(bringItem, 'contextMenu.resolve must return sidechat.bring-to-main on .fm-sidechat-float selection')
  assert.equal(bringItem.label, '带入主对话')
  bringItem.onClick()
  assert.deepEqual(calls, [
    {
      parentWinId: 'win-main-7',
      sidechatSessionId: 'sc-99',
      text: '状态机在这个分支里没有必要',
    },
  ])
}

function testBringToMainAppendsVerbatimWithoutAutosendAndClipboardFallback() {
  const submitCalls = []
  const inputWrites = []
  const revealed = []
  const focused = []
  const broughtFront = []
  const copied = []
  const tips = []

  const existingWin = { id: 'w-main', kind: 'folder', input: '已有草稿内容' }
  const rawSnippet = '关键结论：  \n```ts\nreturn x > 0\n```'

  // Case 1: parent window exists -> appends blank line + verbatim "> " quote, reveals AI panel, focuses input, NEVER auto-sends.
  const res1 = bringVerbatimTextToMain({
    parentWinId: 'w-main',
    rawText: rawSnippet,
    windowById: (id) => (id === 'w-main' ? existingWin : null),
    setWindowInput: (id, value, caret) => inputWrites.push({ id, value, caret }),
    showAiPanel: (id) => revealed.push(id),
    bringToFront: (id) => broughtFront.push(id),
    focusInput: (id) => focused.push(id),
    submitWindowInput: () => submitCalls.push('sent'),
    copyText: (txt) => copied.push(txt),
    setTip: (msg) => tips.push(msg),
  })

  assert.equal(res1.ok, true)
  assert.equal(res1.mode, 'draft')
  assert.equal(submitCalls.length, 0, 'bringToMain must NEVER auto-send')
  assert.deepEqual(revealed, ['w-main'])
  assert.deepEqual(broughtFront, ['w-main'])
  assert.deepEqual(focused, ['w-main'])
  assert.equal(inputWrites.length, 1)
  assert.equal(
    inputWrites[0].value,
    '已有草稿内容\n\n> 关键结论：  \n> ```ts\n> return x > 0\n> ```',
    'appends blank line + verbatim > quote without modifying a single char',
  )
  assert.equal(copied.length, 0)

  // Case 2: parent window is closed -> copies verbatim text to clipboard + tip.
  const res2 = bringVerbatimTextToMain({
    parentWinId: 'w-closed',
    rawText: rawSnippet,
    windowById: () => null,
    setWindowInput: () => {
      throw new Error('must not write to closed window')
    },
    showAiPanel: () => {},
    bringToFront: () => {},
    focusInput: () => {},
    copyText: (txt) => copied.push(txt),
    setTip: (msg) => tips.push(msg),
  })
  assert.equal(res2.ok, true)
  assert.equal(res2.mode, 'clipboard')
  assert.deepEqual(copied, [rawSnippet], 'clipboard fallback receives exact verbatim text')
  assert.equal(tips[tips.length - 1], '原窗口已关闭，已复制原文到剪贴板')
}

function testNoActiveSessionEntryHiddenAndArchivedDisabledTooltip() {
  const React = createStatefulReact()
  const { SidechatEntryButton } = createSidechatBubble({ h, React })

  // No active session (new blank session or non-workspace cold start) -> capsule is hidden completely (returns null).
  React.reset()
  const hiddenTree = expandTree(
    h(SidechatEntryButton, {
      activeSessionId: '',
      isArchivedSession: false,
      onOpenBubble: () => {},
      onOpenHistoryMenu: () => {},
    }),
  )
  assert.equal(hiddenTree, null, 'SidechatEntryButton returns null when no activeSessionId')

  // Archived active session -> aria-disabled with exact tooltip, left-click blocked, right-click STILL opens history!
  const disabledCalls = { bubble: 0, history: 0 }
  React.reset()
  const disabledTree = expandTree(
    h(SidechatEntryButton, {
      activeSessionId: 'main-archived',
      isArchivedSession: true,
      onOpenBubble: () => {
        disabledCalls.bubble += 1
      },
      onOpenHistoryMenu: () => {
        disabledCalls.history += 1
      },
    }),
  )
  const btn = findAll(disabledTree, (n) => n.type === 'button' && n.props && n.props['data-sidechat-entry'])[0]
  assert.ok(btn, 'renders SidechatEntryButton for archived session')
  assert.equal(btn.props['aria-disabled'], 'true', 'aria-disabled when isArchivedSession')
  assert.ok(String(btn.props.className || '').includes('is-disabled'))
  assert.equal(btn.props.title, '已归档会话无法发起顺便提问')
  assert.ok(findAll(btn, (n) => n.type === 'svg').length >= 1, 'entry button renders crisp SVG icon')
  btn.props.onClick({ stopPropagation: () => {} })
  assert.equal(disabledCalls.bubble, 0, 'disabled entry button ignores left-click')
  btn.props.onContextMenu({
    preventDefault: () => {},
    stopPropagation: () => {},
    clientX: 100,
    clientY: 200,
  })
  assert.equal(disabledCalls.history, 1, 'disabled entry button still allows right-click history menu')

  // Active session -> enabled, left-click opens bubble, right-click opens history manager.
  const calls = { bubble: 0, history: 0 }
  React.reset()
  const enabledTree = expandTree(
    h(SidechatEntryButton, {
      activeSessionId: 'main-1',
      isArchivedSession: false,
      onOpenBubble: () => {
        calls.bubble += 1
      },
      onOpenHistoryMenu: () => {
        calls.history += 1
      },
    }),
  )
  const activeBtn = findAll(enabledTree, (n) => n.type === 'button' && n.props && n.props['data-sidechat-entry'])[0]
  assert.equal(Boolean(activeBtn.props.disabled), false)
  activeBtn.props.onClick({
    stopPropagation: () => {},
    currentTarget: { getBoundingClientRect: () => ({ left: 0, top: 0, width: 60, height: 24 }) },
  })
  activeBtn.props.onContextMenu({
    preventDefault: () => {},
    stopPropagation: () => {},
    clientX: 120,
    clientY: 400,
    currentTarget: { getBoundingClientRect: () => ({ left: 0, top: 0, width: 60, height: 24 }) },
  })
  assert.equal(calls.bubble, 1)
  assert.equal(calls.history, 1)
}

function testInheritedContextFoldAndPureFloatHeader() {
  const React = createStatefulReact()
  const rowsView = createRowsView({
    h,
    React,
    getMarkdownProvider: () => null,
    copyText: () => {},
  })
  const unitView = createAiUnitView({
    h,
    React,
    rowsView,
    flowNodes: new Map(),
    scrollMemory: new Map(),
    setFlowPinned: () => {},
    isFlowPinned: () => true,
    turnSummaryClient: {
      subscribe: () => () => {},
      hydrate: async () => ({}),
      getEntry: () => null,
      getBatch: () => null,
      getExpandedSeqs: () => new Set(),
      getForcedCompactSeqs: () => new Set(),
      getUserExpandedSeqs: () => new Set(),
      getUserForcedCompactSeqs: () => new Set(),
      getUserFoldedSeqs: () => new Set(),
      getSearchState: () => null,
    },
    getSettings: () => ({ ai: { panelCompactDefault: true } }),
    getDragSelection: () => [],
    setDropTarget: () => {},
    clearDropTarget: () => {},
    hideDropTip: () => {},
    references: { add: () => {} },
    focusWindowInput: () => {},
    setTip: () => {},
    baseName: (p) => String(p || ''),
    loadEarlier: () => {},
    forkAtMessage: async () => {},
    openInHost: () => {},
  })

  const rows = [
    { key: 'u-1', kind: 'user', seq: 1, turn: 1, text: '父会话第1轮提问' },
    { key: 't-1', kind: 'tool', turn: 1, callId: 'c-1', name: 'read', status: 'ok', args: { path: 'a.js' } },
    { key: 'a-1', kind: 'assistant', seq: 2, turn: 1, blocks: [{ type: 'text', text: '父会话第1轮回答' }] },
    { key: 'u-2', kind: 'user', seq: 3, turn: 2, text: '父会话第2轮提问' },
    { key: 'a-2', kind: 'assistant', seq: 4, turn: 2, blocks: [{ type: 'text', text: '父会话第2轮回答' }] },
    { key: 'u-3', kind: 'user', seq: 5, turn: 3, text: '本次顺便追问' },
    { key: 'a-3', kind: 'assistant', seq: 6, turn: 3, blocks: [{ type: 'text', text: '顺便追问的回答' }] },
  ]
  const win = {
    id: 'sidechat:sc-1',
    path: 'D:/Repo',
    ai: {
      sessionId: 'sc-1',
      busy: false,
      loading: false,
      conv: { sessionId: 'sc-1', rows, hasMore: false, live: null },
      rows,
    },
  }

  // Collapsed by default: hides .fm-ai-head, shows inherited context fold bar ("已继承上方 2 轮上下文"), shows only post-fork rows!
  React.reset()
  let tree = expandTree(
    h(unitView.AiUnitView, {
      win,
      pureFloatMode: true,
      hideWindowChrome: true,
      forkAtSeq: 4,
      onBringToMain: () => {},
    }),
  )
  assert.equal(
    findAll(tree, (n) => n.props && String(n.props.className || '').includes('fm-ai-head')).length,
    0,
    'pureFloatMode hides normal .fm-ai-head chrome',
  )
  const foldBar = findAll(tree, (n) => n.type === 'button' && n.props && n.props['data-sidechat-inherited-toggle'])[0]
  assert.ok(foldBar, 'renders inherited context fold divider bar')
  assert.ok(textOf(foldBar).includes('已继承上方 2 轮上下文'), 'shows exact inherited turn count')
  const visibleRowsBefore = findAll(tree, (n) => n.props && n.props['data-row-key'])
  assert.deepEqual(
    visibleRowsBefore.map((n) => n.props['data-row-key']),
    ['u-3', 'a-3'],
    'inherited rows (seq <= forkAtSeq) are hidden by default',
  )

  // Click fold bar -> expands inherited rows!
  foldBar.props.onClick()
  React.reset()
  tree = expandTree(
    h(unitView.AiUnitView, {
      win,
      pureFloatMode: true,
      hideWindowChrome: true,
      forkAtSeq: 4,
      onBringToMain: () => {},
    }),
  )
  const visibleRowsAfter = findAll(tree, (n) => n.props && n.props['data-row-key'])
  assert.ok(visibleRowsAfter.length >= 6, 'expanding fold bar reveals inherited rows including zero-seq tool rows')
}

function testFourStateSidechatStyles() {
  assert.ok(AI_CSS.includes('.fm-sidechat-float'), 'AI_CSS defines .fm-sidechat-float')
  assert.ok(AI_CSS.includes('.fm-sidechat-float::before'), 'AI_CSS isolates glass backdrop-filter on ::before')
  assert.ok(AI_CSS.includes('-webkit-backdrop-filter'), 'AI_CSS includes -webkit-backdrop-filter')
  assert.ok(AI_CSS.includes('.fm-sidechat-bubble'), 'AI_CSS defines .fm-sidechat-bubble')
  assert.ok(AI_CSS.includes('.fm-sidechat-menu'), 'AI_CSS defines .fm-sidechat-menu')
  assert.ok(AI_CSS.includes('.fm-sidechat-inherited-bar'), 'AI_CSS defines .fm-sidechat-inherited-bar')
  assert.ok(LIGHT_THEME_CSS.includes('.fm-sidechat-float'), 'LIGHT_THEME_CSS styles .fm-sidechat-float')
  assert.ok(
    LIGHT_THEME_CSS.includes('.fm-sidechat-float::before'),
    'LIGHT_THEME_CSS isolates glass backdrop-filter on ::before',
  )
  assert.ok(LIGHT_THEME_CSS.includes('.fm-sidechat-bubble'), 'LIGHT_THEME_CSS styles .fm-sidechat-bubble')
  assert.ok(LIGHT_THEME_CSS.includes('.fm-sidechat-menu'), 'LIGHT_THEME_CSS styles .fm-sidechat-menu')
}

testReplyActionBarOrder()
testContextMenuTextSelectionOnSidechatFloat()
testBringToMainAppendsVerbatimWithoutAutosendAndClipboardFallback()
testNoActiveSessionEntryHiddenAndArchivedDisabledTooltip()
testInheritedContextFoldAndPureFloatHeader()
testFourStateSidechatStyles()
console.log('ai-sidechat-ui.unit: 6/6 passed')

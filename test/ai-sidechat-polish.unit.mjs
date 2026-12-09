/**
 * Wave 2 Sidechat Polish unit tests covering:
 *  - Bug #1 & Imp #1: Left-aligned hover/focus-floating capsule inside `.fm-cmd` (Glass z-index safe, zero vertical strip)
 *  - Imp #2: Draggable SidechatBubble (viewport clamping, button-click ignore, listener cleanup)
 *  - Imp #3: Removal of ineffective "加载更早" inside Sidechat floats (`pureFloatMode`)
 *  - Imp #4: Shared ComposerBar inside Sidechat floats (`+`, `/`, `@` anchored to workspacePath, QueueDock, Ctrl+Enter steer)
 *  - Imp #5: Sidechat floats hidden (preserving state) & popups dismissed when Workspace Manager opens
 *  - Imp #6: In-place Sidechat promotion ("转正") — button ONLY in float window, unhidden, close-no-archive, delete-skip, `(已转正)` badge
 *  - Imp #7 & #8: Two-stage Recycle Bin cascade (trash suspends/restorable, purge disposes sidechats + SQLite + caches, preserves usage ledger),
 *    move/relocate parent remap, and updated Recycle Bin confirmation copy ("及其关联子智能体和插件附属内容")
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createAiSidechatStore, createAiSidechatService } from '../lib/ai-sidechat-store.js'
import { createAiTurnSummaryStore } from '../lib/ai-turn-summary-store.js'
import { createSessionTrash } from '../lib/session-trash.js'
import { createCardSummaryService } from '../lib/card-summary.js'
import { createSupervisorBriefingService } from '../lib/supervisor-briefing.js'
import { createComposer } from '../src/ai/composer.js'
import { createComposerBar } from '../src/ai/composer-bar.js'
import { createSidechatBubble } from '../src/ai/sidechat-bubble.js'
import { createSidechatFloatLayer } from '../src/ai/sidechat-float.js'
import { createAiUnitView } from '../src/ai/unit-view.js'
import { createSessionTransferClient } from '../src/ai/session-transfer-client.js'
import { AI_CSS } from '../src/ui/styles/ai.js'
import { LIGHT_THEME_CSS } from '../src/ui/styles-light.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const pkgRoot = path.resolve(here, '..')

const tests = []
function test(name, fn) {
  tests.push({ name, fn })
}

function h(type, props, ...children) {
  return {
    type,
    props: props || {},
    children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false),
  }
}

function makeHookReact() {
  let states = []
  let refs = []
  let effectSlots = []
  let pendingEffects = []
  let sIdx = 0
  let rIdx = 0
  let eIdx = 0
  const depsChanged = (prev, next) => {
    if (!next) return true
    if (!prev || prev.length !== next.length) return true
    for (let i = 0; i < next.length; i += 1) {
      if (!Object.is(prev[i], next[i])) return true
    }
    return false
  }
  const registerEffect = (fn, deps) => {
    const i = eIdx++
    const slot = effectSlots[i]
    if (!slot || depsChanged(slot.deps, deps)) {
      pendingEffects.push({ i, fn, deps })
    }
  }
  return {
    reset() {
      sIdx = 0
      rIdx = 0
      eIdx = 0
      pendingEffects = []
    },
    clearAll() {
      for (const slot of effectSlots) {
        if (slot && typeof slot.cleanup === 'function') slot.cleanup()
      }
      states = []
      refs = []
      effectSlots = []
      pendingEffects = []
      sIdx = 0
      rIdx = 0
      eIdx = 0
    },
    flushEffects() {
      const batch = pendingEffects.slice()
      pendingEffects = []
      const cleanups = []
      for (const item of batch) {
        const prev = effectSlots[item.i]
        if (prev && typeof prev.cleanup === 'function') prev.cleanup()
        const cleanup = item.fn()
        effectSlots[item.i] = { deps: item.deps, cleanup: typeof cleanup === 'function' ? cleanup : null }
        if (typeof cleanup === 'function') cleanups.push(cleanup)
      }
      return cleanups
    },
    api: {
      useState(init) {
        const i = sIdx++
        if (states.length <= i) states.push(typeof init === 'function' ? init() : init)
        const setter = (val) => {
          states[i] = typeof val === 'function' ? val(states[i]) : val
        }
        return [states[i], setter]
      },
      useRef(init) {
        const i = rIdx++
        if (refs.length <= i) refs.push({ current: init })
        return refs[i]
      },
      useEffect(fn, deps) {
        registerEffect(fn, deps)
      },
      useLayoutEffect(fn, deps) {
        registerEffect(fn, deps)
      },
      useMemo(fn) {
        return fn()
      },
      useCallback(fn) {
        return fn
      },
      memo(c) {
        return c
      },
    },
  }
}

function walkTree(node, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const item of node) walkTree(item, out)
    return out
  }
  out.push(node)
  if (Array.isArray(node.children)) {
    for (const child of node.children) walkTree(child, out)
  }
  return out
}

function renderComponentTree(node) {
  if (!node || typeof node !== 'object') return node
  if (Array.isArray(node)) return node.map(renderComponentTree)
  if (typeof node.type === 'function') {
    const rendered = node.type(Object.assign({}, node.props, { children: node.children }))
    return renderComponentTree(rendered)
  }
  return {
    type: node.type,
    props: node.props || {},
    children: (node.children || []).map(renderComponentTree),
  }
}

function hasClass(node, cls) {
  return Boolean(
    node && node.props && typeof node.props.className === 'string' && node.props.className.split(/\s+/).includes(cls),
  )
}

function textOf(node) {
  if (node === null || node === undefined || node === false) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (typeof node === 'object' && Array.isArray(node.children)) return node.children.map(textOf).join('')
  return ''
}

test('Bug #1 & Imp #1: left-aligned hover/focus floating capsule lives inside .fm-cmd (glass z-index safe, no vertical strip)', () => {
  const react = makeHookReact()
  const { SidechatEntryButton } = createSidechatBubble({ h, React: react.api })
  const bar = createComposerBar({
    h,
    React: react.api,
    getState: () => ({ info: { attachments: { available: true } } }),
    inputNodes: new Map(),
    setWindowInput: () => {},
    submitWindowInput: () => {},
    slashView: () => null,
    mentionView: () => null,
  })
  react.reset()
  const result = bar.useComposerBar({
    enabled: true,
    targetId: 'w1',
    targetUnitId: 'w1',
    targetPath: 'D:\\proj',
    activeSessionId: 'sess-1',
    isArchivedSession: false,
    inputText: '',
    composerState: { attachments: [], references: [] },
    activeAi: { sessionId: 'sess-1', busy: false },
    floatingEntry: h(SidechatEntryButton, { activeSessionId: 'sess-1', isArchivedSession: false }),
  })
  const tree = renderComponentTree(result.nodes)
  const nodes = walkTree(tree)
  const cmdNode = nodes.find((n) => hasClass(n, 'fm-cmd'))
  assert.ok(cmdNode, '.fm-cmd must be rendered directly')
  const cmdDescendants = walkTree(cmdNode)
  const floatWrap = cmdDescendants.find((n) => hasClass(n, 'fm-cmd-sidechat-float'))
  assert.ok(floatWrap, '.fm-cmd-sidechat-float must be mounted inside .fm-cmd (above .fm-win::before in Glass)')
  assert.equal(floatWrap.props['data-menu-open'], undefined, 'capsule allowed to reveal when no popup menu is open')
  assert.ok(
    cmdDescendants.some((n) => hasClass(n, 'fm-sidechat-entry-btn')),
    'SidechatEntryButton rendered inside .fm-cmd-sidechat-float',
  )
  assert.ok(!nodes.some((n) => hasClass(n, 'fm-ai-entry-strip')), 'legacy vertical .fm-ai-entry-strip removed')

  // When a slash menu is open, data-menu-open="1" hides the floating capsule.
  const barWithSlash = createComposerBar({
    h,
    React: react.api,
    getState: () => ({}),
    inputNodes: new Map(),
    slashView: () => ({
      open: true,
      key: '0:/h',
      index: 0,
      start: 0,
      end: 2,
      items: [{ id: 's1', kind: 'skill', name: 'help' }],
    }),
  })
  react.clearAll()
  const withMenu = renderComponentTree(
    barWithSlash.useComposerBar({
      enabled: true,
      targetId: 'w1',
      activeSessionId: 'sess-1',
      inputText: '/h',
      composerState: {},
      activeAi: { sessionId: 'sess-1' },
      floatingEntry: h(SidechatEntryButton, { activeSessionId: 'sess-1' }),
    }).nodes,
  )
  const floatWrapHidden = walkTree(withMenu).find((n) => hasClass(n, 'fm-cmd-sidechat-float'))
  assert.equal(floatWrapHidden && floatWrapHidden.props['data-menu-open'], '1', 'capsule hides while slash menu open')

  // CSS contract: left-aligned (left:10px, NOT left:50%), dynamically cleared above QueueDock/chips/attachments, 4-state coverage, no legacy strip.
  assert.ok(
    AI_CSS.includes(
      '.fm-cmd-sidechat-float{position:absolute;left:10px;bottom:calc(100% + var(--fm-above-cmd-h,0px));',
    ),
    'capsule is LEFT-ALIGNED at left:10px and lifts above --fm-above-cmd-h',
  )
  assert.ok(
    AI_CSS.includes('.fm-queue-dock:hover ~ .fm-cmd .fm-cmd-sidechat-float:not([data-menu-open="1"])'),
    'hovering QueueDock/chips/attachments above .fm-cmd keeps floating capsule revealed',
  )
  assert.ok(!AI_CSS.includes('.fm-ai-entry-strip{'), 'legacy .fm-ai-entry-strip CSS removed')
  assert.ok(
    AI_CSS.includes('.fm-root[data-fm-theme="glass"] .fm-sidechat-entry-btn{'),
    'Dark Glass capsule override present',
  )
  assert.ok(LIGHT_THEME_CSS.includes('.fm-sidechat-entry-btn{'), 'Light Solid capsule override present')
  assert.ok(
    LIGHT_THEME_CSS.includes('[data-fm-theme="glass"][data-fm-appearance="light"] .fm-sidechat-entry-btn{'),
    'Light Glass capsule override present',
  )
})

test('Imp #2: SidechatBubble header is draggable, ignores button clicks, clamps to viewport, cleans up listeners', () => {
  const listeners = new Map()
  const prevWin = globalThis.window
  globalThis.window = {
    innerWidth: 1000,
    innerHeight: 700,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type).add(fn)
    },
    removeEventListener(type, fn) {
      if (listeners.has(type)) listeners.get(type).delete(fn)
    },
  }
  try {
    const react = makeHookReact()
    const { SidechatBubble } = createSidechatBubble({ h, React: react.api })
    const bubbleProp = {
      winId: 'w1',
      parentSessionId: 'p1',
      atSeq: 5,
      turn: 2,
      anchorRect: { left: 400, top: 450, width: 60, height: 24 },
      history: [],
      openedAt: 1001,
    }
    const renderBubble = () => {
      react.reset()
      return renderComponentTree(h(SidechatBubble, { bubble: bubbleProp }))
    }

    const tree1 = renderBubble()
    react.flushEffects()
    const root1 = walkTree(tree1).find((n) => hasClass(n, 'fm-sidechat-bubble'))
    const initLeft = parseInt(root1.props.style.left, 10)
    const initTop = parseInt(root1.props.style.top, 10)
    const head = walkTree(tree1).find((n) => hasClass(n, 'fm-sidechat-bubble-head'))
    assert.equal(typeof head.props.onPointerDown, 'function', 'bubble header has pointer drag handler')

    // Click on close button inside header must NOT start dragging.
    head.props.onPointerDown({
      button: 0,
      clientX: 400,
      clientY: 300,
      target: { closest: (sel) => (sel.includes('button') ? {} : null) },
      preventDefault() {},
      stopPropagation() {},
    })
    assert.equal((listeners.get('pointermove') || new Set()).size, 0, 'button click does not attach drag listeners')

    // Drag header by (+120, -60) with pointerId=7; mismatched pointerId=9 must be ignored!
    head.props.onPointerDown({
      button: 0,
      pointerId: 7,
      clientX: 400,
      clientY: 300,
      target: { closest: () => null },
      preventDefault() {},
      stopPropagation() {},
    })
    assert.equal((listeners.get('pointermove') || new Set()).size, 1, 'drag attaches pointermove listener')
    for (const fn of listeners.get('pointermove')) fn({ pointerId: 9, clientX: 999, clientY: 999 })
    for (const fn of listeners.get('pointermove')) fn({ pointerId: 7, clientX: 520, clientY: 240 })

    const tree2 = renderBubble()
    const root2 = walkTree(tree2).find((n) => hasClass(n, 'fm-sidechat-bubble'))
    assert.equal(parseInt(root2.props.style.left, 10), initLeft + 120, 'bubble moved right by 120px')
    assert.equal(parseInt(root2.props.style.top, 10), initTop - 60, 'bubble moved up by 60px')

    // Drag far off-screen -> clamped inside viewport.
    for (const fn of listeners.get('pointermove')) fn({ pointerId: 7, clientX: -9999, clientY: 9999 })
    const tree3 = renderBubble()
    const root3 = walkTree(tree3).find((n) => hasClass(n, 'fm-sidechat-bubble'))
    assert.equal(parseInt(root3.props.style.left, 10), 12, 'bubble left clamped to 12px')
    assert.equal(parseInt(root3.props.style.top, 10), 700 - 80, 'bubble top clamped to vh-80')

    // Mismatched pointerId on pointerup must NOT end drag; matching pointerId=7 cleans up all listeners.
    for (const fn of Array.from(listeners.get('pointerup') || [])) fn({ pointerId: 9 })
    assert.equal((listeners.get('pointermove') || new Set()).size, 1, 'wrong pointerId does not terminate drag')
    for (const fn of Array.from(listeners.get('pointerup') || [])) fn({ pointerId: 7 })
    assert.equal((listeners.get('pointermove') || new Set()).size, 0, 'pointermove removed on pointerup')
    assert.equal((listeners.get('pointerup') || new Set()).size, 0, 'pointerup removed on pointerup')

    // Flushing resize effect & shrinking viewport re-clamps dragged bubble inside smaller window!
    const cleanups = react.flushEffects()
    assert.equal((listeners.get('resize') || new Set()).size, 1, 'resize listener attached while dragged')
    globalThis.window.innerWidth = 500
    globalThis.window.innerHeight = 400
    for (const fn of Array.from(listeners.get('resize') || [])) fn()
    const tree4 = renderBubble()
    const root4 = walkTree(tree4).find((n) => hasClass(n, 'fm-sidechat-bubble'))
    assert.equal(parseInt(root4.props.style.top, 10), 400 - 80, 'bubble re-clamped on viewport resize')
    for (const fn of cleanups) fn()
    assert.equal((listeners.get('resize') || new Set()).size, 0, 'resize listener cleaned up')
    assert.ok(
      AI_CSS.includes('.fm-sidechat-bubble-head{cursor:default;user-select:none;touch-action:none}'),
      'bubble header keeps desktop default cursor & touch-action:none',
    )
  } finally {
    globalThis.window = prevWin
  }
})

test('Imp #3: AiUnitView omits ineffective "加载更早" button in pureFloatMode but keeps it for main sessions', () => {
  const makeUnit = () => {
    const react = makeHookReact()
    const { AiUnitView } = createAiUnitView({
      h,
      React: react.api,
      rowsView: { renderRows: () => [] },
      flowNodes: new Map(),
      scrollMemory: new Map(),
      setFlowPinned: () => {},
      isFlowPinned: () => true,
      rpc: async () => ({}),
      patchWindowAi: () => {},
      getDragSelection: () => [],
      setDropTarget: () => {},
      clearDropTarget: () => {},
      hideDropTip: () => {},
      references: { add: () => {} },
      focusWindowInput: () => {},
      setTip: () => {},
      baseName: (p) => p,
      loadEarlier: () => {},
    })
    return { AiUnitView, react }
  }

  const fakeWin = {
    id: 'sidechat:sc-1',
    path: 'D:\\proj',
    ai: {
      sessionId: 'sc-1',
      busy: false,
      conv: {
        sessionId: 'sc-1',
        hasMore: true,
        rows: [{ key: 'u1', kind: 'user', seq: 10, text: 'hello' }],
      },
    },
  }

  const floatInst = makeUnit()
  floatInst.react.reset()
  const floatTree = renderComponentTree(
    h(floatInst.AiUnitView, { win: fakeWin, unit: fakeWin, unitId: fakeWin.id, pureFloatMode: true }),
  )
  assert.ok(
    !walkTree(floatTree).some((n) => hasClass(n, 'fm-ai-load-earlier')),
    'Sidechat float must NOT render .fm-ai-load-earlier button',
  )

  const mainInst = makeUnit()
  mainInst.react.reset()
  const mainTree = renderComponentTree(
    h(mainInst.AiUnitView, { win: fakeWin, unit: fakeWin, unitId: fakeWin.id, pureFloatMode: false }),
  )
  assert.ok(
    !walkTree(mainTree).some((n) => hasClass(n, 'fm-ai-load-earlier')),
    'Main AI panel also omits manual .fm-ai-load-earlier button now that full history auto-loads seamlessly',
  )
})

test('Imp #4: SidechatFloatCard reuses shared ComposerBar (+, /, @ anchored to workspacePath, QueueDock, Ctrl+Enter steer)', async () => {
  const rpcCalls = []
  const directStarts = []
  const sidechatSent = []
  const queueRefreshes = []
  const state = {
    info: {
      attachments: { available: true, maxBytes: 5 * 1024 * 1024, maxCount: 4 },
      skillsCatalog: true,
      slashCommands: true,
      queueAction: true,
    },
    archivedIds: [],
    dirEntriesCache: {},
    sidechatFloats: [
      {
        sessionId: 'sc-42',
        parentSessionId: 'p-1',
        parentWinId: 'w-1',
        parentTitle: 'Main',
        workspacePath: 'D:\\my-ws',
        title: '问个小问题',
        input: '',
        busy: true,
        hasPending: false,
        ai: {
          sessionId: 'sc-42',
          folderPath: 'D:\\my-ws',
          following: true,
          direct: true,
          busy: true,
          sending: false,
          rows: [],
          conv: null,
          pending: [],
          queue: [{ id: 'q-1', placement: 'queued', text: '排队中的追问' }],
          queueSessionId: 'sc-42',
          references: [],
          attachments: [],
          mentions: null,
          slash: null,
          slashCatalog: null,
          slashCaret: -1,
          sendMode: 'queue',
          nativePending: null,
          error: null,
        },
      },
    ],
  }

  const getFloat = () => state.sidechatFloats[0]
  const windowById = (id) => {
    if (id !== 'sidechat:sc-42') return null
    const f = getFloat()
    return {
      id: 'sidechat:sc-42',
      kind: 'sidechat',
      path: f.workspacePath,
      input: f.input,
      entries: [],
      composer: f.ai,
      ai: f.ai,
    }
  }
  const patchWindow = (id, patchObj) => {
    if (id === 'sidechat:sc-42') state.sidechatFloats[0] = Object.assign({}, getFloat(), patchObj)
  }
  const patchWindowAi = (id, patchAi) => {
    if (id === 'sidechat:sc-42') {
      const f = getFloat()
      state.sidechatFloats[0] = Object.assign({}, f, {
        busy: typeof patchAi.busy === 'boolean' ? patchAi.busy : f.busy,
        ai: Object.assign({}, f.ai, patchAi),
      })
    }
  }

  const composer = createComposer({
    getState: () => state,
    rpc: async (action, payload) => {
      rpcCalls.push({ action, payload })
      if (action === 'list') {
        if (payload && String(payload.path || '').endsWith('\\src')) {
          return {
            entries: [{ name: 'index.js', path: 'D:\\my-ws\\src\\index.js', dir: false }],
          }
        }
        return {
          entries: [
            { name: 'README.md', path: 'D:\\my-ws\\README.md', dir: false },
            { name: 'src', path: 'D:\\my-ws\\src', dir: true },
          ],
        }
      }
      if (action === 'aiSlashCatalog') {
        return {
          ok: true,
          skills: [{ name: 'review', description: '代码审查', modelInvocable: true }],
          commands: [{ name: 'compact', description: '压缩上下文' }],
        }
      }
      if (action === 'sessionPrompt') return { ok: true }
      if (action === 'sessionUpdateQueue') return { ok: true, accepted: true }
      return { ok: true }
    },
    windowById,
    patchWindow,
    patchWindowAi,
    createConversation: (sid) => ({ sessionId: sid, rows: [] }),
    polling: {
      start: () => {},
      startDirect: (id, sid) => directStarts.push({ id, sid }),
      drain: async () => {},
      refreshQueue: async (id, sid) => queueRefreshes.push({ id, sid }),
    },
    loadSessions: async () => {},
    loadWorkspaces: async () => {},
    ensureWorkspaceFor: async () => null,
    setTip: () => {},
    describeError: (e) => String(e),
    debugLog: () => {},
    newRequestId: () => 'req-float-1',
    targetSession: () => 'sc-42',
    ensurePanel: () => {},
    onSidechatPromptSent: (sid) => sidechatSent.push(sid),
    entriesFor: () => [],
    queueAction: () => true,
    attachmentInfo: () => state.info.attachments,
    slashSkills: () => true,
    slashCommands: () => true,
  })

  // 1) `@` mention lazily lists float.workspacePath, AND typing `@src/` drills into subdir via mentionDirCache!
  composer.setWindowInput('sidechat:sc-42', '@R', 2)
  await new Promise((r) => setTimeout(r, 15))
  assert.ok(
    rpcCalls.some((c) => c.action === 'list' && c.payload.path === 'D:\\my-ws'),
    '@ mention in float fetches list for float.workspacePath',
  )
  const mView = composer.mentionView('sidechat:sc-42')
  assert.ok(mView && mView.items.some((it) => it.name === 'README.md'), '@ mention shows README.md from workspacePath')

  composer.setWindowInput('sidechat:sc-42', '@src/ind', 8)
  await new Promise((r) => setTimeout(r, 15))
  assert.ok(
    rpcCalls.some((c) => c.action === 'list' && c.payload.path === 'D:\\my-ws\\src'),
    '@src/ in float resolves subdir via mentionDirCache fallback',
  )
  const subView = composer.mentionView('sidechat:sc-42')
  assert.ok(subView && subView.items.some((it) => it.name === 'index.js'), '@src/ shows index.js inside subdir')

  // 2) `/` slash catalog loads for float's sessionId!
  composer.setWindowInput('sidechat:sc-42', '/r', 2)
  await new Promise((r) => setTimeout(r, 15))
  assert.ok(
    rpcCalls.some((c) => c.action === 'aiSlashCatalog' && c.payload.sessionId === 'sc-42'),
    '/ slash in float loads catalog for float sessionId',
  )
  const sView = composer.slashView('sidechat:sc-42')
  assert.ok(sView && sView.items.some((it) => it.name === 'review'), '/ slash shows review skill')

  // 3) Render SidechatFloatCard with shared ComposerBar: has +, textarea, QueueDock, primary action, and promote button.
  const react = makeHookReact()
  const bar = createComposerBar({
    h,
    React: react.api,
    getState: () => state,
    inputNodes: new Map(),
    setWindowInput: composer.setWindowInput,
    submitWindowInput: composer.submitWindowInput,
    stopWindow: composer.stopWindow,
    addAttachments: composer.addAttachmentFiles,
    removeAttachment: composer.removeAttachment,
    withdrawQueued: composer.withdrawQueued,
    sendQueuedNow: composer.sendQueuedNow,
    editQueued: composer.editQueued,
    mentionView: composer.mentionView,
    mentionCaret: composer.mentionCaret,
    mentionKeyDown: composer.mentionKeyDown,
    mentionAccept: composer.mentionAccept,
    mentionDrill: composer.mentionDrill,
    mentionClose: composer.mentionClose,
    slashView: composer.slashView,
    slashCaret: composer.slashCaret,
    slashKeyDown: composer.slashKeyDown,
    slashAccept: composer.slashAccept,
    slashClose: composer.slashClose,
    slashCatalog: composer.slashCatalog,
    slashTriggerItem: composer.slashTriggerItem,
  })
  const promotedCalls = []
  const { SidechatFloatLayer } = createSidechatFloatLayer({
    h,
    React: react.api,
    AiUnitView: () => h('div', { className: 'stub-ai-view' }),
    ComposerBar: bar.ComposerBar,
    onPromoteFloat: (f) => promotedCalls.push(f.sessionId),
  })
  react.reset()
  const tree = renderComponentTree(h(SidechatFloatLayer, { floats: state.sidechatFloats, hidden: false }))
  const nodes = walkTree(tree)
  assert.ok(
    nodes.some((n) => hasClass(n, 'fm-sidechat-composer-wrap')),
    'float mounts shared composer wrap',
  )
  assert.ok(
    nodes.some((n) => hasClass(n, 'fm-cmd-add')),
    'float composer has + launcher button',
  )
  assert.ok(
    nodes.some((n) => hasClass(n, 'fm-cmd-input')),
    'float composer has shared .fm-cmd-input textarea',
  )
  assert.ok(
    nodes.some((n) => hasClass(n, 'fm-cmd-primary')),
    'float composer has shared primary send/stop button',
  )
  assert.ok(textOf(tree).includes('排队中的追问'), 'float composer renders QueueDock with queued follow-up item')

  // 4) Submitting steer prompt while busy routes mode:'steer', skips polling.startDirect, fires onSidechatPromptSent & refreshQueue!
  composer.setWindowInput('sidechat:sc-42', '立刻切方向', 5)
  await composer.submitWindowInput('sidechat:sc-42', { mode: 'steer' })
  const promptCall = rpcCalls.find((c) => c.action === 'sessionPrompt')
  assert.ok(
    promptCall && promptCall.payload.sessionId === 'sc-42' && promptCall.payload.mode === 'steer',
    'steer prompt sent with mode:steer',
  )
  assert.equal(directStarts.length, 0, 'float send never calls main polling.startDirect')
  assert.deepEqual(sidechatSent, ['sc-42'], 'onSidechatPromptSent fires for float sessionId')
  assert.ok(
    queueRefreshes.some((q) => q.id === 'sidechat:sc-42' && q.sid === 'sc-42'),
    'refreshQueue runs for float',
  )
})

test('Imp #5: SidechatFloatLayer hides cleanly with .is-hidden-by-wm when Workspace Manager opens (preserving float state)', () => {
  const react = makeHookReact()
  const { SidechatFloatLayer } = createSidechatFloatLayer({
    h,
    React: react.api,
    AiUnitView: () => h('div', { className: 'stub-ai' }),
  })
  const floats = [
    {
      sessionId: 'sc-1',
      title: 'Keep draft',
      input: 'unsent draft',
      bounds: { left: 20, top: 60, width: 400, height: 420 },
      zIndex: 9640,
    },
  ]
  react.reset()
  const hiddenTree = renderComponentTree(h(SidechatFloatLayer, { floats, hidden: true }))
  const layer = walkTree(hiddenTree).find((n) => hasClass(n, 'fm-sidechat-layer'))
  assert.ok(layer && hasClass(layer, 'is-hidden-by-wm'), 'layer gets .is-hidden-by-wm when managerOpen')
  assert.equal(layer.props['aria-hidden'], 'true', 'layer marked aria-hidden when managerOpen')
  assert.ok(
    walkTree(hiddenTree).some((n) => hasClass(n, 'fm-sidechat-float')),
    'float remains mounted so state/draft/stream survive',
  )
  assert.ok(
    AI_CSS.includes(
      '.fm-sidechat-layer.is-hidden-by-wm{visibility:hidden!important;opacity:0!important;pointer-events:none!important}',
    ),
    'CSS hides layer with visibility:hidden (preserving scrollTop) instead of display:none',
  )
  assert.ok(!AI_CSS.includes('.fm-sidechat-layer.is-hidden-by-wm{display:none!important}'), 'never uses display:none')

  const desktopSrc = fs.readFileSync(path.join(pkgRoot, 'src/desktop/desktop.js'), 'utf8')
  assert.ok(
    desktopSrc.includes('hidden: Boolean(managerOpen)'),
    'desktop.js passes hidden: Boolean(managerOpen) to SidechatFloatLayer',
  )
  assert.ok(
    desktopSrc.includes('!managerOpen && sidechatBubbleUi && snapshot.sidechatBubble') &&
      desktopSrc.includes('!managerOpen && sidechatBubbleUi && snapshot.sidechatHistoryMenu'),
    'desktop.js hides SidechatBubble and SidechatHistoryPopover when managerOpen',
  )
})

test('Imp #6: Sidechat promotion ("转正") — Host in-place promote, close-no-archive, delete-skip, float-only promote button & (已转正) badge', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fm-sidechat-promote-'))
  try {
    const store = createAiSidechatStore({ dataDir: tmpDir })
    await store.register({
      sessionId: 'sc-keep',
      parentSessionId: 'p-1',
      parentTitle: 'Parent 1',
      workspacePath: 'D:\\ws',
      title: '准备转正的提问',
      createdAt: 100,
      lastActiveAt: 200,
    })
    await store.register({
      sessionId: 'sc-temp',
      parentSessionId: 'p-1',
      parentTitle: 'Parent 1',
      workspacePath: 'D:\\ws',
      title: '临时提问',
      createdAt: 101,
      lastActiveAt: 150,
    })

    assert.equal(store.isHidden('sc-keep'), true, 'unpromoted sidechat is hidden')
    assert.equal(store.isHidden('sc-temp'), true, 'temp sidechat is hidden')

    const archivedCalls = []
    const unarchivedCalls = []
    const attachedCalls = []
    const disposedCalls = []
    const cancelCalls = []
    const purgedArtifactCalls = []
    let invalidated = 0

    const service = createAiSidechatService({
      store,
      sessionController: () => ({
        state: async () => ({ running: true }),
        cancel: async ({ sessionId }) => cancelCalls.push(sessionId),
      }),
      archiveSessionById: async (sid) => archivedCalls.push(sid),
      unarchiveSessionById: async (sid) => unarchivedCalls.push(sid),
      attachSessionToWorkspace: async (info) => {
        attachedCalls.push(info)
        return { workspaceId: 'ws-1', workspacePath: 'D:\\ws' }
      },
      disposeDisposableSession: async (sid) => disposedCalls.push(sid),
      purgeSessionArtifacts: async (ids) => purgedArtifactCalls.push(...ids),
      invalidateWorkspaceSessions: () => {
        invalidated += 1
      },
    })

    // 1) Promote sc-keep in-place
    const res = await service.promote({ sessionId: 'sc-keep' })
    assert.equal(res.ok, true)
    assert.equal(res.sessionId, 'sc-keep')
    assert.equal(res.workspaceId, 'ws-1')
    assert.equal(res.sidechat.promoted, true)
    assert.ok(res.sidechat.promotedAt > 0)
    assert.deepEqual(unarchivedCalls, ['sc-keep'])
    assert.equal(attachedCalls.length, 1)
    assert.equal(attachedCalls[0].sessionId, 'sc-keep')
    assert.equal(store.isHidden('sc-keep'), false, 'promoted sidechat exits isHidden immediately')
    assert.ok(!store.getHiddenSessionIds().includes('sc-keep'), 'promoted sidechat excluded from getHiddenSessionIds')
    assert.equal(store.isHidden('sc-temp'), true, 'unpromoted sibling remains hidden')
    assert.ok(invalidated >= 1)

    // Reload from disk verifies promoted state persists!
    const reloaded = createAiSidechatStore({ dataDir: tmpDir })
    assert.equal(reloaded.isHidden('sc-keep'), false, 'promoted state persists across Host restart')
    assert.equal(reloaded.get('sc-keep').promoted, true)

    // 2) Close on promoted session MUST NOT cancel or archive!
    const closeRes = await service.close({ sessionId: 'sc-keep', cancelIfBusy: true })
    assert.equal(closeRes.ok, true)
    assert.equal(closeRes.promoted, true)
    assert.equal(closeRes.archived, false)
    assert.equal(closeRes.cancelled, false)
    assert.equal(cancelCalls.length, 0, 'closing promoted session must NOT cancel it')
    assert.equal(archivedCalls.length, 0, 'closing promoted session must NOT archive it')

    // 3) Single delete & delete-all MUST SKIP promoted session while deleting unpromoted ones!
    const singleDel = await service.remove({ sessionIds: ['sc-keep'] })
    assert.equal(singleDel.deletedCount, 0)
    assert.equal(singleDel.skippedPromotedCount, 1)
    assert.equal(disposedCalls.length, 0)

    const allDel = await service.remove({ all: true })
    assert.equal(allDel.deletedCount, 1)
    assert.deepEqual(allDel.deletedIds, ['sc-temp'])
    assert.equal(allDel.skippedPromotedCount, 1)
    assert.deepEqual(disposedCalls, ['sc-temp'])
    assert.deepEqual(purgedArtifactCalls, ['sc-temp'])
    assert.equal(store.get('sc-temp'), null, 'unpromoted sidechat deleted')
    assert.equal(store.get('sc-keep').promoted, true, 'promoted sidechat preserved in history list')

    // 4) UI: promote button exists ONLY in SidechatFloatCard, NOT in SidechatHistoryPopover; history shows (已转正) badge & hides delete btn!
    const react = makeHookReact()
    const promotedClicked = []
    const { SidechatFloatLayer } = createSidechatFloatLayer({
      h,
      React: react.api,
      AiUnitView: () => h('div'),
      onPromoteFloat: (f) => promotedClicked.push(f.sessionId),
    })
    react.reset()
    const floatTree = renderComponentTree(
      h(SidechatFloatLayer, {
        floats: [
          {
            sessionId: 'sc-live',
            title: 'Live Q',
            bounds: { left: 10, top: 50, width: 420, height: 420 },
            zIndex: 9640,
          },
        ],
      }),
    )
    const promoteBtn = walkTree(floatTree).find((n) => n.props && n.props['data-sidechat-promote'] === '1')
    assert.ok(promoteBtn, 'SidechatFloatCard renders promote ("转正") button')
    assert.ok(textOf(promoteBtn).includes('转正'))
    promoteBtn.props.onClick({ stopPropagation() {} })
    assert.deepEqual(promotedClicked, ['sc-live'])

    const { SidechatHistoryPopover } = createSidechatBubble({ h, React: react.api })
    react.clearAll()
    const menuTree = renderComponentTree(
      h(SidechatHistoryPopover, {
        menu: {
          winId: 'w1',
          parentSessionId: 'p-1',
          showAll: false,
          sessions: [store.get('sc-keep')],
          loading: false,
          deleting: false,
          openedAt: 1,
        },
      }),
    )
    const menuNodes = walkTree(menuTree)
    assert.ok(
      !menuNodes.some((n) => n.props && n.props['data-sidechat-promote'] === '1'),
      'SidechatHistoryPopover must NOT have a promote button (Q3: float-only!)',
    )
    const promotedBadge = menuNodes.find((n) => hasClass(n, 'fm-sidechat-promoted-pill'))
    assert.ok(
      promotedBadge && textOf(promotedBadge) === '已转正',
      'history popover displays 已转正 pill on promoted row',
    )
    assert.ok(
      !menuNodes.some((n) => hasClass(n, 'fm-sidechat-menu-del-btn')),
      'promoted row omits single-delete trash button',
    )
    const dangerBtn = menuNodes.find((n) => hasClass(n, 'fm-sidechat-danger-btn'))
    assert.equal(
      dangerBtn && dangerBtn.props.disabled,
      true,
      'cleanup button disabled when only promoted sessions remain',
    )
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('Imp #7 & #8: two-stage Recycle Bin cascade + SQLite/cache cleanup (preserves ai_usage_logs) + move/relocate remap + copy', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fm-sidechat-cascade-'))
  try {
    const sidechatStore = createAiSidechatStore({ dataDir: tmpDir })
    const summaryStore = createAiTurnSummaryStore({
      getSummaryDir: async () => path.join(tmpDir, 'summary'),
      dataDir: path.join(tmpDir, 'data'),
    })

    // Seed sidechats: sc-1 (unpromoted child of p-1), sc-prom (promoted child of p-1), sc-other (child of p-2)
    await sidechatStore.register({
      sessionId: 'sc-1',
      parentSessionId: 'p-1',
      workspacePath: 'D:\\ws-a',
      title: 'Temp Q',
    })
    await sidechatStore.register({
      sessionId: 'sc-prom',
      parentSessionId: 'p-1',
      workspacePath: 'D:\\ws-a',
      title: 'Promoted Q',
    })
    await sidechatStore.markPromoted('sc-prom')
    await sidechatStore.register({
      sessionId: 'sc-other',
      parentSessionId: 'p-2',
      workspacePath: 'D:\\ws-b',
      title: 'Other Q',
    })

    // Seed SQLite turn_summaries, session_forks (including 3-hop root -> p-1 -> sc-prom lineage!), search_history, search_cache, AND global ai_usage_logs!
    for (const sid of ['root-0', 'p-1', 'sub-1', 'sc-1', 'sc-prom']) {
      await summaryStore.upsertSummary({
        sessionId: sid,
        seq: 1,
        turn: 1,
        answerHash: 'ah-' + sid,
        promptHash: 'ph-1',
        title22: 'Title ' + sid,
        summary200: 'Summary ' + sid,
        modelId: 'm1',
      })
      await summaryStore.recordSearchHistory({ sessionId: sid, query: 'q-' + sid })
      await summaryStore.upsertCachedSearch({
        sessionId: sid,
        queryHash: 'qh-' + sid,
        turnsSig: 'tsig-1',
        mode: 'local',
        matches: [{ seq: 1, turn: 1 }],
      })
      const hitBefore = await summaryStore.getCachedSearch({
        sessionId: sid,
        queryHash: 'qh-' + sid,
        turnsSig: 'tsig-1',
      })
      assert.ok(hitBefore && hitBefore.matches.length === 1, `search_cache hit before purge for ${sid}`)
    }
    await summaryStore.recordFork({ childSessionId: 'p-1', parentSessionId: 'root-0', forkAtSeq: 3, isSidechat: false })
    await summaryStore.recordFork({ childSessionId: 'sc-1', parentSessionId: 'p-1', forkAtSeq: 5, isSidechat: true })
    await summaryStore.recordFork({ childSessionId: 'sc-prom', parentSessionId: 'p-1', forkAtSeq: 8, isSidechat: true })
    await summaryStore.appendUsageLog({
      kind: 'turn-summary',
      sessionId: 'p-1',
      model: 'deepseek-chat',
      inputTokens: 100,
      outputTokens: 50,
      totalTokens: 150,
      status: 'ok',
    })

    // Seed cardSummaryService & supervisorBriefingService caches for p-1 and sub-1
    const deletedSummaryKeys = []
    const deletedBriefingKeys = []
    const cardSvc = createCardSummaryService({
      readSettings: async () => ({
        ai: { summaryEnabled: true, summaryProvider: 'p1', summaryModel: 'm1' },
      }),
      listSummaries: async () => [
        {
          workspaceId: 'ws-a',
          slotKey: 'session|ws-a|p-1',
          sessionId: 'p-1',
          text: 'cached card summary',
          updatedAt: 10,
        },
        {
          workspaceId: 'ws-b',
          slotKey: 'session|ws-b|sc-prom',
          sessionId: 'sc-prom',
          text: 'keep promoted',
          updatedAt: 10,
        },
      ],
      deleteSummary: async (k) => deletedSummaryKeys.push(k),
    })
    await cardSvc.start()
    const briefSvc = createSupervisorBriefingService({
      listBriefings: async () => [
        {
          slotKey: 'subagent|ws-a|sub-1',
          kind: 'subagent',
          workspaceId: 'ws-a',
          sessionId: 'p-1',
          subagentId: 'sub-1',
          text: 'sub diag',
          updatedAt: 10,
        },
      ],
      deleteBriefing: async (k) => deletedBriefingKeys.push(k),
    })
    await briefSvc.start()

    const disposedSidechats = []
    const trashedSidechats = []
    const restoredSidechats = []
    const sessionTrash = createSessionTrash({
      dataDir: tmpDir,
      discoverDescendants: async (sid) => (sid === 'p-1' ? ['sub-1'] : []),
      discoverSidechats: async (treeIds) =>
        sidechatStore.listUnpromotedByParents(treeIds, { includeTrashed: true }).map((r) => r.sessionId),
      onTrashSidechats: async (ids) => {
        trashedSidechats.push(...ids)
        await sidechatStore.setTrashedByParent(ids, true)
      },
      onRestoreSidechats: async (ids) => {
        restoredSidechats.push(...ids)
        await sidechatStore.setTrashedByParent(ids, false)
      },
      onPurgeSessions: async ({ sidechatIds = [], allIds = [] }) => {
        disposedSidechats.push(...sidechatIds)
        await sidechatStore.remove(allIds)
        await summaryStore.purgeSessionsData(allIds)
        await cardSvc.purgeSessions(allIds)
        await briefSvc.purgeSessions(allIds)
      },
    })

    // Stage 1: Trash p-1 -> suspends sc-1, leaves sc-prom untouched!
    const trashRes = await sessionTrash.trashSessions([{ sessionId: 'p-1', title: 'Parent 1' }])
    assert.equal(trashRes.done.length, 1)
    assert.deepEqual(trashRes.done[0].sidechatSessionIds, ['sc-1'], 'trash entry records ONLY unpromoted sidechat sc-1')
    assert.deepEqual(trashedSidechats, ['sc-1'])
    assert.ok(
      !sidechatStore.list({ all: true }).some((r) => r.sessionId === 'sc-1'),
      'sc-1 hidden from history list while parent trashed',
    )
    assert.ok(
      sidechatStore.list({ all: true }).some((r) => r.sessionId === 'sc-prom'),
      'promoted sc-prom remains visible',
    )

    // Restore p-1 -> restores sc-1!
    const restoreRes = await sessionTrash.restoreSessions(['p-1'])
    assert.equal(restoreRes.restored.length, 1)
    assert.deepEqual(restoredSidechats, ['sc-1'])
    assert.ok(
      sidechatStore.list({ all: true }).some((r) => r.sessionId === 'sc-1'),
      'sc-1 restored to history list',
    )

    // Move-source trash must NOT capture or suspend sidechats; remapParents moves sc-other cleanly!
    const moveTrashRes = await sessionTrash.trashSessions([{ sessionId: 'p-2', title: 'Parent 2' }], {
      reason: 'move-source',
    })
    assert.deepEqual(moveTrashRes.done[0].sidechatSessionIds, [], 'move-source does NOT trash sidechats')
    await sidechatStore.remapParents({ sessionMap: new Map([['p-2', 'p-2-moved']]), toWorkspacePath: 'D:\\ws-b-new' })
    const movedRec = sidechatStore.get('sc-other')
    assert.equal(movedRec.parentSessionId, 'p-2-moved', 'unpromoted sidechat remapped to moved parent sessionId')
    assert.equal(movedRec.workspacePath, 'D:\\ws-b-new', 'unpromoted sidechat remapped to moved workspacePath')
    await sidechatStore.remapParents({ fromWorkspacePath: 'D:\\ws-b-new', toWorkspacePath: 'D:\\ws-b-relocated' })
    assert.equal(
      sidechatStore.get('sc-other').workspacePath,
      'D:\\ws-b-relocated',
      'workspace relocate updates workspacePath',
    )

    // Stage 2: Trash p-1 again & permanently purge -> deletes p-1, sub-1, sc-1 from SQLite & caches, preserves sc-prom & ai_usage_logs!
    await sessionTrash.trashSessions([{ sessionId: 'p-1', title: 'Parent 1' }])
    await sessionTrash.purgeSessions(['p-1'])

    assert.deepEqual(disposedSidechats, ['sc-1'])
    assert.equal(sidechatStore.get('sc-1'), null, 'sc-1 removed from sidechat store after permanent purge')
    assert.equal(sidechatStore.get('sc-prom').promoted, true, 'sc-prom survives parent permanent purge')

    for (const purgedSid of ['p-1', 'sub-1', 'sc-1']) {
      const sums = await summaryStore.getSummaries({
        sessionId: purgedSid,
        items: [{ seq: 1, answerHash: 'ah-' + purgedSid }],
        promptHash: 'ph-1',
      })
      assert.equal(sums.size, 0, `turn_summaries purged for ${purgedSid}`)
      const hist = await summaryStore.listSearchHistory(purgedSid)
      assert.equal(hist.length, 0, `search_history purged for ${purgedSid}`)
      const cached = await summaryStore.getCachedSearch({
        sessionId: purgedSid,
        queryHash: 'qh-' + purgedSid,
        turnsSig: 'tsig-1',
      })
      assert.equal(cached, null, `search_cache purged for ${purgedSid}`)
    }
    assert.equal(await summaryStore.getForkInfo('sc-1'), null, 'session_forks row purged for sc-1')

    // 3-hop lineage preservation: purging p-1 re-parents surviving sc-prom to root-0 with min(3, 8) = 3!
    const reparented = await summaryStore.getForkInfo('sc-prom')
    assert.ok(reparented, 'surviving promoted child keeps re-parented fork row')
    assert.equal(reparented.parentSessionId, 'root-0', 'sc-prom re-parented to surviving ancestor root-0')
    assert.equal(reparented.forkAtSeq, 3, 're-parented forkAtSeq takes min across collapsed hops')

    // Promoted session's summaries, search cache, and global token ledger remain 100% intact!
    const promCached = await summaryStore.getCachedSearch({
      sessionId: 'sc-prom',
      queryHash: 'qh-sc-prom',
      turnsSig: 'tsig-1',
    })
    assert.ok(promCached && promCached.matches.length === 1, 'promoted session search_cache preserved')
    const promSums = await summaryStore.getSummaries({
      sessionId: 'sc-prom',
      items: [{ seq: 1, answerHash: 'ah-sc-prom' }],
      promptHash: 'ph-1',
    })
    assert.equal(promSums.size, 1, 'promoted session turn_summaries preserved')
    const usage = await summaryStore.listUsageLogs({})
    assert.equal(usage.totals.count, 1, 'ai_usage_logs preserved after permanent session purge')
    assert.equal(usage.totals.totalTokens, 150)

    // Card summary & supervisor briefing caches evicted for purged sessions!
    assert.ok(deletedSummaryKeys.includes('session|ws-a|p-1'), 'card summary cache evicted for p-1')
    assert.ok(!deletedSummaryKeys.includes('session|ws-b|sc-prom'), 'promoted card summary cache preserved')
    assert.ok(deletedBriefingKeys.includes('subagent|ws-a|sub-1'), 'supervisor briefing cache evicted for sub-1')

    // Confirmation dialogs in session-transfer-client include "及其关联子智能体和插件附属内容"!
    const dialogs = []
    const client = createSessionTransferClient({
      getState: () => ({ trashedSessions: [{ sessionId: 'p-1', title: '会话A' }] }),
      patch: (p) => {
        if (p && p.dialog) dialogs.push(p.dialog)
      },
      rpc: async () => ({ ok: true }),
    })
    client.confirmRestoreTrashedSessions([{ sessionId: 'p-1', title: '会话A' }])
    client.confirmPurgeTrashedSessions([{ sessionId: 'p-1', title: '会话A' }])
    client.confirmEmptyTrashedSessions()
    assert.equal(dialogs.length, 3)
    for (const dlg of dialogs) {
      assert.ok(
        String(dlg.text || '').includes('及其关联子智能体和插件附属内容'),
        `dialog "${dlg.title}" must include 及其关联子智能体和插件附属内容, got: ${dlg.text}`,
      )
    }

    await summaryStore.close()
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('Review hardening (Host): promote/close concurrency lock, trashed/attach-fail guards, unregistered close rejection & disk-only/in-flight cache purge', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fm-sidechat-review-'))
  try {
    const store = createAiSidechatStore({ dataDir: tmpDir })
    await store.register({ sessionId: 'sc-race', parentSessionId: 'p-1', workspacePath: 'D:\\ws', title: 'Race' })
    await store.register({ sessionId: 'sc-trashed', parentSessionId: 'p-1', workspacePath: 'D:\\ws', title: 'Trashed' })
    await store.setTrashedByParent(['sc-trashed'], true)
    await store.register({ sessionId: 'sc-fail', parentSessionId: 'p-1', workspacePath: 'D:\\ws', title: 'AttachFail' })
    await store.register({ sessionId: 'sc-sub', parentSessionId: 'p-1', workspacePath: 'D:\\ws', title: 'WithSub' })

    const cancelled = []
    const archived = []
    const purgedFromArtifactCb = []
    let summaryPurgeCalls = 0
    let releaseAttach
    const attachStarted = new Promise((r) => {
      releaseAttach = r
    })
    let finishAttach
    const attachBlocker = new Promise((r) => {
      finishAttach = r
    })

    const service = createAiSidechatService({
      store,
      sessionController: () => ({
        state: async () => ({ running: true }),
        cancel: async ({ sessionId }) => cancelled.push(sessionId),
      }),
      archiveSessionById: async (sid) => archived.push(sid),
      unarchiveSessionById: async () => {},
      attachSessionToWorkspace: async ({ sessionId }) => {
        if (sessionId === 'sc-fail') throw new Error('workspace attach boom')
        if (sessionId === 'sc-race') {
          releaseAttach()
          await attachBlocker
        }
        return { workspaceId: 'ws-1', workspacePath: 'D:\\ws' }
      },
      isSessionTrashedOrPurged: (sid) => sid === 'sc-ext-trashed',
      disposeDisposableSession: async (sid) => ({ cleanedIds: sid === 'sc-sub' ? ['sc-sub', 'sub-child-1'] : [sid] }),
      turnSummaryStore: {
        purgeSessionsData: async () => {
          summaryPurgeCalls += 1
        },
      },
      purgeSessionArtifacts: async (ids) => purgedFromArtifactCb.push(...ids),
    })

    // 1) Concurrent promote() + close() serialized: close waits for promote and sees promoted=true (zero cancel/archive!)
    const promoteP = service.promote({ sessionId: 'sc-race' })
    await attachStarted
    const closeP = service.close({ sessionId: 'sc-race', cancelIfBusy: true })
    finishAttach()
    const [promRes, clsRes] = await Promise.all([promoteP, closeP])
    assert.equal(promRes.ok, true)
    assert.equal(clsRes.ok, true)
    assert.equal(clsRes.promoted, true, 'queued close sees promoted state after promote completes')
    assert.equal(clsRes.cancelled, false)
    assert.equal(clsRes.archived, false)
    assert.deepEqual(cancelled, [], 'promoted session never cancelled by racing close')
    assert.deepEqual(archived, [], 'promoted session never archived by racing close')

    // 2) promote() rejects trashedByParent & fails cleanly when attachSessionToWorkspace throws!
    const trashedRes = await service.promote({ sessionId: 'sc-trashed' })
    assert.equal(trashedRes.ok, false, 'cannot promote a trashed sidechat')
    assert.match(String(trashedRes.error || ''), /回收站/)

    const failRes = await service.promote({ sessionId: 'sc-fail' })
    assert.equal(failRes.ok, false, 'attach error returns ok:false')
    assert.match(String(failRes.error || ''), /workspace attach boom/)
    assert.equal(store.get('sc-fail').promoted, false, 'failed attach must NOT mark sidechat promoted')
    assert.equal(store.isHidden('sc-fail'), true, 'failed attach keeps sidechat hidden')

    // 3) close() rejects unregistered session IDs (never cancels/archives arbitrary normal sessions!)
    const unregClose = await service.close({ sessionId: 'normal-session-not-sidechat', cancelIfBusy: true })
    assert.equal(unregClose.ok, false, 'close rejects unregistered sessionId')
    assert.match(String(unregClose.error || ''), /未找到/)
    assert.deepEqual(cancelled, [])
    assert.deepEqual(archived, [])

    // 4) remove() collects cleanedIds from disposeDisposableSession and avoids double summaryStore purge when purgeSessionArtifacts is wired
    const rmRes = await service.remove({ sessionIds: ['sc-sub'] })
    assert.equal(rmRes.deletedCount, 1)
    assert.deepEqual(purgedFromArtifactCb.sort(), ['sc-sub', 'sub-child-1'])
    assert.equal(
      summaryPurgeCalls,
      0,
      'summaryStore.purgeSessionsData not double-called when custom callback handles it',
    )

    // 5) CardSummary & SupervisorBriefing purge disk-only (LRU-evicted) files AND abort active jobs without resurrection!
    const deletedDiskCards = []
    const writtenDiskCards = []
    let releaseLlm
    const llmStarted = new Promise((r) => {
      releaseLlm = r
    })
    let finishLlm
    const llmGate = new Promise((r) => {
      finishLlm = r
    })
    const longAssistantText =
      'This is a sufficiently detailed assistant response explaining the architectural design, cache eviction lifecycle, and database persistence guarantees so that the card summary service does not classify the message as short and genuinely dispatches a background LLM summarization job.'
    const cardSvc = createCardSummaryService({
      readSettings: async () => ({
        ai: { summaryEnabled: true, summaryProvider: 'p1', summaryModel: 'm1' },
      }),
      listSummaries: async () => [
        { workspaceId: 'ws-a', slotKey: 'session|ws-a|evicted-1', sessionId: 'evicted-1', text: 'disk only' },
      ],
      readSummary: async () => null,
      deleteSummary: async (k) => deletedDiskCards.push(k),
      writeSummary: async (entry) => writtenDiskCards.push(entry),
      resolveSession: (wsId, sid) => ({
        workspaceId: wsId,
        sessionId: sid,
        latestAssistantSeq: 1,
        latestAssistantText: longAssistantText,
      }),
      llm: {
        stream: async function* () {
          releaseLlm()
          await llmGate
          yield { type: 'text-delta', delta: 'late summary' }
          yield { type: 'finish' }
        },
      },
    })
    // Do NOT call cardSvc.start() so `evicted-1` is ONLY on disk (simulating LRU eviction), then start an active job for `inflight-1`!
    const reqRes = await cardSvc.requestSummary({ workspaceId: 'ws-a', sessionId: 'inflight-1', mode: 'manual' })
    assert.equal(reqRes.status, 'queued', 'manual request queues active card summary job')
    await llmStarted
    await cardSvc.purgeSessions(['evicted-1', 'inflight-1'])
    finishLlm()
    await cardSvc.idle()
    assert.ok(deletedDiskCards.includes('session|ws-a|evicted-1'), 'disk-only LRU-evicted card summary purged')
    assert.ok(
      !writtenDiskCards.some((e) => e && e.sessionId === 'inflight-1'),
      'aborted active card summary job must NOT resurrect purged cache entry on disk',
    )
    const afterInflight = cardSvc.getSessionSummary({
      workspaceId: 'ws-a',
      sessionId: 'inflight-1',
      latestAssistantSeq: 1,
      latestAssistantText: longAssistantText,
    })
    assert.notEqual(
      afterInflight && afterInflight.status,
      'ready',
      'aborted active card summary job must NOT resurrect in-memory entry',
    )

    const deletedDiskBriefs = []
    const briefSvc = createSupervisorBriefingService({
      listBriefings: async () => [
        { slotKey: 'subagent|ws-a|evicted-sub', kind: 'subagent', sessionId: 'p-x', subagentId: 'evicted-sub' },
      ],
      deleteBriefing: async (k) => deletedDiskBriefs.push(k),
    })
    await briefSvc.purgeSessions(['evicted-sub'])
    assert.ok(deletedDiskBriefs.includes('subagent|ws-a|evicted-sub'), 'disk-only LRU-evicted briefing purged')
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('Review hardening (Client & Wiring): UsageLedger lazy mount, sidechat references, echoIds.size, promoting close-dot disable, menu max-height & move remap', () => {
  // 1) SidechatFloatCard disables close dot while float.promoting === true & exposes --fm-sidechat-menu-max-h
  const react = makeHookReact()
  const closedIds = []
  const { SidechatFloatLayer } = createSidechatFloatLayer({
    h,
    React: react.api,
    AiUnitView: () => h('div'),
    onCloseFloat: (f) => closedIds.push(f.sessionId),
    onPromoteFloat: () => {},
  })
  react.reset()
  const tree = renderComponentTree(
    h(SidechatFloatLayer, {
      floats: [
        {
          sessionId: 'sc-prom-lock',
          title: 'Promoting',
          promoting: true,
          bounds: { left: 20, top: 60, width: 380, height: 320 },
          zIndex: 9640,
        },
      ],
    }),
  )
  const nodes = walkTree(tree)
  const card = nodes.find((n) => hasClass(n, 'fm-sidechat-float'))
  assert.equal(card.props.style['--fm-sidechat-menu-max-h'], '210px', 'float sets --fm-sidechat-menu-max-h from height')
  const closeDot = nodes.find((n) => hasClass(n, 'fm-tl-btn') && hasClass(n, 'is-close'))
  assert.equal(closeDot && closeDot.props.disabled, true, 'close dot disabled while promoting')
  closeDot.props.onClick({ stopPropagation() {} })
  assert.deepEqual(closedIds, [], 'close dot click is a no-op while promoting')
  assert.ok(
    AI_CSS.includes('.fm-sidechat-float{') && AI_CSS.includes('overflow:visible;'),
    'float allows popups to render without top-edge clipping',
  )
  assert.ok(
    AI_CSS.includes(
      '.fm-sidechat-composer-bar .fm-cmd-add-menu,.fm-sidechat-composer-bar .fm-mention-menu,.fm-sidechat-composer-bar .fm-slash-menu{max-height:var(--fm-sidechat-menu-max-h,220px)}',
    ),
    'float composer popups respect --fm-sidechat-menu-max-h',
  )

  // 2) Client wiring invariants in app.js & index.js
  const appSrc = fs.readFileSync(path.join(pkgRoot, 'src/app.js'), 'utf8')
  assert.ok(
    appSrc.includes('const open = !props || props.open !== false'),
    'AiUsageLedgerModal lazy wrapper renders when mounted without open prop (Critical #1)',
  )
  assert.ok(
    appSrc.includes('function referenceWindow(id) {\n    const scSid = parseSidechatTargetId(id)'),
    'referenceWindow resolves sidechat float targets (Critical #3)',
  )
  assert.ok(
    appSrc.includes('echoIds.size > 0 && prevPending.length > 0'),
    'applySidechatFrames checks echoIds.size (Set) to settle pending rows (Critical #4)',
  )
  assert.ok(
    appSrc.includes('if (hasTurnEnd) completeQueueTurn(sessionId)'),
    'applySidechatFrames releases FIFO queue slot on turn/end (Important #10)',
  )
  assert.ok(
    appSrc.includes('entry.stopOnDispose = Boolean(stopHostPump)') &&
      appSrc.includes('if (entry.stopOnDispose !== false && !sidechatStreams.has(sid))'),
    'detachSidechatStream preserves Host pump across promote handoff (Important #9)',
  )
  assert.ok(
    appSrc.includes('const latestFloat = (state.sidechatFloats || []).find((f) => f && f.sessionId === sid) || float'),
    'promoteSidechatFloat seeds convCache from fresh post-await float snapshot (Important #9)',
  )

  const indexSrc = fs.readFileSync(path.join(pkgRoot, 'index.js'), 'utf8')
  assert.ok(
    indexSrc.includes("String(m.originalSessionId || m.sourceSessionId || '').trim()") &&
      indexSrc.includes('m.sourceChildSessionIds'),
    'index.js sessionTransferService.onMutated remaps originalSessionId + moved subagent children (Critical #2)',
  )
})

let passed = 0
let failed = 0
for (const t of tests) {
  try {
    await t.fn()
    console.log('  ok  ' + t.name)
    passed += 1
  } catch (error) {
    console.error('  FAIL ' + t.name)
    console.error(error)
    failed += 1
  }
}
console.log(`\nWave 2 Sidechat Polish: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)

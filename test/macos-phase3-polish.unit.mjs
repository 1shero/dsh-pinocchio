// Phase 3 macOS Motion, Reduced-Motion, SF SVG Chrome Icons & Copy Polish Unit Tests.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { MOTION_CSS } from '../src/ui/styles/motion.js'
import { AI_CSS } from '../src/ui/styles/ai.js'
import { DESKTOP_BASE_CSS } from '../src/ui/styles/desktop.js'
import { TOKENS_CSS } from '../src/ui/styles/tokens.js'
import { TOASTER_CSS } from '../src/ui/styles-toaster.js'
import { LIGHT_THEME_CSS } from '../src/ui/styles-light.js'
import { createControlCenter } from '../src/desktop/control-center.js'
import { createUpstreamBoardFloatLayer } from '../src/upstream/board-float.js'
import { createMarkdownView } from '../src/markdown/view.js'
import { createCompactDiagProbe } from '../src/core/compact-diag.js'
import { createDiagnosticErrorBoundary } from '../src/ui/error-boundary.js'
import { createToasterRail } from '../src/toaster/rail.js'
import {
  OVERLAY_SCROLL_HIDE_EVENT,
  OVERLAY_SCROLL_HOT_ZONE_PX,
  OVERLAY_SCROLL_IDLE_MS,
  OVERLAY_SCROLL_SYNC_EVENT,
  computeOverlayThumb,
  createOverlayScrollbarController,
  detectScrollableAxes,
  isEdgeHotZoneHit,
  isExcludedScrollbarElement,
  isHiddenByAncestor,
  notifyOverlayScrollbarHide,
  notifyOverlayScrollbarSync,
  resolveOverlayZIndex,
} from '../src/ui/overlay-scrollbar.js'
import { shouldWriteLogEvent } from '../lib/host-log.js'
import {
  diagnosticsPulseSvg,
  flagAuditSvg,
  focusCardSvg,
  graphBoardSvg,
  gridViewSvg,
  historyClockSvg,
  listViewSvg,
  newspaperSvg,
  paperclipSvg,
  settingsGearSvg,
} from '../src/ui/chrome-icons.js'

const h = (type, props, ...children) => ({
  type,
  props: props || {},
  children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false),
})

function expand(node) {
  if (!node || typeof node !== 'object') return node
  if (Array.isArray(node)) return node.map(expand)
  if (typeof node.type === 'function') {
    return expand(node.type({ ...(node.props || {}), children: node.children }))
  }
  return {
    ...node,
    children: Array.isArray(node.children) ? node.children.map(expand) : [],
  }
}

function findAll(node, pred, out = []) {
  if (!node || typeof node !== 'object') return out
  if (pred(node)) out.push(node)
  if (Array.isArray(node.children)) {
    for (const child of node.children) findAll(child, pred, out)
  }
  return out
}

function textOf(node) {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node.children)) return node.children.map(textOf).join('')
  return ''
}

function makeFakeReact() {
  const states = []
  let idx = 0
  return {
    reset() {
      idx = 0
    },
    useState(init) {
      const i = idx++
      if (states.length <= i) states.push(typeof init === 'function' ? init() : init)
      return [
        states[i],
        (v) => {
          states[i] = typeof v === 'function' ? v(states[i]) : v
        },
      ]
    },
    useRef(init) {
      return { current: init }
    },
    useEffect() {},
    useLayoutEffect() {},
    useMemo(fn) {
      return fn()
    },
    useCallback(fn) {
      return fn
    },
    Fragment: 'fragment',
  }
}

let passed = 0
function test(name, fn) {
  fn()
  passed += 1
  console.log('  ok ', name)
}

console.log('macOS Phase 3 Motion, Icons & Copy Polish Unit Tests')

test('Dead @keyframes fmPulse, reduced-motion hooks & menu exit timing are fixed', () => {
  assert.ok(AI_CSS.includes('@keyframes fmPulse{'), 'AI_CSS defines @keyframes fmPulse')
  assert.ok(
    AI_CSS.includes('.fm-root[data-fm-reduced-motion="1"] .fm-ai-shimmer-active{animation:none;'),
    'AI shimmer obeys Control Center reduced-motion attribute',
  )
  assert.ok(
    DESKTOP_BASE_CSS.includes('.fm-root[data-fm-reduced-motion="1"] .fm-file-op-fill.indeterminate{animation:none;'),
    'indeterminate progress obeys Control Center reduced-motion attribute',
  )
  const notifMotionSrc = readFileSync(new URL('../src/ui/notif-motion.js', import.meta.url), 'utf8')
  assert.ok(
    notifMotionSrc.includes('.fm-root[data-fm-reduced-motion="1"]'),
    'notif-motion.js checks Control Center reduced-motion toggle',
  )
  const desktopSrc = readFileSync(new URL('../src/desktop/desktop.js', import.meta.url), 'utf8')
  assert.ok(
    desktopSrc.includes('usePresence(React, Boolean(snapshot.menu), 135, snapshot.menu)'),
    'desktop menuPres uses 135ms matching 130ms fm-pop-close animation',
  )
})

test('Complete macOS modal/sheet/drawer/popover animations, disclosure reveals & micro-press are registered', () => {
  for (const needle of [
    '@keyframes fm-backdrop-in{',
    '@keyframes fm-backdrop-out{',
    '@keyframes fm-sheet-in{',
    '@keyframes fm-sheet-out{',
    '@keyframes fm-drawer-right-in{',
    '@keyframes fm-drawer-right-out{',
    '@keyframes fm-reveal-down{',
    '.fm-dialog,.prism-modal-backdrop,',
    '.fm-dialog.is-closing,.prism-modal-backdrop.is-closing,',
    '.fm-dialog-card,.prism-modal-card,',
    '.is-closing>.fm-dialog-card,',
    '.fm-toaster-float-win,.fm-upstream-float,.fm-sidechat-float{animation:fm-win-open',
    '.fm-upstream-drawer,.fm-wm-sup-drawer{animation:fm-drawer-right-in',
    '.fm-upstream-drawer.is-closing,.fm-wm-sup-drawer.is-closing{animation:fm-drawer-right-out',
    '.fm-ai-settings-menu,.fm-ai-usage-popover,.fm-toaster-route-menu,.fm-wm-col-menu,',
    '.fm-ai-reasoning-body,.fm-ai-tool-body,.fm-ai-context-body,',
    '.fm-dialog-btn:active:not(:disabled),.fm-cc-mini-btn:active:not(:disabled),',
  ]) {
    assert.ok(MOTION_CSS.includes(needle), `MOTION_CSS missing ${needle}`)
  }
  assert.ok(
    TOKENS_CSS.includes('.fm-root select:open::picker(select){animation:fm-pop-bloom'),
    'customizable select picker animates with fm-pop-bloom',
  )
  assert.ok(TOASTER_CSS.includes('.fm-toaster-float-head{cursor:default;'), 'toaster float head uses macOS cursor')
})

test('Control Center removes engineering jargon and adapts solid material label per appearance', () => {
  const React = makeFakeReact()
  const { ControlCenterPopover } = createControlCenter({ h, React })

  const lightTree = ControlCenterPopover({
    open: true,
    appearance: 'light',
    effectiveAppearance: 'light',
    wmTheme: 'solid',
  })
  const lightText = textOf(lightTree)
  assert.ok(!lightText.includes('浅色分包已挂载'), 'Control Center must not expose bundle jargon')
  assert.ok(!lightText.includes('已挂载'), 'Control Center must not expose mount jargon')
  assert.ok(lightText.includes('纯色质感'), 'Light appearance shows 纯色质感 instead of 实体石墨')
  assert.ok(!lightText.includes('实体石墨'), 'Light appearance must not label solid white as 实体石墨')

  React.reset()
  const darkTree = ControlCenterPopover({
    open: true,
    appearance: 'dark',
    effectiveAppearance: 'dark',
    wmTheme: 'solid',
  })
  const darkText = textOf(darkTree)
  assert.ok(darkText.includes('实体石墨'), 'Dark appearance retains 实体石墨 label')
})

test('Monochrome SF-style linear SVG icons replace mixed color emojis across chrome & Upstream toolbar', () => {
  for (const builder of [
    listViewSvg,
    gridViewSvg,
    settingsGearSvg,
    newspaperSvg,
    graphBoardSvg,
    focusCardSvg,
    flagAuditSvg,
    paperclipSvg,
    historyClockSvg,
    diagnosticsPulseSvg,
  ]) {
    const svg = builder(h, { size: 12 })
    assert.equal(svg.type, 'svg')
    assert.equal(svg.props.stroke, 'currentColor')
    assert.equal(svg.props['aria-hidden'], 'true')
  }

  const React = makeFakeReact()
  const { UpstreamBoardFloatLayer } = createUpstreamBoardFloatLayer({
    h,
    React,
    upstreamClient: {
      focusFloat() {},
      updateBoard() {},
      closeFloat() {},
      listBoards: () => Promise.resolve([]),
      openDiagnostics() {},
      synthesizeBoard() {},
      cancelRun() {},
    },
  })
  const layerTree = expand(
    UpstreamBoardFloatLayer({
      floats: [
        {
          boardId: 'b1',
          board: { id: 'b1', title: '测试壁画', viewMode: 'board', auditEnabled: false, extraFiles: [] },
          nodes: [{ nodeId: 'origin', kind: 'origin', label: '原点', brief35: '测试' }],
          edges: [],
          bounds: { x: 100, y: 80, width: 780, height: 540 },
          zIndex: 9650,
        },
      ],
    }),
  )
  const floatText = textOf(layerTree)
  for (const emoji of ['🕸️', '📄', '🚩', '📎', '📚', '🩺']) {
    assert.ok(!floatText.includes(emoji), `Upstream toolbar must not contain color emoji ${emoji}`)
  }
  assert.ok(floatText.includes('证据墙') && floatText.includes('单卡') && floatText.includes('红线'))
  const svgs = findAll(layerTree, (n) => n.type === 'svg' && String(n.props.className || '').includes('fm-chrome-svg'))
  assert.ok(svgs.length >= 6, 'Upstream toolbar renders monochrome SF SVG icons')
})

test('Light mode AI CodeBlock bypasses dark-palette uiPrimitives.CodeBlock for high-contrast Shiki github-light', () => {
  const FakeNativeCodeBlock = (props) => h('native-code-block', props)
  const prevDocument = globalThis.document
  try {
    globalThis.document = {
      querySelector(sel) {
        if (sel === '.fm-root[data-fm-appearance]') {
          return { getAttribute: (name) => (name === 'data-fm-appearance' ? 'light' : '') }
        }
        return null
      },
    }
    const ReactLight = makeFakeReact()
    const mdLight = createMarkdownView({
      h,
      React: ReactLight,
      uiPrimitives: { CodeBlock: FakeNativeCodeBlock },
      highlighter: { highlightCode: () => Promise.resolve(null), lastHighlightError: () => '' },
    })
    const lightEl = mdLight.CodeBlock({ code: 'insert: true', lang: 'yaml' })
    assert.notEqual(
      lightEl.type,
      FakeNativeCodeBlock,
      'Light appearance must bypass host dark-palette uiPrimitives.CodeBlock',
    )
    assert.ok(String(lightEl.props.className || '').includes('fm-ai-code-wrap'))

    globalThis.document = {
      querySelector(sel) {
        if (sel === '.fm-root[data-fm-appearance]') {
          return { getAttribute: (name) => (name === 'data-fm-appearance' ? 'dark' : '') }
        }
        return null
      },
    }
    const ReactDark = makeFakeReact()
    const mdDark = createMarkdownView({
      h,
      React: ReactDark,
      uiPrimitives: { CodeBlock: FakeNativeCodeBlock },
      highlighter: { highlightCode: () => Promise.resolve(null), lastHighlightError: () => '' },
    })
    const darkEl = mdDark.CodeBlock({ code: 'insert: true', lang: 'yaml' })
    assert.equal(darkEl.type, FakeNativeCodeBlock, 'Dark appearance still reuses host uiPrimitives.CodeBlock')
  } finally {
    if (prevDocument === undefined) delete globalThis.document
    else globalThis.document = prevDocument
  }
  assert.ok(LIGHT_THEME_CSS.includes('.fm-ai-code-wrap .fm-ai-code{background:transparent;border:0;color:#1c1c1e}'))
  assert.ok(LIGHT_THEME_CSS.includes('.fm-ai-code-body pre.shiki{background:transparent!important}'))
})

test('Bottom composer input never shows an inner focus-visible highlight border', () => {
  assert.ok(
    AI_CSS.includes('.fm-cmd-input:focus,.fm-cmd-input:focus-visible{outline:none;box-shadow:none}'),
    'AI_CSS explicitly clears focus/focus-visible outline and box-shadow on .fm-cmd-input',
  )
  assert.ok(
    !TOKENS_CSS.includes(':where(button,a,input,select,textarea,summary,[tabindex]):focus-visible'),
    'Global :focus-visible rule must not paint rectangular blue outlines onto embedded text inputs/textareas',
  )
})

test('AI compact-toggle diagnostic probe persists milestones, detects anomalies, catches errors & writes urgent host logs', () => {
  const reports = []
  const store = new Map()
  const prevLocalStorage = globalThis.localStorage
  try {
    globalThis.localStorage = {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    }
    const probe = createCompactDiagProbe({
      build: 'test-build',
      rpc: (action, payload) => {
        reports.push({ action, payload })
        return Promise.resolve({ logged: true })
      },
    })
    probe.startToggle({ seq: 12, role: 'assistant', trigger: 'dblclick' })
    probe.mark('toggle-assistant-collapse', { seq: 12 })
    assert.ok(probe.isRecentToggle(), 'Recent toggle window active immediately after startToggle')

    const persisted = probe.readPersisted()
    assert.ok(persisted && persisted.activeToggleId === 1, 'Persists toggle state synchronously to localStorage')
    assert.ok(persisted.events.some((e) => e.step === 'toggle-assistant-collapse'))

    probe.recordError('react-boundary:ai-panel', new Error('Simulated compact crash'), {
      componentStack: '\n    at ConversationRow',
    })
    assert.ok(reports.some((r) => r.action === 'report' && r.payload && r.payload.urgent === true))
    assert.ok(probe.dump().includes('Simulated compact crash'))
    probe.clear()
    assert.equal(probe.readPersisted(), null)
    probe.dispose()
  } finally {
    if (prevLocalStorage === undefined) delete globalThis.localStorage
    else globalThis.localStorage = prevLocalStorage
  }

  assert.equal(
    shouldWriteLogEvent({ event: 'client-report', payload: { kind: 'compact-diag-error', urgent: true } }, false),
    true,
    'Host logger persists urgent diagnostic reports even when debug-log is disabled',
  )

  class FakeComponent {
    constructor(props) {
      this.props = props
      this.state = {}
    }
    setState(patch) {
      this.state = Object.assign({}, this.state, patch)
    }
  }
  const caught = []
  const { DiagnosticErrorBoundary } = createDiagnosticErrorBoundary({
    React: { Component: FakeComponent },
    h,
    onError: (err, info, scope) => caught.push({ err, info, scope }),
    getDump: () => '{"ok":true}',
  })
  const inst = new DiagnosticErrorBoundary({ scope: 'ai-panel:w1', children: 'ok-child' })
  assert.equal(inst.render(), 'ok-child')
  inst.setState(DiagnosticErrorBoundary.getDerivedStateFromError(new Error('boom')))
  inst.componentDidCatch(new Error('boom'), { componentStack: '\n at AiUnitView' })
  assert.equal(caught.length, 1)
  assert.equal(caught[0].scope, 'ai-panel:w1')
  const fallbackTree = inst.render()
  assert.equal(fallbackTree.props['data-fm-diag-boundary'], 'ai-panel:w1')
  assert.ok(textOf(fallbackTree).includes('boom'))
})

test('Unified zero-width macOS Overlay Scrollbar tokens, AI parity, geometry & exclusions work end-to-end', () => {
  // 1. Unified tokens override host --dsh-scrollbar-* in both Dark & Light, with Glass anti-melt rings.
  assert.ok(TOKENS_CSS.includes('--fm-sb-w:5px;--fm-sb-w-hover:7px;--fm-sb-thumb:rgba(255,255,255,.24);'))
  assert.ok(TOKENS_CSS.includes('--dsh-scrollbar-thumb:var(--fm-sb-thumb)'))
  assert.ok(TOKENS_CSS.includes('--fm-sb-ring:0 0 0 0.5px rgba(0,0,0,.32)'))
  assert.ok(
    TOKENS_CSS.includes(
      '.fm-root[data-fm-overlay-scroll="1"] :not(textarea):not(select)::-webkit-scrollbar{width:0;height:0}',
    ),
  )
  assert.ok(TOKENS_CSS.includes('.fm-osb-host{display:contents}'))
  assert.ok(LIGHT_THEME_CSS.includes('--fm-sb-thumb:rgba(15,23,42,.22);--fm-sb-thumb-hover:rgba(15,23,42,.40);'))
  assert.ok(LIGHT_THEME_CSS.includes('--dsh-scrollbar-thumb:var(--fm-sb-thumb)'))
  assert.ok(LIGHT_THEME_CSS.includes('--fm-sb-ring:0 0 0 0.5px rgba(255,255,255,.48)'))

  // 2. AI panel custom virtual scrollbar shares exact 5px->7px, 2px gap & idle auto-hide styling,
  // and sits in .fm-ai-flow-shell above .fm-phase-sticky-slot so sticky clipPath never clips it.
  assert.ok(AI_CSS.includes('.fm-ai-vscroll{position:absolute;top:0;right:0;bottom:0;width:0;z-index:26;'))
  assert.ok(AI_CSS.includes('.fm-ai-vscroll.is-visible{opacity:1;'))
  assert.ok(AI_CSS.includes('.fm-ai-vthumb{position:absolute;right:2px;top:0;width:var(--fm-sb-w,5px);'))
  assert.ok(AI_CSS.includes('width:var(--fm-sb-w-hover,7px);background:var(--fm-sb-thumb-hover,'))

  // 3. Pure thumb geometry & 18px edge hot-zone hit testing.
  assert.equal(OVERLAY_SCROLL_IDLE_MS, 900)
  assert.equal(OVERLAY_SCROLL_HOT_ZONE_PX, 18)
  assert.deepEqual(computeOverlayThumb({ scrollPos: 0, scrollSize: 300, clientSize: 300, trackLength: 294 }), {
    visible: false,
    size: 0,
    offset: 0,
  })
  const mid = computeOverlayThumb({ scrollPos: 500, scrollSize: 1500, clientSize: 500, trackLength: 300 })
  assert.equal(mid.visible, true)
  assert.equal(mid.size, 100)
  assert.equal(mid.offset, 100)

  const rect = { left: 100, top: 50, right: 500, bottom: 450 }
  assert.deepEqual(isEdgeHotZoneHit({ clientX: 490, clientY: 200, rect, hasV: true, hasH: true }), {
    v: true,
    h: false,
  })
  assert.deepEqual(isEdgeHotZoneHit({ clientX: 250, clientY: 440, rect, hasV: true, hasH: true }), {
    v: false,
    h: true,
  })
  assert.deepEqual(isEdgeHotZoneHit({ clientX: 250, clientY: 200, rect, hasV: true, hasH: true }), {
    v: false,
    h: false,
  })

  // 4. Exclusion list preserves native <textarea>/<select>, AI custom scroll, and scrollbar-free strips.
  const makeEl = (tag, classes = [], attrs = {}) => ({
    nodeType: 1,
    tagName: tag,
    classList: { contains: (c) => classes.includes(c) },
    getAttribute: (k) => (k in attrs ? attrs[k] : null),
    closest: () => null,
  })
  assert.equal(isExcludedScrollbarElement(makeEl('TEXTAREA')), true)
  assert.equal(isExcludedScrollbarElement(makeEl('SELECT')), true)
  assert.equal(isExcludedScrollbarElement(makeEl('DIV', ['fm-ai-flow'])), true)
  assert.equal(isExcludedScrollbarElement(makeEl('DIV', ['fm-tabs'])), true)
  assert.equal(isExcludedScrollbarElement(makeEl('DIV', ['fm-menu-scroll'])), true)
  assert.equal(isExcludedScrollbarElement(makeEl('DIV', ['fm-nc-scroll'])), true)
  assert.equal(isExcludedScrollbarElement(makeEl('DIV', ['fm-win-body'])), false)
  assert.equal(isExcludedScrollbarElement(makeEl('DIV', ['fm-sidebar'])), false)

  // 5. Stacking z-index resolution: windows keep rank (1..N), popovers/modals lift +1.
  const prevWin = globalThis.window
  try {
    const rootNode = { nodeType: 1, parentElement: null }
    const winNode = { nodeType: 1, parentElement: rootNode, _cs: { position: 'absolute', zIndex: '3' } }
    const bodyNode = { nodeType: 1, parentElement: winNode, _cs: { position: 'relative', zIndex: 'auto' } }
    const dlgNode = { nodeType: 1, parentElement: rootNode, _cs: { position: 'fixed', zIndex: '9700' } }
    const dlgScroll = { nodeType: 1, parentElement: dlgNode, _cs: { position: 'relative', zIndex: 'auto' } }
    globalThis.window = { getComputedStyle: (n) => n._cs || { position: 'static', zIndex: 'auto' } }
    assert.equal(resolveOverlayZIndex(bodyNode, rootNode), 3)
    assert.equal(resolveOverlayZIndex(dlgScroll, rootNode), 9701)
  } finally {
    if (prevWin === undefined) delete globalThis.window
    else globalThis.window = prevWin
  }

  // 6. Controller factory instantiates cleanly with zero module-level state.
  const ctrl = createOverlayScrollbarController()
  assert.equal(ctrl.activeCount(), 0)
  ctrl.dispose()

  // 7. Timeline drawer collapse immediately hides overlay scrollbars and blocks hover re-reveal while closed.
  const closedDrawer = {
    nodeType: 1,
    tagName: 'ASIDE',
    classList: { contains: (c) => c === 'fm-bm-drawer' || c === 'is-closed' },
    getAttribute: (k) => (k === 'aria-hidden' ? 'true' : null),
    parentElement: null,
  }
  const openDrawer = {
    nodeType: 1,
    tagName: 'ASIDE',
    classList: { contains: (c) => c === 'fm-bm-drawer' },
    getAttribute: () => null,
    parentElement: null,
  }
  const tlInsideClosed = {
    nodeType: 1,
    tagName: 'DIV',
    isConnected: true,
    clientHeight: 200,
    scrollHeight: 600,
    clientWidth: 240,
    scrollWidth: 240,
    classList: { contains: (c) => c === 'fm-ai-timeline' },
    getAttribute: () => null,
    closest: () => null,
    parentElement: closedDrawer,
  }
  const tlInsideOpen = Object.assign({}, tlInsideClosed, { parentElement: openDrawer })
  assert.equal(isHiddenByAncestor(tlInsideClosed, null), true)
  assert.equal(isHiddenByAncestor(tlInsideOpen, null), false)
  assert.deepEqual(detectScrollableAxes(tlInsideClosed, null), { hasV: false, hasH: false })

  const prevWin2 = globalThis.window
  const prevDoc2 = globalThis.document
  const prevCE = globalThis.CustomEvent
  try {
    const makeDomNode = (tag) => {
      const node = {
        nodeType: 1,
        tagName: tag,
        className: '',
        style: {},
        attrs: {},
        children: [],
        parentNode: null,
        parentElement: null,
        isConnected: true,
        listeners: new Map(),
        classList: {
          set: new Set(),
          contains(c) {
            return this.set.has(c)
          },
          add(...cs) {
            cs.forEach((c) => this.set.add(c))
          },
          remove(...cs) {
            cs.forEach((c) => this.set.delete(c))
          },
          toggle(c, force) {
            if (force === true) this.set.add(c)
            else if (force === false) this.set.delete(c)
            else if (this.set.has(c)) this.set.delete(c)
            else this.set.add(c)
          },
        },
        setAttribute(k, v) {
          this.attrs[k] = String(v)
        },
        getAttribute(k) {
          return k in this.attrs ? this.attrs[k] : null
        },
        hasAttribute(k) {
          return k in this.attrs
        },
        removeAttribute(k) {
          delete this.attrs[k]
        },
        appendChild(child) {
          child.parentNode = this
          child.parentElement = this
          this.children.push(child)
          return child
        },
        removeChild(child) {
          this.children = this.children.filter((c) => c !== child)
          child.parentNode = null
          child.parentElement = null
          return child
        },
        contains(other) {
          let cur = other
          while (cur) {
            if (cur === this) return true
            cur = cur.parentNode || cur.parentElement
          }
          return false
        },
        closest: () => null,
        getBoundingClientRect: () => ({ left: 0, top: 0, right: 260, bottom: 400, width: 260, height: 400 }),
        addEventListener(type, fn) {
          if (!this.listeners.has(type)) this.listeners.set(type, new Set())
          this.listeners.get(type).add(fn)
        },
        removeEventListener(type, fn) {
          if (this.listeners.has(type)) this.listeners.get(type).delete(fn)
        },
        dispatchEvent(ev) {
          const event = Object.assign({}, ev, { target: ev.target || this })
          let cur = this
          while (cur) {
            const set = cur.listeners.get(event.type)
            if (set) for (const fn of set) fn(event)
            cur = cur.parentNode || cur.parentElement
          }
          return true
        },
      }
      return node
    }
    globalThis.window = {
      getComputedStyle: () => ({
        display: 'block',
        visibility: 'visible',
        overflowY: 'auto',
        overflowX: 'hidden',
        position: 'relative',
        zIndex: 'auto',
      }),
      addEventListener: () => {},
      removeEventListener: () => {},
    }
    globalThis.document = { createElement: (tag) => makeDomNode(tag.toUpperCase()) }
    globalThis.CustomEvent = function CustomEvent(type, init) {
      return { type, detail: init && init.detail }
    }
    const root = makeDomNode('DIV')
    const drawer = makeDomNode('ASIDE')
    drawer.classList.add('fm-bm-drawer')
    const scroller = makeDomNode('DIV')
    scroller.classList.add('fm-ai-timeline')
    scroller.clientHeight = 200
    scroller.scrollHeight = 800
    scroller.clientWidth = 240
    scroller.scrollWidth = 240
    scroller.scrollTop = 120
    scroller.scrollLeft = 0
    drawer.appendChild(scroller)
    root.appendChild(drawer)

    const liveCtrl = createOverlayScrollbarController()
    liveCtrl.attach(root)
    root.dispatchEvent({ type: 'scroll', target: scroller })
    assert.equal(liveCtrl.activeCount(), 1, 'scroll on open drawer mounts overlay scrollbar entry')

    drawer.classList.add('is-closed')
    drawer.setAttribute('aria-hidden', 'true')
    notifyOverlayScrollbarHide(drawer)
    assert.equal(liveCtrl.activeCount(), 0, 'notifyOverlayScrollbarHide immediately removes drawer scrollbar entry')

    root.dispatchEvent({ type: 'scroll', target: scroller })
    assert.equal(liveCtrl.activeCount(), 0, 'closed drawer blocks scrollbar re-mount on stray scroll')

    drawer.classList.remove('is-closed')
    drawer.removeAttribute('aria-hidden')
    root.dispatchEvent({ type: 'scroll', target: scroller })
    assert.equal(liveCtrl.activeCount(), 1)
    notifyOverlayScrollbarSync(drawer)
    assert.equal(liveCtrl.activeCount(), 1, 'notifyOverlayScrollbarSync keeps open scrollbar synced')

    // Extending hidden-ancestor guard to closing/collapsed toaster rail & closing finder sidebar
    const closingRail = makeDomNode('ASIDE')
    closingRail.classList.add('fm-toaster-rail', 'is-closing')
    const railChild = makeDomNode('DIV')
    closingRail.appendChild(railChild)
    assert.equal(isHiddenByAncestor(railChild, root), true, '.fm-toaster-rail.is-closing hides descendant scrollbars')

    const collapsedRail = makeDomNode('ASIDE')
    collapsedRail.classList.add('fm-toaster-rail', 'is-collapsed')
    const collapsedChild = makeDomNode('DIV')
    collapsedRail.appendChild(collapsedChild)
    assert.equal(
      isHiddenByAncestor(collapsedChild, root),
      true,
      '.fm-toaster-rail.is-collapsed hides descendant scrollbars',
    )

    const closingSidebar = makeDomNode('ASIDE')
    closingSidebar.classList.add('fm-sidebar', 'is-closing')
    const sidebarChild = makeDomNode('DIV')
    closingSidebar.appendChild(sidebarChild)
    assert.equal(isHiddenByAncestor(sidebarChild, root), true, '.fm-sidebar.is-closing hides descendant scrollbars')

    // File panel scroller inside .fm-file-stage immediately drops overlay scrollbar when toaster rail hides stage
    const stage = makeDomNode('DIV')
    stage.classList.add('fm-file-stage')
    stage.closest = (sel) => (sel === '.fm-file-stage' ? stage : null)
    const fileBody = makeDomNode('DIV')
    fileBody.classList.add('fm-body')
    fileBody.clientHeight = 200
    fileBody.scrollHeight = 900
    fileBody.clientWidth = 340
    fileBody.scrollWidth = 340
    fileBody.scrollTop = 80
    stage.appendChild(fileBody)
    const railEl = makeDomNode('ASIDE')
    railEl.classList.add('fm-toaster-rail')
    railEl.closest = (sel) => (sel === '.fm-file-stage' ? stage : null)
    stage.appendChild(railEl)
    root.appendChild(stage)

    root.dispatchEvent({ type: 'scroll', target: fileBody })
    assert.equal(liveCtrl.activeCount(), 2, 'file panel scroll mounts overlay scrollbar inside .fm-file-stage')
    notifyOverlayScrollbarHide(stage)
    assert.equal(liveCtrl.activeCount(), 1, 'notifyOverlayScrollbarHide(stage) removes fileBody scrollbar immediately')
    liveCtrl.dispose()
  } finally {
    if (prevWin2 === undefined) delete globalThis.window
    else globalThis.window = prevWin2
    if (prevDoc2 === undefined) delete globalThis.document
    else globalThis.document = prevDoc2
    if (prevCE === undefined) delete globalThis.CustomEvent
    else globalThis.CustomEvent = prevCE
  }
})

test('ToasterRail collapse button dispatches fm-osb-hide on enclosing .fm-file-stage synchronously', () => {
  const prevCE = globalThis.CustomEvent
  try {
    globalThis.CustomEvent = function CustomEvent(type, init) {
      return { type, detail: init && init.detail }
    }
    const dispatched = []
    const stageEl = {
      dispatchEvent(ev) {
        dispatched.push(ev)
        return true
      },
    }
    const fakeRailDom = {
      closest(sel) {
        return sel === '.fm-file-stage' ? stageEl : null
      },
      parentElement: stageEl,
    }
    const placementUpdates = []
    const refs = []
    const fakeReact = {
      Fragment: 'Fragment',
      useState(init) {
        return [typeof init === 'function' ? init() : init, () => {}]
      },
      useRef(init) {
        const ref = { current: init }
        refs.push(ref)
        return ref
      },
      useEffect() {},
      useLayoutEffect() {},
      useMemo(fn) {
        return fn()
      },
    }
    const state = {
      wmTheme: 'glass',
      effectiveAppearance: 'dark',
      toaster: {
        toasters: [{ id: 't1', name: 'T1', pinned: true, icon: 'doc', color: '#3b82f6' }],
        placements: { railPrefs: { columns: 1, side: 'right', collapsed: false, splitRatio: 0.62 } },
        dock: { items: [], history: [] },
        activeSummary: { byToaster: {} },
      },
    }
    const { ToasterRail } = createToasterRail({
      h,
      React: fakeReact,
      getState: () => state,
      patch: () => {},
      toasterClient: {
        resolveWorkspaceKey: () => 'D:\\Work',
        resolveDockKey: () => 'D:\\Work',
        refresh: async () => {},
        updatePlacement: (payload, win) => placementUpdates.push({ payload, win }),
        openManager: () => {},
      },
      drag: { isEmpty: () => true, getSelection: () => [], subscribe: () => () => {} },
    })
    const tree = ToasterRail({ win: { id: 'w1', path: 'D:\\Work' } })
    const expandedAside = findAll(
      tree,
      (n) => n && n.props && String(n.props.className || '').includes('fm-toaster-rail') && n.props.ref,
    )[0]
    assert.ok(expandedAside, 'ToasterRail expanded node provides railRef object')
    if (typeof expandedAside.props.ref === 'function') expandedAside.props.ref(fakeRailDom)
    else expandedAside.props.ref.current = fakeRailDom

    const collapseBtn = findAll(tree, (n) => n && n.type === 'button' && n.props && n.props.title === '收起侧栏')[0]
    assert.ok(collapseBtn, 'ToasterRail renders collapse button')
    collapseBtn.props.onClick()

    assert.equal(dispatched.length, 1, 'collapse button dispatches fm-osb-hide on .fm-file-stage')
    assert.equal(dispatched[0].type, OVERLAY_SCROLL_HIDE_EVENT)
    assert.equal(dispatched[0].detail.container, stageEl)
    assert.deepEqual(placementUpdates[0].payload, { op: 'railPrefs', collapsed: true })
  } finally {
    if (prevCE === undefined) delete globalThis.CustomEvent
    else globalThis.CustomEvent = prevCE
  }
})

console.log(`${passed} passed, 0 failed`)

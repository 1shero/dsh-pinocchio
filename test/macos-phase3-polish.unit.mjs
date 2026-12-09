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

console.log(`${passed} passed, 0 failed`)

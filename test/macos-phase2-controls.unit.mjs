// Phase 2 macOS Controls, Light Glass Menus, Curated Wallpapers & HIG Dialogs Unit Tests.
import assert from 'node:assert/strict'
import { LIGHT_THEME_CSS } from '../src/ui/styles-light.js'
import { TOKENS_CSS } from '../src/ui/styles/tokens.js'
import { OVERLAYS_CSS } from '../src/ui/styles-overlays.js'
import { TOASTER_CSS } from '../src/ui/styles-toaster.js'
import { AI_CSS } from '../src/ui/styles/ai.js'
import { PRISM_CSS } from '../src/ui/styles-prism.js'
import { DESKTOP_BASE_CSS } from '../src/ui/styles/desktop.js'
import { WALLPAPER_PRESET_COUNT } from '../src/core/settings-schema.js'
import { WALLPAPER_PRESETS } from '../src/desktop/wallpaper-state.js'
import { presetWallpaperIsBright } from '../src/desktop/wallpaper-luminance.js'
import { createControlCenter } from '../src/desktop/control-center.js'
import { createDialogComponents } from '../src/ui/dialogs.js'
import { createBalanceModals } from '../src/desktop/balance-modals.js'
import { createBalanceWidget } from '../src/desktop/balance-widget.js'

const L = '.fm-root[data-fm-appearance="light"][data-fm-theme]'
const LG = '.fm-root[data-fm-theme="glass"][data-fm-appearance="light"]'

const h = (type, props, ...children) => ({
  type,
  props: props || {},
  children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false),
})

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

console.log('macOS Phase 2 Controls, Menus, Wallpapers & Dialogs Unit Tests')

test('Light Glass context menus & popovers use single-layer frosted glass with anti-melt hairline while keeping window glass intact', () => {
  const menuLine = LIGHT_THEME_CSS.split('\n').find((line) => line.startsWith(`${LG} .fm-menu,${LG} .fm-submenu{`))
  assert.ok(menuLine, 'dedicated Light Glass menu rule must exist')
  assert.ok(menuLine.includes('backdrop-filter:blur(34px) saturate(210%)'), 'menu uses crisp Light Glass blur')
  assert.ok(menuLine.includes('0 0 0 0.5px rgba(15,23,42,.16)'), 'menu includes anti-melt hairline')
  assert.ok(!menuLine.includes('),rgba('), 'menu must use single-layer translucent fill, not double-stacked opaque bg')

  // Existing beloved window frosted glass must remain untouched.
  assert.ok(
    LIGHT_THEME_CSS.includes(
      `${LG} .fm-win::before{background:linear-gradient(155deg,rgba(255,255,255,.78) 0%,rgba(252,251,248,.68) 54%,rgba(248,246,240,.72) 100%);backdrop-filter:blur(36px) saturate(195%)`,
    ),
    'existing Light Glass window material preserved',
  )
  assert.ok(LIGHT_THEME_CSS.includes(`${LG} .fm-dialog-card{`), 'Light Glass dialog card rule exists')
  assert.ok(LIGHT_THEME_CSS.includes(`${LG} .fm-ai-settings-menu{`) || LIGHT_THEME_CSS.includes('.fm-ai-settings-menu'))
  assert.ok(LIGHT_THEME_CSS.includes(`${LG} .fm-menu-scroll-edge.is-top{`), 'translucent menu scroll edge exists')

  // Zero backdrop-filter invariant on Phase/Timeline/Editor & Gazette.
  for (const line of LIGHT_THEME_CSS.split('\n')) {
    if (/\.fm-phase-|\.fm-tl-chapter|\.fm-ed-/.test(line)) {
      assert.ok(!/backdrop-filter/i.test(line), `unexpected backdrop-filter on ${line}`)
    }
  }
  for (const line of PRISM_CSS.split('\n')) {
    if (/\.gazette-/.test(line)) {
      assert.ok(!/backdrop-filter|content-visibility/i.test(line), `unexpected blur/cv on ${line}`)
    }
  }
})

test('6 curated built-in wallpapers (3 redesigned dark + 3 daytime light) with accurate bright-wallpaper detection', () => {
  assert.equal(WALLPAPER_PRESET_COUNT, 6)
  assert.equal(WALLPAPER_PRESETS.length, 6)
  for (let i = 0; i < 6; i += 1) {
    assert.equal(WALLPAPER_PRESETS[i].index, i)
    assert.ok(DESKTOP_BASE_CSS.includes(`.fm-wall-${i}{`), `DESKTOP_BASE_CSS missing .fm-wall-${i}`)
  }
  // Presets 0..2 are dark, presets 3..5 are bright daytime macOS wallpapers.
  assert.equal(presetWallpaperIsBright(0), false)
  assert.equal(presetWallpaperIsBright(1), false)
  assert.equal(presetWallpaperIsBright(2), false)
  assert.equal(presetWallpaperIsBright(3), true)
  assert.equal(presetWallpaperIsBright(4), true)
  assert.equal(presetWallpaperIsBright(5), true)
})

test('All 4 switch families share macOS spring curve, recessed inner shadow, :active stretch & Control Center role="switch"', () => {
  assert.ok(OVERLAYS_CSS.includes('.fm-cc-sw:active:not(:disabled)::after{width:17px}'))
  assert.ok(OVERLAYS_CSS.includes('.fm-cc-sw.on:active:not(:disabled)::after{transform:translateX(11px)}'))
  assert.ok(OVERLAYS_CSS.includes('.fm-nc-switch{position:relative;flex:0 0 auto;width:32px;height:18px;'))
  assert.ok(OVERLAYS_CSS.includes('.fm-nc-switch:active:not(:disabled) .fm-nc-switch-thumb{width:17px}'))
  assert.ok(AI_CSS.includes('.fm-ai-settings-item:active:not(:disabled) .fm-ai-settings-toggle::after{width:15px}'))
  assert.ok(TOASTER_CSS.includes('.fm-toaster-switch{position:relative;flex:0 0 32px;width:32px;height:18px;'))
  assert.ok(TOASTER_CSS.includes('.fm-toaster-switch:active:not(:disabled) .fm-toaster-switch-thumb{width:17px}'))
  assert.ok(TOASTER_CSS.includes('.fm-toaster-switch-sm:active:not(:disabled) .fm-toaster-switch-thumb{width:14px}'))

  const React = makeFakeReact()
  const { ControlCenterPopover } = createControlCenter({ h, React })
  const tree = ControlCenterPopover({
    open: true,
    appearance: 'light',
    effectiveAppearance: 'light',
    wmTheme: 'glass',
    persistWindows: true,
    effectiveReducedMotion: false,
    debug: true,
  })
  const switches = findAll(tree, (n) => n.type === 'button' && String(n.props.className || '').includes('fm-cc-sw'))
  assert.equal(switches.length, 3)
  for (const sw of switches) {
    assert.equal(sw.props.role, 'switch')
    assert.ok(sw.props['aria-checked'] === 'true' || sw.props['aria-checked'] === 'false')
    assert.equal(sw.props['aria-pressed'], undefined)
  }
})

test('Global macOS Pop-Up <select>, Checkbox, Radio, Range Slider, Color Swatch, 5px Scrollbars & :focus-visible rings', () => {
  assert.ok(TOKENS_CSS.includes('.fm-root select{appearance:none;-webkit-appearance:none;'))
  assert.ok(
    TOKENS_CSS.includes(
      'background-repeat:no-repeat!important;background-position:right 8px center!important;background-size:11px 11px!important;',
    ),
    'select chevron must lock non-repeating positioning/size against plugin background rules',
  )
  assert.ok(TOKENS_CSS.includes('@supports (appearance: base-select){'))
  assert.ok(
    TOKENS_CSS.includes(
      '.fm-root select::picker(select){box-sizing:border-box;border-radius:12px;corner-shape:round!important;',
    ),
  )
  assert.ok(TOKENS_CSS.includes('.fm-root select::picker-icon{display:none}'))
  assert.ok(TOKENS_CSS.includes(':where(.fm-root) input[type="checkbox"]{appearance:none;'))
  assert.ok(TOKENS_CSS.includes(':where(.fm-root) input[type="radio"]{appearance:none;'))
  assert.ok(TOKENS_CSS.includes(':where(.fm-root) input[type="range"]::-webkit-slider-thumb{'))
  assert.ok(TOKENS_CSS.includes(':where(.fm-root) input[type="color"]::-webkit-color-swatch{'))
  assert.ok(TOKENS_CSS.includes(':where(.fm-root) ::-webkit-scrollbar{width:5px;height:5px}'))
  assert.ok(TOKENS_CSS.includes(':where(.fm-root) ::-webkit-scrollbar-button{display:none}'))
  assert.ok(
    TOKENS_CSS.includes(
      ':where(.fm-root) :where(button,a,select,summary,[tabindex],input[type="checkbox"],input[type="radio"],input[type="range"],input[type="color"]):focus-visible{outline:2px solid var(--fm-focus-ring,',
    ),
  )

  assert.ok(LIGHT_THEME_CSS.includes('--fm-focus-ring:rgba(0,122,255,.78)'))
  assert.ok(LIGHT_THEME_CSS.includes(`${L} select{background-image:`))
  assert.ok(LIGHT_THEME_CSS.includes(`${L} select::picker(select){`))
  assert.ok(LIGHT_THEME_CSS.includes(`${LG} select::picker(select){`))
  assert.ok(LIGHT_THEME_CSS.includes(`${L} input[type="checkbox"]:checked,${L} input[type="checkbox"]:indeterminate{`))
  assert.ok(LIGHT_THEME_CSS.includes(`${L} input[type="radio"]:checked{`))
  assert.ok(LIGHT_THEME_CSS.includes(`${L} input[type="range"]::-webkit-slider-runnable-track{`))
  assert.ok(PRISM_CSS.includes('.fm-root .gazette-sheet[data-gazette-paper="light"] select{'))
  assert.ok(PRISM_CSS.includes('.fm-root .gazette-sheet[data-gazette-paper="light"] select::picker(select){'))
  assert.ok(PRISM_CSS.includes('.gazette-sheet[data-gazette-paper="dark"][data-gazette-paper-override="dark"] select{'))
  const gazetteSelRule = PRISM_CSS.split('\n').find((line) => line.startsWith('.gazette-issue-select,'))
  assert.ok(gazetteSelRule, 'gazette select rule must exist')
  assert.ok(gazetteSelRule.includes('background-color:var(--ed-surface-pure)'), 'gazette select uses background-color')
  assert.ok(!/[^-]background:/.test(gazetteSelRule), 'gazette select must not use background shorthand')
  assert.ok(gazetteSelRule.includes('border-radius:7px'), 'gazette select unified to 7px radius')
  assert.ok(
    TOASTER_CSS.includes(
      '.fm-toaster-route-menu{position:absolute;right:0;top:28px;z-index:30;width:148px;padding:5px;border-radius:12px;',
    ),
  )
  assert.ok(
    AI_CSS.includes(
      '.fm-ai-settings-menu{position:absolute;top:calc(100% + 5px);right:0;z-index:60;min-width:256px;padding:6px;border-radius:12px;',
    ),
  )
})

test('DialogHost & PromptDialog obey macOS HIG [Cancel] [Primary] order and expose role="dialog" + aria-modal="true"', () => {
  const React = makeFakeReact()
  const labels = { ok: '确定', cancel: '取消', skip: '跳过', overwrite: '覆盖', keepBoth: '两者保留' }
  const { PromptDialog, DialogHost } = createDialogComponents({
    h,
    React,
    t: (k) => labels[k] || k,
    patch: () => {},
    clipboard: { resolveConflict: () => {} },
  })

  // PromptDialog: [Cancel, OK (primary)]
  const promptTree = PromptDialog({ title: '重命名', initial: 'foo.txt' })
  assert.equal(promptTree.props.role, 'dialog')
  assert.equal(promptTree.props['aria-modal'], 'true')
  const promptBtns = findAll(promptTree, (n) => n.type === 'button')
  assert.deepEqual(
    promptBtns.map((b) => textOf(b)),
    ['取消', '确定'],
  )
  assert.ok(String(promptBtns[1].props.className).includes('primary'))

  // Confirm Dialog: [Cancel, OK (primary)]
  const confirmTree = DialogHost({ dialog: { kind: 'confirm', title: '确认', text: '继续？' } })
  assert.equal(confirmTree.props.role, 'dialog')
  assert.equal(confirmTree.props['aria-modal'], 'true')
  const confirmBtns = findAll(confirmTree, (n) => n.type === 'button')
  assert.deepEqual(
    confirmBtns.map((b) => textOf(b)),
    ['取消', '确定'],
  )
  assert.ok(String(confirmBtns[1].props.className).includes('primary'))

  // Conflict Dialog: [Cancel, Skip, Overwrite, KeepBoth (primary)]
  const conflictTree = DialogHost({ dialog: { kind: 'conflict', count: 2 } })
  assert.equal(conflictTree.props.role, 'dialog')
  assert.equal(conflictTree.props['aria-modal'], 'true')
  const conflictBtns = findAll(conflictTree, (n) => n.type === 'button')
  assert.deepEqual(
    conflictBtns.map((b) => textOf(b)),
    ['取消', '跳过', '覆盖', '两者保留'],
  )
  assert.ok(String(conflictBtns[3].props.className).includes('primary'))
})

test('Balance modals expose role="dialog" and aria-modal="true" across all 4 modal types', () => {
  const React = makeFakeReact()
  const { MoreRecordsModal, ReconcileModal, ReminderSettingsModal, ApiKeyModal } = createBalanceModals({
    h,
    React,
    rpc: () => Promise.resolve({ ok: true }),
  })
  for (const [name, tree] of [
    ['MoreRecordsModal', MoreRecordsModal({ onClose: () => {} })],
    ['ReconcileModal', ReconcileModal({ onClose: () => {} })],
    ['ReminderSettingsModal', ReminderSettingsModal({ kind: 'alert', settings: {}, onClose: () => {} })],
    ['ApiKeyModal', ApiKeyModal({ hasKey: false, onClose: () => {} })],
  ]) {
    assert.equal(tree.props.role, 'dialog', `${name} must set role="dialog"`)
    assert.equal(tree.props['aria-modal'], 'true', `${name} must set aria-modal="true"`)
  }
})

test('Balance modals & lazy dialog subclasses outrank inline .fm-dialog/.fm-dialog-card and portal to .fm-root', () => {
  // Compound selectors in <head> lazy chunks outrank single-class core inline .fm-dialog/.fm-dialog-card.
  for (const sel of [
    '.fm-dialog.fm-balance-modal-backdrop{position:fixed;inset:0;z-index:9700}',
    '.fm-dialog-card.fm-balance-modal-card{width:min(440px,calc(100vw - 24px));',
    '.fm-dialog-card.fm-balance-modal-card.fm-balance-modal-wide{width:min(620px,calc(100vw - 24px))}',
    '.fm-dialog-card.fm-props-pro-card{width:460px;',
    '.fm-dialog-card.fm-batch-card{width:540px;',
  ]) {
    assert.ok(OVERLAYS_CSS.includes(sel), `OVERLAYS_CSS missing compound selector ${sel}`)
  }
  for (const sel of [
    '.fm-dialog-card.fm-toaster-dedup-card{width:min(440px,calc(100vw - 24px))}',
    '.fm-dialog.fm-toaster-mgr-backdrop{z-index:9710}',
    '.fm-dialog-card.fm-toaster-mgr-card{width:min(860px,calc(100vw - 32px));',
    '.fm-dialog-card.fm-toaster-watch-dialog-card{width:min(460px,calc(100vw - 24px));',
    '.fm-dialog-card.fm-toaster-wiz-card{width:min(660px,calc(100vw - 32px));',
  ]) {
    assert.ok(TOASTER_CSS.includes(sel), `TOASTER_CSS missing compound selector ${sel}`)
  }

  // BalanceWidget portals active modal directly to .fm-root (escaping .fm-balance-wrap & .fm-topbar z-index:90).
  const prevDoc = globalThis.document
  const fakeRoot = { tagName: 'DIV', className: 'fm-root' }
  const portaled = []
  try {
    globalThis.document = {
      querySelector(sel) {
        return sel === '.fm-root' ? fakeRoot : null
      },
    }
    const React = makeFakeReact()
    const { BalanceWidget } = createBalanceWidget({
      h,
      React,
      rpc: () => Promise.resolve({ ok: true }),
      createPortal(node, target) {
        portaled.push({ node, target })
        return { type: 'portal', props: { target }, children: [node] }
      },
    })
    // Trigger render & verify modal opens via portal when triggered from status popover warn pill.
    const initialTree = BalanceWidget({ enabled: true, active: true })
    assert.ok(initialTree, 'BalanceWidget renders cleanly')
    const btn = findAll(initialTree, (n) => n.type === 'button' && n.props['data-fm-balance-entry'] === '1')[0]
    assert.ok(btn, 'balance trigger button present')
    btn.props.onContextMenu({ preventDefault() {}, stopPropagation() {} })
    React.reset()
    const menuTree = BalanceWidget({ enabled: true, active: true })
    const keyBtn = findAll(menuTree, (n) => n.type === 'button' && textOf(n).includes('配置'))[0]
    assert.ok(keyBtn, 'menu option button present to open modal')
    keyBtn.props.onClick()
    React.reset()
    BalanceWidget({ enabled: true, active: true })
    assert.equal(portaled.length, 1, 'active Balance modal must be portaled to .fm-root')
    assert.equal(portaled[0].target, fakeRoot)
  } finally {
    if (prevDoc === undefined) delete globalThis.document
    else globalThis.document = prevDoc
  }
})

console.log(`${passed} passed, 0 failed`)

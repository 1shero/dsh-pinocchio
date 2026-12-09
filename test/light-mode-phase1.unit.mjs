// Phase 1 Light Mode & macOS appearance overhaul unit tests.
// Verifies all 4 screenshot regressions, Light Solid / Light Glass contrast &
// specificity fixes, Prism/Upstream/WM/Toaster light rules, Shiki theme sync,
// and Canvas icon/LED light-vs-dark cache isolation.
import assert from 'node:assert/strict'
import { LIGHT_THEME_CSS } from '../src/ui/styles-light.js'
import { PRISM_CSS } from '../src/ui/styles-prism.js'
import { currentTheme } from '../src/markdown/highlight.js'
import { prismIconCacheKey } from '../src/prism/prism-icon-cache.js'
import { renderPrismSpectrumIcon } from '../src/prism/icons.js'
import { ledSpriteCacheKey } from '../src/supervisor/led-sprite-cache.js'

const L = '.fm-root[data-fm-appearance="light"][data-fm-theme]'
const LG = '.fm-root[data-fm-theme="glass"][data-fm-appearance="light"]'
const P_LIGHT = '.fm-root[data-fm-appearance="light"][data-fm-theme]'

let passed = 0
function test(name, fn) {
  fn()
  passed += 1
  console.log('  ok ', name)
}

console.log('Light Mode Phase 1 Unit Tests')

test('Screenshot 1: Properties right-column values & primary dialog button have crisp light contrast', () => {
  assert.ok(LIGHT_THEME_CSS.includes(`${L} .fm-props-value{color:#1d1d1f}`))
  assert.ok(
    LIGHT_THEME_CSS.includes(`${L} .fm-dialog-btn.primary{background:#007aff;border-color:#007aff;color:#ffffff}`),
  )
  assert.ok(LIGHT_THEME_CSS.includes(`${L} .fm-dialog{background:rgba(15,23,42,.28)}`))
})

test('Screenshot 2: Workspace popover header & Light Glass active topbar button are adapted', () => {
  assert.ok(LIGHT_THEME_CSS.includes(`${L} .fm-ws-head{color:#1d1d1f}`))
  assert.ok(LIGHT_THEME_CSS.includes(`${LG} .fm-bar-btn.fm-on{`))
  assert.ok(LIGHT_THEME_CSS.includes(`${LG} .fm-topbar::before{`))
})

test('Screenshot 3: Prism spectrum tabs & light prism icon cache / SVG fallback have crisp contrast', () => {
  assert.ok(LIGHT_THEME_CSS.includes(`${L} .prism-spectrum-tab{`))
  const tabRule = LIGHT_THEME_CSS.split('\n').find((line) => line.startsWith(`${L} .prism-spectrum-tab{`))
  assert.ok(
    tabRule && tabRule.includes('#111827') && tabRule.includes('text-shadow:none'),
    'light spectrum tab must use deep tinted dark ink without white halo text-shadow',
  )

  const sampleLens = [{ id: 'briefing', color: '#fb7185', bandStart: 0, bandEnd: 0.2 }]
  const darkKey = prismIconCacheKey({ variant: 'toolbar', theme: 'solid', appearance: 'dark', lenses: sampleLens })
  const lightKey = prismIconCacheKey({ variant: 'toolbar', theme: 'solid', appearance: 'light', lenses: sampleLens })
  assert.notEqual(darkKey, lightKey, 'prismIconCacheKey must isolate light vs dark bitmaps')

  const h = (type, props, ...children) => ({ type, props: props || {}, children: children.flat() })
  const lightSvg = renderPrismSpectrumIcon(h, {
    cache: null,
    variant: 'toolbar',
    theme: 'solid',
    appearance: 'light',
    lenses: sampleLens,
  })
  const darkSvg = renderPrismSpectrumIcon(h, {
    cache: null,
    variant: 'toolbar',
    theme: 'solid',
    appearance: 'dark',
    lenses: sampleLens,
  })
  const lightPath = lightSvg.children.find((c) => c && c.type === 'path')
  const darkPath = darkSvg.children.find((c) => c && c.type === 'path')
  assert.ok(lightPath && lightPath.props.stroke.includes('15,23,42'), 'light prism SVG stroke must be dark slate')
  assert.ok(darkPath && darkPath.props.stroke.includes('241,245,249'), 'dark prism SVG stroke stays luminous')
})

test('Screenshot 4: DeepSeek Balance hero amount, strong totals, and SVG chart classes are light-adapted', () => {
  assert.ok(LIGHT_THEME_CSS.includes('.fm-balance-hero-amt'))
  assert.ok(LIGHT_THEME_CSS.includes('.fm-balance-strong'))
  assert.ok(LIGHT_THEME_CSS.includes(`${L} .fm-balance-chart-axis{stroke:rgba(15,23,42,.16)}`))
  assert.ok(LIGHT_THEME_CSS.includes(`${L} .fm-balance-chart-bar-zero{fill:rgba(15,23,42,.14)}`))
  assert.ok(LIGHT_THEME_CSS.includes(`${L} .fm-toast-close{`))
})

test('Apple macOS Light accents, Blue context menus, submenus, and switches are unified', () => {
  assert.ok(LIGHT_THEME_CSS.includes('--fm-accent:#007aff'))
  assert.ok(LIGHT_THEME_CSS.includes('--fm-green:#34c759'))
  assert.ok(LIGHT_THEME_CSS.includes('--dsw-alias-brand-primary:#007aff'))
  assert.ok(LIGHT_THEME_CSS.includes(`${L} .fm-cc-sw.on{background:#34c759`))
  assert.ok(
    LIGHT_THEME_CSS.includes(
      `${L} .fm-menu button:hover:not(:disabled),${L} .fm-menu button.is-kb-active:not(:disabled),${L} .fm-menu button.fm-menu-sub-trigger.active{background:#007aff;color:#ffffff}`,
    ),
  )
  assert.ok(LIGHT_THEME_CSS.includes(`${L} .fm-menu,${L} .fm-submenu,`))
  assert.ok(LIGHT_THEME_CSS.includes(`${LG} .fm-menu,${LG} .fm-submenu{`))
})

test('WM Supervisor, Toaster, AI Panel, and Miller columns light fixes prevent dark/white flash traps', () => {
  assert.ok(LIGHT_THEME_CSS.includes('.fm-wm-sup-cmd .fm-wm-sup-send-btn.stop{color:#d92d20}'))
  assert.ok(LIGHT_THEME_CSS.includes(`${LG} .fm-wm-sup-chat-root,${LG} .fm-wm-sup{`))
  assert.ok(LIGHT_THEME_CSS.includes('.fm-wm-summary-input:focus'))
  assert.ok(LIGHT_THEME_CSS.includes('.fm-wm-pv-filter-chip:hover{'))
  assert.ok(LIGHT_THEME_CSS.includes('.fm-toaster-route-menu-item.is-danger{'))
  assert.ok(
    LIGHT_THEME_CSS.includes(
      `${L} .fm-col-row.fm-drop{background:rgba(0,122,255,.14);box-shadow:inset 0 0 0 1.5px rgba(0,122,255,.65);color:#0f172a}`,
    ),
  )
  assert.ok(LIGHT_THEME_CSS.includes(`${LG} .fm-ai-ledger-table-box{`))
  assert.ok(LIGHT_THEME_CSS.includes('body[data-fm-appearance="light"] > .fm-drag-badge'))
  assert.ok(LIGHT_THEME_CSS.includes('body[data-fm-appearance="light"] > .fm-wm-marquee'))
})

test('Prism modals, preflight tree, float progress cards & missing utility classes are adapted in PRISM_CSS', () => {
  for (const needle of [
    '.prism-pill{',
    '.prism-empty{',
    '.prism-tree-exp{',
    `${P_LIGHT} .prism-modal-card{`,
    `${P_LIGHT} .tree-box{`,
    `${P_LIGHT} .prism-float-card{`,
    `${P_LIGHT} .gazette-commit-list{`,
    `${P_LIGHT} .prism-diag-run{`,
  ]) {
    assert.ok(PRISM_CSS.includes(needle), `PRISM_CSS missing ${needle}`)
  }
})

test('Phase Chapters light rules obey zero backdrop-filter invariant and Upstream Diagnostics is adapted', () => {
  for (const line of LIGHT_THEME_CSS.split('\n')) {
    if (/\.fm-phase-|\.fm-tl-chapter|\.fm-ed-/.test(line)) {
      assert.ok(!/backdrop-filter/i.test(line), `Unexpected backdrop-filter on Phase/Timeline/Editor line: ${line}`)
    }
  }
  assert.ok(LIGHT_THEME_CSS.includes(`${L} .fm-upstream-diag-backdrop{`))
  assert.ok(LIGHT_THEME_CSS.includes(`${L} .fm-upstream-probe-badge.is-ok{`))
  assert.ok(LIGHT_THEME_CSS.includes(`${L} .fm-upstream-act-btn.is-primary{`))
  assert.ok(LIGHT_THEME_CSS.includes(`${L} .fm-upstream-focus-empty{`))
})

test('Shiki currentTheme respects .fm-root[data-fm-appearance] before prefers-color-scheme', () => {
  const prevDoc = globalThis.document
  try {
    globalThis.document = {
      querySelector(sel) {
        if (sel === '.fm-root[data-fm-appearance]') return { getAttribute: () => 'light' }
        return null
      },
    }
    assert.equal(currentTheme(), 'github-light')

    globalThis.document = {
      querySelector(sel) {
        if (sel === '.fm-root[data-fm-appearance]') return { getAttribute: () => 'dark' }
        return null
      },
    }
    assert.equal(currentTheme(), 'github-dark')
  } finally {
    if (prevDoc === undefined) delete globalThis.document
    else globalThis.document = prevDoc
  }
})

test('LED sprite cache isolates light vs dark appearance keys', () => {
  const kDark = ledSpriteCacheKey({ theme: 'glass', appearance: 'dark', width: 7, height: 14, dpr: 2 })
  const kLight = ledSpriteCacheKey({ theme: 'glass', appearance: 'light', width: 7, height: 14, dpr: 2 })
  assert.notEqual(kDark, kLight)
})

console.log(`${passed} passed, 0 failed`)

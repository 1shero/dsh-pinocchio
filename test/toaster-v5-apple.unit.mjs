// Unit & contract tests for Toaster Scheme 3 Apple Narrow Icon Dock & Global Apple Visual Alignment (v5).
import assert from 'node:assert/strict'

const tests = []
function test(name, fn) {
  tests.push({ name, fn })
}

function fakeH(type, props, ...children) {
  return {
    type,
    props: props || {},
    children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false),
  }
}

function makeFakeReact(overrides = {}) {
  let slot = 0
  const store = new Map()
  const React = {
    Fragment: 'Fragment',
    useState: (init) => {
      const idx = slot++
      if (!store.has(idx)) {
        const val = Object.prototype.hasOwnProperty.call(overrides, idx)
          ? overrides[idx]
          : typeof init === 'function'
            ? init()
            : init
        store.set(idx, val)
      }
      return [
        store.get(idx),
        (next) => {
          const prev = store.get(idx)
          store.set(idx, typeof next === 'function' ? next(prev) : next)
        },
      ]
    },
    useRef: (init) => ({ current: init }),
    useEffect: () => {},
    useLayoutEffect: () => {},
    useMemo: (fn) => fn(),
    useCallback: (fn) => fn,
  }
  return {
    h: fakeH,
    React,
    reset: () => {
      slot = 0
    },
  }
}

function findNodes(root, pred, out = []) {
  if (!root || typeof root !== 'object') return out
  if (Array.isArray(root)) {
    for (const item of root) findNodes(item, pred, out)
    return out
  }
  if (pred(root)) out.push(root)
  if (Array.isArray(root.children)) {
    for (const child of root.children) findNodes(child, pred, out)
  }
  return out
}

function flattenText(node) {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(flattenText).join('')
  if (typeof node === 'object' && Array.isArray(node.children)) return node.children.map(flattenText).join('')
  return ''
}

function hexLuminance(hex) {
  const raw = String(hex || '')
    .replace('#', '')
    .trim()
  const full = raw.length === 3 ? raw[0] + raw[0] + raw[1] + raw[1] + raw[2] + raw[2] : raw
  const r = parseInt(full.slice(0, 2), 16) / 255
  const g = parseInt(full.slice(2, 4), 16) / 255
  const b = parseInt(full.slice(4, 6), 16) / 255
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

// ===========================================================================
// Task 1: Pure Linear SVG Icon Registry & 4-State Toaster Palette
// ===========================================================================

test('T1-icons: all 16 TOASTER_ICON_PRESETS resolve and render monochrome linear SVGs', async () => {
  const { TOASTER_ICON_PRESETS } = await import('../src/toaster/state.js')
  const { TOASTER_ICON_KEYS, resolveToasterIconKey, renderToasterGlyph } = await import('../src/toaster/icons.js')

  assert.equal(TOASTER_ICON_KEYS.length, 16, '16 canonical semantic icon keys exported')
  assert.ok(Object.isFrozen(TOASTER_ICON_KEYS), 'TOASTER_ICON_KEYS must be frozen')

  const seenKeys = new Set()
  for (const ico of TOASTER_ICON_PRESETS) {
    const key = resolveToasterIconKey(ico)
    assert.ok(key && TOASTER_ICON_KEYS.includes(key), `preset ${ico} resolves to a canonical key`)
    assert.equal(resolveToasterIconKey(key), key, `canonical key ${key} resolves to itself`)
    seenKeys.add(key)

    const vnode = renderToasterGlyph(fakeH, ico, { size: 17 })
    assert.equal(vnode.type, 'svg', `preset ${ico} renders <svg>`)
    assert.equal(vnode.props.width, 17, 'respects requested size')
    assert.equal(vnode.props.height, 17, 'respects requested size')
    assert.equal(vnode.props.stroke, 'currentColor', 'linear SVG strokes currentColor')
    assert.ok(vnode.children.length > 0, `preset ${ico} svg has vector shapes`)
  }
  assert.equal(seenKeys.size, 16, 'all 16 presets map to 16 distinct semantic keys')

  // Empty/null icon defaults cleanly to 'toaster' SVG
  const defNode = renderToasterGlyph(fakeH, '', { size: 16 })
  assert.equal(defNode.type, 'svg', 'empty icon falls back to default toaster SVG')
})

test('T1-icons-fallback: custom non-preset Emoji renders fallback span cleanly (Review Focus #1)', async () => {
  const { resolveToasterIconKey, renderToasterGlyph } = await import('../src/toaster/icons.js')

  assert.equal(resolveToasterIconKey('🧪'), '', 'unknown custom Emoji resolves to empty key')
  const vnode = renderToasterGlyph(fakeH, '🧪', { size: 17, className: 'custom-cls' })
  assert.equal(vnode.type, 'span', 'custom unknown icon falls back to <span>')
  assert.ok(String(vnode.props.className || '').includes('fm-toaster-glyph-fallback'), 'has fallback class')
  assert.ok(vnode.children.includes('🧪'), 'renders original custom character')
})

test('T1-icons-chrome: all 9 rail/dock chrome SVGs render crisp linear SVGs', async () => {
  const { renderToasterChromeSvg } = await import('../src/toaster/icons.js')
  const names = ['grid', 'gear', 'chevLeft', 'chevRight', 'clock', 'sort', 'pin', 'check', 'play']
  for (const name of names) {
    const vnode = renderToasterChromeSvg(fakeH, name, { size: 12 })
    assert.equal(vnode.type, 'svg', `chrome icon ${name} renders <svg>`)
    assert.equal(vnode.props.width, 12)
    assert.equal(vnode.props.height, 12)
    assert.equal(vnode.props.stroke, 'currentColor')
    assert.ok(vnode.children.length > 0, `chrome icon ${name} has vector paths`)
  }
})

test('T1-state-widths: Scheme 3 narrow column widths 56 / 98 / 140', async () => {
  const { RAIL_MIN_WIDTH, railWidthForColumns } = await import('../src/toaster/state.js')
  assert.equal(RAIL_MIN_WIDTH, 56, 'RAIL_MIN_WIDTH is 56')
  assert.equal(railWidthForColumns(1), 56, '1-col rail width is 56px')
  assert.equal(railWidthForColumns(2), 98, '2-col rail width is 98px')
  assert.equal(railWidthForColumns(3), 140, '3-col rail width is 140px')
})

test('T1-state-palette: toasterAccentInk darkens presets and bright custom pastels in Light Mode (Review Focus #1)', async () => {
  const { toasterAccentInk } = await import('../src/toaster/state.js')
  assert.equal(toasterAccentInk('#f59e0b', false), '#f59e0b', 'dark mode preserves high-luma accent')
  assert.equal(toasterAccentInk('#f59e0b', true), '#b45309', 'light mode maps amber preset to deep #b45309')
  assert.equal(toasterAccentInk('#38bdf8', true), '#0369a1', 'light mode maps sky preset to deep #0369a1')

  const darkened = toasterAccentInk('#fef08a', true)
  assert.ok(/^#[0-9a-f]{6}$/i.test(darkened), 'returns normalized 6-digit hex for bright custom pastel')
  assert.notEqual(darkened.toLowerCase(), '#fef08a', 'bright yellow pastel must be darkened in light mode')
  assert.ok(
    hexLuminance(darkened) < 0.35,
    `darkened #fef08a (${darkened}) luminance ${hexLuminance(darkened).toFixed(3)} must be < 0.35 for white-surface legibility`,
  )
})

test('T1-state-surfaces: squircleBackground and 4-state cardTintBackground adapt cleanly across Dark/Light × Solid/Glass', async () => {
  const { squircleBackground, cardTintBackground } = await import('../src/toaster/state.js')

  const sqLightSolid = squircleBackground('#38bdf8', { isGlass: false, isLight: true })
  const sqLightGlass = squircleBackground('#38bdf8', { isGlass: true, isLight: true })
  const sqDark = squircleBackground('#38bdf8', { isGlass: true, isLight: false })
  assert.ok(sqLightSolid.includes('#ffffff'), 'light solid squircle uses #ffffff base')
  assert.ok(sqLightGlass.includes('rgba(255,255,255,.68)'), 'light glass squircle uses translucent white base')
  assert.ok(sqDark.includes('rgba(255,255,255,.055)'), 'dark squircle uses subtle translucent sheen base')

  const tintLightGlass = cardTintBackground('#f59e0b', true, true)
  const tintLightSolid = cardTintBackground('#f59e0b', false, true)
  assert.ok(tintLightGlass.includes('rgba(255,255,255,'), 'light glass cardTint uses light base')
  assert.ok(
    !tintLightGlass.includes('rgba(36,42,58') && !tintLightGlass.includes('rgba(32,35,46'),
    'light glass cardTint never leaks dark slate base',
  )
  assert.ok(tintLightSolid.includes('#ffffff'), 'light solid cardTint uses #ffffff base')
})

// ===========================================================================
// Task 2: Toaster Scheme 3 Narrow Icon Dock Rail (src/toaster/rail.js)
// ===========================================================================

function buildSampleRailEnv(opts = {}) {
  const { h, React, reset } = makeFakeReact(opts.overrides || {})
  const dockOps = []
  const openedDock = []
  const columns = opts.columns || 1
  const collapsed = Boolean(opts.collapsed)
  const isLight = Boolean(opts.isLight)
  const dockGlobal = opts.dockGlobal || [
    { id: 'd-pin', path: 'D:\\WS\\PinnedFolder', name: 'PinnedFolder', dir: true, exists: true, pinned: true },
    { id: 'd-file', path: 'D:\\WS\\notes.md', name: 'notes.md', dir: false, exists: true, pinned: false },
  ]
  const toasters = opts.toasters || [
    {
      id: 't-think',
      name: '论文精读',
      icon: '📚',
      color: '#f59e0b',
      inputMode: 'file',
      railPinned: true,
      order: 0,
      fileFilter: { extensions: ['.pdf', '.md'] },
      watchRoutes: [],
    },
    {
      id: 't-idle',
      name: '英文翻译',
      icon: '🌐',
      color: '#38bdf8',
      inputMode: 'file',
      railPinned: true,
      order: 1,
      fileFilter: { extensions: ['.txt'] },
      watchRoutes: [],
    },
    {
      id: 't-err',
      name: '财报解析',
      icon: '📊',
      color: '#34d399',
      inputMode: 'file',
      railPinned: true,
      order: 2,
      fileFilter: { extensions: ['.xlsx'] },
      watchRoutes: [],
    },
    {
      id: 't-unpinned',
      name: '每日简报',
      icon: '☀️',
      color: '#a78bfa',
      inputMode: 'event',
      railPinned: false,
      order: 3,
      fileFilter: { extensions: [] },
      watchRoutes: [],
    },
  ]
  const summaryByToaster = opts.summaryByToaster || {
    't-think': { status: 'running', running: 1, remaining: 1, unreadTotal: 3 },
    't-idle': { status: 'idle', running: 0, remaining: 0, unreadTotal: 12 },
    't-err': { status: 'error', errorJobs: 1, remaining: 0, unreadTotal: 150 },
    't-unpinned': { status: 'idle', running: 0, remaining: 0, unreadTotal: 0 },
  }
  const prismState = opts.prismState || {
    appliedLensesByPathKey: { 'd:/ws/pinnedfolder': ['briefing'] },
  }
  const state = {
    wmTheme: opts.isGlass ? 'glass' : 'solid',
    effectiveAppearance: isLight ? 'light' : 'dark',
    info: { toaster: true, prism: Boolean(opts.withPrism) },
    prism: prismState,
    toaster: {
      toasters,
      placements: { byWorkspace: {}, railPrefs: { columns, side: opts.side || 'right', collapsed, splitRatio: 0.62 } },
      activeSummary: { byToaster: summaryByToaster },
      dock: { global: dockGlobal, history: [{ path: 'D:\\WS\\old.pdf', name: 'old.pdf', dir: false, exists: true }] },
    },
  }
  const drag = opts.drag || {
    isEmpty: () => true,
    getSelection: () => [],
    hideTip: () => {},
    hideBadge: () => {},
    subscribe: () => () => {},
    isToasterDragging: () => false,
  }
  return {
    h,
    reset,
    React,
    dockOps,
    openedDock,
    deps: {
      h,
      React,
      getState: () => state,
      patch: () => {},
      drag,
      icons: { paintChipIcon: () => {} },
      liveStream: { getCardActivity: (id) => (id === 't-think' ? 'thinking' : ''), subscribe: () => () => {} },
      prismLensRegistry: null,
      toasterClient: {
        resolveWorkspaceKey: () => 'd:/ws',
        resolveDockKey: () => 'd:/ws',
        refresh: () => Promise.resolve(),
        updatePlacement: () => Promise.resolve(),
        handleOutputs: () => Promise.resolve(),
        dockOp: (payload) => {
          dockOps.push(payload)
          return Promise.resolve({ ok: true })
        },
        openDockedItem: (item) => openedDock.push(item),
        openManager: () => {},
        openPopover: () => {},
      },
    },
  }
}

test('T2-rail-headers: 1-col 56px hides 面包机 title with 3 SVG ghost buttons; 2-col 98px shows title', async () => {
  const { createToasterRail } = await import('../src/toaster/rail.js')
  const env1 = buildSampleRailEnv({ columns: 1 })
  const tree1 = createToasterRail(env1.deps).ToasterRail({ win: { id: 'w1', path: 'D:\\WS' } })
  assert.equal(tree1.props.style.width, '56px', '1-col rail uses 56px width')
  assert.equal(
    findNodes(tree1, (n) => String(n.props.className || '').includes('fm-toaster-rail-title')).length,
    0,
    '1-col header omits 面包机 label text',
  )
  const headBtns1 = findNodes(tree1, (n) => String(n.props.className || '').includes('fm-toaster-head-btn'))
  assert.equal(headBtns1.length, 3, '1-col header renders 3 ghost SVG buttons (grid, gear, collapse)')
  for (const btn of headBtns1) {
    assert.equal(findNodes(btn, (n) => n.type === 'svg').length, 1, 'each header button renders linear SVG')
  }

  const env2 = buildSampleRailEnv({ columns: 2 })
  const tree2 = createToasterRail(env2.deps).ToasterRail({ win: { id: 'w1', path: 'D:\\WS' } })
  assert.equal(tree2.props.style.width, '98px', '2-col rail uses 98px width')
  const titles2 = findNodes(tree2, (n) => String(n.props.className || '').includes('fm-toaster-rail-title'))
  assert.equal(titles2.length, 1, '2-col header renders 面包机 title')
  assert.equal(flattenText(titles2[0]), '面包机')
})

test('T2-rail-idle-zero-dot: idle cards and collapsed rail hide gray LED dots; active/error show LED', async () => {
  const { createToasterRail } = await import('../src/toaster/rail.js')
  const env = buildSampleRailEnv({ columns: 1 })
  const tree = createToasterRail(env.deps).ToasterRail({ win: { id: 'w1', path: 'D:\\WS' } })

  const idleCard = findNodes(tree, (n) => n.props['data-toaster-id'] === 't-idle')[0]
  assert.ok(idleCard, 'renders idle card')
  assert.equal(
    findNodes(idleCard, (n) => n.props && n.props['data-fm-toaster-led']).length,
    0,
    'idle card renders ZERO gray LED dot',
  )
  assert.equal(findNodes(idleCard, (n) => n.type === 'svg').length, 1, 'squircle card renders linear SVG icon')

  const thinkCard = findNodes(tree, (n) => n.props['data-toaster-id'] === 't-think')[0]
  assert.equal(
    findNodes(thinkCard, (n) => n.props['data-fm-toaster-led'] === 'thinking').length,
    1,
    'thinking card renders active LED',
  )
  const errCard = findNodes(tree, (n) => n.props['data-toaster-id'] === 't-err')[0]
  assert.equal(
    findNodes(errCard, (n) => n.props['data-fm-toaster-led'] === 'error').length,
    1,
    'error card renders red LED',
  )

  // Collapsed 24px rail: only non-idle lights rendered
  const envCol = buildSampleRailEnv({ collapsed: true })
  const treeCol = createToasterRail(envCol.deps).ToasterRail({ win: { id: 'w1', path: 'D:\\WS' } })
  const colLights = findNodes(treeCol, (n) => String(n.props.className || '').includes('fm-toaster-light'))
  assert.equal(colLights.length, 2, 'collapsed rail renders only the 2 active/error lights, skipping idle card')
  assert.ok(
    colLights.every((l) => l.props['data-fm-toaster-led'] !== 'idle'),
    'no idle dot in collapsed rail',
  )
})

test('T2-rail-badge: 11px frosted unread badge wraps numeral in .fm-toaster-badge-num and toggles .is-wide (Review Focus #2)', async () => {
  const { createToasterRail } = await import('../src/toaster/rail.js')
  const env = buildSampleRailEnv({ columns: 1 })
  const tree = createToasterRail(env.deps).ToasterRail({ win: { id: 'w1', path: 'D:\\WS' } })

  const singleCard = findNodes(tree, (n) => n.props['data-toaster-id'] === 't-think')[0]
  const singleBadge = findNodes(singleCard, (n) => String(n.props.className || '').includes('fm-toaster-badge'))[0]
  assert.ok(singleBadge, 'single-digit unread badge rendered')
  assert.ok(!String(singleBadge.props.className).includes('is-wide'), 'single digit omits .is-wide to remain circular')
  const singleNum = findNodes(singleBadge, (n) => String(n.props.className || '').includes('fm-toaster-badge-num'))[0]
  assert.equal(flattenText(singleNum), '3')

  const wideCard = findNodes(tree, (n) => n.props['data-toaster-id'] === 't-idle')[0]
  const wideBadge = findNodes(wideCard, (n) => String(n.props.className || '').includes('fm-toaster-badge'))[0]
  assert.ok(String(wideBadge.props.className).includes('is-wide'), 'double-digit 12 adds .is-wide pill class')
  const wideNum = findNodes(wideBadge, (n) => String(n.props.className || '').includes('fm-toaster-badge-num'))[0]
  assert.equal(flattenText(wideNum), '12')

  const capCard = findNodes(tree, (n) => n.props['data-toaster-id'] === 't-err')[0]
  const capBadge = findNodes(capCard, (n) => String(n.props.className || '').includes('fm-toaster-badge'))[0]
  assert.ok(String(capBadge.props.className).includes('is-wide'), '99+ adds .is-wide pill class')
  assert.equal(flattenText(capBadge), '99+')
})

test('T2-dock-option2: 1-col dual-icon dock head, 5px shifted pin dot with Prism, and 14px hover close (Review Focus #3)', async () => {
  const { createToasterRail } = await import('../src/toaster/rail.js')
  const env = buildSampleRailEnv({ columns: 1, withPrism: true })
  const tree = createToasterRail(env.deps).ToasterRail({ win: { id: 'w1', path: 'D:\\WS' } })

  const dockHead = findNodes(tree, (n) => String(n.props.className || '').includes('fm-dock-head'))[0]
  assert.ok(dockHead, 'renders .fm-dock-head')
  assert.ok(!flattenText(dockHead).includes('停放'), '1-col dock head omits 停放 text label')
  const histBtn = findNodes(dockHead, (n) => n.props['data-fm-dock-history-btn'] === '1')[0]
  const sortBtn = findNodes(dockHead, (n) => n.props['data-fm-dock-sort-toggle'] === '1')[0]
  assert.equal(findNodes(histBtn, (n) => n.type === 'svg').length, 1, 'history button uses linear SVG')
  assert.equal(findNodes(sortBtn, (n) => n.type === 'svg').length, 1, 'sort button uses linear SVG')

  // Option 2: NO inline pin button, NO tile name text
  assert.equal(findNodes(tree, (n) => n.props['data-fm-dock-pin-btn']).length, 0, 'no inline pin button on 34x34 tiles')
  assert.equal(
    findNodes(tree, (n) => String(n.props.className || '').includes('fm-dock-tile-name')).length,
    0,
    'icon-only dock tiles omit text filename line',
  )

  // Pinned folder keeps data-fm-dock-pinned="1" and omits the blue pin dot completely
  const pinnedTile = findNodes(tree, (n) => n.props['data-fm-dock-item'] === 'd-pin')[0]
  assert.equal(pinnedTile && pinnedTile.props['data-fm-dock-pinned'], '1', 'pinned dock tile keeps pinned attribute')
  const pinDot = findNodes(pinnedTile, (n) => String(n.props.className || '').includes('fm-dock-pin-dot'))[0]
  assert.equal(pinDot, undefined, 'pinned dock tile omits blue .fm-dock-pin-dot indicator')

  // Clicking 14px hover close calls stopPropagation and unpins without opening the folder
  const closeBtn = findNodes(pinnedTile, (n) => String(n.props.className || '').includes('fm-dock-close'))[0]
  assert.ok(closeBtn, '34x34 tile keeps top-right .fm-dock-close button')
  let stopped = false
  closeBtn.props.onClick({
    stopPropagation() {
      stopped = true
    },
  })
  assert.equal(stopped, true, '.fm-dock-close calls stopPropagation')
  assert.equal(env.dockOps.length, 1, 'invokes dockOp')
  assert.equal(env.dockOps[0].op, 'unpin')
  assert.equal(env.openedDock.length, 0, 'unpinning does not open the folder')
})

test('T2-rail-drag-slots: drag morphs both header rows in-place and renders 1-col floating drag name tags', async () => {
  const { createToasterRail } = await import('../src/toaster/rail.js')
  const env = buildSampleRailEnv({
    columns: 1,
    overrides: { 3: true }, // slot 3 = windowDragging
    drag: {
      isEmpty: () => false,
      getSelection: () => ['D:\\WS\\paper.pdf'],
      hideTip: () => {},
      hideBadge: () => {},
      subscribe: () => () => {},
      isToasterDragging: () => false,
    },
  })
  const tree = createToasterRail(env.deps).ToasterRail({ win: { id: 'w1', path: 'D:\\WS' } })
  const allSlot = findNodes(
    tree,
    (n) =>
      n.props['data-fm-toaster-all-cards-trigger'] === '1' &&
      String(n.props.className || '').includes('is-toaster-slot'),
  )
  assert.equal(allSlot.length, 1, 'top header morphs into amber All-Cards drop slot')
  const pinSlot = findNodes(
    tree,
    (n) => n.props['data-fm-dock-pin-drop'] === '1' && String(n.props.className || '').includes('fm-head-drop-slot'),
  )
  assert.equal(pinSlot.length, 1, 'dock header morphs into blue Pin-to-Dock drop slot')

  const dragTags = findNodes(tree, (n) => String(n.props.className || '').includes('fm-toaster-drag-tags'))[0]
  assert.ok(dragTags, '1-col file drag renders floating .fm-toaster-drag-tags container')
  const tagText = flattenText(dragTags)
  assert.ok(tagText.includes('论文精读'), 'compatible .pdf card name appears in floating drag tags')
  assert.ok(!tagText.includes('财报解析'), 'incompatible .xlsx card is omitted from compatible floating drag tags')
})

test('T2-all-drawer: All-Cards drawer uses neutral CSS surface, 22px SVG squircle, and hides idle LED', async () => {
  const { createToasterRail } = await import('../src/toaster/rail.js')
  // slot 6 = allCardsOpen; usePresence mounts immediately when open=true
  const env = buildSampleRailEnv({ columns: 1, isLight: true, overrides: { 6: true } })
  const tree = createToasterRail(env.deps).ToasterRail({ win: { id: 'w1', path: 'D:\\WS' } })
  const drawer = findNodes(tree, (n) => n.props['data-fm-toaster-all-drawer'] === '1')[0]
  assert.ok(drawer, 'All-Cards drawer mounts when open')

  const idleAllCard = findNodes(drawer, (n) => n.props['data-fm-all-card'] === 't-idle')[0]
  assert.ok(idleAllCard, 'renders idle card inside All-Cards drawer')
  assert.equal(
    idleAllCard.props.style && idleAllCard.props.style.background,
    undefined,
    'All-Cards card drops inline background so 4-state neutral CSS controls Light/Dark surfaces',
  )
  const icoSq = findNodes(idleAllCard, (n) => String(n.props.className || '').includes('fm-toaster-all-card-ico'))[0]
  assert.ok(icoSq, 'renders .fm-toaster-all-card-ico squircle container')
  assert.equal(findNodes(icoSq, (n) => n.type === 'svg').length, 1, 'squircle holds linear SVG glyph')
  assert.equal(
    findNodes(idleAllCard, (n) => n.props && n.props['data-fm-toaster-led']).length,
    0,
    'idle card inside All-Cards drawer renders zero gray LED dot',
  )
})

// ===========================================================================
// Task 3: Secondary Toaster Surfaces (topbar, popover, wizard, manager, wheel)
// ===========================================================================

test('T3-topbar: rounded capsule drops borderLeft, renders SVG dot, active-only LED, and scaled badge', async () => {
  const { createToasterTopbar } = await import('../src/toaster/topbar.js')
  const { h, React } = makeFakeReact()
  const state = {
    wmTheme: 'glass',
    effectiveAppearance: 'light',
    toaster: {
      toasters: [
        { id: 'tb-idle', name: '文献翻译', icon: '🌐', color: '#38bdf8', topbarPinned: true, inputMode: 'file' },
        { id: 'tb-busy', name: '论文精读', icon: '📚', color: '#f59e0b', topbarPinned: true, inputMode: 'file' },
      ],
      activeSummary: {
        byToaster: {
          'tb-idle': { status: 'idle', running: 0, remaining: 0, unreadTotal: 14 },
          'tb-busy': { status: 'running', running: 1, remaining: 1, unreadTotal: 0 },
        },
      },
    },
  }
  const tree = createToasterTopbar({
    h,
    React,
    getState: () => state,
    patch: () => {},
    drag: { isEmpty: () => true, getSelection: () => [] },
    liveStream: { getCardActivity: (id) => (id === 'tb-busy' ? 'thinking' : ''), subscribe: () => () => {} },
    toasterClient: { openPopover: () => {}, handleOutputs: () => {} },
  }).ToasterTopbar({ enabled: true })

  const idleCap = findNodes(tree, (n) => n.props['data-fm-toaster-capsule'] === 'tb-idle')[0]
  assert.ok(idleCap, 'renders idle topbar capsule')
  assert.equal(
    idleCap.props.style && idleCap.props.style.borderLeft,
    undefined,
    'rounded pill topbar capsule drops legacy 3px borderLeft',
  )
  const icoDot = findNodes(idleCap, (n) => String(n.props.className || '').includes('fm-toaster-capsule-ico-dot'))[0]
  assert.ok(icoDot, 'renders tinted .fm-toaster-capsule-ico-dot')
  assert.equal(findNodes(icoDot, (n) => n.type === 'svg').length, 1, 'capsule dot renders linear SVG')
  assert.equal(
    findNodes(idleCap, (n) => n.props && n.props['data-fm-toaster-led']).length,
    0,
    'idle topbar capsule renders zero gray LED dot',
  )
  const capBadge = findNodes(idleCap, (n) => String(n.props.className || '').includes('fm-toaster-capsule-badge'))[0]
  assert.ok(capBadge && String(capBadge.props.className).includes('is-wide'), '14 unread renders .is-wide badge')
  const badgeNum = findNodes(capBadge, (n) => String(n.props.className || '').includes('fm-toaster-badge-num'))[0]
  assert.equal(flattenText(badgeNum), '14')

  const busyCap = findNodes(tree, (n) => n.props['data-fm-toaster-capsule'] === 'tb-busy')[0]
  assert.equal(
    findNodes(busyCap, (n) => n.props['data-fm-toaster-led'] === 'thinking').length,
    1,
    'active topbar capsule still displays colored LED',
  )
})

test('T3-popover: neutral 4-state CSS surface (no inline background), 22px SVG squircle, active-only LED (Review Focus #5)', async () => {
  const { createToasterPopover } = await import('../src/toaster/popover.js')
  const { h, React } = makeFakeReact()
  const tree = createToasterPopover({
    h,
    React,
    getState: () => ({ wmTheme: 'glass', effectiveAppearance: 'light', globalNativePending: [], toaster: {} }),
    toasterClient: { openFolder: () => {}, openManager: () => {}, handleOutputs: () => {} },
  }).ToasterPopover({
    toaster: { id: 'p1', name: '英文文献翻译', icon: '🌐', color: '#38bdf8', outputDir: 'D:/Out' },
    summary: { status: 'idle', running: 0, remaining: 0 },
    batches: [],
    onClose: () => {},
  })

  assert.equal(
    tree.props.style && tree.props.style.background,
    undefined,
    'popover drops inline background so Light/Dark × Solid/Glass CSS controls surface cleanly',
  )
  const icoSq = findNodes(tree, (n) => String(n.props.className || '').includes('fm-toaster-pop-ico-sq'))[0]
  assert.ok(icoSq, 'header renders .fm-toaster-pop-ico-sq squircle')
  assert.equal(findNodes(icoSq, (n) => n.type === 'svg').length, 1, 'header squircle holds linear SVG')
  const popHead = findNodes(tree, (n) => String(n.props.className || '').includes('fm-toaster-pop-head'))[0]
  assert.equal(
    findNodes(popHead, (n) => n.props && n.props['data-fm-toaster-led']).length,
    0,
    'idle popover header renders zero gray LED dot',
  )
})

test('T3-wizard: 16 SVG icon picker, 36x36 squircle Step 2 preview with active-only LED, and top-left red close dot', async () => {
  const { createToasterWizard } = await import('../src/toaster/wizard.js')
  // Step 1 with icon picker open (slot 3 = showIconPicker)
  const r1 = makeFakeReact({ 3: true })
  const tree1 = createToasterWizard({
    h: r1.h,
    React: r1.React,
    getState: () => ({ wmTheme: 'solid', effectiveAppearance: 'light', toaster: { testRun: null } }),
    toasterClient: { cleanupTestRun: () => Promise.resolve(), closeWizard: () => {} },
  }).ToasterWizardModal({ modal: {} })

  const iconOpts = findNodes(tree1, (n) => String(n.props.className || '').includes('fm-toaster-wiz-icon-opt'))
  assert.equal(iconOpts.length, 16, 'wizard icon picker renders all 16 presets')
  assert.ok(
    iconOpts.every((btn) => findNodes(btn, (n) => n.type === 'svg').length === 1),
    'every wizard icon picker option renders a linear SVG',
  )
  const redClose = findNodes(
    tree1,
    (n) => String(n.props.className || '').includes('fm-tl-btn') && String(n.props.className).includes('is-close'),
  )
  assert.equal(redClose.length, 1, 'wizard header renders macOS top-left red close dot')

  // Step 2 live test preview (slot 0 = step = 2)
  const r2 = makeFakeReact({ 0: 2 })
  const tree2 = createToasterWizard({
    h: r2.h,
    React: r2.React,
    getState: () => ({ wmTheme: 'glass', effectiveAppearance: 'light', toaster: { testRun: null } }),
    toasterClient: { cleanupTestRun: () => Promise.resolve(), closeWizard: () => {} },
  }).ToasterWizardModal({ modal: {} })

  const testCard = findNodes(tree2, (n) => n.props['data-fm-wiz-test-card'] === '1')[0]
  assert.ok(testCard, 'Step 2 renders [data-fm-wiz-test-card="1"]')
  assert.equal(findNodes(testCard, (n) => n.type === 'svg').length, 1, 'Step 2 squircle preview renders linear SVG')
  assert.equal(
    findNodes(testCard, (n) => String(n.props.className || '').includes('fm-toaster-led')).length,
    0,
    'Step 2 preview hides gray LED when idle',
  )
})

test('T3-manager: neutral left rows (no inline background), 22px SVG squircle, 16 SVG picker, and red close dot (Review Focus #5)', async () => {
  const { createToasterManager } = await import('../src/toaster/manager.js')
  // slot 4 = showIconPicker
  const { h, React } = makeFakeReact({ 4: true })
  const tree = createToasterManager({
    h,
    React,
    getState: () => ({
      wmTheme: 'solid',
      effectiveAppearance: 'light',
      toaster: {
        toasters: [
          {
            id: 'm1',
            name: '论文总结',
            icon: '📚',
            color: '#f59e0b',
            inputMode: 'file',
            railPinned: true,
            watchRoutes: [],
          },
        ],
        placements: { byWorkspace: {}, railPrefs: { columns: 1, side: 'right' } },
        activeSummary: { byToaster: {} },
        batches: [],
        notifications: [],
      },
    }),
    toasterClient: { cleanupTestRun: () => Promise.resolve(), closeManager: () => {} },
  }).ToasterManagerModal({ modal: { selectedId: 'm1' } })

  const row = findNodes(tree, (n) => n.props['data-fm-mgr-item'] === 'm1')[0]
  assert.ok(row, 'renders manager left sidebar row')
  assert.equal(
    row.props.style && row.props.style.background,
    undefined,
    'manager left row drops dark inline background for 4-state Light/Dark readability',
  )
  const icoSq = findNodes(row, (n) => String(n.props.className || '').includes('fm-toaster-mgr-ico-sq'))[0]
  assert.ok(icoSq, 'left row renders 22px .fm-toaster-mgr-ico-sq squircle')
  assert.equal(findNodes(icoSq, (n) => n.type === 'svg').length, 1, 'left row squircle holds linear SVG')

  const iconOpts = findNodes(tree, (n) => String(n.props.className || '').includes('fm-toaster-wiz-icon-opt'))
  assert.equal(iconOpts.length, 16)
  assert.ok(
    iconOpts.every((btn) => findNodes(btn, (n) => n.type === 'svg').length === 1),
    'manager icon picker renders 16 linear SVGs',
  )
  const redClose = findNodes(
    tree,
    (n) => String(n.props.className || '').includes('fm-tl-btn') && String(n.props.className).includes('is-close'),
  )
  assert.equal(redClose.length, 1, 'manager header renders macOS top-left red close dot')
})

test('T3-wheel: weapon wheel sector slots and center HUD render linear SVGs', async () => {
  const { createToasterWheel } = await import('../src/toaster/wheel.js')
  const { h, React } = makeFakeReact({ 0: { active: true, x: 400, y: 300, page: 0, hoverIdx: 0 } })
  const tree = createToasterWheel({
    h,
    React,
    getState: () => ({
      effectiveAppearance: 'dark',
      toaster: {
        toasters: [{ id: 'w1', name: '论文精读', icon: '📚', color: '#f59e0b', inputMode: 'file', order: 0 }],
      },
    }),
    drag: { isEmpty: () => false, getSelection: () => ['D:/a.pdf'] },
    toasterClient: {},
  }).ToasterWheel({ enabled: true })

  const slotIco = findNodes(tree, (n) => String(n.props.className || '').includes('fm-toaster-wheel-slot-ico'))[0]
  const hudIco = findNodes(tree, (n) => String(n.props.className || '').includes('fm-toaster-wheel-hud-ico'))[0]
  assert.equal(findNodes(slotIco, (n) => n.type === 'svg').length, 1, 'wheel sector renders linear SVG')
  assert.equal(findNodes(hudIco, (n) => n.type === 'svg').length, 1, 'wheel center HUD renders linear SVG')
})

// ===========================================================================
// Task 4: Top-Left macOS Traffic Lights (chrome-icons.js & windows/frame.js)
// ===========================================================================

function renderTestWindowFrame(opts = {}) {
  const { h, React } = makeFakeReact()
  const calls = { close: [], min: [], max: [] }
  const isTrash = Boolean(opts.isTrash)
  const aiEnabled = opts.aiEnabled !== false
  const win = {
    id: isTrash ? 'w-trash' : 'w-main',
    kind: isTrash ? 'trash' : 'folder',
    title: isTrash ? '回收站' : 'Proj',
    path: 'D:\\Proj',
    x: 40,
    y: 40,
    w: 840,
    h: 520,
    entries: [],
    history: ['D:\\Proj'],
    historyIndex: 0,
    viewMode: 'grid',
    maximized: Boolean(opts.maximized),
  }
  const deps = {
    h,
    React,
    getState: () => ({
      info: { desktop: 'D:\\Desktop', drives: [], ai: aiEnabled, preview: true, toaster: false },
      windows: [win],
      workspaces: [],
      focusId: win.id,
    }),
    patch: () => {},
    t: (k) => k,
    samePath: (a, b) => String(a || '').toLowerCase() === String(b || '').toLowerCase(),
    dirName: () => 'D:\\',
    baseName: () => 'Proj',
    windowById: () => win,
    patchWindow: () => {},
    patchWindowAi: () => {},
    bringToFront: () => {},
    toggleMaximize: (id) => calls.max.push(id),
    minimizeWindow: (id) => calls.min.push(id),
    closeWindow: (id) => calls.close.push(id),
    navigateWindow: () => {},
    canStep: () => false,
    stepHistory: () => {},
    loadTrash: () => {},
    openEntry: () => {},
    refreshPath: () => {},
    panelActions: {
      panelWidths: () => ({
        order: ['files'],
        widths: { files: 600, ai: 0, preview: 0 },
        panelHidden: { ai: true, files: false, preview: true },
        aiUnits: [],
        squeezed: false,
      }),
      togglePanel: () => {},
    },
    runtime: {
      stateWindow: () => ({
        panelOrder: ['ai', 'files', 'preview'],
        panels: {
          ai: { hidden: true, units: [] },
          files: { hidden: false, units: [{}] },
          preview: { hidden: true, units: [] },
        },
      }),
      unitsOfWindow: () => [],
      activeUnitOf: () => null,
      activeSessionOf: () => '',
      allAiUnits: () => [],
      queueSummaryOf: () => ({ pending: 0, queued: 0 }),
      layoutOf: () => ({
        order: ['files'],
        widths: { files: 600, ai: 0, preview: 0 },
        panelHidden: { ai: true, files: false, preview: true },
        aiUnits: [],
        squeezed: false,
      }),
    },
    windowDrag: { onHeadDown: () => {}, onGripDown: () => {} },
    startSplit: { startPanelSplit: () => {}, startUnitSplit: () => {} },
    marquee: { start: () => {}, consumeSuppressedClick: () => false },
    drag: { blocked: () => false, clearTarget: () => {}, setTarget: () => {}, isEmpty: () => true, hideTip: () => {} },
    mutations: { commitRename: async () => {} },
    menus: {
      openBlankMenu: () => {},
      openSidebarMenu: () => {},
      openChromeMenu: () => {},
      blankMenuItems: () => [],
      entryMenuItems: () => [],
    },
    selection: { getSelection: () => [], clearSelection: () => {}, focusSurface: () => {} },
    entryItem: { EntryItem: () => null },
    fileList: { ListView: () => null, sortEntries: (list) => list.slice(), sortOptions: [] },
    previewPanel: { PreviewPanel: () => null, isPreviewWrapped: () => false },
    aiUnitView: { AiUnitView: () => null },
    trashBody: { TrashBody: () => null },
    sessionTabs: { SessionTabs: () => null },
    aiOptions: {
      modelMenuItems: () => [],
      effortMenuItems: () => [],
      permissionMenuItems: () => [],
      modelLabelOf: () => 'Sonnet',
      effortLabelOf: () => '中',
      permissionLabelOf: () => '工作区',
      effectiveModelValue: () => 'sonnet',
    },
    textCommands: { textFieldOf: () => null, textMenuItems: () => [] },
    icons: {},
    references: { add: () => {} },
    viewState: {},
    setTip: () => {},
    bodyNodes: new Map(),
    inputNodes: new Map(),
    scrollMemory: new Map(),
  }
  return { win, deps, calls }
}

test('T4-chrome-icons: trafficCloseSvg, trafficMinimizeSvg, trafficMaximizeSvg render crisp 10x10 SVGs', async () => {
  const icons = await import('../src/ui/chrome-icons.js')
  for (const fnName of ['trafficCloseSvg', 'trafficMinimizeSvg', 'trafficMaximizeSvg']) {
    assert.equal(typeof icons[fnName], 'function', `${fnName} exported`)
    const svg = icons[fnName](fakeH)
    assert.equal(svg.type, 'svg', `${fnName} renders <svg>`)
    assert.equal(svg.props.viewBox, '0 0 10 10')
    assert.ok(String(svg.props.className || '').includes('fm-tl-glyph'))
  }
})

test('T4-frame-traffic-lights: top-left macOS order, handlers, clean right head, and conditional sep (Review Focus #4)', async () => {
  const { createWindowFrame } = await import('../src/windows/frame.js')

  // 1. Standard AI-enabled folder window
  const std = renderTestWindowFrame({ aiEnabled: true, isTrash: false })
  const stdTree = createWindowFrame(std.deps).WindowFrame({ win: std.win, zIndex: 10 })
  const headLeft = findNodes(stdTree, (n) => String(n.props.className || '').includes('fm-head-left'))[0]
  const headRight = findNodes(stdTree, (n) => String(n.props.className || '').includes('fm-head-right'))[0]
  assert.ok(headLeft && headRight, 'renders .fm-head-left and .fm-head-right')

  const tlGroup = headLeft.children[0]
  assert.ok(
    tlGroup && String(tlGroup.props.className || '').includes('fm-traffic-lights'),
    '.fm-traffic-lights sits at the very start of .fm-head-left',
  )
  const tlBtns = findNodes(tlGroup, (n) => n.type === 'button')
  assert.equal(tlBtns.length, 3, 'renders 3 traffic-light buttons')
  assert.equal(tlBtns[0].props['data-fm-win-close'], '1', '1st button is red close')
  assert.ok(String(tlBtns[0].props.className).includes('is-close'))
  assert.equal(tlBtns[1].props['data-fm-win-minimize'], '1', '2nd button preserves data-fm-win-minimize="1"')
  assert.ok(String(tlBtns[1].props.className).includes('is-min'))
  assert.equal(tlBtns[2].props['data-fm-win-maximize'], '1', '3rd button is green maximize')
  assert.ok(String(tlBtns[2].props.className).includes('is-max'))

  let minStopped = false
  tlBtns[0].props.onClick({ stopPropagation() {} })
  tlBtns[1].props.onClick({
    stopPropagation() {
      minStopped = true
    },
  })
  tlBtns[2].props.onClick({ stopPropagation() {} })
  assert.deepEqual(std.calls.close, ['w-main'])
  assert.deepEqual(std.calls.min, ['w-main'])
  assert.equal(minStopped, true, 'minimize button stops propagation')
  assert.deepEqual(std.calls.max, ['w-main'])

  assert.equal(
    findNodes(headLeft, (n) => String(n.props.className || '').includes('fm-head-sep')).length,
    1,
    'AI-enabled folder window renders 1 .fm-head-sep between traffic lights and AI dropdown pills',
  )
  assert.equal(
    findNodes(
      headRight,
      (n) => n.props['data-fm-win-close'] || n.props['data-fm-win-minimize'] || n.props['data-fm-win-maximize'],
    ).length,
    0,
    '.fm-head-right has NO window control buttons',
  )
  assert.equal(
    findNodes(
      headRight,
      (n) =>
        String(n.props.className || '').includes('fm-icon-btn') &&
        !String(n.props.className || '').includes('fm-panel-toggle'),
    ).length,
    0,
    '.fm-head-right drops legacy .fm-icon-btn close/min/max controls (keeps only panel toggles)',
  )

  // 2. Trash window: renders traffic lights cleanly with ZERO dangling .fm-head-sep (Review Focus #4)
  const trash = renderTestWindowFrame({ isTrash: true, aiEnabled: true })
  const trashTree = createWindowFrame(trash.deps).WindowFrame({ win: trash.win, zIndex: 11 })
  const trashLeft = findNodes(trashTree, (n) => String(n.props.className || '').includes('fm-head-left'))[0]
  assert.equal(
    findNodes(trashLeft, (n) => String(n.props.className || '').includes('fm-traffic-lights')).length,
    1,
    'Trash window renders .fm-traffic-lights',
  )
  assert.equal(
    findNodes(trashLeft, (n) => String(n.props.className || '').includes('fm-head-sep')).length,
    0,
    'Trash window renders NO dangling .fm-head-sep after traffic lights',
  )

  // 3. AI-disabled folder window: renders traffic lights cleanly with ZERO dangling .fm-head-sep (Review Focus #4)
  const noAi = renderTestWindowFrame({ isTrash: false, aiEnabled: false })
  const noAiTree = createWindowFrame(noAi.deps).WindowFrame({ win: noAi.win, zIndex: 12 })
  const noAiLeft = findNodes(noAiTree, (n) => String(n.props.className || '').includes('fm-head-left'))[0]
  assert.equal(
    findNodes(noAiLeft, (n) => String(n.props.className || '').includes('fm-head-sep')).length,
    0,
    'AI-disabled window renders NO dangling .fm-head-sep after traffic lights',
  )
})

// ===========================================================================
// Task 5: Global Apple Radii, Pills, Traffic Lights, Scheme 3 CSS, Light Mode & Scrollbars
// ===========================================================================

function extractRule(css, selectorPrefix) {
  let idx = css.startsWith(selectorPrefix) ? 0 : css.indexOf('\n' + selectorPrefix)
  if (idx >= 0 && css[idx] === '\n') idx += 1
  if (idx < 0) idx = css.indexOf('}' + selectorPrefix)
  if (idx >= 0 && css[idx] === '}') idx += 1
  if (idx < 0) idx = css.indexOf(selectorPrefix)
  if (idx < 0) return ''
  const end = css.indexOf('}', idx)
  return end < 0 ? css.slice(idx) : css.slice(idx, end + 1)
}

test('T5-css-radii: unified macOS radii (14px windows/popovers, 16px modals/float-wins, 12px menus)', async () => {
  const { CORE_SHARED_CSS, CORE_DESKTOP_CSS, OVERLAYS_CSS, TOASTER_CSS, SUPERVISOR_CSS } =
    await import('../src/ui/styles.js')
  const all = [CORE_SHARED_CSS, CORE_DESKTOP_CSS, OVERLAYS_CSS, TOASTER_CSS, SUPERVISOR_CSS].join('\n')

  assert.ok(extractRule(CORE_SHARED_CSS, '.fm-win{position:absolute').includes('border-radius:14px'), '.fm-win is 14px')
  for (const sel of ['.fm-dialog-card{', '.fm-toaster-float-win{', '.fm-toaster-wiz-card{']) {
    assert.ok(extractRule(all, sel).includes('border-radius:16px'), `${sel} is 16px`)
  }
  for (const sel of [
    '.fm-cc-pop{',
    '.fm-wallpaper-popover{',
    '.fm-balance-popover{',
    '.fm-toaster-popover{',
    '.fm-toaster-all-drawer{',
    '.fm-ws{',
    '.fm-file-op-card{',
    '.fm-nc-card{',
  ]) {
    assert.ok(extractRule(all, sel).includes('border-radius:14px'), `${sel} is 14px`)
  }
  for (const sel of [
    '.fm-menu{',
    '.fm-loc-pop{',
    '.fm-min-overflow-pop{',
    '.fm-toaster-overflow-pop{',
    '.fm-wm-col-menu{',
  ]) {
    assert.ok(extractRule(all, sel).includes('border-radius:12px'), `${sel} is 12px`)
  }
})

test('T5-css-pills-and-no-chevron: high-frequency controls are 999px pills and .fm-head-btn drops dropdown chevron', async () => {
  const { WINDOWS_CHROME_CSS } = await import('../src/ui/styles/windows.js')
  const { CORE_SHARED_CSS, CORE_DESKTOP_CSS, SUPERVISOR_CSS, LIGHT_THEME_CSS } = await import('../src/ui/styles.js')
  const all = [CORE_SHARED_CSS, CORE_DESKTOP_CSS, SUPERVISOR_CSS].join('\n')

  for (const sel of [
    '.fm-bar-btn{',
    '.fm-brand-btn{',
    '.fm-min-cap{',
    '.fm-min-more{',
    '.fm-search-input{',
    '.fm-head-btn{',
    '.fm-panel-toggles{',
    '.fm-panel-toggle{',
    '.fm-dialog-btn{',
    '.fm-wm-search{',
  ]) {
    assert.ok(extractRule(all, sel).includes('border-radius:999px'), `${sel} uses 999px pill radius`)
  }

  const headBtnDarkLines = WINDOWS_CHROME_CSS.split('\n').filter((l) => l.includes('.fm-head-btn'))
  assert.ok(
    headBtnDarkLines.every((l) => !l.includes('polyline')),
    'Dark .fm-head-btn drops right-side chevron SVG background-image',
  )
  const headBtnLightLines = LIGHT_THEME_CSS.split('\n').filter((l) => l.includes('.fm-head-btn'))
  assert.ok(
    headBtnLightLines.every((l) => !l.includes('polyline')),
    'Light .fm-head-btn drops right-side chevron SVG background-image',
  )
})

test('T5-css-traffic-lights: macOS red/yellow/green dots, hover glyph reveal, and inactive dim in Dark & Light', async () => {
  const { WINDOWS_CHROME_CSS } = await import('../src/ui/styles/windows.js')
  const { LIGHT_THEME_CSS } = await import('../src/ui/styles-light.js')

  assert.ok(WINDOWS_CHROME_CSS.includes('.fm-traffic-lights{'), 'defines .fm-traffic-lights')
  assert.ok(WINDOWS_CHROME_CSS.includes('#ff5f57'), 'red close dot #ff5f57')
  assert.ok(WINDOWS_CHROME_CSS.includes('#febc2e'), 'yellow min dot #febc2e')
  assert.ok(WINDOWS_CHROME_CSS.includes('#28c840'), 'green max dot #28c840')
  assert.ok(WINDOWS_CHROME_CSS.includes('.fm-traffic-lights:hover .fm-tl-glyph'), 'hover reveals glyphs across group')
  assert.ok(
    WINDOWS_CHROME_CSS.includes('.fm-win.is-inactive-surface .fm-traffic-lights:not(:hover) .fm-tl-btn'),
    'inactive dark window dims traffic lights',
  )
  assert.ok(
    LIGHT_THEME_CSS.includes('.fm-win.is-inactive-surface .fm-traffic-lights:not(:hover) .fm-tl-btn'),
    'inactive light window dims traffic lights',
  )
})

test('T5-css-scheme3-toaster: 36x36 squircle (no backdrop-filter), 11px/7.5px frosted badge, 14px close, no 136px overlay clamp', async () => {
  const { TOASTER_CSS, CORE_SHARED_CSS, CORE_DESKTOP_CSS } = await import('../src/ui/styles.js')

  const cardRule = extractRule(TOASTER_CSS, '.fm-toaster-card{')
  assert.ok(cardRule.includes('width:36px') && cardRule.includes('height:36px'), '.fm-toaster-card is 36x36')
  assert.ok(cardRule.includes('border-radius:10px'), '.fm-toaster-card uses 10px Apple squircle radius')
  assert.ok(!cardRule.includes('backdrop-filter'), 'Pitfall #24: .fm-toaster-card MUST NOT use backdrop-filter')

  const badgeRule = extractRule(TOASTER_CSS, '.fm-toaster-badge{')
  assert.ok(badgeRule.includes('min-width:11px') && badgeRule.includes('height:11px'), '.fm-toaster-badge is 11px')
  assert.ok(
    !badgeRule.includes('backdrop-filter'),
    'Pitfall #24: .fm-toaster-badge inside .fm-win has no backdrop-filter',
  )
  assert.ok(
    !badgeRule.includes('rgba(0,0,0') || !badgeRule.includes('border:1px solid rgba(0,0,0'),
    'frosted badge drops dark ring border',
  )
  assert.ok(
    TOASTER_CSS.includes('.fm-toaster-badge-num{') &&
      CORE_DESKTOP_CSS.includes('.fm-toaster-badge-num{') &&
      extractRule(TOASTER_CSS, '.fm-toaster-badge-num{').includes('font-size:12px') &&
      extractRule(TOASTER_CSS, '.fm-toaster-badge-num{').includes('scale(.625)'),
    'badge numeral scales 12px * 0.625 = 7.5px optical size (zh-CN min-font-size safe)',
  )

  const closeRule = extractRule(TOASTER_CSS, '.fm-dock-close{')
  assert.ok(closeRule.includes('width:14px') && closeRule.includes('height:14px'), '.fm-dock-close is 14x14')
  assert.ok(!TOASTER_CSS.includes('.fm-dock-pin-dot{') && !TOASTER_CSS.includes('.fm-dock-pin-dot.is-shifted{'))
  assert.ok(extractRule(TOASTER_CSS, '.fm-toaster-hover-callout{').includes('pointer-events:none'))
  assert.ok(
    !extractRule(CORE_SHARED_CSS, '.fm-toaster-rail.is-overlay{').includes('136px'),
    'overlay rail respects column width',
  )
})

test('T5-css-scrollbars: invisible narrow rail scrollbars and zero Chromium 121+ conflicting scrollbar-width:thin', async () => {
  const { FILES_BODY_CSS, FILES_FINDER_CSS } = await import('../src/ui/styles/files.js')
  const { PREVIEW_CSS, TRASH_CSS } = await import('../src/ui/styles/preview-trash.js')
  const { AI_CSS } = await import('../src/ui/styles/ai.js')
  const { OVERLAYS_CSS, TOASTER_CSS, SUPERVISOR_CSS, PRISM_CSS } = await import('../src/ui/styles.js')

  assert.ok(
    extractRule(TOASTER_CSS, '.fm-toaster-zone{').includes('scrollbar-width:none'),
    'narrow rail hides scrollbar',
  )
  assert.ok(extractRule(TOASTER_CSS, '.fm-dock-zone{').includes('scrollbar-width:none'), 'narrow dock hides scrollbar')
  assert.ok(
    TOASTER_CSS.includes('.fm-toaster-zone::-webkit-scrollbar'),
    'narrow rail defines display:none webkit scrollbar',
  )

  const audited = [
    ['FILES_BODY_CSS', FILES_BODY_CSS],
    ['FILES_FINDER_CSS', FILES_FINDER_CSS],
    ['PREVIEW_CSS', PREVIEW_CSS],
    ['TRASH_CSS', TRASH_CSS],
    ['AI_CSS', AI_CSS],
    ['OVERLAYS_CSS', OVERLAYS_CSS],
    ['TOASTER_CSS', TOASTER_CSS],
    ['SUPERVISOR_CSS', SUPERVISOR_CSS],
    ['PRISM_CSS', PRISM_CSS],
  ]
  for (const [name, css] of audited) {
    assert.equal(
      css.includes('scrollbar-width:thin'),
      false,
      `${name} must contain ZERO conflicting scrollbar-width:thin`,
    )
  }
  assert.ok(FILES_BODY_CSS.includes('::-webkit-scrollbar-button{display:none}'), 'wide scrollbars hide Windows arrows')
  assert.ok(SUPERVISOR_CSS.includes('::-webkit-scrollbar-button{display:none}'), 'WM scrollbars hide Windows arrows')
})

test('T5-css-light-toaster: LIGHT_THEME_CSS covers ALL Toaster secondary surfaces in Light Solid & Light Glass (Review Focus #5)', async () => {
  const { LIGHT_THEME_CSS } = await import('../src/ui/styles-light.js')
  const required = [
    '.fm-toaster-float-win',
    '.fm-toaster-mgr-card-row',
    '.fm-toaster-mgr-name',
    '.fm-toaster-all-card-name',
    '.fm-toaster-list-row',
    '.fm-toaster-err-sec',
    '.fm-toaster-pending-sec',
    '.fm-toaster-capsule',
    '.fm-toaster-badge',
    '.fm-toaster-hover-callout',
    '.fm-toaster-drag-tag',
    '.fm-toaster-wheel-hud',
    '::-webkit-scrollbar-thumb',
  ]
  for (const sel of required) {
    assert.ok(LIGHT_THEME_CSS.includes(sel), `LIGHT_THEME_CSS covers ${sel}`)
  }
})

// ===========================================================================
// Final Review Fixes (TDD Regression Pins)
// ===========================================================================

test('T-review-light-secondary: Light Mode covers shared labels, Toaster alerts/badges, drops capsule !important, and uses dark Wheel strokes', async () => {
  const { LIGHT_THEME_CSS } = await import('../src/ui/styles-light.js')
  const { CORE_DESKTOP_CSS, TOASTER_CSS, OVERLAYS_CSS } = await import('../src/ui/styles.js')
  const { createToasterWheel } = await import('../src/toaster/wheel.js')

  for (const sel of [
    '.fm-balance-field-label',
    '.fm-balance-check-row',
    '.fm-toaster-dev-warn',
    '.fm-toaster-watch-error',
    '.fm-toaster-route-trip-msg',
    '.fm-toaster-wiz-test-note',
    '.fm-toaster-ed-banner',
    '.fm-toaster-wiz-badge',
    '.fm-toaster-new-badge',
    '.fm-toaster-wheel-hud-pill',
    '.fm-toaster-float-resize',
    '.fm-toaster-cap-act',
    '.fm-toaster-capsule-stat',
    '.fm-toaster-topbar-pin-hint',
  ]) {
    assert.ok(LIGHT_THEME_CSS.includes(sel), `LIGHT_THEME_CSS must cover ${sel}`)
  }

  const dropRule = extractRule(CORE_DESKTOP_CSS, '.fm-toaster-capsule.is-drop-over{')
  assert.equal(
    dropRule.includes('!important'),
    false,
    '.fm-toaster-capsule.is-drop-over must not use !important so Light Mode can override',
  )

  assert.ok(
    TOASTER_CSS.includes('.fm-toaster-dedup-list::-webkit-scrollbar'),
    'dedup list uses 5px arrow-free scrollbar',
  )
  assert.ok(
    TOASTER_CSS.includes('.fm-toaster-wiz-textarea::-webkit-scrollbar'),
    'wizard textarea uses 5px arrow-free scrollbar',
  )
  assert.ok(
    CORE_DESKTOP_CSS.includes('.fm-toaster-overflow-pop::-webkit-scrollbar'),
    'overflow pop uses 5px arrow-free scrollbar',
  )
  assert.ok(
    OVERLAYS_CSS.includes('.fm-nc-prism-stories::-webkit-scrollbar'),
    'NC prism stories uses 5px arrow-free scrollbar',
  )

  const { h, React } = makeFakeReact({ 0: { active: true, x: 400, y: 300, page: 0, hoverIdx: 0 } })
  const tree = createToasterWheel({
    h,
    React,
    getState: () => ({
      effectiveAppearance: 'light',
      toaster: {
        toasters: [{ id: 'w1', name: '论文精读', icon: '📚', color: '#f59e0b', inputMode: 'file', order: 0 }],
      },
    }),
    drag: { isEmpty: () => false, getSelection: () => ['D:/a.pdf'] },
    toasterClient: {},
  }).ToasterWheel({ enabled: true })

  const paths = findNodes(tree, (n) => n.type === 'path')
  assert.ok(paths.length >= 8, 'wheel renders 8 sector paths')
  assert.ok(
    paths.every((p) => !String(p.props.stroke || '').includes('255,255,255')),
    'Light Mode wheel sectors use dark slate strokes instead of invisible white',
  )
})

test('T-review-dock-chip-isolation: paintChipIcon mounts on isolated empty span without destroying React SVG child', async () => {
  const { createToasterRail } = await import('../src/toaster/rail.js')
  const env = buildSampleRailEnv({
    columns: 1,
    dockGlobal: [
      { id: 'd-live', path: 'D:\\WS\\live.pdf', name: 'live.pdf', dir: false, pinned: false, exists: true },
      { id: 'd-dead', path: 'D:\\WS\\missing.pdf', name: 'missing.pdf', dir: false, pinned: false, exists: false },
    ],
  })
  const tree = createToasterRail(env.deps).ToasterRail({ win: { id: 'w1', path: 'D:\\WS' } })

  const liveTile = findNodes(tree, (n) => n.props['data-fm-dock-item'] === 'd-live')[0]
  const liveIconBox = findNodes(liveTile, (n) => String(n.props.className || '').includes('fm-dock-tile-icon'))[0]
  assert.equal(liveIconBox.props.ref, undefined, 'outer .fm-dock-tile-icon does NOT host imperative paintChipIcon ref')
  const chipSlot = findNodes(liveIconBox, (n) => String(n.props.className || '').includes('fm-dock-chip-slot'))[0]
  assert.ok(
    chipSlot && typeof chipSlot.props.ref === 'function',
    'existing file renders isolated .fm-dock-chip-slot ref',
  )
  assert.equal(
    chipSlot.children.length,
    0,
    '.fm-dock-chip-slot has zero React children so textContent="" is React-safe',
  )

  const deadTile = findNodes(tree, (n) => n.props['data-fm-dock-item'] === 'd-dead')[0]
  const deadIconBox = findNodes(deadTile, (n) => String(n.props.className || '').includes('fm-dock-tile-icon'))[0]
  assert.equal(
    findNodes(deadIconBox, (n) => String(n.props.className || '').includes('fm-dock-chip-slot')).length,
    0,
    'missing file does not render .fm-dock-chip-slot',
  )
  assert.equal(
    findNodes(deadIconBox, (n) => n.type === 'svg').length,
    1,
    'missing file renders fallback linear doc SVG',
  )
})

test('T-review-callout-viewport-clamp: near-edge hover callout and 1-col drag tags flip inside viewport instead of clipping', async () => {
  const { createToasterRail } = await import('../src/toaster/rail.js')
  const origWindow = globalThis.window
  globalThis.window = { innerWidth: 1000, innerHeight: 700, addEventListener: () => {}, removeEventListener: () => {} }
  try {
    // 1. Right-side rail sitting near the LEFT edge of the viewport (railRect.left = 80 < 280) -> must flip to right of rail (left >= railRect.right)
    const env = buildSampleRailEnv({ columns: 1 })
    const mod = createToasterRail(env.deps)
    const tree1 = mod.ToasterRail({ win: { id: 'w1', path: 'D:\\WS' } })
    const card = findNodes(tree1, (n) => n.props['data-toaster-id'] === 't-idle')[0]
    card.props.onMouseEnter({
      currentTarget: { getBoundingClientRect: () => ({ left: 80, right: 136, top: 120, bottom: 156, height: 36 }) },
    })
    env.reset()
    const tree2 = mod.ToasterRail({ win: { id: 'w1', path: 'D:\\WS' } })
    const callout = findNodes(tree2, (n) => n.props['data-fm-toaster-hover-callout'] === '1')[0]
    assert.ok(callout, 'hover callout renders after onMouseEnter')
    assert.ok(
      callout.props.style.left !== undefined && parseInt(callout.props.style.left, 10) >= 140,
      'near-left-edge right rail flips hover callout to right side (left >= 140px) instead of clipping off x < 0',
    )
  } finally {
    if (origWindow === undefined) delete globalThis.window
    else globalThis.window = origWindow
  }
})

test('T-review-accent-saturated-red: toasterAccentInk darkens saturated custom reds (#ff4d4d) for >= 4.5:1 Light Mode contrast', async () => {
  const { toasterAccentInk } = await import('../src/toaster/state.js')
  const ink = toasterAccentInk('#ff4d4d', true)
  assert.notEqual(ink.toLowerCase(), '#ff4d4d', 'saturated #ff4d4d must be darkened in Light Mode')
  const r = parseInt(ink.slice(1, 3), 16) / 255
  const g = parseInt(ink.slice(3, 5), 16) / 255
  const b = parseInt(ink.slice(5, 7), 16) / 255
  const lin = (c) => (c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4))
  const relLum = 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
  const cr = 1.05 / (relLum + 0.05)
  assert.ok(cr >= 4.5, `darkened #ff4d4d (${ink}) must achieve >= 4.5:1 contrast on white, got ${cr.toFixed(2)}:1`)
})

test('T-rail-scoped-file-drag: file drag activates ONLY the hovered file-panel rail, hides Dock pin on Dock drag, quiets during wheel latch, and auto-closes drag-opened AllCardsDrawer on leave', async () => {
  const fs = await import('node:fs')
  const { createDragService } = await import('../src/files/drag.js')
  const { createToasterRail } = await import('../src/toaster/rail.js')
  const { createToasterClient } = await import('../src/toaster/client.js')

  const prevDoc = globalThis.document
  const prevWin = globalThis.window
  const prevSetTimeout = globalThis.setTimeout
  const prevClearTimeout = globalThis.clearTimeout

  // Minimal DOM mock supporting capture/bubble listeners & closest(selector)
  const docListeners = new Map()
  const addDocListener = (type, fn, opts) => {
    const capture = typeof opts === 'boolean' ? opts : Boolean(opts && opts.capture)
    if (!docListeners.has(type)) docListeners.set(type, [])
    docListeners.get(type).push({ fn, capture })
  }
  const removeDocListener = (type, fn, opts) => {
    const capture = typeof opts === 'boolean' ? opts : Boolean(opts && opts.capture)
    const list = docListeners.get(type)
    if (!list) return
    const idx = list.findIndex((item) => item.fn === fn && item.capture === capture)
    if (idx >= 0) list.splice(idx, 1)
  }
  const dispatchDoc = (type, event) => {
    const list = (docListeners.get(type) || []).slice()
    for (const item of list.filter((it) => it.capture)) item.fn(event)
    for (const item of list.filter((it) => !it.capture)) item.fn(event)
  }
  const makeEl = (attrs = {}, parent = null) => {
    const el = {
      nodeType: 1,
      parentElement: parent,
      style: {},
      classList: { add() {}, remove() {} },
      getAttribute: (k) => (Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null),
      closest: (sel) => {
        const parts = String(sel || '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
        let cur = el
        while (cur) {
          for (const part of parts) {
            if (part === '.fm-win' && cur.getAttribute('data-win-id')) return cur
            if (part === '.fm-item' && cur.getAttribute('data-fm-flip-key')) return cur
            const m = /^\[([a-z0-9-]+)\]$/i.exec(part)
            if (m && cur.getAttribute(m[1]) != null) return cur
          }
          cur = cur.parentElement
        }
        return null
      },
      getBoundingClientRect: () => ({ left: 100, right: 160, top: 100, bottom: 140, width: 60, height: 40 }),
    }
    return el
  }

  const scheduledTimers = []
  let nextTimerId = 1

  try {
    globalThis.window = {
      innerWidth: 1280,
      innerHeight: 720,
      matchMedia: () => ({ matches: false }),
    }
    globalThis.document = {
      body: { appendChild() {}, removeChild() {} },
      createElement: () => makeEl(),
      querySelector: () => null,
      addEventListener: addDocListener,
      removeEventListener: removeDocListener,
    }
    globalThis.setTimeout = (fn, ms) => {
      const id = nextTimerId++
      scheduledTimers.push({ id, fn, ms, cleared: false })
      return id
    }
    globalThis.clearTimeout = (id) => {
      const hit = scheduledTimers.find((t) => t.id === id)
      if (hit) hit.cleared = true
    }

    const appState = {
      selection: ['D:\\WS\\paper.pdf'],
      desktopSelection: ['D:\\Desktop\\note.pdf'],
      windows: [
        { id: 'w1', path: 'D:\\WS', selection: ['D:\\WS\\paper.pdf'] },
        { id: 'w2', path: 'D:\\Docs', selection: [] },
      ],
    }
    const drag = createDragService({
      getState: () => appState,
      samePath: (a, b) => String(a || '').toLowerCase() === String(b || '').toLowerCase(),
      dirName: (p) => String(p || '').replace(/[\\/][^\\/]+$/, ''),
      clipboard: { dropPathsOn() {} },
    })

    // Build two live ToasterRail instances (w1 and w2) with stateful hooks that run effects
    function mountRail(winId) {
      let stateSlot = 0
      let refSlot = 0
      const states = new Map()
      const refs = new Map()
      let effects = []
      const ranEffects = new Set()
      const ReactLive = {
        Fragment: 'Fragment',
        useState: (init) => {
          const idx = stateSlot++
          if (!states.has(idx)) states.set(idx, typeof init === 'function' ? init() : init)
          return [
            states.get(idx),
            (next) => {
              const prev = states.get(idx)
              states.set(idx, typeof next === 'function' ? next(prev) : next)
            },
          ]
        },
        useRef: (init) => {
          const idx = refSlot++
          if (!refs.has(idx)) refs.set(idx, { current: init })
          return refs.get(idx)
        },
        useEffect: (fn, deps) => {
          effects.push({ idx: effects.length, fn, deps })
        },
        useLayoutEffect: (fn, deps) => {
          effects.push({ idx: effects.length, fn, deps })
        },
      }
      const env = buildSampleRailEnv({ columns: 1, drag })
      env.deps.React = ReactLive
      const railMod = createToasterRail(env.deps)
      const render = () => {
        stateSlot = 0
        refSlot = 0
        effects = []
        const tree = railMod.ToasterRail({ win: { id: winId, path: 'D:\\WS' } })
        for (const eff of effects) {
          if (Array.isArray(eff.deps) && eff.deps.length === 0) {
            if (ranEffects.has(eff.idx)) continue
            ranEffects.add(eff.idx)
            eff.fn()
          }
        }
        return tree
      }
      return { render, states }
    }

    const r1 = mountRail('w1')
    const r2 = mountRail('w2')
    r1.render()
    r2.render()

    const isRailActivated = (tree) =>
      findNodes(
        tree,
        (n) =>
          n.props['data-fm-toaster-all-cards-trigger'] === '1' &&
          String(n.props.className || '').includes('is-toaster-slot'),
      ).length === 1
    const hasPinSlot = (tree) =>
      findNodes(
        tree,
        (n) =>
          n.props['data-fm-dock-pin-drop'] === '1' && String(n.props.className || '').includes('fm-head-drop-slot'),
      ).length === 1
    const hasDragTags = (tree) =>
      findNodes(tree, (n) => String(n.props.className || '').includes('fm-toaster-drag-tags')).length === 1
    const hasAllDrawer = (tree) => findNodes(tree, (n) => n.props['data-fm-toaster-all-drawer'] === '1').length === 1

    // DOM hierarchy for w1 (file panel + AI panel), w2 (file panel), desktop, and w1's portaled AllCardsDrawer
    const desktopEl = makeEl({ 'data-fm-desktop': '1' })
    const win1El = makeEl({ 'data-win-id': 'w1' })
    const w1FilePanel = makeEl({ 'data-fm-file-panel-win-id': 'w1' }, win1El)
    const w1Item = makeEl({ 'data-fm-flip-key': 'D:\\WS\\paper.pdf' }, w1FilePanel)
    const w1AiPanel = makeEl({ 'data-fm-ai-panel': '1' }, win1El)
    const w1AllDrawerEl = makeEl({ 'data-fm-toaster-all-drawer': '1', 'data-fm-owner-win-id': 'w1' })
    const win2El = makeEl({ 'data-win-id': 'w2' })
    const w2FilePanel = makeEl({ 'data-fm-file-panel-win-id': 'w2' }, win2El)
    const w2BodyTextNode = { nodeType: 3, parentElement: w2FilePanel }

    // 1. Start drag inside w1 file panel -> ONLY w1 activates; w2 stays idle!
    drag.start({ currentTarget: w1Item, target: w1Item, clientX: 120, clientY: 120 }, 'w1')
    dispatchDoc('dragstart', { target: w1Item })
    let t1 = r1.render()
    let t2 = r2.render()
    assert.equal(isRailActivated(t1), true, 'starting file drag in w1 activates w1 rail')
    assert.equal(hasDragTags(t1), true, 'w1 shows 1-col floating card tags')
    assert.equal(hasPinSlot(t1), true, 'w1 shows blue Pin-to-Dock slot on normal file drag')
    assert.equal(isRailActivated(t2), false, 'w2 rail MUST stay idle when dragging inside w1')
    assert.equal(hasDragTags(t2), false, 'w2 MUST NOT render floating card tags')
    assert.equal(hasPinSlot(t2), false, 'w2 MUST NOT show blue Pin-to-Dock slot')

    // 2. Hover w1 amber All-Cards slot for 220ms -> drag-auto-opened AllCardsDrawer opens with owner attr
    const w1AmberSlot = findNodes(
      t1,
      (n) =>
        n.props['data-fm-toaster-all-cards-trigger'] === '1' &&
        String(n.props.className || '').includes('is-toaster-slot'),
    )[0]
    scheduledTimers.length = 0
    w1AmberSlot.props.onDragEnter({ preventDefault() {}, stopPropagation() {} })
    const hoverTimer = scheduledTimers.find((t) => !t.cleared && t.ms === 220)
    assert.ok(hoverTimer, 'hovering amber All-Cards slot schedules 220ms auto-open timer')
    hoverTimer.fn()
    t1 = r1.render()
    assert.equal(hasAllDrawer(t1), true, 'AllCardsDrawer auto-opens after 220ms drag hover')
    const drawerNode = findNodes(t1, (n) => n.props['data-fm-toaster-all-drawer'] === '1')[0]
    assert.equal(
      drawerNode.props['data-fm-owner-win-id'],
      'w1',
      'AllCardsDrawer tags data-fm-owner-win-id so hovering portaled drawer keeps w1 active',
    )

    // 2b. Moving cursor onto portaled AllCardsDrawer keeps w1 active & drawer open
    dispatchDoc('dragover', { target: w1AllDrawerEl, clientX: 200, clientY: 200 })
    t1 = r1.render()
    assert.equal(isRailActivated(t1), true, 'hovering w1 portaled AllCardsDrawer keeps w1 active')
    assert.equal(hasAllDrawer(t1), true, 'w1 AllCardsDrawer stays open while hovered')

    // 3. Move cursor into w1 AI panel (outside .fm-file-panel) -> w1 quiets AND drag-auto-opened drawer closes!
    dispatchDoc('dragover', { target: w1AiPanel, clientX: 600, clientY: 200 })
    t1 = r1.render()
    assert.equal(isRailActivated(t1), false, 'dragging into w1 AI panel quiets w1 Toaster rail')
    assert.equal(hasAllDrawer(t1), false, 'leaving w1 file panel auto-closes drag-opened AllCardsDrawer')

    // 4. Move cursor into w2 file panel (even via a Text node child!) -> ONLY w2 activates!
    dispatchDoc('dragover', { target: w2BodyTextNode, clientX: 900, clientY: 200 })
    t1 = r1.render()
    t2 = r2.render()
    assert.equal(isRailActivated(t1), false, 'w1 remains quiet when dragging in w2')
    assert.equal(isRailActivated(t2), true, 'dragging into w2 file panel activates ONLY w2 rail')
    assert.equal(hasDragTags(t2), true, 'w2 renders floating card tags when hovered')

    // 5. Shift wheel latches while hovering w2 -> w2 quiets; unlatching restores w2 automatically!
    drag.setWheelLatched(true)
    t2 = r2.render()
    assert.equal(isRailActivated(t2), false, 'Shift wheel latch temporarily quiets hovered w2 rail')
    drag.setWheelLatched(false)
    t2 = r2.render()
    assert.equal(isRailActivated(t2), true, 'closing Shift wheel restores w2 rail while still in w2 file panel')

    // 6. Drag out to Desktop -> all window rails go quiet
    dispatchDoc('dragover', { target: desktopEl, clientX: 20, clientY: 20 })
    t1 = r1.render()
    t2 = r2.render()
    assert.equal(isRailActivated(t1), false, 'w1 quiet over desktop')
    assert.equal(isRailActivated(t2), false, 'w2 quiet over desktop')
    drag.reset()

    // 7. Manually opened AllCardsDrawer stays open when a file drag leaves the file panel
    t1 = r1.render()
    const manualGridBtn = findNodes(t1, (n) => n.props['data-fm-toaster-all-cards-trigger'] === '1')[0]
    manualGridBtn.props.onClick({ stopPropagation() {} })
    t1 = r1.render()
    assert.equal(hasAllDrawer(t1), true, 'manual click opens AllCardsDrawer')
    drag.start({ currentTarget: w1Item, target: w1Item, clientX: 120, clientY: 120 }, 'w1')
    dispatchDoc('dragover', { target: desktopEl, clientX: 20, clientY: 20 })
    t1 = r1.render()
    assert.equal(
      hasAllDrawer(t1),
      true,
      'manually opened AllCardsDrawer MUST NOT auto-close when drag leaves file panel',
    )
    drag.reset()

    // 8. Dragging a file from Desktop starts with ALL window rails quiet, then activates w2 upon entering w2 file panel
    drag.start({ currentTarget: desktopEl, target: desktopEl, clientX: 40, clientY: 40 }, 'desktop')
    t1 = r1.render()
    t2 = r2.render()
    assert.equal(isRailActivated(t1), false, 'desktop drag keeps w1 quiet initially')
    assert.equal(isRailActivated(t2), false, 'desktop drag keeps w2 quiet initially')
    dispatchDoc('dragenter', { target: w2FilePanel, clientX: 850, clientY: 200 })
    t1 = r1.render()
    t2 = r2.render()
    assert.equal(isRailActivated(t1), false)
    assert.equal(isRailActivated(t2), true, 'desktop drag activates w2 once cursor enters w2 file panel')
    drag.reset()

    // 9. Dragging a pinned file out of Dock (fromDock: true): activates Toaster cards/tags on hovered rail, HIDES blue Pin-to-Dock slot
    const tc = createToasterClient({
      rpc: () => Promise.resolve({ ok: true }),
      getState: () => appState,
      patch: () => {},
      setTip: () => {},
      drag,
    })
    tc.startDockItemDrag(
      { currentTarget: w1Item, target: w1Item, clientX: 120, clientY: 120 },
      { path: 'D:\\WS\\paper.pdf' },
    )
    t1 = r1.render()
    t2 = r2.render()
    assert.equal(isRailActivated(t1), true, 'Dock file drag activates Toaster cards/All-Cards slot in hovered w1')
    assert.equal(hasPinSlot(t1), false, 'Dock file drag hides redundant blue Pin-to-Dock slot')
    assert.equal(isRailActivated(t2), false, 'Dock file drag in w1 keeps w2 idle')
    drag.reset()

    // 10. Source contract: WindowFrame stamps data-fm-file-panel-win-id on .fm-file-panel
    const frameSrc = fs.readFileSync(new URL('../src/windows/frame.js', import.meta.url), 'utf8')
    assert.ok(
      frameSrc.includes("'data-fm-file-panel-win-id': win.id"),
      'WindowFrame marks .fm-file-panel with data-fm-file-panel-win-id',
    )
  } finally {
    if (prevDoc === undefined) delete globalThis.document
    else globalThis.document = prevDoc
    if (prevWin === undefined) delete globalThis.window
    else globalThis.window = prevWin
    globalThis.setTimeout = prevSetTimeout
    globalThis.clearTimeout = prevClearTimeout
  }
})

// ===========================================================================
// Runner
// ===========================================================================

let passed = 0
let failed = 0
for (const { name, fn } of tests) {
  try {
    await fn()
    passed += 1
  } catch (error) {
    failed += 1
    console.error('  FAIL ' + name + ': ' + (error && error.stack ? error.stack : String(error)))
  }
}

if (failed > 0) {
  console.error(`toaster-v5-apple unit: ${failed} failed, ${passed} passed`)
  process.exit(1)
}
console.log(`toaster-v5-apple unit: ${passed} checks passed`)

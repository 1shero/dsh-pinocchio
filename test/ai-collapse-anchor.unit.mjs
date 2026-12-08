// Unit tests for Scheme B Collapse Anchor-Lock, Dynamic Tail Cushion,
// Double-Click Collapse (AI & Long User), Expanded Context Menu, and CSS guards.
import assert from 'node:assert/strict'
import {
  computeCollapseAnchorLayout,
  computeTailCushionPlan,
  reclaimTailCushionOnScroll,
} from '../src/ai/collapse-anchor.js'
import { computeRowWindow } from '../src/ai/row-virtualizer.js'
import { createRowsView } from '../src/ai/rows-view.js'
import { DEFAULT_SETTINGS, sanitizeSettings } from '../src/core/settings-schema.js'
import { AI_CSS } from '../src/ui/styles/ai.js'
import { LIGHT_THEME_CSS } from '../src/ui/styles-light.js'

let passed = 0
let failed = 0

async function run(name, fn) {
  try {
    await fn()
    passed += 1
  } catch (err) {
    failed += 1
    console.error('  FAIL', name + ':', err && err.stack ? err.stack : err)
  }
}

function h(type, props, ...children) {
  const flat = []
  const push = (item) => {
    if (Array.isArray(item)) item.forEach(push)
    else if (item !== null && item !== undefined && item !== false) flat.push(item)
  }
  children.forEach(push)
  return { type, props: props || {}, children: flat }
}

function makeReactStub() {
  return {
    Fragment: 'fragment',
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useEffect: () => {},
    useLayoutEffect: () => {},
    useRef: (init) => ({ current: init }),
    memo: (comp) => comp,
  }
}

function expandTree(node) {
  if (!node || typeof node !== 'object') return node
  if (typeof node.type === 'function') return expandTree(node.type(node.props || {}))
  return {
    type: node.type,
    props: node.props || {},
    children: (node.children || []).map(expandTree),
  }
}

function findAll(node, pred, out = []) {
  if (!node || typeof node !== 'object') return out
  if (pred(node)) out.push(node)
  for (const child of node.children || []) findAll(child, pred, out)
  return out
}

// ---------------------------------------------------------------------------
// 1. Scheme B Pre-Paint Anchor Layout Math
// ---------------------------------------------------------------------------
await run('computeCollapseAnchorLayout: sticky-top & header-exact lock phase cards at 0px drift', () => {
  const sticky = computeCollapseAnchorLayout({
    flowHeight: 700,
    cardHeight: 140,
    anchorMode: 'sticky-top',
  })
  assert.equal(sticky.desiredRelTop, 6)
  assert.equal(sticky.veilDirection, 'up')
  assert.equal(sticky.anchorOrigin, 'top')

  const exact = computeCollapseAnchorLayout({
    flowHeight: 700,
    cardHeight: 140,
    anchorMode: 'header-exact',
    hdrRelTop: 220,
  })
  assert.equal(exact.desiredRelTop, 220)
  assert.equal(exact.veilDirection, 'up')

  const clampedBottom = computeCollapseAnchorLayout({
    flowHeight: 700,
    cardHeight: 140,
    anchorMode: 'header-exact',
    hdrRelTop: 620,
  })
  assert.equal(clampedBottom.desiredRelTop, 700 - 140 - 16)
})

await run('computeCollapseAnchorLayout: long & short messages use click-anchored directional landing', () => {
  // Long reply scrolled mid-way: lands centered on cursor with converge veil.
  const longMid = computeCollapseAnchorLayout({
    flowHeight: 700,
    cardHeight: 110,
    anchorMode: 'message-click',
    clickRelY: 380,
    origTop: -1200,
    origBottom: 1800,
    stickySafeTop: 52,
  })
  assert.equal(longMid.desiredRelTop, 325)
  assert.equal(longMid.veilDirection, 'converge')
  assert.equal(longMid.anchorOrigin, 'center')

  // Long reply near bottom: locks bottom edge so downstream stays still, veil zips down.
  const longBottom = computeCollapseAnchorLayout({
    flowHeight: 700,
    cardHeight: 110,
    anchorMode: 'message-click',
    clickRelY: 560,
    origTop: -2400,
    origBottom: 600,
    stickySafeTop: 52,
  })
  assert.equal(longBottom.desiredRelTop, 490)
  assert.equal(longBottom.veilDirection, 'down')
  assert.equal(longBottom.anchorOrigin, 'bottom')

  // Short reply fully inside viewport: stays strictly inside its original visual footprint.
  const shortMid = computeCollapseAnchorLayout({
    flowHeight: 700,
    cardHeight: 90,
    anchorMode: 'message-click',
    clickRelY: 310,
    origTop: 200,
    origBottom: 420,
    stickySafeTop: 12,
  })
  assert.equal(shortMid.desiredRelTop, 265)
  assert.ok(shortMid.desiredRelTop >= 200 && shortMid.desiredRelTop + 90 <= 420)
  assert.equal(shortMid.veilDirection, 'converge')

  // Short reply clicked near top -> exact top lock with upward veil.
  const shortTop = computeCollapseAnchorLayout({
    flowHeight: 700,
    cardHeight: 90,
    anchorMode: 'message-click',
    clickRelY: 225,
    origTop: 200,
    origBottom: 420,
    stickySafeTop: 12,
  })
  assert.equal(shortTop.desiredRelTop, 200)
  assert.equal(shortTop.veilDirection, 'up')

  // Inside active sticky chapter: never slides under sticky bar.
  const avoidSticky = computeCollapseAnchorLayout({
    flowHeight: 700,
    cardHeight: 110,
    anchorMode: 'message-click',
    clickRelY: 60,
    origTop: -300,
    origBottom: 1200,
    stickySafeTop: 54,
  })
  assert.equal(avoidSticky.desiredRelTop, 54)
})

// ---------------------------------------------------------------------------
// 2. Dynamic Temporary Tail Cushion & Upward-Scroll Reclamation
// ---------------------------------------------------------------------------
await run('computeTailCushionPlan & reclaimTailCushionOnScroll prevent bottom-slamming and reclaim cleanly', () => {
  // Sufficient natural scroll range -> 0px cushion.
  const normal = computeTailCushionPlan({
    currentScrollTop: 1200,
    neededDelta: 200,
    scrollHeight: 4000,
    clientHeight: 700,
    currentCushionPx: 0,
  })
  assert.equal(normal.nextCushionPx, 0)
  assert.equal(normal.lockedScrollTop, 1400)

  // Collapsing the final chapter/message when near bottom -> exact deficit cushion injected!
  const nearBottom = computeTailCushionPlan({
    currentScrollTop: 1800,
    neededDelta: 574,
    scrollHeight: 2500,
    clientHeight: 700,
    currentCushionPx: 0,
  })
  assert.equal(nearBottom.nextCushionPx, 574)
  assert.equal(nearBottom.lockedScrollTop, 2374)

  // Even when naturalScrollHeight < clientHeight after shrinking, exact algebra holds!
  const shorterThanViewport = computeTailCushionPlan({
    currentScrollTop: 0,
    neededDelta: 514,
    scrollHeight: 680,
    clientHeight: 700,
    currentCushionPx: 0,
  })
  assert.equal(shorterThanViewport.nextCushionPx, 534)
  assert.equal(shorterThanViewport.lockedScrollTop, 514)

  // Scrolling up silently shrinks cushion with zero viewport jump.
  const afterScrollUp = reclaimTailCushionOnScroll({
    scrollTop: 2254,
    scrollHeight: 2500 + 574,
    clientHeight: 700,
    currentCushionPx: 574,
  })
  assert.equal(afterScrollUp, 454)

  // Scrolling above natural maxScroll reclaims 100% of cushion back to 0px.
  const fullyReclaimed = reclaimTailCushionOnScroll({
    scrollTop: 1750,
    scrollHeight: 2500 + 454,
    clientHeight: 700,
    currentCushionPx: 454,
  })
  assert.equal(fullyReclaimed, 0)

  // At scrollTop 0 even with short transcript, cushion drops immediately to 0.
  assert.equal(
    reclaimTailCushionOnScroll({ scrollTop: 0, scrollHeight: 1214, clientHeight: 700, currentCushionPx: 534 }),
    0,
  )
})

// ---------------------------------------------------------------------------
// 3. Double-Click Collapse, Expanded Context Menu, & Settings Toggle
// ---------------------------------------------------------------------------
await run('panelDoubleClickCompact defaults to true and sanitizes cleanly', () => {
  assert.equal(DEFAULT_SETTINGS.ai.panelDoubleClickCompact, true)
  assert.equal(sanitizeSettings(null).ai.panelDoubleClickCompact, true)
  assert.equal(sanitizeSettings({ ai: { panelDoubleClickCompact: false } }).ai.panelDoubleClickCompact, false)
  assert.equal(sanitizeSettings({ ai: { panelDoubleClickCompact: 'no' } }).ai.panelDoubleClickCompact, true)
})

await run(
  'expanded AI reply supports double-click collapse (>400 or cached), skips pre/code, and offers right-click menu',
  () => {
    const React = makeReactStub()
    const openedMenus = []
    const compactCalls = []
    const rowsView = createRowsView({
      h,
      React,
      rpc: async () => ({ available: false }),
      renderMarkdown: (text) => h('p', null, text),
      copyText: () => {},
      contextMenu: { openAt: (ev, opts) => openedMenus.push(opts) },
    })

    const longText = '这是一段很长的回复内容，用于验证双击收起与点击位置定锚能力。'.repeat(20)
    const tree = expandTree(
      h(rowsView.ConversationRow, {
        row: { kind: 'assistant', key: 'seq:10', seq: 10, turn: 2, blocks: [{ type: 'text', text: longText }] },
        sessionId: 's1',
        showMeta: true,
        doubleClickCompactEnabled: true,
        onToggleCompact: (payload) => compactCalls.push(payload),
        onToggleDoubleClickCompact: () => {},
      }),
    )
    assert.equal(tree.props['data-dblclick-collapse'], '1')

    // Double-click inside <pre> / <code> / <button> is ignored.
    tree.props.onDoubleClick({
      clientY: 320,
      target: { closest: (sel) => (sel.includes('pre') ? {} : null) },
    })
    assert.equal(compactCalls.length, 0, 'double-click inside pre/code must not collapse')

    // Double-click on normal prose collapses and forwards clientY.
    tree.props.onDoubleClick({
      clientY: 360,
      target: { closest: () => null },
    })
    assert.equal(compactCalls.length, 1)
    assert.equal(compactCalls[0].clientY, 360)
    assert.equal(compactCalls[0].trigger, 'dblclick')

    // Short reply (<=400 chars, no cache): no dblclick collapse, but right-click still offers 精简为摘要!
    const shortTree = expandTree(
      h(rowsView.ConversationRow, {
        row: { kind: 'assistant', key: 'seq:11', seq: 11, turn: 3, blocks: [{ type: 'text', text: '简短代码回复' }] },
        sessionId: 's1',
        showMeta: true,
        doubleClickCompactEnabled: true,
        onToggleCompact: (payload) => compactCalls.push(payload),
        onToggleDoubleClickCompact: () => {},
      }),
    )
    assert.equal(shortTree.props['data-dblclick-collapse'], undefined)
    assert.equal(shortTree.props.onDoubleClick, undefined)
    shortTree.props.onContextMenu({
      clientY: 410,
      preventDefault: () => {},
      stopPropagation: () => {},
      target: { closest: () => null },
    })
    assert.equal(openedMenus.length, 1)
    assert.equal(openedMenus[0].target.kind, 'ai-compact-message')
    assert.equal(openedMenus[0].target.collapseLabel, '精简为摘要')
    assert.equal(openedMenus[0].target.clientY, 410)
    openedMenus[0].target.onCollapse(openedMenus[0].target.clientY)
    assert.equal(compactCalls.length, 2)
    assert.equal(compactCalls[1].clientY, 410)
    assert.equal(compactCalls[1].trigger, 'context-menu')
  },
)

await run(
  'long user message removes bottom fold button, supports double-click collapse, and respects doubleClickCompactEnabled=false',
  () => {
    const React = makeReactStub()
    const foldCalls = []
    const compactCalls = []
    const openedMenus = []
    const rowsView = createRowsView({
      h,
      React,
      rpc: async () => ({ available: false }),
      renderMarkdown: (text) => h('p', null, text),
      copyText: () => {},
      contextMenu: { openAt: (ev, opts) => openedMenus.push(opts) },
    })

    const longUserText = '用户长消息正文内容。'.repeat(40)
    const expandedUser = expandTree(
      h(rowsView.ConversationRow, {
        row: { kind: 'user', key: 'seq:5', seq: 5, text: longUserText },
        sessionId: 's1',
        userCanFold: true,
        userFolded: false,
        userPreferCompact: false,
        doubleClickCompactEnabled: true,
        onToggleUserFold: (p) => foldCalls.push(p),
        onToggleCompact: (p) => compactCalls.push(p),
        onToggleDoubleClickCompact: () => {},
      }),
    )
    assert.equal(
      findAll(expandedUser, (n) => n.props && String(n.props.className || '').includes('fm-ai-user-fold-btn')).length,
      0,
      'bottom 收起长消息 button must be removed',
    )
    const bubble = findAll(expandedUser, (n) => n.props && n.props['data-dblclick-collapse'] === '1')[0]
    assert.ok(bubble, 'expanded long user bubble enables double-click collapse')
    bubble.props.onDoubleClick({ clientY: 280, target: { closest: () => null } })
    assert.equal(foldCalls.length, 1)
    assert.equal(foldCalls[0].folded, true)
    assert.equal(foldCalls[0].clientY, 280)

    // When doubleClickCompactEnabled=false, collapsed compact bubble hides tooltip and ignores double-click expand.
    const expandCalls = []
    const compactDisabled = expandTree(
      h(rowsView.ConversationRow, {
        row: { kind: 'user', key: 'seq:6', seq: 6, text: longUserText },
        sessionId: 's1',
        userCanFold: true,
        userFolded: true,
        doubleClickCompactEnabled: false,
        onToggleUserFold: (p) => expandCalls.push(p),
        onToggleDoubleClickCompact: () => {},
      }),
    )
    assert.equal(
      findAll(compactDisabled, (n) => n.props && n.props['data-dblclick-tip'] === '1').length,
      0,
      'dblclick tooltip must be hidden when panelDoubleClickCompact=false',
    )
    const foldedBubble = findAll(compactDisabled, (n) => n.props && n.props['data-user-folded'] === '1')[0]
    assert.ok(foldedBubble)
    foldedBubble.props.onDoubleClick({ target: { closest: () => null } })
    assert.equal(expandCalls.length, 0, 'double-click expand must be disabled when panelDoubleClickCompact=false')
    foldedBubble.props.onContextMenu({ preventDefault: () => {}, stopPropagation: () => {} })
    assert.equal(openedMenus.length, 1)
    assert.equal(openedMenus[0].target.doubleClickEnabled, false)
    assert.equal(typeof openedMenus[0].target.onToggleDoubleClickPref, 'function')
  },
)

await run('expanded message right-click yields to active text selection', () => {
  const prevWindow = globalThis.window
  try {
    globalThis.window = {
      getSelection: () => ({ toString: () => '用户选中的文本' }),
    }
    const React = makeReactStub()
    const openedMenus = []
    const rowsView = createRowsView({
      h,
      React,
      rpc: async () => ({ available: false }),
      renderMarkdown: (text) => h('p', null, text),
      contextMenu: { openAt: (ev, opts) => openedMenus.push(opts) },
    })
    const tree = expandTree(
      h(rowsView.ConversationRow, {
        row: { kind: 'assistant', key: 'seq:12', seq: 12, turn: 4, blocks: [{ type: 'text', text: '测试文本' }] },
        sessionId: 's1',
        showMeta: true,
        onToggleCompact: () => {},
      }),
    )
    tree.props.onContextMenu({
      clientY: 200,
      preventDefault: () => {},
      stopPropagation: () => {},
      target: { closest: () => null },
    })
    assert.equal(openedMenus.length, 0, 'must not open ai-compact-message when user has non-empty text selection')
  } finally {
    if (prevWindow === undefined) delete globalThis.window
    else globalThis.window = prevWindow
  }
})

await run('CSS redlines: veil slice has zero backdrop-filter and dead user-fold-btn rules are removed', () => {
  assert.ok(AI_CSS.includes('.fm-phase-veil-slice{'))
  assert.ok(AI_CSS.includes('.fm-ai-tail-cushion{'))
  assert.ok(LIGHT_THEME_CSS.includes('.fm-phase-veil-slice{'))
  const veilRule = AI_CSS.match(/\.fm-phase-veil-slice\{[^}]*\}/)
  assert.ok(veilRule && !veilRule[0].includes('backdrop-filter'), 'veil slice must never use backdrop-filter')
  assert.equal(AI_CSS.includes('.fm-ai-user-fold-btn'), false)
  assert.equal(LIGHT_THEME_CSS.includes('.fm-ai-user-fold-btn'), false)
  assert.ok(
    AI_CSS.includes('.fm-ai-vitem.is-phase-body.is-jump-highlight{border-radius:0;'),
    'phase-body jump highlight must keep straight side-bar edges (border-radius:0) on both left and right bars',
  )
  assert.ok(
    AI_CSS.includes('.fm-ai-vitem.is-phase-footer.is-jump-highlight{border-radius:0 0 14px 14px;'),
    'phase-footer jump highlight must preserve bottom-only border-radius',
  )
})

await run(
  'computeRowWindow: pinRowKey mounts overscan rows above target so Render-2 start shift cannot drop sticky collapse',
  () => {
    const rows = Array.from({ length: 50 }, (_, idx) => ({
      key: idx === 18 ? 'phase-collapsed:p2' : idx === 17 ? 'phase-seam:p2' : `row:${idx}`,
      kind: idx === 18 ? 'phase-collapsed' : idx === 17 ? 'phase-seam' : 'assistant',
      hidden: idx === 15,
    }))
    const heights = new Map(rows.map((r) => [r.key, 100]))
    // Simulate collapsing while scrollTop is still deep below the collapsed chapter (row 30 -> 3000px).
    const win1 = computeRowWindow({
      rows,
      scrollTop: 3000,
      viewportHeight: 600,
      heights,
      isRowHidden: (r) => Boolean(r.hidden),
      pinRowKey: 'phase-collapsed:p2',
      overscan: 4,
    })
    // Target is index 18; skipping hidden index 15, 4 visible rows above 18 are 17, 16, 14, 13 -> start <= 13.
    assert.equal(win1.mounted.start, 13, 'pinRowKey must mount overscan visible rows above target on Render 1')
    assert.equal(win1.spacer.top, 13 * 100, 'top spacer must match prefix[start]')

    // Render 2 after locking scrollTop directly to index 18 (17 visible rows above -> 1700px) keeps same start.
    const win2 = computeRowWindow({
      rows,
      scrollTop: 1700,
      viewportHeight: 600,
      heights,
      isRowHidden: (r) => Boolean(r.hidden),
      pinRowKey: 'phase-collapsed:p2',
      overscan: 4,
    })
    assert.equal(win2.mounted.start, win1.mounted.start, 'Render 2 must not shift mounted.start backwards above target')
  },
)

console.log(`ai-collapse-anchor unit: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)

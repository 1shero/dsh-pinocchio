// Unit tests for Scheme B Collapse Anchor-Lock, Dynamic Tail Cushion,
// Double-Click Collapse (AI & Long User), Expanded Context Menu, and CSS guards.
import assert from 'node:assert/strict'
import {
  computeCollapseAnchorLayout,
  computeExpandAnchorLayout,
  computeTailCushionPlan,
  reclaimTailCushionOnScroll,
} from '../src/ai/collapse-anchor.js'
import {
  bindWaterfallStickyHeader,
  layoutRelBottom,
  layoutRelTop,
  playWaterfallJumpArrival,
  runExpandAnchorLock,
} from '../src/ai/phase-sticky-collapse.js'
import { bindPhaseUnitHandlers } from '../src/ai/phase-unit-controller.js'
import { sameTurnTailRowProps } from '../src/ai/row-memo.js'
import { sameBookmarkSpineProps } from '../src/ai/bookmark-drawer.js'
import { createTimelineView, sameTimelineViewProps } from '../src/ai/timeline-view.js'
import { turnAnswerHash } from '../src/ai/turn-summary-client.js'
import { computeRowWindow, estimateRowHeight } from '../src/ai/row-virtualizer.js'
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

// ---------------------------------------------------------------------------
// 4. Scheme 2 Pre-Paint Expand Anchor-Lock, layoutRelTop/Bottom, Memo & Cache
// ---------------------------------------------------------------------------
await run(
  'computeExpandAnchorLayout: keeps upper-band cards steady and aligns lower/clipped cards below sticky',
  () => {
    // Message inside upper reading zone -> stays rock-steady at exact origTop.
    const upperMsg = computeExpandAnchorLayout({
      flowHeight: 700,
      stickySafeTop: 52,
      origTop: 120,
      kind: 'message',
    })
    assert.equal(upperMsg.desiredRelTop, 120)

    // Message low in viewport -> aligns cleanly below stickySafeTop.
    const lowerMsg = computeExpandAnchorLayout({
      flowHeight: 700,
      stickySafeTop: 52,
      origTop: 540,
      kind: 'message',
    })
    assert.equal(lowerMsg.desiredRelTop, 52)

    // Clipped above stickySafeTop -> clamps down to stickySafeTop.
    const clippedMsg = computeExpandAnchorLayout({
      flowHeight: 700,
      stickySafeTop: 54,
      origTop: 10,
      kind: 'message',
    })
    assert.equal(clippedMsg.desiredRelTop, 54)

    // Phase header inside upper band stays steady; phase header lower aligns to minTop.
    const upperPhase = computeExpandAnchorLayout({
      flowHeight: 700,
      stickySafeTop: 12,
      origTop: 150,
      kind: 'phase',
    })
    assert.equal(upperPhase.desiredRelTop, 150)

    const lowerPhase = computeExpandAnchorLayout({
      flowHeight: 700,
      stickySafeTop: 12,
      origTop: 332,
      kind: 'phase',
    })
    assert.equal(lowerPhase.desiredRelTop, 12)

    // Missing origTop falls back safely to minTop.
    const fallback = computeExpandAnchorLayout({ flowHeight: 700, stickySafeTop: 48, origTop: null, kind: 'message' })
    assert.equal(fallback.desiredRelTop, 48)
  },
)

await run(
  'layoutRelTop & layoutRelBottom: immune to active WAAPI translateY and tolerant of partial rect stubs',
  () => {
    const prevWin = globalThis.window
    try {
      const flow = {
        scrollTop: 1000,
        clientTop: 0,
        offsetTop: 0,
        offsetParent: null,
        getBoundingClientRect: () => ({ top: 100, height: 600 }),
      }
      // 1. Direct offsetParent === flow uses untransformed layout offset even when getBoundingClientRect is transformed.
      const directChild = {
        offsetParent: flow,
        offsetTop: 1012,
        offsetHeight: 44,
        getBoundingClientRect: () => ({ top: 100 + 12 + 232, bottom: 100 + 56 + 232, height: 44 }),
      }
      assert.equal(layoutRelTop(directChild, flow), 12)
      assert.equal(layoutRelBottom(directChild, flow), 56)

      // 2. Fallback path subtracts active CSS matrix translateY when offsetParent differs.
      globalThis.window = {
        getComputedStyle: () => ({ transform: 'matrix(1, 0, 0, 1, 0, 232)' }),
      }
      const transformedEl = {
        getAnimations: () => [{}],
        getBoundingClientRect: () => ({ top: 100 + 12 + 232, bottom: 100 + 56 + 232, height: 44 }),
      }
      assert.equal(layoutRelTop(transformedEl, flow), 12)
      assert.equal(layoutRelBottom(transformedEl, flow), 56)

      // 3. Partial mock rect `{ bottom: 260 }` (without `top`) returns null for top and 160 for bottom.
      const partialFooter = { getBoundingClientRect: () => ({ bottom: 260 }) }
      assert.equal(layoutRelTop(partialFooter, flow), null)
      assert.equal(layoutRelBottom(partialFooter, flow), 160)
    } finally {
      if (prevWin === undefined) delete globalThis.window
      else globalThis.window = prevWin
    }
  },
)

await run(
  'runExpandAnchorLock: pre-paint locks scrollTop, clears sticky overlap, reclaims tail cushion, protects phase border, and respects reduced-motion',
  () => {
    const prevWin = globalThis.window
    const prevDoc = globalThis.document
    try {
      let reduced = false
      globalThis.window = {
        matchMedia: () => ({ matches: reduced }),
      }
      globalThis.document = { querySelector: () => null }

      const innerAnims = []
      const outerAnims = []
      const innerRow = {
        getAnimations: () => [],
        animate: (kf, opts) => {
          innerAnims.push({ kf, opts })
        },
      }
      let flowTopVal = 600
      const targetEl = {
        hidden: false,
        offsetHeight: 380,
        classList: { contains: (cls) => cls === 'is-phase-body' },
        getAttribute: (k) => (k === 'data-row-key' ? 'seq:70' : ''),
        getAnimations: () => [],
        querySelector: (sel) => (sel === '.fm-ai-row' ? innerRow : null),
        animate: (kf, opts) => {
          outerAnims.push({ kf, opts })
        },
        getBoundingClientRect: () => ({
          top: 100 + (980 - flowTopVal),
          bottom: 100 + (980 - flowTopVal) + 380,
          height: 380,
        }),
      }
      let scrollHeightVal = 3000
      const flow = {
        get scrollTop() {
          return flowTopVal
        },
        set scrollTop(v) {
          flowTopVal = v
        },
        get scrollHeight() {
          return scrollHeightVal
        },
        clientHeight: 600,
        style: { clipPath: '' },
        getBoundingClientRect: () => ({ top: 100, height: 600 }),
        querySelector: (sel) => (sel.includes('seq:70') ? targetEl : null),
        querySelectorAll: () => [targetEl],
      }
      const stickySlotRef = {
        current: {
          style: { display: '' },
          getBoundingClientRect: () => ({ height: 40 }),
        },
      }
      const tailCushionPxRef = { current: 300 }
      const cushionUpdates = []
      const armedGuards = []
      let stickySyncCount = 0
      const scrollMemory = new Map()
      let scrollInfo = { top: 600, scrollHeight: 3000 }

      const res = runExpandAnchorLock(
        {
          targetRowKey: 'seq:70',
          kind: 'message',
          origTop: 380,
          stickySafeTop: 12,
          before: new Map([['seq:70', 380]]),
        },
        flow,
        's1',
        {
          tailCushionPxRef,
          applyCushion: (px) => {
            cushionUpdates.push(px)
            scrollHeightVal -= tailCushionPxRef.current - px
            tailCushionPxRef.current = px
          },
          stickySlotRef,
          syncStickyRef: {
            current: () => {
              stickySyncCount += 1
            },
          },
          clearGuard: () => {},
          armGuard: (_flow, _sid, spec) => armedGuards.push(spec),
          scrollMemory,
          scrollKeyRef: { current: 'w1:s1' },
          setScrollInfo: (updater) => {
            scrollInfo = typeof updater === 'function' ? updater(scrollInfo) : updater
          },
          highlight: () => {},
        },
      )

      assert.equal(res.ok, true)
      assert.equal(res.reducedMotion, false)
      // Initially aligns to desiredRelTop=12 -> flowTop=968, then nudges below live sticky (40+14=54) -> flowTop=926.
      assert.equal(flowTopVal, 926)
      assert.equal(res.actualRelTop, 54)
      assert.ok(stickySyncCount >= 2, 'must re-sync sticky bar before and after sticky clearance nudge')
      // Natural scrollHeight (2700) >= 926 + 600, so excess 300px tail cushion is reclaimed synchronously to 0!
      assert.deepEqual(cushionUpdates, [0])
      assert.equal(tailCushionPxRef.current, 0)
      assert.equal(armedGuards.length, 1)
      assert.equal(armedGuards[0].key, 'seq:70')
      assert.equal(armedGuards[0].allowTailCushion, false)
      // Phase-body message animates inner `.fm-ai-row` (never outer `.fm-ai-vitem`) to preserve 3px chapter borders.
      assert.equal(innerAnims.length, 1)
      assert.equal(outerAnims.length, 0)
      assert.equal(scrollInfo.top, 926)
      assert.equal(scrollMemory.get('w1:s1').top, 926)

      // Reduced-motion mode still locks scrollTop synchronously while skipping WAAPI animations.
      reduced = true
      flowTopVal = 600
      innerAnims.length = 0
      const reducedRes = runExpandAnchorLock(
        { targetRowKey: 'seq:70', kind: 'message', origTop: 380, stickySafeTop: 54 },
        flow,
        's1',
        {
          stickySlotRef,
          syncStickyRef: { current: () => {} },
          clearGuard: () => {},
          armGuard: () => {},
          scrollMemory,
          scrollKeyRef: { current: 'w1:s1' },
          setScrollInfo: () => {},
          highlight: () => {},
        },
      )
      assert.equal(reducedRes.ok, true)
      assert.equal(reducedRes.reducedMotion, true)
      assert.equal(flowTopVal, 926)
      assert.equal(innerAnims.length, 0, 'reduced-motion must skip WAAPI reveal animations')
    } finally {
      if (prevWin === undefined) delete globalThis.window
      else globalThis.window = prevWin
      if (prevDoc === undefined) delete globalThis.document
      else globalThis.document = prevDoc
    }
  },
)

await run('bindWaterfallStickyHeader: reads live mountedRangeRef without tearing down ResizeObserver', () => {
  const prevWin = globalThis.window
  const prevRO = globalThis.ResizeObserver
  let roCount = 0
  let roDisconnects = 0
  try {
    globalThis.ResizeObserver = class {
      constructor() {
        roCount += 1
      }
      observe() {}
      disconnect() {
        roDisconnects += 1
      }
    }
    globalThis.window = {
      addEventListener: () => {},
      removeEventListener: () => {},
      requestAnimationFrame: (cb) => {
        cb()
        return 1
      },
      cancelAnimationFrame: () => {},
    }
    const barEl = {
      getAttribute: (k) => (k === 'data-phase-sticky' ? 'ph-1' : null),
      getBoundingClientRect: () => ({ height: 38 }),
      style: {},
    }
    const slot = { style: {}, firstElementChild: barEl }
    const shell = { getBoundingClientRect: () => ({ left: 0, right: 400, top: 0, height: 400 }) }
    const flow = {
      parentElement: shell,
      offsetWidth: 400,
      clientWidth: 400,
      style: {},
      getBoundingClientRect: () => ({ left: 0, right: 400, top: 0, height: 400 }),
      querySelector: () => null,
      addEventListener: () => {},
      removeEventListener: () => {},
    }
    const rows = [
      { kind: 'phase-header', phase: { phaseId: 'ph-1', title18: '阶段一' }, isAlt: false },
      { kind: 'assistant', key: 'seq:2' },
      { kind: 'phase-footer', phase: { phaseId: 'ph-1' } },
    ]
    const mountedRef = { current: { start: 0, end: 3 } }
    const stickySlotRef = { current: slot }
    const stickyStateRef = { current: { phaseId: null, isAlt: false } }
    const stickyMountedRef = { current: { phaseId: 'ph-1', isAlt: false } }
    const syncStickyRef = { current: null }
    const cleanup = bindWaterfallStickyHeader(
      flow,
      true,
      false,
      rows,
      mountedRef,
      [stickySlotRef, stickyStateRef, stickyMountedRef, syncStickyRef],
      () => {},
    )
    assert.equal(roCount, 1)
    assert.equal(stickyStateRef.current.phaseId, null, 'header at idx 0 with mountedStart 0 is not scrolled past')
    // Mutate mountedRangeRef in place (scrolling past header without re-running effect) and invoke syncSticky.
    mountedRef.current = { start: 1, end: 2 }
    syncStickyRef.current()
    assert.equal(stickyStateRef.current.phaseId, 'ph-1', 'must pick up live mountedRangeRef without effect rebuild')
    assert.equal(roCount, 1, 'ResizeObserver must not be recreated on scroll range shift')
    cleanup()
    assert.equal(roDisconnects, 1)
  } finally {
    if (prevWin === undefined) delete globalThis.window
    else globalThis.window = prevWin
    if (prevRO === undefined) delete globalThis.ResizeObserver
    else globalThis.ResizeObserver = prevRO
  }
})

await run('memo comparators & session hashCache skip redundant renders and SHA-1 recomputation', () => {
  const row = { key: 'turn-tail:5', kind: 'turn-tail', seq: 5 }
  const noop = () => {}
  const prevTail = {
    row,
    sessionId: 's1',
    compactState: { active: true, status: 'ready', error: '', hasCache: true, isLong: true, isLatest: false },
    onToggleCompact: noop,
  }
  const sameTail = {
    row,
    sessionId: 's1',
    compactState: { active: true, status: 'ready', error: '', hasCache: true, isLong: true, isLatest: false },
    onToggleCompact: noop,
  }
  const changedTail = {
    row,
    sessionId: 's1',
    compactState: { active: false, status: 'ready', error: '', hasCache: true, isLong: true, isLatest: false },
    onToggleCompact: noop,
  }
  assert.equal(sameTurnTailRowProps(prevTail, sameTail), true)
  assert.equal(sameTurnTailRowProps(prevTail, changedTail), false)

  const phases = [{ phaseId: 'ph-1', title18: '阶段一' }]
  const turns = [{ seq: 2, turn: 1 }]
  assert.equal(
    sameBookmarkSpineProps(
      { phases, turns, activePhaseId: 'ph-1', phaseChaptersEnabled: true, onJumpChapter: noop },
      { phases, turns, activePhaseId: 'ph-1', phaseChaptersEnabled: true, onJumpChapter: noop },
    ),
    true,
  )
  assert.equal(
    sameBookmarkSpineProps(
      { phases, turns, activePhaseId: 'ph-1', phaseChaptersEnabled: true, onJumpChapter: noop },
      { phases, turns, activePhaseId: 'ph-2', phaseChaptersEnabled: true, onJumpChapter: noop },
    ),
    false,
  )

  const cache = new Map()
  const sample = '这是一段需要计算 SHA-1 的长回复文本。'.repeat(25)
  const h1 = turnAnswerHash(sample, cache)
  assert.equal(cache.size, 1)
  const h2 = turnAnswerHash(sample, cache)
  const hDirect = turnAnswerHash(sample)
  assert.equal(h1, hDirect)
  assert.equal(h2, hDirect)
})

await run(
  'bindPhaseUnitHandlers: expanding one or all chapters routes through prepareExpandAnchor without smooth scroll',
  () => {
    const rowHandlers = {}
    const expandAnchorCalls = []
    const smoothScrollCalls = []
    const cushionCalls = []
    let collapseState = { sessionId: 's1', allCollapsed: true, overrides: new Set() }
    const phases = [
      { phaseId: 'ph-1', startTurn: 1, endTurn: 4, startSeq: 1, endSeq: 8, title18: '阶段一', loaded: true },
      { phaseId: 'ph-2', startTurn: 5, endTurn: 8, startSeq: 9, endSeq: 16, title18: '阶段二', loaded: true },
    ]
    const fakeItem = {
      hidden: false,
      getAttribute: (k) => (k === 'data-row-key' ? 'phase-collapsed:ph-2' : ''),
      getBoundingClientRect: () => ({ top: 200, bottom: 260, height: 60 }),
    }
    const fakeFlow = {
      getBoundingClientRect: () => ({ top: 0, height: 600 }),
      querySelectorAll: () => [fakeItem],
    }
    const ctrl = bindPhaseUnitHandlers(rowHandlers, {
      win: { id: 'w1' },
      sessionId: 's1',
      phaseClient: null,
      setTip: () => {},
      flowNodes: new Map([['w1', fakeFlow]]),
      isFlowPinned: () => false,
      enabled: true,
      collapsedIds: new Set(['ph-1', 'ph-2']),
      allCollapsed: true,
      closedPhases: phases,
      phases,
      turns: [],
      minTurn: 1,
      maxTurn: 8,
      hasEarlier: false,
      preserveBeforeSeq: 0,
      inlineConfirm: null,
      organizeModal: null,
      timelineMode: false,
      refs: [
        { current: { phaseId: null, isAlt: false } },
        { current: [{ key: 'phase-collapsed:ph-2', kind: 'phase-collapsed', phase: phases[1] }] },
        { current: { map: new Map() } },
        { current: null },
        { current: 's1' },
        { current: 1 },
        { current: 1 },
        { current: [] },
        { current: new Set(['ph-1', 'ph-2']) },
      ],
      actions: [
        (px) => cushionCalls.push(px),
        () => {},
        (rowKey, opts) => smoothScrollCalls.push({ rowKey, opts }),
        (t) => t,
        () => [],
        null,
        null,
        (req) => expandAnchorCalls.push(req),
      ],
      setters: [
        (updater) => {
          collapseState = typeof updater === 'function' ? updater(collapseState) : updater
        },
        () => {},
        () => {},
        () => {},
        () => {},
        () => {},
        () => {},
      ],
    })

    // Expanding single collapsed chapter routes to prepareExpandAnchor (zero smooth-scroll calls).
    rowHandlers.onTogglePhaseCollapse('ph-2')
    assert.equal(expandAnchorCalls.length, 1)
    assert.equal(expandAnchorCalls[0].targetRowKey, 'phase-header:ph-2')
    assert.equal(expandAnchorCalls[0].sourceRowKey, 'phase-collapsed:ph-2')
    assert.equal(expandAnchorCalls[0].kind, 'phase')
    assert.equal(expandAnchorCalls[0].mode, 'expand')
    assert.equal(smoothScrollCalls.length, 0)
    assert.equal(cushionCalls[0], 0)
    assert.equal(collapseState.overrides.has('ph-2'), true)

    // Expanding all chapters routes through prepareExpandAnchor (`expand-all`) anchored to visible chapter.
    ctrl.toggleAll()
    assert.equal(expandAnchorCalls.length, 2)
    assert.equal(expandAnchorCalls[1].targetRowKey, 'phase-header:ph-2')
    assert.equal(expandAnchorCalls[1].kind, 'phase')
    assert.equal(expandAnchorCalls[1].mode, 'expand-all')
    assert.equal(smoothScrollCalls.length, 0)
    assert.equal(collapseState.allCollapsed, false)
  },
)

await run('computeRowWindow pinRowKey anti-explosion & estimateRowHeight O(1) cap keep far jumps bounded', () => {
  const rows = []
  for (let i = 0; i < 250; i += 1) {
    rows.push({ key: 'row-' + i, kind: 'assistant', text: 'line\n'.repeat(10) })
  }
  // Stale scrollTop near the bottom while pinRowKey targets index 1 (e.g. await-row after loadEarlier):
  // must center on pinRowKey instead of spanning rows 1..249 into the DOM!
  const winFar = computeRowWindow({
    rows,
    scrollTop: 99999,
    viewportHeight: 600,
    heights: new Map(),
    overscan: 8,
    pinRowKey: 'row-1',
  })
  assert.ok(winFar.mounted.start <= 1 && winFar.mounted.end > 1, 'pinned row-1 must remain mounted')
  assert.ok(
    winFar.mounted.end - winFar.mounted.start < 40,
    `far pinRowKey must stay bounded (< 40 rows), got ${winFar.mounted.end - winFar.mounted.start}`,
  )

  // Nearby pinRowKey within maxBridge still bridges smoothly with current scrollTop.
  const winNear = computeRowWindow({
    rows,
    scrollTop: 2000,
    viewportHeight: 600,
    heights: new Map(),
    overscan: 8,
    pinRowKey: 'row-25',
  })
  assert.ok(winNear.mounted.start <= 25 && winNear.mounted.end > 25)

  // estimateRowHeight early-caps large >=2500-char messages in O(1) to 1200px (matches exact cap).
  const hugeRow = { kind: 'assistant', blocks: [{ type: 'text', text: 'x'.repeat(12000) }] }
  assert.equal(estimateRowHeight(hugeRow), 1200)
})

await run(
  'playWaterfallJumpArrival: strict read-before-write batching, directional GPU glide, cancel() & reduced-motion',
  () => {
    const prevWin = globalThis.window
    const prevDoc = globalThis.document
    try {
      let reduced = false
      globalThis.window = { matchMedia: () => ({ matches: reduced }) }
      globalThis.document = { querySelector: () => null }

      const ops = []
      const cancelled = []
      const makeItem = (key, top, h) => ({
        hidden: false,
        offsetParent: null,
        offsetHeight: h,
        get offsetTop() {
          ops.push('read:' + key)
          return top
        },
        getAttribute: (k) => (k === 'data-row-key' ? key : ''),
        getAnimations: () => [
          {
            cancel() {
              ops.push('cancel-prev:' + key)
            },
          },
        ],
        animate: (kf, opts) => {
          ops.push('animate:' + key)
          const anim = {
            kf,
            opts,
            cancel() {
              cancelled.push(key)
            },
          }
          return anim
        },
      })
      const flow = {
        scrollTop: 500,
        clientHeight: 600,
        querySelectorAll: () => [
          makeItem('above', 100, 50), // relBot = -350 (off-screen above -> skipped)
          makeItem('vis-1', 512, 120), // relTop = 12, relBot = 132 (visible)
          makeItem('vis-2', 660, 200), // relTop = 160, relBot = 360 (visible)
          makeItem('below', 1400, 100), // relTop = 900 (off-screen below -> skipped)
        ],
      }
      // Patch offsetParent so layoutRelTop uses fast direct-child offsetTop path.
      const items = flow.querySelectorAll()
      items.forEach((it) => {
        it.offsetParent = flow
      })
      flow.querySelectorAll = () => items

      const cancel = playWaterfallJumpArrival(flow, -1)
      const firstWriteIdx = ops.findIndex((o) => o.startsWith('cancel-prev:') || o.startsWith('animate:'))
      const lastReadIdx = ops.map((o, i) => (o.startsWith('read:') ? i : -1)).reduce((a, b) => Math.max(a, b), -1)
      assert.ok(
        firstWriteIdx > lastReadIdx,
        `all layout reads must precede all animation writes: ${JSON.stringify(ops)}`,
      )
      assert.deepEqual(
        ops.filter((o) => o.startsWith('animate:')),
        ['animate:vis-1', 'animate:vis-2'],
        'only visible rows animate',
      )
      cancel()
      assert.deepEqual(cancelled, ['vis-1', 'vis-2'], 'returned cancel() aborts all active arrival animations')

      // Reduced-motion skips all animations cleanly.
      reduced = true
      ops.length = 0
      const noopCancel = playWaterfallJumpArrival(flow, 1)
      assert.equal(ops.filter((o) => o.startsWith('animate:')).length, 0)
      noopCancel()
    } finally {
      if (prevWin === undefined) delete globalThis.window
      else globalThis.window = prevWin
      if (prevDoc === undefined) delete globalThis.document
      else globalThis.document = prevDoc
    }
  },
)

await run(
  'sameTimelineViewProps & lazy closed-chapter bodies avoid re-renders and DOM bloat in 220-turn drawer',
  () => {
    const noop = () => {}
    const phases = [
      {
        phaseId: 'ph-1',
        ordinal: 1,
        phaseType: 'design',
        title18: '阶段一',
        recap200: '摘要一',
        startTurn: 1,
        endTurn: 2,
        loaded: true,
      },
      {
        phaseId: 'ph-2',
        ordinal: 2,
        phaseType: 'implement',
        title18: '阶段二',
        recap200: '摘要二',
        startTurn: 3,
        endTurn: 4,
        loaded: true,
      },
    ]
    const turns = [
      { turn: 1, seq: 2, title22: 'T1', fullText: 'T1' },
      { turn: 2, seq: 4, title22: 'T2', fullText: 'T2' },
      { turn: 3, seq: 6, title22: 'T3', fullText: 'T3' },
      { turn: 4, seq: 8, title22: 'T4', fullText: 'T4' },
    ]
    const base = {
      sessionId: 's1',
      turns,
      phases,
      drawerMode: true,
      drawerOpen: true,
      drawerLayout: 'docked',
      activePhaseId: 'ph-1',
      activeTurn: 1,
      phaseChaptersEnabled: true,
      onSelectChapter: noop,
      onSelectTurn: noop,
    }
    assert.equal(sameTimelineViewProps(base, Object.assign({}, base)), true, 'identical open props skip re-render')
    assert.equal(
      sameTimelineViewProps(base, Object.assign({}, base, { activePhaseId: 'ph-2' })),
      false,
      'activePhaseId change triggers re-render',
    )
    assert.equal(
      sameTimelineViewProps(
        Object.assign({}, base, { drawerOpen: false, activePhaseId: 'ph-1' }),
        Object.assign({}, base, { drawerOpen: false, activePhaseId: 'ph-2' }),
      ),
      true,
      'closed drawer stays frozen across activePhaseId updates',
    )

    // Closed chapters do not mount `.fm-tl-ch-body` until expanded (eliminates ~220-button DOM bloat).
    const h = (type, props, ...children) => ({ type, props: props || {}, children: children.flat() })
    const hooks = []
    let cursor = 0
    const ReactStub = {
      memo: (c) => c,
      useState(init) {
        const idx = cursor++
        if (idx >= hooks.length) hooks.push(typeof init === 'function' ? init() : init)
        return [
          hooks[idx],
          (v) => {
            hooks[idx] = typeof v === 'function' ? v(hooks[idx]) : v
          },
        ]
      },
      useRef(init) {
        const idx = cursor++
        if (idx >= hooks.length) hooks.push({ current: init })
        return hooks[idx]
      },
      useMemo(fn) {
        return fn()
      },
      useEffect() {},
      useLayoutEffect() {},
    }
    const { TimelineView } = createTimelineView({ h, React: ReactStub })
    cursor = 0
    const closedTree = TimelineView(base)
    const closedJson = JSON.stringify(closedTree)
    assert.equal(closedJson.includes('fm-tl-ch-body'), false, 'closed chapters omit .fm-tl-ch-body from DOM')
    assert.equal(closedJson.includes('fm-tl-ch-acc'), true, 'accordion shell stays mounted for smooth CSS Grid open')

    const findBtn = (node, pred) => {
      if (!node || typeof node !== 'object') return null
      if (pred(node)) return node
      for (const ch of node.children || []) {
        const hit = findBtn(ch, pred)
        if (hit) return hit
      }
      return null
    }
    const ph2Head = findBtn(closedTree, (n) => n.props && n.props['data-tl-chapter-head'] === 'ph-2')
    assert.ok(ph2Head)
    ph2Head.props.onClick()
    cursor = 0
    const openTree = TimelineView(base)
    const openJson = JSON.stringify(openTree)
    assert.equal(openJson.includes('fm-tl-ch-body'), true, 'expanding ph-2 mounts its .fm-tl-ch-body')
    assert.equal(openJson.includes('摘要二'), true, 'expanded ph-2 renders recap')
    assert.equal(openJson.includes('摘要一'), false, 'collapsed ph-1 body stays unmounted')
  },
)

await run(
  'bindPhaseUnitHandlers.jumpChapter omits nextCollapsedIds when target chapter is already expanded',
  async () => {
    const rowHandlers = {}
    const scrollCalls = []
    const phases = [
      { phaseId: 'ph-1', startTurn: 1, endTurn: 4, startSeq: 1, endSeq: 8, title18: '阶段一', loaded: true },
      { phaseId: 'ph-2', startTurn: 5, endTurn: 8, startSeq: 9, endSeq: 16, title18: '阶段二', loaded: true },
    ]
    const collapsedSet = new Set(['ph-2'])
    const ctrl = bindPhaseUnitHandlers(rowHandlers, {
      win: { id: 'w1' },
      sessionId: 's1',
      phaseClient: null,
      setTip: () => {},
      flowNodes: new Map(),
      isFlowPinned: () => false,
      enabled: true,
      collapsedIds: collapsedSet,
      allCollapsed: false,
      closedPhases: phases,
      phases,
      turns: [],
      minTurn: 1,
      maxTurn: 8,
      hasEarlier: false,
      preserveBeforeSeq: 0,
      inlineConfirm: null,
      organizeModal: null,
      timelineMode: true,
      keepTimelineOnJump: true,
      refs: [
        { current: { phaseId: null, isAlt: false } },
        { current: [{ key: 'phase-header:ph-1', kind: 'phase-header', phase: phases[0] }] },
        { current: { map: new Map() } },
        { current: null },
        { current: 's1' },
        { current: 1 },
        { current: 1 },
        { current: [] },
        { current: collapsedSet },
      ],
      actions: [
        () => {},
        () => {},
        (rowKey, opts) => scrollCalls.push({ rowKey, opts }),
        (t) => t,
        () => [],
        null,
        null,
        null,
      ],
      setters: [() => {}, () => {}, () => {}, () => {}, () => {}, () => {}, () => {}],
    })

    await ctrl.jumpChapter(phases[0])
    assert.equal(scrollCalls.length, 1)
    assert.equal(scrollCalls[0].rowKey, 'phase-header:ph-1')
    assert.equal(
      scrollCalls[0].opts.nextCollapsedIds,
      undefined,
      'expanded target chapter must omit nextCollapsedIds to skip redundant decorateFlowRows',
    )

    await ctrl.jumpChapter(phases[1])
    assert.equal(scrollCalls.length, 2)
    assert.equal(scrollCalls[1].rowKey, 'phase-header:ph-2')
    assert.ok(
      scrollCalls[1].opts.nextCollapsedIds instanceof Set && !scrollCalls[1].opts.nextCollapsedIds.has('ph-2'),
      'collapsed target chapter passes updated nextCollapsedIds without target id',
    )
  },
)

console.log(`ai-collapse-anchor unit: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)

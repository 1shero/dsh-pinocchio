// Unit tests for Mainline B1 Upstream Evidence Board UI components, component-off gating,
// preview data-line hooks, context-menu coverage, session hiding & CSS pitfalls.md #24 check.
// Pure Node (virtual element tree inspection); no browser required.
import { strict as assert } from 'node:assert'
import { createPreviewPanel } from '../src/preview/panel.js'
import { createContextMenuRegistry, READABLE_TEXT_SELECTOR, capabilitiesOf } from '../src/ui/context-menu.js'
import { createTextCommands } from '../src/ui/text-commands.js'
import { createSessionMeta } from '../src/ai/sessions.js'
import { filterVisibleTabSessions } from '../src/ai/session-tabs.js'
import { createUpstreamSelectionBar } from '../src/upstream/selection-bar.js'
import { createUpstreamBoardCanvas } from '../src/upstream/board-canvas.js'
import { createUpstreamBoardFocus } from '../src/upstream/board-focus.js'
import { createUpstreamBoardFloatLayer } from '../src/upstream/board-float.js'
import { createUpstreamDiagModal } from '../src/upstream/diag-modal.js'
import { OVERLAYS_CSS } from '../src/ui/styles-overlays.js'
import { PREVIEW_SUMMARY_CSS } from '../src/ui/styles/preview-trash.js'
import { LIGHT_THEME_CSS } from '../src/ui/styles-light.js'
import { WINDOWS_CHROME_CSS } from '../src/ui/styles/windows.js'
import * as chromeIcons from '../src/ui/chrome-icons.js'
import * as overlaysChunk from '../src/chunks/ui-overlays.js'

function createFakeReact() {
  const h = (type, props, ...children) => ({
    type,
    props: props || {},
    children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false),
  })
  const React = {
    Fragment: Symbol.for('react.fragment'),
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useEffect: () => {},
    useMemo: (fn) => fn(),
    useCallback: (fn) => fn,
    useRef: (init) => ({ current: init }),
  }
  return { h, React }
}

function renderTree(node) {
  if (!node || typeof node !== 'object') return node
  if (Array.isArray(node)) return node.map(renderTree)
  if (typeof node.type === 'function') {
    return renderTree(node.type(Object.assign({}, node.props, { children: node.children })))
  }
  return Object.assign({}, node, {
    children: Array.isArray(node.children) ? node.children.map(renderTree) : [],
  })
}

function findNodes(tree, pred, out = []) {
  if (!tree) return out
  if (Array.isArray(tree)) {
    for (const item of tree) findNodes(item, pred, out)
    return out
  }
  if (typeof tree !== 'object') return out
  if (pred(tree)) out.push(tree)
  if (Array.isArray(tree.children)) {
    for (const c of tree.children) findNodes(c, pred, out)
  }
  return out
}

function collectText(tree) {
  if (tree === null || tree === undefined || tree === false) return ''
  if (typeof tree === 'string' || typeof tree === 'number') return String(tree)
  if (Array.isArray(tree)) return tree.map(collectText).join(' ')
  if (typeof tree === 'object' && Array.isArray(tree.children)) return tree.children.map(collectText).join(' ')
  return ''
}

function testContextMenuAndSessionFiltering() {
  assert.ok(READABLE_TEXT_SELECTOR.includes('.prism-canvas'), 'READABLE_TEXT_SELECTOR includes .prism-canvas')
  assert.ok(READABLE_TEXT_SELECTOR.includes('.fm-upstream-float'), 'READABLE_TEXT_SELECTOR includes .fm-upstream-float')
  assert.equal(capabilitiesOf({ upstream: false }).upstream, false)
  assert.equal(capabilitiesOf({ upstream: true }).upstream, true)

  // Context menu registration gated strictly by info.upstream
  const makeMenu = (upstreamEnabled) => {
    const state = { info: { upstream: upstreamEnabled, ai: false, preview: true }, windows: [] }
    const registry = createContextMenuRegistry({ getState: () => state, patch: () => {} })
    const textCommands = createTextCommands({ rpc: async () => ({}), setTip: () => {} })
    textCommands.registerMenuItems(registry, {
      copyText: () => {},
      t: () => '复制',
      onUpstreamTrace: () => {},
      onUpstreamTracePrompt: () => {},
    })
    return registry.resolve({
      state,
      target: { kind: 'text-selection', text: 'some selected theorem' },
      surface: { kind: 'preview' },
      selection: { mode: 'single', count: 1, items: [] },
      capabilities: capabilitiesOf(state.info),
    })
  }

  const offItems = makeMenu(false)
    .filter((i) => i && i.id)
    .map((i) => i.id)
  assert.equal(offItems.includes('selection.upstream'), false, 'context menu hides upstream when info.upstream=false')
  assert.equal(offItems.includes('selection.upstreamPrompt'), false)

  const onItems = makeMenu(true)
    .filter((i) => i && i.id)
    .map((i) => i.id)
  assert.equal(
    onItems.includes('selection.upstream'),
    true,
    'context menu shows 🌊 溯流 when info.upstream=true (even if ai=false)',
  )
  assert.equal(onItems.includes('selection.upstreamPrompt'), true)

  // Client session filter excludes upstreamSessionIds
  const sessionMeta = createSessionMeta({
    getState: () => ({
      sessions: [
        { sessionId: 'normal-1', cwd: 'D:\\Repo', updatedAt: 100 },
        { sessionId: 'up-hidden-1', cwd: 'D:\\Repo', updatedAt: 200 },
        { sessionId: 'up-hidden-arch', cwd: 'D:\\Repo', updatedAt: 50 },
      ],
      archivedIds: ['up-hidden-arch'],
      pinnedIds: [],
      sidechatSessionIds: [],
      upstreamSessionIds: ['up-hidden-1', 'up-hidden-arch'],
    }),
    samePath: (a, b) => String(a).toLowerCase() === String(b).toLowerCase(),
    isSubagentSession: () => false,
  })
  assert.deepEqual(
    sessionMeta.folderSessions('D:\\Repo').map((s) => s.sessionId),
    ['normal-1'],
    'folderSessions hides upstreamSessionIds',
  )
  assert.equal(sessionMeta.archivedSessions('D:\\Repo').length, 0, 'archivedSessions hides upstreamSessionIds')
  assert.equal(sessionMeta.archivedIn('D:\\Repo'), 0, 'archivedIn excludes upstreamSessionIds')

  // SessionTabs pool filter also excludes upstreamSessionIds
  const visibleTabs = filterVisibleTabSessions(
    [
      { sessionId: 'normal-1', cwd: 'D:\\Repo' },
      { sessionId: 'up-hidden-1', cwd: 'D:\\Repo' },
    ],
    'D:\\Repo',
    {
      sidechatSessionIds: [],
      upstreamSessionIds: ['up-hidden-1'],
      samePath: (a, b) => String(a).toLowerCase() === String(b).toLowerCase(),
      isSubagentSession: () => false,
    },
  )
  assert.deepEqual(
    visibleTabs.map((s) => s.sessionId),
    ['normal-1'],
    'filterVisibleTabSessions excludes upstreamSessionIds',
  )
}

function testPreviewToolbarGateAndPlainTextLineHooks() {
  const { h, React } = createFakeReact()
  const codeCalls = []
  const fakeMdProvider = {
    renderMarkdown: (txt) => [h('p', null, txt)],
    renderCode: (props) => {
      codeCalls.push(props)
      return h('div', { 'data-mock-code': props.lang, 'data-force-virtual': props.forceVirtual ? '1' : '0' })
    },
  }

  const renderPreview = (upstreamEnabled, previewData) => {
    const { PreviewPanel } = createPreviewPanel({
      h,
      React,
      getState: () => ({
        info: { preview: true, upstream: upstreamEnabled },
        settings: { preview: {} },
        workspaces: [],
      }),
      previewActions: {},
      markdownProvider: fakeMdProvider,
      patchWindow: () => {},
    })
    return renderTree(
      h(PreviewPanel, {
        win: {
          id: 'w1',
          path: 'D:\\Repo',
          previewOn: true,
          previewPath: 'D:\\Repo\\' + (previewData.name || 'book.txt'),
          previewData,
        },
      }),
    )
  }

  // 1. info.upstream=false hides 🌊 button
  const offTree = renderPreview(false, { kind: 'text', name: 'book.txt', text: 'line1\nline2', size: 12 })
  assert.equal(
    findNodes(offTree, (n) => n.props && n.props['data-preview-upstream-btn'] === '1').length,
    0,
    'preview toolbar hides 🌊 button when upstream disabled',
  )

  // 2. info.upstream=true shows 🌊 button, renders per-line data-line with lineOffset & windowed banner
  const onTree = renderPreview(true, {
    kind: 'text',
    name: 'book.txt',
    text: 'Chapter 10\nForeshadowing line',
    size: 400000,
    truncated: true,
    windowed: true,
    lineOffset: 4300,
    targetLine: 4500,
    reason: '已定位至第 4500 行附近片段',
  })
  assert.equal(findNodes(onTree, (n) => n.props && n.props['data-preview-upstream-btn'] === '1').length, 1)
  assert.equal(findNodes(onTree, (n) => n.props && n.props['data-preview-windowed'] === '1').length, 1)
  const textLines = findNodes(onTree, (n) => n.props && n.props.className && n.props.className.includes('fm-text-line'))
  assert.equal(textLines.length, 2)
  assert.equal(textLines[0].props['data-line'], '4300')
  assert.equal(textLines[1].props['data-line'], '4301')

  // 3. >500-line plain text file switches to VirtualCode (`lang: 'text', forceVirtual: true`)
  codeCalls.length = 0
  const bigPlain = Array.from({ length: 520 }, (_, i) => `L${i + 1}`).join('\n')
  renderPreview(true, { kind: 'text', name: 'novel.txt', text: bigPlain, size: 10000 })
  assert.equal(codeCalls.length, 1)
  assert.equal(codeCalls[0].lang, 'text')
  assert.equal(codeCalls[0].forceVirtual, true)
}

function testBoardCanvasFocusFloatDiagAndCssRedlines() {
  const { h, React } = createFakeReact()
  const sampleNodes = [
    { nodeId: 'origin', label: '第6步推导', kind: 'origin', brief35: '原点', summary150: '原点说明', depth: 0 },
    {
      nodeId: 'n_local',
      label: '真实源码定义',
      kind: 'local',
      brief35: '位于 helper.js',
      summary150: '已核实真实文件。',
      sourcePath: 'D:\\Repo\\helper.js',
      sourceLineStart: 12,
      sourceLineEnd: 20,
      sourceQuote: 'function helper() {}',
      sourceVerified: true,
      depth: 1,
    },
    {
      nodeId: 'n_unverified',
      label: '未核实概念',
      kind: 'concept',
      brief35: '降级后无超链接',
      summary150: 'sourceVerified 为 false。',
      sourcePath: 'D:\\Repo\\ghost.js',
      sourceVerified: false,
      depth: 1,
    },
    {
      nodeId: 'n_audit',
      label: '隐含前提告警',
      kind: 'audit',
      brief35: '红线关时不可见',
      summary150: '审计节点。',
      depth: 1,
    },
  ]
  const sampleEdges = [
    { edgeId: 'e1', fromNodeId: 'n_local', toNodeId: 'origin', relation: 'define', label: '定义', isAudit: false },
    {
      edgeId: 'e2',
      fromNodeId: 'n_unverified',
      toNodeId: 'origin',
      relation: 'context',
      label: '语境',
      isAudit: false,
    },
    { edgeId: 'e3', fromNodeId: 'n_audit', toNodeId: 'origin', relation: 'conflict', label: '红线', isAudit: true },
  ]

  // 1. Canvas hides audit nodes & conflict edges when auditEnabled=false
  const { UpstreamBoardCanvas } = createUpstreamBoardCanvas({ h, React })
  const canvasOff = renderTree(
    h(UpstreamBoardCanvas, {
      board: { originNodeId: 'origin', auditEnabled: false },
      nodes: sampleNodes,
      edges: sampleEdges,
      selectedNodeId: 'n_unverified',
      drawerOpen: true,
    }),
  )
  assert.equal(
    findNodes(canvasOff, (n) => n.props && n.props['data-upstream-node-id'] === 'n_audit').length,
    0,
    'hides audit node when redline OFF',
  )
  assert.equal(
    findNodes(canvasOff, (n) => n.props && n.props['data-edge-relation'] === 'conflict').length,
    0,
    'hides conflict edge when redline OFF',
  )
  assert.equal(
    findNodes(canvasOff, (n) => n.props && n.props['data-upstream-jump-btn'] === '1').length,
    0,
    'never shows ↗ 直达原文 for unverified node',
  )

  // 2. Canvas shows audit node & conflict edge when auditEnabled=true, and shows ↗ 直达原文 for verified node
  const canvasOn = renderTree(
    h(UpstreamBoardCanvas, {
      board: { originNodeId: 'origin', auditEnabled: true },
      nodes: sampleNodes,
      edges: sampleEdges,
      selectedNodeId: 'n_local',
      drawerOpen: true,
    }),
  )
  assert.equal(
    findNodes(canvasOn, (n) => n.props && n.props['data-upstream-node-id'] === 'n_audit').length,
    1,
    'shows audit node when redline ON',
  )
  assert.equal(findNodes(canvasOn, (n) => n.props && n.props['data-edge-relation'] === 'conflict').length, 1)
  assert.equal(
    findNodes(canvasOn, (n) => n.props && n.props['data-upstream-jump-btn'] === '1').length,
    1,
    'shows ↗ 直达原文 for verified local node',
  )

  // 3. Focus View renders breadcrumb + verified source button
  const { UpstreamBoardFocus } = createUpstreamBoardFocus({ h, React })
  const focusTree = renderTree(
    h(UpstreamBoardFocus, {
      board: { originNodeId: 'origin', auditEnabled: false },
      nodes: sampleNodes,
      edges: sampleEdges,
      focusNodeId: 'n_local',
    }),
  )
  const focusText = collectText(focusTree)
  assert.ok(
    focusText.includes('第6步推导') && focusText.includes('真实源码定义'),
    'focus view renders origin breadcrumb',
  )
  assert.equal(findNodes(focusTree, (n) => n.props && n.props['data-upstream-jump-btn'] === '1').length, 1)

  // 4. Selection bar renders [ 🌊 溯流 ] [ 💬 带问题… ] and stops mouseup/pointerup bubbling
  const { UpstreamSelectionBar } = createUpstreamSelectionBar({ h, React })
  const barTree = renderTree(
    h(UpstreamSelectionBar, {
      bar: { left: 120, top: 200, anchor: { selectedText: 'test' }, promptOpen: false, nonce: 1 },
    }),
  )
  assert.equal(findNodes(barTree, (n) => n.props && n.props['data-upstream-sel-go'] === '1').length, 1)
  assert.equal(findNodes(barTree, (n) => n.props && n.props['data-upstream-sel-ask'] === '1').length, 1)
  assert.equal(typeof barTree.props.onMouseUp, 'function', 'selection bar stops mouseup bubbling')
  assert.equal(typeof barTree.props.onPointerUp, 'function', 'selection bar stops pointerup bubbling')

  // 4b. Multiple UpstreamBoardCanvas instances produce distinct SVG <marker> IDs (no multi-float collision)
  const canvasA = renderTree(
    h(UpstreamBoardCanvas, {
      board: { boardId: 'ub-alpha', originNodeId: 'origin', auditEnabled: true },
      nodes: sampleNodes,
      edges: sampleEdges,
    }),
  )
  const canvasB = renderTree(
    h(UpstreamBoardCanvas, {
      board: { boardId: 'ub-beta', originNodeId: 'origin', auditEnabled: true },
      nodes: sampleNodes,
      edges: sampleEdges,
    }),
  )
  const markersA = findNodes(canvasA, (n) => n.type === 'marker').map((m) => m.props.id)
  const markersB = findNodes(canvasB, (n) => n.type === 'marker').map((m) => m.props.id)
  assert.equal(markersA.length, 2)
  assert.equal(markersB.length, 2)
  assert.notEqual(markersA[0], markersB[0], 'distinct SVG prove marker IDs across floats')
  assert.notEqual(markersA[1], markersB[1], 'distinct SVG conflict marker IDs across floats')

  // 5. Float shell renders switcher, redline toggle, diag button & synthesis button
  const { UpstreamBoardFloatLayer } = createUpstreamBoardFloatLayer({
    h,
    React,
    upstreamClient: {
      focusFloat: () => {},
      closeBoard: () => {},
      updateBoard: () => {},
      openDiagnostics: () => {},
      synthesizeBoard: () => {},
    },
    getModels: () => [{ value: 'deepseek::deepseek-chat', label: 'DeepSeek', efforts: [] }],
  })
  const floatTree = renderTree(
    h(UpstreamBoardFloatLayer, {
      floats: [
        {
          boardId: 'ub-1',
          board: {
            boardId: 'ub-1',
            title: '测试证据墙',
            originNodeId: 'origin',
            viewMode: 'board',
            auditEnabled: false,
          },
          nodes: sampleNodes,
          edges: sampleEdges,
          busy: false,
          zIndex: 9650,
        },
      ],
    }),
  )
  assert.equal(findNodes(floatTree, (n) => n.props && n.props['data-upstream-open-diag'] === '1').length, 1)
  assert.equal(findNodes(floatTree, (n) => n.props && n.props['data-upstream-synth-btn'] === '1').length, 1)

  // 6. Diagnostics modal renders probe strip, reset button & null usage honestly
  const { UpstreamDiagModal } = createUpstreamDiagModal({ h, React })
  const diagTree = renderTree(
    h(UpstreamDiagModal, {
      diag: {
        open: true,
        boardId: 'ub-1',
        scope: 'board',
        probe: {
          componentActive: true,
          dbStatus: { boardCount: 1, nodeCount: 4, sizeBytes: 4096, hiddenSessionCount: 1 },
          diagLogStatus: { sizeBytes: 1024 },
          hostCapabilities: { readonlyPresetId: 'ro-preset' },
        },
        runs: [
          {
            runId: 'r-1',
            op: 'start',
            ok: true,
            tsStart: 1796600000000,
            timingsMs: { total: 1200 },
            toolCalls: [],
            usage: { uncachedInputTokens: 500, cacheReadTokens: null, outputTokens: 100, totalTokens: 600 },
            specGuard: { parseMode: 'fenced', rawNodeCount: 2, keptNodeCount: 2, filteredAuditCount: 0, grounding: [] },
          },
        ],
      },
    }),
  )
  const diagText = collectText(diagTree)
  assert.equal(findNodes(diagTree, (n) => n.props && n.props['data-upstream-reset-btn'] === '1').length, 1)
  assert.ok(diagText.includes('未返回 (null)'), 'diagnostics modal renders missing usage fields honestly as null')

  // 7. ui-overlays lazy chunk exports both overlay factories
  assert.equal(typeof overlaysChunk.createUpstreamBoardFloatLayer, 'function')
  assert.equal(typeof overlaysChunk.createUpstreamDiagModal, 'function')

  // 8. Pitfalls #23/#24/#28/#34 CSS redline checks:
  // - .fm-upstream-card MUST NOT apply backdrop-filter (#24)
  // - .fm-upstream-float MUST only apply backdrop-filter on ::before (#23/#34)
  // - Vertical flex scroll areas MUST declare overscroll-behavior:contain and >*{flex:0 0 auto} (#28)
  const allUpstreamCss = OVERLAYS_CSS + '\n' + PREVIEW_SUMMARY_CSS + '\n' + LIGHT_THEME_CSS
  const cardRules = allUpstreamCss.split('\n').filter((line) => line.includes('.fm-upstream-card'))
  assert.ok(cardRules.length > 0, 'card CSS rules exist')
  for (const rule of cardRules) {
    assert.equal(
      rule.includes('backdrop-filter'),
      false,
      `pitfalls.md #24 violated: .fm-upstream-card must never use backdrop-filter (${rule})`,
    )
  }
  const floatBackdropLines = allUpstreamCss
    .split('\n')
    .filter((line) => line.includes('.fm-upstream-float') && line.includes('backdrop-filter'))
  assert.ok(floatBackdropLines.length >= 2, 'glass backdrop-filter exists on ::before for dark & light')
  for (const rule of floatBackdropLines) {
    assert.ok(
      rule.includes('.fm-upstream-float::before') || rule.includes('.fm-upstream-float.is-glass::before'),
      `pitfalls.md #23/#34 violated: backdrop-filter must live on ::before (${rule})`,
    )
  }
  for (const scroller of [
    '.fm-upstream-history-list',
    '.fm-upstream-drawer',
    '.fm-upstream-focus-scroll',
    '.fm-upstream-diag-list',
    '.fm-preview-upstream-hist',
  ]) {
    assert.ok(
      allUpstreamCss.includes(`${scroller}>*{flex:0 0 auto}`),
      `pitfalls.md #28: ${scroller} must have >*{flex:0 0 auto}`,
    )
    const decl = allUpstreamCss.split('\n').find((line) => line.startsWith(`${scroller}{`))
    assert.ok(decl && decl.includes('overscroll-behavior:contain'), `pitfalls.md #28: ${scroller} overscroll-behavior`)
    assert.ok(decl && decl.includes('min-height:0'), `pitfalls.md #28: ${scroller} min-height:0`)
  }

  // 9. Anti-selection CSS guards: float shell, board canvas, edge labels & drag shield
  // must disable selection while readable prose & inputs opt back into user-select:text.
  const floatDecl = OVERLAYS_CSS.split('\n').find((line) => line.startsWith('.fm-upstream-float{'))
  assert.ok(floatDecl && floatDecl.includes('user-select:none'), '.fm-upstream-float disables default chrome selection')
  const boardDecl = OVERLAYS_CSS.split('\n').find((line) => line.startsWith('.fm-upstream-board{'))
  assert.ok(boardDecl && boardDecl.includes('user-select:none'), '.fm-upstream-board disables selection during pan')
  assert.ok(boardDecl && boardDecl.includes('touch-action:none'), '.fm-upstream-board sets touch-action:none')
  const optInRule = OVERLAYS_CSS.split('\n').find(
    (line) => line.includes('.fm-upstream-drawer-summary') && line.includes('user-select:text'),
  )
  assert.ok(optInRule, 'readable upstream prose (drawer/focus/synth/inputs) opts back into user-select:text')
  for (const sel of [
    '.fm-upstream-drawer-title',
    '.fm-upstream-drawer-summary',
    '.fm-upstream-source-quote',
    '.fm-upstream-focus-title',
    '.fm-upstream-focus-body',
    '.fm-upstream-synth-text',
  ]) {
    assert.ok(optInRule.includes(sel), `readable selector ${sel} remains selectable`)
  }
  const shieldDecl = WINDOWS_CHROME_CSS.split('\n').find((line) => line.startsWith('.fm-drag-shield{'))
  assert.ok(shieldDecl && shieldDecl.includes('user-select:none'), '.fm-drag-shield disables selection')

  // 10. Redesigned Evidence Wall icons & four-theme tiered CSS tokens
  for (const fnName of [
    'originStarSvg',
    'evidenceDocSvg',
    'conceptLayersSvg',
    'assumptionPillarSvg',
    'contextGlobeSvg',
    'auditTriangleSvg',
    'fitViewSvg',
    'marqueeSelectSvg',
    'handPanSvg',
    'minimapSvg',
  ]) {
    assert.equal(typeof chromeIcons[fnName], 'function', `chrome-icons exports ${fnName}`)
    const vnode = chromeIcons[fnName](h, { size: 13 })
    assert.equal(vnode && vnode.type, 'svg', `${fnName} returns svg element`)
  }
  for (const sel of [
    '.fm-upstream-card.is-origin',
    '.fm-upstream-card-emoji',
    '.fm-upstream-head-right',
    '.fm-upstream-origin-quote',
    '.fm-upstream-card-foot-line',
    '.fm-upstream-board.is-lod-overview',
    '.fm-upstream-edge-line',
    '.fm-upstream-edge-hit',
    '.fm-upstream-edge-pill',
    '.fm-upstream-rail-bead-core',
    '.fm-upstream-hud',
    '.fm-upstream-minimap',
    '.fm-upstream-marquee',
    '.fm-upstream-guides',
    '.fm-upstream-card-hover-ops',
    '.fm-upstream-undo-toast',
    '.fm-upstream-drawer-hidden-list',
  ]) {
    assert.ok(OVERLAYS_CSS.includes(sel), `OVERLAYS_CSS defines ${sel}`)
  }
  assert.ok(
    boardDecl && boardDecl.includes('overflow:clip'),
    '.fm-upstream-board uses overflow:clip so clicking buttons never shifts HUD/Minimap',
  )
  for (const tok of [
    '--up-stripe-origin',
    '--up-stripe-local',
    '--up-stripe-concept',
    '--up-stripe-assumption',
    '--up-stripe-context',
    '--up-stripe-audit',
    '--up-origin-quote-bg',
    '--up-coord-local',
  ]) {
    assert.ok(LIGHT_THEME_CSS.includes(tok), `LIGHT_THEME_CSS overrides ${tok} cleanly across Light Solid & Glass`)
  }
}

function testCanvasPanAndCardDragPreventTextSelection() {
  const { h, React } = createFakeReact()
  const winListeners = new Map()
  const docListeners = new Map()
  const addMapListener = (map, type, fn) => {
    if (!map.has(type)) map.set(type, new Set())
    map.get(type).add(fn)
  }
  const removeMapListener = (map, type, fn) => {
    const set = map.get(type)
    if (set) set.delete(fn)
  }
  const dispatchMap = (map, type, ev) => {
    const set = map.get(type)
    if (!set) return
    for (const fn of Array.from(set)) fn(ev)
  }

  let blurred = false
  const fakeInput = {
    tagName: 'INPUT',
    blur() {
      blurred = true
    },
  }
  const prevWindow = globalThis.window
  const prevDocument = globalThis.document
  globalThis.window = {
    addEventListener: (type, fn) => addMapListener(winListeners, type, fn),
    removeEventListener: (type, fn) => removeMapListener(winListeners, type, fn),
  }
  globalThis.document = {
    activeElement: fakeInput,
    body: { style: { userSelect: 'auto', webkitUserSelect: 'auto' } },
    addEventListener: (type, fn) => addMapListener(docListeners, type, fn),
    removeEventListener: (type, fn) => removeMapListener(docListeners, type, fn),
  }

  try {
    const shieldEvents = []
    const shield = {
      show: (cursor) => shieldEvents.push(['show', cursor]),
      hide: () => shieldEvents.push(['hide']),
    }
    const movedNodes = []
    const { UpstreamBoardCanvas } = createUpstreamBoardCanvas({ h, React, shield })
    const tree = renderTree(
      h(UpstreamBoardCanvas, {
        board: { boardId: 'ub-pan', originNodeId: 'origin', auditEnabled: false },
        nodes: [{ nodeId: 'origin', label: '原点', kind: 'origin', brief35: '说明', depth: 0 }],
        edges: [],
        onMoveNode: (id, x, y) => movedNodes.push([id, x, y]),
      }),
    )

    const boardEl = findNodes(tree, (n) => n.props && n.props['data-upstream-board-canvas'] === '1')[0]
    assert.ok(boardEl && typeof boardEl.props.onPointerDown === 'function')
    assert.equal(typeof boardEl.props.onMouseDown, 'function')

    let blankMouseDownPrevented = false
    boardEl.props.onMouseDown({
      button: 0,
      target: { closest: () => null },
      preventDefault() {
        blankMouseDownPrevented = true
      },
    })
    assert.equal(blankMouseDownPrevented, true, 'blank canvas mousedown calls preventDefault()')

    let cardMouseDownPrevented = false
    boardEl.props.onMouseDown({
      button: 0,
      target: { closest: (sel) => (sel.includes('.fm-upstream-card') ? {} : null) },
      preventDefault() {
        cardMouseDownPrevented = true
      },
    })
    assert.equal(cardMouseDownPrevented, false, 'card mousedown is not prevented so native dblclick works')

    // 1. Canvas pan prevents default on pointerdown, blurs active input, blocks selectstart & restores on pointerup
    let panPrevented = false
    boardEl.props.onPointerDown({
      button: 0,
      clientX: 100,
      clientY: 100,
      preventDefault() {
        panPrevented = true
      },
    })
    assert.equal(panPrevented, true, 'canvas pan must call preventDefault() on pointerdown')
    assert.equal(blurred, true, 'canvas pan blurs active editable input')
    assert.equal(globalThis.document.body.style.userSelect, 'none', 'body userSelect locked to none while panning')

    let selectPrevented = false
    dispatchMap(docListeners, 'selectstart', {
      preventDefault() {
        selectPrevented = true
      },
    })
    assert.equal(selectPrevented, true, 'selectstart is cancelled while panning canvas')

    dispatchMap(winListeners, 'pointermove', { clientX: 140, clientY: 130 })
    assert.deepEqual(shieldEvents, [['show', 'grabbing']])

    dispatchMap(winListeners, 'pointerup', { clientX: 140, clientY: 130 })
    assert.equal(globalThis.document.body.style.userSelect, 'auto', 'body userSelect restored after pan')
    assert.equal((docListeners.get('selectstart') || new Set()).size, 0, 'selectstart listener cleaned up after pan')

    // Non-left mouse button should not preventDefault or lock selection
    let rightPrevented = false
    boardEl.props.onPointerDown({
      button: 2,
      clientX: 100,
      clientY: 100,
      preventDefault() {
        rightPrevented = true
      },
    })
    assert.equal(rightPrevented, false, 'non-primary button must not trigger canvas pan')
    assert.equal(globalThis.document.body.style.userSelect, 'auto')

    // 2. Card drag preserves native double-click (no pointerdown preventDefault) while still blocking selectstart
    const cardEl = findNodes(tree, (n) => n.props && n.props['data-upstream-node-id'] === 'origin')[0]
    assert.ok(cardEl && typeof cardEl.props.onPointerDown === 'function')
    let cardPrevented = false
    let cardStopped = false
    cardEl.props.onPointerDown({
      button: 0,
      clientX: 50,
      clientY: 50,
      stopPropagation() {
        cardStopped = true
      },
      preventDefault() {
        cardPrevented = true
      },
    })
    assert.equal(cardStopped, true, 'card drag stops propagation to canvas pan')
    assert.equal(cardPrevented, false, 'card pointerdown does not cancel native dblclick')
    assert.equal(globalThis.document.body.style.userSelect, 'none', 'body userSelect locked while dragging card')

    let cardSelectPrevented = false
    dispatchMap(docListeners, 'selectstart', {
      preventDefault() {
        cardSelectPrevented = true
      },
    })
    assert.equal(cardSelectPrevented, true, 'selectstart is cancelled during card drag')

    dispatchMap(winListeners, 'pointermove', { clientX: 80, clientY: 75 })
    dispatchMap(winListeners, 'pointerup', { clientX: 80, clientY: 75 })
    assert.equal(movedNodes.length, 1, 'card drag commits moved coordinates')
    assert.equal(globalThis.document.body.style.userSelect, 'auto', 'body userSelect restored after card drag')
    assert.equal(
      (docListeners.get('selectstart') || new Set()).size,
      0,
      'selectstart listener cleaned up after card drag',
    )
  } finally {
    if (prevWindow === undefined) delete globalThis.window
    else globalThis.window = prevWindow
    if (prevDocument === undefined) delete globalThis.document
    else globalThis.document = prevDocument
  }
}

function testEvidenceWallRedesignFeatures() {
  // Stateful fake React so we can verify real click / HUD / peek-reveal transitions cleanly in Node
  const createStatefulReact = () => {
    const states = []
    const refs = []
    let stateIdx = 0
    let refIdx = 0
    const h = (type, props, ...children) => ({
      type,
      props: props || {},
      children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false),
    })
    const React = {
      Fragment: Symbol.for('react.fragment'),
      useState(init) {
        const idx = stateIdx++
        if (states.length <= idx) {
          states[idx] = typeof init === 'function' ? init() : init
        }
        const set = (next) => {
          states[idx] = typeof next === 'function' ? next(states[idx]) : next
        }
        return [states[idx], set]
      },
      useEffect: () => {},
      useMemo: (fn) => fn(),
      useCallback: (fn) => fn,
      useRef(init) {
        const idx = refIdx++
        if (refs.length <= idx) refs[idx] = { current: init }
        return refs[idx]
      },
    }
    const render = (vnode) => {
      stateIdx = 0
      refIdx = 0
      return renderTree(vnode)
    }
    return { h, React, render }
  }

  const bag = new Map()
  const mockStorage = {
    get length() {
      return bag.size
    },
    key: (i) => Array.from(bag.keys())[i] || null,
    getItem: (k) => (bag.has(k) ? bag.get(k) : null),
    setItem: (k, v) => bag.set(k, String(v)),
    removeItem: (k) => bag.delete(k),
  }
  // Seed prefs with knownMode='hide' & default layered layout for ub-wall so leaf known card starts tucked
  mockStorage.setItem('dsh.upstream.prefs.v1.ub-wall', JSON.stringify({ layoutMode: 'layered', knownMode: 'hide' }))

  const { h, React, render } = createStatefulReact()
  const { UpstreamBoardCanvas } = createUpstreamBoardCanvas({ h, React, storage: mockStorage })

  const nodes = [
    { nodeId: 'origin', label: '原点主结论', kind: 'origin', brief35: '原点摘要', depth: 0 },
    {
      nodeId: 'p1',
      label: '一级证据甲',
      kind: 'local',
      brief35: '一级摘要',
      depth: 1,
      sourcePath: 'a.txt',
      sourceVerified: true,
    },
    { nodeId: 'p2', label: '一级折叠支流', kind: 'concept', brief35: '已折叠', depth: 1, collapsedBranch: true },
    { nodeId: 'c_known', label: '二级已知线索', kind: 'assumption', brief35: '我已懂', depth: 2, understood: true },
    {
      nodeId: 'c_active',
      label: '二级待研线索',
      kind: 'local',
      brief35: '未懂线索',
      depth: 2,
      sourcePath: 'b.txt',
      sourceVerified: true,
    },
    { nodeId: 'c_col1', label: '折叠子卡一', kind: 'context', brief35: '折叠隐藏', depth: 2 },
    { nodeId: 'c_col2', label: '折叠子卡二', kind: 'context', brief35: '折叠隐藏', depth: 2 },
  ]
  const edges = [
    { edgeId: 'e1', fromNodeId: 'p1', toNodeId: 'origin', relation: 'prove', label: '直接支撑' },
    { edgeId: 'e2', fromNodeId: 'p2', toNodeId: 'origin', relation: 'context', label: '旁证支流' },
    { edgeId: 'e3', fromNodeId: 'c_known', toNodeId: 'p1', relation: 'define', label: '已知前提' },
    { edgeId: 'e4', fromNodeId: 'c_active', toNodeId: 'p1', relation: 'prove', label: '关键佐证' },
    { edgeId: 'e5', fromNodeId: 'c_col1', toNodeId: 'p2', relation: 'context', label: '支1' },
    { edgeId: 'e6', fromNodeId: 'c_col2', toNodeId: 'p2', relation: 'context', label: '支2' },
  ]

  let selectedId = 'origin'
  let drawerOpen = false
  const renderWall = () =>
    render(
      h(UpstreamBoardCanvas, {
        board: {
          boardId: 'ub-wall',
          originNodeId: 'origin',
          originSelection: '这是一段原点划选的原文摘录。',
          auditEnabled: false,
        },
        nodes,
        edges,
        selectedNodeId: selectedId,
        drawerOpen,
        onSelectNode: (nid) => {
          selectedId = nid
          drawerOpen = true
        },
        onCloseDrawer: () => {
          drawerOpen = false
        },
      }),
    )

  const tree0 = renderWall()

  // 1. Smooth Bezier curves (`M ... C ...`), NO pin dots, classic cards (Origin 364px w/ quote box, uniform 290px upstream)
  const linePaths = findNodes(
    tree0,
    (n) => n.type === 'path' && String(n.props.className || '').includes('fm-upstream-edge-line'),
  )
  assert.ok(linePaths.length >= 3, 'renders smooth Bezier SVG edge paths')
  for (const p of linePaths) {
    assert.ok(
      String(p.props.d || '').startsWith('M ') && String(p.props.d || '').includes(' C '),
      'edge uses smooth cubic Bezier curve',
    )
  }
  assert.ok(
    findNodes(tree0, (n) => n.props && n.props['data-edge-hit']).length >= 3,
    'renders wide clickable edge hit paths',
  )
  assert.ok(
    findNodes(tree0, (n) => n.props && n.props['data-edge-pill']).length >= 3,
    'renders clickable capsule edge labels',
  )

  const originCard = findNodes(tree0, (n) => n.props && n.props['data-upstream-node-id'] === 'origin')[0]
  const p1Card = findNodes(tree0, (n) => n.props && n.props['data-upstream-node-id'] === 'p1')[0]
  const cActiveCard = findNodes(tree0, (n) => n.props && n.props['data-upstream-node-id'] === 'c_active')[0]
  assert.ok(originCard.props.className.includes('is-origin'), 'origin carries is-origin')
  assert.equal(originCard.props.style.width, '364px', 'origin uses detailed 364px width')
  assert.equal(p1Card.props.style.width, '290px', 'Depth-1 upstream card uses uniform 290px width')
  assert.equal(cActiveCard.props.style.width, '290px', 'Depth-2 upstream card uses uniform 290px width')
  assert.equal(
    findNodes(originCard, (n) => String((n.props && n.props.className) || '').includes('fm-upstream-pin-dot')).length,
    0,
    'classic card aesthetic removes top-center pin dots',
  )
  assert.equal(
    findNodes(originCard, (n) =>
      String((n.props && n.props.className) || '')
        .split(/\s+/)
        .includes('fm-upstream-origin-quote'),
    ).length,
    1,
    'origin card renders dark-inset selection quote box when originSelection is present',
  )
  assert.equal(
    findNodes(p1Card, (n) => String((n.props && n.props.className) || '').includes('fm-upstream-card-emoji')).length,
    1,
    'classic card renders native Emoji icon in header',
  )
  assert.equal(
    findNodes(p1Card, (n) => String((n.props && n.props.className) || '').includes('fm-upstream-kind-pill')).length,
    1,
    'classic card renders top-right semantic type pill badge',
  )

  // 2. Collapsed branch hides c_col1 & c_col2 and renders `+2 线索` pill on p2
  assert.equal(findNodes(tree0, (n) => n.props && n.props['data-upstream-node-id'] === 'c_col1').length, 0)
  const colPill = findNodes(tree0, (n) => n.props && n.props['data-collapsed-branch-pill'] === 'p2')[0]
  assert.ok(colPill && collectText(colPill).includes('+2'), 'collapsed branch displays +2 clues pill')

  // 3. Hidden known leaf c_known is tucked initially; p1 shows `✓ 1 已知` badge
  assert.equal(findNodes(tree0, (n) => n.props && n.props['data-upstream-node-id'] === 'c_known').length, 0)
  const knownPill = findNodes(tree0, (n) => n.props && n.props['data-known-count-pill'] === 'p1')[0]
  assert.ok(knownPill && collectText(knownPill).includes('1'), 'parent p1 displays tucked known count badge')

  // Clicking known count pill on p1 peeks hidden known card in-place & lists it in right drawer!
  knownPill.props.onClick({ stopPropagation() {} })
  const treePeek = renderWall()
  const peekedCard = findNodes(treePeek, (n) => n.props && n.props['data-upstream-node-id'] === 'c_known')[0]
  assert.ok(
    peekedCard && peekedCard.props.className.includes('is-peek'),
    'clicking parent known pill reveals tucked clue with is-peek',
  )
  assert.ok(
    findNodes(treePeek, (n) => String((n.props && n.props.className) || '').includes('fm-upstream-drawer-hidden-list'))
      .length === 1,
    'drawer lists tucked known clues under selected parent',
  )

  // 4. Bottom HUD & Minimap exist with arrange preset menu
  const hud = findNodes(tree0, (n) => n.props && n.props['data-upstream-hud'] === '1')[0]
  assert.ok(hud, 'renders bottom canvas HUD')
  const hudText = collectText(hud)
  assert.ok(
    hudText.includes('抓手') && hudText.includes('框选') && hudText.includes('适配') && hudText.includes('整理'),
  )
  const minimap = findNodes(tree0, (n) => n.props && n.props['data-upstream-minimap'] === '1')[0]
  assert.ok(minimap, 'renders bottom-right minimap')

  // 5. Code review regression guards:
  const zoomValCss = OVERLAYS_CSS.split('\n').find((l) => l.startsWith('.fm-upstream-zoom-val{'))
  assert.ok(
    zoomValCss && zoomValCss.includes('border:0') && zoomValCss.includes('background:transparent'),
    'zoom button resets native button border & background',
  )

  const savedBefore = JSON.parse(mockStorage.getItem('dsh.upstream.prefs.v1.ub-wall') || '{}')
  savedBefore.exactCamera = { x: 123, y: 456, zoom: 0.92, userAdjusted: true }
  mockStorage.setItem('dsh.upstream.prefs.v1.ub-wall', JSON.stringify(savedBefore))
  const mmClose = findNodes(treePeek, (n) =>
    String((n.props && n.props.className) || '').includes('fm-upstream-minimap-close'),
  )[0]
  assert.ok(mmClose, 'minimap close button exists')
  mmClose.props.onClick({ stopPropagation() {} })
  const savedAfter = JSON.parse(mockStorage.getItem('dsh.upstream.prefs.v1.ub-wall') || '{}')
  assert.equal(savedAfter.minimapCollapsed, true, 'minimap collapse persisted')
  assert.equal(savedAfter.exactCamera && savedAfter.exactCamera.x, 123, 'updatePrefs preserves saved exactCamera')

  const arrangeBtn = findNodes(treePeek, (n) => n.type === 'button' && collectText(n).includes('整理'))[0]
  assert.ok(arrangeBtn)
  arrangeBtn.props.onClick()
  const treeMenu = renderWall()
  const radialItem = findNodes(treeMenu, (n) => n.type === 'button' && collectText(n).includes('中心放射'))[0]
  assert.ok(radialItem, 'arrange menu offers 中心放射 preset')
  radialItem.props.onClick()
  const treeUndo = renderWall()
  assert.equal(JSON.parse(mockStorage.getItem('dsh.upstream.prefs.v1.ub-wall')).layoutMode, 'radial')
  const undoBtn = findNodes(treeUndo, (n) => n.type === 'button' && collectText(n).includes('撤销整理'))[0]
  assert.ok(undoBtn, 'Undo Arrange toast appears')
  undoBtn.props.onClick()
  assert.equal(
    JSON.parse(mockStorage.getItem('dsh.upstream.prefs.v1.ub-wall')).layoutMode,
    'layered',
    'Undo Arrange restores previous layoutMode in prefs',
  )
}

function main() {
  testContextMenuAndSessionFiltering()
  testPreviewToolbarGateAndPlainTextLineHooks()
  testBoardCanvasFocusFloatDiagAndCssRedlines()
  testCanvasPanAndCardDragPreventTextSelection()
  testEvidenceWallRedesignFeatures()
  console.log('[upstream-ui] ok')
}

main()

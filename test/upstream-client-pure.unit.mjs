// Unit tests for Client Layer-2 pure modules:
// - src/upstream/context-capture.js (data-line +-20 lines extraction, substring anchoring, bar clamping)
// - src/upstream/layout.js (left->right layered DAG layout, zero overlap, manual coord preservation, origin path)
// - src/upstream/client.js (RPC client, status polling, origin-window jumpToSource + closed-window fallback, resetAll)
import { strict as assert } from 'node:assert'
import {
  extractLinesContext,
  anchorQuoteInText,
  captureSelectionAnchor,
  clampSelectionBarPosition,
} from '../src/upstream/context-capture.js'
import {
  UPSTREAM_ORIGIN_WIDTH,
  UPSTREAM_CARD_WIDTH,
  UPSTREAM_CARD_HEIGHT,
  UPSTREAM_TIER_WIDTHS,
  tierOfDepth,
  estimateCardSize,
  buildUpstreamSpanningTree,
  computeLayeredLayout,
  computeBoardLayout,
  placeNewNodesIncrementally,
  computeEdgeBezier,
  computeBezierEdges,
  computeStraightEdges,
  cubicPoint,
  collectUpstreamSubtree,
  collectConnectedChain,
  resolveEvidenceWallVisibility,
  segmentsIntersect,
  buildPathToOrigin,
} from '../src/upstream/layout.js'
import {
  CAMERA_MIN_ZOOM,
  CAMERA_MAX_ZOOM,
  LOD_ENTER_ZOOM,
  LOD_EXIT_ZOOM,
  MIN_COMFORT_ZOOM,
  MAX_COMFORT_ZOOM,
  UPSTREAM_PREFS_PREFIX,
  computeBoundsOfNodes,
  camToWorldCenter,
  worldCenterToCam,
  computeFitWorldTarget,
  computeZoomAroundPoint,
  computeWorldGridMetrics,
  resolveLodMode,
  computeLodMetrics,
  computeCardFocusPlan,
  resolveEdgeHopEndpoints,
  clampCameraPan,
  loadBoardPrefs,
  saveBoardPrefs,
  clearAllBoardPrefs,
} from '../src/upstream/camera.js'
import { createUpstreamClient } from '../src/upstream/client.js'
import { extractDroppedPaths } from '../src/upstream/board-float.js'

function testContextCapture() {
  const lines = Array.from({ length: 80 }, (_, i) => `L${i + 1}: code_statement_${i + 1}()`)
  const fullText = lines.join('\n')

  // 1. Exact +-20 line extraction around lines 35..38
  const ctx = extractLinesContext(fullText, 35, 38, { radius: 20, lineOffset: 1 })
  assert.equal(ctx.lineStart, 35)
  assert.equal(ctx.lineEnd, 38)
  const beforeLines = ctx.contextBefore.split('\n')
  const afterLines = ctx.contextAfter.split('\n')
  assert.equal(beforeLines.length, 20, 'captures 20 lines before selection')
  assert.equal(beforeLines[0], 'L15: code_statement_15()')
  assert.equal(beforeLines[19], 'L34: code_statement_34()')
  assert.equal(afterLines.length, 20, 'captures 20 lines after selection')
  assert.equal(afterLines[0], 'L39: code_statement_39()')
  assert.equal(afterLines[19], 'L58: code_statement_58()')

  // 2. Windowed large-file preview with lineOffset=4300
  const winText = Array.from({ length: 60 }, (_, i) => `WinLine ${4300 + i}`).join('\n')
  const winCtx = extractLinesContext(winText, 4325, 4327, { radius: 20, lineOffset: 4300 })
  assert.equal(winCtx.lineStart, 4325)
  assert.equal(winCtx.lineEnd, 4327)
  assert.ok(winCtx.contextBefore.startsWith('WinLine 4305'), 'respects non-1 lineOffset')
  assert.ok(winCtx.contextAfter.startsWith('WinLine 4328'))

  // 3. Markdown / AI text substring anchoring
  const mdText = '# Title\n\nParagraph one.\n\nThe key theorem states alpha + beta = gamma.\n\nNext paragraph.\n'
  const anchored = anchorQuoteInText(mdText, 'alpha + beta = gamma', { lineOffset: 1 })
  assert.equal(anchored.lineStart, 5)
  assert.equal(anchored.lineEnd, 5)
  assert.ok(anchored.contextBefore.includes('Paragraph one.'))
  assert.ok(anchored.contextAfter.includes('Next paragraph.'))

  // 4. DOM data-line capture mock (simulates selecting across lines 10..12 inside preview)
  const makeLineNode = (lineNo, parentPreview) => ({
    nodeType: 1,
    getAttribute(attr) {
      return attr === 'data-line' ? String(lineNo) : ''
    },
    closest(sel) {
      if (sel.includes('[data-line]')) return this
      return parentPreview.closest(sel)
    },
  })
  const previewContainer = {
    nodeType: 1,
    getAttribute(attr) {
      if (attr === 'data-win-id') return 'win-1'
      return ''
    },
    closest(sel) {
      if (sel.includes('.fm-preview')) return this
      if (sel.includes('.fm-win')) return this
      return null
    },
  }
  const anchorEl = makeLineNode(10, previewContainer)
  const focusEl = makeLineNode(12, previewContainer)
  const captured = captureSelectionAnchor({
    selection: {
      isCollapsed: false,
      toString: () => 'L10: code_statement_10()\nL11: code_statement_11()\nL12: code_statement_12()',
      anchorNode: anchorEl,
      focusNode: focusEl,
    },
    state: {
      windows: [
        {
          id: 'win-1',
          path: 'D:\\Repo',
          previewPath: 'D:\\Repo\\calc.js',
          previewData: { kind: 'text', name: 'calc.js', text: fullText, lineOffset: 1 },
        },
      ],
    },
  })
  assert.ok(captured, 'captures preview code selection anchor')
  assert.equal(captured.originSurface, 'preview')
  assert.equal(captured.originWindowId, 'win-1')
  assert.equal(captured.originFilePath, 'D:\\Repo\\calc.js')
  assert.equal(captured.originLineStart, 10)
  assert.equal(captured.originLineEnd, 12)
  assert.ok(captured.contextBefore.includes('L1: code_statement_1()'))
  assert.ok(captured.contextAfter.includes('L13: code_statement_13()'))

  // 5. Diff preview selection anchor captures workspace-joined path, data-line & diff context
  const diffCardNode = {
    nodeType: 1,
    getAttribute(attr) {
      return attr === 'data-diff-file' ? 'src/calc.js' : ''
    },
    closest(sel) {
      if (sel.includes('.fm-diff-card')) return this
      return previewContainer.closest(sel)
    },
    querySelectorAll() {
      return [
        { querySelector: () => ({ textContent: '  const a = 1' }) },
        { querySelector: () => ({ textContent: '+ const b = compute(a)' }) },
        { querySelector: () => ({ textContent: '  return b' }) },
      ]
    },
  }
  const diffLineEl = {
    nodeType: 1,
    getAttribute(attr) {
      return attr === 'data-line' ? '42' : ''
    },
    closest(sel) {
      if (sel.includes('[data-line]')) return this
      return diffCardNode.closest(sel)
    },
  }
  const diffAnchor = captureSelectionAnchor({
    selection: {
      isCollapsed: false,
      toString: () => 'const b = compute(a)',
      anchorNode: diffLineEl,
      focusNode: diffLineEl,
    },
    state: {
      windows: [
        {
          id: 'win-1',
          path: 'D:\\Repo',
          previewPath: '',
          previewDiffData: { mode: 'diff', path: 'src/calc.js' },
        },
      ],
    },
  })
  assert.ok(diffAnchor, 'captures diff preview selection anchor')
  assert.equal(diffAnchor.originFilePath, 'D:\\Repo\\src\\calc.js')
  assert.equal(diffAnchor.originLineStart, 42)
  assert.equal(diffAnchor.originLineEnd, 42)
  assert.ok(diffAnchor.contextBefore.includes('const a = 1'))
  assert.ok(diffAnchor.contextAfter.includes('return b'))

  // 6. Drag-and-drop clue path extraction (FM custom MIME + text/plain fallback)
  assert.deepEqual(
    extractDroppedPaths({
      getData: (mime) => (mime === 'application/x-dsh-fm-paths' ? JSON.stringify(['D:\\Repo\\a.js']) : ''),
      files: [],
    }),
    ['D:\\Repo\\a.js'],
    'extracts application/x-dsh-fm-paths from internal FM drag',
  )
  assert.deepEqual(
    extractDroppedPaths({
      getData: (mime) => (mime === 'text/plain' ? 'D:\\Repo\\a.js\n/tmp/b.md\nnot-a-path' : ''),
      files: [],
    }),
    ['D:\\Repo\\a.js', '/tmp/b.md'],
    'falls back to absolute paths in text/plain',
  )

  // 7. Viewport clamping for selection bar
  const clamped = clampSelectionBarPosition(
    { left: 1240, right: 1275, top: 8, bottom: 26 },
    { width: 1280, height: 720 },
    { width: 180, height: 34 },
  )
  assert.ok(clamped.left >= 8 && clamped.left + 180 <= 1272, 'clamped horizontally inside viewport')
  assert.ok(clamped.top >= 8 && clamped.top + 34 <= 712, 'clamped vertically inside viewport')
}

function testLayeredDagLayoutAndPath() {
  const nodes = [
    { nodeId: 'origin', label: '原点', kind: 'origin', depth: 0 },
    { nodeId: 'a1', label: '一级A', kind: 'local', depth: 1 },
    { nodeId: 'a2', label: '一级B', kind: 'concept', depth: 1 },
    { nodeId: 'a3', label: '一级C', kind: 'assumption', depth: 1 },
    { nodeId: 'b1', label: '二级A', kind: 'local', depth: 2 },
    { nodeId: 'b2', label: '二级B', kind: 'concept', depth: 2 },
    { nodeId: 'b3', label: '二级C', kind: 'context', depth: 2 },
    { nodeId: 'b4', label: '二级D', kind: 'local', depth: 2 },
    { nodeId: 'c1', label: '三级源头', kind: 'assumption', depth: 3 },
    { nodeId: 'manual1', label: '手工拖动节点', kind: 'concept', depth: 1, posX: 777, posY: 333, posManual: true },
  ]
  const edges = [
    { edgeId: 'e1', fromNodeId: 'a1', toNodeId: 'origin', relation: 'define' },
    { edgeId: 'e2', fromNodeId: 'a2', toNodeId: 'origin', relation: 'prove' },
    { edgeId: 'e3', fromNodeId: 'a3', toNodeId: 'origin', relation: 'context' },
    { edgeId: 'e4', fromNodeId: 'b1', toNodeId: 'a1', relation: 'define' },
    { edgeId: 'e5', fromNodeId: 'b2', toNodeId: 'a1', relation: 'prove' },
    { edgeId: 'e6', fromNodeId: 'b3', toNodeId: 'a2', relation: 'context' },
    { edgeId: 'e7', fromNodeId: 'b4', toNodeId: 'a3', relation: 'define' },
    { edgeId: 'e8', fromNodeId: 'c1', toNodeId: 'b1', relation: 'prove' },
    { edgeId: 'e9', fromNodeId: 'manual1', toNodeId: 'origin', relation: 'context' },
  ]

  const layout = computeLayeredLayout(nodes, edges, { originNodeId: 'origin' })
  const pos = layout.positions

  // Flow direction: left (deepest upstream) -> right (origin)
  assert.ok(pos.c1.x < pos.b1.x, 'depth 3 sits left of depth 2')
  assert.ok(pos.b1.x < pos.a1.x, 'depth 2 sits left of depth 1')
  assert.ok(pos.a1.x < pos.origin.x, 'depth 1 sits left of origin')

  // Manual coordinates preserved verbatim!
  assert.equal(pos.manual1.x, 777, 'manual posX preserved')
  assert.equal(pos.manual1.y, 333, 'manual posY preserved')

  // Zero overlap among all auto-positioned cards
  const autoNodes = nodes.filter((n) => !n.posManual)
  for (let i = 0; i < autoNodes.length; i += 1) {
    for (let j = i + 1; j < autoNodes.length; j += 1) {
      const a = pos[autoNodes[i].nodeId]
      const b = pos[autoNodes[j].nodeId]
      const overlapX = a.x < b.x + UPSTREAM_CARD_WIDTH && a.x + UPSTREAM_CARD_WIDTH > b.x
      const overlapY = a.y < b.y + UPSTREAM_CARD_HEIGHT && a.y + UPSTREAM_CARD_HEIGHT > b.y
      assert.equal(
        overlapX && overlapY,
        false,
        `cards ${autoNodes[i].nodeId} and ${autoNodes[j].nodeId} must not overlap`,
      )
    }
  }

  // Bezier geometry
  const bez = computeEdgeBezier(
    { x: pos.a1.x, y: pos.a1.y, width: UPSTREAM_CARD_WIDTH, height: UPSTREAM_CARD_HEIGHT },
    { x: pos.origin.x, y: pos.origin.y, width: UPSTREAM_CARD_WIDTH, height: UPSTREAM_CARD_HEIGHT },
  )
  assert.ok(bez.d.startsWith('M ') && bez.d.includes(' C '), 'valid SVG cubic bezier path')

  // Path breadcrumb from origin -> c1: [origin, a1, b1, c1]
  const crumb = buildPathToOrigin(nodes, edges, 'origin', 'c1')
  assert.deepEqual(
    crumb.map((n) => n.nodeId),
    ['origin', 'a1', 'b1', 'c1'],
    'breadcrumb traces origin -> intermediate -> current',
  )
}

function testRadialDisjointLayoutStraightCordsAndVisibility() {
  // 19-node, 3-expanded-branch graph mirroring real multi-branch stress scenario
  const nodes = [
    {
      nodeId: 'origin',
      label: '原点结论',
      kind: 'origin',
      brief35: '主结论摘要说明文字',
      depth: 0,
      sourcePath: 'a.txt',
      sourceVerified: true,
    },
    {
      nodeId: 'd1_a',
      label: '一级甲',
      kind: 'local',
      brief35: '一级甲详细说明文字内容',
      depth: 1,
      sourcePath: 'a.txt',
      sourceVerified: true,
    },
    {
      nodeId: 'd1_b',
      label: '一级乙',
      kind: 'local',
      brief35: '一级乙详细说明文字内容',
      depth: 1,
      sourcePath: 'a.txt',
      sourceVerified: true,
    },
    {
      nodeId: 'd1_c',
      label: '一级丙',
      kind: 'local',
      brief35: '一级丙详细说明文字内容',
      depth: 1,
      sourcePath: 'a.txt',
      sourceVerified: true,
    },
    { nodeId: 'd1_d', label: '一级丁', kind: 'concept', brief35: '一级丁说明', depth: 1, understood: true },
    {
      nodeId: 'd1_e',
      label: '一级戊',
      kind: 'local',
      brief35: '一级戊说明',
      depth: 1,
      sourcePath: 'a.txt',
      sourceVerified: true,
    },
    // 5 children under d1_a
    { nodeId: 'a1', label: '甲子一', kind: 'concept', brief35: '甲子一说明', depth: 2, understood: true },
    {
      nodeId: 'a2',
      label: '甲子二',
      kind: 'local',
      brief35: '甲子二说明',
      depth: 2,
      sourcePath: 'a.txt',
      sourceVerified: true,
    },
    {
      nodeId: 'a3',
      label: '甲子三',
      kind: 'local',
      brief35: '甲子三说明',
      depth: 2,
      sourcePath: 'a.txt',
      sourceVerified: true,
    },
    {
      nodeId: 'a4',
      label: '甲子四',
      kind: 'local',
      brief35: '甲子四说明',
      depth: 2,
      sourcePath: 'a.txt',
      sourceVerified: true,
    },
    {
      nodeId: 'a5',
      label: '甲子五',
      kind: 'local',
      brief35: '甲子五说明',
      depth: 2,
      sourcePath: 'a.txt',
      sourceVerified: true,
      understood: true,
    },
    // 4 children under d1_b
    {
      nodeId: 'b1',
      label: '乙子一',
      kind: 'local',
      brief35: '乙子一说明',
      depth: 2,
      sourcePath: 'a.txt',
      sourceVerified: true,
    },
    { nodeId: 'b2', label: '乙子二', kind: 'assumption', brief35: '乙子二说明', depth: 2 },
    {
      nodeId: 'b3',
      label: '乙子三',
      kind: 'local',
      brief35: '乙子三说明',
      depth: 2,
      sourcePath: 'a.txt',
      sourceVerified: true,
    },
    { nodeId: 'b4', label: '乙子四', kind: 'context', brief35: '乙子四说明', depth: 2, understood: true },
    // 4 children under d1_c
    {
      nodeId: 'c1',
      label: '丙子一',
      kind: 'local',
      brief35: '丙子一说明',
      depth: 2,
      sourcePath: 'a.txt',
      sourceVerified: true,
    },
    { nodeId: 'c2', label: '丙子二', kind: 'assumption', brief35: '丙子二说明', depth: 2 },
    {
      nodeId: 'c3',
      label: '丙子三',
      kind: 'local',
      brief35: '丙子三说明',
      depth: 2,
      sourcePath: 'a.txt',
      sourceVerified: true,
    },
    { nodeId: 'c4', label: '丙子四', kind: 'concept', brief35: '丙子四说明', depth: 2, understood: true },
  ]
  const edges = [
    { edgeId: 'e_a', fromNodeId: 'd1_a', toNodeId: 'origin', relation: 'prove', label: '主证甲' },
    { edgeId: 'e_b', fromNodeId: 'd1_b', toNodeId: 'origin', relation: 'context', label: '主证乙' },
    { edgeId: 'e_c', fromNodeId: 'd1_c', toNodeId: 'origin', relation: 'context', label: '主证丙' },
    { edgeId: 'e_d', fromNodeId: 'd1_d', toNodeId: 'origin', relation: 'context', label: '主证丁' },
    { edgeId: 'e_e', fromNodeId: 'd1_e', toNodeId: 'origin', relation: 'context', label: '主证戊' },
    ...['a1', 'a2', 'a3', 'a4', 'a5'].map((id, i) => ({
      edgeId: `ea${i}`,
      fromNodeId: id,
      toNodeId: 'd1_a',
      relation: i === 3 ? 'prove' : 'context',
      label: `甲边${i}`,
    })),
    ...['b1', 'b2', 'b3', 'b4'].map((id, i) => ({
      edgeId: `eb${i}`,
      fromNodeId: id,
      toNodeId: 'd1_b',
      relation: i === 0 ? 'prove' : 'context',
      label: `乙边${i}`,
    })),
    ...['c1', 'c2', 'c3', 'c4'].map((id, i) => ({
      edgeId: `ec${i}`,
      fromNodeId: id,
      toNodeId: 'd1_c',
      relation: i === 1 ? 'prove' : 'define',
      label: `丙边${i}`,
    })),
  ]

  // 1. Classic Card Widths: Detailed Origin (364px) + Uniform Upstream Cards (290px regardless of depth)
  assert.equal(UPSTREAM_ORIGIN_WIDTH, 364)
  assert.equal(UPSTREAM_CARD_WIDTH, 290)
  assert.equal(UPSTREAM_TIER_WIDTHS[0], 364)
  assert.equal(UPSTREAM_TIER_WIDTHS[1], 290)
  assert.equal(UPSTREAM_TIER_WIDTHS[2], 290)
  assert.equal(tierOfDepth(0), 0)
  assert.equal(tierOfDepth(1), 1)
  assert.equal(tierOfDepth(3), 2)
  assert.equal(estimateCardSize(nodes[0], 0, { hasOriginSelection: true }).width, 364)
  assert.ok(
    estimateCardSize(nodes[0], 0, { hasOriginSelection: true }).height >
      estimateCardSize(nodes[0], 0, { hasOriginSelection: false }).height,
    'origin with originSelection quote reserves extra height',
  )
  assert.equal(estimateCardSize(nodes[1], 1).width, 290)
  assert.equal(estimateCardSize(nodes[6], 2).width, 290)

  // 2. Default anti-overlap Left -> Right layered column layout: origin at x=0, zero overlap, strict depth columns
  const layeredDef = computeBoardLayout(nodes, edges, {
    originNodeId: 'origin',
    forceAuto: true,
    hasOriginSelection: true,
  })
  assert.equal(layeredDef.positions.origin.x, 0, 'default layered mode anchors origin at x=0')
  assert.ok(layeredDef.positions.d1_a.x < layeredDef.positions.origin.x, 'Depth-1 sits left of origin')
  assert.ok(layeredDef.positions.a1.x < layeredDef.positions.d1_a.x, 'Depth-2 sits left of Depth-1')
  const ids = nodes.map((n) => n.nodeId)
  for (let i = 0; i < ids.length; i += 1) {
    for (let j = i + 1; j < ids.length; j += 1) {
      const a = layeredDef.positions[ids[i]]
      const b = layeredDef.positions[ids[j]]
      const ovX = a.x < b.x + b.width && a.x + a.width > b.x
      const ovY = a.y < b.y + b.height && a.y + a.height > b.y
      assert.equal(ovX && ovY, false, `layered cards ${ids[i]} & ${ids[j]} must never overlap`)
    }
  }

  // 2b. Radial disjoint-wedge layout: origin centered at (0,0), zero overlap, zero dead-north, zero tree-edge crossings
  const radial = computeBoardLayout(nodes, edges, { originNodeId: 'origin', mode: 'radial', forceAuto: true })
  const pos = radial.positions
  const oRect = pos.origin
  assert.ok(Math.abs(oRect.x + oRect.width / 2) <= 2, 'origin horizontally centered around world x=0')
  assert.ok(Math.abs(oRect.y + oRect.height / 2) <= 2, 'origin vertically centered around world y=0')

  for (let i = 0; i < ids.length; i += 1) {
    for (let j = i + 1; j < ids.length; j += 1) {
      const a = pos[ids[i]]
      const b = pos[ids[j]]
      const ovX = a.x < b.x + b.width && a.x + a.width > b.x
      const ovY = a.y < b.y + b.height && a.y + a.height > b.y
      assert.equal(ovX && ovY, false, `radial cards ${ids[i]} & ${ids[j]} must never overlap`)
    }
  }

  // Verify dead-north cone (-116deg .. -64deg) around Origin is clear for Depth-1 hubs
  const DEG = Math.PI / 180
  for (const id of ['d1_a', 'd1_b', 'd1_c', 'd1_d', 'd1_e']) {
    const r = pos[id]
    const ang = Math.atan2(r.y + r.height / 2, r.x + r.width / 2)
    let diff = ang - -Math.PI / 2
    while (diff > Math.PI) diff -= Math.PI * 2
    while (diff <= -Math.PI) diff += Math.PI * 2
    assert.ok(Math.abs(diff) >= 22 * DEG, `Depth-1 ${id} avoids dead-north cone above origin`)
  }

  // Verify ZERO tree-edge crossings between all 18 tree edges (disjoint planar sectors!)
  const pinOf = (r) => ({ x: r.x + r.width / 2, y: r.y })
  for (let i = 0; i < edges.length; i += 1) {
    for (let j = i + 1; j < edges.length; j += 1) {
      const e1 = edges[i]
      const e2 = edges[j]
      if (
        e1.fromNodeId === e2.fromNodeId ||
        e1.fromNodeId === e2.toNodeId ||
        e1.toNodeId === e2.fromNodeId ||
        e1.toNodeId === e2.toNodeId
      ) {
        continue
      }
      const crossed = segmentsIntersect(
        pinOf(pos[e1.fromNodeId]),
        pinOf(pos[e1.toNodeId]),
        pinOf(pos[e2.fromNodeId]),
        pinOf(pos[e2.toNodeId]),
      )
      assert.equal(crossed, false, `edges ${e1.edgeId} and ${e2.edgeId} must not cross in radial planar layout`)
    }
  }

  // 3. Wings layout: Depth-1 distributed to both left & right sides of origin with zero overlap
  const wings = computeBoardLayout(nodes, edges, { originNodeId: 'origin', mode: 'wings', forceAuto: true })
  const d1Xs = ['d1_a', 'd1_b', 'd1_c', 'd1_d', 'd1_e'].map((id) => wings.positions[id].x)
  assert.ok(
    d1Xs.some((x) => x < wings.positions.origin.x),
    'wings places nodes on left side of origin',
  )
  assert.ok(
    d1Xs.some((x) => x > wings.positions.origin.x),
    'wings places nodes on right side of origin',
  )

  // 4. Incremental placement preserves existing coordinates verbatim & avoids overlap for newly added nodes
  const extraNodes = [
    ...nodes,
    { nodeId: 'e_new1', label: '戊新子一', kind: 'local', brief35: '新展开子卡一', depth: 2 },
    { nodeId: 'e_new2', label: '戊新子二', kind: 'concept', brief35: '新展开子卡二', depth: 2 },
  ]
  const extraEdges = [
    ...edges,
    { edgeId: 'en1', fromNodeId: 'e_new1', toNodeId: 'd1_e', relation: 'prove', label: '新增1' },
    { edgeId: 'en2', fromNodeId: 'e_new2', toNodeId: 'd1_e', relation: 'context', label: '新增2' },
  ]
  const incPos = placeNewNodesIncrementally(extraNodes, extraEdges, pos, ['e_new1', 'e_new2'], 'd1_e', {
    originNodeId: 'origin',
  })
  assert.equal(incPos.d1_a.x, pos.d1_a.x, 'incremental expand never moves existing d1_a')
  assert.equal(incPos.a1.y, pos.a1.y, 'incremental expand never moves existing a1')
  assert.ok(incPos.e_new1 && incPos.e_new2, 'incremental expand places both new nodes')

  // 5. Smooth non-overlapping cubic Bezier router: facing-side midpoint exit, distributed target-edge arrivals & staggered lanes
  const bezRouted = computeBezierEdges(edges, layeredDef.positions, layeredDef.depthOf)
  assert.equal(bezRouted.length, edges.length)
  const originIncoming = bezRouted.filter((r) => r.edge.toNodeId === 'origin')
  assert.equal(originIncoming.length, 5)
  const arrivalYs = originIncoming.map((r) => Math.round(r.p2.y))
  assert.equal(new Set(arrivalYs).size, 5, 'all 5 curves into origin land at 5 distinct distributed Y slots')
  for (const r of originIncoming) {
    assert.ok(r.d.startsWith('M ') && r.d.includes(' C '), 'uses smooth cubic Bezier curve')
    assert.ok(r.arrowPoints && r.arrowPoints.split(' ').length === 3, 'every curve has tangent-aligned arrowhead')
    assert.ok(r.labelPos && Number.isFinite(r.labelPos.x), 'edge capsule pill placed cleanly')
    const midPt = cubicPoint(r.p1, r.c1, r.c2, r.p2, 0.5)
    assert.ok(Number.isFinite(midPt.x) && Number.isFinite(midPt.y), 'cubicPoint evaluates rail bead coordinate')
  }
  // Verify upper-half concentric lane staggering separates outer curve (d1_a) from inner curve (d1_b) horizontally
  const rOuter = originIncoming.find((r) => r.edge.fromNodeId === 'd1_a')
  const rInner = originIncoming.find((r) => r.edge.fromNodeId === 'd1_b')
  if (rOuter && rInner && rOuter.p1.y < rOuter.p2.y && rInner.p1.y < rInner.p2.y) {
    const midOuter = cubicPoint(rOuter.p1, rOuter.c1, rOuter.c2, rOuter.p2, 0.5)
    const midInner = cubicPoint(rInner.p1, rInner.c1, rInner.c2, rInner.p2, 0.5)
    assert.ok(
      Math.abs(midOuter.x - midInner.x) >= 16,
      'concentric staggered handles separate parallel upper curves horizontally to prevent overlap',
    )
  }

  // Legacy straight-line helper still works if called directly
  const routed = computeStraightEdges(edges, pos, radial.depthOf)
  assert.equal(routed.length, edges.length)
  const proveEdge = routed.find((r) => r.edge.edgeId === 'e_a')
  assert.ok(proveEdge.d.startsWith('M ') && proveEdge.d.includes(' L '))

  // 6. Subtree & chain helpers
  const subA = collectUpstreamSubtree('d1_a', edges, 'origin')
  assert.equal(subA.size, 5, 'collectUpstreamSubtree gathers all 5 upstream children of d1_a')
  const chainA2 = collectConnectedChain('a2', edges)
  assert.ok(chainA2.nodeSet.has('a2') && chainA2.nodeSet.has('d1_a') && chainA2.nodeSet.has('origin'))

  // 7. Visibility engine: collapsedBranch, knownMode dim/hide/show, individual hide, peek reveal & intermediate bridge
  const visNodes = nodes.map((n) => (n.nodeId === 'd1_b' ? Object.assign({}, n, { collapsedBranch: true }) : n))
  const visDim = resolveEvidenceWallVisibility(visNodes, edges, {
    auditEnabled: false,
    knownMode: 'dim',
    hiddenNodeIds: new Set(['a1', 'a5']),
    unhiddenNodeIds: new Set(),
    peekHostNodeId: '',
    originNodeId: 'origin',
  })
  assert.equal(visDim.collapsedCounts.get('d1_b'), 4, 'collapsed d1_b reports 4 hidden upstream clues')
  assert.equal(
    visDim.visibleNodes.some((n) => n.nodeId === 'b1'),
    false,
    'collapsed child b1 hidden',
  )
  assert.equal(visDim.tuckedByParent.get('d1_a').size, 2, 'd1_a shows 2 individually hidden known clues')
  assert.equal(
    visDim.visibleNodes.some((n) => n.nodeId === 'a1'),
    false,
    'hidden known a1 tucked when host not peeked',
  )

  // Clicking host d1_a sets peekHostNodeId='d1_a' -> reveals a1 and a5 in-place
  const visPeek = resolveEvidenceWallVisibility(visNodes, edges, {
    auditEnabled: false,
    knownMode: 'dim',
    hiddenNodeIds: new Set(['a1', 'a5']),
    unhiddenNodeIds: new Set(),
    peekHostNodeId: 'd1_a',
    originNodeId: 'origin',
  })
  assert.ok(visPeek.peekedSet.has('a1') && visPeek.peekedSet.has('a5'), 'peekHostNodeId reveals tucked known clues')
  assert.equal(
    visPeek.visibleNodes.some((n) => n.nodeId === 'a1'),
    true,
  )

  // Cascading upstream hide: hiding an intermediate card (explicitly OR in global knownMode=hide)
  // cascades to hide its ENTIRE exclusive upstream subtree — ZERO orphaned upstream cards!
  const midNodes = nodes.map((n) => (n.nodeId === 'd1_a' ? Object.assign({}, n, { understood: true }) : n))
  const visGlobalHide = resolveEvidenceWallVisibility(midNodes, edges, {
    auditEnabled: false,
    knownMode: 'hide',
    hiddenNodeIds: new Set(),
    unhiddenNodeIds: new Set(['d1_a', 'a1']),
    peekHostNodeId: '',
    originNodeId: 'origin',
  })
  assert.equal(
    visGlobalHide.visibleNodes.some((n) => n.nodeId === 'd1_a'),
    true,
    'unhiddenNodeIds keeps d1_a visible even when global knownMode=hide',
  )
  assert.equal(
    visGlobalHide.visibleNodes.some((n) => n.nodeId === 'a1'),
    true,
    'unhiddenNodeIds keeps a1 visible even when global knownMode=hide',
  )
  assert.equal(
    visGlobalHide.visibleNodes.some((n) => n.nodeId === 'a5'),
    false,
    'global hide tucks leaf known node a5',
  )

  const visExplicitMidHide = resolveEvidenceWallVisibility(nodes, edges, {
    auditEnabled: false,
    knownMode: 'dim',
    hiddenNodeIds: new Set(['d1_a']),
    unhiddenNodeIds: new Set(),
    peekHostNodeId: '',
    originNodeId: 'origin',
  })
  assert.equal(
    visExplicitMidHide.visibleNodes.some((n) => n.nodeId === 'd1_a'),
    false,
    'hiding intermediate node d1_a hides d1_a',
  )
  for (const childId of ['a1', 'a2', 'a3', 'a4', 'a5']) {
    assert.equal(
      visExplicitMidHide.visibleNodes.some((n) => n.nodeId === childId),
      false,
      `cascading hide removes upstream child ${childId} with zero orphans`,
    )
  }
  assert.equal(
    visExplicitMidHide.tuckedTotalByParent.get('origin'),
    6,
    'host origin reports full hidden subtree count (d1_a + 5 upstream cards = 6)',
  )

  // Clicking host origin Peek-Reveals d1_a AND all 5 of its cascaded upstream children together!
  const visPeekSubtree = resolveEvidenceWallVisibility(nodes, edges, {
    auditEnabled: false,
    knownMode: 'dim',
    hiddenNodeIds: new Set(['d1_a']),
    unhiddenNodeIds: new Set(),
    peekHostNodeId: 'origin',
    originNodeId: 'origin',
  })
  assert.equal(visPeekSubtree.peekedSet.size, 6, 'Peek Reveal surfaces d1_a + all 5 cascaded upstream cards')
  assert.equal(
    visPeekSubtree.visibleNodes.some((n) => n.nodeId === 'a2'),
    true,
  )

  // knownMode='show' overrides hiddenNodeIds
  const visShowAll = resolveEvidenceWallVisibility(nodes, edges, {
    auditEnabled: false,
    knownMode: 'show',
    hiddenNodeIds: new Set(['a1', 'a5']),
    unhiddenNodeIds: new Set(),
    peekHostNodeId: '',
    originNodeId: 'origin',
  })
  assert.equal(
    visShowAll.visibleNodes.some((n) => n.nodeId === 'a1'),
    true,
    'knownMode=show overrides hiddenNodeIds',
  )
}

function testCameraChoreographyLodAndPrefs() {
  assert.equal(CAMERA_MIN_ZOOM, 0.28)
  assert.equal(CAMERA_MAX_ZOOM, 2.0)
  assert.equal(LOD_ENTER_ZOOM, 0.6)
  assert.equal(LOD_EXIT_ZOOM, 0.66)
  assert.equal(MIN_COMFORT_ZOOM, 0.76)
  assert.equal(MAX_COMFORT_ZOOM, 1.02)

  // 1. LOD hysteresis (< 60% enter, >= 66% exit) prevents flicker around 60%
  assert.equal(resolveLodMode('detail', 0.61), 'detail', 'stays detail at >= 60%')
  assert.equal(resolveLodMode('detail', 0.6), 'detail', 'stays detail right at 60%')
  assert.equal(resolveLodMode('detail', 0.59), 'overview', 'enters overview at < 60%')
  assert.equal(resolveLodMode('overview', 0.63), 'overview', 'stays overview inside deadband')
  assert.equal(resolveLodMode('overview', 0.66), 'detail', 'exits overview at >= 66%')

  const lodM = computeLodMetrics(0.5)
  assert.ok(
    lodM.fsOrigin >= 24 && lodM.fsCard >= 22 && lodM.pillScale >= 1.5,
    'synchronously enlarges title, emoji & type badge pill at 0.5x',
  )

  // 2. Cursor-anchored zoom keeps world point under cursor invariant
  const cam0 = { x: 120, y: 80, zoom: 0.8 }
  const anchorX = 340
  const anchorY = 220
  const worldBeforeX = (anchorX - cam0.x) / cam0.zoom
  const worldBeforeY = (anchorY - cam0.y) / cam0.zoom
  const cam1 = computeZoomAroundPoint(cam0, 1.25, anchorX, anchorY)
  const worldAfterX = (anchorX - cam1.x) / cam1.zoom
  const worldAfterY = (anchorY - cam1.y) / cam1.zoom
  assert.ok(Math.abs(worldAfterX - worldBeforeX) < 0.01, 'cursor world X stays rock-steady during zoom')
  assert.ok(Math.abs(worldAfterY - worldBeforeY) < 0.01, 'cursor world Y stays rock-steady during zoom')

  // 3. World-space center round-trip & world-locked rigid grid octave doubling
  const wc = camToWorldCenter({ x: 300, y: 200, zoom: 0.85 }, 800, 500)
  const camBack = worldCenterToCam(wc, 800, 500)
  assert.ok(Math.abs(camBack.x - 300) < 0.01 && Math.abs(camBack.y - 200) < 0.01)

  const gridFar = computeWorldGridMetrics({ x: -123, y: 45, zoom: 0.4 })
  assert.ok(gridFar.screenStep >= 14, 'grid octave doubles so dot spacing never collapses into moire')
  assert.ok(gridFar.bgX >= 0 && gridFar.bgX < gridFar.screenStep)

  // 4. Card focus choreography: non-leaf frames cluster >= 0.76x; visible leaf reuses parent & hits deadband (null);
  //    far outlier (>3000px away) is gracefully dropped instead of zooming below 0.76x; forceEnsureTarget overrides!
  const positions = {
    origin: { x: -134, y: -56, width: 268, height: 112 },
    p1: { x: 240, y: -60, width: 240, height: 108 },
    c1: { x: 540, y: -180, width: 212, height: 96 },
    c2: { x: 540, y: 60, width: 212, height: 96 },
    c_far: { x: 3600, y: 1200, width: 212, height: 96 },
  }
  const visibleEdges = [
    { edgeId: 'e0', fromNodeId: 'p1', toNodeId: 'origin' },
    { edgeId: 'e1', fromNodeId: 'c1', toNodeId: 'p1' },
    { edgeId: 'e2', fromNodeId: 'c2', toNodeId: 'p1' },
    { edgeId: 'e3', fromNodeId: 'c_far', toNodeId: 'p1' },
  ]
  const parentOf = new Map([
    ['p1', 'origin'],
    ['c1', 'p1'],
    ['c2', 'p1'],
    ['c_far', 'p1'],
  ])
  const visSet = new Set(Object.keys(positions))

  // Clicking p1 from LOD overview (zoom 0.45): must frame p1 + c1 + c2 at zoom >= 0.76, dropping c_far!
  const planP1 = computeCardFocusPlan('p1', {
    positions,
    visibleEdges,
    visibleNodeIds: visSet,
    parentOf,
    camera: { x: 400, y: 260, zoom: 0.45 },
    viewportWidth: 960,
    viewportHeight: 600,
    minimapCollapsed: false,
  })
  assert.ok(planP1 && planP1.target, 'focusing p1 from zoomed-out view returns a camera target')
  assert.ok(
    planP1.target.zoom >= MIN_COMFORT_ZOOM && planP1.target.zoom <= MAX_COMFORT_ZOOM,
    'respects [0.76, 1.02] comfort zone',
  )
  assert.equal(
    planP1.acceptedIds.includes('c_far'),
    false,
    'drops 3600px distant outlier instead of zooming below 0.76x',
  )
  assert.ok(planP1.acceptedIds.includes('p1') && planP1.acceptedIds.includes('c1') && planP1.acceptedIds.includes('c2'))

  // After arriving at planP1, clicking leaf c1 (already comfortably inside viewport) reuses parent cluster -> deadband null!
  const arrivedCam = worldCenterToCam(planP1.target, 960, 600)
  const planLeafSteady = computeCardFocusPlan('c1', {
    positions,
    visibleEdges,
    visibleNodeIds: visSet,
    parentOf,
    camera: arrivedCam,
    viewportWidth: 960,
    viewportHeight: 600,
    minimapCollapsed: false,
  })
  assert.equal(planLeafSteady, null, 'clicking an already-visible leaf card hits deadband and does NOT whip camera')

  // Clicking edge to far off-screen leaf c_far with forceEnsureTarget=true flies directly to c_far!
  const planHopFar = computeCardFocusPlan('c_far', {
    positions,
    visibleEdges,
    visibleNodeIds: visSet,
    parentOf,
    camera: arrivedCam,
    viewportWidth: 960,
    viewportHeight: 600,
    minimapCollapsed: false,
    forceEnsureTarget: true,
    centerTargetDirectly: true,
    railMode: true,
  })
  assert.ok(planHopFar && planHopFar.target, 'explicit rail hop to off-screen leaf returns direct camera target')
  assert.ok(
    Math.abs(planHopFar.target.wx - (positions.c_far.x + positions.c_far.width / 2)) < 5,
    'flies straight to c_far',
  )
  assert.equal(planHopFar.target.zoom, arrivedCam.zoom, 'rail hop preserves comfortable constant zoom (anti-vertigo)')

  // 5. Edge hop endpoint resolution
  const hopFromSelected = resolveEdgeHopEndpoints(visibleEdges[0], {
    selectedNodeId: 'p1',
    positions,
    camera: arrivedCam,
    viewportWidth: 960,
    viewportHeight: 600,
    clickLocalX: 300,
    clickLocalY: 200,
  })
  assert.equal(hopFromSelected.srcId, 'p1')
  assert.equal(hopFromSelected.destId, 'origin', 'selected p1 hops to opposite end origin')

  const hopColdOffscreen = resolveEdgeHopEndpoints(visibleEdges[3], {
    selectedNodeId: '',
    positions,
    camera: arrivedCam,
    viewportWidth: 960,
    viewportHeight: 600,
    clickLocalX: 500,
    clickLocalY: 300,
  })
  assert.equal(hopColdOffscreen.destId, 'c_far', 'cold click prefers off-screen end c_far')
  assert.equal(hopColdOffscreen.destWasOffScreen, true)

  // 6. Soft boundary pan clamp & fit world target
  const bounds = computeBoundsOfNodes(positions, ['origin', 'p1'])
  const fitT = computeFitWorldTarget(bounds, 800, 500)
  assert.ok(fitT.zoom >= 0.3 && fitT.zoom <= 1.02)
  const clamped = clampCameraPan({ x: 99999, y: -99999, zoom: 1 }, bounds, 800, 500)
  assert.ok(clamped.x < 99999 && clamped.y > -99999, 'soft pan boundary keeps content reachable')

  // 7. Safe localStorage prefs helpers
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
  saveBoardPrefs(
    'b-1',
    { layoutMode: 'wings', knownMode: 'hide', hiddenNodeIds: ['a1'], unhiddenNodeIds: ['a2'] },
    mockStorage,
  )
  const loaded = loadBoardPrefs('b-1', mockStorage)
  assert.equal(loaded.layoutMode, 'wings')
  assert.equal(loaded.knownMode, 'hide')
  assert.deepEqual(loaded.hiddenNodeIds, ['a1'])
  assert.deepEqual(loaded.unhiddenNodeIds, ['a2'])
  assert.ok(bag.has(`${UPSTREAM_PREFS_PREFIX}b-1`))
  bag.set('unrelated.key', 'keep')
  clearAllBoardPrefs(mockStorage)
  assert.equal(bag.has(`${UPSTREAM_PREFS_PREFIX}b-1`), false, 'clearAllBoardPrefs clears upstream prefs')
  assert.equal(bag.get('unrelated.key'), 'keep', 'clearAllBoardPrefs leaves unrelated keys untouched')
}

async function testUpstreamClientBridge() {
  const rpcCalls = []
  const jumpedInWindow = []
  const openedFallback = []
  const tips = []

  let state = {
    info: { upstream: true },
    windows: [{ id: 'win-origin', path: 'D:\\Repo', kind: 'folder' }],
    upstreamFloats: [],
    upstreamDiag: { open: false, loading: false, runs: [], probe: null },
  }
  const patch = (next) => {
    state = Object.assign({}, state, next)
  }

  const client = createUpstreamClient({
    rpc: async (action, payload) => {
      rpcCalls.push({ action, payload })
      if (action === 'upstreamBoardStart') {
        return {
          ok: true,
          board: { boardId: 'ub-1', title: '起点', originNodeId: 'origin', viewMode: 'board' },
          nodes: [
            { nodeId: 'origin', label: '原点', kind: 'origin', depth: 0 },
            {
              nodeId: 'n1',
              label: '真实文件',
              kind: 'local',
              sourcePath: 'D:\\Repo\\src\\a.js',
              sourceLineStart: 12,
              sourceLineEnd: 18,
              sourceQuote: 'function a()',
              sourceVerified: true,
              depth: 1,
            },
          ],
          edges: [{ edgeId: 'e1', fromNodeId: 'n1', toNodeId: 'origin', relation: 'define' }],
        }
      }
      if (action === 'upstreamBoardClose') return { ok: true, archived: true }
      if (action === 'upstreamResetAll') {
        return { ok: true, clearedBoards: 1, clearedNodes: 2, purgedSessions: 1, clearedDiagBytes: 2048 }
      }
      return { ok: true }
    },
    getState: () => state,
    patch,
    setTip: (msg) => tips.push(msg),
    onJumpInWindow: async (winId, target) => {
      jumpedInWindow.push({ winId, target })
      return true
    },
    onOpenWindowForSource: async (target) => {
      openedFallback.push(target)
      return 'win-new'
    },
    pollIntervalMs: 1000,
  })

  await client.startBoard({
    originWindowId: 'win-origin',
    workspaceRoot: 'D:\\Repo',
    originFilePath: 'D:\\Repo\\src\\main.js',
    selectedText: 'a()',
  })
  assert.equal(state.upstreamFloats.length, 1, 'opens floating board window')
  assert.equal(state.upstreamFloats[0].boardId, 'ub-1')

  // Jump to source hits origin window directly
  await client.jumpToSource('ub-1', {
    sourceVerified: true,
    sourcePath: 'D:\\Repo\\src\\a.js',
    sourceLineStart: 12,
    sourceLineEnd: 18,
    sourceQuote: 'function a()',
  })
  assert.equal(jumpedInWindow.length, 1)
  assert.equal(jumpedInWindow[0].winId, 'win-origin')
  assert.equal(jumpedInWindow[0].target.lineStart, 12)

  // If origin window is closed, jumpToSource opens a new window seamlessly
  state = Object.assign({}, state, { windows: [] })
  await client.jumpToSource('ub-1', {
    sourceVerified: true,
    sourcePath: 'D:\\Repo\\src\\a.js',
    sourceLineStart: 12,
    sourceLineEnd: 18,
  })
  assert.equal(openedFallback.length, 1, 'falls back to opening new window when origin window closed')
  assert.equal(openedFallback[0].path, 'D:\\Repo\\src\\a.js')

  // Unverified node MUST NOT trigger jump!
  await client.jumpToSource('ub-1', {
    sourceVerified: false,
    sourcePath: 'D:\\Repo\\ghost.js',
    sourceLineStart: 1,
  })
  assert.equal(openedFallback.length, 1, 'refuses jump for unverified node')

  // resetAll closes all floats, resets diag state & shows summary toast
  await client.resetAll()
  assert.equal(state.upstreamFloats.length, 0)
  assert.ok(tips.some((t) => t.includes('已清零') && t.includes('1 面证据墙')))

  client.dispose()
}

async function testUpstreamClientBatchExpandMigrationAndPrefs() {
  const rpcCalls = []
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

  let state = {
    info: { upstream: true },
    windows: [],
    upstreamFloats: [],
    upstreamDiag: { open: false, loading: false, runs: [], probe: null },
  }
  const patch = (next) => {
    state = Object.assign({}, state, next)
  }

  const client = createUpstreamClient({
    storage: mockStorage,
    loadLayout: async () => ({
      buildUpstreamSpanningTree,
      computeBoardLayout,
      estimateCardSize,
      placeNewNodesIncrementally,
    }),
    rpc: async (action, payload) => {
      rpcCalls.push({ action, payload })
      if (action === 'upstreamBoardGet' && payload.boardId === 'legacy-auto') {
        return {
          ok: true,
          board: { boardId: 'legacy-auto', title: '旧版自动墙', originNodeId: 'origin', viewMode: 'board' },
          nodes: [
            { nodeId: 'origin', label: '原点', kind: 'origin', depth: 0, posX: 700, posY: 200, posManual: false },
            { nodeId: 'n1', label: '一级一', kind: 'local', depth: 1, posX: 350, posY: 100, posManual: false },
            { nodeId: 'n2', label: '一级二', kind: 'concept', depth: 1, posX: 350, posY: 300, posManual: false },
          ],
          edges: [
            { edgeId: 'e1', fromNodeId: 'n1', toNodeId: 'origin', relation: 'prove' },
            { edgeId: 'e2', fromNodeId: 'n2', toNodeId: 'origin', relation: 'context' },
          ],
        }
      }
      if (action === 'upstreamBoardGet' && payload.boardId === 'legacy-manual') {
        return {
          ok: true,
          board: { boardId: 'legacy-manual', title: '旧版手摆墙', originNodeId: 'origin', viewMode: 'board' },
          nodes: [
            { nodeId: 'origin', label: '原点', kind: 'origin', depth: 0, posX: 700, posY: 200, posManual: false },
            { nodeId: 'm1', label: '手摆卡', kind: 'local', depth: 1, posX: 555, posY: 444, posManual: true },
          ],
          edges: [{ edgeId: 'e1', fromNodeId: 'm1', toNodeId: 'origin', relation: 'prove' }],
        }
      }
      if (action === 'upstreamBoardExpand') {
        const curFl = state.upstreamFloats.find((f) => f.boardId === payload.boardId)
        return {
          ok: true,
          board: curFl.board,
          nodes: curFl.nodes.concat([
            { nodeId: 'n1_a', label: '新增子卡A', kind: 'local', depth: 2, posX: null, posY: null, posManual: false },
            { nodeId: 'n1_b', label: '新增子卡B', kind: 'concept', depth: 2, posX: null, posY: null, posManual: false },
          ]),
          edges: curFl.edges.concat([
            { edgeId: 'ea', fromNodeId: 'n1_a', toNodeId: payload.targetNodeId, relation: 'prove' },
            { edgeId: 'eb', fromNodeId: 'n1_b', toNodeId: payload.targetNodeId, relation: 'context' },
          ]),
        }
      }
      if (action === 'upstreamResetAll') {
        return { ok: true, clearedBoards: 2, clearedNodes: 5, purgedSessions: 0, clearedDiagBytes: 0 }
      }
      return { ok: true }
    },
    getState: () => state,
    patch,
    pollIntervalMs: 1000,
  })

  // 1. Legacy B1 all-auto board migrates once to anti-overlap Left -> Right layered coordinates (origin at x=0)
  const migratedFl = await client.openBoard('legacy-auto')
  assert.ok(migratedFl, 'opens legacy-auto board')
  const migOrigin = migratedFl.nodes.find((n) => n.nodeId === 'origin')
  assert.equal(migOrigin.posX, 0, 'migrated origin anchored cleanly at world x=0 (not legacy x=700)')
  assert.ok(
    rpcCalls.some(
      (c) =>
        c.action === 'upstreamBoardUpdate' &&
        c.payload.boardId === 'legacy-auto' &&
        c.payload.op === 'updatePositions' &&
        c.payload.positions.every((p) => p.posManual === false),
    ),
    'persists migrated layered positions via updatePositions with posManual=false',
  )
  assert.equal(loadBoardPrefs('legacy-auto', mockStorage).layoutMode, 'layered', 'marks board default layered in prefs')

  // 2. Legacy board with posManual=true preserves exact user coordinates
  const manualFl = await client.openBoard('legacy-manual')
  const manualCard = manualFl.nodes.find((n) => n.nodeId === 'm1')
  assert.equal(manualCard.posX, 555, 'preserves user-dragged posX')
  assert.equal(manualCard.posY, 444, 'preserves user-dragged posY')

  // 3. Batch moveNodes patches local state & sends op='updatePositions'
  assert.equal(typeof client.moveNodes, 'function', 'exposes client.moveNodes')
  await client.moveNodes('legacy-auto', [
    { nodeId: 'n1', posX: -410, posY: 120, posManual: true },
    { nodeId: 'n2', posX: 310, posY: -90, posManual: true },
  ])
  const afterBatch = state.upstreamFloats.find((f) => f.boardId === 'legacy-auto')
  assert.equal(afterBatch.nodes.find((n) => n.nodeId === 'n1').posX, -410)
  assert.equal(afterBatch.nodes.find((n) => n.nodeId === 'n2').posY, -90)
  assert.ok(
    rpcCalls.some(
      (c) =>
        c.action === 'upstreamBoardUpdate' &&
        c.payload.op === 'updatePositions' &&
        c.payload.positions.length === 2 &&
        c.payload.positions[0].posX === -410,
    ),
    'moveNodes calls upstreamBoardUpdate updatePositions',
  )

  // 4. toggleCollapseBranch patches node & sends collapsedBranch
  assert.equal(typeof client.toggleCollapseBranch, 'function', 'exposes client.toggleCollapseBranch')
  await client.toggleCollapseBranch('legacy-auto', 'n1', true)
  assert.equal(
    state.upstreamFloats.find((f) => f.boardId === 'legacy-auto').nodes.find((n) => n.nodeId === 'n1').collapsedBranch,
    true,
  )
  assert.ok(
    rpcCalls.some(
      (c) =>
        c.action === 'upstreamBoardUpdate' &&
        c.payload.op === 'updateNode' &&
        c.payload.nodeId === 'n1' &&
        c.payload.collapsedBranch === true,
    ),
    'toggleCollapseBranch persists collapsedBranch via updateNode',
  )

  // 5. expandNode incrementally places new posX=null cards without shifting n1/n2 & emits lastExpandMeta
  const n2Before = Object.assign(
    {},
    state.upstreamFloats.find((f) => f.boardId === 'legacy-auto').nodes.find((n) => n.nodeId === 'n2'),
  )
  await client.expandNode('legacy-auto', 'n1', '')
  const afterExpand = state.upstreamFloats.find((f) => f.boardId === 'legacy-auto')
  const n2After = afterExpand.nodes.find((n) => n.nodeId === 'n2')
  assert.equal(n2After.posX, n2Before.posX, 'expandNode never shifts existing n2 posX')
  assert.equal(n2After.posY, n2Before.posY, 'expandNode never shifts existing n2 posY')
  const newA = afterExpand.nodes.find((n) => n.nodeId === 'n1_a')
  const newB = afterExpand.nodes.find((n) => n.nodeId === 'n1_b')
  assert.ok(
    Number.isFinite(newA.posX) && Number.isFinite(newB.posX),
    'assigns concrete incremental coords to new nodes',
  )
  assert.ok(afterExpand.lastExpandMeta && afterExpand.lastExpandMeta.parentNodeId === 'n1', 'emits lastExpandMeta')
  assert.deepEqual(afterExpand.lastExpandMeta.addedNodeIds.sort(), ['n1_a', 'n1_b'])

  // 6. autoArrange accepts layoutMode ('wings') and updates positions
  await client.updateBoard('legacy-auto', { op: 'autoArrange', layoutMode: 'wings' })
  assert.ok(
    rpcCalls.some(
      (c) => c.action === 'upstreamBoardUpdate' && c.payload.op === 'autoArrange' && c.payload.positions.length === 5,
    ),
    'autoArrange persists positions for all nodes',
  )

  // 7. resetAll clears dsh.upstream.prefs.v1.* entries in storage
  bag.set('unrelated.app.key', '1')
  await client.resetAll()
  assert.equal(bag.has(`${UPSTREAM_PREFS_PREFIX}legacy-auto`), false, 'resetAll clears board prefs')
  assert.equal(bag.get('unrelated.app.key'), '1', 'resetAll preserves unrelated storage keys')

  client.dispose()
}

async function testReviewRegressionEdgeCases() {
  // R1: numeric nodeSizes accepted by computeBoardLayout & layered forceAuto:false preserves posManual:false coords
  const nodes = [
    { nodeId: 'origin', label: '原点', kind: 'origin', depth: 0, posX: -134, posY: -60, posManual: false },
    {
      nodeId: 'a',
      label: '一级',
      kind: 'local',
      depth: 1,
      posX: 220,
      posY: -40,
      posManual: false,
      sourceVerified: true,
      sourcePath: 'a.js',
    },
  ]
  const edges = [{ edgeId: 'e1', fromNodeId: 'a', toNodeId: 'origin', relation: 'prove' }]
  const preservedLayered = computeBoardLayout(nodes, edges, {
    originNodeId: 'origin',
    mode: 'layered',
    forceAuto: false,
    nodeSizes: { origin: 148, a: 132 },
  })
  assert.equal(
    preservedLayered.positions.origin.x,
    -134,
    'layered mode forceAuto=false preserves existing posManual=false X',
  )
  assert.equal(preservedLayered.positions.a.x, 220, 'layered mode forceAuto=false preserves existing posManual=false X')
  assert.equal(preservedLayered.positions.origin.height, 148, 'computeBoardLayout honors numeric nodeSizes height')
  assert.equal(preservedLayered.positions.a.height, 132, 'computeBoardLayout honors numeric nodeSizes height')

  // R2: missing originNodeId falls back cleanly without dropping other nodes
  const fallbackLay = computeBoardLayout(nodes, edges, {
    originNodeId: 'nonexistent-origin',
    mode: 'radial',
    forceAuto: true,
  })
  assert.ok(
    fallbackLay.positions.origin && fallbackLay.positions.a,
    'missing originNodeId falls back to first node and lays out all nodes',
  )

  // R3: multi-hop cascading hide: hiding k1 hides k1, k2 AND u3 with zero orphan cards!
  //     Also test shared DAG upstream node stays visible when another path to origin remains open!
  const chainNodes = [
    { nodeId: 'origin', label: '原点', kind: 'origin', depth: 0 },
    { nodeId: 'k1', label: '已知一', kind: 'concept', depth: 1, understood: true },
    { nodeId: 'k2', label: '已知二', kind: 'concept', depth: 2, understood: true },
    { nodeId: 'u3', label: '上游源头', kind: 'local', depth: 3, understood: false },
    { nodeId: 'alt', label: '旁支可见', kind: 'local', depth: 1, understood: false },
    { nodeId: 'shared', label: '共享上游', kind: 'concept', depth: 2, understood: false },
  ]
  const chainEdges = [
    { edgeId: 'ce1', fromNodeId: 'k1', toNodeId: 'origin', relation: 'define' },
    { edgeId: 'ce2', fromNodeId: 'k2', toNodeId: 'k1', relation: 'define' },
    { edgeId: 'ce3', fromNodeId: 'u3', toNodeId: 'k2', relation: 'prove' },
    { edgeId: 'ce4', fromNodeId: 'alt', toNodeId: 'origin', relation: 'prove' },
    { edgeId: 'ce5', fromNodeId: 'shared', toNodeId: 'k1', relation: 'context' },
    { edgeId: 'ce6', fromNodeId: 'shared', toNodeId: 'alt', relation: 'context' },
  ]
  const visCascade = resolveEvidenceWallVisibility(chainNodes, chainEdges, {
    auditEnabled: false,
    knownMode: 'dim',
    hiddenNodeIds: new Set(['k1']),
    unhiddenNodeIds: new Set(),
    peekHostNodeId: '',
    originNodeId: 'origin',
  })
  assert.equal(
    visCascade.visibleNodes.some((n) => n.nodeId === 'k1'),
    false,
  )
  assert.equal(
    visCascade.visibleNodes.some((n) => n.nodeId === 'k2'),
    false,
    'k2 cascaded hidden',
  )
  assert.equal(
    visCascade.visibleNodes.some((n) => n.nodeId === 'u3'),
    false,
    'u3 cascaded hidden with zero orphans',
  )
  assert.equal(
    visCascade.visibleNodes.some((n) => n.nodeId === 'shared'),
    true,
    'shared DAG upstream node stays visible because alt -> origin path remains open',
  )
  assert.equal(
    visCascade.tuckedTotalByParent.get('origin'),
    3,
    'origin host counts exclusive hidden subtree (k1, k2, u3) without counting shared visible node',
  )

  // R4: dense 7-branch 49-node radial layout keeps ALL Depth-2+ nodes outside dead-north cone too
  const bigNodes = [{ nodeId: 'origin', label: '原点', kind: 'origin', depth: 0 }]
  const bigEdges = []
  for (let b = 0; b < 7; b += 1) {
    const pId = `b${b}`
    bigNodes.push({ nodeId: pId, label: `分支${b}`, kind: 'local', depth: 1 })
    bigEdges.push({ edgeId: `ep${b}`, fromNodeId: pId, toNodeId: 'origin', relation: 'prove' })
    for (let k = 0; k < 6; k += 1) {
      const cId = `b${b}_k${k}`
      bigNodes.push({ nodeId: cId, label: `子${b}_${k}`, kind: 'concept', depth: 2 })
      bigEdges.push({ edgeId: `ec${b}_${k}`, fromNodeId: cId, toNodeId: pId, relation: 'context' })
    }
  }
  const bigRadial = computeBoardLayout(bigNodes, bigEdges, { originNodeId: 'origin', mode: 'radial', forceAuto: true })
  const DEG = Math.PI / 180
  for (const n of bigNodes) {
    if (n.nodeId === 'origin') continue
    const r = bigRadial.positions[n.nodeId]
    const ang = Math.atan2(r.y + r.height / 2, r.x + r.width / 2)
    let diff = ang - -Math.PI / 2
    while (diff > Math.PI) diff -= Math.PI * 2
    while (diff <= -Math.PI) diff += Math.PI * 2
    assert.ok(Math.abs(diff) >= 24 * DEG, `dense radial node ${n.nodeId} stays outside dead-north cone`)
  }

  // R5: openBoard legacy migration resets stale Host viewport, and deleteBoard clears board prefs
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
  const calls = []
  let state = { info: { upstream: true }, windows: [], upstreamFloats: [], upstreamDiag: { open: false } }
  const client = createUpstreamClient({
    storage: mockStorage,
    layout: { buildUpstreamSpanningTree, computeBoardLayout, estimateCardSize, placeNewNodesIncrementally },
    rpc: async (action, payload) => {
      calls.push({ action, payload })
      if (action === 'upstreamBoardGet') {
        return {
          ok: true,
          board: {
            boardId: 'leg-vp',
            title: '旧视野墙',
            originNodeId: 'origin',
            viewMode: 'board',
            viewport: { x: -420, y: -180, zoom: 0.85 },
          },
          nodes: [
            { nodeId: 'origin', label: '原点', kind: 'origin', depth: 0, posX: 800, posY: 220, posManual: false },
            { nodeId: 'n1', label: '卡1', kind: 'local', depth: 1, posX: 400, posY: 220, posManual: false },
          ],
          edges: [{ edgeId: 'e1', fromNodeId: 'n1', toNodeId: 'origin', relation: 'prove' }],
        }
      }
      return { ok: true }
    },
    getState: () => state,
    patch: (next) => {
      state = Object.assign({}, state, next)
    },
  })
  const fl = await client.openBoard('leg-vp')
  assert.deepEqual(
    fl.board.viewport,
    { x: 0, y: 0, zoom: 1 },
    'legacy migration resets stale viewport so board never opens off-screen',
  )
  assert.ok(bag.has(`${UPSTREAM_PREFS_PREFIX}leg-vp`))
  await client.deleteBoard('leg-vp')
  assert.equal(bag.has(`${UPSTREAM_PREFS_PREFIX}leg-vp`), false, 'deleteBoard removes stale board prefs from storage')
  client.dispose()
}

async function main() {
  testContextCapture()
  testLayeredDagLayoutAndPath()
  testRadialDisjointLayoutStraightCordsAndVisibility()
  testCameraChoreographyLodAndPrefs()
  await testUpstreamClientBridge()
  await testUpstreamClientBatchExpandMigrationAndPrefs()
  await testReviewRegressionEdgeCases()
  console.log('[upstream-client-pure] ok')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})

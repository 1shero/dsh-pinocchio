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
  UPSTREAM_CARD_WIDTH,
  UPSTREAM_CARD_HEIGHT,
  computeLayeredLayout,
  computeEdgeBezier,
  buildPathToOrigin,
} from '../src/upstream/layout.js'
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

async function main() {
  testContextCapture()
  testLayeredDagLayoutAndPath()
  await testUpstreamClientBridge()
  console.log('[upstream-client-pure] ok')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})

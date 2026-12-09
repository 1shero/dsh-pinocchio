import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { estimateRowHeight } from '../src/ai/row-virtualizer.js'
import { createRowsView, decorateRowsWithPhaseChapters, planWaterfallPhaseAction } from '../src/ai/rows-view.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PKG_ROOT = path.resolve(__dirname, '..')

function h(type, props, ...children) {
  const flat = []
  const push = (item) => {
    if (Array.isArray(item)) {
      for (const sub of item) push(sub)
    } else if (item !== null && item !== undefined && item !== false && item !== true) {
      flat.push(item)
    }
  }
  push(children)
  return { type, props: props || {}, children: flat }
}

function makeReactStub() {
  const React = {
    createElement: h,
    Fragment: Symbol('Fragment'),
    memo: (fn) => fn,
    useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
    useRef: (initial) => ({ current: initial }),
    useEffect: () => {},
    useLayoutEffect: () => {},
    useMemo: (fn) => fn(),
    useCallback: (fn) => fn,
  }
  return React
}

function renderTree(node) {
  if (!node || typeof node !== 'object') return node
  if (typeof node.type === 'function') {
    const props = Object.assign({}, node.props)
    if (node.children && node.children.length > 0 && props.children === undefined) {
      props.children = node.children.length === 1 ? node.children[0] : node.children
    }
    return renderTree(node.type(props))
  }
  return {
    type: node.type,
    props: node.props || {},
    children: (node.children || []).map(renderTree).filter((c) => c !== null && c !== undefined),
  }
}

function findAll(node, pred, acc = []) {
  if (!node || typeof node !== 'object') return acc
  if (pred(node)) acc.push(node)
  if (Array.isArray(node.children)) {
    for (const c of node.children) findAll(c, pred, acc)
  }
  return acc
}

function collectActionOrder(node) {
  return findAll(node, (n) => n && n.props && typeof n.props['data-ai-action'] === 'string').map(
    (n) => n.props['data-ai-action'],
  )
}

function makeSampleRows() {
  return [
    { key: 'u1', kind: 'user', turn: 1, seq: 1, text: '排查亮色对比度问题' },
    { key: 'a1', kind: 'assistant', turn: 1, seq: 2, blocks: [{ type: 'text', text: '已定位样式问题。' }] },
    { key: 'u2', kind: 'user', turn: 2, seq: 3, text: '修一下 tokens 并跑测试' },
    {
      key: 'a2',
      kind: 'assistant',
      turn: 2,
      seq: 4,
      blocks: [{ type: 'text', text: '已修复并提交 commit。' }],
      commits: [{ sha: 'abc1234567', shortSha: 'abc1234', subject: 'fix(light): contrast' }],
    },
    { key: 'u3', kind: 'user', turn: 3, seq: 5, text: '继续做下一步设计' },
    { key: 'a3', kind: 'assistant', turn: 3, seq: 6, blocks: [{ type: 'text', text: '正在规划中…' }] },
    { key: 'u4', kind: 'user', turn: 4, seq: 7, text: '把边界规则写清楚' },
    { key: 'a4', kind: 'assistant', turn: 4, seq: 8, blocks: [{ type: 'text', text: '已补充边界规则。' }] },
  ]
}

function makeSamplePhases() {
  return [
    {
      phaseId: 'ph-1',
      phaseType: 'debug',
      title18: '排查亮色对比度',
      oneLine: '定位并修复亮色玻璃模式下次级文字偏灰问题',
      recap200: '定位并修复亮色玻璃模式下次级文字偏灰问题，更新 styles-light.js 并提交验证。',
      startTurn: 1,
      endTurn: 2,
      startSeq: 1,
      endSeq: 4,
      boundaryLocked: true,
      titleManual: false,
      loaded: true,
      changedFiles: [{ path: 'src/ui/styles-light.js', added: 14, deleted: 6 }],
    },
  ]
}

// ---------------------------------------------------------------------------
// Case 1: decorateRowsWithPhaseChapters + row-virtualizer heights
// ---------------------------------------------------------------------------
{
  const rows = makeSampleRows()
  const phases = makeSamplePhases()

  // Switch OFF -> exact original flat rows returned, zero phase-* rows
  const offResult = decorateRowsWithPhaseChapters({
    rows,
    phases,
    collapsedPhaseIds: new Set(['ph-1']),
    inlineConfirm: null,
    phaseChaptersEnabled: false,
  })
  assert.equal(offResult, rows, 'phaseChaptersEnabled=false must return original flat rows reference')
  assert.equal(
    offResult.some((r) => String(r.kind || '').startsWith('phase-')),
    false,
  )

  // Switch ON (expanded) -> closed chapter gets header/body(phaseFrame)/footer/seam; open tail unframed
  const onExpanded = decorateRowsWithPhaseChapters({
    rows,
    phases,
    collapsedPhaseIds: new Set(),
    inlineConfirm: null,
    phaseChaptersEnabled: true,
  })
  const kinds = onExpanded.map((r) => r.kind)
  assert.equal(kinds[0], 'phase-header')
  assert.equal(onExpanded[1].key, 'u1')
  assert.equal(onExpanded[1].phaseFrame && onExpanded[1].phaseFrame.phaseId, 'ph-1')
  assert.equal(onExpanded[4].key, 'a2')
  assert.equal(onExpanded[4].phaseFrame && onExpanded[4].phaseFrame.phaseId, 'ph-1')
  assert.equal(kinds[5], 'phase-footer')
  assert.equal(kinds[6], 'phase-seam')
  assert.equal(onExpanded[6].cutAfterTurn, 2)
  assert.equal(onExpanded[6].isLastClosed, true)
  // Open tail turns #3-#4 stay unframed with NO bottom seam
  const openTailRows = onExpanded.slice(7)
  assert.equal(openTailRows.length, 4)
  for (const r of openTailRows) {
    assert.equal(Boolean(r.phaseFrame), false, 'open tail rows must not carry phaseFrame')
    assert.equal(String(r.kind).startsWith('phase-'), false)
  }

  // Switch ON (collapsed) -> closed chapter rows hidden & replaced by single phase-collapsed + seam
  const onCollapsed = decorateRowsWithPhaseChapters({
    rows,
    phases,
    collapsedPhaseIds: new Set(['ph-1']),
    inlineConfirm: null,
    phaseChaptersEnabled: true,
  })
  assert.equal(onCollapsed[0].kind, 'phase-collapsed')
  assert.ok(onCollapsed[0].recap200.includes('亮色玻璃模式'))
  assert.equal(onCollapsed[0].changedFiles.length, 1)
  assert.equal(onCollapsed[0].changedFiles[0].path, 'src/ui/styles-light.js')
  assert.equal(onCollapsed[0].commits.length, 1)
  assert.equal(onCollapsed[1].kind, 'phase-seam')
  assert.equal(
    onCollapsed.some((r) => r.key === 'u1' || r.key === 'a2'),
    false,
  )
  assert.equal(
    onCollapsed.some((r) => r.key === 'u3'),
    true,
  )

  // row-virtualizer estimateRowHeight returns positive distinct estimates for all 5 phase-* row kinds
  for (const kind of ['phase-header', 'phase-footer', 'phase-seam', 'phase-collapsed', 'phase-confirm']) {
    const est = estimateRowHeight({ kind, key: 'k:' + kind })
    assert.ok(Number.isFinite(est) && est > 0 && est !== 80, `estimateRowHeight(${kind}) must be explicit, got ${est}`)
  }

  // Case 1b: Real DSH transcripts omit `.turn` on `user`, `turn-trigger`, and `notice` rows!
  // Closed chapters must keep user messages in chronological order inside the chapter frame
  // and collapse them cleanly without leaking orphan user bubbles outside the chapter.
  const realRows = [
    { key: 'seq:1', kind: 'user', seq: 1, text: '第一轮问题' }, // no .turn!
    { key: 'tp:1', kind: 'turn-process', turn: 1 },
    { key: 'seq:2', kind: 'assistant', turn: 1, seq: 2, blocks: [{ type: 'text', text: '第一轮回复' }] },
    { key: 'seq:3', kind: 'user', seq: 3, text: '很好。请继续。' }, // no .turn!
    { key: 'tp:2', kind: 'turn-process', turn: 2 },
    { key: 'seq:4', kind: 'assistant', turn: 2, seq: 4, blocks: [{ type: 'text', text: '第二轮回复' }] },
    { key: 'seq:5', kind: 'notice', seq: 5, text: '本轮结束提示' }, // no .turn!
    { key: 'seq:6', kind: 'user', seq: 6, text: '第三轮开放末尾问题' }, // no .turn!
    { key: 'seq:7', kind: 'assistant', turn: 3, seq: 7, blocks: [{ type: 'text', text: '第三轮回复' }] },
    { key: 'seq:8', kind: 'user', seq: 8, text: '最新待回复问题' }, // no .turn, unanswered
    { key: 'pend:1', kind: 'pending', text: '排队中的消息' },
  ]
  const realExpanded = decorateRowsWithPhaseChapters({
    rows: realRows,
    phases,
    collapsedPhaseIds: new Set(),
    phaseChaptersEnabled: true,
  })
  assert.deepEqual(
    realExpanded.map((r) => r.key),
    [
      'phase-header:ph-1',
      'seq:1',
      'tp:1',
      'seq:2',
      'seq:3',
      'tp:2',
      'seq:4',
      'seq:5',
      'phase-footer:ph-1',
      'phase-seam:ph-1:2',
      'seq:6',
      'seq:7',
      'seq:8',
      'pend:1',
    ],
    'untagged user/notice rows must stay in exact chronological order inside their chapter',
  )
  assert.equal(realExpanded[1].phaseFrame && realExpanded[1].phaseFrame.phaseId, 'ph-1')
  assert.equal(realExpanded[4].phaseFrame && realExpanded[4].phaseFrame.phaseId, 'ph-1')
  assert.equal(realExpanded[7].phaseFrame && realExpanded[7].phaseFrame.phaseId, 'ph-1')
  assert.equal(Boolean(realExpanded[10].phaseFrame), false, 'open-tail user row must remain unframed')
  assert.equal(Boolean(realExpanded[12].phaseFrame), false, 'unanswered user row must remain unframed')
  assert.equal(Boolean(realExpanded[13].phaseFrame), false, 'pending row must remain unframed')

  const realCollapsed = decorateRowsWithPhaseChapters({
    rows: realRows,
    phases,
    collapsedPhaseIds: new Set(['ph-1']),
    phaseChaptersEnabled: true,
  })
  assert.deepEqual(
    realCollapsed.map((r) => r.key),
    ['phase-collapsed:ph-1', 'phase-seam:ph-1:2', 'seq:6', 'seq:7', 'seq:8', 'pend:1'],
    'collapsing a chapter must hide all its untagged user/notice rows with zero leaked bubbles',
  )
}

// ---------------------------------------------------------------------------
// Case 2: rows-view.js PhaseCutActionButton strictly BEFORE Sidechat/Copy (no bottom toggle-compact)
// ---------------------------------------------------------------------------
{
  const React = makeReactStub()
  const rowsView = createRowsView({
    h,
    React,
    rpc: async () => ({ available: false }),
    renderMarkdown: (txt) => txt,
  })

  // 2a. TurnTailRow with phaseChaptersEnabled=true -> phase-cut before sidechat & copy, toggle-compact removed
  const tailElOn = renderTree(
    h(rowsView.TurnTailRow, {
      row: { key: 'tail-3', kind: 'turn-tail', turn: 3, seq: 6, text: '回复正文内容', forkSeq: 6 },
      sessionId: 's1',
      cwd: 'd:/workspace',
      phaseChaptersEnabled: true,
      isPhaseCut: false,
      onPhaseCut: () => {},
      onPhaseUncut: () => {},
      onToggleCompact: () => {},
      onSidechat: () => {},
      onFork: () => {},
    }),
  )
  const tailActionsOn = collectActionOrder(tailElOn)
  const cutIdx = tailActionsOn.indexOf('phase-cut')
  const sidechatIdx = tailActionsOn.indexOf('sidechat')
  assert.ok(cutIdx >= 0, 'TurnTailRow must render phase-cut when enabled')
  assert.equal(tailActionsOn.includes('toggle-compact'), false, 'TurnTailRow must not render bottom toggle-compact')
  assert.ok(
    sidechatIdx >= 0 && cutIdx < sidechatIdx,
    `phase-cut (${cutIdx}) must appear before sidechat (${sidechatIdx})`,
  )

  // 2b. TurnTailRow at existing cut boundary -> phase-uncut before copy
  const tailElUncut = renderTree(
    h(rowsView.TurnTailRow, {
      row: { key: 'tail-2', kind: 'turn-tail', turn: 2, seq: 4, text: '回复正文内容', forkSeq: 4 },
      sessionId: 's1',
      cwd: 'd:/workspace',
      phaseChaptersEnabled: true,
      isPhaseCut: true,
      onPhaseCut: () => {},
      onPhaseUncut: () => {},
      onToggleCompact: () => {},
    }),
  )
  const tailActionsUncut = collectActionOrder(tailElUncut)
  assert.ok(tailActionsUncut.indexOf('phase-uncut') >= 0)
  assert.ok(tailActionsUncut.indexOf('phase-uncut') < tailActionsUncut.indexOf('copy'))

  // 2c. TurnTailRow with phaseChaptersEnabled=false -> ZERO phase-cut / phase-uncut buttons
  const tailElOff = renderTree(
    h(rowsView.TurnTailRow, {
      row: { key: 'tail-3', kind: 'turn-tail', turn: 3, seq: 6, text: '回复正文内容', forkSeq: 6 },
      sessionId: 's1',
      cwd: 'd:/workspace',
      phaseChaptersEnabled: false,
      isPhaseCut: false,
      onPhaseCut: () => {},
      onPhaseUncut: () => {},
      onToggleCompact: () => {},
    }),
  )
  const tailActionsOff = collectActionOrder(tailElOff)
  assert.equal(tailActionsOff.includes('phase-cut'), false)
  assert.equal(tailActionsOff.includes('phase-uncut'), false)

  // 2d. Single-row Assistant ConversationRow -> phase-cut strictly before copy when enabled, absent when off
  const assistantRow = {
    key: 'a3',
    kind: 'assistant',
    turn: 3,
    seq: 6,
    blocks: [{ type: 'text', text: '单条助手回复正文' }],
  }
  const singleOn = renderTree(
    h(rowsView.ConversationRow, {
      row: assistantRow,
      sessionId: 's1',
      cwd: 'd:/workspace',
      showMeta: true,
      phaseChaptersEnabled: true,
      isPhaseCut: false,
      onPhaseCut: () => {},
      onPhaseUncut: () => {},
      onToggleCompact: () => {},
    }),
  )
  const singleActionsOn = collectActionOrder(singleOn)
  assert.ok(singleActionsOn.indexOf('phase-cut') >= 0)
  assert.equal(singleActionsOn.includes('toggle-compact'), false)
  assert.ok(singleActionsOn.indexOf('phase-cut') < singleActionsOn.indexOf('copy'))

  const singleOff = renderTree(
    h(rowsView.ConversationRow, {
      row: assistantRow,
      sessionId: 's1',
      cwd: 'd:/workspace',
      showMeta: true,
      phaseChaptersEnabled: false,
      isPhaseCut: false,
      onPhaseCut: () => {},
      onPhaseUncut: () => {},
      onToggleCompact: () => {},
    }),
  )
  const singleActionsOff = collectActionOrder(singleOff)
  assert.equal(singleActionsOff.includes('phase-cut'), false)
  assert.equal(singleActionsOff.includes('phase-uncut'), false)
}

// ---------------------------------------------------------------------------
// Case 3: Waterfall quick-cut / unsplit open-tail parity
// ---------------------------------------------------------------------------
{
  const turns = [
    { turn: 1, seq: 2 },
    { turn: 2, seq: 4 },
    { turn: 3, seq: 6 },
    { turn: 4, seq: 8 },
    { turn: 5, seq: 10 },
  ]
  const phases = [
    {
      phaseId: 'ph-1',
      phaseType: 'debug',
      title18: '阶段一',
      startTurn: 1,
      endTurn: 2,
      startSeq: 1,
      endSeq: 4,
      loaded: true,
    },
  ]

  // 3a. Cut mid-ongoing (#3 out of #3-#5) -> creates ONLY 1 affected closed phase (#3-#3), leaves #4-#5 ongoing
  const cutOngoing = planWaterfallPhaseAction({ phases, turns, action: 'cut', turn: 3 })
  assert.equal(cutOngoing.kind, 'confirm')
  assert.equal(cutOngoing.affectedPhases.length, 1)
  assert.equal(cutOngoing.affectedPhases[0].startTurn, 3)
  assert.equal(cutOngoing.affectedPhases[0].endTurn, 3)

  // 3b. Uncut last closed boundary (#2) -> immediate release back to ongoing (0 Token, no confirm, no rejection)
  const uncutLast = planWaterfallPhaseAction({ phases, turns, action: 'uncut', turn: 2 })
  assert.equal(uncutLast.kind, 'release-immediate')
  assert.equal(uncutLast.draft.phases.length, 0)

  // 3c. Cut inside closed chapter (#1 out of #1-#2) -> 2 affected closed phases (2 title inputs)
  const cutClosed = planWaterfallPhaseAction({ phases, turns, action: 'cut', turn: 1 })
  assert.equal(cutClosed.kind, 'confirm')
  assert.equal(cutClosed.affectedPhases.length, 2)

  // 3d. Uncut non-last boundary -> merge 2 closed chapters into 1 affected closed phase (1 title input)
  const twoPhases = [
    {
      phaseId: 'ph-1',
      phaseType: 'design',
      title18: '阶段一',
      startTurn: 1,
      endTurn: 2,
      startSeq: 1,
      endSeq: 4,
      loaded: true,
    },
    {
      phaseId: 'ph-2',
      phaseType: 'implement',
      title18: '阶段二',
      startTurn: 3,
      endTurn: 4,
      startSeq: 5,
      endSeq: 8,
      loaded: true,
    },
  ]
  const mergeMid = planWaterfallPhaseAction({ phases: twoPhases, turns, action: 'uncut', turn: 2 })
  assert.equal(mergeMid.kind, 'confirm')
  assert.equal(mergeMid.affectedPhases.length, 1)
  assert.equal(mergeMid.affectedPhases[0].startTurn, 1)
  assert.equal(mergeMid.affectedPhases[0].endTurn, 4)
}

// ---------------------------------------------------------------------------
// Case 4: Style redline check (no backdrop-filter on phase/timeline cards; flex:0 0 auto present)
// ---------------------------------------------------------------------------
{
  const aiCss = fs.readFileSync(path.join(PKG_ROOT, 'src/ui/styles/ai.js'), 'utf8')
  const lightCss = fs.readFileSync(path.join(PKG_ROOT, 'src/ui/styles-light.js'), 'utf8')
  const overlaysCss = fs.readFileSync(path.join(PKG_ROOT, 'src/ui/styles-overlays.js'), 'utf8')
  assert.ok(aiCss.includes('.fm-phase-cap'), 'ai.js must define .fm-phase-cap styles')
  assert.ok(aiCss.includes('.fm-phase-seam'), 'ai.js must define .fm-phase-seam styles')
  assert.ok(overlaysCss.includes('.fm-tl-chapter'), 'styles-overlays.js must define .fm-tl-chapter styles')
  assert.ok(
    aiCss.includes('.fm-phase-btn'),
    'ai.js must define .fm-phase-btn (never colliding with traffic-light .fm-tl-btn)',
  )
  assert.equal(
    aiCss.includes('.fm-tl-btn'),
    false,
    'ai.js must NEVER style .fm-tl-btn (reserved for macOS window traffic lights)',
  )
  assert.equal(
    overlaysCss.includes('.fm-tl-btn'),
    false,
    'styles-overlays.js must NEVER style .fm-tl-btn (reserved for macOS window traffic lights)',
  )
  assert.ok(overlaysCss.includes('.fm-tl-recap-card'), 'styles-overlays.js must style .fm-tl-recap-card')
  assert.ok(aiCss.includes('.fm-phase-sticky-bar'), 'ai.js must style .fm-phase-sticky-bar')
  assert.ok(aiCss.includes('.fm-phase-endcap'), 'ai.js must style .fm-phase-endcap')
  assert.ok(aiCss.includes('.is-bar-right'), 'ai.js must style left/right alternating color bars')
  for (const rel of ['src/ai/timeline-view.js', 'src/ai/rows-view.js', 'src/ai/unit-view.js']) {
    const src = fs.readFileSync(path.join(PKG_ROOT, rel), 'utf8')
    assert.equal(src.includes('fm-tl-btn'), false, `${rel} must use fm-phase-btn instead of colliding fm-tl-btn`)
  }
  const lightCollisionLines = lightCss
    .split(/\r?\n/)
    .filter((l) => l.includes('.fm-tl-btn') && !l.includes('.fm-traffic-lights'))
  assert.equal(lightCollisionLines.length, 0, 'styles-light.js must not override .fm-tl-btn outside .fm-traffic-lights')
  assert.ok(
    /flex\s*:\s*0\s+0\s+auto/.test(aiCss),
    'ai.js must enforce flex: 0 0 auto inside vertical scroll containers',
  )
  assert.ok(
    lightCss.includes('--fm-ph-design-fg') || lightCss.includes('.fm-phase-cap'),
    'styles-light.js must define light phase palette',
  )

  for (const [label, src] of [
    ['ai.js', aiCss],
    ['styles-light.js', lightCss],
    ['styles-overlays.js', overlaysCss],
  ]) {
    const lines = src.split(/\r?\n/)
    for (const line of lines) {
      const trimmed = line.trim()
      if (trimmed.startsWith('//')) continue
      if (
        (trimmed.includes('.fm-phase-') || trimmed.includes('.fm-tl-chapter') || trimmed.includes('.fm-ed-')) &&
        /backdrop-filter/i.test(trimmed)
      ) {
        assert.fail(`${label} violates pitfalls.md #24 (backdrop-filter on phase/timeline rule): ${trimmed}`)
      }
    }
  }

  // Rationale popover & context menu CSS present in both dark and light styles
  assert.ok(overlaysCss.includes('.fm-phase-ctx-menu') && overlaysCss.includes('.fm-phase-rationale-pop'))
  assert.ok(lightCss.includes('.fm-phase-ctx-menu') && lightCss.includes('.fm-phase-rationale-pop'))

  // Apple HIG parity guards: compact border-box ordinal pill, semantic turn highlights,
  // unclipped edit FLIP blocks, semantic Waterfall applePulse, and reduced-motion-safe FLIP wiring.
  const ordRule = overlaysCss.match(/\.fm-phase-ord\{[^}]*\}/)
  assert.ok(
    ordRule && ordRule[0].includes('box-sizing:border-box') && ordRule[0].includes('min-width:22px'),
    '.fm-phase-ord must use box-sizing:border-box with compact 22px width',
  )
  const pillRule = aiCss.match(/\.fm-ph-pill,\.fm-ph-meta-tag\{[^}]*\}/)
  assert.ok(pillRule && pillRule[0].includes('box-sizing:border-box'), '.fm-ph-pill must use box-sizing:border-box')
  const edBlockRule = overlaysCss.match(/\.fm-ed-block\{[^}]*\}/)
  assert.ok(
    edBlockRule && edBlockRule[0].includes('overflow:visible'),
    '.fm-ed-block must use overflow:visible so FLIP turn rows glide cleanly across borders',
  )
  assert.ok(
    aiCss.includes('@keyframes fm-phase-pulse') && aiCss.includes('@keyframes fm-phase-head-pulse'),
    'ai.js must define Apple semantic applePulse keyframes for waterfall chapters',
  )
  assert.ok(
    overlaysCss.includes('.fm-tl-chapter .fm-ai-timeline-turn,.fm-ed-block .fm-ai-timeline-turn') &&
      overlaysCss.includes('var(--fm-ph-fg'),
    'styles-overlays.js must color chapter/editor turn numbers with semantic --fm-ph-fg',
  )
  assert.ok(
    overlaysCss.includes('.fm-tl-chapter .fm-ai-timeline-item:hover') && overlaysCss.includes('var(--fm-ph-bd'),
    'styles-overlays.js must highlight hovered timeline turn items with semantic --fm-ph-bd',
  )
  assert.ok(
    lightCss.includes('.fm-tl-chapter .fm-ai-timeline-item:hover') &&
      lightCss.includes('.fm-phase-ctx-item:hover{background:#007aff;color:#ffffff}'),
    'styles-light.js must align semantic turn hover & native macOS blue context menu highlight',
  )
}

// ---------------------------------------------------------------------------
// Case 5 (v2): Right-click rationale hooks on header/collapsed/seam + composer PhaseIncrementalButton
// ---------------------------------------------------------------------------
{
  const React = makeReactStub()
  const rowsView = createRowsView({
    h,
    React,
    rpc: async () => ({ available: false }),
    renderMarkdown: (txt) => txt,
  })
  const samplePhase = {
    phaseId: 'ph-v2',
    ordinal: 1,
    startTurn: 1,
    endTurn: 3,
    startSeq: 10,
    endSeq: 30,
    phaseType: 'design',
    title18: '高精度方案定稿',
    rationale: {
      source: 'agent',
      cutSummary: '第 4 轮转入编码实现',
      confidence: 'high',
      clues: [{ turn: 4, kind: 'topic_shift', detail: '用户开始编写代码' }],
      inspectedTurns: [3],
    },
  }
  const ctxHits = []
  const onPhaseContextMenu = (detail) => ctxHits.push(detail)

  const headerTree = renderTree(
    h(rowsView.ConversationRow, {
      row: { kind: 'phase-header', key: 'phase-header:ph-v2', phase: samplePhase },
      onPhaseContextMenu,
    }),
  )
  headerTree.props.onContextMenu({ preventDefault() {}, stopPropagation() {}, clientX: 100, clientY: 120 })

  const collapsedTree = renderTree(
    h(rowsView.ConversationRow, {
      row: {
        kind: 'phase-collapsed',
        key: 'phase-collapsed:ph-v2',
        phase: samplePhase,
        turnCount: 3,
        recap200: '概括',
      },
      onPhaseContextMenu,
    }),
  )
  collapsedTree.props.onContextMenu({ preventDefault() {}, stopPropagation() {}, clientX: 110, clientY: 130 })

  const seamTree = renderTree(
    h(rowsView.ConversationRow, {
      row: { kind: 'phase-seam', key: 'phase-seam:ph-v2:3', phase: samplePhase, phaseType: 'design', cutAfterTurn: 3 },
      onPhaseContextMenu,
    }),
  )
  seamTree.props.onContextMenu({ preventDefault() {}, stopPropagation() {}, clientX: 120, clientY: 140 })

  assert.equal(ctxHits.length, 3, 'header, collapsed card, and seam must all trigger onPhaseContextMenu')
  assert.equal(ctxHits[2].phase.phaseId, 'ph-v2')

  // Composer PhaseIncrementalButton left of SidechatEntryButton
  const { createSidechatEntryButton } = await import('../src/ai/sidechat-entry.js')
  let startedInc = 0
  const { PhaseIncrementalButton } = createSidechatEntryButton({ h, React })
  const incBtn = renderTree(
    h(PhaseIncrementalButton, {
      activeSessionId: 's-inc',
      workspaceId: 'w1',
      enabled: true,
      phaseClient: {
        subscribe: () => () => {},
        getSessionState: () => ({ organizeJob: null }),
        startIncrementalCheck: async () => {
          startedInc += 1
          return { ok: true }
        },
        cancelOrganize: async () => ({ ok: true }),
      },
    }),
  )
  assert.equal(incBtn.props['data-phase-inc-entry'], '1')
  incBtn.props.onClick({ stopPropagation() {} })
  assert.equal(startedInc, 1, 'clicking composer incremental button must invoke startIncrementalCheck')
}

// ---------------------------------------------------------------------------
// Case 6: Consecutive same-type chapter parity (isAlt), ordinal seams & 1-click actions
// ---------------------------------------------------------------------------
{
  const multiRows = [
    { key: 'u1', kind: 'user', turn: 1, seq: 1, text: '实现 A' },
    { key: 'a1', kind: 'assistant', turn: 1, seq: 2, blocks: [{ type: 'text', text: '完成 A' }] },
    { key: 'u2', kind: 'user', turn: 2, seq: 3, text: '实现 B' },
    { key: 'a2', kind: 'assistant', turn: 2, seq: 4, blocks: [{ type: 'text', text: '完成 B' }] },
    { key: 'u3', kind: 'user', turn: 3, seq: 5, text: '实现 C' },
    { key: 'a3', kind: 'assistant', turn: 3, seq: 6, blocks: [{ type: 'text', text: '完成 C' }] },
    { key: 'u4', kind: 'user', turn: 4, seq: 7, text: '调研 D' },
    { key: 'a4', kind: 'assistant', turn: 4, seq: 8, blocks: [{ type: 'text', text: '完成 D' }] },
  ]
  const multiPhases = [
    {
      phaseId: 'p1',
      ordinal: 1,
      phaseType: 'implement',
      title18: '实现一',
      startTurn: 1,
      endTurn: 1,
      startSeq: 1,
      endSeq: 2,
    },
    {
      phaseId: 'p2',
      ordinal: 2,
      phaseType: 'implement',
      title18: '实现二',
      startTurn: 2,
      endTurn: 2,
      startSeq: 3,
      endSeq: 4,
    },
    {
      phaseId: 'p3',
      ordinal: 3,
      phaseType: 'implement',
      title18: '实现三',
      startTurn: 3,
      endTurn: 3,
      startSeq: 5,
      endSeq: 6,
    },
    {
      phaseId: 'p4',
      ordinal: 4,
      phaseType: 'research',
      title18: '调研四',
      startTurn: 4,
      endTurn: 4,
      startSeq: 7,
      endSeq: 8,
    },
  ]
  const out = decorateRowsWithPhaseChapters({
    rows: multiRows,
    phases: multiPhases,
    collapsedPhaseIds: new Set(['p3']),
    phaseChaptersEnabled: true,
  })
  const h1 = out.find((r) => r.key === 'phase-header:p1')
  const h2 = out.find((r) => r.key === 'phase-header:p2')
  const c3 = out.find((r) => r.key === 'phase-collapsed:p3')
  const h4 = out.find((r) => r.key === 'phase-header:p4')
  const u2 = out.find((r) => r.key === 'u2')
  const seam1 = out.find((r) => r.key === 'phase-seam:p1:1')
  assert.equal(h1.isAlt, false)
  assert.equal(h2.isAlt, true, '2nd consecutive same-type chapter must alternate isAlt=true')
  assert.equal(u2.phaseFrame && u2.phaseFrame.isAlt, true, 'body rows must inherit chapter isAlt')
  assert.equal(c3.isAlt, false, '3rd consecutive same-type chapter must alternate back to isAlt=false')
  assert.equal(h4.isAlt, false, 'different phaseType must reset parity to isAlt=false')
  assert.equal(seam1.ordinal, 1)
  assert.equal(seam1.nextOrdinal, 2)

  // Waterfall Apple HIG minimalism: header has title -> dotless pill + hover (i), zero range/fold buttons;
  // footer is pure 14px rounded endcap; collapsed card uses clickable "共 N 轮" strip & is-bar-right parity.
  const React = makeReactStub()
  const rowsView = createRowsView({
    h,
    React,
    rpc: async () => ({ available: false }),
    renderMarkdown: (txt) => txt,
  })
  let toggled = 0
  let rationales = 0
  const headerTree = renderTree(
    h(rowsView.ConversationRow, {
      row: { kind: 'phase-header', key: 'phase-header:p2', phase: multiPhases[1], ordinal: 2, isAlt: true },
      onTogglePhaseCollapse: () => {
        toggled += 1
      },
      onShowPhaseRationale: () => {
        rationales += 1
      },
    }),
  )
  const headerJson = JSON.stringify(headerTree)
  const titleGroup = findAll(headerTree, (n) =>
    String((n.props && n.props.className) || '').includes('fm-ph-title-group'),
  )[0]
  assert.ok(titleGroup && titleGroup.children.length >= 2, 'header must render title group with title + pill')
  assert.ok(JSON.stringify(titleGroup.children[0]).includes('实现二'), 'chapter title must come first')
  assert.ok(
    String((titleGroup.children[1].props && titleGroup.children[1].props.className) || '').includes('fm-ph-pill') &&
      JSON.stringify(titleGroup.children[1]).includes('"实现"'),
    'semantic pill must immediately follow chapter title',
  )
  assert.equal(headerJson.includes('fm-ph-pill-dot'), false, 'semantic pill must not include color dot')
  const headerButtons = findAll(headerTree, (n) => n.type === 'button')
  assert.equal(
    headerButtons.length,
    1,
    'header must only have the hover (i) rationale button (no redundant 收起 button)',
  )
  assert.equal(headerButtons[0].props['data-phase-action'], 'rationale')
  assert.equal(headerJson.includes('#2'), false, 'waterfall header must omit turn range')
  const ratBtn = findAll(headerTree, (n) => n.props && n.props['data-phase-action'] === 'rationale')[0]
  assert.ok(ratBtn, 'header must expose hover-reveal 1-click rationale icon button')
  ratBtn.props.onClick({ stopPropagation() {}, clientX: 50, clientY: 60 })
  assert.equal(rationales, 1)
  assert.equal(toggled, 0)

  const footerTree = renderTree(
    h(rowsView.ConversationRow, {
      row: { kind: 'phase-footer', key: 'phase-footer:p2', phase: multiPhases[1], ordinal: 2, isAlt: true },
    }),
  )
  assert.ok(String(footerTree.props.className || '').includes('fm-phase-endcap'), 'footer must be pure 14px endcap')
  assert.equal(footerTree.children.length, 0, 'expanded footer must not repeat chapter title or buttons')

  const collapsedTree = renderTree(
    h(rowsView.ConversationRow, {
      row: {
        kind: 'phase-collapsed',
        key: 'phase-collapsed:p2',
        phase: multiPhases[1],
        ordinal: 2,
        isAlt: true,
        turnCount: 3,
        recap200: '阶段概括',
      },
      onTogglePhaseCollapse: () => {
        toggled += 1
      },
    }),
  )
  const colJson = JSON.stringify(collapsedTree)
  assert.ok(String(collapsedTree.props.className || '').includes('is-bar-right'), 'isAlt card must place bar on right')
  assert.ok(colJson.includes('共 3 轮'), 'collapsed footer strip must read 共 N 轮')
  assert.equal(colJson.includes('展开全部'), false, 'collapsed footer must omit 展开全部 button')
  const expandStrip = findAll(collapsedTree, (n) => n.props && n.props['data-phase-action'] === 'expand-all')[0]
  assert.ok(expandStrip, 'collapsed 共 N 轮 strip must be directly clickable to expand')
  expandStrip.props.onClick({ stopPropagation() {} })
  assert.equal(toggled, 1)
}

// ---------------------------------------------------------------------------
// Case 7: Stable rowHandlers expose phase rationale/ctx callbacks & PhaseOverlayHost canvas clamping
// ---------------------------------------------------------------------------
{
  const { createStableRowHandlers } = await import('../src/ai/row-memo.js')
  const calls = []
  const stable = createStableRowHandlers(() => ({
    onShowPhaseRationale: (p) => calls.push(['rat', p]),
    onPhaseContextMenu: (p) => calls.push(['ctx', p]),
    onJumpToPhaseHeader: (p) => calls.push(['jump', p]),
    onTogglePhaseCollapse: (id, opts) => calls.push(['toggle', id, opts]),
  }))
  assert.equal(typeof stable.onShowPhaseRationale, 'function', 'stable rowHandlers must expose onShowPhaseRationale')
  assert.equal(typeof stable.onPhaseContextMenu, 'function', 'stable rowHandlers must expose onPhaseContextMenu')
  assert.equal(typeof stable.onJumpToPhaseHeader, 'function', 'stable rowHandlers must expose onJumpToPhaseHeader')
  stable.onShowPhaseRationale({ phase: { phaseId: 'p1' } })
  stable.onPhaseContextMenu({ phase: { phaseId: 'p1' } })
  stable.onJumpToPhaseHeader({ phaseId: 'p1' })
  stable.onTogglePhaseCollapse('p1', { source: 'header' })
  assert.equal(calls.length, 4)
  assert.deepEqual(calls[3], ['toggle', 'p1', { source: 'header' }])

  const { computeAnchoredPopoverPlacement, createPhaseOverlayHost } = await import('../src/ai/phase-overlay.js')
  const bounds = { left: 40, top: 32, right: 940, bottom: 640 }
  // Near bottom-right edge of canvas: must flip ABOVE anchorRect and clamp right edge strictly inside bounds.
  const flipped = computeAnchoredPopoverPlacement({
    anchorRect: { left: 900, right: 922, top: 590, bottom: 612 },
    rawX: 700,
    rawY: 618,
    width: 364,
    height: 260,
    bounds,
    margin: 10,
  })
  assert.ok(flipped.left >= bounds.left + 10 && flipped.left + 364 <= bounds.right - 10, 'clamped inside X bounds')
  assert.ok(flipped.top >= bounds.top + 10 && flipped.top + 260 <= 590, 'flips cleanly above bottom anchor')

  // Near top-left edge: stays below anchorRect and clamps left edge inside bounds.
  const below = computeAnchoredPopoverPlacement({
    anchorRect: { left: 50, right: 72, top: 48, bottom: 70 },
    rawX: 50,
    rawY: 76,
    width: 364,
    height: 220,
    bounds,
    margin: 10,
  })
  assert.equal(below.left, bounds.left + 10)
  assert.equal(below.top, 76)

  // Very short canvas: maxHeight is bounded strictly inside available space so body scrolls instead of overflowing.
  const tight = computeAnchoredPopoverPlacement({
    anchorRect: { left: 500, right: 522, top: 180, bottom: 202 },
    rawX: 500,
    rawY: 208,
    width: 364,
    height: 360,
    bounds: { left: 0, top: 32, right: 800, bottom: 320 },
    margin: 10,
  })
  assert.ok(tight.top >= 42 && tight.top + tight.maxHeight <= 310, 'tight canvas must never overflow bottom')

  const React = makeReactStub()
  const { PhaseOverlayHost } = createPhaseOverlayHost({ h, React })
  let jumped = 0
  let closed = 0
  const popTree = renderTree(
    h(PhaseOverlayHost, {
      overlay: {
        kind: 'rationale',
        phase: {
          phaseId: 'p1',
          ordinal: 2,
          title18: '阶段一',
          startTurn: 1,
          endTurn: 3,
          rationale: {
            confidence: 'high',
            cutSummary: '测试依据',
            clues: [{ kind: 'topic_shift', turn: 2, detail: '切换主题' }],
          },
        },
        x: 400,
        y: 200,
        onJumpTurn: (tn) => {
          jumped = tn
        },
      },
      onClose: () => {
        closed += 1
      },
    }),
  )
  assert.equal(popTree.props['data-phase-rationale-pop'], '1')
  assert.ok(
    findAll(popTree, (n) => String((n.props && n.props.className) || '').includes('fm-phase-ord')).length === 1,
    'rationale header must display compact ordinal pill',
  )
  assert.ok(
    findAll(popTree, (n) => String((n.props && n.props.className) || '').includes('fm-rat-close')).length === 1,
    'rationale header must use borderless Apple close button',
  )
  const turnBtn = findAll(popTree, (n) => n.props && n.props['data-rationale-jump-turn'] === '2')[0]
  assert.ok(turnBtn)
  turnBtn.props.onClick()
  assert.equal(jumped, 2)
  assert.equal(closed, 1)

  // Waterfall context menu exposes 3rd item 全部折叠章节 / 全部展开章节; Timeline context menu omits it.
  let toggledAll = 0
  const wfCtxTree = renderTree(
    h(PhaseOverlayHost, {
      overlay: {
        kind: 'ctx',
        phase: { phaseId: 'p1', title18: '阶段一', startTurn: 1, endTurn: 3 },
        x: 120,
        y: 120,
        isExpanded: true,
        allCollapsed: false,
        onToggleExpand: () => {},
        onToggleAllPhases: () => {
          toggledAll += 1
        },
      },
      onClose: () => {},
    }),
  )
  const toggleAllCtx = findAll(wfCtxTree, (n) => n.props && n.props['data-phase-ctx'] === 'toggle-all')[0]
  assert.ok(toggleAllCtx && JSON.stringify(toggleAllCtx).includes('全部折叠章节'))
  toggleAllCtx.props.onClick()
  assert.equal(toggledAll, 1)

  const tlCtxTree = renderTree(
    h(PhaseOverlayHost, {
      overlay: {
        kind: 'ctx',
        phase: { phaseId: 'p1', title18: '阶段一', startTurn: 1, endTurn: 3 },
        x: 120,
        y: 120,
        isExpanded: true,
        onToggleExpand: () => {},
        onToggleAllPhases: null,
      },
      onClose: () => {},
    }),
  )
  assert.equal(
    findAll(tlCtxTree, (n) => n.props && n.props['data-phase-ctx'] === 'toggle-all').length,
    0,
    'timeline ctx menu must remain 2 items without toggle-all',
  )
}

// ---------------------------------------------------------------------------
// Case 8: Waterfall toggle-all-phases topbar wiring & background loadEarlier contract
// ---------------------------------------------------------------------------
{
  const unitSrc = fs.readFileSync(path.join(PKG_ROOT, 'src/ai/unit-view.js'), 'utf8')
  const phaseCtrlSrc = fs.readFileSync(path.join(PKG_ROOT, 'src/ai/phase-unit-controller.js'), 'utf8')
  const saSrc = fs.readFileSync(path.join(PKG_ROOT, 'src/ai/session-actions.js'), 'utf8')
  assert.ok(
    unitSrc.includes("data-ai-action': 'toggle-all-phases'"),
    'unit-view must render toggle-all-phases icon btn',
  )
  assert.ok(unitSrc.includes('allCollapsed:'), 'unit-view must track session-scoped allCollapsed mode')
  assert.equal(
    /setCollapsedPhasesState\([^)]*\bids\s*:/.test(unitSrc) || /prev\.ids\b/.test(unitSrc),
    false,
    'unit-view must never use legacy collapsedPhasesState.ids schema',
  )
  assert.ok(
    phaseCtrlSrc.includes('TIMELINE_AUTO_SYNC_MAX_PAGES'),
    'phase-unit-controller must guard timeline auto-sync with page cap',
  )
  assert.ok(
    phaseCtrlSrc.includes('captureWaterfallPhaseFlip'),
    'phase-unit-controller must wire Waterfall expand/structural FLIP reflow',
  )
  assert.ok(unitSrc.includes("'data-phase-owner'"), 'unit-view must tag phase body/footer vitems for expand reveal')
  assert.ok(saSrc.includes('opts && opts.background === true'), 'loadEarlier must support background option')
  assert.ok(saSrc.includes('loadEarlierInflight'), 'loadEarlier must coalesce concurrent calls per window')
}

// ---------------------------------------------------------------------------
// Case 9: PhaseCollapsedRow shows commits-only (+ chapter commit-range chip) without cumulative file list
// ---------------------------------------------------------------------------
{
  const React = makeReactStub()
  const rowsView = createRowsView({
    h,
    React,
    rpc: async () => ({}),
    renderMarkdown: (text) => h('p', null, text),
  })
  const commitClicks = []
  const colWithCommits = renderTree(
    h(rowsView.ConversationRow, {
      row: {
        kind: 'phase-collapsed',
        key: 'phase-collapsed:p-commits',
        phase: { phaseId: 'p-commits', ordinal: 1, phaseType: 'implement', title18: '提交汇总测试' },
        ordinal: 1,
        turnCount: 4,
        endSeq: 50,
        endTurn: 4,
        recap200: '完成重构与测试',
        changedFiles: [{ path: 'src/a.js', display: 'src/a.js', added: 152, deleted: 57 }],
        commits: [
          { sha: '7a3337c111111', shortSha: '7a3337c', subject: 'docs: standard' },
          { sha: '42b5639222222', shortSha: '42b5639', subject: 'docs: coverage' },
        ],
      },
      sessionId: 's-c',
      cwd: 'D:\\workspace',
      onPreviewCommitDiff: (payload) => commitClicks.push(payload),
    }),
  )
  const colStr = JSON.stringify(colWithCommits)
  assert.equal(colStr.includes('本章改动'), false, 'collapsed chapter card must not render cumulative file list')
  assert.ok(colStr.includes('fm-changed-commits-only'), 'collapsed chapter commits must render in commits-only box')
  const rangeChip = findAll(colWithCommits, (n) => n.props && n.props['data-phase-commit-range'] === '1')[0]
  assert.ok(rangeChip, 'multi-commit chapter must render chapter commit-range summary chip')
  assert.ok(JSON.stringify(rangeChip).includes('本章汇总 2 次提交'))
  rangeChip.props.onClick({ stopPropagation() {} })
  assert.equal(commitClicks.length, 1)
  assert.equal(commitClicks[0].fromCommit, '7a3337c111111')
  assert.equal(commitClicks[0].toCommit, '42b5639222222')
  assert.equal(commitClicks[0].commit, '42b5639222222')

  // Single commit chapter: no synthetic range chip, direct single commit chip only.
  const singleCommit = renderTree(
    h(rowsView.ConversationRow, {
      row: {
        kind: 'phase-collapsed',
        key: 'phase-collapsed:p-one',
        phase: { phaseId: 'p-one', ordinal: 2, phaseType: 'polish', title18: '单提交' },
        ordinal: 2,
        turnCount: 1,
        commits: [{ sha: '7a3337c111111', shortSha: '7a3337c', subject: 'only one' }],
      },
      onPreviewCommitDiff: () => {},
    }),
  )
  assert.equal(findAll(singleCommit, (n) => n.props && n.props['data-phase-commit-range'] === '1').length, 0)
  assert.equal(findAll(singleCommit, (n) => n.props && n.props['data-commit-sha'] === '7a3337c').length, 1)
}

// ---------------------------------------------------------------------------
// Case 10: Waterfall collapsed chapter turnCount excludes steer/subagent/job turns
// ---------------------------------------------------------------------------
{
  const phases = [
    {
      phaseId: 'p-1',
      ordinal: 1,
      phaseType: 'implement',
      title18: '主轮对齐',
      startTurn: 1,
      endTurn: 4,
      startSeq: 10,
      endSeq: 49,
    },
    {
      phaseId: 'p-0',
      ordinal: 2,
      phaseType: 'debug',
      title18: '纯插话',
      startTurn: 5,
      endTurn: 6,
      startSeq: 50,
      endSeq: 69,
    },
  ]
  const turns = [
    { turn: 1, seq: 10, displayBadgeKind: 'turn', displayTurn: 1 },
    { turn: 2, seq: 20, displayBadgeKind: 'steer', displayTurn: 0 },
    { turn: 3, seq: 30, displayBadgeKind: 'subagent', displayTurn: 0 },
    { turn: 4, seq: 40, displayBadgeKind: 'job', displayTurn: 0 },
    { turn: 5, seq: 50, displayBadgeKind: 'steer', displayTurn: 0 },
    { turn: 6, seq: 60, displayBadgeKind: 'subagent', displayTurn: 0 },
  ]
  const rows = [
    { kind: 'user', key: 'u1', seq: 10, turn: 1, text: '主问题' },
    { kind: 'user', key: 'u2', seq: 20, turn: 2, text: '插话' },
    { kind: 'turn-trigger', key: 'u3', seq: 30, turn: 3, text: '子智能体' },
    { kind: 'turn-trigger', key: 'u4', seq: 40, turn: 4, text: '后台任务' },
    { kind: 'user', key: 'u5', seq: 50, turn: 5, text: '纯插话' },
    { kind: 'turn-trigger', key: 'u6', seq: 60, turn: 6, text: '纯子智能体' },
  ]
  const decorated = decorateRowsWithPhaseChapters({
    rows,
    phases,
    turns,
    collapsedPhaseIds: new Set(['p-1', 'p-0']),
    phaseChaptersEnabled: true,
  })
  const colMain = decorated.find((r) => r.key === 'phase-collapsed:p-1')
  const colZero = decorated.find((r) => r.key === 'phase-collapsed:p-0')
  assert.equal(
    colMain.turnCount,
    1,
    'collapsed chapter turnCount must count only primary user turns (excluding steer/subagent/job)',
  )
  assert.equal(colZero.turnCount, 0, 'chapter with zero primary turns must preserve turnCount === 0')

  const React = makeReactStub()
  const rowsView = createRowsView({ h, React, rpc: async () => ({}), renderMarkdown: (text) => h('p', null, text) })
  const zeroTree = renderTree(
    h(rowsView.ConversationRow, {
      row: colZero,
    }),
  )
  const zeroJson = JSON.stringify(zeroTree)
  assert.equal(zeroJson.includes('共 1 轮'), false, 'zero-primary-turn collapsed card must not claim 共 1 轮')
  assert.ok(zeroJson.includes('展开本章'), 'zero-primary-turn collapsed card must display 展开本章')
}

console.log('ai-phase-flow-ui.unit.mjs PASS (10 cases)')

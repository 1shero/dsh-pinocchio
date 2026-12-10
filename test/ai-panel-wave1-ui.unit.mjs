// UI & contract tests for Wave 1: per-row compress button order, collapsible ChangedFilesCard,
// PreviewPanel Windows absolute path + fallback notice, compact-mode display rules & 4-state CSS.
import assert from 'node:assert/strict'
import { createRowsView } from '../src/ai/rows-view.js'
import { applyTurnTails } from '../src/ai/native-rows.js'
import { resolveTurnCompactPlan, turnAnswerHash } from '../src/ai/turn-summary-client.js'
import { createPreviewPanel } from '../src/preview/panel.js'
import { AI_CSS } from '../src/ui/styles/ai.js'
import { LIGHT_THEME_CSS } from '../src/ui/styles-light.js'

let passed = 0
const failures = []

async function run(name, fn) {
  try {
    await fn()
    passed += 1
  } catch (error) {
    failures.push(`${name}: ${error && error.stack ? error.stack : String(error)}`)
  }
}

function h(type, props, ...children) {
  return {
    type,
    props: props || {},
    children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false),
  }
}

function findAll(node, predicate, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const item of node) findAll(item, predicate, out)
    return out
  }
  if (predicate(node)) out.push(node)
  if (Array.isArray(node.children)) {
    for (const child of node.children) findAll(child, predicate, out)
  }
  return out
}

function makeReactStub(initialStates = []) {
  let cursor = 0
  const states = initialStates.slice()
  return {
    reset() {
      cursor = 0
    },
    setStates(next) {
      states.length = 0
      states.push(...next)
      cursor = 0
    },
    useState(init) {
      const idx = cursor++
      if (!(idx in states)) {
        states[idx] = typeof init === 'function' ? init() : init
      }
      return [
        states[idx],
        (val) => {
          states[idx] = typeof val === 'function' ? val(states[idx]) : val
        },
      ]
    },
    useEffect() {},
    useLayoutEffect() {},
    useRef(v) {
      return { current: v }
    },
    useMemo(fn) {
      return fn()
    },
    useCallback(fn) {
      return fn
    },
    memo(comp) {
      return comp
    },
  }
}

await run(
  'bottom CompactActionButton is removed in favor of double-click collapse and compact bubble rendering',
  async () => {
    const React = makeReactStub()
    const rowsView = createRowsView({
      h,
      React,
      rpc: async () => ({ available: false }),
      renderMarkdown: (text) => h('p', null, text),
      copyText: () => {},
    })

    const tailTree = rowsView.TurnTailRow({
      row: {
        kind: 'turn-tail',
        key: 'turn-tail:1',
        turn: 1,
        seq: 10,
        forkSeq: 10,
        text: '完整助手回复正文',
        time: Date.now(),
      },
      sessionId: 's1',
      alwaysReveal: true,
      compactState: { active: false, status: 'idle', hasCache: false },
      onToggleCompact: () => {},
      onFork: () => {},
    })
    assert.equal(tailTree.props['data-actions-reveal'], 'always')
    const actionBars = findAll(
      tailTree,
      (n) => n.props && String(n.props.className || '').includes('fm-ai-icon-actions'),
    )
    assert.equal(actionBars.length, 1)
    const barChildren = actionBars[0].children
    const compactIdx = barChildren.findIndex(
      (c) => c && typeof c.type === 'function' && c.type.name === 'CompactActionButton',
    )
    const copyIdx = barChildren.findIndex(
      (c) => c && typeof c.type === 'function' && c.type.name === 'CopyActionButton',
    )
    assert.equal(compactIdx, -1, 'TurnTailRow must not render bottom CompactActionButton')
    assert.ok(copyIdx >= 0, 'TurnTailRow must render CopyActionButton')

    // While a turn is running/thinking, TurnTailRow hides the usage/time/action meta row
    // (returns null when there is no changed-files/presented-files card, and omits .fm-ai-meta even with one).
    const runningEmptyTail = rowsView.TurnTailRow({
      row: {
        kind: 'turn-tail',
        key: 'turn-tail:2',
        turn: 2,
        seq: 12,
        usage: '881k tok',
        time: Date.now(),
        text: '',
      },
      sessionId: 's1',
      running: true,
      phaseChaptersEnabled: true,
      onPhaseCut: () => {},
    })
    assert.equal(
      runningEmptyTail,
      null,
      'TurnTailRow must return null during thinking when only meta/usage/time exists',
    )

    const runningWithChangesTail = rowsView.TurnTailRow({
      row: {
        kind: 'turn-tail',
        key: 'turn-tail:2',
        turn: 2,
        seq: 12,
        usage: '881k tok',
        time: Date.now(),
        changesSeq: 12,
        text: '',
      },
      sessionId: 's1',
      running: true,
      phaseChaptersEnabled: true,
      onPhaseCut: () => {},
    })
    assert.ok(runningWithChangesTail, 'TurnTailRow still renders ChangedFilesCard when running')
    assert.equal(
      findAll(runningWithChangesTail, (n) => n.props && String(n.props.className || '').includes('fm-ai-icon-actions'))
        .length,
      0,
      'TurnTailRow must suppress usage/time/actions meta row while running',
    )

    // Untagged standalone assistant ConversationRow renders compact bubble when compactSummary is active
    // and keeps CopyActionButton without bottom CompactActionButton.
    React.reset()
    const untaggedTree = rowsView.ConversationRow({
      row: {
        kind: 'assistant',
        key: 'seq:22',
        seq: 22,
        blocks: [{ type: 'text', text: '未归组单条助手回复' }],
      },
      sessionId: 's1',
      showMeta: true,
      compactState: { active: true, status: 'ready', hasCache: true },
      compactSummary: { title22: '精简标题', summary200: '精简标题\n\n· 要点' },
      onToggleCompact: () => {},
      onFork: () => {},
    })
    const compactBubbles = findAll(
      untaggedTree,
      (n) => n.props && String(n.props.className || '').includes('fm-ai-compact-bubble'),
    )
    assert.equal(compactBubbles.length, 1, 'ConversationRow renders compact bubble when compactSummary is active')
    const untaggedBars = findAll(
      untaggedTree,
      (n) => n.props && String(n.props.className || '').includes('fm-ai-icon-actions'),
    )
    assert.equal(untaggedBars.length, 1)
    const uCompactIdx = untaggedBars[0].children.findIndex(
      (c) => c && typeof c.type === 'function' && c.type.name === 'CompactActionButton',
    )
    const uCopyIdx = untaggedBars[0].children.findIndex(
      (c) => c && typeof c.type === 'function' && c.type.name === 'CopyActionButton',
    )
    assert.equal(uCompactIdx, -1, 'Standalone assistant row must not render bottom CompactActionButton')
    assert.ok(uCopyIdx >= 0, 'Standalone assistant row keeps CopyActionButton')
  },
)

await run(
  'ChangedFilesCard is collapsed by default, renders zero inline diff, and clicking file opens Diff view',
  async () => {
    const React = makeReactStub([
      {
        available: true,
        total: 3,
        added: 42,
        deleted: 11,
        files: [
          { path: 'src/a.js', display: 'src/a.js', added: 20, deleted: 5 },
          { path: 'src/b.js', display: 'src/b.js', added: 12, deleted: 4 },
          { path: 'src/c.js', display: 'src/c.js', added: 10, deleted: 2 },
        ],
      },
      false, // expanded = false by default
    ])
    const diffCalls = []
    const rowsView = createRowsView({
      h,
      React,
      rpc: async () => ({ available: false }),
      renderMarkdown: (t) => h('p', null, t),
      copyText: () => {},
    })

    // Collapsed state: shows compact header bar only, NO file list and NO inline diff.
    const collapsedTree = rowsView.ChangedFilesCard({
      sessionId: 's1',
      seq: 18,
      turn: 2,
      cwd: 'D:\\repo',
      onPreviewDiff: (payload) => diffCalls.push(payload),
    })
    const textCollapsed = JSON.stringify(collapsedTree)
    assert.ok(textCollapsed.includes('已改动 3 个文件'))
    assert.ok(textCollapsed.includes('+42'))
    assert.ok(textCollapsed.includes('-11'))
    assert.equal(
      findAll(collapsedTree, (n) => n.props && String(n.props.className || '').includes('fm-changed-list')).length,
      0,
      'ChangedFilesCard must be collapsed by default',
    )

    // Expanded state: lists files and clicking invokes onPreviewDiff.
    React.setStates([
      {
        available: true,
        total: 3,
        added: 42,
        deleted: 11,
        files: [
          { path: 'src/a.js', display: 'src/a.js', added: 20, deleted: 5 },
          { path: 'src/b.js', display: 'src/b.js', added: 12, deleted: 4 },
          { path: 'src/c.js', display: 'src/c.js', added: 10, deleted: 2 },
        ],
      },
      true, // expanded
    ])
    const expandedTree = rowsView.ChangedFilesCard({
      sessionId: 's1',
      seq: 18,
      turn: 2,
      cwd: 'D:\\repo',
      onPreviewDiff: (payload) => diffCalls.push(payload),
    })
    const fileItems = findAll(
      expandedTree,
      (n) => n.props && String(n.props.className || '').includes('fm-changed-item'),
    )
    assert.equal(fileItems.length, 3)
    fileItems[0].props.onClick()
    assert.equal(diffCalls.length, 1)
    assert.equal(diffCalls[0].sessionId, 's1')
    assert.equal(diffCalls[0].seq, 18)
    assert.equal(diffCalls[0].turn, 2)
    assert.equal(diffCalls[0].filePath, 'src/a.js')
  },
)

await run(
  'Review Focus #5: PreviewPanel handles Windows fullPath in Full File tab & shows fallbackNote banner',
  async () => {
    const React = makeReactStub()
    const previewCalls = []
    const patchCalls = []
    const { PreviewPanel } = createPreviewPanel({
      h,
      React,
      getState: () => ({ info: { preview: true }, settings: { preview: { rawPdf: false } } }),
      patchWindow: (winId, patch) => patchCalls.push({ winId, patch }),
      previewActions: {},
      onPreviewFile: (winId, fullPath, opts) => previewCalls.push({ winId, fullPath, opts }),
      baseName: (p) => String(p).split(/[\\/]/).pop(),
      formatBytes: (n) => `${n} B`,
      markdown: { renderMarkdown: (t) => t },
    })

    const win = {
      id: 'w1',
      path: 'D:\\repo',
      previewOn: true,
      previewPath: 'D:\\repo\\src\\a.js',
      previewData: { kind: 'text', name: 'a.js', text: 'const x = 1' },
      previewDiffData: {
        mode: 'diff',
        path: 'a.js',
        relPath: 'D:\\repo\\src\\a.js',
        fullPath: 'D:\\repo\\src\\a.js',
        rootPath: 'D:\\repo',
        unifiedDiff: 'diff --git a/src/a.js b/src/a.js\n--- a/src/a.js\n+++ b/src/a.js\n@@ -1 +1 @@\n-old\n+new',
        loading: false,
        error: '',
      },
    }

    const tree = PreviewPanel({ win })
    const tabs = findAll(tree, (n) => n.type === 'button' && n.props && n.props.role === 'tab')
    assert.equal(tabs.length, 2)
    // Click '文件全文' tab
    tabs[1].props.onClick()
    assert.equal(previewCalls.length, 1)
    assert.equal(
      previewCalls[0].fullPath,
      'D:\\repo\\src\\a.js',
      'must not double-prefix rootPath onto Windows abs path',
    )
    assert.equal(previewCalls[0].opts.keepDiffData, true)

    // Fallback note banner when fallbackToFile switched mode to 'file'.
    React.reset()
    const fallbackWin = Object.assign({}, win, {
      previewDiffData: {
        mode: 'file',
        path: 'image.png',
        relPath: 'image.png',
        fullPath: 'D:\\repo\\image.png',
        rootPath: 'D:\\repo',
        unifiedDiff: '',
        fallbackNote: '二进制文件不支持文本 Diff，已切换完整文件预览',
        loading: false,
        error: '',
      },
    })
    const fallbackTree = PreviewPanel({ win: fallbackWin })
    assert.ok(JSON.stringify(fallbackTree).includes('二进制文件不支持文本 Diff，已切换完整文件预览'))
  },
)

await run(
  'resolveTurnCompactPlan keeps latest completed turn full and collapses historical >400 multi-segment turns',
  async () => {
    const long1a = '第一段历史回复。'.repeat(30)
    const long1b = '第二段历史回复。'.repeat(30)
    const short2 = '简短历史回复不超过四百字。'
    const longLatest = '最新一轮很长的完整回复。'.repeat(60)
    const derivedRows = [
      { kind: 'user', key: 'seq:1', seq: 1, text: 'q1' },
      { kind: 'assistant', key: 'seq:2', seq: 2, turn: 1, blocks: [{ type: 'text', text: long1a }] },
      { kind: 'tool', key: 'call:1', turn: 1, name: 'read', status: 'ok' },
      { kind: 'assistant', key: 'seq:4', seq: 4, turn: 1, blocks: [{ type: 'text', text: long1b }] },
      { kind: 'user', key: 'seq:5', seq: 5, text: 'q2' },
      { kind: 'assistant', key: 'seq:6', seq: 6, turn: 2, blocks: [{ type: 'text', text: short2 }] },
      { kind: 'user', key: 'seq:7', seq: 7, text: 'q3' },
      { kind: 'assistant', key: 'seq:8', seq: 8, turn: 3, blocks: [{ type: 'text', text: longLatest }] },
    ]
    const turnTails = applyTurnTails(derivedRows, { source: derivedRows })
    const t1Hash = turnAnswerHash(turnTails.tails[0].text)
    const t3Hash = turnAnswerHash(turnTails.tails[2].text)

    const plan = resolveTurnCompactPlan({
      turnTails,
      compactMode: true,
      latestTailKey: 'turn-tail:3',
      expandedSeqs: new Set(),
      forcedCompactSeqs: new Set(),
      getSummary: (seq, hash) => {
        if (seq === 4 && hash === t1Hash)
          return { status: 'ready', title22: '历史轮一结论', summary200: '历史轮一摘要' }
        if (seq === 8 && hash === t3Hash) return { status: 'ready', title22: '最新轮结论', summary200: '最新轮摘要' }
        return null
      },
    })

    // Turn 1 (>400, historical, cached) => compacted on anchor 'seq:4', earlier segment 'seq:2' hidden!
    assert.equal(plan.compactByAnchorKey.get('seq:4').summary200, '历史轮一摘要')
    assert.equal(plan.hiddenMemberKeys.has('seq:2'), true)
    assert.equal(plan.hiddenMemberKeys.has('seq:4'), false)

    // Turn 2 (<=400, historical) => verbatim (not compacted).
    assert.equal(plan.compactByAnchorKey.has('seq:6'), false)

    // Turn 3 (>400, latest completed turn) => stays full text by default even though cached!
    assert.equal(plan.compactByAnchorKey.has('seq:8'), false)

    // Manual force on Turn 3 compresses it immediately.
    const forcedPlan = resolveTurnCompactPlan({
      turnTails,
      compactMode: true,
      latestTailKey: 'turn-tail:3',
      expandedSeqs: new Set(),
      forcedCompactSeqs: new Set([8]),
      getSummary: (seq, hash) =>
        seq === 8 && hash === t3Hash ? { status: 'ready', title22: '最新轮结论', summary200: '最新轮摘要' } : null,
    })
    assert.equal(forcedPlan.compactByAnchorKey.get('seq:8').summary200, '最新轮摘要')
  },
)

await run('Wave 1 CSS defines 4-state tokens and forbids per-bubble backdrop-filter', async () => {
  for (const selector of ['.fm-ai-compact-bubble', '.fm-ai-timeline', '.fm-ai-search-bar', '.fm-ai-settings-menu']) {
    assert.ok(AI_CSS.includes(selector), `AI_CSS missing ${selector}`)
    assert.ok(LIGHT_THEME_CSS.includes(selector), `LIGHT_THEME_CSS missing ${selector}`)
  }
  const bubbleRule = AI_CSS.match(/\.fm-ai-compact-bubble\s*\{[^}]*\}/)
  assert.ok(bubbleRule && !bubbleRule[0].includes('backdrop-filter'), 'compact bubble must not apply backdrop-filter')
  const timelineRule = AI_CSS.match(/\.fm-ai-timeline-item\s*\{[^}]*\}/)
  assert.ok(
    timelineRule && !timelineRule[0].includes('backdrop-filter'),
    'timeline item must not apply backdrop-filter',
  )
})

if (failures.length > 0) {
  console.error(`ai-panel-wave1-ui unit: ${failures.length} failed`)
  for (const failure of failures) console.error('  FAIL ' + failure)
  process.exit(1)
}
console.log(`ai-panel-wave1-ui unit: ${passed} checks passed`)

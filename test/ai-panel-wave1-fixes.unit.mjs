// Regression tests for Wave 1 polish fixes + unrelated window ID & tab-merge bugfixes.
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { maxWindowSeq } from '../src/windows/window-stack.js'
import { createWindowDrag, isPointerInTabMergeZone } from '../src/windows/window-drag.js'
import { createConversationReducer } from '../src/ai/conversation.js'
import { applyTurnTails } from '../src/ai/native-rows.js'
import { buildUnifiedDiffFromToolCalls, createAiTurnDiffService } from '../lib/ai-turn-diff.js'
import { parseTurnSummaryParts } from '../lib/ai-turn-summary-service.js'
import { createAiUnitView } from '../src/ai/unit-view.js'
import { createTimelineView } from '../src/ai/timeline-view.js'
import {
  TITLE_MAX_CHARS,
  createTurnSummaryClient,
  fallbackTitle22,
  resolveDisplayTitle,
  resolveTurnCompactPlan,
  turnAnswerHash,
} from '../src/ai/turn-summary-client.js'
import { createWindowViewState } from '../src/windows/view-state.js'
import { createRowsView } from '../src/ai/rows-view.js'
import { createTurnSearchBar, excludeAiMatchesFromLocalHits, filterTurnsLocally } from '../src/ai/turn-search.js'
import { AI_CSS } from '../src/ui/styles/ai.js'
import { LIGHT_THEME_CSS } from '../src/ui/styles-light.js'
import { DEFAULT_SETTINGS, sanitizeSettings } from '../src/core/settings-schema.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const pkgRoot = path.resolve(here, '..')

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

await run(
  'Unrelated Bug #1: maxWindowSeq scans restored windows and panelState windows to avoid duplicate win.id',
  async () => {
    assert.equal(maxWindowSeq([{ id: 'w1' }, { id: 'w4' }], { w2: {}, w7: {} }), 7)
    assert.equal(maxWindowSeq([], {}), 0)
    assert.equal(maxWindowSeq([{ id: 'custom-1' }, { id: 'w12' }], null), 12)
    const appSrc = await fsp.readFile(path.join(pkgRoot, 'src/app.js'), 'utf8')
    assert.ok(
      !appSrc.includes('panelRuntime.removeWindow'),
      'app.js must call panelRuntime.unregisterWindow, not missing removeWindow',
    )
    assert.ok(appSrc.includes('syncWinSeq'), 'app.js must sync winSeq on window restore')
  },
)

await run(
  'Unrelated Bug #2: isPointerInTabMergeZone restricts merge hit-testing strictly to target file-panel tab bar',
  async () => {
    // Mock window: total rect 0..900 x 0..600; AI panel 0..320; file panel 320..900 x 34..600;
    // visible tab bar 320..900 x 34..62.
    const makeTarget = ({ tabsHeight = 28, filesHidden = false, prismOpen = false, trash = false } = {}) => ({
      getAttribute: (attr) => (attr === 'data-win-kind' ? (trash ? 'trash' : 'folder') : 'w2'),
      getBoundingClientRect: () => ({ left: 0, right: 900, top: 0, bottom: 600, width: 900, height: 600 }),
      querySelector: (sel) => {
        if (sel === '.fm-win-main.fm-files-hidden') return filesHidden ? {} : null
        if (sel === '.fm-prism-root') return prismOpen ? {} : null
        if (sel === '.fm-file-panel') {
          return {
            getBoundingClientRect: () => ({ left: 320, right: 900, top: 34, bottom: 600, width: 580, height: 566 }),
          }
        }
        if (sel === '.fm-file-tabs') {
          return {
            getBoundingClientRect: () => ({
              left: 320,
              right: 900,
              top: 34,
              bottom: 34 + tabsHeight,
              width: 580,
              height: tabsHeight,
            }),
          }
        }
        return null
      },
    })

    const openTabsWin = makeTarget({ tabsHeight: 28 })
    // Hovering AI column header (x=150, y=45) -> MUST NOT trigger fade/merge!
    assert.equal(isPointerInTabMergeZone(openTabsWin, 150, 45), false)
    // Hovering file grid body below tab bar (x=500, y=90) -> MUST NOT trigger fade/merge!
    assert.equal(isPointerInTabMergeZone(openTabsWin, 500, 90), false)
    // Hovering directly over visible tab bar (x=500, y=48) -> TRUE!
    assert.equal(isPointerInTabMergeZone(openTabsWin, 500, 48), true)

    // Single-tab window (tab bar hidden at height=0): only top ~30px strip of .fm-file-panel triggers!
    const singleTabWin = makeTarget({ tabsHeight: 0 })
    assert.equal(isPointerInTabMergeZone(singleTabWin, 500, 82), false, 'toolbar/grid area must not trigger fade')
    assert.equal(isPointerInTabMergeZone(singleTabWin, 500, 44), true, 'top tab-reveal strip of file panel triggers')
    assert.equal(isPointerInTabMergeZone(singleTabWin, 100, 44), false, 'AI panel side must not trigger')
  },
)

await run(
  'Wave 1 Bug #7: workspace/changes after turn/end is preserved & edit/write fallbackChanges populates turn-tail',
  async () => {
    const reducer = createConversationReducer({ trace: () => {}, build: 'test' })
    const state = reducer.createConversation('s1')
    reducer.applyFrame(state, {
      type: 'event',
      event: { type: 'turn/start', seq: 1, data: { turn: 1 } },
    })
    reducer.applyFrame(state, {
      type: 'event',
      event: {
        type: 'assistant/message',
        seq: 2,
        turn: 1,
        data: { turn: 1, message: { content: [{ type: 'text', text: '已修改文件' }] } },
      },
    })
    reducer.applyFrame(state, {
      type: 'event',
      event: { type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'stop' } } },
    })
    // Host emits workspace/changes AFTER turn/end (when state.activeTurn === 0) without data.turn.
    reducer.applyFrame(state, {
      type: 'event',
      event: { type: 'workspace/changes', seq: 4, data: {} },
    })
    assert.equal(
      state.changes && state.changes[1] && state.changes[1].seq,
      4,
      'workspace/changes after turn/end must attach to turn 1',
    )

    // When host does not emit workspace/changes at all, applyTurnTails derives fallbackChanges from edit/write tools.
    const rows = [
      { kind: 'user', key: 'seq:1', seq: 1, text: '改一下 a.js' },
      {
        kind: 'tool',
        key: 'call:1',
        turn: 1,
        name: 'edit',
        status: 'ok',
        arguments: JSON.stringify({ path: 'src/a.js', old_string: 'a\nb', new_string: 'a\nb\nc' }),
      },
      { kind: 'assistant', key: 'seq:3', seq: 3, turn: 1, blocks: [{ type: 'text', text: '完成修改' }] },
    ]
    const tailsRes = applyTurnTails(rows, { source: rows, changes: null })
    assert.equal(tailsRes.tails.length, 1)
    assert.equal(tailsRes.tails[0].lastTextAnchorKey, 'seq:3')
    assert.ok(tailsRes.tails[0].fallbackChanges, 'tail must carry fallbackChanges from edit/write tools')
    assert.equal(tailsRes.tails[0].fallbackChanges.total, 1)
    assert.equal(tailsRes.tails[0].fallbackChanges.files[0].path, 'src/a.js')
  },
)

await run(
  'Wave 1 Bug #7b: resolveTurnCompactPlan anchors on visible assistant text row even when turn ends with unfolded process row',
  async () => {
    const longText = '很长的回复内容用于测试精简模式锚点。'.repeat(30)
    const rows = [
      { kind: 'user', key: 'seq:1', seq: 1, text: 'q1' },
      { kind: 'assistant', key: 'seq:2', seq: 2, turn: 1, blocks: [{ type: 'text', text: longText }] },
      { kind: 'process', key: 'process:call:2', turn: 1, rows: [], memberKeys: ['call:2'] },
      { kind: 'user', key: 'seq:4', seq: 4, text: 'q2' },
      { kind: 'assistant', key: 'seq:5', seq: 5, turn: 2, blocks: [{ type: 'text', text: '最新回复' }] },
    ]
    const turnTails = applyTurnTails(rows, { source: rows })
    const hash = turnAnswerHash(turnTails.tails[0].text)
    const plan = resolveTurnCompactPlan({
      turnTails,
      compactMode: true,
      latestTailKey: 'turn-tail:2',
      expandedSeqs: new Set(),
      forcedCompactSeqs: new Set(),
      getSummary: (seq, h) =>
        seq === 2 && h === hash ? { status: 'ready', title22: '结论', summary200: '结论\n\n· 摘要' } : null,
    })
    // Must anchor on assistant row 'seq:2', NOT on 'process:call:2' (and must NOT hide 'seq:2').
    assert.equal(plan.compactByAnchorKey.has('seq:2'), true)
    assert.equal(plan.hiddenMemberKeys.has('seq:2'), false)
  },
)

await run(
  'Change 1 (图2): timeline title limit raised to 30 chars, avoids mid-bracket cuts, adds ellipsis and upgrades cached 22-char titles',
  async () => {
    assert.equal(TITLE_MAX_CHARS, 30)
    const sample26 = '这次已经是走代理了，报错从域名解析变为 TLS 握手失败'
    assert.ok(sample26.length > 22 && sample26.length <= 30)
    assert.equal(parseTurnSummaryParts(sample26 + '\n\n· 详情').title22, sample26)
    assert.equal(fallbackTitle22(sample26), sample26)

    // Long line with paired brackets must not leave an unclosed bracket fragment without ellipsis.
    const bracketed = '这次已经是走代理了（错误从「解析不了域名」变成了 TLS 握手超时需要检查证书）'
    const cut = fallbackTitle22(bracketed)
    assert.ok(Array.from(cut).length <= 30)
    assert.ok(cut.endsWith('…') || !cut.includes('（') || cut.includes('）'), `bad bracket truncation: ${cut}`)

    // Cached old 22-char title automatically recovers full <=30-char first line from summary200.
    const upgraded = resolveDisplayTitle(
      '这次已经是走代理了，报错从域名解析变为',
      sample26 + '\n\n· 详细原因',
      sample26,
    )
    assert.equal(upgraded, sample26)
  },
)

await run(
  'Wave 1 Bug #5 + Change 2 + Change 3 setting: shared per-session compact view state across windows & compress events only for new LLM work',
  async () => {
    assert.equal(DEFAULT_SETTINGS.ai.panelAiSearchEnabled, true)
    assert.equal(sanitizeSettings({ ai: { panelAiSearchEnabled: false } }).ai.panelAiSearchEnabled, false)

    const compressEvents = []
    let notifications = 0
    const client = createTurnSummaryClient({
      rpc: async (action, payload) => {
        if (action === 'aiTurnSummaryRequest') {
          return {
            ok: true,
            status: 'ready',
            summary: {
              seq: payload.seq,
              turn: payload.turn,
              answerHash: turnAnswerHash(payload.text),
              title22: '新压缩结果',
              summary200: '新压缩结果\n\n· 要点',
            },
          }
        }
        if (action === 'aiTurnSummaryGet') {
          return {
            ok: true,
            summaries: {
              10: {
                seq: 10,
                answerHash: payload.items[0].answerHash,
                title22: '缓存命中',
                summary200: '缓存命中',
              },
            },
          }
        }
        return { ok: true }
      },
    })
    const unsubView = client.subscribe(() => {
      notifications += 1
    })
    const unsubEvents = client.subscribeCompressEvents((ev) => compressEvents.push(ev))

    // Shared view state syncs compactMode / expanded / forced across sibling windows on s1.
    client.setCompactMode('s1', false)
    assert.equal(client.getViewState('s1').compactModeOverride, false)
    client.setTurnForcedCompact('s1', 12)
    assert.equal(client.getViewState('s1').forcedCompactSeqs.has(12), true)
    client.setTurnExpanded('s1', 12)
    assert.equal(client.getViewState('s1').forcedCompactSeqs.has(12), false)
    assert.equal(client.getViewState('s1').expandedSeqs.has(12), true)
    assert.ok(notifications >= 3)

    // SQLite cache hydrate must NOT emit compress toast event.
    const cachedText = '已有缓存文本'.repeat(100)
    await client.hydrate('s1', [{ seq: 10, answerHash: turnAnswerHash(cachedText) }])
    assert.equal(compressEvents.length, 0)

    // Genuine new LLM compression MUST emit compress event with count: 1.
    const freshText = '全新待压缩文本'.repeat(100)
    await client.requestOne({ sessionId: 's1', seq: 20, turn: 2, text: freshText })
    assert.equal(compressEvents.length, 1)
    assert.equal(compressEvents[0].sessionId, 's1')
    assert.equal(compressEvents[0].count, 1)

    unsubView()
    unsubEvents()
    client.dispose()
  },
)

await run(
  'Wave 1 Bug #3: passive scrollHeight shrink during batch compress does NOT auto-pin viewport to bottom',
  async () => {
    const vs = createWindowViewState()
    const listeners = new Map()
    const fakeFlow = {
      scrollHeight: 4000,
      clientHeight: 500,
      scrollTop: 1500,
      isConnected: true,
      addEventListener(type, fn) {
        listeners.set(type, fn)
      },
    }
    vs.flowNodes.set('w1', fakeFlow)
    // User scrolls up to middle (unpinned).
    vs.setFlowPinned('w1', false)
    assert.equal(vs.isFlowPinned('w1'), false)

    // Batch compression shrinks scrollHeight from 4000 -> 1990; browser clamps scrollTop to 1490 (gap === 0) and fires 'scroll'.
    fakeFlow.scrollHeight = 1990
    fakeFlow.scrollTop = 1490
    listeners.get('scroll')()
    assert.equal(
      vs.isFlowPinned('w1'),
      false,
      'scroll event caused by scrollHeight shrinking must not flip unpinned viewport back to pinned',
    )

    // User manually scrolling down to bottom WITHOUT content shrink DOES re-pin.
    fakeFlow.scrollTop = 1495
    listeners.get('scroll')()
    assert.equal(vs.isFlowPinned('w1'), true)
    vs.dispose()
  },
)

await run('Wave 1.5 viewport lazy-compress removal & ConversationRow shows spinner while compactLoading', async () => {
  const unitViewSrc = await fsp.readFile(path.join(pkgRoot, 'src', 'ai', 'unit-view.js'), 'utf8')
  assert.ok(
    !unitViewSrc.includes('selectViewportPrecompressItems'),
    'Wave 1.5 must remove viewport ±2-turn lazy compression from unit-view.js',
  )

  // ConversationRow renders spinner placeholder (not full markdown) when compactLoading is true.
  const h = (type, props, ...children) => ({
    type,
    props: props || {},
    children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false),
  })
  const ReactStub = {
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useEffect: () => {},
    useLayoutEffect: () => {},
    useRef: (v) => ({ current: v }),
    memo: (c) => c,
  }
  const rowsView = createRowsView({
    h,
    React: ReactStub,
    rpc: async () => ({ available: false }),
    renderMarkdown: (t) => h('p', { className: 'md-full' }, t),
    copyText: () => {},
  })
  const loadingTree = rowsView.ConversationRow({
    row: {
      kind: 'assistant',
      key: 'seq:9',
      seq: 9,
      turn: 2,
      blocks: [{ type: 'text', text: '长原文不应显示'.repeat(80) }],
    },
    sessionId: 's1',
    compactLoading: true,
    onToggleCompact: () => {},
  })
  const json = JSON.stringify(loadingTree)
  assert.ok(json.includes('fm-ai-compact-spinner'), 'must render spinner placeholder during compactLoading')
  assert.ok(!json.includes('md-full'), 'must replace tall full markdown with compact spinner placeholder')
})

await run(
  'Wave 1 Bug #7c: ChangedFilesCard renders from fallbackSummary when changesSeq is 0 and passes turnSeq to onPreviewDiff',
  async () => {
    const h = (type, props, ...children) => ({
      type,
      props: props || {},
      children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false),
    })
    const states = [null, true] // summary=null, expanded=true
    let cursor = 0
    const ReactStub = {
      useState: (init) => {
        const idx = cursor++
        if (!(idx in states)) states[idx] = typeof init === 'function' ? init() : init
        return [states[idx], (v) => (states[idx] = v)]
      },
      useEffect: () => {},
      useLayoutEffect: () => {},
      useRef: (v) => ({ current: v }),
      memo: (c) => c,
    }
    const diffCalls = []
    const rowsView = createRowsView({
      h,
      React: ReactStub,
      rpc: async () => ({ available: false }),
      renderMarkdown: (t) => h('p', null, t),
      copyText: () => {},
    })
    const tree = rowsView.ChangedFilesCard({
      sessionId: 's1',
      seq: 0,
      turnSeq: 42,
      turn: 3,
      cwd: 'D:\\repo',
      fallbackSummary: {
        available: true,
        source: 'tool-calls',
        total: 1,
        added: 5,
        deleted: 2,
        files: [{ path: 'src/demo.js', status: 'modified', added: 5, deleted: 2 }],
      },
      onPreviewDiff: (p) => diffCalls.push(p),
    })
    assert.ok(tree, 'ChangedFilesCard must render from fallbackSummary when seq === 0')
    assert.ok(JSON.stringify(tree).includes('src/demo.js'))
    // Find the clickable file item and trigger onClick.
    const findItem = (node) => {
      if (!node || typeof node !== 'object') return null
      if (node.props && String(node.props.className || '').includes('fm-changed-item')) return node
      for (const c of node.children || []) {
        const hit = findItem(c)
        if (hit) return hit
      }
      return null
    }
    const item = findItem(tree)
    assert.ok(item)
    item.props.onClick()
    assert.equal(diffCalls.length, 1)
    assert.equal(diffCalls[0].seq, 42)
    assert.equal(diffCalls[0].filePath, 'src/demo.js')
  },
)

await run(
  'Change 3: search shows original text snippets, AI prompt bar has close button, master toggle hides AI, AI picks excluded from local hits, jump passes expandToFull',
  async () => {
    const turns = [
      {
        turn: 1,
        seq: 10,
        anchorKey: 'seq:10',
        userText: '帮我加缓存重试机制',
        userExcerpt: '帮我加缓存重试机制',
        fullText: '原文详情：我们在 retry.js 中实现了指数退避缓存重试逻辑。',
        title22: '精简标题不应取代原文',
        summary200: '精简摘要文本XYZ不应出现在搜索结果片段里',
        changedFiles: ['src/retry.js'],
      },
      {
        turn: 2,
        seq: 20,
        anchorKey: 'seq:20',
        userText: '检查重试超时配置',
        userExcerpt: '检查重试超时配置',
        fullText: '原文详情：重试超时设置为 3000ms 并补充了单元测试。',
        title22: '精简标题2',
        summary200: '精简摘要2',
        changedFiles: [],
      },
    ]

    // Local hits show original text snippet, NOT summary200.
    const localHits = filterTurnsLocally(turns, '重试')
    assert.equal(localHits.length, 2)
    assert.ok(
      !localHits[0].snippet.includes('精简摘要文本XYZ'),
      'local search snippet must display original text, not summary200',
    )
    assert.ok(localHits.some((h) => h.snippet.includes('指数退避') || h.snippet.includes('重试')))

    // AI picks excluded from local hits below.
    const deduped = excludeAiMatchesFromLocalHits(localHits, [{ turn: 1, reason: '第 1 轮引入了重试机制' }])
    assert.deepEqual(
      deduped.map((h) => h.turn),
      [2],
    )

    const h = (type, props, ...children) => ({
      type,
      props: props || {},
      children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false),
    })
    const findAll = (node, pred, out = []) => {
      if (!node || typeof node !== 'object') return out
      if (Array.isArray(node)) {
        for (const x of node) findAll(x, pred, out)
        return out
      }
      if (pred(node)) out.push(node)
      for (const c of node.children || []) findAll(c, pred, out)
      return out
    }

    // Case A: aiSearchEnabled === false hides AI 精选 entry completely.
    const makeStub = (initStates) => {
      let cursor = 0
      const states = initStates.slice()
      return {
        states,
        useState(init) {
          const idx = cursor++
          if (!(idx in states)) states[idx] = typeof init === 'function' ? init() : init
          return [
            states[idx],
            (v) => {
              states[idx] = typeof v === 'function' ? v(states[idx]) : v
            },
          ]
        },
        useEffect() {},
        useRef(v) {
          return { current: v }
        },
      }
    }
    const stubDisabled = makeStub(['重试'])
    const { TurnSearchBar: BarDisabled } = createTurnSearchBar({
      h,
      React: stubDisabled,
      primitives: { renderIcon: () => h('svg', null) },
      rpc: async () => ({ ok: true, matches: [] }),
    })
    const treeDisabled = BarDisabled({
      sessionId: 's1',
      turns,
      aiSearchEnabled: false,
      onJumpToTurn: () => {},
      onClose: () => {},
    })
    assert.ok(!JSON.stringify(treeDisabled).includes('AI 精选'), 'aiSearchEnabled=false must hide AI 精选 entry')

    // Case B: AI prompt panel open + AI result present -> shows 1-line AI input + close button,
    // excludes turn #1 from local hits section, and clicking result passes { expandToFull: true }.
    const jumps = []
    // State order: [query, aiOpen, aiPrompt, aiState]
    const stubActive = makeStub([
      '重试',
      true,
      '重试功能在第几轮引入',
      {
        loading: false,
        query: '重试功能在第几轮引入',
        mode: 'semantic',
        matches: [{ turn: 1, reason: '第 1 轮在 retry.js 中首次引入重试机制' }],
        error: '',
      },
    ])
    const { TurnSearchBar: BarActive } = createTurnSearchBar({
      h,
      React: stubActive,
      primitives: { renderIcon: () => h('svg', null) },
      rpc: async () => ({ ok: true, matches: [] }),
    })
    const treeActive = BarActive({
      sessionId: 's1',
      turns,
      aiSearchEnabled: true,
      onJumpToTurn: (target, opts) => jumps.push({ target, opts }),
      onClose: () => {},
    })
    const aiInput = findAll(
      treeActive,
      (n) => n.type === 'input' && String(n.props.className || '').includes('fm-ai-search-ai-input'),
    )
    assert.equal(aiInput.length, 1, 'must render dedicated 1-line AI prompt input')
    const aiCloseBtn = findAll(treeActive, (n) => n.type === 'button' && n.props['data-ai-search-close'] === '1')
    assert.ok(aiCloseBtn.length >= 1, 'must render close button for AI 精选')

    const localSections = findAll(treeActive, (n) => n.props && n.props['data-search-section'] === 'local')
    assert.equal(localSections.length, 1)
    const localText = JSON.stringify(localSections[0])
    assert.ok(
      !localText.includes('"#1"') && !localText.includes('帮我加缓存重试机制'),
      'AI-picked turn #1 must be excluded from local hits',
    )
    assert.ok(localText.includes('检查重试超时配置'), 'non-AI turn #2 stays in local hits')

    const aiItems = findAll(treeActive, (n) => n.props && String(n.props.className || '').includes('is-ai-match'))
    assert.equal(aiItems.length, 1)
    aiItems[0].props.onClick()
    assert.equal(jumps.length, 1)
    assert.equal(jumps[0].target.turn, 1)
    assert.equal(
      jumps[0].opts && jumps[0].opts.expandToFull,
      true,
      'clicking search/AI hit must expand target turn to full text',
    )
  },
)

await run(
  'Wave 1 Bug #1 + #4 + CSS 4-state: crisp inline SVGs (no white-box data-fm-icon), dark toggles visible, light expand button visible, zero spinner backdrop-filter',
  async () => {
    const unitSrc = await fsp.readFile(path.join(pkgRoot, 'src/ai/unit-view.js'), 'utf8')
    for (const bad of [
      "'data-fm-icon': 'compact-mode'",
      "'data-fm-icon': 'timeline-mode'",
      "'data-fm-icon': 'turn-search'",
      "'data-fm-icon': 'ai-settings'",
    ]) {
      assert.ok(!unitSrc.includes(bad), `unit-view.js must not use masked white-box attribute ${bad}`)
    }
    assert.ok(!unitSrc.includes("data-ai-action': 'compact-mode'"), 'compact-mode toolbar button moved to context menu')
    assert.ok(unitSrc.includes('renderTimelineIcon()'))
    assert.ok(unitSrc.includes('renderSearchIcon()'))
    assert.ok(unitSrc.includes('renderGearIcon()'))

    // Dark toggle uses explicit green (#30d158), NOT var(--dsw-alias-brand-primary) which is white in DSH dark host.
    const toggleOnRule = AI_CSS.match(/\.fm-ai-settings-toggle\.is-on\{[^}]*\}/)
    assert.ok(toggleOnRule && toggleOnRule[0].includes('#30d158') && !toggleOnRule[0].includes('brand-primary'))

    // Light expand button and brand token explicitly defined in LIGHT_THEME_CSS.
    assert.ok(LIGHT_THEME_CSS.includes('--dsw-alias-brand-primary:#2563eb'))
    assert.ok(LIGHT_THEME_CSS.includes('.fm-ai-compact-action.is-compact-active{color:#2563eb}'))

    // Spinner, toast, and AI search bar defined in both dark & light CSS without per-bubble backdrop-filter.
    for (const sel of ['.fm-ai-compact-spinner', '.fm-ai-panel-toast', '.fm-ai-search-ai-bar']) {
      assert.ok(AI_CSS.includes(sel), `AI_CSS missing ${sel}`)
      assert.ok(LIGHT_THEME_CSS.includes(sel), `LIGHT_THEME_CSS missing ${sel}`)
    }
    const spinnerRule = AI_CSS.match(/\.fm-ai-compact-spinner\{[^}]*\}/)
    assert.ok(spinnerRule && !spinnerRule[0].includes('backdrop-filter'))
  },
)

await run(
  'Review Fix #1: onTabMergeCommit returns boolean and finishMove falls back to geometry commit on false',
  async () => {
    const appSrc = await fsp.readFile(path.join(pkgRoot, 'src/app.js'), 'utf8')
    assert.ok(
      appSrc.includes('return tabActionsRef.mergeWindowTabs(sourceWinId, targetWinId)'),
      'app.js onTabMergeCommit must return mergeWindowTabs boolean',
    )
    assert.ok(
      appSrc.includes('return tabActionsRef.moveTabBetweenWindows(sourceWinId'),
      'app.js onTabMergeCommit must return moveTabBetweenWindows boolean',
    )

    const prevWin = globalThis.window
    const prevDoc = globalThis.document
    const listeners = new Map()
    const patched = []
    const makeNode = (id, z, rect) => ({
      style: {
        zIndex: String(z),
        transform: '',
        willChange: '',
        opacity: '',
        left: rect.left + 'px',
        top: rect.top + 'px',
      },
      classList: { contains: () => false },
      getAttribute: (k) => (k === 'data-win-id' ? id : null),
      getBoundingClientRect: () => rect,
      querySelector: () => null,
    })
    const srcNode = makeNode('w1', 20, { left: 50, top: 50, right: 550, bottom: 450, width: 500, height: 400 })
    const dstNode = makeNode('w2', 10, { left: 400, top: 100, right: 900, bottom: 500, width: 500, height: 400 })
    globalThis.window = {
      innerWidth: 1440,
      innerHeight: 900,
      addEventListener: (ev, fn) => listeners.set(ev, fn),
      removeEventListener: (ev) => listeners.delete(ev),
    }
    globalThis.document = {
      querySelector: () => null,
      querySelectorAll: (sel) => (sel === '.fm-win' ? [dstNode, srcNode] : []),
    }
    try {
      const wd = createWindowDrag({
        patchWindow: (id, patch) => patched.push({ id, patch }),
        bringToFront: () => {},
        shield: { show: () => {}, hide: () => {} },
        onTabMergePreview: () => {},
        onTabMergeCommit: () => false,
      })
      wd.onHeadDown(
        {
          button: 0,
          clientX: 100,
          clientY: 65,
          target: { closest: () => null },
          currentTarget: { closest: () => srcNode },
          preventDefault: () => {},
        },
        { id: 'w1', kind: 'folder', x: 50, y: 50, w: 500, h: 400 },
      )
      listeners.get('pointermove')({ clientX: 520, clientY: 130 })
      listeners.get('pointerup')({})
      assert.equal(patched.length, 1, 'failed merge must commit moved window geometry instead of snapping back')
      assert.equal(patched[0].id, 'w1')
    } finally {
      globalThis.window = prevWin
      globalThis.document = prevDoc
    }
  },
)

await run(
  'Review Fix #2 & #3: AiUnitView gates lazyTargets behind hydrate settlement and clears pendingJump cleanly',
  async () => {
    const h = (type, props, ...children) => ({
      type,
      props: props || {},
      children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false),
    })
    const makeStatefulReact = () => {
      const states = []
      const refs = []
      const effects = []
      const effectDeps = []
      let sIdx = 0
      let rIdx = 0
      let eIdx = 0
      const api = {
        begin() {
          sIdx = 0
          rIdx = 0
          eIdx = 0
        },
        flushEffects() {
          const toRun = effects.splice(0, effects.length)
          for (const fn of toRun) fn()
        },
        useState(init) {
          const idx = sIdx++
          if (!(idx in states)) states[idx] = typeof init === 'function' ? init() : init
          return [
            states[idx],
            (v) => {
              states[idx] = typeof v === 'function' ? v(states[idx]) : v
            },
          ]
        },
        useRef(init) {
          const idx = rIdx++
          if (!(idx in refs)) refs[idx] = { current: init }
          return refs[idx]
        },
        useMemo(fn) {
          return fn()
        },
        useCallback(fn) {
          return fn
        },
        useEffect(fn, deps) {
          const idx = eIdx++
          const prev = effectDeps[idx]
          const changed = !deps || !prev || deps.length !== prev.length || deps.some((d, i) => !Object.is(d, prev[i]))
          if (changed) {
            effectDeps[idx] = deps ? deps.slice() : null
            effects.push(fn)
          }
        },
        useLayoutEffect(fn, deps) {
          api.useEffect(fn, deps)
        },
        memo(comp) {
          return comp
        },
      }
      return api
    }

    const longCached = '已缓存历史长消息内容。'.repeat(50)
    const longUncached = '未缓存历史长消息内容。'.repeat(50)
    const cachedHash = turnAnswerHash(longCached)
    const rpcCalls = []
    let resolveHydrate = null
    const summaryClient = createTurnSummaryClient({
      rpc: (action, payload) => {
        rpcCalls.push({ action, payload })
        if (action === 'aiTurnSummaryGet') {
          return new Promise((resolve) => {
            resolveHydrate = () =>
              resolve({
                ok: true,
                summaries: {
                  2: { seq: 2, answerHash: cachedHash, title22: '已缓存标题', summary200: '已缓存标题\n\n· 要点' },
                },
              })
          })
        }
        if (action === 'aiTurnSummaryRequest') {
          return Promise.resolve({
            ok: true,
            status: 'ready',
            cached: false,
            summary: {
              seq: payload.seq,
              turn: payload.turn,
              answerHash: turnAnswerHash(payload.text),
              title22: '新压缩',
              summary200: '新压缩\n\n· 详情',
            },
          })
        }
        return Promise.resolve({ ok: true })
      },
    })

    const React = makeStatefulReact()
    const flowNodes = new Map()
    const scrollMemory = new Map()
    const rowsView = {
      ConversationRow: (p) =>
        h('div', { className: 'stub-row', compactLoading: p.compactLoading, compactSummary: p.compactSummary }),
      TurnTailRow: () => h('div', null),
      ReasoningBlock: () => h('div', null),
      RunningTail: () => h('div', null),
    }
    const { TimelineView } = createTimelineView({ h, React, primitives: {} })
    const { AiUnitView } = createAiUnitView({
      h,
      React,
      rowsView,
      TimelineView,
      flowNodes,
      scrollMemory,
      turnSummaryClient: summaryClient,
      getSettings: () => ({
        ai: { panelCompactDefault: true, panelAutoPrecompress: true, panelAiSearchEnabled: true },
      }),
      getDragSelection: () => [],
      setFlowPinned: () => {},
      isFlowPinned: () => true,
      scrollToEnd: () => {},
      baseName: (p) => String(p || ''),
      rpc: async () => ({ ok: true }),
      setTip: () => {},
      setDropTarget: () => {},
      clearDropTarget: () => {},
      hideDropTip: () => {},
      focusWindowInput: () => {},
      references: { add: () => {} },
      openInHost: () => {},
      forkAtMessage: async () => {},
    })

    const win = {
      id: 'w1',
      path: 'D:\\repo',
      ai: {
        sessionId: 's1',
        busy: false,
        loading: false,
        conv: {
          sessionId: 's1',
          rows: [
            { kind: 'user', key: 'seq:1', seq: 1, text: 'q1' },
            { kind: 'assistant', key: 'seq:2', seq: 2, turn: 1, blocks: [{ type: 'text', text: longCached }] },
            { kind: 'user', key: 'seq:3', seq: 3, text: 'q2' },
            { kind: 'assistant', key: 'seq:4', seq: 4, turn: 2, blocks: [{ type: 'text', text: longUncached }] },
            { kind: 'user', key: 'seq:5', seq: 5, text: 'q3' },
            { kind: 'assistant', key: 'seq:6', seq: 6, turn: 3, blocks: [{ type: 'text', text: '最新回复' }] },
          ],
        },
      },
    }

    // Render 1: cold open -> fires ONLY aiTurnSummaryGet, ZERO aiTurnSummaryRequest before hydrate resolves!
    React.begin()
    const tree1 = AiUnitView({ win })
    React.flushEffects()
    assert.equal(rpcCalls.filter((c) => c.action === 'aiTurnSummaryGet').length, 1)
    assert.equal(
      rpcCalls.filter((c) => c.action === 'aiTurnSummaryRequest').length,
      0,
      'must NOT fire lazy aiTurnSummaryRequest before initial SQLite hydrate settles',
    )
    assert.ok(!JSON.stringify(tree1).includes('"compactLoading":true'), 'must NOT flash spinner on cached turns')

    // Resolve hydrate -> Render 2 -> Wave 1.5 removed viewport lazy compression: MUST fire ZERO aiTurnSummaryRequest!
    resolveHydrate()
    await new Promise((r) => setTimeout(r, 10))
    React.begin()
    AiUnitView({ win })
    React.flushEffects()
    await new Promise((r) => setTimeout(r, 10))
    const reqCalls = rpcCalls.filter((c) => c.action === 'aiTurnSummaryRequest')
    assert.equal(
      reqCalls.length,
      0,
      'Wave 1.5: opening/rendering old session must NOT fire background viewport lazy aiTurnSummaryRequest',
    )

    // Verify Timeline card click jumps and settles/clears pendingJump cleanly.
    const findByAttr = (node, attr, val) => {
      if (!node || typeof node !== 'object') return null
      if (node.props && node.props[attr] === val) return node
      for (const c of node.children || []) {
        const hit = findByAttr(c, attr, val)
        if (hit) return hit
      }
      return null
    }
    const fakeFlow = {
      scrollTop: 500,
      scrollHeight: 2000,
      clientHeight: 400,
      clientWidth: 320,
      getBoundingClientRect: () => ({ top: 0, height: 400 }),
      querySelectorAll: () => [],
      querySelector: (sel) =>
        sel.includes('seq:2')
          ? {
              hidden: false,
              getBoundingClientRect: () => ({ top: 150, height: 100 }),
            }
          : null,
    }
    flowNodes.set('w1', fakeFlow)
    React.begin()
    const tOpen = AiUnitView({ win })
    findByAttr(tOpen, 'data-ai-action', 'timeline-mode').props.onClick()
    React.begin()
    const tTimeline = AiUnitView({ win })
    const findTimelineItem = (node) => {
      if (!node || typeof node !== 'object') return null
      if (typeof node.type === 'function' && node.type.name === 'TimelineView') {
        return findTimelineItem(node.type(node.props))
      }
      if (node.props && String(node.props.className || '').includes('fm-ai-timeline-item')) return node
      for (const c of node.children || []) {
        const hit = findTimelineItem(c)
        if (hit) return hit
      }
      return null
    }
    const tlCard = findTimelineItem(tTimeline)
    assert.ok(tlCard, 'timeline view must render cards')
    tlCard.props.onClick()
    React.begin()
    AiUnitView({ win })
    React.flushEffects()
    React.begin()
    AiUnitView({ win })
    React.flushEffects()
    assert.ok(
      scrollMemory.get('ai|w1|s1') && scrollMemory.get('ai|w1|s1').pinned === false,
      'timeline jump unpins flow',
    )

    summaryClient.dispose()
  },
)

await run(
  'Review Fix #4: cancelBatch prevents in-flight poll revival and reports Host newlyCompressed accurately',
  async () => {
    const compressEvents = []
    let pollCalls = 0
    let resolveInflightPoll = null
    const client = createTurnSummaryClient({
      rpc: async (action, payload) => {
        if (action === 'aiTurnSummaryBatch' && !payload.statusOnly) {
          return {
            ok: true,
            running: true,
            jobId: 'job-1',
            sessionId: 's1',
            total: 4,
            done: 0,
            newlyCompressed: 0,
            status: 'running',
          }
        }
        if (action === 'aiTurnSummaryBatch' && payload.statusOnly) {
          pollCalls += 1
          return new Promise((resolve) => {
            resolveInflightPoll = () =>
              resolve({
                ok: true,
                running: true,
                jobId: 'job-1',
                sessionId: 's1',
                total: 4,
                done: 1,
                newlyCompressed: 1,
                status: 'running',
              })
          })
        }
        if (action === 'aiTurnSummaryCancel') {
          return {
            ok: true,
            cancelled: true,
            status: {
              ok: true,
              running: false,
              jobId: 'job-1',
              sessionId: 's1',
              total: 4,
              done: 3,
              newlyCompressed: 2,
              status: 'cancelled',
            },
          }
        }
        if (action === 'aiTurnSummaryGet') {
          return { ok: true, summaries: {} }
        }
        return { ok: true }
      },
    })
    client.subscribeCompressEvents((ev) => compressEvents.push(ev))
    await client.startBatch('s1', [
      { seq: 10, turn: 1, text: 'A'.repeat(450) },
      { seq: 20, turn: 2, text: 'B'.repeat(450) },
    ])
    await client.cancelBatch('s1')
    assert.equal(compressEvents.length, 1)
    assert.equal(compressEvents[0].count, 2)
    assert.equal(client.getBatch('s1').running, false)
    if (resolveInflightPoll) {
      resolveInflightPoll()
      await new Promise((r) => setTimeout(r, 20))
    }
    assert.equal(client.getBatch('s1').running, false)
    assert.equal(pollCalls, 0)
    client.dispose()
  },
)

await run(
  'Review Fix #5: Tier 2 diff supports apply_patch, isolates evTurn=0 across turns, and applyTurnTails exposes diffSeq',
  async () => {
    const patchDiff = buildUnifiedDiffFromToolCalls(
      [
        {
          name: 'apply_patch',
          arguments: JSON.stringify({
            patch: '*** Begin Patch\n*** Update File: src/foo.js\n@@ -1,2 +1,2 @@\n-oldLine\n+newLine\n*** End Patch',
          }),
        },
      ],
      'src/foo.js',
      'D:\\repo',
    )
    assert.ok(patchDiff && patchDiff.unifiedDiff.includes('+newLine') && patchDiff.unifiedDiff.includes('-oldLine'))
    assert.equal(patchDiff.added, 1)
    assert.equal(patchDiff.removed, 1)

    const diffSvc = createAiTurnDiffService({
      sessionController: {
        events: async () => ({
          records: [
            { seq: 1, type: 'user/message', data: {} },
            { seq: 2, type: 'turn/start', data: { turn: 1 } },
            {
              seq: 3,
              type: 'tool/call',
              data: {
                name: 'edit',
                arguments: JSON.stringify({ path: 'src/a.js', old_string: 'x', new_string: 'turn1' }),
              },
            },
            { seq: 4, type: 'user/message', data: {} },
            { seq: 5, type: 'turn/start', data: { turn: 2 } },
            {
              seq: 6,
              type: 'assistant/message',
              turn: 2,
              data: { turn: 2, message: { content: [{ type: 'text', text: 'no edit in turn 2' }] } },
            },
          ],
        }),
      },
      execGitDiff: async () => ({ ok: false, stdout: '' }),
    })
    const turn2Res = await diffSvc.getTurnDiff({
      sessionId: 's1',
      seq: 6,
      turn: 2,
      filePath: 'src/a.js',
      cwd: 'D:\\repo',
    })
    assert.equal(turn2Res.available, false, 'Turn 1 untagged edit must not bleed into Turn 2 diff')

    const rows = [
      { kind: 'user', key: 'seq:1', seq: 1, text: 'q' },
      { kind: 'assistant', key: 'seq:10', seq: 10, turn: 1, blocks: [{ type: 'text', text: '先回复' }] },
      {
        kind: 'tool',
        key: 'call:1',
        seq: 12,
        turn: 1,
        name: 'edit',
        status: 'ok',
        arguments: JSON.stringify({ path: 'src/b.js', old_string: '1', new_string: '2' }),
      },
    ]
    const res = applyTurnTails(rows, { source: rows })
    assert.equal(res.tails[0].seq, 10)
    assert.equal(res.tails[0].diffSeq, 12)
  },
)

if (failures.length > 0) {
  console.error(`ai-panel-wave1-fixes unit: ${failures.length} failed`)
  for (const failure of failures) console.error('  FAIL ' + failure)
  process.exit(1)
}
console.log(`ai-panel-wave1-fixes unit: ${passed} checks passed`)

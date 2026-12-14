// Regression unit tests for the Wave 1 polish batch:
// - SQLite per-session search history + AI search result cache
// - Prism Gazette-grade aiTurnDiff (mandatory signal arg, manifest/patch modes, clean-tree commit fallback, commit chips)
// - Persistent search state across jumps + empty-input history popover
// - Temporary auto-compress protection + "回到跳转前" + interactive toaster
// - Long user message (>300 chars) auto-fold + optional LLM compression + shared sibling window state
// - Capsule buttons + eager Diff CSS
// - Centered elongated expand button + compact message image thumbnails (<=3 + "还有N张" + lightbox) + smooth scroll to start on toggle
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createAiTurnSummaryStore } from '../lib/ai-turn-summary-store.js'
import { createAiTurnSearchService, computeSearchCacheKey } from '../lib/ai-turn-search.js'
import { createAiTurnSummaryService, AI_PANEL_USER_COMPRESS_MIN_CHARS } from '../lib/ai-turn-summary-service.js'
import { createAiTurnDiffService } from '../lib/ai-turn-diff.js'
import { applyTurnTails, collectTurnCommits } from '../src/ai/native-rows.js'
import { createRowsView } from '../src/ai/rows-view.js'
import { createTurnSearchBar } from '../src/ai/turn-search.js'
import {
  USER_AUTO_FOLD_CHARS,
  collectCompactMessageImages,
  computeProtectedRange,
  createTurnSummaryClient,
  extractMarkdownImages,
  isSeqProtected,
  truncateUserPreview,
  turnAnswerHash,
} from '../src/ai/turn-summary-client.js'
import { createAiUnitView } from '../src/ai/unit-view.js'
import { computeRowWindow } from '../src/ai/row-virtualizer.js'
import { sameConversationRowProps } from '../src/ai/row-memo.js'
import { PREVIEW_CSS } from '../src/ui/styles/preview-trash.js'
import { AI_CSS } from '../src/ui/styles/ai.js'
import { LIGHT_THEME_CSS } from '../src/ui/styles-light.js'
import { DEFAULT_SETTINGS, sanitizeSettings } from '../src/core/settings-schema.js'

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

function materialize(node) {
  if (!node || typeof node !== 'object') return node
  if (Array.isArray(node)) return node.map(materialize)
  if (typeof node.type === 'function') {
    return materialize(node.type(Object.assign({}, node.props, { children: node.children })))
  }
  return Object.assign({}, node, {
    children: Array.isArray(node.children) ? node.children.map(materialize) : [],
  })
}

function findAll(node, pred, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const item of node) findAll(item, pred, out)
    return out
  }
  if (typeof node.type === 'function') {
    const rendered = node.type(Object.assign({}, node.props, { children: node.children }))
    return findAll(rendered, pred, out)
  }
  if (pred(node)) out.push(node)
  if (Array.isArray(node.children)) {
    for (const child of node.children) findAll(child, pred, out)
  }
  return out
}

function textOf(node) {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (typeof node === 'object') {
    if (typeof node.type === 'function') {
      return textOf(node.type(Object.assign({}, node.props, { children: node.children })))
    }
    return Array.isArray(node.children) ? node.children.map(textOf).join('') : ''
  }
  return ''
}

function makeStatefulReact() {
  const states = []
  const refs = []
  const memos = []
  const effectDeps = []
  let effects = []
  let sIdx = 0
  let rIdx = 0
  let mIdx = 0
  let eIdx = 0
  const api = {
    Fragment: 'fragment',
    reset() {
      sIdx = 0
      rIdx = 0
      mIdx = 0
      eIdx = 0
      effects = []
    },
    flushEffects() {
      const pending = effects.slice()
      effects = []
      for (const fn of pending) fn()
    },
    useState(init) {
      const idx = sIdx++
      if (idx >= states.length) states.push(typeof init === 'function' ? init() : init)
      const setter = (val) => {
        states[idx] = typeof val === 'function' ? val(states[idx]) : val
      }
      return [states[idx], setter]
    },
    useRef(init) {
      const idx = rIdx++
      if (idx >= refs.length) refs.push({ current: init })
      return refs[idx]
    },
    useMemo(fn, deps) {
      const idx = mIdx++
      const prev = memos[idx]
      if (
        !prev ||
        !deps ||
        !prev.deps ||
        deps.length !== prev.deps.length ||
        deps.some((d, i) => !Object.is(d, prev.deps[i]))
      ) {
        const value = fn()
        memos[idx] = { deps: deps ? deps.slice() : null, value }
        return value
      }
      return prev.value
    },
    useCallback(fn, deps) {
      return api.useMemo(() => fn, deps)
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

const FAKE_CATALOG = {
  groups: [
    {
      id: 'deepseek',
      models: [{ id: 'deepseek-flash', name: 'DeepSeek Flash', reasoning: { efforts: ['none', 'low'] } }],
    },
  ],
  default: { provider: 'deepseek', model: 'deepseek-flash' },
}

// ---------------------------------------------------------------------------
// 1. SQLite search_history (per-session, max 20, clear) & search_cache (0ms AI hit)
// ---------------------------------------------------------------------------
await run('SQLite search_history & search_cache persist per session and serve 0ms AI search hits', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fm-search-db-'))
  let clock = 1000
  const store = createAiTurnSummaryStore({
    getSummaryDir: async () => dir,
    now: () => {
      clock += 10
      return clock
    },
  })
  try {
    // Record 23 entries for s1 -> capped at 20 newest, isolated from s2.
    for (let i = 1; i <= 23; i += 1) {
      await store.recordSearchHistory({ sessionId: 's1', kind: i % 2 === 0 ? 'ai' : 'keyword', query: `q-${i}` })
    }
    await store.recordSearchHistory({ sessionId: 's2', kind: 'keyword', query: 'other-session' })
    const s1Hist = await store.listSearchHistory('s1', 20)
    assert.equal(s1Hist.length, 20)
    assert.equal(s1Hist[0].query, 'q-23')
    assert.equal(s1Hist[19].query, 'q-4')
    const s2Hist = await store.listSearchHistory('s2', 20)
    assert.equal(s2Hist.length, 1)
    assert.equal(s2Hist[0].query, 'other-session')

    // Re-recording an existing query bumps it to the top without duplicating.
    await store.recordSearchHistory({ sessionId: 's1', kind: 'keyword', query: 'q-5' })
    const bumped = await store.listSearchHistory('s1', 20)
    assert.equal(bumped.length, 20)
    assert.equal(bumped[0].query, 'q-5')

    // AI search service caches results in SQLite and skips LLM on identical repeat search.
    let llmCalls = 0
    const searchSvc = createAiTurnSearchService({
      store,
      llm: () => ({
        async *stream() {
          llmCalls += 1
          yield { type: 'text-delta', delta: JSON.stringify({ matches: [{ turn: 2, reason: '第2轮引入认证模块' }] }) }
        },
      }),
      sessionController: () => ({
        async modelCatalog() {
          return FAKE_CATALOG
        },
      }),
      readSettings: async () => sanitizeSettings(DEFAULT_SETTINGS),
    })

    const digest = [
      {
        turn: 1,
        seq: 10,
        userExcerpt: '初始化项目',
        title22: '项目搭建',
        summary200: '初始化了基础框架',
        changedFiles: [],
      },
      {
        turn: 2,
        seq: 20,
        userExcerpt: '加上认证',
        title22: '新增认证模块',
        summary200: '新增 JWT 认证与中间件',
        changedFiles: ['auth.js'],
      },
    ]
    const first = await searchSvc.search({
      sessionId: 's2',
      query: '哪一轮引入了认证',
      localCandidateTurns: [2],
      turnsDigest: digest,
    })
    assert.equal(first.ok, true)
    assert.equal(first.cached, false)
    assert.equal(llmCalls, 1)
    assert.equal(first.matches.length, 1)
    assert.equal(first.matches[0].turn, 2)

    // Repeat call: 0ms SQLite hit, zero extra LLM calls.
    const second = await searchSvc.search({
      sessionId: 's2',
      query: '哪一轮引入了认证',
      localCandidateTurns: [2],
      turnsDigest: digest,
    })
    assert.equal(second.ok, true)
    assert.equal(second.cached, true)
    assert.equal(llmCalls, 1)
    assert.equal(second.matches[0].turn, 2)

    // History for s2 automatically recorded the AI search query.
    const s2AfterAi = await store.listSearchHistory('s2', 20)
    assert.equal(s2AfterAi[0].kind, 'ai')
    assert.equal(s2AfterAi[0].query, '哪一轮引入了认证')

    // Changing turnsDigest (e.g., after loading more turns) invalidates turnsSig and calls LLM again.
    const k1 = computeSearchCacheKey({ query: '哪一轮引入了认证', localCandidateTurns: [2], turnsDigest: digest })
    const extended = digest.concat([
      { turn: 3, seq: 30, userExcerpt: '新增轮次', title22: '新增轮次', summary200: '新增内容', changedFiles: [] },
    ])
    const k2 = computeSearchCacheKey({ query: '哪一轮引入了认证', localCandidateTurns: [2], turnsDigest: extended })
    assert.equal(k1.queryHash, k2.queryHash)
    assert.notEqual(k1.turnsSig, k2.turnsSig)

    await store.clearSearchHistory('s1')
    assert.equal((await store.listSearchHistory('s1', 20)).length, 0)
    assert.equal((await store.listSearchHistory('s2', 20)).length, 2)
  } finally {
    await store.close()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 2. Bug #1: aiTurnDiff passes mandatory AbortSignal to controller.events,
//    supports Prism Gazette commit manifest/patch & clean-tree commit fallback,
//    and collectTurnCommits + ChangedFilesCard render clickable Commit Chips.
// ---------------------------------------------------------------------------
await run('aiTurnDiff passes signal to controller.events and supports manifest/commit fallback', async () => {
  let receivedSignal = null
  const svcWithEvents = createAiTurnDiffService({
    workspaceChanges: () => null,
    sessionController: () => ({
      async events(_params, signal) {
        receivedSignal = signal
        if (!signal || typeof signal.aborted !== 'boolean') {
          throw new TypeError("Cannot read properties of undefined (reading 'aborted')")
        }
        return {
          records: [
            { seq: 4, type: 'turn/start', data: { turn: 3 } },
            {
              seq: 5,
              type: 'assistant/message',
              data: {
                message: {
                  role: 'assistant',
                  content: [
                    {
                      type: 'tool-call',
                      name: 'edit',
                      arguments: JSON.stringify({ path: 'src/x.js', oldText: 'a = 1', newText: 'a = 2' }),
                    },
                  ],
                },
              },
            },
          ],
        }
      },
    }),
  })
  const tier2 = await svcWithEvents.getTurnDiff({
    sessionId: 's1',
    seq: 6,
    turn: 3,
    filePath: 'src/x.js',
    cwd: 'D:\\repo',
  })
  assert.ok(
    receivedSignal && typeof receivedSignal.aborted === 'boolean',
    'Tier 2 must pass AbortSignal to controller.events',
  )
  assert.equal(tier2.available, true)
  assert.equal(tier2.source, 'tool-hunks')
  assert.ok(tier2.unifiedDiff.includes('+a = 2'))

  // Manifest mode + single-file commit patch + clean-working-tree commit fallback + synthetic new file.
  const extractCalls = []
  const svcGit = createAiTurnDiffService({
    workspaceChanges: () => null,
    sessionController: () => ({
      async events(_p, _s) {
        return { records: [] }
      },
    }),
    extractGitDiff: async (opts) => {
      extractCalls.push(opts)
      if (opts.mode === 'manifest' && opts.commit === '5b99451') {
        return {
          ok: true,
          mode: 'manifest',
          path: '5b99451',
          commit: '5b99451',
          gitRoot: 'D:\\repo',
          pathScope: 'repo',
          files: [{ file: 'src/app.js', status: 'M', added: 10, removed: 2, binary: false, generated: false }],
          totalFileCount: 1,
          truncated: false,
        }
      }
      if (opts.commit === '5b99451' && opts.relPath === 'src/app.js') {
        return {
          ok: true,
          mode: 'patch',
          path: 'src/app.js',
          commit: '5b99451',
          gitRoot: 'D:\\repo',
          unifiedDiff: 'diff --git a/src/app.js b/src/app.js\n@@ -1 +1 @@\n-old\n+new\n',
          binary: false,
          isPureAddOrDelete: false,
          truncated: false,
        }
      }
      if (!opts.commit && opts.relPath === 'src/new-untracked.js') {
        return {
          ok: true,
          path: 'src/new-untracked.js',
          gitRoot: 'D:\\repo',
          oldText: null,
          newText: 'export const fresh = true\n',
          unifiedDiff: '',
          isPureAddOrDelete: true,
          binary: false,
          truncated: false,
        }
      }
      // Clean working tree (oldText === newText, unifiedDiff === '')
      return {
        ok: true,
        path: opts.relPath,
        gitRoot: 'D:\\repo',
        oldText: 'same',
        newText: 'same',
        unifiedDiff: '',
        isPureAddOrDelete: false,
        binary: false,
        truncated: false,
      }
    },
    execGitLastCommit: async () => '5b99451',
  })

  const manifest = await svcGit.getTurnDiff({ cwd: 'D:\\repo', commit: '5b99451', mode: 'manifest' })
  assert.equal(manifest.ok, true)
  assert.equal(manifest.mode, 'manifest')
  assert.equal(manifest.files.length, 1)
  assert.equal(manifest.files[0].file, 'src/app.js')

  const commitPatch = await svcGit.getTurnDiff({
    cwd: 'D:\\repo',
    commit: '5b99451',
    filePath: 'src/app.js',
    mode: 'patch',
    pathScope: 'repo',
  })
  assert.equal(commitPatch.ok, true)
  assert.equal(commitPatch.source, 'git-commit')
  assert.ok(commitPatch.unifiedDiff.includes('+new'))

  // Clean working tree automatically falls back to last commit touching src/app.js!
  const cleanTreeRes = await svcGit.getTurnDiff({
    sessionId: 's1',
    seq: 10,
    turn: 2,
    cwd: 'D:\\repo',
    filePath: 'src/app.js',
  })
  assert.equal(cleanTreeRes.available, true)
  assert.equal(cleanTreeRes.source, 'git-commit')
  assert.equal(cleanTreeRes.commit, '5b99451')

  // Untracked new file synthesizes oldText/newText diffs array!
  const newFileRes = await svcGit.getTurnDiff({
    sessionId: 's1',
    seq: 11,
    turn: 2,
    cwd: 'D:\\repo',
    filePath: 'src/new-untracked.js',
  })
  assert.equal(newFileRes.available, true)
  assert.equal(newFileRes.source, 'git-diff')
  assert.equal(Array.isArray(newFileRes.diffs), true)
  assert.equal(newFileRes.diffs[0].oldText, null)
  assert.ok(newFileRes.diffs[0].newText.includes('fresh = true'))
})

await run('collectTurnCommits extracts commits onto turn-tail and ChangedFilesCard renders Commit Chips', async () => {
  const sourceRows = [
    { kind: 'user', key: 'seq:1', seq: 1, text: '提交一下' },
    {
      kind: 'tool',
      key: 'tool:1',
      seq: 2,
      turn: 1,
      name: 'bash',
      status: 'ok',
      arguments: JSON.stringify({ command: 'git commit -m "fix: polish diff"' }),
      result: '[main 5b99451] fix: polish diff\n 3 files changed, 42 insertions(+), 5 deletions(-)\n',
    },
    {
      kind: 'tool',
      key: 'tool:2',
      seq: 3,
      turn: 1,
      name: 'bash',
      status: 'error',
      arguments: JSON.stringify({ command: 'git commit -m "bad"' }),
      result: '[main deadbee] should be ignored because status=error',
    },
    { kind: 'assistant', key: 'seq:4', seq: 4, turn: 1, blocks: [{ type: 'text', text: '已提交。' }] },
  ]
  const commitsMap = collectTurnCommits(sourceRows)
  assert.equal(commitsMap.get(1).length, 1)
  assert.equal(commitsMap.get(1)[0].shortSha, '5b99451')
  assert.equal(commitsMap.get(1)[0].subject, 'fix: polish diff')

  const applied = applyTurnTails(sourceRows, { source: sourceRows })
  assert.equal(applied.tails.length, 1)
  assert.equal(applied.tails[0].commits.length, 1)
  assert.equal(applied.tails[0].commits[0].sha, '5b99451')

  const React = makeStatefulReact()
  const rowsView = createRowsView({ h, React, rpc: async () => ({ ok: false }) })
  let clickedCommit = null
  const tree = rowsView.ChangedFilesCard({
    sessionId: 's1',
    seq: 0,
    turnSeq: 4,
    turn: 1,
    cwd: 'D:\\repo',
    commits: applied.tails[0].commits,
    onPreviewCommitDiff: (payload) => {
      clickedCommit = payload
    },
  })
  const chips = findAll(tree, (n) => n.props && n.props['data-commit-sha'] === '5b99451')
  assert.equal(chips.length, 1)
  chips[0].props.onClick({ stopPropagation: () => {} })
  assert.equal(clickedCommit.commit, '5b99451')
  assert.equal(clickedCommit.subject, 'fix: polish diff')
})

// ---------------------------------------------------------------------------
// 3. Persistent Search State + Empty-Input History Popover + Clear History
// ---------------------------------------------------------------------------
await run(
  'TurnSearchBar preserves search state across jump/reopen and displays history popover when empty',
  async () => {
    const summaryClient = createTurnSummaryClient({ rpc: async () => ({ ok: true }) })
    const rpcCalls = []
    let history = [
      { kind: 'ai', query: '哪一轮加了缓存', updatedAt: 200 },
      { kind: 'keyword', query: 'sqlite', updatedAt: 100 },
    ]
    const rpc = async (action, payload) => {
      rpcCalls.push({ action, payload })
      if (action === 'aiTurnSearchHistory') {
        if (payload.op === 'clear') history = []
        if (payload.op === 'add') {
          history = [{ kind: payload.kind, query: payload.query, updatedAt: Date.now() }].concat(
            history.filter((x) => !(x.kind === payload.kind && x.query === payload.query)),
          )
        }
        return { ok: true, items: history }
      }
      return { ok: true, matches: [] }
    }

    const turns = [
      {
        turn: 1,
        seq: 10,
        anchorKey: 'seq:10',
        userText: '聊聊 sqlite 缓存',
        userExcerpt: '聊聊 sqlite 缓存',
        fullText: '实现了 sqlite 持久化',
        changedFiles: [],
      },
    ]

    // Mount 1: empty input shows history popover once history RPC resolves.
    const React1 = makeStatefulReact()
    const { TurnSearchBar: Search1 } = createTurnSearchBar({ h, React: React1, rpc })
    let jumped = null
    let closed = false
    const render1 = () => {
      React1.reset()
      const tree = Search1({
        sessionId: 's1',
        turns,
        turnSummaryClient: summaryClient,
        onJumpToTurn: (t, opts) => {
          jumped = { t, opts }
        },
        onClose: () => {
          closed = true
        },
      })
      React1.flushEffects()
      return tree
    }
    render1()
    await new Promise((r) => setTimeout(r, 10))
    const withHistory = render1()
    const histBox = findAll(withHistory, (n) => n.props && n.props['data-search-history'] === '1')
    assert.equal(histBox.length, 1, 'empty input should display search history popover')
    assert.ok(textOf(histBox[0]).includes('哪一轮加了缓存'))
    assert.ok(textOf(histBox[0]).includes('sqlite'))

    // Type query -> click local hit -> closes overlay with fromSearch: true, preserving state in summaryClient!
    const input = findAll(withHistory, (n) => n.type === 'input' && n.props.className === 'fm-ai-search-input')[0]
    input.props.onChange({ target: { value: 'sqlite' } })
    const afterType = render1()
    const hitBtn = findAll(
      afterType,
      (n) => n.type === 'button' && String(n.props.className || '').includes('fm-ai-search-item'),
    )[0]
    assert.ok(hitBtn, 'local hit for sqlite should appear')
    hitBtn.props.onClick()
    assert.equal(closed, true)
    assert.equal(jumped.opts.fromSearch, true)
    assert.equal(summaryClient.getSearchState('s1').query, 'sqlite')

    // Mount 2 (simulating reopening search after jumping): query is automatically restored!
    const React2 = makeStatefulReact()
    const { TurnSearchBar: Search2 } = createTurnSearchBar({ h, React: React2, rpc })
    React2.reset()
    const reopened = Search2({ sessionId: 's1', turns, turnSummaryClient: summaryClient })
    const restoredInput = findAll(reopened, (n) => n.type === 'input' && n.props.className === 'fm-ai-search-input')[0]
    assert.equal(restoredInput.props.value, 'sqlite', 'reopening Search must restore exact pre-jump query')

    // Clear input -> history popover reappears -> click clear history button.
    restoredInput.props.onChange({ target: { value: '' } })
    React2.flushEffects()
    await new Promise((r) => setTimeout(r, 10))
    React2.reset()
    const emptyAgain = Search2({ sessionId: 's1', turns, turnSummaryClient: summaryClient })
    const clearBtn = findAll(emptyAgain, (n) => n.props && n.props['data-search-history-clear'] === '1')[0]
    assert.ok(clearBtn, 'clear search history button must exist in history popover')
    clearBtn.props.onClick()
    assert.ok(rpcCalls.some((c) => c.action === 'aiTurnSearchHistory' && c.payload.op === 'clear'))
  },
)

// ---------------------------------------------------------------------------
// 4. Temporary Auto-Compress Protection + "回到跳转前" + Interactive Toaster
// ---------------------------------------------------------------------------
await run('computeProtectedRange & isSeqProtected protect jump-target through earliest compacted turn', async () => {
  const turns = [
    { turn: 1, seq: 10, hasCache: false },
    { turn: 2, seq: 20, hasCache: false },
    { turn: 3, seq: 30, hasCache: false },
    { turn: 4, seq: 40, hasCache: true },
    { turn: 5, seq: 50, hasCache: true },
  ]
  const range = computeProtectedRange({ targetSeq: 10, turns, preJumpMaxSeq: 50 })
  assert.equal(range.active, true)
  assert.equal(range.earliestCompactedSeq, 40)
  assert.equal(range.maxProtectedSeq, 40)
  assert.equal(isSeqProtected(10, range), true)
  assert.equal(isSeqProtected(30, range), true)
  assert.equal(isSeqProtected(40, range), true)
  assert.equal(isSeqProtected(50, range), false)
})

// ---------------------------------------------------------------------------
// 5. Long User Message (>300 chars) Auto-Fold & Optional LLM Compress
// ---------------------------------------------------------------------------
await run('truncateUserPreview & ai-turn-summary-service enforce >300-char user threshold', async () => {
  assert.equal(USER_AUTO_FOLD_CHARS, 300)
  assert.equal(AI_PANEL_USER_COMPRESS_MIN_CHARS, 300)
  assert.equal(DEFAULT_SETTINGS.ai.panelFoldLongUserMessages, true)
  assert.equal(DEFAULT_SETTINGS.ai.panelCompressLongUserMessages, false)

  const shortUser = 'a'.repeat(300)
  assert.equal(truncateUserPreview(shortUser).truncated, false)
  const longUser = '用户长消息内容'.repeat(60) // 420 chars
  const preview = truncateUserPreview(longUser)
  assert.equal(preview.truncated, true)
  assert.equal(preview.totalChars, 420)
  assert.ok(preview.preview.endsWith('…'))
  assert.ok(Array.from(preview.preview).length <= 301)

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fm-user-sum-'))
  const store = createAiTurnSummaryStore({ getSummaryDir: async () => dir })
  let cardReuseChecked = false
  let llmPromptSeen = ''
  try {
    const svc = createAiTurnSummaryService({
      store,
      llm: () => ({
        async *stream(req) {
          llmPromptSeen = JSON.stringify(req)
          yield { type: 'text-delta', delta: '用户诉求摘要\n\n· 关键点一' }
        },
      }),
      readCardSummary: async () => {
        cardReuseChecked = true
        return null
      },
      sessionController: () => ({
        async modelCatalog() {
          return FAKE_CATALOG
        },
      }),
      readSettings: async () => sanitizeSettings(DEFAULT_SETTINGS),
    })

    // <=300 user message skipped when force=false.
    const skipped = await svc.requestSummary({ sessionId: 's1', seq: 1, text: shortUser, role: 'user', force: false })
    assert.equal(skipped.status, 'skipped')

    // 320-char user message compresses cleanly (even though assistant threshold is 400!) without touching assistant card summary.
    const user320 = '这是一条超过三百字的用户消息背景描述。'.repeat(20)
    const compressed = await svc.requestSummary({
      sessionId: 's1',
      seq: 3,
      text: user320,
      role: 'user',
      force: false,
      workspaceId: 'ws1',
      singleAssistantBlock: true,
    })
    assert.equal(compressed.ok, true)
    assert.equal(compressed.status, 'ready')
    assert.equal(cardReuseChecked, false, 'user message compression must not reuse assistant card summaries')
    assert.ok(llmPromptSeen.includes('【以下为用户消息原文'))
  } finally {
    await store.close()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 6. Supplementary #1, #2, #3: Centered expand button, compact image thumbnails
//    (max 3 + "还有 N 张" + lightbox), and smooth scroll to message start on toggle
// ---------------------------------------------------------------------------
await run(
  'CompactImageStrip renders max 3 thumbnails + "还有 N 张", opens lightbox, and centers expand button',
  async () => {
    const mdText = [
      '这里是说明文字：',
      '![图1](https://example.com/1.png)',
      '```markdown',
      '![代码块中忽略](https://example.com/ignore.png)',
      '```',
      '![图2](data:image/png;base64,AAAA)',
      '![图3](assets/chart.png)',
      '![图4](https://example.com/4.webp)',
      '![图5](https://example.com/5.jpg)',
    ].join('\n')
    const mdImgs = extractMarkdownImages(mdText)
    assert.equal(mdImgs.length, 5, 'fenced code block image must be ignored while keeping 5 real images')
    assert.equal(mdImgs[0].kind, 'url')
    assert.equal(mdImgs[2].kind, 'local')
    assert.equal(mdImgs[2].path, 'assets/chart.png')

    const collected = collectCompactMessageImages({
      rows: [
        { kind: 'assistant', blocks: [{ type: 'image', attachment: { attachmentId: 'att-1', name: 'snap.png' } }] },
        { kind: 'assistant', blocks: [{ type: 'text', text: mdText }] },
      ],
    })
    assert.equal(
      collected.length,
      6,
      'collects both durable attachment images and markdown images across multi-block turn',
    )

    // Render compacted assistant bubble with 5 URL images -> max 3 tiles + "还有 2 张" pill + centered expand button.
    const React = makeStatefulReact()
    const rowsView = createRowsView({ h, React, rpc: async () => ({ ok: true }) })
    let expandedTriggered = false
    const renderRow = () => {
      React.reset()
      return materialize(
        rowsView.ConversationRow({
          row: { kind: 'assistant', key: 'seq:10', seq: 10, turn: 2, blocks: [{ type: 'text', text: '原文内容' }] },
          sessionId: 's1',
          cwd: 'D:\\repo',
          compactSummary: { seq: 10, turn: 2, title22: '结论', summary200: '结论\n\n· 摘要正文' },
          compactImages: [
            { kind: 'url', src: 'https://example.com/1.png', alt: '图1' },
            { kind: 'url', src: 'https://example.com/2.png', alt: '图2' },
            { kind: 'url', src: 'https://example.com/3.png', alt: '图3' },
            { kind: 'url', src: 'https://example.com/4.png', alt: '图4' },
            { kind: 'url', src: 'https://example.com/5.png', alt: '图5' },
          ],
          onToggleCompact: () => {
            expandedTriggered = true
          },
        }),
      )
    }
    const tree = renderRow()
    const expandBtn = findAll(
      tree,
      (n) => n.type === 'button' && String(n.props.className || '').includes('fm-ai-compact-expand-centered'),
    )
    assert.equal(
      expandBtn.length,
      0,
      'compact bubble must no longer render inline expand button (replaced by tooltip + double-click)',
    )
    const tipNodes = findAll(tree, (n) => n.props && n.props['data-dblclick-tip'] === '1')
    assert.equal(tipNodes.length, 1, 'compact bubble must render hover tooltip')
    assert.equal(textOf(tipNodes[0]), '双击展开原文')

    const tiles = findAll(
      tree,
      (n) => n.type === 'button' && String(n.props.className || '').includes('fm-ai-compact-img-tile'),
    )
    assert.equal(tiles.length, 3, 'at most 3 image thumbnails must be shown below compacted message')

    const moreBtn = findAll(tree, (n) => n.props && n.props['data-compact-img-more'] === '2')
    assert.equal(moreBtn.length, 1, 'remaining count badge "还有 2 张" must render')
    assert.equal(textOf(moreBtn[0]), '还有 2 张')

    // Clicking first thumbnail opens full original image lightbox!
    tiles[0].props.onClick()
    const afterClick = renderRow()
    const lightbox = findAll(afterClick, (n) => n.props && n.props.className === 'fm-ai-lightbox-backdrop')
    assert.equal(lightbox.length, 1, 'clicking thumbnail must open original image lightbox')

    // Clicking "还有 2 张" expands original message.
    moreBtn[0].props.onClick()
    assert.equal(expandedTriggered, true)
  },
)

await run(
  'AiUnitView folds historical >300-char user messages, supports smooth scroll on toggle, and activates/closes protection',
  async () => {
    const React = makeStatefulReact()
    const summaryClient = createTurnSummaryClient({
      rpc: async (action, payload) => {
        if (action === 'aiTurnSummaryGet') {
          const summaries = {}
          for (const item of payload.items || []) {
            if (item.seq === 2) {
              summaries['2'] = {
                seq: 2,
                answerHash: item.answerHash,
                title22: '历史回复',
                summary200: '历史回复\n\n· 摘要',
              }
            }
          }
          return { ok: true, summaries }
        }
        return { ok: true, items: [] }
      },
    })

    const longUserOld = '这是一条历史超长用户提问。'.repeat(30) // >300 chars
    const longUserLatest = '这是最新一条超长用户提问。'.repeat(30) // >300 chars (must stay expanded!)
    const longAssistant = '这是一条超长助手回复内容。'.repeat(45) // >400 chars

    const scrollCalls = []
    const fakeTargetEl = {
      hidden: false,
      getBoundingClientRect: () => ({ top: 420, height: 100 }),
    }
    const fakeFlow = {
      scrollTop: 500,
      scrollHeight: 1600,
      clientHeight: 400,
      clientWidth: 420,
      querySelector: (sel) => (sel.includes('seq:1') || sel.includes('seq:2') ? fakeTargetEl : null),
      querySelectorAll: () => [],
      getBoundingClientRect: () => ({ top: 100, height: 400 }),
      scrollTo: (arg) => {
        scrollCalls.push(arg)
        if (arg && typeof arg.top === 'number') fakeFlow.scrollTop = arg.top
      },
    }
    const flowNodes = new Map([['w1', fakeFlow]])
    const scrollMemory = new Map()
    const capturedRows = []
    const rowsView = {
      ConversationRow: (p) => {
        capturedRows.push(p)
        return h('div', { className: 'stub-row', 'data-key': p.row && p.row.key })
      },
      TurnTailRow: (p) => h('div', { className: 'stub-tail', onToggleCompact: p.onToggleCompact }),
      ReasoningBlock: () => h('div', null),
      RunningTail: () => h('div', null),
    }

    const { TurnSearchBar } = createTurnSearchBar({ h, React, rpc: async () => ({ ok: true, items: [] }) })
    const { AiUnitView } = createAiUnitView({
      h,
      React,
      rowsView,
      TurnSearchBar,
      flowNodes,
      scrollMemory,
      turnSummaryClient: summaryClient,
      getSettings: () => ({
        ai: {
          panelCompactDefault: true,
          panelAutoPrecompress: true,
          panelAiSearchEnabled: true,
          panelFoldLongUserMessages: true,
          panelCompressLongUserMessages: false,
        },
      }),
      getDragSelection: () => [],
      setFlowPinned: () => {},
      isFlowPinned: () => false,
      scrollToEnd: () => {},
      baseName: (p) => String(p || ''),
      rpc: async () => ({ ok: true, items: [] }),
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
          hasMore: false,
          rows: [
            { kind: 'user', key: 'seq:1', seq: 1, text: longUserOld, time: 1000 },
            {
              kind: 'assistant',
              key: 'seq:2',
              seq: 2,
              turn: 1,
              blocks: [{ type: 'text', text: longAssistant }],
              time: 2000,
            },
            { kind: 'user', key: 'seq:3', seq: 3, text: longUserLatest, time: 3000 },
          ],
        },
      },
    }

    const renderView = () => {
      capturedRows.length = 0
      React.reset()
      const tree = materialize(AiUnitView({ win, isActiveUnit: true }))
      React.flushEffects()
      return tree
    }

    renderView()
    await new Promise((r) => setTimeout(r, 10))
    renderView()

    // Historical >300-char user row is folded by default; latest user row is NOT folded.
    const oldUserProps = capturedRows.find((p) => p.row && p.row.key === 'seq:1')
    const latestUserProps = capturedRows.find((p) => p.row && p.row.key === 'seq:3')
    assert.ok(oldUserProps, 'historical user row rendered')
    assert.equal(oldUserProps.userFolded, true, 'historical >300-char user message must auto-fold')
    assert.equal(oldUserProps.userCanFold, true)
    assert.ok(latestUserProps, 'latest user row rendered')
    assert.equal(latestUserProps.userFolded, false, 'latest user message must remain expanded by default')

    // Expanding historical user message aligns cleanly via Scheme 2 pre-paint anchor-lock (zero smooth-scroll rAF)!
    const userExpandBeforeTop = fakeFlow.scrollTop
    oldUserProps.onToggleUserFold({ seq: 1, rowKey: 'seq:1', folded: false })
    renderView()
    const expandedUserProps = capturedRows.find((p) => p.row && p.row.key === 'seq:1')
    assert.equal(expandedUserProps.userFolded, false, 'historical user message must unfold to full text')
    assert.equal(
      fakeFlow.scrollTop,
      userExpandBeforeTop + (420 - 100 - 12),
      'expanding folded user message must pre-paint anchor-lock cleanly to message start (top - 12)',
    )
    assert.equal(scrollCalls.length, 0, 'expanding folded user message must not launch legacy smooth-scroll rAF loop')

    // Expanding assistant turn compact -> full also uses Scheme 2 pre-paint anchor-lock!
    const asstExpandBeforeTop = fakeFlow.scrollTop
    const asstProps = capturedRows.find((p) => p.row && p.row.key === 'seq:2')
    assert.ok(asstProps && asstProps.compactSummary, 'historical assistant reply hydrated as compact')
    asstProps.onToggleCompact({ seq: 2, turn: 1, text: longAssistant, anchorKey: 'seq:2', expandOnly: true })
    renderView()
    const expandedAsstProps = capturedRows.find((p) => p.row && p.row.key === 'seq:2')
    assert.equal(
      expandedAsstProps.compactSummary || null,
      null,
      'expanding assistant summary must reveal full original reply',
    )
    assert.equal(
      fakeFlow.scrollTop,
      asstExpandBeforeTop + (420 - 100 - 12),
      'expanding assistant summary must pre-paint anchor-lock cleanly to message start (top - 12)',
    )
    assert.equal(scrollCalls.length, 0, 'expanding assistant summary must not launch legacy smooth-scroll rAF loop')

    // Open Search, jump to Turn #1 (fromSearch) -> shows "回到跳转前" pill without defunct lazy-protect toast!
    let curTree = renderView()
    const searchToggle = findAll(curTree, (n) => n.props && n.props['data-ai-action'] === 'turn-search')[0]
    assert.ok(searchToggle, 'search button must render in header')
    searchToggle.props.onClick()
    curTree = renderView()
    const searchInput = findAll(curTree, (n) => n.type === 'input' && n.props.className === 'fm-ai-search-input')[0]
    assert.ok(searchInput, 'TurnSearchBar input must mount')
    searchInput.props.onChange({ target: { value: '超长助手' } })
    curTree = renderView()
    const searchHit = findAll(
      curTree,
      (n) => n.type === 'button' && String(n.props.className || '').includes('fm-ai-search-item'),
    )[0]
    assert.ok(searchHit, 'local search hit must match original text')
    searchHit.props.onClick()
    curTree = renderView()
    const protectToastOn = findAll(curTree, (n) => n.props && n.props['data-protect-toast'])
    const returnJumpBtn = findAll(curTree, (n) => n.props && n.props['data-return-jump'] === '1')
    assert.equal(protectToastOn.length, 0, 'defunct lazy-compression protection toast must NOT appear')
    assert.equal(returnJumpBtn.length, 1, 'jumping from search must show "回到跳转前" button')

    // Clicking "回到跳转前" returns to origin and clears the return pill!
    returnJumpBtn[0].props.onClick()
    curTree = renderView()
    assert.equal(findAll(curTree, (n) => n.props && n.props['data-return-jump'] === '1').length, 0)
  },
)

// ---------------------------------------------------------------------------
// 7. Capsule Buttons & Eager Diff CSS Verification
// ---------------------------------------------------------------------------
await run('Capsule buttons and eager Diff CSS exist across Dark & Light stylesheets', async () => {
  assert.ok(
    PREVIEW_CSS.includes('.fm-preview-tabs{') && PREVIEW_CSS.includes('border-radius:999px'),
    'PREVIEW_CSS must style .fm-preview-tabs as capsule eagerly',
  )
  assert.ok(
    PREVIEW_CSS.includes('.fm-diff-card{') && PREVIEW_CSS.includes('.fm-diff-line.add{'),
    'PREVIEW_CSS must include eager .fm-diff-* styles',
  )
  assert.ok(AI_CSS.includes('.fm-ai-head .fm-icon-btn{border-radius:999px}'), 'AI header icon buttons must be capsule')
  assert.ok(
    AI_CSS.includes('.fm-ai-compact-expand-centered{align-self:center;min-width:168px'),
    'compact expand button must be centered and elongated',
  )
  assert.ok(
    AI_CSS.includes('.fm-ai-compact-images{') && AI_CSS.includes('.fm-ai-compact-img-more{'),
    'compact image strip CSS must exist',
  )
  assert.ok(
    LIGHT_THEME_CSS.includes('.fm-preview-tabs{') && LIGHT_THEME_CSS.includes('.fm-diff-line.add{'),
    'LIGHT_THEME_CSS must style preview tabs & diff lines',
  )
})

// ---------------------------------------------------------------------------
// 8. Code Review Hardening Regressions (Security, Virtualizer Pin, Memo, Cache)
// ---------------------------------------------------------------------------
await run(
  'Security & edge regressions: unsafe markdown/diff paths rejected, pinRowKey preserves smooth target, protection ignores <target cache, memo & content hash',
  async () => {
    // Finding #1: unsafe local image paths rejected in extractMarkdownImages & CompactImageStrip.
    const unsafeMd = [
      '![unc1](//attacker/share/leak.png)',
      '![unc2](\\\\attacker\\share\\leak2.png)',
      '![abs](C:/Users/secret.png)',
      '![file](file:///etc/secret.png)',
      '![trav](../outside.png)',
      '![ok](assets/safe.png)',
    ].join('\n')
    const safeImgs = extractMarkdownImages(unsafeMd)
    assert.equal(safeImgs.length, 1)
    assert.equal(safeImgs[0].path, 'assets/safe.png')

    // Even if manually injected into CompactImageStrip, unsafe local paths NEVER trigger rpc('thumb').
    let thumbCalls = 0
    const ReactSafe = makeStatefulReact()
    const rowsViewSafe = createRowsView({
      h,
      React: ReactSafe,
      rpc: async (action) => {
        if (action === 'thumb') thumbCalls += 1
        return { ok: true, mime: 'image/png', bytes: 'AAAA' }
      },
    })
    ReactSafe.reset()
    const stripTree = materialize(
      rowsViewSafe.ConversationRow({
        row: { kind: 'assistant', key: 'seq:99', seq: 99, turn: 1, blocks: [{ type: 'text', text: 'x' }] },
        sessionId: 's1',
        cwd: 'D:\\repo',
        compactSummary: { seq: 99, turn: 1, title22: 'T', summary200: 'T\n\n· B' },
        compactImages: [
          { kind: 'local', path: '//attacker/share/x.png', alt: 'unc' },
          { kind: 'local', path: '../escape.png', alt: 'trav' },
          { kind: 'url', src: 'https://example.com/ok.png', alt: 'ok' },
        ],
      }),
    )
    ReactSafe.flushEffects()
    assert.equal(thumbCalls, 0, 'unsafe local image paths must never call rpc("thumb")')
    const directImg = findAll(stripTree, (n) => n.type === 'img' && n.props.src === 'https://example.com/ok.png')[0]
    assert.equal(directImg.props.referrerPolicy, 'no-referrer')

    // Finding #2: computeRowWindow pinRowKey keeps smooth-scroll target mounted while at bottom.
    const manyRows = Array.from({ length: 60 }, (_, i) => ({ kind: 'assistant', key: `seq:${i + 1}`, seq: i + 1 }))
    const winPinned = computeRowWindow({
      rows: manyRows,
      scrollTop: 5000,
      viewportHeight: 300,
      heights: new Map(manyRows.map((r) => [r.key, 100])),
      pinRowKey: 'seq:5',
    })
    assert.equal(winPinned.mounted.start <= 4, true, 'pinRowKey must keep target index mounted')
    assert.equal(winPinned.spacer.top, winPinned.mounted.start * 100, 'spacer.top must stay exact with pinRowKey')

    // Finding #3: computeProtectedRange ignores cached turns earlier than targetSeq.
    const rangeAfterOlderCache = computeProtectedRange({
      targetSeq: 50,
      turns: [
        { turn: 1, seq: 10, hasCache: true },
        { turn: 5, seq: 50, hasCache: false },
        { turn: 10, seq: 100, hasCache: false },
        { turn: 15, seq: 150, hasCache: true },
      ],
      preJumpMaxSeq: 200,
    })
    assert.equal(rangeAfterOlderCache.maxProtectedSeq, 150)
    assert.equal(isSeqProtected(100, rangeAfterOlderCache), true)

    // Finding #4: sameConversationRowProps shallow-compares compactSummary/compactState/compactLoading.
    const sharedRow = { kind: 'user', key: 'seq:1', seq: 1, text: 'hello' }
    assert.equal(
      sameConversationRowProps(
        {
          row: sharedRow,
          compactSummary: { seq: 1, title22: 'a', summary200: 'b' },
          compactState: { active: true, status: 'ready', error: '' },
          compactLoading: { seq: 1, turn: 1 },
        },
        {
          row: sharedRow,
          compactSummary: { seq: 1, title22: 'a', summary200: 'b' },
          compactState: { active: true, status: 'ready', error: '' },
          compactLoading: { seq: 1, turn: 1 },
        },
      ),
      true,
    )

    // Finding #5: User compact loading bubble uses fm-ai-compact-spinner-ring and offers "查看原文".
    ReactSafe.reset()
    const userLoadingTree = materialize(
      rowsViewSafe.ConversationRow({
        row: { kind: 'user', key: 'seq:7', seq: 7, text: 'x'.repeat(400) },
        sessionId: 's1',
        compactLoading: true,
        userCanFold: true,
        onToggleCompact: () => {},
      }),
    )
    assert.equal(findAll(userLoadingTree, (n) => n.props.className === 'fm-ai-compact-spinner-ring').length, 1)
    assert.equal(findAll(userLoadingTree, (n) => n.props.className === 'fm-ai-compact-spinner').length, 0)
    assert.ok(textOf(userLoadingTree).includes('查看原文'))

    // Finding #6: aiTurnDiff rejects traversal, UNC, and out-of-cwd absolute paths before calling git.
    let gitCalled = false
    const diffGuardSvc = createAiTurnDiffService({
      extractGitDiff: async () => {
        gitCalled = true
        return { ok: true, unifiedDiff: 'should-not-run' }
      },
      execGitLastCommit: async () => {
        gitCalled = true
        return 'deadbee'
      },
    })
    for (const badPath of ['../secret.js', '\\\\attacker\\share\\a.js', 'C:\\Windows\\win.ini', '-flag.js']) {
      const res = await diffGuardSvc.getTurnDiff({ cwd: 'D:\\repo', filePath: badPath })
      assert.equal(res.available, false, `aiTurnDiff must reject unsafe path: ${badPath}`)
    }
    assert.equal(gitCalled, false, 'unsafe paths must never invoke extractGitDiff or git log')

    // Finding #7: computeSearchCacheKey hashes content (not just lengths).
    const keyA = computeSearchCacheKey({
      query: 'auth',
      localCandidateTurns: [1],
      turnsDigest: [
        {
          turn: 1,
          seq: 10,
          userExcerpt: 'aaaa',
          title22: 'bbbb',
          summary200: 'cccc',
          fallbackText: '',
          changedFiles: [],
        },
      ],
    })
    const keyB = computeSearchCacheKey({
      query: 'auth',
      localCandidateTurns: [1],
      turnsDigest: [
        {
          turn: 1,
          seq: 10,
          userExcerpt: 'zzzz',
          title22: 'yyyy',
          summary200: 'xxxx',
          fallbackText: '',
          changedFiles: [],
        },
      ],
    })
    assert.notEqual(keyA.turnsSig, keyB.turnsSig, 'same-length digest text changes must invalidate search cache')

    // Finding #16: collectTurnCommits supports [detached HEAD <sha>] and exec_command.
    const detachedCommits = collectTurnCommits([
      {
        kind: 'tool',
        key: 't1',
        seq: 2,
        turn: 1,
        name: 'exec_command',
        status: 'ok',
        arguments: JSON.stringify({ command: 'git commit -m "detached fix"' }),
        result: '[detached HEAD 9a8b7c6] detached fix\n 1 file changed, 1 insertion(+)\n',
      },
    ])
    assert.equal(detachedCommits.get(1).length, 1)
    assert.equal(detachedCommits.get(1)[0].shortSha, '9a8b7c6')
  },
)

if (failures.length > 0) {
  console.error(`ai-panel-wave1-polish2 unit: ${failures.length} failed`)
  for (const f of failures) console.error('  FAIL', f)
  process.exit(1)
}
console.log(`ai-panel-wave1-polish2 unit: ${passed} checks passed`)

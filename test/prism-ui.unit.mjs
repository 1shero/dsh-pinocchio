// Unit tests for Prism client pure state, LensDescriptor registry,
// preflight live budget deduction, timeline >10 collapse, cross-dir nav,
// ledger formatting, Layout B canvas, modals, DiffBlock preview & toolbar/menu integration.
import { strict as assert } from 'node:assert'

import {
  DEFAULT_BRIEFING_LENS,
  DEFAULT_BUCKET_VISIBLE,
  DEFAULT_GAZETTE_LENS,
  GAZETTE_STANCE_OPTIONS,
  GAZETTE_TONE_OPTIONS,
  computeClientTreeSelection,
  createLensRegistry,
  deriveLensGlowPalette,
  estimatePitchTopicsBudget,
  formatDiagnosticsReport,
  formatLedgerAsCsv,
  formatLedgerAsMarkdown,
  formatLedgerToken,
  isDriveRootClientPath,
  mergeContiguousSpectrumBands,
  normalizePrismClientKey,
  nullableBoolFromTriState,
  partitionTimelineBuckets,
  resolveAppliedLensesForPath,
  resolveEffectiveLensModelSpec,
  resolveEffectivePrismBool,
  resolvePrismEdgeGlowState,
  shouldAutoEnterPrism,
  shouldStayInPrismOnNavigate,
  sortAndFilterLedgerRows,
  sortLensesByVisibleSpectrum,
  triStateFromNullableBool,
} from '../src/prism/state.js'
import { createBriefingClientLens } from '../src/prism/lenses/briefing.js'
import {
  PRISM_TRIANGLE_PTS,
  createPrismIconCache,
  prismDispersionPointAt,
  prismIconCacheKey,
} from '../src/prism/prism-icon-cache.js'
import { renderPrismSpectrumIcon } from '../src/prism/icons.js'
import { createPrismClient } from '../src/prism/client.js'
import {
  PRISM_LEFT_COL_ACCENTS,
  PRISM_RIGHT_GRP_ACCENTS,
  createPrismCanvas,
  formatShortRelPath,
  splitBulletinLead,
  splitEditorialHeadline,
  splitRelDirAndLeaf,
} from '../src/prism/canvas.js'
import {
  applyBatchTreeExclusion,
  classifyDirFileCountTone,
  collectOversizeSelectedDirs,
  createPrismPreflightModal,
} from '../src/prism/preflight-modal.js'
import { createPrismProgressModal } from '../src/prism/progress-modal.js'
import { createPrismSettingsModal } from '../src/prism/settings-modal.js'
import { createEntryItem } from '../src/files/entry-item.js'
import { glyphFor } from '../src/files/glyphs.js'
import { createToasterRail } from '../src/toaster/rail.js'
import { foldContextRuns, parseUnifiedDiff } from '../src/preview/diff-parser.js'
import { createPreviewPanel } from '../src/preview/panel.js'
import { createWindowFrame } from '../src/windows/frame.js'
import { createMenus } from '../src/files/menus.js'
import { SHARED_CSS } from '../src/ui/styles.js'
import { LIGHT_THEME_CSS } from '../src/ui/styles-light.js'
import { buildBriefingSystemPrompt } from '../lib/prism-lenses/briefing.js'

let checks = 0
function ok(label, cond) {
  checks += 1
  assert.ok(cond, label)
}
function eq(actual, expected, label) {
  checks += 1
  assert.deepEqual(actual, expected, label)
}

// 1. Symmetric LensDescriptor registry
const reg = createLensRegistry()
reg.register({ id: 'heatmap', title: '热度视图', order: 20, render: () => null })
reg.register({ id: 'briefing', title: '目录简报', order: 10, render: () => null })
reg.register({ id: 'briefing', title: '目录简报 v2', order: 5, render: () => 'v2' })
const lenses = reg.list()
eq(lenses.length, 2, 'replacing existing lens id does not duplicate entries')
eq(lenses[0].id, 'briefing', 'lenses sorted by ascending order')
eq(lenses[0].title, '目录简报 v2', 'updated lens replaces previous descriptor')
eq(reg.get('briefing').render(), 'v2', 'get returns registered descriptor')

// 2. Client preflight tree selection & live token deduction (Review Focus #1)
const sampleTree = {
  type: 'dir',
  name: 'proj',
  relPath: '',
  fileCount: 4,
  totalBytes: 12000,
  children: [
    {
      type: 'file',
      name: 'README.md',
      relPath: 'README.md',
      tier: 1,
      readable: true,
      isNoise: false,
      sizeBytes: 3200,
      isAnchor: true,
      isRecent: false,
      roleBadge: 'anchor',
    },
    {
      type: 'dir',
      name: 'docs',
      relPath: 'docs',
      fileCount: 2,
      totalBytes: 8000,
      children: [
        {
          type: 'file',
          name: 'roadmap.md',
          relPath: 'docs/roadmap.md',
          tier: 1,
          readable: true,
          isNoise: false,
          sizeBytes: 6400,
          isAnchor: true,
          isRecent: false,
          roleBadge: 'anchor',
        },
        {
          type: 'file',
          name: 'video.mp4',
          relPath: 'docs/video.mp4',
          tier: 4,
          readable: false,
          isNoise: false,
          sizeBytes: 1600,
          isAnchor: false,
          isRecent: false,
          roleBadge: 'denied',
        },
      ],
    },
    {
      type: 'file',
      name: 'app.js',
      relPath: 'app.js',
      tier: 1,
      readable: true,
      isNoise: false,
      sizeBytes: 800,
      isAnchor: false,
      isRecent: true,
      roleBadge: 'recent',
    },
  ],
}

const selFull = computeClientTreeSelection(sampleTree, { excludedPaths: [], recentSampleCount: 5 })
ok('full selection includes docs/roadmap.md', selFull.selectedRelPaths.includes('docs/roadmap.md'))
ok('tier 4 video.mp4 never included', !selFull.selectedRelPaths.includes('docs/video.mp4'))

const selExcludeDocs = computeClientTreeSelection(sampleTree, { excludedPaths: ['docs'], recentSampleCount: 5 })
ok(
  'excluding parent docs removes docs/roadmap.md from client selection',
  !selExcludeDocs.selectedRelPaths.includes('docs/roadmap.md'),
)
ok('excluding parent docs lowers live estimated tokens', selExcludeDocs.estimatedTokens < selFull.estimatedTokens)

// 3. Timeline >10 bulk collapse & cross-directory navigation decision (Review Focus #5)
const todayEvents = Array.from({ length: 15 }, (_, idx) => ({
  id: `ev-${idx}`,
  eventKind: idx % 3 === 0 ? 'created' : 'modified',
  relPath: `src/f${idx}.js`,
  name: `f${idx}.js`,
  sizeBytes: 100 + idx,
  mtimeMs: 1700000000000 - idx * 1000,
}))
const partitioned = partitionTimelineBuckets(
  { today: todayEvents, week: [], month: [], earlier: [] },
  { filter: 'all', expandedBuckets: {} },
)
eq(DEFAULT_BUCKET_VISIBLE, 10, 'default visible limit is 10')
eq(partitioned.today.visibleItems.length, 10, 'collapses >10 items to 10 by default')
eq(partitioned.today.remainingCount, 5, 'reports 5 remaining hidden items')

const expandedPart = partitionTimelineBuckets(
  { today: todayEvents, week: [], month: [], earlier: [] },
  { filter: 'all', expandedBuckets: { today: true } },
)
eq(expandedPart.today.visibleItems.length, 15, 'expanded bucket shows all 15 items')
eq(expandedPart.today.remainingCount, 0, 'expanded bucket reports 0 remaining')

eq(normalizePrismClientKey('D:\\Proj\\'), 'd:/proj', 'normalizes Windows client key')
eq(shouldStayInPrismOnNavigate('D:\\Proj\\sub', ['d:/proj']), false, 'unconfigured subdir exits prism')
eq(shouldStayInPrismOnNavigate('D:\\Proj', ['d:/proj']), true, 'configured dir stays in prism')

// 4. Ledger null honesty, numeric sorting & CSV/Markdown export
const rows = [
  {
    id: 1,
    createdAt: 1700000000000,
    pathKey: 'd:/proj',
    rawPath: 'D:\\Proj',
    channel: 'llm.stream',
    model: 'deepseek-chat',
    uncachedInputTokens: null,
    cacheReadTokens: null,
    outputTokens: null,
    totalTokens: null,
    durationMs: 320,
    status: 'ok',
  },
  {
    id: 2,
    createdAt: 1700000050000,
    pathKey: 'd:/docs',
    rawPath: 'D:\\Docs',
    channel: 'agent-readonly',
    model: 'deepseek-chat',
    uncachedInputTokens: 1200,
    cacheReadTokens: 300,
    outputTokens: 150,
    totalTokens: 1650,
    durationMs: 1500,
    status: 'ok',
  },
]
eq(formatLedgerToken(null), '—', 'null token renders em-dash')
eq(formatLedgerToken(0), '0', 'explicit 0 renders 0')
const sortedDesc = sortAndFilterLedgerRows(rows, { sortKey: 'totalTokens', sortDir: 'desc', pathFilter: '' })
eq(sortedDesc[0].id, 2, 'numeric sort puts 1650 before null')
const csv = formatLedgerAsCsv(rows)
ok('CSV preserves — for null tokens', csv.includes('—'))
const md = formatLedgerAsMarkdown(rows)
ok('Markdown includes table header and —', md.includes('| 时间 |') && md.includes('—'))

// 5. Client RPC bridge smoke
let rpcCalls = []
let clientState = {
  info: { prism: true },
  windows: [{ id: 'w1', path: 'D:\\Proj', prismOpen: true, prismLens: 'briefing' }],
  prism: { configuredPathKeys: [], byWindow: {}, presets: [], usageLogs: [] },
  prismPreflight: null,
  prismSettings: null,
}
const prismClient = createPrismClient({
  getState: () => clientState,
  patch: (next) => {
    clientState = Object.assign({}, clientState, next)
  },
  patchWindow: (winId, next) => {
    clientState = Object.assign({}, clientState, {
      windows: clientState.windows.map((w) => (w.id === winId ? Object.assign({}, w, next) : w)),
    })
  },
  windowById: (winId) => clientState.windows.find((w) => w.id === winId) || null,
  rpc: async (action, payload) => {
    rpcCalls.push({ action, payload })
    if (action === 'prismState') {
      return {
        ok: true,
        pathKey: 'd:/proj',
        rootPath: 'D:\\Proj',
        stats: { totalFiles: 2, totalDirs: 0, totalBytes: 100 },
        spectrum: [],
        timelineBuckets: { today: [], week: [], month: [], earlier: [] },
        presets: [{ id: 'project', name: '项目推进', columns: [] }],
        configuredPathKeys: ['d:/proj'],
        cachedBriefing: null,
        hasChanges: false,
      }
    }
    return { ok: true }
  },
  setTip: () => {},
})
await prismClient.loadState('w1', 'D:\\Proj')
eq(rpcCalls[0].action, 'prismState', 'loadState calls prismState RPC')
eq(clientState.prism.configuredPathKeys, ['d:/proj'], 'updates configuredPathKeys in store')

// 6. Virtual DOM helper for Task 6 UI components
function createReactStub() {
  const stateMap = new Map()
  let activeKey = 'root'
  let slot = 0
  function h(type, props, ...children) {
    const flat = []
    const push = (item) => {
      if (item === null || item === undefined || item === false || item === true) return
      if (Array.isArray(item)) item.forEach(push)
      else flat.push(item)
    }
    children.forEach(push)
    return { type, props: props || {}, children: flat }
  }
  const React = {
    createElement: h,
    Fragment: 'fragment',
    useState(init) {
      const list = stateMap.get(activeKey) || []
      const idx = slot++
      if (idx >= list.length) list[idx] = typeof init === 'function' ? init() : init
      stateMap.set(activeKey, list)
      return [
        list[idx],
        (next) => {
          list[idx] = typeof next === 'function' ? next(list[idx]) : next
        },
      ]
    },
    useRef(init) {
      const list = stateMap.get(activeKey) || []
      const idx = slot++
      if (idx >= list.length) list[idx] = { current: init }
      stateMap.set(activeKey, list)
      return list[idx]
    },
    useEffect() {},
    useLayoutEffect() {},
    useMemo(fn) {
      return fn()
    },
  }
  function render(Component, props, key = 'root') {
    activeKey = key
    slot = 0
    const expand = (node) => {
      if (!node || typeof node !== 'object') return node
      if (Array.isArray(node)) return node.map(expand)
      if (typeof node.type === 'function') {
        const out = node.type(Object.assign({}, node.props, { children: node.children }))
        return expand(out)
      }
      return {
        type: node.type,
        props: node.props || {},
        children: (node.children || []).map(expand),
      }
    }
    return expand(h(Component, props))
  }
  function findNodes(node, pred, acc = []) {
    if (!node || typeof node !== 'object') return acc
    if (Array.isArray(node)) {
      node.forEach((n) => findNodes(n, pred, acc))
      return acc
    }
    if (pred(node)) acc.push(node)
    if (Array.isArray(node.children)) node.children.forEach((c) => findNodes(c, pred, acc))
    return acc
  }
  function textOf(node) {
    if (node == null || typeof node === 'boolean') return ''
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (Array.isArray(node)) return node.map(textOf).join('')
    return (node.children || []).map(textOf).join('')
  }
  return { React, h, render, findNodes, textOf }
}

const ui = createReactStub()
let diffClickedArgs = null
let previewClickedArgs = null
const canvasState = {
  info: { prism: true, preview: true },
  models: [{ value: 'deepseek::deepseek-chat', label: 'DeepSeek Flash' }],
  prism: {
    configuredPathKeys: ['d:/proj'],
    presets: [
      {
        id: 'project',
        name: '项目推进',
        isBuiltin: true,
        columns: [
          { title: '✅ 已达成', focusNote: '交付成果侧重点' },
          { title: '🔥 近期推进', focusNote: '近期改动侧重点' },
        ],
      },
    ],
    usageLogs: rows,
    byWindow: {
      w1: {
        loading: false,
        generating: false,
        data: {
          ok: true,
          pathKey: 'd:/proj',
          rootPath: 'D:\\Proj',
          hasChanges: true,
          stats: {
            totalFiles: 12,
            totalDirs: 2,
            totalBytes: 24576,
            earliestMs: 1700000000000,
            latestMs: 1700090000000,
          },
          spectrum: [{ category: 'code', label: '代码与脚本', color: '#58a6ff', count: 8, bytes: 20000, ratio: 0.67 }],
          git: {
            present: true,
            branch: 'main',
            commits: [{ hash: 'abc1234', shortHash: 'abc1234', subject: 'init', added: 12, removed: 3 }],
          },
          timelineBuckets: {
            today: todayEvents.concat([
              {
                id: 'git-1',
                eventKind: 'git',
                commitHash: 'abc1234',
                shortHash: 'abc1234',
                author: 'Alice',
                subject: 'feat: prism init commit',
                diffAdded: 12,
                diffRemoved: 3,
                mtimeMs: 1700000100000,
              },
            ]),
            week: [],
            month: [],
            earlier: [],
          },
          config: { presetId: 'project', includeGit: true, recentSampleCount: 5, autoRefresh: false, cooldownSec: 180 },
          cachedBriefing: {
            channel: 'llm.stream',
            updatedAt: 1700090000000,
            payload: {
              schemaVersion: 1,
              archetype: 'project',
              headline: 'D:\\Proj 正在稳定迭代',
              stageLabel: '推进中',
              sections: [
                {
                  key: 's1',
                  title: '✅ 已达成',
                  focusNote: '交付成果侧重点',
                  items: [{ text: '完成双库存储', evidencePaths: ['README.md'] }],
                },
              ],
              timelineAnnotations: { today: '今天聚焦核心模块实现' },
              fileGroups: [{ title: '入口文档', files: [{ path: 'README.md', role: '项目说明' }] }],
            },
          },
        },
      },
    },
  },
}

const canvasMod = createPrismCanvas({
  h: ui.h,
  React: ui.React,
  getState: () => canvasState,
  prismClient: {
    loadState: async () => {},
    openPreflight: async () => {},
    generateBriefing: async () => {},
    openSettings: async () => {},
    openGitDiff: async (...args) => {
      diffClickedArgs = args
    },
  },
  onPreviewFile: (...args) => {
    previewClickedArgs = args
  },
  onOpenEntry: () => {},
  onContextMenu: () => {},
  drag: { startPaths: () => {} },
})

ok('canvas symmetrically registers briefing lens', Boolean(canvasMod.lensRegistry.get('briefing')))
const canvasTree = ui.render(
  canvasMod.PrismCanvas,
  { win: { id: 'w1', path: 'D:\\Proj', prismOpen: true, prismLens: 'briefing' } },
  'canvas',
)
const canvasText = ui.textOf(canvasTree)
ok(
  'Layout B workbench wrapper rendered',
  ui.findNodes(canvasTree, (n) => String(n.props.className || '').includes('prism-workbench-B')).length > 0,
)
ok(
  'canvas renders headline and focusNote',
  canvasText.includes('D:\\Proj 正在稳定迭代') && canvasText.includes('交付成果侧重点'),
)
eq(
  formatShortRelPath('packages/dsh-pinocchio/CHANGELOG.md'),
  'CHANGELOG.md',
  'strips directory path and keeps filename only',
)
eq(formatShortRelPath('docs/roadmap.md'), 'roadmap.md', 'keeps leaf filename for 2-segment path')
eq(
  splitRelDirAndLeaf('packages/dsh-pinocchio/lib/prism-service.js'),
  { dir: 'packages/dsh-pinocchio/lib/', leaf: 'prism-service.js' },
  'splits directory prefix and prominent leaf filename',
)
eq(
  splitBulletinLead('M1–M8.7 已交付：桌面多窗口与拖拽框架'),
  { lead: 'M1–M8.7 已交付：', rest: '桌面多窗口与拖拽框架' },
  'extracts bold lead phrase before colon in bulletin item',
)
ok(
  'left column accents and right file guide group accents never overlap',
  PRISM_RIGHT_GRP_ACCENTS.every((g) => !PRISM_LEFT_COL_ACCENTS.includes(g.bar)),
)
ok(
  'canvas renders newspaper masthead wrap, bulletin dot, and indented file guide list',
  ui.findNodes(canvasTree, (n) => String(n.props.className || '').includes('prism-headline-wrap')).length > 0 &&
    ui.findNodes(canvasTree, (n) => String(n.props.className || '').includes('prism-bulletin-dot')).length > 0 &&
    ui.findNodes(canvasTree, (n) => String(n.props.className || '').includes('prism-fg-list')).length > 0,
)
// When git.present is true, timeline defaults to Git tab
const filterTabsWrap = ui.findNodes(canvasTree, (n) => String(n.props.className || '').includes('prism-filter-tabs'))[0]
const gitTabBtn = filterTabsWrap.children.find((b) => ui.textOf(b) === 'Git')
const allTabBtn = filterTabsWrap.children.find((b) => ui.textOf(b) === '全部')
ok('Git tab is active by default when git repo is present', String(gitTabBtn.props.className || '').includes('active'))
ok('Git default tab shows git commit row', canvasText.includes('feat: prism init commit'))
allTabBtn.props.onClick()
const canvasAllTree = ui.render(
  canvasMod.PrismCanvas,
  { win: { id: 'w1', path: 'D:\\Proj', prismOpen: true, prismLens: 'briefing' } },
  'canvas',
)
const canvasAllText = ui.textOf(canvasAllTree)
ok('全部 tab renders >10 fold bar', canvasAllText.includes('展开其余 5 条变动'))
ok(
  '全部 tab excludes Git commits',
  !canvasAllText.includes('feat: prism init commit') &&
    ui.findNodes(canvasAllTree, (n) => String(n.props.className || '').includes('prism-kind-tag git')).length === 0,
)
eq(
  ui.findNodes(canvasTree, (n) => String(n.props.className || '').includes('prism-bar')).length,
  0,
  'PrismCanvas removes old internal .prism-bar top strip',
)
const mastheadBylineNode = ui.findNodes(canvasTree, (n) => n.props && n.props['data-prism-masthead-byline'] === '1')[0]
ok(
  'canvas masthead renders preset byline and single dot-free 更新报道 button when hasChanges:true',
  Boolean(
    mastheadBylineNode &&
    ui.textOf(mastheadBylineNode).includes('项目推进') &&
    ui.textOf(mastheadBylineNode).includes('更新报道') &&
    !ui.textOf(mastheadBylineNode).includes('刊印') &&
    !ui.textOf(mastheadBylineNode).includes('llm.stream'),
  ),
)
const diffPills = ui.findNodes(canvasTree, (n) => String(n.props.className || '').includes('prism-diff-pill'))
ok('canvas renders merged [ +N -M ] diff pill', diffPills.length > 0)
diffPills[0].props.onClick({ stopPropagation() {} })
ok('clicking diff pill invokes openGitDiff', Boolean(diffClickedArgs && diffClickedArgs[0] === 'w1'))

// Preflight modal contract
const preflightMod = createPrismPreflightModal({
  h: ui.h,
  React: ui.React,
  getState: () => ({
    prismPreflight: {
      open: true,
      loading: false,
      winId: 'w1',
      path: 'D:\\Proj',
      reason: '首次确认',
      data: {
        ok: true,
        tree: sampleTree,
        git: { present: true, commits: [{ hash: 'abc', shortHash: 'abc', subject: 'init' }], workingChanges: [] },
        budget: { totalTokens: 1500, limit: 32000, overBudget: false },
      },
    },
  }),
  prismClient: {
    closePreflight: () => {},
    generateBriefing: async () => {},
    saveLocalOnlyFromPreflight: async () => {},
  },
})
const preTree = ui.render(preflightMod.PrismPreflightModal, {}, 'preflight')
const preText = ui.textOf(preTree)
ok('preflight shows Git checkbox bar', preText.includes('纳入最近 3 次 Git 提交'))
ok('preflight shows live token budget', preText.includes('预估输入预算：约'))
ok('preflight collapses subdir docs by default when it has no oversize file', !preText.includes('video.mp4'))
const preDocsExpandBtn = ui.findNodes(
  preTree,
  (n) => n.type === 'button' && String(n.props.className || '').includes('tree-expand'),
)[0]
preDocsExpandBtn.props.onClick({ stopPropagation() {} })
const preTreeExpanded = ui.render(preflightMod.PrismPreflightModal, {}, 'preflight')
ok(
  'preflight keeps Tier 4 row with disabled checkbox after expanding subdir',
  ui.findNodes(preTreeExpanded, (n) => n.type === 'input' && n.props.type === 'checkbox' && n.props.disabled === true)
    .length > 0,
)

// Settings 3-Tab modal contract
const settingsMod = createPrismSettingsModal({
  h: ui.h,
  React: ui.React,
  getState: () => ({
    models: [{ value: 'deepseek::deepseek-chat', label: 'DeepSeek Flash' }],
    prism: canvasState.prism,
    prismSettings: { open: true, tab: 'ledger', winId: 'w1', path: 'D:\\Proj', loading: false },
  }),
  prismClient: {
    closeSettings: () => {},
    saveFolderConfig: async () => {},
    savePreset: async () => {},
    deletePreset: async () => {},
    queryUsageLogs: async () => {},
  },
  copyText: async () => {},
})
const setTree = ui.render(settingsMod.PrismSettingsModal, {}, 'settings')
const setText = ui.textOf(setTree)
ok(
  'settings modal renders all 4 tabs',
  setText.includes('全局与目录') &&
    setText.includes('透镜专属配置') &&
    setText.includes('Token 消耗记录') &&
    setText.includes('诊断与调试'),
)
ok('ledger tab renders — for null token counts', setText.includes('—'))

// Diagnostics formatter, error shortcut & 4th Diagnostics tab contract
const sampleDiagnostics = {
  env: {
    active: true,
    watcherCount: 1,
    dirtyCount: 0,
    capabilities: {
      llmStream: true,
      sessionController: true,
      sessionControllerMethods: ['create', 'prompt', 'state', 'events', 'projections'],
      sessionPersistence: true,
      internalWorkspaces: true,
      permissionPresets: true,
    },
    defaultModelSpec: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'low' },
    store: { ok: true, folderConfigsCount: 2, presetsCount: 3, usageLogsCount: 4, cachedBriefingsCount: 1 },
  },
  probe: {
    checkedAt: 1700091000000,
    checks: [
      {
        id: 'session-controller',
        label: '只读会话通道',
        status: 'ok',
        detail: '方法就绪: create, prompt, state, events',
      },
    ],
  },
  runs: [
    {
      runId: 'diag-test1',
      startedAt: 1700090000000,
      durationMs: 420,
      pathKey: 'd:/proj',
      rawPath: 'D:\\Proj',
      channel: 'agent-readonly',
      status: 'error',
      errorCode: 'empty-output',
      error: '只读会话未输出简报内容',
      modelSpec: { provider: 'deepseek', model: 'deepseek-chat' },
      sessionTrace: {
        sessionId: 's-diag-1',
        permissionPreset: 'ro-never',
        pollCount: 3,
        sawRunning: false,
        recordCount: 0,
        assistantMessageCount: 0,
        eventsError: '',
        toolCalls: [{ name: 'read', isError: false }],
      },
      steps: [{ at: 1700090000100, step: 'session-events', status: 'error', detail: 'empty-output' }],
    },
  ],
}
const diagReportText = formatDiagnosticsReport(sampleDiagnostics)
ok(
  'formatDiagnosticsReport includes env, probe checks, and run trace',
  diagReportText.includes('Prism 内置诊断报告') &&
    diagReportText.includes('s-diag-1') &&
    diagReportText.includes('empty-output'),
)

let openSettingsArgs = null
const errCanvasState = Object.assign({}, canvasState, {
  prism: Object.assign({}, canvasState.prism, {
    byWindow: {
      w1: Object.assign({}, canvasState.prism.byWindow.w1, {
        generateError: '只读会话未输出简报内容',
        lastDiagnostic: {
          channel: 'agent-readonly',
          model: 'deepseek-chat',
          pollCount: 3,
          recordCount: 0,
          errorCode: 'empty-output',
        },
      }),
    },
  }),
})
const errCanvasMod = createPrismCanvas({
  h: ui.h,
  React: ui.React,
  getState: () => errCanvasState,
  prismClient: {
    openPreflight: async () => {},
    generateBriefing: async () => {},
    openSettings: async (...args) => {
      openSettingsArgs = args
    },
    openGitDiff: async () => {},
  },
})
const errTree = ui.render(
  errCanvasMod.PrismCanvas,
  { win: { id: 'w1', path: 'D:\\Proj', prismOpen: true, prismLens: 'briefing' } },
  'err-canvas',
)
const errText = ui.textOf(errTree)
ok(
  'error banner displays compact diagnostic metadata',
  errText.includes('轮询: 3') && errText.includes('事件: 0') && errText.includes('empty-output'),
)
const diagShortcutBtn = ui
  .findNodes(errTree, (n) => n.type === 'button' && ui.textOf(n).includes('查看诊断'))
  .find(Boolean)
ok('error banner includes 查看诊断 shortcut button', Boolean(diagShortcutBtn))
diagShortcutBtn.props.onClick()
eq(openSettingsArgs, ['w1', 'diagnostics'], '查看诊断 opens settings modal directly on diagnostics tab')

let probeCalledWith = null
let copiedDiagText = ''
const diagSettingsMod = createPrismSettingsModal({
  h: ui.h,
  React: ui.React,
  getState: () => ({
    models: [{ value: 'deepseek::deepseek-chat', label: 'DeepSeek Flash' }],
    prism: Object.assign({}, canvasState.prism, { diagnostics: sampleDiagnostics }),
    prismSettings: { open: true, tab: 'diagnostics', winId: 'w1', path: 'D:\\Proj', loading: false },
  }),
  prismClient: {
    closeSettings: () => {},
    loadDiagnostics: async () => {},
    runDiagnosticsProbe: async (p) => {
      probeCalledWith = p
    },
    clearDiagnostics: async () => {},
  },
  copyText: async (text) => {
    copiedDiagText = text
  },
})
const diagSetTree1 = ui.render(diagSettingsMod.PrismSettingsModal, {}, 'settings-diag')
const diagTabBtn = ui.findNodes(diagSetTree1, (n) => n.type === 'button' && ui.textOf(n) === '诊断与调试')[0]
diagTabBtn.props.onClick()
const diagSetTree2 = ui.render(diagSettingsMod.PrismSettingsModal, {}, 'settings-diag')
const diagSetText = ui.textOf(diagSetTree2)
ok(
  'diagnostics tab renders probe checks and run trace details',
  diagSetText.includes('s-diag-1') &&
    diagSetText.includes('deepseek::deepseek-chat') &&
    diagSetText.includes('只读会话通道'),
)
const probeBtn = ui.findNodes(diagSetTree2, (n) => n.type === 'button' && ui.textOf(n).includes('运行环境自检'))[0]
await probeBtn.props.onClick()
eq(probeCalledWith, 'D:\\Proj', 'probe button passes current folder path to runDiagnosticsProbe')
const copyDiagBtn = ui.findNodes(diagSetTree2, (n) => n.type === 'button' && ui.textOf(n).includes('复制诊断报告'))[0]
copyDiagBtn.props.onClick()
ok('copy diagnostic report invokes copyText with markdown report', copiedDiagText.includes('diag-test1'))

// Preset-mismatch banner keeps cached fileGroups visible while prompting semantic-only refresh
const mismatchState = Object.assign({}, canvasState, {
  prism: Object.assign({}, canvasState.prism, {
    byWindow: {
      w1: {
        loading: false,
        generating: false,
        data: Object.assign({}, canvasState.prism.byWindow.w1.data, {
          presetMismatch: true,
          baseCached: true,
          presetCached: false,
        }),
      },
    },
  }),
})
const mismatchCanvas = createPrismCanvas({
  h: ui.h,
  React: ui.React,
  getState: () => mismatchState,
  prismClient: { openPreflight: async () => {}, generateBriefing: async () => {}, openSettings: async () => {} },
})
const mismatchTree = ui.render(
  mismatchCanvas.PrismCanvas,
  { win: { id: 'w1', path: 'D:\\Proj', prismOpen: true, prismLens: 'briefing' } },
  'mismatch-canvas',
)
const mismatchText = ui.textOf(mismatchTree)
ok(
  'presetMismatch shows semantic-only refresh notice while keeping fileGroups visible',
  mismatchText.includes('仅更新语义概览') && mismatchText.includes('入口文档') && mismatchText.includes('README.md'),
)

// 7. Task 7: PreviewPanel DiffBlock + single-column + fallback + [Diff | Full] toggle
const FakeDiffBlock = (props) => ui.h('fake-diff-block', props)
let previewPatchLog = []
let previewFileCalled = null
const previewState = { info: { preview: true }, settings: { preview: { rawPdf: false } } }
const previewMod = createPreviewPanel({
  h: ui.h,
  React: ui.React,
  getState: () => previewState,
  previewActions: {},
  primitives: { DiffBlock: FakeDiffBlock, DIFF_BLOCK_LABELS: { copy: '复制' } },
  patchWindow: (_winId, patchObj) => previewPatchLog.push(patchObj),
  onPreviewFile: (...args) => {
    previewFileCalled = args
  },
})

const diffWin = {
  id: 'w1',
  path: 'D:\\Proj',
  previewOn: true,
  previewPath: '',
  previewData: null,
  previewDiffData: {
    path: 'src/new.js',
    rootPath: 'D:\\Proj',
    relPath: 'src/new.js',
    diffs: [{ path: 'src/new.js', oldText: null, newText: 'export const n = 1\n' }],
    isPureAddOrDelete: true,
    unifiedDiff: '+export const n = 1',
    mode: 'diff',
    loading: false,
    error: '',
  },
}
const diffTree = ui.render(previewMod.PreviewPanel, { win: diffWin }, 'pv-diff')
const diffBlockNodes = ui.findNodes(diffTree, (n) => n.type === 'fake-diff-block')
eq(diffBlockNodes.length, 1, 'PreviewPanel renders native primitives.DiffBlock')
ok(
  'isPureAddOrDelete attaches is-single-column class',
  String(diffBlockNodes[0].props.className || '').includes('is-single-column'),
)
const tabButtons = ui.findNodes(diffTree, (n) => n.type === 'button' && n.props.role === 'tab')
eq(tabButtons.length, 2, 'renders Diff 视图 and 文件全文 tabs')
tabButtons[1].props.onClick()
ok(
  'clicking 文件全文 switches diff mode to file',
  previewPatchLog.some((p) => p.previewDiffData && p.previewDiffData.mode === 'file'),
)
ok(
  'clicking 文件全文 triggers onPreviewFile with keepDiffData:true',
  Boolean(previewFileCalled && previewFileCalled[2] && previewFileCalled[2].keepDiffData === true),
)

const fallbackPreviewMod = createPreviewPanel({
  h: ui.h,
  React: ui.React,
  getState: () => previewState,
  previewActions: {},
  primitives: null,
  patchWindow: () => {},
})
const fallbackTree = ui.render(fallbackPreviewMod.PreviewPanel, { win: diffWin }, 'pv-fallback')
ok(
  'fallback unified diff card rendered when DiffBlock unavailable',
  ui.findNodes(fallbackTree, (n) => String(n.props.className || '').includes('fm-diff-card')).length === 1,
)

// 8. WindowFrame toolbar gating (!info.prism & trash) & viewMode purity
const makeFrameDeps = (frameState) => ({
  h: ui.h,
  React: ui.React,
  getState: () => frameState,
  patch: () => {},
  patchWindow: () => {},
  patchWindowAi: () => {},
  runtime: {
    stateWindow: () => ({ panelOrder: ['files'], panels: { files: { units: [{ id: 'u1' }] } } }),
    layoutOf: () => ({ order: ['files'], widths: { files: 600 }, aiUnits: [] }),
    unitsOfWindow: () => [],
    activeUnitOf: () => null,
    setPanelOrder: () => {},
  },
  panelActions: { togglePanel: () => {}, popOutUnit: () => {} },
  windowById: (id) => frameState.windows.find((w) => w.id === id) || null,
  t: (k) => k,
  bodyNodes: new Map(),
  inputNodes: new Map(),
  scrollMemory: new Map(),
  textCommands: { textFieldOf: () => null, textMenuItems: () => [] },
  loadTrash: () => {},
  menus: { openEntry: () => {}, entryMenuItems: () => [], blankMenuItems: () => [] },
  bringToFront: () => {},
  drag: {
    blocked: () => true,
    clearTarget: () => {},
    setTarget: () => {},
    hideTip: () => {},
    isEmpty: () => true,
    dropInto: () => {},
  },
  windowDrag: { onHeadDown: () => {} },
  aiOptions: {
    modelMenuItems: () => [],
    modelLabelOf: () => 'M',
    effectiveModelValue: () => '',
    effortLabelOf: () => '',
    permissionMenuItems: () => [],
    permissionLabelOf: () => 'P',
  },
  canStep: () => false,
  stepHistory: () => {},
  navigateWindow: () => {},
  loadWindow: () => {},
  togglePreview: () => {},
  toggleMaximize: () => {},
  closeWindow: () => {},
  trashBody: { TrashBody: () => null },
  aiUnitView: { AiUnitView: () => null },
  startSplit: { startPanelSplit: () => {}, startUnitSplit: () => {} },
  marquee: { consumeSuppressedClick: () => false, start: () => {} },
  mutations: { commitRename: async () => {}, trashSelection: () => {} },
  selection: { getSelection: () => [], getAnchor: () => null, clearSelection: () => {}, selectOnly: () => {} },
  entryItem: { EntryItem: () => null },
  fileList: { sortEntries: (e) => e, sortOptions: [], ListView: () => null },
  previewPanel: { PreviewPanel: () => null, isPreviewWrapped: () => false },
  sessionTabs: { SessionTabs: () => null },
  icons: { paintChipIcon: () => {} },
  references: { remove: () => {}, clear: () => {} },
  viewState: { focusInput: () => {} },
  setTip: () => {},
  setWindowInput: () => {},
  submitWindowInput: () => {},
  prismCanvas: canvasMod,
  prismClient: { togglePrism: () => {}, isConfiguredPath: () => true },
})

const disabledPrismState = {
  info: { prism: false, ai: false, preview: false },
  windows: [
    {
      id: 'w1',
      kind: 'folder',
      path: 'D:\\Proj',
      viewMode: 'grid',
      prismOpen: false,
      entries: [],
      x: 0,
      y: 0,
      w: 700,
      h: 500,
    },
  ],
}
const frameDisabled = createWindowFrame(makeFrameDeps(disabledPrismState))
const treeDisabled = ui.render(frameDisabled.WindowFrame, { win: disabledPrismState.windows[0] }, 'frame-off')
eq(
  ui.findNodes(treeDisabled, (n) => n.props['data-fm-prism-toggle'] === '1').length,
  0,
  'hides △ 棱镜 toggle when info.prism === false',
)

const trashState = {
  info: { prism: true, ai: false, preview: false },
  windows: [
    { id: 'wt', kind: 'trash', path: '', viewMode: 'grid', prismOpen: false, entries: [], x: 0, y: 0, w: 700, h: 500 },
  ],
}
const frameTrash = createWindowFrame(makeFrameDeps(trashState))
const treeTrash = ui.render(frameTrash.WindowFrame, { win: trashState.windows[0] }, 'frame-trash')
eq(
  ui.findNodes(treeTrash, (n) => n.props['data-fm-prism-toggle'] === '1').length,
  0,
  'hides △ 棱镜 toggle on trash window',
)

const activePrismState = {
  info: { prism: true, ai: false, preview: false },
  prism: canvasState.prism,
  windows: [
    {
      id: 'w1',
      kind: 'folder',
      path: 'D:\\Proj',
      viewMode: 'list',
      prismOpen: true,
      prismLens: 'briefing',
      entries: [],
      x: 0,
      y: 0,
      w: 700,
      h: 500,
    },
  ],
}
const frameActive = createWindowFrame(makeFrameDeps(activePrismState))
const treeActive = ui.render(frameActive.WindowFrame, { win: activePrismState.windows[0] }, 'frame-on')
eq(
  ui.findNodes(treeActive, (n) => n.props['data-fm-prism-toggle'] === '1').length,
  1,
  'renders △ 棱镜 toggle when info.prism === true',
)
eq(activePrismState.windows[0].viewMode, 'list', 'win.viewMode remains pure list when prismOpen is true')
ok(
  'PrismCanvas replaces traditional body when prismOpen is true',
  ui.findNodes(treeActive, (n) => String(n.props.className || '').includes('prism-canvas')).length === 1,
)

// 9. Prism context menu includes `在网格/列表中定位` and omits rename/delete
let revealedTarget = null
const prismMenuMod = createMenus({
  getState: () => ({ info: { prism: true, ai: true, preview: true, toaster: false }, selection: [], clipboard: null }),
  patch: () => {},
  rpc: async () => {},
  t: (k) => k,
  setTip: () => {},
  describeError: String,
  baseName: (p) => p,
  dirName: (p) => p,
  samePath: (a, b) => a === b,
  refreshPath: () => {},
  refreshHistoryState: () => {},
  selection: { getSelection: () => [], ensureSelected: () => {} },
  clipboard: {},
  mutations: {},
  addAiReferences: () => {},
  focusWindowInput: () => {},
  showAiPanel: () => {},
  panelDefs: [],
  windowById: () => ({ id: 'w1', path: 'D:\\Proj' }),
  openWindow: () => {},
  navigateWindow: () => {},
  togglePreview: () => {},
  undoLast: () => {},
  redoLast: () => {},
  cycleWallpaper: () => {},
  revealInFileView: (winId, targetPath) => {
    revealedTarget = { winId, targetPath }
  },
})
const prismEntryItems = prismMenuMod.entryMenuItems(
  { path: 'D:\\Proj\\README.md', name: 'README.md', dir: false, size: 120 },
  { kind: 'prism-canvas', id: 'w1', windowId: 'w1' },
)
const revealItem = prismEntryItems.find((item) => item.id === 'prism.reveal-in-files')
ok('prism-canvas menu includes 在网格/列表中定位', Boolean(revealItem))
ok(
  'prism-canvas menu omits rename/delete',
  !prismEntryItems.some((item) => item.id === 'file.rename' || item.id === 'file.delete'),
)
revealItem.onClick()
eq(revealedTarget, { winId: 'w1', targetPath: 'D:\\Proj\\README.md' }, 'reveal menu invokes revealInFileView')

// 10. Prototype Diff viewer colorized lines, hunk headers, context folding, and file header collapse
const bigUnifiedDiff = [
  'diff --git a/src/demo.js b/src/demo.js',
  '--- a/src/demo.js',
  '+++ b/src/demo.js',
  '@@ -1,16 +1,17 @@',
  ' line1',
  ' line2',
  ' line3',
  ' line4',
  ' line5',
  ' line6',
  ' line7',
  ' line8',
  ' line9',
  ' line10',
  ' line11',
  ' line12',
  '-const oldVal = 1',
  '+const newVal = 2',
  ' line14',
].join('\n')
const parsedDemo = parseUnifiedDiff(bigUnifiedDiff, 'src/demo.js')
eq(parsedDemo.length, 1, 'parseUnifiedDiff parses unified diff into structured file card')
eq(parsedDemo[0].added, 1, 'parseUnifiedDiff counts added lines')
eq(parsedDemo[0].removed, 1, 'parseUnifiedDiff counts removed lines')
const foldedDemo = foldContextRuns(parsedDemo[0].hunks[0].lines)
ok(
  'foldContextRuns collapses long unchanged context run',
  foldedDemo.some((item) => item.type === 'fold'),
)

const realDiffWin = Object.assign({}, diffWin, {
  previewDiffData: {
    path: 'src/demo.js',
    rootPath: 'D:\\Proj',
    relPath: 'src/demo.js',
    commit: 'abc1234',
    diffs: [{ path: 'src/demo.js', oldText: 'const oldVal = 1', newText: 'const newVal = 2' }],
    isPureAddOrDelete: false,
    unifiedDiff: bigUnifiedDiff,
    mode: 'diff',
    loading: false,
    error: '',
  },
})
const realDiffTree = ui.render(previewMod.PreviewPanel, { win: realDiffWin }, 'pv-real-diff')
ok(
  'PreviewPanel renders blue .fm-diff-hunk and green/red .fm-diff-line rows',
  ui.findNodes(realDiffTree, (n) => String(n.props.className || '') === 'fm-diff-hunk').length === 1 &&
    ui.findNodes(realDiffTree, (n) => String(n.props.className || '') === 'fm-diff-line add').length === 1 &&
    ui.findNodes(realDiffTree, (n) => String(n.props.className || '') === 'fm-diff-line del').length === 1,
)
const foldBtn = ui.findNodes(realDiffTree, (n) => String(n.props.className || '') === 'fm-diff-fold-btn')[0]
ok('PreviewPanel renders context fold expand button', Boolean(foldBtn))
foldBtn.props.onClick()
const realDiffExpanded = ui.render(previewMod.PreviewPanel, { win: realDiffWin }, 'pv-real-diff')
eq(
  ui.findNodes(realDiffExpanded, (n) => String(n.props.className || '') === 'fm-diff-fold-btn').length,
  0,
  'clicking fold button expands hidden unchanged lines',
)
const diffHeadBtn = ui.findNodes(realDiffExpanded, (n) => String(n.props.className || '') === 'fm-diff-head')[0]
diffHeadBtn.props.onClick()
const realDiffCollapsed = ui.render(previewMod.PreviewPanel, { win: realDiffWin }, 'pv-real-diff')
eq(
  ui.findNodes(realDiffCollapsed, (n) => String(n.props.className || '') === 'fm-diff-hunk').length,
  0,
  'clicking .fm-diff-head toggles file diff card collapse',
)

// 11. Preflight modal renders file-panel folder SVGs & attaches file icons/thumbnails
const attachedPreEntries = []
const preWithIconsMod = createPrismPreflightModal({
  h: ui.h,
  React: ui.React,
  getState: () => ({
    prismPreflight: {
      open: true,
      loading: false,
      winId: 'w1',
      path: 'D:\\Proj',
      reason: '首次确认',
      data: {
        ok: true,
        tree: sampleTree,
        git: { present: true, commits: [{ hash: 'abc', shortHash: 'abc', subject: 'init' }], workingChanges: [] },
        budget: { totalTokens: 1500, limit: 32000, overBudget: false },
      },
    },
  }),
  prismClient: {
    closePreflight: () => {},
    generateBriefing: async () => {},
    saveLocalOnlyFromPreflight: async () => {},
  },
  icons: {
    attachIcon: (_el, entry) => {
      attachedPreEntries.push(entry)
    },
  },
  glyphFor: () => '📄',
})
const preIconsTree = ui.render(preWithIconsMod.PrismPreflightModal, {}, 'preflight-icons')
ok(
  'PrismPreflightModal renders folder SVG icon inside .prism-tree-glyph',
  ui.findNodes(
    preIconsTree,
    (n) =>
      String(n.props.className || '').includes('prism-tree-glyph') &&
      ui.findNodes(n, (c) => c.type === 'svg').length > 0,
  ).length >= 1,
)
const fileGlyphSpans = ui.findNodes(
  preIconsTree,
  (n) => String(n.props.className || '').includes('prism-tree-glyph') && typeof n.props.ref === 'function',
)
ok('PrismPreflightModal binds ref callback for icons.attachIcon on file rows', fileGlyphSpans.length >= 2)
for (const sp of fileGlyphSpans) sp.props.ref({ dataset: {} })
ok(
  'icons.attachIcon invoked for preflight file rows',
  attachedPreEntries.some((e) => e.name === 'README.md'),
)

// 12. Non-intrusive top-right floating progress toast, chevron drawer, minimize ring, & 5s done hold
let minimizedCalled = false
let dismissedCalled = false
let restoredCalled = false
const progModalState = {
  open: true,
  minimized: false,
  status: 'running',
  winId: 'w1',
  path: 'D:\\Proj',
  startedAt: Date.now() - 2000,
  percent: 58,
  stage: 'model',
  stageLabel: '模型正在分析文档…',
  channel: 'agent-readonly',
  model: 'deepseek-chat',
  baseCacheHit: false,
  gitCommitsCount: 3,
  totalFiles: 1,
  completedFiles: 0,
  activeFile: { relPath: 'src/index.js', absPath: 'D:\\Proj\\src\\index.js', name: 'index.js', tier: 1 },
  activeAction: '模型正在读：src/index.js',
  activeTool: 'read_file',
  outputChars: 420,
  files: [
    {
      relPath: 'src/index.js',
      absPath: 'D:\\Proj\\src\\index.js',
      name: 'index.js',
      tier: 1,
      sizeBytes: 512,
      status: 'model-reading',
    },
  ],
  toolCalls: [{ name: 'read_file', isError: false }],
}
const progAttached = []
let currentProgSnapshot = progModalState
const progModalMod = createPrismProgressModal({
  h: ui.h,
  React: ui.React,
  getState: () => ({ prismProgress: currentProgSnapshot }),
  prismClient: {
    minimizeProgress: () => {
      minimizedCalled = true
    },
    dismissProgress: () => {
      dismissedCalled = true
    },
  },
  icons: {
    attachIcon: (_el, entry) => {
      progAttached.push(entry)
    },
  },
  glyphFor: () => '📄',
})
const progTreeCollapsed = ui.render(progModalMod.PrismProgressModal, {}, 'prog-modal')
const progTextCollapsed = ui.textOf(progTreeCollapsed)
const progBar = ui.findNodes(progTreeCollapsed, (n) => n.props && n.props.role === 'progressbar')[0]
ok(
  'non-intrusive top-right floating card renders without blocking backdrop, showing progressbar and active doc',
  ui.findNodes(progTreeCollapsed, (n) => String(n.props.className || '').includes('prism-float-card')).length === 1 &&
    ui.findNodes(progTreeCollapsed, (n) => String(n.props.className || '').includes('prism-modal-backdrop')).length ===
      0 &&
    Boolean(progBar) &&
    progBar.props['aria-valuenow'] === 58 &&
    progTextCollapsed.includes('模型正在读：src/index.js'),
)
eq(
  ui.findNodes(progTreeCollapsed, (n) => String(n.props.className || '').includes('prism-float-files-list')).length,
  0,
  'detailed file list drawer is collapsed by default',
)
const toggleDrawerBtn = ui.findNodes(
  progTreeCollapsed,
  (n) => n.type === 'button' && n.props['data-prism-action'] === 'toggle-progress-files',
)[0]
eq(toggleDrawerBtn.props['aria-expanded'], 'false', 'chevron button starts collapsed')
toggleDrawerBtn.props.onClick({ stopPropagation() {} })

const progTreeExpanded = ui.render(progModalMod.PrismProgressModal, {}, 'prog-modal')
ok(
  'clicking down-arrow chevron expands file list drawer and renders file row',
  ui.findNodes(progTreeExpanded, (n) => String(n.props.className || '').includes('prism-float-files-list')).length ===
    1 && ui.textOf(progTreeExpanded).includes('src/index.js'),
)
const progFileGlyphs = ui.findNodes(
  progTreeExpanded,
  (n) => String(n.props.className || '').includes('prism-tree-glyph') && typeof n.props.ref === 'function',
)
for (const sp of progFileGlyphs) sp.props.ref({ dataset: {} })
ok(
  'PrismProgressModal attaches file icon/thumbnail to active & drawer file rows',
  progAttached.some((e) => e.name === 'index.js'),
)
const minBtn = ui.findNodes(
  progTreeExpanded,
  (n) => n.type === 'button' && n.props['data-prism-action'] === 'minimize-progress',
)[0]
minBtn.props.onClick({ stopPropagation() {} })
eq(minimizedCalled, true, 'minimize icon button invokes minimizeProgress()')

currentProgSnapshot = Object.assign({}, progModalState, {
  status: 'done',
  stage: 'done',
  percent: 100,
  stageLabel: '目录简报已更新',
})
const doneProgTree = ui.render(progModalMod.PrismProgressModal, {}, 'prog-modal-done')
const dismissBtn = ui.findNodes(
  doneProgTree,
  (n) => n.type === 'button' && n.props['data-prism-action'] === 'dismiss-progress',
)[0]
ok('done toast shows dismiss close button', Boolean(dismissBtn))
dismissBtn.props.onClick({ stopPropagation() {} })
eq(dismissedCalled, true, 'dismiss button invokes dismissProgress()')

// Unified WindowFrame Prism toolbar (SVG preflight/settings buttons, spectrum tabs, minimized progress ring) & Canvas masthead
const genActiveCanvasState = Object.assign({}, canvasState, {
  info: { prism: true, ai: false, preview: false },
  windows: [
    {
      id: 'w1',
      kind: 'folder',
      path: 'D:\\Proj',
      viewMode: 'grid',
      prismOpen: true,
      prismLens: 'briefing',
      entries: [],
      x: 0,
      y: 0,
      w: 760,
      h: 520,
    },
  ],
  prismProgress: progModalState,
  prism: Object.assign({}, canvasState.prism, {
    appliedLensesByPathKey: { 'd:/proj': ['briefing'] },
    byWindow: {
      w1: Object.assign({}, canvasState.prism.byWindow.w1, { generating: true }),
    },
  }),
})
const iconCanvasMod = createPrismCanvas({
  h: ui.h,
  React: ui.React,
  getState: () => genActiveCanvasState,
  prismClient: {
    openPreflight: async () => {},
    generateBriefing: async () => {},
    openSettings: async () => {},
    openGitDiff: async () => {},
    restoreProgress: () => {
      restoredCalled = true
    },
  },
})
const iconCanvasTree = ui.render(iconCanvasMod.PrismCanvas, { win: genActiveCanvasState.windows[0] }, 'icon-canvas')
const mastheadRefreshBtn = ui.findNodes(
  iconCanvasTree,
  (n) => n.type === 'button' && n.props['data-prism-action'] === 'refresh',
)[0]
ok(
  'PrismCanvas masthead renders 采编中… refresh button when generating with hasChanges:true',
  Boolean(mastheadRefreshBtn && ui.textOf(mastheadRefreshBtn) === '采编中…'),
)
eq(
  ui.findNodes(iconCanvasTree, (n) => String(n.props.className || '').includes('prism-progress')).length,
  0,
  'removes old inline .prism-progress banner from main canvas',
)

const minimizedFrameState = Object.assign({}, genActiveCanvasState, {
  prismProgress: Object.assign({}, progModalState, { minimized: true }),
})
const minFrameMod = createWindowFrame(
  Object.assign(makeFrameDeps(minimizedFrameState), {
    prismCanvas: iconCanvasMod,
    prismClient: {
      togglePrism: () => {},
      isConfiguredPath: () => true,
      openPreflight: async () => {},
      openSettings: async () => {},
      restoreProgress: () => {
        restoredCalled = true
      },
    },
  }),
)
const minFrameTree = ui.render(minFrameMod.WindowFrame, { win: minimizedFrameState.windows[0] }, 'min-frame')
const toolbarSvgActionBtns = ['preflight', 'settings'].map(
  (act) => ui.findNodes(minFrameTree, (n) => n.type === 'button' && n.props['data-prism-action'] === act)[0],
)
ok(
  'WindowFrame unified Prism toolbar renders preflight & settings Apple SF SVG icon buttons with aria-label',
  toolbarSvgActionBtns.every((btn) =>
    Boolean(btn && btn.props['aria-label'] && ui.findNodes(btn, (c) => c.type === 'svg').length === 1),
  ),
)
eq(
  ui.findNodes(minFrameTree, (n) => String(n.props.className || '').includes('fm-prism-dot')).length,
  0,
  'removes legacy .fm-prism-dot indicator from .fm-prism-toggle button',
)
eq(
  ui.findNodes(minFrameTree, (n) => n.props && n.props['data-fm-file-sel-group'] === '1').length,
  0,
  'hides file selection/delete group when prismOpen is true',
)
eq(
  ui.findNodes(
    minFrameTree,
    (n) =>
      n.props &&
      (n.props['data-fm-icon'] === 'list' || n.props['data-fm-icon'] === 'grid' || n.props['data-fm-icon'] === 'sort'),
  ).length,
  0,
  'hides grid/list and sort buttons when prismOpen is true',
)
const spectraTabs = ui.findNodes(minFrameTree, (n) => n.props && n.props['data-prism-lens-tab'])
ok(
  'unified Prism toolbar renders frosted-glass spectrum tabs for briefing & gazette with --lens-rgb and no prefix dot',
  Boolean(
    spectraTabs.length === 2 &&
    ui.textOf(spectraTabs[0]) === '目录简报' &&
    ui.textOf(spectraTabs[1]) === '专属报道' &&
    spectraTabs.every((t) => Boolean(t.props.style && t.props.style['--lens-rgb'])),
  ),
)
eq(
  ui.findNodes(minFrameTree, (n) => String(n.props.className || '').includes('prism-spectrum-future')).length,
  0,
  'removes disabled + 更多光谱 placeholder button from Prism spectrum toolbar',
)
const ringBtn = ui.findNodes(
  minFrameTree,
  (n) => n.type === 'button' && n.props['data-prism-action'] === 'restore-progress',
)[0]
ok(
  'minimized progress renders circular SVG progress ring button in unified toolbar with zero text clutter',
  Boolean(ringBtn && ui.textOf(ringBtn) === '' && ui.findNodes(ringBtn, (c) => c.type === 'circle').length === 2),
)
ringBtn.props.onClick()
eq(restoredCalled, true, 'clicking toolbar progress ring invokes restoreProgress()')

// 5-second completion hold contract in createPrismClient (with short test duration)
let holdClientState = {
  info: { prism: true },
  windows: [{ id: 'w1', path: 'D:\\Proj', prismOpen: true, prismLens: 'briefing' }],
  prism: { configuredPathKeys: [], byWindow: {}, presets: [], usageLogs: [] },
  prismPreflight: null,
  prismProgress: null,
  prismSettings: null,
}
const holdClient = createPrismClient({
  getState: () => holdClientState,
  patch: (next) => {
    holdClientState = Object.assign({}, holdClientState, next)
  },
  patchWindow: () => {},
  windowById: () => holdClientState.windows[0],
  progressDoneHoldMs: 45,
  rpc: async (op) => {
    if (op === 'prismGenerate') return { ok: true, cacheHit: false, configuredPathKeys: ['d:/proj'] }
    if (op === 'prismState') return { ok: true, pathKey: 'd:/proj', cachedBriefing: null, hasChanges: false }
    if (op === 'prismConfig') return { ok: true, active: false, progress: null }
    return { ok: true }
  },
})
await holdClient.generateBriefing('w1')
ok(
  'generateBriefing retains done progress toast during hold window after completion',
  Boolean(
    holdClientState.prismProgress &&
    holdClientState.prismProgress.status === 'done' &&
    holdClientState.prismProgress.percent === 100,
  ),
)
await new Promise((r) => setTimeout(r, 85))
eq(holdClientState.prismProgress, null, 'done progress toast auto-dismisses after hold timer expires')
holdClient.dispose()

// 13. Refresh button visibility (hidden when unchanged, shown when stale) & manual refresh inside Settings + error outputPreview diagnostics
const freshCanvasState = Object.assign({}, canvasState, {
  prism: Object.assign({}, canvasState.prism, {
    byWindow: {
      w1: Object.assign({}, canvasState.prism.byWindow.w1, {
        generating: false,
        generateError: '',
        data: Object.assign({}, canvasState.prism.byWindow.w1.data, {
          hasChanges: false,
          presetMismatch: false,
          config: Object.assign({}, canvasState.prism.byWindow.w1.data.config, { presetId: 'auto' }),
          cachedBriefing: Object.assign({}, canvasState.prism.byWindow.w1.data.cachedBriefing, {
            presetId: 'auto',
            model: 'deepseek::deepseek-chat@high',
            channel: 'llm.stream',
          }),
        }),
      }),
    },
  }),
})
const freshCanvasMod = createPrismCanvas({
  h: ui.h,
  React: ui.React,
  getState: () => freshCanvasState,
  prismClient: {
    openPreflight: async () => {},
    generateBriefing: async () => {},
    openSettings: async () => {},
    openGitDiff: async () => {},
  },
})
const freshCanvasTree = ui.render(
  freshCanvasMod.PrismCanvas,
  { win: { id: 'w1', path: 'D:\\Proj', prismOpen: true, prismLens: 'briefing' } },
  'fresh-canvas',
)
eq(
  ui.findNodes(freshCanvasTree, (n) => n.type === 'button' && n.props['data-prism-action'] === 'refresh').length,
  0,
  'PrismCanvas hides 更新报道 button when directory has no changes',
)
const freshBylineNode = ui.findNodes(
  freshCanvasTree,
  (n) => n.props && n.props['data-prism-masthead-byline'] === '1',
)[0]
const freshBylineText = freshBylineNode ? ui.textOf(freshBylineNode) : ''
ok(
  'fresh auto-preset masthead renders 自由撰稿, model name without channel, and 最新报道',
  freshBylineText.includes('自由撰稿') &&
    freshBylineText.includes('deepseek-chat@high') &&
    freshBylineText.includes('最新报道') &&
    !freshBylineText.includes('llm.stream') &&
    !freshBylineText.includes('刊印'),
)

let manualRefreshArgs = null
let closedSettingsAfterManual = false
const manualSettingsMod = createPrismSettingsModal({
  h: ui.h,
  React: ui.React,
  getState: () => ({
    models: [{ value: 'deepseek::deepseek-chat', label: 'DeepSeek Flash' }],
    prism: freshCanvasState.prism,
    prismSettings: { open: true, tab: 'runtime', winId: 'w1', path: 'D:\\Proj', loading: false },
  }),
  prismClient: {
    closeSettings: () => {
      closedSettingsAfterManual = true
    },
    generateBriefing: async (...args) => {
      manualRefreshArgs = args
    },
    saveFolderConfig: async () => {},
  },
  copyText: async () => {},
})
const manualSetTree = ui.render(manualSettingsMod.PrismSettingsModal, {}, 'settings-manual-refresh')
const manualBtn = ui.findNodes(
  manualSetTree,
  (n) => n.type === 'button' && n.props['data-prism-action'] === 'manual-refresh',
)[0]
ok('Settings runtime tab renders manual force-refresh button', Boolean(manualBtn))
manualBtn.props.onClick()
eq(closedSettingsAfterManual, true, 'manual refresh button closes Settings modal')
ok(
  'manual refresh invokes generateBriefing with force:true and forceFull:true',
  Boolean(
    manualRefreshArgs &&
    manualRefreshArgs[0] === 'w1' &&
    manualRefreshArgs[1].force === true &&
    manualRefreshArgs[1].forceFull === true,
  ),
)

const diagWithPreview = Object.assign({}, sampleDiagnostics, {
  runs: [
    Object.assign({}, sampleDiagnostics.runs[0], {
      sessionTrace: Object.assign({}, sampleDiagnostics.runs[0].sessionTrace, {
        outputPreview: 'Model chatter without valid payload preview',
      }),
    }),
  ],
})
ok(
  'formatDiagnosticsReport includes outputPreview snippet for error runs',
  formatDiagnosticsReport(diagWithPreview).includes('输出片段: Model chatter without valid payload preview'),
)

// 14. Preflight preset selector, omitted file note, Settings 2-level model+effort cascader, merged Semantics apply, & Toggle right-click menu
const preTreeWithPresetState = Object.assign({}, sampleTree, {
  children: sampleTree.children.concat([
    {
      type: 'dir',
      name: 'huge-assets',
      relPath: 'huge-assets',
      fileCount: 250,
      totalBytes: 500000,
      omittedFileCount: 50,
      omittedFileBytes: 120000,
      expanded: true,
      children: [],
    },
  ]),
})
let preGenOpts = null
const prePresetMod = createPrismPreflightModal({
  h: ui.h,
  React: ui.React,
  getState: () => ({
    prism: { presets: canvasState.prism.presets },
    prismPreflight: {
      open: true,
      loading: false,
      winId: 'w1',
      path: 'D:\\Proj',
      reason: '超过 1200',
      data: {
        ok: true,
        tree: preTreeWithPresetState,
        presets: canvasState.prism.presets,
        git: { present: false, commits: [], workingChanges: [] },
      },
    },
  }),
  prismClient: {
    closePreflight: () => {},
    generateBriefing: async (_w, opts) => {
      preGenOpts = opts
    },
    saveLocalOnlyFromPreflight: async () => {},
  },
})
const preTree2 = ui.render(prePresetMod.PrismPreflightModal, {}, 'preflight-preset')
const hugeAssetsRow = ui.findNodes(preTree2, (n) => n.props && n.props['data-prism-tree-path'] === 'huge-assets')[0]
const preLogsExpandBtn = ui.findNodes(
  hugeAssetsRow,
  (n) => n.type === 'button' && String(n.props.className || '').includes('tree-expand'),
)[0]
preLogsExpandBtn.props.onClick({ stopPropagation() {} })
const preTree2Expanded = ui.render(prePresetMod.PrismPreflightModal, {}, 'preflight-preset')
ok(
  'preflight renders omitted leaf file note after expanding huge-assets dir',
  ui.textOf(preTree2Expanded).includes('其余 50 个文件'),
)
const prePresetSelect = ui.findNodes(
  preTree2Expanded,
  (n) => n.type === 'select' && n.props['data-prism-preflight-preset'] === '1',
)[0]
ok(
  'preflight renders semantic preset select defaulting to auto',
  Boolean(prePresetSelect && prePresetSelect.props.value === 'auto'),
)
prePresetSelect.props.onChange({ target: { value: 'project' } })
const preTree2Updated = ui.render(prePresetMod.PrismPreflightModal, {}, 'preflight-preset')
const preConfirmBtn = ui.findNodes(
  preTree2Updated,
  (n) => n.type === 'button' && ui.textOf(n) === '确认配置并生成简报',
)[0]
preConfirmBtn.props.onClick()
eq(preGenOpts && preGenOpts.presetId, 'project', 'preflight forwards chosen semantic preset to generateBriefing')

// 2-level Model + Thinking Effort cascader & merged Semantics Apply button
let savedGlobalPayload = null
let appliedSemanticsArgs = null
let cascaderScope = 'global'
const cascaderState = {
  models: [
    {
      value: 'deepseek::deepseek-reasoner',
      label: 'DeepSeek R1',
      efforts: [
        { id: 'low', name: '低 (low)' },
        { id: 'high', name: '高 (high)' },
      ],
    },
  ],
  prism: {
    presets: canvasState.prism.presets,
    globalSettings: { modelSpec: '' },
    usageLogs: [],
    byWindow: { w1: canvasState.prism.byWindow.w1 },
  },
}
const cascaderMod = createPrismSettingsModal({
  h: ui.h,
  React: ui.React,
  getState: () =>
    Object.assign({}, cascaderState, {
      prismSettings: {
        open: true,
        scope: cascaderScope,
        tab: 'runtime',
        winId: cascaderScope === 'folder' ? 'w1' : '',
        path: cascaderScope === 'folder' ? 'D:\\Proj' : '',
        loading: false,
      },
    }),
  prismClient: {
    closeSettings: () => {},
    saveGlobalSettings: async (p) => {
      savedGlobalPayload = p
    },
    saveFolderConfig: async () => {},
    applyFolderSemantics: async (...args) => {
      appliedSemanticsArgs = args
    },
    savePreset: async () => ({ ok: true }),
    deletePreset: async () => {},
  },
  copyText: async () => {},
})
let setTreeC = ui.render(cascaderMod.PrismSettingsModal, {}, 'settings-cascader')
const globalTrigger = ui.findNodes(
  setTreeC,
  (n) => n.type === 'button' && n.props['data-prism-model-scope'] === 'global',
)[0]
ok('Settings renders global model cascader trigger in global scope', Boolean(globalTrigger))
globalTrigger.props.onClick()
setTreeC = ui.render(cascaderMod.PrismSettingsModal, {}, 'settings-cascader')
const highEffortBtn = ui.findNodes(
  setTreeC,
  (n) => n.type === 'button' && n.props['data-prism-effort-option'] === 'high',
)[0]
ok('Model cascader opens level-2 thinking effort menu', Boolean(highEffortBtn))
highEffortBtn.props.onClick()
setTreeC = ui.render(cascaderMod.PrismSettingsModal, {}, 'settings-cascader')
const saveGlobalBtn = ui.findNodes(
  setTreeC,
  (n) => n.type === 'button' && n.props['data-prism-action'] === 'save-global-settings',
)[0]
saveGlobalBtn.props.onClick()
eq(
  savedGlobalPayload && savedGlobalPayload.modelSpec,
  'deepseek::deepseek-reasoner@high',
  '2-level cascader encodes provider::model@effort into saveGlobalSettings',
)

// Switch to folder scope: global default card is hidden; Semantics tab shows active columns & reveals Apply button on edit
cascaderScope = 'folder'
setTreeC = ui.render(cascaderMod.PrismSettingsModal, {}, 'settings-cascader-folder')
eq(
  ui.findNodes(setTreeC, (n) => n.props && n.props['data-prism-action'] === 'save-global-settings').length,
  0,
  'Single-folder settings modal omits global defaults section',
)
const semTabBtn = ui.findNodes(setTreeC, (n) => n.type === 'button' && ui.textOf(n) === '透镜专属配置')[0]
semTabBtn.props.onClick()
setTreeC = ui.render(cascaderMod.PrismSettingsModal, {}, 'settings-cascader-folder')
ok(
  'Semantics tab displays currently applied preset badge & column title',
  ui.textOf(setTreeC).includes('当前正在应用：项目推进'),
)
const colTitleInput = ui.findNodes(setTreeC, (n) => n.type === 'input' && n.props.placeholder === '栏目标题')[0]
ok(
  'Apply button hidden before semantic modification',
  ui.findNodes(setTreeC, (n) => n.type === 'button' && n.props['data-prism-action'] === 'apply-semantics').length === 0,
)
colTitleInput.props.onChange({ target: { value: '自定义新栏目' } })
setTreeC = ui.render(cascaderMod.PrismSettingsModal, {}, 'settings-cascader-folder')
const applySemBtn = ui.findNodes(
  setTreeC,
  (n) => n.type === 'button' && n.props['data-prism-action'] === 'apply-semantics',
)[0]
ok('Modifying column reveals Apply button in Semantics tab', Boolean(applySemBtn))
applySemBtn.props.onClick()
ok(
  'Apply button triggers applyFolderSemantics with inline customColumns',
  Boolean(
    appliedSemanticsArgs &&
    appliedSemanticsArgs[0] === 'w1' &&
    appliedSemanticsArgs[2].customColumns[0].title === '自定义新栏目',
  ),
)

// Dedicated right-click context menu on △ 棱镜 button (Browse History submenu + Global Settings)
let toggleMenuState = {
  info: { prism: true },
  windows: [{ id: 'w2', path: 'D:\\Other', prismOpen: false, prismLens: 'briefing' }],
  prism: {
    configuredPathKeys: ['d:/proj1'],
    byWindow: {},
    presets: [],
    globalSettings: { modelSpec: '' },
    history: [
      { pathKey: 'd:/proj1', rawPath: 'D:\\Proj1', lastOpenedAt: 200 },
      { pathKey: 'd:/proj2', rawPath: 'D:\\Proj2', lastOpenedAt: 100 },
    ],
    usageLogs: [],
  },
  menu: null,
  prismSettings: null,
  prismPreflight: null,
}
let navigatedHistoryTarget = null
const toggleMenuClient = createPrismClient({
  getState: () => toggleMenuState,
  patch: (next) => {
    toggleMenuState = Object.assign({}, toggleMenuState, next)
  },
  patchWindow: (winId, next) => {
    toggleMenuState = Object.assign({}, toggleMenuState, {
      windows: toggleMenuState.windows.map((w) => (w.id === winId ? Object.assign({}, w, next) : w)),
    })
  },
  windowById: (winId) => toggleMenuState.windows.find((w) => w.id === winId) || null,
  navigateWindow: async (winId, target, opts) => {
    navigatedHistoryTarget = { winId, target, opts }
    toggleMenuState = Object.assign({}, toggleMenuState, {
      windows: toggleMenuState.windows.map((w) =>
        w.id === winId ? Object.assign({}, w, { path: target, prismOpen: true }) : w,
      ),
    })
    return true
  },
  rpc: async (action, payload) => {
    if (action === 'prismConfig' && payload.op === 'listHistory') {
      return { ok: true, history: toggleMenuState.prism.history }
    }
    if (action === 'prismConfig' && payload.op === 'openHistory') {
      return { ok: true, path: payload.path, history: toggleMenuState.prism.history }
    }
    if (action === 'prismState') {
      return { ok: true, config: { presetId: 'auto' }, cachedBriefing: null, presets: [] }
    }
    return { ok: true }
  },
})
toggleMenuClient.openToggleContextMenu({ clientX: 220, clientY: 84 }, 'w2')
ok(
  'openToggleContextMenu registers dedicated prism-toggle menu with 浏览历史 submenu, 全局设置 & 当前目录设置',
  Boolean(
    toggleMenuState.menu &&
    toggleMenuState.menu.targetKind === 'prism-toggle' &&
    toggleMenuState.menu.items[0].id === 'prism.history' &&
    toggleMenuState.menu.items[0].children.length === 4 &&
    toggleMenuState.menu.items[2].id === 'prism.global-settings' &&
    toggleMenuState.menu.items[3].id === 'prism.folder-settings',
  ),
)
await toggleMenuState.menu.items[0].children[0].onClick()
ok(
  'clicking history item navigates current window with forcePrismOpen:true',
  Boolean(
    navigatedHistoryTarget &&
    navigatedHistoryTarget.target === 'D:\\Proj1' &&
    navigatedHistoryTarget.opts.forcePrismOpen === true,
  ),
)
await toggleMenuState.menu.items[2].onClick()
ok(
  'clicking global settings opens PrismSettingsModal in global scope without requiring prismOpen',
  Boolean(
    toggleMenuState.prismSettings &&
    toggleMenuState.prismSettings.open &&
    toggleMenuState.prismSettings.scope === 'global',
  ),
)
await toggleMenuState.menu.items[3].onClick()
ok(
  'clicking folder settings opens PrismSettingsModal in folder scope',
  Boolean(
    toggleMenuState.prismSettings &&
    toggleMenuState.prismSettings.open &&
    toggleMenuState.prismSettings.scope === 'folder',
  ),
)

// Tri-state override helpers & shouldAutoEnterPrism matrix
eq(triStateFromNullableBool(null), 'inherit', 'triStateFromNullableBool maps null -> inherit')
eq(triStateFromNullableBool(true), 'on', 'triStateFromNullableBool maps true -> on')
eq(triStateFromNullableBool(false), 'off', 'triStateFromNullableBool maps false -> off')
eq(nullableBoolFromTriState('inherit'), null, 'nullableBoolFromTriState maps inherit -> null')
eq(nullableBoolFromTriState('on'), true, 'nullableBoolFromTriState maps on -> true')
eq(nullableBoolFromTriState('off'), false, 'nullableBoolFromTriState maps off -> false')
eq(resolveEffectivePrismBool(null, false), false, 'resolveEffectivePrismBool inherits global false')
eq(resolveEffectivePrismBool(null, true), true, 'resolveEffectivePrismBool inherits global true')
eq(resolveEffectivePrismBool(false, true), false, 'folder false overrides global true')
eq(resolveEffectivePrismBool(true, false), true, 'folder true overrides global false')
eq(isDriveRootClientPath('D:\\'), true, 'isDriveRootClientPath detects Windows drive root')
eq(isDriveRootClientPath('D:\\Proj\\Alpha'), false, 'isDriveRootClientPath allows normal directories')

eq(shouldAutoEnterPrism('D:\\Proj\\Alpha', ['d:/proj/alpha']), true, 'shouldAutoEnterPrism matches normalized path')
eq(shouldAutoEnterPrism('D:\\Proj\\Beta', ['d:/proj/alpha']), false, 'shouldAutoEnterPrism ignores unconfigured path')
eq(shouldAutoEnterPrism('D:\\Proj\\Alpha', []), false, 'shouldAutoEnterPrism returns false for empty list')
eq(
  shouldAutoEnterPrism('D:\\Proj\\Fresh', {
    globalAutoEnter: true,
    autoEnterPathKeys: [],
    autoEnterDisabledPathKeys: [],
    configuredPathKeys: [],
  }),
  false,
  'shouldAutoEnterPrism does NOT enter uninitialized folder/subdir even when globalAutoEnter is true',
)
eq(
  shouldAutoEnterPrism('D:\\Proj\\Configured', {
    globalAutoEnter: true,
    autoEnterPathKeys: [],
    autoEnterDisabledPathKeys: [],
    configuredPathKeys: ['d:/proj/configured'],
  }),
  true,
  'shouldAutoEnterPrism enters configured folder when globalAutoEnter is true',
)
eq(
  shouldAutoEnterPrism('D:\\Proj\\Configured\\Subdir', {
    globalAutoEnter: true,
    autoEnterPathKeys: ['d:/proj/configured'],
    autoEnterDisabledPathKeys: [],
    configuredPathKeys: ['d:/proj/configured'],
  }),
  false,
  'shouldAutoEnterPrism never cascades to uninitialized subdirectory of configured parent',
)
eq(
  shouldAutoEnterPrism('D:\\', {
    globalAutoEnter: true,
    autoEnterPathKeys: ['d:'],
    autoEnterDisabledPathKeys: [],
    configuredPathKeys: ['d:'],
  }),
  false,
  'shouldAutoEnterPrism blocks drive root even when globalAutoEnter is true',
)
eq(
  shouldAutoEnterPrism('D:\\Proj\\OptOut', {
    globalAutoEnter: true,
    autoEnterPathKeys: ['d:/proj/optout'],
    autoEnterDisabledPathKeys: ['d:/proj/optout'],
    configuredPathKeys: ['d:/proj/optout'],
  }),
  false,
  'shouldAutoEnterPrism respects per-folder autoEnterDisabledPathKeys opt-out when global is true',
)

// Cascader native .fm-menu/.fm-submenu classes, fixed positioning, global vs folder scope, & 0-diff auto-to-template save
let v2GlobalPayload = null
let v2FolderPayload = null
let v2SavedPresetOpts = null
let v2Scope = 'global'
const v2State = {
  models: [
    {
      value: 'deepseek::deepseek-reasoner',
      label: 'DeepSeek R1',
      efforts: [
        { id: 'low', name: '低 (low)' },
        { id: 'high', name: '高 (high)' },
      ],
    },
  ],
  prism: {
    presets: canvasState.prism.presets,
    globalSettings: { modelSpec: '', refreshOnOpen: false, autoEnterPrism: false },
    usageLogs: [],
    byWindow: {
      w1: {
        ...canvasState.prism.byWindow.w1,
        data: {
          ...canvasState.prism.byWindow.w1.data,
          config: { presetId: 'auto', customColumns: [] },
          cachedBriefing: {
            ...canvasState.prism.byWindow.w1.data.cachedBriefing,
            presetId: 'auto',
            payload: {
              ...canvasState.prism.byWindow.w1.data.cachedBriefing.payload,
              sections: [
                { key: 's1', title: '项目概览', items: [{ text: '概览内容' }] },
                { key: 's2', title: '近期进展', items: [{ text: '进展内容' }] },
              ],
            },
          },
        },
      },
    },
  },
}
const v2Mod = createPrismSettingsModal({
  h: ui.h,
  React: ui.React,
  getState: () =>
    Object.assign({}, v2State, {
      prismSettings: {
        open: true,
        scope: v2Scope,
        tab: 'runtime',
        winId: v2Scope === 'folder' ? 'w1' : '',
        path: v2Scope === 'folder' ? 'D:\\Proj' : '',
        loading: false,
      },
    }),
  prismClient: {
    closeSettings: () => {},
    saveGlobalSettings: async (p) => {
      v2GlobalPayload = p
    },
    saveFolderConfig: async (...args) => {
      v2FolderPayload = args
    },
    applyFolderSemantics: async () => {},
    savePreset: async (preset, opts) => {
      v2SavedPresetOpts = { preset, opts }
      return { ok: true }
    },
    deletePreset: async () => {},
  },
  copyText: async () => {},
})
let v2GlobalTree = ui.render(v2Mod.PrismSettingsModal, {}, 'settings-v2-global')
const globalRefreshSel = ui.findNodes(
  v2GlobalTree,
  (n) => n.type === 'select' && n.props['data-prism-global-refresh-on-open'] === '1',
)[0]
const globalAutoEnterSel = ui.findNodes(
  v2GlobalTree,
  (n) => n.type === 'select' && n.props['data-prism-global-auto-enter'] === '1',
)[0]
ok(
  'Global settings scope renders global selects defaulting to off',
  Boolean(
    globalRefreshSel &&
    globalRefreshSel.props.value === 'off' &&
    globalAutoEnterSel &&
    globalAutoEnterSel.props.value === 'off',
  ),
)
// Cascader uses native .fm-menu/.fm-submenu with fixed left/top coordinates
const v2Trigger = ui.findNodes(
  v2GlobalTree,
  (n) => n.type === 'button' && n.props['data-prism-model-scope'] === 'global',
)[0]
v2Trigger.props.onClick()
v2GlobalTree = ui.render(v2Mod.PrismSettingsModal, {}, 'settings-v2-global')
const l1Menu = ui.findNodes(
  v2GlobalTree,
  (n) => typeof n.props.className === 'string' && n.props.className.includes('fm-menu prism-model-l1'),
)[0]
const l2Menu = ui.findNodes(
  v2GlobalTree,
  (n) => typeof n.props.className === 'string' && n.props.className.includes('fm-menu fm-submenu prism-model-l2'),
)[0]
ok(
  'Cascader renders unified .fm-menu.prism-model-l1 and .fm-menu.fm-submenu.prism-model-l2 with fixed coordinates',
  Boolean(
    l1Menu &&
    l2Menu &&
    l1Menu.props.style &&
    l1Menu.props.style.left !== undefined &&
    l2Menu.props.style &&
    l2Menu.props.style.left !== undefined,
  ),
)
globalRefreshSel.props.onChange({ target: { value: 'on' } })
globalAutoEnterSel.props.onChange({ target: { value: 'on' } })
v2GlobalTree = ui.render(v2Mod.PrismSettingsModal, {}, 'settings-v2-global')
ui.findNodes(
  v2GlobalTree,
  (n) => n.type === 'button' && n.props['data-prism-action'] === 'save-global-settings',
)[0].props.onClick()
eq(v2GlobalPayload && v2GlobalPayload.refreshOnOpen, true, 'saveGlobalSettings receives refreshOnOpen:true')
eq(v2GlobalPayload && v2GlobalPayload.autoEnterPrism, true, 'saveGlobalSettings receives autoEnterPrism:true')

// Switch to folder scope: global settings section is hidden; per-folder selects default to inherit
v2Scope = 'folder'
let v2Tree = ui.render(v2Mod.PrismSettingsModal, {}, 'settings-v2-folder')
eq(
  ui.findNodes(v2Tree, (n) => n.props && n.props['data-prism-global-refresh-on-open'] === '1').length,
  0,
  'Folder scope hides global refreshOnOpen/autoEnterPrism section',
)
const folderRefreshSel = ui.findNodes(
  v2Tree,
  (n) => n.type === 'select' && n.props['data-prism-folder-refresh-on-open'] === '1',
)[0]
const folderAutoEnterSel = ui.findNodes(
  v2Tree,
  (n) => n.type === 'select' && n.props['data-prism-folder-auto-enter'] === '1',
)[0]
ok(
  'Per-folder selects default to inherit',
  Boolean(
    folderRefreshSel &&
    folderRefreshSel.props.value === 'inherit' &&
    folderAutoEnterSel &&
    folderAutoEnterSel.props.value === 'inherit',
  ),
)

// Saving folder while still inherit preserves null in SQLite
ui.findNodes(
  v2Tree,
  (n) => n.type === 'button' && n.props['data-prism-action'] === 'save-folder-settings',
)[0].props.onClick()
ok(
  'saveFolderConfig passes refreshOnOpen:null & autoEnterPrism:null when folder selects remain inherit',
  Boolean(
    v2FolderPayload &&
    v2FolderPayload[2] &&
    v2FolderPayload[2].refreshOnOpen === null &&
    v2FolderPayload[2].autoEnterPrism === null,
  ),
)

folderRefreshSel.props.onChange({ target: { value: 'on' } })
folderAutoEnterSel.props.onChange({ target: { value: 'off' } })
v2Tree = ui.render(v2Mod.PrismSettingsModal, {}, 'settings-v2-folder')
ui.findNodes(
  v2Tree,
  (n) => n.type === 'button' && n.props['data-prism-action'] === 'save-folder-settings',
)[0].props.onClick()
ok(
  'saveFolderConfig receives explicit folder true / false tri-state overrides',
  Boolean(
    v2FolderPayload &&
    v2FolderPayload[2] &&
    v2FolderPayload[2].refreshOnOpen === true &&
    v2FolderPayload[2].autoEnterPrism === false,
  ),
)

// Saving active auto columns to a named custom template keeps Apply hidden unless column content changes
ui.findNodes(v2Tree, (n) => n.type === 'button' && ui.textOf(n) === '透镜专属配置')[0].props.onClick()
v2Tree = ui.render(v2Mod.PrismSettingsModal, {}, 'settings-v2-folder')
const tplNameInput = ui.findNodes(
  v2Tree,
  (n) => n.type === 'input' && typeof n.props.placeholder === 'string' && n.props.placeholder.includes('模板名'),
)[0]
tplNameInput.props.onChange({ target: { value: '我的自动模板' } })
v2Tree = ui.render(v2Mod.PrismSettingsModal, {}, 'settings-v2-folder')
await ui
  .findNodes(v2Tree, (n) => n.type === 'button' && n.props['data-prism-action'] === 'save-preset-template')[0]
  .props.onClick()
ok(
  'Saving auto columns as custom template passes bindPath & winId for 0-LLM binding',
  Boolean(
    v2SavedPresetOpts &&
    v2SavedPresetOpts.preset.name === '我的自动模板' &&
    v2SavedPresetOpts.opts &&
    v2SavedPresetOpts.opts.bindPath === 'D:\\Proj' &&
    v2SavedPresetOpts.opts.winId === 'w1',
  ),
)
v2Tree = ui.render(v2Mod.PrismSettingsModal, {}, 'settings-v2-folder')
eq(
  ui.findNodes(v2Tree, (n) => n.type === 'button' && n.props['data-prism-action'] === 'apply-semantics').length,
  0,
  'Apply button stays hidden when only saving auto columns as custom template without editing columns',
)
const v2ColTitleInput = ui.findNodes(v2Tree, (n) => n.type === 'input' && n.props.placeholder === '栏目标题')[0]
v2ColTitleInput.props.onChange({ target: { value: '改名后的栏目' } })
v2Tree = ui.render(v2Mod.PrismSettingsModal, {}, 'settings-v2-folder')
eq(
  ui.findNodes(v2Tree, (n) => n.type === 'button' && n.props['data-prism-action'] === 'apply-semantics').length,
  1,
  'Apply button appears once a column title or focusNote actually changes',
)

// togglePrism respects refreshOnOpen (global + per-folder tri-state override) + hasChanges guard
function makeRefreshOnOpenHarness({ refreshOnOpen, folderRefreshOnOpen = null, hasChanges, hasCached }) {
  let generateCalls = 0
  let hState = {
    info: { prism: true },
    windows: [{ id: 'w9', path: 'D:\\WatchProj', prismOpen: false, prismLens: 'briefing' }],
    prism: {
      configuredPathKeys: ['d:/watchproj'],
      autoEnterPathKeys: [],
      autoEnterDisabledPathKeys: [],
      byWindow: {},
      presets: [],
      globalSettings: { modelSpec: '', refreshOnOpen, autoEnterPrism: false },
      history: [],
      usageLogs: [],
    },
    menu: null,
    prismSettings: null,
    prismPreflight: null,
  }
  const client = createPrismClient({
    getState: () => hState,
    patch: (next) => {
      hState = Object.assign({}, hState, next)
    },
    patchWindow: (winId, next) => {
      hState = Object.assign({}, hState, {
        windows: hState.windows.map((w) => (w.id === winId ? Object.assign({}, w, next) : w)),
      })
    },
    windowById: (winId) => hState.windows.find((w) => w.id === winId) || null,
    rpc: async (action) => {
      if (action === 'prismState') {
        return {
          ok: true,
          pathKey: 'd:/watchproj',
          config: { presetId: 'auto', refreshOnOpen: folderRefreshOnOpen },
          hasChanges,
          cachedBriefing: hasCached ? { payload: { headline: '已有简报' }, snapshotHash: 's1' } : null,
          presets: [],
          globalSettings: { modelSpec: '', refreshOnOpen, autoEnterPrism: false },
        }
      }
      if (action === 'prismGenerate') {
        generateCalls += 1
        return { ok: true, briefing: { payload: { headline: '更新简报' } } }
      }
      return { ok: true }
    },
  })
  return { client, getGenerateCalls: () => generateCalls }
}
const hTrigger = makeRefreshOnOpenHarness({ refreshOnOpen: true, hasChanges: true, hasCached: true })
await hTrigger.client.togglePrism('w9')
eq(
  hTrigger.getGenerateCalls(),
  1,
  'togglePrism triggers prismGenerate when refreshOnOpen:true, hasChanges:true & cachedBriefing exists',
)
const hFolderOff = makeRefreshOnOpenHarness({
  refreshOnOpen: true,
  folderRefreshOnOpen: false,
  hasChanges: true,
  hasCached: true,
})
await hFolderOff.client.togglePrism('w9')
eq(hFolderOff.getGenerateCalls(), 0, 'folder refreshOnOpen:false overrides global refreshOnOpen:true')
const hFolderOn = makeRefreshOnOpenHarness({
  refreshOnOpen: false,
  folderRefreshOnOpen: true,
  hasChanges: true,
  hasCached: true,
})
await hFolderOn.client.togglePrism('w9')
eq(hFolderOn.getGenerateCalls(), 1, 'folder refreshOnOpen:true overrides global refreshOnOpen:false')
const hClean = makeRefreshOnOpenHarness({ refreshOnOpen: true, hasChanges: false, hasCached: true })
await hClean.client.togglePrism('w9')
eq(hClean.getGenerateCalls(), 0, 'togglePrism skips prismGenerate when hasChanges:false')
const hDisabled = makeRefreshOnOpenHarness({ refreshOnOpen: false, hasChanges: true, hasCached: true })
await hDisabled.client.togglePrism('w9')
eq(hDisabled.getGenerateCalls(), 0, 'togglePrism skips prismGenerate when refreshOnOpen:false')

// Preflight pure helpers, oversize expansion, red size, dir count coloring, Shift multi-select & batch toggle, and media glyphs
eq(classifyDirFileCountTone(12), '', 'dir with < 50 files uses default tone')
eq(classifyDirFileCountTone(50), 'is-warn', 'dir with 50 files uses is-warn')
eq(classifyDirFileCountTone(199), 'is-warn', 'dir with 199 files uses is-warn')
eq(classifyDirFileCountTone(200), 'is-danger', 'dir with >= 200 files uses is-danger')

const richPreTree = {
  type: 'dir',
  name: 'proj',
  relPath: '',
  fileCount: 315,
  totalBytes: 500000,
  children: [
    ...[1, 2, 3, 4, 5].map((idx) => ({
      type: 'file',
      name: `recent-${idx}.js`,
      relPath: `recent-${idx}.js`,
      tier: 1,
      readable: true,
      isNoise: false,
      warnOversize: false,
      sizeBytes: 512,
      mtimeMs: 3000 + idx,
      isAnchor: false,
      roleBadge: 'recent',
    })),
    {
      type: 'dir',
      name: 'small-dir',
      relPath: 'small-dir',
      fileCount: 10,
      totalBytes: 2048,
      children: [
        {
          type: 'file',
          name: 'README.md',
          relPath: 'small-dir/README.md',
          tier: 1,
          readable: true,
          isNoise: false,
          warnOversize: false,
          sizeBytes: 1024,
          mtimeMs: 5000,
          isAnchor: true,
          roleBadge: 'anchor',
        },
      ],
    },
    {
      type: 'dir',
      name: 'warn-dir',
      relPath: 'warn-dir',
      fileCount: 60,
      totalBytes: 180000,
      children: [
        {
          type: 'file',
          name: 'big-spec.md',
          relPath: 'warn-dir/big-spec.md',
          tier: 1,
          readable: true,
          isNoise: false,
          warnOversize: true,
          sizeBytes: 90 * 1024,
          mtimeMs: 4000,
          isAnchor: true,
          roleBadge: 'anchor',
        },
      ],
    },
    {
      type: 'dir',
      name: 'danger-dir',
      relPath: 'danger-dir',
      fileCount: 240,
      totalBytes: 300000,
      children: [
        {
          type: 'file',
          name: 'old-huge.txt',
          relPath: 'danger-dir/old-huge.txt',
          tier: 1,
          readable: true,
          isNoise: false,
          warnOversize: true,
          sizeBytes: 80 * 1024,
          mtimeMs: 10,
          isAnchor: false,
          roleBadge: 'normal',
        },
      ],
    },
  ],
}

eq(
  collectOversizeSelectedDirs(richPreTree, new Set(['small-dir/README.md', 'warn-dir/big-spec.md'])),
  Object.assign(Object.create(null), { 'warn-dir': true }),
  'collectOversizeSelectedDirs expands only dirs containing selected warnOversize files',
)

eq(
  applyBatchTreeExclusion(richPreTree, ['warn-dir/big-spec.md'], ['warn-dir'], false),
  [],
  're-including a directory clears descendant exclusions underneath it',
)

const preMultiMod = createPrismPreflightModal({
  h: ui.h,
  React: ui.React,
  getState: () => ({
    prism: { presets: canvasState.prism.presets },
    prismPreflight: {
      open: true,
      loading: false,
      winId: 'w1',
      path: 'D:\\RichProj',
      reason: '',
      data: {
        ok: true,
        tree: richPreTree,
        presets: canvasState.prism.presets,
        git: { present: false, commits: [], workingChanges: [] },
      },
    },
  }),
  prismClient: {
    closePreflight: () => {},
    generateBriefing: async () => {},
    saveLocalOnlyFromPreflight: async () => {},
  },
})

let richTreeVdom = ui.render(preMultiMod.PrismPreflightModal, {}, 'preflight-multi')
const richText = ui.textOf(richTreeVdom)
ok('small-dir with small anchor stays collapsed by default', !richText.includes('README.md'))
ok('danger-dir with unselected oversize file stays collapsed by default', !richText.includes('old-huge.txt'))
ok('warn-dir with selected oversize file auto-expands', richText.includes('big-spec.md'))
ok('⚠️ 超大文件 badge is no longer rendered', !richText.includes('超大文件'))

const oversizeStatNodes = ui.findNodes(
  richTreeVdom,
  (n) => n.props && n.props['data-prism-oversize'] === '1' && String(n.props.className || '').includes('is-oversize'),
)
eq(oversizeStatNodes.length, 1, 'oversize file size field gets is-oversize red styling')

const countToneNodes = ui.findNodes(richTreeVdom, (n) => n.props && n.props['data-prism-count-tone'])
eq(
  countToneNodes.map((n) => n.props['data-prism-count-tone']),
  ['normal', 'is-warn', 'is-danger'],
  'directory file counts colored normal (<50), is-warn (50..199), is-danger (>=200)',
)

// Click small-dir then Shift+Click danger-dir -> selects small-dir, warn-dir, warn-dir/big-spec.md, danger-dir; checkbox click excludes all
const smallDirRow = ui.findNodes(richTreeVdom, (n) => n.props && n.props['data-prism-tree-path'] === 'small-dir')[0]
smallDirRow.props.onClick({ stopPropagation() {}, shiftKey: false, ctrlKey: false, metaKey: false })
richTreeVdom = ui.render(preMultiMod.PrismPreflightModal, {}, 'preflight-multi')
const dangerDirRow = ui.findNodes(richTreeVdom, (n) => n.props && n.props['data-prism-tree-path'] === 'danger-dir')[0]
dangerDirRow.props.onClick({ stopPropagation() {}, shiftKey: true, ctrlKey: false, metaKey: false })
richTreeVdom = ui.render(preMultiMod.PrismPreflightModal, {}, 'preflight-multi')
const selectedTreeRows = ui.findNodes(
  richTreeVdom,
  (n) => n.props && n.props['data-prism-tree-path'] && String(n.props.className || '').includes('is-selected'),
)
eq(
  selectedTreeRows.map((n) => n.props['data-prism-tree-path']),
  ['small-dir', 'warn-dir', 'warn-dir/big-spec.md', 'danger-dir'],
  'Shift+Click selects contiguous visible range across directories and files',
)
const smallDirRowAfter = ui.findNodes(
  richTreeVdom,
  (n) => n.props && n.props['data-prism-tree-path'] === 'small-dir',
)[0]
const smallDirCb = ui.findNodes(smallDirRowAfter, (n) => n.type === 'input' && n.props.type === 'checkbox')[0]
smallDirCb.props.onChange()
richTreeVdom = ui.render(preMultiMod.PrismPreflightModal, {}, 'preflight-multi')
const excludedTreeRows = ui.findNodes(
  richTreeVdom,
  (n) => n.props && n.props['data-prism-tree-path'] && String(n.props.className || '').includes('is-excluded'),
)
ok(
  'toggling one checkbox in multi-selection batch-excludes all selected directories & files',
  excludedTreeRows.length === 3 && ui.textOf(richTreeVdom).includes('将读取 5 个文件'),
)

eq(glyphFor({ name: 'clip.mkv', dir: false }), '🎬', 'glyphFor maps mkv to video glyph')
eq(glyphFor({ name: 'song.opus', dir: false }), '🎵', 'glyphFor maps opus to audio glyph')
eq(glyphFor({ name: 'subtitles.srt', dir: false }), '💬', 'glyphFor maps srt to subtitle glyph')

// 15. Prism V2: 60° equilateral icon bitmap cache, visible-spectrum merging, transparent folder badges,
//     traceless first-time preflight cancel, danger-red folder reset, & badge click/context actions
// 15a. Equilateral triangle geometry & strictly downward Snell/Cauchy dispersion
{
  const { ax, ay, bx, by, cx, cy } = PRISM_TRIANGLE_PTS
  const ab = Math.hypot(ax - bx, ay - by)
  const bc = Math.hypot(bx - cx, by - cy)
  const ca = Math.hypot(cx - ax, cy - ay)
  ok(
    'PRISM_TRIANGLE_PTS forms a strict 60° equilateral triangle',
    Math.abs(ab - bc) < 0.05 && Math.abs(bc - ca) < 0.05 && Math.abs(ca - ab) < 0.05,
  )
  const sampleU = [0, 0.2, 0.4, 0.6, 0.8, 1.0]
  const pts = sampleU.map((u) => prismDispersionPointAt(u))
  ok(
    'every dispersed ray refracts strictly downward-right (ey > hy) with monotonic top-to-bottom order',
    pts.every((pt, idx) => pt.ey > pt.hy && pt.ex > pt.hx && (idx === 0 || pt.ey > pts[idx - 1].ey)),
  )

  // Contiguous visible-spectrum band merging (Red+Orange merge; Red+Cyan preserve gap)
  const red = { id: 'briefing', color: '#fb7185', bandStart: 0.0, bandEnd: 0.2 }
  const orange = { id: 'activity', color: '#fb923c', bandStart: 0.2, bandEnd: 0.4 }
  const cyan = { id: 'deps', color: '#38bdf8', bandStart: 0.6, bandEnd: 0.8 }
  const mergedAdj = mergeContiguousSpectrumBands(sortLensesByVisibleSpectrum([orange, red]))
  eq(mergedAdj.length, 1, 'adjacent Red + Orange merge into 1 continuous dispersed wedge')
  eq(mergedAdj[0].start, 0.0, 'merged Red+Orange wedge starts at 0.0')
  eq(mergedAdj[0].end, 0.4, 'merged Red+Orange wedge ends at 0.4')
  eq(
    mergedAdj[0].items.map((s) => s.color),
    ['#fb7185', '#fb923c'],
    'merged wedge keeps Red->Orange top-to-bottom stops',
  )

  const separated = mergeContiguousSpectrumBands(sortLensesByVisibleSpectrum([cyan, red]))
  eq(separated.length, 2, 'non-adjacent Red + Cyan-Blue preserve true angular gap as 2 separate wedges')
  eq(separated[0].start, 0.0, 'first separated wedge is Red at [0.0, 0.2]')
  eq(separated[1].start, 0.6, 'second separated wedge is Cyan-Blue at [0.6, 0.8]')

  // Offscreen HiDPI canvas LRU bitmap cache & SVG fallback
  let renderedCanvasCount = 0
  const makeMockCtx = () => {
    const grad = { addColorStop() {} }
    return {
      save() {},
      restore() {},
      scale() {},
      translate() {},
      setTransform() {},
      clearRect() {},
      clip() {},
      fillRect() {},
      drawImage() {},
      beginPath() {},
      moveTo() {},
      lineTo() {},
      arcTo() {},
      quadraticCurveTo() {},
      closePath() {},
      fill() {},
      stroke() {},
      createLinearGradient: () => grad,
    }
  }
  const mockDoc = {
    createElement: (tag) => {
      if (tag !== 'canvas') return null
      renderedCanvasCount += 1
      const idx = renderedCanvasCount
      return {
        width: 0,
        height: 0,
        getContext: () => makeMockCtx(),
        toDataURL: () => `data:image/png;base64,PRISM_${idx}`,
      }
    },
  }
  const cache = createPrismIconCache({
    doc: mockDoc,
    dpr: 2,
    maxEntries: 8,
  })
  const k1 = prismIconCacheKey({ lenses: [red], variant: 'toolbar', theme: 'glass', width: 20, height: 15, dpr: 2 })
  const k2 = prismIconCacheKey({ lenses: [red], variant: 'badge', theme: 'glass', width: 20, height: 15, dpr: 2 })
  ok('toolbar and badge variants use distinct bitmap cache keys', k1 !== k2)

  const sprite1 = cache.get({ lenses: [red], variant: 'toolbar', theme: 'glass', width: 20, height: 15 })
  const sprite1Hit = cache.get({ lenses: [red], variant: 'toolbar', theme: 'glass', width: 20, height: 15 })
  eq(
    sprite1Hit && sprite1Hit.url,
    sprite1 && sprite1.url,
    'second lookup returns cached PNG sprite without re-rendering',
  )
  eq(cache.stats(), { hits: 1, misses: 1, entries: 1 }, 'cache records 1 miss and 1 hit')

  for (let w = 16; w <= 24; w += 1) {
    cache.get({ lenses: [red, orange], variant: 'badge', theme: 'glass', width: w, height: 12 })
  }
  eq(cache.size(), 8, 'LRU cache evicts oldest entries beyond maxEntries (8)')

  const spriteVdom = renderPrismSpectrumIcon(ui.h, {
    cache,
    lenses: [red, orange],
    variant: 'badge',
    theme: 'glass',
    width: 16,
    height: 12,
  })
  eq(spriteVdom.type, 'span', 'renderPrismSpectrumIcon emits cached sprite <span> when bitmap cache is active')
  ok(
    'cached sprite span carries .prism-icon-sprite, data-prism-icon-cached, and PNG backgroundImage',
    String(spriteVdom.props.className || '').includes('prism-icon-sprite') &&
      spriteVdom.props['data-prism-icon-cached'] === '1' &&
      String((spriteVdom.props.style && spriteVdom.props.style.backgroundImage) || '').includes(
        'data:image/png;base64,',
      ),
  )

  const svgFallbackVdom = renderPrismSpectrumIcon(ui.h, {
    cache: null,
    lenses: [red, orange],
    variant: 'toolbar',
    theme: 'glass',
    width: 20,
    height: 15,
  })
  eq(svgFallbackVdom.type, 'svg', 'renderPrismSpectrumIcon falls back to deterministic <svg> without canvas')
}

// 15b. Folder top-left transparent Prism badge on EntryItem (Grid + List) & ToasterRail (File Dock)
{
  const badgeReg = createLensRegistry()
  badgeReg.register({
    id: 'briefing',
    title: '目录简报',
    color: '#fb7185',
    bandStart: 0.0,
    bandEnd: 0.2,
    order: 10,
    render: () => null,
  })
  let clickedBadge = null
  let contextBadge = null
  const badgeState = {
    wmTheme: 'glass',
    info: { prism: true, toaster: true },
    prism: {
      configuredPathKeys: ['d:/proj/alpha'],
      appliedLensesByPathKey: { 'd:/proj/alpha': ['briefing'] },
    },
    toaster: {
      toasters: [
        {
          id: 't1',
          name: '汇总',
          icon: '🍞',
          color: '#f59e0b',
          watchRoutes: [{ id: 'r1', folderPath: 'D:\\Proj\\Alpha', enabled: true }],
        },
      ],
      activeSummary: { byToaster: {} },
    },
  }
  const resolvedAlpha = resolveAppliedLensesForPath('D:\\Proj\\Alpha', badgeState.prism, badgeReg)
  eq(
    resolvedAlpha.map((l) => l.id),
    ['briefing'],
    'resolveAppliedLensesForPath resolves active lenses by normalized key',
  )

  const entryItemMod = createEntryItem({
    h: ui.h,
    getState: () => badgeState,
    patch: () => {},
    icons: { paint: () => {} },
    glyphFor,
    selection: { isSelected: () => false, getSelection: () => [] },
    drag: {
      blocked: () => true,
      isEmpty: () => true,
      clearTarget: () => {},
      setTarget: () => {},
      hideTip: () => {},
      dropInto: () => {},
    },
    mutations: { commitRename: () => {} },
    prismLensRegistry: badgeReg,
    onFolderPrismBadgeClick: (_ev, entry, sid) => {
      clickedBadge = { path: entry.path, surfaceId: sid }
    },
    onFolderPrismBadgeContextMenu: (_ev, entry, sid) => {
      contextBadge = { path: entry.path, surfaceId: sid }
    },
  })

  const alphaEntry = { name: 'Alpha', path: 'D:\\Proj\\Alpha', dir: true, size: 0, mtimeMs: 1000 }
  const plainEntry = { name: 'Plain', path: 'D:\\Proj\\Plain', dir: true, size: 0, mtimeMs: 1000 }

  const gridAlphaTree = ui.render(
    entryItemMod.EntryItem,
    { entry: alphaEntry, list: false, surfaceId: 'w1', onSelect: () => {}, onOpen: () => {}, onMenu: () => {} },
    'entry-grid-alpha',
  )
  const gridPrismBtns = ui.findNodes(gridAlphaTree, (n) => n.props && n.props['data-fm-folder-prism-badge'] === '1')
  const gridToasterBadges = ui.findNodes(gridAlphaTree, (n) => n.props && n.props['data-fm-folder-watchers'])
  eq(gridPrismBtns.length, 1, 'Grid folder renders top-left transparent Prism badge when active')
  ok(
    'Grid folder Prism badge coexists with bottom-right Toaster badges without .is-list class',
    gridToasterBadges.length === 1 && !String(gridPrismBtns[0].props.className || '').includes('is-list'),
  )
  gridPrismBtns[0].props.onClick({ stopPropagation() {}, preventDefault() {} })
  gridPrismBtns[0].props.onContextMenu({ stopPropagation() {}, preventDefault() {}, clientX: 50, clientY: 60 })
  eq(
    clickedBadge,
    { path: 'D:\\Proj\\Alpha', surfaceId: 'w1' },
    'Grid Prism badge left-click triggers onFolderPrismBadgeClick',
  )
  eq(
    contextBadge,
    { path: 'D:\\Proj\\Alpha', surfaceId: 'w1' },
    'Grid Prism badge right-click triggers onFolderPrismBadgeContextMenu',
  )

  const listAlphaTree = ui.render(
    entryItemMod.EntryItem,
    { entry: alphaEntry, list: true, surfaceId: 'w1', onSelect: () => {}, onOpen: () => {}, onMenu: () => {} },
    'entry-list-alpha',
  )
  const listPrismBtns = ui.findNodes(listAlphaTree, (n) => n.props && n.props['data-fm-folder-prism-badge'] === '1')
  ok(
    'List folder renders inline .fm-folder-prism-badge.is-list after folder name',
    listPrismBtns.length === 1 && String(listPrismBtns[0].props.className || '').includes('is-list'),
  )

  const gridPlainTree = ui.render(
    entryItemMod.EntryItem,
    { entry: plainEntry, list: false, surfaceId: 'w1', onSelect: () => {}, onOpen: () => {}, onMenu: () => {} },
    'entry-grid-plain',
  )
  eq(
    ui.findNodes(gridPlainTree, (n) => n.props && n.props['data-fm-folder-prism-badge'] === '1').length,
    0,
    'Unconfigured folder renders zero Prism badges',
  )

  // ToasterRail File Dock folder tile badge
  let dockPrismOpened = null
  let dockPrismMenu = null
  const dockState = {
    wmTheme: 'glass',
    info: { prism: true, toaster: true },
    prism: badgeState.prism,
    toaster: {
      toasters: [],
      placements: {
        railPrefs: { columns: 1, side: 'right', collapsed: false, splitRatio: 0.62, soundMuted: false },
        global: { pinnedIds: [] },
        byWorkspace: {},
      },
      dock: {
        global: [{ id: 'dk-1', path: 'D:\\Proj\\Alpha', name: 'Alpha', dir: true, exists: true, pinned: true }],
        byWorkspace: {},
      },
      activeSummary: { byToaster: {} },
    },
  }
  const railMod = createToasterRail({
    h: ui.h,
    React: ui.React,
    getState: () => dockState,
    patch: () => {},
    drag: { blocked: () => true, isEmpty: () => true, hideTip: () => {}, dropInto: () => {}, getSelection: () => [] },
    icons: { paintChipIcon: () => {} },
    prismLensRegistry: badgeReg,
    prismClient: {
      openFolderInPrism: (p, opts) => {
        dockPrismOpened = { path: p, surfaceId: opts && opts.surfaceId }
      },
      openBadgeContextMenu: (_ev, item, opts) => {
        dockPrismMenu = { path: item && item.path, surfaceId: opts && opts.surfaceId }
      },
    },
    toasterClient: {
      resolveWorkspaceKey: () => 'ws1',
      resolveDockKey: () => 'ws1',
      openDockItem: () => {},
      startDockItemDrag: () => {},
      dockOp: () => {},
      updatePlacement: () => {},
    },
  })
  const railTree = ui.render(railMod.ToasterRail, { win: { id: 'w1', path: 'D:\\Proj' } }, 'rail-prism-dock')
  const dockPrismBtns = ui.findNodes(railTree, (n) => n.props && n.props['data-fm-folder-prism-badge'] === '1')
  eq(dockPrismBtns.length, 1, 'ToasterRail File Dock folder tile renders transparent top-left Prism badge')
  dockPrismBtns[0].props.onClick({ stopPropagation() {}, preventDefault() {} })
  dockPrismBtns[0].props.onContextMenu({ stopPropagation() {}, preventDefault() {}, clientX: 80, clientY: 90 })
  eq(
    dockPrismOpened,
    { path: 'D:\\Proj\\Alpha', surfaceId: 'w1' },
    'Dock Prism badge left-click calls openFolderInPrism',
  )
  eq(
    dockPrismMenu,
    { path: 'D:\\Proj\\Alpha', surfaceId: 'w1' },
    'Dock Prism badge right-click calls openBadgeContextMenu',
  )
}

// 15c. Traceless first-time preflight cancel & committed open
{
  const rpcCalls = []
  let onboardState = {
    info: { prism: true },
    windows: [{ id: 'w-new', path: 'D:\\FreshDir', prismOpen: false, prismLens: 'briefing' }],
    prism: {
      configuredPathKeys: [],
      appliedLensesByPathKey: {},
      byWindow: {},
      presets: [],
      globalSettings: { modelSpec: '' },
      history: [],
      usageLogs: [],
    },
    prismPreflight: null,
    prismProgress: null,
    prismSettings: null,
    menu: null,
  }
  const onboardClient = createPrismClient({
    getState: () => onboardState,
    patch: (next) => {
      onboardState = Object.assign({}, onboardState, next)
    },
    patchWindow: (winId, next) => {
      onboardState = Object.assign({}, onboardState, {
        windows: onboardState.windows.map((w) => (w.id === winId ? Object.assign({}, w, next) : w)),
      })
    },
    windowById: (winId) => onboardState.windows.find((w) => w.id === winId) || null,
    rpc: async (action, payload) => {
      rpcCalls.push({ action, payload })
      if (action === 'prismState') {
        return {
          ok: true,
          pathKey: 'd:/freshdir',
          config: null,
          cachedBriefing: null,
          configuredPathKeys: [],
          appliedLensesByPathKey: {},
          history: [],
          presets: [],
        }
      }
      if (action === 'prismPreflight') {
        return {
          ok: true,
          tree: sampleTree,
          presets: [],
          git: { present: false, commits: [], workingChanges: [] },
        }
      }
      return { ok: true }
    },
  })

  await onboardClient.togglePrism('w-new')
  const stateCall = rpcCalls.find((c) => c.action === 'prismState')
  eq(
    stateCall && stateCall.payload.recordHistory,
    'if-configured',
    "togglePrism passes recordHistory:'if-configured' so uninitialized folders stay out of history",
  )
  ok(
    'uninitialized togglePrism opens preflight with initialOnboarding:true',
    Boolean(
      onboardState.prismPreflight &&
      onboardState.prismPreflight.open &&
      onboardState.prismPreflight.initialOnboarding === true,
    ),
  )
  onboardClient.closePreflight()
  eq(
    onboardState.windows[0].prismOpen,
    false,
    'closing initial onboarding preflight without commit exits prismOpen back to normal file view',
  )
  eq(onboardState.prismPreflight, null, 'closePreflight clears prismPreflight modal state')
  eq(onboardState.prism.configuredPathKeys.length, 0, 'cancelled onboarding leaves configuredPathKeys empty')

  // Opening again and committing keeps prismOpen: true
  await onboardClient.togglePrism('w-new')
  onboardClient.closePreflight({ committed: true })
  eq(onboardState.windows[0].prismOpen, true, 'closePreflight({ committed: true }) keeps prismOpen active')
  onboardClient.dispose()
}

// 15d. Danger-red folder reset in PrismSettingsModal + createPrismClient.resetFolderState + badge click/menu
{
  let resetCalledArgs = null
  let modalScope = 'global'
  const resetModalMod = createPrismSettingsModal({
    h: ui.h,
    React: ui.React,
    getState: () => ({
      models: [],
      prism: {
        presets: canvasState.prism.presets,
        globalSettings: { modelSpec: '' },
        usageLogs: [],
        byWindow: { w1: canvasState.prism.byWindow.w1 },
      },
      prismSettings: {
        open: true,
        scope: modalScope,
        tab: 'runtime',
        winId: modalScope === 'folder' ? 'w1' : '',
        path: modalScope === 'folder' ? 'D:\\Proj' : '',
        loading: false,
      },
    }),
    prismClient: {
      closeSettings: () => {},
      saveGlobalSettings: async () => {},
      saveFolderConfig: async () => {},
      resetFolderState: async (wid, p) => {
        resetCalledArgs = { winId: wid, path: p }
        return { ok: true }
      },
    },
    copyText: async () => {},
  })
  const globalResetTree = ui.render(resetModalMod.PrismSettingsModal, {}, 'reset-modal-global')
  eq(
    ui.findNodes(globalResetTree, (n) => n.props && n.props['data-prism-action'] === 'reset-folder-state').length,
    0,
    'Global settings scope hides folder reset danger button',
  )

  modalScope = 'folder'
  let folderResetTree = ui.render(resetModalMod.PrismSettingsModal, {}, 'reset-modal-folder')
  const openResetBtn = ui.findNodes(
    folderResetTree,
    (n) => n.type === 'button' && n.props['data-prism-action'] === 'reset-folder-state',
  )[0]
  ok('Folder settings scope renders red 移除此目录棱镜状态… danger button', Boolean(openResetBtn))
  openResetBtn.props.onClick()
  folderResetTree = ui.render(resetModalMod.PrismSettingsModal, {}, 'reset-modal-folder')
  const confirmOverlay = ui.findNodes(folderResetTree, (n) => n.props && n.props['data-prism-confirm-reset'] === '1')[0]
  ok(
    'clicking danger button opens secondary confirm overlay explaining token ledger is preserved',
    Boolean(confirmOverlay && ui.textOf(confirmOverlay).includes('保留')),
  )
  const confirmResetBtn = ui.findNodes(
    folderResetTree,
    (n) => n.type === 'button' && n.props['data-prism-action'] === 'confirm-reset-folder-state',
  )[0]
  await confirmResetBtn.props.onClick()
  eq(
    resetCalledArgs,
    { winId: 'w1', path: 'D:\\Proj' },
    'confirming reset invokes prismClient.resetFolderState(winId, path)',
  )

  // Verify createPrismClient.resetFolderState, openFolderInPrism, & openBadgeContextMenu
  let navCall = null
  let openWinCall = null
  let resetRpcPayload = null
  let cState = {
    info: { prism: true },
    windows: [
      { id: 'w1', path: 'D:\\Proj', prismOpen: true, prismLens: 'briefing' },
      { id: 'w2', path: 'D:\\Other', prismOpen: true, prismLens: 'briefing' },
    ],
    prism: {
      configuredPathKeys: ['d:/proj', 'd:/other'],
      appliedLensesByPathKey: { 'd:/proj': ['briefing'], 'd:/other': ['briefing'] },
      autoEnterPathKeys: ['d:/proj'],
      autoEnterDisabledPathKeys: [],
      byWindow: { w1: { data: { pathKey: 'd:/proj' } }, w2: { data: { pathKey: 'd:/other' } } },
      presets: [],
      history: [{ pathKey: 'd:/proj', rawPath: 'D:\\Proj' }],
      usageLogs: [],
    },
    prismSettings: { open: true, scope: 'folder', tab: 'runtime', winId: 'w1', path: 'D:\\Proj' },
    prismPreflight: null,
    prismProgress: null,
    menu: null,
  }
  const v2Client = createPrismClient({
    getState: () => cState,
    patch: (next) => {
      cState = Object.assign({}, cState, next)
    },
    patchWindow: (winId, next) => {
      cState = Object.assign({}, cState, {
        windows: cState.windows.map((w) => (w.id === winId ? Object.assign({}, w, next) : w)),
      })
    },
    windowById: (winId) => cState.windows.find((w) => w.id === winId) || null,
    navigateWindow: async (winId, target, opts) => {
      navCall = { winId, target, opts }
    },
    openWindow: async (target, opts) => {
      openWinCall = { target, opts }
    },
    bringToFront: () => {},
    setTip: () => {},
    rpc: async (action, payload) => {
      if (action === 'prismConfig' && payload.op === 'resetFolder') {
        resetRpcPayload = payload
        return {
          ok: true,
          configuredPathKeys: ['d:/other'],
          appliedLensesByPathKey: { 'd:/other': ['briefing'] },
          autoEnterPathKeys: [],
          autoEnterDisabledPathKeys: [],
          history: [],
        }
      }
      return { ok: true }
    },
  })

  v2Client.openBadgeContextMenu({ clientX: 120, clientY: 140 }, { path: 'D:\\Proj', dir: true }, { surfaceId: 'w1' })
  ok(
    'openBadgeContextMenu creates 2-item folder badge menu (在棱镜视图中打开 & 当前目录棱镜设置…)',
    Boolean(
      cState.menu &&
      cState.menu.targetKind === 'prism-badge' &&
      cState.menu.items.length === 2 &&
      cState.menu.items[0].id === 'prism.badge.open' &&
      cState.menu.items[1].id === 'prism.badge.settings',
    ),
  )

  await v2Client.openFolderInPrism('D:\\TargetDir', { surfaceId: 'w1' })
  eq(
    navCall,
    { winId: 'w1', target: 'D:\\TargetDir', opts: { forcePrismOpen: true } },
    'openFolderInPrism inside a window navigates with forcePrismOpen:true',
  )
  await v2Client.openFolderInPrism('D:\\DesktopOnlyDir', { surfaceId: 'desktop' })
  eq(
    openWinCall,
    { target: 'D:\\DesktopOnlyDir', opts: { forcePrismOpen: true } },
    'openFolderInPrism from desktop opens new window with forcePrismOpen:true',
  )

  await v2Client.resetFolderState('w1', 'D:\\Proj')
  eq(resetRpcPayload, { op: 'resetFolder', path: 'D:\\Proj' }, 'resetFolderState dispatches prismConfig op:resetFolder')
  eq(cState.windows[0].prismOpen, false, 'resetFolderState exits prismOpen on matching window')
  eq(cState.windows[1].prismOpen, true, 'resetFolderState keeps prismOpen on unrelated window')
  eq(cState.prismSettings, null, 'resetFolderState closes settings modal')
  eq(
    cState.prism.appliedLensesByPathKey['d:/proj'],
    undefined,
    'resetFolderState removes folder from appliedLensesByPathKey',
  )
  v2Client.dispose()
}

// 15e. Regression: navigating from Prism folder to non-Prism folder resets toggle icon to default non-dispersed state;
//      enlarged grid badge (28x21) + dock (.is-dock 20x15) + list (.is-list 18x14) + dragstart suppression
{
  const navFrameState = {
    info: { prism: true, ai: false, preview: false },
    prism: Object.assign({}, canvasState.prism, {
      configuredPathKeys: ['d:/proj'],
      appliedLensesByPathKey: { 'd:/proj': ['briefing'] },
      // Simulate stale byWindow entry still pointing at previous Prism folder D:\Proj
      byWindow: { w1: canvasState.prism.byWindow.w1 },
    }),
    windows: [
      {
        id: 'w1',
        kind: 'folder',
        path: 'D:\\OtherNonPrism',
        viewMode: 'grid',
        prismOpen: false,
        prismLens: 'briefing',
        entries: [],
        x: 0,
        y: 0,
        w: 760,
        h: 520,
      },
    ],
  }
  const navFrameMod = createWindowFrame(
    Object.assign(makeFrameDeps(navFrameState), {
      prismCanvas: canvasMod,
      prismClient: {
        togglePrism: () => {},
        isConfiguredPath: (p) => normalizePrismClientKey(p) === 'd:/proj',
      },
    }),
  )
  const nonPrismTree = ui.render(navFrameMod.WindowFrame, { win: navFrameState.windows[0] }, 'frame-nav-nonprism')
  const nonPrismToggle = ui.findNodes(nonPrismTree, (n) => n.props && n.props['data-fm-prism-toggle'] === '1')[0]
  const nonPrismIcon = ui.findNodes(
    nonPrismToggle,
    (n) => n.props && n.props['data-prism-spectrum-count'] !== undefined,
  )[0]
  eq(
    nonPrismIcon && nonPrismIcon.props['data-prism-spectrum-count'],
    '0',
    'WindowFrame resets Prism toggle icon to default (0 spectra) on non-Prism folder even if byWindow has stale data',
  )

  navFrameState.windows[0].path = 'D:\\Proj'
  const backToPrismTree = ui.render(navFrameMod.WindowFrame, { win: navFrameState.windows[0] }, 'frame-nav-prism')
  const backToggle = ui.findNodes(backToPrismTree, (n) => n.props && n.props['data-fm-prism-toggle'] === '1')[0]
  const backIcon = ui.findNodes(backToggle, (n) => n.props && n.props['data-prism-spectrum-count'] !== undefined)[0]
  eq(
    backIcon && backIcon.props['data-prism-spectrum-count'],
    '1',
    'WindowFrame shows dispersed spectrum (1) on configured Prism folder even when prismOpen is false',
  )

  // clearWindowState & async loadState race guard when window navigates mid-flight
  let resolveSlowRpc = null
  let raceState = {
    info: { prism: true },
    windows: [{ id: 'wr', path: 'D:\\Proj', prismOpen: true, prismLens: 'briefing' }],
    prism: {
      configuredPathKeys: ['d:/proj'],
      appliedLensesByPathKey: { 'd:/proj': ['briefing'] },
      byWindow: { wr: { data: { pathKey: 'd:/proj', config: { presetId: 'auto' } } } },
      presets: [],
      history: [],
      usageLogs: [],
    },
  }
  const raceClient = createPrismClient({
    getState: () => raceState,
    patch: (next) => {
      raceState = Object.assign({}, raceState, next)
    },
    patchWindow: () => {},
    windowById: (id) => raceState.windows.find((w) => w.id === id) || null,
    rpc: () =>
      new Promise((resolve) => {
        resolveSlowRpc = resolve
      }),
  })
  raceClient.clearWindowState('wr')
  eq(raceState.prism.byWindow.wr, undefined, 'clearWindowState removes stale per-window prism slice')

  const pendingLoad = raceClient.loadState('wr', 'D:\\Proj')
  raceState.windows[0].path = 'D:\\OtherNonPrism'
  raceClient.clearWindowState('wr')
  resolveSlowRpc({
    ok: true,
    pathKey: 'd:/proj',
    rootPath: 'D:\\Proj',
    config: { presetId: 'auto' },
    configuredPathKeys: ['d:/proj'],
    appliedLensesByPathKey: { 'd:/proj': ['briefing'] },
  })
  await pendingLoad
  eq(
    raceState.prism.byWindow.wr,
    undefined,
    'in-flight loadState response for previous folder does not repopulate byWindow after window navigated away',
  )
  raceClient.dispose()

  // Enlarged grid badge (28x21) + dock (.is-dock 20x15) + list (.is-list 18x14) + dragStart cancellation
  const sizeReg = createLensRegistry()
  sizeReg.register({
    id: 'briefing',
    title: '目录简报',
    color: '#fb7185',
    bandStart: 0.0,
    bandEnd: 0.2,
    order: 10,
    render: () => null,
  })
  const sizeState = {
    wmTheme: 'glass',
    info: { prism: true, toaster: false },
    prism: { configuredPathKeys: ['d:/proj/alpha'], appliedLensesByPathKey: { 'd:/proj/alpha': ['briefing'] } },
    toaster: {
      toasters: [],
      placements: {
        railPrefs: { columns: 1, side: 'right', collapsed: false },
        global: { pinnedIds: [] },
        byWorkspace: {},
      },
      dock: {
        global: [{ id: 'dk-s', path: 'D:\\Proj\\Alpha', name: 'Alpha', dir: true, exists: true, pinned: true }],
        byWorkspace: {},
      },
      activeSummary: { byToaster: {} },
    },
  }
  const sizeEntryMod = createEntryItem({
    h: ui.h,
    getState: () => sizeState,
    patch: () => {},
    icons: { paint: () => {} },
    glyphFor,
    selection: { isSelected: () => false, getSelection: () => [] },
    drag: {
      blocked: () => true,
      isEmpty: () => true,
      clearTarget: () => {},
      setTarget: () => {},
      hideTip: () => {},
      dropInto: () => {},
    },
    mutations: { commitRename: () => {} },
    prismLensRegistry: sizeReg,
  })
  const sampleDir = { name: 'Alpha', path: 'D:\\Proj\\Alpha', dir: true, size: 0, mtimeMs: 1000 }
  const gridSizeTree = ui.render(
    sizeEntryMod.EntryItem,
    { entry: sampleDir, list: false, surfaceId: 'w1', onSelect: () => {}, onOpen: () => {}, onMenu: () => {} },
    'badge-size-grid',
  )
  const gridBadge = ui.findNodes(gridSizeTree, (n) => n.props && n.props['data-fm-folder-prism-badge'] === '1')[0]
  const gridSvg = ui.findNodes(gridBadge, (n) => n.type === 'svg')[0]
  eq([gridSvg.props.width, gridSvg.props.height], [28, 21], 'Grid view folder Prism badge uses enlarged 28x21 icon')
  let dragPrevented = false
  let dragStopped = false
  gridBadge.props.onDragStart({
    preventDefault() {
      dragPrevented = true
    },
    stopPropagation() {
      dragStopped = true
    },
  })
  ok('Grid Prism badge suppresses accidental micro-drag from draggable parent item', dragPrevented && dragStopped)

  const listSizeTree = ui.render(
    sizeEntryMod.EntryItem,
    { entry: sampleDir, list: true, surfaceId: 'w1', onSelect: () => {}, onOpen: () => {}, onMenu: () => {} },
    'badge-size-list',
  )
  const listBadge = ui.findNodes(listSizeTree, (n) => n.props && n.props['data-fm-folder-prism-badge'] === '1')[0]
  const listSvg = ui.findNodes(listBadge, (n) => n.type === 'svg')[0]
  eq([listSvg.props.width, listSvg.props.height], [18, 14], 'List view inline Prism badge stays compact at 18x14')

  const dockSizeMod = createToasterRail({
    h: ui.h,
    React: ui.React,
    getState: () => sizeState,
    patch: () => {},
    drag: { blocked: () => true, isEmpty: () => true, hideTip: () => {}, dropInto: () => {}, getSelection: () => [] },
    icons: { paintChipIcon: () => {} },
    prismLensRegistry: sizeReg,
    prismClient: {},
    toasterClient: {
      resolveWorkspaceKey: () => 'ws1',
      resolveDockKey: () => 'ws1',
      openDockItem: () => {},
      startDockItemDrag: () => {},
      dockOp: () => {},
      updatePlacement: () => {},
    },
  })
  const dockSizeTree = ui.render(dockSizeMod.ToasterRail, { win: { id: 'w1', path: 'D:\\Proj' } }, 'badge-size-dock')
  const dockBadge = ui.findNodes(dockSizeTree, (n) => n.props && n.props['data-fm-folder-prism-badge'] === '1')[0]
  const dockSvg = ui.findNodes(dockBadge, (n) => n.type === 'svg')[0]
  ok('File Dock folder Prism badge carries .is-dock class', String(dockBadge.props.className || '').includes('is-dock'))
  eq([dockSvg.props.width, dockSvg.props.height], [20, 15], 'File Dock folder Prism badge renders at 20x15')
}

// 15f. Apple Intelligence 4-pass rounded perimeter glow, dual-column loading skeleton, & generating/pulse alignment
{
  const rosePal = deriveLensGlowPalette({ id: 'briefing', color: '#fb7185' })
  eq(
    rosePal,
    { c1: '#fb7185', c2: '#fda4af', c3: '#fb923c', c4: '#f472b6' },
    'deriveLensGlowPalette returns curated rose-red/coral analogous stops for briefing lens',
  )
  const customPal = deriveLensGlowPalette({ id: 'custom-green', color: '#22c55e' })
  ok(
    'deriveLensGlowPalette synthesizes valid 4-stop hex palette for custom lens colors',
    [customPal.c1, customPal.c2, customPal.c3, customPal.c4].every((c) => /^#[0-9a-f]{6}$/i.test(c)),
  )

  eq(
    resolvePrismEdgeGlowState({ isLoading: true, isGenerating: false, timedPhase: 'idle', timedPalette: 'spectrum' }),
    { phase: 'loading', palette: 'spectrum', fadeFrom: 'burst' },
    'resolvePrismEdgeGlowState prioritizes full-spectrum loading phase',
  )
  eq(
    resolvePrismEdgeGlowState({ isLoading: false, isGenerating: true, timedPhase: 'idle', timedPalette: 'spectrum' }),
    { phase: 'generating', palette: 'lens', fadeFrom: 'pulse' },
    'resolvePrismEdgeGlowState switches to lens-tinted generating phase while AI is running',
  )
  eq(
    resolvePrismEdgeGlowState({ isLoading: false, isGenerating: false, timedPhase: 'pulse', timedPalette: 'lens' }),
    { phase: 'pulse', palette: 'lens', fadeFrom: 'pulse' },
    'resolvePrismEdgeGlowState forwards timed lens-switch pulse phase',
  )

  // Loading state renders Layout B dual-column breathing skeleton + full-spectrum 4-pass edge glow
  const loadingState = {
    prism: {
      presets: [],
      byWindow: { w1: { loading: true, generating: false, data: null } },
    },
  }
  const loadingCanvasMod = createPrismCanvas({
    h: ui.h,
    React: ui.React,
    getState: () => loadingState,
    prismClient: {},
  })
  const loadingTree = ui.render(
    loadingCanvasMod.PrismCanvas,
    { win: { id: 'w1', path: 'D:\\Proj', prismOpen: true, prismLens: 'briefing' } },
    'canvas-loading-skel',
  )
  eq(loadingTree.props['data-glow-phase'], 'loading', 'PrismCanvas sets data-glow-phase="loading" while scanning')
  eq(loadingTree.props['data-glow-palette'], 'spectrum', 'PrismCanvas uses full-spectrum glow palette while scanning')
  const glowOverlay = ui.findNodes(loadingTree, (n) => n.props && n.props['data-prism-edge-glow'] === '1')[0]
  ok(
    'PrismCanvas mounts 5-pass Apple Intelligence perimeter glow overlay (5px outer + inner ambient/mid/hot + crisp)',
    Boolean(
      glowOverlay &&
      ui.findNodes(glowOverlay, (n) => String(n.props.className || '').includes('is-outer-stroke')).length === 1 &&
      ui.findNodes(glowOverlay, (n) => String(n.props.className || '').includes('is-ambient-stroke')).length === 1 &&
      ui.findNodes(glowOverlay, (n) => String(n.props.className || '').includes('is-mid-stroke')).length === 1 &&
      ui.findNodes(glowOverlay, (n) => String(n.props.className || '').includes('is-hot-stroke')).length === 1 &&
      ui.findNodes(glowOverlay, (n) => String(n.props.className || '').includes('is-crisp')).length === 1,
    ),
  )
  const skelWrap = ui.findNodes(loadingTree, (n) => n.props && n.props['data-prism-skeleton'] === '1')[0]
  ok(
    'PrismCanvas renders Layout B dual-column breathing skeleton during loading instead of static text',
    Boolean(
      skelWrap &&
      ui.findNodes(skelWrap, (n) => String(n.props.className || '').includes('prism-skel-bar')).length >= 15,
    ),
  )

  // Cached/ready data mounted immediately stays quiet (idle, 0 edge-glow DOM nodes) so toggling Prism in the same folder doesn't spam motion
  eq(
    freshCanvasTree.props['data-glow-phase'],
    'idle',
    'PrismCanvas stays idle when cached data is already ready on mount',
  )
  eq(
    ui.findNodes(freshCanvasTree, (n) => n.props && n.props['data-prism-edge-glow'] === '1').length,
    0,
    'PrismCanvas omits .prism-edge-glow DOM overlay when idle',
  )

  // Generating state uses lens-tinted palette & matches pulse CSS
  eq(
    iconCanvasTree.props['data-glow-phase'],
    'generating',
    'PrismCanvas sets data-glow-phase="generating" during AI run',
  )
  eq(
    iconCanvasTree.props['data-glow-palette'],
    'lens',
    'PrismCanvas converges to active lens analogous palette during AI run',
  )

  // CSS contract: fixed rainbow divider removed, spread=24px, radius=14px, generating aligned with pulse, no backdrop-filter
  ok('SHARED_CSS removes static .prism-canvas::before rainbow divider', !SHARED_CSS.includes('.prism-canvas::before'))
  ok(
    'SHARED_CSS registers @property --prism-glow-a & --prism-glow-b with spread:24px, outer:5px, radius:14px & dissolve fade-out',
    SHARED_CSS.includes('@property --prism-glow-a') &&
      SHARED_CSS.includes('@property --prism-glow-b') &&
      SHARED_CSS.includes('--glow-spread:24px') &&
      SHARED_CSS.includes('--glow-outer:5px') &&
      SHARED_CSS.includes('--glow-radius:14px') &&
      SHARED_CSS.includes('@keyframes prism-glow-dissolve'),
  )
  ok(
    'SHARED_CSS aligns generating phase styling with lens-switch pulse phase',
    SHARED_CSS.includes(
      '.prism-canvas[data-glow-phase="pulse"] .prism-edge-glow,.prism-canvas[data-glow-phase="generating"] .prism-edge-glow{opacity:var(--glow-pulse-opacity)',
    ),
  )
}

// 23. Modular client briefing lens extraction, Gazette spectrum/state helpers & 4-tab multi-lens Settings
{
  eq(DEFAULT_GAZETTE_LENS.id, 'gazette', 'DEFAULT_GAZETTE_LENS id is gazette')
  eq(DEFAULT_GAZETTE_LENS.title, '专属报道', 'DEFAULT_GAZETTE_LENS title is 专属报道')
  eq(DEFAULT_GAZETTE_LENS.color, '#fb923c', 'DEFAULT_GAZETTE_LENS color is amber-orange #fb923c')
  eq(DEFAULT_GAZETTE_LENS.bandStart, 0.2, 'DEFAULT_GAZETTE_LENS bandStart=0.2')
  eq(DEFAULT_GAZETTE_LENS.bandEnd, 0.4, 'DEFAULT_GAZETTE_LENS bandEnd=0.4')
  const mergedBands = mergeContiguousSpectrumBands([DEFAULT_BRIEFING_LENS, DEFAULT_GAZETTE_LENS])
  eq(mergedBands.length, 1, 'briefing [0.0,0.2] + gazette [0.2,0.4] merge seamlessly into 1 contiguous wedge')
  eq(mergedBands[0].end, 0.4, 'merged wedge spans [0.0, 0.4]')
  eq(GAZETTE_STANCE_OPTIONS.length, 3, '3 built-in narrative stance options')
  eq(GAZETTE_TONE_OPTIONS.length, 8, '8 built-in gazette voice style options (auto + 7 archetypes)')
  ok('createBriefingClientLens is exported', typeof createBriefingClientLens === 'function')

  eq(
    resolveEffectiveLensModelSpec({
      lensId: 'gazette',
      folderConfig: { modelSpec: 'deepseek::folder-base', lensModels: { gazette: 'deepseek::r1@high' } },
      globalSettings: { modelSpec: 'deepseek::global-base', lensModels: { gazette: 'deepseek::global-r1' } },
    }),
    'deepseek::r1@high',
    'resolveEffectiveLensModelSpec picks folder lens model override first',
  )

  const pitchBudget = estimatePitchTopicsBudget(
    [
      { id: '1', title: 'T1', filePaths: ['a.js'] },
      { id: '2', title: 'T2', filePaths: ['a.js'] },
      { id: '3', title: 'T3', filePaths: ['a.js'] },
      { id: '4', title: 'T4', filePaths: ['a.js'] },
      { id: '5', title: 'T5', filePaths: ['a.js'] },
    ],
    new Map([['a.js', { relPath: 'a.js', tier: 1, sizeBytes: 4000 }]]),
  )
  eq(pitchBudget.topicCount, 5, 'estimatePitchTopicsBudget counts 5 topics')
  eq(pitchBudget.overTopicLimit, true, '5 topics flags overTopicLimit=true')
  eq(pitchBudget.needsSupplement, true, '5 topics triggers needsSupplement=true')

  const dualLedgerRows = [
    {
      id: 1,
      createdAt: 1000,
      rawPath: 'D:\\Repo',
      lensId: 'briefing',
      channel: 'llm.stream',
      model: 'flash',
      totalTokens: 500,
      status: 'ok',
    },
    {
      id: 2,
      createdAt: 2000,
      rawPath: 'D:\\Repo',
      lensId: 'gazette',
      channel: 'llm.stream',
      model: 'r1',
      totalTokens: 1800,
      status: 'ok',
    },
  ]
  const onlyGazetteLedger = sortAndFilterLedgerRows(dualLedgerRows, { lensFilter: 'gazette' })
  eq(onlyGazetteLedger.length, 1, 'sortAndFilterLedgerRows filters by lensFilter=gazette')
  eq(onlyGazetteLedger[0].id, 2, 'only gazette row returned')
  ok(
    'CSV export includes 透镜 header and 专属报道 label',
    formatLedgerAsCsv(dualLedgerRows).includes('透镜') && formatLedgerAsCsv(dualLedgerRows).includes('专属报道'),
  )
  ok(
    'Markdown export includes 透镜 header and 目录简报 label',
    formatLedgerAsMarkdown(dualLedgerRows).includes('| 透镜 |') &&
      formatLedgerAsMarkdown(dualLedgerRows).includes('目录简报'),
  )

  // Settings modal lens switcher, per-lens model override & single-lens reset button
  let resetLensCall = null
  const multiSetMod = createPrismSettingsModal({
    h: ui.h,
    React: ui.React,
    getState: () => ({
      models: [{ value: 'deepseek::deepseek-reasoner', label: 'DeepSeek R1' }],
      prism: {
        presets: canvasState.prism.presets,
        globalSettings: { modelSpec: '', lensModels: {} },
        usageLogs: dualLedgerRows,
        byWindow: { w1: canvasState.prism.byWindow.w1 },
      },
      prismSettings: {
        open: true,
        scope: 'folder',
        tab: 'lens',
        activeLensId: 'briefing',
        winId: 'w1',
        path: 'D:\\Proj',
        loading: false,
      },
    }),
    prismClient: {
      closeSettings: () => {},
      saveFolderConfig: async () => {},
      saveGlobalSettings: async () => {},
      resetLensState: async (wId, p, lId) => {
        resetLensCall = { wId, p, lId }
      },
    },
    copyText: async () => {},
  })
  const multiSetTree = ui.render(multiSetMod.PrismSettingsModal, {}, 'settings-multi-lens-task5')
  ok(
    'Settings lens tab renders [目录简报 | 专属报道] lens switcher',
    ui.findNodes(multiSetTree, (n) => n.props && n.props['data-prism-settings-lens'] === 'briefing').length === 1 &&
      ui.findNodes(multiSetTree, (n) => n.props && n.props['data-prism-settings-lens'] === 'gazette').length === 1,
  )
  const resetBriefBtn = ui.findNodes(
    multiSetTree,
    (n) => n.props && n.props['data-prism-action'] === 'reset-lens-state',
  )[0]
  ok('Settings lens tab renders per-lens reset button', Boolean(resetBriefBtn))
  await resetBriefBtn.props.onClick()
  eq(
    resetLensCall,
    { wId: 'w1', p: 'D:\\Proj', lId: 'briefing' },
    'per-lens reset calls prismClient.resetLensState(winId, path, lensId)',
  )

  // Generalized Preflight Modal title
  ok(
    'Preflight modal uses generalized 棱镜扫描与阅读范围预检 title',
    ui.textOf(preTree2).includes('棱镜扫描与阅读范围预检'),
  )
}

// 18. On-demand Git commit pagination (+20) in Briefing Timeline & createPrismClient.loadMoreGitCommits
{
  const loadMoreRpcCalls = []
  let pgState = {
    info: { prism: true },
    windows: [{ id: 'w-git', kind: 'folder', path: 'D:\\GitRepo', prismOpen: true, prismLens: 'briefing' }],
    prism: {
      configuredPathKeys: ['d:/gitrepo'],
      appliedLensesByPathKey: { 'd:/gitrepo': ['briefing'] },
      presets: [],
      byWindow: {
        'w-git': {
          loading: false,
          loadingMoreGit: false,
          data: {
            ok: true,
            rootPath: 'D:\\GitRepo',
            pathKey: 'd:/gitrepo',
            stats: { totalFiles: 4, totalDirs: 1, totalBytes: 2048, earliestMs: 1000, latestMs: 2000 },
            spectrum: [],
            git: {
              present: true,
              branch: 'main',
              loadedCommitCount: 20,
              hasMoreCommits: true,
              commits: [
                { hash: 'aaa111', shortHash: 'aaa111', subject: 'feat: latest', author: 'Dev', added: 10, removed: 2 },
              ],
            },
            timelineBuckets: {
              today: [
                {
                  id: 'git:aaa111',
                  eventKind: 'git',
                  commitHash: 'aaa111',
                  shortHash: 'aaa111',
                  subject: 'feat: latest',
                  author: 'Dev',
                  diffAdded: 10,
                  diffRemoved: 2,
                  mtimeMs: Date.now() - 1000,
                },
              ],
              week: [],
              month: [],
              earlier: [],
            },
            gazette: {
              freshCommits: [{ hash: 'aaa111', shortHash: 'aaa111', subject: 'feat: latest', added: 10, removed: 2 }],
              loadedCommitCount: 20,
              hasMoreCommits: true,
            },
          },
        },
      },
    },
    prismPitch: null,
  }
  const pgClient = createPrismClient({
    getState: () => pgState,
    patch: (next) => {
      pgState = Object.assign({}, pgState, next)
    },
    patchWindow: () => {},
    windowById: (id) => pgState.windows.find((w) => w.id === id) || null,
    rpc: async (action, body) => {
      loadMoreRpcCalls.push({ action, body })
      if (action === 'prismConfig' && body.op === 'loadMoreGitCommits') {
        return {
          ok: true,
          pathKey: 'd:/gitrepo',
          commits: [
            { hash: 'bbb222', shortHash: 'bbb222', subject: 'fix: older commit', author: 'Dev', added: 5, removed: 1 },
          ],
          freshCommits: [
            { hash: 'bbb222', shortHash: 'bbb222', subject: 'fix: older commit', author: 'Dev', added: 5, removed: 1 },
          ],
          timelineBuckets: {
            today: [],
            week: [],
            month: [],
            earlier: [
              {
                id: 'git:bbb222',
                eventKind: 'git',
                commitHash: 'bbb222',
                shortHash: 'bbb222',
                subject: 'fix: older commit',
                author: 'Dev',
                diffAdded: 5,
                diffRemoved: 1,
                mtimeMs: Date.now() - 40 * 86400_000,
              },
            ],
          },
          loadedCommitCount: 21,
          hasMoreCommits: false,
        }
      }
      return { ok: true }
    },
  })

  const pgCanvasMod = createPrismCanvas({
    h: ui.h,
    React: ui.React,
    getState: () => pgState,
    prismClient: pgClient,
  })
  const treeBefore = ui.render(pgCanvasMod.PrismCanvas, { win: pgState.windows[0] }, 'git-load-more-canvas')
  const loadMoreBtn = ui.findNodes(
    treeBefore,
    (n) => n.type === 'button' && n.props['data-prism-action'] === 'load-more-git-commits',
  )[0]
  ok('Briefing Git timeline renders load-more-git-commits button when hasMoreCommits is true', Boolean(loadMoreBtn))
  ok(
    'Briefing load-more button displays +20 label and loaded count',
    Boolean(loadMoreBtn && ui.textOf(loadMoreBtn).includes('+20 条') && ui.textOf(loadMoreBtn).includes('20 条')),
  )

  await loadMoreBtn.props.onClick()
  eq(loadMoreRpcCalls.length, 1, 'clicking load-more triggers prismConfig loadMoreGitCommits RPC')
  eq(loadMoreRpcCalls[0].action, 'prismConfig', 'uses existing prismConfig action (zero new RPC)')
  eq(loadMoreRpcCalls[0].body.op, 'loadMoreGitCommits', 'sends op:loadMoreGitCommits')
  eq(loadMoreRpcCalls[0].body.skip, 20, 'passes current loadedCommitCount as skip offset')
  eq(loadMoreRpcCalls[0].body.limit, 20, 'requests +20 page limit')
  eq(
    pgState.prism.byWindow['w-git'].data.git.commits.length,
    2,
    'loadMoreGitCommits merges older commits into window data without duplicates',
  )
  eq(
    pgState.prism.byWindow['w-git'].data.timelineBuckets.earlier.length,
    1,
    'loadMoreGitCommits merges older commit into timelineBuckets.earlier',
  )
  eq(pgState.prism.byWindow['w-git'].data.git.hasMoreCommits, false, 'updates hasMoreCommits to false on final page')
  eq(pgState.prism.byWindow['w-git'].loadingMoreGit, false, 'resets loadingMoreGit after RPC resolves')

  const treeAfter = ui.render(pgCanvasMod.PrismCanvas, { win: pgState.windows[0] }, 'git-load-more-canvas')
  ok('merged older commit subject renders in Briefing timeline', ui.textOf(treeAfter).includes('fix: older commit'))
  eq(
    ui.findNodes(treeAfter, (n) => n.type === 'button' && n.props['data-prism-action'] === 'load-more-git-commits')
      .length,
    0,
    'hides load-more-git-commits button once hasMoreCommits becomes false',
  )
  pgClient.dispose()
}

// 19. On-demand Diff Manifest loading, auto-preload first 3 handwritten files, scope guard & PreviewPanel lazy cards
{
  const diffRpcLog = []
  let lazyWin = {
    id: 'w-diff',
    kind: 'folder',
    path: 'D:\\Repo\\packages\\sub',
    previewOn: false,
    previewDiffData: null,
  }
  let lazyState = {
    info: { prism: true, preview: true },
    windows: [lazyWin],
    prism: { configuredPathKeys: [], byWindow: {}, presets: [] },
  }
  let slowPatchResolve = null
  const lazyClient = createPrismClient({
    getState: () => lazyState,
    patch: (next) => {
      lazyState = Object.assign({}, lazyState, next)
    },
    patchWindow: (_id, next) => {
      lazyWin = Object.assign({}, lazyWin, next)
      lazyState = Object.assign({}, lazyState, { windows: [lazyWin] })
    },
    windowById: () => lazyWin,
    rpc: async (action, body) => {
      diffRpcLog.push({ action, body })
      if (action === 'prismGitDiff' && body.mode === 'manifest') {
        return {
          ok: true,
          mode: 'manifest',
          path: body.commit,
          gitRoot: 'D:\\Repo',
          pathScope: 'repo',
          commit: body.commit,
          totalFileCount: 16,
          truncated: false,
          files: [
            ...Array.from({ length: 14 }, (_, i) => ({
              file: `src/f${i + 1}.js`,
              oldFile: '',
              status: i === 0 ? 'A' : 'M',
              added: 10 + i,
              removed: i === 0 ? 0 : 2,
              binary: false,
              generated: false,
            })),
            { file: 'assets/pic.png', oldFile: '', status: 'A', added: 0, removed: 0, binary: true, generated: false },
            {
              file: 'packages/sub/client.js',
              oldFile: '',
              status: 'M',
              added: 900,
              removed: 850,
              binary: false,
              generated: true,
            },
          ],
        }
      }
      if (action === 'prismGitDiff' && body.mode === 'patch') {
        if (body.relPath === 'src/f4.js') {
          return await new Promise((resolve) => {
            slowPatchResolve = resolve
          })
        }
        if (body.relPath === 'packages/sub/client.js') {
          return {
            ok: true,
            mode: 'patch',
            path: body.relPath,
            unifiedDiff:
              'diff --git a/packages/sub/client.js b/packages/sub/client.js\n--- a/packages/sub/client.js\n+++ b/packages/sub/client.js\n@@ -1,1 +1,1 @@\n-old\n+new\n',
            truncated: true,
            binary: false,
            isPureAddOrDelete: false,
          }
        }
        return {
          ok: true,
          mode: 'patch',
          path: body.relPath,
          unifiedDiff: `diff --git a/${body.relPath} b/${body.relPath}\n--- a/${body.relPath}\n+++ b/${body.relPath}\n@@ -1,1 +1,2 @@\n line1\n+added-${body.relPath}\n`,
          truncated: false,
          binary: false,
          isPureAddOrDelete: body.relPath === 'src/f1.js',
        }
      }
      return { ok: true }
    },
  })

  await lazyClient.openGitDiff('w-diff', 'D:\\Repo\\packages\\sub', { commit: 'deadbeef' })
  // Wait a microtask tick for auto-preloaded first 3 handwritten files
  await new Promise((r) => setTimeout(r, 15))
  eq(diffRpcLog[0].body.mode, 'manifest', 'openGitDiff whole-commit sends mode:manifest first')
  const autoPatchFiles = diffRpcLog
    .filter((c) => c.body.mode === 'patch')
    .map((c) => c.body.relPath)
    .sort()
  eq(
    autoPatchFiles,
    ['src/f1.js', 'src/f2.js', 'src/f3.js'],
    'openGitDiff auto-preloads ONLY the first 3 non-binary handwritten files',
  )
  eq(
    Object.keys(lazyWin.previewDiffData.filePatches).sort(),
    ['src/f1.js', 'src/f2.js', 'src/f3.js'],
    'loaded patches stored by file key inside previewDiffData.filePatches',
  )

  // Calling loadGitDiffFile on an already-loaded file hits cache with 0 extra RPCs
  const rpcCountBeforeCache = diffRpcLog.length
  await lazyClient.loadGitDiffFile('w-diff', 'src/f1.js')
  eq(diffRpcLog.length, rpcCountBeforeCache, 'loadGitDiffFile skips RPC for already-loaded file')

  // Render PreviewPanel in manifest mode
  const lazyTips = []
  let openedOrigFile = null
  const lazyPreviewMod = createPreviewPanel({
    h: ui.h,
    React: ui.React,
    getState: () => lazyState,
    previewActions: {},
    primitives: null,
    patchWindow: (_id, next) => {
      lazyWin = Object.assign({}, lazyWin, next)
      lazyState = Object.assign({}, lazyState, { windows: [lazyWin] })
    },
    onPreviewFile: (wId, fullPath, opts) => {
      openedOrigFile = { wId, fullPath, opts }
    },
    onLoadDiffFile: (wId, f, opts) => lazyClient.loadGitDiffFile(wId, f, opts),
    onLoadDiffFiles: (wId, fs, opts) => lazyClient.loadGitDiffFiles(wId, fs, opts),
    setTip: (msg) => lazyTips.push(msg),
  })
  const lazyTree1 = ui.render(lazyPreviewMod.PreviewPanel, { win: lazyWin }, 'pv-lazy-manifest')
  ok(
    'manifest toolbar shows total count and generated bundle count',
    ui.textOf(lazyTree1).includes('共 16 个变更文件（含 1 个构建产物）'),
  )
  const f1Card = ui.findNodes(lazyTree1, (n) => n.props && n.props['data-diff-file'] === 'src/f1.js')[0]
  const f4Card = ui.findNodes(lazyTree1, (n) => n.props && n.props['data-diff-file'] === 'src/f4.js')[0]
  const genCard = ui.findNodes(lazyTree1, (n) => n.props && n.props['data-diff-file'] === 'packages/sub/client.js')[0]
  ok('first handwritten file defaults expanded with loaded hunk', ui.textOf(f1Card).includes('added-src/f1.js'))
  eq(f4Card.props['data-diff-load-state'], 'idle', '4th handwritten file stays idle until clicked')
  ok('generated bundle card shows 构建产物 badge', ui.textOf(genCard).includes('构建产物'))

  // Clicking generated bundle card lazily loads its 256KB-truncated patch and exposes 查看原文件 button
  const genHeadBtn = ui.findNodes(genCard, (n) => n.type === 'button' && n.props.className === 'fm-diff-head')[0]
  genHeadBtn.props.onClick()
  await new Promise((r) => setTimeout(r, 15))
  const lazyTreeGen = ui.render(lazyPreviewMod.PreviewPanel, { win: lazyWin }, 'pv-lazy-manifest')
  const genCardLoaded = ui.findNodes(
    lazyTreeGen,
    (n) => n.props && n.props['data-diff-file'] === 'packages/sub/client.js',
  )[0]
  ok(
    'truncated single-file diff renders safe truncation banner and 查看原文件 button',
    ui.findNodes(genCardLoaded, (n) => n.props && n.props['data-diff-truncated-note'] === '1').length === 1,
  )
  const openOrigBtn = ui.findNodes(
    genCardLoaded,
    (n) => n.type === 'button' && n.props['data-diff-action'] === 'open-source-file',
  )[0]
  openOrigBtn.props.onClick()
  ok(
    'clicking 查看原文件 resolves against gitRoot and calls onPreviewFile with keepDiffData:true',
    Boolean(
      openedOrigFile &&
      openedOrigFile.fullPath === 'D:\\Repo\\packages\\sub\\client.js' &&
      openedOrigFile.opts &&
      openedOrigFile.opts.keepDiffData === true,
    ),
  )

  // Switch back to diff mode and test toolbar 全部展开 batch cap (max 10 unloaded handwritten files, skips binary)
  lazyWin = Object.assign({}, lazyWin, {
    previewDiffData: Object.assign({}, lazyWin.previewDiffData, { mode: 'diff' }),
  })
  lazyState = Object.assign({}, lazyState, { windows: [lazyWin] })
  const lazyTreeBack = ui.render(lazyPreviewMod.PreviewPanel, { win: lazyWin }, 'pv-lazy-manifest')
  const expandAllBtn = ui.findNodes(
    lazyTreeBack,
    (n) => n.type === 'button' && n.props['data-diff-action'] === 'expand-all',
  )[0]
  const batchRpcStart = diffRpcLog.length
  expandAllBtn.props.onClick()
  // Resolve f4's slow patch so batch worker completes
  await new Promise((r) => setTimeout(r, 10))
  if (slowPatchResolve) {
    slowPatchResolve({
      ok: true,
      mode: 'patch',
      path: 'src/f4.js',
      unifiedDiff: '@@ -1 +1 @@\n-a\n+b\n',
      truncated: false,
      binary: false,
      isPureAddOrDelete: false,
    })
  }
  await new Promise((r) => setTimeout(r, 20))
  const batchLoadedFiles = diffRpcLog.slice(batchRpcStart).map((c) => c.body.relPath)
  eq(batchLoadedFiles.length, 10, '全部展开 batch-loads at most 10 unloaded handwritten files (f4..f13)')
  eq(batchLoadedFiles.includes('src/f14.js'), false, '11th unloaded handwritten file f14 stays deferred')
  eq(batchLoadedFiles.includes('assets/pic.png'), false, '全部展开 skips binary files')
  ok(
    '全部展开 emits tip informing user that remaining handwritten files can be clicked individually',
    lazyTips.some((t) => t.includes('10 个手写文件') && t.includes('其余 1 个')),
  )

  // Scope guard: stale in-flight file patch is discarded if user switches to a different commit
  const scopeBeforeSwitch = lazyWin.previewDiffData.diffScope
  lazyWin = Object.assign({}, lazyWin, {
    previewDiffData: Object.assign({}, lazyWin.previewDiffData, { diffScope: 'diff:999', filePatches: {} }),
  })
  lazyState = Object.assign({}, lazyState, { windows: [lazyWin] })
  await lazyClient.loadGitDiffFile('w-diff', 'src/f14.js', { expectedScope: scopeBeforeSwitch })
  eq(
    Object.keys(lazyWin.previewDiffData.filePatches).length,
    0,
    'stale loadGitDiffFile with mismatched expectedScope does not mutate active diff',
  )
  lazyClient.dispose()
}

// 25. Editorial Frameless Briefing + 4-Theme Morandi Visual System
{
  eq(
    splitEditorialHeadline('双透镜架构成型，重心转向异步采编与四主题视觉打磨'),
    { block: '双透镜架构成型', tail: '重心转向异步采编与四主题视觉打磨' },
    'splitEditorialHeadline splits Chinese comma clause into Motif 4 block + tail',
  )
  eq(
    splitEditorialHeadline('无框纸面秩序：从卡片套盒转向色面分栏'),
    { block: '无框纸面秩序', tail: '从卡片套盒转向色面分栏' },
    'splitEditorialHeadline splits Chinese colon clause into Motif 4 block + tail',
  )
  eq(
    splitEditorialHeadline('棱镜多透镜视觉体系定稿'),
    { block: '', tail: '棱镜多透镜视觉体系定稿' },
    'splitEditorialHeadline falls back cleanly when headline has no delimiter',
  )
  eq(
    splitEditorialHeadline('短：尾部较长内容'),
    { block: '', tail: '短：尾部较长内容' },
    'splitEditorialHeadline avoids splitting overly short (1-char) leading clauses',
  )
  eq(
    splitEditorialHeadline('受理：毫秒级返回 runId，执行脱离响应'),
    { block: '受理', tail: '毫秒级返回 runId，执行脱离响应' },
    'splitEditorialHeadline splits compact 2-char colon prefix ahead of later comma',
  )
  eq(
    splitEditorialHeadline('停下来想想 · Pause & Ponder'),
    { block: '停下来想想', tail: 'Pause & Ponder' },
    'splitEditorialHeadline splits middle-dot callout titles into Motif 4 block + tail',
  )
  eq(
    splitBulletinLead('AI 面板 Wave 1.5 v2: seq 锚定规范轮次'),
    { lead: 'AI 面板 Wave 1.5 v2:', rest: ' seq 锚定规范轮次' },
    'splitBulletinLead supports ASCII colon-space lead phrases without heuristic slicing',
  )
  eq(
    splitBulletinLead('棱镜异步长任务受理与通知中心整合'),
    { lead: '', rest: '棱镜异步长任务受理与通知中心整合' },
    'splitBulletinLead keeps unpunctuated bullets intact without forced mid-sentence slicing',
  )

  const edUi = createReactStub()
  const makeEdBriefing = (headline) => {
    const edState = {
      prism: {
        presets: [{ id: 'proj', name: '项目推进' }],
        byWindow: {
          'w-ed': {
            loading: false,
            generating: false,
            data: {
              rootPath: 'D:\\EdProj',
              hasChanges: false,
              config: { presetId: 'proj' },
              stats: { totalFiles: 120, totalDirs: 12, totalBytes: 2400000, earliestMs: 1000, latestMs: 86400000 * 14 },
              spectrum: [{ category: 'code', label: '代码', count: 80, ratio: 0.7, color: '#5B89A6', bytes: 1800000 }],
              git: {
                present: true,
                branch: 'main',
                commits: [{ hash: 'abc1234', shortHash: 'abc1234', subject: 'init' }],
              },
              timelineBuckets: { today: [], week: [], month: [], older: [] },
              cachedBriefing: {
                model: 'anthropic::claude-sonnet-4',
                updatedAt: 1733550000000,
                payload: {
                  stageLabel: 'M9.9 多透镜迭代期',
                  headline,
                  sections: [
                    {
                      key: 'arch',
                      title: '架构重心',
                      focusNote: '主机/前端对称拆分',
                      items: [
                        { text: '多光谱分包：按需懒加载。', evidencePaths: ['src/prism/canvas.js'] },
                        { text: '零目录污染：统一写入 SQLite。', evidencePaths: ['src/prism/store.js'] },
                      ],
                    },
                  ],
                  fileGroups: [],
                },
              },
            },
          },
        },
      },
    }
    const edCanvas = createPrismCanvas({
      h: edUi.h,
      React: edUi.React,
      getState: () => edState,
      prismClient: {},
    })
    return edUi.render(
      edCanvas.PrismCanvas,
      { win: { id: 'w-ed', path: 'D:\\EdProj', prismLens: 'briefing' } },
      headline,
    )
  }

  const splitTree = makeEdBriefing('双透镜架构成型，重心转向异步采编与四主题视觉打磨')
  ok(
    'Briefing renders Motif 4 color-block + thick-underline combo for splittable headline',
    edUi.findNodes(splitTree, (n) => String(n.props.className || '').includes('prism-m4-block')).length >= 1 &&
      edUi.findNodes(splitTree, (n) => String(n.props.className || '').includes('prism-m4-tail')).length >= 1,
  )
  ok(
    'Briefing renders frameless left/right color-field stacks (.is-left / .is-right)',
    edUi.findNodes(splitTree, (n) => String(n.props.className || '').includes('prism-col-stack is-left')).length ===
      1 &&
      edUi.findNodes(splitTree, (n) => String(n.props.className || '').includes('prism-col-stack is-right')).length ===
        1,
  )
  ok(
    'Briefing renders accent-colored first bullet lead and underlined subsequent bullet lead',
    edUi.findNodes(splitTree, (n) => String(n.props.className || '').includes('prism-sec-lead is-accent')).length ===
      1 &&
      edUi.findNodes(splitTree, (n) => String(n.props.className || '').includes('prism-sec-lead is-under')).length ===
        1,
  )

  const shortTree = makeEdBriefing('棱镜多透镜视觉体系定稿')
  ok(
    'Briefing falls back cleanly to warm ochre highlighter ribbon (.prism-hl-ribbon) for short unsplit headlines',
    edUi.findNodes(shortTree, (n) => String(n.props.className || '').includes('prism-hl-ribbon')).length === 1,
  )

  // 4-theme CSS & visual scale hierarchy assertions
  ok(
    'SHARED_CSS defines Light Solid, Light Glass, and Dark Glass token scopes on .prism-canvas',
    SHARED_CSS.includes('.fm-root[data-fm-appearance="light"][data-fm-theme] .prism-canvas{') &&
      SHARED_CSS.includes('.fm-root[data-fm-theme="glass"][data-fm-appearance="light"] .prism-canvas{') &&
      SHARED_CSS.includes('.fm-root[data-fm-theme="glass"] .prism-canvas{'),
  )
  ok(
    'SHARED_CSS keeps semantic column title (14.5px) strictly smaller than main headline (21px) with same-line baseline layout',
    SHARED_CSS.includes('.prism-headline{') &&
      SHARED_CSS.includes('font-size:21px') &&
      SHARED_CSS.includes('.prism-sec-title{') &&
      SHARED_CSS.includes('font-size:14.5px') &&
      SHARED_CSS.includes(
        '.prism-sec-head{flex:0 0 auto;display:flex;align-items:baseline;justify-content:space-between',
      ),
  )
  const briefingCanvasLines = SHARED_CSS.split('\n').filter(
    (l) => l.includes('.prism-workbench-B') || l.includes('.prism-card') || l.includes('.prism-metrics'),
  )
  ok(
    'Briefing workbench CSS rules contain ZERO nested backdrop-filter',
    briefingCanvasLines.length > 0 && briefingCanvasLines.every((l) => !l.includes('backdrop-filter')),
  )
  ok(
    'Dark Glass uses rich high-opacity Morandi color fields (0.84) to suppress noisy wallpaper bleed',
    SHARED_CSS.includes('--ed-sage-tint:rgba(24,39,30,.84)') &&
      SHARED_CSS.includes('--ed-cerulean-tint:rgba(22,36,50,.84)') &&
      SHARED_CSS.includes('--ed-mauve-tint:rgba(39,28,36,.84)'),
  )
  ok(
    'Light Glass window shell uses warm creamy translucent glass while preserving blur(36px) & saturation',
    LIGHT_THEME_CSS.includes('rgba(252,251,248,.68)') &&
      LIGHT_THEME_CSS.includes('blur(36px) saturate(195%)') &&
      LIGHT_THEME_CSS.includes('rgba(255,255,255,.86)'),
  )
  const briefingPrompt = buildBriefingSystemPrompt()
  ok(
    'Briefing Host system prompt guides concise same-line focusNote and colon-anchored bullets',
    briefingPrompt.includes('6~12 字精炼侧重点') && briefingPrompt.includes('4~10 字短主题词'),
  )
}

console.log(`prism-ui unit: ${checks} checks passed`)

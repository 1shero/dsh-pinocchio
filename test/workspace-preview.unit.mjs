// M9.4 Workspace Preview unit & component contract suite (Node only, no browser).
// Covers:
//   - settings schema (`previewMaxLiveStreams` 1..32, default 10)
//   - `attemptActivity` / `classifyToolCategory` (code vs tool vs thinking vs output)
//   - Host `groupSessionsByWorkspace` nested L2/L3 subagent propagation
//   - Host `buildWorkspacePreview` & `workspaceMetricsService.preview` (top 32 files + sessions)
//   - Host `createCardSummaryService` per-session summary + cross-slot sharing
//   - Client `workspace-preview-state.js` (6:4 split, collapse floor, defaults)
//   - Client `workspace-preview-model.js` (DFS multi-level subagents, 7-state LED +
//     fast/pulse/solid blink, manual/auto summary resolver, priority live scheduler)
//   - Client `workspace-preview.js` fake-React rendering (sessions, 32 files grid/list,
//     3 subagent views, vertical capsule LEDs, 300ms popover without task prompt)
//   - Realtime `createWorkspaceLiveLines` dynamic `maxStreams` preemption
import { strict as assert } from 'node:assert'
import {
  AI_PREVIEW_MAX_LIVE_STREAMS,
  DEFAULT_SETTINGS,
  clampPreviewMaxLiveStreams,
  mergeSettingsPatch,
  sanitizeSettings,
} from '../src/core/settings-schema.js'
import {
  applyProcessEvent,
  applyStreamFrame,
  attemptActivity,
  classifyToolCategory,
  emptyAttempt,
} from '../src/ai/process-rows.js'
import {
  MAX_PREVIEW_FILE_LIMIT,
  applyEventPage,
  applyProjections,
  applySessionState,
  buildSubagentCatalogMap,
  buildWorkspacePreview,
  buildWorkspaceSessions,
  groupSessionsByWorkspace,
  normalizeSessionSummary,
  rankPreviewFiles,
  readSubagentCatalog,
  relativeWorkspacePath,
} from '../lib/workspace-metrics.js'
import { createWorkspaceMetricsService } from '../lib/workspace-metrics-service.js'
import { createCardSummaryService } from '../lib/card-summary.js'
import { createWorkspaceLiveLines } from '../src/supervisor/workspace-manager-realtime.js'
import { resolveFocusedTarget } from '../src/supervisor/workspace-manager.js'
import { DESKTOP_CSS } from '../src/ui/styles.js'
import { computePanelRatioWidths, emptyPanelState, fitPanels, validatePanelState } from '../src/windows/panel-state.js'
import { createPanelRuntime } from '../src/windows/panel-runtime.js'
import { centeredHalfWidthBounds, maximizeBounds } from '../src/window-geometry.js'
import { createMenus } from '../src/files/menus.js'
import { PANEL_DEFS } from '../src/windows/panel-defs.js'
import {
  DEFAULT_PREVIEW_SPLIT,
  DEFAULT_PREVIEW_UI,
  PREVIEW_LED_SIZE,
  PREVIEW_MIN_PANE_HEIGHT,
  clampLedSize,
  dragPreviewSplit,
  isPreviewAutoSummaryEnabled,
  loadPreviewSplit,
  loadPreviewUi,
  previewPaneHeights,
  savePreviewSplit,
  savePreviewUi,
  togglePreviewAutoSummary,
  togglePreviewPane,
} from '../src/supervisor/workspace-preview-state.js'
import {
  CARD_AI_HYDRATING,
  CARD_USER_HYDRATING,
  PREVIEW_CARD_GAP,
  PREVIEW_CARD_WIDTH,
  buildSubagentTree,
  classifySubagentLed,
  computeHorizontalCardWindow,
  formatSubagentParentLabel,
  ledCapsuleDimensions,
  partitionPreviewSessions,
  previewFileDisplay,
  previewSessionCardModel,
  resolvePreviewSessionSummaryView,
  seedPreviewFromSnapshot,
  selectPreviewLiveTargets,
  subagentOutputLines,
} from '../src/supervisor/workspace-preview-model.js'
import {
  LED_GLOW_DEFAULTS,
  LED_SPRITE_STATES,
  createLedSpriteCache,
  ledSpriteCacheKey,
} from '../src/supervisor/led-sprite-cache.js'
import { createWorkspacePreview } from '../src/supervisor/workspace-preview.js'

let passed = 0
function check(label, condition, detail) {
  if (!condition) {
    throw new Error('FAIL ' + label + (detail === undefined ? '' : ' — ' + JSON.stringify(detail)))
  }
  passed += 1
}

function makeMemoryStorage() {
  const map = new Map()
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  }
}

const h = (type, props, ...children) => ({ type, props: props || {}, children: children.flat() })

function walk(node, out = []) {
  if (!node || typeof node !== 'object') return out
  out.push(node)
  for (const child of node.children || []) walk(child, out)
  return out
}

function textOf(node) {
  if (node === null || node === undefined || node === false) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (typeof node === 'object') return (node.children || []).map(textOf).join('')
  return ''
}

function createFakeReact() {
  let stateIndex = 0
  let refIndex = 0
  const state = []
  const refs = []
  return {
    api: {
      useState(initial) {
        const at = stateIndex++
        if (!(at in state)) state[at] = typeof initial === 'function' ? initial() : initial
        return [
          state[at],
          (next) => {
            state[at] = typeof next === 'function' ? next(state[at]) : next
          },
        ]
      },
      useRef(initial) {
        const at = refIndex++
        if (!(at in refs)) refs[at] = { current: initial }
        return refs[at]
      },
      useMemo(factory) {
        return factory()
      },
      useCallback(factory) {
        return factory
      },
      useEffect() {},
      useLayoutEffect() {},
    },
    reset() {
      stateIndex = 0
      refIndex = 0
    },
  }
}

// ---------------------------------------------------------------------------
// 1. Settings schema: previewMaxLiveStreams (1..32, default 10)
// ---------------------------------------------------------------------------
{
  check('settings-default-preview-streams-10', DEFAULT_SETTINGS.ai.previewMaxLiveStreams === 10)
  check('settings-bounds', AI_PREVIEW_MAX_LIVE_STREAMS.min === 1 && AI_PREVIEW_MAX_LIVE_STREAMS.max === 32)
  check('clamp-streams-valid', clampPreviewMaxLiveStreams(18) === 18)
  check('clamp-streams-low', clampPreviewMaxLiveStreams(0) === 1)
  check('clamp-streams-high', clampPreviewMaxLiveStreams(99) === 32)
  check('clamp-streams-invalid-string', clampPreviewMaxLiveStreams('12') === 10)
  const sanitized = sanitizeSettings({ ai: { previewMaxLiveStreams: 25 } })
  check('sanitize-settings-streams', sanitized.ai.previewMaxLiveStreams === 25)
  const patched = mergeSettingsPatch(DEFAULT_SETTINGS, { ai: { previewMaxLiveStreams: 6 } })
  check('merge-patch-streams', sanitizeSettings(patched).ai.previewMaxLiveStreams === 6)
}

// ---------------------------------------------------------------------------
// 2. Process activity classification (thinking / output / tool / code / error)
// ---------------------------------------------------------------------------
{
  check('tool-cat-code-pwsh', classifyToolCategory('pwsh') === 'code')
  check('tool-cat-code-bash', classifyToolCategory('bash') === 'code')
  check('tool-cat-code-code', classifyToolCategory('code') === 'code')
  check('tool-cat-tool-read', classifyToolCategory('read') === 'tool')
  check('tool-cat-tool-grep', classifyToolCategory('grep') === 'tool')
  check('tool-cat-tool-custom', classifyToolCategory('customMcp') === 'tool')

  const attempt = emptyAttempt()
  check('activity-empty-null', attemptActivity(attempt).kind === null)

  applyStreamFrame(attempt, { type: 'chunk', chunk: { type: 'reasoning-delta', text: '分析模块结构\n\n第二步' } })
  check('activity-thinking', attemptActivity(attempt).kind === 'thinking')

  applyProcessEvent(attempt, {
    type: 'tool/call',
    data: { callId: 'c1', name: 'read', arguments: JSON.stringify({ path: 'src/app.js' }) },
  })
  const toolActivity = attemptActivity(attempt)
  check('activity-running-tool', toolActivity.kind === 'tool' && toolActivity.callId === 'c1')

  applyProcessEvent(attempt, {
    type: 'tool/result',
    data: { callId: 'c1', message: { toolCallId: 'c1', isError: false, content: [{ type: 'text', text: 'ok' }] } },
  })
  applyProcessEvent(attempt, {
    type: 'tool/call',
    data: { callId: 'c2', name: 'pwsh', arguments: JSON.stringify({ command: 'npm test' }) },
  })
  const codeActivity = attemptActivity(attempt)
  check('activity-running-code', codeActivity.kind === 'code' && codeActivity.callId === 'c2')

  applyProcessEvent(attempt, {
    type: 'tool/result',
    data: { callId: 'c2', message: { toolCallId: 'c2', isError: false, content: [{ type: 'text', text: 'pass' }] } },
  })
  applyStreamFrame(attempt, { type: 'chunk', chunk: { type: 'text-delta', text: '已完成修改。' } })
  check('activity-output', attemptActivity(attempt).kind === 'output')

  const errAttempt = emptyAttempt()
  applyProcessEvent(errAttempt, {
    type: 'tool/call',
    data: { callId: 'e1', name: 'bash', arguments: '{"command":"x"}' },
  })
  applyProcessEvent(errAttempt, {
    type: 'tool/result',
    data: { callId: 'e1', message: { toolCallId: 'e1', isError: true, content: [{ type: 'text', text: 'exit 1' }] } },
  })
  check('activity-tool-error', attemptActivity(errAttempt).lastError === true)
}

// ---------------------------------------------------------------------------
// 3. Host nested subagent workspace grouping & workspacePreview builder
// ---------------------------------------------------------------------------
{
  const ws = { id: 'w1', path: 'D:\\work\\repo', title: 'Repo', sessionIds: ['s1'] }
  const s1 = normalizeSessionSummary({
    sessionId: 's1',
    cwd: 'D:\\work\\repo',
    updatedAt: 5000,
    running: false,
    projections: { values: { title: '主会话' } },
  })
  const subL1 = normalizeSessionSummary({
    sessionId: 'sub-1',
    cwd: 'D:\\work\\repo',
    parentSessionId: 's1',
    origin: 'subagent',
    updatedAt: 4000,
    running: true,
    projections: { values: { title: '一级子智能体' } },
  })
  // L2 nested subagent spawned by L1 subagent, with a subdirectory cwd!
  const subL2 = normalizeSessionSummary({
    sessionId: 'sub-2',
    cwd: 'D:\\work\\repo\\packages\\sub',
    parentSessionId: 'sub-1',
    origin: 'subagent',
    updatedAt: 4500,
    running: true,
    projections: { values: { title: '二级子智能体' } },
  })
  // L3 nested subagent with missing cwd!
  const subL3 = normalizeSessionSummary({
    sessionId: 'sub-3',
    cwd: null,
    parentSessionId: 'sub-2',
    origin: 'subagent',
    updatedAt: 4600,
    running: false,
    projections: { values: { title: '三级子智能体' } },
  })
  const grouped = groupSessionsByWorkspace([ws], [s1, subL1, subL2, subL3])
  const inW1 = grouped.groups.get('w1').map((r) => r.sessionId)
  check(
    'nested-l2-l3-grouped-into-workspace',
    inW1.length === 4 && inW1.includes('sub-2') && inW1.includes('sub-3'),
    inW1,
  )

  // Relative path & top-32 file ranking
  check('rel-path-nested', relativeWorkspacePath('D:\\work\\repo\\src\\a.js', 'D:\\work\\repo') === 'src/a.js')
  check('rel-path-root-file', relativeWorkspacePath('D:\\work\\repo\\README.md', 'D:\\work\\repo') === 'README.md')
  const rawFiles = Array.from({ length: 40 }, (_, i) => ({
    path: `D:\\work\\repo\\dir\\f${i}.js`,
    name: `f${i}.js`,
    mtime: 1000 + i * 10,
    size: 512 + i,
  }))
  const ranked = rankPreviewFiles(rawFiles, 'D:\\work\\repo', MAX_PREVIEW_FILE_LIMIT)
  check(
    'rank-preview-files-cap-32',
    ranked.length === 32 && ranked[0].name === 'f39.js' && ranked[0].relativePath === 'dir/f39.js',
  )

  applyEventPage(
    s1,
    [
      {
        type: 'event',
        event: {
          type: 'user/message',
          seq: 1,
          time: 100,
          data: { source: { kind: 'user' }, content: [{ type: 'text', text: '优化 M9.4 预览' }] },
        },
      },
      {
        type: 'event',
        event: {
          type: 'assistant/message',
          seq: 2,
          time: 200,
          data: { message: { role: 'assistant', content: [{ type: 'text', text: '已完成。'.repeat(80) }] } },
        },
      },
    ],
    { mode: 'both' },
  )
  applyEventPage(
    subL3,
    [{ type: 'event', event: { type: 'turn/error', seq: 3, time: 300, data: { message: 'boom' } } }],
    { mode: 'both' },
  )
  applyProjections(s1, { sessionStats: { turns: 3, llmMs: 1200, steps: 3 } }, 2)
  applySessionState(subL1, { pendingInput: ['approval'], queue: [], running: true }, 1)

  const preview = buildWorkspacePreview({
    workspace: ws,
    sessions: [s1, subL1, subL2, subL3],
    fileStats: { ready: true, files: rawFiles },
    summaryForSession: (info) => ({ status: 'ready', text: '短摘要:' + info.sessionId, fingerprint: 'fp' }),
  })
  check('build-preview-files-32', preview.filesReady === true && preview.files.length === 32)
  const pS1 = preview.sessions.find((x) => x.id === 's1')
  const pSub3 = preview.sessions.find((x) => x.id === 'sub-3')
  check('build-preview-session-fields', pS1.latestUserText === '优化 M9.4 预览' && pS1.summary.text === '短摘要:s1')
  check('build-preview-error-flag', pSub3.lastError === true && pS1.lastError === false)
}

// ---------------------------------------------------------------------------
// 4. Host workspaceMetricsService.preview() & per-session cardSummaryService
// ---------------------------------------------------------------------------
{
  const longTextA = '会话A的完整回复内容。'.repeat(30)
  const longTextB = '会话B的完整回复内容。'.repeat(30)
  const ws = { id: 'w1', path: 'D:\\ws', title: 'WS', sessionIds: ['sA', 'sB'] }
  const eventsBySession = {
    sA: [
      {
        type: 'event',
        event: {
          type: 'user/message',
          seq: 1,
          time: 10,
          data: { source: { kind: 'user' }, content: [{ type: 'text', text: '问A' }] },
        },
      },
      {
        type: 'event',
        event: {
          type: 'assistant/message',
          seq: 2,
          time: 20,
          data: { message: { role: 'assistant', content: [{ type: 'text', text: longTextA }] } },
        },
      },
    ],
    sB: [
      {
        type: 'event',
        event: {
          type: 'user/message',
          seq: 1,
          time: 30,
          data: { source: { kind: 'user' }, content: [{ type: 'text', text: '问B' }] },
        },
      },
      {
        type: 'event',
        event: {
          type: 'assistant/message',
          seq: 2,
          time: 40,
          data: { message: { role: 'assistant', content: [{ type: 'text', text: longTextB }] } },
        },
      },
    ],
  }
  const fakeController = {
    async list() {
      return {
        items: [
          {
            sessionId: 'sA',
            cwd: 'D:\\ws',
            running: false,
            updatedAt: 200,
            projections: {
              asOfSeq: 2,
              values: { title: '会话A', sessionListMetadata: { blank: false, lastPromptAt: 200 } },
            },
          },
          {
            sessionId: 'sB',
            cwd: 'D:\\ws',
            running: false,
            updatedAt: 100,
            projections: {
              asOfSeq: 2,
              values: { title: '会话B', sessionListMetadata: { blank: false, lastPromptAt: 100 } },
            },
          },
        ],
      }
    },
    async events(req) {
      const sid = req.address && (req.address.kind === 'subagent' ? req.address.childSessionId : req.address.sessionId)
      return { records: eventsBySession[sid] || [] }
    },
    async projections() {
      return { asOfSeq: 2, values: { sessionStats: { turns: 1, llmMs: 500, steps: 1 } } }
    },
    async state() {
      return { running: false, pendingInput: [], queue: [] }
    },
    async modelCatalog() {
      return {
        default: { provider: 'deepseek', model: 'deepseek-flash' },
        groups: [{ id: 'deepseek', models: [{ id: 'deepseek-flash', name: 'DeepSeek Flash' }] }],
      }
    },
  }
  const fakeFileIndex = {
    async get() {
      return {
        ready: true,
        fileCount: 35,
        files: Array.from({ length: 32 }, (_, i) => ({
          path: `D:\\ws\\f${i}.txt`,
          name: `f${i}.txt`,
          mtime: 500 - i,
          size: 100,
        })),
      }
    },
    peek() {
      return null
    },
    invalidate() {},
    dispose() {},
  }
  const diskStore = new Map()
  let llmCalls = 0
  let serviceRef = null
  const summaryService = createCardSummaryService({
    llm: {
      async stream(req) {
        llmCalls += 1
        const userText = req.messages[1].content[0].text
        const tag = userText.includes('会话A') ? 'A摘要' : 'B摘要'
        return (async function* () {
          yield { type: 'text-delta', text: tag }
        })()
      },
    },
    modelController: () => ({ catalog: () => fakeController.modelCatalog() }),
    sessionController: () => fakeController,
    readSettings: async () => sanitizeSettings(DEFAULT_SETTINGS),
    resolveWorkspace: (wsId) => serviceRef.cardContext(wsId),
    resolveSession: (wsId, sid) => serviceRef.sessionContext(wsId, sid),
    readSummary: async (key) => diskStore.get(key) || null,
    writeSummary: async (key, rec) => diskStore.set(key, rec),
    listSummaries: async () => Array.from(diskStore.values()),
  })
  serviceRef = createWorkspaceMetricsService({
    sessionController: () => fakeController,
    workspaceViews: () => [ws],
    fileIndex: fakeFileIndex,
    cardSummary: summaryService,
  })
  await summaryService.start()

  const first = await serviceRef.preview({ workspaceId: 'w1', includeArchived: false })
  check(
    'service-preview-initial',
    first.unchanged === false && first.files.length === 32 && first.sessions.length === 2,
  )
  const second = await serviceRef.preview({ workspaceId: 'w1', includeArchived: false, sinceRevision: first.revision })
  check('service-preview-unchanged-shortcut', second.unchanged === true && second.revision === first.revision)

  // Manual per-session summary for sB (non-latest session!)
  const reqB = await summaryService.requestSummary({ workspaceId: 'w1', sessionId: 'sB', mode: 'manual' })
  check('per-session-summary-queued', reqB.status === 'queued')
  await summaryService.idle()
  check('per-session-summary-llm-called', llmCalls === 1)

  const afterB = await serviceRef.preview({ workspaceId: 'w1', sinceRevision: first.revision })
  const sessionB = afterB.sessions.find((s) => s.id === 'sB')
  check(
    'per-session-summary-attached-in-preview',
    afterB.unchanged === false && sessionB.summary.status === 'ready' && sessionB.summary.text === 'B摘要',
  )

  // Cross-slot cache sharing: summarizing workspace w1 (latest = sA), then requesting sA in preview hits cache with 0 extra LLM calls!
  await summaryService.requestSummary({ workspaceId: 'w1', mode: 'auto' })
  await summaryService.idle()
  check('workspace-summary-llm-called', llmCalls === 2)
  const reqAFromPreview = await summaryService.requestSummary({ workspaceId: 'w1', sessionId: 'sA', mode: 'manual' })
  check(
    'cross-slot-summary-cache-hit',
    reqAFromPreview.status === 'ready' && reqAFromPreview.summary.text === 'A摘要' && llmCalls === 2,
  )

  summaryService.dispose()
  serviceRef.dispose()
}

// ---------------------------------------------------------------------------
// 5. Client preview state (6:4 split, collapse floor, defaults, storage)
// ---------------------------------------------------------------------------
{
  const mem = makeMemoryStorage()
  check(
    'default-split-6-4',
    DEFAULT_PREVIEW_SPLIT.ratio === 0.6 && DEFAULT_PREVIEW_SPLIT.upperVisible && DEFAULT_PREVIEW_SPLIT.lowerVisible,
  )
  check(
    'default-ui-contract',
    DEFAULT_PREVIEW_UI.upperTab === 'sessions' &&
      DEFAULT_PREVIEW_UI.fileView === 'grid' &&
      DEFAULT_PREVIEW_UI.subagentView === 'names' &&
      DEFAULT_PREVIEW_UI.ledSize === 12,
  )
  check(
    'led-size-bounds',
    PREVIEW_LED_SIZE.min === 6 && PREVIEW_LED_SIZE.max === 24 && clampLedSize(2) === 6 && clampLedSize(50) === 24,
  )

  const heights = previewPaneHeights(606, DEFAULT_PREVIEW_SPLIT)
  check('split-heights-60-40', heights.showSplitter === true && heights.upper === 360 && heights.lower === 240, heights)

  const hideLower = togglePreviewPane(DEFAULT_PREVIEW_SPLIT, 'lower')
  check('hide-lower-upper-full', hideLower.upperVisible === true && hideLower.lowerVisible === false)
  const fullUpper = previewPaneHeights(600, hideLower)
  check('hide-lower-heights', fullUpper.upper === 600 && fullUpper.lower === 0 && fullUpper.showSplitter === false)

  // Mutually exclusive floor: hiding upper while lower is already hidden auto-reveals lower!
  const flipToLower = togglePreviewPane(hideLower, 'upper')
  check('mutually-exclusive-collapse-floor', flipToLower.upperVisible === false && flipToLower.lowerVisible === true)

  const dragged = dragPreviewSplit(360, 606, -300)
  check('drag-clamps-to-min-pane', Math.round(dragged * 600) >= PREVIEW_MIN_PANE_HEIGHT)

  savePreviewSplit(mem, { ratio: 0.45, upperVisible: true, lowerVisible: true })
  check('split-storage-roundtrip', loadPreviewSplit(mem).ratio === 0.45)

  savePreviewUi(mem, {
    upperTab: 'files',
    fileView: 'list',
    subagentView: 'dense',
    ledSize: 18,
    autoSummaryWorkspaces: ['w1'],
  })
  const loadedUi = loadPreviewUi(mem)
  check(
    'ui-storage-roundtrip',
    loadedUi.upperTab === 'files' &&
      loadedUi.fileView === 'list' &&
      loadedUi.subagentView === 'dense' &&
      loadedUi.ledSize === 18,
  )
  check('auto-summary-default-off-other-ws', !isPreviewAutoSummaryEnabled(loadedUi.autoSummaryWorkspaces, 'w2'))
  check('auto-summary-toggle', isPreviewAutoSummaryEnabled(togglePreviewAutoSummary([], 'w2'), 'w2') === true)
}

// ---------------------------------------------------------------------------
// 6. Client preview model: DFS multi-level subagents, 7-state LEDs, summary, scheduler
// ---------------------------------------------------------------------------
{
  const sessions = [
    { id: 's1', title: '父会话一', updatedAt: 500, status: { busy: true, pending: false } },
    { id: 's2', title: '父会话二', updatedAt: 400, status: { busy: false, pending: false } },
    {
      id: 'a1',
      title: '一级侦察',
      parentSessionId: 's1',
      origin: 'subagent',
      updatedAt: 490,
      status: { busy: true, pending: false },
    },
    {
      id: 'a1-1',
      title: '二级深挖',
      parentSessionId: 'a1',
      origin: 'subagent',
      updatedAt: 495,
      status: { busy: true, pending: false },
    },
    {
      id: 'a1-1-1',
      title: '三级验证',
      parentSessionId: 'a1-1',
      origin: 'subagent',
      updatedAt: 496,
      status: { busy: false, pending: false },
      lastError: true,
    },
    {
      id: 'b1',
      title: '独立子任务',
      parentSessionId: 's2',
      origin: 'subagent',
      updatedAt: 350,
      status: { busy: false, pending: false },
    },
  ]
  const part = partitionPreviewSessions(sessions)
  check('partition-parents-subagents', part.parents.length === 2 && part.subagents.length === 4)

  const treeAll = buildSubagentTree(sessions)
  check(
    'dfs-tree-order',
    JSON.stringify(treeAll.map((n) => n.id)) === JSON.stringify(['a1', 'a1-1', 'a1-1-1', 'b1']),
    treeAll.map((n) => n.id),
  )
  const l2 = treeAll.find((n) => n.id === 'a1-1')
  const l3 = treeAll.find((n) => n.id === 'a1-1-1')
  check(
    'l2-parent-is-subagent',
    l2.depth === 2 && l2.parentIsSubagent === true && l2.parentTitle === '一级侦察' && l2.rootSessionId === 's1',
  )
  check(
    'l3-depth-and-lineage',
    l3.depth === 3 && l3.lineage.map((x) => x.title).join('>') === '父会话一>一级侦察>二级深挖>三级验证',
  )
  const l2Label = formatSubagentParentLabel(l2)
  check('l2-parent-label-explicit', l2Label.short === 'L2 · ↳ 一级侦察' && l2Label.full.includes('父会话一 ▸ 一级侦察'))

  // Filtering by parent session `s1` returns L1 + L2 + L3 descendants!
  const filtered = buildSubagentTree(sessions, 's1')
  check(
    'filter-by-root-includes-nested',
    JSON.stringify(filtered.map((n) => n.id)) === JSON.stringify(['a1', 'a1-1', 'a1-1-1']),
  )

  // 7-state LED + blink frequency semantics
  const ledThinking = classifySubagentLed(
    { status: { busy: true } },
    { activity: { kind: 'thinking', action: '思考', detail: '推理中' } },
  )
  const ledOutput = classifySubagentLed(
    { status: { busy: true } },
    { activity: { kind: 'output', action: '正在输出', detail: '正文' } },
  )
  const ledTool = classifySubagentLed(
    { status: { busy: true } },
    { activity: { kind: 'tool', callId: 'call-1', action: '读取', detail: 'app.js' } },
  )
  const ledToolSameCallUpdatedDetail = classifySubagentLed(
    { status: { busy: true } },
    { activity: { kind: 'tool', callId: 'call-1', action: '读取', detail: 'app.js:10-40' } },
  )
  const ledToolNextCall = classifySubagentLed(
    { status: { busy: true } },
    { activity: { kind: 'tool', callId: 'call-2', action: '读取', detail: 'styles.js' } },
  )
  const ledCode = classifySubagentLed(
    { status: { busy: true } },
    { activity: { kind: 'code', callId: 'call-3', action: '运行命令', detail: 'npm test' } },
  )
  const ledPending = classifySubagentLed({ status: { busy: true, pending: true } }, null)
  const ledRunning = classifySubagentLed({ status: { busy: true } }, null)
  const ledIdle = classifySubagentLed({ status: { busy: false } }, null)
  const ledError = classifySubagentLed({ status: { busy: false }, lastError: true }, null)

  check('led-thinking-fast', ledThinking.state === 'thinking' && ledThinking.blink === 'fast')
  check('led-output-fast', ledOutput.state === 'output' && ledOutput.blink === 'fast')
  check('led-tool-pulse', ledTool.state === 'tool' && ledTool.blink === 'pulse' && Boolean(ledTool.pulseKey))
  check('led-code-pulse', ledCode.state === 'code' && ledCode.blink === 'pulse' && Boolean(ledCode.pulseKey))
  check('led-tool-same-call-stable-pulse', ledTool.pulseKey === ledToolSameCallUpdatedDetail.pulseKey)
  check('led-tool-different-call-new-pulse', ledTool.pulseKey !== ledToolNextCall.pulseKey)
  check('led-pending-solid', ledPending.state === 'pending' && ledPending.blink === 'solid')
  check('led-running-solid', ledRunning.state === 'running' && ledRunning.blink === 'solid')
  check('led-idle-solid', ledIdle.state === 'idle' && ledIdle.blink === 'solid')
  check('led-error-solid', ledError.state === 'error' && ledError.blink === 'solid')

  // Vertical capsule dimensions (height > width across 6..24)
  for (const size of [6, 12, 24]) {
    const dims = ledCapsuleDimensions(size)
    check('vertical-capsule-' + size, dims.height > dims.width && dims.size === size, dims)
  }

  // Summary resolver: auto-summary OFF still shows manual trigger badge, never auto-requests
  const longReply = '这是一段足够长的回复内容。'.repeat(25)
  const viewOff = resolvePreviewSessionSummaryView({
    assistantKind: 'assistant',
    assistantText: longReply,
    busy: false,
    globalSummaryEnabled: true,
    autoSummaryEnabled: false,
    summary: { status: 'idle', text: null },
    canRequest: true,
  })
  check(
    'summary-off-manual-trigger',
    viewOff.needsAutoRequest === false &&
      viewOff.showBadge === true &&
      viewOff.badgeKind === 'trigger' &&
      viewOff.bodyKind === 'original',
  )

  const viewOn = resolvePreviewSessionSummaryView({
    assistantKind: 'assistant',
    assistantText: longReply,
    busy: false,
    globalSummaryEnabled: true,
    autoSummaryEnabled: true,
    summary: { status: 'idle', text: null },
    canRequest: true,
  })
  check('summary-on-auto-request', viewOn.needsAutoRequest === true)

  // Priority live scheduler: default cap 10, hovered subagent preempts slot 0!
  const manySubs = Array.from({ length: 15 }, (_, i) => ({
    id: 'sub-' + i,
    updatedAt: 1000 - i,
    status: { busy: true, pending: false },
  }))
  const manyParents = [
    { id: 'p1', updatedAt: 2000, status: { busy: true, pending: false } },
    { id: 'p2', updatedAt: 1900, status: { busy: true, pending: false } },
  ]
  const scheduled = selectPreviewLiveTargets({
    parents: manyParents,
    subagents: manySubs,
    hoveredSubagentId: 'sub-14',
    maxStreams: 10,
  })
  check('scheduler-cap-10', scheduled.length === 10)
  check('scheduler-hover-preempts-slot-0', scheduled[0].sessionId === 'sub-14')
  check('scheduler-parents-after-hover', scheduled[1].sessionId === 'p1' && scheduled[2].sessionId === 'p2')

  // File display relative path & tooltip
  const disp = previewFileDisplay({ path: 'D:\\ws\\src\\a.js', name: 'a.js', mtime: 1000, size: 2048 }, 'D:\\ws', 2000)
  check(
    'file-display-rel',
    disp.relativePath === 'src/a.js' && disp.relativeDir === 'src' && disp.tooltip.includes('src/a.js'),
  )

  // Subagent output lines never include task prompt (only process + reply)
  const out = subagentOutputLines(
    {
      id: 'a1',
      latestUserText: '秘密任务指令',
      latestAssistantText: '第一行\n第二行\n第三行\n第四行',
      status: { busy: false },
    },
    null,
    [],
    { maxLines: 3 },
  )
  check('subagent-output-3-lines-no-prompt', out.lines.length === 3 && !out.rawText.includes('秘密任务指令'))
}

// ---------------------------------------------------------------------------
// 7. Realtime channel dynamic `maxStreams` preemption
// ---------------------------------------------------------------------------
{
  const opened = []
  const closed = []
  const live = createWorkspaceLiveLines({
    maxStreams: 2,
    openFollow: ({ sessionId }) => {
      opened.push(sessionId)
      return { close: () => closed.push(sessionId) }
    },
  })
  live.sync(
    [
      { workspaceId: 's1', sessionId: 's1' },
      { workspaceId: 's2', sessionId: 's2' },
      { workspaceId: 's3', sessionId: 's3' },
    ],
    { maxStreams: 2 },
  )
  check('realtime-cap-2', JSON.stringify(live.active()) === JSON.stringify(['s1', 's2']))
  // Hovered s3 preempts to index 0 -> s2 is closed, s3 opens!
  live.sync(
    [
      { workspaceId: 's3', sessionId: 's3' },
      { workspaceId: 's1', sessionId: 's1' },
      { workspaceId: 's2', sessionId: 's2' },
    ],
    { maxStreams: 2 },
  )
  check('realtime-hover-preempt', live.active().includes('s3') && live.active().includes('s1') && closed.includes('s2'))
  live.dispose()
}

// ---------------------------------------------------------------------------
// 8. Client WorkspacePreview React component surface contracts
// ---------------------------------------------------------------------------
{
  const react = createFakeReact()
  const storage = makeMemoryStorage()
  const openedSessions = []
  const openedFiles = []
  const requests = []
  const previewComp = createWorkspacePreview({
    h,
    React: react.api,
    rpc: async () => ({ status: 'queued' }),
    storage,
    now: () => 5000,
    onOpenSession: (ws, sid) => openedSessions.push({ ws: ws.id, sid }),
    onOpenFile: (p) => openedFiles.push(p),
    onDataRequest: (rec) => requests.push(rec),
  })

  // Empty state
  react.reset()
  const emptyTree = previewComp.WorkspacePreview({ workspace: null, snapshot: {}, includeArchived: false })
  const emptyNodes = walk(emptyTree)
  check(
    'ui-empty-state',
    emptyNodes.some((n) => n.props['data-fm-wm-preview-empty'] === '1'),
  )

  // Populated fixture workspace with 2 parents, L1+L2 nested subagents, and 32 recent files
  const files32 = Array.from({ length: 32 }, (_, i) => ({
    path: `D:\\ws\\sub\\file-${i}.js`,
    name: `file-${i}.js`,
    relativePath: `sub/file-${i}.js`,
    mtime: 4000 - i * 10,
    size: 1024,
  }))
  const longAssistant = '这是超过两百字的详细回复。'.repeat(25)
  const fixture = {
    preview: {
      w1: {
        revision: 1,
        filesReady: true,
        files: files32,
        sessions: [
          {
            id: 's1',
            title: '主对话一',
            updatedAt: 4900,
            turnCount: 3,
            subagentCount: 1,
            latestUserText: '请帮我重构',
            latestAssistantText: longAssistant,
            latestAssistantChars: longAssistant.length,
            status: { busy: false, pending: false },
          },
          {
            id: 's2',
            title: '主对话二',
            updatedAt: 4500,
            turnCount: 1,
            subagentCount: 0,
            latestUserText: '查一下日志',
            latestAssistantText: '简短回复',
            latestAssistantChars: 4,
            status: { busy: false, pending: false },
          },
          {
            id: 'sub1',
            title: '子探针A',
            parentSessionId: 's1',
            origin: 'subagent',
            updatedAt: 4800,
            latestUserText: '不应在浮窗显示的指令',
            latestAssistantText: '探针输出1\n探针输出2\n探针输出3',
            status: { busy: true, pending: false },
          },
          {
            id: 'sub2',
            title: '二级探针B',
            parentSessionId: 'sub1',
            origin: 'subagent',
            updatedAt: 4850,
            latestUserText: '二级秘密指令',
            latestAssistantText: '二级输出内容',
            status: { busy: false, pending: false },
            lastError: true,
          },
        ],
      },
    },
  }
  const baseProps = {
    workspace: { id: 'w1', path: 'D:\\ws', title: 'Workspace One' },
    snapshot: {
      info: { workspacePreview: true, cardSummary: true },
      settings: { ai: DEFAULT_SETTINGS.ai },
      wmFixture: fixture,
    },
    includeArchived: false,
  }

  const renderPreview = () => {
    react.reset()
    const tree = previewComp.WorkspacePreview(baseProps)
    return { tree, nodes: walk(tree) }
  }

  let r = renderPreview()
  // Upper pane: default sessions mode, SVG auto-summary button OFF, 2 parent session cards
  const autoSumBtn = r.nodes.find((n) => n.props['data-fm-wm-preview-auto-summary'] === '1')
  check(
    'ui-svg-auto-summary-default-off',
    Boolean(autoSumBtn) &&
      autoSumBtn.props['aria-pressed'] === 'false' &&
      walk(autoSumBtn).some((n) => n.type === 'svg'),
  )
  const sessionCards = r.nodes.filter((n) => n.props['data-fm-wm-pv-session-card'] === '1')
  check('ui-parent-session-cards-count', sessionCards.length === 2)

  // Bottom-right manual summary trigger badge exists on >200 char s1 even when auto-summary is OFF!
  const s1CardNodes = walk(sessionCards[0])
  const s1Badge = s1CardNodes.find((n) => n.props['data-fm-wm-pv-summary-badge'])
  check(
    'ui-session-manual-badge-present-when-off',
    Boolean(s1Badge) && s1Badge.props['data-fm-wm-pv-summary-badge'] === 'trigger',
  )
  s1Badge.props.onClick({ stopPropagation: () => {} })
  check(
    'ui-manual-badge-requests-session-summary',
    requests.some(
      (req) => req.action === 'cardSummaryRequest' && req.payload.sessionId === 's1' && req.payload.mode === 'manual',
    ),
  )

  // Double-click session card opens workspace + session
  sessionCards[0].props.onDoubleClick({ stopPropagation: () => {} })
  check('ui-dblclick-session-opens', openedSessions.length === 1 && openedSessions[0].sid === 's1')

  // Lower pane: NO auto view button, 3 manual views, default is `names`!
  const subViewBtns = r.nodes.filter((n) => n.props['data-fm-wm-preview-sub-view'])
  check(
    'ui-subagent-3-manual-views-no-auto',
    JSON.stringify(subViewBtns.map((b) => b.props['data-fm-wm-preview-sub-view'])) ===
      JSON.stringify(['wide', 'names', 'dense']),
  )
  check(
    'ui-subagent-default-names',
    r.nodes.some((n) => n.props['data-fm-wm-sub-list'] === 'names'),
  )
  const nameItems = r.nodes.filter((n) => n.props['data-fm-wm-sub-item'] === 'names')
  check(
    'ui-names-nested-dfs-items',
    nameItems.length === 2 &&
      nameItems[0].props['data-fm-wm-sub-id'] === 'sub1' &&
      nameItems[1].props['data-fm-wm-sub-depth'] === '2',
  )

  // Switch to Wide List view -> verifies L2 parent badge shows parent subagent `子探针A`
  subViewBtns.find((b) => b.props['data-fm-wm-preview-sub-view'] === 'wide').props.onClick()
  r = renderPreview()
  const wideItems = r.nodes.filter((n) => n.props['data-fm-wm-sub-item'] === 'wide')
  check('ui-wide-list-renders', wideItems.length === 2 && textOf(wideItems[1]).includes('L2 · ↳ 子探针A'))

  // Switch to Dense LED Matrix -> no names, 6-24px size slider present
  subViewBtns.find((b) => b.props['data-fm-wm-preview-sub-view'] === 'dense').props.onClick()
  r = renderPreview()
  const denseSlider = r.nodes.find((n) => n.props['data-fm-wm-preview-led-size'] === '1')
  const denseItems = r.nodes.filter((n) => n.props['data-fm-wm-sub-item'] === 'dense')
  check('ui-dense-slider-6-24', Boolean(denseSlider) && denseSlider.props.min === 6 && denseSlider.props.max === 24)
  check(
    'ui-dense-no-names-no-numbers',
    denseItems.length === 2 && textOf(denseItems[0]).trim() === '' && textOf(denseItems[1]).trim() === '',
  )

  // 300ms hover popover: opens after 300ms, shows L2 parent lineage & output, hides task prompt!
  denseItems[1].props.onPointerEnter({
    currentTarget: { getBoundingClientRect: () => ({ left: 900, top: 400, right: 920, bottom: 420 }) },
  })
  r = renderPreview()
  check('ui-popover-not-open-before-300ms', !r.nodes.some((n) => n.props['data-fm-wm-sub-popover'] === '1'))
  await new Promise((resolve) => setTimeout(resolve, 340))
  r = renderPreview()
  const popover = r.nodes.find((n) => n.props['data-fm-wm-sub-popover'] === '1')
  check(
    'ui-popover-opens-after-300ms-without-task-prompt',
    Boolean(popover) &&
      popover.props['data-fm-wm-sub-popover-id'] === 'sub2' &&
      textOf(popover).includes('L2 · ↳ 子探针A') &&
      textOf(popover).includes('二级输出内容') &&
      !textOf(popover).includes('二级秘密指令'),
    popover ? textOf(popover) : null,
  )
  denseItems[1].props.onPointerLeave()
  await new Promise((resolve) => setTimeout(resolve, 200))
  r = renderPreview()
  check('ui-popover-closes-on-leave', !r.nodes.some((n) => n.props['data-fm-wm-sub-popover'] === '1'))

  // Switch Upper Pane to Recent Files -> default Grid, all 32 files, NO subdirectory text in Grid, double-click opens file directly!
  const filesTab = r.nodes.find((n) => n.props['data-fm-wm-preview-upper-tab'] === 'files')
  filesTab.props.onClick()
  r = renderPreview()
  const fileViewBtns = r.nodes.filter((n) => n.props['data-fm-wm-preview-file-view'])
  check('ui-files-grid-list-buttons', fileViewBtns.length === 2 && fileViewBtns[0].props['aria-pressed'] === 'true')
  const gridFiles = r.nodes.filter((n) => n.props['data-fm-wm-pv-file'] === '1')
  check(
    'ui-files-all-32-grid',
    gridFiles.length === 32 && r.nodes.some((n) => n.props['data-fm-wm-preview-files-grid'] === '1'),
  )
  check(
    'ui-files-grid-no-subdir-text-tooltip-has-rel',
    !textOf(gridFiles[0]).includes('sub/') && String(gridFiles[0].props.title).includes('sub/file-0.js'),
  )
  gridFiles[0].props.onDoubleClick({ stopPropagation: () => {} })
  check('ui-files-dblclick-opens-directly', openedFiles.length === 1 && openedFiles[0] === 'D:\\ws\\sub\\file-0.js')

  // Switch Recent Files to List view -> relative path column visible
  fileViewBtns.find((b) => b.props['data-fm-wm-preview-file-view'] === 'list').props.onClick()
  r = renderPreview()
  const listFiles = r.nodes.filter((n) => n.props['data-fm-wm-pv-file'] === '1')
  check(
    'ui-files-list-rel-column',
    listFiles.length === 32 &&
      r.nodes.some((n) => n.props['data-fm-wm-preview-files-list'] === '1') &&
      textOf(listFiles[0]).includes('sub'),
  )
}

// ---------------------------------------------------------------------------
// 9. Parent `subagentCatalog` label/name priority over child auto-title
// ---------------------------------------------------------------------------
{
  const parsedArr = readSubagentCatalog({
    subagentCatalog: [
      {
        id: 'c1',
        createdAt: 100,
        mode: 'continuable',
        label: 'Implement mini card markdown',
        name: 'impl-mini-markdown',
      },
      { childId: 'c2', childCreatedAt: 200, description: 'Legacy description label', name: 'legacy-slug' },
    ],
  })
  check(
    'read-catalog-array-and-legacy-aliases',
    parsedArr.length === 2 &&
      parsedArr[0].label === 'Implement mini card markdown' &&
      parsedArr[0].name === 'impl-mini-markdown' &&
      parsedArr[1].id === 'c2' &&
      parsedArr[1].createdAt === 200 &&
      parsedArr[1].label === 'Legacy description label',
    parsedArr,
  )

  const parsedEntries = readSubagentCatalog({
    subagentCatalog: {
      version: 3,
      entries: [{ childSessionId: 'c3', createdAt: 300, name: 'name-only-slug' }],
    },
  })
  check(
    'read-catalog-entries-object-shape',
    parsedEntries.length === 1 &&
      parsedEntries[0].id === 'c3' &&
      parsedEntries[0].label === null &&
      parsedEntries[0].name === 'name-only-slug',
  )

  const ws = {
    id: 'w-cat',
    path: 'D:\\cat',
    title: 'CatWS',
    sessionIds: ['p-active', 'sub-l1', 'sub-l2', 'sub-name-only', 'sub-of-archived'],
  }
  const pActive = normalizeSessionSummary({
    sessionId: 'p-active',
    cwd: 'D:\\cat',
    updatedAt: 5000,
    projections: {
      values: {
        title: '阅读handoff跟进项目状态',
        subagentCatalog: [
          { id: 'sub-l1', createdAt: 100, label: 'Implement mini card markdown', name: 'impl-mini-markdown' },
          { id: 'sub-name-only', createdAt: 110, name: 'client-live-merge' },
        ],
      },
    },
  })
  const pArchived = normalizeSessionSummary({
    sessionId: 'p-archived',
    cwd: 'D:\\cat',
    updatedAt: 3000,
    projections: {
      values: {
        title: '已归档父会话',
        subagentCatalog: {
          entries: [{ id: 'sub-of-archived', label: 'Unarchived child of archived parent', name: 'surviving-child' }],
        },
      },
    },
  })
  const subL1 = normalizeSessionSummary({
    sessionId: 'sub-l1',
    cwd: 'D:\\cat',
    parentSessionId: 'p-active',
    origin: 'subagent',
    updatedAt: 4900,
    projections: {
      values: {
        title: '你是一个严谨的架构师，请阅读代码...',
        subagentCatalog: [
          { id: 'sub-l2', createdAt: 200, label: 'Verify host+client live fix', name: 'verifier-live-fix' },
        ],
      },
    },
  })
  const subL2 = normalizeSessionSummary({
    sessionId: 'sub-l2',
    cwd: 'D:\\cat',
    parentSessionId: 'sub-l1',
    origin: 'subagent',
    updatedAt: 4950,
    projections: { values: { title: '你是一个专门负责验证的助手...' } },
  })
  const subNameOnly = normalizeSessionSummary({
    sessionId: 'sub-name-only',
    cwd: 'D:\\cat',
    parentSessionId: 'p-active',
    origin: 'subagent',
    updatedAt: 4800,
    projections: { values: { title: '你是一个只会写代码的助手...' } },
  })
  const subOfArchived = normalizeSessionSummary({
    sessionId: 'sub-of-archived',
    cwd: 'D:\\cat',
    parentSessionId: 'p-archived',
    origin: 'subagent',
    updatedAt: 4700,
    projections: { values: { title: '你是一个自动总结标题...' } },
  })

  const catMap = buildSubagentCatalogMap([pActive, pArchived, subL1, subL2, subNameOnly, subOfArchived])
  check('catalog-map-all-4', catMap.size === 4 && catMap.get('sub-l2').label === 'Verify host+client live fix')

  const statRows = buildWorkspaceSessions({
    sessions: [pActive, pArchived, subL1, subL2, subNameOnly, subOfArchived],
    archivedSessionIds: ['p-archived'],
    includeArchived: false,
  })
  const statById = new Map(statRows.map((x) => [x.id, x]))
  check(
    'sessions-keep-exact-15-keys-and-catalog-titles',
    Object.keys(statById.get('sub-l1')).length === 15 &&
      statById.get('sub-l1').title === 'Implement mini card markdown' &&
      statById.get('sub-l2').title === 'Verify host+client live fix' &&
      statById.get('sub-name-only').title === 'client-live-merge' &&
      statById.get('sub-of-archived').title === 'Unarchived child of archived parent',
  )

  const pv = buildWorkspacePreview({
    workspace: ws,
    sessions: [pActive, pArchived, subL1, subL2, subNameOnly, subOfArchived],
    archivedSessionIds: ['p-archived'],
    includeArchived: false,
    fileStats: { ready: true, files: [] },
  })
  const pvById = new Map(pv.sessions.map((x) => [x.id, x]))
  check(
    'preview-attaches-subagent-label-and-name',
    !pvById.has('p-archived') &&
      pvById.get('sub-l1').title === 'Implement mini card markdown' &&
      pvById.get('sub-l1').subagentLabel === 'Implement mini card markdown' &&
      pvById.get('sub-l1').subagentName === 'impl-mini-markdown' &&
      pvById.get('sub-l2').subagentLabel === 'Verify host+client live fix' &&
      pvById.get('sub-of-archived').subagentName === 'surviving-child',
  )

  const tree = buildSubagentTree(pv.sessions)
  const l1Node = tree.find((n) => n.id === 'sub-l1')
  const l2Node = tree.find((n) => n.id === 'sub-l2')
  const nameOnlyNode = tree.find((n) => n.id === 'sub-name-only')
  check(
    'tree-prefers-catalog-label-and-updates-l2-parent-title',
    l1Node.title === 'Implement mini card markdown' &&
      l1Node.label === 'Implement mini card markdown' &&
      l1Node.name === 'impl-mini-markdown' &&
      l2Node.parentTitle === 'Implement mini card markdown' &&
      nameOnlyNode.title === 'client-live-merge' &&
      !l2Node.lineage.some((step) => step.title.includes('你是一个')),
  )

  // UI check: Names tooltip, Wide slug, and 300ms Popover slug show label + name, never "你是一个..."
  const react = createFakeReact()
  const storage = makeMemoryStorage()
  const previewComp = createWorkspacePreview({ h, React: react.api, storage, now: () => 5000 })
  const fxProps = {
    workspace: { id: 'w-cat', path: 'D:\\cat', title: 'CatWS' },
    snapshot: {
      info: { workspacePreview: true },
      settings: { ai: DEFAULT_SETTINGS.ai },
      wmFixture: { preview: { 'w-cat': pv } },
    },
    includeArchived: false,
  }
  const renderCat = () => {
    react.reset()
    const t = previewComp.WorkspacePreview(fxProps)
    return { tree: t, nodes: walk(t) }
  }
  let rc = renderCat()
  const namesL1 = rc.nodes.find(
    (n) => n.props['data-fm-wm-sub-item'] === 'names' && n.props['data-fm-wm-sub-id'] === 'sub-l1',
  )
  check(
    'ui-names-renders-label-and-name-tooltip',
    textOf(namesL1).includes('Implement mini card markdown') &&
      !textOf(namesL1).includes('你是一个') &&
      String(namesL1.props.title).includes('Implement mini card markdown') &&
      String(namesL1.props.title).includes('impl-mini-markdown'),
  )
  rc.nodes.find((n) => n.props['data-fm-wm-preview-sub-view'] === 'wide').props.onClick()
  rc = renderCat()
  const wideL1 = rc.nodes.find(
    (n) => n.props['data-fm-wm-sub-item'] === 'wide' && n.props['data-fm-wm-sub-id'] === 'sub-l1',
  )
  check(
    'ui-wide-renders-label-and-slug',
    textOf(wideL1).includes('Implement mini card markdown') &&
      textOf(wideL1).includes('impl-mini-markdown') &&
      walk(wideL1).some((n) => String(n.props.className || '').includes('fm-wm-pv-sub-slug')),
  )
  const namesBtn = rc.nodes.find((n) => n.props['data-fm-wm-preview-sub-view'] === 'names')
  namesBtn.props.onClick()
  rc = renderCat()
  const hoverItem = rc.nodes.find(
    (n) => n.props['data-fm-wm-sub-item'] === 'names' && n.props['data-fm-wm-sub-id'] === 'sub-l1',
  )
  hoverItem.props.onPointerEnter({
    currentTarget: { getBoundingClientRect: () => ({ left: 900, top: 400, right: 920, bottom: 420 }) },
  })
  await new Promise((resolve) => setTimeout(resolve, 340))
  rc = renderCat()
  const pop = rc.nodes.find((n) => n.props['data-fm-wm-sub-popover'] === '1')
  check(
    'ui-popover-renders-label-and-slug',
    Boolean(pop) &&
      textOf(pop).includes('Implement mini card markdown') &&
      textOf(pop).includes('impl-mini-markdown') &&
      walk(pop).some((n) => String(n.props.className || '').includes('fm-wm-pv-pop-slug')),
  )

  // Service end-to-end: archived parent's projections supply subagentCatalog for unarchived child!
  const svcController = {
    async list() {
      return {
        items: [
          {
            sessionId: 'arch-p',
            cwd: 'D:\\svc-cat',
            updatedAt: 500,
            projections: { asOfSeq: 1, values: { title: 'Archived Parent', sessionStats: null } },
          },
          {
            sessionId: 'live-sub',
            cwd: 'D:\\svc-cat',
            parentSessionId: 'arch-p',
            origin: 'subagent',
            updatedAt: 900,
            projections: { asOfSeq: 1, values: { title: '你是一个自动总结标题...' } },
          },
        ],
      }
    },
    async projections({ sessionId }) {
      if (sessionId === 'arch-p') {
        return {
          asOfSeq: 2,
          values: {
            sessionStats: { turns: 1, llmMs: 100, steps: 1 },
            subagentCatalog: {
              entries: [{ id: 'live-sub', label: 'Restored From Archived Parent', name: 'restored-sub' }],
            },
          },
        }
      }
      return { asOfSeq: 1, values: { sessionStats: { turns: 1, llmMs: 50, steps: 1 } } }
    },
    async events() {
      return { cursor: 1, records: [] }
    },
    async state() {
      return { running: false, pendingInput: [], queue: [] }
    },
  }
  const catService = createWorkspaceMetricsService({
    sessionController: () => svcController,
    workspaceViews: () => [{ id: 'ws-svc', path: 'D:\\svc-cat', title: 'SvcCat', sessionIds: ['arch-p', 'live-sub'] }],
    archivedSessionIds: () => ['arch-p'],
    fileIndex: {
      async get() {
        return { ready: true, fileCount: 0, files: [], lastMtime: 0, scannedAt: 1 }
      },
      peek: () => null,
      invalidate() {},
      dispose() {},
    },
  })
  const svcPv = await catService.preview({ workspaceId: 'ws-svc', includeArchived: false })
  const svcSub = svcPv.sessions.find((x) => x.id === 'live-sub')
  check(
    'service-preview-warms-archived-parent-catalog',
    svcPv.sessions.length === 1 &&
      svcSub &&
      svcSub.title === 'Restored From Archived Parent' &&
      svcSub.subagentLabel === 'Restored From Archived Parent' &&
      svcSub.subagentName === 'restored-sub',
    svcPv.sessions,
  )
  catService.dispose()
}

// ---------------------------------------------------------------------------
// 10. List view session selection sync -> preview card track + subagent filter
// ---------------------------------------------------------------------------
{
  const wsList = [
    {
      id: 'w1',
      path: 'D:\\w1',
      title: 'W1',
      sessionCount: 2,
      runningCount: 0,
      pendingCount: 0,
      lastActivityAt: 0,
      heat: 0,
      pinned: false,
    },
    {
      id: 'w2',
      path: 'D:\\w2',
      title: 'W2',
      sessionCount: 1,
      runningCount: 0,
      pendingCount: 0,
      lastActivityAt: 0,
      heat: 0,
      pinned: false,
    },
  ]
  // Path 1: sessionWorkspaceMap
  const r1 = resolveFocusedTarget({
    anchorId: 'session:s-hint',
    selectedIds: ['session:s-hint'],
    workspaces: wsList,
    snapshot: {},
    sessionWorkspaceMap: new Map([['s-hint', 'w2']]),
  })
  check('resolve-target-path-1-map', r1.workspace && r1.workspace.id === 'w2' && r1.sessionId === 's-hint')

  // Path 2: snapshot.workspaces[].sessionIds
  const r2 = resolveFocusedTarget({
    anchorId: 'session:s-reg',
    selectedIds: ['session:s-reg'],
    workspaces: wsList,
    snapshot: { workspaces: [{ id: 'w1', path: 'D:\\w1', sessionIds: ['s-reg'] }] },
  })
  check('resolve-target-path-2-registry', r2.workspace && r2.workspace.id === 'w1' && r2.sessionId === 's-reg')

  // Path 3a: snapshot.sessions[].workspaceId, 3b: cwd
  const r3a = resolveFocusedTarget({
    anchorId: 'session:s-snap-ws',
    selectedIds: ['session:s-snap-ws'],
    workspaces: wsList,
    snapshot: { sessions: [{ sessionId: 's-snap-ws', workspaceId: 'w2' }] },
  })
  const r3b = resolveFocusedTarget({
    anchorId: 'session:s-snap-cwd',
    selectedIds: ['session:s-snap-cwd'],
    workspaces: wsList,
    snapshot: { sessions: [{ id: 's-snap-cwd', cwd: 'd:/w1/' }] },
  })
  check(
    'resolve-target-path-3-sessions',
    r3a.workspace?.id === 'w2' &&
      r3a.sessionId === 's-snap-ws' &&
      r3b.workspace?.id === 'w1' &&
      r3b.sessionId === 's-snap-cwd',
  )

  // Path 4: wmFixture.sessions fallback + ordinary workspace clears sessionId
  const r4 = resolveFocusedTarget({
    anchorId: 'session:s-fx',
    selectedIds: ['session:s-fx'],
    workspaces: wsList,
    snapshot: { wmFixture: { sessions: { w2: { sessions: [{ id: 's-fx', title: 'FX' }] } } } },
  })
  const rWs = resolveFocusedTarget({
    anchorId: 'w1',
    selectedIds: ['w1'],
    workspaces: wsList,
    snapshot: {},
  })
  check(
    'resolve-target-path-4-fixture-and-workspace-null-sid',
    r4.workspace?.id === 'w2' && r4.sessionId === 's-fx' && rWs.workspace?.id === 'w1' && rWs.sessionId === null,
  )

  // Effect-aware fake React to verify tab switch, horizontal scroll centering, L2 filtering, re-click scroll, and clear
  function createEffectFakeReact(attachRefs) {
    let stateIndex = 0
    let hookIndex = 0
    const state = []
    const refs = []
    const effectRecords = []
    let pendingEffects = []
    const depsEqual = (a, b) =>
      Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => Object.is(x, b[i]))
    const scheduleEffect = (fn, deps) => {
      const slot = hookIndex++
      const prev = effectRecords[slot]
      if (!prev || deps === undefined || !depsEqual(prev.deps, deps)) {
        effectRecords[slot] = { deps }
        pendingEffects.push(fn)
      }
    }
    return {
      api: {
        useState(initial) {
          const at = stateIndex++
          if (!(at in state)) state[at] = typeof initial === 'function' ? initial() : initial
          return [
            state[at],
            (next) => {
              state[at] = typeof next === 'function' ? next(state[at]) : next
            },
          ]
        },
        useRef(initial) {
          const at = stateIndex++
          if (!(at in refs)) refs[at] = { current: initial }
          return refs[at]
        },
        useMemo(factory) {
          return factory()
        },
        useCallback(factory) {
          return factory
        },
        useEffect: scheduleEffect,
        useLayoutEffect: scheduleEffect,
      },
      renderWithEffects(renderFn) {
        let lastTree = null
        for (let pass = 0; pass < 6; pass += 1) {
          stateIndex = 0
          hookIndex = 0
          pendingEffects = []
          lastTree = renderFn()
          if (typeof attachRefs === 'function') attachRefs(lastTree)
          if (pendingEffects.length === 0) break
          const toRun = pendingEffects.slice()
          pendingEffects = []
          for (const fn of toRun) fn()
        }
        return { tree: lastTree, nodes: walk(lastTree) }
      },
    }
  }

  const scrollCalls = []
  const mockTrackDom = (cards) => ({
    clientWidth: 300,
    scrollWidth: 1160,
    scrollLeft: 0,
    children: cards.map((sid, idx) => ({
      getAttribute: (attr) => (attr === 'data-fm-wm-pv-session-id' ? sid : null),
      getBoundingClientRect: () => ({ left: 100 + idx * 288, width: 280 }),
    })),
    getBoundingClientRect: () => ({ left: 100, width: 300 }),
    scrollTo: (opts) => scrollCalls.push(opts),
  })

  let effectHarness = null
  effectHarness = createEffectFakeReact((tree) => {
    const nodes = walk(tree)
    const trackNode = nodes.find((n) => n.props && n.props['data-fm-wm-preview-sessions'] === '1')
    if (trackNode && typeof trackNode.props.ref === 'object') {
      const cardIds = nodes
        .filter((n) => n.props && n.props['data-fm-wm-pv-session-id'])
        .map((n) => n.props['data-fm-wm-pv-session-id'])
      trackNode.props.ref.current = mockTrackDom(cardIds)
    }
  })

  const storage = makeMemoryStorage()
  // Start on `files` tab in storage to confirm List selection switches upperPane back to `sessions`!
  savePreviewUi(storage, {
    upperTab: 'files',
    fileView: 'grid',
    subagentView: 'names',
    ledSize: 12,
    autoSummaryWorkspaces: [],
  })
  const syncComp = createWorkspacePreview({ h, React: effectHarness.api, storage, now: () => 5000 })

  const syncFixture = {
    preview: {
      w1: {
        revision: 1,
        filesReady: true,
        files: [],
        sessions: [
          { id: 's1', title: 'S1', updatedAt: 4000, status: { busy: false, pending: false } },
          { id: 's2', title: 'S2', updatedAt: 3000, status: { busy: false, pending: false } },
          { id: 's3', title: 'S3', updatedAt: 2000, status: { busy: false, pending: false } },
          { id: 's4', title: 'S4', updatedAt: 1000, status: { busy: false, pending: false } },
          {
            id: 'sub-s3-1',
            title: 'Sub S3 L1',
            parentSessionId: 's3',
            origin: 'subagent',
            updatedAt: 2100,
            status: { busy: true, pending: false },
          },
          {
            id: 'sub-s3-2',
            title: 'Sub S3 L2',
            parentSessionId: 'sub-s3-1',
            origin: 'subagent',
            updatedAt: 2200,
            status: { busy: false, pending: false },
          },
          {
            id: 'sub-s1-1',
            title: 'Sub S1 L1',
            parentSessionId: 's1',
            origin: 'subagent',
            updatedAt: 4100,
            status: { busy: false, pending: false },
          },
        ],
      },
      w2: {
        revision: 1,
        filesReady: true,
        files: [],
        sessions: [
          { id: 'w2-s1', title: 'W2 S1', updatedAt: 5000, status: { busy: false, pending: false } },
          {
            id: 'w2-sub1',
            title: 'W2 Sub 1',
            parentSessionId: 'w2-s1',
            origin: 'subagent',
            updatedAt: 5100,
            status: { busy: false, pending: false },
          },
        ],
      },
    },
  }
  const snap = { info: { workspacePreview: true }, settings: { ai: DEFAULT_SETTINGS.ai }, wmFixture: syncFixture }

  // 1. Select s3 while on `files` tab -> auto-switches to `sessions`, highlights s3, filters subagents (L1+L2), scrolls horizontally!
  let res = effectHarness.renderWithEffects(() =>
    syncComp.WorkspacePreview({
      workspace: { id: 'w1', path: 'D:\\w1', title: 'W1' },
      snapshot: snap,
      includeArchived: false,
      selectedSessionId: 's3',
      selectedSessionSeq: 1,
    }),
  )
  const s3Card = res.nodes.find((n) => n.props['data-fm-wm-pv-session-id'] === 's3')
  const visibleSubs = res.nodes
    .filter((n) => n.props['data-fm-wm-sub-item'] === 'names')
    .map((n) => n.props['data-fm-wm-sub-id'])
  check(
    'sync-switches-files-tab-highlights-filters-l2-and-scrolls',
    res.nodes.some((n) => n.props['data-fm-wm-preview-upper-mode'] === 'sessions') &&
      Boolean(s3Card) &&
      String(s3Card.props.className).includes('sel') &&
      JSON.stringify(visibleSubs) === JSON.stringify(['sub-s3-1', 'sub-s3-2']) &&
      scrollCalls.length === 1 &&
      scrollCalls[0].left === 566 &&
      scrollCalls[0].behavior === 'smooth',
    { visibleSubs, scrollCalls },
  )

  // 2. Re-click same session s3 (`selectedSessionSeq: 2`) -> scrolls again even though sessionId didn't change
  res = effectHarness.renderWithEffects(() =>
    syncComp.WorkspacePreview({
      workspace: { id: 'w1', path: 'D:\\w1', title: 'W1' },
      snapshot: snap,
      includeArchived: false,
      selectedSessionId: 's3',
      selectedSessionSeq: 2,
    }),
  )
  check('sync-reclick-same-session-reserializes-scroll', scrollCalls.length === 2 && scrollCalls[1].left === 566)

  // 3. Cross-workspace switch selecting `w2-s1` in w2 -> does NOT wipe w2-s1 on workspaceId change
  res = effectHarness.renderWithEffects(() =>
    syncComp.WorkspacePreview({
      workspace: { id: 'w2', path: 'D:\\w2', title: 'W2' },
      snapshot: snap,
      includeArchived: false,
      selectedSessionId: 'w2-s1',
      selectedSessionSeq: 3,
    }),
  )
  const w2Card = res.nodes.find((n) => n.props['data-fm-wm-pv-session-id'] === 'w2-s1')
  const w2Subs = res.nodes
    .filter((n) => n.props['data-fm-wm-sub-item'] === 'names')
    .map((n) => n.props['data-fm-wm-sub-id'])
  check(
    'sync-cross-workspace-switch-preserves-selected-session',
    String(w2Card.props.className).includes('sel') && JSON.stringify(w2Subs) === JSON.stringify(['w2-sub1']),
  )

  // 4. Selecting workspace alone (`selectedSessionId: null`) clears card highlight and filter
  res = effectHarness.renderWithEffects(() =>
    syncComp.WorkspacePreview({
      workspace: { id: 'w1', path: 'D:\\w1', title: 'W1' },
      snapshot: snap,
      includeArchived: false,
      selectedSessionId: null,
      selectedSessionSeq: 3,
    }),
  )
  const anySel = res.nodes.some(
    (n) => n.props['data-fm-wm-pv-session-card'] === '1' && String(n.props.className).includes('sel'),
  )
  const allW1Subs = res.nodes
    .filter((n) => n.props['data-fm-wm-sub-item'] === 'names')
    .map((n) => n.props['data-fm-wm-sub-id'])
  check('sync-null-clears-filter-and-highlight', !anySel && allW1Subs.length === 3)
}

// ---------------------------------------------------------------------------
// 11. Glass list header CSS, hidden card scrollbars, blank deselect,
//     icons/thumbnails, file context menu ("在文件视图显示"), 1:1:2 panel ratio
// ---------------------------------------------------------------------------
{
  // 11a. CSS checks
  const glassHeadMatch = DESKTOP_CSS.match(/\.fm-wm\[data-fm-wm-theme="glass"\] \.fm-wm-pv-files-list-head\{[^}]+\}/)
  check(
    'css-glass-pv-files-list-head',
    Boolean(glassHeadMatch) &&
      glassHeadMatch[0].includes('rgba(22,26,36,.34)') &&
      glassHeadMatch[0].includes('backdrop-filter:blur(6px)'),
    glassHeadMatch && glassHeadMatch[0],
  )
  const thinScrollLine = DESKTOP_CSS.split('\n').find((line) =>
    line.startsWith('.fm-wm-pv-sessions-track::-webkit-scrollbar,'),
  )
  const aiBoxRule = DESKTOP_CSS.split('\n').find((line) => line.startsWith('.fm-wm-pv-session-ai{'))
  check(
    'css-card-scrollbars-hidden',
    Boolean(thinScrollLine) &&
      !thinScrollLine.includes('.fm-wm-pv-session-ai::-webkit-scrollbar') &&
      Boolean(aiBoxRule) &&
      aiBoxRule.includes('scrollbar-width:none') &&
      !aiBoxRule.includes('scrollbar-width:thin') &&
      DESKTOP_CSS.includes('.fm-wm-pv-session-ai::-webkit-scrollbar') &&
      DESKTOP_CSS.includes('display:none;width:0;height:0'),
  )
  check(
    'css-pv-file-grid-icon-40px',
    DESKTOP_CSS.includes('.fm-wm-pv-file-grid-icon{width:40px;height:40px;') &&
      DESKTOP_CSS.includes(
        '.fm-wm-pv-file-grid-icon .fm-thumb{width:40px;height:40px;object-fit:contain;border-radius:4px}',
      ),
  )

  // 11b. Blank click deselect, icons.attachIcon + prefetchExeIcons, onFileContextMenu
  const attachCalls = []
  const prefetchCalls = []
  const menuCalls = []
  function createHarnessReact() {
    let stateIndex = 0
    let hookIndex = 0
    const state = []
    const refs = []
    const effects = []
    const depsEqual = (a, b) =>
      Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => Object.is(x, b[i]))
    const schedule = (fn, deps) => {
      const slot = hookIndex++
      const prev = effects[slot]
      if (!prev || deps === undefined || !depsEqual(prev.deps, deps)) {
        effects[slot] = { deps }
        fn()
      }
    }
    return {
      api: {
        useState(initial) {
          const at = stateIndex++
          if (!(at in state)) state[at] = typeof initial === 'function' ? initial() : initial
          return [
            state[at],
            (next) => {
              state[at] = typeof next === 'function' ? next(state[at]) : next
            },
          ]
        },
        useRef(initial) {
          const at = stateIndex++
          if (!(at in refs)) refs[at] = { current: initial }
          return refs[at]
        },
        useMemo(factory) {
          return factory()
        },
        useCallback(factory) {
          return factory
        },
        useEffect: schedule,
        useLayoutEffect: schedule,
      },
      render(fn) {
        stateIndex = 0
        hookIndex = 0
        const tree = fn()
        return { tree, nodes: walk(tree) }
      },
    }
  }
  const hReact = createHarnessReact()
  const storage = makeMemoryStorage()
  const pv = createWorkspacePreview({
    h,
    React: hReact.api,
    storage,
    now: () => 5000,
    icons: {
      attachIcon: (node, entry) => attachCalls.push({ node, entry }),
      prefetchExeIcons: (entries) => prefetchCalls.push(entries),
    },
    onFileContextMenu: (event, file, workspace) =>
      menuCalls.push({ x: event.clientX, y: event.clientY, file, workspace }),
  })
  const ws = { id: 'w-m11', path: 'D:\\m11', title: 'M11' }
  const fxSnap = {
    info: { workspacePreview: true },
    settings: { ai: DEFAULT_SETTINGS.ai },
    wmFixture: {
      preview: {
        'w-m11': {
          revision: 1,
          filesReady: true,
          files: [
            { path: 'D:\\m11\\pic.png', name: 'pic.png', relativePath: 'pic.png', mtime: 300, size: 120 },
            { path: 'D:\\m11\\tool.exe', name: 'tool.exe', relativePath: 'tool.exe', mtime: 200, size: 4096 },
          ],
          sessions: [
            { id: 's1', title: 'S1', updatedAt: 500, status: { busy: false, pending: false } },
            { id: 's2', title: 'S2', updatedAt: 400, status: { busy: false, pending: false } },
            {
              id: 'sub1',
              title: 'Sub1',
              parentSessionId: 's1',
              origin: 'subagent',
              updatedAt: 450,
              status: { busy: false, pending: false },
            },
            {
              id: 'sub2',
              title: 'Sub2',
              parentSessionId: 's2',
              origin: 'subagent',
              updatedAt: 350,
              status: { busy: false, pending: false },
            },
          ],
        },
      },
    },
  }
  const renderM11 = (extra = {}) =>
    hReact.render(() =>
      pv.WorkspacePreview(
        Object.assign(
          { workspace: ws, snapshot: fxSnap, includeArchived: false, selectedSessionId: 's1', selectedSessionSeq: 1 },
          extra,
        ),
      ),
    )

  let rm = renderM11()
  check(
    'blank-click-setup-s1-selected',
    String(rm.nodes.find((n) => n.props['data-fm-wm-pv-session-id'] === 's1').props.className).includes('sel') &&
      rm.nodes.filter((n) => n.props['data-fm-wm-sub-item']).length === 1,
  )
  const track = rm.nodes.find((n) => n.props['data-fm-wm-preview-sessions'] === '1')
  track.props.onClick({ target: { closest: () => null } })
  rm = renderM11()
  check(
    'blank-click-deselects-session-and-subagent-filter',
    !rm.nodes.some((n) => n.props['data-fm-wm-pv-session-card'] === '1' && String(n.props.className).includes('sel')) &&
      rm.nodes.filter((n) => n.props['data-fm-wm-sub-item']).length === 2,
  )

  // Switch to files tab -> Grid icons + prefetchExeIcons + contextmenu
  rm.nodes.find((n) => n.props['data-fm-wm-preview-upper-tab'] === 'files').props.onClick()
  rm = renderM11()
  check('files-prefetch-exe-called', prefetchCalls.length === 1 && prefetchCalls[0].some((e) => e.name === 'tool.exe'))
  const gridIconNodes = rm.nodes.filter((n) => String(n.props.className || '').includes('fm-wm-pv-file-grid-icon'))
  for (const iconSpan of gridIconNodes) {
    const fakeDom = { dataset: {}, querySelector: () => null }
    iconSpan.props.ref(fakeDom)
  }
  check(
    'files-grid-uses-attachIcon',
    attachCalls.length === 2 && attachCalls[0].entry.path === 'D:\\m11\\pic.png' && attachCalls[0].entry.dir === false,
  )
  let prevented = false
  let stopped = false
  const gridFileItem = rm.nodes.find((n) => n.props['data-fm-wm-pv-file-path'] === 'D:\\m11\\pic.png')
  gridFileItem.props.onContextMenu({
    clientX: 120,
    clientY: 240,
    preventDefault: () => {
      prevented = true
    },
    stopPropagation: () => {
      stopped = true
    },
  })
  check(
    'files-grid-context-menu-fires',
    prevented &&
      stopped &&
      menuCalls.length === 1 &&
      menuCalls[0].file.path === 'D:\\m11\\pic.png' &&
      menuCalls[0].workspace.id === 'w-m11',
  )

  // Switch to List file view -> attachIcon + contextmenu
  attachCalls.length = 0
  menuCalls.length = 0
  rm.nodes.find((n) => n.props['data-fm-wm-preview-file-view'] === 'list').props.onClick()
  rm = renderM11()
  const listIconNodes = rm.nodes.filter((n) => String(n.props.className || '').includes('fm-wm-pv-file-icon-sm'))
  for (const iconSpan of listIconNodes) {
    iconSpan.props.ref({ dataset: {}, querySelector: () => null })
  }
  check('files-list-uses-attachIcon', attachCalls.length === 2)
  const listFileRow = rm.nodes.find((n) => n.props['data-fm-wm-pv-file-path'] === 'D:\\m11\\tool.exe')
  listFileRow.props.onContextMenu({ clientX: 50, clientY: 60, preventDefault: () => {}, stopPropagation: () => {} })
  check('files-list-context-menu-fires', menuCalls.length === 1 && menuCalls[0].file.path === 'D:\\m11\\tool.exe')

  // 11c. Context menu registration: "在文件视图显示"
  let menuPatch = null
  let selectedPath = []
  let showInFilesArgs = null
  let refreshCount = 0
  let rpcCalls = []
  const menus = createMenus({
    getState: () => ({ info: { ai: true, preview: true }, selection: selectedPath }),
    patch: (p) => {
      menuPatch = p
    },
    rpc: async (action, payload) => {
      rpcCalls.push({ action, payload })
      return { destination: 'D:\\m11\\renamed.png' }
    },
    t: (k) => k,
    setTip: () => {},
    describeError: String,
    baseName: (p) => String(p).split(/[\\/]/).pop(),
    dirName: (p) => String(p).replace(/[\\/][^\\/]+$/, ''),
    refreshPath: () => {},
    refreshHistoryState: () => {},
    selection: {
      ensureSelected: (p) => {
        if (!selectedPath.includes(p)) selectedPath = [p]
      },
      selectOnly: (p) => {
        selectedPath = [p]
      },
    },
    clipboard: { copySelection: () => {}, pasteInto: () => {} },
    mutations: { beginRename: () => {}, trashSelection: async () => {} },
    addAiReferences: () => {},
    focusWindowInput: () => {},
    showAiPanel: () => {},
    panelDefs: PANEL_DEFS,
    windowById: () => null,
    openWindow: () => {},
    navigateWindow: () => {},
    togglePreview: () => {},
    undoLast: () => {},
    redoLast: () => {},
    cycleWallpaper: () => {},
    showInFiles: (entry, wsObj) => {
      showInFilesArgs = { entry, wsObj }
    },
    onPreviewMutate: () => {
      refreshCount += 1
    },
  })
  const pvEntry = { path: 'D:\\m11\\pic.png', name: 'pic.png', dir: false, size: 120, mtime: 300 }
  const pvMenu = menus.entryMenuItems(pvEntry, { kind: 'workspace-preview', workspace: ws })
  check(
    'menus-preview-has-show-in-files-no-window-panel-items',
    pvMenu[0].id === 'open' &&
      pvMenu[1].id === 'show-in-files' &&
      pvMenu[1].label === '在文件视图显示' &&
      !pvMenu.some((item) => item.id === 'ask-ai' || item.id === 'open-preview'),
    pvMenu.map((x) => x.label || x.id),
  )
  pvMenu[1].onClick()
  check(
    'menus-show-in-files-callback',
    showInFilesArgs && showInFilesArgs.entry.path === 'D:\\m11\\pic.png' && showInFilesArgs.wsObj.id === 'w-m11',
  )
  pvMenu.find((x) => x.label === 'rename').onClick()
  check(
    'menus-preview-rename-opens-dialog',
    menuPatch && menuPatch.dialog && menuPatch.dialog.kind === 'input' && menuPatch.dialog.value === 'pic.png',
  )
  await menuPatch.dialog.onConfirm('renamed.png')
  await new Promise((r) => setTimeout(r, 0))
  check(
    'menus-preview-rename-calls-rpc-and-refresh',
    rpcCalls.length === 1 && rpcCalls[0].action === 'rename' && refreshCount === 1,
  )
  const deskMenu = menus.entryMenuItems(pvEntry, { kind: 'desktop' })
  check('menus-desktop-excludes-show-in-files', !deskMenu.some((item) => item.id === 'show-in-files'))

  // 11d. computePanelRatioWidths (1:1:2 + min clamping + multi-unit AI + partial panels)
  check(
    'ratio-1600-exact-1-1-2',
    JSON.stringify(
      computePanelRatioWidths(1600, { ai: 240, files: 120, preview: 120 }, { ai: 1, files: 1, preview: 2 }),
    ) === JSON.stringify({ ai: 398, files: 398, preview: 796 }),
  )
  check(
    'ratio-800-clamps-ai-min-240',
    JSON.stringify(
      computePanelRatioWidths(800, { ai: 240, files: 120, preview: 120 }, { ai: 1, files: 1, preview: 2 }),
    ) === JSON.stringify({ ai: 240, files: 184, preview: 368 }),
  )
  check(
    'ratio-1600-multi-ai-485',
    JSON.stringify(
      computePanelRatioWidths(1600, { ai: 485, files: 120, preview: 120 }, { ai: 1, files: 1, preview: 2 }),
    ) === JSON.stringify({ ai: 485, files: 369, preview: 738 }),
  )
  check(
    'ratio-partial-two-panels',
    JSON.stringify(
      computePanelRatioWidths(1004, { ai: 240, files: 120 }, { ai: 1, files: 1, preview: 2 }, ['ai', 'files']),
    ) === JSON.stringify({ ai: 500, files: 500, preview: 0 }),
  )
}

// ---------------------------------------------------------------------------
// 12. Session card double-click: AI-only centered full-height half-max-width
// ---------------------------------------------------------------------------
{
  const max1600 = maximizeBounds(1600, 900)
  const b1600 = centeredHalfWidthBounds(1600, 900, 240)
  check(
    'centered-half-width-1600x900',
    b1600.w === Math.round(max1600.w / 2) &&
      b1600.h === max1600.h &&
      b1600.y === max1600.y &&
      b1600.x === max1600.x + Math.round((max1600.w - b1600.w) / 2) &&
      b1600.x === 1600 - (b1600.x + b1600.w),
    b1600,
  )

  // Narrow canvas respects MIN_WIDTH = 320 and stays centered
  const bNarrow = centeredHalfWidthBounds(600, 500, 240)
  check(
    'centered-half-width-respects-min-320',
    bNarrow.w === 320 && bNarrow.h === 484 && bNarrow.y === 8 && bNarrow.x === 140,
    bNarrow,
  )

  // Custom minWidth floor (e.g. multiple concurrent AI units) is honored
  const bMulti = centeredHalfWidthBounds(1400, 800, 900)
  check(
    'centered-half-width-honors-custom-min',
    bMulti.w === 900 && bMulti.h === 784 && bMulti.y === 8 && bMulti.x === 250,
    bMulti,
  )

  // When minWidth exceeds max.w, x stays at INSET (never negative)
  const bOverflow = centeredHalfWidthBounds(500, 400, 600)
  check(
    'centered-half-width-overflow-clamps-x',
    bOverflow.w === 600 && bOverflow.x === 8 && bOverflow.y === 8 && bOverflow.h === 384,
    bOverflow,
  )

  // Panel runtime AI-only transition keeps panelState valid and AI filling bounds.w
  const mockState = {
    windows: [{ id: 'w1', kind: 'folder', path: 'D:\\ws', x: 88, y: 64, w: 760, h: 500, maximized: true }],
    panelState: emptyPanelState(),
  }
  const rt = createPanelRuntime({
    getState: () => mockState,
    patch: (next) => Object.assign(mockState, next),
  })
  rt.registerWindow(mockState.windows[0])
  rt.showPanel('w1', 'preview')
  rt.showPanel('w1', 'ai', { sessionId: 'session-abc' })
  rt.hidePanel('w1', 'files')
  rt.hidePanel('w1', 'preview')
  const bounds = centeredHalfWidthBounds(1600, 900, rt.minWindowWidth('w1'))
  mockState.windows[0] = Object.assign({}, mockState.windows[0], bounds, { maximized: false })
  rt.setPanelWidth('w1', 'ai', bounds.w)
  rt.applyWindowWidth('w1', bounds.w)
  const layout = rt.layoutOf('w1')
  const fitted = fitPanels(rt.stateWindow('w1'), bounds.w)
  const validation = validatePanelState(mockState.panelState)
  check(
    'ai-only-panel-runtime-layout-valid',
    JSON.stringify(layout.order) === JSON.stringify(['ai']) &&
      layout.widths.ai === bounds.w &&
      layout.widths.files === 0 &&
      layout.widths.preview === 0 &&
      fitted.overflow === 0 &&
      validation.ok === true,
    { layout, fitted, validation },
  )
}

// ---------------------------------------------------------------------------
// 15. Offscreen LED sprite cache (reuse, key invalidation, LRU & UI mount)
// ---------------------------------------------------------------------------
{
  check(
    'led-sprite-cache-defaults',
    LED_GLOW_DEFAULTS.blur === 11 && LED_GLOW_DEFAULTS.alpha === 1 && LED_SPRITE_STATES.length === 8,
  )

  const headlessCache = createLedSpriteCache({ doc: null })
  check('led-sprite-cache-headless-null', headlessCache.get({ theme: 'glass', width: 7, height: 14 }) === null)

  function makeMockCanvasDoc() {
    let createdCanvases = 0
    const shadowBlurs = []
    const shadowColors = []
    const doc = {
      createElement(tag) {
        if (tag !== 'canvas') return null
        createdCanvases += 1
        let curShadowBlur = 0
        let curShadowColor = 'transparent'
        return {
          width: 0,
          height: 0,
          getContext(kind) {
            if (kind !== '2d') return null
            return {
              fillStyle: '',
              strokeStyle: '',
              lineWidth: 1,
              globalAlpha: 1,
              get shadowBlur() {
                return curShadowBlur
              },
              set shadowBlur(v) {
                curShadowBlur = v
                if (v > 0) shadowBlurs.push(v)
              },
              get shadowColor() {
                return curShadowColor
              },
              set shadowColor(v) {
                curShadowColor = v
                if (v && v !== 'transparent') shadowColors.push(v)
              },
              shadowOffsetX: 0,
              shadowOffsetY: 0,
              save() {},
              restore() {},
              clearRect() {},
              beginPath() {},
              moveTo() {},
              lineTo() {},
              quadraticCurveTo() {},
              closePath() {},
              fill() {},
              stroke() {},
              createLinearGradient() {
                return { addColorStop() {} }
              },
            }
          },
          toDataURL() {
            return 'data:image/png;base64,MOCKSPRITE' + createdCanvases
          },
        }
      },
    }
    return { doc, getCreated: () => createdCanvases, shadowBlurs, shadowColors }
  }

  const mock = makeMockCanvasDoc()
  const cache = createLedSpriteCache({ doc: mock.doc, dpr: 2 })
  const s1 = cache.get({ theme: 'glass', width: 7, height: 14 })
  const s2 = cache.get({ theme: 'glass', width: 7, height: 14 })
  check(
    'led-sprite-cache-hit-reuse',
    Boolean(s1) &&
      s1 === s2 &&
      cache.stats().hits === 1 &&
      cache.stats().misses === 1 &&
      mock.getCreated() === 1 &&
      mock.shadowBlurs.every((v) => v === 22) &&
      mock.shadowColors.every((c) => c.endsWith(',1)')),
    { stats: cache.stats(), shadowBlurs: mock.shadowBlurs, shadowColors: mock.shadowColors },
  )

  const sDense = cache.get({ theme: 'glass', width: 10, height: 20 })
  const sSolid = cache.get({ theme: 'solid', width: 7, height: 14 })
  check(
    'led-sprite-cache-miss-on-size-or-theme',
    sDense !== s1 &&
      sSolid !== s1 &&
      sDense.key !== s1.key &&
      sSolid.key !== s1.key &&
      cache.stats().misses === 3 &&
      mock.getCreated() === 3,
  )

  const lruMock = makeMockCanvasDoc()
  const lruCache = createLedSpriteCache({ doc: lruMock.doc, dpr: 1, maxEntries: 4 })
  lruCache.get({ width: 6, height: 10 })
  lruCache.get({ width: 7, height: 12 })
  lruCache.get({ width: 8, height: 14 })
  lruCache.get({ width: 9, height: 16 })
  // Refresh 6x10 so 7x12 becomes oldest and gets evicted when 10x18 arrives.
  lruCache.get({ width: 6, height: 10 })
  lruCache.get({ width: 10, height: 18 })
  const beforeProbeMisses = lruCache.stats().misses
  lruCache.get({ width: 6, height: 10 })
  const hitsAfter6 = lruCache.stats().misses === beforeProbeMisses
  lruCache.get({ width: 7, height: 12 })
  const evicted7 = lruCache.stats().misses === beforeProbeMisses + 1
  check('led-sprite-cache-lru-eviction', lruCache.size() === 4 && hitsAfter6 && evicted7, {
    keySample: ledSpriteCacheKey({ width: 6, height: 10 }),
    stats: lruCache.stats(),
  })

  // WorkspacePreview mounts cached LED sprites when Canvas 2D is available
  const react = createFakeReact()
  const storage = makeMemoryStorage()
  const uiMock = makeMockCanvasDoc()
  const previewWithCache = createWorkspacePreview({
    h,
    React: react.api,
    storage,
    document: uiMock.doc,
    dpr: 1,
    now: () => 5000,
  })
  const cachedTree = previewWithCache.WorkspacePreview({
    workspace: { id: 'w1', path: 'D:\\ws', title: 'ws' },
    theme: 'glass',
    snapshot: {
      wmFixture: {
        preview: {
          w1: {
            revision: 1,
            filesReady: true,
            files: [],
            sessions: [
              { id: 'p1', title: '主会话', updatedAt: 4900, status: { busy: false } },
              {
                id: 'sub1',
                title: '子探针',
                parentSessionId: 'p1',
                subagent: true,
                updatedAt: 4950,
                status: { busy: true, pending: true },
              },
            ],
          },
        },
      },
    },
    includeArchived: false,
  })
  const cachedNodes = walk(cachedTree)
  const spriteNode = cachedNodes.find((n) => n.props && n.props['data-fm-wm-led-cached'] === '1')
  const socketNode = cachedNodes.find(
    (n) => n.props && typeof n.props.className === 'string' && n.props.className.includes('fm-wm-led-cached'),
  )
  check(
    'ui-workspace-preview-cached-led-sprites',
    Boolean(spriteNode) &&
      Boolean(socketNode) &&
      String(spriteNode.props.style.backgroundImage).includes('data:image/png;base64,'),
  )
}

// ---------------------------------------------------------------------------
// 13. Preview speed optimizations: priority lane, list dedupe, seed, LRU & windowing
// ---------------------------------------------------------------------------
{
  // 13a. Host interactive lane preemption, skipped firstEvents/leaf-subagent projections,
  // 300ms list() dedupe, and rapid workspace-switch queue cancellation
  const calls = { list: 0, events: [], firstEvents: [], projections: [], state: [] }
  const items = []
  for (let i = 1; i <= 12; i += 1) {
    items.push({
      sessionId: `bg-${i}`,
      cwd: 'D:\\bg',
      running: false,
      updatedAt: 1000 + i,
      projections: {
        asOfSeq: 2,
        values: { title: `BG ${i}`, sessionListMetadata: { blank: false, lastPromptAt: 1000 + i } },
      },
    })
  }
  for (let i = 1; i <= 8; i += 1) {
    items.push({
      sessionId: `fast-p${i}`,
      cwd: 'D:\\fast',
      running: i === 1,
      updatedAt: 5000 + i,
      projections: {
        asOfSeq: 2,
        values: { title: `Fast P${i}`, sessionListMetadata: { blank: false, lastPromptAt: 5000 + i } },
      },
    })
  }
  for (let i = 1; i <= 3; i += 1) {
    items.push({
      sessionId: `fast-sub${i}`,
      cwd: 'D:\\fast',
      parentSessionId: 'fast-p1',
      origin: 'subagent',
      running: i === 1,
      updatedAt: 5100 + i,
      projections: { asOfSeq: 2, values: { title: `Fast Sub${i}` } },
    })
  }
  for (let i = 1; i <= 10; i += 1) {
    items.push({
      sessionId: `sw-a-${i}`,
      cwd: 'D:\\sw-a',
      running: false,
      updatedAt: 3000 + i,
      projections: {
        asOfSeq: 2,
        values: { title: `SwA ${i}`, sessionListMetadata: { blank: false, lastPromptAt: 3000 + i } },
      },
    })
  }
  items.push({
    sessionId: 'sw-b-1',
    cwd: 'D:\\sw-b',
    running: false,
    updatedAt: 4000,
    projections: { asOfSeq: 2, values: { title: 'SwB 1', sessionListMetadata: { blank: false, lastPromptAt: 4000 } } },
  })

  const slowDelay = (ms) => new Promise((r) => setTimeout(r, ms))
  const fastController = {
    async list() {
      calls.list += 1
      return { items }
    },
    async events(req) {
      const sid = req.address && (req.address.kind === 'subagent' ? req.address.childSessionId : req.address.sessionId)
      if (req.throughSeq !== undefined) {
        calls.firstEvents.push(sid)
      } else {
        calls.events.push(sid)
      }
      if (String(sid).startsWith('bg-')) {
        await slowDelay(120)
      } else if (String(sid).startsWith('sw-a-')) {
        await slowDelay(60)
      }
      return {
        cursor: 2,
        records: [
          {
            type: 'event',
            event: {
              type: 'user/message',
              seq: 1,
              time: 100,
              data: { source: { kind: 'user' }, content: [{ type: 'text', text: `问 ${sid}` }] },
            },
          },
          {
            type: 'event',
            event: {
              type: 'assistant/message',
              seq: 2,
              time: 200,
              data: { message: { role: 'assistant', content: [{ type: 'text', text: `答 ${sid}` }] } },
            },
          },
        ],
      }
    },
    async projections({ sessionId }) {
      calls.projections.push(sessionId)
      if (String(sessionId).startsWith('bg-')) {
        await slowDelay(120)
      } else if (String(sessionId).startsWith('sw-a-')) {
        await slowDelay(60)
      }
      return { asOfSeq: 2, values: { sessionStats: { turns: 1, llmMs: 100, steps: 1 } } }
    },
    async state({ sessionId }) {
      calls.state.push(sessionId)
      return { running: sessionId === 'fast-p1' || sessionId === 'fast-sub1', pendingInput: [], queue: [] }
    },
  }

  const fastService = createWorkspaceMetricsService({
    sessionController: () => fastController,
    workspaceViews: () => [
      {
        id: 'w-bg',
        path: 'D:\\bg',
        title: 'BG',
        sessionIds: items.filter((x) => x.cwd === 'D:\\bg').map((x) => x.sessionId),
      },
      {
        id: 'w-fast',
        path: 'D:\\fast',
        title: 'Fast',
        sessionIds: ['fast-p1', 'fast-p2', 'fast-p3', 'fast-p4', 'fast-p5', 'fast-p6', 'fast-p7', 'fast-p8'],
      },
      {
        id: 'w-sw-a',
        path: 'D:\\sw-a',
        title: 'SwA',
        sessionIds: items.filter((x) => x.cwd === 'D:\\sw-a').map((x) => x.sessionId),
      },
      { id: 'w-sw-b', path: 'D:\\sw-b', title: 'SwB', sessionIds: ['sw-b-1'] },
    ],
    listTtlMs: 300,
    fileIndex: {
      async get() {
        return { ready: true, fileCount: 0, files: [], lastMtime: 0, scannedAt: 1 }
      },
      peek: () => null,
      invalidate() {},
      dispose() {},
    },
  })

  // Saturate background lane with slow w-bg summary(), then preempt via preview({ stage: 'fast' })
  const bgPromise = fastService.summary({ ids: ['w-bg'] })
  await slowDelay(10)
  const t0 = Date.now()
  const fastFirst = await fastService.preview({ workspaceId: 'w-fast', stage: 'fast' })
  const fastElapsed = Date.now() - t0
  check('service-preview-fast-preempts-background', fastElapsed < 150, { fastElapsed })
  check(
    'service-preview-fast-hydrates-top6-and-subagent-tree',
    fastFirst.sessions.length === 11 &&
      fastFirst.hydrationPending === true &&
      fastFirst.sessions.find((s) => s.id === 'fast-p8').hydrated === true &&
      fastFirst.sessions.find((s) => s.id === 'fast-p1').hydrated === true &&
      fastFirst.sessions.find((s) => s.id === 'fast-sub1').hydrated === true,
  )
  check(
    'service-preview-skips-first-events-and-leaf-subagent-projections',
    !calls.firstEvents.some((id) => id.startsWith('fast-')) &&
      !calls.projections.includes('fast-sub1') &&
      !calls.projections.includes('fast-sub2') &&
      !calls.projections.includes('fast-sub3'),
  )

  // Concurrent briefingContext reuses 300ms list cache without extra list() IPC
  const listBeforeBriefing = calls.list
  await fastService.briefingContext('w-fast')
  check('service-preview-and-briefing-reuse-300ms-list', calls.list === listBeforeBriefing)

  // invalidateSessions immediately clears list cache
  fastService.invalidateSessions()
  await fastService.idle()
  await bgPromise
  const fastFull = await fastService.preview({
    workspaceId: 'w-fast',
    stage: 'full',
    sinceRevision: fastFirst.revision,
  })
  check('service-invalidate-reloads-list', calls.list === listBeforeBriefing + 1)
  check(
    'service-preview-followup-completes-hydration',
    fastFull.unchanged === false &&
      fastFull.hydrationPending === false &&
      fastFull.sessions.every((s) => s.hydrated === true),
  )

  // Rapid workspace switch cancels queued unstarted tasks for old workspace
  const swAPromise = fastService.preview({ workspaceId: 'w-sw-a', stage: 'full', budgetMs: 5 })
  await slowDelay(5)
  const swB = await fastService.preview({ workspaceId: 'w-sw-b', stage: 'fast' })
  await swAPromise
  await fastService.idle()
  const swAEventsCount = calls.events.filter((id) => id.startsWith('sw-a-')).length
  check(
    'service-preview-switch-cancels-queued-old-workspace-tasks',
    swB.sessions.some((s) => s.id === 'sw-b-1' && s.hydrated === true) && swAEventsCount < 10,
    { swAEventsCount },
  )
  fastService.dispose()

  // 13b. Client seedPreviewFromSnapshot + hydrating card model + computeHorizontalCardWindow
  const seedSnap = {
    archivedIds: ['s-arch'],
    pinnedIds: ['s2'],
    workspaces: [{ id: 'w-seed', path: 'D:\\seed', sessionIds: ['s1', 's2', 's-arch'] }],
    sessions: [
      { sessionId: 's1', cwd: 'D:\\seed', title: 'S1', updatedAt: 300, running: false, blank: false },
      { sessionId: 's2', cwd: 'D:\\seed', title: 'S2', updatedAt: 100, running: false, blank: false },
      { sessionId: 's-arch', cwd: 'D:\\seed', title: 'Arch', updatedAt: 400, running: false, blank: false },
      {
        sessionId: 'sub-1',
        cwd: 'D:\\seed',
        parentSessionId: 's1',
        origin: 'subagent',
        title: 'Sub1',
        updatedAt: 250,
        running: true,
        blank: false,
      },
      { sessionId: 'other-ws', cwd: 'D:\\other', title: 'Other', updatedAt: 999, running: false, blank: false },
    ],
  }
  const seeded = seedPreviewFromSnapshot({
    workspace: { id: 'w-seed', path: 'D:\\seed', title: 'Seed' },
    snapshot: seedSnap,
    includeArchived: false,
  })
  check(
    'client-seed-preview-from-snapshot',
    Boolean(seeded) &&
      seeded.status === 'seed' &&
      seeded.sessions.length === 3 &&
      !seeded.sessions.some((s) => s.id === 's-arch' || s.id === 'other-ws') &&
      seeded.sessions.find((s) => s.id === 's1').hydrated === false &&
      seeded.sessions.find((s) => s.id === 's1').subagentCount === 1,
  )
  const hydratingCard = previewSessionCardModel({ id: 's1', title: 'S1', hydrated: false, status: { busy: false } })
  check(
    'client-hydrating-card-placeholders',
    hydratingCard.userText === CARD_USER_HYDRATING && hydratingCard.assistantText === CARD_AI_HYDRATING,
  )

  const noWin = computeHorizontalCardWindow({ count: 8, scrollLeft: 0, viewportWidth: 500 })
  check('client-horizontal-window-under-threshold-disabled', noWin.windowed === false && noWin.endIndex === 8)

  const stride = PREVIEW_CARD_WIDTH + PREVIEW_CARD_GAP
  const winMid = computeHorizontalCardWindow({ count: 20, scrollLeft: 5 * stride, viewportWidth: 600, overscan: 2 })
  const renderedWidth =
    (winMid.endIndex - winMid.startIndex) * PREVIEW_CARD_WIDTH +
    (winMid.endIndex - winMid.startIndex - 1) * PREVIEW_CARD_GAP
  const totalWithSpacers =
    (winMid.leadingPx > 0 ? winMid.leadingPx + PREVIEW_CARD_GAP : 0) +
    renderedWidth +
    (winMid.trailingPx > 0 ? PREVIEW_CARD_GAP + winMid.trailingPx : 0)
  check(
    'client-horizontal-window-exact-scroll-width',
    winMid.windowed === true &&
      winMid.startIndex === 3 &&
      winMid.endIndex === 10 &&
      totalWithSpacers === 20 * PREVIEW_CARD_WIDTH + 19 * PREVIEW_CARD_GAP,
    { winMid, totalWithSpacers },
  )

  // 13c. Client WorkspacePreview multi-workspace LRU cache + 0ms seed + 180ms progressive follow-up
  const origDoc = globalThis.document
  globalThis.document = { hidden: false, addEventListener() {}, removeEventListener() {} }
  try {
    function makeAsyncEffectReact() {
      let stateIndex = 0
      let hookIndex = 0
      const state = []
      const refs = []
      const effectRecords = []
      let pendingEffects = []
      const depsEqual = (a, b) =>
        Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => Object.is(x, b[i]))
      const scheduleEffect = (fn, deps) => {
        const slot = hookIndex++
        const prev = effectRecords[slot]
        if (!prev || deps === undefined || !depsEqual(prev.deps, deps)) {
          pendingEffects.push({ slot, fn, deps })
        }
      }
      return {
        api: {
          useState(initial) {
            const at = stateIndex++
            if (!(at in state)) state[at] = typeof initial === 'function' ? initial() : initial
            return [
              state[at],
              (next) => {
                state[at] = typeof next === 'function' ? next(state[at]) : next
              },
            ]
          },
          useRef(initial) {
            const at = stateIndex++
            if (!(at in refs)) refs[at] = { current: initial }
            return refs[at]
          },
          useMemo(factory) {
            return factory()
          },
          useCallback(factory) {
            return factory
          },
          useEffect: scheduleEffect,
          useLayoutEffect: scheduleEffect,
        },
        render(renderFn) {
          let lastTree = null
          for (let pass = 0; pass < 4; pass += 1) {
            stateIndex = 0
            hookIndex = 0
            pendingEffects = []
            lastTree = renderFn()
            if (pendingEffects.length === 0) break
            const toRun = pendingEffects.slice()
            pendingEffects = []
            for (const item of toRun) {
              const prev = effectRecords[item.slot]
              if (prev && typeof prev.cleanup === 'function') prev.cleanup()
              const cleanup = item.fn()
              effectRecords[item.slot] = { deps: item.deps, cleanup: typeof cleanup === 'function' ? cleanup : null }
            }
          }
          return lastTree
        },
        dispose() {
          for (const rec of effectRecords) {
            if (rec && typeof rec.cleanup === 'function') rec.cleanup()
          }
        },
      }
    }

    const rpcCalls = []
    const effectReact = makeAsyncEffectReact()
    const storage = makeMemoryStorage()
    const pvComp = createWorkspacePreview({
      h,
      React: effectReact.api,
      storage,
      now: () => 10000,
      rpc: async (action, payload) => {
        rpcCalls.push({ action, payload })
        if (payload.workspaceId === 'w-lru-1' && payload.stage === 'fast') {
          return {
            revision: 1,
            unchanged: false,
            hydrationPending: true,
            filesReady: true,
            files: [],
            sessions: [
              {
                id: 'p1',
                title: 'P1',
                updatedAt: 500,
                hydrated: true,
                latestUserText: 'U1',
                latestAssistantText: 'A1',
                status: { busy: false },
              },
              { id: 'p2', title: 'P2', updatedAt: 400, hydrated: false, status: { busy: false } },
            ],
          }
        }
        return {
          revision: 2,
          unchanged: false,
          hydrationPending: false,
          filesReady: true,
          files: [],
          sessions: [
            {
              id: 'p1',
              title: 'P1',
              updatedAt: 500,
              hydrated: true,
              latestUserText: 'U1',
              latestAssistantText: 'A1',
              status: { busy: false },
            },
            {
              id: 'p2',
              title: 'P2',
              updatedAt: 400,
              hydrated: true,
              latestUserText: 'U2',
              latestAssistantText: 'A2',
              status: { busy: false },
            },
          ],
        }
      },
    })

    const snap1 = {
      info: { workspacePreview: true },
      settings: { ai: DEFAULT_SETTINGS.ai },
      workspaces: [
        { id: 'w-lru-1', path: 'D:\\lru1', sessionIds: ['p1', 'p2'] },
        { id: 'w-lru-2', path: 'D:\\lru2', sessionIds: ['q1'] },
      ],
      sessions: [
        { sessionId: 'p1', cwd: 'D:\\lru1', title: 'P1', updatedAt: 500, blank: false },
        { sessionId: 'p2', cwd: 'D:\\lru1', title: 'P2', updatedAt: 400, blank: false },
        { sessionId: 'q1', cwd: 'D:\\lru2', title: 'Q1', updatedAt: 600, blank: false },
      ],
    }

    // Initial render shows optimistic seed (0ms) before RPC resolves
    let tree = effectReact.render(() =>
      pvComp.WorkspacePreview({
        workspace: { id: 'w-lru-1', path: 'D:\\lru1', title: 'LRU1' },
        snapshot: snap1,
        includeArchived: false,
      }),
    )
    check(
      'client-cold-render-uses-optimistic-seed',
      walk(tree).filter((n) => n.props['data-fm-wm-pv-session-card'] === '1').length === 2 &&
        textOf(tree).includes(CARD_AI_HYDRATING),
    )
    await slowDelay(20)
    tree = effectReact.render(() =>
      pvComp.WorkspacePreview({
        workspace: { id: 'w-lru-1', path: 'D:\\lru1', title: 'LRU1' },
        snapshot: snap1,
        includeArchived: false,
      }),
    )
    check(
      'client-fast-stage-renders-p1-and-triggers-180ms-followup',
      textOf(tree).includes('A1') && rpcCalls[0].payload.stage === 'fast',
    )
    await slowDelay(230)
    tree = effectReact.render(() =>
      pvComp.WorkspacePreview({
        workspace: { id: 'w-lru-1', path: 'D:\\lru1', title: 'LRU1' },
        snapshot: snap1,
        includeArchived: false,
      }),
    )
    check(
      'client-180ms-followup-completes-p2',
      textOf(tree).includes('A2') &&
        rpcCalls.some((c) => c.payload.workspaceId === 'w-lru-1' && c.payload.sinceRevision === 1),
    )

    // Switch to w-lru-2 then immediately back to w-lru-1 -> 0ms cached render of A2!
    effectReact.render(() =>
      pvComp.WorkspacePreview({
        workspace: { id: 'w-lru-2', path: 'D:\\lru2', title: 'LRU2' },
        snapshot: snap1,
        includeArchived: false,
      }),
    )
    await slowDelay(20)
    const backTree = effectReact.render(() =>
      pvComp.WorkspacePreview({
        workspace: { id: 'w-lru-1', path: 'D:\\lru1', title: 'LRU1' },
        snapshot: snap1,
        includeArchived: false,
      }),
    )
    check(
      'client-lru-cache-instant-hit-on-return',
      textOf(backTree).includes('A2') && !textOf(backTree).includes(CARD_AI_HYDRATING),
    )
    effectReact.dispose()
  } finally {
    globalThis.document = origDoc
  }
}

console.log(`ALL PASS (${passed} checks)`)

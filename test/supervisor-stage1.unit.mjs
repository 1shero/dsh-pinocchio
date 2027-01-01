/**
 * M9.5-S1 AI Supervisor Panel unit & component contract suite (Node only).
 * Covers:
 *   1. Host `extractRecentParentTurns` (3-turn cap across parent sessions & single-session scope)
 *   2. Host `extractSubagentProgressContext` (opening prompt + 20 tail events + live snippet)
 *   3. Host `createSupervisorBriefingService` (Flash model, cache/briefing/ disk persistence,
 *      20s auto cooldown, manual force bypass, error recovery, log redaction, dispose)
 *   4. Host `workspaceMetricsService.briefingContext` & `pendingSessions`
 *   5. Client `workspace-supervisor-state.js` & `workspace-supervisor-model.js`
 *   6. Client `SupervisorPanel` (tabs, amber alert banner, briefing view, subagent 3-line
 *      diagnosis, pending inbox with real `NativePendingCard` explicit approval & question)
 */
import { strict as assert } from 'node:assert'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const tempRoot = path.join(os.tmpdir(), 'fm-supervisor-s1-' + process.pid + '-' + Date.now())
await fsp.rm(tempRoot, { recursive: true, force: true })
await fsp.mkdir(tempRoot, { recursive: true })
process.env.FM_CACHE_DIR = tempRoot

const cache = await import('../lib/cache.js')
const {
  BRIEFING_COOLDOWN_MS,
  createSupervisorBriefingService,
  extractRecentParentTurns,
  extractSubagentProgressContext,
  subagentProgressSlotKey,
  workspaceBriefingSlotKey,
} = await import('../lib/supervisor-briefing.js')
const { createWorkspaceMetricsService } = await import('../lib/workspace-metrics-service.js')
const {
  DEFAULT_SUPERVISOR_UI,
  SUPERVISOR_TABS,
  SUPERVISOR_UI_KEY,
  loadSupervisorUi,
  sanitizeSupervisorUi,
  saveSupervisorUi,
} = await import('../src/supervisor/workspace-supervisor-state.js')
const {
  countPendingByKind,
  filterBriefingSubagents,
  formatWaitingDuration,
  mergePendingInboxItems,
  parseBriefingSections,
  shouldAutoRequestBriefing,
} = await import('../src/supervisor/workspace-supervisor-model.js')
const { createSupervisorPanel } = await import('../src/supervisor/workspace-supervisor-panel.js')
const { DESKTOP_CSS } = await import('../src/ui/styles.js')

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
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
  }
}

const h = (type, props, ...children) => ({
  type,
  props: props || {},
  children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false),
})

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

function depsEqual(prev, next) {
  if (prev === next) return true
  if (!Array.isArray(prev) || !Array.isArray(next) || prev.length !== next.length) return false
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return false
  }
  return true
}

function createMountedRuntime(renderElement) {
  const states = new Map()
  const refs = new Map()
  const memos = new Map()
  const effects = new Map()
  const pendingEffects = []
  let instance = 'root'
  let cursor = 0
  let dirty = false
  let tree = null

  const api = {
    useState(initial) {
      const key = instance + '#' + cursor++
      if (!states.has(key)) states.set(key, typeof initial === 'function' ? initial() : initial)
      return [
        states.get(key),
        (next) => {
          const prev = states.get(key)
          const value = typeof next === 'function' ? next(prev) : next
          if (Object.is(prev, value)) return
          states.set(key, value)
          dirty = true
        },
      ]
    },
    useRef(initial) {
      const key = instance + '#' + cursor++
      if (!refs.has(key)) refs.set(key, { current: initial })
      return refs.get(key)
    },
    useMemo(factory, deps) {
      const key = instance + '#' + cursor++
      const prev = memos.get(key)
      if (prev && deps && depsEqual(prev.deps, deps)) return prev.value
      const value = factory()
      memos.set(key, { deps, value })
      return value
    },
    useCallback(fn, deps) {
      const key = instance + '#' + cursor++
      const prev = memos.get(key)
      if (prev && deps && depsEqual(prev.deps, deps)) return prev.value
      memos.set(key, { deps, value: fn })
      return fn
    },
    useEffect(effect, deps) {
      const key = instance + '#' + cursor++
      const prev = effects.get(key)
      if (!prev || !deps || !depsEqual(prev.deps, deps)) {
        pendingEffects.push({ key, effect, deps })
      }
    },
  }

  function instantiate(node, pathKey) {
    if (node === null || node === undefined || node === false) return null
    if (Array.isArray(node)) {
      return node.map((child, idx) => instantiate(child, pathKey + '.' + idx)).filter((c) => c !== null)
    }
    if (typeof node !== 'object') return node
    if (typeof node.type === 'function') {
      const compPath = pathKey + ':' + (node.props && node.props.key ? String(node.props.key) : 'c')
      instance = compPath
      cursor = 0
      const rendered = node.type(node.props)
      return instantiate(rendered, compPath)
    }
    return {
      type: node.type,
      props: node.props,
      children: (node.children || [])
        .map((child, idx) => instantiate(child, pathKey + '.' + idx))
        .filter((c) => c !== null),
    }
  }

  let currentElement = renderElement
  function renderOnce(nextElement = currentElement) {
    currentElement = nextElement
    dirty = false
    pendingEffects.length = 0
    tree = instantiate(currentElement, 'root')
    const queue = pendingEffects.splice(0)
    for (const item of queue) {
      const prev = effects.get(item.key)
      if (prev && typeof prev.cleanup === 'function') prev.cleanup()
      const cleanup = item.effect()
      effects.set(item.key, { deps: item.deps, cleanup: typeof cleanup === 'function' ? cleanup : null })
    }
    return tree
  }

  async function flush(nextElement = currentElement) {
    renderOnce(nextElement)
    for (let round = 0; round < 10; round += 1) {
      await Promise.resolve()
      await new Promise((resolve) => setTimeout(resolve, 0))
      if (!dirty) break
      renderOnce(currentElement)
    }
    return tree
  }

  function unmount() {
    for (const entry of effects.values()) {
      if (entry && typeof entry.cleanup === 'function') entry.cleanup()
    }
    effects.clear()
  }

  return {
    api,
    renderOnce,
    flush,
    unmount,
    get tree() {
      return tree
    },
  }
}

try {
  // 1. Host pure extraction: extractRecentParentTurns (3-turn cap, ignores subagent/reasoning/tool)
  {
    const pages = [
      {
        sessionId: 'p1',
        title: '主会话 A',
        updatedAt: 5000,
        records: [
          {
            seq: 1,
            time: 1000,
            type: 'user/message',
            data: { source: { kind: 'user' }, content: [{ type: 'text', text: '第1轮指令' }] },
          },
          {
            seq: 2,
            time: 1100,
            type: 'assistant/message',
            data: {
              message: {
                role: 'assistant',
                content: [
                  { type: 'reasoning', text: '内部思考应跳过' },
                  { type: 'tool-call', name: 'read_file' },
                  { type: 'text', text: '第1轮答复' },
                ],
              },
            },
          },
          {
            seq: 3,
            time: 2000,
            type: 'user/message',
            data: { source: { kind: 'system' }, content: [{ type: 'text', text: '系统注入应跳过' }] },
          },
          {
            seq: 4,
            time: 3000,
            type: 'user/message',
            data: { source: { kind: 'user' }, content: [{ type: 'text', text: '第2轮指令' }] },
          },
          {
            seq: 5,
            time: 3100,
            type: 'assistant/message',
            data: { message: { content: [{ type: 'text', text: '第2轮答复' }] } },
          },
        ],
      },
      {
        sessionId: 'p2',
        title: '主会话 B',
        updatedAt: 6000,
        records: [
          {
            seq: 1,
            time: 2500,
            type: 'user/message',
            data: { source: { kind: 'user' }, content: [{ type: 'text', text: '跨会话第3新指令' }] },
          },
          {
            seq: 2,
            time: 2600,
            type: 'assistant/message',
            data: { message: { content: [{ type: 'text', text: '跨会话第3新答复' }] } },
          },
          {
            seq: 3,
            time: 4000,
            type: 'user/message',
            data: { source: { kind: 'user' }, content: [{ type: 'text', text: '最新第4轮指令' }] },
          },
          {
            seq: 4,
            time: 4100,
            type: 'assistant/message',
            data: { message: { content: [{ type: 'text', text: '最新第4轮答复' }] } },
          },
        ],
      },
    ]

    const extracted = extractRecentParentTurns(pages)
    check('extract-turns-caps-at-3', extracted.turnCount === 3, extracted.turnCount)
    check(
      'extract-turns-chronological-order',
      extracted.turns.map((t) => t.userText).join('|') === '跨会话第3新指令|第2轮指令|最新第4轮指令',
      extracted.turns,
    )
    check(
      'extract-turns-skips-reasoning-and-system',
      !extracted.promptInput.includes('内部思考应跳过') && !extracted.promptInput.includes('系统注入应跳过'),
    )
    check('extract-turns-has-hash', typeof extracted.contentHash === 'string' && extracted.contentHash.length === 40)
  }

  // 2. Host pure extraction: extractSubagentProgressContext
  {
    const firstRecords = [
      {
        seq: 1,
        type: 'user/message',
        data: { source: { kind: 'subagent' }, content: [{ type: 'text', text: '排查 cache/summary 的落盘权限问题' }] },
      },
    ]
    const latestRecords = []
    for (let i = 2; i <= 30; i += 1) {
      latestRecords.push({
        seq: i,
        type: i % 2 === 0 ? 'tool/call' : 'tool/result',
        data:
          i % 2 === 0
            ? { name: 'read_file', arguments: { path: `file-${i}.js` } }
            : { message: { isError: i === 29, content: [{ type: 'text', text: `res-${i}` }] } },
      })
    }
    latestRecords.push({
      seq: 31,
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: '已定位权限错误在 cache.js 第 40 行' }] } },
    })

    const ctx = extractSubagentProgressContext(
      firstRecords,
      latestRecords,
      {
        text: '正在写入修复补丁...',
        process: [{ kind: 'tool', label: 'edit_file', detail: 'lib/cache.js' }],
        updatedAt: 12000,
      },
      { sessionId: 'sub-1', subagentLabel: '权限排查员', running: true, error: true },
    )
    check('subagent-ctx-opening-prompt', ctx.taskPrompt.includes('排查 cache/summary'))
    check('subagent-ctx-caps-tail-at-20', ctx.tailLines.length === 20, ctx.tailLines.length)
    check(
      'subagent-ctx-includes-live',
      ctx.liveSnippet.includes('正在写入修复补丁') && ctx.liveSnippet.includes('edit_file'),
    )
    check('subagent-ctx-seq', ctx.latestSeq === 31, ctx.latestSeq)
  }

  // 3. Host createSupervisorBriefingService: Flash model, disk cache, 20s cooldown, manual force, redaction
  {
    let clock = 100000
    const logs = []
    const llmRequests = []
    const eventPages = {
      'p-1': {
        records: [
          {
            seq: 1,
            time: 9000,
            type: 'user/message',
            data: { source: { kind: 'user' }, content: [{ type: 'text', text: '实现总管简报' }] },
          },
          {
            seq: 2,
            time: 9500,
            type: 'assistant/message',
            data: { message: { content: [{ type: 'text', text: '已完成后端服务和缓存落盘' }] } },
          },
        ],
      },
      'sub-1': {
        records: [
          {
            seq: 1,
            time: 9100,
            type: 'user/message',
            data: { source: { kind: 'user' }, content: [{ type: 'text', text: '测试子智能体进度诊断' }] },
          },
          { seq: 2, time: 9200, type: 'tool/call', data: { name: 'run_test', arguments: { file: 'a.mjs' } } },
        ],
      },
    }
    let currentSeq = 2
    const contextState = {
      workspace: { id: 'w-1', path: 'D:\\proj', title: 'proj' },
      focusedSessionId: null,
      parentSessions: [{ sessionId: 'p-1', title: '主会话', updatedAt: 9500, asOfSeq: currentSeq }],
      subagents: [
        {
          sessionId: 'sub-1',
          title: '测试员',
          subagentLabel: '单测子智能体',
          subagentName: 'tester',
          parentSessionId: 'p-1',
          parentTitle: '主会话',
          rootSessionId: 'p-1',
          depth: 1,
          running: true,
          pending: false,
          error: false,
          updatedAt: 9200,
          asOfSeq: 2,
          live: null,
        },
      ],
    }

    const service = createSupervisorBriefingService({
      now: () => clock,
      cooldownMs: BRIEFING_COOLDOWN_MS,
      onLog: (entry) => logs.push(entry),
      resolveBriefingContext: async (wsId) =>
        wsId === 'w-1'
          ? Object.assign({}, contextState, {
              parentSessions: contextState.parentSessions.map((p) => Object.assign({}, p, { asOfSeq: currentSeq })),
            })
          : null,
      modelController: () => ({
        async catalog() {
          return {
            default: { provider: 'deepseek', model: 'deepseek-chat' },
            groups: [
              {
                id: 'deepseek',
                models: [{ id: 'deepseek-flash', name: 'DeepSeek Flash', reasoning: { efforts: ['low', 'high'] } }],
              },
            ],
          }
        },
      }),
      sessionController: () => ({
        async events(req) {
          const sid = req && req.address && req.address.sessionId
          return eventPages[sid] || { records: [] }
        },
      }),
      llm: () => ({
        async stream(req) {
          llmRequests.push(req)
          return (async function* () {
            if (req.messages[0].content[0].text.includes('子智能体')) {
              yield {
                type: 'text-delta',
                delta: '🎯 任务目标：跑通单测\n✅ 已完成步骤：调用 run_test\n⏳ 当前动作与卡点：等待结果',
              }
            } else {
              yield {
                type: 'text-delta',
                delta: '【近期主线】开发总管简报\n\n【已达成】完成后端与缓存\n\n【待继续】验证前端界面',
              }
            }
          })()
        },
      }),
    })

    await service.start()
    const initial = await service.getState({ workspaceId: 'w-1' })
    check('briefing-initial-idle', initial.briefing.status === 'idle' && initial.subagents.length === 1)

    const queuedWs = await service.requestBriefing({ kind: 'workspace', workspaceId: 'w-1', mode: 'auto' })
    check('briefing-queues-auto', queuedWs.status === 'queued')
    await service.idle()

    check(
      'briefing-picked-flash-low',
      llmRequests.length === 1 && llmRequests[0].model === 'deepseek-flash' && llmRequests[0].reasoningEffort === 'low',
    )

    const afterWs = await service.getState({ workspaceId: 'w-1' })
    check(
      'briefing-ready-after-idle',
      afterWs.briefing.status === 'ready' && afterWs.briefing.text.includes('【近期主线】'),
    )

    // Disk cache persistence check
    const diskRecord = await cache.readBriefing(workspaceBriefingSlotKey('w-1', null))
    check('briefing-persisted-to-disk', Boolean(diskRecord) && diskRecord.text.includes('【近期主线】'))

    // Content changed within 20s cooldown -> auto throttled, manual force bypasses
    clock += 5000
    currentSeq = 3
    eventPages['p-1'].records.push({
      seq: 3,
      time: 9800,
      type: 'user/message',
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: '追加一轮' }] },
    })
    const staleState = await service.getState({ workspaceId: 'w-1' })
    check(
      'briefing-marks-stale-and-cooldown',
      staleState.briefing.stale === true && staleState.briefing.cooldownRemainingMs === 15000,
    )

    const throttled = await service.requestBriefing({ kind: 'workspace', workspaceId: 'w-1', mode: 'auto' })
    check('briefing-auto-throttled-under-20s', throttled.throttled === true && llmRequests.length === 1)

    const manualBypass = await service.requestBriefing({
      kind: 'workspace',
      workspaceId: 'w-1',
      mode: 'manual',
      force: true,
    })
    check('briefing-manual-bypasses-cooldown', manualBypass.status === 'queued')
    await service.idle()
    check('briefing-llm-ran-second-time', llmRequests.length === 2)

    // Subagent progress request
    const subReq = await service.requestBriefing({
      kind: 'subagent',
      workspaceId: 'w-1',
      subagentId: 'sub-1',
      mode: 'manual',
      force: true,
    })
    check('subagent-briefing-queued', subReq.status === 'queued')
    await service.idle()
    const afterSub = await service.getState({ workspaceId: 'w-1' })
    check(
      'subagent-briefing-ready',
      afterSub.subagents[0].progress.status === 'ready' && afterSub.subagents[0].progress.text.includes('🎯 任务目标'),
    )
    const diskSub = await cache.readBriefing(subagentProgressSlotKey('w-1', 'sub-1'))
    check('subagent-persisted-to-disk', Boolean(diskSub) && diskSub.subagentId === 'sub-1')

    // Redaction check: logs never include prompt/message text
    const serializedLogs = JSON.stringify(logs)
    check(
      'briefing-logs-redacted',
      logs.length === 3 && !serializedLogs.includes('实现总管简报') && !serializedLogs.includes('【近期主线】'),
    )

    service.dispose()
  }

  // 4. Host workspaceMetricsService.briefingContext & pendingSessions
  {
    const metricsService = createWorkspaceMetricsService({
      workspaceViews: () => [
        { id: 'w1', path: 'D:\\w1', title: 'W1', sessionIds: ['p1'] },
        { id: 'w2', path: 'D:\\w2', title: 'W2', sessionIds: ['p2'] },
      ],
      sessionController: () => ({
        async list() {
          return {
            items: [
              {
                sessionId: 'p1',
                cwd: 'D:\\w1',
                running: true,
                updatedAt: 5000,
                projections: {
                  asOfSeq: 10,
                  values: {
                    title: 'Parent One',
                    sessionListMetadata: { blank: false, lastPromptAt: 5000 },
                    subagentCatalog: [{ id: 'sub1', label: '代码审查器', name: 'reviewer' }],
                  },
                },
              },
              {
                sessionId: 'sub1',
                cwd: 'D:\\w1',
                parentSessionId: 'p1',
                origin: 'subagent',
                running: true,
                updatedAt: 5100,
                projections: { asOfSeq: 4, values: { title: 'raw sub title' } },
              },
              {
                sessionId: 'p2',
                cwd: 'D:\\w2',
                running: false,
                agentAvailable: true,
                updatedAt: 4000,
                projections: {
                  asOfSeq: 8,
                  values: { title: 'Parent Two', sessionListMetadata: { blank: false, lastPromptAt: 4000 } },
                },
              },
            ],
          }
        },
        async state(req) {
          if (req.sessionId === 'sub1') return { running: true, pendingInput: ['approval'], queue: [] }
          if (req.sessionId === 'p2') return { running: false, pendingInput: ['question'], queue: [] }
          return { running: true, pendingInput: [], queue: [] }
        },
        async projections() {
          return { values: {} }
        },
        async events() {
          return { records: [] }
        },
      }),
    })

    const ctx = await metricsService.briefingContext('w1')
    check('metrics-briefing-ctx-parent', ctx.parentSessions.length === 1 && ctx.parentSessions[0].sessionId === 'p1')
    check(
      'metrics-briefing-ctx-subagent',
      ctx.subagents.length === 1 &&
        ctx.subagents[0].subagentLabel === '代码审查器' &&
        ctx.subagents[0].pending === true,
    )

    const inbox = await metricsService.pendingSessions()
    check('metrics-pending-sessions-across-workspaces', inbox.items.length === 2)
    check(
      'metrics-pending-sessions-attributed',
      inbox.items.some((i) => i.sessionId === 'sub1' && i.workspaceId === 'w1' && i.isSubagent) &&
        inbox.items.some((i) => i.sessionId === 'p2' && i.workspaceId === 'w2' && !i.isSubagent),
    )
    metricsService.dispose()
  }

  // 5. Client state & model helpers
  {
    const storage = makeMemoryStorage()
    const ui0 = loadSupervisorUi(storage)
    check('ui-defaults', ui0.activeTab === DEFAULT_SUPERVISOR_UI.activeTab && ui0.subagentFilter === 'all')
    check('ui-tabs-list', SUPERVISOR_TABS.join(',') === 'chat,briefing,pending')

    const sanitized = sanitizeSupervisorUi({ activeTab: 'invalid', subagentFilter: 'active' })
    check('ui-sanitize-fallback', sanitized.activeTab === 'briefing' && sanitized.subagentFilter === 'active')

    saveSupervisorUi(storage, { activeTab: 'pending', subagentFilter: 'active' })
    check(
      'ui-roundtrip',
      loadSupervisorUi(storage).activeTab === 'pending' && storage.getItem(SUPERVISOR_UI_KEY).includes('pending'),
    )

    const nowMs = 100000
    const merged = mergePendingInboxItems({
      now: nowMs,
      workspaces: [
        { id: 'w1', path: 'D:\\w1', title: 'Alpha', sessionIds: ['s1'] },
        { id: 'w2', path: 'D:\\w2', title: 'Beta', sessionIds: ['s2'] },
      ],
      sessions: [
        { sessionId: 's1', cwd: 'D:\\w1', title: 'Session 1' },
        { sessionId: 's2', cwd: 'D:\\w2', title: 'Session 2' },
      ],
      nativeEntries: [
        {
          sessionId: 's2',
          key: 'q-1',
          kind: 'question',
          carrier: { kind: 'question', answer: async () => {} },
          firstSeenAt: nowMs - 65000,
        },
        {
          sessionId: 's1',
          key: 'a-1',
          kind: 'approval',
          carrier: { kind: 'approval', answer: async () => {} },
          firstSeenAt: nowMs - 15000,
        },
      ],
      hostItems: [
        {
          sessionId: 's1',
          workspaceId: 'w1',
          workspaceTitle: 'Alpha',
          pendingInput: ['approval'],
          updatedAt: nowMs - 15000,
        },
        {
          sessionId: 's3',
          workspaceId: 'w2',
          workspaceTitle: 'Beta',
          sessionTitle: 'Bg Sub',
          isSubagent: true,
          pendingInput: ['plan-review'],
          updatedAt: nowMs - 30000,
        },
      ],
    })
    check(
      'merge-pending-deduped-and-sorted',
      merged.length === 3 &&
        merged[0].sessionId === 's1' &&
        merged[1].sessionId === 's3' &&
        merged[2].sessionId === 's2',
      merged,
    )
    check(
      'merge-pending-counts',
      JSON.stringify(countPendingByKind(merged)) ===
        JSON.stringify({ total: 3, approvals: 1, questions: 1, planReviews: 1 }),
    )
    check(
      'wait-duration-format',
      formatWaitingDuration(2000) === '刚刚' &&
        formatWaitingDuration(15000) === '15秒' &&
        formatWaitingDuration(65000) === '1分钟' &&
        formatWaitingDuration(7200000) === '2小时+',
    )

    const parsedWs = parseBriefingSections('【近期主线】重构\n【已达成】完成 A\n- 细节 B\n【待继续】测试')
    check(
      'parse-briefing-sections',
      parsedWs.length === 3 && parsedWs[1].tone === 'done' && parsedWs[1].body.includes('细节 B'),
    )
    const parsedSub = parseBriefingSections('🎯 任务目标：查错\n✅ 已完成步骤：读文件\n⏳ 当前动作与卡点：运行测试')
    check(
      'parse-subagent-3-lines',
      parsedSub.length === 3 && parsedSub[0].tone === 'goal' && parsedSub[2].tone === 'next',
    )

    check(
      'filter-subagents-active',
      filterBriefingSubagents(
        [{ running: true }, { running: false, pending: false, error: false }, { error: true }],
        'active',
      ).length === 2,
    )
    check(
      'should-auto-request-guards',
      shouldAutoRequestBriefing({ status: 'idle', cooldownRemainingMs: 0 }, { now: 50000 }) === true &&
        shouldAutoRequestBriefing({ status: 'idle', cooldownRemainingMs: 5000 }, { now: 50000 }) === false &&
        shouldAutoRequestBriefing({ status: 'ready', stale: true, cooldownRemainingMs: 0 }, { now: 50000 }) === true &&
        shouldAutoRequestBriefing({ status: 'failed', cooldownRemainingMs: 0 }, { now: 50000 }) === false &&
        shouldAutoRequestBriefing({ status: 'empty', cooldownRemainingMs: 0 }, { now: 50000 }) === false,
    )
  }

  // 6. Client SupervisorPanel: 3 tabs, amber banner, briefing + subagent cards, explicit approval & question
  {
    const storage = makeMemoryStorage()
    const answered = []
    const auditReports = []
    const rpcCalls = []
    const openedSessions = []

    const approvalCarrier = {
      kind: 'approval',
      key: 'app-1',
      toolName: 'run_shell',
      reason: '需要运行 npm test',
      answerable: true,
      async answer(decision) {
        answered.push({ kind: 'approval', decision })
      },
    }
    const questionCarrier = {
      kind: 'question',
      key: 'que-1',
      answerable: true,
      questions: [
        {
          id: 'q1',
          header: '选择策略',
          question: '使用哪种方案？',
          options: [{ label: '方案 A' }, { label: '方案 B' }],
        },
      ],
      async answer(value) {
        answered.push({ kind: 'question', value })
      },
    }

    const nativeEntries = [
      { sessionId: 's1', key: 'app-1', kind: 'approval', carrier: approvalCarrier, firstSeenAt: 85000 },
      { sessionId: 's2', key: 'que-1', kind: 'question', carrier: questionCarrier, firstSeenAt: 90000 },
    ]
    const panelProps = {
      workspace: { id: 'w1', path: 'D:\\w1', title: 'Proj' },
      focusedSessionId: null,
      snapshot: {
        workspaces: [{ id: 'w1', path: 'D:\\w1', title: 'Proj', sessionIds: ['s1', 's2'] }],
        sessions: [
          { sessionId: 's1', cwd: 'D:\\w1', title: '父会话 1' },
          { sessionId: 's2', cwd: 'D:\\w1', title: '父会话 2' },
        ],
      },
      nativePendingList: nativeEntries,
      includeArchived: false,
      refreshToken: 0,
    }

    const runtime = createMountedRuntime(null)
    const mountedPanel = createSupervisorPanel({
      h,
      React: runtime.api,
      rpc: async (action, payload) => {
        rpcCalls.push({ action, payload })
        if (action === 'report') auditReports.push(payload)
        if (action === 'pendingInbox') {
          return {
            items: [
              {
                sessionId: 's3',
                workspaceId: 'w1',
                workspaceTitle: 'Proj',
                workspacePath: 'D:\\w1',
                sessionTitle: '后台会话 3',
                isSubagent: false,
                pendingInput: ['approval'],
                updatedAt: 92000,
              },
            ],
          }
        }
        if (action === 'workspaceBriefingState') {
          return {
            workspace: { id: 'w1', path: 'D:\\w1', title: 'Proj' },
            focusedSessionId: null,
            briefing: {
              status: 'ready',
              text: '【近期主线】完成阶段 1\n【已达成】实现后端简报服务\n【待继续】验证前端收件箱',
              turnCount: 3,
              updatedAt: 95000,
              cooldownRemainingMs: 0,
              stale: false,
            },
            subagents: [
              {
                sessionId: 'sub-1',
                title: '子助手',
                subagentLabel: '前端校验员',
                subagentName: 'ui-check',
                parentTitle: '主会话',
                running: true,
                pending: false,
                error: false,
                updatedAt: 96000,
                progress: {
                  status: 'ready',
                  text: '🎯 任务目标：验证三栏结构\n✅ 已完成步骤：核对 CSS 类名\n⏳ 当前动作与卡点：等待用户确认',
                  updatedAt: 96000,
                  cooldownRemainingMs: 0,
                  stale: false,
                },
              },
            ],
          }
        }
        return { ok: true }
      },
      storage,
      now: () => 100000,
      onOpenSession: (ws, sid) => openedSessions.push({ wsId: ws.id, sid }),
    })

    const tree1 = await runtime.flush(h(mountedPanel.SupervisorPanel, panelProps))
    const nodes1 = walk(tree1)
    check(
      'panel-renders-briefing-by-default',
      nodes1.some((n) => n.props['data-fm-wm-sup-view'] === 'briefing'),
    )
    check(
      'panel-renders-briefing-sections',
      textOf(tree1).includes('实现后端简报服务') && textOf(tree1).includes('前端校验员'),
    )
    check(
      'panel-renders-amber-banner-when-pending',
      nodes1.some((n) => n.props['data-fm-wm-sup-banner'] === '1') && textOf(tree1).includes('3 项待处理'),
    )
    // Approval must never auto-approve on mount
    check('panel-never-auto-approves', answered.length === 0)

    // Manual refresh button triggers manual force briefing request
    const refreshBtn = nodes1.find((n) => n.props['data-fm-wm-sup-action'] === 'refresh-briefing')
    check('briefing-has-refresh-btn', Boolean(refreshBtn))
    refreshBtn.props.onClick()
    await runtime.flush()
    check(
      'briefing-manual-refresh-calls-rpc',
      rpcCalls.some(
        (call) =>
          call.action === 'workspaceBriefingRequest' &&
          call.payload.kind === 'workspace' &&
          call.payload.mode === 'manual' &&
          call.payload.force === true,
      ),
    )

    // Click amber banner to jump to Pending Inbox
    const banner = walk(runtime.tree).find((n) => n.props['data-fm-wm-sup-banner'] === '1')
    banner.props.onClick()
    const tree2 = await runtime.flush()
    const nodes2 = walk(tree2)
    check(
      'banner-switches-to-pending-tab',
      nodes2.some((n) => n.props['data-fm-wm-sup-view'] === 'pending'),
    )
    check('pending-renders-all-cards', nodes2.filter((n) => n.props['data-fm-wm-sup-pending-item']).length === 3)

    // Host-only fallback button opens session
    const hostFallbackBtn = nodes2.find((n) => n.type === 'button' && textOf(n) === '打开会话处理')
    check('pending-host-fallback-has-open-btn', Boolean(hostFallbackBtn))
    hostFallbackBtn.props.onClick()
    check('pending-host-fallback-opens-session', openedSessions.length === 1 && openedSessions[0].sid === 's3')

    // Explicit click on approval 'allowed-once'
    const allowBtn = nodes2.find((n) => n.props['data-decision'] === 'allowed-once')
    check('pending-has-allow-once-btn', Boolean(allowBtn))
    allowBtn.props.onClick()
    await runtime.flush()
    check('pending-explicit-approval-calls-carrier', answered.length === 1 && answered[0].decision === 'allowed-once')
    check(
      'pending-approval-writes-audit-report',
      auditReports.some((r) => r.event === 'supervisor-pending-response' && r.sessionId === 's1'),
    )

    // Select question option and submit
    const optBtn = walk(runtime.tree).find((n) => n.props['data-option-label'] === '方案 B')
    optBtn.props.onClick()
    await runtime.flush()
    const submitBtn = walk(runtime.tree).find((n) => n.props['data-action'] === 'submit')
    submitBtn.props.onClick()
    await runtime.flush()
    check(
      'pending-question-submits-answers',
      answered.length === 2 && answered[1].kind === 'question' && answered[1].value.answers[0].selected[0] === '方案 B',
    )

    // Switch to Chat tab
    const chatTab = walk(runtime.tree).find((n) => n.props['data-fm-wm-sup-tab'] === 'chat')
    chatTab.props.onClick()
    const tree3 = await runtime.flush()
    check(
      'chat-tab-renders-stage1-preview',
      walk(tree3).some((n) => n.props['data-fm-wm-sup-view'] === 'chat'),
    )

    // CSS guard
    check(
      'styles-contain-sup-classes',
      DESKTOP_CSS.includes('.fm-wm-sup-banner') && DESKTOP_CSS.includes('.fm-wm-sup-tabs'),
    )

    runtime.unmount()

    // Verify idle briefing triggers auto-request once
    const autoCalls = []
    const autoRuntime = createMountedRuntime(null)
    const autoPanel = createSupervisorPanel({
      h,
      React: autoRuntime.api,
      rpc: async (action, payload) => {
        autoCalls.push({ action, payload })
        if (action === 'workspaceBriefingState') {
          return {
            workspace: { id: 'w1', path: 'D:\\w1', title: 'Proj' },
            focusedSessionId: null,
            briefing: { status: 'idle', text: null, cooldownRemainingMs: 0, stale: false },
            subagents: [],
          }
        }
        return { ok: true, items: [] }
      },
      storage: makeMemoryStorage(),
      now: () => 200000,
    })
    await autoRuntime.flush(h(autoPanel.SupervisorPanel, panelProps))
    check(
      'briefing-idle-fires-auto-request',
      autoCalls.some(
        (c) => c.action === 'workspaceBriefingRequest' && c.payload.kind === 'workspace' && c.payload.mode === 'auto',
      ),
    )
    autoRuntime.unmount()
  }

  console.log('supervisor stage 1 unit: ' + passed + ' checks passed')
} finally {
  await fsp.rm(tempRoot, { recursive: true, force: true }).catch(() => {})
}

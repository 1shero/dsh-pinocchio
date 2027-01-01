// M9.3-sum card AI summary: backend queue/cache/model/redaction unit &
// integration tests plus client-side state/badge/settings/context-menu checks.
import { strict as assert } from 'node:assert'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { clearSummaryCache, configureCache, keyFor, listSummaries, readSummary, summaryDir } from '../lib/cache.js'
import {
  CARD_SUMMARY_HEAD_CHARS,
  CARD_SUMMARY_MAX_INPUT_CHARS,
  CARD_SUMMARY_SHORT_LIMIT,
  CARD_SUMMARY_TAIL_CHARS,
  computeAnswerHash,
  computePromptHash,
  createCardSummaryService,
  effectiveSummaryPrompt,
  extractLatestAssistantFullText,
  prepareSummaryInput,
  resolveSummaryModelSpec,
} from '../lib/card-summary.js'
import { createWorkspaceMetricsService } from '../lib/workspace-metrics-service.js'
import { AI_SUMMARY_MAX_TOKENS, DEFAULT_CARD_SUMMARY_PROMPT, DEFAULT_SETTINGS } from '../src/core/settings-schema.js'
import {
  CARD_SUMMARY_BADGES,
  WORKSPACE_SUMMARY_DISABLED_LIMIT,
  WORKSPACE_SUMMARY_PREFS_KEY,
  cardAnswerKey,
  loadDisabledSummaryWorkspaces,
  reconcileManualOverrides,
  resolveCardSummaryView,
  saveDisabledSummaryWorkspaces,
  toggleSummaryDisabledForWorkspace,
} from '../src/supervisor/workspace-manager-summary.js'
import { createWorkspaceSupervisorView } from '../src/supervisor/workspace-manager-view.js'
import { registerWorkspaceContextMenus } from '../src/supervisor/context-menus.js'
import { createContextMenuRegistry } from '../src/ui/context-menu.js'
import { createMarkdownProvider } from '../src/markdown/provider.js'
import { createMarkdownView } from '../src/markdown/view.js'

let passed = 0
const failures = []
function check(name, condition, detail) {
  if (condition) {
    passed += 1
    return
  }
  failures.push(name + (detail === undefined ? '' : ' — ' + JSON.stringify(detail)))
}

const h = (type, props, ...children) => ({ type, props: props || {}, children: children.flat() })

function textOf(node) {
  if (node === null || node === undefined) return ''
  if (typeof node === 'string') return node
  if (typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (typeof node === 'object') return (node.children || []).map(textOf).join('')
  return ''
}

function walk(node, out) {
  if (!node || typeof node !== 'object') return out
  out.push(node)
  for (const child of node.children || []) walk(child, out)
  return out
}

function memoryStorage(initial) {
  const values = new Map(Object.entries(initial || {}))
  return {
    getItem: (key) => (values.has(key) ? values.get(key) : null),
    setItem: (key, value) => {
      values.set(key, String(value))
    },
    values,
  }
}

function depsChanged(prev, next) {
  if (!next) return true
  if (!prev || prev.length !== next.length) return true
  for (let i = 0; i < next.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true
  }
  return false
}

/**
 * Hook runtime that preserves React's dependency-array semantics so
 * `useEffect` / `useMemo` in `SupervisorView` behave identically across
 * interactive rerenders.
 */
function createInteractiveReact() {
  let stateIndex = 0
  let effectIndex = 0
  let memoIndex = 0
  let dirty = false
  const state = []
  const refs = []
  const memos = []
  const effects = []
  const pendingEffects = []
  return {
    api: {
      useState(initial) {
        const at = stateIndex
        stateIndex += 1
        if (!(at in state)) state[at] = typeof initial === 'function' ? initial() : initial
        return [
          state[at],
          (next) => {
            const resolved = typeof next === 'function' ? next(state[at]) : next
            if (!Object.is(resolved, state[at])) {
              state[at] = resolved
              dirty = true
            }
          },
        ]
      },
      useRef(initial) {
        const at = stateIndex
        stateIndex += 1
        if (!(at in refs)) refs[at] = { current: initial }
        return refs[at]
      },
      useMemo(factory, deps) {
        const at = memoIndex
        memoIndex += 1
        const prev = memos[at]
        if (!prev || depsChanged(prev.deps, deps)) {
          const value = factory()
          memos[at] = { value, deps: deps ? deps.slice() : null }
          return value
        }
        return prev.value
      },
      useCallback(factory) {
        return factory
      },
      useEffect(effect, deps) {
        const at = effectIndex
        effectIndex += 1
        pendingEffects.push({ at, effect, deps: deps ? deps.slice() : null })
      },
      useLayoutEffect(effect, deps) {
        const at = effectIndex
        effectIndex += 1
        pendingEffects.push({ at, effect, deps: deps ? deps.slice() : null })
      },
    },
    reset() {
      stateIndex = 0
      effectIndex = 0
      memoIndex = 0
      pendingEffects.length = 0
      dirty = false
    },
    consumeDirty() {
      const was = dirty
      dirty = false
      return was
    },
    flushEffects() {
      const queue = pendingEffects.splice(0, pendingEffects.length)
      for (const item of queue) {
        const prev = effects[item.at]
        if (!prev || depsChanged(prev.deps, item.deps)) {
          if (prev && typeof prev.cleanup === 'function') prev.cleanup()
          const cleanup = item.effect()
          effects[item.at] = {
            deps: item.deps,
            cleanup: typeof cleanup === 'function' ? cleanup : null,
          }
        }
      }
    },
    cleanupAll() {
      for (const item of effects) {
        if (item && typeof item.cleanup === 'function') item.cleanup()
      }
      effects.length = 0
    },
  }
}

/* ================================================================== */
/* 1. Pure helpers in lib/card-summary.js                              */
/* ================================================================== */

{
  // prepareSummaryInput
  const empty = prepareSummaryInput('   \r\n  ')
  check('prepare-empty', empty.kind === 'empty' && empty.chars === 0 && empty.truncated === false, empty)

  const exact200 = 'a'.repeat(CARD_SUMMARY_SHORT_LIMIT)
  const short200 = prepareSummaryInput(exact200)
  check(
    'prepare-short-boundary-200',
    short200.kind === 'short' && short200.chars === 200 && short200.truncated === false && short200.text === exact200,
    short200,
  )

  const text201 = 'b'.repeat(201)
  const ok201 = prepareSummaryInput(text201)
  check(
    'prepare-201-ok',
    ok201.kind === 'ok' && ok201.chars === 201 && ok201.truncated === false && ok201.text === text201,
    ok201,
  )

  const exact50k = 'c'.repeat(CARD_SUMMARY_MAX_INPUT_CHARS)
  const ok50k = prepareSummaryInput(exact50k)
  check(
    'prepare-50000-verbatim',
    ok50k.kind === 'ok' && ok50k.chars === 50000 && ok50k.truncated === false && ok50k.text === exact50k,
    { kind: ok50k.kind, chars: ok50k.chars, truncated: ok50k.truncated },
  )

  const over50k = 'H'.repeat(15000) + 'M'.repeat(12000) + 'T'.repeat(35000)
  const sliced = prepareSummaryInput(over50k)
  check(
    'prepare-over-50000-sliced',
    sliced.kind === 'ok' &&
      sliced.chars === 62000 &&
      sliced.truncated === true &&
      sliced.text.startsWith('H'.repeat(CARD_SUMMARY_HEAD_CHARS)) &&
      sliced.text.endsWith('T'.repeat(CARD_SUMMARY_TAIL_CHARS)) &&
      sliced.text.includes('[...中间内容过长已省略...]') &&
      !sliced.text.includes('M'),
    { kind: sliced.kind, chars: sliced.chars, truncated: sliced.truncated, len: sliced.text.length },
  )

  const crlf = prepareSummaryInput('line1\r\nline2\rline3')
  check('prepare-crlf-normalized', crlf.text === 'line1\nline2\nline3', crlf.text)
}

{
  // extractLatestAssistantFullText: joins text blocks without truncation,
  // skips reasoning/tool/user blocks and picks newest assistant/message.
  const longPartA = 'A'.repeat(4500)
  const longPartB = 'B'.repeat(4500)
  const records = [
    {
      seq: 1,
      event: {
        type: 'assistant/message',
        data: { message: { content: [{ type: 'text', text: 'old reply' }] } },
      },
    },
    {
      seq: 2,
      event: {
        type: 'user/message',
        data: { content: [{ type: 'text', text: 'user instruction should be ignored' }] },
      },
    },
    {
      seq: 3,
      event: {
        type: 'assistant/message',
        data: {
          message: {
            content: [
              { type: 'reasoning', text: 'internal thoughts should be excluded' },
              { type: 'text', text: longPartA },
              { type: 'tool-call', name: 'read', arguments: '{}' },
              { type: 'text', text: longPartB },
            ],
          },
        },
      },
    },
    {
      seq: 4,
      event: {
        type: 'turn/end',
        data: { reason: { kind: 'stop' } },
      },
    },
  ]
  const extracted = extractLatestAssistantFullText(records)
  check(
    'extract-assistant-full-text-no-truncation',
    extracted.seq === 3 &&
      extracted.text === `${longPartA}\n${longPartB}` &&
      extracted.text.length === 9001 &&
      !extracted.text.includes('internal thoughts') &&
      !extracted.text.includes('old reply'),
    { seq: extracted.seq, len: extracted.text.length },
  )
  const directShape = extractLatestAssistantFullText([
    {
      seq: 9,
      type: 'assistant/message',
      data: { content: [{ type: 'text', text: 'direct body' }] },
    },
  ])
  check('extract-direct-record-shape', directShape.seq === 9 && directShape.text === 'direct body', directShape)
  const wrappedEventSeq = extractLatestAssistantFullText([
    {
      type: 'event',
      event: {
        seq: 42,
        type: 'assistant/message',
        data: { message: { content: [{ type: 'text', text: 'wrapped event seq' }] } },
      },
    },
  ])
  check(
    'extract-wrapped-event-seq',
    wrappedEventSeq.seq === 42 && wrappedEventSeq.text === 'wrapped event seq',
    wrappedEventSeq,
  )
  check(
    'extract-empty-records',
    extractLatestAssistantFullText([]).text === '' && extractLatestAssistantFullText(null).seq === null,
  )
}

{
  // resolveSummaryModelSpec
  const catalogWithFlash = {
    default: { provider: 'openai', model: 'gpt-4o' },
    groups: [
      {
        id: 'openai',
        models: [{ id: 'gpt-4o', name: 'GPT-4o', reasoning: { efforts: ['low', 'medium', 'high'] } }],
      },
      {
        id: 'deepseek',
        models: [
          {
            id: 'deepseek-reasoner',
            name: 'DeepSeek Reasoner',
            reasoning: { efforts: ['low', 'high'] },
          },
          {
            id: 'deepseek-flash',
            name: 'DeepSeek Flash',
            reasoning: { efforts: ['high', 'low', 'minimal'] },
          },
        ],
      },
    ],
  }
  const autoFlash = resolveSummaryModelSpec({}, catalogWithFlash)
  check(
    'resolve-model-prefers-deepseek-flash-lowest-effort',
    autoFlash.provider === 'deepseek' &&
      autoFlash.model === 'deepseek-flash' &&
      autoFlash.reasoningEffort === 'minimal',
    autoFlash,
  )

  const catalogNoFlash = {
    default: { provider: 'anthropic', model: 'claude-sonnet' },
    groups: [
      {
        id: 'anthropic',
        models: [
          {
            id: 'claude-sonnet',
            name: 'Claude Sonnet',
            reasoning: { efforts: ['high', 'low', 'none'] },
          },
        ],
      },
    ],
  }
  const fallbackDefault = resolveSummaryModelSpec({}, catalogNoFlash)
  check(
    'resolve-model-fallback-catalog-default',
    fallbackDefault.provider === 'anthropic' &&
      fallbackDefault.model === 'claude-sonnet' &&
      fallbackDefault.reasoningEffort === 'none',
    fallbackDefault,
  )

  const explicit = resolveSummaryModelSpec({ summaryModel: 'openai::gpt-4o', summaryEffort: 'high' }, catalogWithFlash)
  check(
    'resolve-model-explicit-config',
    explicit.provider === 'openai' && explicit.model === 'gpt-4o' && explicit.reasoningEffort === 'high',
    explicit,
  )

  const explicitDefaultEffort = resolveSummaryModelSpec({ summaryModel: 'openai::gpt-4o' }, catalogWithFlash)
  check(
    'resolve-model-explicit-lowest-effort',
    explicitDefaultEffort.provider === 'openai' &&
      explicitDefaultEffort.model === 'gpt-4o' &&
      explicitDefaultEffort.reasoningEffort === 'low',
    explicitDefaultEffort,
  )
}

/* ================================================================== */
/* 2. createCardSummaryService + disk cache + workspaceMetricsService  */
/* ================================================================== */

const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'fm-card-summary-'))
const prevEnvCacheDir = process.env.FM_CACHE_DIR
process.env.FM_CACHE_DIR = tempRoot
configureCache('')

try {
  const longReplyA = '这是一段足够长的测试回复 A。'.repeat(25) // > 200 chars
  const longReplyB = '这是工作区 B 的测试回复内容。'.repeat(25)
  const shortReply = '已完成。'
  const veryLongReply = 'HEAD-'.repeat(3000) + 'TAIL-'.repeat(8000) // > 50,000 chars

  let clock = 1763700000000
  let activeStreams = 0
  let maxConcurrentSeen = 0
  let llmCalls = []
  let nextLlmBehavior = 'ok'
  let settingsSnapshot = {
    ai: {
      maxConcurrentUnits: 4,
      summaryEnabled: true,
      summaryModel: '',
      summaryEffort: '',
      summaryMaxTokens: 400,
      summaryPrompt: '',
    },
  }
  const workspaces = new Map([
    [
      'ws-a',
      {
        workspaceId: 'ws-a',
        latestSessionId: 'sess-a',
        latestAssistantText: longReplyA.slice(0, 4000),
        latestAssistantSeq: 10,
        latestAssistantChars: longReplyA.length,
        busy: false,
      },
    ],
    [
      'ws-b',
      {
        workspaceId: 'ws-b',
        latestSessionId: 'sess-b',
        latestAssistantText: longReplyB.slice(0, 4000),
        latestAssistantSeq: 20,
        latestAssistantChars: longReplyB.length,
        busy: false,
      },
    ],
    [
      'ws-short',
      {
        workspaceId: 'ws-short',
        latestSessionId: 'sess-short',
        latestAssistantText: shortReply,
        latestAssistantSeq: 5,
        latestAssistantChars: shortReply.length,
        busy: false,
      },
    ],
    [
      'ws-huge',
      {
        workspaceId: 'ws-huge',
        latestSessionId: 'sess-huge',
        latestAssistantText: veryLongReply.slice(0, 4000),
        latestAssistantSeq: 30,
        latestAssistantChars: veryLongReply.length,
        busy: false,
      },
    ],
  ])
  const sessionEventsMap = new Map([
    [
      'sess-a',
      [
        {
          seq: 10,
          event: { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: longReplyA }] } } },
        },
      ],
    ],
    [
      'sess-b',
      [
        {
          seq: 20,
          event: { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: longReplyB }] } } },
        },
      ],
    ],
    [
      'sess-huge',
      [
        {
          seq: 30,
          event: { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: veryLongReply }] } } },
        },
      ],
    ],
  ])
  const logs = []
  const revisionEvents = []

  const catalog = {
    default: { provider: 'deepseek', model: 'deepseek-chat' },
    groups: [
      {
        id: 'deepseek',
        models: [
          { id: 'deepseek-flash', name: 'DeepSeek Flash', reasoning: { efforts: ['none', 'low', 'high'] } },
          { id: 'deepseek-chat', name: 'DeepSeek Chat', reasoning: { efforts: ['low', 'high'] } },
        ],
      },
    ],
  }

  let releaseFirstStream = null
  const mockLlm = {
    async stream(request, signal) {
      activeStreams += 1
      if (activeStreams > maxConcurrentSeen) maxConcurrentSeen = activeStreams
      llmCalls.push({ request, aborted: false })
      const behavior = typeof nextLlmBehavior === 'function' ? nextLlmBehavior(request) : nextLlmBehavior
      return {
        async *[Symbol.asyncIterator]() {
          try {
            if (behavior === 'hold-once') {
              await new Promise((resolve) => {
                releaseFirstStream = resolve
              })
              yield { type: 'text-delta', delta: '串行摘要结果 A' }
              yield { type: 'finish', reason: { kind: 'stop' } }
              return
            }
            if (behavior === 'finish-error') {
              yield { type: 'text-delta', delta: 'partial' }
              yield { type: 'finish', reason: { kind: 'error', code: 'rate-limit', message: 'rate limit' } }
              return
            }
            if (behavior === 'hang') {
              await new Promise((resolve, reject) => {
                if (signal) {
                  signal.addEventListener('abort', () => {
                    llmCalls[llmCalls.length - 1].aborted = true
                    resolve()
                  })
                }
              })
              yield { type: 'text-delta', delta: 'late' }
              return
            }
            yield { type: 'text-delta', delta: '已完成：' }
            yield { type: 'text-delta', delta: `摘要(${request.model})` }
            yield { type: 'finish', reason: { kind: 'stop' } }
          } finally {
            activeStreams -= 1
          }
        },
      }
    },
  }

  const mockModelController = {
    catalog: async () => catalog,
  }
  const mockSessionController = {
    events: async ({ address }) => ({ records: sessionEventsMap.get(address.sessionId) || [] }),
  }

  const service = createCardSummaryService({
    llm: mockLlm,
    modelController: mockModelController,
    sessionController: mockSessionController,
    readSettings: async () => settingsSnapshot,
    resolveWorkspace: (id) => workspaces.get(id) || null,
    onStateChange: (rev) => revisionEvents.push(rev),
    onLog: (entry) => logs.push(entry),
    now: () => {
      clock += 10
      return clock
    },
    timeoutMs: 80,
  })
  await service.start()

  // Short reply skips LLM
  const shortRes = await service.requestSummary({ workspaceId: 'ws-short', mode: 'auto' })
  check('service-short-skips-llm', shortRes.status === 'short' && llmCalls.length === 0, shortRes)

  // Serial concurrency = 1 + same workspace deduplication
  nextLlmBehavior = 'hold-once'
  const rA1 = await service.requestSummary({ workspaceId: 'ws-a', mode: 'auto' })
  // Second request for ws-a while active/queued is deduplicated
  const rA2 = await service.requestSummary({ workspaceId: 'ws-a', mode: 'auto' })
  // Request for ws-b waits behind ws-a in the serial queue
  nextLlmBehavior = 'ok'
  const rB1 = await service.requestSummary({ workspaceId: 'ws-b', mode: 'auto' })
  const rB2 = await service.requestSummary({ workspaceId: 'ws-b', mode: 'auto' })

  check('service-enqueue-status', rA1.status === 'queued' && rB1.status === 'queued', { rA1, rB1 })
  check('service-dedupe-pending', rA2.status === 'pending' && rB2.status === 'pending', { rA2, rB2 })
  check(
    'service-get-pending-while-running',
    service.getCardSummary(workspaces.get('ws-a')).status === 'pending' &&
      service.getCardSummary(workspaces.get('ws-b')).status === 'pending',
  )

  while (!releaseFirstStream) await new Promise((r) => setTimeout(r, 5))
  releaseFirstStream()
  await service.idle()

  check('service-serial-max-concurrency-1', maxConcurrentSeen === 1, maxConcurrentSeen)
  check('service-dedupe-calls-count', llmCalls.length === 2, llmCalls.length)
  const sumA = service.getCardSummary(workspaces.get('ws-a'))
  const sumB = service.getCardSummary(workspaces.get('ws-b'))
  check(
    'service-ready-after-drain',
    sumA.status === 'ready' && sumA.text === '串行摘要结果 A' && sumB.status === 'ready' && sumB.text.includes('摘要'),
    { sumA, sumB },
  )

  // Disk persistence in cache/summary/<sha1(wsId)>.json + offline restart instant load
  const diskFileA = path.join(await summaryDir(), `${keyFor('ws-a')}.json`)
  const diskStatA = await fs.stat(diskFileA)
  const diskRecordA = await readSummary('ws-a')
  check(
    'service-persisted-to-summary-dir',
    diskStatA.isFile() && diskRecordA && diskRecordA.workspaceId === 'ws-a' && diskRecordA.text === '串行摘要结果 A',
    diskRecordA,
  )

  // Offline restart: LLM is null! `start()` preloads disk cache and `getCardSummary` returns ready immediately.
  const offlineService = createCardSummaryService({
    llm: null,
    modelController: mockModelController,
    sessionController: mockSessionController,
    readSettings: async () => settingsSnapshot,
    resolveWorkspace: (id) => workspaces.get(id) || null,
  })
  await offlineService.start()
  const offlineA = offlineService.getCardSummary(workspaces.get('ws-a'))
  check(
    'service-restart-offline-instant-ready',
    offlineA.status === 'ready' && offlineA.text === '串行摘要结果 A',
    offlineA,
  )
  offlineService.dispose()

  // Huge input (>50,000 chars) slices head 15,000 + tail 35,000 before calling llm.stream
  llmCalls = []
  await service.requestSummary({ workspaceId: 'ws-huge', mode: 'auto' })
  await service.idle()
  const hugePromptUserText = llmCalls[0] && llmCalls[0].request.messages[1].content[0].text
  check(
    'service-huge-input-sliced-to-llm',
    llmCalls.length === 1 &&
      typeof hugePromptUserText === 'string' &&
      hugePromptUserText.includes('[...中间内容过长已省略...]') &&
      hugePromptUserText.length < 50100,
    hugePromptUserText && hugePromptUserText.length,
  )

  // promptHash invalidation: changing prompt / model / effort / summaryMaxTokens invalidates cache
  const baselineHash = computePromptHash({
    prompt: effectiveSummaryPrompt(settingsSnapshot.ai),
    provider: 'deepseek',
    model: 'deepseek-flash',
    reasoningEffort: 'none',
    maxTokens: 400,
  })
  check(
    'prompt-hash-changes-on-all-4-knobs',
    computePromptHash({
      prompt: 'custom',
      provider: 'deepseek',
      model: 'deepseek-flash',
      reasoningEffort: 'none',
      maxTokens: 400,
    }) !== baselineHash &&
      computePromptHash({
        prompt: DEFAULT_CARD_SUMMARY_PROMPT,
        provider: 'deepseek',
        model: 'deepseek-chat',
        reasoningEffort: 'none',
        maxTokens: 400,
      }) !== baselineHash &&
      computePromptHash({
        prompt: DEFAULT_CARD_SUMMARY_PROMPT,
        provider: 'deepseek',
        model: 'deepseek-flash',
        reasoningEffort: 'high',
        maxTokens: 400,
      }) !== baselineHash &&
      computePromptHash({
        prompt: DEFAULT_CARD_SUMMARY_PROMPT,
        provider: 'deepseek',
        model: 'deepseek-flash',
        reasoningEffort: 'none',
        maxTokens: 800,
      }) !== baselineHash,
  )

  settingsSnapshot = {
    ai: {
      maxConcurrentUnits: 4,
      summaryEnabled: true,
      summaryModel: 'deepseek::deepseek-chat',
      summaryEffort: 'high',
      summaryMaxTokens: 600,
      summaryPrompt: '自定义摘要提示词',
    },
  }
  service.syncSettings(settingsSnapshot)
  check(
    'service-sync-settings-invalidates-getCardSummary',
    service.getCardSummary(workspaces.get('ws-a')).status === 'idle',
  )
  llmCalls = []
  await service.requestSummary({ workspaceId: 'ws-a', mode: 'auto' })
  await service.idle()
  check(
    'service-recomputes-after-config-change',
    llmCalls.length === 1 &&
      llmCalls[0].request.model === 'deepseek-chat' &&
      llmCalls[0].request.reasoningEffort === 'high' &&
      llmCalls[0].request.maxTokens === 600 &&
      llmCalls[0].request.messages[0].content[0].text === '自定义摘要提示词',
    llmCalls[0] && llmCalls[0].request,
  )

  // Error finish (`finish.reason.kind === 'error'`) transitions to failed and never auto-retries
  workspaces.set('ws-err', {
    workspaceId: 'ws-err',
    latestSessionId: 'sess-err',
    latestAssistantText: longReplyA,
    latestAssistantSeq: 40,
    latestAssistantChars: longReplyA.length,
    busy: false,
  })
  sessionEventsMap.set('sess-err', [
    {
      seq: 40,
      event: { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: longReplyA }] } } },
    },
  ])
  llmCalls = []
  nextLlmBehavior = 'finish-error'
  await service.requestSummary({ workspaceId: 'ws-err', mode: 'auto' })
  await service.idle()
  const errSummary = service.getCardSummary(workspaces.get('ws-err'))
  const autoRetryAfterErr = await service.requestSummary({ workspaceId: 'ws-err', mode: 'auto' })
  check(
    'service-finish-error-no-auto-retry',
    errSummary.status === 'failed' && autoRetryAfterErr.status === 'failed' && llmCalls.length === 1,
    { errSummary, autoRetryAfterErr, calls: llmCalls.length },
  )

  // Manual retry recovers failed summary
  nextLlmBehavior = 'ok'
  const manualRetry = await service.requestSummary({ workspaceId: 'ws-err', mode: 'manual' })
  await service.idle()
  const recovered = service.getCardSummary(workspaces.get('ws-err'))
  check(
    'service-manual-retry-recovers',
    manualRetry.status === 'queued' && recovered.status === 'ready' && Boolean(recovered.text),
    { manualRetry, recovered },
  )

  // Timeout (`AbortController`) transitions to failed and does not auto-retry
  workspaces.set('ws-timeout', {
    workspaceId: 'ws-timeout',
    latestSessionId: 'sess-timeout',
    latestAssistantText: longReplyB,
    latestAssistantSeq: 50,
    latestAssistantChars: longReplyB.length,
    busy: false,
  })
  sessionEventsMap.set('sess-timeout', [
    {
      seq: 50,
      event: { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: longReplyB }] } } },
    },
  ])
  llmCalls = []
  nextLlmBehavior = 'hang'
  await service.requestSummary({ workspaceId: 'ws-timeout', mode: 'auto' })
  // Keep the Node event loop alive past `timeoutMs` since `executeJob` unrefs its timeout timer.
  await Promise.all([service.idle(), new Promise((r) => setTimeout(r, 120))])
  const timeoutState = service.getCardSummary(workspaces.get('ws-timeout'))
  const timeoutAutoRetry = await service.requestSummary({ workspaceId: 'ws-timeout', mode: 'auto' })
  check(
    'service-timeout-aborts-and-no-auto-retry',
    timeoutState.status === 'failed' &&
      timeoutAutoRetry.status === 'failed' &&
      llmCalls.length === 1 &&
      llmCalls[0].aborted === true,
    { timeoutState, timeoutAutoRetry, calls: llmCalls },
  )

  // Op-log redaction: contains only { event, workspaceId, code, ms }, never body/prompt/summary
  const serializedLogs = JSON.stringify(logs)
  check(
    'service-oplog-redacted',
    logs.length > 0 &&
      logs.every(
        (entry) =>
          entry.event === 'card-summary' &&
          typeof entry.workspaceId === 'string' &&
          typeof entry.code === 'string' &&
          typeof entry.ms === 'number' &&
          Object.keys(entry).length === 4,
      ) &&
      !serializedLogs.includes('测试回复') &&
      !serializedLogs.includes('自定义摘要提示词') &&
      !serializedLogs.includes('串行摘要结果'),
    logs,
  )

  // Disabled global toggle returns `disabled`
  settingsSnapshot = { ai: { ...settingsSnapshot.ai, summaryEnabled: false } }
  service.syncSettings(settingsSnapshot)
  const disabledGet = service.getCardSummary(workspaces.get('ws-a'))
  const disabledReq = await service.requestSummary({ workspaceId: 'ws-a', mode: 'auto' })
  check('service-disabled-blocks-summary', disabledGet.status === 'disabled' && disabledReq.status === 'disabled', {
    disabledGet,
    disabledReq,
  })
  settingsSnapshot = { ai: { ...settingsSnapshot.ai, summaryEnabled: true } }
  service.syncSettings(settingsSnapshot)

  // workspaceMetricsService.cards() read-only merges `summary` & advances `revision`
  {
    nextLlmBehavior = 'ok'
    const metricsService = createWorkspaceMetricsService({
      sessionController: () => ({
        list: async () => ({
          items: [
            {
              sessionId: 'sess-a',
              cwd: 'D:\\ws-a',
              running: false,
              blank: false,
              updatedAt: 5000,
              projections: {
                asOfSeq: 10,
                values: { title: 'Session A', sessionListMetadata: { blank: false, lastPromptAt: 4000 } },
              },
            },
          ],
        }),
        events: async () => ({
          records: [
            {
              type: 'event',
              event: {
                type: 'user/message',
                seq: 9,
                time: 4000,
                data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'do work' }] },
              },
            },
            {
              type: 'event',
              event: {
                type: 'assistant/message',
                seq: 10,
                time: 4500,
                data: { message: { role: 'assistant', content: [{ type: 'text', text: longReplyA }] } },
              },
            },
          ],
        }),
      }),
      workspaceViews: () => [{ id: 'ws-a', path: 'D:\\ws-a', title: 'Workspace A', sessionIds: ['sess-a'] }],
      cardSummary: service,
      fileProvider: { id: 'stub', getFiles: async () => [] },
    })

    const cardsBefore = await metricsService.cards({ ids: ['ws-a'] })
    const cardBefore = cardsBefore.cards[0]
    check(
      'metrics-cards-merges-summary-and-seq-chars',
      Boolean(cardBefore) &&
        cardBefore.latestAssistantSeq === 10 &&
        cardBefore.latestAssistantChars === longReplyA.length &&
        cardBefore.summary &&
        cardBefore.summary.status === 'ready',
      cardBefore,
    )

    // Triggering a summary state change advances cardSummary.revision(), which
    // in turn advances workspaceMetricsService.cards().revision even when metrics fields don't change.
    const rev1 = cardsBefore.revision
    await service.requestSummary({ workspaceId: 'ws-a', mode: 'manual' })
    await service.idle()
    const cardsAfter = await metricsService.cards({ ids: ['ws-a'] })
    check(
      'metrics-cards-advances-revision-on-summary-change',
      cardsAfter.revision > rev1 && cardsAfter.cards[0].summary.status === 'ready',
      { rev1, rev2: cardsAfter.revision },
    )
    metricsService.dispose()
  }

  // clearSummaryCache removes cache/summary/
  await clearSummaryCache()
  const remainingDisk = await listSummaries()
  check('cache-clear-removes-summary-dir', remainingDisk.length === 0, remainingDisk)

  service.dispose()
} finally {
  if (prevEnvCacheDir === undefined) delete process.env.FM_CACHE_DIR
  else process.env.FM_CACHE_DIR = prevEnvCacheDir
  configureCache('')
  await fs.rm(tempRoot, { recursive: true, force: true }).catch(() => {})
}

/* ================================================================== */
/* 3. Client view model (src/supervisor/workspace-manager-summary.js)  */
/* ================================================================== */

{
  // Disabled workspace localStorage persistence + 500-entry cap
  const storage = memoryStorage()
  const overLimit = Array.from({ length: 520 }, (_, i) => `ws-${i}`)
  const saved = saveDisabledSummaryWorkspaces(storage, overLimit)
  const loaded = loadDisabledSummaryWorkspaces(storage)
  check(
    'prefs-500-limit-enforced',
    saved.length === WORKSPACE_SUMMARY_DISABLED_LIMIT &&
      loaded.length === WORKSPACE_SUMMARY_DISABLED_LIMIT &&
      loaded[0] === 'ws-20' &&
      loaded[499] === 'ws-519' &&
      Boolean(storage.getItem(WORKSPACE_SUMMARY_PREFS_KEY)),
    { len: loaded.length, first: loaded[0], last: loaded[loaded.length - 1] },
  )

  const toggledOff = toggleSummaryDisabledForWorkspace([], 'ws-1')
  const toggledOn = toggleSummaryDisabledForWorkspace(toggledOff, 'ws-1')
  check('prefs-toggle-add-remove', JSON.stringify(toggledOff) === JSON.stringify(['ws-1']) && toggledOn.length === 0)

  // resolveCardSummaryView: 4 badge states + 4 no-badge states + >10 cap
  const longBody = '正文'.repeat(150) // 300 chars (> 200)
  const readySummary = { status: 'ready', text: '一句话摘要结论。', fingerprint: 'fp-1' }

  const stateSummary = resolveCardSummaryView({
    assistantKind: 'assistant',
    assistantText: longBody,
    assistantChars: 300,
    summary: readySummary,
    isSelected: false,
    selectedCount: 0,
  })
  check(
    'view-model-summary-badge',
    stateSummary.showBadge === true &&
      stateSummary.badgeKind === 'summary' &&
      stateSummary.badgeText === CARD_SUMMARY_BADGES.summary &&
      stateSummary.badgeText === '三' &&
      stateSummary.bodyKind === 'summary' &&
      stateSummary.text === '一句话摘要结论。',
    stateSummary,
  )

  const stateOriginal = resolveCardSummaryView({
    assistantKind: 'assistant',
    assistantText: longBody,
    assistantChars: 4500,
    summary: readySummary,
    isSelected: true,
    selectedCount: 1,
  })
  check(
    'view-model-original-badge-and-4000-truncation',
    stateOriginal.showBadge === true &&
      stateOriginal.badgeKind === 'original' &&
      stateOriginal.badgeText === CARD_SUMMARY_BADGES.original &&
      stateOriginal.badgeText === '....' &&
      stateOriginal.bodyKind === 'original' &&
      stateOriginal.truncatedOriginal === true,
    stateOriginal,
  )

  const stateMultiOver10 = resolveCardSummaryView({
    assistantKind: 'assistant',
    assistantText: longBody,
    assistantChars: 300,
    summary: readySummary,
    isSelected: true,
    selectedCount: 11,
  })
  check(
    'view-model-over-10-selected-falls-back-to-summary',
    stateMultiOver10.mode === 'summary' &&
      stateMultiOver10.badgeKind === 'summary' &&
      stateMultiOver10.badgeText === '三',
    stateMultiOver10,
  )

  const statePending = resolveCardSummaryView({
    assistantKind: 'assistant',
    assistantText: longBody,
    assistantChars: 300,
    summary: { status: 'pending', text: null, fingerprint: 'fp-1' },
  })
  check(
    'view-model-pending-badge',
    statePending.showBadge === true &&
      statePending.badgeKind === 'pending' &&
      statePending.badgeText === '正在概括...' &&
      statePending.badgeClickable === false &&
      statePending.bodyKind === 'original',
    statePending,
  )

  const stateFailed = resolveCardSummaryView({
    assistantKind: 'assistant',
    assistantText: longBody,
    assistantChars: 300,
    summary: { status: 'failed', text: null, fingerprint: 'fp-1' },
  })
  check(
    'view-model-failed-badge',
    stateFailed.showBadge === true &&
      stateFailed.badgeKind === 'failed' &&
      stateFailed.badgeText === '原文 · ↺ 重试' &&
      stateFailed.badgeClickable === true &&
      stateFailed.bodyKind === 'original',
    stateFailed,
  )

  // 4 no-badge states: <=200, disabled (global/workspace), busy, empty
  const noBadgeShort = resolveCardSummaryView({
    assistantKind: 'assistant',
    assistantText: '短回复',
    assistantChars: 200,
    summary: readySummary,
  })
  const noBadgeDisabledGlobal = resolveCardSummaryView({
    assistantKind: 'assistant',
    assistantText: longBody,
    assistantChars: 300,
    summaryEnabled: false,
    summary: readySummary,
  })
  const noBadgeDisabledWs = resolveCardSummaryView({
    assistantKind: 'assistant',
    assistantText: longBody,
    assistantChars: 300,
    workspaceDisabled: true,
    summary: readySummary,
  })
  const noBadgeBusy = resolveCardSummaryView({
    assistantKind: 'streaming',
    assistantText: longBody,
    assistantChars: 300,
    busy: true,
    summary: readySummary,
  })
  const noBadgeEmpty = resolveCardSummaryView({
    assistantKind: 'empty',
    assistantText: '暂无回复',
    assistantChars: 0,
    summary: readySummary,
  })
  check(
    'view-model-4-no-badge-states',
    !noBadgeShort.showBadge &&
      !noBadgeDisabledGlobal.showBadge &&
      !noBadgeDisabledWs.showBadge &&
      !noBadgeBusy.showBadge &&
      !noBadgeEmpty.showBadge,
    {
      short: noBadgeShort.showBadge,
      global: noBadgeDisabledGlobal.showBadge,
      ws: noBadgeDisabledWs.showBadge,
      busy: noBadgeBusy.showBadge,
      empty: noBadgeEmpty.showBadge,
    },
  )

  // reconcileManualOverrides: clears on selection change or answer change
  const initialOverrides = {
    w1: { mode: 'original', answerKey: 'k1' },
    w2: { mode: 'summary', answerKey: 'k2' },
    w3: { mode: 'original', answerKey: 'k3' },
  }
  const reconciled = reconcileManualOverrides(
    initialOverrides,
    ['w2'],
    ['w1', 'w2'], // w1 selection changed, w2 unchanged, w3 unchanged
    { w1: 'k1', w2: 'k2', w3: 'k3-new' }, // w3 answer changed
  )
  check(
    'reconcile-manual-overrides-selection-and-answer',
    !reconciled.w1 && reconciled.w2 && reconciled.w2.mode === 'summary' && !reconciled.w3,
    reconciled,
  )
}

/* ================================================================== */
/* 4. SupervisorView DOM & interaction tests                           */
/* ================================================================== */

{
  const NOW = 1700000000000
  const LONG_MD = '第一段 **加粗** 说明。\n\n- 要点一\n- 要点二\n\n' + '细节内容补充。'.repeat(25)
  const LONG_TEXT_2 = '第二个工作区长回复正文。'.repeat(25)
  const SHORT_TEXT = '已完成修复并验证通过。'

  const mdView = createMarkdownView({
    h,
    React: { useState: (init) => [init, () => {}], useEffect: () => {} },
    highlighter: { highlightCode: () => Promise.resolve(null), lastHighlightError: () => '' },
    trace: () => {},
    copyText: () => Promise.resolve(true),
  })
  const markdownProvider = createMarkdownProvider({ h, view: mdView, trace: () => {} })

  // Build 12 workspaces so we can test <= 10 vs > 10 selection caps
  const extraWorkspaces = Array.from({ length: 8 }, (_, idx) => {
    const id = `w-extra-${idx}`
    return { id, path: `D:\\${id}`, title: `Extra ${idx}` }
  })
  const workspaces = [
    { id: 'w-ready', path: 'D:\\ready', title: 'Ready' },
    { id: 'w-pending', path: 'D:\\pending', title: 'Pending' },
    { id: 'w-failed', path: 'D:\\failed', title: 'Failed' },
    { id: 'w-short', path: 'D:\\short', title: 'Short' },
    { id: 'w-busy', path: 'D:\\busy', title: 'Busy' },
    { id: 'w-empty', path: 'D:\\empty', title: 'Empty' },
    ...extraWorkspaces,
  ]

  function buildCardsPayload(overrides = {}) {
    return workspaces.map((ws) => {
      if (ws.id === 'w-ready') {
        return Object.assign(
          {
            id: ws.id,
            files: [],
            filesReady: true,
            provider: 'latest-mtime',
            latestSessionId: 's-ready',
            latestAssistantSeq: 10,
            latestAssistantChars: LONG_MD.length,
            latestAssistantText: LONG_MD,
            summary: { status: 'ready', text: '这是 Ready 的单段纯文本摘要结论。', fingerprint: 'fp-ready' },
          },
          overrides['w-ready'] || {},
        )
      }
      if (ws.id === 'w-pending') {
        return Object.assign(
          {
            id: ws.id,
            files: [],
            filesReady: true,
            provider: 'latest-mtime',
            latestSessionId: 's-pending',
            latestAssistantSeq: 11,
            latestAssistantChars: LONG_TEXT_2.length,
            latestAssistantText: LONG_TEXT_2,
            summary: { status: 'pending', text: null, fingerprint: 'fp-pending' },
          },
          overrides['w-pending'] || {},
        )
      }
      if (ws.id === 'w-failed') {
        return {
          id: ws.id,
          files: [],
          filesReady: true,
          provider: 'latest-mtime',
          latestSessionId: 's-failed',
          latestAssistantSeq: 12,
          latestAssistantChars: LONG_TEXT_2.length,
          latestAssistantText: LONG_TEXT_2,
          summary: { status: 'failed', text: null, fingerprint: 'fp-failed' },
        }
      }
      if (ws.id === 'w-short') {
        return {
          id: ws.id,
          files: [],
          filesReady: true,
          provider: 'latest-mtime',
          latestSessionId: 's-short',
          latestAssistantSeq: 13,
          latestAssistantChars: SHORT_TEXT.length,
          latestAssistantText: SHORT_TEXT,
          summary: { status: 'short', text: null, fingerprint: null },
        }
      }
      if (ws.id === 'w-busy') {
        return {
          id: ws.id,
          files: [],
          filesReady: true,
          provider: 'latest-mtime',
          latestSessionId: 's-busy',
          latestAssistantSeq: 14,
          latestAssistantChars: LONG_TEXT_2.length,
          latestAssistantText: LONG_TEXT_2,
          summary: { status: 'ready', text: '旧摘要不应显示', fingerprint: 'fp-busy' },
        }
      }
      if (ws.id === 'w-empty') {
        return {
          id: ws.id,
          files: [],
          filesReady: true,
          provider: 'latest-mtime',
          latestSessionId: 's-empty',
          latestAssistantSeq: null,
          latestAssistantChars: 0,
          latestAssistantText: null,
          summary: { status: 'idle', text: null, fingerprint: null },
        }
      }
      return {
        id: ws.id,
        files: [],
        filesReady: true,
        provider: 'latest-mtime',
        latestSessionId: `s-${ws.id}`,
        latestAssistantSeq: 20,
        latestAssistantChars: LONG_TEXT_2.length,
        latestAssistantText: LONG_TEXT_2,
        summary: { status: 'ready', text: `摘要 ${ws.id}`, fingerprint: `fp-${ws.id}` },
      }
    })
  }

  function buildMetricsPayload() {
    return workspaces.map((ws) => ({
      id: ws.id,
      path: ws.path,
      title: ws.title,
      updatedAt: NOW,
      latestSession: { id: `s-${ws.id}`, title: `会话 ${ws.title}` },
      latestUserText: `指令 ${ws.title}`,
      latestAssistantText:
        ws.id === 'w-ready'
          ? LONG_MD
          : ws.id === 'w-short'
            ? SHORT_TEXT
            : ws.id === 'w-empty' || ws.id === 'w-busy'
              ? null
              : LONG_TEXT_2,
      latestAssistantSeq: ws.id === 'w-empty' ? null : 10,
      latestAssistantChars:
        ws.id === 'w-ready'
          ? LONG_MD.length
          : ws.id === 'w-short'
            ? SHORT_TEXT.length
            : ws.id === 'w-empty'
              ? 0
              : LONG_TEXT_2.length,
      status: { busy: ws.id === 'w-busy', pending: false, unread: false },
      activeSessionId: ws.id === 'w-busy' ? 's-busy' : null,
      pending: {},
    }))
  }

  const rpcCalls = []
  const savedSettingsCalls = []
  const selectionCalls = []
  const storage = memoryStorage()
  const docListeners = new Map()
  const prevDocument = globalThis.document
  globalThis.document = {
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set())
      docListeners.get(type).add(fn)
    },
    removeEventListener(type, fn) {
      if (docListeners.has(type)) docListeners.get(type).delete(fn)
    },
  }
  try {
    const fake = createInteractiveReact()
    let activeMenu = null
    const testContextMenu = createContextMenuRegistry({
      getState: () => currentProps.snapshot,
      patch: (next) => {
        if (next && Object.prototype.hasOwnProperty.call(next, 'menu')) activeMenu = next.menu
      },
    })
    registerWorkspaceContextMenus(testContextMenu, {
      patch: () => {},
      setTip: () => {},
    })

    const view = createWorkspaceSupervisorView({
      h,
      React: fake.api,
      rpc: async (action, payload) => {
        rpcCalls.push({ action, payload })
        if (action === 'cardSummaryRequest') return { status: 'queued' }
        return {}
      },
      storage,
      glyphFor: () => '📄',
      markdownProvider,
      contextMenu: testContextMenu,
      onSaveAiSettings: (patch) => {
        savedSettingsCalls.push(patch)
        return Promise.resolve(patch)
      },
      now: () => NOW,
    })

    const catalogModels = [
      {
        value: 'deepseek::deepseek-flash',
        label: 'DeepSeek Flash',
        providerName: 'DeepSeek',
        efforts: [
          { id: 'none', name: '关闭' },
          { id: 'low', name: '低' },
        ],
      },
      {
        value: 'openai::gpt-4o',
        label: 'GPT-4o',
        providerName: 'OpenAI',
        efforts: [{ id: 'medium', name: '中' }],
      },
    ]

    let currentProps = {
      snapshot: {
        info: { workspaceManager: true, workspaceMetrics: true, cardSummary: true },
        workspaces,
        models: catalogModels,
        settings: { ai: Object.assign({}, DEFAULT_SETTINGS.ai) },
        wmFixture: {
          metrics: {
            revision: 1,
            includeArchived: false,
            sessionsAvailable: true,
            sessionsError: null,
            workspaces: buildMetricsPayload(),
          },
          cards: { revision: 1, provider: 'latest-mtime', cards: buildCardsPayload() },
          liveLines: { 'w-busy': '正在流式输出内容…' },
        },
      },
      viewMode: 'card',
      sort: 'updatedAt',
      sortDir: 'desc',
      filter: 'all',
      query: '',
      includeArchived: false,
      selectedIds: [],
      anchorId: null,
      wmSeenVersion: 0,
      onSelectionChange: (ids, anchor) => selectionCalls.push({ ids, anchor }),
      onQueryChange: () => {},
      onViewChange: () => {},
      onOpen: () => {},
      onDeleteSelected: () => {},
      onDeleteSelection: () => false,
    }

    function renderNow(propOverrides = {}) {
      currentProps = Object.assign({}, currentProps, propOverrides)
      let tree = null
      for (let pass = 0; pass < 4; pass += 1) {
        fake.reset()
        tree = view.SupervisorView(currentProps)
        fake.flushEffects()
        if (!fake.consumeDirty()) break
      }
      const nodes = walk(tree, [])
      return {
        tree,
        nodes,
        cardOf(id) {
          const card = nodes.find((n) => n.props['data-fm-wm-card'] === '1' && n.props['data-fm-wm-id'] === id)
          if (!card) return null
          const cNodes = walk(card, [])
          const wrap = cNodes.find((n) => n.props['data-fm-wm-card-ai-wrap'] === '1')
          const ai = cNodes.find((n) => n.props['data-fm-wm-card-ai'] === '1')
          const badge = cNodes.find((n) => Object.prototype.hasOwnProperty.call(n.props, 'data-fm-wm-card-ai-badge'))
          return { card, wrap, ai, badge, nodes: cNodes }
        },
      }
    }

    // Initial render: verify all 4 badge states & 4 no-badge states & sibling DOM contract
    let rendered = renderNow()
    const readyC = rendered.cardOf('w-ready')
    const pendingC = rendered.cardOf('w-pending')
    const failedC = rendered.cardOf('w-failed')
    const shortC = rendered.cardOf('w-short')
    const busyC = rendered.cardOf('w-busy')
    const emptyC = rendered.cardOf('w-empty')

    check(
      'view-ready-summary-badge-and-plain-text',
      Boolean(readyC.badge) &&
        readyC.badge.props['data-fm-wm-card-ai-badge'] === 'summary' &&
        textOf(readyC.badge) === '三' &&
        textOf(readyC.ai) === '这是 Ready 的单段纯文本摘要结论。' &&
        !readyC.nodes.some((n) => n.props['data-fm-wm-card-ai-md'] === '1'),
      { badge: readyC.badge && readyC.badge.children, aiText: textOf(readyC.ai) },
    )

    check(
      'view-badge-is-sibling-of-ai-not-inside-ai',
      Boolean(readyC.wrap) &&
        readyC.wrap.children.includes(readyC.ai) &&
        readyC.wrap.children.includes(readyC.badge) &&
        !walk(readyC.ai, []).includes(readyC.badge) &&
        !textOf(readyC.ai).includes('三'),
      readyC.wrap && readyC.wrap.children.length,
    )

    check(
      'view-pending-badge-and-disabled',
      Boolean(pendingC.badge) &&
        pendingC.badge.props['data-fm-wm-card-ai-badge'] === 'pending' &&
        textOf(pendingC.badge) === '正在概括...' &&
        pendingC.badge.props.disabled === true,
      pendingC.badge && pendingC.badge.props,
    )

    check(
      'view-failed-badge-and-manual-retry-rpc',
      Boolean(failedC.badge) &&
        failedC.badge.props['data-fm-wm-card-ai-badge'] === 'failed' &&
        textOf(failedC.badge) === '原文 · ↺ 重试' &&
        failedC.badge.props.disabled === false,
      failedC.badge && failedC.badge.props,
    )

    // No-badge states: short / busy / empty
    check('view-no-badge-short-busy-empty', !shortC.badge && !busyC.badge && !emptyC.badge, {
      short: Boolean(shortC.badge),
      busy: Boolean(busyC.badge),
      empty: Boolean(emptyC.badge),
    })

    // Select w-ready (<=10 selected): expands to Markdown original with `....` badge & clean ai.textContent
    rendered = renderNow({ selectedIds: ['w-ready'], anchorId: 'w-ready' })
    const readySel = rendered.cardOf('w-ready')
    check(
      'view-selected-card-expands-to-original-markdown',
      Boolean(readySel.badge) &&
        readySel.badge.props['data-fm-wm-card-ai-badge'] === 'original' &&
        textOf(readySel.badge) === '....' &&
        readySel.nodes.some((n) => n.props['data-fm-wm-card-ai-md'] === '1') &&
        !textOf(readySel.ai).includes('....'),
      {
        badge: readySel.badge && textOf(readySel.badge),
        md: readySel.nodes.some((n) => n.props['data-fm-wm-card-ai-md'] === '1'),
      },
    )

    // Select 11 cards (>10): all revert to summary `三`
    const elevenIds = ['w-ready', ...extraWorkspaces.map((w) => w.id), 'w-pending', 'w-failed']
    rendered = renderNow({ selectedIds: elevenIds, anchorId: 'w-ready' })
    const readyMulti11 = rendered.cardOf('w-ready')
    check(
      'view-over-10-selected-all-revert-to-summary',
      readyMulti11.badge.props['data-fm-wm-card-ai-badge'] === 'summary' && textOf(readyMulti11.badge) === '三',
      readyMulti11.badge && readyMulti11.badge.props,
    )

    // Unselect back to 0, then click badge `三` to manually switch to original WITHOUT altering selection
    rendered = renderNow({ selectedIds: [], anchorId: null })
    const selCountBefore = selectionCalls.length
    let stopCalled = false
    rendered.cardOf('w-ready').badge.props.onClick({
      stopPropagation: () => {
        stopCalled = true
      },
    })
    rendered = renderNow()
    const readyManualOrig = rendered.cardOf('w-ready')
    check(
      'view-click-badge-manual-override-keeps-selection',
      stopCalled === true &&
        selectionCalls.length === selCountBefore &&
        readyManualOrig.badge.props['data-fm-wm-card-ai-badge'] === 'original' &&
        textOf(readyManualOrig.badge) === '....',
      {
        stopCalled,
        selCountBefore,
        after: selectionCalls.length,
        badge: readyManualOrig.badge && textOf(readyManualOrig.badge),
      },
    )

    // Selecting and then deselecting w-ready automatically resets manual override back to default `三`
    rendered = renderNow({ selectedIds: ['w-ready'], anchorId: 'w-ready' })
    rendered = renderNow({ selectedIds: [], anchorId: null })
    const readyAfterSelReset = rendered.cardOf('w-ready')
    check(
      'view-selection-change-resets-manual-override',
      readyAfterSelReset.badge.props['data-fm-wm-card-ai-badge'] === 'summary' &&
        textOf(readyAfterSelReset.badge) === '三',
      readyAfterSelReset.badge && readyAfterSelReset.badge.props,
    )

    // New answer arrival resets manual override
    rendered.cardOf('w-ready').badge.props.onClick({ stopPropagation: () => {} })
    rendered = renderNow()
    check(
      'view-manual-override-reapplied',
      rendered.cardOf('w-ready').badge.props['data-fm-wm-card-ai-badge'] === 'original',
    )
    const updatedCardsPayload = buildCardsPayload({
      'w-ready': {
        latestAssistantSeq: 99,
        latestAssistantText: '全新的回答内容，足够长以触发重置。'.repeat(12),
        summary: { status: 'ready', text: '新回答的摘要。', fingerprint: 'fp-ready-new' },
      },
    })
    rendered = renderNow({
      snapshot: Object.assign({}, currentProps.snapshot, {
        wmFixture: Object.assign({}, currentProps.snapshot.wmFixture, {
          cards: { revision: 2, provider: 'latest-mtime', cards: updatedCardsPayload },
        }),
      }),
    })
    const readyAfterNewAnswer = rendered.cardOf('w-ready')
    check(
      'view-new-answer-resets-manual-override',
      readyAfterNewAnswer.badge.props['data-fm-wm-card-ai-badge'] === 'summary' &&
        textOf(readyAfterNewAnswer.ai) === '新回答的摘要。',
      { badge: readyAfterNewAnswer.badge && readyAfterNewAnswer.badge.props, text: textOf(readyAfterNewAnswer.ai) },
    )

    // Pending -> ready while card is selected stays on original (does not interrupt user reading)
    rendered = renderNow({ selectedIds: ['w-pending'], anchorId: 'w-pending' })
    const pendingSelected = rendered.cardOf('w-pending')
    check(
      'view-pending-selected-shows-pending-badge',
      pendingSelected.badge.props['data-fm-wm-card-ai-badge'] === 'pending',
    )
    const settledCardsPayload = buildCardsPayload({
      'w-pending': {
        summary: { status: 'ready', text: '后台完成的摘要。', fingerprint: 'fp-pending-ready' },
      },
    })
    rendered = renderNow({
      snapshot: Object.assign({}, currentProps.snapshot, {
        wmFixture: Object.assign({}, currentProps.snapshot.wmFixture, {
          cards: { revision: 3, provider: 'latest-mtime', cards: settledCardsPayload },
        }),
      }),
    })
    const pendingSettled = rendered.cardOf('w-pending')
    check(
      'view-pending-completes-while-selected-stays-original',
      pendingSettled.badge.props['data-fm-wm-card-ai-badge'] === 'original' && textOf(pendingSettled.badge) === '....',
      pendingSettled.badge && pendingSettled.badge.props,
    )

    // Toolbar ⚙️ button sits next to 卡片大小 and opens 5-field form + reset + save
    const toolbar = rendered.nodes.find((n) => n.props['data-fm-wm-toolbar'] === '1')
    const sizeIdx = toolbar.children.findIndex((c) => c && c.props && c.props['data-fm-wm-card-size-toggle'] === '1')
    const gearIdx = toolbar.children.findIndex(
      (c) => c && c.props && c.props['data-fm-wm-summary-settings-btn'] === '1',
    )
    check(
      'toolbar-gear-button-adjacent-to-card-size',
      sizeIdx >= 0 && gearIdx === sizeIdx + 1 && textOf(toolbar.children[gearIdx]) === '⚙️',
      { sizeIdx, gearIdx },
    )

    // Open settings panel
    toolbar.children[gearIdx].props.onClick({ stopPropagation: () => {} })
    rendered = renderNow({ selectedIds: [], anchorId: null })
    const panel = rendered.nodes.find((n) => n.props['data-fm-wm-summary-settings'] === '1')
    const pNodes = walk(panel, [])
    const enabledInput = pNodes.find((n) => n.props['data-fm-wm-summary-enabled'] === '1')
    const modelSelect = pNodes.find((n) => n.props['data-fm-wm-summary-model'] === '1')
    const effortSelect = pNodes.find((n) => n.props['data-fm-wm-summary-effort'] === '1')
    const tokensInput = pNodes.find((n) => n.props['data-fm-wm-summary-max-tokens'] === '1')
    const promptArea = pNodes.find((n) => n.props['data-fm-wm-summary-prompt'] === '1')
    const resetBtn = pNodes.find((n) => n.props['data-fm-wm-summary-reset-prompt'] === '1')
    const saveBtn = pNodes.find((n) => n.props['data-fm-wm-summary-save'] === '1')

    check(
      'settings-panel-5-fields-present',
      Boolean(panel && enabledInput && modelSelect && effortSelect && tokensInput && promptArea && resetBtn && saveBtn),
    )

    // Custom rounded dropdown popovers for model & effort (+ legacy onChange contract)
    modelSelect.props.onClick({ stopPropagation: () => {} })
    rendered = renderNow()
    const pNodesMenu1 = walk(
      rendered.nodes.find((n) => n.props['data-fm-wm-summary-settings'] === '1'),
      [],
    )
    const modelMenu = pNodesMenu1.find((n) => n.props['data-fm-wm-summary-model-menu'] === '1')
    const modelOpt = pNodesMenu1.find((n) => n.props['data-fm-wm-summary-model-option'] === 'openai::gpt-4o')
    check('settings-panel-model-menu-opens', Boolean(modelMenu && modelOpt))
    modelOpt.props.onClick({ stopPropagation: () => {} })
    rendered = renderNow()
    const pNodes2 = walk(
      rendered.nodes.find((n) => n.props['data-fm-wm-summary-settings'] === '1'),
      [],
    )
    check(
      'settings-panel-model-option-picks-and-closes',
      !pNodes2.some((n) => n.props['data-fm-wm-summary-model-menu'] === '1') &&
        pNodes2.find((n) => n.props['data-fm-wm-summary-model'] === '1').props.value === 'openai::gpt-4o',
    )
    pNodes2.find((n) => n.props['data-fm-wm-summary-effort'] === '1').props.onClick({ stopPropagation: () => {} })
    rendered = renderNow()
    const pNodesMenu2 = walk(
      rendered.nodes.find((n) => n.props['data-fm-wm-summary-settings'] === '1'),
      [],
    )
    const effortMenu = pNodesMenu2.find((n) => n.props['data-fm-wm-summary-effort-menu'] === '1')
    const effortOpt = pNodesMenu2.find((n) => n.props['data-fm-wm-summary-effort-option'] === 'medium')
    check('settings-panel-effort-menu-opens', Boolean(effortMenu && effortOpt))
    effortOpt.props.onClick({ stopPropagation: () => {} })
    rendered = renderNow()
    const pNodesAfterEffort = walk(
      rendered.nodes.find((n) => n.props['data-fm-wm-summary-settings'] === '1'),
      [],
    )
    pNodesAfterEffort
      .find((n) => n.props['data-fm-wm-summary-effort'] === '1')
      .props.onChange({
        target: { value: 'medium' },
      })
    pNodesAfterEffort
      .find((n) => n.props['data-fm-wm-summary-max-tokens'] === '1')
      .props.onChange({ target: { value: '9000' } })
    pNodesAfterEffort
      .find((n) => n.props['data-fm-wm-summary-prompt'] === '1')
      .props.onChange({ target: { value: '测试自定义提示词' } })
    rendered = renderNow()

    // 恢复默认 resets prompt & maxTokens to defaults
    const pNodes3 = walk(
      rendered.nodes.find((n) => n.props['data-fm-wm-summary-settings'] === '1'),
      [],
    )
    pNodes3.find((n) => n.props['data-fm-wm-summary-reset-prompt'] === '1').props.onClick()
    rendered = renderNow()
    const pNodes4 = walk(
      rendered.nodes.find((n) => n.props['data-fm-wm-summary-settings'] === '1'),
      [],
    )
    check(
      'settings-panel-reset-default',
      pNodes4.find((n) => n.props['data-fm-wm-summary-prompt'] === '1').props.value === '' &&
        pNodes4.find((n) => n.props['data-fm-wm-summary-max-tokens'] === '1').props.value ===
          AI_SUMMARY_MAX_TOKENS.default,
    )

    // Change tokens to 9999 to verify clamp on save, then click 保存
    pNodes4.find((n) => n.props['data-fm-wm-summary-max-tokens'] === '1').props.onChange({ target: { value: '9999' } })
    pNodes4
      .find((n) => n.props['data-fm-wm-summary-prompt'] === '1')
      .props.onChange({ target: { value: '保留提示词' } })
    rendered = renderNow()
    const pNodes5 = walk(
      rendered.nodes.find((n) => n.props['data-fm-wm-summary-settings'] === '1'),
      [],
    )
    pNodes5.find((n) => n.props['data-fm-wm-summary-save'] === '1').props.onClick()
    rendered = renderNow()
    const lastSaved = savedSettingsCalls[savedSettingsCalls.length - 1]
    check(
      'settings-panel-save-callback-and-close',
      Boolean(lastSaved) &&
        lastSaved.summaryModel === 'openai::gpt-4o' &&
        lastSaved.summaryEffort === 'medium' &&
        lastSaved.summaryMaxTokens === 4000 &&
        lastSaved.summaryPrompt === '保留提示词' &&
        !rendered.nodes.some((n) => n.props['data-fm-wm-summary-settings'] === '1'),
      lastSaved,
    )

    // Global disabled state hides all badges
    rendered = renderNow({
      snapshot: Object.assign({}, currentProps.snapshot, {
        settings: { ai: Object.assign({}, DEFAULT_SETTINGS.ai, { summaryEnabled: false }) },
      }),
    })
    check('view-global-disabled-hides-badge', !rendered.cardOf('w-ready').badge)
    rendered = renderNow({
      snapshot: Object.assign({}, currentProps.snapshot, {
        settings: { ai: Object.assign({}, DEFAULT_SETTINGS.ai, { summaryEnabled: true }) },
      }),
    })

    // Card right-click context menu toggles per-workspace exclusion via unified registry
    rendered.cardOf('w-ready').card.props.onContextMenu({
      clientX: 120,
      clientY: 200,
      preventDefault: () => {},
      stopPropagation: () => {},
    })
    const menuToggle =
      activeMenu &&
      (activeMenu.items || []).find(
        (item) => item && item.attrs && item.attrs['data-fm-wm-card-summary-toggle'] === 'w-ready',
      )
    check(
      'card-context-menu-opens',
      Boolean(activeMenu && menuToggle) && String(menuToggle.label).includes('关闭 AI 概括'),
      menuToggle && menuToggle.label,
    )
    menuToggle.onClick()
    activeMenu = null
    rendered = renderNow()
    const storedDisabled = JSON.parse(storage.getItem(WORKSPACE_SUMMARY_PREFS_KEY) || '{}')
    check(
      'card-context-menu-disables-workspace-and-persists',
      !rendered.cardOf('w-ready').badge &&
        Array.isArray(storedDisabled.disabled) &&
        storedDisabled.disabled.includes('w-ready'),
      storedDisabled,
    )

    // Re-open context menu to re-enable
    rendered.cardOf('w-ready').card.props.onContextMenu({
      clientX: 120,
      clientY: 200,
      preventDefault: () => {},
      stopPropagation: () => {},
    })
    const menuEnable =
      activeMenu &&
      (activeMenu.items || []).find(
        (item) => item && item.attrs && item.attrs['data-fm-wm-card-summary-toggle'] === 'w-ready',
      )
    check('card-context-menu-reenable-label', Boolean(menuEnable) && menuEnable.label === '开启 AI 概括')
    menuEnable.onClick()
    activeMenu = null
    rendered = renderNow()
    check(
      'card-context-menu-reenables-badge',
      Boolean(rendered.cardOf('w-ready').badge) &&
        JSON.parse(storage.getItem(WORKSPACE_SUMMARY_PREFS_KEY) || '{}').disabled.length === 0,
    )

    // Manual retry click on failed card & auto-request on idle card (non-fixture RPC mode)
    const autoRpcCalls = []
    const autoFake = createInteractiveReact()
    const autoView = createWorkspaceSupervisorView({
      h,
      React: autoFake.api,
      rpc: async (action, payload) => {
        autoRpcCalls.push({ action, payload })
        if (action === 'workspaceMetrics') {
          return {
            revision: 1,
            includeArchived: false,
            sessionsAvailable: true,
            workspaces: [
              {
                id: 'w-auto',
                path: 'D:\\auto',
                title: 'Auto',
                updatedAt: NOW,
                latestSession: { id: 's-auto', title: 'Auto Session' },
                latestUserText: '自动概括请求',
                latestAssistantText: LONG_TEXT_2,
                latestAssistantSeq: 7,
                latestAssistantChars: LONG_TEXT_2.length,
                status: { busy: false, pending: false, unread: false },
                pending: {},
              },
              {
                id: 'w-failed-rpc',
                path: 'D:\\failed-rpc',
                title: 'FailedRpc',
                updatedAt: NOW - 10,
                latestSession: { id: 's-failed-rpc', title: 'Failed Session' },
                latestUserText: '失败重试请求',
                latestAssistantText: LONG_TEXT_2,
                latestAssistantSeq: 8,
                latestAssistantChars: LONG_TEXT_2.length,
                status: { busy: false, pending: false, unread: false },
                pending: {},
              },
            ],
          }
        }
        if (action === 'workspaceCards') {
          return {
            revision: 1,
            provider: 'latest-mtime',
            cards: [
              {
                id: 'w-auto',
                files: [],
                filesReady: true,
                provider: 'latest-mtime',
                latestSessionId: 's-auto',
                latestAssistantSeq: 7,
                latestAssistantChars: LONG_TEXT_2.length,
                latestAssistantText: LONG_TEXT_2,
                summary: { status: 'idle', text: null, fingerprint: 'fp-auto' },
              },
              {
                id: 'w-failed-rpc',
                files: [],
                filesReady: true,
                provider: 'latest-mtime',
                latestSessionId: 's-failed-rpc',
                latestAssistantSeq: 8,
                latestAssistantChars: LONG_TEXT_2.length,
                latestAssistantText: LONG_TEXT_2,
                summary: { status: 'failed', text: null, fingerprint: 'fp-failed-rpc' },
              },
            ],
          }
        }
        if (action === 'cardSummaryRequest') return { status: 'queued' }
        return {}
      },
      storage: memoryStorage(),
      glyphFor: () => '📄',
      now: () => NOW,
    })
    const autoProps = {
      snapshot: {
        info: { workspaceManager: true, workspaceMetrics: true, cardSummary: true },
        workspaces: [
          { id: 'w-auto', path: 'D:\\auto', title: 'Auto' },
          { id: 'w-failed-rpc', path: 'D:\\failed-rpc', title: 'FailedRpc' },
        ],
        settings: { ai: Object.assign({}, DEFAULT_SETTINGS.ai) },
      },
      viewMode: 'card',
      sort: 'updatedAt',
      sortDir: 'desc',
      filter: 'all',
      query: '',
      includeArchived: false,
      selectedIds: [],
      anchorId: null,
      wmSeenVersion: 0,
      onSelectionChange: () => {},
      onQueryChange: () => {},
      onViewChange: () => {},
      onOpen: () => {},
      onDeleteSelected: () => {},
      onDeleteSelection: () => false,
    }
    function renderAuto() {
      let t = null
      for (let pass = 0; pass < 4; pass += 1) {
        autoFake.reset()
        t = autoView.SupervisorView(autoProps)
        autoFake.flushEffects()
        if (!autoFake.consumeDirty()) break
      }
      return walk(t, [])
    }
    renderAuto()
    await new Promise((r) => setTimeout(r, 20))
    const autoNodes = renderAuto()
    await new Promise((r) => setTimeout(r, 10))
    check(
      'view-visible-idle-card-auto-requests-summary',
      autoRpcCalls.some(
        (call) =>
          call.action === 'cardSummaryRequest' && call.payload.workspaceId === 'w-auto' && call.payload.mode === 'auto',
      ),
      autoRpcCalls,
    )

    const failedRpcCard = autoNodes.find(
      (n) => n.props['data-fm-wm-card'] === '1' && n.props['data-fm-wm-id'] === 'w-failed-rpc',
    )
    const failedRpcBadge = failedRpcCard
      ? walk(failedRpcCard, []).find((n) => Object.prototype.hasOwnProperty.call(n.props, 'data-fm-wm-card-ai-badge'))
      : null
    autoRpcCalls.length = 0
    if (failedRpcBadge) failedRpcBadge.props.onClick({ stopPropagation: () => {} })
    await Promise.resolve()
    check(
      'view-failed-badge-click-calls-manual-rpc',
      Boolean(failedRpcBadge) &&
        autoRpcCalls.some(
          (call) =>
            call.action === 'cardSummaryRequest' &&
            call.payload.workspaceId === 'w-failed-rpc' &&
            call.payload.mode === 'manual',
        ),
      autoRpcCalls,
    )
    autoFake.cleanupAll()
    fake.cleanupAll()
  } finally {
    if (prevDocument === undefined) delete globalThis.document
    else globalThis.document = prevDocument
  }
}

if (failures.length > 0) {
  console.error('card summary unit: ' + failures.length + ' failed')
  for (const failure of failures) console.error('  FAIL ' + failure)
  process.exit(1)
}
console.log('card summary unit: ' + passed + ' checks passed')

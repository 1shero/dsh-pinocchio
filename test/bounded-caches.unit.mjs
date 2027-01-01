/**
 * Structural & behavioral guards for:
 *  - Task 1: Complete removal of outdated memory probe + async, default-quiet Host logger + default debug:false store
 *  - Task 7: Bounded LRU/TTL caches across Host & Client modules (expanded in Task 7)
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createStore } from '../src/ui/store.js'
import { createHostLogger, shouldWriteLogEvent } from '../lib/host-log.js'
import { touchMapLru, pruneMapByTtl } from '../lib/bounded-map.js'
import {
  createCardSummaryService,
  computeAnswerHash,
  computePromptHash,
  effectiveSummaryPrompt,
  resolveSummaryModelSpec,
} from '../lib/card-summary.js'
import { createSupervisorBriefingService } from '../lib/supervisor-briefing.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const pkgRoot = path.resolve(here, '..')

let passed = 0
const failures = []
function check(name, condition, detail) {
  if (condition) {
    passed += 1
    return
  }
  failures.push(name + (detail === undefined ? '' : ' — ' + JSON.stringify(detail)))
}

// --- 1. Outdated memory probe completely removed ----------------------------

check('memory-panel-deleted', !fs.existsSync(path.join(pkgRoot, 'src', 'desktop', 'memory-panel.js')))
check('diagnostics-memory-deleted', !fs.existsSync(path.join(pkgRoot, 'src', 'diagnostics', 'memory.js')))

const FORBIDDEN_MEMORY_RE =
  /\b(memoryProbe|memoryPanel|memoryProbeTimer|collectMemorySnapshot|__FM_MEMORY__)\b|host-memory|\.fm-memory-/
for (const rel of ['index.js', 'src/app.js', 'src/desktop/desktop.js', 'src/ui/store.js', 'src/ui/styles.js']) {
  const full = path.join(pkgRoot, rel)
  const text = fs.readFileSync(full, 'utf8')
  const match = FORBIDDEN_MEMORY_RE.exec(text)
  check('no-memory-remnant:' + rel, !match, match ? match[0] : undefined)
}

// --- 2. Store defaults: debug: false, no memoryProbe field ------------------

{
  const fakeReact = {
    useSyncExternalStore: (sub, get) => get(),
  }
  const store = createStore({ React: fakeReact })
  const initial = store.getState()
  check('store-debug-default-false', initial.debug === false, initial.debug)
  check('store-no-memoryProbe-field', !Object.prototype.hasOwnProperty.call(initial, 'memoryProbe'))
}

// --- 3. Host logger: default-quiet filter, async writes & rotation ----------

{
  check('filter-default-allows-host-apply', shouldWriteLogEvent({ event: 'host-apply' }, false) === true)
  check('filter-default-allows-rpc-error', shouldWriteLogEvent({ event: 'rpc-error', message: 'boom' }, false) === true)
  check(
    'filter-default-allows-rpc-rejected',
    shouldWriteLogEvent({ event: 'rpc-rejected', status: 401 }, false) === true,
  )
  check('filter-default-allows-failed', shouldWriteLogEvent({ event: 'slash-agent-failed' }, false) === true)
  check('filter-default-drops-routine-op', shouldWriteLogEvent({ event: 'op', action: 'sessionList' }, false) === false)
  check('filter-default-drops-client-report', shouldWriteLogEvent({ event: 'client-report' }, false) === false)
  check('filter-default-drops-protocol-status', shouldWriteLogEvent({ event: 'protocol-status' }, false) === false)
  check('filter-debug-allows-op', shouldWriteLogEvent({ event: 'op', action: 'sessionList' }, true) === true)
}

{
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'fm-host-log-'))
  try {
    const logFile = path.join(tmpDir, 'log.jsonl')
    let mkdirCalls = 0
    let appendCalls = 0
    const spyFsp = {
      mkdir: async (...args) => {
        mkdirCalls += 1
        return fsp.mkdir(...args)
      },
      appendFile: async (...args) => {
        appendCalls += 1
        return fsp.appendFile(...args)
      },
      stat: (...args) => fsp.stat(...args),
      rename: (...args) => fsp.rename(...args),
    }

    // Quiet mode: routine op skipped, host-apply & errors written asynchronously
    let debugEnabled = false
    const logger = createHostLogger({
      dataDir: tmpDir,
      logFile,
      limitBytes: 220,
      isDebugEnabled: () => debugEnabled,
      fsp: spyFsp,
    })

    logger.appendLog({ event: 'op', action: 'sessionList' })
    logger.appendLog({ event: 'protocol-status', hasLiveClient: true })
    await logger.flush()
    check('quiet-mode-skips-routine-disk-writes', appendCalls === 0 && !fs.existsSync(logFile), { appendCalls })

    logger.appendLog({ event: 'host-apply', pid: 1 })
    logger.appendLog({ event: 'rpc-error', message: 'disk full' })
    await logger.flush()
    const linesQuiet = fs
      .readFileSync(logFile, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    check(
      'quiet-mode-writes-apply-and-error',
      linesQuiet.length === 2 && linesQuiet[0].event === 'host-apply' && linesQuiet[1].event === 'rpc-error',
      linesQuiet,
    )
    check('mkdir-called-at-most-once', mkdirCalls === 1, mkdirCalls)

    // Debug mode: writes op events and rotates asynchronously past limitBytes
    debugEnabled = true
    for (let i = 0; i < 6; i += 1) {
      logger.appendLog({ event: 'op', action: 'list', idx: i, pad: 'x'.repeat(40) })
    }
    await logger.flush()
    check('debug-mode-rotates-async', fs.existsSync(logFile + '.1'))
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true })
  }
}

// --- 4. Task 7: bounded-map LRU + TTL + Review Focus #5 active-job protection ---

{
  const map = new Map()
  // Insert oldest active/running slot + 550 idle slots with maxSize=500
  touchMapLru(map, 'active-slot', { status: 'running' }, 500, (val) => val && val.status === 'running')
  for (let i = 0; i < 550; i += 1) {
    touchMapLru(map, 'idle-' + i, { status: 'ready' }, 500, (val) => val && val.status === 'running')
  }
  check('lru-enforces-max-size', map.size === 500, map.size)
  check('lru-review-focus-5-keeps-active-running-entry', map.has('active-slot'))
  check('lru-evicts-oldest-idle-entries', !map.has('idle-0') && map.has('idle-549'))

  // Refreshing recency of an older key keeps it alive past subsequent writes
  touchMapLru(map, 'idle-60', { status: 'ready', refreshed: true }, 500, (val) => val && val.status === 'running')
  for (let i = 550; i < 600; i += 1) {
    touchMapLru(map, 'idle-' + i, { status: 'ready' }, 500, (val) => val && val.status === 'running')
  }
  check('lru-recency-refresh-protects-key', map.has('idle-60') && map.get('idle-60').refreshed === true)
}

{
  const ttlMap = new Map([
    ['old-idle', { updatedAt: 1000, active: false }],
    ['old-active', { updatedAt: 1000, active: true }],
    ['fresh', { updatedAt: 9500, active: false }],
  ])
  const removed = pruneMapByTtl(
    ttlMap,
    5000,
    (v) => v.updatedAt,
    10000,
    (v) => v.active,
  )
  check(
    'ttl-prunes-expired-idle-only',
    removed === 1 && !ttlMap.has('old-idle') && ttlMap.has('old-active') && ttlMap.has('fresh'),
    {
      removed,
      keys: Array.from(ttlMap.keys()),
    },
  )
}

// --- 5. Task 7: Static structural audit of bounded caches across Host & Client ---

const EXPECTED_BOUNDS = [
  ['lib/card-summary.js', /MAX_ENTRIES\s*=\s*500/, /bounded-map\.js/],
  ['lib/supervisor-briefing.js', /MAX_ENTRIES\s*=\s*300/, /bounded-map\.js/],
  ['lib/balance-service.js', /MAX_TURN_AGGS\s*=\s*500/, /bounded-map\.js/],
  ['lib/prism-service.js', /MAX_GEN_COOLDOWN_KEYS\s*=\s*500/, /bounded-map\.js/],
  ['lib/internal-workspaces.js', /MAX_ARCHIVED_SEQ_PER_KIND\s*=\s*1000/, /bounded-map\.js/],
  ['lib/toaster-service.js', /MAX_RECENT_AUTO_OUTPUTS\s*=\s*500/, /bounded-map\.js/],
  ['index.js', /MAX_FINISHED_PUMPS\s*=\s*100/, /sweepPumps\(\)/],
  ['src/app.js', /MAX_TRACKED_SESSION_MAPS\s*=\s*200/, /settledSessions/],
]
for (const [rel, capRe, helperRe] of EXPECTED_BOUNDS) {
  const txt = fs.readFileSync(path.join(pkgRoot, rel), 'utf8')
  check('bounded-cache-audit:' + rel, capRe.test(txt) && helperRe.test(txt))
}

// --- 6. Review Fix #2: Real service LRU protects actively executing pending jobs ---
{
  const fakeCatalog = {
    default: { provider: 'deepseek', model: 'deepseek-chat' },
    groups: [
      {
        id: 'deepseek',
        name: 'DeepSeek',
        models: [
          { id: 'deepseek-chat', name: 'DeepSeek Chat' },
          { id: 'deepseek-flash', name: 'DeepSeek Flash' },
        ],
      },
    ],
  }
  const longAssistantText =
    'Detailed engineering analysis paragraph covering module boundaries, caches and tests. '.repeat(10)
  let llmCalls = 0
  let releaseSummaryStream = null
  let summaryStreamStartedResolve = null
  const summaryStreamStarted = new Promise((r) => {
    summaryStreamStartedResolve = r
  })
  const summaryStreamGate = new Promise((r) => {
    releaseSummaryStream = r
  })
  const settingsAi = { summaryEnabled: true, summaryModel: '', summaryMaxTokens: 160 }
  const spec = resolveSummaryModelSpec(settingsAi, fakeCatalog)
  const promptHash = computePromptHash({
    prompt: effectiveSummaryPrompt(settingsAi),
    provider: spec.provider,
    model: spec.model,
    reasoningEffort: spec.reasoningEffort,
    maxTokens: 160,
  })
  const csFlood = createCardSummaryService({
    llm: () => ({
      async *stream() {
        llmCalls += 1
        summaryStreamStartedResolve()
        await summaryStreamGate
        yield { type: 'text-delta', delta: 'Active summary text' }
      },
    }),
    modelController: () => ({
      async catalog() {
        return fakeCatalog
      },
    }),
    readSettings: async () => ({ ai: settingsAi }),
    listSummaries: async () => [],
    readSummary: async (key) =>
      key === 'ws-active'
        ? null
        : {
            workspaceId: key,
            text: 'Cached ' + key,
            sessionId: 's-' + key,
            seq: 2,
            answerHash: computeAnswerHash(key, longAssistantText + key),
            promptHash,
            updatedAt: 2000,
          },
    writeSummary: async () => {},
    resolveWorkspace: (id) => ({
      workspaceId: id,
      workspaceTitle: id,
      latestSessionId: 's-' + id,
      latestSeq: 2,
      latestAssistantText: longAssistantText + id,
      busy: false,
    }),
  })
  await csFlood.start()
  // 1) Start active in-flight job on ws-active (oldest entry, status='pending', shifted off queue into executeJob)
  const firstReq = await csFlood.requestSummary({ workspaceId: 'ws-active', mode: 'manual' })
  await Promise.race([summaryStreamStarted, new Promise((r) => setTimeout(r, 500))])
  // 2) Flood 520 disk-cached entries into entries Map (past MAX_ENTRIES=500) while ws-active is executing
  for (let i = 0; i < 520; i += 1) {
    await csFlood.requestSummary({ workspaceId: 'ws-flood-' + i, mode: 'auto' })
  }
  // 3) While ws-active is STILL executing, a second requestSummary must dedupe against existing 'pending' entry (NOT re-enqueue!)
  const midReq = await csFlood.requestSummary({ workspaceId: 'ws-active', mode: 'auto' })
  releaseSummaryStream()
  await csFlood.idle()
  check(
    'card-summary-protects-executing-job-from-lru-eviction',
    firstReq.status === 'queued' && midReq.status === 'pending' && llmCalls === 1,
    { firstStatus: firstReq.status, midStatus: midReq.status, llmCalls },
  )
  csFlood.dispose()
}

{
  const fakeCatalog = {
    default: { provider: 'deepseek', model: 'deepseek-chat' },
    groups: [
      {
        id: 'deepseek',
        name: 'DeepSeek',
        models: [
          { id: 'deepseek-chat', name: 'DeepSeek Chat' },
          { id: 'deepseek-flash', name: 'DeepSeek Flash' },
        ],
      },
    ],
  }
  let briefLlmCalls = 0
  let releaseBriefStream = null
  let briefStreamStartedResolve = null
  const briefStreamStarted = new Promise((r) => {
    briefStreamStartedResolve = r
  })
  const briefStreamGate = new Promise((r) => {
    releaseBriefStream = r
  })
  const sbFlood = createSupervisorBriefingService({
    llm: () => ({
      async *stream() {
        briefLlmCalls += 1
        briefStreamStartedResolve()
        await briefStreamGate
        yield { type: 'text-delta', delta: 'Active briefing done' }
      },
    }),
    modelController: () => ({
      async catalog() {
        return fakeCatalog
      },
    }),
    sessionController: () => ({
      async events() {
        return {
          records: [
            {
              type: 'event',
              seq: 1,
              event: {
                type: 'user/message',
                data: { content: [{ type: 'text', text: 'Run architecture review task' }] },
              },
            },
            {
              type: 'event',
              seq: 2,
              event: {
                type: 'assistant/message',
                data: { content: [{ type: 'text', text: 'Completed architecture review with 8 findings.' }] },
              },
            },
          ],
        }
      },
    }),
    readSettings: async () => ({ ai: { summaryEnabled: true, summaryModel: '' } }),
    listBriefings: async () => [],
    readBriefing: async (slotKey) =>
      slotKey.includes('ws-active')
        ? null
        : {
            slotKey,
            kind: 'workspace',
            workspaceId: slotKey.split('|')[1] || slotKey,
            text: 'Cached briefing ' + slotKey,
            fingerprint: 'fp-' + slotKey,
            sourceStamp: 'st-' + slotKey,
            updatedAt: 2000,
          },
    writeBriefing: async () => {},
    resolveBriefingContext: (workspaceId) => ({
      workspace: { id: workspaceId, title: workspaceId, path: 'D:\\' + workspaceId },
      parentSessions: [{ sessionId: 's-' + workspaceId, title: 'T', seq: 2, updatedAt: 5000 }],
      subagents: [],
    }),
  })
  await sbFlood.start()
  // 1) Start active job on ws-active -> shifted off queuedKeys while executing llm.stream
  const firstBrief = await sbFlood.requestBriefing({ kind: 'workspace', workspaceId: 'ws-active', mode: 'manual' })
  await Promise.race([briefStreamStarted, new Promise((r) => setTimeout(r, 500))])
  // 2) Flood 320 other workspaces via getState (calls ensureEntry -> readBriefing -> setEntry, past MAX_ENTRIES=300)
  for (let i = 0; i < 320; i += 1) {
    await sbFlood.getState({ workspaceId: 'ws-flood-' + i })
  }
  // 3) While ws-active is STILL executing, a second requestBriefing must see existing 'pending' entry (deduped: true)
  const midBrief = await sbFlood.requestBriefing({ kind: 'workspace', workspaceId: 'ws-active', mode: 'auto' })
  releaseBriefStream()
  await sbFlood.idle()
  check(
    'supervisor-briefing-protects-executing-job-from-lru-eviction',
    Boolean(
      firstBrief.status === 'queued' &&
      midBrief &&
      midBrief.status === 'pending' &&
      midBrief.deduped === true &&
      briefLlmCalls === 1,
    ),
    { firstStatus: firstBrief.status, midStatus: midBrief.status, midDeduped: midBrief.deduped, briefLlmCalls },
  )
  sbFlood.dispose()
}

if (failures.length > 0) {
  console.error('bounded-caches unit: ' + failures.length + ' failed')
  for (const failure of failures) console.error('  FAIL ' + failure)
  process.exit(1)
}
console.log('bounded-caches unit: ' + passed + ' checks passed')

// M9.3 Host metrics service: one list call, bounded per-session projection and
// event warmup, archive scope, revision and card provider wiring. All APIs are
// fixtures; no real Host or user session is touched.
import { strict as assert } from 'node:assert'
import { createWorkspaceMetricsService, planSessionWarmup } from '../lib/workspace-metrics-service.js'

let checks = 0
function ok(label, value) {
  checks += 1
  assert.ok(value, label)
}
function eq(actual, expected, label) {
  checks += 1
  try {
    assert.deepEqual(actual, expected)
  } catch (error) {
    console.error('  actual:  ', actual)
    console.error('  expected:', expected)
    throw new Error('FAILED: ' + label)
  }
}

function usage(input, output) {
  return { tokenUsage: { uncachedInputTokens: input, outputTokens: output, cacheReadTokens: 0, cacheWriteTokens: 0 } }
}

function item(id, options = {}) {
  return {
    sessionId: id,
    cwd: options.cwd || 'D:\\A',
    running: options.running === true,
    blank: false,
    agentAvailable: options.running === true,
    updatedAt: options.updatedAt || 1000,
    ...(options.parentSessionId ? { parentSessionId: options.parentSessionId } : {}),
    ...(options.origin ? { origin: options.origin } : {}),
    projections: {
      asOfSeq: options.asOfSeq === undefined ? 10 : options.asOfSeq,
      values: options.values || {},
    },
  }
}

function event(seq, time, type, payload) {
  return { type: 'event', event: { type, seq, time, data: payload } }
}

// A normalized session row, the shape `normalizeSessionSummary` produces, for
// the direct `planSessionWarmup` cases. Only the fields the plan reads matter.
function warmRow(id, options = {}) {
  const row = {
    sessionId: id,
    updatedAt: options.updatedAt === undefined ? 1000 : options.updatedAt,
    running: options.running === true,
    agentAvailable: options.agentAvailable === true,
    blank: options.blank === true,
    stats: options.stats === undefined ? null : options.stats,
    tokenUsage: options.tokenUsage === undefined ? null : options.tokenUsage,
    statsUnavailable: options.statsUnavailable === true,
    tokenUnavailable: options.tokenUnavailable === true,
    firstAttempts: 0,
    lastPromptAt: options.lastPromptAt === undefined ? 2000 : options.lastPromptAt,
    firstUserAt: options.firstUserAt === undefined ? null : options.firstUserAt,
    firstUnavailable: options.firstUnavailable === true,
  }
  if (options.origin) row.origin = options.origin
  if (options.parentSessionId) row.parentSessionId = options.parentSessionId
  if (options.workspaceMember === true) row.workspaceMember = true
  return row
}

const userA = event(1, 2000, 'user/message', {
  role: 'user',
  source: { kind: 'user' },
  content: [{ type: 'text', text: 'Do A' }],
})
const assistantA = event(2, 2500, 'assistant/message', {
  turn: 1,
  step: 1,
  message: { role: 'assistant', content: [{ type: 'text', text: 'A done' }] },
})
const userB = event(1, 4000, 'user/message', {
  role: 'user',
  source: { kind: 'user' },
  content: [{ type: 'text', text: 'Do B' }],
})
const assistantB = event(2, 4500, 'assistant/message', {
  turn: 1,
  step: 1,
  message: { role: 'assistant', content: [{ type: 'text', text: 'B done' }] },
})

const summaries = [
  item('s1', {
    cwd: 'D:\\A',
    running: true,
    updatedAt: 2000,
    values: {
      ...usage(10, 5),
      sessionListMetadata: { blank: false, lastPromptAt: 2000 },
      title: 'Alpha',
    },
  }),
  item('s2', {
    cwd: 'D:\\B',
    updatedAt: 4000,
    values: {
      ...usage(20, 5),
      sessionListMetadata: { blank: false, lastPromptAt: 4000 },
      title: 'Beta',
    },
  }),
  item('s3', {
    cwd: 'D:\\B',
    updatedAt: 3000,
    values: {
      sessionListMetadata: { blank: false, lastPromptAt: 3000 },
      title: 'Gamma',
    },
  }),
  item('s4', {
    cwd: 'D:\\A',
    updatedAt: 5000,
    values: {
      ...usage(100, 0),
      sessionListMetadata: { blank: false, lastPromptAt: 5000 },
      title: 'Archived',
    },
  }),
  item('s5', {
    cwd: 'D:\\A',
    parentSessionId: 's1',
    origin: 'subagent',
    updatedAt: 2600,
    values: {
      ...usage(999, 999),
      ...{ sessionStats: { turns: 9, llmMs: 9000, steps: 9 } },
    },
  }),
]

const projectionValues = {
  s1: {
    sessionStats: { turns: 2, llmMs: 1500, steps: 3 },
    // Deliberately different from the event page: exact latest text must come
    // from `events`, not the first-prompt turn-outline fallback.
    turnOutline: [{ turn: 1, seq: 1, prompt: 'outline A', response: 'outline answer' }],
  },
  s2: {
    sessionStats: { turns: 1, llmMs: 1000, steps: 2 },
    turnOutline: [{ turn: 1, seq: 1, prompt: 'Do B', response: 'B done' }],
  },
  s4: {
    sessionStats: { turns: 9, llmMs: 9000, steps: 9 },
    turnOutline: [{ turn: 1, seq: 1, prompt: 'Archived', response: 'old' }],
  },
  s3: {},
  s5: {},
}

const eventsById = {
  s1: [userA, assistantA],
  s2: [userB, assistantB],
  s4: [],
  s3: [],
  s5: [],
}

function makeController(options = {}) {
  const calls = { list: 0, projections: 0, events: 0, state: 0 }
  const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  return {
    calls,
    async list() {
      calls.list += 1
      if (options.listError) throw new Error('list unavailable')
      return { items: summaries }
    },
    async projections({ sessionId }) {
      calls.projections += 1
      if (options.projectionDelayMs) await delay(options.projectionDelayMs)
      return {
        kind: 'sequenced',
        asOfSeq: 10,
        values: projectionValues[sessionId] || {},
      }
    },
    async events(request) {
      calls.events += 1
      if (options.eventsError) throw new Error('events unavailable')
      const id = request.address && request.address.sessionId
      const all = eventsById[id] || []
      const through = Number.isFinite(request.throughSeq) ? request.throughSeq : null
      const records = through === null ? all : all.filter((record) => record.event.seq <= through)
      return { cursor: 10, records, hasMore: false }
    },
    async state({ sessionId }) {
      calls.state += 1
      return sessionId === 's1'
        ? { cursor: 10, active: true, running: true, queue: [], pendingInput: ['approval'] }
        : { cursor: 10, active: false, running: false, queue: [], pendingInput: [] }
    },
  }
}

function makeFileIndex() {
  const filesByRoot = {
    'D:\\A': [
      { path: 'D:\\A\\a.txt', name: 'a.txt', mtime: 300, size: 3 },
      { path: 'D:\\A\\b.txt', name: 'b.txt', mtime: 200, size: 2 },
    ],
    'D:\\B': [{ path: 'D:\\B\\c.txt', name: 'c.txt', mtime: 100, size: 1 }],
  }
  const cached = new Map()
  const calls = { get: 0, peek: 0, invalidate: [], invalidateAll: 0 }
  const statsFor = (root) => {
    const files = filesByRoot[root] || []
    return {
      ready: true,
      stale: false,
      fileCount: files.length,
      files,
      lastMtime: files.reduce((max, file) => Math.max(max, file.mtime), 0),
      scannedAt: 1,
      error: null,
    }
  }
  return {
    calls,
    async get(root) {
      calls.get += 1
      const value = statsFor(root)
      cached.set(root, value)
      return value
    },
    peek(root) {
      calls.peek += 1
      return cached.get(root) || null
    },
    invalidate(paths) {
      calls.invalidate.push(paths)
    },
    invalidateAll() {
      calls.invalidateAll += 1
      cached.clear()
    },
    dispose() {
      cached.clear()
    },
  }
}

function makeProvider(fileIndex) {
  return {
    id: 'fixture-files',
    async getFiles(workspace, options = {}) {
      const root = typeof workspace === 'string' ? workspace : workspace.path
      const stats = await fileIndex.get(root)
      return stats.files.slice(0, options.limit || 2)
    },
  }
}

const workspaces = [
  { id: 'w1', path: 'D:\\A', title: 'A', updatedAt: '2026-01-01T00:00:00.000Z', sessionIds: ['s1', 's4', 's5'] },
  { id: 'w2', path: 'D:\\B', title: 'B', updatedAt: '2026-01-01T00:00:01.000Z', sessionIds: ['s2', 's3'] },
]

function makeService(overrides = {}) {
  const controller = overrides.controller || makeController(overrides.controllerOptions)
  const fileIndex = overrides.fileIndex || makeFileIndex()
  const provider = overrides.fileProvider || makeProvider(fileIndex)
  let ensured = 0
  const service = createWorkspaceMetricsService({
    sessionController: () => controller,
    workspaceViews: () => workspaces,
    archivedSessionIds: () => overrides.archived || ['s4'],
    ensureWorkspaces: async () => {
      ensured += 1
    },
    fileIndex,
    fileProvider: provider,
    summaryBudgetMs: 1000,
    cardsBudgetMs: 1000,
    summaryFileWaitMs: 100,
    cardsFileWaitMs: 100,
    stateTtlMs: 5000,
  })
  return { service, controller, fileIndex, provider, ensured: () => ensured }
}

console.log('workspace metrics service smoke\n')

;(async () => {
  // -------------------------------------------------------------------------
  // Direct module tests for `planSessionWarmup`: the pure split shared by the
  // batch summary and the lazy session preview. The service cases below cover
  // the wiring; these pin the plan's own inputs and outputs.
  // -------------------------------------------------------------------------
  const emptyPlan = planSessionWarmup([], {})
  eq(emptyPlan, { stateRows: [], projectionRows: [], firstEventRows: [] }, 'empty rows plan no warmup work')
  eq(
    planSessionWarmup(null),
    { stateRows: [], projectionRows: [], firstEventRows: [] },
    'a missing row list is treated as empty rows',
  )

  // Live state is wanted for every running/agent-available row, subagents
  // included, and `warmLimit` never cuts it.
  const statePlan = planSessionWarmup(
    [
      warmRow('run', { running: true, updatedAt: 3000 }),
      warmRow('agent', { agentAvailable: true, origin: 'subagent', updatedAt: 2000 }),
      warmRow('quiet', { updatedAt: 1000 }),
    ],
    { warmLimit: 1 },
  )
  eq(
    statePlan.stateRows.map((row) => row.sessionId),
    ['run', 'agent'],
    'state warms running/agent-available rows in input order, subagents included and uncut',
  )
  eq(
    statePlan.projectionRows.map((row) => row.sessionId),
    ['run'],
    'state-only candidates are not added to the projection batch',
  )
  eq(
    statePlan.firstEventRows.map((row) => row.sessionId),
    ['run'],
    'state-only candidates are not added to the first-event batch',
  )

  // Ordinary vs child Sessions: the batch summary warms ordinary rows only,
  // the preview includes children; a registered fork member stays ordinary.
  const ordinary = warmRow('ordinary', { updatedAt: 1000 })
  const child = warmRow('child', { updatedAt: 3000, origin: 'subagent' })
  const adopted = warmRow('adopted', { updatedAt: 2000, parentSessionId: 'ordinary', workspaceMember: true })
  const summaryPlan = planSessionWarmup([ordinary, child, adopted], { warmLimit: 10 })
  eq(
    summaryPlan.projectionRows.map((row) => row.sessionId),
    ['adopted', 'ordinary'],
    'the summary plan excludes child Sessions and keeps workspace-member forks',
  )
  eq(
    summaryPlan.firstEventRows.map((row) => row.sessionId),
    ['adopted', 'ordinary'],
    'the summary plan excludes child Sessions from the first-event batch too',
  )
  const previewPlan = planSessionWarmup([ordinary, child, adopted], { includeSubagents: true, warmLimit: 10 })
  eq(
    previewPlan.projectionRows.map((row) => row.sessionId),
    ['child', 'adopted', 'ordinary'],
    'the preview plan includes child Sessions, newest first',
  )
  eq(
    previewPlan.firstEventRows.map((row) => row.sessionId),
    ['child', 'adopted', 'ordinary'],
    'the preview plan includes child Sessions in the first-event batch',
  )

  // `needsProjection`: only a row whose completed figures are still missing.
  const settled = warmRow('settled', { stats: { turns: 1 }, tokenUsage: usage(1, 1).tokenUsage })
  const blank = warmRow('blank', { blank: true })
  const unavailableRow = warmRow('unavailable', { statsUnavailable: true, tokenUsage: usage(1, 1).tokenUsage })
  const pending = warmRow('pending')
  const projectionPlan = planSessionWarmup([settled, blank, unavailableRow, pending], { warmLimit: 10 })
  eq(
    projectionPlan.projectionRows.map((row) => row.sessionId),
    ['pending'],
    'projection warms only rows that still lack their completed figures',
  )

  // An in-flight read (same cache key another response already started) must
  // not be planned twice.
  const inflightKeys = []
  const dedupPlan = planSessionWarmup(
    [warmRow('p1', { updatedAt: 3000 }), warmRow('p2', { updatedAt: 2000 }), warmRow('p3', { updatedAt: 1000 })],
    {
      warmLimit: 10,
      isInflight(key) {
        inflightKeys.push(key)
        return key.startsWith('projections|p2|')
      },
    },
  )
  eq(
    dedupPlan.projectionRows.map((row) => row.sessionId),
    ['p1', 'p3'],
    'an in-flight projection read is not planned again',
  )
  ok(
    inflightKeys.some((key) => key.startsWith('projections|p2|')),
    'the plan asks the caller about the real projection cache key',
  )
  const firstDedupPlan = planSessionWarmup([warmRow('f1'), warmRow('f2')], {
    isInflight: (key) => key.startsWith('first|f2|'),
  })
  eq(
    firstDedupPlan.firstEventRows.map((row) => row.sessionId),
    ['f1'],
    'an in-flight first-event read is not planned again',
  )

  // First-event candidates: a known prompt plus a still-unknown opening edge.
  const prompted = warmRow('prompted')
  const neverPrompted = warmRow('never-prompted', { lastPromptAt: null })
  const hasFirst = warmRow('has-first', { firstUserAt: 10 })
  const gaveUp = warmRow('gave-up', { firstUnavailable: true })
  const firstPlan = planSessionWarmup([prompted, neverPrompted, hasFirst, gaveUp], { warmLimit: 10 })
  eq(
    firstPlan.firstEventRows.map((row) => row.sessionId),
    ['prompted'],
    'first-event warms only prompted rows whose opening message is still missing',
  )
  eq(
    firstPlan.projectionRows.map((row) => row.sessionId),
    ['prompted', 'never-prompted', 'has-first', 'gave-up'],
    'the first-event filter does not leak into the projection batch',
  )

  // `warmLimit` cuts each batch independently, newest first.
  const many = [
    warmRow('w1', { updatedAt: 4000 }),
    warmRow('w2', { updatedAt: 3000 }),
    warmRow('w3', { updatedAt: 2000 }),
    warmRow('w4', { updatedAt: 1000 }),
  ]
  const limited = planSessionWarmup(many, { warmLimit: 2 })
  eq(
    limited.projectionRows.map((row) => row.sessionId),
    ['w1', 'w2'],
    'projection warmup is cut to the warmLimit newest rows',
  )
  eq(
    limited.firstEventRows.map((row) => row.sessionId),
    ['w1', 'w2'],
    'first-event warmup is cut to the warmLimit newest rows',
  )
  eq(planSessionWarmup(many, { warmLimit: 0 }).projectionRows, [], 'a zero warmLimit plans no projection work')

  const { service, controller, fileIndex, provider, ensured } = makeService()
  const first = await service.summary()
  eq(ensured(), 1, 'the workspace pump baseline is requested once')
  eq(controller.calls.list, 1, 'summary performs exactly one session list call')
  eq(first.sessionsAvailable, true, 'the session API is reported available')
  eq(first.revision, 1, 'the first response starts at revision 1')
  eq(
    first.workspaces.map((workspace) => workspace.id),
    ['w1', 'w2'],
    'summary preserves workspace order',
  )

  const w1 = first.workspaces.find((workspace) => workspace.id === 'w1')
  const w2 = first.workspaces.find((workspace) => workspace.id === 'w2')
  eq(w1.sessionCount, 1, 'w1 default scope excludes archived and subagent sessions')
  eq(w1.subagentCount, 1, 'w1 counts the direct child session')
  eq(w1.totalTokens, 15, 'w1 token total is the completed usage sum')
  eq(w1.turnCount, 2, 'w1 turn count comes from sessionStats')
  eq(w1.modelDurationMs, 1500, 'w1 model duration comes from sessionStats.llmMs')
  eq(w1.timeSpanMs, null, 'a single user message has no time span')
  eq(w1.latestSession.id, 's1', 'w1 latest session is the newest unarchived session')
  eq(w1.latestUserText, 'Do A', 'w1 latest instruction comes from the event page')
  eq(w1.latestAssistantLine, 'A done', 'w1 latest assistant line is a completed message')
  eq(
    w1.status,
    { busy: true, pending: true, unread: false, replySeq: 1500 },
    'w1 status reflects running/pending and the completed reply marker',
  )
  eq(w1.fileCount, 2, 'w1 file count comes from the file index')
  eq(
    w1.updatedAt,
    Date.parse('2026-01-01T00:00:00.000Z'),
    'w1 updatedAt uses the max of session/file/workspace timestamps',
  )

  eq(w2.sessionCount, 2, 'w2 counts both ordinary sessions')
  eq(w2.totalTokens, null, 'a session without tokenUsage makes w2 total null, not partial')
  eq(w2.turnCount, null, 'a session without sessionStats makes w2 turns null')
  eq(w2.modelDurationMs, null, 'a session without sessionStats makes w2 duration null')
  eq(w2.latestSession.id, 's2', 'w2 latest session is the newest prompt')
  eq(w2.latestUserText, 'Do B', 'w2 latest instruction is available')
  eq(w2.status.busy, false, 'w2 is not busy')
  eq(w2.fileCount, 1, 'w2 file count is available')

  ok(controller.calls.projections >= 3, 'summary reads projection-excluded sessionStats')
  ok(controller.calls.events >= 2, 'summary reads bounded event pages for latest text')
  ok(controller.calls.state >= 1, 'summary reads passive state for live sessions only')

  const second = await service.summary()
  eq(second.revision, first.revision, 'identical data keeps the revision stable')
  eq(controller.calls.list, 2, 'each summary re-reads the lightweight session list')
  const stateCallsAfterWarm = controller.calls.state
  await service.summary()
  eq(controller.calls.state, stateCallsAfterWarm, 'passive state is cached within its TTL')

  const included = await service.summary({ includeArchived: true })
  const includedW1 = included.workspaces.find((workspace) => workspace.id === 'w1')
  eq(includedW1.sessionCount, 2, 'includeArchived adds the archived ordinary session')
  eq(includedW1.totalTokens, 115, 'includeArchived includes archived tokens')
  eq(includedW1.turnCount, 11, 'includeArchived includes archived turns')
  eq(includedW1.latestSession.id, 's1', 'latestSession stays unarchived even when archives are counted')
  ok(included.revision > second.revision, 'a scope-data change advances revision')

  // The returned data changes with the archive scope, so the revision advances
  // when the scope changes; repeating either scope must stay stable.
  const back = await service.summary()
  const backAgain = await service.summary()
  eq(backAgain.revision, back.revision, 'repeating the default scope keeps revision stable')
  const includedAgain = await service.summary({ includeArchived: true })
  const includedAgainTwice = await service.summary({ includeArchived: true })
  eq(includedAgainTwice.revision, includedAgain.revision, 'repeating an included scope keeps revision stable')

  const cards = await service.cards({ ids: ['w1'], limitFiles: 1 })
  eq(cards.provider, 'fixture-files', 'cards expose the provider id')
  eq(cards.cards.length, 1, 'cards only return requested ids')
  const card = cards.cards[0]
  eq(
    card.files.map((file) => file.name),
    ['a.txt'],
    'cards apply the provider limit',
  )
  eq(card.latestSessionTitle, 'Alpha', 'card carries the latest session title')
  eq(card.latestUserText, 'Do A', 'card carries the latest instruction')
  eq(card.latestAssistantLine, 'A done', 'card carries the latest completed assistant line')
  eq(card.status.busy, true, 'card carries busy state')
  eq(card.filesReady, true, 'card reports file readiness')
  eq(card.fileCount, 2, 'card carries the file count')

  const cardsAgain = await service.cards({ ids: ['w1'], limitFiles: 1 })
  eq(cardsAgain.revision, cards.revision, 'an identical card request keeps revision stable')

  const subset = await service.summary({ ids: ['w2'] })
  eq(
    subset.workspaces.map((workspace) => workspace.id),
    ['w2'],
    'summary ids filter the batch',
  )
  eq(subset.workspaces[0].latestUserText, 'Do B', 'filtered summary keeps the latest text')

  // File mutations invalidate the cache through the service.
  service.invalidatePaths(['D:\\A\\sub\\new.txt'])
  eq(fileIndex.calls.invalidate.length, 1, 'file mutations invalidate the workspace index')
  service.invalidateAll()
  eq(fileIndex.calls.invalidateAll, 1, 'trash/undo paths can invalidate every workspace')

  // The response never carries a session log or a message body collection.
  const serialized = JSON.stringify(first)
  ok(!serialized.includes('"records"'), 'summary does not leak session records')
  ok(!serialized.includes('"usage"'), 'summary does not leak raw usage payloads')
  ok(serialized.length < 8000, 'the batch payload stays small')

  // A summary with a zero budget returns null when the projections have not
  // arrived yet, then fills from the background cache.
  const delayed = makeService({ controllerOptions: { projectionDelayMs: 60 } })
  const cold = await delayed.service.summary({ budgetMs: 0 })
  const coldW1 = cold.workspaces.find((workspace) => workspace.id === 'w1')
  eq(coldW1.turnCount, null, 'an unwarmed projection stays null under a zero budget')
  ok(coldW1.pending.turns === true, 'the unwarmed state is marked pending')
  await delayed.service.idle()
  const warm = await delayed.service.summary()
  const warmW1 = warm.workspaces.find((workspace) => workspace.id === 'w1')
  eq(warmW1.turnCount, 2, 'the cached projection fills the next summary')
  eq(warmW1.modelDurationMs, 1500, 'the cached projection fills duration')
  ok(warm.revision > cold.revision, 'warm data advances revision')

  // Session API absent: file/workspace information still renders; session
  // fields stay null instead of pretending zero sessions.
  const broken = makeService({ controllerOptions: { listError: true } })
  const unavailable = await broken.service.summary()
  eq(unavailable.sessionsAvailable, false, 'a list failure is reported')
  ok(unavailable.sessionsError, 'the list failure reason is retained')
  const brokenW1 = unavailable.workspaces.find((workspace) => workspace.id === 'w1')
  eq(brokenW1.sessionCount, null, 'sessionCount is null without the Session API, not 0')
  eq(brokenW1.totalTokens, null, 'tokens are null without the Session API')
  eq(brokenW1.fileCount, 2, 'file count still works without the Session API')
  eq(brokenW1.status.busy, false, 'busy is false when unknown')

  service.dispose()
  await assert.rejects(() => service.summary(), /已释放/, 'disposed service rejects new work')

  // -------------------------------------------------------------------------
  // Live preview pump: the Host keeps a passive follow warm for the running
  // Session, folds its frames with the card helpers and exposes `live` on
  // the metrics row. Only folded frames are ever reported.
  // -------------------------------------------------------------------------
  const liveWorkspaces = [{ id: 'live-w', path: 'D:\\LIVE', title: 'Live', sessionIds: ['live-1'] }]

  function liveSession(id, options = {}) {
    return {
      sessionId: id,
      cwd: 'D:\\LIVE',
      running: options.running === true,
      blank: false,
      agentAvailable: false,
      updatedAt: options.updatedAt || 1000,
      projections: {
        asOfSeq: 11,
        values: {
          ...usage(1, 1),
          sessionStats: { turns: 1, llmMs: 100 },
          sessionListMetadata: { blank: false, lastPromptAt: options.lastPromptAt || 1000 },
          title: options.title || id,
        },
      },
    }
  }

  function makeLiveController(items) {
    const running = new Set(items.filter((item) => item.running === true).map((item) => item.sessionId))
    return {
      running,
      calls: { list: 0 },
      async list() {
        this.calls.list += 1
        return {
          items: items.map((item) => ({
            ...item,
            running: running.has(item.sessionId),
            agentAvailable: running.has(item.sessionId),
          })),
        }
      },
      async projections() {
        return { asOfSeq: 11, values: {} }
      },
      async events() {
        return { cursor: 11, records: [], hasMore: false }
      },
      async state({ sessionId }) {
        return { cursor: 11, active: true, running: running.has(sessionId), queue: [], pendingInput: [] }
      },
    }
  }

  function makeLiveFollow() {
    const calls = { start: [], drain: [], stop: [] }
    const queues = new Map()
    const queueFor = (sessionId) => {
      let queue = queues.get(sessionId)
      if (!queue) {
        queue = []
        queues.set(sessionId, queue)
      }
      return queue
    }
    return {
      calls,
      push(sessionId, frames) {
        queueFor(sessionId).push(...frames)
      },
      start(sessionId) {
        calls.start.push(sessionId)
        queueFor(sessionId)
        return { summary: { sessionId }, created: true }
      },
      drain(sessionId, cursor) {
        calls.drain.push({ sessionId, cursor })
        if (!queues.has(sessionId)) return { missing: true, frames: [], cursor: 0, finished: true }
        const queue = queues.get(sessionId)
        const from = Number(cursor) > 0 ? Number(cursor) : 0
        return { frames: queue.slice(from), cursor: queue.length, finished: false }
      },
      stop(sessionId) {
        calls.stop.push(sessionId)
        queues.delete(sessionId)
        return { stopped: true }
      },
    }
  }

  function liveSnapshot(stream, records = []) {
    return { type: 'snapshot', assistantStream: { revision: 1, activeAttempt: { stream } }, records }
  }
  function emptyLiveSnapshot() {
    return { type: 'snapshot', assistantStream: { revision: 1 }, records: [] }
  }
  function liveStream(frame) {
    return { type: 'assistant-stream', frame }
  }
  function textDelta(text) {
    return liveStream({ type: 'chunk', chunk: { type: 'text-delta', text } })
  }

  async function waitFor(label, predicate, timeoutMs = 2000) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (predicate()) return
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    throw new Error('timed out waiting for ' + label)
  }

  function makeLiveService(controller, liveFollow, options = {}) {
    const fileIndex = makeFileIndex()
    return createWorkspaceMetricsService({
      sessionController: () => controller,
      workspaceViews: () => options.workspaces || liveWorkspaces,
      archivedSessionIds: () => [],
      ensureWorkspaces: async () => {},
      fileIndex,
      fileProvider: makeProvider(fileIndex),
      summaryBudgetMs: 1000,
      summaryFileWaitMs: 100,
      stateTtlMs: 5000,
      liveFollow,
      livePreviewIntervalMs: options.intervalMs || 300,
      livePreviewLimit: options.limit || 8,
      now: options.now,
    })
  }

  // 1. A running Session gets a warm pump; its folded reasoning row and answer
  // text ride the metrics row.
  const liveController = makeLiveController([
    liveSession('live-1', { running: true, updatedAt: 2000, lastPromptAt: 2000 }),
  ])
  const liveFollow = makeLiveFollow()
  liveFollow.push('live-1', [liveSnapshot([{ type: 'reasoning-chunks', texts: ['先检查工作区。\n\n'] }])])
  const liveService = makeLiveService(liveController, liveFollow)
  liveService.start()
  await liveService.summary()
  await waitFor('the live pump to start and drain', () => {
    return liveFollow.calls.start.length > 0 && liveFollow.calls.drain.length > 0
  })
  const reasoningResult = await liveService.summary()
  const reasoningRow = reasoningResult.workspaces.find((workspace) => workspace.id === 'live-w')
  eq(liveFollow.calls.start, ['live-1'], 'the pump starts for the running Session')
  eq(reasoningRow.activeSessionId, 'live-1', 'the row names the followed running Session')
  eq(reasoningRow.live.sessionId, 'live-1', 'live names the followed Session')
  eq(
    reasoningRow.live.process,
    [{ kind: 'reasoning', label: '思考', detail: '先检查工作区。', state: 'running' }],
    'live.process carries the folded reasoning row in the exact client shape',
  )
  eq(reasoningRow.live.text, '', 'live.text is empty until the answer starts')

  liveFollow.push('live-1', [textDelta('正在处理')])
  await waitFor('the text-delta drain', () => liveFollow.calls.drain.length >= 2)
  const liveResult = await liveService.summary()
  const liveRow = liveResult.workspaces.find((workspace) => workspace.id === 'live-w')
  eq(liveRow.live.text, '正在处理', 'live.text carries the folded text-delta answer')
  ok(Number.isFinite(liveRow.live.updatedAt), 'live.updatedAt is the last folded frame time')
  ok(liveRow.live.text.length <= 800, 'live text is capped at 800 characters')
  ok(liveRow.live.process.length <= 3, 'live process rows are capped at three')
  ok(
    liveResult.revision > reasoningResult.revision,
    'live content advances the revision so the sinceRevision poll is not skipped',
  )

  // 2. When the Session stops running, the accumulator is dropped and the pump
  // is stopped; the timer has nothing left to do.
  liveController.running.delete('live-1')
  const stoppedResult = await liveService.summary()
  const stoppedRow = stoppedResult.workspaces.find((workspace) => workspace.id === 'live-w')
  eq(liveFollow.calls.stop, ['live-1'], 'a stopped Session stops its pump')
  eq(stoppedRow.live, null, 'live clears when the Session stops running')
  eq(stoppedRow.activeSessionId, null, 'the idle workspace has no live target')
  const drainsAfterStop = liveFollow.calls.drain.length
  await new Promise((resolve) => setTimeout(resolve, 350))
  eq(liveFollow.calls.drain.length, drainsAfterStop, 'the live timer stops when no workspace is running')
  liveService.dispose()

  // 3. Nothing runs for an idle workspace, and a service without the pump
  // adapter still serves metrics with no `live` payload and no crash.
  const idleController = makeLiveController([liveSession('idle-1', { running: false })])
  const idleFollow = makeLiveFollow()
  const idleService = makeLiveService(idleController, idleFollow)
  idleService.start()
  const idleResult = await idleService.summary()
  const idleRow = idleResult.workspaces.find((workspace) => workspace.id === 'live-w')
  await new Promise((resolve) => setTimeout(resolve, 350))
  eq(idleFollow.calls.start, [], 'no pump is started for a non-running Session')
  eq(idleFollow.calls.drain, [], 'the live loop does not drain without a running Session')
  eq(idleRow.live, null, 'an idle workspace reports live null')
  idleService.dispose()

  const noAdapterController = makeLiveController([liveSession('live-1', { running: true, updatedAt: 2000 })])
  const noAdapterService = makeLiveService(noAdapterController, null)
  noAdapterService.start()
  const noAdapterResult = await noAdapterService.summary()
  const noAdapterRow = noAdapterResult.workspaces.find((workspace) => workspace.id === 'live-w')
  eq(noAdapterRow.live, undefined, 'without a pump adapter the row omits live instead of inventing one')
  noAdapterService.dispose()

  // 4. Disposal stops the pump and the live timer.
  const disposeController = makeLiveController([liveSession('dispose-1', { running: true, updatedAt: 3000 })])
  const disposeFollow = makeLiveFollow()
  disposeFollow.push('dispose-1', [textDelta('临时文本')])
  const disposeService = makeLiveService(disposeController, disposeFollow)
  disposeService.start()
  await disposeService.summary()
  await waitFor('the disposable pump to drain', () => disposeFollow.calls.drain.length > 0)
  const drainsBeforeDispose = disposeFollow.calls.drain.length
  disposeService.dispose()
  eq(disposeFollow.calls.stop, ['dispose-1'], 'dispose stops every warm pump')
  await new Promise((resolve) => setTimeout(resolve, 350))
  eq(disposeFollow.calls.drain.length, drainsBeforeDispose, 'dispose stops the live timer')
  await assert.rejects(() => disposeService.summary(), /已释放/, 'the disposed live service rejects new work')

  // 5. The preview cap bounds concurrent Host follows. A de-selected busy
  // workspace keeps its place instead of being stopped/restarted every poll.
  const cappedWorkspaces = [
    { id: 'live-w', path: 'D:\\LIVE', title: 'Live', sessionIds: ['live-1'] },
    { id: 'live-w2', path: 'D:\\LIVE2', title: 'Live 2', sessionIds: ['live-2'] },
  ]
  const cappedController = makeLiveController([
    liveSession('live-1', { running: true, updatedAt: 2000, lastPromptAt: 2000 }),
    liveSession('live-2', { running: true, updatedAt: 3000, lastPromptAt: 3000 }),
  ])
  const cappedFollow = makeLiveFollow()
  const cappedService = makeLiveService(cappedController, cappedFollow, {
    workspaces: cappedWorkspaces,
    limit: 1,
  })
  cappedService.start()
  await cappedService.summary()
  await waitFor('the capped pump', () => cappedFollow.calls.start.length === 1)
  await new Promise((resolve) => setTimeout(resolve, 350))
  await cappedService.summary()
  await new Promise((resolve) => setTimeout(resolve, 350))
  eq(cappedFollow.calls.start.length, 1, 'livePreviewLimit starts at most one warm pump')
  eq(cappedFollow.calls.stop.length, 0, 'a de-selected busy workspace is not churned by the cap')
  cappedService.dispose()

  // 6. A finished follow (the Host can end it on error while the Session keeps
  // running) is released and restarted from cursor 0, so the preview keeps
  // updating instead of freezing on the last buffered frame.
  const restartController = makeLiveController([liveSession('restart-1', { running: true, updatedAt: 4000 })])
  const restartQueues = [[textDelta('第一次')], [liveStream({ type: 'start' }), textDelta('第二次')]]
  const restartFollow = {
    calls: { start: [], drain: [], stop: [] },
    start(sessionId) {
      this.calls.start.push(sessionId)
      return { summary: { sessionId }, created: true }
    },
    drain(sessionId, cursor) {
      this.calls.drain.push({ sessionId, cursor })
      const queue = restartQueues[this.calls.start.length - 1] || []
      const from = Number(cursor) > 0 ? Number(cursor) : 0
      return {
        frames: queue.slice(from),
        cursor: queue.length,
        // The first follow ends after delivering its frame, mid-turn.
        finished: this.calls.drain.length === 1,
      }
    },
    stop(sessionId) {
      this.calls.stop.push(sessionId)
      return { stopped: true }
    },
  }
  const restartService = makeLiveService(restartController, restartFollow)
  restartService.start()
  await restartService.summary()
  await waitFor('the finished pump to restart', () => {
    return restartFollow.calls.start.length >= 2 && restartFollow.calls.drain.length >= 2
  })
  const restartedResult = await restartService.summary()
  const restartedRow = restartedResult.workspaces.find((workspace) => workspace.id === 'live-w')
  eq(restartFollow.calls.start, ['restart-1', 'restart-1'], 'a finished pump is started again from scratch')
  eq(restartFollow.calls.stop, ['restart-1'], 'the finished owned pump is released')
  eq(restartedRow.live.text, '第二次', 'frames from the restarted pump reach live.text')
  restartService.dispose()

  // 7. A pre-existing (client-owned) pump is drained but never stopped — not on
  // idle and not on dispose.
  const borrowedController = makeLiveController([liveSession('borrowed-1', { running: true, updatedAt: 5000 })])
  const borrowedFollow = {
    calls: { start: [], drain: [], stop: [] },
    start(sessionId) {
      this.calls.start.push(sessionId)
      return { summary: { sessionId, existing: true }, created: false }
    },
    drain(sessionId, cursor) {
      this.calls.drain.push({ sessionId, cursor })
      const from = Number(cursor) > 0 ? Number(cursor) : 0
      const frames = from === 0 ? [textDelta('借用文本')] : []
      return { frames, cursor: from === 0 ? 1 : from, finished: false }
    },
    stop(sessionId) {
      this.calls.stop.push(sessionId)
      return { stopped: true }
    },
  }
  const borrowedService = makeLiveService(borrowedController, borrowedFollow)
  borrowedService.start()
  await borrowedService.summary()
  await waitFor('the borrowed pump to drain', () => borrowedFollow.calls.drain.length > 0)
  const borrowedResult = await borrowedService.summary()
  const borrowedRow = borrowedResult.workspaces.find((workspace) => workspace.id === 'live-w')
  eq(borrowedRow.live.text, '借用文本', 'a pre-existing pump is still drained for the preview')
  borrowedController.running.delete('borrowed-1')
  const borrowedIdle = await borrowedService.summary()
  const borrowedIdleRow = borrowedIdle.workspaces.find((workspace) => workspace.id === 'live-w')
  eq(borrowedFollow.calls.stop, [], 'the service never stops a pre-existing pump')
  eq(borrowedIdleRow.live, null, 'live clears for a borrowed pump when the Session stops')
  borrowedService.dispose()
  eq(borrowedFollow.calls.stop, [], 'dispose never stops a pre-existing pump')

  // 8. A restarted pump's empty snapshot keeps the previous answer only while
  // the last folded frame is young (< 120 s); an older answer is not resurrected.
  const staleClock = { value: 1_000_000 }
  const staleController = makeLiveController([liveSession('stale-1', { running: true, updatedAt: 6000 })])
  const staleQueues = [[textDelta('旧答案')], [emptyLiveSnapshot()], [emptyLiveSnapshot()]]
  const staleFollow = {
    calls: { start: [], drain: [], stop: [] },
    start(sessionId) {
      this.calls.start.push(sessionId)
      return { summary: { sessionId }, created: true }
    },
    drain(sessionId, cursor) {
      this.calls.drain.push({ sessionId, cursor })
      const queue = staleQueues[this.calls.start.length - 1] || []
      const from = Number(cursor) > 0 ? Number(cursor) : 0
      return {
        frames: queue.slice(from),
        cursor: queue.length,
        // The first two follows end so the service reconnects with an empty
        // snapshot; the third attachment stays open.
        finished: this.calls.drain.length <= 2,
      }
    },
    stop(sessionId) {
      this.calls.stop.push(sessionId)
      return { stopped: true }
    },
  }
  const staleService = makeLiveService(staleController, staleFollow, { now: () => staleClock.value })
  staleService.start()
  await staleService.summary()
  await waitFor('the first stale-preview frame', () => staleFollow.calls.drain.length >= 1)
  staleClock.value = 1_060_000
  await waitFor('the young reconnect snapshot', () => staleFollow.calls.drain.length >= 2)
  const youngResult = await staleService.summary()
  const youngRow = youngResult.workspaces.find((workspace) => workspace.id === 'live-w')
  eq(youngRow.live.text, '旧答案', 'a young empty snapshot keeps the previous answer')
  staleClock.value = 1_121_000
  await waitFor('the stale reconnect snapshot', () => staleFollow.calls.drain.length >= 3)
  const staleResult = await staleService.summary()
  const staleRow = staleResult.workspaces.find((workspace) => workspace.id === 'live-w')
  eq(staleRow.live, null, 'an empty snapshot older than 120 s clears the previous answer')
  staleService.dispose()

  // 9. Startup hygiene: start() defers background warmup past DSH boot, and
  // background ticks stay strictly bounded (low warmLimit, concurrency=1,
  // no full-history firstEvents reads, and peek-only file stats).
  {
    const bootWorkspaces = Array.from({ length: 10 }, (_, idx) => ({
      id: `boot-w${idx}`,
      path: `D:\\BOOT\\w${idx}`,
      title: `Boot ${idx}`,
      sessionIds: [],
    }))
    const bootSessions = []
    for (let i = 0; i < 40; i += 1) {
      const ws = bootWorkspaces[i % bootWorkspaces.length]
      const sid = `boot-s${i}`
      ws.sessionIds.push(sid)
      bootSessions.push({
        sessionId: sid,
        cwd: ws.path,
        running: false,
        blank: false,
        agentAvailable: false,
        updatedAt: 100_000 - i * 1000,
        projections: {
          asOfSeq: 50,
          values: {
            sessionListMetadata: { blank: false, lastPromptAt: 100_000 - i * 1000 },
            title: sid,
          },
        },
      })
    }

    const bootCalls = { list: 0, projections: 0, firstEvents: 0, latestEvents: 0, fileGet: 0, filePeek: 0, maxConc: 0 }
    let activeIo = 0
    const bootController = {
      async list() {
        bootCalls.list += 1
        return { items: bootSessions }
      },
      async projections() {
        bootCalls.projections += 1
        activeIo += 1
        bootCalls.maxConc = Math.max(bootCalls.maxConc, activeIo)
        await new Promise((r) => setTimeout(r, 15))
        activeIo -= 1
        return { asOfSeq: 50, values: { sessionStats: { turns: 2, llmMs: 100 }, ...usage(10, 5) } }
      },
      async events(req) {
        if (req && req.throughSeq !== undefined) bootCalls.firstEvents += 1
        else bootCalls.latestEvents += 1
        activeIo += 1
        bootCalls.maxConc = Math.max(bootCalls.maxConc, activeIo)
        await new Promise((r) => setTimeout(r, 15))
        activeIo -= 1
        return { cursor: 50, records: [], hasMore: false }
      },
    }
    const bootFileIndex = {
      async get() {
        bootCalls.fileGet += 1
        return { ready: true, fileCount: 1, files: [], lastMtime: 1000, scannedAt: 1000 }
      },
      peek() {
        bootCalls.filePeek += 1
        return { ready: true, fileCount: 1, files: [], lastMtime: 1000, scannedAt: 1000 }
      },
      invalidate() {},
      invalidateAll() {},
      dispose() {},
    }

    // 9a. Default start() must NOT hit sessionController or fileIndex immediately during DSH boot.
    const deferredSvc = createWorkspaceMetricsService({
      sessionController: () => bootController,
      workspaceViews: () => bootWorkspaces,
      archivedSessionIds: () => [],
      ensureWorkspaces: async () => {},
      fileIndex: bootFileIndex,
      fileProvider: makeProvider(bootFileIndex),
    })
    deferredSvc.start()
    await new Promise((r) => setTimeout(r, 120))
    eq(bootCalls.list, 0, 'start() does not immediately call sessionController.list at t=0ms')
    eq(bootCalls.projections, 0, 'start() does not immediately enqueue projection reads at t=0ms')
    eq(bootCalls.fileGet, 0, 'start() does not immediately scan workspace files at t=0ms')
    deferredSvc.dispose()

    // 9b. When the deferred background tick fires, it stays strictly throttled.
    const bgSvc = createWorkspaceMetricsService({
      sessionController: () => bootController,
      workspaceViews: () => bootWorkspaces,
      archivedSessionIds: () => [],
      ensureWorkspaces: async () => {},
      fileIndex: bootFileIndex,
      fileProvider: makeProvider(bootFileIndex),
      initialWarmDelayMs: 20,
      backgroundIntervalMs: 60_000,
    })
    bgSvc.start()
    await waitFor('deferred background warmup to run', () => bootCalls.list >= 1)
    await bgSvc.idle()
    bgSvc.dispose()

    ok(
      bootCalls.projections > 0 && bootCalls.projections <= 8,
      `background warmup caps projections to <=8 (got ${bootCalls.projections})`,
    )
    eq(bootCalls.firstEvents, 0, 'background warmup skips full-history firstEvents reads')
    ok(bootCalls.latestEvents <= 6, `background warmup caps idle latestEvents to <=6 (got ${bootCalls.latestEvents})`)
    eq(bootCalls.maxConc, 1, 'background warmup serializes heavy session reads to concurrency=1')
    eq(bootCalls.fileGet, 0, 'background warmup does not trigger disk fileIndex.get scans')
    ok(bootCalls.filePeek >= bootWorkspaces.length, 'background warmup peeks cached file stats instead')
  }

  console.log(`\nworkspace metrics service smoke: ${checks} checks passed`)
})().catch((error) => {
  console.error(error)
  process.exit(1)
})

// M9.3 lazy session-level statistics: pure row shape/sort/archive rules plus the
// Host service (`workspaceSessions`). Fixtures only; no Host and no real user
// Session is touched. The suite also proves that the lazy endpoint never leaks
// logs/file counts and that `latestAssistantText` is completed-only.
import { strict as assert } from 'node:assert'
import {
  applyEventPage,
  applyProjections,
  applySessionState,
  buildWorkspaceSessions,
  normalizeSessionSummary,
  startText,
} from '../lib/workspace-metrics.js'
import { createWorkspaceMetricsService } from '../lib/workspace-metrics-service.js'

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
function stats(turns, llmMs) {
  return { sessionStats: { turns, llmMs, steps: turns } }
}
function projectionValues(title, lastPromptAt, extra = {}) {
  return {
    sessionListMetadata: { blank: false, lastPromptAt },
    ...(title ? { title } : {}),
    ...extra,
  }
}
function item(id, options = {}) {
  return {
    sessionId: id,
    cwd: options.cwd || 'D:\\A',
    running: options.running === true,
    blank: options.blank === true,
    agentAvailable: options.running === true,
    updatedAt: options.updatedAt === undefined ? 1000 : options.updatedAt,
    ...(options.parentSessionId ? { parentSessionId: options.parentSessionId } : {}),
    ...(options.origin ? { origin: options.origin } : {}),
    projections: {
      asOfSeq: options.asOfSeq === undefined ? 10 : options.asOfSeq,
      values: options.values || {},
    },
  }
}
function row(id, options = {}) {
  const normalized = normalizeSessionSummary(item(id, options))
  assert.ok(normalized, 'fixture row ' + id)
  if (options.values) applyProjections(normalized, options.values, 10)
  if (options.events) applyEventPage(normalized, options.events, { mode: 'both' })
  if (options.state) applySessionState(normalized, options.state, 1)
  return normalized
}
function eventRecord(seq, time, type, data) {
  return { type: 'event', event: { type, seq, time, data } }
}
function userEvent(seq, time, text) {
  return eventRecord(seq, time, 'user/message', {
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text }],
  })
}
function assistantEvent(seq, time, text) {
  return eventRecord(seq, time, 'assistant/message', {
    turn: 1,
    step: 1,
    message: { role: 'assistant', content: [{ type: 'text', text }] },
  })
}
function attemptEvent(seq, time, text) {
  // An in-flight attempt has stream frames, not an assembled message.
  return eventRecord(seq, time, 'assistant/attempt', { turn: 2, step: 1, stream: [{ type: 'text', text }] })
}

console.log('workspace sessions smoke\n')

// ---------------------------------------------------------------------------
// Pure rows: every field, null-not-zero, blank zeroes, archive scope, sort.
// ---------------------------------------------------------------------------
{
  const s1 = row('s1', {
    running: true,
    updatedAt: 2000,
    values: projectionValues('Alpha', 2000, {
      ...usage(10, 5),
      ...stats(2, 1500),
      subagentCatalog: [{ id: 'ext-1', createdAt: 1 }],
    }),
    events: [userEvent(1, 1000, 'Do A'), userEvent(2, 2000, 'More A')],
    state: { pendingInput: ['approval'], queue: [] },
  })
  const s2 = row('s2', {
    updatedAt: 4000,
    values: projectionValues('Beta', 4000),
  })
  const s3 = row('s3', {
    blank: true,
    updatedAt: 1000,
    values: { sessionListMetadata: { blank: true, lastPromptAt: null } },
  })
  const s4 = row('s4', {
    updatedAt: 5000,
    values: projectionValues('Archived', 5000, { ...usage(100, 0), ...stats(9, 9000) }),
  })
  const s5 = row('s5', {
    parentSessionId: 's1',
    origin: 'subagent',
    updatedAt: 2600,
    values: projectionValues('', 2600, { ...usage(999, 999), ...stats(9, 9000) }),
  })
  const s6 = row('s6', {
    parentSessionId: 's4',
    origin: 'subagent',
    updatedAt: 5500,
    values: projectionValues('', 5500, { ...usage(1, 1), ...stats(1, 1) }),
  })
  const all = [s1, s2, s3, s4, s5, s6]

  const sessions = buildWorkspaceSessions({ sessions: all, archivedSessionIds: ['s4'] })
  eq(
    sessions.map((entry) => entry.id),
    ['s6', 's2', 's5', 's1', 's3'],
    'default scope excludes only explicitly archived Sessions',
  )
  const byId = new Map(sessions.map((entry) => [entry.id, entry]))
  const alpha = byId.get('s1')

  eq(
    alpha,
    {
      id: 's1',
      title: 'Alpha',
      updatedAt: 2000,
      archived: false,
      pinned: false,
      pinnedOrder: null,
      parentSessionId: null,
      workspaceMember: false,
      origin: null,
      turnCount: 2,
      subagentCount: 2,
      totalTokens: 15,
      modelDurationMs: 1500,
      timeSpanMs: 1000,
      status: { busy: true, pending: true, unread: false, replySeq: 1500 },
    },
    'a session row carries exactly the session-level statistics',
  )

  const beta = byId.get('s2')
  eq(beta.title, 'Beta', 'title comes from the list projection')
  eq(beta.turnCount, null, 'missing sessionStats is null, not zero turns')
  eq(beta.totalTokens, null, 'missing tokenUsage is null, not zero tokens')
  eq(beta.modelDurationMs, null, 'missing sessionStats is null, not zero duration')
  eq(beta.timeSpanMs, null, 'a Session without the first user fact has no time span')
  eq(
    beta.status,
    { busy: false, pending: false, unread: false, replySeq: null },
    'unknown completed work leaves replySeq null',
  )

  const blank = byId.get('s3')
  eq(blank.turnCount, 0, 'a blank Session has exactly zero completed turns')
  eq(blank.totalTokens, 0, 'a blank Session has exactly zero tokens')
  eq(blank.modelDurationMs, 0, 'a blank Session has exactly zero model duration')
  eq(blank.timeSpanMs, null, 'a blank Session has no time span')
  eq(blank.status.replySeq, 0, 'a blank Session has a zero reply marker')
  eq(blank.title, null, 'a missing title stays null')

  const child = byId.get('s5')
  eq(child.parentSessionId, 's1', 'a child Session carries its parent id')
  eq(child.subagentCount, 0, 'a child Session has no counted children')
  eq(child.turnCount, 9, 'a child Session keeps its own completed turns')
  eq(child.totalTokens, 1998, 'a child Session keeps its own tokens')

  const included = buildWorkspaceSessions({
    sessions: all,
    archivedSessionIds: ['s4'],
    includeArchived: true,
  })
  eq(
    included.map((entry) => entry.id),
    ['s6', 's4', 's2', 's5', 's1', 's3'],
    'includeArchived adds archived Sessions, still newest first',
  )
  const includedById = new Map(included.map((entry) => [entry.id, entry]))
  eq(includedById.get('s4').archived, true, 'an archived Session is marked archived')
  eq(includedById.get('s6').archived, false, 'a child does not inherit its archived parent')
  eq(includedById.get('s6').parentSessionId, 's4', 'the child keeps its parent id when included')
  eq(includedById.get('s4').turnCount, 9, 'included archives keep their real figures')
  eq(includedById.get('s1').archived, false, 'a non-archived Session stays unarchived')

  const noArchive = buildWorkspaceSessions({ sessions: all })
  eq(noArchive.length, 6, 'with no archived ids every Session is in scope')
  ok(
    noArchive.every((entry) => entry.archived === false),
    'no archived id means no archived flag',
  )

  // Exact keys are the contract: no file count, no session count, no logs.
  eq(
    Object.keys(alpha).sort(),
    [
      'archived',
      'id',
      'modelDurationMs',
      'origin',
      'parentSessionId',
      'pinned',
      'pinnedOrder',
      'status',
      'subagentCount',
      'timeSpanMs',
      'title',
      'totalTokens',
      'turnCount',
      'updatedAt',
      'workspaceMember',
    ],
    'a session row exposes only the declared fields',
  )
  eq(
    Object.keys(alpha.status).sort(),
    ['busy', 'pending', 'replySeq', 'unread'],
    'the session status carries busy/pending/unread/replySeq',
  )

  const serialized = JSON.stringify(included)
  ok(!serialized.includes('"records"'), 'session rows never carry event records')
  ok(!serialized.includes('"content"'), 'session rows never carry message content')
  ok(!serialized.includes('tokenUsage'), 'session rows never carry raw usage payloads')
  ok(!serialized.includes('fileCount'), 'session rows never carry a file count')
  ok(!serialized.includes('sessionCount'), 'session rows never carry a session count')
  ok(!serialized.includes('"catalog"'), 'session rows never carry the subagent catalog')
  ok(!serialized.includes('turnOutline'), 'session rows never carry the turn outline')

  // A tie on `updatedAt` sorts by the newest prompt, then deterministically by id.
  const tieA = row('t-a', { updatedAt: 1000 })
  const tieB = row('t-b', { updatedAt: 1000 })
  eq(
    buildWorkspaceSessions({ sessions: [tieB, tieA] }).map((entry) => entry.id),
    ['t-a', 't-b'],
    'equal updatedAt falls back to a deterministic id order',
  )
  const promptNewer = row('t-older', {
    updatedAt: 1000,
    values: projectionValues('', 900),
  })
  const promptOld = row('t-prompt-old', {
    updatedAt: 1000,
    values: projectionValues('', 100),
  })
  eq(
    buildWorkspaceSessions({ sessions: [promptOld, promptNewer] }).map((entry) => entry.id),
    ['t-older', 't-prompt-old'],
    'equal updatedAt prefers the newest prompt',
  )

  // One user message is not a span; the span needs two distinct user times.
  const single = row('s-single', {
    updatedAt: 100,
    values: projectionValues('', 1500, { ...usage(1, 1), ...stats(1, 1) }),
    events: [userEvent(1, 1500, 'Only once')],
  })
  eq(buildWorkspaceSessions({ sessions: [single] })[0].timeSpanMs, null, 'a single user message has no time span')

  eq(buildWorkspaceSessions({ sessions: [] }), [], 'an empty workspace returns an empty session list')
  eq(buildWorkspaceSessions({}), [], 'a missing sessions input returns an empty session list')
}

// ---------------------------------------------------------------------------
// `latestAssistantText` is the beginning of the latest COMPLETED reply.
// ---------------------------------------------------------------------------
{
  const completed = row('s-completed', {
    updatedAt: 100,
    values: projectionValues('', 100),
  })
  applyEventPage(
    completed,
    [
      userEvent(1, 1000, 'Explain'),
      attemptEvent(2, 1200, 'partial stream'),
      assistantEvent(3, 1500, '  Opening line.\n\nSecond paragraph.  '),
      attemptEvent(4, 2000, 'a newer partial stream'),
    ],
    { mode: 'both' },
  )
  eq(completed.latestAssistantLine, 'Opening line. Second paragraph.', 'the one-line preview folds the completed reply')
  eq(
    completed.latestAssistantText,
    'Opening line.\n\nSecond paragraph.',
    'latestAssistantText keeps the opening line breaks',
  )
  ok(!completed.latestAssistantText.includes('partial'), 'a streaming attempt never contributes text')

  const streamingOnly = row('s-streaming', {
    updatedAt: 100,
    values: projectionValues('', 100),
  })
  applyEventPage(streamingOnly, [attemptEvent(1, 1000, 'still streaming')], { mode: 'both' })
  eq(streamingOnly.latestAssistantLine, null, 'a stream alone has no completed line')
  eq(streamingOnly.latestAssistantText, null, 'a stream alone has no completed opening text')

  const huge = row('s-huge', { updatedAt: 100, values: projectionValues('', 100) })
  applyEventPage(huge, [assistantEvent(1, 1000, 'BEGIN ' + 'z'.repeat(5000))], { mode: 'both' })
  eq(huge.latestAssistantText.length, 4000, 'the opening text is capped at 4000 characters')
  ok(huge.latestAssistantText.startsWith('BEGIN zzz'), 'truncation keeps the beginning, not the end')
  ok(huge.latestAssistantText.endsWith('…'), 'truncation is marked with an ellipsis')

  eq(startText('  a\r\n\r\nb  '), 'a\n\nb', 'startText normalizes CRLF and trims the edges')
  eq(startText(''), '', 'empty text stays empty')
}

// ---------------------------------------------------------------------------
// Host service: one list call, lazy single-workspace scope, cached warmup.
// ---------------------------------------------------------------------------
const serviceSessions = [
  item('a1', {
    cwd: 'D:\\A',
    running: true,
    updatedAt: 2000,
    values: projectionValues('Alpha', 2000, { ...usage(10, 5), subagentCatalog: [{ id: 'ext-1' }] }),
  }),
  item('a2', {
    cwd: 'D:\\A',
    updatedAt: 4000,
    values: projectionValues('Beta', 3500),
  }),
  item('a3', {
    cwd: 'D:\\A',
    parentSessionId: 'a1',
    origin: 'subagent',
    updatedAt: 3000,
    values: projectionValues('Child', 3000, usage(5, 5)),
  }),
  item('a4', {
    cwd: 'D:\\A',
    updatedAt: 5000,
    values: projectionValues('Archived', 5000, { ...usage(100, 0), ...stats(9, 9000) }),
  }),
  item('b1', {
    cwd: 'D:\\B',
    updatedAt: 1000,
    values: projectionValues('Bee', 1000),
  }),
]

const serviceProjectionValues = {
  a1: { sessionStats: { turns: 2, llmMs: 1500, steps: 3 } },
  a2: {},
  a3: { sessionStats: { turns: 1, llmMs: 500, steps: 1 } },
  a4: { sessionStats: { turns: 9, llmMs: 9000, steps: 9 } },
  b1: {},
}

const serviceEvents = {
  a1: [userEvent(1, 1000, 'Do A'), assistantEvent(2, 1500, 'Answer A')],
  a2: [userEvent(1, 3500, 'Do B'), assistantEvent(2, 3600, 'Answer B\n\nDetails B')],
  a3: [],
  a4: [],
  // A stream is the only assistant activity in w2: it must not become text.
  b1: [userEvent(1, 1000, 'Ask B'), attemptEvent(2, 1200, 'partial B')],
}

function makeController(options = {}) {
  const calls = { list: 0, projections: 0, events: 0, state: 0 }
  const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  return {
    calls,
    async list() {
      calls.list += 1
      if (options.listError) throw new Error('list unavailable')
      return { items: serviceSessions }
    },
    async projections({ sessionId }) {
      calls.projections += 1
      if (options.projectionDelayMs) await delay(options.projectionDelayMs)
      return { asOfSeq: 10, values: serviceProjectionValues[sessionId] || {} }
    },
    async events(request) {
      calls.events += 1
      if (options.eventsDelayMs) await delay(options.eventsDelayMs)
      const id = request.address && request.address.sessionId
      return { cursor: 10, records: serviceEvents[id] || [] }
    },
    async state({ sessionId }) {
      calls.state += 1
      return sessionId === 'a1' ? { pendingInput: ['approval'], queue: [] } : { pendingInput: [], queue: [] }
    },
  }
}

function makeFileIndex() {
  const cached = new Map()
  const calls = { get: 0, peek: 0, invalidate: 0, invalidateAll: 0 }
  return {
    calls,
    async get(root) {
      calls.get += 1
      const value = {
        ready: true,
        stale: false,
        fileCount: 1,
        files: [{ path: `${root}\\one.txt`, name: 'one.txt', mtime: 1, size: 1 }],
        lastMtime: 1,
        scannedAt: 1,
        error: null,
      }
      cached.set(root, value)
      return value
    },
    peek(root) {
      calls.peek += 1
      return cached.get(root) || null
    },
    invalidate() {
      calls.invalidate += 1
    },
    invalidateAll() {
      calls.invalidateAll += 1
    },
    dispose() {
      cached.clear()
    },
  }
}

const serviceWorkspaces = [
  { id: 'w1', path: 'D:\\A', title: 'A', updatedAt: '2026-01-01T00:00:00.000Z', sessionIds: ['a1', 'a2', 'a3', 'a4'] },
  { id: 'w2', path: 'D:\\B', title: 'B', updatedAt: '2026-01-01T00:00:01.000Z', sessionIds: ['b1'] },
  // Registered but empty: an empty workspace is an empty list, not an error.
  { id: 'w3', path: 'D:\\Empty', title: 'Empty', updatedAt: null, sessionIds: [] },
]

function makeService(overrides = {}) {
  const controller = overrides.controller || makeController(overrides.controllerOptions)
  const fileIndex = overrides.fileIndex || makeFileIndex()
  let ensured = 0
  const service = createWorkspaceMetricsService({
    sessionController: () => controller,
    workspaceViews: () => serviceWorkspaces,
    archivedSessionIds: () => overrides.archived || ['a4'],
    ensureWorkspaces: async () => {
      ensured += 1
    },
    fileIndex,
    fileProvider: {
      id: 'fixture-files',
      async getFiles() {
        return []
      },
    },
    summaryBudgetMs: 1000,
    cardsBudgetMs: 1000,
    summaryFileWaitMs: 100,
    cardsFileWaitMs: 100,
    stateTtlMs: 5000,
  })
  return { service, controller, fileIndex, ensured: () => ensured }
}

;(async () => {
  const { service, controller, ensured } = makeService()

  // First the batch summary: it warms the latest Session's completed reply.
  const summary = await service.summary()
  const w1 = summary.workspaces.find((workspace) => workspace.id === 'w1')
  eq(w1.latestSession.id, 'a2', 'the summary latest Session is the newest prompt')
  eq(w1.latestAssistantLine, 'Answer B Details B', 'the summary keeps the one-line preview')
  eq(w1.latestAssistantText, 'Answer B\n\nDetails B', 'the summary carries the completed opening text')
  ok(!w1.latestAssistantText.includes('partial'), 'the summary text excludes streams')
  const w2 = summary.workspaces.find((workspace) => workspace.id === 'w2')
  eq(w2.latestAssistantText, null, 'a stream-only latest Session has no opening text')
  ok(ensured() >= 1, 'the workspace baseline is awaited')

  const first = await service.sessions({ workspaceId: 'w1' })
  eq(ensured(), 2, 'workspaceSessions waits for the workspace baseline once per request')
  eq(
    Object.keys(first).sort(),
    ['includeArchived', 'revision', 'sessions', 'workspaceId'],
    'workspaceSessions returns only the declared envelope',
  )
  eq(first.workspaceId, 'w1', 'the envelope echoes the requested workspace')
  eq(first.includeArchived, false, 'the envelope echoes the default archive scope')
  eq(first.revision, 1, 'the per-workspace revision starts at 1')
  eq(
    first.sessions.map((entry) => entry.id),
    ['a2', 'a3', 'a1'],
    'workspaceSessions is newest-first and excludes the archived Session',
  )
  const firstById = new Map(first.sessions.map((entry) => [entry.id, entry]))
  eq(
    firstById.get('a1'),
    {
      id: 'a1',
      title: 'Alpha',
      updatedAt: 2000,
      archived: false,
      pinned: false,
      pinnedOrder: null,
      parentSessionId: null,
      workspaceMember: true,
      origin: null,
      turnCount: 2,
      subagentCount: 2,
      totalTokens: 15,
      modelDurationMs: 1500,
      timeSpanMs: 1000,
      status: { busy: true, pending: true, unread: false, replySeq: 1500 },
    },
    'workspaceSessions fills the same session-level fields as the pure rules',
  )
  const child = firstById.get('a3')
  eq(child.parentSessionId, 'a1', 'a child Session keeps its parent id')
  eq(child.turnCount, 1, 'a child Session gets its own projection-backed turns')
  eq(child.totalTokens, 10, 'a child Session gets its own completed tokens')
  eq(child.modelDurationMs, 500, 'a child Session gets its own model duration')
  eq(child.timeSpanMs, null, 'a single prompt has no time span')
  const missing = firstById.get('a2')
  eq(missing.turnCount, null, 'a Session without sessionStats stays null in the endpoint')
  eq(missing.totalTokens, null, 'a Session without tokenUsage stays null in the endpoint')
  eq(missing.modelDurationMs, null, 'a Session without sessionStats has a null duration')
  eq(missing.status.replySeq, null, 'a Session without completed work has a null reply marker')

  const projectionsAfterFirst = controller.calls.projections
  const eventsAfterFirst = controller.calls.events
  const stateAfterFirst = controller.calls.state
  const second = await service.sessions({ workspaceId: 'w1' })
  eq(second.revision, first.revision, 'identical session data keeps the workspace revision stable')
  eq(controller.calls.list, 3, 'each workspaceSessions call reads the lightweight list once')
  eq(controller.calls.projections, projectionsAfterFirst, 'a warmed projection is not re-read on the next call')
  eq(controller.calls.events, eventsAfterFirst, 'a warmed first-page is not re-read on the next call')
  await service.sessions({ workspaceId: 'w1' })
  eq(controller.calls.state, stateAfterFirst, 'passive state is cached within its TTL')

  // Opening a preview must not disturb the manager's revision polling.
  const summaryAgain = await service.summary()
  eq(summaryAgain.revision, summary.revision, 'the lazy sessions endpoint does not advance the batch summary revision')

  const included = await service.sessions({ workspaceId: 'w1', includeArchived: true })
  ok(included.revision > first.revision, 'changing the archive scope advances this workspace revision')
  eq(included.includeArchived, true, 'the included payload reports its archive scope')
  eq(
    included.sessions.map((entry) => entry.id),
    ['a4', 'a2', 'a3', 'a1'],
    'includeArchived returns archived Sessions and still sorts newest first',
  )
  const archived = included.sessions.find((entry) => entry.id === 'a4')
  eq(archived.archived, true, 'the included archived Session is marked archived')
  eq(archived.turnCount, 9, 'the included archived Session keeps its completed turns')
  eq(archived.totalTokens, 100, 'the included archived Session keeps its tokens')
  const includedAgain = await service.sessions({ workspaceId: 'w1', includeArchived: true })
  eq(includedAgain.revision, included.revision, 'repeating the included scope keeps the revision stable')

  const other = await service.sessions({ workspaceId: 'w2' })
  eq(other.revision, 1, 'each workspace has its own revision counter')
  eq(
    other.sessions.map((entry) => entry.id),
    ['b1'],
    'workspaceSessions never batches other workspaces',
  )

  const empty = await service.sessions({ workspaceId: 'w3' })
  eq(
    empty,
    { revision: 1, workspaceId: 'w3', includeArchived: false, sessions: [] },
    'an empty workspace returns an empty session list, not an error',
  )

  const cards = await service.cards({ ids: ['w1'], limitFiles: 1 })
  eq(cards.cards[0].latestAssistantText, 'Answer B\n\nDetails B', 'the card carries the completed opening text')
  eq(cards.cards[0].latestAssistantLine, 'Answer B Details B', 'the card keeps the one-line preview')

  // A session row never exposes the log or file/session counts.
  const serialized = JSON.stringify(included)
  ok(!serialized.includes('"records"'), 'the endpoint never returns event records')
  ok(!serialized.includes('tokenUsage'), 'the endpoint never returns raw usage')
  ok(!serialized.includes('fileCount'), 'the endpoint never returns a file count')
  ok(!serialized.includes('sessionCount'), 'the endpoint never returns a session count')

  // Input errors are explicit; an unknown workspace is not an empty workspace.
  await assert.rejects(() => service.sessions({}), /workspaceId/, 'a missing workspaceId is rejected')
  await assert.rejects(
    () => service.sessions({ workspaceId: 'missing' }),
    /工作区不存在/,
    'an unknown workspaceId is rejected instead of looking empty',
  )

  const broken = makeService({ controllerOptions: { listError: true } })
  await assert.rejects(
    () => broken.service.sessions({ workspaceId: 'w1' }),
    /session 列表不可用/,
    'a missing Session API is an error, not an empty session list',
  )

  // A zero budget leaves the projection-backed figures null, then the background
  // warmup fills them on the next request.
  const delayed = makeService({ controllerOptions: { projectionDelayMs: 60, eventsDelayMs: 60 } })
  const cold = await delayed.service.sessions({ workspaceId: 'w1', budgetMs: 0 })
  const coldA1 = cold.sessions.find((entry) => entry.id === 'a1')
  eq(coldA1.turnCount, null, 'an unwarmed projection stays null under a zero budget')
  eq(coldA1.modelDurationMs, null, 'an unwarmed duration stays null under a zero budget')
  eq(coldA1.totalTokens, 15, 'list-carried token usage is still available without the projection')
  eq(coldA1.timeSpanMs, null, 'an unwarmed first page leaves the time span null')
  await delayed.service.idle()
  const warm = await delayed.service.sessions({ workspaceId: 'w1' })
  const warmA1 = warm.sessions.find((entry) => entry.id === 'a1')
  eq(warmA1.turnCount, 2, 'the cached projection fills the next session request')
  eq(warmA1.modelDurationMs, 1500, 'the cached projection fills the duration')
  eq(warmA1.timeSpanMs, 1000, 'the cached first page fills the time span')
  ok(warm.revision > cold.revision, 'warm data advances the workspace revision')

  const disposable = makeService()
  disposable.service.dispose()
  await assert.rejects(
    () => disposable.service.sessions({ workspaceId: 'w1' }),
    /已释放/,
    'a disposed service rejects the lazy endpoint too',
  )

  service.dispose()
  console.log(`\nworkspace sessions smoke: ${checks} checks passed`)
})().catch((error) => {
  console.error(error)
  process.exit(1)
})

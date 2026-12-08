// M9.3 pure workspace-metrics rules: projections, archive scope, completed-only
// figures, file/card providers and revision. No Host, no browser, no real
// user sessions.
import { strict as assert } from 'node:assert'
import {
  applyEventPage,
  applyProjections,
  buildWorkspaceCards,
  computeWorkspaceMetrics,
  computeWorkspaceMetricsList,
  groupSessionsByWorkspace,
  nextRevision,
  normalizeSessionSummary,
  oneLine,
  rankCardFiles,
  readSessionStats,
  readTokenUsage,
  scopeSessionRows,
  sessionCompletedFigures,
  sessionTimeSpanBounds,
  sessionTimeSpanMs,
  textFromBlocks,
  workspaceFingerprint,
} from '../lib/workspace-metrics.js'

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

function summary(id, options = {}) {
  return {
    sessionId: id,
    cwd: options.cwd === undefined ? 'D:\\Work\\A' : options.cwd,
    running: options.running === true,
    blank: options.blank === true,
    agentAvailable: options.agentAvailable === true,
    updatedAt: options.updatedAt || 1000,
    ...(options.parentSessionId ? { parentSessionId: options.parentSessionId } : {}),
    ...(options.origin ? { origin: options.origin } : {}),
    projections: {
      asOfSeq: options.asOfSeq === undefined ? 10 : options.asOfSeq,
      values: options.values || {},
    },
  }
}

function row(id, options = {}) {
  const item = normalizeSessionSummary(summary(id, options))
  assert.ok(item, 'fixture row ' + id)
  if (options.values) applyProjections(item, options.values, options.asOfSeq)
  return item
}

function usage(input, output, cacheRead = 0, cacheWrite = 0) {
  return {
    tokenUsage: {
      uncachedInputTokens: input,
      outputTokens: output,
      cacheReadTokens: cacheRead,
      cacheWriteTokens: cacheWrite,
    },
  }
}

function stats(turns, llmMs, steps = turns) {
  return { sessionStats: { turns, llmMs, steps } }
}

function userEvent(time, text) {
  return {
    type: 'event',
    event: {
      type: 'user/message',
      seq: 1,
      time,
      data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] },
    },
  }
}

function assistantEvent(time, text) {
  return {
    type: 'event',
    event: {
      type: 'assistant/message',
      seq: 2,
      time,
      data: {
        turn: 1,
        step: 1,
        message: { role: 'assistant', content: [{ type: 'text', text }] },
        usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
      },
    },
  }
}

console.log('workspace metrics smoke\n')

// ---------------------------------------------------------------------------
// Completed figures: the one blank/missing/valued rule shared by the workspace
// aggregate and the per-session statistics row.
// ---------------------------------------------------------------------------
{
  const blank = sessionCompletedFigures({ blank: true })
  eq(blank, { turnCount: 0, modelDurationMs: 0, totalTokens: 0 }, 'a blank Session has exact zero figures')

  const missing = sessionCompletedFigures({ blank: false })
  eq(
    missing,
    { turnCount: null, modelDurationMs: null, totalTokens: null },
    'missing projections stay null, never zero',
  )

  const valued = sessionCompletedFigures({
    blank: false,
    stats: { turns: 3, llmMs: 4500 },
    tokenUsage: { total: 42 },
  })
  eq(valued, { turnCount: 3, modelDurationMs: 4500, totalTokens: 42 }, 'valued projections keep their exact figures')

  // A partially projected row keeps only the figures it actually has.
  const partial = sessionCompletedFigures({ blank: false, stats: { turns: 1, llmMs: 10 }, tokenUsage: {} })
  eq(
    partial,
    { turnCount: 1, modelDurationMs: 10, totalTokens: null },
    'a missing token projection is null while the stats stay valued',
  )
  eq(
    sessionCompletedFigures(null),
    { turnCount: null, modelDurationMs: null, totalTokens: null },
    'a missing row has no figures',
  )

  // Time span: same first/last-prompt bounds for both consumers.
  eq(
    sessionTimeSpanMs({ firstUserAt: 1000, lastPromptAt: 4000 }),
    3000,
    'a Session span is newest prompt minus its first user message',
  )
  eq(sessionTimeSpanMs({ firstUserAt: 4000, lastPromptAt: 4000 }), null, 'one prompt instant has no span')
  eq(sessionTimeSpanMs({ firstUserAt: null, lastPromptAt: 4000 }), null, 'an unfolded opening page keeps the span null')
  eq(sessionTimeSpanMs({ lastPromptAt: 0 }), null, 'no prompt has no span')
  eq(sessionTimeSpanMs(null), null, 'a missing row has no span')
  eq(
    sessionTimeSpanBounds({ firstUserAt: 1000, lastPromptAt: 4000 }),
    { firstUserAt: 1000, lastPromptAt: 4000 },
    'the bounds expose the shared first/last prompt pair',
  )
  eq(sessionTimeSpanBounds({ lastPromptAt: 0 }), null, 'an unprompted row has no bounds')
  eq(
    sessionTimeSpanBounds({ firstUserAt: null, lastPromptAt: 7000 }),
    { firstUserAt: null, lastPromptAt: 7000 },
    'bounds keep a missing first user time explicit',
  )
}

// ---------------------------------------------------------------------------
// Token projections: exact API totals, never character estimates.
// ---------------------------------------------------------------------------
{
  const first = row('s1', {
    values: {
      ...usage(100, 50, 10, 5),
      ...stats(2, 3000),
      sessionListMetadata: { blank: false, lastPromptAt: 3000 },
      title: 'First',
    },
  })
  const second = row('s2', {
    values: {
      // Raw TokenUsage spelling is accepted for a future carrier, but still
      // only provider numbers.
      tokenUsage: { inputTokens: 20, outputTokens: 30, totalTokens: 999 },
      sessionListMetadata: { blank: false, lastPromptAt: 4000 },
    },
  })
  const metrics = computeWorkspaceMetrics({
    workspace: { id: 'w', path: 'D:\\Work\\A', title: 'A', updatedAt: '2026-01-01T00:00:00.000Z' },
    sessions: [first, second],
    archivedSessionIds: [],
  })
  eq(metrics.totalTokens, 215, 'token total is the sum of completed usage buckets')
  eq(first.tokenUsage.total, 165, 'session token total sums four buckets')
  eq(second.tokenUsage.total, 50, 'raw input/output spelling sums without totalTokens')
  ok(metrics.totalTokens !== 20 + 30 + 999, 'totalTokens is never taken from an unrelated carrier')
  const empty = computeWorkspaceMetrics({
    workspace: { id: 'w2', path: 'D:\\Work\\Empty' },
    sessions: [],
  })
  eq(empty.totalTokens, 0, 'an empty workspace has exactly zero tokens')
  eq(empty.turnCount, 0, 'an empty workspace has exactly zero turns')
  eq(empty.modelDurationMs, 0, 'an empty workspace has exactly zero model duration')
  eq(empty.timeSpanMs, null, 'an empty workspace has no time span')

  // A blank Session has no prompt, token settlement or completed turn. It must
  // contribute exact zeroes instead of forcing the whole aggregate to null.
  const blank = row('s-blank', {
    blank: true,
    updatedAt: 200,
    values: { sessionListMetadata: { blank: true, lastPromptAt: null } },
  })
  const withBlank = computeWorkspaceMetrics({
    workspace: { id: 'w', path: 'D:\\Work\\A' },
    sessions: [first, blank],
  })
  eq(withBlank.sessionCount, 2, 'blank sessions still count in sessionCount')
  eq(withBlank.totalTokens, 165, 'a blank session contributes zero tokens')
  eq(withBlank.turnCount, 2, 'a blank session contributes zero turns')
  eq(withBlank.modelDurationMs, 3000, 'a blank session contributes zero duration')
  eq(withBlank.latestSession.id, 's1', 'a blank session never becomes latestSession')
}

// ---------------------------------------------------------------------------
// Completed turns/model time come from sessionStats; missing data stays null.
// ---------------------------------------------------------------------------
{
  const first = row('s1', {
    values: {
      ...usage(10, 20),
      ...stats(2, 3000, 4),
      sessionListMetadata: { blank: false, lastPromptAt: 5000 },
    },
  })
  const second = row('s2', {
    values: {
      ...usage(10, 20),
      ...stats(1, 1000),
      sessionListMetadata: { blank: false, lastPromptAt: 6000 },
    },
  })
  const metrics = computeWorkspaceMetrics({
    workspace: { path: 'D:\\Work\\A' },
    sessions: [first, second],
  })
  eq(metrics.turnCount, 3, 'turnCount sums sessionStats.turns')
  eq(metrics.modelDurationMs, 4000, 'modelDurationMs sums sessionStats.llmMs')
  eq(metrics.status.replySeq, 4000, 'replySeq follows completed model time')

  // The last assistant event is an in-flight attempt: it is not a completed
  // `assistant/message`, so it must not create a token/turn/preview.
  const streaming = row('s3', {
    values: {
      ...stats(1, 1000),
      sessionListMetadata: { blank: false, lastPromptAt: 7000 },
    },
  })
  applyEventPage(
    streaming,
    [
      {
        type: 'event',
        event: {
          type: 'assistant/attempt',
          seq: 3,
          time: 9000,
          data: { turn: 2, step: 1, stream: [{ type: 'text' }] },
        },
      },
    ],
    { mode: 'end' },
  )
  eq(streaming.latestAssistantLine, null, 'an in-flight assistant attempt is not a completed line')
  eq(streaming.latestAssistantText, null, 'an in-flight assistant attempt has no completed opening text')
  const partial = computeWorkspaceMetrics({
    workspace: { path: 'D:\\Work\\A' },
    sessions: [first, streaming],
  })
  eq(partial.turnCount, 3, 'a streaming attempt adds no turn')
  eq(partial.totalTokens, null, 'a session without tokenUsage makes the aggregate null, not partial')

  const missing = row('s4', {
    values: { ...usage(5, 5), sessionListMetadata: { blank: false, lastPromptAt: 8000 } },
  })
  const unavailable = computeWorkspaceMetrics({
    workspace: { path: 'D:\\Work\\A' },
    sessions: [missing],
  })
  eq(unavailable.turnCount, null, 'missing sessionStats is null, never a byte estimate')
  eq(unavailable.modelDurationMs, null, 'missing sessionStats leaves duration null')
  eq(unavailable.status.replySeq, null, 'missing completed data leaves replySeq null')
  ok(unavailable.pending.turns === true, 'missing turns are reported as pending')
  ok(unavailable.pending.duration === true, 'missing duration is reported as pending')
}

// ---------------------------------------------------------------------------
// Archive scope: default excludes, includeArchived includes, latestSession is
// always unarchived, and a child is excluded only when it is explicitly archived.
// ---------------------------------------------------------------------------
{
  const active = row('s-active', {
    values: {
      ...usage(10, 10),
      ...stats(1, 100),
      sessionListMetadata: { blank: false, lastPromptAt: 9000 },
      title: 'Active',
    },
  })
  const archived = row('s-archived', {
    values: {
      ...usage(1000, 1000),
      ...stats(9, 9000),
      sessionListMetadata: { blank: false, lastPromptAt: 10000 },
      title: 'Archived latest',
    },
  })
  const childOfArchived = row('s-child-archived', {
    cwd: 'D:\\Work\\A',
    parentSessionId: 's-archived',
    origin: 'subagent',
    values: { ...usage(50, 50) },
  })
  const workspace = { id: 'w', path: 'D:\\Work\\A' }
  const scoped = computeWorkspaceMetrics({
    workspace,
    sessions: [active, archived, childOfArchived],
    archivedSessionIds: ['s-archived'],
  })
  eq(scoped.sessionCount, 1, 'default scope excludes archived sessions')
  eq(scoped.subagentCount, 1, 'a child stays in scope when only its parent is archived')
  eq(scoped.totalTokens, 20, 'archived session tokens are excluded')
  eq(scoped.latestSession.id, 's-active', 'latestSession skips archived sessions')
  eq(scoped.latestSession.lastUserAt, 9000, 'latestSession carries the newest user time')

  const included = computeWorkspaceMetrics({
    workspace,
    sessions: [active, archived, childOfArchived],
    archivedSessionIds: ['s-archived'],
    includeArchived: true,
  })
  eq(included.sessionCount, 2, 'includeArchived counts archived sessions')
  eq(included.subagentCount, 1, 'includeArchived counts the child session')
  eq(included.totalTokens, 2020, 'includeArchived includes archived tokens')
  eq(included.latestSession.id, 's-active', 'latestSession never points at an archived session')
  eq(included.includeArchived, true, 'the scope is echoed')

  const allArchived = computeWorkspaceMetrics({
    workspace,
    sessions: [archived],
    archivedSessionIds: ['s-archived'],
  })
  eq(allArchived.sessionCount, 0, 'all-archived default scope has no sessions')
  eq(allArchived.latestSession, null, 'all-archived shows no latest session')
  eq(allArchived.latestUserText, null, 'all-archived shows no instruction')

  const scopedRows = scopeSessionRows([active, archived, childOfArchived], {
    archivedSessionIds: ['s-archived'],
  })
  eq(
    scopedRows.inScope.map((item) => item.sessionId),
    ['s-active', 's-child-archived'],
    'scope helper keeps an unarchived child of an archived parent',
  )
}

// ---------------------------------------------------------------------------
// Subagents: union of catalog identities and child sessions, no double count.
// ---------------------------------------------------------------------------
{
  const parent = row('p1', {
    values: {
      ...usage(10, 10),
      ...stats(1, 100),
      sessionListMetadata: { blank: false, lastPromptAt: 1000 },
      subagentCatalog: [{ id: 'c1', name: 'one' }, { id: 'external-1' }],
    },
  })
  const child = row('c1', {
    parentSessionId: 'p1',
    origin: 'subagent',
    updatedAt: 900,
    values: { ...usage(5, 5), ...stats(1, 50) },
  })
  const externalChild = row('c2', {
    parentSessionId: 'p1',
    origin: 'subagent',
    updatedAt: 800,
  })
  const metrics = computeWorkspaceMetrics({
    workspace: { path: 'D:\\Work\\A' },
    sessions: [parent, child, externalChild],
  })
  eq(metrics.sessionCount, 1, 'subagents are not ordinary sessionCount')
  eq(metrics.subagentCount, 3, 'catalog + child sessions are a deduplicated union')
  eq(metrics.totalTokens, 20, 'subagent tokens are not added to the parent total')
  eq(metrics.turnCount, 1, 'subagent turns are not added to the parent turn count')
  eq(metrics.includeArchived, false, 'scope defaults to excluding archives')
}

// ---------------------------------------------------------------------------
// Time span: newest user message minus oldest user message; <2 -> null.
// ---------------------------------------------------------------------------
{
  const first = row('s1', {
    values: { ...usage(1, 1), ...stats(1, 10), sessionListMetadata: { blank: false, lastPromptAt: 1000 } },
  })
  first.firstUserAt = 1000
  const second = row('s2', {
    updatedAt: 5000,
    values: { ...usage(1, 1), ...stats(2, 20), sessionListMetadata: { blank: false, lastPromptAt: 5000 } },
  })
  second.firstUserAt = 2000
  const metrics = computeWorkspaceMetrics({
    workspace: { path: 'D:\\Work\\A' },
    sessions: [first, second],
  })
  eq(metrics.timeSpanMs, 4000, 'time span uses first/last user message times')
  ok(metrics.totalTokens === 4, 'other statistics are not blocked by a completed span')

  const pending = row('s3', {
    values: { ...usage(1, 1), ...stats(1, 10), sessionListMetadata: { blank: false, lastPromptAt: 6000 } },
  })
  const withPending = computeWorkspaceMetrics({
    workspace: { path: 'D:\\Work\\A' },
    sessions: [first, second, pending],
  })
  eq(withPending.timeSpanMs, null, 'an unscanned session makes time span null, not a wrong number')
  ok(withPending.pending.timeSpan === true, 'time span pending is explicit')

  const single = row('s-only', {
    values: { ...usage(1, 1), ...stats(1, 10), sessionListMetadata: { blank: false, lastPromptAt: 2000 } },
  })
  single.firstUserAt = 2000
  const onePrompt = computeWorkspaceMetrics({
    workspace: { path: 'D:\\Work\\A' },
    sessions: [single],
  })
  eq(onePrompt.timeSpanMs, null, 'fewer than two user-message instants yields null')
}

// ---------------------------------------------------------------------------
// updatedAt / fileCount / status.
// ---------------------------------------------------------------------------
{
  const running = row('s1', {
    running: true,
    agentAvailable: true,
    updatedAt: 500,
    values: {
      ...usage(3, 4),
      ...stats(1, 1000),
      sessionListMetadata: { blank: false, lastPromptAt: 500 },
      title: 'Running',
    },
  })
  running.state = { pending: true, pendingInput: ['approval'], queueLength: 1 }
  running.stateAt = 1
  const metrics = computeWorkspaceMetrics({
    workspace: { id: 'w', path: 'D:\\Work\\A', title: 'A', updatedAt: '1970-01-01T00:00:01.000Z' },
    sessions: [running],
    fileStats: { fileCount: 42, lastMtime: 900 },
  })
  eq(metrics.updatedAt, 1000, 'updatedAt is max(workspace op, session activity, file mtime)')
  eq(metrics.fileCount, 42, 'fileCount comes from the file index')
  eq(metrics.activeSessionCount, 1, 'activeSessionCount follows live sessions')
  eq(metrics.activeSessionId, 's1', 'activeSessionId names the running Session the card must follow')
  eq(
    metrics.status,
    { busy: true, pending: true, unread: false, replySeq: 1000 },
    'status reports busy, pending, Host-unread false and the reply marker',
  )
  eq(metrics.pending.files, false, 'a ready file index is not pending')

  const noRuntime = row('s2', { values: { ...usage(1, 1), ...stats(1, 1) } })
  const noFile = computeWorkspaceMetrics({
    workspace: { path: 'D:\\Work\\A' },
    sessions: [noRuntime],
    fileStats: null,
  })
  eq(noFile.fileCount, null, 'an unscanned workspace has null fileCount, not zero')
  ok(noFile.pending.files === true, 'unscanned files are pending')
  eq(noFile.status.pending, false, 'unknown pending state is not invented')
  eq(noFile.activeSessionId, null, 'an idle workspace has no live target')

  // The running Session is not necessarily the newest completed prompt: the
  // live target must be the one actually generating.
  const newerIdle = row('s-newer', {
    updatedAt: 3000,
    values: { ...usage(1, 1), ...stats(1, 1), sessionListMetadata: { blank: false, lastPromptAt: 3000 } },
  })
  const olderRunning = row('s-running', {
    running: true,
    updatedAt: 2000,
    values: { ...usage(1, 1), ...stats(1, 1), sessionListMetadata: { blank: false, lastPromptAt: 2000 } },
  })
  const mixed = computeWorkspaceMetrics({
    workspace: { path: 'D:\\Work\\A' },
    sessions: [newerIdle, olderRunning],
  })
  eq(mixed.latestSession.id, 's-newer', 'latestSession stays the newest completed prompt')
  eq(mixed.activeSessionId, 's-running', 'activeSessionId is the running Session, not latestSession')

  // With two concurrent running Sessions, `latestSession` (whose text the card
  // displays) trails a Session that merely sorted first by `updatedAt`. The live
  // target must be the displayed Session, or the AI cell paints another
  // Session's stream next to this Session's title/instruction.
  const displayedRunning = row('s-displayed', {
    running: true,
    agentAvailable: true,
    updatedAt: 1000,
    values: {
      ...usage(1, 1),
      ...stats(1, 1),
      sessionListMetadata: { blank: false, lastPromptAt: 5000 },
      title: 'Displayed',
    },
  })
  const otherRunning = row('s-other', {
    running: true,
    agentAvailable: true,
    updatedAt: 3000,
    values: {
      ...usage(1, 1),
      ...stats(1, 1),
      sessionListMetadata: { blank: false, lastPromptAt: 4000 },
      title: 'Other',
    },
  })
  const concurrent = computeWorkspaceMetrics({
    workspace: { path: 'D:\\Work\\A' },
    sessions: [otherRunning, displayedRunning],
  })
  eq(
    concurrent.latestSession.id,
    's-displayed',
    'latestSession follows the newest completed prompt regardless of activity order',
  )
  eq(
    concurrent.activeSessionId,
    's-displayed',
    'activeSessionId prefers the running latestSession over the sorted-first running Session',
  )

  // The fallback is unchanged: when the displayed Session is idle, the newest
  // running Session stays the live target.
  const idleLatest = row('s-newest-prompt', {
    updatedAt: 9000,
    values: {
      ...usage(1, 1),
      ...stats(1, 1),
      sessionListMetadata: { blank: false, lastPromptAt: 9000 },
    },
  })
  const olderActive = row('s-older-active', {
    running: true,
    updatedAt: 3000,
    values: { ...usage(1, 1), ...stats(1, 1), sessionListMetadata: { blank: false, lastPromptAt: 3000 } },
  })
  const newestActive = row('s-newest-active', {
    running: true,
    updatedAt: 4000,
    values: { ...usage(1, 1), ...stats(1, 1), sessionListMetadata: { blank: false, lastPromptAt: 4000 } },
  })
  const fallback = computeWorkspaceMetrics({
    workspace: { path: 'D:\\Work\\A' },
    sessions: [idleLatest, olderActive, newestActive],
  })
  eq(fallback.latestSession.id, 's-newest-prompt', 'an idle latestSession keeps the newest prompt')
  eq(
    fallback.activeSessionId,
    's-newest-active',
    'activeSessionId falls back to the sorted-first running Session when latestSession is idle',
  )
}

// ---------------------------------------------------------------------------
// Event page folding: latest instruction/assistant line only from completed
// messages, never a streaming attempt.
// ---------------------------------------------------------------------------
{
  const target = row('s1', {
    values: { ...usage(1, 1), ...stats(2, 10), sessionListMetadata: { blank: false, lastPromptAt: 1000 } },
  })
  target.firstUserAt = 1000
  applyEventPage(
    target,
    [
      userEvent(1000, 'First instruction'),
      assistantEvent(1500, 'First answer'),
      userEvent(2000, 'Latest   instruction\nwith lines'),
      assistantEvent(2500, 'Latest answer'),
    ],
    { mode: 'both' },
  )
  eq(target.firstUserAt, 1000, 'first page keeps the first user time')
  eq(target.lastUserAt, 2000, 'last page keeps the last user time')
  eq(target.latestUserText, 'Latest   instruction\nwith lines', 'latest user text keeps the author lines and spaces')
  eq(target.latestAssistantLine, 'Latest answer', 'latest assistant line is a completed message')
  eq(target.latestAssistantText, 'Latest answer', 'latest assistant opening text is a completed message')

  // The completed state shows the beginning of the reply: line breaks are kept
  // in `latestAssistantText`, while the one-line preview still folds them.
  const multiline = row('s-multi', {
    values: { ...usage(1, 1), ...stats(1, 10), sessionListMetadata: { blank: false, lastPromptAt: 3000 } },
  })
  applyEventPage(multiline, [assistantEvent(3000, '  First paragraph.\n\nSecond paragraph.  ')], { mode: 'both' })
  eq(multiline.latestAssistantLine, 'First paragraph. Second paragraph.', 'the one-line preview folds breaks')
  eq(
    multiline.latestAssistantText,
    'First paragraph.\n\nSecond paragraph.',
    'the completed opening text keeps its line breaks',
  )

  const longReply = row('s-long', {
    values: { ...usage(1, 1), ...stats(1, 10), sessionListMetadata: { blank: false, lastPromptAt: 4000 } },
  })
  applyEventPage(longReply, [assistantEvent(4000, 'start ' + 'x'.repeat(5000))], { mode: 'both' })
  eq(longReply.latestAssistantText.length, 4000, 'the opening text is truncated to 4000 characters')
  ok(longReply.latestAssistantText.startsWith('start xxx'), 'the opening text keeps the beginning')
  ok(longReply.latestAssistantText.endsWith('…'), 'a truncated opening text is marked with an ellipsis')

  const text = textFromBlocks([
    { type: 'reasoning', text: 'hidden' },
    { type: 'text', text: 'a' },
    { type: 'tool-call' },
    { type: 'text', text: 'b' },
  ])
  eq(text, 'a b', 'only text blocks contribute to a preview')
  eq(oneLine('a\nbcdef', 4), 'a b…', 'one-line preview truncates with an ellipsis')
  const metrics = computeWorkspaceMetrics({
    workspace: { path: 'D:\\Work\\A' },
    sessions: [target],
  })
  eq(metrics.latestUserText, 'Latest   instruction\nwith lines', 'summary carries the latest instruction')
  eq(metrics.latestAssistantLine, 'Latest answer', 'summary carries the latest completed assistant line')
  eq(metrics.latestAssistantText, 'Latest answer', 'summary carries the latest completed opening text')
  eq(metrics.latestSession.title, null, 'a missing title is null, not a fabricated name')

  // A long tool loop can push the newest user message outside a bounded end
  // page. Stale page text must lose to the current turn's outline prompt.
  const stale = row('s-stale', {
    values: {
      ...usage(1, 1),
      ...stats(1, 10),
      sessionListMetadata: { blank: false, lastPromptAt: 5000 },
      turnOutline: [{ turn: 3, seq: 40, prompt: 'Current prompt', response: 'Current answer' }],
    },
  })
  applyEventPage(stale, [userEvent(4000, 'Older page instruction')], { mode: 'end' })
  const staleMetrics = computeWorkspaceMetrics({
    workspace: { path: 'D:\\Work\\A' },
    sessions: [stale],
  })
  eq(
    staleMetrics.latestUserText,
    'Current prompt',
    'a page that trails lastPromptAt falls back to the current outline prompt',
  )
}

// ---------------------------------------------------------------------------
// Provider files: mtime order, dedupe, limit, fewer than limit.
// ---------------------------------------------------------------------------
{
  const files = rankCardFiles(
    [
      { path: 'D:\\W\\old.txt', name: 'old.txt', mtime: 100, size: 1 },
      { path: 'D:\\W\\new.txt', name: 'new.txt', mtime: 300, size: 3 },
      { path: 'd:/w/new.txt', name: 'new.txt', mtime: 300, size: 3 },
      { path: 'D:\\W\\mid.txt', name: 'mid.txt', mtime: 200, size: 2 },
    ],
    2,
  )
  eq(
    files.map((file) => file.name),
    ['new.txt', 'mid.txt'],
    'card files are mtime-desc, deduped and limited',
  )
  eq(
    rankCardFiles([{ path: 'D:\\W\\only.txt', name: 'only.txt', mtime: 1 }], 2).length,
    1,
    'fewer than two files returns only what exists',
  )
  const cards = buildWorkspaceCards({
    workspaces: [{ id: 'w', path: 'D:\\W' }],
    metrics: [
      {
        id: 'w',
        fileCount: 2,
        latestSession: { id: 's1', title: 'Session', lastUserAt: 5 },
        activeSessionId: 's-live',
        latestUserText: 'Do it',
        latestAssistantLine: 'Done',
        latestAssistantText: 'Done\n\nWith details',
        status: { busy: false, pending: false, unread: false, replySeq: 10 },
      },
    ],
    filesById: new Map([['w', files]]),
    fileStatsById: new Map([['w', { ready: true, fileCount: 2 }]]),
    limitFiles: 2,
  })
  eq(cards[0].files.length, 2, 'card carries the provider files')
  eq(cards[0].latestSessionId, 's1', 'card carries the latest session id')
  eq(cards[0].activeSessionId, 's-live', 'card carries the running Session id for the live stream')
  eq(cards[0].latestSessionTitle, 'Session', 'card carries the latest session title')
  eq(cards[0].latestUserText, 'Do it', 'card carries the latest instruction')
  eq(cards[0].latestAssistantLine, 'Done', 'card carries the latest assistant line')
  eq(cards[0].latestAssistantText, 'Done\n\nWith details', 'card carries the latest completed opening text')
  eq(cards[0].provider, 'latest-mtime', 'card records the provider boundary')
  eq(cards[0].filesReady, true, 'card records file readiness')
}

// ---------------------------------------------------------------------------
// Grouping + revision.
// ---------------------------------------------------------------------------
{
  const workspaces = [
    { id: 'a', path: 'D:\\Work\\A', sessionIds: ['s-extra', 's-moved'] },
    { id: 'b', path: 'D:\\Work\\B' },
  ]
  const sessions = [
    row('s1', { cwd: 'd:/work/a/' }),
    row('s2', { cwd: 'D:\\Work\\B' }),
    row('s3', { cwd: null }),
    row('s4', { cwd: 'D:\\Elsewhere' }),
    row('s-moved', { cwd: 'D:\\Work\\B' }),
  ]
  const { groups, unmatched } = groupSessionsByWorkspace(workspaces, sessions)
  eq(
    groups.get('a').map((item) => item.sessionId),
    ['s1', 's-moved'],
    'explicit workspace membership wins over a stale cwd',
  )
  eq(
    groups.get('b').map((item) => item.sessionId),
    ['s2'],
    'second workspace gets its own sessions',
  )
  eq(
    unmatched.map((item) => item.sessionId),
    ['s3', 's4'],
    'unmatched sessions are not guessed into a workspace',
  )

  const metrics = computeWorkspaceMetricsList({
    workspaces,
    sessionsByWorkspace: groups,
    archivedSessionIds: [],
  })
  const firstFingerprint = workspaceFingerprint({ workspaces: metrics, archivedSessionIds: [] })
  const firstRevision = nextRevision(null, firstFingerprint)
  eq(firstRevision.revision, 1, 'first revision starts at 1')
  eq(nextRevision(firstRevision, firstFingerprint).revision, 1, 'identical data keeps the revision')
  const changed = nextRevision(firstRevision, firstFingerprint + 'x')
  eq(changed.revision, 2, 'changed data advances the revision')
}

// ---------------------------------------------------------------------------
// Projection readers tolerate missing/foreign shapes without throwing.
// ---------------------------------------------------------------------------
{
  eq(readTokenUsage(null), null, 'null token usage is null')
  eq(readTokenUsage({ tokenUsage: { totalTokens: 7 } }).total, 7, 'total-only usage is accepted')
  eq(readSessionStats({}), null, 'missing sessionStats is null')
  eq(readSessionStats({ sessionStats: { turns: 2 } }), null, 'incomplete sessionStats is null')
  const item = normalizeSessionSummary({
    sessionId: 'x',
    cwd: 'D:\\X',
    running: false,
    updatedAt: 'not-a-number',
    projections: { values: { title: { title: 'Object title' } } },
  })
  eq(item.updatedAt, 0, 'invalid updatedAt becomes 0, never NaN')
  eq(item.title, 'Object title', 'object title alias is accepted')
  eq(normalizeSessionSummary(null), null, 'null list row is ignored')
}

console.log(`\nworkspace metrics smoke: ${checks} checks passed`)

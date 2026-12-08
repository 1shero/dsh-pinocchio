/**
 * Protocol smoke test — run with `node test/protocol.smoke.mjs`.
 *
 * Covers the Host half of roadmap stage 0.1–0.3:
 * - snapshot projections survive `compactFrame` while records still truncate;
 * - real approval/question durable events pass through unchanged;
 * - the protocol adapter exposes only the real continued-question answer and
 *   never fakes an approval or open-question result (`userQuestions.answer`
 *   is used only for continued questions);
 * - action idempotency is keyed by `sessionId + eventId`.
 *
 * No Playwright, browser, GUI or Host is started by this file.
 */
import { strict as assert } from 'node:assert'
import { compactFrame } from '../index.js'
import {
  APPROVAL_DECISIONS,
  HOST_PROTOCOL,
  PROTOCOL_REASONS,
  createProtocolAdapter,
} from '../src/ai/protocol-adapter.js'

let checks = 0

function ok(label, value) {
  checks += 1
  if (!value) throw new Error('FAILED: ' + label)
  console.log('  ok  ' + label)
}

function eq(label, actual, expected) {
  checks += 1
  try {
    assert.deepEqual(actual, expected)
  } catch (error) {
    throw new Error(
      'FAILED: ' + label + '\n  actual:   ' + JSON.stringify(actual) + '\n  expected: ' + JSON.stringify(expected),
    )
  }
  console.log('  ok  ' + label)
}

function wireEvent(seq, type, data) {
  return { type: 'event', event: { type, seq, time: 1000 + seq, data } }
}

/* --------------------------------------------------------------------- */
/* 0.1 compactFrame keeps projections, still truncates records            */
/* --------------------------------------------------------------------- */

console.log('compactFrame snapshot')

const header = { id: 's1', cwd: 'D:\\workspace', origin: 'user' }
const projections = {
  asOfSeq: 250,
  values: {
    userQuestions: {
      active: [
        {
          callId: 'c1',
          state: 'open',
          questions: [{ id: 'q1', question: '继续吗？', options: [{ label: '是' }, { label: '否' }] }],
        },
      ],
      settled: [],
    },
    sessionListMetadata: { title: '投影测试', running: false },
    'session/title': { title: '投影测试' },
  },
}
const records = []
for (let index = 0; index < 250; index += 1) {
  records.push(wireEvent(index, 'step/start', { turn: 1, step: index + 1 }))
}
const snapshot = {
  type: 'snapshot',
  header,
  cursor: 250,
  records,
  hasMore: false,
  projections,
  assistantStream: {
    revision: 4,
    activeAttempt: {
      attemptId: 'attempt-1',
      startedAfterSeq: 249,
      turn: 1,
      step: 1,
      nextIndex: 1,
      stream: [{ type: 'text-chunks', time0: 1100, index: 0, dt: [], texts: ['已经在生成'] }],
    },
  },
}

const compact = compactFrame(snapshot)
eq('snapshot type preserved', compact.type, 'snapshot')
eq('snapshot header preserved', compact.header, header)
eq('snapshot cursor preserved', compact.cursor, 250)
eq('records truncate to last 200', compact.records.length, 200)
eq('truncation keeps the newest record', compact.records[199].event.seq, 249)
eq('truncation drops the oldest records', compact.records[0].event.seq, 50)
eq('truncation forces hasMore', compact.hasMore, true)
ok('projections keep the same identity (no deep copy)', compact.projections === projections)
eq('projection baseline fields survive', compact.projections, { asOfSeq: 250, values: projections.values })
ok('in-flight assistant baseline survives', compact.assistantStream === snapshot.assistantStream)
eq('source snapshot is not mutated', snapshot.records.length, 250)
ok('truncation copies only the kept record array', compact.records !== records)

const shortSnapshot = {
  type: 'snapshot',
  header,
  cursor: 3,
  records: records.slice(0, 3),
  hasMore: false,
  projections,
}
const shortCompact = compactFrame(shortSnapshot)
eq('short snapshot keeps every record', shortCompact.records.length, 3)
eq('short snapshot keeps hasMore false', shortCompact.hasMore, false)
eq('short snapshot keeps projections', shortCompact.projections, projections)

const noProjectionSnapshot = {
  type: 'snapshot',
  header,
  cursor: 1,
  records: records.slice(0, 1),
  hasMore: false,
}
const noProjectionCompact = compactFrame(noProjectionSnapshot)
ok('missing projections do not throw', noProjectionCompact && noProjectionCompact.type === 'snapshot')
ok('missing projections stay absent', !Object.hasOwn(noProjectionCompact, 'projections'))
ok('missing assistant baseline stays absent', !Object.hasOwn(noProjectionCompact, 'assistantStream'))

/* --------------------------------------------------------------------- */
/* Real event frames keep passing through unchanged                      */
/* --------------------------------------------------------------------- */

console.log('compactFrame event/assistant-stream')

const approvalAsked = {
  type: 'approval/asked',
  seq: 7,
  time: 1700000000007,
  data: { id: 'approval-1', toolName: 'pwsh', callId: 'call-1', reason: '需要写入工作区' },
}
const approvalEventFrame = wireEvent(7, approvalAsked.type, approvalAsked.data)
const compactApprovalEvent = compactFrame(approvalEventFrame)
eq('approval/asked event frame passes through', compactApprovalEvent, approvalEventFrame)
eq('approval request identity is real', compactApprovalEvent.event.data.id, 'approval-1')

const approvalDecided = wireEvent(8, 'approval/decided', { id: 'approval-1', outcome: 'allowed-once' })
eq('approval/decided event frame passes through', compactFrame(approvalDecided), approvalDecided)

const questionCall = wireEvent(9, 'tool/call', {
  turn: 1,
  step: 1,
  callId: 'call-q',
  name: 'ask_user_question',
  arguments: JSON.stringify({ questions: [{ id: 'q1', question: '继续吗？' }] }),
})
eq('ask_user_question tool/call frame passes through', compactFrame(questionCall), questionCall)

const questionReply = wireEvent(10, 'user/message', {
  id: 'm-reply',
  role: 'user',
  source: { kind: 'user-question-reply', callId: 'call-q', outcome: 'answered' },
  content: [{ type: 'text', text: '{"answers":[{"id":"q1","selected":["是"]}]}' }],
})
eq('user-question-reply frame passes through', compactFrame(questionReply), questionReply)

const streamFrame = {
  type: 'assistant-stream',
  frame: { type: 'chunk', attemptId: 'a1', revision: 1, index: 0, chunk: { type: 'text-delta', text: 'hi' } },
}
eq('assistant-stream frame passes through', compactFrame(streamFrame), streamFrame)
eq('unknown frame types stay ignored', compactFrame({ type: 'fabricated-approval' }), null)

/* --------------------------------------------------------------------- */
/* Protocol descriptor is the discovered real contract                   */
/* --------------------------------------------------------------------- */

console.log('protocol descriptor')

eq('follow frame vocabulary', HOST_PROTOCOL.follow.frames, ['snapshot', 'event', 'assistant-stream'])
ok('snapshot declares projections', HOST_PROTOCOL.follow.snapshotFields.includes('projections'))
ok('snapshot declares assistantStream', HOST_PROTOCOL.follow.snapshotFields.includes('assistantStream'))
eq('approval is a gateway remote event', HOST_PROTOCOL.approval.transport, 'gateway-remote-event')
eq('approval event name', HOST_PROTOCOL.approval.event, 'approval/request')
eq('question event name', HOST_PROTOCOL.question.event, 'user-questions/request')
eq('remote event stream', HOST_PROTOCOL.remoteEvents.stream, '$events')
eq('remote event result endpoint', HOST_PROTOCOL.remoteEvents.resultEndpoint, '$events/result')
eq('approval alwaysAllow is false', HOST_PROTOCOL.approval.alwaysAllow, false)
eq('approval decisions are one-shot vocabulary', APPROVAL_DECISIONS, ['allowed-once', 'rejected', 'next'])
ok('approval outcomes exclude always-allow', !HOST_PROTOCOL.approval.outcomes.includes('always-allow'))
eq('continued question answer method', HOST_PROTOCOL.question.continuedAnswer, 'userQuestions.answer')
ok('question active states are real', HOST_PROTOCOL.question.activeStates.includes('continued'))

/* --------------------------------------------------------------------- */
/* Adapter: unavailable services return explicit status, never success   */
/* --------------------------------------------------------------------- */

console.log('adapter without Host services')

const bare = createProtocolAdapter({ get: () => null })
const bareStatus = bare.status()
eq('bare status is blocked', bareStatus.status, 'blocked')
eq('bare services are all false', bareStatus.services, {
  sessionController: false,
  approval: false,
  userQuestions: false,
  typertGateway: false,
})
eq('bare questionAnswer is unavailable', bareStatus.actions.questionAnswer.available, false)
eq('bare pending events are null', bareStatus.pendingForwardedEvents, null)

const bareAnswer = await bare.questionAnswer({ sessionId: 's1', eventId: 'q1', answers: [{ id: 'q1', selected: [] }] })
eq('missing question service reports unavailable', bareAnswer.available, false)
eq('missing question service code', bareAnswer.code, 'HOST_SERVICE_UNAVAILABLE')

/* --------------------------------------------------------------------- */
/* Adapter: real continued-question answer + idempotency                 */
/* --------------------------------------------------------------------- */

console.log('adapter question answer')

function makeHost(overrides = {}) {
  const calls = { answer: [] }
  const services = {
    sessionController: {
      resolveAgent: async (sessionId) => ({ agent: { id: 'agent-' + sessionId, session: { id: sessionId } } }),
    },
    userQuestions: {
      answer: async (agent, callId, answer) => {
        calls.answer.push({ agent, callId, answer })
        return true
      },
    },
    typertGateway: {
      getPendingRemoteEvents: () => [
        { event: 'approval/request', agentId: 'agent-s1' },
        { event: 'user-questions/request', agentId: 'agent-s2' },
      ],
      hasLiveClient: () => true,
    },
    ...overrides,
  }
  return {
    calls,
    services,
    host: { get: (name) => services[name] || null },
  }
}

const { host, calls, services } = makeHost()
const adapter = createProtocolAdapter({ get: host.get })

const status = adapter.status()
eq('status is partial with continued answers', status.status, 'partial')
eq('services reflect the real composition', status.services, {
  sessionController: true,
  approval: false,
  userQuestions: true,
  typertGateway: true,
})
eq('pending forwarded events are visible', status.pendingForwardedEvents.length, 2)
eq('pending event names are real', status.pendingForwardedEvents[0].event, 'approval/request')
eq('hasLiveClient is reported', status.hasLiveClient, true)
eq('continued answer is available', status.actions.questionAnswer.available, true)
eq('continued answer is narrowed', status.actions.questionAnswer.code, 'CONTINUED_ONLY')

const first = await adapter.questionAnswer({
  sessionId: 's1',
  eventId: 'call-q',
  answers: [
    { id: 'q1', selected: ['是'] },
    { id: 'q2', selected: [], custom: '自定义' },
  ],
})
eq('continued answer executes on the real service', first.available, true)
eq('continued answer status', first.status, 'answered')
eq('continued answer is not a duplicate', first.idempotent, false)
eq('userQuestions.answer called once', calls.answer.length, 1)
eq('answer uses the real callId', calls.answer[0].callId, 'call-q')
eq('answer resolves the live agent', calls.answer[0].agent.session.id, 's1')
eq('answer shape matches the Host batch', calls.answer[0].answer, {
  answers: [
    { id: 'q1', selected: ['是'] },
    { id: 'q2', selected: [], custom: '自定义' },
  ],
})

const duplicate = await adapter.questionAnswer({
  sessionId: 's1',
  eventId: 'call-q',
  answers: [
    { id: 'q1', selected: ['是'] },
    { id: 'q2', selected: [], custom: '自定义' },
  ],
})
eq('duplicate answer is marked idempotent', duplicate.idempotent, true)
eq('duplicate answer executes once', calls.answer.length, 1)

const secondEvent = await adapter.questionAnswer({
  sessionId: 's1',
  eventId: 'call-q2',
  answers: [{ id: 'q3', selected: ['否'] }],
})
eq('different eventId executes separately', secondEvent.available, true)
eq('different eventId increments calls', calls.answer.length, 2)

const badAnswers = await adapter.questionAnswer({
  sessionId: 's1',
  eventId: 'call-q3',
  answers: [{ id: 'q1', selected: ['是'], extra: true }],
})
eq('unknown answer field is invalid', badAnswers.status, 'invalid')
eq('unknown answer field is not called', calls.answer.length, 2)

const duplicateIds = await adapter.questionAnswer({
  sessionId: 's1',
  eventId: 'call-q4',
  answers: [
    { id: 'q1', selected: [] },
    { id: 'q1', selected: [] },
  ],
})
eq('duplicate answer ids are invalid', duplicateIds.status, 'invalid')
eq('duplicate answer ids are not called', calls.answer.length, 2)

/* Answer of a no-longer-continued question must not look successful. */
services.userQuestions.answer = async () => false
const notContinued = await adapter.questionAnswer({
  sessionId: 's1',
  eventId: 'call-open',
  answers: [{ id: 'q9', selected: [] }],
})
eq('open question is not answered', notContinued.available, false)
eq('open question is blocked', notContinued.status, 'blocked')
eq('open question code', notContinued.code, 'QUESTION_NOT_CONTINUED')

/* A blocked attempt had no Host side effect, so it may be retried later. */
services.userQuestions.answer = async () => true
const retried = await adapter.questionAnswer({
  sessionId: 's1',
  eventId: 'call-open',
  answers: [{ id: 'q9', selected: [] }],
})
eq('blocked question attempt is retryable', retried.available, true)
eq('retried attempt is not a duplicate', retried.idempotent, false)

/* A queued reply is a real Host failure, not a fake success. */
services.userQuestions.answer = async () => {
  throw Object.assign(new Error('a reply is already queued'), { code: 'REPLY_QUEUED' })
}
const queued = await adapter.questionAnswer({
  sessionId: 's1',
  eventId: 'call-queued',
  answers: [{ id: 'q1', selected: [] }],
})
eq('queued reply is blocked', queued.code, 'REPLY_QUEUED')
eq('queued reply is not available', queued.available, false)

/* Resolution failure is explicit. */
services.sessionController.resolveAgent = async () => ({
  error: Object.assign(new Error('session not found'), { code: 'session/not-found' }),
})
const unresolved = await adapter.questionAnswer({
  sessionId: 'missing',
  eventId: 'call-missing',
  answers: [{ id: 'q1', selected: [] }],
})
eq('unresolved session is unavailable', unresolved.available, false)
eq('unresolved session carries Host code', unresolved.code, 'session/not-found')

/* Concurrent duplicates share one Host call. */
const concurrentCalls = []
let releaseAnswer
const gate = new Promise((resolve) => {
  releaseAnswer = resolve
})
const concurrentHost = makeHost({
  userQuestions: {
    answer: async (agent, callId, answer) => {
      concurrentCalls.push(callId)
      await gate
      return true
    },
  },
})
const concurrent = createProtocolAdapter({ get: concurrentHost.host.get })
const pendingA = concurrent.questionAnswer({
  sessionId: 's1',
  eventId: 'call-c',
  answers: [{ id: 'q1', selected: [] }],
})
const pendingB = concurrent.questionAnswer({
  sessionId: 's1',
  eventId: 'call-c',
  answers: [{ id: 'q1', selected: [] }],
})
releaseAnswer()
const [resultA, resultB] = await Promise.all([pendingA, pendingB])
eq('concurrent duplicate calls Host once', concurrentCalls.length, 1)
eq(
  'one concurrent call is first',
  [resultA.idempotent, resultB.idempotent].filter((value) => value === false).length,
  1,
)

/* --------------------------------------------------------------------- */
/* Source hygiene: the adapter must not claim a fake always-allow path    */
/* --------------------------------------------------------------------- */

ok('approval reason explains the real transport', PROTOCOL_REASONS.approval.includes('$events'))
ok('always-allow reason names allowed-once', PROTOCOL_REASONS.alwaysAllow.includes('allowed-once'))

console.log('\nprotocol smoke: ' + checks + ' checks passed')

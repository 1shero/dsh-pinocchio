/**
 * Host protocol adapter for approval and question interactions.
 *
 * The shapes below were read from the shipped Host packages, not invented:
 *
 * - `@deepseek-ai/dsh-api-session-controller` declares `SessionFollowFrame` as
 *   `snapshot | event | assistant-stream` only. Approval and question requests
 *   never travel on `session/follow`, so `compactFrame` has no request frame to
 *   pass through.
 * - `@deepseek-ai/dsh-api-remotes` forwards `approval/request` and
 *   `user-questions/request` as Gateway Remote Events. The browser's `$events`
 *   WebSocket receives
 *   `{ type: 'waterfall', event, eventId, agentId, request }` and answers through
 *   the `$events/result` RPC with `{ clientId, eventId, outcome }`
 *   (`@deepseek-ai/dsh-api-gateway`).
 * - The Host gateway's public surface exposes `hasLiveClient()` and
 *   `getPendingRemoteEvents()`, but the latter returns detached
 *   `{ event, agentId }` rows: no event id, no request payload, and no public
 *   resolver keyed by `sessionId + eventId`.
 * - The one public Host answer path is
 *   `userQuestions.answer(agent, callId, { answers })`
 *   (`@deepseek-ai/dsh-user-questions`). It accepts continued (timed-out)
 *   questions only; open questions are answered solely by the waterfall
 *   listener that owns them. `ApprovalService` exposes `request`/`setPolicy`
 *   but no pending lookup or respond method, and the Host has no
 *   abandon-question action.
 *
 * The adapter therefore exposes only the real continued-question answer. The
 * former `approvalRespond`/`questionReject` RPCs were blocked dead paths and
 * have been removed entirely: approvals and open questions are answered only
 * by the browser `$events` waterfall, and this adapter never fabricates a
 * decision. The remaining action is idempotent per `sessionId + eventId`.
 */

/** Decisions the real Host approval outcome vocabulary supports. */
export const APPROVAL_DECISIONS = Object.freeze(['allowed-once', 'rejected', 'next'])

/** Host approval outcomes; `always-allow` deliberately does not exist. */
export const APPROVAL_OUTCOMES = Object.freeze(['allowed-once', 'rejected', 'cancelled', 'unavailable'])

/** Stable explanations reused by status and action results. */
export const PROTOCOL_REASONS = Object.freeze({
  approval:
    'approval/request 只通过 Gateway Remote Event（$events）投递给持有 waterfall 的客户端；' +
    'Host 没有按 sessionId + eventId 应答 approval 的公开动作，插件也不伪造批准结果，' +
    '审批只能由浏览器 waterfall 应答。',
  alwaysAllow:
    'Host 只提供 allowed-once，没有 always-allow；需要时由 UI 连续 allow-once + 本地集合模拟，Host 适配层不伪造。',
  questionOpen:
    'open 提问只能由持有 user-questions/request waterfall 的界面回答；Host 没有按 sessionId + eventId 回答 open 提问的公开动作。',
  questionContinued:
    '只有 continued（timed 超时后仍可答）提问能通过 userQuestions.answer 回答；' +
    'open 提问与审批仍由 Gateway Remote Event 的 waterfall 处理。',
})

/** The real wire contract this adapter was checked against. */
export const HOST_PROTOCOL = Object.freeze({
  follow: Object.freeze({
    endpoint: 'session/follow',
    frames: Object.freeze(['snapshot', 'event', 'assistant-stream']),
    snapshotFields: Object.freeze(['type', 'header', 'cursor', 'records', 'hasMore', 'projections', 'assistantStream']),
    projectionBaseline: Object.freeze(['asOfSeq', 'values']),
  }),
  remoteEvents: Object.freeze({
    stream: '$events',
    resultEndpoint: '$events/result',
    readyFrame: Object.freeze(['type', 'clientId', 'host']),
    waterfallFrame: Object.freeze(['type', 'event', 'eventId', 'agentId', 'request']),
    cancelFrame: Object.freeze(['type', 'eventId']),
    resultPayload: Object.freeze(['clientId', 'eventId', 'outcome']),
  }),
  approval: Object.freeze({
    transport: 'gateway-remote-event',
    event: 'approval/request',
    requestFields: Object.freeze(['toolName', 'callId', 'reason', 'displayReason']),
    durableEvents: Object.freeze(['approval/asked', 'approval/decided']),
    outcomes: APPROVAL_OUTCOMES,
    decisions: APPROVAL_DECISIONS,
    alwaysAllow: false,
    hostService: 'approval',
    hostRespondAction: null,
  }),
  question: Object.freeze({
    transport: 'gateway-remote-event',
    event: 'user-questions/request',
    requestFields: Object.freeze(['questions', 'wait']),
    projection: 'userQuestions',
    projectionView: Object.freeze(['active', 'settled']),
    activeStates: Object.freeze(['open', 'continued']),
    continuedAnswer: 'userQuestions.answer',
    attachWait: 'userQuestions.attachWait',
    hostRejectAction: null,
  }),
})

const IDEMPOTENCY_LIMIT = 512

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : ''
}

function errorText(error) {
  if (error && typeof error.message === 'string' && error.message) return error.message
  return String(error || '未知错误')
}

function errorCode(error, fallback) {
  if (error && typeof error.code === 'string' && error.code) return error.code
  return fallback
}

function invalid(code, reason) {
  return { available: false, status: 'invalid', code, reason }
}

function blocked(code, reason, extra) {
  return Object.assign({ available: false, status: 'blocked', code, reason }, extra || {})
}

function unavailable(code, reason, extra) {
  return Object.assign({ available: false, status: 'unavailable', code, reason }, extra || {})
}

function normalizeAnswers(input) {
  if (!Array.isArray(input) || input.length === 0) {
    return { ok: false, reason: 'answers 必须是非空数组' }
  }
  const answers = []
  const seen = new Set()
  for (const item of input) {
    if (!isRecord(item)) return { ok: false, reason: 'answers 的每一项都必须是对象' }
    const id = nonEmptyString(item.id)
    if (!id) return { ok: false, reason: 'answers 的每一项都需要非空 id' }
    if (seen.has(id)) return { ok: false, reason: 'answers.id 不能重复：' + id }
    if (!Array.isArray(item.selected) || item.selected.some((value) => typeof value !== 'string')) {
      return { ok: false, reason: 'answers.selected 必须是字符串数组（未选时传 []）' }
    }
    if (item.custom !== undefined && typeof item.custom !== 'string') {
      return { ok: false, reason: 'answers.custom 必须是字符串' }
    }
    for (const key of Object.keys(item)) {
      if (key !== 'id' && key !== 'selected' && key !== 'custom') {
        return { ok: false, reason: 'answers 含未知字段：' + key }
      }
    }
    const answer = { id, selected: item.selected.slice() }
    if (item.custom !== undefined) answer.custom = item.custom
    answers.push(answer)
    seen.add(id)
  }
  return { ok: true, answers }
}

/**
 * Create the Host-side protocol adapter.
 *
 * State is per instance so plugin reloads and tests never share an idempotency
 * cache. `deps.get(name)` must read the live Host Context service.
 *
 * @param {{ get?: (name: string) => unknown }} deps host service lookup
 * @returns the adapter actions and status probe
 */
export function createProtocolAdapter(deps = {}) {
  const get = typeof deps.get === 'function' ? deps.get : () => null
  const results = new Map()
  const inflight = new Map()

  function service(name) {
    try {
      return get(name) || null
    } catch {
      return null
    }
  }

  async function resolveAgent(sessionId) {
    const controller = service('sessionController')
    if (!controller || typeof controller.resolveAgent !== 'function') {
      return {
        error: {
          code: 'HOST_SERVICE_UNAVAILABLE',
          message: 'Host 未组合 sessionController.resolveAgent',
        },
      }
    }
    try {
      const found = await controller.resolveAgent(sessionId)
      if (found && found.error !== undefined) return { error: found.error }
      if (found && found.agent) return { agent: found.agent }
      return { error: { code: 'SESSION_NOT_FOUND', message: 'session 未解析到 live agent' } }
    } catch (error) {
      return { error }
    }
  }

  async function once(action, sessionId, eventId, run, cacheable = () => true) {
    const key = action + '\u0000' + sessionId + '\u0000' + eventId
    const cached = results.get(key)
    if (cached !== undefined) return Object.assign({}, cached, { idempotent: true })
    const running = inflight.get(key)
    if (running !== undefined) return Object.assign({}, await running, { idempotent: true })
    const attempt = (async () => {
      let outcome
      try {
        outcome = await run()
      } catch (error) {
        outcome = {
          available: false,
          status: 'error',
          code: errorCode(error, 'ACTION_FAILED'),
          reason: errorText(error),
        }
      }
      // A failed attempt with no Host side effect may be retried: mark it
      // completed only when the caller says re-running would repeat an effect.
      if (cacheable(outcome)) {
        results.set(key, outcome)
        if (results.size > IDEMPOTENCY_LIMIT) {
          const oldest = results.keys().next().value
          if (oldest !== undefined) results.delete(oldest)
        }
      }
      return outcome
    })()
    inflight.set(key, attempt)
    try {
      return Object.assign({}, await attempt, { idempotent: false })
    } finally {
      inflight.delete(key)
    }
  }

  async function answerQuestion(sessionId, eventId, answers) {
    const questions = service('userQuestions')
    if (!questions || typeof questions.answer !== 'function') {
      return unavailable('HOST_SERVICE_UNAVAILABLE', 'Host 未组合 userQuestions.answer')
    }
    const resolved = await resolveAgent(sessionId)
    if (resolved.error !== undefined) {
      return unavailable(errorCode(resolved.error, 'SESSION_RESOLVE_FAILED'), errorText(resolved.error))
    }
    try {
      const accepted = await questions.answer(resolved.agent, eventId, { answers })
      if (accepted === false) {
        return blocked('QUESTION_NOT_CONTINUED', PROTOCOL_REASONS.questionOpen)
      }
      return {
        available: true,
        status: 'answered',
        action: 'questionAnswer',
        sessionId,
        eventId,
        answered: true,
        accepted: true,
      }
    } catch (error) {
      const code = errorCode(error, 'QUESTION_ANSWER_FAILED')
      if (code === 'REPLY_QUEUED') {
        return blocked('REPLY_QUEUED', '该提问已有排队中的回复，未重复回答', { hostCode: code })
      }
      if (code === 'BAD_ANSWER') return invalid('BAD_ANSWER', errorText(error))
      if (code === 'CALLER_NOT_LIVE' || code === 'DELEGATED_CALLER') {
        return blocked(code, errorText(error), { hostCode: code })
      }
      return { available: false, status: 'error', code, reason: errorText(error) }
    }
  }

  return {
    /**
     * Report real service/transport availability without touching a request.
     * Pending forwarded events are detached Host facts (`event`, `agentId`);
     * request payloads and event ids are intentionally not exposed by the Host.
     *
     * @returns current protocol status
     */
    status() {
      const approval = service('approval')
      const questions = service('userQuestions')
      const gateway = service('typertGateway')
      const controller = service('sessionController')
      let pendingForwardedEvents = null
      if (gateway && typeof gateway.getPendingRemoteEvents === 'function') {
        try {
          const rows = gateway.getPendingRemoteEvents()
          if (Array.isArray(rows)) {
            pendingForwardedEvents = rows
              .map((row) => ({
                event: isRecord(row) && typeof row.event === 'string' ? row.event : '',
                agentId: isRecord(row) && typeof row.agentId === 'string' ? row.agentId : '',
              }))
              .filter((row) => row.event)
          }
        } catch {
          pendingForwardedEvents = null
        }
      }
      const canAnswerContinued = Boolean(
        questions &&
        typeof questions.answer === 'function' &&
        controller &&
        typeof controller.resolveAgent === 'function',
      )
      let hasLiveClient = null
      if (gateway && typeof gateway.hasLiveClient === 'function') {
        try {
          hasLiveClient = Boolean(gateway.hasLiveClient())
        } catch {
          hasLiveClient = null
        }
      }
      return {
        ok: true,
        status: canAnswerContinued ? 'partial' : 'blocked',
        services: {
          sessionController: Boolean(controller && typeof controller.resolveAgent === 'function'),
          approval: Boolean(approval),
          userQuestions: Boolean(questions && typeof questions.answer === 'function'),
          typertGateway: Boolean(gateway),
        },
        transports: {
          follow: HOST_PROTOCOL.follow.endpoint,
          remoteEvents: HOST_PROTOCOL.remoteEvents.stream,
          remoteEventResult: HOST_PROTOCOL.remoteEvents.resultEndpoint,
        },
        pendingForwardedEvents,
        hasLiveClient,
        // No approval respond and no question reject action exists: both Host
        // paths are unavailable by design, so exposing a blocked RPC would only
        // advertise a dead action. Only the real continued-question answer is
        // reported here.
        actions: {
          questionAnswer: canAnswerContinued
            ? {
                available: true,
                status: 'partial',
                code: 'CONTINUED_ONLY',
                reason: PROTOCOL_REASONS.questionContinued,
              }
            : unavailable('HOST_SERVICE_UNAVAILABLE', PROTOCOL_REASONS.questionContinued),
        },
        protocol: HOST_PROTOCOL,
      }
    },

    /**
     * Answer one continued question through the real
     * `userQuestions.answer(agent, callId, { answers })` method.
     *
     * @param {{ sessionId?: string, eventId?: string, answers?: unknown }} input action payload
     * @returns answered / blocked / unavailable result
     */
    async questionAnswer(input) {
      const body = isRecord(input) ? input : {}
      const sessionId = nonEmptyString(body.sessionId)
      const eventId = nonEmptyString(body.eventId)
      if (!sessionId || !eventId) return invalid('BAD_REQUEST', 'sessionId 与 eventId 必填')
      const normalized = normalizeAnswers(body.answers)
      if (!normalized.ok) return invalid('BAD_ANSWERS', normalized.reason)
      return once(
        'questionAnswer',
        sessionId,
        eventId,
        () => answerQuestion(sessionId, eventId, normalized.answers),
        (outcome) => outcome.available === true || outcome.code === 'REPLY_QUEUED',
      )
    },
  }
}

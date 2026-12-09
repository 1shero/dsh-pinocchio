/**
 * Minimal live channel for the "busy" card (M9.3 §7.4/§7.6, revised).
 *
 * The backend `latestAssistantLine`/`latestAssistantText` only contain
 * *completed* assistant messages (see docs/wiki/M9.3-backend.md §5), so the UI
 * needs a tiny client-side stream while a workspace is generating. This module
 * reuses the existing session-follow transport (`ai/direct.js`, the same
 * `session/follow` mux + `assistant-stream` frames the AI panel's `applyFrame`
 * consumes); it adds no new Host RPC.
 *
 * Target: `activeSessionId` (the running Session from the metrics/cards
 * payload), NOT `latestSessionId`. Following the newest completed prompt used to
 * attach to an idle session on another workspace, which is why the card stayed
 * on `正在生成…` forever.
 *
 * Guard rails:
 * - only targets handed in by the view (rendered busy cards), at most
 *   all busy cards concurrently; `maxStreams` remains an optional test knob;
 * - `session/follow` opening snapshots are read for the *already running*
 *   attempt (`snapshot.assistantStream.activeAttempt.stream`), so opening the
 *   supervisor after generation started still shows the beginning;
 * - `assistant-stream` `start/chunk/end` is folded by `ai/process-rows.js`:
 *   `text-delta` feeds the reply prefix, `reasoning-delta` and
 *   `tool-call-delta` feed one-line process rows; updates are throttled to
 *   10Hz and the view renders at most three process/answer lines;
 * - durable `event` frames update the process rows (`tool/call`,
 *   `tool/result`), clear them (`turn/start`) or settle (`assistant/message`,
 *   `assistant/attempt`, `turn/end`); a settled card hides reasoning/tool
 *   history and only keeps the answer beginning;
 * - a failed/closed direct transport falls back to `sessionDrain` polling at
 *   200ms; the same frame parser is used, so the card keeps updating when the
 *   Host does not provide `/api/remote.mux`. The fallback is announced as
 *   `polling` so the card never stays on `ready` with an empty AI cell;
 * - a failed follow (opening throw or `fallback` without a polling transport)
 *   is retried by one timer per manager after `LIVE_RETRY_MS`, because `sync`
 *   only runs when the visible busy-target signature changes and that may not
 *   happen again during the same turn; the cooldown is keyed to the Session
 *   that failed, so a new turn in the same workspace opens immediately;
 * - statistics never read this channel: it only paints the card text/rows.
 *
 * `sync(targets, { simulated: true })` registers the same targets without
 * opening a socket; `inject()` then routes test frames through the identical
 * parser. That is the `__FM_TEST__` seam used by S38 - it exercises the real
 * frame handling (snapshot/event/assistant-stream), not a second fake path.
 */
import { openDirectFollow } from '../ai/direct.js'
import { eventAssistantText } from '../ai/assistant-text.js'
import {
  applyProcessEvent,
  applyStreamFrame,
  attemptActivity,
  attemptAnswer,
  attemptHasContent,
  attemptProcessRows,
  classifyLiveFrame,
  classifyToolCategory,
  emptyAttempt,
  parseCompactAttempt,
  replayAttemptRecords,
} from '../ai/process-rows.js'
import { latestLineOf } from './workspace-manager-model.js'

/** Concurrent follow streams (visible busy cards only). */
export const LIVE_MAX_STREAMS = Number.POSITIVE_INFINITY
/** At most one line update per 100ms (10Hz). */
export const LIVE_THROTTLE_MS = 100
/** After a transport failure, keep the fallback text and wait 30s. */
export const LIVE_RETRY_MS = 30000
/** Poll fallback interval when the Host cannot open `/api/remote.mux`. */
export const LIVE_POLL_MS = 200
/** How much of the streamed reply is retained (two-line preview + latest line). */
export const LIVE_TEXT_MAX = 800

/**
 * Create the live-line manager.
 *
 * @param {{
 *   openFollow?: (options: object) => {close: Function},
 *   rpc?: (action: string, payload: object) => Promise<object>,
 *   onLine?: (workspaceId: string, update: {state: string, text: string|null, line: string|null, process: Array<{kind: string, label: string, detail: string, state: string}>, sessionId: string|null, updatedAt: number, simulated?: boolean}) => void,
 *   now?: () => number,
 *   maxStreams?: number,
 *   liveRetryMs?: number,
 * }} deps
 */
export function createWorkspaceLiveLines(deps) {
  const source = deps && typeof deps === 'object' ? deps : {}
  const openFollow = typeof source.openFollow === 'function' ? source.openFollow : openDirectFollow
  const rpc = typeof source.rpc === 'function' ? source.rpc : null
  const emit = typeof source.onLine === 'function' ? source.onLine : () => {}
  const now = typeof source.now === 'function' ? source.now : () => Date.now()
  let maxStreams = Math.max(1, Math.floor(Number(source.maxStreams) || LIVE_MAX_STREAMS))
  // Production cooldown (30s); tests may shorten it, never below the 1s floor
  // used when the remaining cooldown is computed.
  const retryMs = Math.max(1000, Math.floor(Number(source.liveRetryMs) || LIVE_RETRY_MS))

  const streams = new Map()
  const failedAt = new Map()
  let targets = []
  let simulated = false
  let disposed = false
  let retryTimer = 0
  let retryDue = 0

  function notify(workspaceId, state, text, sessionId, extra) {
    const value = text || null
    try {
      emit(
        workspaceId,
        Object.assign(
          {
            state,
            text: value,
            line: value ? latestLineOf(value) : null,
            sessionId: sessionId || null,
            simulated,
            process: [],
            // Every emission carries its own clock so the view-model can
            // arbitrate a finished local turn against a possibly stale Host
            // row without guessing which side is newer. `done` has no separate
            // timestamp: a settlement is just another emission state.
            updatedAt: now(),
          },
          extra || {},
        ),
      )
    } catch (error) {
      /* Rendering a line must never break the stream. */
    }
  }

  function resolveEntryActivity(entry) {
    const derived = attemptActivity(entry.live)
    if (entry.lastError && !derived.kind) {
      return Object.assign({}, derived, { kind: 'error', action: '执行失败', lastError: true })
    }
    if (derived.kind === 'code' || derived.kind === 'tool') return derived
    if (entry.lastChunkKind === 'output' && entry.text) {
      return Object.assign({}, derived, { kind: 'output', action: '正在输出' })
    }
    if (entry.lastChunkKind === 'thinking' && entry.live && entry.live.reasoning) {
      return Object.assign({}, derived, { kind: 'thinking', action: '思考' })
    }
    return derived
  }

  function emitNow(entry) {
    entry.lastEmit = now()
    const process = Array.isArray(entry.process) ? entry.process : []
    const active = Boolean(entry.text) || process.length > 0
    const activity = resolveEntryActivity(entry)
    notify(entry.workspaceId, active ? 'streaming' : 'waiting', entry.text, entry.sessionId, {
      process,
      activity,
      lastError: Boolean(entry.lastError || (activity && activity.lastError)),
    })
  }

  /** Recompute the display answer/rows after a parser update. */
  function refreshLive(entry, options) {
    entry.text = attemptAnswer(entry.live).slice(0, LIVE_TEXT_MAX)
    if (!options || options.process !== false) {
      entry.process = attemptProcessRows(entry.live)
    }
    entry.phase = attemptHasContent(entry.live) ? 'streaming' : 'waiting'
  }

  function schedule(entry, force) {
    const at = now()
    const elapsed = at - entry.lastEmit
    if (force || elapsed >= LIVE_THROTTLE_MS) {
      if (entry.timer) {
        clearTimeout(entry.timer)
        entry.timer = 0
      }
      emitNow(entry)
      return
    }
    if (entry.timer) return
    entry.timer = setTimeout(
      () => {
        entry.timer = 0
        if (disposed || streams.get(entry.workspaceId) !== entry) return
        emitNow(entry)
      },
      Math.max(0, LIVE_THROTTLE_MS - elapsed),
    )
  }

  function stopPolling(entry) {
    if (!entry || !entry.pollTimer) return
    clearTimeout(entry.pollTimer)
    entry.pollTimer = 0
  }

  function schedulePoll(entry, delay) {
    if (!rpc || disposed || streams.get(entry.workspaceId) !== entry || entry.transport !== 'poll') return
    if (entry.pollTimer) return
    entry.pollTimer = setTimeout(
      () => {
        entry.pollTimer = 0
        drainPoll(entry).catch(() => {})
      },
      Math.max(0, Number(delay) || LIVE_POLL_MS),
    )
  }

  async function drainPoll(entry) {
    if (!rpc || disposed || streams.get(entry.workspaceId) !== entry || entry.transport !== 'poll') return
    if (entry.pollInFlight) return
    entry.pollInFlight = true
    let finished = false
    let failedOut = false
    let nextDelay = LIVE_POLL_MS
    try {
      const batch = await rpc('sessionDrain', {
        sessionId: entry.sessionId,
        cursor: entry.cursor,
      })
      if (disposed || streams.get(entry.workspaceId) !== entry || entry.transport !== 'poll') return
      entry.errorStreak = 0
      if (batch && batch.missing === true) {
        entry.missingStreak = (entry.missingStreak || 0) + 1
        if (entry.missingStreak <= 2) {
          await rpc('sessionFollow', { sessionId: entry.sessionId, activate: false })
          if (disposed || streams.get(entry.workspaceId) !== entry || entry.transport !== 'poll') return
          entry.pumpStarted = true
          entry.cursor = 0
        } else {
          failedAt.set(entry.workspaceId, { at: now(), sessionId: entry.sessionId })
          notify(entry.workspaceId, 'fallback', null, entry.sessionId)
          close(entry.workspaceId, false)
          scheduleRetry(retryMs)
          failedOut = true
        }
      } else {
        entry.missingStreak = 0
        if (batch && batch.reset === true) {
          entry.cursor = 0
          entry.live = emptyAttempt()
          entry.text = ''
          entry.process = []
          entry.lastChunkKind = null
        }
        const frames = batch && Array.isArray(batch.frames) ? batch.frames : []
        if (frames.length > 0) onFrames(entry, frames)
        const nextCursor = batch && batch.cursor !== undefined && batch.cursor !== null ? Number(batch.cursor) : NaN
        if (Number.isFinite(nextCursor)) {
          entry.cursor = batch && batch.reset ? nextCursor : Math.max(entry.cursor, nextCursor)
        }
        if (batch && batch.finished === true) {
          finished = true
          close(entry.workspaceId, false)
        }
      }
    } catch (error) {
      if (disposed || streams.get(entry.workspaceId) !== entry || entry.transport !== 'poll') return
      entry.errorStreak = (entry.errorStreak || 0) + 1
      if (entry.errorStreak >= 6) {
        failedAt.set(entry.workspaceId, { at: now(), sessionId: entry.sessionId })
        notify(entry.workspaceId, 'fallback', null, entry.sessionId)
        close(entry.workspaceId, false)
        scheduleRetry(retryMs)
        failedOut = true
      } else {
        nextDelay = Math.min(10000, LIVE_POLL_MS * Math.pow(2, Math.min(entry.errorStreak, 6)))
      }
    } finally {
      entry.pollInFlight = false
    }
    if (!finished && !failedOut) {
      schedulePoll(entry, nextDelay)
    }
  }

  function startPolling(entry, error) {
    if (entry.transport === 'poll') return
    entry.transport = 'poll'
    if (entry.handle) {
      try {
        entry.handle.close()
      } catch (ignored) {
        /* already closed */
      }
      entry.handle = null
    }
    notify(entry.workspaceId, 'polling', entry.text, entry.sessionId, { process: entry.process })
    drainPoll(entry).catch(() => {})
  }

  function hasOtherStreamOnSession(sessionId, exceptWorkspaceId) {
    for (const [wid, other] of streams.entries()) {
      if (wid !== exceptWorkspaceId && other && other.sessionId === sessionId) return true
    }
    return false
  }

  function close(workspaceId, clearLine) {
    const entry = streams.get(workspaceId)
    if (!entry) return
    streams.delete(workspaceId)
    if (entry.timer) {
      clearTimeout(entry.timer)
      entry.timer = 0
    }
    stopPolling(entry)
    try {
      if (entry.handle && typeof entry.handle.close === 'function') entry.handle.close()
    } catch (error) {
      /* already closed */
    }
    if (entry.pumpStarted && rpc && !hasOtherStreamOnSession(entry.sessionId, workspaceId)) {
      entry.pumpStarted = false
      Promise.resolve(rpc('sessionStop', { sessionId: entry.sessionId })).catch(() => {})
    }
    // Process rows are live-only; closing the stream does not keep any card
    // state. The next snapshot/turn rebuilds it from Host data.
    if (clearLine) notify(workspaceId, 'idle', null, entry.sessionId)
  }

  /** Finish the current turn: process rows disappear, only answer remains. */
  function settle(entry, text) {
    const completed = String(text || '')
    const lastError = Boolean(entry.lastError || attemptActivity(entry.live).lastError)
    entry.text = ''
    entry.process = []
    entry.live = emptyAttempt()
    entry.lastChunkKind = null
    entry.lastError = lastError
    entry.phase = 'done'
    if (entry.timer) {
      clearTimeout(entry.timer)
      entry.timer = 0
    }
    entry.lastEmit = now()
    if (completed) {
      notify(entry.workspaceId, 'done', completed, entry.sessionId, { process: [], lastError })
    } else {
      notify(entry.workspaceId, 'idle', null, entry.sessionId, { process: [], lastError })
    }
  }

  /**
   * Opening baseline of a `session/follow` connection. The Host ships the
   * already-running attempt's compact stream here; without it a supervisor
   * opened after generation started would wait for the next delta (or forever
   * on a long tool call) and keep showing `正在生成…`.
   */
  function onSnapshot(entry, frame) {
    const baseline = frame && frame.assistantStream
    const active = baseline && typeof baseline === 'object' ? baseline.activeAttempt : null
    if (active && Array.isArray(active.stream)) {
      entry.live = parseCompactAttempt(active.stream)
      refreshLive(entry)
      schedule(entry, true)
      return
    }
    // No assistant attempt is active while a tool runs. The snapshot records
    // still carry the latest assistant step and the following tool/call, so
    // replay them instead of falling back to `正在生成…`.
    const replayed = replayAttemptRecords(frame && frame.records)
    if (attemptHasContent(replayed)) {
      entry.live = replayed
      refreshLive(entry)
      entry.phase = 'streaming'
      schedule(entry, true)
      return
    }
    if (entry.text) {
      // A reconnect may have missed the settlement; keep the text we already
      // have instead of dropping it.
      settle(entry, entry.text)
      return
    }
    entry.live = emptyAttempt()
    entry.process = []
    entry.text = ''
    entry.phase = 'waiting'
    schedule(entry, true)
  }

  /**
   * Durable events: a new turn resets the live text; a committed (or
   * interrupted) assistant settlement finishes it; `turn/end` never leaves the
   * card stuck on the waiting placeholder. `event` is already unwrapped by
   * `classifyLiveFrame` (a driver may hand in the bare event).
   */
  function onEvent(entry, event) {
    if (!event || !event.type) return
    if (event.type === 'turn/error' || event.type === 'error' || event.type === 'session/error') {
      entry.lastError = true
      entry.lastChunkKind = 'error'
      schedule(entry, true)
      return
    }
    const outcome = applyProcessEvent(entry.live, event)
    if (outcome.action === 'clear') {
      entry.text = ''
      entry.process = []
      entry.lastChunkKind = null
      entry.lastError = false
      entry.phase = 'waiting'
      schedule(entry, true)
      return
    }
    if (outcome.action === 'update') {
      if (event.type === 'tool/call') {
        const data = event.data && typeof event.data === 'object' ? event.data : {}
        entry.lastChunkKind = classifyToolCategory(data.name)
        entry.lastError = false
      } else if (event.type === 'tool/result') {
        const data = event.data && typeof event.data === 'object' ? event.data : {}
        const message = data.message && typeof data.message === 'object' ? data.message : {}
        entry.lastError = message.isError === true || Boolean(data.error)
        entry.lastChunkKind = null
      }
      // `assistant/message` is a model-step settlement, not the end of the
      // turn: keep the process rows and fold its completed text so the card
      // does not blink back to the waiting placeholder between tool steps.
      const settledText = eventAssistantText(event)
      if (settledText) entry.live.text = settledText.slice(0, 4000)
      refreshLive(entry)
      // A tool call/result is still an in-flight attempt even without text.
      entry.phase = 'streaming'
      schedule(entry, false)
      return
    }
    if (outcome.action === 'settle') {
      settle(entry, eventAssistantText(event) || outcome.text || entry.text)
    }
  }

  function onFrames(entry, frames) {
    if (disposed || streams.get(entry.workspaceId) !== entry) return
    for (const frame of Array.isArray(frames) ? frames : []) {
      const classified = classifyLiveFrame(frame)
      if (classified.kind === 'snapshot') {
        onSnapshot(entry, frame)
        continue
      }
      if (classified.kind === 'event') {
        onEvent(entry, classified.event)
        continue
      }
      if (classified.kind === 'stream-start') {
        entry.lastChunkKind = null
        entry.lastError = false
        applyStreamFrame(entry.live, frame.frame)
        refreshLive(entry)
        entry.phase = 'streaming'
        schedule(entry, true)
        continue
      }
      if (classified.kind === 'stream-chunk') {
        if (classified.chunkType === 'reasoning-delta') entry.lastChunkKind = 'thinking'
        else if (classified.chunkType === 'text-delta') entry.lastChunkKind = 'output'
        else if (classified.chunkType === 'tool-call-delta') {
          const chunk = frame.frame && frame.frame.chunk
          entry.lastChunkKind = classifyToolCategory(chunk && chunk.name)
        }
        entry.lastError = false
        applyStreamFrame(entry.live, frame.frame)
        // A text delta only changes the answer; tool JSON is not re-parsed on
        // every token. Reasoning/tool deltas rebuild the one-line rows.
        refreshLive(entry, { process: classified.processChanged })
        entry.phase = 'streaming'
        schedule(entry, false)
        continue
      }
      if (classified.kind === 'stream-end') {
        // Keep the streamed *start* until the next metrics tick carries the
        // committed `latestAssistantText`; never fall back to the last line.
        settle(entry, attemptAnswer(entry.live) || entry.text)
      }
    }
  }

  function onStatus(entry, status) {
    if (disposed || streams.get(entry.workspaceId) !== entry) return
    const state = status && status.state
    if (state === 'fallback') {
      // Key the cooldown to the Session that failed: a new turn (new
      // `activeSessionId`) in the same workspace must open immediately.
      failedAt.set(entry.workspaceId, { at: now(), sessionId: entry.sessionId })
      if (rpc && !simulated) {
        startPolling(entry, status && status.error)
      } else {
        notify(entry.workspaceId, 'fallback', null, entry.sessionId)
        close(entry.workspaceId, false)
        // No polling transport: retry the direct follow after the cooldown
        // instead of leaving the card blank until the busy signature changes.
        scheduleRetry(retryMs)
      }
      return
    }
    if (state === 'reconnecting') {
      notify(entry.workspaceId, 'reconnecting', null, entry.sessionId)
    } else if (state === 'ready' || state === 'connecting') {
      notify(entry.workspaceId, state, null, entry.sessionId)
    }
  }

  function open(target) {
    const entry = {
      workspaceId: target.workspaceId,
      sessionId: target.sessionId,
      live: emptyAttempt(),
      text: '',
      process: [],
      lastChunkKind: null,
      lastError: false,
      phase: 'connecting',
      transport: 'direct',
      simulated,
      timer: 0,
      pollTimer: 0,
      pollInFlight: false,
      pumpStarted: false,
      missingStreak: 0,
      errorStreak: 0,
      cursor: 0,
      lastEmit: 0,
      handle: null,
    }
    streams.set(entry.workspaceId, entry)
    notify(entry.workspaceId, 'connecting', null, entry.sessionId)
    // Clear any prior failure cooldown before attempting to open so a
    // synchronous fallback during openFollow() records a fresh failure instead
    // of being erased afterward.
    failedAt.delete(entry.workspaceId)
    if (entry.simulated) return
    if (!openFollow) {
      if (rpc) startPolling(entry, new Error('direct transport unavailable'))
      return
    }
    try {
      const handle = openFollow({
        sessionId: entry.sessionId,
        activate: false,
        onFrames: (frames) => onFrames(entry, frames),
        onStatus: (status) => onStatus(entry, status),
      })
      if (!disposed && streams.get(entry.workspaceId) === entry && entry.transport === 'direct') {
        entry.handle = handle
      } else {
        try {
          if (handle && typeof handle.close === 'function') handle.close()
        } catch (ignored) {
          /* already closed */
        }
      }
    } catch (error) {
      failedAt.set(entry.workspaceId, { at: now(), sessionId: entry.sessionId })
      notify(entry.workspaceId, 'fallback', null, entry.sessionId)
      close(entry.workspaceId, false)
    }
  }

  function clearRetry() {
    if (!retryTimer) return
    clearTimeout(retryTimer)
    retryTimer = 0
    retryDue = 0
  }

  /**
   * Arm the single failed-follow retry timer. Only the earliest deadline is
   * kept: a later `sync` that finds the same (or a later) due time keeps the
   * armed timer, a shorter cooldown replaces it. The callback re-runs `sync`
   * with the last target list, so a target that disappeared meanwhile stays
   * closed and a still-busy card gets another follow attempt.
   */
  function scheduleRetry(delay) {
    if (disposed) return
    const wait = Math.max(1000, Math.ceil(Number(delay) || 0))
    const due = now() + wait
    if (retryTimer && retryDue <= due) return
    clearRetry()
    retryDue = due
    retryTimer = setTimeout(() => {
      retryTimer = 0
      retryDue = 0
      if (disposed) return
      sync(targets, { simulated })
    }, wait)
    // A Node smoke process must not hang on an armed timer; browsers expose
    // `setTimeout` as a number and have no `unref`.
    if (retryTimer && typeof retryTimer.unref === 'function') retryTimer.unref()
  }

  /** Delay until the earliest failed workspace leaves its cooldown (0 = none). */
  function pendingRetryDelay() {
    const at = now()
    let delay = 0
    for (const target of targets) {
      // A workspace that is already followed (for example by the polling
      // fallback) needs no retry; only the direct follow is missing.
      if (streams.has(target.workspaceId)) continue
      const failure = failedAt.get(target.workspaceId)
      // A failure recorded for another Session is stale: the new turn is
      // allowed to open immediately.
      if (!failure || failure.sessionId !== target.sessionId) continue
      const remaining = retryMs - (at - failure.at)
      if (remaining <= 0) continue
      delay = delay === 0 ? remaining : Math.min(delay, remaining)
    }
    return delay
  }

  /**
   * Reconcile the stream set with the currently rendered busy cards.
   * Order matters: earlier entries (top of the visible grid) get the sockets.
   * `options.simulated` is the test seam (no socket); the target set and frame
   * parser stay exactly the same.
   */
  function sync(next, options) {
    if (disposed) disposed = false
    const wantSimulated = Boolean(options && options.simulated === true)
    if (options && options.maxStreams !== undefined) {
      const parsed = Number(options.maxStreams)
      if (Number.isFinite(parsed) && parsed >= 1) maxStreams = Math.floor(parsed)
    }
    targets = (Array.isArray(next) ? next : [])
      .filter((target) => target && target.workspaceId && target.sessionId)
      .map((target) => ({ workspaceId: String(target.workspaceId), sessionId: String(target.sessionId) }))
    // Switching between a real and a simulated transport closes the old entries.
    if (wantSimulated !== simulated) {
      for (const workspaceId of Array.from(streams.keys())) close(workspaceId, true)
      simulated = wantSimulated
    }
    // Enforce priority order & maxStreams: targets beyond the active window are
    // closed so higher-priority targets (e.g. a hovered subagent) preempt them,
    // while targets currently in failure cooldown yield their slot cleanly.
    const admitted = []
    for (const target of targets) {
      if (admitted.length >= maxStreams) break
      if (!streams.has(target.workspaceId)) {
        const failure = failedAt.get(target.workspaceId)
        if (failure && failure.sessionId === target.sessionId && now() - failure.at < retryMs) continue
      }
      admitted.push(target)
    }
    const admittedMap = new Map(admitted.map((item) => [item.workspaceId, item.sessionId]))
    for (const workspaceId of Array.from(streams.keys())) {
      const wantedSession = admittedMap.get(workspaceId)
      if (!wantedSession || wantedSession !== streams.get(workspaceId).sessionId) {
        close(workspaceId, true)
      }
    }
    for (const target of admitted) {
      if (streams.has(target.workspaceId)) continue
      open(target)
    }
    // `sync` may not run again during this turn (the busy signature is
    // unchanged), so a skipped/failed target arms its own retry. A target that
    // is no longer listed clears the timer: nothing left to retry.
    const retryDelay = pendingRetryDelay()
    if (retryDelay > 0) scheduleRetry(retryDelay)
    else clearRetry()
  }

  /**
   * Node smoke seam retained for the pure realtime unit suite. The mounted
   * product view and Playwright never call this; browser tests use the mux
   * WebSocket envelope through `setWorkspaceStream`.
   */
  function inject(workspaceId, frames, sessionId) {
    const id = workspaceId === undefined || workspaceId === null ? '' : String(workspaceId)
    const entry = streams.get(id)
    if (!entry) return false
    if (sessionId && String(sessionId) !== entry.sessionId) return false
    onFrames(entry, frames)
    return true
  }

  /** Session currently followed for a workspace (null when idle). */
  function sessionOf(workspaceId) {
    const entry = streams.get(workspaceId === undefined || workspaceId === null ? '' : String(workspaceId))
    return entry ? entry.sessionId : null
  }

  function dispose() {
    disposed = true
    clearRetry()
    for (const workspaceId of Array.from(streams.keys())) close(workspaceId, false)
    failedAt.clear()
    targets = []
  }

  return {
    sync,
    inject,
    sessionOf,
    dispose,
    /** Test/diagnostic read: which workspaces currently hold a stream. */
    active: () => Array.from(streams.keys()),
    /** Test/diagnostic read: whether the single failed-follow retry is armed. */
    retryPending: () => retryTimer !== 0,
  }
}

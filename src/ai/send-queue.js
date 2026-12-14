// Workspace-level send FIFO.
//
// The target rules (docs/wiki/window-panel-unit-fix.md §7):
//   * ONE request in flight per workspace — not per session;
//   * every window and every session of that workspace enqueues into the same
//     FIFO, in arrival order, so different sessions cannot send in parallel;
//   * an entry captures its target sessionId when it is enqueued; a later active
//     session switch never retargets it;
//   * the next entry starts only when the head completes (turn settled) or fails.
//
// The queue is deliberately DOM-free and has no timers. Composer/app own the
// actual send job and completion signal; the queue owns ordering and exposes a
// JSON-serialisable snapshot that panel-runtime mirrors into the canonical state
// (memory probe, cross-window queue display, tests).
//
// Entries are plain data plus a non-enumerable `job` callback so the snapshot
// stays serialisable.

function text(value) {
  return value === undefined || value === null ? '' : String(value)
}

function publicEntry(entry) {
  if (!entry) return null
  return {
    id: text(entry.id),
    requestId: text(entry.requestId),
    sessionId: text(entry.sessionId),
    text: text(entry.text),
    at: Number(entry.at) || 0,
    status: text(entry.status) || 'queued',
    placement: text(entry.placement) || 'queued',
    accepted: entry.accepted === true,
  }
}

export function emptyQueueSnapshot() {
  return { inFlight: null, pending: [], updatedAt: 0 }
}

/**
 * @param {object} deps
 * @param {(key: string, snapshot: object) => void} [deps.onChange]
 */
export function createWorkspaceQueues(deps) {
  const onChange = typeof (deps && deps.onChange) === 'function' ? deps.onChange : () => undefined
  /** @type {Map<string, {inFlight: object|null, pending: object[]}>} */
  const queues = new Map()
  let runner = null
  let seq = 0

  function stateOf(key) {
    const wanted = text(key)
    let queue = queues.get(wanted)
    if (!queue) {
      queue = { inFlight: null, pending: [] }
      queues.set(wanted, queue)
    }
    return queue
  }

  function snapshot(key) {
    const queue = stateOf(key)
    return {
      inFlight: publicEntry(queue.inFlight),
      pending: queue.pending.map(publicEntry),
      updatedAt: Date.now(),
    }
  }

  function emit(key) {
    try {
      onChange(text(key), snapshot(key))
    } catch (error) {
      /* A broken mirror must not break sending. */
    }
  }

  /** Inject the function that actually performs one send. */
  function setRunner(fn) {
    runner = typeof fn === 'function' ? fn : null
  }

  /**
   * Append an entry. `entry.job` is the send closure, kept off the snapshot.
   * The queue pumps itself when idle, so callers only enqueue + render.
   */
  function enqueue(key, entry) {
    const queue = stateOf(key)
    seq += 1
    const next = {
      id: 'q' + seq,
      requestId: text(entry && entry.requestId),
      sessionId: text(entry && entry.sessionId),
      text: text(entry && entry.text),
      at: Date.now(),
      status: 'queued',
      placement: 'queued',
      accepted: false,
      job: entry && typeof entry.job === 'function' ? entry.job : null,
      onCancel: entry && typeof entry.onCancel === 'function' ? entry.onCancel : null,
    }
    queue.pending.push(next)
    emit(key)
    pump(key)
    return publicEntry(next)
  }

  /** Start the head entry when nothing is in flight. Returns the entry or null. */
  function pump(key) {
    const queue = stateOf(key)
    if (queue.inFlight || queue.pending.length === 0 || !runner) return null
    const entry = queue.pending.shift()
    entry.status = 'in-flight'
    entry.placement = 'transcript'
    queue.inFlight = entry
    emit(key)
    const finish = () => complete(key, entry.id)
    let result
    try {
      result = runner(text(key), entry)
    } catch (error) {
      result = Promise.reject(error)
    }
    if (result && typeof result.then === 'function') result.catch(finish)
    return entry
  }

  /** Finish the in-flight entry (success, failure or cancel) and pump the next. */
  function complete(key, entryId) {
    const queue = stateOf(key)
    if (!queue.inFlight) return false
    if (entryId && queue.inFlight.id !== text(entryId)) return false
    const done = queue.inFlight
    done.status = 'done'
    queue.inFlight = null
    emit(key)
    pump(key)
    return true
  }

  /**
   * The Host admitted the prompt. A new-session entry learns its session id
   * here (it captured '' at enqueue time). Only accepted entries may complete
   * on a turn edge; the idle tick is the fallback.
   */
  function markAccepted(key, entryId, sessionId) {
    const queue = stateOf(key)
    if (!queue.inFlight || queue.inFlight.id !== text(entryId)) return false
    queue.inFlight.accepted = true
    queue.inFlight.acceptedAt = Date.now()
    if (sessionId) queue.inFlight.sessionId = text(sessionId)
    emit(key)
    return true
  }

  /**
   * A new-session entry learns its real session id after the Host created it.
   */
  function setSession(key, entryId, sessionId) {
    const queue = stateOf(key)
    const target =
      queue.inFlight && queue.inFlight.id === text(entryId)
        ? queue.inFlight
        : queue.pending.find((entry) => entry.id === text(entryId))
    if (!target) return false
    target.sessionId = text(sessionId)
    emit(key)
    return true
  }

  /**
   * Turn settled signal from the streaming layer: only the entry whose target
   * session just finished its turn may release the slot.
   */
  function completeBySession(sessionId, options) {
    const wanted = text(sessionId)
    if (!wanted) return ''
    const requireAccepted = !(options && options.allowUnaccepted)
    for (const [key, queue] of queues) {
      if (queue.inFlight && queue.inFlight.sessionId === wanted) {
        if (requireAccepted && queue.inFlight.accepted !== true) continue
        complete(key)
        return key
      }
    }
    return ''
  }

  /** Remove a queued (not yet started) client entry. */
  function cancel(key, entryId) {
    const queue = stateOf(key)
    const wanted = text(entryId)
    const index = queue.pending.findIndex((entry) => entry.id === wanted)
    if (index < 0) return false
    const [removed] = queue.pending.splice(index, 1)
    if (removed && typeof removed.onCancel === 'function') {
      try {
        removed.onCancel()
      } catch {
        /* Best effort cancellation notification. */
      }
    }
    emit(key)
    return true
  }

  function pending(key) {
    return stateOf(key).pending.map(publicEntry)
  }

  function busy(key) {
    return Boolean(stateOf(key).inFlight)
  }

  function inFlight(key) {
    return publicEntry(stateOf(key).inFlight)
  }

  function keys() {
    return [...queues.keys()]
  }

  function dispose() {
    for (const key of queues.keys()) {
      const queue = queues.get(key)
      const pendingCopy = queue.pending.splice(0, queue.pending.length)
      queue.inFlight = null
      for (const item of pendingCopy) {
        if (item && typeof item.onCancel === 'function') {
          try {
            item.onCancel()
          } catch {
            /* Best effort cancellation notification. */
          }
        }
      }
      emit(key)
    }
    queues.clear()
    runner = null
  }

  return {
    setRunner,
    enqueue,
    pump,
    complete,
    markAccepted,
    setSession,
    completeBySession,
    cancel,
    pending,
    busy,
    inFlight,
    snapshot,
    keys,
    dispose,
  }
}

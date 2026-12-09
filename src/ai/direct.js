// Direct browser transport for one session follow stream.
//
// The Host still exposes the same RPC surface; this only replaces the polling
// of `sessionDrain` with a same-origin `/api/remote.mux` WebSocket. The wire
// shape is the same `snapshot / event / assistant-stream` item stream the Host
// pump compacts, so `applyFrame` can consume it unchanged.
//
// This is deliberately a best-effort transport: any handshake/follow failure
// reports `fallback` and the caller resumes polling. Sending/cancel still go
// through the existing RPC actions.
//
// Approvals/questions are NOT transported here: the AI panel mirrors the
// native `uiSession.sessionStatus.pendingInteraction` carrier (see app.js), so
// this stream no longer opens the old `$events` waterfall channel.

const FOLLOW_LIMIT = 200
const READY_TIMEOUT = 8000
const FOLLOW_REQUEST = (sessionId, activate = true) => ({
  address: { kind: 'session', sessionId },
  activate: activate !== false,
  assistantStream: true,
  maxMessages: FOLLOW_LIMIT,
})

function makeId(prefix) {
  try {
    return prefix + '-' + crypto.randomUUID()
  } catch (error) {
    return prefix + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2)
  }
}

/**
 * Open one direct follow stream.
 *
 * @param {{
 *   sessionId: string,
 *   onFrames: (frames: unknown[]) => void,
 *   onStatus: (status: {state: string, error: string}) => void,
 * }} options
 * @returns handle with `close()`
 */
export function openDirectFollow({ sessionId, onFrames, onStatus, activate = true }) {
  const shouldActivate = activate !== false
  let socket = null
  let stopped = false
  let generation = 0
  let followId = ''
  let ready = false
  let retryTimer = 0
  let readyTimer = 0
  let retryCount = 0

  const notify = (state, error) => {
    if (stopped) return
    try {
      onStatus({ state, error: error ? String(error.message || error) : '' })
    } catch (ignored) {
      /* status is diagnostic */
    }
  }

  const clearTimers = () => {
    if (retryTimer) {
      clearTimeout(retryTimer)
      retryTimer = 0
    }
    if (readyTimer) {
      clearTimeout(readyTimer)
      readyTimer = 0
    }
  }

  const closeSocket = () => {
    const current = socket
    socket = null
    ready = false
    if (!current) return
    current.onopen = null
    current.onmessage = null
    current.onerror = null
    current.onclose = null
    try {
      current.close(1000, 'client closed')
    } catch (error) {
      /* already closed */
    }
  }

  const fallback = (error) => {
    if (stopped) return
    clearTimers()
    closeSocket()
    notify('fallback', error)
  }

  const scheduleRetry = (error) => {
    if (stopped) return
    clearTimers()
    closeSocket()
    retryCount += 1
    if (retryCount > 3) {
      fallback(error)
      return
    }
    notify('reconnecting', error)
    retryTimer = setTimeout(() => {
      retryTimer = 0
      connect()
    }, 500 * retryCount)
  }

  const send = (frame) => {
    if (!socket || socket.readyState !== 1) return false
    try {
      socket.send(JSON.stringify(frame))
      return true
    } catch (error) {
      return false
    }
  }

  const openFollow = () => {
    followId = makeId('follow')
    const opened = send({
      type: 'open',
      streamId: followId,
      endpoint: 'session/follow',
      payload: { args: { request: FOLLOW_REQUEST(sessionId, shouldActivate) } },
    })
    if (!opened) {
      fallback(new Error('follow open failed'))
      return
    }
    // The Host answers `session/follow` with a snapshot immediately. If no
    // frame arrives (e.g. a Host without the mux endpoint), fall back to
    // polling instead of waiting forever with a dead socket.
    readyTimer = setTimeout(() => {
      readyTimer = 0
      if (stopped || !socket) return
      fallback(new Error('follow timeout'))
    }, READY_TIMEOUT)
  }

  const onFrame = (frame, streamId) => {
    if (stopped) return
    if (streamId !== followId) return
    if (frame.type === 'item') {
      if (readyTimer) {
        clearTimeout(readyTimer)
        readyTimer = 0
      }
      retryCount = 0
      onFrames([frame.value])
      return
    }
    if (frame.type === 'error') {
      fallback(frame.error || new Error('follow stream failed'))
    } else if (frame.type === 'end') {
      fallback(new Error('follow stream ended'))
    }
  }

  function connect() {
    if (stopped) return
    clearTimers()
    closeSocket()
    const gen = ++generation
    const protocol = location.protocol === 'https:' ? 'wss://' : 'ws://'
    let ws
    try {
      const Socket =
        typeof globalThis !== 'undefined' && globalThis.__FM_TEST_MUX_WS__ ? globalThis.__FM_TEST_MUX_WS__ : WebSocket
      ws = new Socket(protocol + location.host + '/api/remote.mux')
    } catch (error) {
      fallback(error)
      return
    }
    socket = ws
    notify('connecting')

    ws.onopen = () => {
      if (socket !== ws || stopped || gen !== generation) return
      ready = true
      notify('ready')
      openFollow()
    }
    ws.onmessage = (event) => {
      if (socket !== ws || stopped || gen !== generation) return
      let frame
      try {
        frame = JSON.parse(event.data)
      } catch (error) {
        return
      }
      onFrame(frame, frame && frame.streamId)
    }
    ws.onerror = () => {
      if (socket !== ws || stopped || gen !== generation) return
      // onclose carries the useful state; do not close twice here.
    }
    ws.onclose = () => {
      if (socket !== ws || stopped || gen !== generation) return
      if (!ready) fallback(new Error('socket closed before ready'))
      else scheduleRetry(new Error('socket closed'))
    }
  }

  connect()

  return {
    sessionId,
    close() {
      stopped = true
      clearTimers()
      closeSocket()
    },
  }
}

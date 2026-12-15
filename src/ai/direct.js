// Direct transport for one session follow stream.
//
// Preferred path (DSH 0.3.0+ Desktop Electron IPC & Web): `remote.session.follow`
// via `clientCtx`, which automatically speaks over the active Connection carrier
// (Electron in-process IPC on `file://` or the shared authenticated mux socket on
// Web). Fallback path (DSH 0.2.2 or standalone HTTP pages): same-origin
// `/api/remote.mux` WebSocket.
//
// The wire shape is the same `snapshot / event / assistant-stream` item stream
// the Host pump compacts, so `applyFrame` can consume it unchanged.
//
// This is deliberately a best-effort transport: any handshake/follow failure
// reports `fallback` and the caller resumes polling. Sending/cancel still go
// through the existing RPC actions.
//
// Approvals/questions are NOT transported here: the AI panel mirrors the
// native `uiSession.sessionStatus` / `uiSession.pendingInteractions` carrier
// (see app.js), so this stream no longer opens the old `$events` waterfall channel.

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

function resolveNativeRemoteFollow(getClientCtx) {
  let ctx = null
  try {
    ctx = typeof getClientCtx === 'function' ? getClientCtx() : getClientCtx
  } catch {
    ctx = null
  }
  if (!ctx || typeof ctx.get !== 'function') return null
  try {
    const remoteSession = ctx.get('remote.session')
    if (remoteSession && typeof remoteSession.follow === 'function') {
      return (req, signal) => remoteSession.follow(req, signal)
    }
  } catch {
    /* Optional service on DSH 0.2.2 or uninjected scope. */
  }
  try {
    const remote = ctx.get('remote')
    if (remote && remote.session && typeof remote.session.follow === 'function') {
      return (req, signal) => remote.session.follow(req, signal)
    }
  } catch {
    /* Optional service on DSH 0.2.2 or uninjected scope. */
  }
  return null
}

function canUseMuxWebSocket() {
  if (typeof globalThis !== 'undefined' && globalThis.__FM_TEST_MUX_WS__) return true
  if (typeof location === 'undefined' || !location) return false
  return (location.protocol === 'http:' || location.protocol === 'https:') && Boolean(location.host)
}

/**
 * Open one direct follow stream.
 *
 * @param {{
 *   sessionId: string,
 *   onFrames: (frames: unknown[]) => void,
 *   onStatus: (status: {state: string, error: string}) => void,
 *   activate?: boolean,
 *   getClientCtx?: () => unknown,
 * }} options
 * @returns handle with `close()`
 */
export function openDirectFollow({ sessionId, onFrames, onStatus, activate = true, getClientCtx = null }) {
  const shouldActivate = activate !== false
  let socket = null
  let nativeAbort = null
  let nativeStream = null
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

  const closeNative = () => {
    const ac = nativeAbort
    const stream = nativeStream
    nativeAbort = null
    nativeStream = null
    if (ac) {
      try {
        ac.abort()
      } catch {
        /* already aborted */
      }
    }
    if (stream && typeof stream.dispose === 'function') {
      try {
        stream.dispose()
      } catch {
        /* already disposed */
      }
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

  const closeTransport = () => {
    closeNative()
    closeSocket()
  }

  const fallback = (error) => {
    if (stopped) return
    clearTimers()
    closeTransport()
    notify('fallback', error)
  }

  const scheduleRetry = (error) => {
    if (stopped) return
    clearTimers()
    closeTransport()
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

  function connectWebSocket(gen) {
    if (!canUseMuxWebSocket()) {
      fallback(new Error('mux websocket requires http(s) origin'))
      return
    }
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

  function connectNative(nativeFollow, gen) {
    const ac = new AbortController()
    let stream
    try {
      stream = nativeFollow(FOLLOW_REQUEST(sessionId, shouldActivate), ac.signal)
    } catch (error) {
      if (canUseMuxWebSocket()) {
        connectWebSocket(gen)
      } else {
        fallback(error)
      }
      return
    }
    if (!stream || typeof stream[Symbol.asyncIterator] !== 'function') {
      if (canUseMuxWebSocket()) {
        connectWebSocket(gen)
      } else {
        fallback(new Error('native follow did not return an async iterable'))
      }
      return
    }
    nativeAbort = ac
    nativeStream = stream
    ready = true
    notify('connecting')
    notify('ready')
    let sawFirstFrame = false
    readyTimer = setTimeout(() => {
      readyTimer = 0
      if (stopped || gen !== generation || nativeStream !== stream) return
      fallback(new Error('follow timeout'))
    }, READY_TIMEOUT)

    ;(async () => {
      try {
        for await (const item of stream) {
          if (stopped || gen !== generation || nativeStream !== stream) return
          if (!sawFirstFrame) {
            sawFirstFrame = true
            if (readyTimer) {
              clearTimeout(readyTimer)
              readyTimer = 0
            }
            retryCount = 0
          }
          if (item && typeof item === 'object') onFrames([item])
        }
        if (stopped || gen !== generation || nativeStream !== stream) return
        if (!sawFirstFrame && canUseMuxWebSocket()) {
          clearTimers()
          closeNative()
          connectWebSocket(gen)
          return
        }
        if (sawFirstFrame) scheduleRetry(new Error('native follow ended'))
        else fallback(new Error('native follow ended'))
      } catch (error) {
        if (stopped || gen !== generation || nativeStream !== stream) return
        if (!sawFirstFrame && canUseMuxWebSocket()) {
          clearTimers()
          closeNative()
          connectWebSocket(gen)
          return
        }
        if (sawFirstFrame) scheduleRetry(error)
        else fallback(error)
      }
    })()
  }

  function connect() {
    if (stopped) return
    clearTimers()
    closeTransport()
    const gen = ++generation
    const nativeFollow = resolveNativeRemoteFollow(getClientCtx)
    if (nativeFollow) {
      connectNative(nativeFollow, gen)
      return
    }
    connectWebSocket(gen)
  }

  connect()

  return {
    sessionId,
    close() {
      stopped = true
      clearTimers()
      closeTransport()
    },
  }
}

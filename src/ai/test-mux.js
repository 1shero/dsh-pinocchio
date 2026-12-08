// Test-only in-process replacement for the same-origin remote mux.
// It preserves the WebSocket/open/follow/item envelope used by direct.js;
// tests never call the live-line parser directly.
const sockets = new Set()

class TestMuxSocket {
  static instances = sockets

  constructor(url) {
    this.url = url
    this.readyState = 0
    this.sent = []
    this.streamId = ''
    this.sessionId = ''
    sockets.add(this)
    queueMicrotask(() => {
      if (this.readyState !== 0) return
      this.readyState = 1
      if (typeof this.onopen === 'function') this.onopen()
    })
  }

  send(text) {
    const frame = JSON.parse(text)
    this.sent.push(frame)
    if (frame && frame.type === 'open') {
      this.streamId = String(frame.streamId || '')
      const request = frame.payload && frame.payload.args && frame.payload.args.request
      this.sessionId = String((request && request.address && request.address.sessionId) || '')
    }
  }

  close() {
    if (this.readyState === 3) return
    this.readyState = 3
    sockets.delete(this)
    if (typeof this.onclose === 'function') this.onclose()
  }
}

export function testMuxWebSocket() {
  return TestMuxSocket
}

export function pushTestMuxFrames(sessionId, frames) {
  const target = String(sessionId == null ? '' : sessionId)
  for (const socket of Array.from(sockets)) {
    if (socket.readyState !== 1 || socket.sessionId !== target || !socket.streamId) continue
    for (const value of Array.isArray(frames) ? frames : []) {
      if (typeof socket.onmessage === 'function') {
        socket.onmessage({ data: JSON.stringify({ type: 'item', streamId: socket.streamId, value }) })
      }
    }
  }
  return true
}

export function clearTestMux() {
  for (const socket of Array.from(sockets)) socket.close()
}

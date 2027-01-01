// Debug diagnostics: session probe, event shape redaction, boot report.

export function createDiagnostics(deps) {
  const rpc = deps.rpc
  const trace = deps.trace
  const React = deps.React
  function sessionApi(ctx) {
    try {
      const colonSvc = ctx.get('remote:session')
      if (colonSvc) return colonSvc
      const remote = ctx.get('remote')
      if (!remote) return null
      return remote.session || null
    } catch (error) {
      trace('session-api-unavailable', { message: String((error && error.message) || error) })
      return null
    }
  }

  function reportDiagnostics(ctx) {
    let remoteKeys = []
    let hasSession = false
    try {
      hasSession = Boolean(ctx.get('remote:session'))
      const remote = ctx.get('remote')
      if (remote) {
        remoteKeys = Object.keys(remote).slice(0, 40)
        if (!hasSession) hasSession = Boolean(remote.session)
      }
    } catch (error) {
      hasSession = false
    }
    const probe = {
      kind: 'boot',
      origin: String((globalThis.location && globalThis.location.origin) || ''),
      hasHostGlobal: typeof globalThis.host !== 'undefined',
      hostCallable: Boolean(globalThis.host && typeof globalThis.host.call === 'function'),
      hasRemote: remoteKeys.length > 0,
      hasSessionRemote: hasSession,
      remoteKeys,
      reactVersion: String(React.version || ''),
    }
    rpc('report', probe).catch(() => {})
  }

  /* ----------------------------------------------------------------- */
  /* M4.1 session probe (temporary; gated on the debug switch)         */
  /* ----------------------------------------------------------------- */

  /** Describe one event's structure without copying user text. */
  function redactEvent(event) {
    const data = event && event.data ? event.data : {}
    const shape = { dataKeys: Object.keys(data).slice(0, 10) }
    const message = data.message
    if (message && typeof message === 'object') {
      shape.messageKeys = Object.keys(message).slice(0, 10)
      if (Array.isArray(message.content)) {
        shape.blocks = message.content
          .slice(0, 6)
          .map((block) => (block && block.type ? block.type + '{' + Object.keys(block).join(',') + '}' : typeof block))
      }
    }
    if (Array.isArray(data.content)) {
      shape.content = data.content
        .slice(0, 4)
        .map((part) => (part && part.type ? part.type + '{' + Object.keys(part).join(',') + '}' : typeof part))
    }
    if (typeof data.name === 'string') shape.name = data.name
    if (typeof data.arguments === 'string') shape.argumentChars = data.arguments.length
    if (typeof data.turn === 'number') shape.turn = data.turn
    if (typeof data.step === 'number') shape.step = data.step
    return shape
  }

  async function probeSessionsLegacy(ctx) {
    const report = { kind: 'probe' }
    const get = (name) => {
      try {
        return ctx.get(name)
      } catch (error) {
        return undefined
      }
    }
    const remote = get('remote')
    report.remote = Boolean(remote)
    const keysOf = (name) => {
      const service = get(name)
      if (!service) return null
      try {
        return Object.keys(service)
      } catch (error) {
        return ['<unreadable>']
      }
    }
    report.services = {
      workspaces: keysOf('workspaces'),
      uiWorkspace: keysOf('uiWorkspace'),
      sessions: keysOf('sessions'),
    }
    const session = sessionApi(ctx)
    if (!session) {
      report.missing = 'remote:session'
      trace('probe', report)
      return
    }
    try {
      report.methods = Object.keys(session)
    } catch (error) {
      report.methods = ['<unreadable>']
    }

    let listing = null
    try {
      listing = await session.list({})
    } catch (error) {
      report.listError = String((error && error.message) || error)
    }
    const items = listing && Array.isArray(listing.items) ? listing.items : []
    report.list = {
      count: items.length,
      sample: items.slice(0, 3).map((item) => ({
        cwd: item.cwd || null,
        running: Boolean(item.running),
        blank: Boolean(item.blank),
        hasProjections: Boolean(item.projections),
      })),
    }

    const target = items.find((item) => !item.blank) || items[0]
    if (!target) {
      trace('probe', report)
      return
    }

    let frames = null
    try {
      frames = session.follow({
        address: { kind: 'session', sessionId: target.sessionId },
        activate: false,
        assistantStream: true,
      })
    } catch (error) {
      report.followError = String((error && error.message) || error)
    }
    report.follow = {
      type: typeof frames,
      asyncIterable: Boolean(frames && typeof frames[Symbol.asyncIterator] === 'function'),
      thenable: Boolean(frames && typeof frames.then === 'function'),
    }
    if (!frames || typeof frames[Symbol.asyncIterator] !== 'function') {
      trace('probe', report)
      return
    }

    const shapes = {}
    const types = {}
    let records = -1
    let snapshotKeys = null
    const iterator = frames[Symbol.asyncIterator]()
    const deadline = Date.now() + 3000
    try {
      while (Date.now() < deadline) {
        const step = await Promise.race([
          iterator.next(),
          new Promise((resolve) => setTimeout(() => resolve(null), 700)),
        ])
        if (!step || step.done) break
        const frame = step.value
        if (!frame || !frame.type) continue
        types[frame.type] = (types[frame.type] || 0) + 1
        if (frame.type === 'snapshot') {
          snapshotKeys = Object.keys(frame)
          records = Array.isArray(frame.records) ? frame.records.length : -1
          for (const record of (frame.records || []).slice(0, 60)) {
            const event = record && record.event ? record.event : record
            if (!event || !event.type) continue
            if (!shapes[event.type]) shapes[event.type] = redactEvent(event)
            if (Object.keys(shapes).length >= 12) break
          }
        }
        if (frame.type === 'event') {
          const event = frame.event
          if (event && event.type && !shapes[event.type]) shapes[event.type] = redactEvent(event)
        }
      }
    } catch (error) {
      report.followLoopError = String((error && error.message) || error)
    } finally {
      try {
        if (typeof iterator.return === 'function') iterator.return()
      } catch (error) {
        /* Closing the stream is best effort. */
      }
    }
    report.follow.types = types
    report.follow.records = records
    report.follow.snapshotKeys = snapshotKeys
    report.follow.eventShapes = shapes
    trace('probe', report)
  }

  /* ----------------------------------------------------------------- */
  /* M4.1 session probe over the plugin's own host route                */
  /* ----------------------------------------------------------------- */

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms))
  }

  async function probeSessions() {
    const report = { kind: 'probe' }
    let listing = null
    try {
      listing = await rpc('sessionList')
    } catch (error) {
      report.listError = String((error && error.message) || error)
    }
    const items = listing && Array.isArray(listing.items) ? listing.items : []
    report.list = {
      count: items.length,
      sample: items.slice(0, 3).map((item) => ({
        cwd: item.cwd || null,
        running: Boolean(item.running),
        blank: Boolean(item.blank),
      })),
    }
    const target = items.find((item) => !item.blank) || items[0]
    if (!target) {
      trace('probe', report)
      return
    }
    report.target = { cwd: target.cwd || null, running: Boolean(target.running) }

    try {
      const started = await rpc('sessionFollow', { sessionId: target.sessionId, activate: false })
      report.follow = { started: true, frames: started.frames, finished: started.finished }
    } catch (error) {
      report.followError = String((error && error.message) || error)
      trace('probe', report)
      return
    }

    const shapes = {}
    const types = {}
    let records = -1
    let snapshotKeys = null
    let cursor = 0
    let drained = 0
    for (let round = 0; round < 8; round += 1) {
      await sleep(350)
      let batch = null
      try {
        batch = await rpc('sessionDrain', { sessionId: target.sessionId, cursor })
      } catch (error) {
        report.drainError = String((error && error.message) || error)
        break
      }
      cursor = batch.cursor || cursor
      const frames = Array.isArray(batch.frames) ? batch.frames : []
      drained += frames.length
      for (const frame of frames) {
        if (!frame || !frame.type) continue
        types[frame.type] = (types[frame.type] || 0) + 1
        if (frame.type === 'snapshot') {
          snapshotKeys = Object.keys(frame)
          records = Array.isArray(frame.records) ? frame.records.length : -1
          for (const record of (frame.records || []).slice(0, 60)) {
            const event = record && record.event ? record.event : record
            if (!event || !event.type) continue
            if (!shapes[event.type]) shapes[event.type] = redactEvent(event)
            if (Object.keys(shapes).length >= 14) break
          }
        }
        if (frame.type === 'event') {
          const event = frame.event
          if (event && event.type && !shapes[event.type]) shapes[event.type] = redactEvent(event)
        }
        if (frame.type === 'assistant-stream' && !shapes['assistant-stream']) {
          const inner = frame.frame || {}
          shapes['assistant-stream'] = {
            innerKeys: Object.keys(inner).slice(0, 8),
            chunkKeys: inner.chunk && typeof inner.chunk === 'object' ? Object.keys(inner.chunk).slice(0, 10) : null,
          }
        }
      }
      if (batch.finished) break
    }

    try {
      await rpc('sessionStop', { sessionId: target.sessionId })
    } catch (error) {
      /* Stopping is best effort. */
    }

    report.follow = report.follow || {}
    report.follow.types = types
    report.follow.records = records
    report.follow.drained = drained
    report.follow.snapshotKeys = snapshotKeys
    report.follow.eventShapes = shapes
    trace('probe', report)
  }

  return { sessionApi, report: reportDiagnostics, redactEvent, probeLegacy: probeSessionsLegacy, probe: probeSessions }
}

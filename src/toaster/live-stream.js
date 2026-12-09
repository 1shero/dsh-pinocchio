// Client-side 3-line live process streaming engine for Toaster v4.
// Reuses `openDirectFollow` (src/ai/direct.js) + `src/ai/process-rows.js` (PROCESS_LINE_MAX = 3)
// with automatic 200ms `sessionDrain` fallback (same production path as workspace-manager-realtime.js).
// - Default streams ONLY the oldest unfinished running job per toaster card (auto-relays on completion).
// - Supports on-demand `focusJob(toasterId, jobId, sessionId)` when the user expands concurrent jobs
//   and immediately tears down ad-hoc follows via `clearFocus(toasterId)` on collapse/close.
// Zero module-level mutable state.
import { openDirectFollow } from '../ai/direct.js'
import {
  PROCESS_LINE_MAX,
  applyProcessEvent,
  applyStreamFrame,
  attemptActivity,
  attemptAnswer,
  attemptProcessRows,
  classifyLiveFrame,
  emptyAttempt,
  parseCompactAttempt,
  replayAttemptRecords,
} from '../ai/process-rows.js'

export const TOASTER_LIVE_THROTTLE_MS = 100
export const TOASTER_LIVE_POLL_MS = 200

function formatLinesFromEntry(entry) {
  const rows = attemptProcessRows(entry.live) || []
  const lines = []
  for (const row of rows) {
    if (!row) continue
    const icon = row.kind === 'reasoning' ? '✦' : row.kind === 'code' ? '⌘' : row.kind === 'tool' ? '▸' : '·'
    const text = row.detail ? `${row.label} · ${row.detail}` : row.label || ''
    if (text) lines.push({ kind: row.kind || 'tool', icon, text })
  }
  const ans = attemptAnswer(entry.live)
  if (ans && ans.trim()) {
    const cleanLines = ans
      .replace(/\r\n?/g, '\n')
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean)
    const lastLine = cleanLines[cleanLines.length - 1]
    if (lastLine) {
      lines.push({ kind: 'output', icon: '✎', text: lastLine })
    }
  }
  return lines.slice(-PROCESS_LINE_MAX)
}

function normalizeWireFrame(frame) {
  if (!frame || typeof frame !== 'object') return frame
  if (frame.type === 'assistant-stream' && !frame.frame && frame.phase) {
    const rawChunk = frame.chunk && typeof frame.chunk === 'object' ? frame.chunk : null
    const normChunk = rawChunk
      ? {
          type: rawChunk.type,
          text:
            typeof rawChunk.text === 'string'
              ? rawChunk.text
              : typeof rawChunk.delta === 'string'
                ? rawChunk.delta
                : '',
          id: rawChunk.id || rawChunk.toolCallId || '',
          name: rawChunk.name || rawChunk.toolName || '',
          argumentsDelta:
            typeof rawChunk.argumentsDelta === 'string'
              ? rawChunk.argumentsDelta
              : typeof rawChunk.argsText === 'string'
                ? rawChunk.argsText
                : '',
        }
      : undefined
    return {
      type: 'assistant-stream',
      frame: {
        type: frame.phase,
        chunk: normChunk,
      },
    }
  }
  return frame
}

function resolveActivityFromEntry(entry) {
  const derived = attemptActivity(entry.live)
  if (
    derived &&
    (derived.kind === 'code' || derived.kind === 'tool' || derived.kind === 'output' || derived.kind === 'thinking')
  ) {
    return derived.kind
  }
  if (entry.lastChunkKind === 'output' && attemptAnswer(entry.live)) return 'output'
  if (entry.lastChunkKind === 'thinking' && entry.live && entry.live.reasoning) return 'thinking'
  return 'running'
}

export function createToasterLiveStream(deps = {}) {
  const openFollow = typeof deps.openFollow === 'function' ? deps.openFollow : openDirectFollow
  const rpc = typeof deps.rpc === 'function' ? deps.rpc : null
  const throttleMs =
    Number.isFinite(Number(deps.throttleMs)) && Number(deps.throttleMs) >= 0
      ? Number(deps.throttleMs)
      : TOASTER_LIVE_THROTTLE_MS
  const pollMs = Math.max(15, Math.floor(Number(deps.pollMs) || TOASTER_LIVE_POLL_MS))
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now()

  const entries = new Map() // jobId -> StreamEntry
  const primaryByToaster = new Map() // toasterId -> { jobId, sessionId }
  const focusByToaster = new Map() // toasterId -> { jobId, sessionId }
  const listeners = new Set()
  let disposed = false

  function notify() {
    if (disposed) return
    for (const fn of Array.from(listeners)) {
      try {
        fn()
      } catch {
        /* isolate subscriber errors */
      }
    }
  }

  function syncEntryFormatted(entry) {
    if (!entry || entry.closed) return
    if (entry.dirty) {
      entry.lines = formatLinesFromEntry(entry)
      entry.activity = resolveActivityFromEntry(entry)
      entry.dirty = false
    }
  }

  function hasOtherOpenEntryForSession(sessionId, excludeEntry) {
    if (!sessionId) return false
    for (const other of entries.values()) {
      if (other && other !== excludeEntry && !other.closed && other.sessionId === sessionId) {
        return true
      }
    }
    return false
  }

  function scheduleNotify(entry) {
    if (disposed || !entry || entry.closed) return
    if (throttleMs <= 0) {
      syncEntryFormatted(entry)
      entry.lastEmit = now()
      notify()
      return
    }
    const elapsed = now() - (entry.lastEmit || 0)
    if (elapsed >= throttleMs) {
      if (entry.emitTimer) {
        clearTimeout(entry.emitTimer)
        entry.emitTimer = 0
      }
      syncEntryFormatted(entry)
      entry.lastEmit = now()
      notify()
      return
    }
    if (!entry.emitTimer) {
      entry.emitTimer = setTimeout(
        () => {
          entry.emitTimer = 0
          if (disposed || entry.closed) return
          syncEntryFormatted(entry)
          entry.lastEmit = now()
          notify()
        },
        Math.max(10, throttleMs - elapsed),
      )
      if (typeof entry.emitTimer.unref === 'function') entry.emitTimer.unref()
    }
  }

  function closeEntry(entry) {
    if (!entry) return
    entry.closed = true
    if (entry.emitTimer) {
      clearTimeout(entry.emitTimer)
      entry.emitTimer = 0
    }
    if (entry.pollTimer) {
      clearInterval(entry.pollTimer)
      entry.pollTimer = 0
    }
    if (entry.drainPumpStarted && rpc) {
      entry.drainPumpStarted = false
      if (!hasOtherOpenEntryForSession(entry.sessionId, entry)) {
        Promise.resolve(rpc('sessionStop', { sessionId: entry.sessionId })).catch(() => {})
      }
    }
    if (entry.handle && typeof entry.handle.close === 'function') {
      try {
        entry.handle.close()
      } catch {
        /* best effort */
      }
    }
    entry.handle = null
  }

  function applyFrame(entry, rawFrame) {
    if (!entry || entry.closed || !rawFrame || typeof rawFrame !== 'object') return
    const frame = normalizeWireFrame(rawFrame)
    const classified = classifyLiveFrame(frame)
    const kind = classified && classified.kind ? classified.kind : 'ignore'
    if (kind === 'snapshot') {
      const snap = frame.snapshot && typeof frame.snapshot === 'object' ? frame.snapshot : frame
      const compact = snap && snap.assistantStream && snap.assistantStream.activeAttempt
      const streamArr =
        compact && Array.isArray(compact.stream) ? compact.stream : Array.isArray(compact) ? compact : null
      if (streamArr && streamArr.length > 0) {
        entry.live = parseCompactAttempt(streamArr)
      } else if (Array.isArray(snap && snap.records)) {
        entry.live = replayAttemptRecords(snap.records)
      }
    } else if (kind === 'stream-start') {
      entry.live = applyStreamFrame(entry.live, frame.frame)
    } else if (kind === 'stream-chunk') {
      const stream = frame.frame && typeof frame.frame === 'object' ? frame.frame : null
      const chunk = stream && stream.chunk && typeof stream.chunk === 'object' ? stream.chunk : null
      if (chunk) {
        if (chunk.type === 'reasoning-delta') entry.lastChunkKind = 'thinking'
        else if (chunk.type === 'text-delta') entry.lastChunkKind = 'output'
        else if (chunk.type === 'tool-call-delta') entry.lastChunkKind = 'tool'
      }
      entry.live = applyStreamFrame(entry.live, stream)
    } else if (kind === 'event') {
      const evRes = applyProcessEvent(entry.live, classified.event)
      if (evRes && evRes.action === 'clear') entry.lastChunkKind = ''
    } else {
      return
    }
    entry.dirty = true
    scheduleNotify(entry)
  }

  function startDrainFallback(entry) {
    if (disposed || entry.closed || entry.drainStarted || !rpc) return
    entry.drainStarted = true
    let inFlight = false

    const stopPoll = () => {
      if (entry.pollTimer) {
        clearInterval(entry.pollTimer)
        entry.pollTimer = 0
      }
    }

    const drainOnce = async () => {
      if (disposed || entry.closed || inFlight) return
      inFlight = true
      try {
        if (!entry.drainPumpStarted) {
          await rpc('sessionFollow', { sessionId: entry.sessionId, activate: false })
          if (disposed || entry.closed) {
            if (!hasOtherOpenEntryForSession(entry.sessionId, entry)) {
              Promise.resolve(rpc('sessionStop', { sessionId: entry.sessionId })).catch(() => {})
            }
            return
          }
          entry.drainPumpStarted = true
        }
        const res = await rpc('sessionDrain', { sessionId: entry.sessionId, cursor: entry.drainCursor || 0 })
        if (!res || entry.closed) return
        if (res.missing) {
          entry.missingStreak = (entry.missingStreak || 0) + 1
          if (entry.missingStreak >= 3) {
            entry.drainPumpStarted = false
            stopPoll()
          }
          return
        }
        entry.missingStreak = 0
        if (res.reset) {
          entry.drainCursor = 0
          entry.live = emptyAttempt()
        }
        if (Number.isFinite(Number(res.cursor))) entry.drainCursor = Number(res.cursor)
        const frames = Array.isArray(res.frames) ? res.frames : Array.isArray(res.events) ? res.events : []
        for (const f of frames) applyFrame(entry, f)
        if (res.finished) {
          stopPoll()
        }
      } catch {
        /* ignore transient poll error */
      } finally {
        inFlight = false
      }
    }
    drainOnce()
    entry.pollTimer = setInterval(drainOnce, pollMs)
    if (typeof entry.pollTimer.unref === 'function') entry.pollTimer.unref()
  }

  function ensureStream(toasterId, jobId, sessionId) {
    if (disposed || !jobId || !sessionId) return
    const existing = entries.get(jobId)
    if (existing && existing.sessionId === sessionId && !existing.closed) {
      existing.toasterId = toasterId
      return
    }
    if (existing) {
      closeEntry(existing)
      entries.delete(jobId)
    }
    const entry = {
      toasterId,
      jobId,
      sessionId,
      live: emptyAttempt(),
      lines: [],
      activity: 'running',
      lastChunkKind: '',
      lastEmit: 0,
      emitTimer: 0,
      pollTimer: 0,
      drainCursor: 0,
      drainStarted: false,
      drainPumpStarted: false,
      closed: false,
      dirty: false,
      missingStreak: 0,
      handle: null,
    }
    entries.set(jobId, entry)
    try {
      entry.handle = openFollow({
        sessionId,
        onFrames: (frames) => {
          if (!Array.isArray(frames)) return
          for (const frame of frames) applyFrame(entry, frame)
        },
        onStatus: (status) => {
          const st = status && typeof status === 'object' ? status.state : String(status || '')
          if ((st === 'fallback' || st === 'ended' || st === 'closed' || st === 'error') && !entry.closed) {
            startDrainFallback(entry)
          }
        },
      })
    } catch {
      startDrainFallback(entry)
    }
  }

  function reconcileStreams() {
    const wanted = new Map() // jobId -> { toasterId, sessionId }
    for (const [tid, rec] of primaryByToaster.entries()) {
      if (rec && rec.jobId && rec.sessionId) wanted.set(rec.jobId, { toasterId: tid, sessionId: rec.sessionId })
    }
    for (const [tid, rec] of focusByToaster.entries()) {
      if (rec && rec.jobId && rec.sessionId) wanted.set(rec.jobId, { toasterId: tid, sessionId: rec.sessionId })
    }
    for (const [jobId, entry] of Array.from(entries.entries())) {
      const want = wanted.get(jobId)
      if (!want || want.sessionId !== entry.sessionId) {
        closeEntry(entry)
        entries.delete(jobId)
      }
    }
    for (const [jobId, want] of wanted.entries()) {
      ensureStream(want.toasterId, jobId, want.sessionId)
    }
  }

  /**
   * Synchronize active batches so each toaster streams ONLY its oldest unfinished
   * running job by default, auto-relaying when that job completes or fails.
   */
  function syncActiveJobs(batches, testRun = null) {
    if (disposed) return
    const oldestByToaster = new Map() // toasterId -> job
    const allRunningJobIds = new Set()
    for (const batch of Array.isArray(batches) ? batches : []) {
      if (!batch || !batch.toasterId) continue
      for (const job of Array.isArray(batch.jobs) ? batch.jobs : []) {
        if (!job || job.status !== 'running') continue
        allRunningJobIds.add(job.id)
        if (!job.sessionId) continue
        const prev = oldestByToaster.get(batch.toasterId)
        const jStart = Number(job.startedAt || job.createdAt) || 0
        const pStart = prev ? Number(prev.startedAt || prev.createdAt) || 0 : Number.POSITIVE_INFINITY
        if (!prev || jStart < pStart) {
          oldestByToaster.set(batch.toasterId, job)
        }
      }
    }

    primaryByToaster.clear()
    for (const [tid, job] of oldestByToaster.entries()) {
      primaryByToaster.set(tid, { jobId: job.id, sessionId: String(job.sessionId) })
    }
    if (testRun && testRun.status === 'running' && testRun.jobId && testRun.sessionId) {
      primaryByToaster.set('__test_run__', { jobId: String(testRun.jobId), sessionId: String(testRun.sessionId) })
      allRunningJobIds.add(String(testRun.jobId))
    }
    // Drop ad-hoc focus entries for jobs that are no longer running
    for (const [tid, rec] of Array.from(focusByToaster.entries())) {
      if (!rec || !allRunningJobIds.has(rec.jobId)) {
        focusByToaster.delete(tid)
      }
    }
    reconcileStreams()
  }

  function focusJob(toasterId, jobId, sessionId) {
    if (disposed || !toasterId || !jobId || !sessionId) return
    focusByToaster.set(toasterId, { jobId: String(jobId), sessionId: String(sessionId) })
    reconcileStreams()
    notify()
  }

  function clearFocus(toasterId) {
    if (toasterId) {
      if (!focusByToaster.has(toasterId)) return
      focusByToaster.delete(toasterId)
    } else {
      if (focusByToaster.size === 0) return
      focusByToaster.clear()
    }
    reconcileStreams()
    notify()
  }

  function getJobStream(jobId) {
    const entry = entries.get(String(jobId || ''))
    if (!entry) return { lines: [], activity: 'running' }
    syncEntryFormatted(entry)
    return {
      lines: entry.lines.slice(-PROCESS_LINE_MAX),
      activity: entry.activity || 'running',
    }
  }

  function getCardActivity(toasterId) {
    const primary = primaryByToaster.get(String(toasterId || ''))
    if (!primary) return ''
    const entry = entries.get(primary.jobId)
    if (!entry) return 'running'
    syncEntryFormatted(entry)
    return entry.activity || 'running'
  }

  function subscribe(fn) {
    if (typeof fn !== 'function') return () => {}
    listeners.add(fn)
    return () => listeners.delete(fn)
  }

  function dispose() {
    disposed = true
    for (const entry of entries.values()) closeEntry(entry)
    entries.clear()
    primaryByToaster.clear()
    focusByToaster.clear()
    listeners.clear()
  }

  return {
    syncActiveJobs,
    focusJob,
    clearFocus,
    getJobStream,
    getCardActivity,
    subscribe,
    dispose,
  }
}

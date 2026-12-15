// Session streaming: seeding history, draining frames, polling and roster sync.
//
// All timers live in this instance so plugin reloads can dispose them.
import { guardAsync } from '../core/errors.js'
import { earliestTurnOf, minRecordSeq, reindexTools } from './conversation.js'
import { openDirectFollow } from './direct.js'
import { applyQueueSnapshot, normalizeQueue, settlePendingEntries } from './pending.js'
import { aiOfWindow } from '../windows/window-ai.js'

// Direct follow frames are coalesced to one React patch per paint-ish tick. The
// Host itself batches around 30ms; 16ms is the client ceiling, not extra
// network polling. Fallback session polling is slower because each tick is an
// RPC round-trip.
const DIRECT_FLUSH_MS = 16
const FALLBACK_POLL_MS = 200
const SESSION_SYNC_ACTIVE_MS = 1000
const SESSION_SYNC_IDLE_MS = 2000

/**
 * The Host persists the client-minted prompt id on the accepted message as
 * `source.rpcId`. That is the only field the echo shares with the optimistic
 * pending row, so it is the reconciliation key.
 */
export function userEchoRequestId(event) {
  if (!event || event.type !== 'user/message') return ''
  const data = event.data || {}
  const source = data.source
  if (!source || typeof source !== 'object' || source.kind !== 'user') return ''
  return typeof source.rpcId === 'string' && source.rpcId ? source.rpcId : ''
}

/** Collect ids from a drain batch; snapshots replay their records as events. */
export function collectUserEchoRequestIds(frames) {
  const ids = new Set()
  for (const frame of Array.isArray(frames) ? frames : []) {
    if (!frame || typeof frame !== 'object') continue
    if (frame.type === 'event') {
      const id = userEchoRequestId(frame.event)
      if (id) ids.add(id)
      continue
    }
    if (frame.type === 'snapshot') {
      for (const record of frame.records || []) {
        const event = record && record.event ? record.event : record
        const id = userEchoRequestId(event)
        if (id) ids.add(id)
      }
    }
  }
  return ids
}

function framesNeedQueueRefresh(frames) {
  for (const frame of Array.isArray(frames) ? frames : []) {
    if (!frame || typeof frame !== 'object') continue
    if (frame.type === 'snapshot') return true
    if (frame.type !== 'event' || !frame.event) continue
    const type = frame.event.type
    if (type === 'user/message' || type === 'turn/end' || type === 'agent/inbox/spliced') return true
  }
  return false
}

function resolveBatchBusy(frames, conv, prevBusy, { sending = false, hasPending = false } = {}) {
  let sawTurnEnd = false
  let tailState = null
  let lastSnapshotFrame = null
  for (const frame of Array.isArray(frames) ? frames : []) {
    if (!frame || typeof frame !== 'object') continue
    if (frame.type === 'snapshot') {
      tailState = 'snapshot'
      lastSnapshotFrame = frame
      continue
    }
    if (frame.type === 'assistant-stream') {
      const inner = frame.frame && typeof frame.frame === 'object' ? frame.frame : null
      if (inner && (inner.type === 'start' || inner.type === 'chunk')) {
        tailState = 'active'
      }
      continue
    }
    if (frame.type === 'event' && frame.event && typeof frame.event === 'object') {
      const type = frame.event.type
      if (type === 'turn/end') {
        sawTurnEnd = true
        tailState = 'ended'
      } else if (
        type === 'turn/start' ||
        type === 'approval/decided' ||
        type === 'tool/call' ||
        type === 'tool/result'
      ) {
        tailState = 'active'
      }
    }
  }
  const activeInBatch = tailState === 'active'
  const liveNow = Boolean(conv && conv.live)
  let nextBusy = Boolean(prevBusy)
  if (tailState === 'ended') {
    nextBusy = liveNow
  } else if (activeInBatch || liveNow) {
    nextBusy = true
  } else if (tailState === 'snapshot') {
    if ((conv && conv.openTurn > 0) || liveNow) {
      nextBusy = true
    } else if (
      lastSnapshotFrame &&
      Array.isArray(lastSnapshotFrame.records) &&
      lastSnapshotFrame.records.length > 0 &&
      !sending &&
      !hasPending
    ) {
      nextBusy = false
    }
  }
  return {
    sawTurnEnd,
    activeInBatch,
    endedAtTail: tailState === 'ended',
    busy: nextBusy,
  }
}

export function createPolling(deps) {
  const getState = deps.getState
  const rpc = deps.rpc
  const windowById = deps.windowById
  const patchWindow = deps.patchWindow
  const patchWindowAi = deps.patchWindowAi
  const applyEvent = deps.applyEvent
  const applyFrame = deps.applyFrame
  const createConversation = deps.createConversation
  const convCache = deps.convCache
  const syncSessionOptions = deps.syncSessionOptions
  const scrollFlowToEnd = deps.scrollFlowToEnd
  const loadSessions = deps.loadSessions
  const loadWorkspaces = typeof deps.loadWorkspaces === 'function' ? deps.loadWorkspaces : null
  const describeError = deps.describeError
  const hasSavedUnpinnedScroll =
    typeof deps.hasSavedUnpinnedScroll === 'function' ? deps.hasSavedUnpinnedScroll : () => false
  const getClientCtx = typeof deps.getClientCtx === 'function' ? deps.getClientCtx : null
  // Workspace FIFO: a settled turn releases the send slot for its session.
  const onTurnEnd = typeof deps.onTurnEnd === 'function' ? deps.onTurnEnd : () => undefined

  let pollTimer = 0
  let pollInFlight = false
  let sessionsTimer = 0
  let syncStarted = false
  let syncInFlight = false
  let syncVisibilityBound = false
  let turnEndSyncTimer = 0
  let workspaceSyncTick = 0
  let disposed = false
  const directStreams = new Map()
  const directFailed = new Set()
  const drainInFlight = new Set()
  const missingCounts = new Map()
  const missingNextAt = new Map()
  const queueRefreshing = new Set()
  const queueRefreshPending = new Set()
  const pendingSnapshotTicks = new Map()

  function applyFramePreservingHistory(conv, frame) {
    const prevEarliest = Number(conv && conv.earliestSeq) || 0
    const snapEarliest =
      frame && frame.type === 'snapshot' && conv && Array.isArray(conv.rows) && conv.rows.length > 0 && prevEarliest > 0
        ? minRecordSeq(Array.isArray(frame.records) ? frame.records : [])
        : Infinity
    if (!Number.isFinite(snapEarliest) || prevEarliest >= snapEarliest) {
      applyFrame(conv, frame)
      return
    }
    const prevRows = conv.rows.slice()
    const { turns: prevTurns, changes: prevChanges, presented: prevPresented } = conv
    const prevHasMore = Boolean(conv.hasMore)
    const prevExhausted = Boolean(conv.historyExhausted)
    applyFrame(conv, frame)
    const known = new Set(conv.rows.map((r) => r && r.key))
    const olderRows = []
    for (const r of prevRows) {
      if (!r) continue
      if (known.has(r.key) || (Number(r.seq) > 0 && Number(r.seq) >= snapEarliest)) break
      olderRows.push(r)
    }
    if (olderRows.length > 0) {
      conv.rows = olderRows.concat(conv.rows)
      conv.tools = reindexTools(conv.rows)
    }
    if (prevTurns && typeof prevTurns === 'object') conv.turns = Object.assign({}, prevTurns, conv.turns || {})
    if (prevChanges && typeof prevChanges === 'object')
      conv.changes = Object.assign({}, prevChanges, conv.changes || {})
    if (prevPresented && typeof prevPresented === 'object') {
      conv.presented = Object.assign({}, prevPresented, conv.presented || {})
      conv.presentedVersion = (Number(conv.presentedVersion) || 0) + 1
    }
    conv.earliestSeq = Math.min(prevEarliest, conv.earliestSeq || prevEarliest)
    conv.hasMore = prevHasMore
    conv.historyExhausted = prevExhausted
  }

  function scheduleSessionsRefresh() {
    loadSessions().catch(() => {})
    if (turnEndSyncTimer) clearTimeout(turnEndSyncTimer)
    // Follow up once after Host turn teardown settles so `item.running` and
    // any freshly generated title stay in sync even when the first read raced.
    turnEndSyncTimer = setTimeout(() => {
      turnEndSyncTimer = 0
      loadSessions().catch(() => {})
    }, 800)
    if (turnEndSyncTimer && typeof turnEndSyncTimer.unref === 'function') turnEndSyncTimer.unref()
  }

  function pendingAfterEchoIds(id, ids) {
    if (!ids || ids.size === 0) return null
    const win = windowById(id)
    if (!win || !aiOfWindow(win) || !Array.isArray(aiOfWindow(win).pending) || aiOfWindow(win).pending.length === 0)
      return null
    const next = settlePendingEntries(aiOfWindow(win).pending, ids)
    return next === aiOfWindow(win).pending ? null : next
  }

  function pendingAfterEcho(id, frames) {
    return pendingAfterEchoIds(id, collectUserEchoRequestIds(frames))
  }

  function targetIdsForSession(primaryId, sessionId) {
    const ids = []
    if (primaryId) ids.push(primaryId)
    if (!sessionId) return ids
    for (const view of currentUnitViews()) {
      if (!view || !view.id) continue
      const ai = aiOfWindow(view)
      if (ai && String(ai.sessionId || '') === String(sessionId) && ids.indexOf(view.id) < 0) {
        ids.push(view.id)
      }
    }
    return ids
  }

  /**
   * Re-read the Host queue. It is not pushed on the event stream, so this is
   * the only way an optimistic row can learn its Host item id and placement.
   * Failures are cosmetic: keep the last snapshot instead of surfacing an error.
   */
  async function refreshQueue(id, sessionId) {
    if (!sessionId) return null
    const key = id + '|' + sessionId
    if (queueRefreshing.has(key)) {
      queueRefreshPending.add(key)
      return null
    }
    queueRefreshing.add(key)
    try {
      const snapshot = await rpc('sessionState', { sessionId })
      const current = windowById(id)
      if (!current || !aiOfWindow(current) || aiOfWindow(current).sessionId !== sessionId || !snapshot) return null
      // `queue: null` means the session is cold (no live agent), i.e. no queue.
      const queue = Array.isArray(snapshot.queue) ? normalizeQueue(snapshot.queue) : []
      for (const targetId of targetIdsForSession(id, sessionId)) {
        const view = windowById(targetId)
        if (!view || !aiOfWindow(view) || aiOfWindow(view).sessionId !== sessionId) continue
        const pending = applyQueueSnapshot(aiOfWindow(view).pending || [], queue)
        // Queue items are not part of the conversation cache, so tag them with
        // the session they belong to; switching tabs must not show a stale dock.
        const nextPatch = { queue, queueSessionId: sessionId }
        if (pending !== aiOfWindow(view).pending) nextPatch.pending = pending
        patchWindowAi(targetId, nextPatch)
      }
      return snapshot
    } catch (error) {
      return null
    } finally {
      queueRefreshing.delete(key)
      if (queueRefreshPending.delete(key)) {
        refreshQueue(id, sessionId).catch(() => {})
      }
    }
  }

  /** Refresh after an echo/turn edge, even when there is no local optimistic row. */
  function maybeRefreshQueue(id, frames) {
    if (framesNeedQueueRefresh(frames)) {
      const win = windowById(id)
      if (win && aiOfWindow(win)) refreshQueue(id, aiOfWindow(win).sessionId).catch(() => {})
    }
  }

  function closeStreamEntry(sessionId, entry) {
    if (!entry) return
    directStreams.delete(sessionId)
    if (entry.timer) clearTimeout(entry.timer)
    try {
      entry.handle.close()
    } catch (error) {
      /* already gone */
    }
  }

  function closeDirect(id) {
    for (const [sessionId, entry] of Array.from(directStreams.entries())) {
      if (!entry || !entry.subscribers) continue
      if (entry.subscribers.has(id)) {
        entry.subscribers.delete(id)
        if (entry.subscribers.size === 0) closeStreamEntry(sessionId, entry)
      }
    }
  }

  function liveSubscribersFor(sessionId, entry) {
    const valid = []
    if (!entry || !entry.subscribers) return valid
    for (const subId of Array.from(entry.subscribers)) {
      const current = windowById(subId)
      if (!current || !aiOfWindow(current) || aiOfWindow(current).sessionId !== sessionId) {
        entry.subscribers.delete(subId)
        continue
      }
      valid.push(subId)
    }
    return valid
  }

  function failDirect(sessionId, error) {
    const entry = directStreams.get(sessionId)
    const subs = entry ? liveSubscribersFor(sessionId, entry) : []
    if (subs.length > 0) {
      for (const subId of subs) directFailed.add(subId + '|' + sessionId)
    } else {
      directFailed.add('|' + sessionId)
    }
    closeStreamEntry(sessionId, entry)
    const message = describeError(error)
    for (const targetId of targetIdsForSession(subs[0], sessionId)) {
      patchWindowAi(targetId, {
        direct: false,
        directState: 'poll',
        directError: message,
        cursor: 0,
      })
    }
  }

  function flushDirect(sessionId) {
    const entry = directStreams.get(sessionId)
    if (!entry || entry.sessionId !== sessionId) return
    entry.timer = 0
    if (entry.frames.length === 0) return
    const frames = entry.frames.splice(0)
    const subs = liveSubscribersFor(sessionId, entry)
    if (subs.length === 0) {
      closeStreamEntry(sessionId, entry)
      return
    }
    const primaryId = subs[0]
    const current = windowById(primaryId)
    const first = !entry.syncSeen
    const conv =
      !aiOfWindow(current).conv || aiOfWindow(current).conv.sessionId !== sessionId
        ? createConversation(sessionId)
        : aiOfWindow(current).conv
    const beforeCount = conv.rows.length
    for (const frame of frames) {
      applyFramePreservingHistory(conv, frame)
      if (frame.type === 'snapshot') entry.syncSeen = true
    }
    const primaryAi = aiOfWindow(current)
    const pendingList = Array.isArray(primaryAi.pending) ? primaryAi.pending : []
    const turnState = resolveBatchBusy(frames, conv, primaryAi.busy, {
      sending: Boolean(primaryAi.sending),
      hasPending: pendingList.length > 0,
    })
    if (turnState.sawTurnEnd) onTurnEnd(sessionId)
    convCache.set(sessionId, conv)
    const echoIds = collectUserEchoRequestIds(frames)
    const baseLanded = {
      conv,
      direct: true,
      directState: 'mux',
      directError: '',
      busy: turnState.busy,
    }
    if (
      (turnState.endedAtTail || turnState.activeInBatch) &&
      Array.isArray(primaryAi.pendingInput) &&
      primaryAi.pendingInput.length > 0
    ) {
      baseLanded.pendingInput = []
    }
    if (first || conv.rows.length > 0) baseLanded.loading = false
    const hasSnapshotFrame = frames.some((fr) => fr && fr.type === 'snapshot')
    const targets = targetIdsForSession(primaryId, sessionId)
    for (const targetId of targets) {
      const view = windowById(targetId)
      if (!view || !aiOfWindow(view) || aiOfWindow(view).sessionId !== sessionId) continue
      const wantUserScroll = Boolean(aiOfWindow(view).pendingUserScroll)
      const savedUnpinned = hasSavedUnpinnedScroll(targetId, sessionId)
      const pending = pendingAfterEchoIds(targetId, echoIds)
      const landed = Object.assign({}, baseLanded)
      if (pending) landed.pending = pending
      if (wantUserScroll) landed.pendingUserScroll = false
      patchWindowAi(targetId, landed)
      if (wantUserScroll) scrollFlowToEnd(targetId, true)
      else if ((first || conv.rows.length > beforeCount) && !savedUnpinned) scrollFlowToEnd(targetId, first)
      else if (conv.live && !savedUnpinned) scrollFlowToEnd(targetId, false)
    }
    if (first || hasSnapshotFrame) {
      for (const targetId of targets) {
        syncSessionOptions(targetId, { source: hasSnapshotFrame ? 'snapshot' : 'drain' }).catch(() => {})
      }
    }
    if (turnState.sawTurnEnd) scheduleSessionsRefresh()
    maybeRefreshQueue(primaryId, frames)
  }

  function queueDirectFrames(sessionId, frames) {
    const entry = directStreams.get(sessionId)
    if (!entry || entry.sessionId !== sessionId || frames.length === 0) return
    entry.frames.push(...frames)
    if (entry.timer) return
    // Coalesce a burst of direct frames into one store patch. The Host sends
    // frames in ~30ms batches; the 16ms ceiling keeps the UI responsive
    // without issuing RPCs.
    entry.timer = setTimeout(() => flushDirect(sessionId), DIRECT_FLUSH_MS)
  }

  function ensureDirect(id, sessionId, options) {
    const force = Boolean(options && options.force)
    const current = windowById(id)
    if (!current || !aiOfWindow(current) || aiOfWindow(current).sessionId !== sessionId) return
    if (force) {
      directFailed.delete(id + '|' + sessionId)
      directFailed.delete('|' + sessionId)
    }
    if (directFailed.has(id + '|' + sessionId) || directFailed.has('|' + sessionId)) {
      if (aiOfWindow(current).direct) {
        patchWindowAi(id, { direct: false, directState: 'poll' })
      }
      return
    }
    for (const [otherSession, entry] of Array.from(directStreams.entries())) {
      if (otherSession !== sessionId && entry.subscribers && entry.subscribers.has(id)) {
        entry.subscribers.delete(id)
        if (entry.subscribers.size === 0) closeStreamEntry(otherSession, entry)
      }
    }
    const existing = directStreams.get(sessionId)
    let inheritedSubs = []
    if (existing) {
      if (force) {
        inheritedSubs = liveSubscribersFor(sessionId, existing)
        closeStreamEntry(sessionId, existing)
      } else {
        existing.subscribers.add(id)
        if (existing.syncSeen && (!aiOfWindow(current).direct || aiOfWindow(current).directState !== 'mux')) {
          patchWindowAi(id, { direct: true, directState: 'mux', directError: '' })
        }
        return
      }
    }
    const subscribers = new Set([id])
    for (const subId of inheritedSubs) subscribers.add(subId)
    for (const targetId of targetIdsForSession(id, sessionId)) {
      const view = windowById(targetId)
      if (!view || !aiOfWindow(view) || aiOfWindow(view).sessionId !== sessionId) continue
      if (force || aiOfWindow(view).direct) {
        patchWindowAi(targetId, { direct: false, directState: 'requested', directError: '' })
      }
    }
    const entry = {
      sessionId,
      subscribers,
      handle: null,
      frames: [],
      timer: 0,
      syncSeen: false,
    }
    missingCounts.delete(sessionId)
    missingNextAt.delete(sessionId)
    directStreams.set(sessionId, entry)
    entry.handle = openDirectFollow({
      sessionId,
      getClientCtx,
      onFrames: (frames) => {
        if (directStreams.get(sessionId) !== entry) return
        queueDirectFrames(sessionId, frames)
      },
      onStatus: (status) => {
        if (directStreams.get(sessionId) !== entry) return
        if (status.state === 'fallback') {
          failDirect(sessionId, status.error || new Error('direct transport failed'))
          return
        }
        const activeEntry = directStreams.get(sessionId)
        const targets = targetIdsForSession(activeEntry ? Array.from(activeEntry.subscribers)[0] : id, sessionId)
        for (const targetId of targets) {
          if (!windowById(targetId)) continue
          if (status.state === 'reconnecting') {
            patchWindowAi(targetId, { direct: false, directState: 'reconnecting' })
          } else if (status.state === 'ready' || status.state === 'connecting') {
            patchWindowAi(targetId, { directState: status.state })
          }
        }
      },
    })
  }

  function reconcileDirect() {
    for (const [sessionId, entry] of Array.from(directStreams.entries())) {
      if (!entry || !entry.subscribers) continue
      for (const subId of Array.from(entry.subscribers)) {
        const current = windowById(subId)
        if (
          !current ||
          !aiOfWindow(current) ||
          !aiOfWindow(current).following ||
          aiOfWindow(current).sessionId !== sessionId
        ) {
          entry.subscribers.delete(subId)
        }
      }
      if (entry.subscribers.size === 0) {
        closeStreamEntry(sessionId, entry)
      }
    }
  }

  async function seedHistory(id, sessionId) {
    try {
      const value = await rpc('sessionEvents', { sessionId, maxMessages: 60 })
      const records = value && Array.isArray(value.records) ? value.records : []
      if (records.length === 0) return
      const current = windowById(id)
      if (!current || !aiOfWindow(current) || aiOfWindow(current).sessionId !== sessionId) return
      const existing = aiOfWindow(current).conv
      // If an authoritative snapshot already populated this session, do not replay
      // a smaller 60-message seed out of order or overwrite its pagination state.
      if (existing && existing.sessionId === sessionId && Number(existing.cursor) > 0) return
      // Merge into the conversation, keeping anything already applied.
      const conv = existing && existing.sessionId === sessionId ? existing : createConversation(sessionId)
      const echoIds = new Set()
      for (const record of records) {
        const event = record && record.event ? record.event : record
        const recSeq = Number((record && record.seq) || (event && event.seq)) || 0
        if (recSeq > 0 && (!conv.earliestSeq || recSeq < conv.earliestSeq)) conv.earliestSeq = recSeq
        if (!event || !event.type) continue
        applyEvent(conv, event)
        const echoId = userEchoRequestId(event)
        if (echoId) echoIds.add(echoId)
      }
      if ((value && value.hasMore) || earliestTurnOf(conv) > 1) conv.hasMore = true
      convCache.set(sessionId, conv)
      for (const targetId of targetIdsForSession(id, sessionId)) {
        const view = windowById(targetId)
        if (!view || !aiOfWindow(view) || aiOfWindow(view).sessionId !== sessionId) continue
        const patch = { conv, loading: false }
        const pending = pendingAfterEchoIds(targetId, echoIds)
        if (pending) patch.pending = pending
        patchWindowAi(targetId, patch)
      }
      // Seeded events carry the historical request config; pass `{ source: 'events' }`
      // so options sync waits for authoritative `snapshot` projections when live.
      syncSessionOptions(id, { source: 'events' }).catch(() => {})
    } catch (error) {
      patchWindow(id, { loading: false })
    }
  }

  async function drainWindow(id) {
    const win = windowById(id)
    if (!win || !aiOfWindow(win) || !aiOfWindow(win).sessionId) return
    const sessionId = aiOfWindow(win).sessionId
    if (drainInFlight.has(sessionId)) return
    drainInFlight.add(sessionId)
    try {
      const batch = await rpc('sessionDrain', { sessionId, cursor: aiOfWindow(win).cursor })
      if (!batch || batch.missing) return
      missingCounts.delete(sessionId)
      missingNextAt.delete(sessionId)
      const frames = Array.isArray(batch.frames) ? batch.frames : []
      const current = windowById(id)
      if (!current || !aiOfWindow(current) || aiOfWindow(current).sessionId !== sessionId) return
      if (aiOfWindow(current).direct && aiOfWindow(current).conv && Number(aiOfWindow(current).conv.cursor) > 0) return
      if (frames.length === 0 && !batch.reset) return
      const hasSnapshotFrame = frames.some((fr) => fr && fr.type === 'snapshot')
      const curConv = aiOfWindow(current).conv
      const conv = !curConv || curConv.sessionId !== sessionId ? createConversation(sessionId) : curConv
      if (batch.reset && !hasSnapshotFrame && curConv && curConv.sessionId === sessionId) {
        conv.live = null
      }
      for (const frame of frames) {
        applyFramePreservingHistory(conv, frame)
      }
      const currentAi = aiOfWindow(current)
      const pendingList = Array.isArray(currentAi.pending) ? currentAi.pending : []
      const turnState = resolveBatchBusy(frames, conv, currentAi.busy, {
        sending: Boolean(currentAi.sending),
        hasPending: pendingList.length > 0,
      })
      if (turnState.sawTurnEnd) onTurnEnd(sessionId)
      convCache.set(sessionId, conv)
      const echoIds = collectUserEchoRequestIds(frames)
      const prevCursor = Number(currentAi.cursor) || 0
      const nextCursor = batch.reset ? Number(batch.cursor) || 0 : Math.max(prevCursor, Number(batch.cursor) || 0)
      const baseLanded = { conv, cursor: nextCursor, idleRounds: 0, busy: turnState.busy }
      if (
        (turnState.endedAtTail || turnState.activeInBatch) &&
        Array.isArray(currentAi.pendingInput) &&
        currentAi.pendingInput.length > 0
      ) {
        baseLanded.pendingInput = []
      }
      if (conv.rows.length > 0) baseLanded.loading = false
      for (const targetId of targetIdsForSession(id, sessionId)) {
        const view = windowById(targetId)
        if (!view || !aiOfWindow(view) || aiOfWindow(view).sessionId !== sessionId) continue
        const pending = pendingAfterEchoIds(targetId, echoIds)
        const wantUserScroll = Boolean(aiOfWindow(view).pendingUserScroll)
        const savedUnpinned = hasSavedUnpinnedScroll(targetId, sessionId)
        const landed = Object.assign({}, baseLanded)
        if (pending) landed.pending = pending
        if (wantUserScroll) landed.pendingUserScroll = false
        patchWindowAi(targetId, landed)
        if (wantUserScroll) {
          // Native send behaviour: follow the physical bottom as the answer grows.
          scrollFlowToEnd(targetId, true)
        } else if (conv.rows.length > 0 && !wantUserScroll && !savedUnpinned) {
          // History arrives as a batch: show the newest message, not the oldest.
          scrollFlowToEnd(targetId, Boolean(batch.reset))
        } else if (conv.live && !savedUnpinned) {
          scrollFlowToEnd(targetId, false)
        }
      }
      // Any batch can carry the request config (model / reasoning effort) or snapshot projections.
      syncSessionOptions(id, { source: hasSnapshotFrame ? 'snapshot' : 'drain' }).catch(() => {})
      if (turnState.sawTurnEnd) scheduleSessionsRefresh()
      maybeRefreshQueue(id, frames)
    } catch (error) {
      const latest = windowById(id)
      if (latest && aiOfWindow(latest) && aiOfWindow(latest).sessionId === sessionId) {
        patchWindowAi(id, { error: describeError(error) })
      }
    } finally {
      drainInFlight.delete(sessionId)
    }
  }

  /**
   * Every visible AI unit is a polling target, not only the active unit of a
   * window. The canonical state is the source of the unit list; the legacy
   * per-window fallback keeps older compositions working.
   */
  function currentUnitViews() {
    const value = getState() || {}
    const views = []
    const model = value.panelState
    if (model && model.windows) {
      for (const id of Object.keys(model.windows)) {
        const mw = model.windows[id]
        const units = mw && mw.panels && mw.panels.ai && Array.isArray(mw.panels.ai.units) ? mw.panels.ai.units : []
        for (const unit of units) {
          const view = windowById(unit.id)
          if (view && aiOfWindow(view)) views.push(view)
        }
      }
    }
    if (views.length === 0) {
      for (const win of value.windows || []) {
        const view = windowById(win.id)
        if (view && aiOfWindow(view)) views.push(view)
      }
    }
    return views
  }

  function isSyncPaused() {
    if (disposed || !syncStarted) return true
    if (typeof document !== 'undefined' && document.hidden === true) return true
    const currentState = typeof getState === 'function' ? getState() : null
    if (currentState && currentState.active === false) return true
    return false
  }

  function hasActiveSessionWork() {
    const currentState = typeof getState === 'function' ? getState() : null
    const sessions = currentState && Array.isArray(currentState.sessions) ? currentState.sessions : []
    if (sessions.some((item) => item && item.running === true)) return true
    for (const view of currentUnitViews()) {
      const ai = aiOfWindow(view)
      if (!ai) continue
      const hasRetainedQueue = Array.isArray(ai.queue) && ai.queue.length > 0
      const hasPendingInput =
        (Array.isArray(ai.pendingInput) && ai.pendingInput.length > 0) || Boolean(ai.nativePending)
      if (ai.busy || hasRetainedQueue || hasPendingInput) return true
    }
    const floats = currentState && Array.isArray(currentState.sidechatFloats) ? currentState.sidechatFloats : []
    for (const fl of floats) {
      if (!fl || !fl.sessionId) continue
      const ai = fl.ai || {}
      if (fl.busy || ai.busy || (Array.isArray(ai.queue) && ai.queue.length > 0)) return true
    }
    return false
  }

  function nextSyncDelayMs() {
    return hasActiveSessionWork() ? SESSION_SYNC_ACTIVE_MS : SESSION_SYNC_IDLE_MS
  }

  function clearSyncTimer() {
    if (sessionsTimer) {
      clearTimeout(sessionsTimer)
      sessionsTimer = 0
    }
  }

  function scheduleSyncTick(delayMs) {
    clearSyncTimer()
    if (isSyncPaused()) return
    const wait = Number.isFinite(delayMs) ? Math.max(0, delayMs) : nextSyncDelayMs()
    sessionsTimer = setTimeout(() => {
      sessionsTimer = 0
      runSyncTick().catch(() => {})
    }, wait)
    if (sessionsTimer && typeof sessionsTimer.unref === 'function') sessionsTimer.unref()
  }

  async function runSyncTick() {
    if (syncInFlight || isSyncPaused()) return
    syncInFlight = true
    try {
      await loadSessions().catch(() => {})
      if (isSyncPaused()) return
      workspaceSyncTick += 1
      if (loadWorkspaces && workspaceSyncTick % 2 === 0) {
        await loadWorkspaces().catch(() => {})
      }
      if (isSyncPaused()) return
      // Queue items are not pushed on the event stream. Re-read them while a
      // turn is running so messages queued outside this composer also appear
      // in the dock and can be withdrawn. Also self-heal any following polling
      // unit whose Host session is running (e.g. resumed after approval in
      // Native DSH or Supervisor inbox while the poll timer was idle).
      const stateNow = getState() || {}
      const runningSessions = new Set()
      for (const s of Array.isArray(stateNow.sessions) ? stateNow.sessions : []) {
        if (s && s.running === true && s.sessionId) runningSessions.add(String(s.sessionId))
      }
      const syncedSessions = new Set()
      const awakenedSessions = new Set()
      for (const view of currentUnitViews()) {
        const ai = aiOfWindow(view)
        if (!ai || !ai.following || !ai.sessionId) continue
        const sid = String(ai.sessionId)
        const hasPendingInput =
          (Array.isArray(ai.pendingInput) && ai.pendingInput.length > 0) || Boolean(ai.nativePending)
        if (!ai.direct && !ai.busy && !hasPendingInput && runningSessions.has(sid) && !awakenedSessions.has(sid)) {
          awakenedSessions.add(sid)
          patchWindowAi(view.id, { busy: true, idleRounds: 0 })
          start()
          drainWindow(view.id).catch(() => {})
        }
        const hasRetainedQueue = Array.isArray(ai.queue) && ai.queue.length > 0
        if (ai.busy || hasRetainedQueue || hasPendingInput) {
          if (syncedSessions.has(sid)) continue
          syncedSessions.add(sid)
          refreshQueue(view.id, sid).catch(() => {})
        }
      }
      for (const fl of Array.isArray(stateNow.sidechatFloats) ? stateNow.sidechatFloats : []) {
        if (!fl || !fl.sessionId) continue
        const ai = fl.ai || {}
        const hasRetainedQueue = Array.isArray(ai.queue) && ai.queue.length > 0
        if ((fl.busy || ai.busy || hasRetainedQueue) && !syncedSessions.has(fl.sessionId)) {
          syncedSessions.add(fl.sessionId)
          refreshQueue('sidechat:' + fl.sessionId, fl.sessionId).catch(() => {})
        }
      }
    } finally {
      syncInFlight = false
      if (!isSyncPaused()) scheduleSyncTick(nextSyncDelayMs())
    }
  }

  function onSyncVisibilityChange() {
    if (disposed || !syncStarted) return
    if (typeof document !== 'undefined' && document.hidden === true) {
      clearSyncTimer()
      return
    }
    if (!isSyncPaused()) scheduleSyncTick(0)
  }

  function startSync() {
    if (disposed) return
    syncStarted = true
    if (!syncVisibilityBound && typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', onSyncVisibilityChange)
      syncVisibilityBound = true
    }
    if (!sessionsTimer && !syncInFlight && !isSyncPaused()) {
      scheduleSyncTick(nextSyncDelayMs())
    }
  }

  function kickSync() {
    if (disposed || !syncStarted) return
    if (isSyncPaused()) {
      clearSyncTimer()
      return
    }
    scheduleSyncTick(0)
  }

  function start() {
    if (pollTimer) return
    pollTimer = setInterval(poll, FALLBACK_POLL_MS)
  }

  function stopIfIdle() {
    let active = false
    for (const view of currentUnitViews()) {
      const ai = aiOfWindow(view)
      if (!ai || !ai.following) continue
      const hasPendingInput =
        (Array.isArray(ai.pendingInput) && ai.pendingInput.length > 0) || Boolean(ai.nativePending)
      if (ai.busy || (!ai.direct && hasPendingInput)) {
        active = true
        break
      }
      const sid = String(ai.sessionId || '')
      if (!sid) continue
      const hasSnapshot = Boolean(Number(ai.cursor) > 0 || (ai.conv && Number(ai.conv.cursor) > 0))
      if (ai.direct || hasSnapshot) {
        pendingSnapshotTicks.delete(view.id + '|' + sid)
        continue
      }
      const key = view.id + '|' + sid
      const ticks = (pendingSnapshotTicks.get(key) || 0) + 1
      pendingSnapshotTicks.set(key, ticks)
      if (ticks <= 10) {
        active = true
      }
    }
    if (!active && pollTimer) {
      clearInterval(pollTimer)
      pollTimer = 0
    }
  }

  async function poll() {
    if (disposed || pollInFlight) return
    pollInFlight = true
    try {
      reconcileDirect()
      const targets = currentUnitViews().filter(
        (view) => view && aiOfWindow(view) && aiOfWindow(view).following && aiOfWindow(view).sessionId,
      )
      const polledSessions = new Set()
      for (const target of targets) {
        if (disposed) break
        const sessionId = aiOfWindow(target).sessionId
        let current = windowById(target.id)
        if (!current || !aiOfWindow(current) || aiOfWindow(current).sessionId !== sessionId) continue
        ensureDirect(target.id, sessionId)
        if (polledSessions.has(sessionId) || drainInFlight.has(sessionId)) continue
        polledSessions.add(sessionId)
        current = windowById(target.id)
        if (current && aiOfWindow(current) && aiOfWindow(current).direct) continue
        const missingAt = missingNextAt.get(sessionId) || 0
        if (missingAt > 0 && Date.now() < missingAt) continue
        let batch = null
        try {
          batch = await rpc('sessionDrain', {
            sessionId,
            cursor: aiOfWindow(target).cursor,
          })
        } catch (error) {
          for (const tid of targetIdsForSession(target.id, sessionId)) {
            const latest = windowById(tid)
            if (latest && aiOfWindow(latest) && aiOfWindow(latest).sessionId === sessionId) {
              patchWindowAi(tid, { following: false, error: describeError(error) })
            }
          }
          continue
        }
        current = windowById(target.id)
        if (!current || !aiOfWindow(current) || aiOfWindow(current).sessionId !== sessionId) continue
        if (!batch || batch.missing) {
          const curMissingAi = aiOfWindow(current)
          const waitingApproval =
            (Array.isArray(curMissingAi.pendingInput) && curMissingAi.pendingInput.length > 0) ||
            Boolean(curMissingAi.nativePending)
          if (batch && batch.missing && (curMissingAi.busy || waitingApproval)) {
            const count = (missingCounts.get(sessionId) || 0) + 1
            missingCounts.set(sessionId, count)
            if (count <= 4) {
              missingNextAt.set(sessionId, Date.now() + Math.min(8000, 500 * Math.pow(2, count - 1)))
              rpc('sessionFollow', { sessionId, activate: false }).catch(() => {})
            } else {
              let snap = null
              try {
                snap = await rpc('sessionState', { sessionId })
              } catch {
                snap = { running: false }
              }
              const fresh = windowById(target.id)
              if (!fresh || !aiOfWindow(fresh) || aiOfWindow(fresh).sessionId !== sessionId) continue
              if (snap && snap.running === true) {
                missingNextAt.set(sessionId, Date.now() + 8000)
                rpc('sessionFollow', { sessionId, activate: false }).catch(() => {})
              } else {
                missingCounts.delete(sessionId)
                missingNextAt.delete(sessionId)
                for (const tid of targetIdsForSession(target.id, sessionId)) {
                  const sub = windowById(tid)
                  if (sub && aiOfWindow(sub) && aiOfWindow(sub).sessionId === sessionId) {
                    patchWindowAi(tid, { busy: false, following: false, idleRounds: 0 })
                  }
                }
                onTurnEnd(sessionId)
              }
            }
          }
          continue
        }
        missingCounts.delete(sessionId)
        missingNextAt.delete(sessionId)
        const frames = Array.isArray(batch.frames) ? batch.frames : []
        if (frames.length === 0 && !batch.reset) {
          // Nothing arrived: stop paying for polls once the session is idle,
          // and pick up the queue/approval flags while we are here.
          const idleRounds = (aiOfWindow(current).idleRounds || 0) + 1
          if (idleRounds >= 6) {
            const next = { busy: aiOfWindow(current).busy, pendingInput: aiOfWindow(current).pendingInput || [] }
            let snapshotState = null
            try {
              snapshotState = await rpc('sessionState', { sessionId })
              if (snapshotState) {
                next.pendingInput = Array.isArray(snapshotState.pendingInput) ? snapshotState.pendingInput : []
                next.busy = snapshotState.running === true && next.pendingInput.length === 0
              }
            } catch (error) {
              next.busy = false
            }
            // The state read awaited: do not resurrect a pending row an echo
            // removed meanwhile, and do not patch a window that switched session.
            for (const tid of targetIdsForSession(target.id, sessionId)) {
              const fresh = windowById(tid)
              if (!fresh || !aiOfWindow(fresh) || aiOfWindow(fresh).sessionId !== sessionId) continue
              const landed = { idleRounds: 0, busy: next.busy, pendingInput: next.pendingInput }
              if (snapshotState) {
                const queue = Array.isArray(snapshotState.queue) ? normalizeQueue(snapshotState.queue) : []
                landed.queue = queue
                landed.queueSessionId = sessionId
                const pending = applyQueueSnapshot(aiOfWindow(fresh).pending || [], queue)
                if (pending !== aiOfWindow(fresh).pending) landed.pending = pending
              }
              patchWindowAi(tid, landed)
            }
            // A finished turn changes the roster's running flag: refresh it so the
            // tab spinner goes away for sessions that are not the current tab.
            if (aiOfWindow(current).busy && !next.busy) {
              if (snapshotState && snapshotState.running !== true) onTurnEnd(sessionId)
              loadSessions().catch(() => {})
            }
          } else {
            for (const tid of targetIdsForSession(target.id, sessionId)) {
              const fresh = windowById(tid)
              if (fresh && aiOfWindow(fresh) && aiOfWindow(fresh).sessionId === sessionId) {
                patchWindowAi(tid, { idleRounds })
              }
            }
          }
          continue
        }

        const hasSnapshotFrame = frames.some((fr) => fr && fr.type === 'snapshot')
        const curConv = aiOfWindow(current).conv
        const conv = !curConv || curConv.sessionId !== sessionId ? createConversation(sessionId) : curConv
        if (batch.reset && !hasSnapshotFrame && curConv && curConv.sessionId === sessionId) {
          conv.live = null
        }
        for (const frame of frames) {
          applyFramePreservingHistory(conv, frame)
        }
        const curAi = aiOfWindow(current)
        const pendingList = Array.isArray(curAi.pending) ? curAi.pending : []
        const turnState = resolveBatchBusy(frames, conv, curAi.busy, {
          sending: Boolean(curAi.sending),
          hasPending: pendingList.length > 0,
        })
        if (turnState.sawTurnEnd) onTurnEnd(sessionId)
        convCache.set(sessionId, conv)
        const echoIds = collectUserEchoRequestIds(frames)
        const prevCursor = Number(curAi.cursor) || 0
        const nextCursor = batch.reset ? Number(batch.cursor) || 0 : Math.max(prevCursor, Number(batch.cursor) || 0)
        const baseLanded = {
          conv,
          cursor: nextCursor,
          idleRounds: 0,
          busy: turnState.busy,
        }
        if (
          (turnState.endedAtTail || turnState.activeInBatch) &&
          Array.isArray(curAi.pendingInput) &&
          curAi.pendingInput.length > 0
        ) {
          baseLanded.pendingInput = []
        }
        for (const tid of targetIdsForSession(target.id, sessionId)) {
          const view = windowById(tid)
          if (!view || !aiOfWindow(view) || aiOfWindow(view).sessionId !== sessionId) continue
          const wantUserScroll = Boolean(aiOfWindow(view).pendingUserScroll)
          const savedUnpinned = hasSavedUnpinnedScroll(tid, sessionId)
          const pending = pendingAfterEchoIds(tid, echoIds)
          const landedPatch = Object.assign({}, baseLanded)
          if (pending) landedPatch.pending = pending
          if (wantUserScroll) landedPatch.pendingUserScroll = false
          patchWindowAi(tid, landedPatch)
          if (wantUserScroll) scrollFlowToEnd(tid, true)
          else if (conv.live && !savedUnpinned) scrollFlowToEnd(tid, false)
        }
        syncSessionOptions(target.id, { source: hasSnapshotFrame ? 'snapshot' : 'drain' }).catch(() => {})
        if (turnState.sawTurnEnd) scheduleSessionsRefresh()
        maybeRefreshQueue(target.id, frames)
      }
      stopIfIdle()
    } finally {
      pollInFlight = false
    }
  }

  function dispose() {
    disposed = true
    pollInFlight = false
    drainInFlight.clear()
    missingCounts.clear()
    missingNextAt.clear()
    syncStarted = false
    for (const [sessionId, entry] of Array.from(directStreams.entries())) {
      closeStreamEntry(sessionId, entry)
    }
    if (pollTimer) {
      clearInterval(pollTimer)
      pollTimer = 0
    }
    clearSyncTimer()
    if (syncVisibilityBound && typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
      document.removeEventListener('visibilitychange', onSyncVisibilityChange)
      syncVisibilityBound = false
    }
    if (turnEndSyncTimer) {
      clearTimeout(turnEndSyncTimer)
      turnEndSyncTimer = 0
    }
    workspaceSyncTick = 0
    pendingSnapshotTicks.clear()
  }

  return {
    seed: (...args) => guardAsync('ai.polling.seed', () => seedHistory(...args), null),
    drain: (...args) => guardAsync('ai.polling.drain', () => drainWindow(...args), null),
    start,
    startDirect: (id, sessionId, options) => {
      const force = Boolean(options && options.force)
      if (force || !directStreams.has(sessionId)) {
        patchWindowAi(id, { directState: 'requested' })
      }
      ensureDirect(id, sessionId, options)
    },
    stopDirect: (id) => closeDirect(id),
    stopIfIdle,
    startSync,
    kickSync,
    refreshQueue: (...args) => guardAsync('ai.polling.queue', () => refreshQueue(...args), null),
    poll: (...args) => guardAsync('ai.polling.poll', () => poll(...args), null),
    dispose,
  }
}

/**
 * Pure pending-inbox merger shared between Desktop notification UI and
 * Workspace Manager Supervisor panel (Layer 0, zero DOM/React/RPC/mutable state).
 */

export function pathKey(value) {
  let key = String(value == null ? '' : value)
    .trim()
    .replace(/\\/g, '/')
  if (!key) return ''
  key = key.replace(/\/+/g, '/')
  while (key.length > 1 && key.endsWith('/')) key = key.slice(0, -1)
  return key.toLowerCase()
}

export function leafName(filePath) {
  const parts = String(filePath == null ? '' : filePath)
    .replace(/\\/g, '/')
    .split('/')
    .filter(Boolean)
  return parts.length > 0 ? parts[parts.length - 1] : ''
}

function inferHostPendingKind(pendingInput) {
  const list = Array.isArray(pendingInput) ? pendingInput : []
  for (const raw of list) {
    const token = String(raw || '').toLowerCase()
    if (token.includes('approval')) return 'approval'
    if (token.includes('plan')) return 'plan-review'
    if (token.includes('question')) return 'question'
  }
  return 'question'
}

function urgencyRank(kind) {
  if (kind === 'approval') return 0
  if (kind === 'plan-review') return 1
  if (kind === 'question') return 2
  return 3
}

/**
 * Merge live `uiSession` native pending carriers (answerable in place) with
 * Host `pendingInbox` items. Deduplicated by `sessionId` and sorted by
 * urgency -> answerability -> longest wait first.
 */
export function mergePendingInboxItems({ nativeEntries, hostItems, workspaces, sessions, now } = {}) {
  const nowMs = typeof now === 'number' && Number.isFinite(now) ? now : Date.now()
  const wsList = Array.isArray(workspaces) ? workspaces : []
  const sessionList = Array.isArray(sessions) ? sessions : []
  const nativeList = Array.isArray(nativeEntries) ? nativeEntries : []
  const hostList = Array.isArray(hostItems) ? hostItems : []

  const wsById = new Map()
  const wsByPath = new Map()
  const wsBySessionId = new Map()
  for (const ws of wsList) {
    if (!ws || typeof ws !== 'object') continue
    const id = String(ws.id || ws.workspaceId || ws.path || '')
    if (id) wsById.set(id, ws)
    const pk = pathKey(ws.path)
    if (pk && !wsByPath.has(pk)) wsByPath.set(pk, ws)
    for (const sid of Array.isArray(ws.sessionIds) ? ws.sessionIds : []) {
      if (sid && !wsBySessionId.has(String(sid))) wsBySessionId.set(String(sid), ws)
    }
  }

  const sessionById = new Map()
  for (const session of sessionList) {
    if (!session || typeof session !== 'object') continue
    const sid = String(session.sessionId || session.id || '')
    if (sid) sessionById.set(sid, session)
  }

  const hostBySessionId = new Map()
  for (const item of hostList) {
    if (!item || typeof item !== 'object' || !item.sessionId) continue
    hostBySessionId.set(String(item.sessionId), item)
  }

  function resolveAttribution(sessionId, hostHint) {
    const session = sessionById.get(sessionId) || null
    const wsFromHost = hostHint && hostHint.workspaceId ? wsById.get(String(hostHint.workspaceId)) || null : null
    const wsFromMember = wsBySessionId.get(sessionId) || null
    const wsFromSessionId = session && session.workspaceId ? wsById.get(String(session.workspaceId)) || null : null
    const wsFromPath = session && session.cwd ? wsByPath.get(pathKey(session.cwd)) || null : null
    const ws = wsFromHost || wsFromMember || wsFromSessionId || wsFromPath || null

    const workspaceId = (hostHint && hostHint.workspaceId) || (ws && String(ws.id || ws.workspaceId || '')) || null
    const workspacePath = (hostHint && hostHint.workspacePath) || (ws && ws.path) || (session && session.cwd) || ''
    const workspaceTitle =
      (hostHint && hostHint.workspaceTitle) ||
      (ws && ws.title) ||
      leafName(workspacePath) ||
      workspaceId ||
      '未知工作区'

    const isSubagent = Boolean(
      (hostHint && hostHint.isSubagent) ||
      (session &&
        (session.origin === 'subagent' ||
          (session.origin !== 'side' &&
            session.origin !== 'rewind' &&
            session.parentSessionId &&
            !session.workspaceMember))),
    )
    const parentSessionId = (hostHint && hostHint.parentSessionId) || (session && session.parentSessionId) || null
    const sessionTitle =
      (hostHint && (hostHint.subagentLabel || hostHint.subagentName || hostHint.sessionTitle)) ||
      (session && (session.subagentLabel || session.subagentName || session.title || session.sessionTitle)) ||
      sessionId

    return {
      workspaceId: workspaceId ? String(workspaceId) : null,
      workspaceTitle: String(workspaceTitle),
      workspacePath: String(workspacePath),
      sessionTitle: String(sessionTitle),
      isSubagent,
      parentSessionId: parentSessionId ? String(parentSessionId) : null,
    }
  }

  const items = []
  const coveredSessionIds = new Set()

  for (const entry of nativeList) {
    if (!entry || typeof entry !== 'object' || !entry.sessionId || !entry.carrier) continue
    const sid = String(entry.sessionId)
    const kind = String(entry.kind || entry.carrier.kind || 'question')
    const key = String(entry.key || entry.carrier.key || kind)
    const hostHint = hostBySessionId.get(sid) || null
    const attr = resolveAttribution(sid, hostHint)
    const firstSeenAt =
      Number.isFinite(Number(entry.firstSeenAt)) && Number(entry.firstSeenAt) > 0 ? Number(entry.firstSeenAt) : nowMs
    coveredSessionIds.add(sid)
    items.push({
      id: `native:${sid}:${key}`,
      sessionId: sid,
      key,
      kind,
      answerable: true,
      carrier: entry.carrier,
      pendingInput: hostHint && Array.isArray(hostHint.pendingInput) ? hostHint.pendingInput.slice() : [],
      firstSeenAt,
      waitingMs: Math.max(0, nowMs - firstSeenAt),
      ...attr,
    })
  }

  for (const hostItem of hostList) {
    if (!hostItem || typeof hostItem !== 'object' || !hostItem.sessionId) continue
    const sid = String(hostItem.sessionId)
    if (coveredSessionIds.has(sid)) continue
    const pendingInput = Array.isArray(hostItem.pendingInput) ? hostItem.pendingInput.slice() : []
    if (pendingInput.length === 0) continue
    const kind = inferHostPendingKind(pendingInput)
    const attr = resolveAttribution(sid, hostItem)
    const firstSeenAt =
      Number.isFinite(Number(hostItem.updatedAt)) && Number(hostItem.updatedAt) > 0 ? Number(hostItem.updatedAt) : nowMs
    items.push({
      id: `host:${sid}`,
      sessionId: sid,
      key: 'host-pending',
      kind,
      answerable: false,
      carrier: null,
      pendingInput,
      firstSeenAt,
      waitingMs: Math.max(0, nowMs - firstSeenAt),
      ...attr,
    })
  }

  items.sort((left, right) => {
    const rankDiff = urgencyRank(left.kind) - urgencyRank(right.kind)
    if (rankDiff !== 0) return rankDiff
    const ansDiff = (right.answerable ? 1 : 0) - (left.answerable ? 1 : 0)
    if (ansDiff !== 0) return ansDiff
    if (left.firstSeenAt !== right.firstSeenAt) return left.firstSeenAt - right.firstSeenAt
    return left.sessionId.localeCompare(right.sessionId)
  })

  return items
}

/**
 * Safely read the per-session pending interaction snapshot across DSH 0.3.0+
 * (where `uiSession.sessionStatus` is a separate Cordis sub-service and reading
 * `ui.sessionStatus` without `inject` throws, while `ui.pendingInteractions`
 * provides a read-only pending-only source) and DSH 0.2.2 (where
 * `ui.sessionStatus` lives directly on `uiSession`).
 *
 * Returns `{ map, extractPending(entry), source }` or `null` when unavailable.
 */
export function readNativePendingSource(clientCtx) {
  if (!clientCtx || typeof clientCtx.get !== 'function') return null

  const extractWrapped = (entry) => (entry && typeof entry === 'object' ? entry.pendingInteraction || null : null)
  const extractDirectOrWrapped = (entry) => {
    if (!entry || typeof entry !== 'object') return null
    if (entry.pendingInteraction !== undefined) return entry.pendingInteraction || null
    return entry
  }

  try {
    const statusSvc = clientCtx.get('uiSession.sessionStatus')
    if (statusSvc && typeof statusSvc.getSnapshot === 'function') {
      const snap = statusSvc.getSnapshot()
      if (snap && typeof snap.get === 'function') {
        return { map: snap, extractPending: extractWrapped, source: 'uiSession.sessionStatus' }
      }
    }
  } catch {
    /* Optional sub-service on DSH 0.3.0+. */
  }

  let ui = null
  try {
    ui = clientCtx.get('uiSession')
  } catch {
    ui = null
  }
  if (!ui) return null

  try {
    const statusSvc = ui.sessionStatus
    if (statusSvc && typeof statusSvc.getSnapshot === 'function') {
      const snap = statusSvc.getSnapshot()
      if (snap && typeof snap.get === 'function') {
        return { map: snap, extractPending: extractWrapped, source: 'ui.sessionStatus' }
      }
    }
  } catch {
    /* Cordis throws when reading uninjected nested `uiSession.sessionStatus` on 0.3.0+. */
  }

  try {
    const pendingSvc = ui.pendingInteractions
    if (pendingSvc && typeof pendingSvc.getSnapshot === 'function') {
      const snap = pendingSvc.getSnapshot()
      if (snap && typeof snap.get === 'function') {
        return { map: snap, extractPending: extractDirectOrWrapped, source: 'ui.pendingInteractions' }
      }
    }
  } catch {
    /* Optional read-only pending source on DSH 0.3.0+. */
  }

  return null
}

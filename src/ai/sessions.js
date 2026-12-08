// Session list helpers: filtering, pin/archive flags, labels.
import { guard } from '../core/errors.js'
import { isPathUnder } from '../core/paths.js'

/**
 * Brief window after a locally observed `turn/end` during which a lagging Host
 * `sessionList` snapshot must not flip that session back to `running: true`
 * while Host turn teardown settles.
 */
export const SETTLED_SESSION_GRACE_MS = 4000

/**
 * Return a new session list with `sessionId`'s `running` flag updated, or the
 * original array reference when no entry changed.
 */
export function markSessionRunningInList(sessions, sessionId, running) {
  const list = Array.isArray(sessions) ? sessions : []
  const sid = String(sessionId || '')
  const nextRunning = Boolean(running)
  if (!sid || list.length === 0) return list
  let changed = false
  const out = list.map((item) => {
    if (!item || String(item.sessionId || '') !== sid) return item
    if (Boolean(item.running) === nextRunning) return item
    changed = true
    return Object.assign({}, item, { running: nextRunning })
  })
  return changed ? out : list
}

/**
 * Reconcile fresh Host `sessionList` items against locally observed settled
 * turns (`settledMap: Map<sessionId, timestamp>`), preventing turn-teardown lag
 * from resurrecting a spinner on a finished tab.
 */
export function reconcileLoadedSessions(rawItems, settledMap, now = Date.now(), graceMs = SETTLED_SESSION_GRACE_MS) {
  const items = Array.isArray(rawItems) ? rawItems : []
  if (!settledMap || typeof settledMap.get !== 'function') return items
  const currentNow = Number.isFinite(Number(now)) ? Number(now) : Date.now()
  const windowMs = Number.isFinite(Number(graceMs)) && Number(graceMs) >= 0 ? Number(graceMs) : SETTLED_SESSION_GRACE_MS
  const seenIds = new Set()
  const out = items.map((item) => {
    if (!item || !item.sessionId) return item
    const sid = String(item.sessionId)
    seenIds.add(sid)
    const settledAt = settledMap.get(sid)
    if (settledAt === undefined) return item
    if (!item.running) {
      settledMap.delete(sid)
      return item
    }
    if (currentNow - settledAt < windowMs) {
      return Object.assign({}, item, { running: false })
    }
    settledMap.delete(sid)
    return item
  })
  if (typeof settledMap.entries === 'function') {
    for (const [sid, settledAt] of Array.from(settledMap.entries())) {
      if (!seenIds.has(sid) && currentNow - settledAt >= windowMs) {
        settledMap.delete(sid)
      }
    }
  }
  return out
}

export function createSessionMeta(deps) {
  const getState = deps.getState
  const samePath = deps.samePath
  const isSubagentSession = deps.isSubagentSession

  function sortSessions(items, pinnedIds) {
    return items.slice().sort((a, b) => {
      const pinA = pinnedIds.indexOf(a.sessionId)
      const pinB = pinnedIds.indexOf(b.sessionId)
      if (pinA >= 0 && pinB < 0) return -1
      if (pinB >= 0 && pinA < 0) return 1
      if (pinA >= 0 && pinB >= 0) return pinA - pinB
      return (b.updatedAt || 0) - (a.updatedAt || 0)
    })
  }

  function hiddenSessionSet(state) {
    const sc = state && Array.isArray(state.sidechatSessionIds) ? state.sidechatSessionIds : []
    const up = state && Array.isArray(state.upstreamSessionIds) ? state.upstreamSessionIds : []
    if (sc.length === 0 && up.length === 0) return null
    return new Set(sc.concat(up))
  }

  function folderSessions(path, keepId, options) {
    const state = getState()
    const list = state.sessions || []
    const archivedOnly = Boolean(options && options.archivedOnly)
    const archivedIds = state.archivedIds || []
    const pinnedIds = state.pinnedIds || []
    const hidden = hiddenSessionSet(state)
    return sortSessions(
      list
        .filter((item) => item && samePath(item.cwd, path))
        // Subagent, Sidechat and Upstream trace sessions are never ordinary addressable conversations.
        .filter((item) => !isSubagentSession(item))
        .filter((item) => !hidden || !hidden.has(item.sessionId))
        .filter((item) => {
          if (keepId && item.sessionId === keepId) return true
          const archived = archivedIds.indexOf(item.sessionId) >= 0
          return archivedOnly ? archived : !archived
        }),
      pinnedIds,
    )
  }

  function archivedSessions(path) {
    return folderSessions(path, null, { archivedOnly: true })
  }

  function isPinned(sessionId) {
    return Boolean(sessionId) && (getState().pinnedIds || []).indexOf(sessionId) >= 0
  }

  function isArchived(sessionId) {
    return Boolean(sessionId) && (getState().archivedIds || []).indexOf(sessionId) >= 0
  }

  function archivedIn(path) {
    const state = getState()
    const archivedIds = state.archivedIds || []
    const hidden = hiddenSessionSet(state)
    return (state.sessions || []).filter(
      (item) =>
        item &&
        samePath(item.cwd, path) &&
        !isSubagentSession(item) &&
        (!hidden || !hidden.has(item.sessionId)) &&
        archivedIds.indexOf(item.sessionId) >= 0,
    ).length
  }

  function sessionLabel(item) {
    if (!item) return '会话'
    const when = item.updatedAt ? new Date(item.updatedAt).toLocaleString() : ''
    const tail = String(item.sessionId || '').slice(-4)
    const running = item.running ? ' · 运行中' : ''
    const title = item.title ? item.title + ' · ' : ''
    return title + when + (tail ? ' #' + tail : '') + running
  }

  /** True when `path` is `folder` itself or somewhere below it. */
  function isInsideFolder(path, folder) {
    return isPathUnder(folder, path)
  }

  const safe =
    (name, fn, fallback) =>
    (...args) =>
      guard('ai.sessions.' + name, () => fn(...args), fallback)
  return {
    folderSessions: safe('folderSessions', folderSessions, []),
    archivedSessions: safe('archivedSessions', archivedSessions, []),
    isPinned: safe('isPinned', isPinned, false),
    isArchived: safe('isArchived', isArchived, false),
    archivedIn: safe('archivedIn', archivedIn, 0),
    sessionLabel: safe('sessionLabel', sessionLabel, '会话'),
    isInsideFolder: safe('isInsideFolder', isInsideFolder, false),
  }
}

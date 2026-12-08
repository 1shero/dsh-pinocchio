/**
 * Per-workspace "new reply" read cursor for the workspace supervisor.
 *
 * The Host only ships `status.replySeq` (a monotonic reply-progress marker, see
 * M9.3-backend.md). Whether that reply was already *read* is a client concern:
 * M9.4 writes the cursor when the right-hand workspace preview is opened for a
 * workspace. M9.3 only reads it, so a green dot disappears exactly when the
 * preview was opened - never merely because a card was selected.
 *
 * Shape on disk (`localStorage['fm.workspace-manager.seen.v1']`):
 *
 *   { "<workspaceId>": <replySeq> }
 *
 * This is UI state only: it never holds message text and never touches
 * `panelState`. Every reader is defensive: broken JSON degrades to "nothing
 * read yet", which shows a green dot instead of hiding a reply.
 */
export const WORKSPACE_MANAGER_SEEN_KEY = 'fm.workspace-manager.seen.v1'

const MAX_SEEN_ENTRIES = 500
const MAX_SEEN_KEY = 500

/** Keep only `{ id: finite non-negative number }` pairs. */
export function sanitizeSeenMap(value) {
  const out = {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out
  let count = 0
  for (const key of Object.keys(value)) {
    if (typeof key !== 'string' || !key || key.length > MAX_SEEN_KEY) continue
    // Persisted cursors are numbers. `Number(null)`/`Number(true)` would turn
    // corrupted entries into a fake "read up to 0/1", hiding a real reply.
    const seq = value[key]
    if (typeof seq !== 'number' || !Number.isFinite(seq) || seq < 0) continue
    const rounded = Math.round(seq)
    out[key] = rounded === 0 ? 0 : rounded
    count += 1
    if (count >= MAX_SEEN_ENTRIES) break
  }
  return out
}

/** Read the cursor map; missing/broken storage yields an empty map. */
export function loadSeenMap(storage) {
  if (!storage || typeof storage.getItem !== 'function') return {}
  try {
    const raw = storage.getItem(WORKSPACE_MANAGER_SEEN_KEY)
    if (!raw) return {}
    return sanitizeSeenMap(JSON.parse(raw))
  } catch (error) {
    return {}
  }
}

/** Persist only this key: a write failure never breaks the panel. */
export function saveSeenMap(storage, map) {
  if (!storage || typeof storage.setItem !== 'function') return false
  try {
    storage.setItem(WORKSPACE_MANAGER_SEEN_KEY, JSON.stringify(sanitizeSeenMap(map)))
    return true
  } catch (error) {
    return false
  }
}

/** The stored cursor for one workspace, or null when it was never opened. */
export function seenSeqFor(map, workspaceId) {
  const id = String(workspaceId == null ? '' : workspaceId)
  if (!id) return null
  const source = map && typeof map === 'object' ? map : {}
  if (!Object.prototype.hasOwnProperty.call(source, id)) return null
  // Same contract as `sanitizeSeenMap`: only a real non-negative number is a
  // cursor, never a stringified/null/boolean stand-in.
  const seq = source[id]
  return typeof seq === 'number' && Number.isFinite(seq) && seq >= 0 ? (seq === 0 ? 0 : seq) : null
}

/**
 * M9.4 read path: opening the workspace preview marks the current reply as read.
 * Kept here (not in the view) so later milestones cannot invent a second key.
 */
export function markWorkspaceSeen(storage, workspaceId, replySeq) {
  const id = String(workspaceId == null ? '' : workspaceId)
  const seq = Number(replySeq)
  const map = loadSeenMap(storage)
  if (!id || !Number.isFinite(seq) || seq < 0) return map
  const next = Object.assign({}, map, { [id]: Math.round(seq) })
  saveSeenMap(storage, next)
  return next
}

/**
 * True only when the Host reported a newer reply than the stored cursor.
 * `replySeq:null` means "no reply data" and must never paint a green dot.
 */
export function isReplyUnread(status, seenSeq) {
  if (!status || typeof status !== 'object') return false
  if (status.unread === true) return true
  const seq = Number(status.replySeq)
  if (!Number.isFinite(seq) || seq <= 0) return false
  const seen = seenSeq === null || seenSeq === undefined ? null : Number(seenSeq)
  if (!Number.isFinite(seen)) return true
  return seq > seen
}

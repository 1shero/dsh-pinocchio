// Optimistic pending-row model.
//
// A prompt is shown before the Host confirms it, keyed by the client-minted
// requestId; the user/message echo carries the same id in `data.source.rpcId`,
// so the row is retired by id instead of by text (text can repeat, ids cannot).
// This module owns the row shape and the queue reconciliation rules. It has no
// RPC, React or DOM dependency: `composer.js`, `polling.js` and the row views
// share one definition. The only side effect is the `Date.now()` default for
// `time`, kept for callers that do not inject `now`.

/** Prefix of the optimistic row key; the contract fixes it to `pending:<requestId>`. */
export const PENDING_KEY_PREFIX = 'pending:'

export function pendingRowKey(requestId) {
  return PENDING_KEY_PREFIX + String(requestId === undefined || requestId === null ? '' : requestId)
}

/**
 * Where the Host will place the prompt. The field only drives the pending
 * row's label; it is not sent on the wire.
 */
export function pendingPlacement(input) {
  if (!input || input.busy !== true) return 'transcript'
  return input.mode === 'steer' ? 'steering' : 'queued'
}

export function createPendingEntry(input) {
  const options = input || {}
  const mode = options.mode === 'steer' ? 'steer' : 'queue'
  const requestId = String(options.requestId || '')
  return {
    key: pendingRowKey(requestId),
    requestId,
    sessionId: options.sessionId || null,
    text: String(options.text || ''),
    mode,
    placement: options.placement || pendingPlacement({ busy: options.busy === true, mode }),
    accepted: false,
    queueItemId: null,
    time: Number(options.now) || Date.now(),
  }
}

/** Short status shown under the optimistic bubble. */
export function pendingLabel(entry) {
  if (!entry) return ''
  if (entry.accepted !== true) return '发送中…'
  if (entry.placement === 'queued') return '排队中'
  if (entry.placement === 'steering') return '插话中'
  return '已发送，等待回显'
}

/**
 * One-line label for a Host queue item.
 *
 * A live queued prompt carries `content` blocks; an item restored from the
 * session state may only carry plain `text`. Text blocks are joined with a
 * space and trimmed, and an item without text yields `''` so the caller renders
 * its own「（无文本）」fallback instead of a fabricated label here.
 *
 * @param {unknown} item `sessionState.queue` entry.
 * @returns {string} Text to show, or `''`.
 */
export function queueItemText(item) {
  if (!item) return ''
  if (typeof item.text === 'string' && item.text) return item.text
  const blocks = Array.isArray(item.content) ? item.content : []
  return blocks
    .filter((block) => block && block.type === 'text')
    .map((block) => String(block.text || ''))
    .join(' ')
    .trim()
}

/**
 * Remove pending rows whose requestId the Host has echoed.
 * Returns the original array when nothing matched so the store can skip a patch.
 */
export function settlePendingEntries(pending, requestIds) {
  const entries = Array.isArray(pending) ? pending : []
  if (entries.length === 0) return entries
  let ids = null
  if (requestIds instanceof Set) ids = requestIds
  else if (Array.isArray(requestIds)) ids = new Set(requestIds)
  else if (typeof requestIds === 'string' && requestIds) ids = new Set([requestIds])
  if (!ids || ids.size === 0) return entries
  const next = entries.filter((entry) => !entry || !ids.has(entry.requestId))
  return next.length === entries.length ? entries : next
}

/**
 * `sessionState.queue` is the only client-visible list of queued prompts.
 * It echoes the requestId, which lets an optimistic row learn its Host item id
 * and true placement without a second transcript event.
 */
export function normalizeQueue(queue) {
  if (!Array.isArray(queue)) return []
  return queue.filter((item) => item && typeof item === 'object' && !Array.isArray(item))
}

export function applyQueueSnapshot(pending, queue) {
  const entries = Array.isArray(pending) ? pending : []
  if (entries.length === 0 || !Array.isArray(queue)) return entries
  const items = normalizeQueue(queue)
  const byRpcId = new Map()
  const byId = new Set()
  for (const item of items) {
    if (typeof item.rpcId === 'string' && item.rpcId) byRpcId.set(item.rpcId, item)
    if (item.id !== undefined && item.id !== null) byId.add(String(item.id))
  }
  let changed = false
  const next = []
  for (const entry of entries) {
    if (!entry) {
      next.push(entry)
      continue
    }
    const item = byRpcId.get(entry.requestId)
    if (item) {
      const placement = item.placement === 'queued' || item.placement === 'steering' ? item.placement : entry.placement
      const queueItemId = item.id === undefined || item.id === null ? null : String(item.id)
      if (entry.accepted === true && entry.queueItemId === queueItemId && entry.placement === placement) {
        next.push(entry)
      } else {
        changed = true
        next.push(Object.assign({}, entry, { accepted: true, queueItemId, placement }))
      }
      continue
    }
    // Once a queued submission was admitted by the Host (has queueItemId), its
    // disappearance from a live Host queue snapshot means it was removed or
    // claimed; retire the local echo so QueueDock never resurrects a ghost row.
    if (entry.placement === 'queued' && entry.queueItemId && !byId.has(String(entry.queueItemId))) {
      changed = true
      continue
    }
    next.push(entry)
  }
  return changed ? next : entries
}

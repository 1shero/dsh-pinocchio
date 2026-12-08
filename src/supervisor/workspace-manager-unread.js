/**
 * Purely transient "new reply" dots for the workspace supervisor (M9.3 §7.5,
 * revised for this UI pass).
 *
 * The old implementation compared the Host `status.replySeq` against a
 * localStorage read cursor. `replySeq` is `modelDurationMs`, which almost every
 * workspace with a completed reply has, so nearly every card showed a green dot
 * forever. The new rule is deliberately narrow and ephemeral:
 *
 * - state exists only while the supervisor is mounted (no localStorage, no
 *   persistence, not in `panelState`);
 * - the first observation of a workspace only establishes its `busy` baseline:
 *   opening the supervisor never paints dots for history;
 * - a dot appears only when this mount observed `busy true -> false` while the
 *   workspace was NOT selected;
 * - selecting the workspace clears its dot immediately, and a busy end while it
 *   is selected never sets one;
 * - unmounting clears everything (a reopened supervisor starts from a clean
 *   baseline).
 *
 * The Host `status.unread` / `status.replySeq` fields may keep existing on the
 * wire, but this module never reads them.
 */

const MAX_TRACKED = 500

function idOf(value) {
  return value === undefined || value === null ? '' : String(value)
}

/**
 * Advance the transient unread state.
 *
 * @param {{baseline?: Record<string, boolean>, unread?: string[]}} previous
 * @param {Array<{id: string, busy: boolean}>} observations - every workspace in
 *   the current metrics snapshot (not just the filtered/rendered ones).
 * @param {Iterable<string>|string[]} selectedIds - currently selected workspaces.
 * @returns {{baseline: Record<string, boolean>, unread: string[]}}
 */
export function nextUnreadState(previous, observations, selectedIds) {
  const state = previous && typeof previous === 'object' ? previous : {}
  const baseline = {}
  const rawBaseline = state.baseline && typeof state.baseline === 'object' ? state.baseline : {}
  for (const key of Object.keys(rawBaseline)) {
    if (typeof key === 'string' && key && rawBaseline[key] === true) baseline[key] = true
  }
  const selected = new Set()
  for (const id of selectedIds instanceof Set ? selectedIds : Array.isArray(selectedIds) ? selectedIds : []) {
    const value = idOf(id)
    if (value) selected.add(value)
  }
  const unread = new Set()
  for (const id of Array.isArray(state.unread) ? state.unread : []) {
    const value = idOf(id)
    if (value && !selected.has(value)) unread.add(value)
  }
  // One workspace appears once in a metrics snapshot even when a caller hands
  // over duplicates. Collapse them first (last entry wins) so a duplicated id
  // cannot fake a busy true -> false transition inside a single snapshot.
  const snapshot = new Map()
  for (const item of Array.isArray(observations) ? observations : []) {
    if (!item) continue
    const id = idOf(item.id)
    if (!id) continue
    snapshot.set(id, item.busy === true)
  }
  let tracked = 0
  for (const [id, busy] of snapshot) {
    const known = Object.prototype.hasOwnProperty.call(baseline, id)
    if (!known) {
      // First snapshot of this mount: baseline only, never a dot for history.
      baseline[id] = busy
      tracked += 1
      if (tracked >= MAX_TRACKED) break
      continue
    }
    if (busy) {
      baseline[id] = true
    } else if (baseline[id] === true) {
      // Observed busy true -> false during this mount.
      baseline[id] = false
      if (!selected.has(id)) unread.add(id)
    }
    tracked += 1
    if (tracked >= MAX_TRACKED) break
  }
  return { baseline, unread: Array.from(unread) }
}

/** State used by the first render / a freshly opened supervisor. */
export function emptyUnreadState() {
  return { baseline: {}, unread: [] }
}

/** True when the workspace currently has a transient green dot. */
export function hasTransientUnread(state, workspaceId) {
  const id = idOf(workspaceId)
  if (!id || !state || typeof state !== 'object') return false
  return Array.isArray(state.unread) && state.unread.includes(id)
}

/** Clear every dot (component unmount / explicit reset). */
export function clearUnreadState() {
  return emptyUnreadState()
}

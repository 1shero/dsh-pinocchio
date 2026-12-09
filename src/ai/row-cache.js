// Render-level cache for the AI conversation's derived rows.
//
// `deriveRows` is pure, but it walks the whole transcript: it copies every row,
// folds process/tool groups and re-parses tool arguments. The column renders on
// every streamed chunk, so without a cache each token batch re-derives rows the
// chunk cannot have changed.
//
// Only these inputs may change the derived model:
//   - `conv.rows`    committed conversation rows;
//   - `ai.pending`   optimistic pending rows;
//   - `ai.busy`      the busy flag;
//   - `activeTurn`   the running Turn (turn/start or live stream), which
//                    decides whether a Turn row group is still expanded.
// Live stream text (`conv.live`) is deliberately absent from the key: it
// renders in its own tail element and must never invalidate committed rows.
//
// The conversation reducer updates `conv.rows` in place (append, plus
// `Object.assign` on tool rows, see `upsertToolRow` in src/app.js), so the array
// reference alone is not a change signal. `observe` keeps a snapshot of the row
// identities plus the four tool fields the reducer can rewrite, and returns a
// revision number that changes exactly when the derived output could change.
// The column passes that number to `React.useMemo`; `resolve` keeps the derived
// list for the fallback path (a React stub without `useMemo`) and for renders
// whose memo entry React discards.
//
// This module imports nothing, so `test/row-cache.smoke.mjs` can exercise the
// hit/miss matrix without React, and the cache stays a leaf in the ai layer.

const EMPTY_LIST = Object.freeze([])

function snapshotTools(rows) {
  const tools = []
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]
    if (!row || row.kind !== 'tool') continue
    tools.push({
      index,
      row,
      name: row.name,
      arguments: row.arguments,
      result: row.result,
      error: row.error,
      status: row.status,
    })
  }
  return tools
}

// Called only while the row array reference and its length are unchanged, so
// each snapshot index still points at the same slot. Every row kind except
// `tool` is immutable after it is pushed; tool rows are rewritten in place.
function sameTools(rows, tools) {
  for (let index = 0; index < tools.length; index += 1) {
    const tool = tools[index]
    const row = rows[tool.index]
    if (row !== tool.row) return false
    if (row.name !== tool.name) return false
    if (row.arguments !== tool.arguments) return false
    if (row.result !== tool.result) return false
    if (row.error !== tool.error) return false
    if (row.status !== tool.status) return false
  }
  return true
}

/**
 * Create the per-column derived-row cache.
 *
 * Call `observe` once per render (before `React.useMemo`), then pass the
 * returned revision to `resolve` inside the memo factory. `resolve` calls
 * `compute` only when the revision has no cached result.
 */
export function createRowCache() {
  let revision = 0
  let lastRows = null
  let lastRowCount = -1
  let lastTools = []
  let lastPending = null
  let lastBusy = false
  let lastActiveTurn = 0
  let lastSessionId = null
  let cachedRevision = -1
  let cachedRows = null

  /**
   * Fold `{ sessionId, rows, pending, busy, activeTurn }` into a revision number.
   *
   * A revision only advances when an input that feeds `deriveRows`/whole-turn
   * grouping changed: a new or replaced row list, an in-place tool-row rewrite,
   * a replaced pending list, a new busy value, the running Turn or a session
   * switch. Live text is not an input, so streaming chunks keep the same
   * revision.
   */
  function observe(input) {
    const rows = input && Array.isArray(input.rows) ? input.rows : EMPTY_LIST
    const pending = input && Array.isArray(input.pending) ? input.pending : EMPTY_LIST
    const busy = Boolean(input && input.busy)
    const activeTurn = Number(input && input.activeTurn) > 0 ? Number(input.activeTurn) : 0
    const sessionId = input && input.sessionId ? input.sessionId : null
    if (
      lastRows === rows &&
      lastRowCount === rows.length &&
      lastPending === pending &&
      lastBusy === busy &&
      lastActiveTurn === activeTurn &&
      lastSessionId === sessionId &&
      sameTools(rows, lastTools)
    ) {
      return revision
    }
    lastRows = rows
    lastRowCount = rows.length
    lastPending = pending
    lastBusy = busy
    lastActiveTurn = activeTurn
    lastSessionId = sessionId
    lastTools = snapshotTools(rows)
    revision += 1
    return revision
  }

  /**
   * Return the rows derived for `revision`, computing them on a miss.
   *
   * The result is retained even when React discards a memo entry, and it is
   * what makes the no-`useMemo` fallback a hit on the next render.
   */
  function resolve(rev, compute) {
    if (cachedRevision === rev) return cachedRows
    const rows = compute()
    cachedRevision = rev
    cachedRows = rows
    return rows
  }

  return { observe, resolve }
}

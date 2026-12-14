// Row-level memoization for ConversationRow.
//
// `deriveRows` is pure, but it copies every input row on every call
// (`derivedRow` uses Object.assign). A parent render therefore hands React a new
// `row` object for every row even when nothing about that row changed, so
// React.memo cannot skip on object identity alone.
//
// `reconcileRows` bridges that gap: it recycles the previous derived row when
// its stable key and its render-relevant content are unchanged. The comparator
// then only has to look at the recycled row reference plus the non-row props.
//
// This module imports nothing, so `test/row-memo.smoke.mjs` can exercise the
// comparator, the reconciler and the callback holder without React.
//
// Identity rules:
//   - `key` is the stable row identity (`deriveRows` never uses indexes);
//   - a different object with the same key is a new revision and must render;
//   - group rows (`process`, `tool-group`) recurse into `rows`/`memberKeys` so
//     extending a group at its tail only replaces the members that changed;
//   - scalar and shared-reference fields compare with Object.is. Immutable row
//     data (blocks, usage, approval/question payloads) is therefore cheap; small
//     rebuilt plain objects such as a process row's `stats` compare one level
//     deep. Arrays other than `rows`/`memberKeys` compare by reference: a new
//     array is treated as a change (conservative, never stale).

function isRecord(value) {
  return value !== null && typeof value === 'object'
}

function isPlainObject(value) {
  return isRecord(value) && !Array.isArray(value)
}

function sameShallowRecord(previous, next) {
  if (!isPlainObject(previous) || !isPlainObject(next)) return false
  const previousKeys = Object.keys(previous)
  if (previousKeys.length !== Object.keys(next).length) return false
  for (const key of previousKeys) {
    if (!Object.prototype.hasOwnProperty.call(next, key)) return false
    if (!Object.is(previous[key], next[key])) return false
  }
  return true
}

function sameRowList(previous, next) {
  if (!Array.isArray(previous) || !Array.isArray(next)) return false
  if (previous.length !== next.length) return false
  for (let index = 0; index < previous.length; index += 1) {
    if (!sameRowContent(previous[index], next[index])) return false
  }
  return true
}

function sameKeyList(previous, next) {
  if (!Array.isArray(previous) || !Array.isArray(next)) return false
  if (previous.length !== next.length) return false
  for (let index = 0; index < previous.length; index += 1) {
    if (previous[index] !== next[index]) return false
  }
  return true
}

function sameCommitList(previous, next) {
  if (!Array.isArray(previous) || !Array.isArray(next)) return false
  if (previous.length !== next.length) return false
  for (let index = 0; index < previous.length; index += 1) {
    if (!sameShallowRecord(previous[index], next[index])) return false
  }
  return true
}

function sameRowField(key, previous, next) {
  if (Object.is(previous, next)) return true
  if (key === 'rows') return sameRowList(previous, next)
  if (key === 'memberKeys') return sameKeyList(previous, next)
  if (key === 'commits') return sameCommitList(previous, next)
  // `stats` is rebuilt by deriveRows; other row objects keep their reference.
  if (isPlainObject(previous) && isPlainObject(next)) return sameShallowRecord(previous, next)
  return false
}

/**
 * Render-relevant content equality for two derived rows with the same key.
 *
 * This is deliberately a little deeper than `===`: `deriveRows` rebuilds group
 * rows (and their `stats`) on every call, so shallow identity would never let a
 * finished process row settle.
 */
export function sameRowContent(previous, next) {
  if (previous === next) return true
  if (!isRecord(previous) || !isRecord(next)) return false
  if (previous.key !== next.key) return false
  for (const key of Object.keys(previous)) {
    if (!sameRowField(key, previous[key], next[key])) return false
  }
  for (const key of Object.keys(next)) {
    if (!Object.prototype.hasOwnProperty.call(previous, key) && next[key] !== undefined) return false
  }
  return true
}

function stabilizeMembers(previousRow, nextRow) {
  if (!previousRow || !Array.isArray(previousRow.rows)) return nextRow
  const members = reconcileRows(previousRow.rows, nextRow.rows)
  if (members === nextRow.rows) return nextRow
  // Keep the new group content but reuse every member row that did not change.
  return Object.assign({}, nextRow, { rows: members })
}

/**
 * Recycle previous derived rows whose key and content are unchanged.
 *
 * Call this once per render on the output of `deriveRows`, before mapping it to
 * elements. Unchanged rows keep their previous object identity (and, when the
 * whole list is unchanged, the previous array identity as well), so React.memo
 * skips them and a streaming tail only renders the rows that actually changed.
 */
export function reconcileRows(previousRows, nextRows) {
  const previous = Array.isArray(previousRows) ? previousRows : []
  const next = Array.isArray(nextRows) ? nextRows : []
  const cache = new Map()
  for (const row of previous) {
    if (isRecord(row) && typeof row.key === 'string' && row.key.length > 0) cache.set(row.key, row)
  }
  let unchanged = Array.isArray(previousRows) && previous.length === next.length
  const out = new Array(next.length)
  for (let index = 0; index < next.length; index += 1) {
    const nextRow = next[index]
    if (!isRecord(nextRow) || typeof nextRow.key !== 'string' || nextRow.key.length === 0) {
      out[index] = nextRow
      unchanged = false
      continue
    }
    const previousRow = cache.get(nextRow.key)
    // Consume the cache entry: duplicate keys must never share one object.
    if (previousRow) cache.delete(nextRow.key)
    let row = nextRow
    if (previousRow && sameRowContent(previousRow, nextRow)) {
      row = previousRow
    } else if (Array.isArray(nextRow.rows)) {
      row = stabilizeMembers(previousRow, nextRow)
    }
    out[index] = row
    if (unchanged && previous[index] !== row) unchanged = false
  }
  if (unchanged) return previousRows
  return out
}

function sameNonRowProps(previous, next) {
  for (const key of Object.keys(previous)) {
    if (key === 'row') continue
    if (Object.is(previous[key], next[key])) continue
    if (
      (key === 'compactSummary' || key === 'compactState' || key === 'compactLoading' || key === 'compactTarget') &&
      isPlainObject(previous[key]) &&
      isPlainObject(next[key]) &&
      sameShallowRecord(previous[key], next[key])
    ) {
      continue
    }
    return false
  }
  for (const key of Object.keys(next)) {
    if (key === 'row') continue
    if (Object.prototype.hasOwnProperty.call(previous, key)) continue
    if (next[key] !== undefined) return false
  }
  return true
}

/**
 * React.memo comparator for `ConversationRow`.
 *
 * `reconcileRows` preserves row identity for unchanged rows; a different row
 * object with the same key is a new revision. Non-row props (session id, tail
 * usage, change card seq, deciding flag and the stabilized callbacks) compare
 * by Object.is, so call sites must pass stable callbacks — see
 * `createStableRowHandlers`.
 */
export function sameConversationRowProps(previousProps, nextProps) {
  if (previousProps === nextProps) return true
  if (!isRecord(previousProps) || !isRecord(nextProps)) return false
  const previousRow = previousProps.row
  const nextRow = nextProps.row
  // Stable key + object identity: reconcileRows keeps the previous object for
  // an unchanged row; a new object with the same key is a new revision.
  if (previousRow !== nextRow) return false
  if (!isRecord(previousRow)) return true
  return sameNonRowProps(previousProps, nextProps)
}

/**
 * React.memo comparator for `TurnTailRow`.
 *
 * Compares the tail model by identity and remaining props with shallow equality
 * (comparing `compactState` one level deep, matching `ConversationRow`).
 */
export function sameTurnTailRowProps(previousProps, nextProps) {
  if (previousProps === nextProps) return true
  if (!isRecord(previousProps) || !isRecord(nextProps)) return false
  if (previousProps.row !== nextProps.row) return false
  return sameNonRowProps(previousProps, nextProps)
}

/**
 * Stable callback props for ConversationRow.
 *
 * The returned handlers never change identity; each call reads the latest
 * implementation through `readHandlers`. `column.js` keeps its current
 * onFork/onApproval/onAnswer/onTurnToggle closures in a ref and updates that ref
 * every render, so memoized rows see the latest session/window state without
 * ever receiving a new callback prop.
 */
export function createStableRowHandlers(readHandlers) {
  const invoke = (name, ...args) => {
    const handlers = typeof readHandlers === 'function' ? readHandlers() : null
    const handler = handlers && handlers[name]
    if (typeof handler !== 'function') return undefined
    return handler(...args)
  }
  return {
    onFork: (seq) => invoke('onFork', seq),
    onApproval: (row, decision) => invoke('onApproval', row, decision),
    onAnswer: (row, answers) => invoke('onAnswer', row, answers),
    // Whole-turn fold: the column owns the per-session override map, so the
    // callback identity must stay stable across a fold toggle.
    onTurnToggle: (turn, open) => invoke('onTurnToggle', turn, open),
    onProcessOpenChange: (mountId, turn, open) => invoke('onProcessOpenChange', mountId, turn, open),
    onReasoningOpenChange: (rowKey, turn, open) => invoke('onReasoningOpenChange', rowKey, turn, open),
    onPreviewFile: (fileOrPath, line) => invoke('onPreviewFile', fileOrPath, line),
    onPreviewDiff: (payload) => invoke('onPreviewDiff', payload),
    onPreviewCommitDiff: (payload) => invoke('onPreviewCommitDiff', payload),
    onChangedMeta: (turn, summary) => invoke('onChangedMeta', turn, summary),
    onToggleCompact: (payload) => invoke('onToggleCompact', payload),
    onToggleUserFold: (payload) => invoke('onToggleUserFold', payload),
    onToggleDoubleClickCompact: () => invoke('onToggleDoubleClickCompact'),
    onExpandAllCompact: () => invoke('onExpandAllCompact'),
    onCollapseAllCompact: () => invoke('onCollapseAllCompact'),
    onPhaseCut: (payload) => invoke('onPhaseCut', payload),
    onPhaseUncut: (payload) => invoke('onPhaseUncut', payload),
    onTogglePhaseCollapse: (phaseId, opts) => invoke('onTogglePhaseCollapse', phaseId, opts),
    onConfirmInlinePhase: () => invoke('onConfirmInlinePhase'),
    onCancelInlinePhase: () => invoke('onCancelInlinePhase'),
    onUpdateInlineTitle: (phaseId, value) => invoke('onUpdateInlineTitle', phaseId, value),
    onPhaseContextMenu: (payload) => invoke('onPhaseContextMenu', payload),
    onShowPhaseRationale: (payload) => invoke('onShowPhaseRationale', payload),
    onJumpToPhaseHeader: (phase) => invoke('onJumpToPhaseHeader', phase),
    onSidechat: (payload) => invoke('onSidechat', payload),
    onBringToMain: (rawText) => invoke('onBringToMain', rawText),
    onOpenFile: (fileOrPath, line) => invoke('onOpenFile', fileOrPath, line),
    onRevealFile: (fileOrPath) => invoke('onRevealFile', fileOrPath),
    onShowInFiles: (fileOrPath) => invoke('onShowInFiles', fileOrPath),
    resolveFileMention: (value) => invoke('resolveFileMention', value),
  }
}

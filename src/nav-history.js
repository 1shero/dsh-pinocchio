/**
 * Window navigation history, kept pure so it can be unit-tested without a DOM.
 * A history is an array of paths plus an index pointing at the current entry,
 * following browser semantics: navigating after going back drops the forward
 * entries. Deleted folders/files are pruned so navigation never surfaces ENOENT.
 */
import { isPathUnder, samePath } from './core/paths.js'

const MISSING_TEXT_RE = /\b(?:ENOENT|ENOTDIR)\b|no such file or directory|文件或目录不存在/i

/**
 * Whether an error or preview response indicates the target path no longer exists.
 * Non-missing errors (e.g. EACCES, unsupported binary preview) return false.
 *
 * @param {unknown} input thrown Error, string message, or preview RPC payload
 * @returns {boolean}
 */
export function isMissingPathError(input) {
  if (!input) return false
  if (typeof input === 'string') return MISSING_TEXT_RE.test(input)
  if (typeof input !== 'object') return false
  const code = typeof input.code === 'string' ? input.code.toUpperCase() : ''
  if (code === 'ENOENT' || code === 'ENOTDIR') return true
  if (input.kind === 'text' || input.kind === 'image' || input.kind === 'pdf') return false
  if (input.kind === 'unsupported') {
    return typeof input.reason === 'string' && MISSING_TEXT_RE.test(input.reason)
  }
  if (typeof input.message === 'string' && MISSING_TEXT_RE.test(input.message)) return true
  if (typeof input.reason === 'string' && MISSING_TEXT_RE.test(input.reason)) return true
  return false
}

/**
 * @param {string[]} history existing entries
 * @param {number} index current index
 * @param {string} target path being navigated to
 * @returns {{history: string[], index: number}}
 */
export function pushHistory(history, index, target) {
  const list = Array.isArray(history) && history.length > 0 ? history.slice() : []
  const at = typeof index === 'number' && index >= 0 && index < list.length ? index : list.length - 1
  const kept = list.slice(0, at + 1)
  if (kept.length === 0 || !samePath(kept[kept.length - 1], target)) kept.push(target)
  return { history: kept, index: kept.length - 1 }
}

/**
 * @param {string[]} history entries
 * @param {number} index current index
 * @param {number} delta -1 for back, +1 for forward
 * @returns {number} the index to load, or -1 when the move is impossible
 */
export function stepIndex(history, index, delta) {
  const list = Array.isArray(history) ? history : []
  const at = typeof index === 'number' ? index : list.length - 1
  const next = at + delta
  if (next < 0 || next >= list.length) return -1
  return next
}

/** Whether a back/forward control should be enabled. */
export function canStep(history, index, delta) {
  return stepIndex(history, index, delta) >= 0
}

function collapseAdjacent(entries, origIndex) {
  const history = []
  let mappedIndex = -1
  for (let i = 0; i < entries.length; i += 1) {
    const item = entries[i]
    if (history.length > 0 && samePath(history[history.length - 1], item.path)) {
      if (item.orig === origIndex) mappedIndex = history.length - 1
      continue
    }
    if (item.orig === origIndex) mappedIndex = history.length
    history.push(item.path)
  }
  return { history, mappedIndex }
}

/**
 * Remove deleted paths (and optionally all descendants under deleted folders)
 * from a history stack, collapse newly adjacent duplicates, and preserve a
 * valid cursor index.
 *
 * @param {string[]} history
 * @param {number} index
 * @param {string[]} removedPaths
 * @param {{ includeDescendants?: boolean, fallbackDirection?: number }} [options]
 * @returns {{ history: string[], index: number, changed: boolean }}
 */
export function pruneHistory(history, index, removedPaths, options) {
  const list = Array.isArray(history) ? history.slice() : []
  const at = typeof index === 'number' && index >= 0 && index < list.length ? index : list.length - 1
  const removed = (Array.isArray(removedPaths) ? removedPaths : removedPaths ? [removedPaths] : [])
    .map((p) => String(p || '').trim())
    .filter(Boolean)
  if (list.length === 0 || removed.length === 0) {
    return { history: list, index: list.length === 0 ? -1 : at, changed: false }
  }
  const includeDescendants = !(options && options.includeDescendants === false)
  const fallbackDir = options && options.fallbackDirection === 1 ? 1 : -1

  const isRemoved = (entry) =>
    removed.some((target) => samePath(entry, target) || (includeDescendants && isPathUnder(target, entry)))

  const kept = []
  for (let i = 0; i < list.length; i += 1) {
    const entry = list[i]
    if (!entry || isRemoved(entry)) continue
    kept.push({ path: entry, orig: i })
  }

  if (kept.length === list.length) {
    return { history: list, index: at, changed: false }
  }
  if (kept.length === 0) {
    return { history: [], index: -1, changed: true }
  }

  // Collapse adjacent duplicates while tracking where `at` lands if it survived.
  const collapsed = []
  let targetOrig = -1
  if (kept.some((item) => item.orig === at)) {
    targetOrig = at
  } else {
    // Current entry was removed: pick the nearest surviving entry in fallbackDir,
    // falling back to the opposite side if none exist in that direction.
    const before = kept.filter((item) => item.orig < at)
    const after = kept.filter((item) => item.orig > at)
    if (fallbackDir > 0) {
      targetOrig = after.length > 0 ? after[0].orig : before[before.length - 1].orig
    } else {
      targetOrig = before.length > 0 ? before[before.length - 1].orig : after[0].orig
    }
  }
  for (const item of kept) collapsed.push(item)
  const { history: nextHistory, mappedIndex } = collapseAdjacent(collapsed, targetOrig)
  const nextIndex = mappedIndex >= 0 ? mappedIndex : Math.min(Math.max(0, at), nextHistory.length - 1)
  return { history: nextHistory, index: nextIndex, changed: true }
}

function remapPathOnce(entry, from, to) {
  if (!entry || !from || !to) return entry
  if (samePath(entry, from)) return to
  if (!isPathUnder(from, entry)) return entry
  const cleanFrom = String(from).replace(/[\\/]+$/, '')
  const cleanTo = String(to).replace(/[\\/]+$/, '')
  const tail = String(entry)
    .slice(cleanFrom.length)
    .replace(/^[\\/]+/, '')
  if (!tail) return cleanTo
  const sep = cleanTo.indexOf('\\') >= 0 ? '\\' : '/'
  return cleanTo + sep + tail
}

/**
 * Rewrite renamed or moved paths (and their descendants) inside a history stack.
 *
 * @param {string[]} history
 * @param {number} index
 * @param {Array<{from: string, to: string}>} moves
 * @returns {{ history: string[], index: number, changed: boolean }}
 */
export function remapHistory(history, index, moves) {
  const list = Array.isArray(history) ? history.slice() : []
  const at = typeof index === 'number' && index >= 0 && index < list.length ? index : list.length - 1
  const pairs = (Array.isArray(moves) ? moves : [])
    .filter((m) => m && m.from && m.to)
    .slice()
    .sort((a, b) => String(b.from).length - String(a.from).length)
  if (list.length === 0 || pairs.length === 0) {
    return { history: list, index: list.length === 0 ? -1 : at, changed: false }
  }
  let changed = false
  const mapped = list.map((entry, orig) => {
    let next = entry
    for (const pair of pairs) {
      const candidate = remapPathOnce(next, pair.from, pair.to)
      if (candidate !== next) {
        next = candidate
        changed = true
        break
      }
    }
    return { path: next, orig }
  })
  if (!changed) return { history: list, index: at, changed: false }
  const { history: nextHistory, mappedIndex } = collapseAdjacent(mapped, at)
  const nextIndex = mappedIndex >= 0 ? mappedIndex : Math.min(Math.max(0, at), nextHistory.length - 1)
  return { history: nextHistory, index: nextIndex, changed: true }
}

/**
 * Step backward (-1) or forward (+1) through a history stack, automatically
 * excluding missing (ENOENT) entries and continuing in the same direction
 * until a valid entry loads or the direction is exhausted.
 *
 * @param {{
 *   history: string[],
 *   index: number,
 *   delta: number,
 *   probe: (candidatePath: string) => Promise<{ok?: boolean, value?: unknown, missing?: boolean, cancelled?: boolean, error?: unknown}>,
 *   includeDescendants?: boolean,
 * }} options
 */
export async function stepHistoryWithSkip(options) {
  const opts = options || {}
  let curHistory = Array.isArray(opts.history) ? opts.history.slice() : []
  let curIndex = typeof opts.index === 'number' ? opts.index : curHistory.length - 1
  const delta = opts.delta >= 0 ? 1 : -1
  const probe = opts.probe
  const includeDescendants = opts.includeDescendants !== false
  let pruned = false

  while (true) {
    const nextIdx = stepIndex(curHistory, curIndex, delta)
    if (nextIdx < 0) {
      return { status: 'none', history: curHistory, index: curIndex, pruned }
    }
    const candidate = curHistory[nextIdx]
    const result = await probe(candidate)
    if (result && result.cancelled) {
      return { status: 'cancelled', history: curHistory, index: curIndex, pruned }
    }
    if (result && result.ok) {
      return {
        status: 'loaded',
        target: candidate,
        value: result.value,
        history: curHistory,
        index: nextIdx,
        pruned,
      }
    }
    if (result && result.missing) {
      const cleaned = pruneHistory(curHistory, curIndex, [candidate], { includeDescendants })
      if (!cleaned.changed) {
        return { status: 'none', history: curHistory, index: curIndex, pruned }
      }
      curHistory = cleaned.history
      curIndex = cleaned.index
      pruned = true
      continue
    }
    return {
      status: 'error',
      target: candidate,
      error: result ? result.error : new Error('导航失败'),
      history: curHistory,
      index: nextIdx,
      pruned,
    }
  }
}

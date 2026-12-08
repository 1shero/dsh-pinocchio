// Composer `@` path mentions: parse the token under the caret, filter the
// current window's entries, rank the candidates and run the keyboard menu.
//
// Everything in this module is pure. It owns the per-window menu state shape
// and its normalization/comparison rules; composer.js owns the state instance
// and app.js supplies the live listing of the window's folder; nothing here can
// send a prompt. A mention is inserted as the Node-style text `@"path"` that the
// Host prompt parser resolves on send, so it never touches the reference chips.
import { baseName } from '../core/paths.js'

/** Default candidate limit for compact callers; the interactive menu uses `MENTION_MENU_LIMIT`. */
export const MENTION_LIMIT = 8
/** Interactive scrollable menu cap so large directories are not truncated at 8 rows. */
export const MENTION_MENU_LIMIT = 200
export const MAX_MENTION_LIMIT = 500

function clampCaret(value, length) {
  const number = Number(value)
  if (!Number.isFinite(number)) return length
  return Math.max(0, Math.min(length, Math.trunc(number)))
}

function textCompare(a, b) {
  const left = String(a || '').toLowerCase()
  const right = String(b || '').toLowerCase()
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

function asString(value) {
  return value === undefined || value === null ? '' : String(value)
}

/**
 * The `@` token the caret is currently editing.
 *
 * Trigger rules (documented because they are the whole feature contract):
 * - the `@` starts a word: the text starts with it, or whitespace precedes it,
 *   so `name@example.com` never opens the menu;
 * - the query may not contain whitespace, a newline or a quote, so `@foo bar`
 *   has already ended the token;
 * - a finished `@"path"` is not a trigger (typing inside or after it stays text);
 * - when a whitespace-separated word already follows the caret, the token is
 *   complete and the menu stays closed.
 *
 * @returns {{start: number, end: number, query: string, key: string}|null}
 */
export function mentionTokenAt(text, caret) {
  const source = String(text === undefined || text === null ? '' : text)
  const pos = clampCaret(caret === undefined ? source.length : caret, source.length)
  if (pos === 0) return null
  const head = source.slice(0, pos)
  const at = head.lastIndexOf('@')
  if (at < 0) return null
  if (at > 0 && !/\s/.test(source.charAt(at - 1))) return null
  const query = source.slice(at + 1, pos)
  if (query === '' && source.charAt(at + 1) === '"') return null
  if (/[\s"]/.test(query)) return null
  if (pos < source.length && /\s/.test(source.charAt(pos))) return null
  return { start: at, end: pos, query, key: at + ':' + query }
}

function normalizeLimit(options) {
  const raw = options && options.limit !== undefined ? Number(options.limit) : MENTION_LIMIT
  if (!Number.isFinite(raw)) return MENTION_LIMIT
  return Math.max(1, Math.min(MAX_MENTION_LIMIT, Math.trunc(raw)))
}

/**
 * Window entries as mention candidates: drop malformed rows, dedupe by path
 * case-insensitively (Windows semantics) and compute a display name. The first
 * occurrence wins, so listing order is preserved for an empty query.
 */
export function normalizeMentionEntries(entries) {
  const list = Array.isArray(entries) ? entries : []
  const seen = new Set()
  const out = []
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue
    const path = String(raw.path === undefined || raw.path === null ? '' : raw.path).trim()
    if (!path) continue
    const identity = path.toLowerCase()
    if (seen.has(identity)) continue
    seen.add(identity)
    const name = String(raw.name === undefined || raw.name === null ? '' : raw.name).trim() || baseName(path)
    out.push({
      path,
      name,
      dir: raw.dir === true || raw.isDir === true || raw.isDirectory === true,
    })
  }
  return out
}

/**
 * Ranking bucket for one candidate, lower is better.
 * 0 exact name, 1 name prefix, 2 name substring, 3 path substring, -1 no match.
 */
export function mentionRank(entry, query) {
  const q = String(query === undefined || query === null ? '' : query).toLowerCase()
  if (!q) return 0
  const name = String((entry && entry.name) || '').toLowerCase()
  const path = String((entry && entry.path) || '').toLowerCase()
  const base = baseName(path).toLowerCase()
  if (name === q || base === q) return 0
  if (name.startsWith(q) || base.startsWith(q)) return 1
  if (name.includes(q) || base.includes(q)) return 2
  if (path.includes(q)) return 3
  return -1
}

/**
 * Menu candidates for the current query. An empty query keeps the window's own
 * order (the first few entries); a non-empty query sorts by rank, then folders
 * before files, then name and path so the list is deterministic.
 */
export function mentionCandidates(entries, query, options) {
  const limit = normalizeLimit(options)
  const q = String(query === undefined || query === null ? '' : query).toLowerCase()
  const normalized = normalizeMentionEntries(entries)
  if (!q) return normalized.slice(0, limit)
  const matches = []
  for (const entry of normalized) {
    const rank = mentionRank(entry, q)
    if (rank >= 0) matches.push({ entry, rank })
  }
  matches.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank
    if (a.entry.dir !== b.entry.dir) return a.entry.dir ? -1 : 1
    const byName = textCompare(a.entry.name, b.entry.name)
    if (byName !== 0) return byName
    return textCompare(a.entry.path, b.entry.path)
  })
  return matches.slice(0, limit).map((match) => match.entry)
}

/**
 * Sort folder entries matching native DSH mention ordering:
 * visible folders -> visible files -> hidden dotfiles folders -> hidden dotfiles files,
 * then alphabetical case-insensitive.
 */
export function sortMentionEntries(entries) {
  const normalized = normalizeMentionEntries(entries)
  const rankBucket = (item) => {
    const hidden = String(item.name || '').startsWith('.') ? 2 : 0
    const isFile = item.dir ? 0 : 1
    return hidden + isFile
  }
  return normalized.slice().sort((a, b) => {
    const ra = rankBucket(a)
    const rb = rankBucket(b)
    if (ra !== rb) return ra - rb
    const byName = textCompare(a.name, b.name)
    if (byName !== 0) return byName
    return textCompare(a.path, b.path)
  })
}

/**
 * Split a mention query like `src/ai/mentions` into directory
 * segments (`['src', 'ai']`) and the trailing leaf filter
 * (`'mentions'`). A bare query without `/` or `\` has empty `dirSegments`.
 */
export function splitMentionQuery(query) {
  const q = asString(query)
  const lastSep = Math.max(q.lastIndexOf('/'), q.lastIndexOf('\\'))
  if (lastSep < 0) {
    return { dirSegments: [], dirPrefix: '', leafQuery: q, hasTrailingSep: false }
  }
  const dirRaw = q.slice(0, lastSep)
  const dirSegments = dirRaw.split(/[\\/]+/).filter(Boolean)
  const leafQuery = q.slice(lastSep + 1)
  return {
    dirSegments,
    dirPrefix: dirSegments.length > 0 ? dirSegments.join('/') + '/' : '',
    leafQuery,
    hasTrailingSep: lastSep === q.length - 1,
  }
}

/**
 * Join relative directory segments under `basePath`, preserving the base path's
 * separator style and rejecting `.` / `..` traversal segments.
 */
export function joinMentionDir(basePath, dirSegments) {
  const base = asString(basePath).trim()
  const segs = Array.isArray(dirSegments) ? dirSegments.map((s) => asString(s).trim()).filter(Boolean) : []
  if (!base || segs.length === 0) return ''
  for (const seg of segs) {
    if (seg === '.' || seg === '..') return ''
  }
  const sep = base.includes('\\') ? '\\' : '/'
  const trimmedBase = /^[a-zA-Z]:[\\/]?$/.test(base)
    ? base.slice(0, 2) + sep
    : base === '/' || base === '\\'
      ? sep
      : base.replace(/[\\/]+$/, '')
  const joiner = trimmedBase.endsWith(sep) ? '' : sep
  return trimmedBase + joiner + segs.join(sep)
}

/**
 * Return the forward-slash relative path from `basePath` to `targetPath`
 * (without leading/trailing slash), or `''` if `targetPath` is not strictly
 * inside `basePath`.
 */
export function relativeMentionDir(basePath, targetPath) {
  const rawBase = asString(basePath).trim()
  const rawTarget = asString(targetPath).trim()
  if (!rawBase || !rawTarget) return ''
  const normBase = rawBase.replace(/\\/g, '/').replace(/\/+$/, '')
  const normTarget = rawTarget.replace(/\\/g, '/').replace(/\/+$/, '')
  if (!normTarget) return ''
  if (!normBase) {
    if (!rawBase.startsWith('/') || !normTarget.startsWith('/')) return ''
    return normTarget.replace(/^\/+/, '')
  }
  const baseLower = normBase.toLowerCase()
  const targetLower = normTarget.toLowerCase()
  if (targetLower === baseLower) return ''
  if (!targetLower.startsWith(baseLower + '/')) return ''
  return normTarget.slice(normBase.length + 1).replace(/^\/+|\/+$/g, '')
}

/**
 * Replace the `@query` token with `@<relDir>/` so the caret stays inside the
 * open `@` mention token and immediately filters the entered directory.
 */
export function insertMentionDir(text, token, relDir) {
  const source = asString(text)
  const start = clampCaret(token && token.start, source.length)
  const rawEnd = token && token.end !== undefined ? token.end : start
  const end = Math.max(start, clampCaret(rawEnd, source.length))
  const cleanRel = asString(relDir)
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '')
  if (!cleanRel) return { text: source, caret: end, query: '' }
  const query = cleanRel + '/'
  const replacement = '@' + query
  return {
    text: source.slice(0, start) + replacement + source.slice(end),
    caret: start + replacement.length,
    query,
  }
}

/**
 * Replace the `@query` part before the caret with `@"path"`.
 * A single separating space is appended unless the text after the caret already
 * starts with whitespace, so the next token or sentence does not glue to the
 * closing quote.
 */
export function insertMention(text, token, path) {
  const source = String(text === undefined || text === null ? '' : text)
  const start = clampCaret(token && token.start, source.length)
  const rawEnd = token && token.end !== undefined ? token.end : start
  const end = Math.max(start, clampCaret(rawEnd, source.length))
  const mentionPath = String(path === undefined || path === null ? '' : path)
  if (!mentionPath) return { text: source, caret: end, mention: '' }
  const mention = '@"' + mentionPath + '"'
  const suffix = source.slice(end)
  const gap = /^\s/.test(suffix) ? '' : ' '
  return {
    text: source.slice(0, start) + mention + gap + suffix,
    caret: start + mention.length + gap.length,
    mention,
  }
}

/** Wrap-around index for ArrowUp/ArrowDown over a non-empty menu. */
export function moveMentionIndex(index, count, delta) {
  const total = Math.max(0, Math.trunc(Number(count) || 0))
  if (total === 0) return -1
  const current = Number.isFinite(Number(index)) ? Math.trunc(Number(index)) : 0
  const step = Number.isFinite(Number(delta)) ? Math.trunc(Number(delta)) : 0
  return (((current + step) % total) + total) % total
}

/**
 * Keyboard contract of the open menu.
 * Returns `{handled, action, index}`; only the keys the menu consumes are
 * handled, so Enter still sends the prompt while the menu is closed.
 */
export function mentionKeyAction(key, state) {
  const menu = state || {}
  const count = Math.max(0, Math.trunc(Number(menu.count) || 0))
  if (menu.open !== true || count === 0) return { handled: false, action: 'none', index: -1 }
  const raw = Number(menu.index)
  const index = Math.min(Math.max(0, Number.isFinite(raw) ? Math.trunc(raw) : 0), count - 1)
  if (key === 'Escape') return { handled: true, action: 'close', index }
  if (key === 'ArrowDown') return { handled: true, action: 'move', index: moveMentionIndex(index, count, 1) }
  if (key === 'ArrowUp') return { handled: true, action: 'move', index: moveMentionIndex(index, count, -1) }
  if (key === 'Enter' || key === 'Tab') return { handled: true, action: 'accept', index }
  return { handled: false, action: 'none', index }
}

/* --------------------------------------------------------------------- */
/* per-window menu state                                                */
/* --------------------------------------------------------------------- */

/** Default shape of the per-window mention state (all fields serialisable). */
export function normalizeMentionState(value) {
  const state = value && typeof value === 'object' ? value : {}
  return {
    open: state.open === true,
    start: Number(state.start) || 0,
    end: Number(state.end) || 0,
    query: asString(state.query),
    index: Number(state.index) || 0,
    path: asString(state.path),
    dismissed: asString(state.dismissed),
  }
}

/** Whether two menu states would render identically (avoids a store patch). */
export function sameMentionState(left, right) {
  if (left === right) return true
  if (!left || !right) return false
  const a = normalizeMentionState(left)
  const b = normalizeMentionState(right)
  return (
    a.open === b.open &&
    a.start === b.start &&
    a.end === b.end &&
    a.query === b.query &&
    a.index === b.index &&
    a.path === b.path &&
    a.dismissed === b.dismissed
  )
}

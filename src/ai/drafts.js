// Per-session composer drafts, persisted in localStorage.
//
// Wave 5 contract: the composer keeps one draft per session; while no session is
// bound the window's folder path is the fallback key. Only the typed text, the
// reference chips and the queue/steer preference are stored — the rest of the
// composer lives on the window object and never comes back from storage.
//
// Storage is a best-effort cache, not a source of truth. Quota errors, a
// disabled/private localStorage or corrupt JSON must leave the composer fully
// usable, so every access is wrapped and failures stay silent.
import { baseName } from '../core/paths.js'
import { aiOfWindow } from '../windows/window-ai.js'

export const DRAFT_STORAGE_PREFIX = 'dsh-file-manager.ai-draft.'
export const DRAFT_VERSION = 1
/** Hard cap so stale sessions cannot fill the origin's quota forever. */
export const MAX_DRAFTS = 100
/** Prune cadence in writes: scanning every keystroke would synchronously walk all keys. */
const PRUNE_EVERY = 20

/**
 * Reference chips restored from storage: drop entries without a path, dedupe by
 * path (case-insensitive, Windows semantics, matching references.js) and keep
 * the original order so a restored chip row looks like the one that was saved.
 */
export function normalizeReferences(list) {
  if (!Array.isArray(list)) return []
  const seen = new Set()
  const next = []
  for (const item of list) {
    const path = String((item && item.path) || '').trim()
    if (!path) continue
    const identity = path.toLowerCase()
    if (seen.has(identity)) continue
    seen.add(identity)
    const name = String((item && item.name) || '').trim() || baseName(path)
    next.push({ path, name })
  }
  return next
}

/**
 * localStorage key for a draft. The session id wins; the folder path is only the
 * fallback for a window that has no session bound yet.
 */
export function draftKey(input) {
  const options = input || {}
  const sessionId =
    options.sessionId === undefined || options.sessionId === null ? '' : String(options.sessionId).trim()
  if (sessionId) return DRAFT_STORAGE_PREFIX + 'session:' + sessionId
  const folderPath =
    options.folderPath === undefined || options.folderPath === null ? '' : String(options.folderPath).trim()
  if (!folderPath) return ''
  return DRAFT_STORAGE_PREFIX + 'folder:' + folderPath
}

/** The key the composer currently writes for `win`. */
export function windowDraftKey(win) {
  const ai = (win && aiOfWindow(win)) || {}
  return draftKey({ sessionId: ai.sessionId, folderPath: win && win.path })
}

/** Plain draft data for a window, with per-call overrides (e.g. the text being sent). */
export function draftSnapshot(win, overrides) {
  const options = overrides || {}
  const ai = (win && aiOfWindow(win)) || {}
  const rawText = options.text !== undefined ? options.text : win ? win.input : ''
  const autoRef = String((win && win.composer && win.composer.autoFolderRef) || ai.autoFolderRef || '').trim()
  let rawRefs = options.references !== undefined ? options.references : ai.references
  if (options.references === undefined && autoRef && Array.isArray(rawRefs)) {
    const autoIdentity = autoRef.toLowerCase()
    rawRefs = rawRefs.filter(
      (item) =>
        item &&
        String(item.path || '')
          .trim()
          .toLowerCase() !== autoIdentity,
    )
  }
  const sendMode = options.sendMode !== undefined ? options.sendMode : ai.sendMode
  return {
    text: String(rawText === undefined || rawText === null ? '' : rawText),
    references: normalizeReferences(rawRefs),
    sendMode: sendMode === 'steer' ? 'steer' : 'queue',
  }
}

/** Validate one stored/decoded draft; null means "not a draft, ignore". */
export function normalizeDraft(value) {
  if (!value || typeof value !== 'object') return null
  return draftSnapshot(null, {
    text: value.text,
    references: value.references,
    sendMode: value.sendMode,
  })
}

/** A draft with no text and no references is not worth a localStorage entry. */
export function isBlankDraft(draft) {
  if (!draft) return true
  return !String(draft.text || '').trim() && normalizeReferences(draft.references).length === 0
}

/**
 * Is `saved` still the draft that was sent as `sent`?
 *
 * Text is compared trimmed (the wire prompt is trimmed) and references as a set
 * of paths, so a draft the user edited while the prompt was in flight does not
 * match and must be kept instead of cleared.
 */
export function sameDraft(saved, sent) {
  const left = normalizeDraft(saved)
  const right = normalizeDraft(sent)
  if (!left || !right) return false
  if (left.text.trim() !== right.text.trim()) return false
  if (left.references.length !== right.references.length) return false
  const paths = new Set(left.references.map((item) => item.path.toLowerCase()))
  return right.references.every((item) => paths.has(item.path.toLowerCase()))
}

/**
 * Draft store. `options.storage` exists for tests (pass `null` to disable);
 * otherwise the browser's localStorage is used when it is reachable.
 */
export function createDrafts(options) {
  const config = options || {}
  const maxEntries = Number(config.maxEntries) > 0 ? Math.floor(Number(config.maxEntries)) : MAX_DRAFTS

  function resolveStorage(input) {
    if (Object.prototype.hasOwnProperty.call(input, 'storage')) return input.storage || null
    try {
      return globalThis.localStorage || null
    } catch (error) {
      return null
    }
  }

  const storage = resolveStorage(config)
  let writes = 0

  function readRaw(key) {
    if (!storage || !key) return ''
    try {
      const raw = storage.getItem(key)
      return raw === undefined || raw === null ? '' : String(raw)
    } catch (error) {
      return ''
    }
  }

  function load(key) {
    const raw = readRaw(key)
    if (!raw) return null
    try {
      const parsed = JSON.parse(raw)
      if (!parsed || typeof parsed !== 'object') return null
      if (parsed.version !== undefined && Number(parsed.version) !== DRAFT_VERSION) return null
      const draft = normalizeDraft(parsed)
      return draft && !isBlankDraft(draft) ? draft : null
    } catch (error) {
      return null
    }
  }

  function clear(key) {
    if (!storage || !key) return false
    try {
      storage.removeItem(key)
      return true
    } catch (error) {
      return false
    }
  }

  function save(key, draft) {
    if (!key) return false
    const normalized = normalizeDraft(draft)
    if (!normalized) return false
    if (isBlankDraft(normalized)) return clear(key)
    if (!storage) return false
    try {
      storage.setItem(
        key,
        JSON.stringify({
          version: DRAFT_VERSION,
          text: normalized.text,
          references: normalized.references,
          sendMode: normalized.sendMode,
          updatedAt: Date.now(),
        }),
      )
    } catch (error) {
      return false
    }
    writes += 1
    if (writes % PRUNE_EVERY === 0) prune()
    return true
  }

  function prune() {
    if (!storage) return 0
    // Every storage access is best-effort: a hostile/disabled localStorage can
    // throw from the `length` or `key` getters too, and prune must never escape
    // to a caller that is only trying to keep the cache under its cap.
    try {
      if (typeof storage.length !== 'number' || typeof storage.key !== 'function') return 0
      const entries = []
      for (let index = 0; index < storage.length; index += 1) {
        const key = storage.key(index)
        if (!key || !String(key).startsWith(DRAFT_STORAGE_PREFIX)) continue
        const raw = storage.getItem(key)
        let updatedAt = 0
        try {
          const parsed = raw ? JSON.parse(raw) : null
          updatedAt = Number(parsed && parsed.updatedAt) || 0
        } catch (error) {
          /* A corrupt entry is the oldest possible: let it be pruned first. */
        }
        entries.push({ key: String(key), updatedAt })
      }
      if (entries.length <= maxEntries) return 0
      entries.sort((a, b) => a.updatedAt - b.updatedAt)
      let removed = 0
      for (const entry of entries.slice(0, entries.length - maxEntries)) {
        storage.removeItem(entry.key)
        removed += 1
      }
      return removed
    } catch (error) {
      return 0
    }
  }

  return {
    get enabled() {
      return Boolean(storage)
    },
    save,
    load,
    clear,
    prune,
  }
}

// Per-session composer drafts, persisted in localStorage.
//
// Persistence contract:
// - Bound sessions persist under `session:<sessionId>`.
// - Explicit "+" new-session drafts inside a registered workspace persist under
//   `new-session:<normalizedWorkspacePath>` (workspace-root scoped).
// - Cold-start / session-less plain folders never persist to localStorage;
//   their text, manual reference chips and attachments live in window memory
//   until sent, adopted by an attached session, or cleared on window close.
//
// Storage is a best-effort cache, not a source of truth. Quota errors, a
// disabled/private localStorage or corrupt JSON must leave the composer fully
// usable, so every access is wrapped and failures stay silent.
import { baseName } from '../core/paths.js'
import { aiOfWindow } from '../windows/window-ai.js'

export const DRAFT_STORAGE_PREFIX = 'dsh-file-manager.ai-draft.'
export const SESSION_DRAFT_PREFIX = DRAFT_STORAGE_PREFIX + 'session:'
export const NEW_SESSION_DRAFT_PREFIX = DRAFT_STORAGE_PREFIX + 'new-session:'
export const LEGACY_FOLDER_DRAFT_PREFIX = DRAFT_STORAGE_PREFIX + 'folder:'
export const DRAFT_VERSION = 1
/** Hard cap so stale sessions cannot fill the origin's quota forever. */
export const MAX_DRAFTS = 100
/** Prune cadence in writes: scanning every keystroke would synchronously walk all keys. */
const PRUNE_EVERY = 20

function normalizeWorkspaceDraftPath(value) {
  if (value === undefined || value === null) return ''
  return String(value)
    .trim()
    .replace(/[\\/]+/g, '\\')
    .replace(/\\+$/, '')
    .toLowerCase()
}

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
 * Merge carried-over manual reference chips onto a target session's existing
 * reference list, preserving order and deduping case-insensitively.
 */
export function mergeDraftReferences(baseList, extraList) {
  const base = Array.isArray(baseList) ? baseList : []
  const extra = Array.isArray(extraList) ? extraList : []
  if (base.length === 0 && extra.length === 0) return []
  return normalizeReferences(base.concat(extra))
}

/**
 * localStorage key for a draft.
 * - A non-empty `sessionId` always wins (`session:<id>`).
 * - Explicit `+` new-session mode (`newSession: true`) uses `new-session:<workspacePath>`.
 * - Plain session-less / cold-start folders return `''` (never persisted).
 */
export function draftKey(input) {
  const options = input || {}
  const sessionId =
    options.sessionId === undefined || options.sessionId === null ? '' : String(options.sessionId).trim()
  if (sessionId) return SESSION_DRAFT_PREFIX + sessionId
  const isNewSession = options.newSession === true || options.newSessionMode === true
  if (!isNewSession) return ''
  const rawWorkspace =
    options.workspacePath !== undefined && options.workspacePath !== null ? options.workspacePath : options.folderPath
  const workspacePath = normalizeWorkspaceDraftPath(rawWorkspace)
  if (!workspacePath) return ''
  return NEW_SESSION_DRAFT_PREFIX + workspacePath
}

/** The key the composer currently writes for `win` (empty when not persistable). */
export function windowDraftKey(win, options) {
  if (!win) return ''
  const opts = options || {}
  const ai = aiOfWindow(win) || {}
  const isNewSession = opts.newSession === true || opts.newSessionMode === true || win.newSessionMode === true
  const rawSessionId = opts.sessionId !== undefined ? opts.sessionId : isNewSession ? '' : ai.sessionId
  const sessionId = rawSessionId === undefined || rawSessionId === null ? '' : String(rawSessionId).trim()
  if (sessionId) return draftKey({ sessionId })
  if (!isNewSession) return ''
  const workspacePath =
    opts.workspacePath !== undefined ? opts.workspacePath : win.workspacePath || ai.workspacePath || win.path
  return draftKey({ newSession: true, workspacePath })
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

  /** Remove legacy `dsh-file-manager.ai-draft.folder:*` entries left by older builds. */
  function clearLegacyFolderDrafts() {
    if (!storage) return 0
    try {
      if (typeof storage.length !== 'number' || typeof storage.key !== 'function') return 0
      const staleKeys = []
      for (let index = 0; index < storage.length; index += 1) {
        const key = storage.key(index)
        if (key && String(key).startsWith(LEGACY_FOLDER_DRAFT_PREFIX)) {
          staleKeys.push(String(key))
        }
      }
      let removed = 0
      for (const key of staleKeys) {
        storage.removeItem(key)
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
    clearLegacyFolderDrafts,
  }
}

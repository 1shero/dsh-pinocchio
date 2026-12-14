// Composer input state and sending a prompt; creating or resuming the session.
//
// Sending is optimistic: the pending-row shape and its reconciliation rules
// live in `./pending.js`; this module owns the RPC and composer state machines.
import { guard, guardAsync } from '../core/errors.js'
import { baseName, isRootPath, samePath } from '../core/paths.js'
import { HELD_BLOB_ENDPOINT } from '../files/external-drop.js'
import { referenceMention } from './references.js'
import { createWorkspaceQueues } from './send-queue.js'
import { createDrafts, draftKey, draftSnapshot, isBlankDraft, mergeDraftReferences, sameDraft } from './drafts.js'
import {
  MENTION_MENU_LIMIT,
  insertMention,
  insertMentionDir,
  joinMentionDir,
  mentionCandidates,
  mentionKeyAction,
  mentionTokenAt,
  normalizeMentionEntries,
  normalizeMentionState,
  relativeMentionDir,
  sameMentionState,
  sortMentionEntries,
  splitMentionQuery,
} from './mentions.js'
import { describeAttachmentError, markAttachmentError, markUploadedErrors } from './attachments.js'
import { createComposerAttachments } from './composer-attachments.js'
import {
  SLASH_MENU_LIMIT,
  SLASH_RETRY_MS,
  commandLineAt,
  consumeSlashSpan,
  createSlashAdapter,
  insertSlash,
  normalizeSlashState,
  sameSlashState,
  slashAcceptPlan,
  slashCandidates,
  slashKeyAction,
  slashTokenAt,
} from './commands.js'
import { createPendingEntry, settlePendingEntries } from './pending.js'
import { aiOfWindow } from '../windows/window-ai.js'

/** Command name of one admitted line, for diagnostics only (never the user text). */
function commandNameOf(line) {
  const match = /^\/([a-z][a-z0-9_-]*)/u.exec(String(line || ''))
  return match ? match[1] : ''
}

/**
 * Queue while idle, and queue or steer while a turn is running.
 * `steer` is only meaningful on a running turn; sending it on an idle session
 * would change the Host's admission path for no reason.
 */
export function resolvePromptMode(input) {
  const busy = Boolean(input && input.busy)
  const preferred = input && input.preferred === 'steer' ? 'steer' : 'queue'
  return busy && preferred === 'steer' ? 'steer' : 'queue'
}

/**
 * Narrow queue-action adapter.
 *
 * The Host bridge exposes `sessionUpdateQueue`, which forwards to the real
 * `session/updateQueue` service (`QueueAction`: remove | steer). `hasHostAction`
 * is either a boolean or a live predicate: app.js assembles the composer before
 * the boot capability probe returns, so it passes a predicate and the adapter
 * re-checks it on every action. An unavailable bridge reports `blocked` and
 * never calls a made-up endpoint.
 *
 * A call counts as success only when the Host acknowledges it with
 * `accepted: true`. Empty/rejected replies stay explicit failures.
 */
export function createQueueActionAdapter(options) {
  const config = options || {}
  const hasHostAction = () => {
    const value = config.hasHostAction
    if (typeof value === 'function') {
      try {
        return value() === true
      } catch {
        return false
      }
    }
    return value === true
  }
  const supported = () => hasHostAction() && typeof config.rpc === 'function'
  const blocked = (action) => ({
    ok: false,
    supported: false,
    blocked: true,
    action,
    reason: 'host-action-unavailable',
  })
  async function run(action, target) {
    if (!supported()) return blocked(action)
    const sessionId = target && target.sessionId
    const itemId = target && target.itemId
    if (!sessionId || !itemId) {
      return {
        ok: false,
        supported: true,
        blocked: false,
        action,
        reason: 'missing-target',
        error: '缺少会话或队列消息 id',
      }
    }
    let actionPayload
    if (action === 'withdraw') {
      actionPayload = { kind: 'remove' }
    } else if (action === 'edit') {
      const text = typeof (target && target.text) === 'string' ? target.text : ''
      if (!text.trim()) {
        return {
          ok: false,
          supported: true,
          blocked: false,
          action,
          reason: 'empty-text',
          error: '排队消息内容不能为空',
        }
      }
      actionPayload = { kind: 'edit', content: [{ type: 'text', text }] }
    } else {
      actionPayload = { kind: 'steer' }
    }
    try {
      const value = await config.rpc('sessionUpdateQueue', {
        sessionId,
        itemId,
        action: actionPayload,
      })
      if (value && value.ok === false) {
        return {
          ok: false,
          supported: true,
          blocked: value.blocked === true,
          action,
          reason: value.reason || (value.blocked === true ? 'host-action-unavailable' : 'host-rejected'),
          error: String(value.error || value.reason || 'Host 拒绝了队列操作'),
        }
      }
      if (!value || value.accepted !== true) {
        // No acknowledgement means no mutation: never report success.
        return {
          ok: false,
          supported: true,
          blocked: false,
          action,
          reason: 'host-not-acknowledged',
          error: 'Host 未确认队列操作',
        }
      }
      return { ok: true, supported: true, blocked: false, action, accepted: true }
    } catch (error) {
      return {
        ok: false,
        supported: true,
        blocked: false,
        action,
        error: String((error && error.message) || error),
      }
    }
  }
  return {
    get supported() {
      return supported()
    },
    withdraw: (target) => run('withdraw', target),
    sendNow: (target) => run('sendNow', target),
    edit: (target) => run('edit', target),
  }
}

export function createComposer(deps) {
  const getState = deps.getState
  const rpc = deps.rpc
  const windowById = deps.windowById
  const patchWindow = deps.patchWindow
  const patchWindowAi = deps.patchWindowAi
  const createConversation = deps.createConversation
  const polling = deps.polling
  const loadSessions = deps.loadSessions
  const loadWorkspaces = deps.loadWorkspaces
  const aiOptions = deps.aiOptions
  const ensureWorkspaceFor = deps.ensureWorkspaceFor
  const setTip = deps.setTip
  const describeError = deps.describeError
  const debugLog = deps.debugLog
  const newRequestId = deps.newRequestId
  // `queueAction` is a capability, not a protocol: false (or a predicate that
  // yields false) means the Host bridge has no real queue action, so the
  // adapter reports blocked instead of faking success.
  const queueActions = createQueueActionAdapter({
    hasHostAction: deps.queueAction,
    rpc,
  })
  // `/` skills and slash commands are two separate Host capabilities: skills
  // are listed for one Session, commands are listed and executed for its
  // Agent. Both arrive through live predicates for the same reason queueAction
  // is one: an older Host half must report blocked, never a made-up RPC.
  const slashActions = createSlashAdapter({
    skills: deps.slashSkills,
    commands: deps.slashCommands,
    rpc,
  })
  // One in-flight catalog fetch per window+session; a later keystroke joins it
  // instead of starting a second RPC.
  const slashRequests = new Map()
  // app.js shares one instance with session-actions so saves and restores see
  // the same storage; a stand-alone composer still works from localStorage.
  const drafts = deps.drafts || createDrafts()
  // Canonical state/queue wiring. The composer is WINDOW-level: input, chips and
  // menus live on the window record; the session view belongs to the AI unit.
  // A standalone composition (unit tests) falls back to a single-window adapter
  // that resolves the unit to the window's own AI view.
  function localRuntimeFallback() {
    const localUnit = (win) => ({
      id: win.id,
      sessionId: aiOfWindow(win) && aiOfWindow(win).sessionId ? String(aiOfWindow(win).sessionId) : '',
      ai: aiOfWindow(win) || {},
      path: win.path,
      folderPath: win.path,
    })
    return {
      unitForSession: () => null,
      ensureUnitForSession: (winId) => {
        const win = windowById(winId)
        return win ? { unit: localUnit(win), created: false, rebound: false } : null
      },
      activeUnitOf: (winId) => {
        const win = windowById(winId)
        return win ? localUnit(win) : null
      },
      activeSessionOf: () => '',
      setActiveSession: () => false,
      setUnitSessionView: (unitId, sessionId, ai) => patchWindowAi(unitId, Object.assign({}, ai || {}, { sessionId })),
      patchAiUnit: (unitId, patch) => patchWindowAi(unitId, patch),
      unitsOfWindow: (winId) => {
        const win = windowById(winId)
        return win && aiOfWindow(win) ? [localUnit(win)] : []
      },
      stateWindow: () => null,
    }
  }
  const runtime = deps.runtime || localRuntimeFallback()
  const queues = deps.queues || createWorkspaceQueues()
  if (!deps.queues) queues.setRunner((key, entry) => runQueuedSend(key, entry))
  const workspaceKeyOf = typeof deps.workspaceKeyOf === 'function' ? deps.workspaceKeyOf : () => ''
  const targetSessionOf =
    typeof deps.targetSession === 'function'
      ? deps.targetSession
      : (winId) => {
          const win = windowById(winId)
          return win && aiOfWindow(win) && aiOfWindow(win).sessionId ? String(aiOfWindow(win).sessionId) : ''
        }
  const ensurePanel = typeof deps.ensurePanel === 'function' ? deps.ensurePanel : () => undefined
  const onSidechatPromptSent = typeof deps.onSidechatPromptSent === 'function' ? deps.onSidechatPromptSent : null
  const draftKeyForWindow = typeof deps.draftKeyForWindow === 'function' ? deps.draftKeyForWindow : null
  // The `@` menu offers entries of the window's current folder and drills into
  // subdirectories on Tab / chevron click using cached or on-demand `list` RPCs.
  const entriesFor = typeof deps.entriesFor === 'function' ? deps.entriesFor : () => []
  const cachedDirEntriesFor = typeof deps.cachedDirEntriesFor === 'function' ? deps.cachedDirEntriesFor : null
  const MENTION_DIR_CACHE_TTL_MS = 15000
  const mentionDirCache = new Map()
  const mentionDirRequests = new Map()
  const mentionDrillContext = new Map()
  // Attachment picking, local state and the deferred Host upload live in
  // `composer-attachments.js`; this composer keeps the send/queue/draft
  // orchestration and delegates every attachment-state read or write. The Host
  // capability stays a live predicate for the same reason as queue actions:
  // the composer is built before boot()'s `info` probe returns.
  const composerAttachments = createComposerAttachments({
    rpc,
    windowById,
    aiOfWindow,
    patchWindowAi,
    setTip,
    describeError,
    attachmentInfo: deps.attachmentInfo,
    streamUpload: deps.streamUpload === true,
    uploadSessionStream: deps.uploadSessionStream,
    fetchImpl: deps.fetchImpl,
  })
  const onHeldChanged = typeof deps.onHeldChanged === 'function' ? deps.onHeldChanged : null
  const fetchImpl = typeof deps.fetchImpl === 'function' ? deps.fetchImpl : typeof fetch === 'function' ? fetch : null
  const uploadHeldBlob =
    typeof deps.uploadHeldBlob === 'function'
      ? deps.uploadHeldBlob
      : fetchImpl
        ? async ({ body, name, mediaType, kind }) => {
            const qs = new URLSearchParams({
              name: String(name || '附件'),
              kind: kind === 'image' ? 'image' : 'file',
            })
            if (mediaType) qs.set('mediaType', String(mediaType))
            const res = await fetchImpl(`${HELD_BLOB_ENDPOINT}?${qs.toString()}`, {
              method: 'POST',
              headers: { 'content-type': 'application/octet-stream' },
              body,
            })
            const json = await res.json().catch(() => null)
            if (!res.ok || !json || json.ok === false) {
              throw new Error((json && json.error) || `附件写入失败 (${res.status})`)
            }
            return json.value
          }
        : null
  const inFlightAttachmentIds = new Set()
  const sessionCreateInflight = new Map()
  const submitLocks = new Set()
  const heldOpLocks = new Set()
  const sendingHeldIds = new Set()
  const heldSendChains = new Map()

  function liveUnitOf(unitId, winId) {
    if (unitId) {
      if (runtime && typeof runtime.unitOf === 'function') {
        const found = runtime.unitOf(unitId)
        if (found && found.unit) return found.unit
      }
      const byUnit = windowById(unitId)
      if (byUnit) return byUnit
    }
    return winId ? windowById(winId) : null
  }

  function unitMatchesSession(unitId, expectedSid) {
    const live = liveUnitOf(unitId)
    if (!live || !aiOfWindow(live)) return false
    const curSid = String(aiOfWindow(live).sessionId || live.sessionId || '')
    return Boolean(expectedSid) && curSid === String(expectedSid)
  }

  /* ------------------------------------------------------------------- */
  /* `@` path mentions                                                     */
  /* ------------------------------------------------------------------- */

  /**
   * One complete per-window mention menu state.
   *
   * Every write goes through here so a field added to the shape (normalized by
   * mentions.js) cannot stay uninitialised at one call site. `span` supplies the
   * token fields, `changes` the fields this transition overrides, and `path` is
   * always the folder the menu belongs to.
   */
  function mentionMenuState(win, span, changes) {
    const next = changes || {}
    return {
      open: next.open === true,
      start: span.start,
      end: span.end,
      query: next.query === undefined ? span.query : next.query,
      index: next.index === undefined ? 0 : next.index,
      path: String(win.path || ''),
      dismissed: next.dismissed === undefined ? '' : next.dismissed,
    }
  }

  function setMentionState(id, value, force = false) {
    const win = windowById(id)
    if (!win || !aiOfWindow(win)) return null
    const state = normalizeMentionState(value)
    if (!force && sameMentionState(aiOfWindow(win).mentions, state)) return state
    patchWindowAi(id, { mentions: state })
    return state
  }

  function cachedMentionDirEntries(dirPath) {
    const target = String(dirPath || '').trim()
    if (!target) return null
    const key = target.toLowerCase()
    const cached = mentionDirCache.get(key)
    if (cached && Date.now() - cached.ts < MENTION_DIR_CACHE_TTL_MS) {
      return cached.entries
    }
    if (cachedDirEntriesFor) {
      const external = cachedDirEntriesFor(target)
      if (Array.isArray(external)) return sortMentionEntries(external)
    }
    return null
  }

  function fetchMentionDir(id, dirPath, winPath) {
    const target = String(dirPath || '').trim()
    if (!target || typeof rpc !== 'function') return null
    const key = target.toLowerCase()
    if (mentionDirRequests.has(key)) return mentionDirRequests.get(key)
    const pending = Promise.resolve(rpc('list', { path: target }))
      .then((res) => {
        const list = res && Array.isArray(res.entries) ? sortMentionEntries(res.entries) : []
        mentionDirCache.set(key, { entries: list, ts: Date.now() })
        return list
      })
      .catch(() => {
        mentionDirCache.set(key, { entries: [], ts: Date.now(), error: true })
        return []
      })
      .finally(() => {
        mentionDirRequests.delete(key)
        const latest = windowById(id)
        if (!latest || !aiOfWindow(latest) || !samePath(latest.path, winPath)) return
        const st = aiOfWindow(latest).mentions ? normalizeMentionState(aiOfWindow(latest).mentions) : null
        if (!st || !st.open) return
        syncMentions(id, st.end, true)
      })
    mentionDirRequests.set(key, pending)
    return pending
  }

  function resolveMentionScope(id, win, token, allowFetch) {
    const drill = mentionDrillContext.get(id)
    if (drill) {
      if (drill.start === token.start && samePath(drill.rootPath, win.path)) {
        const split = splitMentionQuery(token.query)
        const targetDir =
          split.dirSegments.length > 0 ? joinMentionDir(drill.dirPath, split.dirSegments) : drill.dirPath
        const dirLabel = split.dirSegments.length > 0 ? drill.relLabel + '/' + split.dirPrefix : drill.relLabel + '/'
        const leafQuery = split.dirSegments.length > 0 ? split.leafQuery : token.query
        if (targetDir) {
          const entries = cachedMentionDirEntries(targetDir)
          let loading = mentionDirRequests.has(targetDir.toLowerCase())
          if (entries === null && allowFetch && fetchMentionDir(id, targetDir, win.path)) {
            loading = true
          }
          return {
            mode: 'dir',
            dirPath: targetDir,
            dirLabel,
            leafQuery,
            entries: entries || [],
            loading,
          }
        }
      } else {
        mentionDrillContext.delete(id)
      }
    }
    const split = splitMentionQuery(token.query)
    if (split.dirSegments.length > 0 && win.path) {
      const targetDir = joinMentionDir(win.path, split.dirSegments)
      if (targetDir) {
        const key = targetDir.toLowerCase()
        const entries = cachedMentionDirEntries(targetDir)
        let loading = mentionDirRequests.has(key)
        let firstSegIsDir = false
        if (entries === null && !loading) {
          const firstLower = split.dirSegments[0].toLowerCase()
          let rawRootEntries = entriesFor(id, '')
          if ((!Array.isArray(rawRootEntries) || rawRootEntries.length === 0) && win.kind === 'sidechat') {
            rawRootEntries = cachedMentionDirEntries(win.path) || []
          }
          const rootEntries = normalizeMentionEntries(rawRootEntries)
          firstSegIsDir = rootEntries.some((entry) => entry.dir && entry.name.toLowerCase() === firstLower)
          if (!firstSegIsDir && win.kind === 'sidechat' && cachedMentionDirEntries(win.path) === null && allowFetch) {
            fetchMentionDir(id, win.path, win.path)
          }
        }
        if (entries !== null || loading || firstSegIsDir) {
          if (entries === null && allowFetch && fetchMentionDir(id, targetDir, win.path)) {
            loading = true
          }
          return {
            mode: 'dir',
            dirPath: targetDir,
            dirLabel: split.dirPrefix,
            leafQuery: split.leafQuery,
            entries: entries || [],
            loading,
          }
        }
      }
    }
    let rootEntries = entriesFor(id, token.query)
    if (win.kind === 'sidechat' && win.path && (!Array.isArray(rootEntries) || rootEntries.length === 0)) {
      const cached = cachedMentionDirEntries(win.path)
      if (cached !== null) {
        rootEntries = cached
      } else {
        const key = String(win.path).trim().toLowerCase()
        let loading = mentionDirRequests.has(key)
        if (allowFetch && fetchMentionDir(id, win.path, win.path)) {
          loading = true
        }
        return {
          mode: 'dir',
          dirPath: String(win.path || ''),
          dirLabel: '',
          leafQuery: token.query,
          entries: [],
          loading,
        }
      }
    }
    return {
      mode: 'root',
      dirPath: String(win.path || ''),
      dirLabel: '',
      leafQuery: token.query,
      entries: rootEntries,
      loading: false,
    }
  }

  /**
   * Recompute the menu from the caret position. Keeps the highlighted row when
   * the same token is merely re-examined (selection events), resets it when the
   * query changes, and never opens on an empty candidate list (except while
   * browsing an entered subdirectory).
   */
  function syncMentions(id, caret, forcePatch = false) {
    const win = windowById(id)
    if (!win || !aiOfWindow(win)) return null
    const text = String(win.input || '')
    const token = mentionTokenAt(text, caret)
    const previous = aiOfWindow(win).mentions ? normalizeMentionState(aiOfWindow(win).mentions) : null
    if (!token) {
      mentionDrillContext.delete(id)
      // Leaving the token closes the menu; any Esc dismissal is obsolete now.
      if (previous && (previous.open || previous.dismissed)) {
        setMentionState(id, mentionMenuState(win, previous))
      }
      return null
    }
    if (previous && previous.dismissed && previous.dismissed === token.key) {
      if (previous.open) {
        setMentionState(id, mentionMenuState(win, token, { dismissed: token.key }))
      }
      return null
    }
    const scope = resolveMentionScope(id, win, token, true)
    const items = mentionCandidates(scope.entries, scope.leafQuery, { limit: MENTION_MENU_LIMIT })
    const keepOpenEmpty = scope.mode === 'dir' && (scope.loading || scope.leafQuery === '')
    if (items.length === 0 && !keepOpenEmpty) {
      // No empty menu: no files, no filter hit, or a trashed/unavailable folder.
      if (previous && previous.open) {
        setMentionState(id, mentionMenuState(win, token))
      }
      return null
    }
    const keepIndex = Boolean(
      previous &&
      previous.open === true &&
      previous.path === String(win.path || '') &&
      previous.start === token.start &&
      previous.query === token.query,
    )
    const index = keepIndex && items.length > 0 ? Math.min(Math.max(0, previous.index), items.length - 1) : 0
    return setMentionState(id, mentionMenuState(win, token, { open: true, index }), forcePatch)
  }

  /**
   * Render model for the menu, or null when there is nothing to show.
   * It revalidates the token and re-filters the current entries so a session or
   * folder switch can never leave stale candidates on screen.
   */
  function mentionView(id) {
    const win = windowById(id)
    const state = win && aiOfWindow(win) ? normalizeMentionState(aiOfWindow(win).mentions) : null
    if (!state || state.open !== true) return null
    if (state.path !== String(win.path || '')) return null
    const token = mentionTokenAt(String(win.input || ''), state.end)
    if (!token || token.start !== state.start || token.query !== state.query) return null
    const scope = resolveMentionScope(id, win, token, false)
    const items = mentionCandidates(scope.entries, scope.leafQuery, { limit: MENTION_MENU_LIMIT })
    const keepOpenEmpty = scope.mode === 'dir' && (scope.loading || scope.leafQuery === '')
    if (items.length === 0 && !keepOpenEmpty) return null
    const index = items.length > 0 ? Math.min(Math.max(0, state.index), items.length - 1) : 0
    return {
      open: true,
      query: state.query,
      start: token.start,
      end: token.end,
      key: token.key,
      index,
      items,
      dirPath: scope.dirPath,
      dirLabel: scope.dirLabel,
      loading: scope.loading,
      emptyDir: scope.mode === 'dir' && !scope.loading && items.length === 0,
    }
  }

  /** Caret movement (typing or clicking): re-parse the token under the caret. */
  function mentionCaret(id, caret) {
    return syncMentions(id, caret)
  }

  /** Close without dismissing: blurring the input and coming back may reopen. */
  function mentionClose(id) {
    mentionDrillContext.delete(id)
    const win = windowById(id)
    if (!win || !aiOfWindow(win)) return undefined
    const previous = aiOfWindow(win).mentions
    if (!previous) return undefined
    setMentionState(id, mentionMenuState(win, previous))
    return undefined
  }

  /** Enter the selected directory candidate instead of finalizing `@"path"`. */
  function mentionDrill(id, index) {
    const view = mentionView(id)
    if (!view || view.items.length === 0) return null
    const win = windowById(id)
    if (!win || !aiOfWindow(win)) return null
    const choice = view.items[Math.min(Math.max(0, Number(index) || 0), view.items.length - 1)]
    if (!choice || choice.dir !== true) return null
    const relDir = relativeMentionDir(win.path, choice.path)
    const canInline = Boolean(relDir && !/[\s"]/.test(relDir))
    let nextText = String(win.input || '')
    let nextCaret = view.end
    let nextQuery = ''
    if (canInline) {
      mentionDrillContext.delete(id)
      const drilled = insertMentionDir(nextText, { start: view.start, end: view.end }, relDir)
      nextText = drilled.text
      nextCaret = drilled.caret
      nextQuery = drilled.query
    } else {
      mentionDrillContext.set(id, {
        start: view.start,
        rootPath: String(win.path || ''),
        dirPath: choice.path,
        relLabel: relDir || choice.name,
      })
      nextText = nextText.slice(0, view.start) + '@' + nextText.slice(view.end)
      nextCaret = view.start + 1
      nextQuery = ''
    }
    patchWindow(id, { input: nextText })
    saveDraft(id, { text: nextText })
    if (cachedMentionDirEntries(choice.path) === null) {
      fetchMentionDir(id, choice.path, win.path)
    }
    setMentionState(
      id,
      mentionMenuState(win, { start: view.start, end: nextCaret, query: nextQuery }, { open: true, index: 0 }),
      true,
    )
    return { handled: true, action: 'drill', caret: nextCaret, path: choice.path, text: nextText }
  }

  /** Step up one level when Backspace is pressed on `@` inside a space-named drill dir. */
  function mentionDrillUp(id, view) {
    const win = windowById(id)
    const drill = mentionDrillContext.get(id)
    if (!win || !drill) return null
    const rel = relativeMentionDir(win.path, drill.dirPath)
    const parts = rel ? rel.split('/').filter(Boolean) : []
    if (parts.length > 1) {
      const parentParts = parts.slice(0, -1)
      const parentPath = joinMentionDir(win.path, parentParts)
      const parentLabel = parentParts.join('/')
      if (parentPath) {
        mentionDrillContext.set(id, {
          start: drill.start,
          rootPath: drill.rootPath,
          dirPath: parentPath,
          relLabel: parentLabel,
        })
        if (cachedMentionDirEntries(parentPath) === null) {
          fetchMentionDir(id, parentPath, win.path)
        }
        syncMentions(id, view.end, true)
        return { handled: true, action: 'drill-up', caret: view.end }
      }
    }
    mentionDrillContext.delete(id)
    syncMentions(id, view.end, true)
    return { handled: true, action: 'drill-up', caret: view.end }
  }

  /** Insert the highlighted (or a clicked) candidate as `@"path"`. */
  function mentionAccept(id, index) {
    const view = mentionView(id)
    if (!view || view.items.length === 0) return null
    const win = windowById(id)
    if (!win) return null
    const choice = view.items[Math.min(Math.max(0, Number(index) || 0), view.items.length - 1)]
    if (!choice) return null
    mentionDrillContext.delete(id)
    const inserted = insertMention(String(win.input || ''), { start: view.start, end: view.end }, choice.path)
    patchWindow(id, { input: inserted.text })
    saveDraft(id, { text: inserted.text })
    setMentionState(id, mentionMenuState(win, { start: view.start, end: inserted.caret }, { query: '' }))
    // The caret is returned so the input can restore selection after re-render.
    return { handled: true, caret: inserted.caret, path: choice.path, text: inserted.text }
  }

  /**
   * Keyboard contract while the menu is open: Up/Down move, Enter inserts,
   * Tab drills into a directory or inserts a file, Esc closes. Returns
   * `{handled}`; unhandled keys reach the send binding, so a plain Enter still
   * sends the prompt. Accepting or drilling here never sends.
   */
  function mentionKeyDown(id, key) {
    const view = mentionView(id)
    if (!view) return { handled: false }
    const win = windowById(id)
    if (!win) return { handled: false }
    if (key === 'Escape') {
      mentionDrillContext.delete(id)
      setMentionState(id, mentionMenuState(win, view, { dismissed: view.key }))
      return { handled: true, action: 'close' }
    }
    if (key === 'Backspace' && view.query === '' && mentionDrillContext.has(id)) {
      const stepped = mentionDrillUp(id, view)
      if (stepped) return stepped
    }
    if (view.items.length === 0) {
      if (key === 'Tab') return { handled: true, action: 'none', caret: view.end }
      return { handled: false }
    }
    const action = mentionKeyAction(key, { open: true, count: view.items.length, index: view.index })
    if (!action.handled) return { handled: false }
    if (action.action === 'move') {
      setMentionState(id, mentionMenuState(win, view, { open: true, index: action.index }))
      return { handled: true, action: 'move', index: action.index }
    }
    if (action.action === 'close') {
      mentionDrillContext.delete(id)
      setMentionState(id, mentionMenuState(win, view, { dismissed: view.key }))
      return { handled: true, action: 'close' }
    }
    const choice = view.items[action.index]
    if (key === 'Tab' && choice && choice.dir === true) {
      const drilled = mentionDrill(id, action.index)
      if (drilled) return drilled
    }
    const accepted = mentionAccept(id, action.index)
    return { handled: true, action: 'accept', caret: accepted ? accepted.caret : null }
  }

  /* ------------------------------------------------------------------- */
  /* `/` skills and slash commands                                         */
  /*                                                                      */
  /* The palette lists the real Host catalogs (§ commands.js): skills for   */
  /* the Session and commands for its Agent. A skill pick inserts plain     */
  /* text the Host resolves on send; only an argument-free command runs     */
  /* through `commands.execute`. Nothing here sends a prompt, and a failed  */
  /* or cancelled command never touches the composer text.                 */
  /* ------------------------------------------------------------------- */

  function sessionIdOf(win) {
    return win && aiOfWindow(win) && aiOfWindow(win).sessionId ? String(aiOfWindow(win).sessionId) : ''
  }

  function slashCatalogOf(win) {
    const value = win && aiOfWindow(win) ? aiOfWindow(win).slashCatalog : null
    return value && typeof value === 'object' ? value : null
  }

  /**
   * True when a cached catalog may still change: a transport/agent failure is
   * retried, while an absent Host capability is not. A command-only outage
   * (Agent not resolvable yet) is transient exactly when the capability probe
   * says the service exists; its rows appear on the next successful fetch.
   */
  function slashCatalogTransient(catalog) {
    if (!catalog || typeof catalog !== 'object') return false
    if (String(catalog.error || '')) return true
    return catalog.commandsBlocked === true && slashActions.commandsEnabled
  }

  /** Cached catalog for this window's current session, or null when a fetch is due. */
  function slashCatalogFor(win) {
    const sessionId = sessionIdOf(win)
    if (!sessionId) return null
    const cached = slashCatalogOf(win)
    if (!cached || String(cached.sessionId || '') !== sessionId) return null
    // The composer is assembled before boot()'s info probe returns. A catalog
    // cached while no capability existed must not pin the palette as blocked
    // after the Host reports the services; the same applies when one comes back.
    const capabilities = cached.capabilities
    if (capabilities && typeof capabilities === 'object') {
      if (capabilities.skills !== slashActions.skillsEnabled) return null
      if (capabilities.commands !== slashActions.commandsEnabled) return null
    }
    if (cached.blocked === true) return cached
    if (!slashCatalogTransient(cached)) return cached
    // A transient failure keeps serving the rows it has, but a later keystroke
    // refreshes it instead of pinning an empty command list for the session.
    const at = Number(cached.at) || 0
    if (at && Date.now() - at < SLASH_RETRY_MS) return cached
    return null
  }

  /**
   * One complete per-window palette state.
   *
   * `menu` supplies the token span, the leading flag and the Session the palette
   * belongs to; `changes` overrides the transition-specific fields. Every write
   * goes through here so a field added to the shape (normalized by commands.js)
   * cannot stay uninitialised at one call site.
   */
  function slashMenuState(menu, changes) {
    const next = changes || {}
    return {
      open: next.open === true,
      start: menu.start,
      end: menu.end,
      query: menu.query,
      index: next.index === undefined ? 0 : next.index,
      leading: menu.leading === true,
      dismissed: next.dismissed === undefined ? '' : next.dismissed,
      sessionId: menu.sessionId,
    }
  }

  function setSlashState(id, value) {
    const win = windowById(id)
    if (!win || !aiOfWindow(win)) return null
    const state = normalizeSlashState(value)
    if (sameSlashState(aiOfWindow(win).slash, state)) return state
    patchWindowAi(id, { slash: state })
    return state
  }

  /** Close the palette; `dismissed` keeps the same token shut until the query changes. */
  function closeSlash(id, dismissed) {
    const win = windowById(id)
    if (!win || !aiOfWindow(win)) return undefined
    const previous = aiOfWindow(win).slash
    if (!previous) return undefined
    const state = normalizeSlashState(previous)
    if (state.open !== true && dismissed === undefined) return undefined
    setSlashState(
      id,
      slashMenuState(state, {
        dismissed: dismissed === undefined ? state.dismissed : dismissed,
      }),
    )
    return undefined
  }

  /**
   * Render model for the palette, or null when there is nothing to show.
   * Revalidates the token, the session and the catalog on every render, so a
   * session switch or navigation can never leave stale commands on screen.
   */
  function slashView(id) {
    const win = windowById(id)
    if (!win || !aiOfWindow(win)) return null
    const state = normalizeSlashState(aiOfWindow(win).slash)
    if (state.open !== true) return null
    const token = slashTokenAt(String(win.input || ''), state.end)
    if (!token || token.start !== state.start || token.query !== state.query) return null
    if (sessionIdOf(win) !== state.sessionId) return null
    const cached = slashCatalogOf(win)
    if (!cached || String(cached.sessionId || '') !== state.sessionId) return null
    if (cached.blocked === true || String(cached.error || '')) return null
    // A capability change (late info probe, plugin reload) invalidates rows the
    // pick path could no longer serve.
    const capabilities = cached.capabilities
    if (capabilities && typeof capabilities === 'object') {
      if (capabilities.skills !== slashActions.skillsEnabled) return null
      if (capabilities.commands !== slashActions.commandsEnabled) return null
    }
    const items = slashCandidates(cached, token, { limit: SLASH_MENU_LIMIT })
    if (items.length === 0) return null
    const index = Math.min(Math.max(0, state.index), items.length - 1)
    return {
      open: true,
      query: state.query,
      start: token.start,
      end: token.end,
      key: token.key,
      index,
      items,
      leading: token.leading,
      sessionId: state.sessionId,
    }
  }

  function slashRequestKey(id, sessionId) {
    return String(id) + '|' + String(sessionId)
  }

  /**
   * Fetch one window's catalog once (single-flight). A resolved catalog opens
   * the palette when its token is still under the last known caret; a blocked
   * or failed fetch only reports, never fabricates rows.
   */
  function requestSlashCatalog(id) {
    const win = windowById(id)
    if (!win || !aiOfWindow(win)) return null
    const sessionId = sessionIdOf(win)
    if (!sessionId) return null
    const key = slashRequestKey(id, sessionId)
    const flying = slashRequests.get(key)
    if (flying) return flying
    const promise = slashActions
      .catalog(sessionId)
      .then((result) => {
        slashRequests.delete(key)
        const now = windowById(id)
        // The window closed or moved to another session while the RPC ran.
        if (!now || !aiOfWindow(now) || sessionIdOf(now) !== sessionId) return result
        const cached = {
          sessionId,
          at: Date.now(),
          capabilities: {
            skills: slashActions.skillsEnabled,
            commands: slashActions.commandsEnabled,
          },
          skills: Array.isArray(result.skills) ? result.skills : [],
          commands: Array.isArray(result.commands) ? result.commands : [],
          blocked: result.blocked === true,
          skillsBlocked: result.skillsBlocked === true,
          commandsBlocked: result.commandsBlocked === true,
          reason: String(result.reason || ''),
          error: result.ok === true ? '' : String(result.error || ''),
        }
        patchWindowAi(id, { slashCatalog: cached })
        if (cached.blocked || cached.error) {
          if (aiOfWindow(now).slashNotified !== true) {
            patchWindowAi(id, { slashNotified: true })
            setTip(cached.error || '宿主没有开放技能或命令目录')
          }
          debugLog(cached.blocked ? 'slash-catalog-blocked' : 'slash-catalog-error', {
            reason: cached.reason || 'unknown',
            message: cached.error || null,
          })
          return result
        }
        const caret = Number(aiOfWindow(now).slashCaret)
        syncSlash(id, Number.isFinite(caret) && caret >= 0 ? caret : String(now.input || '').length)
        return result
      })
      .catch((error) => {
        slashRequests.delete(key)
        const now = windowById(id)
        if (now && aiOfWindow(now) && sessionIdOf(now) === sessionId) {
          patchWindowAi(id, {
            slashCatalog: {
              sessionId,
              at: Date.now(),
              capabilities: {
                skills: slashActions.skillsEnabled,
                commands: slashActions.commandsEnabled,
              },
              skills: [],
              commands: [],
              blocked: false,
              skillsBlocked: false,
              commandsBlocked: false,
              reason: 'rpc-failed',
              error: String((error && error.message) || error),
            },
          })
        }
        debugLog('slash-catalog-failed', { message: String((error && error.message) || error) })
        return {
          ok: false,
          blocked: false,
          reason: 'rpc-failed',
          skills: [],
          commands: [],
          error: String((error && error.message) || error),
        }
      })
    slashRequests.set(key, promise)
    return promise
  }

  /**
   * Recompute the palette from the caret: closes on a non-token, a dismissed
   * token, a blocked/empty catalog; opens (or keeps) the filtered list.
   */
  function syncSlash(id, caret) {
    const win = windowById(id)
    if (!win || !aiOfWindow(win)) return null
    const text = String(win.input || '')
    const token = slashTokenAt(text, caret)
    const previous = aiOfWindow(win).slash ? normalizeSlashState(aiOfWindow(win).slash) : null
    const sessionId = sessionIdOf(win)
    if (!token) {
      closeSlash(id, previous ? previous.dismissed : '')
      return null
    }
    if (!sessionId) {
      // The catalog is session-scoped: a fresh composer cannot list it. Say so
      // once instead of leaving a silent no-op on the first `/`.
      if (token.leading && aiOfWindow(win).slashNotified !== true) {
        patchWindowAi(id, { slashNotified: true })
        setTip('先发送一条消息创建会话，然后才能使用技能与命令')
      }
      closeSlash(id, '')
      return null
    }
    if (previous && previous.dismissed && previous.dismissed === token.key) {
      closeSlash(id, previous.dismissed)
      return null
    }
    const cached = slashCatalogFor(win)
    if (!cached) {
      // First `/` of the session (or a retry): fetch, the resolve re-syncs.
      requestSlashCatalog(id)
      return null
    }
    if (cached.blocked === true || String(cached.error || '')) {
      closeSlash(id, '')
      return null
    }
    const items = slashCandidates(cached, token, { limit: SLASH_MENU_LIMIT })
    if (items.length === 0) {
      closeSlash(id, '')
      return null
    }
    const keepIndex = Boolean(
      previous &&
      previous.open === true &&
      previous.sessionId === sessionId &&
      previous.start === token.start &&
      previous.query === token.query,
    )
    const index = keepIndex ? Math.min(Math.max(0, previous.index), items.length - 1) : 0
    return setSlashState(
      id,
      slashMenuState(
        {
          start: token.start,
          end: token.end,
          query: token.query,
          leading: token.leading,
          sessionId,
        },
        { open: true, index },
      ),
    )
  }

  /** Caret movement (typing or clicking): re-parse the token under the caret. */
  function slashCaret(id, caret) {
    const win = windowById(id)
    if (!win || !aiOfWindow(win)) return null
    const position = Number(caret)
    if (Number.isFinite(position)) patchWindowAi(id, { slashCaret: Math.max(0, Math.trunc(position)) })
    return syncSlash(id, Number.isFinite(position) ? Math.max(0, Math.trunc(position)) : undefined)
  }

  /** Close without dismissing: blurring the input and coming back may reopen. */
  function slashClose(id) {
    return closeSlash(id)
  }

  /**
   * Run one command line through the real Host registry.
   *
   * The composer text is consumed ONLY after the Host admitted the command AND
   * its handler returned success, and only while the text is still the exact
   * snapshot and the same session/invocation is current. A failure, a block,
   * an error result, a session switch or a newer invocation leaves the text
   * untouched and never sends a prompt.
   */
  function executeSlash(id, line, span, snapshot) {
    const win = windowById(id)
    if (!win || !aiOfWindow(win)) return Promise.resolve({ ok: false, reason: 'no-window' })
    const sessionId = sessionIdOf(win)
    if (!sessionId) return Promise.resolve({ ok: false, reason: 'no-session' })
    const seq = (Number(aiOfWindow(win).slashSeq) || 0) + 1
    patchWindowAi(id, { slashSeq: seq, slashPending: line })
    return slashActions
      .execute(sessionId, line)
      .then((result) => {
        const now = windowById(id)
        if (!now || !aiOfWindow(now)) return result
        // Stale attempt: the session or the invocation changed while it ran.
        if (sessionIdOf(now) !== sessionId || Number(aiOfWindow(now).slashSeq) !== seq) {
          return Object.assign({}, result, { cancelled: true })
        }
        patchWindowAi(id, { slashPending: '' })
        if (!result || result.ok !== true) {
          if (result && result.blocked) setTip(result.error || '宿主没有开放命令执行')
          else if (result && result.error) setTip(result.error)
          debugLog('slash-execute-failed', {
            command: commandNameOf(line),
            reason: (result && result.reason) || 'host-rejected',
          })
          return result
        }
        if (result.result.kind !== 'success') {
          // A settled handler error keeps the draft exactly as typed.
          setTip(result.result.text || '/' + result.name + ' 执行失败')
          debugLog('slash-execute-error', { command: result.name })
          return result
        }
        if (String(now.input || '') !== snapshot) return result
        const next = consumeSlashSpan(String(now.input || ''), span)
        patchWindow(id, { input: next.text })
        patchWindowAi(id, { slashCaret: next.caret })
        saveDraft(id, { text: next.text })
        debugLog('slash-executed', { command: result.name })
        return result
      })
      .catch((error) => {
        const now = windowById(id)
        if (now && aiOfWindow(now)) patchWindowAi(id, { slashPending: '' })
        setTip(describeError(error))
        debugLog('slash-execute-failed', {
          command: commandNameOf(line),
          message: String((error && error.message) || error),
        })
        return {
          ok: false,
          blocked: false,
          reason: 'rpc-failed',
          error: String((error && error.message) || error),
        }
      })
  }

  /** Await the session's catalog (a first Enter may need the fetch). */
  async function ensureSlashCatalog(id) {
    const win = windowById(id)
    if (!win || !aiOfWindow(win)) return null
    const sessionId = sessionIdOf(win)
    if (!sessionId) return null
    const ready = slashCatalogFor(win)
    if (ready) {
      if (ready.blocked === true) return null
      if (!slashCatalogTransient(ready)) return ready
      // A fresh transient failure: sending the line as prose beats hammering
      // the Host with a second catalog read on every Enter.
      const at = Number(ready.at) || 0
      if (at && Date.now() - at < SLASH_RETRY_MS) return null
    }
    const promise = requestSlashCatalog(id)
    if (!promise) return null
    await promise
    const now = windowById(id)
    if (!now || !aiOfWindow(now) || sessionIdOf(now) !== sessionId) return null
    const cached = slashCatalogOf(now)
    if (!cached || String(cached.sessionId || '') !== sessionId) return null
    if (cached.blocked === true || slashCatalogTransient(cached)) return null
    return cached
  }

  /** A complete typed line naming a known command, or null. */
  async function slashCommandForSubmit(id, typed) {
    if (!typed || typed.charAt(0) !== '/') return null
    const catalog = await ensureSlashCatalog(id)
    if (!catalog) return null
    return commandLineAt(typed, catalog)
  }

  /**
   * Pick one row: insert text for a skill / argument-taking command, execute
   * an argument-free Host command. Never sends a prompt.
   */
  function slashAccept(id, index) {
    const view = slashView(id)
    if (!view) return null
    const win = windowById(id)
    if (!win || !aiOfWindow(win)) return null
    const choice = view.items[Math.min(Math.max(0, Number(index) || 0), view.items.length - 1)]
    if (!choice) return null
    const plan = slashAcceptPlan(choice)
    if (!plan) return null
    // The palette closes on every pick; failure keeps the composer text.
    setSlashState(id, slashMenuState(view))
    if (plan.action === 'insert') {
      const inserted = insertSlash(String(win.input || ''), { start: view.start, end: view.end }, plan.name)
      patchWindow(id, { input: inserted.text })
      patchWindowAi(id, { slashCaret: inserted.caret })
      saveDraft(id, { text: inserted.text })
      return { action: 'insert', name: plan.name, caret: inserted.caret, text: inserted.text }
    }
    const snapshot = String(win.input || '')
    const done = executeSlash(id, plan.line, { start: view.start, end: view.end }, snapshot)
    return { action: 'execute', name: plan.name, done }
  }

  /**
   * Keyboard contract of the open palette: Up/Down move, Enter/Tab accept,
   * Esc closes. Returns `{handled}`; unhandled keys reach the send binding.
   */
  function slashKeyDown(id, key) {
    const view = slashView(id)
    if (!view) return { handled: false }
    const action = slashKeyAction(key, { open: true, count: view.items.length, index: view.index })
    if (!action.handled) return { handled: false }
    const win = windowById(id)
    if (!win || !aiOfWindow(win)) return { handled: false }
    if (action.action === 'move') {
      setSlashState(id, slashMenuState(view, { open: true, index: action.index }))
      return { handled: true, action: 'move', index: action.index }
    }
    if (action.action === 'close') {
      setSlashState(id, slashMenuState(view, { dismissed: view.key }))
      return { handled: true, action: 'close' }
    }
    const accepted = slashAccept(id, action.index)
    return {
      handled: true,
      action: 'accept',
      accept: accepted ? accepted.action : '',
      caret: accepted && accepted.caret !== undefined ? accepted.caret : null,
    }
  }

  function isSessionArchived(sessionId) {
    const sid = String(sessionId || '')
    if (!sid) return false
    const state = typeof getState === 'function' ? getState() : null
    const archivedIds = Array.isArray(state && state.archivedIds) ? state.archivedIds : []
    return archivedIds.includes(sid)
  }

  function setWindowInput(id, value, caret) {
    if (isSessionArchived(targetSessionOf(id))) return
    const text = String(value === undefined || value === null ? '' : value)
    patchWindow(id, { input: text })
    // Every keystroke updates the draft, so a reload, a window close or a
    // session switch never loses an unsent prompt.
    saveDraft(id, { text })
    // The menus need the caret, not just the value: `@` or `/` may be in the
    // middle of the box. Programmatic writes (no caret) always close them.
    if (caret === undefined || caret === null) {
      patchWindowAi(id, { slashCaret: -1 })
      mentionClose(id)
      closeSlash(id)
    } else {
      const position = Number(caret)
      if (Number.isFinite(position)) patchWindowAi(id, { slashCaret: Math.max(0, Math.trunc(position)) })
      syncMentions(id, caret)
      syncSlash(id, caret)
    }
  }

  /** Resolve the persistent storage key for `id` (empty for cold-start / session-less folders). */
  function draftKeyFor(id, winOverride) {
    const win = winOverride || windowById(id)
    if (!win || !aiOfWindow(win)) return ''
    if (draftKeyForWindow) return String(draftKeyForWindow(id, win) || '')
    const isNew = Boolean(
      (runtime && typeof runtime.isNewSessionMode === 'function' && runtime.isNewSessionMode(id)) ||
      win.newSessionMode === true,
    )
    const sid = isNew ? '' : String(targetSessionOf(id) || aiOfWindow(win).sessionId || '')
    if (sid) return draftKey({ sessionId: sid })
    if (isNew) {
      const mw = runtime && typeof runtime.stateWindow === 'function' ? runtime.stateWindow(id) : null
      const workspacePath = (mw && mw.workspacePath) || win.workspacePath || win.path
      return draftKey({ newSession: true, workspacePath })
    }
    return ''
  }

  /** File the composer's current contents under the key it belongs to now. */
  function saveDraft(id, overrides) {
    const win = windowById(id)
    if (!win || !aiOfWindow(win)) return false
    const key = draftKeyFor(id, win)
    if (!key) return false
    return drafts.save(key, draftSnapshot(win, overrides))
  }

  /**
   * Reconcile any draft typed while the prompt was in flight after the Host
   * accepts it. The sent draft itself was already cleared from storage on
   * submit so async attach/dir-watch can never resurrect sent chips; here we
   * migrate any newer text typed during first-session creation onto the new
   * `session:<id>` key.
   */
  function settleSentDraft(id, sentKey, sentDraft, sessionId) {
    const win = windowById(id)
    const onSentSession = Boolean(
      win &&
      aiOfWindow(win) &&
      sessionId &&
      String(targetSessionOf(id) || aiOfWindow(win).sessionId || '') === String(sessionId),
    )
    const currentKey = onSentSession ? draftKeyFor(id, win) : ''
    const keys = new Set([sentKey, currentKey])
    for (const key of keys) {
      if (!key) continue
      const saved = drafts.load(key)
      if (saved && sameDraft(saved, sentDraft)) drafts.clear(key)
    }
    if (sentKey && currentKey && sentKey !== currentKey) {
      const pending = drafts.load(sentKey)
      if (pending && !sameDraft(pending, sentDraft)) {
        if (drafts.load(currentKey) || drafts.save(currentKey, pending)) drafts.clear(sentKey)
      }
      return
    }
    if (!sentKey && currentKey && onSentSession && !drafts.load(currentKey)) {
      const liveSnapshot = draftSnapshot(win)
      if (!isBlankDraft(liveSnapshot) && !sameDraft(liveSnapshot, sentDraft)) {
        drafts.save(currentKey, liveSnapshot)
      }
    }
  }

  function sendModeOf(win) {
    return win && aiOfWindow(win) && aiOfWindow(win).sendMode === 'steer' ? 'steer' : 'queue'
  }

  /** The AI column writes this preference onto the window object it already has. */
  function setSendMode(id, mode) {
    const win = windowById(id)
    if (!win || !aiOfWindow(win)) return
    const next = mode === 'steer' ? 'steer' : 'queue'
    patchWindowAi(id, { sendMode: next })
    saveDraft(id, { sendMode: next })
  }

  function pendingOf(id) {
    const win = windowById(id)
    return win && aiOfWindow(win) && Array.isArray(aiOfWindow(win).pending) ? aiOfWindow(win).pending : []
  }
  function addPending(id, entry) {
    patchWindowAi(id, { pending: pendingOf(id).concat([entry]) })
  }

  function updatePending(id, requestId, patch) {
    const pending = pendingOf(id)
    if (pending.length === 0) return
    let changed = false
    const next = pending.map((entry) => {
      if (!entry || entry.requestId !== requestId) return entry
      changed = true
      return Object.assign({}, entry, patch)
    })
    if (changed) patchWindowAi(id, { pending: next })
  }

  function removePending(id, requestId) {
    const pending = pendingOf(id)
    if (pending.length === 0) return
    const next = settlePendingEntries(pending, requestId)
    if (next !== pending) patchWindowAi(id, { pending: next })
  }

  function queueKeyOf(winId, sessionId) {
    const sid = sessionId === undefined || sessionId === null ? '' : String(sessionId).trim()
    if (sid) return 'session:' + sid
    return 'window:' + String(winId || '')
  }

  /** The unit that should host this prompt (exists or freshly rebound). */
  function targetUnit(winId, sessionId) {
    if (!runtime) return null
    const existing = sessionId ? runtime.unitForSession(winId, sessionId) : null
    if (existing) return existing
    const ensured = runtime.ensureUnitForSession(winId, sessionId || '')
    return ensured ? ensured.unit : null
  }

  function setPending(unitId, requestId, nextPending) {
    if (!unitId) return
    patchWindowAi(unitId, { pending: nextPending })
  }

  /**
   * Run one workspace FIFO entry. The entry captured its target sessionId at
   * enqueue time; a later active-session switch never retargets it. Completion
   * is signalled by the streaming layer (turn/end) or the idle ticker, not by
   * this function.
   */
  async function performSend(winId, context, entryId) {
    const key = (context && context.queueKey) || queueKeyOf(winId, context && context.sessionId)
    const wsKey = workspaceKeyOf(winId)
    const isHeld = Boolean(context && context.origin === 'held')
    let outcomeNotified = false
    const notifyHeldAccepted = () => {
      if (!isHeld || outcomeNotified) return
      outcomeNotified = true
      if (typeof context.onAccepted === 'function') context.onAccepted()
    }
    const notifyHeldFailed = (reason) => {
      if (!isHeld || outcomeNotified) return
      outcomeNotified = true
      if (typeof context.onFailed === 'function') context.onFailed(reason)
    }
    const finish = () => {
      if (!isHeld && context && Array.isArray(context.sentAttachmentIds)) {
        for (const aid of context.sentAttachmentIds) inFlightAttachmentIds.delete(aid)
      }
      if (context.finished) return
      context.finished = true
      if (typeof context.done === 'function') context.done()
    }
    const directFollowUp = context.directFollowUp === true
    let sessionId = String(context.sessionId || '')
    let unit = context.unitId ? windowById(context.unitId) : null
    if (!unit) {
      unit = targetUnit(winId, sessionId)
      if (!unit) {
        if (!directFollowUp && entryId) queues.complete(key, entryId)
        notifyHeldFailed('窗口已关闭')
        finish()
        return
      }
    }
    const requestId = context.requestId
    try {
      if (!sessionId) {
        const preLive = liveUnitOf(unit.id, winId)
        const preBoundSid =
          preLive && aiOfWindow(preLive) && aiOfWindow(preLive).sessionId ? String(aiOfWindow(preLive).sessionId) : ''
        if (preBoundSid) {
          sessionId = preBoundSid
          if (!directFollowUp && entryId) queues.setSession(key, entryId, sessionId)
        }
      }
      if (!sessionId) {
        // No session known for this workspace yet: serialize blank creation per unit.
        const current = windowById(winId)
        if (!current) {
          if (!directFollowUp && entryId) queues.complete(key, entryId)
          notifyHeldFailed('窗口已关闭')
          finish()
          return
        }
        const mw = runtime && typeof runtime.stateWindow === 'function' ? runtime.stateWindow(winId) : null
        const targetFolder = mw && mw.workspacePath ? String(mw.workspacePath) : current.path
        if (isRootPath(targetFolder)) {
          throw new Error('暂不支持在盘符根目录直接开始会话或创建工作区，请先进入具体文件夹')
        }
        patchWindowAi(unit.id, { active: true, busy: true, error: null, folderPath: targetFolder })
        const createKey = String(unit.id || winId)
        let createdPromise = sessionCreateInflight.get(createKey)
        let isCreator = false
        if (!createdPromise) {
          isCreator = true
          createdPromise = (async () => {
            const workspaceId = await ensureWorkspaceFor(current)
            const stateSnap = typeof getState === 'function' ? getState() : null
            const workspacesList = stateSnap && Array.isArray(stateSnap.workspaces) ? stateSnap.workspaces : []
            const matchedWs = workspaceId ? workspacesList.find((ws) => ws && ws.id === workspaceId) : null
            const targetRootWs = workspacesList.find((ws) => ws && samePath(ws.path, targetFolder))
            // Keep new subfolder sessions bound to the mounted parent workspace unless
            // `ensureWorkspaceFor` returned an explicit distinct workspace id.
            const sessionFolder =
              matchedWs && matchedWs.path
                ? matchedWs.path
                : targetRootWs && workspaceId && workspaceId !== targetRootWs.id
                  ? current.path
                  : targetFolder
            const created = workspaceId
              ? await rpc('sessionCreate', { workspaceId })
              : await rpc('sessionCreate', { cwd: sessionFolder })
            const sid = String((created && created.sessionId) || '')
            if (!sid) throw new Error('会话创建失败')
            return { sessionId: sid, workspaceId: workspaceId || null, sessionFolder }
          })().finally(() => {
            if (sessionCreateInflight.get(createKey) === createdPromise) {
              sessionCreateInflight.delete(createKey)
            }
          })
          sessionCreateInflight.set(createKey, createdPromise)
        }
        const createdInfo = await createdPromise
        sessionId = createdInfo.sessionId
        const { workspaceId, sessionFolder } = createdInfo
        if (!directFollowUp && entryId) queues.setSession(key, entryId, sessionId)
        const liveUnit = liveUnitOf(unit.id)
        const liveAi = (liveUnit && aiOfWindow(liveUnit)) || {}
        const liveSid = String(liveAi.sessionId || (liveUnit && liveUnit.sessionId) || '')
        const stillUnboundOrSame = Boolean(liveUnit && (!liveSid || liveSid === sessionId))
        if (isCreator && stillUnboundOrSame) {
          if (!liveSid) {
            runtime.setUnitSessionView(
              unit.id,
              sessionId,
              Object.assign({}, liveAi, {
                sessionId,
                workspaceId,
                folderPath: sessionFolder,
                following: true,
                cursor: 0,
                conv: createConversation(sessionId),
                busy: true,
                loading: false,
                error: null,
                direct: false,
                directState: 'poll',
                directError: '',
              }),
            )
            if (typeof runtime.setWindowActiveSession === 'function') runtime.setWindowActiveSession(winId, sessionId)
            else runtime.setActiveSession(wsKey || key, sessionId)
          }
          updatePending(unit.id, requestId, { sessionId })
          await rpc('sessionFollow', { sessionId, activate: true })
          if (unitMatchesSession(unit.id, sessionId)) {
            polling.startDirect(unit.id, sessionId)
            polling.start()
          }
          loadSessions().catch(() => {})
          loadWorkspaces().catch(() => {})
          if (
            aiOptions &&
            typeof aiOptions.applyPendingAiOptions === 'function' &&
            unitMatchesSession(unit.id, sessionId)
          ) {
            await aiOptions.applyPendingAiOptions(unit.id, sessionId)
          }
          debugLog('ai-session-created', { path: sessionFolder, workspaceId })
        }
      } else {
        const current = windowById(winId)
        if (!current) {
          if (!directFollowUp && entryId) queues.complete(key, entryId)
          notifyHeldFailed('窗口已关闭')
          finish()
          return
        }
        const mw = runtime && typeof runtime.stateWindow === 'function' ? runtime.stateWindow(winId) : null
        const targetFolder = mw && mw.workspacePath ? String(mw.workspacePath) : current.path
        const liveBefore = liveUnitOf(unit.id) || unit
        const view = aiOfWindow(liveBefore) || {}
        if (view.following !== true || String(view.sessionId || '') !== sessionId) {
          if (!view.sessionId || String(view.sessionId) === sessionId) {
            const cached = view.conv && view.conv.sessionId === sessionId ? view.conv : createConversation(sessionId)
            patchWindowAi(unit.id, {
              sessionId,
              folderPath: targetFolder,
              following: true,
              loading: !(cached.rows && cached.rows.length > 0),
              cursor: 0,
              conv: cached,
              busy: true,
              error: null,
            })
            await rpc('sessionFollow', { sessionId, activate: true })
            if (unitMatchesSession(unit.id, sessionId)) {
              polling.startDirect(unit.id, sessionId)
              polling.start()
              const drainTimer = setTimeout(() => {
                if (unitMatchesSession(unit.id, sessionId)) {
                  polling.drain(unit.id).catch(() => {})
                }
              }, 300)
              if (drainTimer && typeof drainTimer.unref === 'function') drainTimer.unref()
              debugLog('ai-session-resumed', { sessionId })
            }
          }
        } else {
          patchWindowAi(unit.id, { busy: true, error: null })
        }
      }
      if (unitMatchesSession(unit.id, sessionId)) {
        updatePending(unit.id, requestId, { sessionId })
        ensurePanel(winId)
        patchWindowAi(unit.id, { sending: true })
      }
      let content
      if (isHeld && context.heldId && Array.isArray(context.heldAttachments) && context.heldAttachments.length > 0) {
        const staged = await rpc('aiHeldStageForSession', {
          id: context.heldId,
          sessionId,
        })
        if (!staged || staged.ok === false || !Array.isArray(staged.receipts)) {
          throw new Error(String((staged && staged.error) || '待发附件上传到宿主失败'))
        }
        content = await composerAttachments.preparePromptContent(winId, sessionId, context.text, {
          touchComposer: false,
          preStagedReceipts: staged.receipts,
        })
      } else {
        content = await composerAttachments.preparePromptContent(winId, sessionId, context.text, {
          snapshotAttachments: context.snapshotAttachments,
          touchComposer: !isHeld,
        })
      }
      const promptRes = await rpc('sessionPrompt', {
        sessionId,
        requestId,
        mode: context.mode,
        content,
      })
      if (promptRes && (promptRes.accepted === false || promptRes.ok === false)) {
        throw new Error(String(promptRes.error || '发送未被宿主接受'))
      }
      if (!directFollowUp && entryId) queues.markAccepted(key, entryId, sessionId)
      if (unitMatchesSession(unit.id, sessionId)) updatePending(unit.id, requestId, { accepted: true })
      notifyHeldAccepted()
      finish()
      if (!isHeld) {
        composerAttachments.removeSentAttachments(winId, sessionId, context.sentAttachmentIds)
        settleSentDraft(winId, context.sentKey, context.sentDraft, sessionId)
      }
      const shouldScroll = !context.wasBusy || context.mode === 'steer'
      const stillMatched = unitMatchesSession(unit.id, sessionId)
      if (stillMatched) {
        patchWindowAi(unit.id, {
          busy: true,
          sending: false,
          error: null,
          pendingUserScroll: shouldScroll,
        })
      }
      const isSidechatTarget = String(unit.id || '').startsWith('sidechat:')
      if (isSidechatTarget) {
        if (onSidechatPromptSent) onSidechatPromptSent(sessionId)
      } else if (stillMatched) {
        const postSendUnit = liveUnitOf(unit.id)
        if (
          typeof polling.startDirect === 'function' &&
          postSendUnit &&
          aiOfWindow(postSendUnit) &&
          String(aiOfWindow(postSendUnit).sessionId || '') === sessionId &&
          !aiOfWindow(postSendUnit).direct
        ) {
          polling.startDirect(unit.id, sessionId)
        }
        polling.start()
      }
      if (typeof polling.refreshQueue === 'function') {
        polling.refreshQueue(unit.id || winId, sessionId).catch(() => {})
      }
      if (stillMatched) {
        const scrollTimer = setTimeout(() => {
          const now = liveUnitOf(unit.id)
          if (
            now &&
            aiOfWindow(now) &&
            String(aiOfWindow(now).sessionId || '') === sessionId &&
            aiOfWindow(now).pendingUserScroll
          ) {
            patchWindowAi(unit.id, { pendingUserScroll: false })
          }
        }, 4000)
        if (scrollTimer && typeof scrollTimer.unref === 'function') scrollTimer.unref()
      }
    } catch (error) {
      removePending(unit.id, requestId)
      const message = describeAttachmentError(describeError(error))
      const now = windowById(unit.id)
      const unitStillOnSession = Boolean(
        now && aiOfWindow(now) && (!sessionId || String(aiOfWindow(now).sessionId || '') === String(sessionId)),
      )
      if (unitStillOnSession) {
        patchWindowAi(unit.id, { busy: Boolean(context.wasBusy), sending: false, error: message })
      }
      if (isHeld) {
        setTip(message)
        notifyHeldFailed(message)
      } else {
        const winNow = windowById(winId)
        const liveTargetSession = String(targetSessionOf(winId) || '')
        const stillOnTarget = Boolean(
          winNow &&
          aiOfWindow(winNow) &&
          (sessionId
            ? liveTargetSession === String(sessionId)
            : !liveTargetSession && (!context.sentFolder || samePath(winNow.path, context.sentFolder))),
        )
        if (stillOnTarget) {
          const liveAi = aiOfWindow(winNow) || {}
          const liveAuto = String(liveAi.autoFolderRef || '')
          const liveRefs = Array.isArray(liveAi.references) ? liveAi.references : []
          const liveManual = liveAuto ? liveRefs.filter((item) => item && !samePath(item.path, liveAuto)) : liveRefs
          const restoreRefs = Array.isArray(context.manualReferences) ? context.manualReferences : []
          if (restoreRefs.length > 0 && liveManual.length === 0) {
            const merged = liveAuto
              ? liveRefs.concat(restoreRefs.filter((item) => item && !samePath(item.path, liveAuto)))
              : restoreRefs.slice()
            patchWindowAi(winId, { references: merged })
          }
          if (!String(winNow.input || '').trim() && context.typed) {
            patchWindow(winId, { input: context.typed })
          }
          const rollbackAttachments = Array.isArray(error && error.attachments)
            ? error.attachments
            : Array.isArray(context.snapshotAttachments)
              ? context.snapshotAttachments
              : []
          if (rollbackAttachments.length > 0 && typeof composerAttachments.restoreAttachments === 'function') {
            composerAttachments.restoreAttachments(winId, sessionId, rollbackAttachments)
          }
          const currentList = composerAttachments.attachmentListOf(windowById(winId) || {})
          const failedId = error && error.attachmentId ? String(error.attachmentId) : ''
          let nextList = currentList
          if (failedId && currentList.some((entry) => entry && entry.id === failedId)) {
            nextList = markAttachmentError(currentList, failedId, message)
          } else if (currentList.some((entry) => entry && entry.receiptId)) {
            nextList = markUploadedErrors(currentList, message)
          }
          if (nextList !== currentList) patchWindowAi(winId, { attachments: nextList })
          saveDraft(winId)
        } else if (context.sentKey && !isBlankDraft(context.sentDraft) && !drafts.load(context.sentKey)) {
          drafts.save(context.sentKey, context.sentDraft)
        }
      }
      if (!directFollowUp && entryId) queues.complete(key, entryId)
      finish()
      debugLog('ai-submit-error', { message })
    }
  }

  /**
   * Enqueue one composer submission into the workspace FIFO. The optimistic
   * pending bubble is painted immediately on the target unit; the job runs when
   * the workspace queue reaches it.
   */
  async function submitWindowInput(id, submitOptions) {
    if (submitLocks.has(id)) return null
    submitLocks.add(id)
    let done = null
    try {
      const win = windowById(id)
      if (!win || win.kind === 'trash') return null
      if (isSessionArchived(targetSessionOf(id))) {
        setTip('已归档会话无法发消息')
        return null
      }
      const aiView = aiOfWindow(win)
      const references = Array.isArray(aiView.references) ? aiView.references.slice() : []
      const autoFolderRef = String(aiView.autoFolderRef || '')
      const manualReferences = autoFolderRef
        ? references.filter((item) => item && !samePath(item.path, autoFolderRef))
        : references
      const snapshotAttachments = composerAttachments
        .attachmentListOf(win)
        .filter((entry) => entry && entry.id && !inFlightAttachmentIds.has(entry.id))
        .map((entry) => Object.assign({}, entry))
      const sentAttachmentMeta = snapshotAttachments.map((entry) => ({
        id: String((entry && entry.id) || ''),
        name: String((entry && entry.name) || ''),
      }))
      const sentAttachmentIds = sentAttachmentMeta.map((entry) => entry.id)
      const typed = String(win.input || '').trim()
      if (!typed && sentAttachmentMeta.length === 0 && manualReferences.length === 0) return null
      const text = [references.map(referenceMention).join(' '), typed].filter(Boolean).join('\n').trim()
      if (!text && sentAttachmentMeta.length === 0) return null
      if (sentAttachmentMeta.length > 0 && !composerAttachments.attachmentCapability()) {
        setTip('宿主没有可用的图片上传通道，图片不能发送')
        return null
      }
      const command =
        sentAttachmentMeta.length === 0 && typed && typed.charAt(0) === '/'
          ? await slashCommandForSubmit(id, typed)
          : null
      if (command) {
        const current = windowById(id)
        if (!current) return null
        const snapshot = String(current.input || '')
        if (snapshot.trim() !== typed) return null
        const start = Math.max(0, snapshot.indexOf(typed))
        const span = { start, end: Math.min(snapshot.length, start + typed.length) }
        if (command.hint && command.bare) {
          const claimed = consumeSlashSpan(snapshot, span)
          const inserted = insertSlash(claimed.text, { start: claimed.caret, end: claimed.caret }, command.name)
          patchWindow(id, { input: inserted.text })
          patchWindowAi(id, { slashCaret: inserted.caret })
          saveDraft(id, { text: inserted.text })
          return null
        }
        if (command.hint || command.bare) {
          await executeSlash(id, command.line, span, snapshot)
          return null
        }
      }
      const currentWindow = windowById(id)
      if (!currentWindow) return null
      if (String(currentWindow.input || '').trim() !== typed) return null
      const targetSession = String(targetSessionOf(id) || '')
      if (!targetSession) {
        const mw = runtime && typeof runtime.stateWindow === 'function' ? runtime.stateWindow(id) : null
        const targetFolder = mw && mw.workspacePath ? String(mw.workspacePath) : currentWindow.path
        if (isRootPath(targetFolder)) {
          setTip('暂不支持在盘符根目录直接开始会话或创建工作区，请先进入具体文件夹')
          return null
        }
      }
      ensurePanel(id)
      const unit = targetUnit(id, targetSession)
      const unitId = unit ? unit.id : ''
      const qKey = queueKeyOf(id, targetSession)
      const currentInFlight = typeof queues.inFlight === 'function' ? queues.inFlight(qKey) : null
      const wasBusy = Boolean(
        (aiOfWindow(currentWindow) && aiOfWindow(currentWindow).busy) ||
        (unit && aiOfWindow(unit) && aiOfWindow(unit).busy),
      )
      const otherSessionInFlight = Boolean(
        currentInFlight && currentInFlight.sessionId && currentInFlight.sessionId !== targetSession,
      )
      // Native DSH queue/steer semantics: when this SAME session already has an
      // active turn, forward follow-up prompts straight to the Host's
      // `session/prompt` (`agent.followup` / `agent.steer`) instead of stalling
      // them in the cross-session client FIFO. That gives each queued item a real
      // Host MessageId immediately (so Edit/Remove/Steer work live) and prevents
      // `sessionCancel` + `turn/end` from auto-sending queued messages after Stop.
      const sameSessionFollowUp = Boolean(
        targetSession &&
        !otherSessionInFlight &&
        (wasBusy || (currentInFlight && currentInFlight.sessionId === targetSession)),
      )
      const explicitMode =
        submitOptions &&
        typeof submitOptions === 'object' &&
        (submitOptions.mode === 'steer' || submitOptions.mode === 'queue')
          ? submitOptions.mode
          : sendModeOf(currentWindow)
      const mode = resolvePromptMode({ busy: wasBusy, preferred: explicitMode })
      const requestId = newRequestId()
      const sentKey = draftKeyFor(id, currentWindow)
      const sentDraft = draftSnapshot(currentWindow, { text: typed, references: manualReferences })
      // Clear the persisted draft immediately on submit instead of storing the
      // in-flight prompt in localStorage, so async attach/dir-watch can never
      // resurrect sent text or file reference chips. Failure rollback uses the
      // in-memory context snapshot below.
      if (sentKey) drafts.clear(sentKey)
      const liveAutoRef = String(aiOfWindow(currentWindow).autoFolderRef || '')
      const keptAutoItems = liveAutoRef ? references.filter((item) => item && samePath(item.path, liveAutoRef)) : []
      patchWindow(id, { input: '' })
      patchWindowAi(id, {
        references: keptAutoItems,
        autoFolderRef: keptAutoItems.length > 0 ? liveAutoRef : '',
        mentions: null,
        slash: null,
        slashCaret: -1,
      })
      for (const aid of sentAttachmentIds) inFlightAttachmentIds.add(aid)
      if (unitId) {
        const pending = pendingOf(unitId).concat([
          createPendingEntry({
            requestId,
            sessionId: targetSession || null,
            text: text || composerAttachments.attachmentPendingText(sentAttachmentMeta),
            mode,
            busy: wasBusy,
            now: Date.now(),
          }),
        ])
        setPending(unitId, requestId, pending)
      }
      let resolveDone = null
      done = new Promise((resolve) => {
        resolveDone = resolve
      })
      const context = {
        requestId,
        queueKey: qKey,
        sessionId: targetSession,
        text,
        unitId,
        sentAttachmentIds,
        snapshotAttachments,
        sentKey,
        sentDraft,
        sentFolder: String(currentWindow.path || ''),
        references,
        manualReferences: manualReferences.slice(),
        mode,
        typed,
        wasBusy,
        directFollowUp: sameSessionFollowUp,
        done: () => {
          if (resolveDone) resolveDone()
        },
        finished: false,
      }
      ensurePanel(id)
      if (sameSessionFollowUp) {
        performSend(id, context, '').catch(() => {})
      } else {
        queues.enqueue(qKey, {
          requestId,
          sessionId: targetSession,
          text: text || composerAttachments.attachmentPendingText(sentAttachmentMeta),
          job: (assignedEntryId) => performSend(id, context, assignedEntryId),
        })
      }
      // Release the submit lock BEFORE awaiting `done` so concurrent multi-prompt queueing stays intact.
      submitLocks.delete(id)
      // Resolves when this entry is really sent (or fails); queued entries simply
      // wait their turn. The UI does not await this; tests do.
      await done
      return context
    } finally {
      submitLocks.delete(id)
    }
  }

  async function runQueuedSend(key, entry) {
    if (!entry) return null
    try {
      return typeof entry.job === 'function' ? await entry.job(entry.id) : null
    } catch (error) {
      queues.complete(key, entry.id)
      throw error
    }
  }

  function runQueueAction(id, kind, itemId, extra) {
    const win = windowById(id)
    if (!win) return Promise.resolve({ ok: false, blocked: false, reason: 'no-window' })
    const aiView = aiOfWindow(win)
    if (!aiView || !aiView.sessionId) {
      return Promise.resolve({ ok: false, blocked: false, reason: 'no-session' })
    }
    const currentQueue = Array.isArray(aiView.queue) ? aiView.queue : []
    const matchedItem = currentQueue.find((item) => item && String(item.id || '') === String(itemId || ''))
    const matchedRpcId = matchedItem && typeof matchedItem.rpcId === 'string' ? matchedItem.rpcId : ''
    const target = Object.assign(
      { sessionId: aiView.sessionId, itemId },
      extra && typeof extra === 'object' ? extra : {},
    )
    const call =
      kind === 'withdraw'
        ? queueActions.withdraw(target)
        : kind === 'edit'
          ? queueActions.edit(target)
          : queueActions.sendNow(target)
    return call.then(async (result) => {
      if (result && result.blocked) {
        const verb = kind === 'withdraw' ? '撤回' : kind === 'edit' ? '编辑' : '插话发送'
        setTip('宿主当前没有开放队列操作，暂不能' + verb + '排队消息')
        debugLog('ai-queue-action-blocked', { action: kind, itemId: itemId || null })
      } else if (result && !result.ok && result.error) {
        setTip(result.error)
      } else if (result && result.ok) {
        if (kind === 'withdraw' || kind === 'sendNow') {
          const latest = windowById(id)
          const latestAi = latest ? aiOfWindow(latest) : null
          if (latestAi) {
            const patch = {}
            if (Array.isArray(latestAi.pending) && latestAi.pending.length > 0) {
              const filteredPending = latestAi.pending.filter(
                (entry) =>
                  !entry ||
                  (String(entry.queueItemId || '') !== String(itemId || '') &&
                    (!matchedRpcId || entry.requestId !== matchedRpcId)),
              )
              if (filteredPending.length !== latestAi.pending.length) patch.pending = filteredPending
            }
            if (Array.isArray(latestAi.queue)) {
              const filteredQueue = latestAi.queue.filter(
                (item) => !item || String(item.id || '') !== String(itemId || ''),
              )
              if (filteredQueue.length !== latestAi.queue.length) patch.queue = filteredQueue
            }
            if (Object.keys(patch).length > 0) patchWindowAi(id, patch)
          }
        }
        if (typeof polling.refreshQueue === 'function') {
          await polling.refreshQueue(id, aiView.sessionId).catch(() => {})
        }
      }
      return result
    })
  }

  function withdrawQueued(id, itemId) {
    return runQueueAction(id, 'withdraw', itemId)
  }

  function sendQueuedNow(id, itemId) {
    return runQueueAction(id, 'sendNow', itemId)
  }

  function editQueued(id, itemId, text) {
    return runQueueAction(id, 'edit', itemId, { text })
  }

  async function stopWindow(id) {
    const win = windowById(id)
    if (!win || !aiOfWindow(win) || !aiOfWindow(win).sessionId) return
    const sessionId = aiOfWindow(win).sessionId
    try {
      await rpc('sessionCancel', { sessionId })
      patchWindowAi(id, { busy: false })
      // Native DSH keeps inbox items after cancel without auto-sending them.
      // Refresh the Host queue snapshot so retained items stay visible and editable.
      if (typeof polling.refreshQueue === 'function') {
        polling.refreshQueue(id, sessionId).catch(() => {})
      }
    } catch (error) {
      setTip(describeError(error))
    }
  }

  /**
   * Read (and lazily warm) the live Host slash catalog for the `+` command
   * launcher button (`添加文件或调用指令`), without requiring a typed `/`.
   */
  function slashCatalog(id, options) {
    const win = windowById(id)
    if (!win || !aiOfWindow(win)) {
      return { sessionId: '', skills: [], commands: [], loading: false, blocked: false, error: '' }
    }
    const sessionId = sessionIdOf(win)
    if (!sessionId) {
      return { sessionId: '', skills: [], commands: [], loading: false, blocked: false, error: '' }
    }
    const cached = slashCatalogFor(win)
    const key = slashRequestKey(id, sessionId)
    const loading = slashRequests.has(key)
    if (!cached && options && options.warm === true) {
      requestSlashCatalog(id)
    }
    if (!cached) {
      return {
        sessionId,
        skills: [],
        commands: [],
        loading: loading || Boolean(options && options.warm === true && slashActions.supported),
        blocked: !slashActions.supported,
        error: '',
      }
    }
    return {
      sessionId,
      skills: Array.isArray(cached.skills) ? cached.skills : [],
      commands: Array.isArray(cached.commands) ? cached.commands : [],
      loading,
      blocked: cached.blocked === true,
      error: String(cached.error || ''),
    }
  }

  /**
   * Trigger a command or skill picked from the `+` launcher menu.
   * Argument-free commands execute immediately through the Host registry; skills
   * and argument-taking commands insert `/<name> ` at the current caret.
   */
  function slashTriggerItem(id, item) {
    const win = windowById(id)
    if (!win || !aiOfWindow(win) || !item) return null
    const plan = slashAcceptPlan(item)
    if (!plan) return null
    const snapshot = String(win.input || '')
    if (plan.action === 'execute') {
      const done = executeSlash(id, plan.line, { start: 0, end: 0 }, snapshot)
      return { action: 'execute', name: plan.name, done }
    }
    const rawCaret = Number(aiOfWindow(win).slashCaret)
    const caret =
      Number.isFinite(rawCaret) && rawCaret >= 0 ? Math.min(snapshot.length, Math.trunc(rawCaret)) : snapshot.length
    const prefix = snapshot.slice(0, caret)
    const needsLeadSpace = prefix.length > 0 && !/\s$/u.test(prefix)
    const start = needsLeadSpace ? caret + 1 : caret
    const baseText = needsLeadSpace ? prefix + ' ' + snapshot.slice(caret) : snapshot
    const inserted = insertSlash(baseText, { start, end: start }, plan.name)
    patchWindow(id, { input: inserted.text })
    patchWindowAi(id, { slashCaret: inserted.caret })
    saveDraft(id, { text: inserted.text })
    return { action: 'insert', name: plan.name, caret: inserted.caret, text: inserted.text }
  }

  /* ------------------------------------------------------------------- */
  /* Held Messages (待发消息): stash, load-to-composer & isolated send    */
  /* ------------------------------------------------------------------- */

  function composerStashSnapshot(win) {
    if (!win || !aiOfWindow(win)) return null
    const aiView = aiOfWindow(win)
    const references = Array.isArray(aiView.references) ? aiView.references.slice() : []
    const autoFolderRef = String(aiView.autoFolderRef || '')
    const manualReferences = autoFolderRef
      ? references.filter((item) => item && !samePath(item.path, autoFolderRef))
      : references
    const attachments = composerAttachments
      .attachmentListOf(win)
      .filter((entry) => entry && entry.id && !inFlightAttachmentIds.has(entry.id))
      .map((entry) => Object.assign({}, entry))
    const text = String(win.input === undefined || win.input === null ? '' : win.input)
    return { text, references, autoFolderRef, manualReferences, attachments }
  }

  function hasStashableComposer(win) {
    const snap = composerStashSnapshot(win)
    if (!snap) return false
    return Boolean(snap.text.trim() || snap.manualReferences.length > 0 || snap.attachments.length > 0)
  }

  function resolveHeldBindingForWindow(id, win) {
    const stateSnap = typeof getState === 'function' ? getState() : null
    const sessions = stateSnap && Array.isArray(stateSnap.sessions) ? stateSnap.sessions : []
    const workspaces = stateSnap && Array.isArray(stateSnap.workspaces) ? stateSnap.workspaces : []
    const isNewMode = win && win.newSessionMode === true
    const sessionId = isNewMode ? '' : String(targetSessionOf(id) || '')
    const sessRec = sessionId ? sessions.find((s) => s && String(s.sessionId || s.id || '') === sessionId) : null
    const sessionTitle = String((sessRec && sessRec.title) || '')
    const mw = runtime && typeof runtime.stateWindow === 'function' ? runtime.stateWindow(id) : null
    const rawWsPath = String(
      (sessRec && (sessRec.workspacePath || sessRec.cwd)) ||
        (mw && mw.workspacePath) ||
        (win && (win.workspacePath || (aiOfWindow(win) && aiOfWindow(win).workspacePath))) ||
        '',
    ).trim()
    const matchedWs =
      (rawWsPath && workspaces.find((ws) => ws && ws.path && samePath(ws.path, rawWsPath))) ||
      (win && win.workspaceId && workspaces.find((ws) => ws && String(ws.id || '') === String(win.workspaceId))) ||
      (win && win.path && workspaces.find((ws) => ws && ws.path && samePath(ws.path, win.path))) ||
      null
    const workspacePath = matchedWs ? String(matchedWs.path) : sessionId && rawWsPath ? rawWsPath : ''
    const workspaceTitle = matchedWs
      ? String(matchedWs.title || baseName(matchedWs.path))
      : workspacePath
        ? baseName(workspacePath)
        : ''
    return { sessionId, sessionTitle, workspacePath, workspaceTitle }
  }

  async function stashComposerToHeldInternal(id) {
    const win = windowById(id)
    if (!win || win.kind === 'trash' || !aiOfWindow(win)) return { ok: false, error: '窗口已关闭' }
    if (isSessionArchived(targetSessionOf(id))) {
      setTip('已归档会话无法从主输入框暂存')
      return { ok: false, error: '已归档会话无法从主输入框暂存' }
    }
    const snap = composerStashSnapshot(win)
    if (!snap || (!snap.text.trim() && snap.manualReferences.length === 0 && snap.attachments.length === 0)) {
      return { ok: false, empty: true }
    }
    const blobRefs = []
    const inlineAttachments = []
    for (const att of snap.attachments) {
      if (att.heldBlobId) {
        blobRefs.push({
          blobId: att.heldBlobId,
          kind: att.kind === 'file' ? 'file' : 'image',
          name: att.name,
          mediaType: att.mediaType,
          size: att.size,
          fingerprint: att.fingerprint,
        })
      } else if (att.file && uploadHeldBlob) {
        const stored = await uploadHeldBlob({
          body: att.file,
          name: att.name,
          mediaType: att.mediaType,
          kind: att.kind === 'file' ? 'file' : 'image',
        })
        blobRefs.push(stored)
      } else {
        inlineAttachments.push({
          kind: att.kind === 'file' ? 'file' : 'image',
          name: att.name,
          mediaType: att.mediaType,
          data: typeof att.data === 'string' ? att.data : '',
        })
      }
    }
    const binding = resolveHeldBindingForWindow(id, win)
    const res = await rpc('aiHeldCreate', {
      text: snap.text,
      references: snap.manualReferences,
      blobRefs,
      attachments: inlineAttachments,
      ...binding,
    })
    if (!res || res.ok === false || !res.item) {
      const msg = String((res && res.error) || '存入待发失败')
      setTip(msg)
      return { ok: false, error: msg }
    }
    const latest = windowById(id)
    if (latest && aiOfWindow(latest)) {
      const sentKey = draftKeyFor(id, latest)
      if (sentKey) drafts.clear(sentKey)
      const liveAi = aiOfWindow(latest)
      const liveAuto = String(liveAi.autoFolderRef || '')
      const liveRefs = Array.isArray(liveAi.references) ? liveAi.references : []
      const keptAutoItems = liveAuto ? liveRefs.filter((item) => item && samePath(item.path, liveAuto)) : []
      patchWindow(id, { input: '' })
      patchWindowAi(id, {
        references: keptAutoItems,
        autoFolderRef: keptAutoItems.length > 0 ? liveAuto : '',
        attachments: [],
        mentions: null,
        slash: null,
        slashCaret: -1,
      })
    }
    if (onHeldChanged) onHeldChanged({ kind: 'create', revision: res.revision, item: res.item, winId: id })
    return { ok: true, revision: res.revision, item: res.item }
  }

  async function stashComposerToHeld(id) {
    if (heldOpLocks.has(id)) return { ok: false, busy: true }
    heldOpLocks.add(id)
    try {
      return await stashComposerToHeldInternal(id)
    } catch (error) {
      const msg = describeError(error)
      setTip(msg)
      return { ok: false, error: msg }
    } finally {
      heldOpLocks.delete(id)
    }
  }

  async function loadHeldIntoComposer(id, item) {
    if (!item || !item.id) return { ok: false, error: '无效的待发条目' }
    if (heldOpLocks.has(id)) return { ok: false, busy: true }
    heldOpLocks.add(id)
    try {
      const win = windowById(id)
      if (!win || !aiOfWindow(win)) return { ok: false, error: '窗口已关闭' }
      const expectedSessionId = String(targetSessionOf(id) || '')
      if (isSessionArchived(expectedSessionId)) {
        setTip('已归档会话无法编辑输入框')
        return { ok: false, error: '已归档会话无法编辑输入框' }
      }
      const itemAtts = Array.isArray(item.attachments) ? item.attachments : []
      if (itemAtts.length > 0) {
        const cap = composerAttachments.attachmentCapability()
        const hasImage = itemAtts.some((a) => a && a.kind !== 'file')
        const hasFile = itemAtts.some((a) => a && a.kind === 'file')
        if (!cap || (hasImage && !cap.available)) {
          setTip('宿主没有可用的图片上传通道，暂无法载入含图片附件的待发')
          return { ok: false, error: '宿主没有可用的图片上传通道' }
        }
        if (hasFile && cap.files === false) {
          setTip('宿主没有可用的文件上传通道，暂无法载入含文件附件的待发')
          return { ok: false, error: '宿主没有可用的文件上传通道' }
        }
      }
      // Hydrate held blobs into standalone File/Blob objects BEFORE deleting the held item,
      // so the composer remains valid even after the 15s soft-delete blob retention window expires.
      const hydratedFiles = new Map()
      if (itemAtts.length > 0 && fetchImpl) {
        for (const a of itemAtts) {
          const bid = String((a && a.blobId) || '').trim()
          if (!bid) continue
          const res = await fetchImpl(`${HELD_BLOB_ENDPOINT}?id=${encodeURIComponent(bid)}`, {
            method: 'GET',
          })
          if (!res || !res.ok) {
            const msg = `附件「${String((a && a.name) || '附件')}」读取失败，已取消载入`
            setTip(msg)
            return { ok: false, error: msg }
          }
          const blob = typeof res.blob === 'function' ? await res.blob() : null
          if (blob) {
            const fileObj =
              typeof File === 'function'
                ? new File([blob], String(a.name || '附件'), {
                    type: String(a.mediaType || blob.type || 'application/octet-stream'),
                  })
                : blob
            hydratedFiles.set(bid, fileObj)
          }
        }
      }
      if (hasStashableComposer(win)) {
        const stashed = await stashComposerToHeldInternal(id)
        if (!stashed || !stashed.ok) {
          return { ok: false, error: (stashed && stashed.error) || '自动暂存原输入框失败，已取消载入' }
        }
        setTip('已先自动暂存主输入框原内容')
      }
      // TOCTOU re-validation after awaits: do not overwrite if user switched session, closed window, or typed.
      const liveWin = windowById(id)
      if (!liveWin || !aiOfWindow(liveWin)) return { ok: false, error: '窗口已关闭' }
      const liveSessionId = String(targetSessionOf(id) || '')
      if (liveSessionId !== expectedSessionId || isSessionArchived(liveSessionId)) {
        setTip('会话已切换，已取消载入待发')
        return { ok: false, error: '会话已切换' }
      }
      if (hasStashableComposer(liveWin)) {
        setTip('输入框已有新输入，已取消覆盖载入')
        return { ok: false, error: '输入框已变更' }
      }
      const liveAi = aiOfWindow(liveWin)
      const liveAuto = String(liveAi.autoFolderRef || '')
      const baseAutoRefs = liveAuto
        ? (Array.isArray(liveAi.references) ? liveAi.references : []).filter((r) => r && samePath(r.path, liveAuto))
        : []
      const mergedRefs = mergeDraftReferences(baseAutoRefs, item.references)
      const hydratedAtts = itemAtts.map((a) => {
        const bid = String(a.blobId || '')
        const fileObj = hydratedFiles.get(bid) || null
        return {
          id: String(a.fingerprint || bid),
          kind: a.kind === 'file' ? 'file' : 'image',
          name: String(a.name || '附件'),
          mediaType: String(a.mediaType || 'application/octet-stream'),
          size: Number(a.size) || 0,
          fingerprint: String(a.fingerprint || bid),
          ...(fileObj ? { file: fileObj } : { heldBlobId: bid }),
          data: '',
          status: 'ready',
          receiptId: null,
          image: null,
          error: '',
        }
      })
      patchWindow(id, { input: String(item.text || '') })
      patchWindowAi(id, {
        active: true,
        references: mergedRefs,
        attachments: hydratedAtts,
        mentions: null,
        slash: null,
        slashCaret: -1,
      })
      saveDraft(id, { text: String(item.text || ''), references: item.references || [] })
      const delRes = await rpc('aiHeldDelete', { id: item.id, soft: true }).catch(() => null)
      if (onHeldChanged && delRes && delRes.ok !== false) {
        onHeldChanged({
          kind: 'delete',
          id: item.id,
          revision: delRes.revision,
          undoToken: delRes.undoToken || '',
          undoLabel: '已载入主输入框',
          winId: id,
        })
      }
      return { ok: true }
    } catch (error) {
      const msg = describeError(error)
      setTip(msg)
      return { ok: false, error: msg }
    } finally {
      heldOpLocks.delete(id)
    }
  }

  async function submitHeldMessage(id, item) {
    if (!item || !item.id) return { ok: false, error: '无效的待发条目' }
    if (sendingHeldIds.has(item.id)) return { ok: false, busy: true }
    const win = windowById(id)
    if (!win || win.kind === 'trash' || !aiOfWindow(win)) return { ok: false, error: '窗口已关闭' }
    const targetSession = win.newSessionMode === true ? '' : String(targetSessionOf(id) || '')
    if (isSessionArchived(targetSession)) {
      setTip('已归档会话无法发消息')
      return { ok: false, error: '已归档会话无法发消息' }
    }
    if (!targetSession) {
      const mw = runtime && typeof runtime.stateWindow === 'function' ? runtime.stateWindow(id) : null
      const targetFolder = mw && mw.workspacePath ? String(mw.workspacePath) : win.path
      if (isRootPath(targetFolder)) {
        setTip('暂不支持在盘符根目录直接开始会话或创建工作区，请先进入具体文件夹')
        return { ok: false, error: '不支持在盘符根目录开始会话' }
      }
    }
    const itemRefs = Array.isArray(item.references) ? item.references.slice() : []
    const itemAtts = Array.isArray(item.attachments) ? item.attachments.slice() : []
    const typed = String(item.text || '').trim()
    if (!typed && itemRefs.length === 0 && itemAtts.length === 0) {
      return { ok: false, error: '待发消息为空' }
    }
    if (itemAtts.length > 0) {
      const cap = composerAttachments.attachmentCapability()
      const hasImage = itemAtts.some((a) => a && a.kind !== 'file')
      const hasFile = itemAtts.some((a) => a && a.kind === 'file')
      if (!cap || (hasImage && !cap.available)) {
        setTip('宿主没有可用的图片上传通道，待发已保留')
        return { ok: false, error: '宿主没有可用的图片上传通道' }
      }
      if (hasFile && cap.files === false) {
        setTip('宿主没有可用的文件上传通道，待发已保留')
        return { ok: false, error: '宿主没有可用的文件上传通道' }
      }
    }

    const qKey = queueKeyOf(id, targetSession)
    if (!targetSession && typeof queues.busy === 'function' && queues.busy(qKey)) {
      setTip('正在创建会话，请稍候再发送下一条待发')
      return { ok: false, error: '正在创建会话' }
    }

    sendingHeldIds.add(item.id)
    const chainKey = targetSession ? 'session:' + targetSession : 'window:' + id
    const prevChain = heldSendChains.get(chainKey) || Promise.resolve()

    const runSend = async () => {
      try {
        // Slash command path (C3): only when NO attachments AND NO references AND bound session.
        if (itemAtts.length === 0 && itemRefs.length === 0 && targetSession && typed.charAt(0) === '/') {
          const command = await slashCommandForSubmit(id, typed)
          if (command) {
            if (command.hint && command.bare) {
              setTip('该指令需要参数，请点击「载入输入框」补全后再发送')
              return { ok: false, needsArgs: true }
            }
            if (command.hint || command.bare) {
              const res = await slashActions.execute(targetSession, command.line)
              const succeeded = Boolean(res && res.ok === true && res.result && res.result.kind === 'success')
              if (succeeded) {
                const okMsg = String((res.result && (res.result.text || res.result.message)) || '').trim()
                if (okMsg) setTip(okMsg)
                const delRes = await rpc('aiHeldDelete', { id: item.id, soft: false }).catch(() => null)
                if (onHeldChanged && delRes && delRes.ok !== false) {
                  onHeldChanged({ kind: 'consume', id: item.id, revision: delRes.revision, winId: id })
                }
                return { ok: true, slash: true }
              }
              const errMsg =
                (res && res.result && (res.result.text || res.result.message)) ||
                (res && res.error) ||
                '执行指令失败，待发已保留'
              setTip(errMsg)
              return { ok: false, error: errMsg }
            }
          }
        }

        const liveWin = windowById(id)
        if (!liveWin) return { ok: false, error: '窗口已关闭' }
        const text = [itemRefs.map(referenceMention).join(' '), typed].filter(Boolean).join('\n').trim()
        ensurePanel(id)
        const unit = targetUnit(id, targetSession)
        const unitId = unit ? unit.id : ''
        const currentInFlight = typeof queues.inFlight === 'function' ? queues.inFlight(qKey) : null
        const wasBusy = Boolean(
          (aiOfWindow(liveWin) && aiOfWindow(liveWin).busy) || (unit && aiOfWindow(unit) && aiOfWindow(unit).busy),
        )
        const otherSessionInFlight = Boolean(
          currentInFlight && currentInFlight.sessionId && currentInFlight.sessionId !== targetSession,
        )
        const sameSessionFollowUp = Boolean(
          targetSession &&
          !otherSessionInFlight &&
          (wasBusy || (currentInFlight && currentInFlight.sessionId === targetSession)),
        )
        const requestId = newRequestId()
        if (unitId) {
          const pending = pendingOf(unitId).concat([
            createPendingEntry({
              requestId,
              sessionId: targetSession || null,
              text: text || composerAttachments.attachmentPendingText(itemAtts),
              mode: 'queue',
              busy: wasBusy,
              now: Date.now(),
            }),
          ])
          setPending(unitId, requestId, pending)
        }
        let outcome = { ok: false, error: '发送未确认' }
        let resolveDone = null
        const done = new Promise((resolve) => {
          resolveDone = resolve
        })
        const context = {
          origin: 'held',
          heldId: item.id,
          heldAttachments: itemAtts,
          requestId,
          queueKey: qKey,
          sessionId: targetSession,
          text,
          unitId,
          sentAttachmentIds: [],
          snapshotAttachments: [],
          sentKey: '',
          sentDraft: null,
          sentFolder: String(liveWin.path || ''),
          references: itemRefs,
          manualReferences: itemRefs,
          mode: 'queue',
          typed,
          wasBusy,
          directFollowUp: sameSessionFollowUp,
          onAccepted: () => {
            outcome = { ok: true }
          },
          onFailed: (errMsg) => {
            outcome = { ok: false, error: String(errMsg || '发送失败') }
          },
          done: () => {
            if (resolveDone) resolveDone()
          },
          finished: false,
        }
        if (sameSessionFollowUp) {
          performSend(id, context, '').catch(() => {})
        } else {
          queues.enqueue(qKey, {
            requestId,
            sessionId: targetSession,
            text: text || composerAttachments.attachmentPendingText(itemAtts),
            job: (assignedEntryId) => performSend(id, context, assignedEntryId),
          })
        }
        await done
        if (outcome.ok) {
          const delRes = await rpc('aiHeldDelete', { id: item.id, soft: false }).catch(() => null)
          if (onHeldChanged && delRes && delRes.ok !== false) {
            onHeldChanged({ kind: 'consume', id: item.id, revision: delRes.revision, winId: id })
          }
        }
        return outcome
      } finally {
        sendingHeldIds.delete(item.id)
      }
    }

    const nextChain = prevChain.then(runSend, runSend)
    const tracked = nextChain.catch(() => {})
    heldSendChains.set(chainKey, tracked)
    tracked.finally(() => {
      if (heldSendChains.get(chainKey) === tracked) heldSendChains.delete(chainKey)
    })
    return nextChain
  }

  return {
    setWindowInput: (...args) => guard('ai.composer.input', () => setWindowInput(...args), undefined),
    syncDraft: (...args) => guard('ai.composer.draft-sync', () => saveDraft(...args), false),
    submitWindowInput: (...args) => guardAsync('ai.composer.submit', () => submitWindowInput(...args), null),
    stashComposerToHeld: (...args) =>
      guardAsync('ai.composer.held-stash', () => stashComposerToHeld(...args), { ok: false, error: '暂存失败' }),
    loadHeldIntoComposer: (...args) =>
      guardAsync('ai.composer.held-load', () => loadHeldIntoComposer(...args), { ok: false, error: '载入失败' }),
    submitHeldMessage: (...args) =>
      guardAsync('ai.composer.held-submit', () => submitHeldMessage(...args), { ok: false, error: '发送失败' }),
    stopWindow: (...args) => guardAsync('ai.composer.stop', () => stopWindow(...args), null),
    // Workspace FIFO runner: the queue calls this with the internal entry.
    runQueuedSend: (key, entry) =>
      guardAsync('ai.composer.queue-run', () => runQueuedSend(key, entry), null).then((res) => {
        if (res === null && entry && entry.id && typeof queues.inFlight === 'function') {
          const cur = queues.inFlight(key)
          if (cur && cur.id === entry.id) queues.complete(key, entry.id)
        }
        return res
      }),
    setSendMode: (...args) => guard('ai.composer.mode', () => setSendMode(...args), undefined),
    // Image attachments: the factory owns local state and the Host upload; the
    // upload stays deferred to send so an image picked before the first prompt
    // still lands in that prompt's Session.
    addAttachmentFiles: (...args) =>
      guardAsync('ai.composer.attachment-add', () => composerAttachments.addAttachmentFiles(...args), {
        ok: false,
        blocked: false,
        error: '添加图片失败',
        added: [],
        rejected: [],
      }),
    removeAttachment: (...args) =>
      guard('ai.composer.attachment-remove', () => composerAttachments.removeAttachment(...args), { ok: false }),
    clearAttachments: (...args) =>
      guard('ai.composer.attachment-clear', () => composerAttachments.clearAttachments(...args), { ok: false }),
    withdrawQueued: (...args) => guardAsync('ai.composer.queue-withdraw', () => withdrawQueued(...args), null),
    sendQueuedNow: (...args) => guardAsync('ai.composer.queue-send-now', () => sendQueuedNow(...args), null),
    editQueued: (...args) => guardAsync('ai.composer.queue-edit', () => editQueued(...args), null),
    // `@` path mentions: the frame asks for a validated render model, forwards
    // navigation keys while it is open and inserts the selection on Enter/Tab.
    mentionView: (...args) => guard('ai.composer.mention-view', () => mentionView(...args), null),
    mentionCaret: (...args) => guard('ai.composer.mention-caret', () => mentionCaret(...args), null),
    mentionKeyDown: (...args) => guard('ai.composer.mention-key', () => mentionKeyDown(...args), { handled: false }),
    mentionAccept: (...args) => guard('ai.composer.mention-accept', () => mentionAccept(...args), null),
    mentionDrill: (...args) => guard('ai.composer.mention-drill', () => mentionDrill(...args), null),
    mentionClose: (...args) => guard('ai.composer.mention-close', () => mentionClose(...args), undefined),
    // `/` skills and commands: same shape as the mention hooks, but a pick may
    // run an argument-free command through the Host registry.
    slashView: (...args) => guard('ai.composer.slash-view', () => slashView(...args), null),
    slashCaret: (...args) => guard('ai.composer.slash-caret', () => slashCaret(...args), null),
    slashKeyDown: (...args) => guard('ai.composer.slash-key', () => slashKeyDown(...args), { handled: false }),
    slashAccept: (...args) => guard('ai.composer.slash-accept', () => slashAccept(...args), null),
    slashClose: (...args) => guard('ai.composer.slash-close', () => slashClose(...args), undefined),
    slashCatalog: (...args) => guard('ai.composer.slash-catalog', () => slashCatalog(...args), null),
    slashTriggerItem: (...args) => guard('ai.composer.slash-trigger', () => slashTriggerItem(...args), null),
  }
}

// Session attach/switch and loading earlier history.
//
// Tabs are WINDOW-level and the active AI session is WORKSPACE-level
// (docs/wiki/window-panel-unit-fix.md §4/§7). Switching a tab:
//   1. makes the session the workspace active one (shared by every window);
//   2. shows the AI panel;
//   3. reuses the window unit that already holds that session, otherwise
//      rebinds the window's primary unit to it;
//   4. streams that session (follow + seed + drain) through the window handle.
import { guardAsync } from '../core/errors.js'
import { emptyAiState } from '../windows/panel-state.js'
import { earliestTurnOf, minRecordSeq, reindexTools } from './conversation.js'
import {
  createDrafts,
  draftKey,
  draftSnapshot,
  isBlankDraft,
  mergeDraftReferences,
  normalizeReferences,
} from './drafts.js'
import { rowText } from './rows.js'
import { USER_AUTO_FOLD_CHARS, normalizeTurnText, turnAnswerHash } from './turn-summary-client.js'
import { aiOfWindow } from '../windows/window-ai.js'

export function createSessionActions(deps) {
  const getState = deps.getState
  const rpc = deps.rpc
  const windowById = deps.windowById
  const patchWindow = deps.patchWindow
  const patchWindowAi = deps.patchWindowAi
  const createConversation = deps.createConversation
  const applyEvent = deps.applyEvent
  const convCache = deps.convCache
  const polling = deps.polling
  const viewState = deps.viewState
  const sessionMeta = deps.sessionMeta
  const samePath = deps.samePath
  const loadSessions = deps.loadSessions
  const loadWorkspaces = deps.loadWorkspaces
  const isDeletedWorkspacePath = deps.isDeletedWorkspacePath
  const debugLog = deps.debugLog
  const describeError = deps.describeError
  const setTip = deps.setTip
  const flowNodes = deps.flowNodes
  const runtime = deps.runtime || localRuntimeFallback()
  const showAiPanel = typeof deps.showAiPanel === 'function' ? deps.showAiPanel : () => undefined
  const drafts = deps.drafts || createDrafts()
  const hasOtherFollowingUnit =
    typeof deps.hasOtherFollowingUnit === 'function' ? deps.hasOtherFollowingUnit : () => false
  const siblingWindowsOnSession =
    typeof deps.siblingWindowsOnSession === 'function' ? deps.siblingWindowsOnSession : () => []
  const siblingUnitAi = typeof deps.siblingUnitAi === 'function' ? deps.siblingUnitAi : () => null
  const windowOrder = typeof deps.windowOrder === 'function' ? deps.windowOrder : () => 0
  const applySyncedComposer = typeof deps.applySyncedComposer === 'function' ? deps.applySyncedComposer : null
  const onSessionSettled = typeof deps.onSessionSettled === 'function' ? deps.onSessionSettled : null
  const onNewSession = typeof deps.onNewSession === 'function' ? deps.onNewSession : null
  const onSessionSwitched = typeof deps.onSessionSwitched === 'function' ? deps.onSessionSwitched : null
  const resolveInitialOptions = typeof deps.resolveInitialOptions === 'function' ? deps.resolveInitialOptions : null
  const isRegisteredWorkspace = typeof deps.isRegisteredWorkspace === 'function' ? deps.isRegisteredWorkspace : null
  const getTurnSummaryClient =
    typeof deps.getTurnSummaryClient === 'function'
      ? deps.getTurnSummaryClient
      : deps.turnSummaryClient
        ? () => deps.turnSummaryClient
        : () => null
  const fallbackNewSessionFolders = new Map()
  const loadEarlierInflight = new Map()

  function mountedFolderOf(winId, fallbackPath) {
    const mw = runtime && typeof runtime.stateWindow === 'function' ? runtime.stateWindow(winId) : null
    return mw && mw.workspacePath ? String(mw.workspacePath) : String(fallbackPath || '')
  }

  function isNewSessionForFolder(winId, folderPath) {
    if (runtime && typeof runtime.isNewSessionMode === 'function') {
      return Boolean(runtime.isNewSessionMode(winId))
    }
    const remembered = fallbackNewSessionFolders.get(winId)
    return Boolean(remembered && folderPath && samePath(remembered, folderPath))
  }

  function markNewSessionMode(winId, active, folderPath) {
    if (runtime && typeof runtime.setNewSessionMode === 'function') {
      runtime.setNewSessionMode(winId, active)
    }
    if (active && folderPath) fallbackNewSessionFolders.set(winId, String(folderPath))
    else fallbackNewSessionFolders.delete(winId)
  }

  function isUnitSettledIdle(unit) {
    const ai = unit && unit.ai
    if (!ai || ai.following !== true || ai.busy !== false) return false
    if (ai.nativePending) return false
    if (Array.isArray(ai.pendingInput) && ai.pendingInput.length > 0) return false
    return true
  }

  /**
   * Standalone composition (unit tests) falls back to a single-window adapter
   * that resolves the session unit to the window's own AI view.
   */
  function localRuntimeFallback() {
    const localUnit = (win) => ({
      id: win.id,
      sessionId: aiOfWindow(win) && aiOfWindow(win).sessionId ? String(aiOfWindow(win).sessionId) : '',
      ai: aiOfWindow(win) || {},
      path: win.path,
      folderPath: win.path,
    })
    return {
      unitsOfWindow: (winId) => {
        const win = windowById(winId)
        return win && aiOfWindow(win) ? [localUnit(win)] : []
      },
      unitForSession: (winId, sessionId) => {
        const win = windowById(winId)
        if (!win || !aiOfWindow(win) || !sessionId) return null
        return aiOfWindow(win).sessionId === sessionId ? localUnit(win) : null
      },
      activeSessionOf: () => '',
      setActiveSession: () => false,
      ensureUnitForSession: (winId, sessionId, options) => {
        const win = windowById(winId)
        if (!win) return null
        patchWindowAi(winId, Object.assign({}, (options && options.ai) || {}, { sessionId: sessionId || null }))
        return { unit: localUnit(windowById(winId)), created: false, rebound: false }
      },
      setUnitSessionView: (unitId, sessionId, ai) => {
        patchWindowAi(unitId, Object.assign({}, ai || {}, { sessionId: sessionId || null }))
      },
      stateWindow: () => null,
    }
  }

  function primaryUnit(winId) {
    const units = runtime.unitsOfWindow(winId)
    return units[0] || null
  }

  function primarySession(winId) {
    const unit = primaryUnit(winId)
    return unit ? String(unit.sessionId || '') : ''
  }

  function workspaceKey(winId) {
    const stateWindow = runtime.stateWindow(winId)
    return stateWindow ? stateWindow.workspaceKey : ''
  }

  function newSessionDraftKey(workspacePath) {
    const target = String(workspacePath || '').trim()
    if (!target) return ''
    if (isRegisteredWorkspace && !isRegisteredWorkspace(target)) return ''
    return draftKey({ newSession: true, workspacePath: target })
  }

  /** File the composer under `key` (only when `key` is persistable). */
  function saveComposerDraft(win, key) {
    if (!win || !key) return ''
    const snapshot = draftSnapshot(win)
    if (!isBlankDraft(snapshot)) drafts.save(key, snapshot)
    return key
  }

  /** Paint a draft (or the empty composer for null) onto the window. */
  function applyDraft(id, draft, options) {
    const win = windowById(id)
    if (!win) return
    const opts = options || {}
    if (typeof patchWindow === 'function') {
      patchWindow(id, { input: draft ? String(draft.text || '') : '' })
    }
    const patchAi = {
      references: draft ? normalizeReferences(draft.references) : [],
      autoFolderRef: '',
      attachments: Array.isArray(opts.attachments) ? opts.attachments.slice() : [],
      sendMode: draft && draft.sendMode === 'steer' ? 'steer' : 'queue',
    }
    if (!draft || opts.clearTransient === true) {
      patchAi.dismissedAutoFolderRef = ''
      patchAi.mentions = null
      patchAi.slash = null
      patchAi.slashCaret = -1
    }
    patchWindowAi(id, patchAi)
  }

  function clearBinding(winId, unit, win) {
    const folderPath = mountedFolderOf(winId, win && win.path)
    runtime.setUnitSessionView(
      unit.id,
      '',
      Object.assign(emptyAiState(), {
        folderPath,
      }),
    )
  }

  async function attachFolderSession(id) {
    const win = windowById(id)
    if (!win || win.kind === 'trash') return
    const targetFolder = mountedFolderOf(id, win.path)
    const hasRuntimeState = Boolean(runtime && typeof runtime.stateWindow === 'function' && runtime.stateWindow(id))
    const unit = primaryUnit(id)
    const previousFolder = unit && unit.ai ? String(unit.ai.folderPath || '') : ''
    const wasNewSession = isNewSessionForFolder(id, previousFolder || targetFolder)
    const currentSession = wasNewSession ? '' : unit ? String(unit.sessionId || '') : ''
    const outgoingKey = currentSession
      ? draftKey({ sessionId: currentSession })
      : wasNewSession
        ? newSessionDraftKey(previousFolder || targetFolder)
        : ''
    if (outgoingKey) saveComposerDraft(win, outgoingKey)

    if (currentSession && samePath(previousFolder, targetFolder)) return
    // Fallback for standalone unit tests without panelRuntime: keep conversation inside folder.
    if (currentSession && !hasRuntimeState && sessionMeta.isInsideFolder(win.path, previousFolder)) return
    if (
      !currentSession &&
      isNewSessionForFolder(id, targetFolder) &&
      (!previousFolder ||
        samePath(previousFolder, targetFolder) ||
        (!hasRuntimeState && sessionMeta.isInsideFolder(win.path, previousFolder)))
    ) {
      if (unit && (!previousFolder || !samePath(previousFolder, targetFolder))) {
        patchWindowAi(unit.id, { folderPath: targetFolder })
      }
      return
    }

    await loadWorkspaces().catch(() => {})

    const winAfterWs = windowById(id)
    if (!winAfterWs || winAfterWs.kind === 'trash') return
    const targetAfterWs = mountedFolderOf(id, winAfterWs.path)
    const liveUnitAfterWs = primaryUnit(id)
    const liveSessionAfterWs = liveUnitAfterWs ? String(liveUnitAfterWs.sessionId || '') : ''
    const liveFolderAfterWs = liveUnitAfterWs && liveUnitAfterWs.ai ? String(liveUnitAfterWs.ai.folderPath || '') : ''
    if (
      liveSessionAfterWs &&
      (samePath(liveFolderAfterWs, targetAfterWs) ||
        (!hasRuntimeState && sessionMeta.isInsideFolder(winAfterWs.path, liveFolderAfterWs)))
    ) {
      return
    }
    if (
      !liveSessionAfterWs &&
      isNewSessionForFolder(id, targetAfterWs) &&
      (!liveFolderAfterWs ||
        samePath(liveFolderAfterWs, targetAfterWs) ||
        (!hasRuntimeState && sessionMeta.isInsideFolder(winAfterWs.path, liveFolderAfterWs)))
    ) {
      return
    }
    if (!samePath(previousFolder, targetAfterWs)) {
      markNewSessionMode(id, false, '')
      if (!currentSession && wasNewSession && outgoingKey) {
        applyDraft(id, null, { clearTransient: true })
      }
    }

    if (currentSession && !samePath(previousFolder, targetAfterWs)) {
      // The window navigated to another workspace: drop the old binding first
      // while keeping sibling windows on the same session streaming undisturbed.
      if (unit.ai && unit.ai.following && !hasOtherFollowingUnit(currentSession, id)) {
        rpc('sessionStop', { sessionId: currentSession }).catch(() => {})
      }
      clearBinding(id, unit, winAfterWs)
      applyDraft(id, null, { clearTransient: true })
    } else if (unit) {
      patchWindowAi(unit.id, { folderPath: targetAfterWs })
    }

    let list = getState().sessions
    if (!list || list.length === 0) list = await loadSessions()
    const winNow = windowById(id)
    if (!winNow) return
    const targetNow = mountedFolderOf(id, winNow.path)
    const liveUnitNow = primaryUnit(id)
    const liveSessionNow = liveUnitNow ? String(liveUnitNow.sessionId || '') : ''
    const liveFolderNow = liveUnitNow && liveUnitNow.ai ? String(liveUnitNow.ai.folderPath || '') : ''
    if (
      liveSessionNow &&
      (samePath(liveFolderNow, targetNow) ||
        (!hasRuntimeState && sessionMeta.isInsideFolder(winNow.path, liveFolderNow)))
    ) {
      return
    }
    if (
      !liveSessionNow &&
      isNewSessionForFolder(id, targetNow) &&
      (!liveFolderNow ||
        samePath(liveFolderNow, targetNow) ||
        (!hasRuntimeState && sessionMeta.isInsideFolder(winNow.path, liveFolderNow)))
    ) {
      return
    }

    if (isDeletedWorkspacePath(targetNow)) {
      if (unit) patchWindowAi(unit.id, { folderPath: targetNow })
      debugLog('ai-session-skip-deleted-workspace', { path: targetNow })
      return
    }

    const latest = sessionMeta.folderSessions(targetNow)[0]
    if (!latest) {
      // Cold-start / plain folders do not load or persist folder-level drafts;
      // any live cross-folder text, manual chips and attachments stay in memory
      // until sent, adopted by a bound session, or cleared on window close.
      debugLog('ai-session-none', {
        path: targetNow,
        total: (list || []).length,
        sampleCwds: (list || []).slice(0, 5).map((item) => item && item.cwd),
      })
      return
    }
    await switchWindowSession(id, latest.sessionId)
    debugLog('ai-session-attached', { path: targetNow, sessionId: latest.sessionId })
  }

  function composerStateOfWindow(win, fallbackDraft) {
    const ai = (win && aiOfWindow(win)) || {}
    const composer = (win && win.composer && typeof win.composer === 'object' ? win.composer : {}) || {}
    const text = win && win.input !== undefined && win.input !== null ? String(win.input) : ''
    const autoRef = String(composer.autoFolderRef || ai.autoFolderRef || '').trim()
    const rawRefs = Array.isArray(composer.references) ? composer.references : ai.references || []
    const manualRefs = autoRef ? rawRefs.filter((item) => item && !samePath(item.path, autoRef)) : rawRefs
    const references = normalizeReferences(manualRefs)
    const attachments = Array.isArray(composer.attachments)
      ? composer.attachments.slice()
      : Array.isArray(ai.attachments)
        ? ai.attachments.slice()
        : []
    const sendMode = ai.sendMode === 'steer' ? 'steer' : 'queue'
    const resolved = {
      text,
      references,
      attachments,
      sendMode,
    }
    if (
      fallbackDraft &&
      !resolved.text.trim() &&
      resolved.references.length === 0 &&
      resolved.attachments.length === 0
    ) {
      resolved.text = String(fallbackDraft.text || '')
      resolved.references = normalizeReferences(fallbackDraft.references)
      resolved.sendMode = fallbackDraft.sendMode === 'steer' ? 'steer' : resolved.sendMode
    }
    return resolved
  }

  function hasAnyComposerContent(snapshot) {
    if (!snapshot) return false
    return (
      Boolean(String(snapshot.text || '').trim()) ||
      (Array.isArray(snapshot.references) && snapshot.references.length > 0) ||
      (Array.isArray(snapshot.attachments) && snapshot.attachments.length > 0)
    )
  }

  /**
   * Reconcile composer state when `winId` switches onto `sessionId`.
   *
   * - From an existing session or workspace "+" mode: restore `sessionId`'s own
   *   draft (or sync with sibling windows on `sessionId`), clearing if empty.
   * - From a cold-start / session-less window (`fromColdStart`): carry over
   *   in-memory text/chips/attachments when `sessionId` has no draft, or keep
   *   `sessionId`'s draft and merge the carried-over manual reference chips in.
   */
  function reconcileSiblingComposerDraft(winId, sessionId, previousSessionId, folderPath, options) {
    const opts = options || {}
    const fromColdStart = opts.fromColdStart === true
    const sessKey = draftKey({ sessionId })
    const winNow = windowById(winId)
    const incoming = fromColdStart && winNow ? composerStateOfWindow(winNow, null) : null
    const siblings = sessionId ? siblingWindowsOnSession(sessionId, winId) : []
    if (!siblings || siblings.length === 0) {
      const savedDraft = sessKey ? drafts.load(sessKey) : null
      if (fromColdStart && incoming && hasAnyComposerContent(incoming)) {
        if (!savedDraft) {
          applyDraft(
            winId,
            { text: incoming.text, references: incoming.references, sendMode: incoming.sendMode },
            { attachments: incoming.attachments },
          )
          if (sessKey && !isBlankDraft(incoming)) {
            drafts.save(sessKey, { text: incoming.text, references: incoming.references, sendMode: incoming.sendMode })
          }
          return
        }
        const mergedRefs = mergeDraftReferences(savedDraft.references, incoming.references)
        const merged = {
          text: savedDraft.text,
          references: mergedRefs,
          sendMode: savedDraft.sendMode,
        }
        applyDraft(winId, merged, { attachments: incoming.attachments })
        if (sessKey && incoming.references.length > 0) {
          drafts.save(sessKey, merged)
        }
        return
      }
      applyDraft(winId, savedDraft)
      return
    }
    const siblingCandidates = siblings
      .map((sib) => ({
        order: windowOrder(sib),
        snapshot: composerStateOfWindow(sib, null),
      }))
      .sort((a, b) => a.order - b.order)
    const siblingWinner =
      siblingCandidates.find((entry) => hasAnyComposerContent(entry.snapshot)) || siblingCandidates[0]
    let winner = siblingWinner
      ? Object.assign({}, siblingWinner.snapshot)
      : { text: '', references: [], attachments: [], sendMode: 'queue' }
    if (fromColdStart && incoming && hasAnyComposerContent(incoming)) {
      if (hasAnyComposerContent(winner)) {
        winner = {
          text: winner.text,
          references: mergeDraftReferences(winner.references, incoming.references),
          attachments: winner.attachments.length > 0 ? winner.attachments : incoming.attachments,
          sendMode: winner.sendMode,
        }
      } else {
        winner = incoming
      }
    }
    const targetIds = [winId].concat(siblings.map((sib) => sib.id))
    if (applySyncedComposer) {
      applySyncedComposer(targetIds, winner)
    } else {
      for (const targetId of targetIds) {
        if (typeof patchWindow === 'function') patchWindow(targetId, { input: winner.text })
        patchWindowAi(targetId, {
          references: winner.references,
          attachments: winner.attachments,
          sendMode: winner.sendMode,
        })
      }
    }
    if (sessKey) {
      if (isBlankDraft(winner)) drafts.clear(sessKey)
      else drafts.save(sessKey, { text: winner.text, references: winner.references, sendMode: winner.sendMode })
    }
  }

  function setActiveForWindow(id, key, sessionId) {
    if (typeof runtime.setWindowActiveSession === 'function') runtime.setWindowActiveSession(id, sessionId)
    else if (key) runtime.setActiveSession(key, sessionId)
  }

  async function switchWindowSession(id, sessionId) {
    try {
      const win = windowById(id)
      if (!win || win.kind === 'trash') return
      const wanted = sessionId ? String(sessionId) : ''
      const key = workspaceKey(id)
      const currentView = aiOfWindow(win) || {}
      const mountedFolder = mountedFolderOf(id, win.path)
      const wasNewSession = isNewSessionForFolder(id, mountedFolder)
      const previousSessionId = wasNewSession ? '' : String(runtime.activeSessionOf(id) || primarySession(id) || '')
      const sameSession = Boolean(wanted) && previousSessionId === wanted && !wasNewSession
      if (!sameSession) {
        const outgoingKey = previousSessionId
          ? draftKey({ sessionId: previousSessionId })
          : wasNewSession
            ? newSessionDraftKey(mountedFolder)
            : ''
        if (outgoingKey) saveComposerDraft(win, outgoingKey)
      }
      if (!wanted) {
        // "New session" tab: keep the panel and the primary unit, clear this
        // window's active session so the composer starts a fresh bind.
        setActiveForWindow(id, key, '')
        markNewSessionMode(id, true, mountedFolder)
        const ensured = runtime.ensureUnitForSession(id, '')
        const unit = ensured && ensured.unit
        if (unit) {
          if (currentView.sessionId && isUnitSettledIdle({ ai: currentView }) && onSessionSettled) {
            onSessionSettled(currentView.sessionId)
          }
          if (currentView.following && currentView.sessionId && !hasOtherFollowingUnit(currentView.sessionId, id)) {
            rpc('sessionStop', { sessionId: currentView.sessionId }).catch(() => {})
          }
          clearBinding(id, unit, win)
        }
        showAiPanel(id)
        const newKey = newSessionDraftKey(mountedFolder)
        if (newKey) {
          applyDraft(id, drafts.load(newKey))
        } else if (previousSessionId) {
          applyDraft(id, null, { clearTransient: true })
        }
        if (onSessionSwitched) onSessionSwitched(id, '')
        return
      }
      const fromColdStart = !previousSessionId && !wasNewSession
      markNewSessionMode(id, false, '')
      showAiPanel(id)
      setActiveForWindow(id, key, wanted)
      const existing = runtime.unitForSession(id, wanted)
      if (existing) {
        setActiveForWindow(id, key, wanted)
        showAiPanel(id)
        if (!existing.ai || existing.ai.following !== true) {
          const cached = convCache.get(wanted) || null
          const peerAi = siblingUnitAi(wanted, existing.id)
          const seedConv =
            (peerAi && peerAi.conv && peerAi.conv.sessionId === wanted ? peerAi.conv : null) ||
            cached ||
            createConversation(wanted)
          const initOpts = resolveInitialOptions ? resolveInitialOptions(wanted, seedConv, peerAi) : null
          patchWindowAi(existing.id, {
            following: true,
            loading: !(seedConv && seedConv.rows && seedConv.rows.length > 0),
            cursor: peerAi && Number.isFinite(Number(peerAi.cursor)) ? peerAi.cursor : 0,
            conv: seedConv,
            error: null,
            sessionId: wanted,
            folderPath: mountedFolderOf(id, win.path),
            ...(peerAi
              ? {
                  busy: Boolean(peerAi.busy),
                  sending: Boolean(peerAi.sending),
                  pending: Array.isArray(peerAi.pending) ? peerAi.pending : [],
                  queue: Array.isArray(peerAi.queue) ? peerAi.queue : [],
                  queueSessionId: peerAi.queueSessionId || null,
                  nativePending: peerAi.nativePending || null,
                  model: peerAi.model || '',
                  effort: peerAi.effort || '',
                  permission: peerAi.permission || '',
                }
              : {}),
            ...(initOpts
              ? {
                  model: initOpts.model || '',
                  effort: initOpts.effort || '',
                  permission: initOpts.permission || '',
                  optionsSynced: Boolean(initOpts.optionsSynced),
                  permissionSynced: Boolean(initOpts.permissionSynced),
                }
              : {}),
          })
          try {
            await rpc('sessionFollow', { sessionId: wanted, activate: false })
            if (!unitMatchesSession(existing.id, wanted)) return
            polling.startDirect(existing.id, wanted)
            polling.seed(existing.id, wanted).catch(() => {})
            polling.drain(existing.id).catch(() => {})
          } catch (error) {
            if (!unitMatchesSession(existing.id, wanted)) return
            patchWindowAi(existing.id, {
              following: false,
              optionsSynced: true,
              permissionSynced: true,
              error: describeError(error),
            })
            return
          }
        }
        if (!unitMatchesSession(existing.id, wanted)) return
        viewState.focusInput(id)
        if (!sameSession) {
          reconcileSiblingComposerDraft(id, wanted, previousSessionId, mountedFolder, {
            fromColdStart,
            wasNewSession,
          })
        }
        if (onSessionSwitched) onSessionSwitched(id, wanted)
        return
      }
      // No unit for this session in this window: rebind the active/primary unit.
      const prevUnits = runtime.unitsOfWindow(id)
      const replaceTarget =
        (previousSessionId ? prevUnits.find((u) => String(u.sessionId || '') === previousSessionId) : null) ||
        prevUnits[0] ||
        null
      const replacedSessionId = replaceTarget ? String(replaceTarget.sessionId || '') : ''
      const wasFollowingReplaced = Boolean(replaceTarget && replaceTarget.ai && replaceTarget.ai.following)
      const replacedIdle = isUnitSettledIdle(replaceTarget)
      const peerAi = siblingUnitAi(wanted, id)
      const cached = convCache.get(wanted) || null
      const seedConv =
        (peerAi && peerAi.conv && peerAi.conv.sessionId === wanted ? peerAi.conv : null) ||
        cached ||
        createConversation(wanted)
      const initOpts = resolveInitialOptions ? resolveInitialOptions(wanted, seedConv, peerAi) : null
      const ensured = runtime.ensureUnitForSession(id, wanted, {
        replaceUnitId: replaceTarget ? replaceTarget.id : '',
        title: '',
        ai: Object.assign(emptyAiState(), {
          sessionId: wanted,
          folderPath: mountedFolderOf(id, win.path),
          following: true,
          loading: !(seedConv && seedConv.rows && seedConv.rows.length > 0),
          cursor: peerAi && Number.isFinite(Number(peerAi.cursor)) ? peerAi.cursor : 0,
          conv: seedConv,
          error: null,
          resumed: true,
          ...(peerAi
            ? {
                busy: Boolean(peerAi.busy),
                sending: Boolean(peerAi.sending),
                pending: Array.isArray(peerAi.pending) ? peerAi.pending : [],
                queue: Array.isArray(peerAi.queue) ? peerAi.queue : [],
                queueSessionId: peerAi.queueSessionId || null,
                nativePending: peerAi.nativePending || null,
                model: peerAi.model || '',
                effort: peerAi.effort || '',
                permission: peerAi.permission || '',
              }
            : {}),
          ...(initOpts
            ? {
                model: initOpts.model || '',
                effort: initOpts.effort || '',
                permission: initOpts.permission || '',
                optionsSynced: Boolean(initOpts.optionsSynced),
                permissionSynced: Boolean(initOpts.permissionSynced),
              }
            : {}),
        }),
      })
      if (!ensured || !ensured.unit) return
      if (replacedSessionId && replacedSessionId !== wanted && replacedIdle && onSessionSettled) {
        onSessionSettled(replacedSessionId)
      }
      if (
        replacedSessionId &&
        replacedSessionId !== wanted &&
        wasFollowingReplaced &&
        !hasOtherFollowingUnit(replacedSessionId, id)
      ) {
        rpc('sessionStop', { sessionId: replacedSessionId }).catch(() => {})
      }
      if (!sameSession) {
        reconcileSiblingComposerDraft(id, wanted, previousSessionId, mountedFolder, {
          fromColdStart,
          wasNewSession,
        })
      }
      if (onSessionSwitched) onSessionSwitched(id, wanted)
      try {
        await rpc('sessionFollow', { sessionId: wanted, activate: false })
        if (!unitMatchesSession(ensured.unit.id, wanted)) return
        polling.startDirect(ensured.unit.id, wanted)
        viewState.focusInput(id)
        polling.start()
        polling.seed(ensured.unit.id, wanted).catch(() => {})
        polling.drain(ensured.unit.id).catch(() => {})
        rpc('sessionState', { sessionId: wanted })
          .then((snapshot) => {
            if (!unitMatchesSession(ensured.unit.id, wanted)) return
            if (snapshot && snapshot.running === true) {
              patchWindowAi(ensured.unit.id, { busy: true })
              polling.start()
            }
          })
          .catch(() => {})
        const loadingTimer = setTimeout(() => {
          if (!unitMatchesSession(ensured.unit.id, wanted)) return
          const curUnit =
            typeof runtime.unitOf === 'function'
              ? (runtime.unitOf(ensured.unit.id) && runtime.unitOf(ensured.unit.id).unit) || null
              : windowById(ensured.unit.id)
          if (curUnit && aiOfWindow(curUnit) && aiOfWindow(curUnit).loading) {
            patchWindowAi(ensured.unit.id, { loading: false })
          }
        }, 30000)
        if (loadingTimer && typeof loadingTimer.unref === 'function') loadingTimer.unref()
      } catch (error) {
        if (!unitMatchesSession(ensured.unit.id, wanted)) return
        patchWindowAi(ensured.unit.id, {
          following: false,
          optionsSynced: true,
          permissionSynced: true,
          error: describeError(error),
        })
      }
    } catch (error) {
      patchWindowAi(id, { loading: false, error: describeError(error) })
    }
  }

  /** Snapshot current composer owner before a unit/session switch mutates active session state. */
  function captureSwitchContext(winId) {
    const win = windowById(winId)
    if (!win || win.kind === 'trash') return null
    const mountedFolder = mountedFolderOf(winId, win.path)
    const wasNewSession = isNewSessionForFolder(winId, mountedFolder)
    const previousSessionId = wasNewSession ? '' : String(runtime.activeSessionOf(winId) || primarySession(winId) || '')
    const outgoingKey = previousSessionId
      ? draftKey({ sessionId: previousSessionId })
      : wasNewSession
        ? newSessionDraftKey(mountedFolder)
        : ''
    return {
      win,
      mountedFolder,
      wasNewSession,
      previousSessionId,
      outgoingKey,
    }
  }

  /** Persist outgoing composer draft and load/reconcile incoming draft after a unit switch. */
  function applySwitchContext(winId, prevCtx, nextSessionId) {
    const ctx = prevCtx || captureSwitchContext(winId)
    if (!ctx) return false
    const nextSid = String(nextSessionId || '')
    if (ctx.outgoingKey) saveComposerDraft(ctx.win, ctx.outgoingKey)
    markNewSessionMode(winId, !nextSid, ctx.mountedFolder)
    setActiveForWindow(winId, workspaceKey(winId), nextSid)
    if (nextSid) {
      reconcileSiblingComposerDraft(winId, nextSid, ctx.previousSessionId, ctx.mountedFolder, {
        fromColdStart: !ctx.previousSessionId && !ctx.wasNewSession,
        wasNewSession: ctx.wasNewSession,
      })
    } else {
      const newKey = newSessionDraftKey(ctx.mountedFolder)
      if (newKey) {
        applyDraft(winId, drafts.load(newKey))
      } else if (ctx.previousSessionId) {
        applyDraft(winId, null, { clearTransient: true })
      }
      if (onNewSession) onNewSession(winId)
    }
    if (onSessionSwitched) onSessionSwitched(winId, nextSid)
    return true
  }

  /** Switch the active unit/session within a multi-unit window on unit click. */
  function activateWindowUnit(winId, unitId) {
    const win = windowById(winId)
    if (!win || win.kind === 'trash') return false
    const found = typeof runtime.unitOf === 'function' ? runtime.unitOf(unitId) : null
    if (!found || found.windowId !== winId || !found.unit) return false
    const nextSessionId = String(found.unit.sessionId || '')
    const ctx = captureSwitchContext(winId)
    if (!ctx) return false
    const mw = runtime.stateWindow(winId)
    const alreadyActive =
      nextSessionId === ctx.previousSessionId &&
      Boolean(nextSessionId) !== ctx.wasNewSession &&
      mw &&
      mw.activeAiSessionId !== null &&
      mw.activeAiSessionId !== undefined
    if (alreadyActive) return false
    return applySwitchContext(winId, ctx, nextSessionId)
  }

  function unitMatchesSession(unitId, wanted) {
    if (!unitId || !wanted) return false
    const found = typeof runtime.unitOf === 'function' ? runtime.unitOf(unitId) : null
    const unit = found && found.unit ? found.unit : windowById(unitId)
    return Boolean(
      unit && aiOfWindow(unit) && String(aiOfWindow(unit).sessionId || unit.sessionId || '') === String(wanted),
    )
  }

  /**
   * Start streaming a specific unit. Concurrent units are not the active unit of
   * their window, so `switchWindowSession` cannot initialize them; adding one
   * must follow its session immediately or it stays blank until the user clicks
   * its tab.
   */
  async function followUnit(unitId, options) {
    try {
      const resume = Boolean(options && options.resume)
      const found = runtime.unitOf(unitId)
      if (!found) return
      const unit = found.unit
      const win = windowById(found.windowId)
      if (!unit || !win || !unit.sessionId) return
      const wanted = String(unit.sessionId)
      const cached = convCache.get(wanted) || null
      const current = unit.ai || {}
      if (current.following === true && current.conv && current.conv.sessionId === wanted) {
        if (resume) {
          patchWindowAi(unitId, {
            busy: true,
            pendingInput: [],
            idleRounds: 0,
            error: null,
          })
          try {
            await rpc('sessionFollow', { sessionId: wanted, activate: false })
          } catch (error) {
            /* Direct mux or an existing Host pump may still be alive. */
          }
          if (!unitMatchesSession(unitId, wanted)) return
          polling.startDirect(unitId, wanted, { force: true })
          polling.start()
          if (typeof polling.drain === 'function') polling.drain(unitId).catch(() => {})
          return
        }
        polling.startDirect(unitId, wanted)
        polling.start()
        return
      }
      const seedConv = cached || createConversation(wanted)
      const peerAi = siblingUnitAi(wanted, unitId)
      const initOpts = resolveInitialOptions ? resolveInitialOptions(wanted, seedConv, peerAi) : null
      patchWindowAi(unitId, {
        sessionId: wanted,
        folderPath: mountedFolderOf(found.windowId, win.path),
        following: true,
        loading: !(cached && cached.rows && cached.rows.length > 0),
        cursor: 0,
        conv: seedConv,
        error: null,
        resumed: true,
        ...(initOpts
          ? {
              model: initOpts.model || '',
              effort: initOpts.effort || '',
              permission: initOpts.permission || '',
              optionsSynced: Boolean(initOpts.optionsSynced),
              permissionSynced: Boolean(initOpts.permissionSynced),
            }
          : {}),
        ...(resume ? { busy: true, pendingInput: [], idleRounds: 0 } : {}),
      })
      try {
        await rpc('sessionFollow', { sessionId: wanted, activate: false })
        if (!unitMatchesSession(unitId, wanted)) return
        polling.startDirect(unitId, wanted, resume ? { force: true } : undefined)
        polling.start()
        polling.seed(unitId, wanted).catch(() => {})
        polling.drain(unitId).catch(() => {})
      } catch (error) {
        if (!unitMatchesSession(unitId, wanted)) return
        patchWindowAi(unitId, {
          following: false,
          loading: false,
          optionsSynced: true,
          permissionSynced: true,
          error: describeError(error),
        })
      }
    } catch (error) {
      patchWindowAi(unitId, { loading: false, error: describeError(error) })
    }
  }

  /** The "+" tab: prepare a fresh unbind composer while keeping the panel open. */
  async function startNewSession(id) {
    await switchWindowSession(id, '')
    if (onNewSession) onNewSession(id)
  }

  async function loadEarlier(id, opts = null) {
    const win = windowById(id)
    const sid =
      win && aiOfWindow(win) && aiOfWindow(win).conv && aiOfWindow(win).conv.sessionId
        ? String(aiOfWindow(win).conv.sessionId)
        : ''
    const inflightKey = sid ? 's:' + sid : 'u:' + String(id || '')
    const existing = loadEarlierInflight.get(inflightKey)
    if (existing) return existing
    const run = loadEarlierInner(id, opts)
    loadEarlierInflight.set(inflightKey, run)
    try {
      return await run
    } finally {
      if (loadEarlierInflight.get(inflightKey) === run) loadEarlierInflight.delete(inflightKey)
    }
  }

  async function loadEarlierInner(id, opts = null) {
    const background = Boolean(opts && opts.background === true)
    const preserveScroll = !(opts && opts.preserveScroll === false)
    const liveFlow = flowNodes.get(id)
    const isMountedFlow = Boolean(liveFlow && liveFlow.isConnected !== false)
    const isBottomPinned = Boolean(
      viewState && typeof viewState.isFlowPinned === 'function' && viewState.isFlowPinned(id),
    )
    const captureVisibleAnchor = (el) => {
      if (!el || typeof el.getBoundingClientRect !== 'function' || typeof el.querySelectorAll !== 'function')
        return null
      const topEdge = el.getBoundingClientRect().top
      let fallbackPhaseAnchor = null
      for (const item of el.querySelectorAll('.fm-ai-vitem[data-row-key]')) {
        const kind = item.getAttribute('data-row-kind') || ''
        if (item.hidden || kind === 'turn-process') continue
        const rect = item.getBoundingClientRect()
        if (rect.height <= 0 || rect.bottom <= topEdge + 1) continue
        const candidate = {
          key: item.getAttribute('data-row-key'),
          top: rect.top,
          offset: rect.top - topEdge,
          segment: true,
        }
        // Prefer immutable message/turn content rows over chapter boundary headers so a split
        // chapter header migrating upward when earlier turns load never pulls scrollTop up.
        if (kind === 'phase-header' || kind === 'phase-footer' || kind === 'phase-seam') {
          if (!fallbackPhaseAnchor) fallbackPhaseAnchor = candidate
          continue
        }
        return candidate
      }
      if (fallbackPhaseAnchor) return fallbackPhaseAnchor
      for (const item of el.querySelectorAll('[data-row-key]')) {
        if (item.closest('[hidden]') || item.getAttribute('data-row-kind') === 'turn-process') continue
        const rect = item.getBoundingClientRect()
        if (rect.height <= 0 || rect.bottom <= topEdge + 1) continue
        return {
          key: item.getAttribute('data-row-key'),
          top: rect.top,
          offset: rect.top - topEdge,
          segment: false,
        }
      }
      return null
    }
    const flow = !background && isMountedFlow ? liveFlow : null
    if (!background && viewState && typeof viewState.setFlowPinned === 'function') {
      viewState.setFlowPinned(id, false, { holdMs: 2500 })
    }
    let keepHeight = flow ? flow.scrollHeight : 0
    let keepTop = flow ? flow.scrollTop : 0
    let anchor = flow ? captureVisibleAnchor(flow) : null

    let cancelled = false
    let boundFlow = null
    const cancel = () => {
      cancelled = true
    }
    const bindCancelListeners = (el) => {
      if (!el || boundFlow === el) return
      boundFlow = el
      el.addEventListener('wheel', cancel, { passive: true })
      el.addEventListener('touchstart', cancel, { passive: true })
      el.addEventListener('touchmove', cancel, { passive: true })
      el.addEventListener('pointerdown', cancel, { passive: true })
      el.addEventListener('keydown', cancel, { passive: true })
    }
    let ownerSessionId = ''
    const cleanup = () => {
      if (viewState && typeof viewState.setPagingAnchorKey === 'function') {
        const curAnchor = typeof viewState.getPagingAnchor === 'function' ? viewState.getPagingAnchor(id) : null
        if (!curAnchor || !curAnchor.sessionId || !ownerSessionId || curAnchor.sessionId === ownerSessionId) {
          viewState.setPagingAnchorKey(id, '')
        }
      }
      if (!boundFlow) return
      boundFlow.removeEventListener('wheel', cancel)
      boundFlow.removeEventListener('touchstart', cancel)
      boundFlow.removeEventListener('touchmove', cancel)
      boundFlow.removeEventListener('pointerdown', cancel)
      boundFlow.removeEventListener('keydown', cancel)
      boundFlow = null
    }
    if (flow) bindCancelListeners(flow)

    const win = windowById(id)
    if (!win || !aiOfWindow(win) || !aiOfWindow(win).conv) {
      cleanup()
      return { ok: false, hasMore: false, oldestSeq: 0, added: 0 }
    }
    const conv = aiOfWindow(win).conv
    ownerSessionId = String(conv.sessionId || '')
    const rowMin = conv.rows.reduce((min, row) => {
      const s = Number(row && row.seq) || 0
      return s > 0 && s < min ? s : min
    }, Infinity)
    const convEarliest = Number(conv.earliestSeq) > 0 ? Number(conv.earliestSeq) : Infinity
    const oldest = Math.min(rowMin, convEarliest)
    if (!Number.isFinite(oldest)) {
      cleanup()
      return { ok: false, hasMore: false, oldestSeq: 0, added: 0 }
    }
    if (oldest <= 1) {
      conv.hasMore = false
      conv.historyExhausted = true
      const nextConv = Object.assign({}, conv)
      if (convCache && typeof convCache.set === 'function') convCache.set(conv.sessionId, nextConv)
      patchWindowAi(id, { conv: nextConv })
      cleanup()
      return { ok: true, hasMore: false, oldestSeq: oldest, added: 0 }
    }
    try {
      let value = await rpc(
        'sessionEvents',
        background
          ? { sessionId: conv.sessionId, beforeSeq: oldest, maxMessages: 2000 }
          : {
              sessionId: conv.sessionId,
              beforeSeq: oldest,
              maxMessages: 200,
              turnWindow: { minMessages: 50, minTurns: 2 },
            },
      )
      const stillSameSession = () => {
        const curWin = windowById(id)
        const curAi = curWin ? aiOfWindow(curWin) : null
        return Boolean(curAi && curAi.conv && curAi.conv.sessionId === conv.sessionId)
      }
      if (cancelled || !stillSameSession()) {
        cleanup()
        return { ok: false, hasMore: false, oldestSeq: oldest, added: 0 }
      }
      let records = value && Array.isArray(value.records) ? value.records : []
      if (!background && records.length === 0 && oldest > 1 && earliestTurnOf(conv) > 1) {
        value = await rpc('sessionEvents', {
          sessionId: conv.sessionId,
          beforeSeq: oldest,
          maxMessages: 200,
        })
        if (cancelled || !stillSameSession()) {
          cleanup()
          return { ok: false, hasMore: false, oldestSeq: oldest, added: 0 }
        }
        records = value && Array.isArray(value.records) ? value.records : []
      }
      const older = createConversation(conv.sessionId)
      const pageMinSeq = minRecordSeq(records)
      for (const record of records) {
        const event = record && record.event ? record.event : record
        if (event && event.type) applyEvent(older, event)
      }
      const known = new Set(conv.rows.map((row) => row.key))
      const prepend = older.rows.filter((row) => !known.has(row.key))

      // Pre-hydrate cached SQLite summaries for prepended rows BEFORE patching
      // `conv` so cached compacted turns render compact on Frame 1 instead of
      // mounting full height and shrinking asynchronously after `settle()`.
      const summaryClient = getTurnSummaryClient()
      if (summaryClient && typeof summaryClient.hydrate === 'function' && prepend.length > 0) {
        const preItems = []
        const byTurn = new Map()
        for (const r of prepend) {
          if (!r || !(Number(r.seq) > 0)) continue
          const txt = normalizeTurnText(rowText(r))
          if (!txt) continue
          if (r.kind === 'user') {
            if (Array.from(txt).length > USER_AUTO_FOLD_CHARS) {
              preItems.push({ seq: Number(r.seq), answerHash: turnAnswerHash(txt) })
            }
          } else if (r.kind === 'assistant') {
            preItems.push({ seq: Number(r.seq), answerHash: turnAnswerHash(txt) })
            const turnNum = Number(r.turn) || 0
            if (turnNum > 0) {
              const prev = byTurn.get(turnNum) || { seq: 0, texts: [] }
              prev.seq = Math.max(prev.seq, Number(r.seq))
              prev.texts.push(txt)
              byTurn.set(turnNum, prev)
            }
          }
        }
        for (const group of byTurn.values()) {
          if (group.seq > 0 && group.texts.length > 1) {
            preItems.push({ seq: group.seq, answerHash: turnAnswerHash(group.texts.join('\n\n')) })
          }
        }
        if (preItems.length > 0) {
          await summaryClient.hydrate(conv.sessionId, preItems).catch(() => {})
        }
        if (cancelled || !stillSameSession()) {
          cleanup()
          return { ok: false, hasMore: false, oldestSeq: oldest, added: 0 }
        }
      }

      const curWin = windowById(id)
      const curAi = curWin ? aiOfWindow(curWin) : null
      const liveConv =
        (curAi && curAi.conv && curAi.conv.sessionId === conv.sessionId ? curAi.conv : null) ||
        (convCache && typeof convCache.get === 'function' ? convCache.get(conv.sessionId) : null) ||
        conv
      const liveKnown = new Set((liveConv.rows || []).map((row) => row && row.key))
      const livePrepend = prepend.filter((row) => row && !liveKnown.has(row.key))

      liveConv.rows = livePrepend.concat(liveConv.rows || [])
      liveConv.tools = reindexTools(liveConv.rows)
      if (older.turns && typeof older.turns === 'object') {
        liveConv.turns = Object.assign({}, older.turns, liveConv.turns || {})
      }
      if (older.changes && typeof older.changes === 'object') {
        liveConv.changes = Object.assign({}, older.changes, liveConv.changes || {})
      }
      if (older.presented && typeof older.presented === 'object') {
        const mergedPresented = Object.assign({}, liveConv.presented || {})
        for (const turnKey of Object.keys(older.presented)) {
          const olderList = Array.isArray(older.presented[turnKey]) ? older.presented[turnKey] : []
          const newerList = Array.isArray(mergedPresented[turnKey]) ? mergedPresented[turnKey] : []
          mergedPresented[turnKey] = olderList.concat(newerList)
        }
        liveConv.presented = mergedPresented
        liveConv.presentedVersion = (Number(liveConv.presentedVersion) || 0) + 1
      }
      const nextOldest = Math.min(oldest, pageMinSeq)
      if (Number.isFinite(nextOldest) && nextOldest > 0) liveConv.earliestSeq = nextOldest
      const stalled = records.length === 0 || (Number.isFinite(pageMinSeq) && pageMinSeq >= oldest)
      if (stalled || nextOldest <= 1) {
        liveConv.hasMore = false
        liveConv.historyExhausted = true
      } else {
        liveConv.hasMore = Boolean((value && value.hasMore) || earliestTurnOf(liveConv) > 1)
        liveConv.historyExhausted = !liveConv.hasMore
      }
      const isBottomPinnedNow = Boolean(
        viewState && typeof viewState.isFlowPinned === 'function' && viewState.isFlowPinned(id),
      )
      const nodeNow = flowNodes.get(id)
      const isMountedNow = Boolean(nodeNow && nodeNow.isConnected !== false)
      const shouldAnchorNow =
        (!background && isMountedNow) || (background && preserveScroll && isMountedNow && !isBottomPinnedNow)
      if (background && shouldAnchorNow) {
        keepHeight = nodeNow.scrollHeight
        keepTop = nodeNow.scrollTop
        anchor = captureVisibleAnchor(nodeNow)
      }
      if (!background && viewState && typeof viewState.setFlowPinned === 'function') {
        viewState.setFlowPinned(id, false, { holdMs: 2500 })
      }
      let armedPagingAnchor = false
      if (shouldAnchorNow && anchor && anchor.key && viewState && typeof viewState.setPagingAnchorKey === 'function') {
        armedPagingAnchor = true
        viewState.setPagingAnchorKey(id, anchor.key, {
          sessionId: liveConv.sessionId,
          offset: anchor.offset,
          top: anchor.top,
          segment: anchor.segment,
          prevScrollHeight: keepHeight,
          prevScrollTop: keepTop,
          wasPinned: false,
        })
      } else if (
        background &&
        preserveScroll &&
        isMountedNow &&
        isBottomPinnedNow &&
        livePrepend.length > 0 &&
        viewState &&
        typeof viewState.setPagingAnchorKey === 'function'
      ) {
        // Silent safety anchor for bottom-pinned flows: if the user wheels up during the
        // microsecond between `patchWindowAi` and `useLayoutEffect`, the pre-paint effect
        // still preserves their exact bottom position instead of stranding them at Turn 1.
        const pinnedAnchor = captureVisibleAnchor(nodeNow)
        if (pinnedAnchor && pinnedAnchor.key) {
          viewState.setPagingAnchorKey(id, pinnedAnchor.key, {
            sessionId: liveConv.sessionId,
            offset: pinnedAnchor.offset,
            top: pinnedAnchor.top,
            segment: pinnedAnchor.segment,
            prevScrollHeight: nodeNow.scrollHeight,
            prevScrollTop: nodeNow.scrollTop,
            wasPinned: true,
            silent: true,
          })
        }
      }
      const nextConv = Object.assign({}, liveConv)
      if (convCache && typeof convCache.set === 'function') convCache.set(liveConv.sessionId, nextConv)
      patchWindowAi(id, { conv: nextConv })
      const result = { ok: true, hasMore: liveConv.hasMore, oldestSeq: nextOldest, added: livePrepend.length }

      const node = shouldAnchorNow ? flowNodes.get(id) : null
      if (!node || node.isConnected === false) {
        if (!isBottomPinnedNow) cleanup()
        return result
      }
      bindCancelListeners(node)
      const previousAnchor = node.style.overflowAnchor
      node.style.overflowAnchor = 'none'
      let passes = 0
      let stableFrames = 0
      const settle = () => {
        const anchorState =
          viewState && typeof viewState.getPagingAnchor === 'function' ? viewState.getPagingAnchor(id) : null
        const alreadyApplied = Boolean(anchorState && anchorState.applied)
        const wrongSession = !stillSameSession()
        const superseded = Boolean(
          anchor &&
          anchor.key &&
          anchorState &&
          (anchorState.superseded === true ||
            anchorState.key !== anchor.key ||
            (anchorState.sessionId && anchorState.sessionId !== conv.sessionId)),
        )
        const clearedAfterArm = Boolean(
          armedPagingAnchor && viewState && typeof viewState.getPagingAnchor === 'function' && !anchorState,
        )
        if (
          !node.isConnected ||
          wrongSession ||
          superseded ||
          clearedAfterArm ||
          (cancelled && (passes > 0 || alreadyApplied))
        ) {
          node.style.overflowAnchor = previousAnchor
          cleanup()
          return
        }
        if (viewState && typeof viewState.setFlowPinned === 'function') {
          viewState.setFlowPinned(id, false, { holdMs: 1800 })
        }
        let delta = null
        if (anchor) {
          const selector = anchor.segment ? '.fm-ai-vitem[data-row-key]' : '[data-row-key]'
          const item = [...node.querySelectorAll(selector)].find(
            (entry) => entry.getAttribute('data-row-key') === anchor.key,
          )
          if (item && item.getBoundingClientRect().height > 0) {
            const flowTopNow = typeof node.getBoundingClientRect === 'function' ? node.getBoundingClientRect().top : 0
            delta = Number.isFinite(anchor.offset)
              ? item.getBoundingClientRect().top - flowTopNow - anchor.offset
              : item.getBoundingClientRect().top - anchor.top
          }
        }
        const beforeTop = node.scrollTop
        if (delta == null) {
          if (!alreadyApplied) {
            node.scrollTop = keepTop + (node.scrollHeight - keepHeight)
          }
          stableFrames = Math.abs(node.scrollTop - beforeTop) <= 0.5 ? stableFrames + 1 : 0
        } else if (Math.abs(delta) > 0.5) {
          node.scrollTop += delta
          // If browser clamped at top/bottom boundary, count as stable instead of spinning 60 frames.
          stableFrames = Math.abs(node.scrollTop - beforeTop) <= 0.5 ? stableFrames + 1 : 0
        } else {
          stableFrames = alreadyApplied ? 3 : stableFrames + 1
        }
        passes += 1
        if (passes < 60 && stableFrames < 3 && !cancelled) requestAnimationFrame(settle)
        else {
          node.style.overflowAnchor = previousAnchor
          cleanup()
        }
      }
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(settle)
      } else {
        node.style.overflowAnchor = previousAnchor
        cleanup()
      }
      debugLog('load-earlier', { before: oldest, added: prepend.length, hasMore: conv.hasMore })
      return result
    } catch (error) {
      cleanup()
      setTip(describeError(error))
      return { ok: false, hasMore: false, oldestSeq: oldest, added: 0 }
    }
  }

  return {
    attachFolderSession: (...args) => guardAsync('ai.session.attach', () => attachFolderSession(...args), null),
    switchWindowSession: (...args) => guardAsync('ai.session.switch', () => switchWindowSession(...args), null),
    activateWindowUnit: (winId, unitId) => activateWindowUnit(winId, unitId),
    captureSwitchContext: (winId) => captureSwitchContext(winId),
    applySwitchContext: (winId, prevCtx, nextSessionId) => applySwitchContext(winId, prevCtx, nextSessionId),
    followUnit: (...args) => guardAsync('ai.session.followUnit', () => followUnit(...args), null),
    startNewSession: (...args) => guardAsync('ai.session.new', () => startNewSession(...args), null),
    loadEarlier: (...args) => guardAsync('ai.session.loadEarlier', () => loadEarlier(...args), null),
  }
}

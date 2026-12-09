// Unopened AI session new-reply detector & Notification Center sync (`src/ai/reply-notifier.js`).
//
// Layer 2 (ai): zero module-level mutable state.
// Responsibilities:
// - Detects completed replies on ordinary user sessions (excluding subagents &
//   internal toaster/supervisor sessions) when no visible window AI panel (or
//   Workspace Manager preview) is showing that session;
// - Requests Host structured 1-3 sentence JSON summary (`notifReplySummarize`)
//   or 60-char plain truncation per Notification Center settings;
// - Displays a unified floating card (6.5s) where:
//     * Clicking card body opens/reuses the workspace AI window directly and
//       NEVER writes into Notification Center;
//     * Clicking top-right `×` marks it acknowledged/ignored and does NOT store
//       it in Notification Center;
//     * Auto-expiring on timeout commits it to SQLite + Notification Center
//       (when `storeAiReplies` is enabled);
// - Automatically clears stored unread replies from Notification Center & SQLite
//   the moment that session is opened/viewed in any window or preview.

function normalizePathKey(value) {
  return String(value || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase()
}

function leafName(filePath) {
  const parts = String(filePath || '')
    .replace(/\\/g, '/')
    .split('/')
    .filter(Boolean)
  return parts.length > 0 ? parts[parts.length - 1] : ''
}

function defaultIsInternalPath(cwd) {
  const norm = normalizePathKey(cwd)
  if (!norm) return false
  return (
    norm.includes('/.dsh-internal/') ||
    norm.endsWith('/.dsh-internal') ||
    norm.includes('/dsh-pinocchio/toasters') ||
    norm.includes('/dsh-pinocchio/supervisor') ||
    norm.includes('/internal-workspace/') ||
    norm.endsWith('/internal-workspace') ||
    norm.includes('/toaster-runs/') ||
    norm.endsWith('/toaster-runs') ||
    norm.includes('/supervisor-router/') ||
    norm.endsWith('/supervisor-router')
  )
}

/** True only for ordinary user-facing sessions (no subagents, blank drafts, or internal sessions). */
export function isOrdinaryUserSession(session, isInternalPath = defaultIsInternalPath) {
  if (!session || typeof session !== 'object') return false
  const sid = String(session.sessionId || session.id || '').trim()
  if (!sid) return false
  if (session.blank === true) return false
  if (session.origin === 'subagent') return false
  if (session.parentSessionId && !session.workspaceMember) return false
  if (session.cwd && typeof isInternalPath === 'function' && isInternalPath(session.cwd)) return false
  return true
}

/** Collect all session IDs currently visible to the user across desktop windows or manager preview. */
export function collectViewedSessionIds({ state, panelRuntime, previewSessionId } = {}) {
  const viewed = new Set()
  const st = state && typeof state === 'object' ? state : {}
  if (st.managerOpen === true) {
    if (previewSessionId) viewed.add(String(previewSessionId))
    return viewed
  }
  const windows = Array.isArray(st.windows) ? st.windows : []
  for (const win of windows) {
    if (!win || win.kind === 'trash' || !win.id || win.minimized === true) continue
    if (panelRuntime && typeof panelRuntime.stateWindow === 'function') {
      const mw = panelRuntime.stateWindow(win.id)
      const aiPanel = mw && mw.panels && mw.panels.ai
      if (!aiPanel || aiPanel.hidden === true) continue
      if (typeof panelRuntime.activeSessionOf === 'function') {
        const activeSid = panelRuntime.activeSessionOf(win.id)
        if (activeSid) viewed.add(String(activeSid))
      }
      if (typeof panelRuntime.unitsOfWindow === 'function') {
        for (const unit of panelRuntime.unitsOfWindow(win.id) || []) {
          if (unit && unit.sessionId && unit.visible !== false) viewed.add(String(unit.sessionId))
        }
      }
    }
  }
  return viewed
}

export function createAiReplyNotifier(deps = {}) {
  const getState = typeof deps.getState === 'function' ? deps.getState : () => ({})
  const patch = typeof deps.patch === 'function' ? deps.patch : () => {}
  const rpc = typeof deps.rpc === 'function' ? deps.rpc : null
  const notificationCenter = deps.notificationCenter || null
  const getViewedSessionIds =
    typeof deps.getViewedSessionIds === 'function' ? deps.getViewedSessionIds : () => new Set()
  const onOpenSession = typeof deps.onOpenSession === 'function' ? deps.onOpenSession : () => {}
  const isInternalPath = typeof deps.isInternalPath === 'function' ? deps.isInternalPath : defaultIsInternalPath
  const autoDismissMs =
    Number.isFinite(Number(deps.autoDismissMs)) && Number(deps.autoDismissMs) >= 1000
      ? Number(deps.autoDismissMs)
      : 6500

  let baselineReady = false
  const prevBySession = new Map() // sessionId -> { running: boolean, updatedAt: number }
  const inflightSessions = new Set()
  const notifiedHashes = new Set()
  let disposed = false

  function currentSettings() {
    const st = getState()
    return (
      (st && st.notificationSettings) || {
        replyPopupEnabled: true,
        replySummaryEnabled: true,
        storeAiReplies: true,
        storeAiInteractions: true,
        storeToasterNotifications: true,
      }
    )
  }

  function currentReplies() {
    const st = getState()
    return st && Array.isArray(st.aiReplyNotifications) ? st.aiReplyNotifications : []
  }

  function resolveWorkspaceMeta(session) {
    const st = getState() || {}
    const workspaces = Array.isArray(st.workspaces) ? st.workspaces : []
    const sid = String(session.sessionId || session.id || '')
    const cwdKey = normalizePathKey(session.cwd)
    let matched = null
    for (const ws of workspaces) {
      if (!ws || typeof ws !== 'object') continue
      if (session.workspaceId && String(ws.id) === String(session.workspaceId)) {
        matched = ws
        break
      }
      if (Array.isArray(ws.sessionIds) && ws.sessionIds.includes(sid)) {
        matched = ws
        break
      }
      if (cwdKey && normalizePathKey(ws.path) === cwdKey) {
        matched = ws
      }
    }
    const workspaceId =
      (matched && String(matched.id || '')) || (session.workspaceId ? String(session.workspaceId) : null)
    const workspacePath = (matched && String(matched.path || '')) || String(session.cwd || '')
    const workspaceTitle =
      (matched && String(matched.title || '')) || leafName(workspacePath) || workspaceId || 'AI 会话'
    const sessionTitle = String(session.title || session.sessionTitle || sid.slice(0, 12) || '会话')
    return { workspaceId, workspacePath, workspaceTitle, sessionTitle }
  }

  function commitReplyToCenter(record) {
    if (disposed || !record || !record.sessionId) return
    const cfg = currentSettings()
    if (cfg.storeAiReplies === false) return
    const viewed = getViewedSessionIds()
    if (viewed && viewed.has(String(record.sessionId))) return
    const prev = currentReplies().filter((item) => item && item.sessionId !== record.sessionId)
    patch({ aiReplyNotifications: [record].concat(prev).slice(0, 200) })
    if (rpc) {
      rpc('notifReplyCommit', { record }).catch(() => {})
    }
  }

  function hydrate(replies) {
    const list = Array.isArray(replies) ? replies.filter((item) => item && item.id && item.sessionId) : []
    patch({ aiReplyNotifications: list })
    syncViewedReadState()
  }

  function syncViewedReadState() {
    if (disposed) return
    const viewed = getViewedSessionIds()
    if (!viewed || viewed.size === 0) return

    // Silently dismiss any live floating reply card whose session was just opened.
    if (notificationCenter && typeof notificationCenter.dismissByReplaceKey === 'function') {
      for (const sid of viewed) {
        notificationCenter.dismissByReplaceKey('ai-reply:' + sid, 'silent')
      }
    }

    // Clear unread AI reply records in Notification Center & SQLite for viewed sessions.
    const existing = currentReplies()
    const toClear = []
    const remaining = []
    for (const item of existing) {
      if (!item || !item.sessionId) continue
      if (viewed.has(String(item.sessionId))) toClear.push(String(item.sessionId))
      else remaining.push(item)
    }
    if (toClear.length > 0) {
      patch({ aiReplyNotifications: remaining })
      if (rpc) {
        rpc('notifReplyDismiss', { sessionIds: Array.from(new Set(toClear)) }).catch(() => {})
      }
    }
  }

  async function handleCompletedReply(session) {
    if (disposed || !rpc || !session) return
    const sid = String(session.sessionId || session.id || '').trim()
    if (!sid || inflightSessions.has(sid)) return
    const cfg = currentSettings()
    if (cfg.replyPopupEnabled === false) return

    inflightSessions.add(sid)
    try {
      const meta = resolveWorkspaceMeta(session)
      const st = getState() || {}
      const drawerAlreadyOpen = Boolean(st.notifCenterOpen)
      const res = await rpc('notifReplySummarize', {
        sessionId: sid,
        workspaceId: meta.workspaceId,
        workspacePath: meta.workspacePath,
        workspaceTitle: meta.workspaceTitle,
        sessionTitle: meta.sessionTitle,
        commit: false,
      })
      if (disposed || !res || !res.ok || !res.record) return

      // Re-verify the user didn't open the session while the summary was generating.
      const viewedNow = getViewedSessionIds()
      if (viewedNow && viewedNow.has(sid)) return

      const record = res.record
      const dedupeToken = `${sid}|${record.replyHash || record.seq || record.headline}`
      if (notifiedHashes.has(dedupeToken)) return
      notifiedHashes.add(dedupeToken)
      if (notifiedHashes.size > 400) {
        const oldest = notifiedHashes.values().next().value
        if (oldest !== undefined) notifiedHashes.delete(oldest)
      }

      const liveSt = getState() || {}
      if (liveSt.notifCenterOpen || drawerAlreadyOpen) {
        commitReplyToCenter(record)
        return
      }

      if (notificationCenter && typeof notificationCenter.showNotice === 'function') {
        notificationCenter.showNotice({
          idPrefix: 'air',
          kind: 'aiReply',
          replaceKey: 'ai-reply:' + sid,
          label: `${record.workspaceTitle} · ${record.sessionTitle}`,
          detailText: record.headline || record.rawPreview || '',
          status: record.status === 'error' ? 'error' : record.status === 'needs_input' ? 'blocked' : 'info',
          autoDismissMs,
          structuredReply: record,
          onClick: () => {
            // Direct click from popup: enter session immediately & DO NOT archive to Notification Center.
            onOpenSession({ id: record.workspaceId, path: record.workspacePath }, sid)
          },
          onExpire: () => {
            // Auto-dismiss timeout: persist into SQLite + Notification Center if enabled.
            commitReplyToCenter(record)
          },
          onManualDismiss: () => {
            // Manual `×`: user acknowledged/ignored — do not archive and remove any existing record.
            dismissBySessionId(sid)
          },
        })
      }
    } catch {
      /* best effort */
    } finally {
      inflightSessions.delete(sid)
    }
  }

  function observeSessions(sessions) {
    if (disposed) return
    const list = Array.isArray(sessions) ? sessions : []
    syncViewedReadState()

    const viewed = getViewedSessionIds()
    const nextMap = new Map()
    const candidates = []

    for (const session of list) {
      if (!isOrdinaryUserSession(session, isInternalPath)) continue
      const sid = String(session.sessionId || session.id)
      const running = Boolean(session.running)
      const updatedAt = Number(session.updatedAt) || 0
      nextMap.set(sid, { running, updatedAt })

      if (!baselineReady) continue
      const prev = prevBySession.get(sid) || null
      const finishedRunning = Boolean(prev && prev.running === true && !running)
      const advancedIdleReply = Boolean(prev && !running && updatedAt > prev.updatedAt)
      if ((finishedRunning || advancedIdleReply) && !(viewed && viewed.has(sid))) {
        candidates.push(session)
      }
    }

    prevBySession.clear()
    for (const [k, v] of nextMap.entries()) prevBySession.set(k, v)
    baselineReady = true

    const cfg = currentSettings()
    if (cfg.replyPopupEnabled === false) return
    for (const session of candidates) {
      handleCompletedReply(session).catch(() => {})
    }
  }

  function dismissReply(id) {
    const target = String(id || '')
    if (!target) return
    patch({ aiReplyNotifications: currentReplies().filter((item) => !item || item.id !== target) })
    if (rpc) rpc('notifReplyDismiss', { id: target }).catch(() => {})
  }

  function dismissBySessionId(sessionId) {
    const sid = String(sessionId || '')
    if (!sid) return
    const existing = currentReplies()
    if (existing.some((item) => item && item.sessionId === sid)) {
      patch({ aiReplyNotifications: existing.filter((item) => !item || item.sessionId !== sid) })
    }
    if (rpc) rpc('notifReplyDismiss', { sessionId: sid }).catch(() => {})
  }

  function clearWorkspaceReplies(workspaceKey) {
    const key = String(workspaceKey || '')
    if (!key) return
    patch({ aiReplyNotifications: currentReplies().filter((item) => !item || item.workspaceKey !== key) })
    if (rpc) rpc('notifReplyDismiss', { workspaceKey: key }).catch(() => {})
  }

  function clearAllReplies() {
    patch({ aiReplyNotifications: [] })
    if (rpc) rpc('notifReplyDismiss', { all: true }).catch(() => {})
  }

  function dispose() {
    disposed = true
    prevBySession.clear()
    inflightSessions.clear()
    notifiedHashes.clear()
  }

  return {
    hydrate,
    observeSessions,
    syncViewedReadState,
    dismissReply,
    dismissBySessionId,
    clearWorkspaceReplies,
    clearAllReplies,
    dispose,
  }
}

// Session tab/context-menu commands: pin, rename, fork, archive.
import { guard, guardAsync } from '../core/errors.js'

export function createSessionMenu(deps) {
  const getState = deps.getState
  const patch = deps.patch
  const rpc = deps.rpc
  const samePath = deps.samePath
  const sessionMeta = deps.sessionMeta
  const sessionActions = deps.sessionActions
  const loadSessions = deps.loadSessions
  const loadWorkspaces = typeof deps.loadWorkspaces === 'function' ? deps.loadWorkspaces : null
  const onMutated = typeof deps.onMutated === 'function' ? deps.onMutated : null
  const resetWindowAi = deps.resetWindowAi
  const setTip = deps.setTip
  const describeError = deps.describeError
  const openConcurrentSession = typeof deps.openConcurrentSession === 'function' ? deps.openConcurrentSession : null
  const trashSessions = typeof deps.trashSessions === 'function' ? deps.trashSessions : null
  const runtime = deps.runtime || null

  function notifyMutated() {
    if (!onMutated) return
    try {
      onMutated()
    } catch (error) {
      /* Manager refresh is best effort. */
    }
  }

  async function togglePin(sessionId) {
    if (!sessionId) return
    const sid = String(sessionId)
    const pinnedNow = sessionMeta.isPinned(sid)
    try {
      const value = await rpc(pinnedNow ? 'sessionUnpin' : 'sessionPin', { sessionId: sid })
      if (value && Array.isArray(value.pinnedSessionIds)) {
        patch({ pinnedIds: value.pinnedSessionIds })
      } else {
        const current = Array.isArray(getState().pinnedIds) ? getState().pinnedIds.slice() : []
        const next = pinnedNow
          ? current.filter((id) => id !== sid)
          : current.includes(sid)
            ? current
            : [sid, ...current]
        patch({ pinnedIds: next })
      }
      await loadSessions().catch(() => {})
      notifyMutated()
      setTip(pinnedNow ? '已取消置顶' : '已置顶')
    } catch (error) {
      setTip(describeError(error))
    }
  }

  function promptRenameSession(item, options) {
    if (!item) return
    const onRefresh = options && typeof options.onRefresh === 'function' ? options.onRefresh : null
    patch({
      dialog: {
        kind: 'input',
        title: '重命名会话',
        value: item.title || '',
        onConfirm: async (title) => {
          try {
            await rpc('sessionRename', { sessionId: item.sessionId, title })
            await loadSessions()
            notifyMutated()
            if (onRefresh) onRefresh()
            setTip('会话已重命名')
          } catch (error) {
            setTip(describeError(error))
          }
        },
      },
    })
  }

  /** Name a fork the way the host UI does: base title plus a numeric suffix. */
  async function nameForkedSession(parentId, childId) {
    if (!parentId || !childId) return
    try {
      const sessions = getState().sessions || []
      const parent = sessions.find((item) => item.sessionId === parentId)
      if (!parent) return
      const base = String(parent.title || '')
        .replace(/\s*\(\d+\)$/, '')
        .trim()
      if (!base) return
      const used = new Set()
      for (const item of sessions) {
        const title = String(item.title || '').trim()
        if (!title.startsWith(base + ' (')) continue
        // slice() keeps the leading space: " (1)" must be trimmed before matching.
        const match = title
          .slice(base.length)
          .trim()
          .match(/^\((\d+)\)$/)
        if (match) used.add(Number(match[1]))
      }
      let index = 1
      while (used.has(index)) index += 1
      await rpc('sessionRename', { sessionId: childId, title: base + ' (' + index + ')' })
      await loadSessions()
    } catch (error) {
      /* Naming is cosmetic: a failure must not break the fork. */
    }
  }

  async function forkAtMessage(id, sessionId, atSeq) {
    if (!sessionId) return
    try {
      const value = await rpc('sessionFork', { sessionId, atSeq })
      await loadSessions()
      if (value && value.sessionId) await nameForkedSession(sessionId, value.sessionId)
      if (loadWorkspaces) loadWorkspaces().catch(() => {})
      notifyMutated()
      setTip('已从该消息分叉')
      if (value && value.sessionId) await sessionActions.switchWindowSession(id, value.sessionId)
    } catch (error) {
      setTip(describeError(error))
    }
  }

  async function forkSessionItem(item, options) {
    if (!item) return
    try {
      const value = await rpc('sessionFork', { sessionId: item.sessionId })
      await loadSessions()
      if (loadWorkspaces) loadWorkspaces().catch(() => {})
      notifyMutated()
      setTip('已创建分叉会话')
      const stayInManager = Boolean((options && options.stayInManager === true) || getState().managerOpen)
      if (!stayInManager) {
        const host = getState().windows.find((win) => win.kind !== 'trash' && samePath(win.path, item.cwd))
        if (host && value && value.sessionId)
          sessionActions.switchWindowSession(host.id, value.sessionId).catch(() => {})
      }
    } catch (error) {
      setTip(describeError(error))
    }
  }

  function detachArchivedFromWindows(sessionIds) {
    const archivedSet = new Set(Array.isArray(sessionIds) ? sessionIds.filter(Boolean) : [])
    if (archivedSet.size === 0) return
    for (const win of getState().windows) {
      const units = runtime ? runtime.unitsOfWindow(win.id) : []
      const matching = units.filter((unit) => unit && archivedSet.has(unit.sessionId))
      if (matching.length === 0) continue
      const surviving = units.filter((unit) => unit && !archivedSet.has(unit.sessionId))
      if (surviving.length > 0 && runtime && typeof runtime.removeAiUnit === 'function') {
        for (const unit of matching) {
          runtime.removeAiUnit(unit.id)
          if (unit.ai && unit.ai.following && unit.sessionId && rpc) {
            const allUnits = typeof runtime.allAiUnits === 'function' ? runtime.allAiUnits() || [] : []
            const stillFollowing = allUnits.some(
              (other) =>
                other && other.id !== unit.id && other.sessionId === unit.sessionId && other.ai && other.ai.following,
            )
            if (!stillFollowing) rpc('sessionStop', { sessionId: unit.sessionId }).catch(() => {})
          }
        }
      } else {
        resetWindowAi(win.id)
      }
    }
  }

  async function archiveSessionItem(item) {
    if (!item) return
    if (sessionMeta.isArchived(item.sessionId)) {
      await unarchiveSessionItem(item)
      return
    }
    try {
      const value = await rpc('sessionArchive', { sessionId: item.sessionId })
      if (value && Array.isArray(value.archivedSessionIds)) patch({ archivedIds: value.archivedSessionIds })
      await loadSessions()
      notifyMutated()
      setTip('会话已归档')
      detachArchivedFromWindows([item.sessionId])
    } catch (error) {
      setTip(describeError(error))
    }
  }

  async function unarchiveSessionItem(item) {
    if (!item) return
    try {
      const value = await rpc('sessionUnarchive', { sessionId: item.sessionId })
      if (value && Array.isArray(value.archivedSessionIds)) patch({ archivedIds: value.archivedSessionIds })
      await loadSessions()
      notifyMutated()
      setTip('已取消归档')
    } catch (error) {
      setTip(describeError(error))
    }
  }

  async function setSessionsArchived(items, archive) {
    const list = (Array.isArray(items) ? items : items ? [items] : [])
      .map((item) => (typeof item === 'string' ? { sessionId: item } : item))
      .filter((item) => item && (item.sessionId || item.id))
      .map((item) => Object.assign({}, item, { sessionId: String(item.sessionId || item.id) }))
    if (list.length === 0) return
    if (list.length === 1) {
      if (archive) await archiveSessionItem(list[0])
      else await unarchiveSessionItem(list[0])
      return
    }
    let okCount = 0
    let failCount = 0
    let latestArchivedIds = null
    const archivedIds = []
    for (const item of list) {
      try {
        const value = await rpc(archive ? 'sessionArchive' : 'sessionUnarchive', { sessionId: item.sessionId })
        if (value && Array.isArray(value.archivedSessionIds)) latestArchivedIds = value.archivedSessionIds
        okCount += 1
        if (archive) archivedIds.push(item.sessionId)
      } catch (error) {
        failCount += 1
      }
    }
    if (latestArchivedIds) patch({ archivedIds: latestArchivedIds })
    await loadSessions().catch(() => {})
    notifyMutated()
    if (archive && archivedIds.length > 0) detachArchivedFromWindows(archivedIds)
    const actionLabel = archive ? '已归档' : '已取消归档'
    setTip(actionLabel + ' ' + okCount + ' 个会话' + (failCount > 0 ? ' · 失败 ' + failCount : ''))
  }

  function isItemArchived(item) {
    if (!item) return false
    const sid = String(item.sessionId || item.id || '')
    if (item.archived === true) return true
    return sid ? sessionMeta.isArchived(sid) : false
  }

  function sessionMenuItems(item, sourceWinId) {
    const items = []
    if (sourceWinId) {
      items.push({
        id: 'session.concurrent',
        label: '并发',
        onClick: () => {
          if (!openConcurrentSession) {
            setTip('当前版本不支持并发会话')
            return
          }
          openConcurrentSession(sourceWinId, item && item.sessionId)
        },
      })
    }
    items.push(
      {
        id: 'session.pin',
        label: sessionMeta.isPinned(item.sessionId) ? '取消置顶' : '置顶',
        onClick: () => {
          togglePin(item.sessionId).catch(() => {})
        },
      },
      { id: 'session.rename', label: '重命名', onClick: () => promptRenameSession(item) },
      {
        id: 'session.fork',
        label: '分叉',
        onClick: () => {
          forkSessionItem(item).catch(() => {})
        },
      },
      isItemArchived(item)
        ? {
            id: 'session.unarchive',
            label: '取消归档',
            onClick: () => {
              unarchiveSessionItem(item).catch(() => {})
            },
          }
        : {
            id: 'session.archive',
            label: '归档',
            onClick: () => {
              archiveSessionItem(item).catch(() => {})
            },
          },
    )
    if (trashSessions) {
      items.push({
        id: 'session.delete',
        label: '删除会话',
        onClick: () => {
          trashSessions([item]).catch(() => {})
        },
      })
    }
    return items
  }

  const safe =
    (name, fn, fallback) =>
    (...args) =>
      guard('ai.sessionMenu.' + name, () => fn(...args), fallback)
  return {
    togglePin: (...args) => guardAsync('ai.sessionMenu.pin', () => togglePin(...args), null),
    promptRenameSession: safe('renamePrompt', promptRenameSession, undefined),
    forkAtMessage: (...args) => guardAsync('ai.sessionMenu.forkAt', () => forkAtMessage(...args), null),
    forkSessionItem: (...args) => guardAsync('ai.sessionMenu.fork', () => forkSessionItem(...args), null),
    archiveSessionItem: (...args) => guardAsync('ai.sessionMenu.archive', () => archiveSessionItem(...args), null),
    unarchiveSessionItem: (...args) =>
      guardAsync('ai.sessionMenu.unarchive', () => unarchiveSessionItem(...args), null),
    setSessionsArchived: (...args) =>
      guardAsync('ai.sessionMenu.archiveMany', () => setSessionsArchived(...args), null),
    isItemArchived: safe('isArchived', isItemArchived, false),
    sessionMenuItems: safe('menu', sessionMenuItems, []),
  }
}

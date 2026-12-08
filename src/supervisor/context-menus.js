// Domain context-menu registrations for Workspaces, Sessions, and Workspace Manager surfaces.
//
// Keeps registration logic cleanly decoupled from app.js so unit tests can
// mount the exact same definitions against a fresh `createContextMenuRegistry`.
// Zero module-level mutable state.
import { sessionPropertiesFields, workspaceName, workspacePropertiesFields } from '../core/workspace-props.js'

/** Register Workspace, Session and Workspace Manager blank context-menu items. */
export function registerWorkspaceContextMenus(registry, deps) {
  if (!registry || typeof registry.registerMany !== 'function') return () => {}
  const patch = deps.patch || (() => {})
  const setTip = deps.setTip || (() => {})
  const workspaceActions = deps.workspaceActions || null
  const sessionMenu = deps.sessionMenu || null
  const sessionMeta = deps.sessionMeta || null
  const trashSessions = typeof deps.trashSessions === 'function' ? deps.trashSessions : null
  const focusOrOpenPath = typeof deps.focusOrOpenPath === 'function' ? deps.focusOrOpenPath : null
  const focusOrOpenSession = typeof deps.focusOrOpenSession === 'function' ? deps.focusOrOpenSession : null
  const openConcurrentSession = typeof deps.openConcurrentSession === 'function' ? deps.openConcurrentSession : null
  const onRefreshWorkspaces = typeof deps.onRefreshWorkspaces === 'function' ? deps.onRefreshWorkspaces : null

  function sessionIdOf(session) {
    if (!session) return ''
    return String(session.sessionId || session.id || '')
  }

  function isSessionArchived(session) {
    if (!session) return false
    if (session.archived === true) return true
    const sid = sessionIdOf(session)
    if (!sid) return false
    if (sessionMenu && typeof sessionMenu.isItemArchived === 'function') return sessionMenu.isItemArchived(session)
    if (sessionMeta && typeof sessionMeta.isArchived === 'function') return sessionMeta.isArchived(sid)
    return false
  }

  function isSessionPinned(session) {
    if (!session) return false
    if (session.pinned === true) return true
    const sid = sessionIdOf(session)
    if (!sid) return false
    if (sessionMeta && typeof sessionMeta.isPinned === 'function') return sessionMeta.isPinned(sid)
    return false
  }

  function normalizedSessionItem(ctx) {
    const raw = (ctx && ctx.target && ctx.target.session) || null
    if (!raw) return null
    const sid = sessionIdOf(raw)
    if (!sid) return null
    const ws = (ctx && ctx.target && ctx.target.workspace) || null
    return Object.assign({}, raw, {
      sessionId: sid,
      cwd: raw.cwd || (ws && ws.path) || '',
      title: raw.title || raw.sessionTitle || '',
      archived: isSessionArchived(raw),
      pinned: isSessionPinned(raw),
    })
  }

  function selectedSessions(ctx) {
    const items = ctx && ctx.selection && Array.isArray(ctx.selection.items) ? ctx.selection.items : []
    const out = []
    for (const raw of items) {
      const sid = sessionIdOf(raw)
      if (!sid) continue
      out.push(
        Object.assign({}, raw, {
          sessionId: sid,
          archived: isSessionArchived(raw),
          pinned: isSessionPinned(raw),
        }),
      )
    }
    if (out.length === 0) {
      const single = normalizedSessionItem(ctx)
      if (single) out.push(single)
    }
    return out
  }

  function selectedWorkspaces(ctx) {
    const items = ctx && ctx.selection && Array.isArray(ctx.selection.items) ? ctx.selection.items : []
    const out = items.filter((item) => item && (item.id || item.path))
    if (out.length === 0 && ctx && ctx.target && ctx.target.workspace) out.push(ctx.target.workspace)
    return out
  }

  return registry.registerMany([
    // ---- Workspace: floating bottom-left WorkspacePanel ----
    {
      id: 'workspace-panel.open',
      group: 'primary',
      order: 10,
      targets: ['workspace'],
      surfaces: ['workspace-panel'],
      selectionMode: 'single',
      label: '打开此文件夹',
      execute: (ctx) => {
        const ws = ctx.target && ctx.target.workspace
        if (ws && ws.path && focusOrOpenPath) focusOrOpenPath(ws.path)
      },
    },
    {
      id: 'workspace-panel.rename',
      group: 'mutate',
      order: 10,
      targets: ['workspace'],
      surfaces: ['workspace-panel'],
      selectionMode: 'single',
      when: () => Boolean(workspaceActions && typeof workspaceActions.promptRenameWorkspace === 'function'),
      label: '重命名',
      execute: (ctx) => {
        const ws = ctx.target && ctx.target.workspace
        if (ws && workspaceActions) workspaceActions.promptRenameWorkspace(ws)
      },
    },
    {
      id: 'workspace-panel.delete',
      group: 'mutate',
      order: 20,
      targets: ['workspace'],
      surfaces: ['workspace-panel'],
      selectionMode: 'single',
      when: () => Boolean(workspaceActions && typeof workspaceActions.removeWorkspace === 'function'),
      label: '删除',
      execute: (ctx) => {
        const ws = ctx.target && ctx.target.workspace
        if (ws && workspaceActions) workspaceActions.removeWorkspace(ws)
      },
    },

    // ---- Workspace: Workspace Manager center (Grid / List / Card) ----
    {
      id: 'wm.workspace.open',
      group: 'primary',
      order: 10,
      targets: ['workspace'],
      surfaces: ['wm-center'],
      selectionMode: 'single',
      label: '打开工作区',
      execute: (ctx) => {
        if (ctx.target && typeof ctx.target.onOpen === 'function') {
          ctx.target.onOpen(ctx.target.workspace)
          return
        }
        const ws = ctx.target && ctx.target.workspace
        if (ws && ws.path && focusOrOpenPath) focusOrOpenPath(ws.path)
      },
    },
    {
      id: 'wm.workspace.add-supervisor',
      group: 'ai',
      order: 10,
      targets: ['workspace'],
      surfaces: ['wm-center'],
      capabilities: ['supervisor'],
      selectionMode: 'any',
      when: (ctx) => Boolean(ctx.target && typeof ctx.target.onAddToSupervisor === 'function'),
      label: '加入 AI 总管',
      attrs: (ctx) => {
        const ws = ctx.target && ctx.target.workspace
        return ws && ws.id ? { 'data-fm-wm-card-add-supervisor': String(ws.id) } : undefined
      },
      execute: (ctx) => {
        const fn = ctx.target && ctx.target.onAddToSupervisor
        if (typeof fn !== 'function') return
        for (const ws of selectedWorkspaces(ctx)) {
          fn({
            kind: 'workspace',
            workspaceId: String(ws.id || ''),
            path: ws.path || '',
            title: ws.title || workspaceName(ws),
          })
        }
      },
    },
    // AI summary toggle ONLY appears in Card view (feedback is invisible in Grid/List).
    {
      id: 'wm.workspace.toggle-summary',
      group: 'ai',
      order: 20,
      targets: ['workspace'],
      surfaces: ['wm-center'],
      capabilities: ['cardSummary'],
      selectionMode: 'single',
      when: (ctx) =>
        ctx.surface &&
        ctx.surface.viewMode === 'card' &&
        Boolean(ctx.target && typeof ctx.target.onToggleSummary === 'function'),
      checked: (ctx) => !(ctx.target && ctx.target.summaryDisabled === true),
      label: (ctx) => (ctx.target && ctx.target.summaryDisabled ? '开启 AI 概括' : '✓ 关闭 AI 概括'),
      attrs: (ctx) => {
        const ws = ctx.target && ctx.target.workspace
        return ws && ws.id ? { 'data-fm-wm-card-summary-toggle': String(ws.id) } : undefined
      },
      execute: (ctx) => {
        if (ctx.target && typeof ctx.target.onToggleSummary === 'function') {
          ctx.target.onToggleSummary()
        }
      },
    },
    {
      id: 'wm.workspace.rename',
      group: 'mutate',
      order: 10,
      targets: ['workspace'],
      surfaces: ['wm-center'],
      selectionMode: 'single',
      when: () => Boolean(workspaceActions && typeof workspaceActions.promptRenameWorkspace === 'function'),
      label: '重命名',
      execute: (ctx) => {
        const ws = ctx.target && ctx.target.workspace
        if (ws && workspaceActions) workspaceActions.promptRenameWorkspace(ws)
      },
    },
    {
      id: 'wm.workspace.delete',
      group: 'mutate',
      order: 20,
      targets: ['workspace'],
      surfaces: ['wm-center'],
      selectionMode: 'any',
      when: (ctx) =>
        Boolean(
          (ctx.target && typeof ctx.target.onDeleteSelected === 'function') ||
          (workspaceActions &&
            (typeof workspaceActions.removeWorkspaces === 'function' ||
              typeof workspaceActions.removeWorkspace === 'function')),
        ),
      label: '删除工作区',
      execute: (ctx) => {
        const list = selectedWorkspaces(ctx)
        if (list.length === 0) return
        if (ctx.target && typeof ctx.target.onDeleteSelected === 'function') {
          ctx.target.onDeleteSelected(list.map((item) => item.id))
          return
        }
        if (workspaceActions) {
          if (list.length > 1 && typeof workspaceActions.removeWorkspaces === 'function') {
            workspaceActions.removeWorkspaces(list)
          } else if (typeof workspaceActions.removeWorkspace === 'function') {
            workspaceActions.removeWorkspace(list[0])
          }
        }
      },
    },
    {
      id: 'wm.workspace.properties',
      group: 'meta',
      order: 10,
      targets: ['workspace'],
      surfaces: ['wm-center'],
      selectionMode: 'single',
      label: '属性',
      execute: (ctx) => {
        const ws = ctx.target && ctx.target.workspace
        if (!ws) return
        patch({
          dialog: {
            kind: 'properties',
            title: (ws.title || workspaceName(ws) || '工作区') + ' — 属性',
            fields: workspacePropertiesFields(ws),
          },
        })
      },
    },

    // ---- Session: Window AI panel session tabs ----
    {
      id: 'session.concurrent',
      group: 'primary',
      order: 10,
      targets: ['session'],
      surfaces: ['ai-panel'],
      selectionMode: 'single',
      when: (ctx) => Boolean(ctx.surface && ctx.surface.windowId),
      label: '并发',
      execute: (ctx) => {
        const item = normalizedSessionItem(ctx)
        if (!item) return
        if (!openConcurrentSession) {
          setTip('当前版本不支持并发会话')
          return
        }
        openConcurrentSession(ctx.surface.windowId, item.sessionId)
      },
    },

    // ---- Session: Workspace Manager (List session row & Preview session card) ----
    {
      id: 'wm.session.open',
      group: 'primary',
      order: 10,
      targets: ['session'],
      surfaces: ['wm-center', 'wm-preview'],
      selectionMode: 'single',
      label: '打开会话',
      execute: (ctx) => {
        const item = normalizedSessionItem(ctx)
        if (!item) return
        if (ctx.target && typeof ctx.target.onOpenSession === 'function') {
          ctx.target.onOpenSession(ctx.target.workspace || null, item.sessionId)
          return
        }
        const ws = ctx.target && ctx.target.workspace
        const targetPath = (ws && ws.path) || item.cwd || ''
        if (targetPath && focusOrOpenSession) focusOrOpenSession(targetPath, item.sessionId)
      },
    },
    {
      id: 'wm.session.add-supervisor',
      group: 'ai',
      order: 10,
      targets: ['session'],
      surfaces: ['wm-center', 'wm-preview'],
      capabilities: ['supervisor'],
      selectionMode: 'any',
      when: (ctx) => Boolean(ctx.target && typeof ctx.target.onAddToSupervisor === 'function'),
      label: '加入 AI 总管',
      attrs: (ctx) => {
        const item = normalizedSessionItem(ctx)
        return item && item.sessionId ? { 'data-fm-wm-pv-add-supervisor': item.sessionId } : undefined
      },
      execute: (ctx) => {
        const fn = ctx.target && ctx.target.onAddToSupervisor
        if (typeof fn !== 'function') return
        const ws = (ctx.target && ctx.target.workspace) || null
        for (const item of selectedSessions(ctx)) {
          fn({
            kind: 'session',
            sessionId: item.sessionId,
            workspaceId: String(item.workspaceId || (ws && ws.id) || ''),
            path: item.cwd || (ws && ws.path) || '',
            title: item.title || item.sessionTitle || item.sessionId,
          })
        }
      },
    },

    // ---- Session shared mutations (ai-panel, wm-center, wm-preview) ----
    {
      id: 'session.pin',
      group: 'mutate',
      order: 10,
      targets: ['session'],
      surfaces: ['ai-panel', 'wm-center', 'wm-preview'],
      selectionMode: 'single',
      when: () => Boolean(sessionMenu && typeof sessionMenu.togglePin === 'function'),
      label: (ctx) => (isSessionPinned(ctx.target && ctx.target.session) ? '取消置顶' : '置顶'),
      execute: (ctx) => {
        const item = normalizedSessionItem(ctx)
        if (!item || !sessionMenu) return
        Promise.resolve(sessionMenu.togglePin(item.sessionId))
          .then(() => {
            if (ctx.target && typeof ctx.target.onRefresh === 'function') ctx.target.onRefresh()
          })
          .catch(() => {})
      },
    },
    {
      id: 'session.rename',
      group: 'mutate',
      order: 20,
      targets: ['session'],
      surfaces: ['ai-panel', 'wm-center', 'wm-preview'],
      selectionMode: 'single',
      when: () => Boolean(sessionMenu && typeof sessionMenu.promptRenameSession === 'function'),
      label: '重命名',
      execute: (ctx) => {
        const item = normalizedSessionItem(ctx)
        if (item && sessionMenu) {
          sessionMenu.promptRenameSession(item, {
            onRefresh: ctx.target && typeof ctx.target.onRefresh === 'function' ? ctx.target.onRefresh : null,
          })
        }
      },
    },
    {
      id: 'session.fork',
      group: 'mutate',
      order: 30,
      targets: ['session'],
      surfaces: ['ai-panel', 'wm-center', 'wm-preview'],
      selectionMode: 'single',
      when: () => Boolean(sessionMenu && typeof sessionMenu.forkSessionItem === 'function'),
      label: '分叉',
      execute: (ctx) => {
        const item = normalizedSessionItem(ctx)
        if (!item || !sessionMenu) return
        const stayInManager = Boolean(
          ctx.surface && (ctx.surface.kind === 'wm-center' || ctx.surface.kind === 'wm-preview'),
        )
        Promise.resolve(sessionMenu.forkSessionItem(item, { stayInManager }))
          .then(() => {
            if (ctx.target && typeof ctx.target.onRefresh === 'function') ctx.target.onRefresh()
          })
          .catch(() => {})
      },
    },
    {
      id: 'session.archive-toggle',
      group: 'mutate',
      order: 40,
      targets: ['session'],
      surfaces: ['ai-panel', 'wm-center', 'wm-preview'],
      selectionMode: 'any',
      when: () =>
        Boolean(
          sessionMenu &&
          (typeof sessionMenu.archiveSessionItem === 'function' ||
            typeof sessionMenu.setSessionsArchived === 'function'),
        ),
      label: (ctx) => {
        const list = selectedSessions(ctx)
        if (list.length === 0) return ''
        const allArchived = list.every((item) => isSessionArchived(item))
        return allArchived ? '取消归档' : '归档'
      },
      execute: (ctx) => {
        const list = selectedSessions(ctx)
        if (list.length === 0 || !sessionMenu) return
        const allArchived = list.every((item) => isSessionArchived(item))
        const targetArchive = !allArchived
        const run =
          typeof sessionMenu.setSessionsArchived === 'function'
            ? sessionMenu.setSessionsArchived(list, targetArchive)
            : targetArchive
              ? sessionMenu.archiveSessionItem(list[0])
              : sessionMenu.unarchiveSessionItem(list[0])
        Promise.resolve(run)
          .then(() => {
            if (ctx.target && typeof ctx.target.onRefresh === 'function') ctx.target.onRefresh()
          })
          .catch(() => {})
      },
    },
    {
      id: 'session.delete',
      group: 'mutate',
      order: 50,
      targets: ['session'],
      surfaces: ['ai-panel', 'wm-center', 'wm-preview'],
      selectionMode: 'any',
      when: () => Boolean(trashSessions),
      label: (ctx) => {
        const list = selectedSessions(ctx)
        return list.length > 1 ? `删除选中的 ${list.length} 个会话` : '删除会话'
      },
      execute: (ctx) => {
        const list = selectedSessions(ctx)
        if (list.length === 0 || !trashSessions) return
        Promise.resolve(trashSessions(list))
          .then(() => {
            if (ctx.target && typeof ctx.target.onRefresh === 'function') ctx.target.onRefresh()
          })
          .catch(() => {})
      },
    },
    {
      id: 'wm.session.properties',
      group: 'meta',
      order: 10,
      targets: ['session'],
      surfaces: ['wm-center', 'wm-preview'],
      selectionMode: 'single',
      label: '属性',
      execute: (ctx) => {
        const item = normalizedSessionItem(ctx)
        if (!item) return
        patch({
          dialog: {
            kind: 'properties',
            title: (item.title || '未命名会话') + ' — 属性',
            fields: sessionPropertiesFields(item, ctx.target && ctx.target.workspace),
          },
        })
      },
    },

    // ---- Workspace Manager center blank: ONLY Refresh Workspaces (no Reset 1:2:1) ----
    {
      id: 'wm.blank.refresh',
      group: 'view',
      order: 10,
      targets: ['blank'],
      surfaces: ['wm-center'],
      label: '刷新工作区',
      execute: (ctx) => {
        if (ctx.target && typeof ctx.target.onRefreshWorkspaces === 'function') {
          ctx.target.onRefreshWorkspaces()
          return
        }
        if (onRefreshWorkspaces) onRefreshWorkspaces()
      },
    },
  ])
}

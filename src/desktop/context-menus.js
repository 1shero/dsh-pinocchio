// Domain context-menu registrations for Trash and Images.
//
// Keeps registration logic cleanly decoupled from app.js so unit tests can
// mount the exact same definitions against a fresh `createContextMenuRegistry`.
// Zero module-level mutable state.

/** Convert an image element or data/http URL into a PNG Blob and write it to the system clipboard. */
async function copyImageToClipboard(image) {
  if (!image) return false
  if (typeof navigator === 'undefined' || !navigator.clipboard || typeof navigator.clipboard.write !== 'function') {
    return false
  }
  if (typeof ClipboardItem === 'undefined') return false
  const src = String(image.src || '')
  const imgNode = image.node && image.node.tagName === 'IMG' ? image.node : null
  let blob = null

  if (src && typeof fetch === 'function') {
    try {
      const response = await fetch(src)
      if (response && response.ok) {
        const fetched = await response.blob()
        if (fetched && fetched.type === 'image/png') blob = fetched
      }
    } catch (error) {
      /* Fall back to canvas conversion. */
    }
  }

  if (!blob && imgNode && typeof document !== 'undefined') {
    try {
      const width = Number(imgNode.naturalWidth) || Number(imgNode.width) || 0
      const height = Number(imgNode.naturalHeight) || Number(imgNode.height) || 0
      if (width > 0 && height > 0) {
        const canvas = document.createElement('canvas')
        canvas.width = width
        canvas.height = height
        const ctx2d = canvas.getContext('2d')
        if (ctx2d) {
          ctx2d.drawImage(imgNode, 0, 0, width, height)
          blob = await new Promise((resolve) => {
            if (typeof canvas.toBlob === 'function') {
              canvas.toBlob((out) => resolve(out || null), 'image/png')
            } else {
              resolve(null)
            }
          })
        }
      }
    } catch (error) {
      blob = null
    }
  }

  if (!blob) return false
  try {
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })])
    return true
  } catch (error) {
    return false
  }
}

/** Register Trash window file-entry, workspace, session, and blank context-menu items. */
export function registerTrashContextMenus(registry, deps) {
  if (!registry || typeof registry.registerMany !== 'function') return () => {}
  const TRASH_JOB_KINDS = new Set([
    'trashRestore',
    'trashDelete',
    'trashEmpty',
    'workspaceTrashRestore',
    'workspaceTrashForget',
    'workspaceTrashEmpty',
    'sessionTrashRestore',
    'sessionTrashPurge',
    'sessionTrashEmpty',
  ])
  const t = deps.t || ((k) => k)
  const getState = typeof deps.getState === 'function' ? deps.getState : null
  const mutations = deps.mutations || null
  const loadTrash = typeof deps.loadTrash === 'function' ? deps.loadTrash : null
  const restoreWorkspaces = typeof deps.restoreWorkspaces === 'function' ? deps.restoreWorkspaces : null
  const confirmRestoreWorkspaces =
    typeof deps.confirmRestoreWorkspaces === 'function' ? deps.confirmRestoreWorkspaces : null
  const restoreWorkspace = typeof deps.restoreWorkspace === 'function' ? deps.restoreWorkspace : null
  const forgetWorkspaces = typeof deps.forgetWorkspaces === 'function' ? deps.forgetWorkspaces : null
  const confirmForgetWorkspaces =
    typeof deps.confirmForgetWorkspaces === 'function' ? deps.confirmForgetWorkspaces : null
  const forgetWorkspace = typeof deps.forgetWorkspace === 'function' ? deps.forgetWorkspace : null
  const emptyDeletedWorkspaces = typeof deps.emptyDeletedWorkspaces === 'function' ? deps.emptyDeletedWorkspaces : null
  const getDeletedWorkspaces = typeof deps.getDeletedWorkspaces === 'function' ? deps.getDeletedWorkspaces : null
  const restoreTrashedSessions = typeof deps.restoreTrashedSessions === 'function' ? deps.restoreTrashedSessions : null
  const confirmRestoreTrashedSessions =
    typeof deps.confirmRestoreTrashedSessions === 'function' ? deps.confirmRestoreTrashedSessions : null
  const purgeTrashedSessions = typeof deps.purgeTrashedSessions === 'function' ? deps.purgeTrashedSessions : null
  const emptyTrashedSessions = typeof deps.emptyTrashedSessions === 'function' ? deps.emptyTrashedSessions : null
  const loadTrashedSessions = typeof deps.loadTrashedSessions === 'function' ? deps.loadTrashedSessions : null

  function isTrashBusy() {
    const st = getState ? getState() : null
    return Boolean(
      st &&
      Array.isArray(st.fileOps) &&
      st.fileOps.some(
        (job) => job && (job.status === 'running' || job.status === 'cancelling') && TRASH_JOB_KINDS.has(job.kind),
      ),
    )
  }

  function trashTabOf(ctx) {
    if (ctx && ctx.target && ctx.target.trashTab) return String(ctx.target.trashTab)
    const st = getState ? getState() : null
    if (st && (st.trashTab === 'workspaces' || st.trashTab === 'sessions')) return st.trashTab
    return 'files'
  }

  function trashEntriesOf(ctx) {
    const items = ctx && ctx.selection && Array.isArray(ctx.selection.items) ? ctx.selection.items : []
    if (items.length > 0) return items.filter((item) => item && item.id)
    if (ctx && ctx.target && ctx.target.entry && ctx.target.entry.id) return [ctx.target.entry]
    return []
  }

  function trashWorkspacesOf(ctx) {
    const items = ctx && ctx.selection && Array.isArray(ctx.selection.items) ? ctx.selection.items : []
    if (items.length > 0) return items.filter((item) => item && (item.id || item.path))
    if (ctx && ctx.target && ctx.target.workspace && (ctx.target.workspace.id || ctx.target.workspace.path)) {
      return [ctx.target.workspace]
    }
    return []
  }

  function trashSessionsOf(ctx) {
    const items = ctx && ctx.selection && Array.isArray(ctx.selection.items) ? ctx.selection.items : []
    if (items.length > 0) return items.filter((item) => item && (item.sessionId || item.id))
    if (ctx && ctx.target && ctx.target.session && (ctx.target.session.sessionId || ctx.target.session.id)) {
      return [ctx.target.session]
    }
    return []
  }

  return registry.registerMany([
    {
      id: 'trash.entry.restore',
      group: 'primary',
      order: 10,
      targets: ['trash-entry'],
      surfaces: ['trash-window'],
      selectionMode: 'any',
      when: (ctx) => Boolean(mutations && trashEntriesOf(ctx).length > 0),
      disabled: () => isTrashBusy(),
      label: () => t('restore'),
      execute: (ctx) => {
        if (isTrashBusy()) return
        const list = trashEntriesOf(ctx)
        if (list.length === 0 || !mutations) return
        if (typeof mutations.confirmRestoreTrashItems === 'function') mutations.confirmRestoreTrashItems(list)
        else if (typeof mutations.restoreTrashItems === 'function') mutations.restoreTrashItems(list).catch(() => {})
        else if (typeof mutations.restoreTrash === 'function') mutations.restoreTrash(list[0]).catch(() => {})
      },
    },
    {
      id: 'trash.entry.delete',
      group: 'mutate',
      order: 10,
      targets: ['trash-entry'],
      surfaces: ['trash-window'],
      selectionMode: 'any',
      when: (ctx) =>
        Boolean(
          mutations &&
          (typeof mutations.confirmDeleteTrashItems === 'function' ||
            typeof mutations.deleteTrashItems === 'function') &&
          trashEntriesOf(ctx).length > 0,
        ),
      disabled: () => isTrashBusy(),
      label: () => t('delete'),
      execute: (ctx) => {
        if (isTrashBusy()) return
        const list = trashEntriesOf(ctx)
        if (list.length === 0 || !mutations) return
        if (typeof mutations.confirmDeleteTrashItems === 'function') mutations.confirmDeleteTrashItems(list)
        else mutations.deleteTrashItems(list).catch(() => {})
      },
    },
    {
      id: 'trash.workspace.restore',
      group: 'primary',
      order: 10,
      targets: ['trash-workspace'],
      surfaces: ['trash-window'],
      selectionMode: 'any',
      when: (ctx) =>
        Boolean(
          (confirmRestoreWorkspaces || restoreWorkspaces || restoreWorkspace) && trashWorkspacesOf(ctx).length > 0,
        ),
      disabled: () => isTrashBusy(),
      label: '恢复',
      execute: (ctx) => {
        if (isTrashBusy()) return
        const list = trashWorkspacesOf(ctx)
        if (list.length === 0) return
        if (confirmRestoreWorkspaces) confirmRestoreWorkspaces(list)
        else if (restoreWorkspaces) restoreWorkspaces(list).catch(() => {})
        else if (restoreWorkspace) restoreWorkspace(list[0]).catch(() => {})
      },
    },
    {
      id: 'trash.workspace.forget',
      group: 'mutate',
      order: 10,
      targets: ['trash-workspace'],
      surfaces: ['trash-window'],
      selectionMode: 'any',
      when: (ctx) =>
        Boolean((confirmForgetWorkspaces || forgetWorkspaces || forgetWorkspace) && trashWorkspacesOf(ctx).length > 0),
      disabled: () => isTrashBusy(),
      label: '移除记录',
      execute: (ctx) => {
        if (isTrashBusy()) return
        const list = trashWorkspacesOf(ctx)
        if (list.length === 0) return
        if (confirmForgetWorkspaces) confirmForgetWorkspaces(list)
        else if (forgetWorkspaces) forgetWorkspaces(list)
        else if (forgetWorkspace) forgetWorkspace(list[0])
      },
    },
    {
      id: 'trash.session.restore',
      group: 'primary',
      order: 10,
      targets: ['trash-session'],
      surfaces: ['trash-window'],
      selectionMode: 'any',
      when: (ctx) =>
        Boolean((confirmRestoreTrashedSessions || restoreTrashedSessions) && trashSessionsOf(ctx).length > 0),
      disabled: () => isTrashBusy(),
      label: '恢复会话',
      execute: (ctx) => {
        if (isTrashBusy()) return
        const list = trashSessionsOf(ctx)
        if (list.length === 0) return
        if (confirmRestoreTrashedSessions) confirmRestoreTrashedSessions(list)
        else if (restoreTrashedSessions) restoreTrashedSessions(list).catch(() => {})
      },
    },
    {
      id: 'trash.session.purge',
      group: 'mutate',
      order: 10,
      targets: ['trash-session'],
      surfaces: ['trash-window'],
      selectionMode: 'any',
      when: (ctx) => Boolean(purgeTrashedSessions && trashSessionsOf(ctx).length > 0),
      disabled: () => isTrashBusy(),
      label: '永久删除…',
      execute: (ctx) => {
        if (isTrashBusy()) return
        const list = trashSessionsOf(ctx)
        if (list.length === 0 || !purgeTrashedSessions) return
        purgeTrashedSessions(list)
      },
    },
    {
      id: 'trash.blank.empty',
      group: 'mutate',
      order: 10,
      targets: ['blank'],
      surfaces: ['trash-window'],
      when: (ctx) => trashTabOf(ctx) === 'files' && Boolean(mutations && typeof mutations.emptyTrash === 'function'),
      label: () => t('emptyTrash'),
      execute: () => {
        if (mutations) mutations.emptyTrash()
      },
    },
    {
      id: 'trash.blank.refresh',
      group: 'view',
      order: 10,
      targets: ['blank'],
      surfaces: ['trash-window'],
      when: (ctx) => trashTabOf(ctx) === 'files' && Boolean(loadTrash && ctx.surface && ctx.surface.windowId),
      label: () => t('refresh'),
      execute: (ctx) => {
        if (loadTrash && ctx.surface && ctx.surface.windowId) loadTrash(ctx.surface.windowId)
      },
    },
    {
      id: 'trash.workspace.blank.empty',
      group: 'mutate',
      order: 10,
      targets: ['blank'],
      surfaces: ['trash-window'],
      when: (ctx) =>
        trashTabOf(ctx) === 'workspaces' &&
        Boolean(emptyDeletedWorkspaces) &&
        (!getDeletedWorkspaces || (getDeletedWorkspaces() || []).length > 0),
      label: '清空工作区记录…',
      execute: () => {
        if (emptyDeletedWorkspaces) emptyDeletedWorkspaces()
      },
    },
    {
      id: 'trash.workspace.blank.refresh',
      group: 'view',
      order: 10,
      targets: ['blank'],
      surfaces: ['trash-window'],
      when: (ctx) => trashTabOf(ctx) === 'workspaces' && Boolean(loadTrash && ctx.surface && ctx.surface.windowId),
      label: () => t('refresh'),
      execute: (ctx) => {
        if (loadTrash && ctx.surface && ctx.surface.windowId) loadTrash(ctx.surface.windowId)
      },
    },
    {
      id: 'trash.session.blank.empty',
      group: 'mutate',
      order: 10,
      targets: ['blank'],
      surfaces: ['trash-window'],
      when: (ctx) => {
        if (trashTabOf(ctx) !== 'sessions' || !emptyTrashedSessions) return false
        const st = getState ? getState() : null
        return !st || !Array.isArray(st.trashedSessions) || st.trashedSessions.length > 0
      },
      label: '清空会话回收站…',
      execute: () => {
        if (emptyTrashedSessions) emptyTrashedSessions()
      },
    },
    {
      id: 'trash.session.blank.refresh',
      group: 'view',
      order: 10,
      targets: ['blank'],
      surfaces: ['trash-window'],
      when: (ctx) =>
        trashTabOf(ctx) === 'sessions' &&
        Boolean(loadTrashedSessions || (loadTrash && ctx.surface && ctx.surface.windowId)),
      label: () => t('refresh'),
      execute: (ctx) => {
        if (loadTrashedSessions) loadTrashedSessions().catch(() => {})
        if (loadTrash && ctx.surface && ctx.surface.windowId) loadTrash(ctx.surface.windowId)
      },
    },
  ])
}

/** Register Image element context-menu items across Preview / AI / Markdown / Lightbox. */
export function registerImageContextMenus(registry, deps) {
  if (!registry || typeof registry.registerMany !== 'function') return () => {}
  const patch = deps.patch || (() => {})
  const setTip = deps.setTip || (() => {})
  const copyText = typeof deps.copyText === 'function' ? deps.copyText : null
  const addAiReferences = typeof deps.addAiReferences === 'function' ? deps.addAiReferences : null
  const showAiPanel = typeof deps.showAiPanel === 'function' ? deps.showAiPanel : null
  const focusWindowInput = typeof deps.focusWindowInput === 'function' ? deps.focusWindowInput : null
  const showInFiles = typeof deps.showInFiles === 'function' ? deps.showInFiles : null
  const rpc = typeof deps.rpc === 'function' ? deps.rpc : null

  return registry.registerMany([
    {
      id: 'image.view-original',
      group: 'primary',
      order: 10,
      targets: ['image'],
      surfaces: '*',
      when: (ctx) => {
        const image = ctx.target && ctx.target.image
        if (!image || (!image.src && !image.path)) return false
        // Already inside the full-size lightbox: no need to offer "查看原图" again.
        if (
          image.node &&
          typeof image.node.classList !== 'undefined' &&
          image.node.classList &&
          image.node.classList.contains('fm-ai-lightbox-img')
        ) {
          return false
        }
        return true
      },
      label: '查看原图',
      execute: (ctx) => {
        const image = ctx.target && ctx.target.image
        if (!image) return
        if (typeof image.openLightbox === 'function') {
          image.openLightbox()
          return
        }
        if (image.node && typeof image.node.closest === 'function') {
          const btn = image.node.closest('.fm-ai-img-frame, .fm-ai-md-img-btn')
          if (btn && typeof btn.click === 'function') {
            btn.click()
            return
          }
        }
        if (image.src) {
          patch({
            dialog: {
              kind: 'image',
              title: image.name || image.alt || '查看原图',
              src: image.src,
              alt: image.alt || image.name || '',
            },
          })
          return
        }
        if (image.path && rpc) {
          rpc('openFile', { path: image.path }).catch(() => {})
        }
      },
    },
    {
      id: 'image.ask-ai',
      group: 'ai',
      order: 10,
      targets: ['image'],
      surfaces: ['preview-panel', 'ai-panel', 'files-panel'],
      capabilities: ['ai'],
      when: (ctx) => {
        const image = ctx.target && ctx.target.image
        return Boolean(addAiReferences && ctx.surface && ctx.surface.windowId && image && image.path)
      },
      label: '问 AI',
      execute: (ctx) => {
        const image = ctx.target && ctx.target.image
        if (!image || !image.path || !ctx.surface || !ctx.surface.windowId) return
        addAiReferences(ctx.surface.windowId, [image.path])
        if (showAiPanel) showAiPanel(ctx.surface.windowId)
        if (focusWindowInput) focusWindowInput(ctx.surface.windowId)
      },
    },
    {
      id: 'image.copy',
      group: 'clipboard',
      order: 10,
      targets: ['image'],
      surfaces: '*',
      when: (ctx) => Boolean(ctx.target && ctx.target.image && ctx.target.image.src),
      label: '复制图片',
      execute: (ctx) => {
        const image = ctx.target && ctx.target.image
        copyImageToClipboard(image)
          .then((ok) => {
            setTip(ok ? '已复制图片' : '当前环境不支持直接复制图片')
          })
          .catch(() => setTip('复制图片失败'))
      },
    },
    {
      id: 'image.copy-path',
      group: 'clipboard',
      order: 20,
      targets: ['image'],
      surfaces: '*',
      when: (ctx) => Boolean(copyText && ctx.target && ctx.target.image && ctx.target.image.path),
      label: '复制路径',
      execute: (ctx) => {
        const image = ctx.target && ctx.target.image
        if (!image || !image.path || !copyText) return
        Promise.resolve(copyText(image.path))
          .then((ok) => setTip(ok === false ? '复制路径失败' : '已复制路径'))
          .catch(() => setTip('复制路径失败'))
      },
    },
    {
      id: 'image.show-in-files',
      group: 'locate',
      order: 10,
      targets: ['image'],
      surfaces: ['preview-panel', 'ai-panel', 'wm-supervisor', 'wm-center', 'wm-preview'],
      when: (ctx) => Boolean(showInFiles && ctx.target && ctx.target.image && ctx.target.image.path),
      label: '在文件视图显示',
      execute: (ctx) => {
        const image = ctx.target && ctx.target.image
        if (!image || !image.path || !showInFiles) return
        showInFiles({ path: image.path, name: image.name || '', dir: false }, null)
      },
    },
  ])
}

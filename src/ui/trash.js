// Recycle bin body: trashed files, deleted workspaces, and trashed sessions.
// Layer 1 module (`src/ui/*`): zero imports from Layer 2+ modules, zero module-level mutable state.
import { chatMiniSvg, fileCategoryForName, fileTypeMiniSvg, folderMiniSvg } from './chrome-icons.js'

export function createTrashBody(deps) {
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
  const h = deps.h
  const React = deps.React
  const getState = deps.getState
  const patch = deps.patch
  const t = deps.t
  const mutations = deps.mutations
  const loadTrash = deps.loadTrash
  const getDeletedWorkspaces = deps.getDeletedWorkspaces
  const baseName = deps.baseName
  const restoreWorkspace = typeof deps.restoreWorkspace === 'function' ? deps.restoreWorkspace : null
  const restoreWorkspaces = typeof deps.restoreWorkspaces === 'function' ? deps.restoreWorkspaces : null
  const confirmRestoreWorkspaces =
    typeof deps.confirmRestoreWorkspaces === 'function' ? deps.confirmRestoreWorkspaces : null
  const forgetWorkspace = typeof deps.forgetWorkspace === 'function' ? deps.forgetWorkspace : null
  const forgetWorkspaces = typeof deps.forgetWorkspaces === 'function' ? deps.forgetWorkspaces : null
  const confirmForgetWorkspaces =
    typeof deps.confirmForgetWorkspaces === 'function' ? deps.confirmForgetWorkspaces : null
  const emptyDeletedWorkspaces = typeof deps.emptyDeletedWorkspaces === 'function' ? deps.emptyDeletedWorkspaces : null
  const restoreTrashedSessions = typeof deps.restoreTrashedSessions === 'function' ? deps.restoreTrashedSessions : null
  const confirmRestoreTrashedSessions =
    typeof deps.confirmRestoreTrashedSessions === 'function' ? deps.confirmRestoreTrashedSessions : null
  const purgeTrashedSessions = typeof deps.purgeTrashedSessions === 'function' ? deps.purgeTrashedSessions : null
  const emptyTrashedSessions = typeof deps.emptyTrashedSessions === 'function' ? deps.emptyTrashedSessions : null
  const loadTrashedSessions = typeof deps.loadTrashedSessions === 'function' ? deps.loadTrashedSessions : null
  const contextMenu = deps.contextMenu || null
  const drag = deps.drag || null

  // Per-instance imperative shortcut controller (closure-scoped, zero module-level state).
  const controller = { selectAll: () => false, deleteSelected: () => false }

  function applySelectionClick(event, id, validIds, anchorId, setSelectedIds, setAnchorId) {
    if (!id) return
    if (event && event.shiftKey && anchorId) {
      const from = validIds.indexOf(anchorId)
      const to = validIds.indexOf(id)
      if (from >= 0 && to >= 0) {
        const [start, end] = from <= to ? [from, to] : [to, from]
        setSelectedIds(validIds.slice(start, end + 1))
        return
      }
    }
    if (event && (event.ctrlKey || event.metaKey)) {
      setSelectedIds((prev) => (prev.includes(id) ? prev.filter((itemId) => itemId !== id) : prev.concat([id])))
      setAnchorId(id)
      return
    }
    setSelectedIds([id])
    setAnchorId(id)
  }

  function TrashBody(props) {
    const win = props.win
    const state = getState()
    const tab = state.trashTab === 'workspaces' ? 'workspaces' : state.trashTab === 'sessions' ? 'sessions' : 'files'
    const entries = win.entries || []
    const workspaces = getDeletedWorkspaces() || []
    const trashedSessions = Array.isArray(state.trashedSessions) ? state.trashedSessions : []

    const useStateSafe = React && typeof React.useState === 'function' ? React.useState : (init) => [init, () => {}]
    const useRefSafe = React && typeof React.useRef === 'function' ? React.useRef : (init) => ({ current: init })
    const useEffectSafe = React && typeof React.useEffect === 'function' ? React.useEffect : null

    const [selectedIds, setSelectedIds] = useStateSafe([])
    const [anchorId, setAnchorId] = useStateSafe(null)
    const [selectedWsIds, setSelectedWsIds] = useStateSafe([])
    const [wsAnchorId, setWsAnchorId] = useStateSafe(null)
    const [selectedSessionIds, setSelectedSessionIds] = useStateSafe([])
    const [sessionAnchorId, setSessionAnchorId] = useStateSafe(null)

    const listRef = useRefSafe(null)
    const suppressClickRef = useRefSafe(false)

    const wsKeyOf = (item) => (item && (item.id || item.path) ? String(item.id || item.path) : '')
    const sessionKeyOf = (item) => (item && (item.sessionId || item.id) ? String(item.sessionId || item.id) : '')

    const validEntryIds = entries.map((item) => String(item && item.id ? item.id : '')).filter(Boolean)
    const entrySig = validEntryIds.join('\u0000')
    const validWsIds = workspaces.map(wsKeyOf).filter(Boolean)
    const wsSig = validWsIds.join('\u0000')
    const validSessionIds = trashedSessions.map(sessionKeyOf).filter(Boolean)
    const sessionSig = validSessionIds.join('\u0000')

    if (useEffectSafe) {
      useEffectSafe(() => {
        const validSet = new Set(validEntryIds)
        setSelectedIds((prev) => {
          const next = (Array.isArray(prev) ? prev : []).filter((id) => validSet.has(id))
          return next.length === prev.length ? prev : next
        })
        setAnchorId((prev) => (prev && validSet.has(prev) ? prev : null))
      }, [entrySig])

      useEffectSafe(() => {
        const validSet = new Set(validWsIds)
        setSelectedWsIds((prev) => {
          const next = (Array.isArray(prev) ? prev : []).filter((id) => validSet.has(id))
          return next.length === prev.length ? prev : next
        })
        setWsAnchorId((prev) => (prev && validSet.has(prev) ? prev : null))
      }, [wsSig])

      useEffectSafe(() => {
        const validSet = new Set(validSessionIds)
        setSelectedSessionIds((prev) => {
          const next = (Array.isArray(prev) ? prev : []).filter((id) => validSet.has(id))
          return next.length === prev.length ? prev : next
        })
        setSessionAnchorId((prev) => (prev && validSet.has(prev) ? prev : null))
      }, [sessionSig])
    }

    const selectedSet = new Set(selectedIds)
    const selectedEntries = entries.filter((item) => item && selectedSet.has(String(item.id)))
    const selectedWsSet = new Set(selectedWsIds)
    const selectedWorkspaces = workspaces.filter((item) => item && selectedWsSet.has(wsKeyOf(item)))
    const selectedSessionSet = new Set(selectedSessionIds)
    const selectedSessionItems = trashedSessions.filter((item) => item && selectedSessionSet.has(sessionKeyOf(item)))

    const activeSelectedCount =
      tab === 'files'
        ? selectedEntries.length
        : tab === 'workspaces'
          ? selectedWorkspaces.length
          : selectedSessionItems.length
    const trashBusy =
      Array.isArray(state.fileOps) &&
      state.fileOps.some(
        (job) => job && (job.status === 'running' || job.status === 'cancelling') && TRASH_JOB_KINDS.has(job.kind),
      )

    function selectEntry(event, item) {
      if (!item || !item.id) return
      applySelectionClick(event, String(item.id), validEntryIds, anchorId, setSelectedIds, setAnchorId)
    }

    function selectWorkspace(event, item) {
      const id = wsKeyOf(item)
      if (!id) return
      applySelectionClick(event, id, validWsIds, wsAnchorId, setSelectedWsIds, setWsAnchorId)
    }

    function selectSession(event, item) {
      const id = sessionKeyOf(item)
      if (!id) return
      applySelectionClick(event, id, validSessionIds, sessionAnchorId, setSelectedSessionIds, setSessionAnchorId)
    }

    function clearActiveSelection() {
      if (tab === 'files') {
        if (selectedIds.length > 0) setSelectedIds([])
      } else if (tab === 'workspaces') {
        if (selectedWsIds.length > 0) setSelectedWsIds([])
      } else {
        if (selectedSessionIds.length > 0) setSelectedSessionIds([])
      }
    }

    function setActiveTabSelection(nextIds, nextAnchor) {
      if (tab === 'files') {
        setSelectedIds(nextIds)
        if (nextAnchor !== undefined) setAnchorId(nextAnchor)
      } else if (tab === 'workspaces') {
        setSelectedWsIds(nextIds)
        if (nextAnchor !== undefined) setWsAnchorId(nextAnchor)
      } else {
        setSelectedSessionIds(nextIds)
        if (nextAnchor !== undefined) setSessionAnchorId(nextAnchor)
      }
    }

    function runRestore(targetEntries) {
      if (trashBusy) return
      const list = Array.isArray(targetEntries) ? targetEntries : selectedEntries
      if (list.length === 0) return
      if (typeof mutations.confirmRestoreTrashItems === 'function') {
        mutations.confirmRestoreTrashItems(list)
      } else if (typeof mutations.restoreTrashItems === 'function') {
        mutations.restoreTrashItems(list).catch(() => {})
      } else if (typeof mutations.restoreTrash === 'function') {
        mutations.restoreTrash(list[0]).catch(() => {})
      }
    }

    function runDelete(targetEntries) {
      if (trashBusy) return
      const list = Array.isArray(targetEntries) ? targetEntries : selectedEntries
      if (list.length === 0) return
      if (typeof mutations.confirmDeleteTrashItems === 'function') {
        mutations.confirmDeleteTrashItems(list)
      } else if (typeof mutations.deleteTrashItems === 'function') {
        mutations.deleteTrashItems(list).catch(() => {})
      }
    }

    function runWorkspaceRestore(targetWorkspaces) {
      if (trashBusy) return
      const list = Array.isArray(targetWorkspaces) ? targetWorkspaces : selectedWorkspaces
      if (list.length === 0) return
      if (confirmRestoreWorkspaces) {
        confirmRestoreWorkspaces(list)
      } else if (restoreWorkspaces) {
        restoreWorkspaces(list).catch(() => {})
      } else if (restoreWorkspace) {
        Promise.all(list.map((entry) => restoreWorkspace(entry).catch(() => {}))).catch(() => {})
      }
    }

    function runWorkspaceForget(targetWorkspaces) {
      if (trashBusy) return
      const list = Array.isArray(targetWorkspaces) ? targetWorkspaces : selectedWorkspaces
      if (list.length === 0) return
      if (confirmForgetWorkspaces) {
        confirmForgetWorkspaces(list)
      } else if (forgetWorkspaces) {
        forgetWorkspaces(list)
      } else if (forgetWorkspace) {
        for (const entry of list) forgetWorkspace(entry)
      }
    }

    function runSessionRestore(targetSessions) {
      if (trashBusy) return
      const list = Array.isArray(targetSessions) ? targetSessions : selectedSessionItems
      if (list.length === 0) return
      if (confirmRestoreTrashedSessions) {
        confirmRestoreTrashedSessions(list)
      } else if (restoreTrashedSessions) {
        restoreTrashedSessions(list).catch(() => {})
      }
    }

    function runSessionPurge(targetSessions) {
      if (trashBusy) return
      const list = Array.isArray(targetSessions) ? targetSessions : selectedSessionItems
      if (list.length === 0 || !purgeTrashedSessions) return
      purgeTrashedSessions(list)
    }

    controller.selectAll = () => {
      if (tab === 'files') {
        if (validEntryIds.length === 0) return false
        setSelectedIds(validEntryIds.slice())
        setAnchorId(validEntryIds[0] || null)
        return true
      }
      if (tab === 'workspaces') {
        if (validWsIds.length === 0) return false
        setSelectedWsIds(validWsIds.slice())
        setWsAnchorId(validWsIds[0] || null)
        return true
      }
      if (validSessionIds.length === 0) return false
      setSelectedSessionIds(validSessionIds.slice())
      setSessionAnchorId(validSessionIds[0] || null)
      return true
    }

    controller.deleteSelected = () => {
      if (trashBusy) return false
      if (tab === 'files') {
        if (selectedEntries.length === 0) return false
        runDelete(selectedEntries)
        return true
      }
      if (tab === 'workspaces') {
        if (selectedWorkspaces.length === 0) return false
        runWorkspaceForget(selectedWorkspaces)
        return true
      }
      if (selectedSessionItems.length === 0) return false
      runSessionPurge(selectedSessionItems)
      return true
    }

    function onListPointerDown(event) {
      if (!event || event.button !== 0) return
      if (typeof window === 'undefined' || typeof document === 'undefined') return
      const target = event.target
      if (target && typeof target.closest === 'function' && target.closest('button, input, textarea, select, a')) return
      const body = listRef.current || event.currentTarget
      if (!body || typeof body.getBoundingClientRect !== 'function') return

      const origin = { x: Number(event.clientX) || 0, y: Number(event.clientY) || 0 }
      const additive = Boolean(event.ctrlKey || event.metaKey || event.shiftKey)
      const currentTabIds = tab === 'files' ? selectedIds : tab === 'workspaces' ? selectedWsIds : selectedSessionIds
      const baseIds = additive ? currentTabIds.slice() : []
      const baseSet = new Set(baseIds)
      const startBounds = body.getBoundingClientRect()
      const originContent = {
        x: origin.x - startBounds.left + (Number(body.scrollLeft) || 0),
        y: origin.y - startBounds.top + (Number(body.scrollTop) || 0),
      }

      let active = false
      let box = null
      let frame = 0
      let running = true
      let last = { x: origin.x, y: origin.y }
      let selectionKey = ''
      const previousSelect = document.body ? document.body.style.userSelect : ''

      const applyMarqueeSelection = (liveBody) => {
        const bounds = liveBody.getBoundingClientRect()
        const scrollLeft = Number(liveBody.scrollLeft) || 0
        const scrollTop = Number(liveBody.scrollTop) || 0
        const currentContent = {
          x: last.x - bounds.left + scrollLeft,
          y: last.y - bounds.top + scrollTop,
        }
        const boxContent = {
          left: Math.min(originContent.x, currentContent.x),
          right: Math.max(originContent.x, currentContent.x),
          top: Math.min(originContent.y, currentContent.y),
          bottom: Math.max(originContent.y, currentContent.y),
        }
        const hit = []
        const nodes =
          typeof liveBody.querySelectorAll === 'function' ? liveBody.querySelectorAll('[data-fm-trash-item-id]') : []
        for (const item of nodes) {
          const r = item.getBoundingClientRect()
          const itemTop = r.top - bounds.top + scrollTop
          const itemBottom = r.bottom - bounds.top + scrollTop
          const itemLeft = r.left - bounds.left + scrollLeft
          const itemRight = r.right - bounds.left + scrollLeft
          if (itemRight < boxContent.left || itemLeft > boxContent.right) continue
          if (itemBottom < boxContent.top || itemTop > boxContent.bottom) continue
          const id = item.getAttribute('data-fm-trash-item-id') || ''
          if (id) hit.push(id)
        }
        const merged = additive ? baseIds.concat(hit.filter((id) => !baseSet.has(id))) : hit
        const nextKey = merged.join('\u0000')
        if (nextKey === selectionKey) return
        selectionKey = nextKey
        setActiveTabSelection(merged, merged.length ? merged[0] : null)
      }

      const tick = () => {
        if (!running || !active) return
        const liveBody = listRef.current || body
        const bounds = liveBody.getBoundingClientRect()
        const scrollLeft = Number(liveBody.scrollLeft) || 0
        const scrollTop = Number(liveBody.scrollTop) || 0
        const originViewY = originContent.y - scrollTop + bounds.top
        const originViewX = originContent.x - scrollLeft + bounds.left
        const left = Math.min(originViewX, last.x)
        const top = Math.min(originViewY, last.y)
        const width = Math.abs(last.x - originViewX)
        const height = Math.abs(last.y - originViewY)
        const clippedLeft = Math.max(left, bounds.left)
        const clippedTop = Math.max(top, bounds.top)
        const clippedRight = Math.min(left + width, bounds.right)
        const clippedBottom = Math.min(top + height, bounds.bottom)
        if (box) {
          box.style.left = clippedLeft + 'px'
          box.style.top = clippedTop + 'px'
          box.style.width = Math.max(0, clippedRight - clippedLeft) + 'px'
          box.style.height = Math.max(0, clippedBottom - clippedTop) + 'px'
          box.style.display = clippedRight > clippedLeft && clippedBottom > clippedTop ? 'block' : 'none'
          box.style.borderTopWidth = originViewY < bounds.top ? '0px' : '1px'
          box.style.borderBottomWidth = originViewY > bounds.bottom ? '0px' : '1px'
          box.style.borderLeftWidth = originViewX < bounds.left ? '0px' : '1px'
          box.style.borderRightWidth = originViewX > bounds.right ? '0px' : '1px'
        }
        const edge = Math.min(48, Math.max(24, bounds.height * 0.1))
        if (last.y < bounds.top + edge) {
          liveBody.scrollTop = Math.max(0, scrollTop - 14)
        } else if (last.y > bounds.bottom - edge) {
          const maxScroll = Math.max(0, (Number(liveBody.scrollHeight) || 0) - (Number(liveBody.clientHeight) || 0))
          if (scrollTop < maxScroll) liveBody.scrollTop = Math.min(maxScroll, scrollTop + 14)
        }
        applyMarqueeSelection(liveBody)
        if (typeof requestAnimationFrame === 'function') frame = requestAnimationFrame(tick)
      }

      const startBox = () => {
        if (active) return
        active = true
        suppressClickRef.current = true
        if (document.body) {
          box = document.createElement('div')
          box.className = 'fm-marquee'
          box.style.cssText =
            'position:fixed;border:1px solid var(--dsw-alias-brand-primary,#4d6bfe);background:rgba(64,128,255,.14);border-radius:4px;pointer-events:none;z-index:600'
          document.body.appendChild(box)
          document.body.style.userSelect = 'none'
        }
        if (typeof requestAnimationFrame === 'function') frame = requestAnimationFrame(tick)
        else tick()
      }

      const onMove = (moveEvent) => {
        last = { x: Number(moveEvent.clientX) || 0, y: Number(moveEvent.clientY) || 0 }
        if (!active && (Math.abs(last.x - origin.x) > 3 || Math.abs(last.y - origin.y) > 3)) {
          startBox()
        }
        if (active && typeof moveEvent.preventDefault === 'function') moveEvent.preventDefault()
      }

      const cleanup = () => {
        running = false
        if (frame && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame)
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', cleanup)
        window.removeEventListener('pointercancel', cleanup)
        if (box && box.parentNode) box.parentNode.removeChild(box)
        if (document.body) document.body.style.userSelect = previousSelect
        if (active) {
          applyMarqueeSelection(listRef.current || body)
          setTimeout(() => {
            suppressClickRef.current = false
          }, 0)
        }
      }

      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', cleanup)
      window.addEventListener('pointercancel', cleanup)
    }

    function consumeSuppressedClick(event) {
      if (!suppressClickRef.current) return false
      suppressClickRef.current = false
      if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
      return true
    }

    function onRowContextMenu(event, item) {
      if (!item || !item.id) return
      event.preventDefault()
      event.stopPropagation()
      const id = String(item.id)
      let activeEntries = selectedEntries
      if (!selectedSet.has(id)) {
        setSelectedIds([id])
        setAnchorId(id)
        activeEntries = [item]
      }
      if (contextMenu && typeof contextMenu.openAt === 'function') {
        contextMenu.openAt(event, {
          target: { kind: 'trash-entry', entry: item, trashTab: 'files' },
          surface: { kind: 'trash-window', windowId: win.id, window: win },
          selection: {
            mode: activeEntries.length > 1 ? 'multi' : 'single',
            count: activeEntries.length,
            items: activeEntries,
          },
        })
        return
      }
      patch({
        menu: {
          x: Number(event.clientX) || 0,
          y: Number(event.clientY) || 0,
          items: [
            { id: 'trash.restore', label: t('restore'), onClick: () => runRestore(activeEntries) },
            { separator: true },
            { id: 'trash.delete', label: t('delete'), onClick: () => runDelete(activeEntries) },
          ],
        },
      })
    }

    function onWorkspaceRowContextMenu(event, item) {
      const id = wsKeyOf(item)
      if (!id) return
      event.preventDefault()
      event.stopPropagation()
      let activeWorkspaces = selectedWorkspaces
      if (!selectedWsSet.has(id)) {
        setSelectedWsIds([id])
        setWsAnchorId(id)
        activeWorkspaces = [item]
      }
      if (contextMenu && typeof contextMenu.openAt === 'function') {
        contextMenu.openAt(event, {
          target: { kind: 'trash-workspace', workspace: item, trashTab: 'workspaces' },
          surface: { kind: 'trash-window', windowId: win.id, window: win },
          selection: {
            mode: activeWorkspaces.length > 1 ? 'multi' : 'single',
            count: activeWorkspaces.length,
            items: activeWorkspaces,
          },
        })
        return
      }
      patch({
        menu: {
          x: Number(event.clientX) || 0,
          y: Number(event.clientY) || 0,
          items: [
            { id: 'trash.workspace.restore', label: '恢复', onClick: () => runWorkspaceRestore(activeWorkspaces) },
            { separator: true },
            { id: 'trash.workspace.forget', label: '移除记录', onClick: () => runWorkspaceForget(activeWorkspaces) },
          ],
        },
      })
    }

    function onSessionRowContextMenu(event, item) {
      const id = sessionKeyOf(item)
      if (!id) return
      event.preventDefault()
      event.stopPropagation()
      let activeItems = selectedSessionItems
      if (!selectedSessionSet.has(id)) {
        setSelectedSessionIds([id])
        setSessionAnchorId(id)
        activeItems = [item]
      }
      if (contextMenu && typeof contextMenu.openAt === 'function') {
        contextMenu.openAt(event, {
          target: { kind: 'trash-session', session: item, trashTab: 'sessions' },
          surface: { kind: 'trash-window', windowId: win.id, window: win },
          selection: {
            mode: activeItems.length > 1 ? 'multi' : 'single',
            count: activeItems.length,
            items: activeItems,
          },
        })
        return
      }
      patch({
        menu: {
          x: Number(event.clientX) || 0,
          y: Number(event.clientY) || 0,
          items: [
            { id: 'session-trash.restore', label: '恢复会话', onClick: () => runSessionRestore(activeItems) },
            { separator: true },
            { id: 'session-trash.purge', label: '永久删除…', onClick: () => runSessionPurge(activeItems) },
          ],
        },
      })
    }

    function onBlankContextMenu(event) {
      event.preventDefault()
      event.stopPropagation()
      if (contextMenu && typeof contextMenu.openAt === 'function') {
        contextMenu.openAt(event, {
          target: { kind: 'blank', directory: '', trashTab: tab },
          surface: { kind: 'trash-window', windowId: win.id, window: win },
        })
        return
      }
      if (tab === 'sessions') {
        patch({
          menu: {
            x: Number(event.clientX) || 0,
            y: Number(event.clientY) || 0,
            items: [
              {
                id: 'session-trash.empty',
                label: '清空会话回收站…',
                disabled: trashedSessions.length === 0,
                onClick: () => {
                  if (emptyTrashedSessions) emptyTrashedSessions()
                },
              },
              { separator: true },
              {
                id: 'session-trash.refresh',
                label: t('refresh'),
                onClick: () => {
                  if (loadTrashedSessions) loadTrashedSessions().catch(() => {})
                },
              },
            ],
          },
        })
        return
      }
      if (tab === 'workspaces') {
        patch({
          menu: {
            x: Number(event.clientX) || 0,
            y: Number(event.clientY) || 0,
            items: [
              {
                id: 'workspace-trash.empty',
                label: '清空工作区记录…',
                disabled: workspaces.length === 0,
                onClick: () => {
                  if (emptyDeletedWorkspaces) emptyDeletedWorkspaces()
                },
              },
              { separator: true },
              {
                id: 'workspace-trash.refresh',
                label: t('refresh'),
                onClick: () => loadTrash(win.id),
              },
            ],
          },
        })
        return
      }
      patch({
        menu: {
          x: Number(event.clientX) || 0,
          y: Number(event.clientY) || 0,
          items: [
            { id: 'trash.empty', label: t('emptyTrash'), onClick: mutations.emptyTrash },
            { separator: true },
            { id: 'trash.refresh', label: t('refresh'), onClick: () => loadTrash(win.id) },
          ],
        },
      })
    }

    function isFileDragActive() {
      if (!drag || typeof drag.isEmpty !== 'function' || drag.isEmpty()) return false
      if (typeof drag.isToasterDragging === 'function' && drag.isToasterDragging()) return false
      return true
    }

    function trashDropTargetEl(event) {
      const node = event && event.currentTarget
      if (node && typeof node.closest === 'function') {
        const frame = node.closest('.fm-win')
        if (frame) return frame
      }
      return node || null
    }

    return h(
      'div',
      {
        className: 'fm-win-body fm-trash-body',
        'data-fm-trash-body': '1',
        onClick: (event) => {
          if (consumeSuppressedClick(event)) return
          patch({ menu: null })
          clearActiveSelection()
        },
        onContextMenu: onBlankContextMenu,
        onDragEnter: (event) => {
          if (!isFileDragActive()) return
          event.preventDefault()
          event.stopPropagation()
          if (typeof drag.setTarget === 'function') {
            drag.setTarget(trashDropTargetEl(event), t('trash'), 'fm-trash-drop-target', '移入 ')
          }
        },
        onDragOver: (event) => {
          if (!isFileDragActive()) return
          event.preventDefault()
          event.stopPropagation()
          if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
          if (typeof drag.setTarget === 'function') {
            drag.setTarget(trashDropTargetEl(event), t('trash'), 'fm-trash-drop-target', '移入 ')
          }
        },
        onDragLeave: (event) => {
          const related = event && event.relatedTarget
          if (
            related &&
            event.currentTarget &&
            typeof event.currentTarget.contains === 'function' &&
            event.currentTarget.contains(related)
          ) {
            return
          }
          if (drag && typeof drag.clearTarget === 'function') drag.clearTarget()
        },
        onDrop: (event) => {
          if (drag && typeof drag.clearTarget === 'function') drag.clearTarget()
          if (drag && typeof drag.hideTip === 'function') drag.hideTip()
          if (!isFileDragActive()) return
          event.preventDefault()
          event.stopPropagation()
          const paths = typeof drag.getSelection === 'function' ? drag.getSelection().slice() : []
          if (typeof drag.reset === 'function') drag.reset()
          if (paths.length === 0 || !mutations) return
          if (typeof mutations.trashPaths === 'function') mutations.trashPaths(paths)
          else if (typeof mutations.trashSelection === 'function') mutations.trashSelection()
        },
      },
      h(
        'div',
        {
          className: 'fm-trash-tools',
          onClick: (event) => event.stopPropagation(),
          onPointerDown: (event) => event.stopPropagation(),
        },
        h(
          'button',
          {
            type: 'button',
            className: 'fm-tab' + (tab === 'files' ? ' active' : ''),
            'data-fm-trash-tab': 'files',
            onClick: () => patch({ trashTab: 'files' }),
          },
          '文件' + (entries.length ? ' ' + entries.length : ''),
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'fm-tab' + (tab === 'workspaces' ? ' active' : ''),
            'data-fm-trash-tab': 'workspaces',
            onClick: () => patch({ trashTab: 'workspaces' }),
          },
          '工作区' + (workspaces.length ? ' ' + workspaces.length : ''),
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'fm-tab' + (tab === 'sessions' ? ' active' : ''),
            'data-fm-trash-tab': 'sessions',
            onClick: () => {
              patch({ trashTab: 'sessions' })
              if (loadTrashedSessions) loadTrashedSessions().catch(() => {})
            },
          },
          '会话' + (trashedSessions.length ? ' ' + trashedSessions.length : ''),
        ),
        h('span', { className: 'fm-spacer' }),
        h(
          'span',
          {
            className: 'fm-file-selected' + (activeSelectedCount === 0 ? ' is-empty' : ''),
            'data-fm-trash-selected-count': '1',
            title: '已选 ' + activeSelectedCount + ' 项',
          },
          '已选 ' + activeSelectedCount,
        ),
        tab === 'files'
          ? h(
              'button',
              {
                type: 'button',
                className: 'fm-dialog-btn',
                'data-fm-trash-action': 'restore',
                disabled: trashBusy || selectedEntries.length === 0,
                onClick: () => runRestore(selectedEntries),
              },
              t('restore'),
            )
          : null,
        tab === 'files'
          ? h(
              'button',
              {
                type: 'button',
                className: 'fm-dialog-btn',
                'data-fm-trash-action': 'delete',
                title: '将选中文件移入系统回收站',
                disabled: trashBusy || selectedEntries.length === 0,
                onClick: () => runDelete(selectedEntries),
              },
              t('delete'),
            )
          : null,
        tab === 'files'
          ? h(
              'button',
              {
                type: 'button',
                className: 'fm-dialog-btn',
                'data-fm-trash-action': 'empty',
                disabled: trashBusy,
                onClick: () => {
                  if (!trashBusy && mutations && typeof mutations.emptyTrash === 'function') mutations.emptyTrash()
                },
              },
              t('emptyTrash'),
            )
          : null,
        tab === 'workspaces'
          ? h(
              'button',
              {
                type: 'button',
                className: 'fm-dialog-btn',
                'data-fm-trash-ws-action': 'restore',
                disabled: trashBusy || selectedWorkspaces.length === 0,
                onClick: () => runWorkspaceRestore(selectedWorkspaces),
              },
              '恢复',
            )
          : null,
        tab === 'workspaces'
          ? h(
              'button',
              {
                type: 'button',
                className: 'fm-dialog-btn',
                'data-fm-trash-ws-action': 'forget',
                title: '从回收站列表移除选中工作区记录',
                disabled: trashBusy || selectedWorkspaces.length === 0,
                onClick: () => runWorkspaceForget(selectedWorkspaces),
              },
              '移除记录',
            )
          : null,
        tab === 'workspaces'
          ? h(
              'button',
              {
                type: 'button',
                className: 'fm-dialog-btn',
                'data-fm-trash-ws-action': 'empty',
                disabled: trashBusy || workspaces.length === 0,
                onClick: () => {
                  if (!trashBusy && emptyDeletedWorkspaces) emptyDeletedWorkspaces()
                },
              },
              '清空记录',
            )
          : null,
        tab === 'sessions'
          ? h(
              'button',
              {
                type: 'button',
                className: 'fm-dialog-btn',
                'data-fm-trash-session-action': 'restore',
                disabled: trashBusy || selectedSessionItems.length === 0,
                onClick: () => runSessionRestore(selectedSessionItems),
              },
              '恢复',
            )
          : null,
        tab === 'sessions'
          ? h(
              'button',
              {
                type: 'button',
                className: 'fm-dialog-btn',
                'data-fm-trash-session-action': 'purge',
                title: '二次确认后永久删除选中会话',
                disabled: trashBusy || selectedSessionItems.length === 0,
                onClick: () => runSessionPurge(selectedSessionItems),
              },
              '永久删除',
            )
          : null,
        tab === 'sessions'
          ? h(
              'button',
              {
                type: 'button',
                className: 'fm-dialog-btn',
                'data-fm-trash-session-action': 'empty',
                disabled: trashBusy || trashedSessions.length === 0,
                onClick: () => {
                  if (!trashBusy && emptyTrashedSessions) emptyTrashedSessions()
                },
              },
              '清空会话',
            )
          : null,
        h(
          'button',
          {
            type: 'button',
            className: 'fm-icon-btn',
            title: t('refresh'),
            onClick: () => {
              loadTrash(win.id)
              if (loadTrashedSessions) loadTrashedSessions().catch(() => {})
            },
          },
          '⟳',
        ),
      ),
      win.error ? h('div', { className: 'fm-note' }, win.error) : null,
      h(
        'div',
        {
          ref: listRef,
          className: 'fm-trash-list',
          'data-fm-trash-list': '1',
          onPointerDown: onListPointerDown,
          onClick: (event) => {
            if (consumeSuppressedClick(event)) return
            event.stopPropagation()
            patch({ menu: null })
            clearActiveSelection()
          },
          onContextMenu: onBlankContextMenu,
        },
        tab === 'files'
          ? entries.length === 0
            ? h('div', { className: 'fm-note' }, t('trashEmpty'))
            : entries.map((item) => {
                const id = String(item.id)
                const selected = selectedSet.has(id)
                return h(
                  'div',
                  {
                    key: id,
                    className: 'fm-trash-row' + (selected ? ' sel' : ''),
                    'data-fm-trash-row': id,
                    'data-fm-trash-item-id': id,
                    'aria-selected': selected ? 'true' : 'false',
                    onClick: (event) => {
                      if (consumeSuppressedClick(event)) return
                      event.stopPropagation()
                      patch({ menu: null })
                      selectEntry(event, item)
                    },
                    onContextMenu: (event) => onRowContextMenu(event, item),
                  },
                  h(
                    'span',
                    { className: 'fm-trash-ico' },
                    item.dir ? folderMiniSvg(h, { size: 15 }) : fileTypeMiniSvg(h, fileCategoryForName(item.name), 15),
                  ),
                  h('span', { className: 'fm-trash-name', title: item.name }, item.name),
                  h('span', { className: 'fm-trash-origin', title: item.originalPath }, item.originalPath),
                )
              })
          : tab === 'workspaces'
            ? workspaces.length === 0
              ? h('div', { className: 'fm-note' }, '没有已删除的工作区')
              : workspaces.map((item) => {
                  const id = wsKeyOf(item)
                  const selected = selectedWsSet.has(id)
                  return h(
                    'div',
                    {
                      key: id,
                      className: 'fm-trash-row' + (selected ? ' sel' : ''),
                      'data-fm-trash-ws-row': id,
                      'data-fm-trash-item-id': id,
                      'aria-selected': selected ? 'true' : 'false',
                      onClick: (event) => {
                        if (consumeSuppressedClick(event)) return
                        event.stopPropagation()
                        patch({ menu: null })
                        selectWorkspace(event, item)
                      },
                      onContextMenu: (event) => onWorkspaceRowContextMenu(event, item),
                    },
                    h('span', { className: 'fm-trash-ico' }, folderMiniSvg(h, { accent: true, size: 15 })),
                    h('span', { className: 'fm-trash-name', title: item.path }, item.title || baseName(item.path)),
                    h('span', { className: 'fm-trash-origin', title: item.path }, item.path),
                  )
                })
            : trashedSessions.length === 0
              ? h('div', { className: 'fm-note' }, '没有已删除的会话')
              : trashedSessions.map((item) => {
                  const sid = sessionKeyOf(item)
                  const selected = selectedSessionSet.has(sid)
                  const childCount = Array.isArray(item.childSessionIds) ? item.childSessionIds.length : 0
                  const sidechatCount = Array.isArray(item.sidechatSessionIds) ? item.sidechatSessionIds.length : 0
                  const orphanBadgeLabel =
                    item.orphanKind === 'orphan-subagent'
                      ? '孤儿子智能体'
                      : item.orphanKind === 'orphan-sidechat'
                        ? '孤儿 Sidechat'
                        : item.orphanKind === 'stray-toaster'
                          ? '面包机残留'
                          : item.orphanKind === 'stray-prism'
                            ? '棱镜残留'
                            : ''
                  const originText = item.orphanReason
                    ? item.orphanReason + (item.workspacePath ? ' · ' + item.workspacePath : '')
                    : item.workspacePath || '未记录原工作区'
                  return h(
                    'div',
                    {
                      key: sid,
                      className: 'fm-trash-row' + (selected ? ' sel' : ''),
                      'data-fm-trash-session-row': sid,
                      'data-fm-trash-item-id': sid,
                      'data-orphan-kind': item.orphanKind || undefined,
                      'aria-selected': selected ? 'true' : 'false',
                      onClick: (event) => {
                        if (consumeSuppressedClick(event)) return
                        event.stopPropagation()
                        patch({ menu: null })
                        selectSession(event, item)
                      },
                      onContextMenu: (event) => onSessionRowContextMenu(event, item),
                    },
                    h('span', { className: 'fm-trash-ico' }, chatMiniSvg(h, { size: 14 })),
                    h('span', { className: 'fm-trash-name', title: item.title || sid }, item.title || sid),
                    orphanBadgeLabel
                      ? h(
                          'span',
                          {
                            className: 'fm-trash-badge is-orphan is-' + item.orphanKind,
                            title: item.orphanReason || orphanBadgeLabel,
                          },
                          orphanBadgeLabel,
                        )
                      : null,
                    childCount > 0
                      ? h(
                          'span',
                          { className: 'fm-trash-badge', title: `含 ${childCount} 个关联子智能体会话` },
                          '+' + childCount + ' 子智能体',
                        )
                      : null,
                    sidechatCount > 0
                      ? h(
                          'span',
                          { className: 'fm-trash-badge', title: `含 ${sidechatCount} 个关联顺便提问会话` },
                          '+' + sidechatCount + ' 顺便问',
                        )
                      : null,
                    h('span', { className: 'fm-trash-origin', title: originText }, originText),
                  )
                }),
      ),
    )
  }

  return {
    TrashBody,
    selectAll: () => controller.selectAll(),
    deleteSelected: () => controller.deleteSelected(),
  }
}

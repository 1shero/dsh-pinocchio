// Draggable, top/bottom resizable workspace dock with topbar docking mode.
// Zero module-level mutable state; high-frequency drags mutate DOM styles
// directly and commit once on release (pitfalls #4, #17, #18).
import { usePresence } from '../ui/presence.js'
import {
  WORKSPACE_DOCK_DEFAULT_HEIGHT,
  WORKSPACE_DOCK_MAX_HEIGHT,
  WORKSPACE_DOCK_MIN_HEIGHT,
  WORKSPACE_DOCK_WIDTH,
  clampDockHeight,
  clampDockPosition,
  resizeDockFromBottom,
  resizeDockFromTop,
} from './workspace-dock-state.js'

const UNDOCK_DRAG_THRESHOLD_PX = 4

export function createWorkspacePanel(deps) {
  const h = deps.h
  const React = deps.React
  const patch = deps.patch
  const shield = deps.shield
  const focusOrOpenPath = deps.focusOrOpenPath
  const baseName = deps.baseName
  const workspaceMenuItems = deps.workspaceMenuItems
  const contextMenu = deps.contextMenu || null
  const onUpdateDock = typeof deps.onUpdateDock === 'function' ? deps.onUpdateDock : null
  const closeDesktopMenu = typeof deps.closeDesktopMenu === 'function' ? deps.closeDesktopMenu : null

  function commitDock(next) {
    if (onUpdateDock) {
      onUpdateDock(next)
      return
    }
    const storePatch = {}
    if (Object.prototype.hasOwnProperty.call(next, 'x')) storePatch.wsX = next.x
    if (Object.prototype.hasOwnProperty.call(next, 'y')) storePatch.wsY = next.y
    if (Object.prototype.hasOwnProperty.call(next, 'height')) storePatch.wsHeight = next.height
    if (Object.prototype.hasOwnProperty.call(next, 'open')) storePatch.wsOpen = next.open
    if (Object.prototype.hasOwnProperty.call(next, 'paths')) storePatch.wsPaths = next.paths
    if (Object.prototype.hasOwnProperty.call(next, 'docked')) storePatch.wsDocked = next.docked
    patch(storePatch)
  }

  function openWorkspaceContextMenu(event, workspace) {
    event.preventDefault()
    event.stopPropagation()
    if (contextMenu && typeof contextMenu.openAt === 'function') {
      contextMenu.openAt(event, {
        target: { kind: 'workspace', workspace },
        surface: { kind: 'workspace-panel' },
        selection: { mode: 'single', count: 1, items: [workspace] },
      })
      return
    }
    patch({ menu: { x: event.clientX, y: event.clientY, items: workspaceMenuItems(workspace) } })
  }

  function renderWorkspaceItems(items, showPaths, onSelectItem) {
    return h(
      'div',
      { className: 'fm-ws-list' },
      items.slice(0, 40).map((workspace) =>
        h(
          'button',
          {
            key: workspace.id,
            type: 'button',
            className: 'fm-ws-item',
            title: workspace.path,
            onClick: () => {
              focusOrOpenPath(workspace.path)
              if (typeof onSelectItem === 'function') onSelectItem(workspace)
            },
            onContextMenu: (event) => openWorkspaceContextMenu(event, workspace),
          },
          h('span', { className: 'fm-ws-name' }, workspace.title || baseName(workspace.path)),
          showPaths ? h('span', { className: 'fm-ws-path' }, workspace.path) : null,
        ),
      ),
    )
  }

  /** Floating workspace dock on `.fm-canvas` (hidden when `docked` is true). */
  function WorkspacePanel(props) {
    const items = props.workspaces || []
    const panelRef = React.useRef(null)
    const dragRef = React.useRef(null)
    const hasCustomPos =
      typeof props.x === 'number' && Number.isFinite(props.x) && typeof props.y === 'number' && Number.isFinite(props.y)
    const height = clampDockHeight(props.height === undefined ? WORKSPACE_DOCK_DEFAULT_HEIGHT : props.height)
    const open = props.open !== false
    const paths = props.paths !== false
    const docked = props.docked === true

    // Keep custom-positioned dock clamped inside `.fm-canvas` on canvas resize
    // or when expanding near the bottom edge.
    React.useEffect(() => {
      if (docked || items.length === 0 || !hasCustomPos) return undefined
      const node = panelRef.current
      const canvas = node && node.parentElement
      if (!node || !canvas) return undefined
      const clampNow = () => {
        if (dragRef.current) return
        const canvasWidth = canvas.clientWidth
        const canvasHeight = canvas.clientHeight
        if (canvasWidth <= 0 || canvasHeight <= 0) return
        const rect = node.getBoundingClientRect()
        const panelWidth = Math.round(rect.width) || WORKSPACE_DOCK_WIDTH
        const panelHeight = Math.round(rect.height) || (open ? height : 34)
        const clamped = clampDockPosition(props.x, props.y, {
          canvasWidth,
          canvasHeight,
          width: panelWidth,
          height: panelHeight,
        })
        if (clamped.x !== props.x || clamped.y !== props.y) {
          commitDock({ x: clamped.x, y: clamped.y })
        }
      }
      clampNow()
      if (typeof ResizeObserver === 'undefined') return undefined
      const observer = new ResizeObserver(clampNow)
      observer.observe(canvas)
      return () => observer.disconnect()
    }, [docked, items.length, hasCustomPos, props.x, props.y, open, height])

    // Clean up any active floating dock drag if dock transitions or component unmounts.
    React.useEffect(() => {
      if ((docked || items.length === 0) && dragRef.current && typeof dragRef.current.cancel === 'function') {
        dragRef.current.cancel()
      }
    }, [docked, items.length === 0])

    React.useEffect(
      () => () => {
        if (dragRef.current && typeof dragRef.current.cancel === 'function') {
          dragRef.current.cancel()
        }
      },
      [],
    )

    if (items.length === 0 || docked) return null

    function cancelDrag() {
      const active = dragRef.current
      if (!active) return
      dragRef.current = null
      shield.hide()
      if (typeof active.cleanup === 'function') active.cleanup()
      if (active.node) {
        active.node.classList.remove('fm-ws-dragging')
        if (active.origStyle) {
          active.node.style.left = active.origStyle.left
          active.node.style.top = active.origStyle.top
          active.node.style.bottom = active.origStyle.bottom
          active.node.style.height = active.origStyle.height
        }
      }
    }

    function finishDrag() {
      const active = dragRef.current
      if (!active) return
      dragRef.current = null
      shield.hide()
      if (typeof active.cleanup === 'function') active.cleanup()
      if (active.node) active.node.classList.remove('fm-ws-dragging')
      if (!active.moved) return
      if (active.kind === 'move') {
        commitDock({ x: active.currentX, y: active.currentY })
      } else if (active.kind === 'resize-top') {
        if (active.anchoredBottom) {
          commitDock({ height: active.currentHeight })
        } else {
          commitDock({ x: active.startLeft, y: active.currentTop, height: active.currentHeight })
        }
      } else if (active.kind === 'resize-bottom') {
        if (active.hadCustomPos) {
          commitDock({ height: active.currentHeight })
        } else {
          commitDock({ x: active.startLeft, y: active.startTop, height: active.currentHeight })
        }
      }
    }

    function onPointerMove(event) {
      const active = dragRef.current
      if (!active || active.pointer !== event.pointerId) return
      const node = active.node
      if (!node) return
      if (active.kind === 'move') {
        const dx = event.clientX - active.startX
        const dy = event.clientY - active.startY
        const next = clampDockPosition(active.startLeft + dx, active.startTop + dy, {
          canvasWidth: active.canvasWidth,
          canvasHeight: active.canvasHeight,
          width: active.panelWidth,
          height: active.panelHeight,
        })
        active.currentX = next.x
        active.currentY = next.y
        active.moved = true
        node.style.left = next.x + 'px'
        node.style.top = next.y + 'px'
        node.style.bottom = 'auto'
        return
      }
      if (active.kind === 'resize-top') {
        const next = resizeDockFromTop({
          startY: active.startY,
          startTop: active.startTop,
          startHeight: active.startHeight,
          clientY: event.clientY,
          minHeight: WORKSPACE_DOCK_MIN_HEIGHT,
          maxHeight: WORKSPACE_DOCK_MAX_HEIGHT,
        })
        active.currentHeight = next.height
        active.currentTop = next.top
        active.moved = true
        node.style.height = next.height + 'px'
        if (!active.anchoredBottom) {
          node.style.top = next.top + 'px'
          node.style.bottom = 'auto'
        }
        return
      }
      if (active.kind === 'resize-bottom') {
        const next = resizeDockFromBottom({
          startY: active.startY,
          startTop: active.startTop,
          startHeight: active.startHeight,
          clientY: event.clientY,
          canvasHeight: active.canvasHeight,
          minHeight: WORKSPACE_DOCK_MIN_HEIGHT,
          maxHeight: WORKSPACE_DOCK_MAX_HEIGHT,
        })
        active.currentHeight = next.height
        active.moved = true
        node.style.left = active.startLeft + 'px'
        node.style.top = active.startTop + 'px'
        node.style.bottom = 'auto'
        node.style.height = next.height + 'px'
      }
    }

    function beginInteraction(event, kind) {
      if (event.button !== 0 || typeof window === 'undefined') return
      if (
        kind === 'move' &&
        event.target &&
        typeof event.target.closest === 'function' &&
        event.target.closest('button')
      ) {
        return
      }
      event.stopPropagation()
      event.preventDefault()
      if (dragRef.current && typeof dragRef.current.cancel === 'function') {
        dragRef.current.cancel()
      }
      const node = panelRef.current
      const canvas = node && node.parentElement
      if (!node || !canvas) return
      const panelRect = node.getBoundingClientRect()
      const canvasRect = canvas.getBoundingClientRect()
      const startLeft = Math.max(0, Math.round(panelRect.left - canvasRect.left))
      const startTop = Math.max(0, Math.round(panelRect.top - canvasRect.top))
      const panelWidth = Math.round(panelRect.width) || WORKSPACE_DOCK_WIDTH
      const panelHeight = Math.round(panelRect.height) || (open ? height : 34)
      const onKey = (keyEvent) => {
        if (!keyEvent || keyEvent.key !== 'Escape') return
        keyEvent.preventDefault()
        keyEvent.stopPropagation()
        cancelDrag()
      }
      const cleanup = () => {
        window.removeEventListener('pointermove', onPointerMove, true)
        window.removeEventListener('pointerup', finishDrag, true)
        window.removeEventListener('pointercancel', finishDrag, true)
        window.removeEventListener('blur', finishDrag)
        window.removeEventListener('keydown', onKey, true)
      }
      dragRef.current = {
        kind,
        node,
        pointer: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        startLeft,
        startTop,
        startHeight: height,
        panelWidth,
        panelHeight,
        canvasWidth: canvas.clientWidth || Math.round(canvasRect.width),
        canvasHeight: canvas.clientHeight || Math.round(canvasRect.height),
        hadCustomPos: hasCustomPos,
        anchoredBottom: !hasCustomPos,
        currentX: startLeft,
        currentY: startTop,
        currentTop: startTop,
        currentHeight: height,
        moved: false,
        origStyle: {
          left: node.style.left,
          top: node.style.top,
          bottom: node.style.bottom,
          height: node.style.height,
        },
        cleanup,
        cancel: cancelDrag,
      }
      if (kind === 'move') node.classList.add('fm-ws-dragging')
      // Drag shield keeps pointer events inside the document when crossing PDF
      // readers or desktop entries (pitfall #18).
      shield.show(kind === 'move' ? 'default' : 'ns-resize')
      window.addEventListener('pointermove', onPointerMove, true)
      window.addEventListener('pointerup', finishDrag, true)
      window.addEventListener('pointercancel', finishDrag, true)
      window.addEventListener('blur', finishDrag)
      window.addEventListener('keydown', onKey, true)
    }

    const panelStyle = hasCustomPos
      ? {
          left: props.x + 'px',
          top: props.y + 'px',
          bottom: 'auto',
          height: open ? height + 'px' : undefined,
        }
      : open
        ? { height: height + 'px' }
        : undefined

    return h(
      'div',
      {
        className: 'fm-ws',
        'data-fm-ws-dock': 'floating',
        ref: panelRef,
        style: panelStyle,
        onClick: (event) => event.stopPropagation(),
        onPointerDown: (event) => event.stopPropagation(),
      },
      open
        ? h('div', {
            className: 'fm-ws-grip fm-ws-grip-top',
            title: '拖动上边缘调整高度',
            onPointerDown: (event) => beginInteraction(event, 'resize-top'),
          })
        : null,
      h(
        'div',
        {
          className: 'fm-ws-head fm-ws-head-drag',
          title: '按住拖动移动位置',
          onPointerDown: (event) => beginInteraction(event, 'move'),
        },
        h('span', null, '工作区'),
        h('span', { className: 'fm-spacer' }),
        h(
          'button',
          {
            type: 'button',
            className: 'fm-ws-btn' + (paths ? ' on' : ''),
            title: '显示或隐藏路径',
            onClick: () => commitDock({ paths: !paths }),
          },
          '路径',
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'fm-ws-btn',
            'data-fm-ws-dock-btn': '1',
            title: '停靠到顶部菜单栏',
            onClick: () => commitDock({ docked: true }),
          },
          '停靠',
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'fm-ws-btn',
            title: open ? '收起' : '展开',
            onClick: () => commitDock({ open: !open }),
          },
          open ? '▾' : '▸',
        ),
      ),
      open ? renderWorkspaceItems(items, paths) : null,
      open
        ? h('div', {
            className: 'fm-ws-grip fm-ws-grip-bottom',
            title: '拖动下边缘调整高度',
            onPointerDown: (event) => beginInteraction(event, 'resize-bottom'),
          })
        : null,
    )
  }

  /**
   * Topbar left workspace button shown only when `docked && !managerOpen && items.length > 0`.
   * Opens a popover matching BalanceWidget semantics, and dragging its header detaches
   * seamlessly back into floating mode.
   */
  function WorkspaceTopbarButton(props) {
    const items = props.workspaces || []
    const docked = props.docked === true
    const managerOpen = props.managerOpen === true
    const paths = props.paths !== false
    const height = clampDockHeight(props.height === undefined ? WORKSPACE_DOCK_DEFAULT_HEIGHT : props.height)
    const [popoverOpen, setPopoverOpen] = React.useState(false)
    const popPres = usePresence(React, popoverOpen && docked && !managerOpen && items.length > 0, 135)
    const wrapRef = React.useRef(null)
    const popoverRef = React.useRef(null)
    const undockDragRef = React.useRef(null)
    const resizeRef = React.useRef(null)

    const abortActiveTopbarGestures = () => {
      if (undockDragRef.current && typeof undockDragRef.current.cancel === 'function') {
        undockDragRef.current.cancel()
      }
      if (resizeRef.current && typeof resizeRef.current.cancel === 'function') {
        resizeRef.current.cancel()
      }
    }

    React.useEffect(() => {
      if (!docked || managerOpen || items.length === 0) {
        abortActiveTopbarGestures()
        setPopoverOpen(false)
      }
    }, [docked, managerOpen, items.length])

    React.useEffect(() => {
      if (!popoverOpen) abortActiveTopbarGestures()
    }, [popoverOpen])

    React.useEffect(() => () => abortActiveTopbarGestures(), [])

    React.useEffect(() => {
      if (!popoverOpen || typeof document === 'undefined') return undefined
      const onDown = (event) => {
        if (undockDragRef.current || resizeRef.current) return
        if (wrapRef.current && wrapRef.current.contains(event.target)) return
        if (
          event.target &&
          typeof event.target.closest === 'function' &&
          event.target.closest('.fm-menu, .fm-dialog, [role="dialog"], [aria-modal="true"]')
        ) {
          return
        }
        setPopoverOpen(false)
      }
      const onKey = (event) => {
        if (event.key !== 'Escape') return
        event.preventDefault()
        event.stopPropagation()
        abortActiveTopbarGestures()
        setPopoverOpen(false)
      }
      document.addEventListener('pointerdown', onDown, true)
      document.addEventListener('keydown', onKey, true)
      return () => {
        document.removeEventListener('pointerdown', onDown, true)
        document.removeEventListener('keydown', onKey, true)
      }
    }, [popoverOpen])

    if (!docked || managerOpen || items.length === 0) return null

    function cancelUndockDrag() {
      const active = undockDragRef.current
      if (!active) return
      undockDragRef.current = null
      shield.hide()
      if (typeof active.cleanup === 'function') active.cleanup()
      if (active.node) {
        active.node.classList.remove('fm-ws-dragging')
        active.node.style.position = ''
        active.node.style.zIndex = ''
        active.node.style.width = ''
        active.node.style.height = ''
        active.node.style.right = ''
        active.node.style.bottom = ''
        active.node.style.left = ''
        active.node.style.top = ''
      }
    }

    function finishUndockDrag() {
      const active = undockDragRef.current
      if (!active) return
      undockDragRef.current = null
      shield.hide()
      if (typeof active.cleanup === 'function') active.cleanup()
      if (active.node) active.node.classList.remove('fm-ws-dragging')
      if (!active.detached) return
      const canvas = typeof document !== 'undefined' ? document.querySelector('.fm-canvas') : null
      const canvasRect = canvas
        ? canvas.getBoundingClientRect()
        : { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight }
      const clamped = clampDockPosition(active.viewportLeft - canvasRect.left, active.viewportTop - canvasRect.top, {
        canvasWidth: canvas ? canvas.clientWidth : canvasRect.width,
        canvasHeight: canvas ? canvas.clientHeight : canvasRect.height,
        width: active.panelWidth,
        height: active.panelHeight,
      })
      setPopoverOpen(false)
      commitDock({ docked: false, open: true, x: clamped.x, y: clamped.y })
    }

    function onUndockMove(event) {
      const active = undockDragRef.current
      if (!active || active.pointer !== event.pointerId) return
      const dx = event.clientX - active.startX
      const dy = event.clientY - active.startY
      if (!active.detached) {
        if (Math.hypot(dx, dy) < UNDOCK_DRAG_THRESHOLD_PX) return
        active.detached = true
        shield.show()
        if (active.node) {
          active.node.classList.add('fm-ws-dragging')
          active.node.style.position = 'fixed'
          active.node.style.zIndex = '9660'
          active.node.style.width = active.panelWidth + 'px'
          active.node.style.height = active.panelHeight + 'px'
          active.node.style.right = 'auto'
          active.node.style.bottom = 'auto'
        }
      }
      const nextLeft = Math.round(active.originLeft + dx)
      const nextTop = Math.round(active.originTop + dy)
      const clampedLeft = Math.max(active.minLeft, Math.min(active.maxLeft, nextLeft))
      const clampedTop = Math.max(active.minTop, Math.min(active.maxTop, nextTop))
      active.viewportLeft = clampedLeft
      active.viewportTop = clampedTop
      if (active.node) {
        active.node.style.left = clampedLeft + 'px'
        active.node.style.top = clampedTop + 'px'
      }
    }

    function onPopoverHeadDown(event) {
      if (event.button !== 0 || typeof window === 'undefined') return
      if (event.target && typeof event.target.closest === 'function' && event.target.closest('button')) return
      event.stopPropagation()
      event.preventDefault()
      abortActiveTopbarGestures()
      const node = popoverRef.current
      if (!node) return
      const rect = node.getBoundingClientRect()
      const canvas = typeof document !== 'undefined' ? document.querySelector('.fm-canvas') : null
      const canvasRect = canvas
        ? canvas.getBoundingClientRect()
        : { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight }
      const panelWidth = Math.round(rect.width) || WORKSPACE_DOCK_WIDTH
      const panelHeight = Math.round(rect.height) || height
      const cleanup = () => {
        window.removeEventListener('pointermove', onUndockMove, true)
        window.removeEventListener('pointerup', finishUndockDrag, true)
        window.removeEventListener('pointercancel', finishUndockDrag, true)
        window.removeEventListener('blur', cancelUndockDrag)
      }
      undockDragRef.current = {
        node,
        pointer: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        originLeft: Math.round(rect.left),
        originTop: Math.round(rect.top),
        viewportLeft: Math.round(rect.left),
        viewportTop: Math.round(rect.top),
        panelWidth,
        panelHeight,
        minLeft: Math.round(canvasRect.left),
        maxLeft: Math.max(Math.round(canvasRect.left), Math.round(canvasRect.right - panelWidth)),
        minTop: Math.round(canvasRect.top),
        maxTop: Math.max(Math.round(canvasRect.top), Math.round(canvasRect.bottom - panelHeight)),
        detached: false,
        cleanup,
        cancel: cancelUndockDrag,
      }
      window.addEventListener('pointermove', onUndockMove, true)
      window.addEventListener('pointerup', finishUndockDrag, true)
      window.addEventListener('pointercancel', finishUndockDrag, true)
      window.addEventListener('blur', cancelUndockDrag)
    }

    function cancelPopoverResize() {
      const active = resizeRef.current
      if (!active) return
      resizeRef.current = null
      shield.hide()
      if (typeof active.cleanup === 'function') active.cleanup()
      if (active.node) active.node.style.height = active.origHeight || ''
    }

    function finishPopoverResize() {
      const active = resizeRef.current
      if (!active) return
      resizeRef.current = null
      shield.hide()
      if (typeof active.cleanup === 'function') active.cleanup()
      if (active.moved) commitDock({ height: active.currentHeight })
    }

    function onPopoverResizeMove(event) {
      const active = resizeRef.current
      if (!active || active.pointer !== event.pointerId) return
      const next = resizeDockFromBottom({
        startY: active.startY,
        startTop: active.startTop,
        startHeight: active.startHeight,
        clientY: event.clientY,
        canvasHeight: active.maxBottom,
        minHeight: WORKSPACE_DOCK_MIN_HEIGHT,
        maxHeight: WORKSPACE_DOCK_MAX_HEIGHT,
      })
      active.currentHeight = next.height
      active.moved = true
      if (active.node) active.node.style.height = next.height + 'px'
    }

    function onPopoverBottomDown(event) {
      if (event.button !== 0 || typeof window === 'undefined') return
      event.stopPropagation()
      event.preventDefault()
      abortActiveTopbarGestures()
      const node = popoverRef.current
      if (!node) return
      const rect = node.getBoundingClientRect()
      const startHeight = Math.round(rect.height) || height
      const viewportHeight = typeof window !== 'undefined' ? window.innerHeight : 0
      const cleanup = () => {
        window.removeEventListener('pointermove', onPopoverResizeMove, true)
        window.removeEventListener('pointerup', finishPopoverResize, true)
        window.removeEventListener('pointercancel', finishPopoverResize, true)
        window.removeEventListener('blur', finishPopoverResize)
      }
      resizeRef.current = {
        node,
        pointer: event.pointerId,
        startY: event.clientY,
        startTop: Math.max(0, Math.round(rect.top)),
        startHeight,
        origHeight: node.style.height,
        maxBottom: viewportHeight > 0 ? Math.max(0, viewportHeight - 8) : undefined,
        currentHeight: startHeight,
        moved: false,
        cleanup,
        cancel: cancelPopoverResize,
      }
      shield.show('ns-resize')
      window.addEventListener('pointermove', onPopoverResizeMove, true)
      window.addEventListener('pointerup', finishPopoverResize, true)
      window.addEventListener('pointercancel', finishPopoverResize, true)
      window.addEventListener('blur', finishPopoverResize)
    }

    return h(
      'div',
      {
        className: 'fm-ws-topbar-wrap',
        ref: wrapRef,
        onClick: (event) => event.stopPropagation(),
      },
      h(
        'button',
        {
          type: 'button',
          className: 'fm-bar-btn' + (popoverOpen ? ' fm-on' : ''),
          'data-fm-ws-topbar-btn': '1',
          'aria-expanded': popoverOpen ? 'true' : 'false',
          'aria-haspopup': 'dialog',
          title: '工作区悬浮窗（拖动标题栏可恢复桌面悬浮）',
          onClick: (event) => {
            event.stopPropagation()
            if (closeDesktopMenu) closeDesktopMenu()
            setPopoverOpen((prev) => !prev)
          },
        },
        '工作区',
      ),
      popPres.mounted
        ? h(
            'div',
            {
              className: 'fm-ws fm-ws-popover' + (popPres.closing ? ' is-closing' : ''),
              'data-fm-ws-popover': '1',
              ref: popoverRef,
              style: { height: height + 'px' },
              onClick: (event) => event.stopPropagation(),
            },
            h(
              'div',
              {
                className: 'fm-ws-head fm-ws-head-drag',
                title: '拖动标题栏恢复为桌面悬浮窗',
                onPointerDown: onPopoverHeadDown,
              },
              h('span', null, '工作区'),
              h('span', { className: 'fm-spacer' }),
              h(
                'button',
                {
                  type: 'button',
                  className: 'fm-ws-btn' + (paths ? ' on' : ''),
                  title: '显示或隐藏路径',
                  onClick: () => commitDock({ paths: !paths }),
                },
                '路径',
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'fm-ws-btn',
                  'data-fm-ws-undock-btn': '1',
                  title: '恢复为桌面悬浮窗',
                  onClick: () => {
                    setPopoverOpen(false)
                    commitDock({ docked: false, open: true })
                  },
                },
                '浮出',
              ),
            ),
            renderWorkspaceItems(items, paths, () => setPopoverOpen(false)),
            h('div', {
              className: 'fm-ws-grip fm-ws-grip-bottom',
              'data-fm-ws-popover-grip': 'bottom',
              title: '拖动下边缘调整高度',
              onPointerDown: onPopoverBottomDown,
            }),
          )
        : null,
    )
  }

  return { WorkspacePanel, WorkspaceTopbarButton }
}

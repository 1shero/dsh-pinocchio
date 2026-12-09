/**
 * Detective Evidence Board canvas view (`src/upstream/board-canvas.js`):
 * - Left -> Right layered DAG (upstream sources on left, `★ 原点` on right)
 * - 4 semantic SVG bezier edges (`define`, `prove`, `context`, `conflict`)
 * - 6 compact node card kinds (NEVER applies `backdrop-filter` per card — pitfalls.md #24)
 * - Individual card dragging with persisted manual coordinates, canvas pan & zoom (0.5x–1.6x)
 * - Click card -> slide-in 280px detail drawer; double-click -> Focus view
 *
 * Zero module-level mutable state.
 */
import { UPSTREAM_CARD_HEIGHT, UPSTREAM_CARD_WIDTH, computeEdgeBezier, computeLayeredLayout } from './layout.js'
import { filterVisibleBoardGraph, formatSourceCoord } from './format.js'
import { usePresence } from '../ui/presence.js'
import { focusCardSvg, gridViewSvg } from '../ui/chrome-icons.js'

const WHEEL_PERSIST_DEBOUNCE_MS = 350

export const UPSTREAM_KIND_META = Object.freeze({
  origin: Object.freeze({ icon: '★', label: '原点', cls: 'is-origin' }),
  local: Object.freeze({ icon: '📍', label: '原文铁证', cls: 'is-local' }),
  concept: Object.freeze({ icon: '🧱', label: '前置概念', cls: 'is-concept' }),
  assumption: Object.freeze({ icon: '🏛️', label: '基础假设', cls: 'is-assumption' }),
  context: Object.freeze({ icon: '🌐', label: '语境目的', cls: 'is-context' }),
  audit: Object.freeze({ icon: '⚠️', label: '审计红线', cls: 'is-audit' }),
})

export const UPSTREAM_EDGE_META = Object.freeze({
  define: Object.freeze({ label: '定义构成', cls: 'is-define' }),
  prove: Object.freeze({ label: '证据推导', cls: 'is-prove' }),
  context: Object.freeze({ label: '语境动机', cls: 'is-context' }),
  conflict: Object.freeze({ label: '隐含前提/冲突', cls: 'is-conflict' }),
})

export function createUpstreamBoardCanvas(deps = {}) {
  const h = deps.h
  const React = deps.React
  const shield = deps.shield || null

  function UpstreamBoardCanvas(props) {
    const board = props.board || {}
    const allNodes = Array.isArray(props.nodes) ? props.nodes : []
    const allEdges = Array.isArray(props.edges) ? props.edges : []
    const auditEnabled = Boolean(board.auditEnabled)
    const originNodeId = String(board.originNodeId || 'origin')
    const selectedNodeId = String(props.selectedNodeId || '')
    const drawerOpen = Boolean(props.drawerOpen)
    const busy = Boolean(props.busy)

    const onSelectNode = typeof props.onSelectNode === 'function' ? props.onSelectNode : () => {}
    const onEnterFocus = typeof props.onEnterFocus === 'function' ? props.onEnterFocus : () => {}
    const onCloseDrawer = typeof props.onCloseDrawer === 'function' ? props.onCloseDrawer : () => {}
    const onMoveNode = typeof props.onMoveNode === 'function' ? props.onMoveNode : () => {}
    const onAutoArrange = typeof props.onAutoArrange === 'function' ? props.onAutoArrange : () => {}
    const onExpandNode = typeof props.onExpandNode === 'function' ? props.onExpandNode : () => {}
    const onToggleUnderstood = typeof props.onToggleUnderstood === 'function' ? props.onToggleUnderstood : () => {}
    const onDeleteNode = typeof props.onDeleteNode === 'function' ? props.onDeleteNode : () => {}
    const onJumpToSource = typeof props.onJumpToSource === 'function' ? props.onJumpToSource : () => {}
    const onViewportChange = typeof props.onViewportChange === 'function' ? props.onViewportChange : () => {}

    const initVp = board.viewport && typeof board.viewport === 'object' ? board.viewport : { x: 0, y: 0, zoom: 1 }
    const [pan, setPan] = React.useState({ x: Number(initVp.x) || 0, y: Number(initVp.y) || 0 })
    const [zoom, setZoom] = React.useState(Math.max(0.5, Math.min(1.6, Number(initVp.zoom) || 1)))
    const [dragPreview, setDragPreview] = React.useState(null) // { nodeId, x, y }
    const [followUpDraft, setFollowUpDraft] = React.useState('')
    const selectedNodeForPres = allNodes.find((n) => n && n.nodeId === selectedNodeId) || null
    const drawerPres = usePresence(React, Boolean(drawerOpen && selectedNodeForPres), 160, selectedNodeForPres)

    const boardElRef = React.useRef(null)
    const stageElRef = React.useRef(null)
    const dragCleanupRef = React.useRef(null)
    const viewportTimerRef = React.useRef(null)
    const viewportStateRef = React.useRef({ x: pan.x, y: pan.y, zoom })
    const onViewportChangeRef = React.useRef(onViewportChange)
    viewportStateRef.current = { x: pan.x, y: pan.y, zoom }
    onViewportChangeRef.current = onViewportChange

    const scheduleViewportCommit = React.useCallback((nextVp) => {
      if (viewportTimerRef.current) {
        clearTimeout(viewportTimerRef.current)
        viewportTimerRef.current = null
      }
      viewportTimerRef.current = setTimeout(() => {
        viewportTimerRef.current = null
        if (typeof onViewportChangeRef.current === 'function') {
          onViewportChangeRef.current(nextVp)
        }
      }, WHEEL_PERSIST_DEBOUNCE_MS)
    }, [])

    React.useEffect(() => {
      return () => {
        if (dragCleanupRef.current) {
          dragCleanupRef.current()
          dragCleanupRef.current = null
        }
        if (viewportTimerRef.current) {
          clearTimeout(viewportTimerRef.current)
          viewportTimerRef.current = null
        }
      }
    }, [])

    React.useEffect(() => {
      const el = boardElRef.current
      if (!el || typeof el.addEventListener !== 'function') return undefined
      const handleWheel = (event) => {
        if (!event) return
        if (event.ctrlKey || event.metaKey || Math.abs(event.deltaY) > 0) {
          if (typeof event.preventDefault === 'function') event.preventDefault()
          const cur = viewportStateRef.current
          const delta = event.deltaY < 0 ? 0.1 : -0.1
          const clamped = Math.round(Math.max(0.5, Math.min(1.6, cur.zoom + delta)) * 100) / 100
          if (clamped === cur.zoom) return
          viewportStateRef.current = { x: cur.x, y: cur.y, zoom: clamped }
          setZoom(clamped)
          scheduleViewportCommit({ x: cur.x, y: cur.y, zoom: clamped })
        }
      }
      el.addEventListener('wheel', handleWheel, { passive: false })
      return () => el.removeEventListener('wheel', handleWheel)
    }, [scheduleViewportCommit])

    React.useEffect(() => {
      setFollowUpDraft('')
    }, [selectedNodeId])

    // Filter out audit nodes & conflict red-lines when auditEnabled is OFF.
    const { visibleNodes, visibleEdges } = filterVisibleBoardGraph(allNodes, allEdges, auditEnabled)
    const markerScope = String(board.boardId || 'board').replace(/[^A-Za-z0-9_-]/g, '_')
    const proveMarkerId = `up-arrow-prove-${markerScope}`
    const conflictMarkerId = `up-arrow-conflict-${markerScope}`

    const layout = computeLayeredLayout(visibleNodes, visibleEdges, { originNodeId })
    const positions = Object.assign({}, layout.positions)
    if (dragPreview && positions[dragPreview.nodeId]) {
      positions[dragPreview.nodeId] = Object.assign({}, positions[dragPreview.nodeId], {
        x: dragPreview.x,
        y: dragPreview.y,
      })
    }

    const selectedNode = visibleNodes.find((n) => n.nodeId === selectedNodeId) || null

    const acquireSelectGuard = () => {
      if (typeof document === 'undefined') return () => {}
      const preventSelect = (ev) => {
        if (ev && typeof ev.preventDefault === 'function') ev.preventDefault()
      }
      const bodyStyle = document.body && document.body.style ? document.body.style : null
      const prevUserSelect = bodyStyle ? bodyStyle.userSelect : ''
      const prevWebkitSelect = bodyStyle ? bodyStyle.webkitUserSelect : ''
      if (bodyStyle) {
        bodyStyle.userSelect = 'none'
        bodyStyle.webkitUserSelect = 'none'
      }
      if (typeof document.addEventListener === 'function') {
        document.addEventListener('selectstart', preventSelect, true)
      }
      return () => {
        if (typeof document.removeEventListener === 'function') {
          document.removeEventListener('selectstart', preventSelect, true)
        }
        if (bodyStyle) {
          bodyStyle.userSelect = prevUserSelect
          bodyStyle.webkitUserSelect = prevWebkitSelect
        }
      }
    }

    const startCardDrag = (event, node) => {
      if (!event || event.button !== 0) return
      event.stopPropagation()
      const rect = positions[node.nodeId]
      if (!rect) return
      if (dragCleanupRef.current) dragCleanupRef.current()
      const releaseSelectGuard = acquireSelectGuard()
      const startClientX = event.clientX
      const startClientY = event.clientY
      const origX = rect.x
      const origY = rect.y
      const activeZoom = viewportStateRef.current.zoom || 1
      let moved = false
      let latestX = origX
      let latestY = origY
      let done = false

      const onMove = (ev) => {
        const dx = (ev.clientX - startClientX) / activeZoom
        const dy = (ev.clientY - startClientY) / activeZoom
        if (!moved && Math.hypot(dx, dy) < 4) return
        if (!moved && shield && typeof shield.show === 'function') shield.show('grabbing')
        moved = true
        latestX = Math.max(12, Math.round(origX + dx))
        latestY = Math.max(12, Math.round(origY + dy))
        setDragPreview({ nodeId: node.nodeId, x: latestX, y: latestY })
      }
      const finish = (cancelled) => {
        if (done) return
        done = true
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
        window.removeEventListener('pointercancel', onCancel)
        window.removeEventListener('blur', onCancel)
        releaseSelectGuard()
        if (shield && typeof shield.hide === 'function') shield.hide()
        if (dragCleanupRef.current === onCancel) dragCleanupRef.current = null
        setDragPreview(null)
        if (moved) {
          onMoveNode(node.nodeId, latestX, latestY)
        } else if (!cancelled) {
          onSelectNode(node.nodeId)
        }
      }
      const onUp = () => finish(false)
      const onCancel = () => finish(true)
      dragCleanupRef.current = onCancel
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
      window.addEventListener('pointercancel', onCancel)
      window.addEventListener('blur', onCancel)
    }

    const startCanvasPan = (event) => {
      if (!event || event.button !== 0) return
      if (typeof event.preventDefault === 'function') event.preventDefault()
      if (typeof document !== 'undefined') {
        const active = document.activeElement
        if (active && active !== document.body && typeof active.blur === 'function') {
          const tag = String(active.tagName || '').toUpperCase()
          if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || active.isContentEditable) {
            active.blur()
          }
        }
      }
      if (dragCleanupRef.current) dragCleanupRef.current()
      const releaseSelectGuard = acquireSelectGuard()
      const startX = event.clientX
      const startY = event.clientY
      const origPanX = viewportStateRef.current.x
      const origPanY = viewportStateRef.current.y
      const activeZoom = viewportStateRef.current.zoom || 1
      let moved = false
      let nextX = origPanX
      let nextY = origPanY
      let done = false

      const onMove = (ev) => {
        const dx = ev.clientX - startX
        const dy = ev.clientY - startY
        if (!moved && Math.hypot(dx, dy) < 3) return
        if (!moved && shield && typeof shield.show === 'function') shield.show('grabbing')
        moved = true
        nextX = Math.round(origPanX + dx)
        nextY = Math.round(origPanY + dy)
        if (stageElRef.current) {
          stageElRef.current.style.transform = `translate(${nextX}px, ${nextY}px) scale(${activeZoom})`
        }
      }
      const finish = () => {
        if (done) return
        done = true
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', finish)
        window.removeEventListener('pointercancel', finish)
        window.removeEventListener('blur', finish)
        releaseSelectGuard()
        if (shield && typeof shield.hide === 'function') shield.hide()
        if (dragCleanupRef.current === finish) dragCleanupRef.current = null
        if (moved) {
          viewportStateRef.current = { x: nextX, y: nextY, zoom: activeZoom }
          setPan({ x: nextX, y: nextY })
          scheduleViewportCommit({ x: nextX, y: nextY, zoom: activeZoom })
        }
      }
      dragCleanupRef.current = finish
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', finish)
      window.addEventListener('pointercancel', finish)
      window.addEventListener('blur', finish)
    }

    const applyZoom = (nextZoom) => {
      const clamped = Math.round(Math.max(0.5, Math.min(1.6, nextZoom)) * 100) / 100
      const cur = viewportStateRef.current
      viewportStateRef.current = { x: cur.x, y: cur.y, zoom: clamped }
      setZoom(clamped)
      scheduleViewportCommit({ x: cur.x, y: cur.y, zoom: clamped })
    }

    return h(
      'div',
      { className: 'fm-upstream-board-wrap' },
      h(
        'div',
        {
          ref: boardElRef,
          className: 'fm-upstream-board',
          'data-upstream-board-canvas': '1',
          onPointerDown: startCanvasPan,
          onMouseDown: (e) => {
            if (!e || e.button !== 0) return
            const tgt = e.target
            if (
              tgt &&
              typeof tgt.closest === 'function' &&
              tgt.closest('.fm-upstream-card, .fm-upstream-canvas-tools')
            ) {
              return
            }
            if (typeof e.preventDefault === 'function') e.preventDefault()
          },
        },
        h(
          'div',
          {
            ref: stageElRef,
            className: 'fm-upstream-stage',
            style: {
              width: `${layout.width}px`,
              height: `${layout.height}px`,
              transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
              transformOrigin: '0 0',
            },
          },
          h(
            'svg',
            {
              className: 'fm-upstream-edges',
              width: layout.width,
              height: layout.height,
              viewBox: `0 0 ${layout.width} ${layout.height}`,
              'aria-hidden': 'true',
            },
            h(
              'defs',
              null,
              h(
                'marker',
                {
                  id: proveMarkerId,
                  viewBox: '0 0 10 10',
                  refX: 8,
                  refY: 5,
                  markerWidth: 6,
                  markerHeight: 6,
                  orient: 'auto-start-reverse',
                },
                h('path', { d: 'M 0 1.5 L 8.5 5 L 0 8.5 z', fill: 'currentColor', className: 'fm-up-arrow-prove' }),
              ),
              h(
                'marker',
                {
                  id: conflictMarkerId,
                  viewBox: '0 0 10 10',
                  refX: 8,
                  refY: 5,
                  markerWidth: 6,
                  markerHeight: 6,
                  orient: 'auto-start-reverse',
                },
                h('path', { d: 'M 0 1.5 L 8.5 5 L 0 8.5 z', fill: 'currentColor', className: 'fm-up-arrow-conflict' }),
              ),
            ),
            visibleEdges.map((edge) => {
              const fromRect = positions[edge.fromNodeId]
              const toRect = positions[edge.toNodeId]
              if (!fromRect || !toRect) return null
              const geom = computeEdgeBezier(fromRect, toRect)
              const meta = UPSTREAM_EDGE_META[edge.relation] || UPSTREAM_EDGE_META.context
              const markerEnd =
                edge.relation === 'prove'
                  ? `url(#${proveMarkerId})`
                  : edge.relation === 'conflict'
                    ? `url(#${conflictMarkerId})`
                    : undefined
              return h(
                'g',
                {
                  key: edge.edgeId,
                  className: `fm-upstream-edge-group ${meta.cls}`,
                  'data-edge-relation': edge.relation,
                },
                h('path', {
                  className: `fm-upstream-edge-path ${meta.cls}`,
                  d: geom.d,
                  fill: 'none',
                  markerEnd,
                }),
                edge.label
                  ? h(
                      'text',
                      {
                        className: 'fm-upstream-edge-label',
                        x: geom.mx,
                        y: geom.my - 5,
                        textAnchor: 'middle',
                      },
                      edge.label,
                    )
                  : null,
              )
            }),
          ),
          visibleNodes.map((node) => {
            const rect = positions[node.nodeId] || {
              x: 40,
              y: 40,
              width: UPSTREAM_CARD_WIDTH,
              height: UPSTREAM_CARD_HEIGHT,
            }
            const meta = UPSTREAM_KIND_META[node.kind] || UPSTREAM_KIND_META.concept
            const isSelected = node.nodeId === selectedNodeId
            return h(
              'div',
              {
                key: node.nodeId,
                className:
                  `fm-upstream-card ${meta.cls}` +
                  (isSelected ? ' is-selected' : '') +
                  (node.understood ? ' is-understood' : '') +
                  (dragPreview && dragPreview.nodeId === node.nodeId ? ' is-dragging' : ''),
                'data-upstream-node-id': node.nodeId,
                'data-upstream-node-kind': node.kind,
                style: {
                  left: `${rect.x}px`,
                  top: `${rect.y}px`,
                  width: `${UPSTREAM_CARD_WIDTH}px`,
                  minHeight: `${UPSTREAM_CARD_HEIGHT}px`,
                },
                onPointerDown: (e) => startCardDrag(e, node),
                onDoubleClick: (e) => {
                  if (e && typeof e.stopPropagation === 'function') e.stopPropagation()
                  onEnterFocus(node.nodeId)
                },
              },
              h(
                'div',
                { className: 'fm-upstream-card-head' },
                h('span', { className: 'fm-upstream-card-icon', title: meta.label }, meta.icon),
                h('span', { className: 'fm-upstream-card-title', title: node.label }, node.label),
                node.understood ? h('span', { className: 'fm-upstream-card-done', title: '已标记为懂了' }, '✓') : null,
              ),
              h('div', { className: 'fm-upstream-card-brief' }, node.brief35 || node.summary150 || ''),
              node.sourceVerified && node.sourcePath
                ? h('div', { className: 'fm-upstream-card-coord', title: node.sourcePath }, formatSourceCoord(node))
                : null,
            )
          }),
        ),
        h(
          'div',
          {
            className: 'fm-upstream-canvas-tools',
            onPointerDown: (e) => e && e.stopPropagation && e.stopPropagation(),
          },
          h(
            'button',
            { type: 'button', className: 'fm-upstream-tool-btn', title: '缩小', onClick: () => applyZoom(zoom - 0.15) },
            '−',
          ),
          h('span', { className: 'fm-upstream-zoom-val' }, `${Math.round(zoom * 100)}%`),
          h(
            'button',
            { type: 'button', className: 'fm-upstream-tool-btn', title: '放大', onClick: () => applyZoom(zoom + 0.15) },
            '+',
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'fm-upstream-tool-btn',
              title: '重置画布视野与自动整理排布',
              onClick: () => {
                if (viewportTimerRef.current) {
                  clearTimeout(viewportTimerRef.current)
                  viewportTimerRef.current = null
                }
                viewportStateRef.current = { x: 0, y: 0, zoom: 1 }
                setPan({ x: 0, y: 0 })
                setZoom(1)
                onViewportChange({ x: 0, y: 0, zoom: 1 })
                onAutoArrange()
              },
            },
            gridViewSvg(h, { size: 12 }),
            '自动整理',
          ),
        ),
      ),
      drawerPres.mounted && drawerPres.value
        ? (() => {
            const drawerNode = drawerPres.value
            const meta = UPSTREAM_KIND_META[drawerNode.kind] || UPSTREAM_KIND_META.concept
            const isOrigin = drawerNode.nodeId === originNodeId
            return h(
              'aside',
              {
                className: 'fm-upstream-drawer' + (drawerPres.closing ? ' is-closing' : ''),
                'data-upstream-drawer': '1',
                onPointerDown: (e) => e && e.stopPropagation && e.stopPropagation(),
              },
              h(
                'div',
                { className: 'fm-upstream-drawer-head' },
                h('span', { className: `fm-upstream-kind-pill ${meta.cls}` }, `${meta.icon} ${meta.label}`),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'fm-upstream-drawer-close',
                    title: '收起详情抽屉',
                    onClick: onCloseDrawer,
                  },
                  '×',
                ),
              ),
              h('div', { className: 'fm-upstream-drawer-title' }, drawerNode.label),
              h(
                'div',
                { className: 'fm-upstream-drawer-summary' },
                drawerNode.summary150 || drawerNode.brief35 || '暂无详细说明',
              ),
              drawerNode.sourceVerified && drawerNode.sourcePath
                ? h(
                    'div',
                    { className: 'fm-upstream-source-card', 'data-upstream-verified-source': '1' },
                    h('div', { className: 'fm-upstream-source-coord' }, formatSourceCoord(drawerNode)),
                    drawerNode.sourceQuote
                      ? h('pre', { className: 'fm-upstream-source-quote' }, drawerNode.sourceQuote)
                      : null,
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'fm-upstream-jump-btn',
                        'data-upstream-jump-btn': '1',
                        onClick: () => onJumpToSource(drawerNode),
                      },
                      '↗ 直达原文',
                    ),
                  )
                : null,
              h(
                'div',
                { className: 'fm-upstream-drawer-actions' },
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'fm-upstream-act-btn is-primary',
                    disabled: busy,
                    onClick: () => onExpandNode(drawerNode.nodeId, ''),
                  },
                  '↖ 继续向上溯流',
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'fm-upstream-act-btn' + (drawerNode.understood ? ' is-done' : ''),
                    onClick: () => onToggleUnderstood(drawerNode.nodeId, !drawerNode.understood),
                  },
                  drawerNode.understood ? '✓ 已懂' : '✓ 我懂了',
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'fm-upstream-act-btn',
                    onClick: () => onEnterFocus(drawerNode.nodeId),
                  },
                  focusCardSvg(h, { size: 12 }),
                  '单卡精读',
                ),
                !isOrigin
                  ? h(
                      'button',
                      {
                        type: 'button',
                        className: 'fm-upstream-act-btn is-danger',
                        disabled: busy,
                        onClick: () => onDeleteNode(drawerNode.nodeId),
                      },
                      '删除',
                    )
                  : null,
              ),
              h(
                'form',
                {
                  className: 'fm-upstream-followup-form',
                  onSubmit: (event) => {
                    if (event && typeof event.preventDefault === 'function') event.preventDefault()
                    const q = String(followUpDraft || '').trim()
                    if (!q || busy) return
                    setFollowUpDraft('')
                    onExpandNode(drawerNode.nodeId, q)
                  },
                },
                h('input', {
                  type: 'text',
                  className: 'fm-upstream-followup-input',
                  disabled: busy,
                  placeholder: '追问此节点（回车继续溯流）…',
                  value: followUpDraft,
                  onChange: (e) => setFollowUpDraft(e && e.target ? e.target.value : ''),
                }),
                h(
                  'button',
                  {
                    type: 'submit',
                    className: 'fm-upstream-act-btn is-primary',
                    disabled: busy || !followUpDraft.trim(),
                  },
                  '追问',
                ),
              ),
            )
          })()
        : null,
    )
  }

  return { UpstreamBoardCanvas }
}

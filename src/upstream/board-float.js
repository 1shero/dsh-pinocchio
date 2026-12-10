/**
 * Non-modal macOS-style floating window shell for Mainline B1 Upstream Evidence Board.
 *
 * - Default 780x540, `z-index: 9650..9659`, draggable, resizable, maximizable
 * - Dual-view switcher: `[ 🕸️ 证据墙 | 📄 单卡 ]`
 * - Topbar: editable title, `🚩 红线` manual toggle (+ `审计全墙`), model/effort selector,
 *   `📚 历史`, `📎 线索源 (N)` (with file drag-and-drop onto float), `🩺 诊断`
 * - Bottom bar: 1-line live read-only recon progress + `[取消]`, `⚡ 沿已探索支流重串原点`
 *
 * Zero module-level mutable state.
 */
import { baseName } from '../core/paths.js'
import { usePresence } from '../ui/presence.js'
import {
  diagnosticsPulseSvg,
  flagAuditSvg,
  focusCardSvg,
  graphBoardSvg,
  historyClockSvg,
  paperclipSvg,
} from '../ui/chrome-icons.js'
import { createUpstreamBoardCanvas } from './board-canvas.js'
import { createUpstreamBoardFocus } from './board-focus.js'

const MIN_W = 540
const MIN_H = 380

export function extractDroppedPaths(dataTransfer) {
  if (!dataTransfer) return []
  const out = []
  try {
    const custom = dataTransfer.getData('application/x-dsh-fm-paths') || dataTransfer.getData('text/x-fm-paths')
    if (custom) {
      const parsed = JSON.parse(custom)
      if (Array.isArray(parsed)) {
        for (const p of parsed) if (typeof p === 'string' && p.trim()) out.push(p.trim())
      }
    }
  } catch {
    /* ignore */
  }
  if (out.length === 0 && dataTransfer.files && dataTransfer.files.length > 0) {
    for (const f of Array.from(dataTransfer.files)) {
      if (f && typeof f.path === 'string' && f.path.trim()) out.push(f.path.trim())
    }
  }
  if (out.length === 0 && typeof dataTransfer.getData === 'function') {
    try {
      const plain = String(dataTransfer.getData('text/plain') || '')
      if (plain) {
        for (const line of plain.split(/\r?\n/)) {
          const trimmed = line.trim()
          if (trimmed && /^([A-Za-z]:[\\/]|\\\\|\/)/.test(trimmed)) {
            out.push(trimmed)
          }
        }
      }
    } catch {
      /* ignore */
    }
  }
  return Array.from(new Set(out))
}

export function createUpstreamBoardFloatLayer(deps = {}) {
  const h = deps.h
  const React = deps.React
  const client = deps.upstreamClient
  const shield = deps.shield || null
  const getModels = typeof deps.getModels === 'function' ? deps.getModels : () => []
  const canvasMod = createUpstreamBoardCanvas({ h, React, shield })
  const focusMod = createUpstreamBoardFocus({ h, React })

  function UpstreamBoardFloat(props) {
    const fl = props.float
    const board = fl.board || {}
    const boardId = fl.boardId
    const nodes = Array.isArray(fl.nodes) ? fl.nodes : []
    const edges = Array.isArray(fl.edges) ? fl.edges : []
    const bounds = fl.bounds || { x: 120, y: 70, width: 780, height: 540, maximized: false }
    const viewMode = board.viewMode === 'focus' ? 'focus' : 'board'
    const auditEnabled = Boolean(board.auditEnabled)
    const extraFiles = Array.isArray(board.extraFiles) ? board.extraFiles : []
    const models = getModels() || []

    const [editingTitle, setEditingTitle] = React.useState(false)
    const [titleDraft, setTitleDraft] = React.useState(board.title || '')
    const [historyOpen, setHistoryOpen] = React.useState(false)
    const historyPres = usePresence(React, historyOpen, 135)
    const [historyItems, setHistoryItems] = React.useState([])
    const [sourcesOpen, setSourcesOpen] = React.useState(false)
    const [dropActive, setDropActive] = React.useState(false)
    const floatRef = React.useRef(null)
    const dragCleanupRef = React.useRef(null)

    React.useEffect(() => {
      if (!historyOpen || typeof document === 'undefined' || typeof document.addEventListener !== 'function') {
        return undefined
      }
      const onDown = (event) => {
        const target = event && event.target
        if (
          target &&
          typeof target.closest === 'function' &&
          target.closest('[data-upstream-history-pop="1"], [data-upstream-history-btn="1"]')
        ) {
          return
        }
        setHistoryOpen(false)
      }
      const onKey = (event) => {
        if (event && event.key === 'Escape') {
          if (typeof event.stopPropagation === 'function') event.stopPropagation()
          setHistoryOpen(false)
        }
      }
      document.addEventListener('pointerdown', onDown, true)
      document.addEventListener('keydown', onKey, true)
      return () => {
        document.removeEventListener('pointerdown', onDown, true)
        document.removeEventListener('keydown', onKey, true)
      }
    }, [historyOpen])

    React.useEffect(() => {
      setTitleDraft(board.title || '')
    }, [board.title])

    React.useEffect(() => {
      return () => {
        if (dragCleanupRef.current) {
          dragCleanupRef.current()
          dragCleanupRef.current = null
        }
      }
    }, [])

    const startMove = (event) => {
      if (!event || event.button !== 0 || bounds.maximized) return
      if (event.target && typeof event.target.closest === 'function' && event.target.closest('button, input, select')) {
        return
      }
      if (typeof event.preventDefault === 'function') event.preventDefault()
      if (dragCleanupRef.current) dragCleanupRef.current()
      client.focusFloat(boardId)
      const sx = event.clientX
      const sy = event.clientY
      const ox = Number(bounds.x) || 80
      const oy = Number(bounds.y) || 60
      let latestX = ox
      let latestY = oy
      let moved = false
      let done = false

      if (shield && typeof shield.show === 'function') shield.show('default')
      const onMove = (ev) => {
        const vw = window.innerWidth || 1280
        const vh = window.innerHeight || 720
        latestX = Math.max(8, Math.min(vw - 120, Math.round(ox + (ev.clientX - sx))))
        latestY = Math.max(36, Math.min(vh - 60, Math.round(oy + (ev.clientY - sy))))
        moved = true
        if (floatRef.current) {
          floatRef.current.style.left = `${latestX}px`
          floatRef.current.style.top = `${latestY}px`
        }
      }
      const finish = () => {
        if (done) return
        done = true
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', finish)
        window.removeEventListener('pointercancel', finish)
        window.removeEventListener('blur', finish)
        if (shield && typeof shield.hide === 'function') shield.hide()
        if (dragCleanupRef.current === finish) dragCleanupRef.current = null
        if (moved) client.updateFloatBounds(boardId, { x: latestX, y: latestY })
      }
      dragCleanupRef.current = finish
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', finish)
      window.addEventListener('pointercancel', finish)
      window.addEventListener('blur', finish)
    }

    const startResize = (event) => {
      if (!event || event.button !== 0 || bounds.maximized) return
      if (typeof event.preventDefault === 'function') event.preventDefault()
      event.stopPropagation()
      if (dragCleanupRef.current) dragCleanupRef.current()
      client.focusFloat(boardId)
      const sx = event.clientX
      const sy = event.clientY
      const ow = Number(bounds.width) || 780
      const oh = Number(bounds.height) || 540
      let latestW = ow
      let latestH = oh
      let moved = false
      let done = false

      if (shield && typeof shield.show === 'function') shield.show('nwse-resize')
      const onMove = (ev) => {
        const vw = window.innerWidth || 1280
        const vh = window.innerHeight || 720
        latestW = Math.max(MIN_W, Math.min(vw - 24, Math.round(ow + (ev.clientX - sx))))
        latestH = Math.max(MIN_H, Math.min(vh - 48, Math.round(oh + (ev.clientY - sy))))
        moved = true
        if (floatRef.current) {
          floatRef.current.style.width = `${latestW}px`
          floatRef.current.style.height = `${latestH}px`
        }
      }
      const finish = () => {
        if (done) return
        done = true
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', finish)
        window.removeEventListener('pointercancel', finish)
        window.removeEventListener('blur', finish)
        if (shield && typeof shield.hide === 'function') shield.hide()
        if (dragCleanupRef.current === finish) dragCleanupRef.current = null
        if (moved) client.updateFloatBounds(boardId, { width: latestW, height: latestH })
      }
      dragCleanupRef.current = finish
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', finish)
      window.addEventListener('pointercancel', finish)
      window.addEventListener('blur', finish)
    }

    const style = bounds.maximized
      ? {
          left: '16px',
          top: '42px',
          width: 'calc(100vw - 32px)',
          height: 'calc(100vh - 58px)',
          zIndex: fl.zIndex || 9650,
        }
      : {
          left: `${bounds.x}px`,
          top: `${bounds.y}px`,
          width: `${bounds.width}px`,
          height: `${bounds.height}px`,
          zIndex: fl.zIndex || 9650,
        }

    const upstreamCount = nodes.filter((n) => n && n.nodeId !== (board.originNodeId || 'origin')).length
    const understoodCount = nodes.filter((n) => n && n.understood).length

    return h(
      'section',
      {
        ref: floatRef,
        className:
          'fm-upstream-float' +
          (props.isGlass ? ' is-glass' : '') +
          (props.isLight ? ' is-light' : '') +
          (dropActive ? ' is-drop-active' : ''),
        role: 'dialog',
        'aria-label': `溯流证据墙：${board.title || ''}`,
        'data-upstream-float': boardId,
        'data-origin-win-id': fl.originWindowId || '',
        'data-origin-file-path': board.originFilePath || '',
        'data-workspace-root': board.workspaceRoot || '',
        style,
        onPointerDown: () => client.focusFloat(boardId),
        onDragOver: (event) => {
          if (!event) return
          event.preventDefault()
          if (!dropActive) setDropActive(true)
        },
        onDragLeave: (event) => {
          if (event && event.currentTarget && !event.currentTarget.contains(event.relatedTarget)) {
            setDropActive(false)
          }
        },
        onDrop: (event) => {
          if (!event) return
          event.preventDefault()
          event.stopPropagation()
          setDropActive(false)
          const paths = extractDroppedPaths(event.dataTransfer)
          if (paths.length > 0) client.addExtraFiles(boardId, paths)
        },
      },
      // Topbar
      h(
        'header',
        { className: 'fm-upstream-head', onPointerDown: startMove },
        h(
          'div',
          { className: 'fm-traffic-lights', role: 'group', 'aria-label': '浮窗控制' },
          h(
            'button',
            {
              type: 'button',
              className: 'fm-tl-btn is-close',
              title: '关闭并归档隐藏溯源会话',
              'aria-label': '关闭证据墙',
              onClick: () => client.closeBoard(boardId),
            },
            h(
              'svg',
              {
                className: 'fm-tl-glyph',
                width: 7,
                height: 7,
                viewBox: '0 0 10 10',
                fill: 'none',
                stroke: 'currentColor',
                strokeWidth: 1.75,
              },
              h('path', { d: 'M2.3 2.3l5.4 5.4M7.7 2.3l-5.4 5.4' }),
            ),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'fm-tl-btn is-max',
              title: bounds.maximized ? '还原窗口大小' : '最大化证据墙',
              'aria-label': bounds.maximized ? '还原' : '最大化',
              onClick: () => client.updateFloatBounds(boardId, { maximized: !bounds.maximized }),
            },
            h(
              'svg',
              {
                className: 'fm-tl-glyph',
                width: 7,
                height: 7,
                viewBox: '0 0 10 10',
                fill: 'none',
                stroke: 'currentColor',
                strokeWidth: 1.6,
              },
              h('path', { d: 'M2.5 5h5M5 2.5v5' }),
            ),
          ),
        ),
        editingTitle
          ? h('input', {
              type: 'text',
              className: 'fm-upstream-title-input',
              autoFocus: true,
              value: titleDraft,
              onChange: (e) => setTitleDraft(e && e.target ? e.target.value : ''),
              onBlur: () => {
                setEditingTitle(false)
                if (titleDraft.trim() && titleDraft.trim() !== board.title) {
                  client.updateBoard(boardId, { op: 'patch', title: titleDraft.trim() })
                }
              },
              onKeyDown: (e) => {
                if (e.key === 'Enter') e.currentTarget.blur()
                if (e.key === 'Escape') {
                  setTitleDraft(board.title || '')
                  setEditingTitle(false)
                }
              },
            })
          : h(
              'button',
              {
                type: 'button',
                className: 'fm-upstream-title-btn',
                title: '点击编辑证据墙标题',
                onClick: () => setEditingTitle(true),
              },
              board.title || '溯流证据墙',
            ),
        h(
          'div',
          { className: 'fm-upstream-seg', role: 'tablist', 'aria-label': '视图切换' },
          h(
            'button',
            {
              type: 'button',
              role: 'tab',
              'aria-selected': viewMode === 'board' ? 'true' : 'false',
              className: 'fm-upstream-seg-btn' + (viewMode === 'board' ? ' active' : ''),
              onClick: () => client.updateBoard(boardId, { op: 'patch', viewMode: 'board' }),
            },
            graphBoardSvg(h, { size: 12 }),
            '证据墙',
          ),
          h(
            'button',
            {
              type: 'button',
              role: 'tab',
              'aria-selected': viewMode === 'focus' ? 'true' : 'false',
              className: 'fm-upstream-seg-btn' + (viewMode === 'focus' ? ' active' : ''),
              onClick: () => client.updateBoard(boardId, { op: 'patch', viewMode: 'focus' }),
            },
            focusCardSvg(h, { size: 12 }),
            '单卡',
          ),
        ),
        h('span', { className: 'fm-spacer' }),
        h(
          'button',
          {
            type: 'button',
            className: 'fm-upstream-pill-btn' + (auditEnabled ? ' is-audit-on' : ''),
            'data-upstream-audit-toggle': '1',
            title: auditEnabled
              ? '关闭严谨审计（隐藏红线挑刺）'
              : '开启严谨审计（红线：检查隐含前提、概念漂移与逻辑跳步）',
            onClick: () => client.updateBoard(boardId, { op: 'patch', auditEnabled: !auditEnabled }),
          },
          flagAuditSvg(h, { size: 12 }),
          auditEnabled ? '红线开' : '红线',
        ),
        auditEnabled
          ? h(
              'button',
              {
                type: 'button',
                className: 'fm-upstream-pill-btn is-audit-run',
                disabled: fl.busy,
                'data-upstream-audit-run': '1',
                onClick: () => client.auditBoard(boardId),
              },
              '审计全墙',
            )
          : null,
        models.length > 0
          ? h(
              'select',
              {
                className: 'fm-upstream-model-select',
                title: '切换溯源模型 / 思考强度',
                'aria-label': '溯源模型',
                value: board.modelSpec || '',
                onChange: (e) => client.updateBoard(boardId, { op: 'patch', modelSpec: e.target.value }),
              },
              h('option', { value: '' }, '默认模型'),
              models.map((m) =>
                m.efforts && m.efforts.length > 0
                  ? m.efforts.map((ef) =>
                      h(
                        'option',
                        { key: `${m.value}@${ef.id}`, value: `${m.value}@${ef.id}` },
                        `${m.label} (${ef.name})`,
                      ),
                    )
                  : h('option', { key: m.value, value: m.value }, m.label),
              ),
            )
          : null,
        h(
          'button',
          {
            type: 'button',
            className: 'fm-upstream-pill-btn' + (sourcesOpen ? ' active' : ''),
            title: '补充线索文件（可直接拖入文件到浮窗）',
            onClick: () => {
              setHistoryOpen(false)
              setSourcesOpen((v) => !v)
            },
          },
          paperclipSvg(h, { size: 12 }),
          `线索源 (${extraFiles.length})`,
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'fm-upstream-pill-btn' + (historyOpen ? ' active' : ''),
            'data-upstream-history-btn': '1',
            title: '溯流历史证据墙',
            onClick: () => {
              setSourcesOpen(false)
              const next = !historyOpen
              setHistoryOpen(next)
              if (next) {
                client
                  .listBoards(board.originFilePath || '')
                  .then(setHistoryItems)
                  .catch(() => {})
              }
            },
          },
          historyClockSvg(h, { size: 12 }),
          '历史',
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'fm-upstream-pill-btn',
            'data-upstream-open-diag': '1',
            title: '原型全量诊断台与一键清零',
            onClick: () => client.openDiagnostics({ boardId, cwd: board.workspaceRoot || '' }),
          },
          diagnosticsPulseSvg(h, { size: 12 }),
          '诊断',
        ),
      ),

      // Optional popovers (extra files / history)
      sourcesOpen
        ? h(
            'div',
            { className: 'fm-upstream-subbar', 'data-upstream-sources-bar': '1' },
            h(
              'span',
              {
                className: 'fm-upstream-subbar-label',
                style: { display: 'inline-flex', alignItems: 'center', gap: '4px' },
              },
              paperclipSvg(h, { size: 12 }),
              '补充线索文件（从文件窗口拖入任意文件即可追加）：',
            ),
            extraFiles.length > 0
              ? extraFiles.map((fp) =>
                  h(
                    'span',
                    { key: fp, className: 'fm-upstream-file-chip', title: fp },
                    h('span', null, baseName(fp) || fp),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'fm-upstream-chip-x',
                        onClick: () => client.removeExtraFile(boardId, fp),
                      },
                      '×',
                    ),
                  ),
                )
              : h('span', { className: 'fm-upstream-subbar-empty' }, '暂无补充线索'),
          )
        : null,
      historyPres.mounted
        ? h(
            'div',
            {
              className: 'fm-upstream-history-pop' + (historyPres.closing ? ' is-closing' : ''),
              'data-upstream-history-pop': '1',
            },
            h(
              'div',
              { className: 'fm-upstream-history-head' },
              h(
                'span',
                { style: { display: 'inline-flex', alignItems: 'center', gap: '5px' } },
                historyClockSvg(h, { size: 12 }),
                '溯流历史证据墙（点击 0ms 只读重开）',
              ),
              h(
                'button',
                { type: 'button', className: 'fm-upstream-drawer-close', onClick: () => setHistoryOpen(false) },
                '×',
              ),
            ),
            h(
              'div',
              { className: 'fm-upstream-history-list' },
              historyItems.length > 0
                ? historyItems.map((item) =>
                    h(
                      'div',
                      {
                        key: item.boardId,
                        className: 'fm-upstream-history-row' + (item.boardId === boardId ? ' is-current' : ''),
                      },
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'fm-upstream-history-open',
                          onClick: () => {
                            setHistoryOpen(false)
                            client.openBoard(item.boardId, { originWindowId: fl.originWindowId })
                          },
                        },
                        h('span', { className: 'fm-upstream-history-name' }, item.title || '溯流证据墙'),
                        h(
                          'span',
                          { className: 'fm-upstream-history-meta' },
                          `${item.sameFile ? '当前文件 · ' : item.originFileName ? item.originFileName + ' · ' : ''}${Number(item.nodeCount) || 0} 节点`,
                        ),
                      ),
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'fm-upstream-history-del',
                          title: '永久删除该墙并清理隐藏会话',
                          onClick: () => {
                            client.deleteBoard(item.boardId).then(() => {
                              setHistoryItems((prev) => prev.filter((x) => x.boardId !== item.boardId))
                            })
                          },
                        },
                        '删除',
                      ),
                    ),
                  )
                : h('div', { className: 'fm-upstream-subbar-empty' }, '暂无历史证据墙'),
            ),
          )
        : null,

      // Error banner
      fl.error
        ? h('div', { className: 'fm-upstream-error-bar', role: 'alert' }, h('span', null, `⚠️ ${fl.error}`))
        : null,

      // Synthesis conclusion banner
      board.synthesisText
        ? h(
            'div',
            { className: 'fm-upstream-synth-bar', 'data-upstream-synth': '1' },
            h('span', { className: 'fm-upstream-synth-badge' }, '⚡ 顺流串联'),
            h('span', { className: 'fm-upstream-synth-text' }, board.synthesisText),
          )
        : null,

      // Body: Detective Evidence Board OR Single-Card Focus View
      h(
        'div',
        { className: 'fm-upstream-body' },
        viewMode === 'focus'
          ? h(focusMod.UpstreamBoardFocus, {
              board,
              nodes,
              edges,
              focusNodeId: fl.focusNodeId || fl.selectedNodeId || board.originNodeId || 'origin',
              busy: fl.busy,
              onSelectFocusNode: (nid) => client.selectNode(boardId, nid, { enterFocus: true }),
              onExpandNode: (nid, q) => client.expandNode(boardId, nid, q),
              onToggleUnderstood: (nid, val) =>
                client.updateBoard(boardId, { op: 'updateNode', nodeId: nid, understood: val }),
              onJumpToSource: (node) => client.jumpToSource(boardId, node),
            })
          : h(canvasMod.UpstreamBoardCanvas, {
              board,
              nodes,
              edges,
              selectedNodeId: fl.selectedNodeId || '',
              drawerOpen: Boolean(fl.drawerOpen),
              busy: fl.busy,
              isTopFloat: props.isTopFloat !== false,
              lastExpandMeta: fl.lastExpandMeta || null,
              onSelectNode: (nid, opts) =>
                client.selectNode(boardId, nid, {
                  openDrawer: opts && opts.openDrawer !== undefined ? Boolean(opts.openDrawer) : true,
                }),
              onEnterFocus: (nid) => client.selectNode(boardId, nid, { enterFocus: true }),
              onCloseDrawer: () => client.closeDrawer(boardId),
              onMoveNode: (nid, x, y) =>
                client.updateBoard(boardId, { op: 'moveNode', nodeId: nid, posX: x, posY: y, posManual: true }),
              onMoveNodes: (positions) => client.moveNodes(boardId, positions),
              onToggleCollapseBranch: (nid, val) => client.toggleCollapseBranch(boardId, nid, val),
              onAutoArrange: (layoutMode, nodeSizes) =>
                client.updateBoard(boardId, { op: 'autoArrange', layoutMode, nodeSizes }),
              onExpandNode: (nid, q) => client.expandNode(boardId, nid, q),
              onToggleUnderstood: (nid, val) =>
                client.updateBoard(boardId, { op: 'updateNode', nodeId: nid, understood: val }),
              onDeleteNode: (nid) => client.updateBoard(boardId, { op: 'deleteNode', nodeId: nid }),
              onJumpToSource: (node) => client.jumpToSource(boardId, node),
              onViewportChange: (vp) => client.updateBoard(boardId, { op: 'patch', viewport: vp }),
            }),
      ),

      // Footer bar
      h(
        'footer',
        { className: 'fm-upstream-foot' },
        fl.busy
          ? h(
              'div',
              { className: 'fm-upstream-status-line', role: 'status' },
              h('span', { className: 'fm-upstream-busy-dot', 'aria-hidden': 'true' }),
              h('span', { className: 'fm-upstream-status-text' }, fl.stageText || '正在只读侦察…'),
              h(
                'button',
                {
                  type: 'button',
                  className: 'fm-upstream-cancel-btn',
                  onClick: () => client.cancelRun(boardId),
                },
                '取消',
              ),
            )
          : h(
              'div',
              { className: 'fm-upstream-foot-ready' },
              h(
                'span',
                { className: 'fm-upstream-foot-meta' },
                `已探索 ${upstreamCount} 个上游节点 · 已懂 ${understoodCount}/${nodes.length}`,
              ),
              upstreamCount >= 1
                ? h(
                    'button',
                    {
                      type: 'button',
                      className: 'fm-upstream-synth-btn',
                      'data-upstream-synth-btn': '1',
                      onClick: () => client.synthesizeBoard(boardId),
                    },
                    '⚡ 沿已探索支流重串原点',
                  )
                : null,
            ),
      ),

      !bounds.maximized
        ? h('div', {
            className: 'fm-upstream-resize-se',
            title: '拖动调整大小',
            onPointerDown: startResize,
          })
        : null,
    )
  }

  function UpstreamBoardFloatLayer(props) {
    const floats = Array.isArray(props.floats) ? props.floats : []
    if (props.hidden || floats.length === 0) return null
    const maxZ = floats.reduce((m, f) => Math.max(m, Number(f && f.zIndex) || 0), 0)
    return h(
      React.Fragment,
      null,
      floats.map((fl) =>
        h(UpstreamBoardFloat, {
          key: fl.boardId,
          float: fl,
          isTopFloat: (Number(fl && fl.zIndex) || 0) >= maxZ,
          isGlass: Boolean(props.isGlass),
          isLight: Boolean(props.isLight),
        }),
      ),
    )
  }

  return { UpstreamBoardFloatLayer }
}

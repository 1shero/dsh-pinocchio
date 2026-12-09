// Desktop topbar (`.fm-topbar`) Smart 4-Slot Toaster Capsules (v5 Apple Pill):
// - Displays pinned cards + auto-surfaced active/error/unread non-rail cards (up to 4 inline)
//   via `selectTopbarCapsules(..., 4)`; excess spills into overflow dropdown.
// - Rounded 999px pill capsules with 15px tinted circular linear SVG icon, active-only LED
//   (zero gray dot on idle), and 12px frosted-glass (`7.5px` scaled) unread count badge.
// - Ephemeral capsules use dashed border + 1-click Pin and × dismiss (`dismissEphemeralTopbar`).
// - File drops strictly reject `event`-mode capsules (and incompatible extensions).
// Zero module-level mutable state.
import { usePresence } from '../ui/presence.js'
import { renderToasterGlyph } from './icons.js'
import {
  TOASTER_LED_SPECS,
  TOPBAR_MAX_INLINE,
  cardMatchesExtensions,
  hasAutoSchedule,
  hexToRgba,
  resolveToasterLedAndStatus,
  selectTopbarCapsules,
  toasterAccentInk,
} from './state.js'

function renderLedDot(h, ledState, sizePx = 6) {
  if (!ledState || ledState === 'idle') return null
  const spec = TOASTER_LED_SPECS[ledState]
  if (!spec) return null
  const animCls = spec.blink === 'fast' ? ' is-fast' : spec.blink === 'pulse' ? ' is-pulse' : ''
  const shadow = spec.glow && spec.glow !== 'none' ? `0 0 6px ${spec.glow}` : 'none'
  return h('span', {
    className: 'fm-toaster-led' + animCls,
    title: spec.label,
    'data-fm-toaster-led': ledState,
    style: {
      width: sizePx + 'px',
      height: sizePx + 'px',
      background: spec.color,
      boxShadow: shadow,
    },
  })
}

function renderScaledUnreadBadge(h, count) {
  if (!(count > 0)) return null
  const label = count > 99 ? '99+' : String(count)
  return h(
    'span',
    { className: 'fm-toaster-capsule-badge' + (count >= 10 ? ' is-wide' : '') },
    h('span', { className: 'fm-toaster-badge-num' }, label),
  )
}

export function createToasterTopbar(deps) {
  const h = deps.h
  const React = deps.React
  const getState = deps.getState
  const patch = deps.patch
  const drag = deps.drag
  const toasterClient = deps.toasterClient
  const liveStream = deps.liveStream || null
  const focusedWindow = typeof deps.focusedWindow === 'function' ? deps.focusedWindow : () => null

  function ToasterTopbar(props) {
    const enabled = Boolean(props && props.enabled)
    const state = getState()
    const isLight = Boolean(state && state.effectiveAppearance === 'light')
    const toasterState = state.toaster || {}
    const toasters = Array.isArray(toasterState.toasters)
      ? toasterState.toasters
      : Array.isArray(toasterState.instances)
        ? toasterState.instances
        : []
    const summaryMap = (toasterState.activeSummary && toasterState.activeSummary.byToaster) || {}
    const openPop = state.toasterPopover || null

    const [overflowOpen, setOverflowOpen] = React.useState(false)
    const { inline, overflow } = enabled
      ? selectTopbarCapsules(toasters, toasterState.activeSummary, TOPBAR_MAX_INLINE)
      : { inline: [], overflow: [] }
    const overflowPres = usePresence(React, overflowOpen && overflow.length > 0, 135)
    const [dragOverId, setDragOverId] = React.useState('')
    const [toasterDragActive, setToasterDragActive] = React.useState(false)
    const [pinZoneOver, setPinZoneOver] = React.useState(false)
    const [, setStreamTick] = React.useState(0)
    const wrapRef = React.useRef(null)

    React.useEffect(() => {
      if (!liveStream) return undefined
      return liveStream.subscribe(() => setStreamTick((n) => (n + 1) % 100000))
    }, [liveStream])

    React.useEffect(() => {
      if (!drag || typeof drag.subscribeToasterDrag !== 'function') return undefined
      const unsub = drag.subscribeToasterDrag((payload) => {
        setToasterDragActive(Boolean(payload && payload.toasterId && !payload.fromTopbar))
        if (!payload || payload.fromTopbar) setPinZoneOver(false)
      })
      return () => {
        unsub()
      }
    }, [])

    React.useEffect(() => {
      if (!enabled || overflow.length === 0) {
        if (overflowOpen) setOverflowOpen(false)
        return undefined
      }
      if (!overflowOpen || typeof document === 'undefined') return undefined
      const onDown = (event) => {
        if (wrapRef.current && wrapRef.current.contains && wrapRef.current.contains(event.target)) return
        setOverflowOpen(false)
      }
      const onKey = (event) => {
        if (event.key === 'Escape') {
          event.stopPropagation()
          setOverflowOpen(false)
        }
      }
      document.addEventListener('pointerdown', onDown, true)
      document.addEventListener('keydown', onKey, true)
      return () => {
        document.removeEventListener('pointerdown', onDown, true)
        document.removeEventListener('keydown', onKey, true)
      }
    }, [overflowOpen, enabled, overflow.length])

    if (!enabled) return null

    if (inline.length === 0 && !toasterDragActive) return null

    function canCapsuleAcceptFileDrop(toaster) {
      if (!toaster || toaster.inputMode === 'event') return false
      if (!drag || drag.isEmpty()) return false
      const paths = drag.getSelection()
      return paths.length > 0 && cardMatchesExtensions(toaster, paths)
    }

    function openCapsulePopover(event, toaster) {
      event.stopPropagation()
      setOverflowOpen(false)
      const el = event.currentTarget
      const rect = el && typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null
      const anchorRect = rect ? { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom } : null
      const win = focusedWindow()
      const winId = win && win.id ? win.id : ''
      const isToggleClose = Boolean(
        openPop && openPop.fromTopbar && openPop.toasterId === toaster.id && openPop.winId === winId,
      )
      if (!isToggleClose) {
        toasterClient.handleOutputs({ op: 'markSeen', toasterId: toaster.id }, win)
      }
      toasterClient.openPopover({
        toasterId: toaster.id,
        winId,
        anchorRect,
        side: 'right',
        preferDownward: true,
        fromTopbar: true,
        focusPending: Boolean(summaryMap[toaster.id] && summaryMap[toaster.id].pending > 0),
      })
    }

    function openCapsuleMenu(event, toaster, sum, ephemeral) {
      event.preventDefault()
      event.stopPropagation()
      const win = focusedWindow()
      const items = []
      if (toaster.inputMode === 'event') {
        items.push({
          label: '▶ 立即运行',
          onClick: () => toasterClient.runEventToaster(toaster.id, win),
        })
        if (hasAutoSchedule(toaster)) {
          const schedPaused = Boolean(toaster.trigger && toaster.trigger.paused)
          items.push({
            label: schedPaused ? '▶ 恢复自动运行' : '⏸ 暂停自动运行',
            onClick: () =>
              toasterClient.control(
                { op: schedPaused ? 'resumeSchedule' : 'pauseSchedule', toasterId: toaster.id },
                win,
              ),
          })
        }
      }
      if (sum && sum.remaining > 0) {
        items.push({
          label: '■ 停止全部任务',
          onClick: () => toasterClient.control({ op: 'stopToaster', toasterId: toaster.id }, win),
        })
      }
      if (toaster.outputDir && typeof toasterClient.openFolder === 'function') {
        items.push({
          label: '📁 打开产出文件夹',
          onClick: () => toasterClient.openFolder(toaster.outputDir, win),
        })
      }
      items.push(
        {
          label: '管理设置与监听…',
          onClick: () =>
            toasterClient.openManager({
              tab: 'config',
              selectedId: toaster.id,
              workspaceKey: win && toasterClient.resolveWorkspaceKey ? toasterClient.resolveWorkspaceKey(win) : '',
            }),
        },
        { separator: true },
        ephemeral
          ? {
              label: '📌 固定到桌面顶栏',
              onClick: () => toasterClient.updatePlacement({ op: 'pinTopbar', toasterId: toaster.id }, win),
            }
          : {
              label: '取消桌面顶栏固定',
              onClick: () => toasterClient.updatePlacement({ op: 'unpinTopbar', toasterId: toaster.id }, win),
            },
      )
      if (ephemeral) {
        items.push({
          label: '从顶栏收起（不删文件）',
          onClick: () => {
            if (typeof toasterClient.dismissEphemeralTopbar === 'function') {
              toasterClient.dismissEphemeralTopbar(toaster.id, win)
            } else {
              toasterClient.updatePlacement({ op: 'dismissEphemeralTopbar', toasterId: toaster.id }, win)
            }
          },
        })
      }
      patch({ menu: { x: event.clientX, y: event.clientY, items } })
    }

    function handleFileDropOnCapsule(event, toaster) {
      if (drag && typeof drag.isToasterDragging === 'function' && drag.isToasterDragging()) {
        const dragged = drag.getToasterDrag()
        if (dragged && dragged.fromTopbar) return
        event.preventDefault()
        event.stopPropagation()
        drag.clearToasterDrag()
        setPinZoneOver(false)
        if (dragged && dragged.toasterId) {
          toasterClient.updatePlacement({ op: 'pinTopbar', toasterId: dragged.toasterId }, focusedWindow())
        }
        return
      }
      if (!canCapsuleAcceptFileDrop(toaster)) return
      event.preventDefault()
      event.stopPropagation()
      setDragOverId('')
      const dropped = drag.getSelection().slice()
      if (typeof drag.reset === 'function') drag.reset()
      else drag.hideTip()
      if (dropped.length > 0) {
        toasterClient.handleDropOnToaster(toaster.id, dropped, focusedWindow())
      }
    }

    function renderCapsule(entry) {
      const toaster = entry.toaster
      const ephemeral = Boolean(entry.ephemeral)
      const sum = summaryMap[toaster.id] || {}
      const liveAct = liveStream ? liveStream.getCardActivity(toaster.id) : ''
      const resolved = resolveToasterLedAndStatus(toaster, sum, liveAct)
      const accent = toaster.color || '#f59e0b'
      const unread = Number(sum.unreadTotal != null ? sum.unreadTotal : sum.unreadOutputs) || 0
      const isBusy = (Number(sum.remaining) || 0) > 0
      const isOpen = Boolean(openPop && openPop.fromTopbar && openPop.toasterId === toaster.id)
      const isOver = dragOverId === toaster.id

      return h(
        'div',
        {
          key: toaster.id,
          role: 'button',
          tabIndex: 0,
          draggable: true,
          className:
            'fm-bar-btn fm-toaster-capsule' +
            (ephemeral ? ' is-ephemeral' : '') +
            (isOpen ? ' fm-on' : '') +
            (isBusy ? ' is-busy' : '') +
            (resolved.ledState === 'error' ? ' is-error' : '') +
            (resolved.ledState === 'pending' ? ' is-pending' : '') +
            (isOver ? ' is-drop-over' : ''),
          'data-fm-toaster-capsule': toaster.id,
          'data-fm-toaster-ephemeral': ephemeral ? '1' : '0',
          'data-toaster-card-trigger': '1',
          title:
            `${toaster.name} · ${resolved.statusText}` +
            (ephemeral
              ? '\n未常驻侧栏的活跃临时胶囊 · 可点 📌 固定或 × 收起'
              : '\n常驻顶栏胶囊 · 左键展开浮窗 · 拖拽到文件处理或文件夹监听 · 右键快捷菜单'),
          onClick: (event) => openCapsulePopover(event, toaster),
          onKeyDown: (event) => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault()
              openCapsulePopover(event, toaster)
            }
          },
          onContextMenu: (event) => openCapsuleMenu(event, toaster, sum, ephemeral),
          onDragStart: (event) => {
            event.stopPropagation()
            if (drag && typeof drag.startToasterDrag === 'function') {
              drag.startToasterDrag(event, {
                toasterId: toaster.id,
                name: toaster.name,
                icon: toaster.icon || '🍞',
                color: accent,
                fromTopbar: true,
              })
            }
          },
          onDragEnd: () => {
            if (drag && typeof drag.clearToasterDrag === 'function') drag.clearToasterDrag()
          },
          onDragEnter: (event) => {
            if (drag && typeof drag.isToasterDragging === 'function' && drag.isToasterDragging()) {
              const dragged = drag.getToasterDrag()
              if (dragged && dragged.fromTopbar) return
              event.preventDefault()
              setPinZoneOver(true)
              return
            }
            if (!canCapsuleAcceptFileDrop(toaster)) return
            event.preventDefault()
            event.stopPropagation()
            setDragOverId(toaster.id)
          },
          onDragOver: (event) => {
            if (drag && typeof drag.isToasterDragging === 'function' && drag.isToasterDragging()) {
              const dragged = drag.getToasterDrag()
              if (dragged && dragged.fromTopbar) return
              event.preventDefault()
              if (event.dataTransfer) event.dataTransfer.dropEffect = 'link'
              setPinZoneOver(true)
              return
            }
            if (!canCapsuleAcceptFileDrop(toaster)) return
            event.preventDefault()
            event.stopPropagation()
            if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
            if (dragOverId !== toaster.id) setDragOverId(toaster.id)
          },
          onDragLeave: (event) => {
            const related = event.relatedTarget
            if (related && event.currentTarget && event.currentTarget.contains(related)) return
            if (dragOverId === toaster.id) setDragOverId('')
          },
          onDrop: (event) => handleFileDropOnCapsule(event, toaster),
        },
        h(
          'span',
          {
            className: 'fm-toaster-capsule-ico-dot',
            style: {
              background: hexToRgba(accent, isLight ? 0.18 : 0.24),
              color: toasterAccentInk(accent, isLight),
            },
          },
          renderToasterGlyph(h, toaster.icon, { size: 10 }),
        ),
        h('span', { className: 'fm-toaster-capsule-name' }, toaster.name),
        renderLedDot(h, resolved.ledState, 6),
        isBusy
          ? h('span', { className: 'fm-toaster-capsule-stat' }, String(sum.remaining))
          : renderScaledUnreadBadge(h, unread),
        ephemeral
          ? h(
              'button',
              {
                type: 'button',
                className: 'fm-toaster-cap-act',
                'data-fm-topbar-ephemeral-pin': toaster.id,
                title: '固定到桌面顶栏',
                'aria-label': '固定到桌面顶栏',
                onClick: (event) => {
                  event.stopPropagation()
                  toasterClient.updatePlacement({ op: 'pinTopbar', toasterId: toaster.id }, focusedWindow())
                },
              },
              '📌',
            )
          : null,
        ephemeral
          ? h(
              'button',
              {
                type: 'button',
                className: 'fm-toaster-cap-act is-dismiss',
                'data-fm-topbar-ephemeral-dismiss': toaster.id,
                title: '从顶栏收起（不删文件）',
                'aria-label': '从顶栏收起',
                onClick: (event) => {
                  event.stopPropagation()
                  if (typeof toasterClient.dismissEphemeralTopbar === 'function') {
                    toasterClient.dismissEphemeralTopbar(toaster.id, focusedWindow())
                  } else {
                    toasterClient.updatePlacement(
                      { op: 'dismissEphemeralTopbar', toasterId: toaster.id },
                      focusedWindow(),
                    )
                  }
                },
              },
              '×',
            )
          : null,
      )
    }

    const overflowUnread = overflow.reduce((acc, entry) => {
      const s = summaryMap[entry.toaster.id] || {}
      return acc + (Number(s.unreadTotal != null ? s.unreadTotal : s.unreadOutputs) || 0)
    }, 0)
    const isEntryTripped = (entry) =>
      Boolean(
        entry &&
        entry.toaster &&
        Array.isArray(entry.toaster.watchRoutes) &&
        entry.toaster.watchRoutes.some((r) => r && r.tripped),
      )
    const overflowLed = overflow.some((e) => (summaryMap[e.toaster.id] || {}).pending > 0)
      ? 'pending'
      : overflow.some((e) => (Number((summaryMap[e.toaster.id] || {}).remaining) || 0) > 0)
        ? 'running'
        : overflow.some((e) => (Number((summaryMap[e.toaster.id] || {}).errorJobs) || 0) > 0 || isEntryTripped(e))
          ? 'error'
          : overflow.some((e) => (Number((summaryMap[e.toaster.id] || {}).interruptedJobs) || 0) > 0)
            ? 'interrupted'
            : 'idle'

    return h(
      'div',
      {
        ref: wrapRef,
        className: 'fm-toaster-topbar' + (pinZoneOver ? ' is-pin-over' : ''),
        'data-fm-toaster-topbar': '1',
        onDragOver: (event) => {
          if (!drag || typeof drag.isToasterDragging !== 'function' || !drag.isToasterDragging()) return
          const dragged = drag.getToasterDrag()
          if (dragged && dragged.fromTopbar) return
          event.preventDefault()
          event.stopPropagation()
          if (event.dataTransfer) event.dataTransfer.dropEffect = 'link'
          if (!pinZoneOver) setPinZoneOver(true)
        },
        onDragLeave: (event) => {
          const related = event.relatedTarget
          if (related && event.currentTarget && event.currentTarget.contains(related)) return
          setPinZoneOver(false)
        },
        onDrop: (event) => {
          if (!drag || typeof drag.isToasterDragging !== 'function' || !drag.isToasterDragging()) return
          const dragged = drag.getToasterDrag()
          if (dragged && dragged.fromTopbar) return
          event.preventDefault()
          event.stopPropagation()
          drag.clearToasterDrag()
          setPinZoneOver(false)
          if (dragged && dragged.toasterId) {
            toasterClient.updatePlacement({ op: 'pinTopbar', toasterId: dragged.toasterId }, focusedWindow())
          }
        },
      },
      inline.map(renderCapsule),
      overflow.length > 0
        ? h(
            'div',
            { className: 'fm-toaster-overflow-wrap' },
            h(
              'button',
              {
                type: 'button',
                className: 'fm-bar-btn fm-toaster-capsule fm-toaster-overflow-btn' + (overflowOpen ? ' fm-on' : ''),
                'data-fm-toaster-overflow': String(overflow.length),
                title: `其余 ${overflow.length} 台顶栏面包机`,
                onClick: (event) => {
                  event.stopPropagation()
                  setOverflowOpen((v) => !v)
                },
              },
              renderLedDot(h, overflowLed, 6),
              renderToasterGlyph(h, 'toaster', { size: 11 }),
              h('span', null, `+${overflow.length}`),
              renderScaledUnreadBadge(h, overflowUnread),
            ),
            overflowPres.mounted
              ? h(
                  'div',
                  {
                    className: 'fm-toaster-overflow-pop' + (overflowPres.closing ? ' is-closing' : ''),
                    'data-fm-toaster-overflow-pop': '1',
                    style: (() => {
                      const r =
                        wrapRef.current && typeof wrapRef.current.getBoundingClientRect === 'function'
                          ? wrapRef.current.getBoundingClientRect()
                          : null
                      if (!r || !r.right || r.right >= 264) return undefined
                      return { right: 'auto', left: '0' }
                    })(),
                    onClick: (event) => event.stopPropagation(),
                  },
                  overflow.map(({ toaster, ephemeral }) => {
                    const sum = summaryMap[toaster.id] || {}
                    const liveAct = liveStream ? liveStream.getCardActivity(toaster.id) : ''
                    const resolved = resolveToasterLedAndStatus(toaster, sum, liveAct)
                    const unread = Number(sum.unreadTotal != null ? sum.unreadTotal : sum.unreadOutputs) || 0
                    const isBusy = (Number(sum.remaining) || 0) > 0
                    const accent = toaster.color || '#f59e0b'
                    return h(
                      'div',
                      {
                        key: toaster.id,
                        className: 'fm-toaster-overflow-row' + (dragOverId === toaster.id ? ' is-drop-over' : ''),
                        'data-toaster-card-trigger': '1',
                        onClick: (event) => openCapsulePopover(event, toaster),
                        onContextMenu: (event) => openCapsuleMenu(event, toaster, sum, ephemeral),
                        onDragOver: (event) => {
                          if (!canCapsuleAcceptFileDrop(toaster)) return
                          event.preventDefault()
                          event.stopPropagation()
                          setDragOverId(toaster.id)
                        },
                        onDragLeave: () => {
                          if (dragOverId === toaster.id) setDragOverId('')
                        },
                        onDrop: (event) => handleFileDropOnCapsule(event, toaster),
                      },
                      h(
                        'span',
                        {
                          className: 'fm-toaster-capsule-ico-dot',
                          style: {
                            background: hexToRgba(accent, isLight ? 0.18 : 0.24),
                            color: toasterAccentInk(accent, isLight),
                          },
                        },
                        renderToasterGlyph(h, toaster.icon, { size: 10 }),
                      ),
                      renderLedDot(h, resolved.ledState, 6),
                      h('span', { className: 'fm-toaster-overflow-name' }, toaster.name),
                      h('span', { className: 'fm-toaster-overflow-tag' }, ephemeral ? '临时' : '常驻'),
                      isBusy
                        ? h('span', { className: 'fm-toaster-capsule-stat' }, '剩 ' + sum.remaining)
                        : renderScaledUnreadBadge(h, unread),
                    )
                  }),
                )
              : null,
          )
        : null,
      toasterDragActive
        ? h(
            'div',
            {
              className: 'fm-toaster-topbar-pin-hint' + (pinZoneOver ? ' is-over' : ''),
              'data-fm-toaster-topbar-drop': '1',
            },
            '📌 松手固定顶栏',
          )
        : null,
    )
  }

  return { ToasterTopbar }
}

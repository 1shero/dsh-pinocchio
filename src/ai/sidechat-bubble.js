/**
 * Sidechat ("顺便问一句") second-input bubble & right-click all-history manager popover (Wave 2).
 * Zero module-level mutable state.
 */
import { createSidechatEntryButton, renderSidechatIcon } from './sidechat-entry.js'

const DEFAULT_BUBBLE_WIDTH = 356
const DEFAULT_BUBBLE_HEIGHT = 230
const DEFAULT_POPOVER_WIDTH = 336
const DEFAULT_POPOVER_HEIGHT = 340

function finiteTs(value) {
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}

/**
 * Sort sidechat records by `lastActiveAt` DESC (tie-break `createdAt` DESC)
 * and optionally slice to `limit`.
 */
export function selectBubbleHistory(sessions, limit = 3) {
  const list = Array.isArray(sessions) ? sessions.filter((s) => s && s.sessionId) : []
  const sorted = list.slice().sort((a, b) => {
    const diff = finiteTs(b.lastActiveAt) - finiteTs(a.lastActiveAt)
    if (diff !== 0) return diff
    const createdDiff = finiteTs(b.createdAt) - finiteTs(a.createdAt)
    if (createdDiff !== 0) return createdDiff
    return String(a.sessionId).localeCompare(String(b.sessionId))
  })
  if (Number.isFinite(Number(limit)) && Number(limit) > 0) {
    return sorted.slice(0, Math.floor(Number(limit)))
  }
  return sorted
}

/**
 * Position the bubble cleanly anchored above the trigger rect, clamped within
 * the current viewport with a 12px safety margin.
 */
export function clampBubblePosition(anchor, viewport, size = {}) {
  const vw = Math.max(320, Number((viewport && viewport.width) || 1280))
  const vh = Math.max(240, Number((viewport && viewport.height) || 760))
  const width = Math.min(vw - 24, Math.max(260, Number(size.width) || DEFAULT_BUBBLE_WIDTH))
  const height = Math.min(vh - 24, Math.max(140, Number(size.height) || DEFAULT_BUBBLE_HEIGHT))
  const rect = anchor && typeof anchor === 'object' ? anchor : {}
  const anchorLeft = Number.isFinite(Number(rect.left)) ? Number(rect.left) : Math.round((vw - width) / 2)
  const anchorTop = Number.isFinite(Number(rect.top)) ? Number(rect.top) : Math.round(vh * 0.65)
  const anchorWidth = Number.isFinite(Number(rect.width)) ? Number(rect.width) : 0
  const anchorHeight = Number.isFinite(Number(rect.height)) ? Number(rect.height) : 0

  let left = Math.round(anchorLeft + anchorWidth / 2 - width / 2)
  left = Math.max(12, Math.min(vw - width - 12, left))

  // Prefer placing directly above the trigger; if insufficient headroom, place below.
  let top = Math.round(anchorTop - height - 10)
  if (top < 40) {
    const below = Math.round(anchorTop + anchorHeight + 10)
    top = below + height <= vh - 12 ? below : Math.max(12, Math.min(vh - height - 12, top))
  }
  return { left, top, width }
}

function formatRelativeTime(ts) {
  const ms = finiteTs(ts)
  if (!ms) return ''
  const diff = Math.max(0, Date.now() - ms)
  const min = Math.floor(diff / 60000)
  if (min < 1) return '刚刚'
  if (min < 60) return min + ' 分钟前'
  const hr = Math.floor(min / 60)
  if (hr < 24) return hr + ' 小时前'
  const day = Math.floor(hr / 24)
  if (day < 30) return day + ' 天前'
  const d = new Date(ms)
  return `${d.getMonth() + 1}/${d.getDate()}`
}

function renderSendIcon(h, size = 13) {
  return h(
    'svg',
    {
      width: size,
      height: size,
      viewBox: '0 0 16 16',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.6,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': 'true',
    },
    h('path', { d: 'M8 12.5V3.5' }),
    h('path', { d: 'M4.2 7.2L8 3.4l3.8 3.8' }),
  )
}

function renderCloseIcon(h, size = 12) {
  return h(
    'svg',
    {
      width: size,
      height: size,
      viewBox: '0 0 16 16',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.7,
      strokeLinecap: 'round',
      'aria-hidden': 'true',
    },
    h('path', { d: 'M4 4l8 8M12 4l-8 8' }),
  )
}

function renderTrashIcon(h, size = 12) {
  return h(
    'svg',
    {
      width: size,
      height: size,
      viewBox: '0 0 16 16',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.45,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': 'true',
    },
    h('path', { d: 'M3 4.5h10' }),
    h('path', { d: 'M6 4.5V3.2a.7.7 0 0 1 .7-.7h2.6a.7.7 0 0 1 .7.7v1.3' }),
    h('path', { d: 'M4.4 4.5l.6 8.3a1 1 0 0 0 1 .9h4a1 1 0 0 0 1-.9l.6-8.3' }),
  )
}

export function createSidechatBubble(deps) {
  const h = deps.h
  const React = deps.React

  /**
   * Second-input bubble anchored above the trigger:
   *  - Empty input shows Top-3 recent history items (lastActiveAt DESC) with keyboard ↑/↓/Enter/Esc.
   *  - Typing ANY character immediately hides the history list.
   *  - Enter submits (Shift+Enter inserts newline).
   */
  function SidechatBubble(props) {
    const bubble = props && props.bubble ? props.bubble : null
    const isGlass = Boolean(props && props.isGlass)
    const isLight = Boolean(props && props.isLight)
    const onSubmit = typeof (props && props.onSubmit) === 'function' ? props.onSubmit : () => {}
    const onSelectHistory = typeof (props && props.onSelectHistory) === 'function' ? props.onSelectHistory : () => {}
    const onClose = typeof (props && props.onClose) === 'function' ? props.onClose : () => {}

    const [inputText, setInputText] = React.useState('')
    const [activeIndex, setActiveIndex] = React.useState(-1)
    const [dragPos, setDragPos] = React.useState(null)
    const rootRef = React.useRef(null)
    const inputRef = React.useRef(null)
    const composingRef = React.useRef(false)
    const dragCleanupRef = React.useRef(null)

    const bubbleKey = bubble
      ? `${bubble.winId || ''}|${bubble.parentSessionId || ''}|${bubble.atSeq || ''}|${bubble.openedAt || ''}`
      : ''

    React.useEffect(() => {
      return () => {
        if (dragCleanupRef.current) {
          dragCleanupRef.current()
          dragCleanupRef.current = null
        }
      }
    }, [])

    React.useEffect(() => {
      setInputText('')
      setActiveIndex(-1)
      setDragPos(null)
      if (dragCleanupRef.current) {
        dragCleanupRef.current()
        dragCleanupRef.current = null
      }
      if (!bubble) return undefined
      const timer = setTimeout(() => {
        if (inputRef.current && typeof inputRef.current.focus === 'function') {
          inputRef.current.focus()
        }
      }, 0)
      return () => clearTimeout(timer)
    }, [bubbleKey])

    React.useEffect(() => {
      if (!bubble || typeof document === 'undefined') return undefined
      const onPointerDown = (event) => {
        const el = rootRef.current
        if (!el || !event || !event.target) return
        if (typeof el.contains === 'function' && el.contains(event.target)) return
        if (typeof event.target.closest === 'function' && event.target.closest('[data-sidechat-entry="1"]')) return
        onClose()
      }
      document.addEventListener('pointerdown', onPointerDown, true)
      return () => document.removeEventListener('pointerdown', onPointerDown, true)
    }, [bubbleKey, onClose])

    React.useEffect(() => {
      if (!bubble || !dragPos || typeof window === 'undefined') return undefined
      const onResize = () => {
        const vw = window.innerWidth
        const vh = window.innerHeight
        const width = Math.min(vw - 24, DEFAULT_BUBBLE_WIDTH)
        setDragPos((prev) => {
          if (!prev) return prev
          const clampedLeft = Math.max(12, Math.min(vw - width - 12, prev.left))
          const clampedTop = Math.max(12, Math.min(vh - 80, prev.top))
          if (clampedLeft === prev.left && clampedTop === prev.top) return prev
          return { left: clampedLeft, top: clampedTop }
        })
      }
      window.addEventListener('resize', onResize)
      return () => window.removeEventListener('resize', onResize)
    }, [bubbleKey, Boolean(dragPos)])

    if (!bubble) return null

    const showHistory = inputText.length === 0
    const visibleHistory = showHistory ? selectBubbleHistory(bubble.history, 3) : []
    const effectiveHeight = showHistory && visibleHistory.length > 0 ? DEFAULT_BUBBLE_HEIGHT : 138
    const viewport =
      typeof window !== 'undefined'
        ? { width: window.innerWidth, height: window.innerHeight }
        : { width: 1280, height: 760 }
    const anchoredPos = clampBubblePosition(bubble.anchorRect, viewport, {
      width: DEFAULT_BUBBLE_WIDTH,
      height: effectiveHeight,
    })
    const pos = dragPos
      ? {
          left: Math.max(12, Math.min(viewport.width - anchoredPos.width - 12, dragPos.left)),
          top: Math.max(12, Math.min(viewport.height - 80, dragPos.top)),
          width: anchoredPos.width,
        }
      : anchoredPos

    const startDrag = (event) => {
      if (!event || event.button !== 0) return
      if (
        event.target &&
        typeof event.target.closest === 'function' &&
        event.target.closest('button, input, textarea, select, a, [contenteditable]')
      ) {
        return
      }
      if (typeof event.preventDefault === 'function') event.preventDefault()
      if (typeof event.stopPropagation === 'function') event.stopPropagation()
      const activePointerId = typeof event.pointerId === 'number' ? event.pointerId : null
      const startX = Number(event.clientX) || 0
      const startY = Number(event.clientY) || 0
      const origLeft = pos.left
      const origTop = pos.top
      const width = pos.width

      const onMove = (e) => {
        if (activePointerId !== null && e && typeof e.pointerId === 'number' && e.pointerId !== activePointerId) return
        const vw = typeof window !== 'undefined' ? window.innerWidth : 1280
        const vh = typeof window !== 'undefined' ? window.innerHeight : 760
        const nextLeft = Math.max(
          12,
          Math.min(vw - width - 12, Math.round(origLeft + ((Number(e.clientX) || 0) - startX))),
        )
        const nextTop = Math.max(12, Math.min(vh - 80, Math.round(origTop + ((Number(e.clientY) || 0) - startY))))
        setDragPos({ left: nextLeft, top: nextTop })
      }
      const finish = (e) => {
        if (activePointerId !== null && e && typeof e.pointerId === 'number' && e.pointerId !== activePointerId) return
        if (typeof window !== 'undefined') {
          window.removeEventListener('pointermove', onMove)
          window.removeEventListener('pointerup', finish)
          window.removeEventListener('pointercancel', finish)
        }
        dragCleanupRef.current = null
      }
      if (dragCleanupRef.current) dragCleanupRef.current()
      dragCleanupRef.current = finish
      if (typeof window !== 'undefined') {
        window.addEventListener('pointermove', onMove)
        window.addEventListener('pointerup', finish)
        window.addEventListener('pointercancel', finish)
      }
    }

    const anchorLabel =
      Number.isFinite(Number(bubble.turn)) && Number(bubble.turn) > 0
        ? `顺便问一句 · 基于第 ${Math.floor(Number(bubble.turn))} 轮`
        : Number.isFinite(Number(bubble.atSeq)) && Number(bubble.atSeq) > 0
          ? `顺便问一句 · 基于节点 #${Math.floor(Number(bubble.atSeq))}`
          : '顺便问一句 · 基于当前最新进度'

    const handleChange = (event) => {
      const next = event && event.target ? String(event.target.value || '') : ''
      setInputText(next)
      if (next.length > 0 && activeIndex !== -1) setActiveIndex(-1)
    }

    const handleSubmit = () => {
      const trimmed = inputText.trim()
      if (!trimmed || bubble.submitting) return
      onSubmit(trimmed)
    }

    const handleKeyDown = (event) => {
      if (!event) return
      if (event.key === 'Escape') {
        if (typeof event.preventDefault === 'function') event.preventDefault()
        if (typeof event.stopPropagation === 'function') event.stopPropagation()
        onClose()
        return
      }
      if (composingRef.current || event.isComposing) return
      if (showHistory && visibleHistory.length > 0) {
        if (event.key === 'ArrowDown') {
          if (typeof event.preventDefault === 'function') event.preventDefault()
          setActiveIndex((prev) => (prev < visibleHistory.length - 1 ? prev + 1 : 0))
          return
        }
        if (event.key === 'ArrowUp') {
          if (typeof event.preventDefault === 'function') event.preventDefault()
          setActiveIndex((prev) => (prev > 0 ? prev - 1 : visibleHistory.length - 1))
          return
        }
        if (event.key === 'Enter' && !event.shiftKey && activeIndex >= 0 && visibleHistory[activeIndex]) {
          if (typeof event.preventDefault === 'function') event.preventDefault()
          onSelectHistory(visibleHistory[activeIndex])
          return
        }
      }
      if (event.key === 'Enter' && !event.shiftKey) {
        if (typeof event.preventDefault === 'function') event.preventDefault()
        handleSubmit()
      }
    }

    const cls = 'fm-sidechat-bubble' + (isGlass ? ' is-glass' : '') + (isLight ? ' is-light' : '')

    return h(
      'div',
      {
        ref: rootRef,
        className: cls,
        role: 'dialog',
        'aria-label': '顺便问一句',
        style: {
          left: pos.left + 'px',
          top: pos.top + 'px',
          width: pos.width + 'px',
        },
        onPointerDown: (event) => {
          if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
        },
      },
      h(
        'div',
        { className: 'fm-sidechat-bubble-head', onPointerDown: startDrag },
        h(
          'span',
          { className: 'fm-sidechat-bubble-badge' },
          renderSidechatIcon(h, 13),
          h('span', { className: 'fm-sidechat-bubble-label' }, anchorLabel),
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'fm-sidechat-icon-btn',
            title: '关闭 (Esc)',
            'aria-label': '关闭',
            onClick: onClose,
          },
          renderCloseIcon(h, 11),
        ),
      ),
      showHistory && visibleHistory.length > 0
        ? h(
            'div',
            { className: 'fm-sidechat-bubble-history', role: 'listbox', 'aria-label': '最近顺便提问' },
            h('div', { className: 'fm-sidechat-bubble-history-title' }, '最近提问（↑/↓ 选择，键入即发起新提问）'),
            visibleHistory.map((item, idx) =>
              h(
                'button',
                {
                  key: item.sessionId,
                  type: 'button',
                  role: 'option',
                  'aria-selected': idx === activeIndex ? 'true' : 'false',
                  className: 'fm-sidechat-bubble-item' + (idx === activeIndex ? ' is-active' : ''),
                  onMouseEnter: () => setActiveIndex(idx),
                  onClick: () => onSelectHistory(item),
                },
                h('span', { className: 'fm-sidechat-bubble-item-title' }, item.title || '顺便问一句'),
                item.promoted === true ? h('span', { className: 'fm-sidechat-promoted-pill' }, '已转正') : null,
                item.lastActiveAt
                  ? h('span', { className: 'fm-sidechat-bubble-item-time' }, formatRelativeTime(item.lastActiveAt))
                  : null,
              ),
            ),
          )
        : null,
      h(
        'div',
        { className: 'fm-sidechat-bubble-input-wrap' },
        h('textarea', {
          ref: inputRef,
          className: 'fm-sidechat-bubble-input',
          rows: 2,
          value: inputText,
          disabled: Boolean(bubble.submitting),
          placeholder: '顺便问一句，不影响主对话…（Enter 发送，Shift+Enter 换行）',
          onChange: handleChange,
          onKeyDown: handleKeyDown,
          onCompositionStart: () => {
            composingRef.current = true
          },
          onCompositionEnd: () => {
            composingRef.current = false
          },
        }),
        h(
          'button',
          {
            type: 'button',
            className: 'fm-sidechat-send-btn',
            disabled: !inputText.trim() || Boolean(bubble.submitting),
            title: '发送 (Enter)',
            'aria-label': '发送提问',
            onClick: handleSubmit,
          },
          renderSendIcon(h, 13),
        ),
      ),
      bubble.error ? h('div', { className: 'fm-sidechat-bubble-error' }, String(bubble.error)) : null,
    )
  }

  /**
   * Right-click "全部提问会话" manager popover:
   *  - Defaults to current parent session; one click toggles to all sidechats.
   *  - Click an entry to resume float; inline trash icon deletes a single entry.
   *  - Red danger footer action triggers confirmed cleanup of all sidechats (no recycle bin).
   */
  function SidechatHistoryPopover(props) {
    const menu = props && props.menu ? props.menu : null
    const isGlass = Boolean(props && props.isGlass)
    const isLight = Boolean(props && props.isLight)
    const onToggleScope = typeof (props && props.onToggleScope) === 'function' ? props.onToggleScope : () => {}
    const onSelectSession = typeof (props && props.onSelectSession) === 'function' ? props.onSelectSession : () => {}
    const onDeleteSingle = typeof (props && props.onDeleteSingle) === 'function' ? props.onDeleteSingle : () => {}
    const onDeleteAll = typeof (props && props.onDeleteAll) === 'function' ? props.onDeleteAll : () => {}
    const onClose = typeof (props && props.onClose) === 'function' ? props.onClose : () => {}
    const rootRef = React.useRef(null)

    const menuKey = menu ? `${menu.winId || ''}|${menu.parentSessionId || ''}|${menu.openedAt || ''}` : ''

    React.useEffect(() => {
      if (!menu || typeof document === 'undefined') return undefined
      const onPointerDown = (event) => {
        const el = rootRef.current
        if (!el || !event || !event.target) return
        if (typeof el.contains === 'function' && el.contains(event.target)) return
        if (typeof event.target.closest === 'function' && event.target.closest('[data-sidechat-entry="1"]')) return
        onClose()
      }
      const onKeyDown = (event) => {
        if (event && event.key === 'Escape') onClose()
      }
      document.addEventListener('pointerdown', onPointerDown, true)
      document.addEventListener('keydown', onKeyDown, true)
      return () => {
        document.removeEventListener('pointerdown', onPointerDown, true)
        document.removeEventListener('keydown', onKeyDown, true)
      }
    }, [menuKey, onClose])

    if (!menu) return null

    const viewport =
      typeof window !== 'undefined'
        ? { width: window.innerWidth, height: window.innerHeight }
        : { width: 1280, height: 760 }
    const pos = clampBubblePosition(
      menu.anchorRect || { left: menu.x || 200, top: menu.y || 300, width: 10, height: 10 },
      viewport,
      { width: DEFAULT_POPOVER_WIDTH, height: DEFAULT_POPOVER_HEIGHT },
    )
    const showAll = menu.showAll === true || !menu.parentSessionId
    const sessions = selectBubbleHistory(menu.sessions, 0)
    const openIds = new Set(Array.isArray(menu.openSessionIds) ? menu.openSessionIds : [])
    const unpromotedCount = sessions.filter((s) => s && s.promoted !== true).length

    return h(
      'div',
      {
        ref: rootRef,
        className: 'fm-sidechat-menu' + (isGlass ? ' is-glass' : '') + (isLight ? ' is-light' : ''),
        role: 'dialog',
        'aria-label': '全部提问会话',
        style: {
          left: pos.left + 'px',
          top: pos.top + 'px',
          width: pos.width + 'px',
        },
        onPointerDown: (event) => {
          if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
        },
      },
      h(
        'div',
        { className: 'fm-sidechat-menu-head' },
        h('span', { className: 'fm-sidechat-menu-title' }, '提问会话历史'),
        menu.parentSessionId
          ? h(
              'div',
              { className: 'fm-sidechat-menu-seg', role: 'tablist' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'fm-sidechat-seg-btn' + (!showAll ? ' is-active' : ''),
                  onClick: () => onToggleScope(false),
                },
                '当前会话',
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'fm-sidechat-seg-btn' + (showAll ? ' is-active' : ''),
                  onClick: () => onToggleScope(true),
                },
                '全部',
              ),
            )
          : null,
        h(
          'button',
          {
            type: 'button',
            className: 'fm-sidechat-icon-btn',
            title: '关闭',
            'aria-label': '关闭',
            onClick: onClose,
          },
          renderCloseIcon(h, 11),
        ),
      ),
      h(
        'div',
        { className: 'fm-sidechat-menu-list' },
        menu.loading
          ? h('div', { className: 'fm-sidechat-menu-empty' }, '正在加载提问历史…')
          : sessions.length === 0
            ? h('div', { className: 'fm-sidechat-menu-empty' }, showAll ? '暂无顺便提问会话' : '当前主会话暂无顺便提问')
            : sessions.map((rec) => {
                const isPromoted = rec.promoted === true
                const isOpen = !isPromoted && openIds.has(rec.sessionId)
                return h(
                  'div',
                  {
                    key: rec.sessionId,
                    className: 'fm-sidechat-menu-row' + (isOpen ? ' is-open' : '') + (isPromoted ? ' is-promoted' : ''),
                    'data-promoted': isPromoted ? '1' : undefined,
                  },
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'fm-sidechat-menu-row-main',
                      title: isPromoted
                        ? `${rec.title || '顺便问一句'}（已转正为正常会话，点击在主窗口打开）`
                        : rec.title || '顺便问一句',
                      onClick: () => onSelectSession(rec),
                    },
                    h('span', { className: 'fm-sidechat-menu-row-title' }, rec.title || '顺便问一句'),
                    h(
                      'span',
                      { className: 'fm-sidechat-menu-row-meta' },
                      isPromoted ? h('span', { className: 'fm-sidechat-promoted-pill' }, '已转正') : null,
                      isOpen ? h('span', { className: 'fm-sidechat-open-pill' }, '已打开') : null,
                      showAll && rec.parentTitle
                        ? h('span', { className: 'fm-sidechat-menu-origin' }, '源自 ' + rec.parentTitle)
                        : null,
                      h('span', null, formatRelativeTime(rec.lastActiveAt)),
                    ),
                  ),
                  !isPromoted
                    ? h(
                        'button',
                        {
                          type: 'button',
                          className: 'fm-sidechat-menu-del-btn',
                          title: '彻底删除该提问会话',
                          'aria-label': '删除提问会话',
                          disabled: Boolean(menu.deleting),
                          onClick: (event) => {
                            if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
                            onDeleteSingle(rec)
                          },
                        },
                        renderTrashIcon(h, 12),
                      )
                    : null,
                )
              }),
      ),
      h(
        'div',
        { className: 'fm-sidechat-menu-foot' },
        h(
          'button',
          {
            type: 'button',
            className: 'fm-sidechat-danger-btn',
            disabled: Boolean(menu.deleting) || unpromotedCount === 0,
            title: unpromotedCount === 0 ? '没有可清理的临时提问会话（已转正会话不受影响）' : undefined,
            onClick: () => onDeleteAll({ showAll, parentSessionId: menu.parentSessionId || '' }),
          },
          renderTrashIcon(h, 12),
          h('span', null, showAll ? '清理全部提问会话' : '清理当前会话提问'),
        ),
      ),
    )
  }

  const { SidechatEntryButton } = createSidechatEntryButton({ h })

  return { SidechatBubble, SidechatHistoryPopover, SidechatEntryButton }
}

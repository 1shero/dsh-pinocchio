/**
 * Lightweight inline Held Messages ("待发") capsule button rendered inside
 * `.fm-cmd-sidechat-float`. Kept tiny in `client.js` while the full 4-tab
 * popover & inline editor lazy-load via `client-ui-overlays.js`.
 *
 * Zero module-level mutable state.
 */

export function renderHeldIcon(h, mode = 'open', size = 13) {
  if (mode === 'save') {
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
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
      },
      h('path', { d: 'M8 3.2v9.6M3.2 8h9.6' }),
    )
  }
  return h(
    'svg',
    {
      width: size,
      height: size,
      viewBox: '0 0 16 16',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.5,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': 'true',
    },
    h('path', { d: 'M4 2.5h8a1 1 0 0 1 1 1v10l-5-2.8L3 13.5v-10a1 1 0 0 1 1-1Z' }),
  )
}

export function createHeldEntryButton(deps) {
  const h = deps.h

  /**
   * Dual-mode composer capsule:
   * - When composer has stashable content (non-archived): shows `存入待发` and
   *   stays independently pinned; left-click stashes composer content without
   *   opening the popover, right-click opens the popover without stashing.
   * - When composer is empty (or archived): shows `待发` (independently pinned
   *   when current session has items or turn-end reminder pulses); left-click
   *   opens the popover on default tab, right-click opens workspace/all tab.
   */
  function HeldEntryButton(props) {
    const p = props || {}
    const mode = p.mode === 'save' ? 'save' : 'open'
    const label = String(p.label || (mode === 'save' ? '存入待发' : '待发'))
    const badgeCount = Math.max(0, Number(p.badgeCount) || 0)
    const alwaysPinned = Boolean(p.alwaysPinned)
    const turnEndPulse = Boolean(p.turnEndPulse)
    const bumping = Boolean(p.bumping)
    const onLeftClick = typeof p.onLeftClick === 'function' ? p.onLeftClick : () => {}
    const onRightClick = typeof p.onRightClick === 'function' ? p.onRightClick : () => {}
    const onHover = typeof p.onHover === 'function' ? p.onHover : () => {}

    const tooltip =
      mode === 'save'
        ? '存入待发（左键存进待发列表，Alt+Enter 同样存入；右键打开待发列表不存入）'
        : '待发消息（左键查看当前会话待发，右键管理工作区与独立待发）'

    const rectFromEvent = (event) => {
      if (event && event.currentTarget && typeof event.currentTarget.getBoundingClientRect === 'function') {
        return event.currentTarget.getBoundingClientRect()
      }
      return { left: (event && event.clientX) || 200, top: (event && event.clientY) || 400, width: 64, height: 26 }
    }

    const cls =
      'fm-sidechat-entry-btn fm-held-entry-btn' +
      (alwaysPinned ? ' is-pinned' : '') +
      (mode === 'save' ? ' is-save-mode' : '') +
      (turnEndPulse ? ' is-reminder-pulse' : '') +
      (bumping ? ' is-bump' : '')

    return h(
      'span',
      {
        className: 'fm-sidechat-entry-wrap fm-held-entry-wrap',
        onMouseEnter: () => onHover(),
        onContextMenu: (event) => {
          if (event && typeof event.preventDefault === 'function') event.preventDefault()
          if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
          onRightClick(rectFromEvent(event), event)
        },
      },
      h(
        'button',
        {
          type: 'button',
          className: cls,
          'data-held-entry': '1',
          'data-held-mode': mode,
          title: tooltip,
          'aria-label': tooltip,
          onMouseDown: (event) => {
            if (event && typeof event.preventDefault === 'function') event.preventDefault()
          },
          onClick: (event) => {
            if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
            onLeftClick(rectFromEvent(event), event)
          },
          onContextMenu: (event) => {
            if (event && typeof event.preventDefault === 'function') event.preventDefault()
            if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
            onRightClick(rectFromEvent(event), event)
          },
        },
        renderHeldIcon(h, mode, 13),
        h('span', { className: 'fm-sidechat-entry-label' }, label),
        badgeCount > 0 ? h('span', { className: 'fm-sidechat-entry-count' }, String(badgeCount)) : null,
      ),
    )
  }

  return { HeldEntryButton }
}

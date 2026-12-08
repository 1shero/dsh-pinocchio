// Shared linear SVG pushpin button for pinned sessions across all 3 surfaces:
//   - Workspace Manager List session rows
//   - Workspace Preview upper-pane session cards
//   - Window bottom session tab bar
//
// Layer 1 (ui): zero dependencies on Layer 2/3 and zero module-level mutable state.

export const PIN_TOOLTIP = '点击取消置顶'

/** Crisp 16x16 linear SVG pushpin icon (tilted 45°, inherits `currentColor`). */
export function pinIconSvg(h, size = 12) {
  const px = Number.isFinite(Number(size)) && Number(size) > 0 ? Number(size) : 12
  return h(
    'svg',
    {
      width: px,
      height: px,
      viewBox: '0 0 16 16',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: '1.5',
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': 'true',
      focusable: 'false',
    },
    h('path', {
      d: 'M9.7 2.4L13.6 6.3L12.1 7.8L10.9 7.3L8.4 9.8L8.8 11.4L7.6 12.6L3.4 8.4L4.6 7.2L6.2 7.6L8.7 5.1L8.2 3.9L9.7 2.4Z',
    }),
    h('path', { d: 'M5.5 10.5L2.4 13.6' }),
  )
}

/**
 * Clickable pushpin button placed to the left of a pinned session title.
 * Stops pointer, click, double-click, keyboard and drag propagation so clicking
 * the pin directly unpins without selecting, opening or switching sessions.
 */
export function renderPinButton(h, options) {
  const opts = options && typeof options === 'object' ? options : {}
  const onUnpin = typeof opts.onUnpin === 'function' ? opts.onUnpin : null
  const className = 'fm-pin-btn' + (opts.className ? ' ' + opts.className : '')
  const title = opts.title || PIN_TOOLTIP
  const ariaLabel = opts.ariaLabel || '取消置顶'
  const size = opts.size || 12
  const extraAttrs = opts.attrs && typeof opts.attrs === 'object' ? opts.attrs : {}

  const stop = (event) => {
    if (!event) return
    if (typeof event.preventDefault === 'function') event.preventDefault()
    if (typeof event.stopPropagation === 'function') event.stopPropagation()
  }

  const triggerUnpin = (event) => {
    stop(event)
    if (onUnpin) onUnpin(event)
  }

  return h(
    'button',
    Object.assign(
      {
        key: opts.key || 'pin-btn',
        type: 'button',
        className,
        title,
        'aria-label': ariaLabel,
        draggable: false,
        onPointerDown: stop,
        onMouseDown: stop,
        onDoubleClick: stop,
        onDragStart: stop,
        onClick: triggerUnpin,
        onKeyDown: (event) => {
          if (!event) return
          if (event.key === 'Enter' || event.key === ' ') {
            triggerUnpin(event)
          } else if (typeof event.stopPropagation === 'function') {
            event.stopPropagation()
          }
        },
      },
      extraAttrs,
    ),
    pinIconSvg(h, size),
  )
}

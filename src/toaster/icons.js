// Pure Layer 2 monochrome linear SVG icon registry for Toaster v5 Apple Icon Dock.
// Zero DOM access, zero upward imports, zero module-level mutable state.

export const TOASTER_ICON_KEYS = Object.freeze([
  'doc',
  'note',
  'book',
  'lab',
  'globe',
  'film',
  'chart',
  'brain',
  'bolt',
  'wrench',
  'toaster',
  'sparkle',
  'bell',
  'sun',
  'radar',
  'search',
])

const KEY_SET = Object.freeze(
  TOASTER_ICON_KEYS.reduce((acc, k) => {
    acc[k] = true
    return acc
  }, Object.create(null)),
)

const EMOJI_TO_KEY = Object.freeze({
  '📄': 'doc',
  '📝': 'note',
  '📚': 'book',
  '🔬': 'lab',
  '🌐': 'globe',
  '🎞️': 'film',
  '🎞': 'film',
  '📊': 'chart',
  '🧠': 'brain',
  '⚡': 'bolt',
  '🔧': 'wrench',
  '🍞': 'toaster',
  '✨': 'sparkle',
  '🔔': 'bell',
  '☀️': 'sun',
  '☀': 'sun',
  '📡': 'radar',
  '🔍': 'search',
})

/** Resolve a stored Toaster icon string (Emoji preset or semantic key) to a canonical key, or '' if custom. */
export function resolveToasterIconKey(rawIcon) {
  const s = String(rawIcon == null ? '' : rawIcon).trim()
  if (!s) return ''
  if (KEY_SET[s]) return s
  if (EMOJI_TO_KEY[s]) return EMOJI_TO_KEY[s]
  const stripped = s.replace(/\uFE0F/g, '')
  if (EMOJI_TO_KEY[stripped]) return EMOJI_TO_KEY[stripped]
  return ''
}

function glyphSvgProps(size, opts) {
  const extraCls = opts && opts.className ? ' ' + opts.className : ''
  return {
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: opts && opts.strokeWidth ? opts.strokeWidth : 1.9,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': 'true',
    className: 'fm-toaster-svg' + extraCls,
    style: Object.assign({ flex: '0 0 auto', display: 'inline-block' }, (opts && opts.style) || null),
  }
}

function buildPresetShapes(h, key) {
  switch (key) {
    case 'doc':
      return [
        h('path', { key: 'a', d: 'M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z' }),
        h('path', { key: 'b', d: 'M14 3v5h5' }),
        h('path', { key: 'c', d: 'M9 13h6M9 17h4' }),
      ]
    case 'note':
      return [
        h('path', { key: 'a', d: 'M12 20h9' }),
        h('path', { key: 'b', d: 'M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4z' }),
      ]
    case 'book':
      return [
        h('path', { key: 'a', d: 'M4 19.5A2.5 2.5 0 0 1 6.5 17H20' }),
        h('path', { key: 'b', d: 'M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z' }),
        h('path', { key: 'c', d: 'M9 7h7M9 11h5' }),
      ]
    case 'lab':
      return [
        h('path', { key: 'a', d: 'M9 3h6M10 3v5.4L5.2 17a2 2 0 0 0 1.75 3h10.1a2 2 0 0 0 1.75-3L14 8.4V3' }),
        h('path', { key: 'b', d: 'M7.5 15h9' }),
      ]
    case 'globe':
      return [
        h('circle', { key: 'a', cx: 12, cy: 12, r: 9 }),
        h('path', { key: 'b', d: 'M3 12h18' }),
        h('path', { key: 'c', d: 'M12 3a13 13 0 0 1 3.6 9A13 13 0 0 1 12 21a13 13 0 0 1-3.6-9A13 13 0 0 1 12 3z' }),
      ]
    case 'film':
      return [
        h('rect', { key: 'a', x: 3, y: 5, width: 18, height: 14, rx: 2.5 }),
        h('path', { key: 'b', d: 'M7.5 5v14M16.5 5v14M3 9.5h4.5M3 14.5h4.5M16.5 9.5H21M16.5 14.5H21' }),
      ]
    case 'chart':
      return [
        h('path', { key: 'a', d: 'M4 20h16' }),
        h('rect', { key: 'b', x: 6, y: 12, width: 3, height: 8, rx: 1 }),
        h('rect', { key: 'c', x: 10.5, y: 7, width: 3, height: 13, rx: 1 }),
        h('rect', { key: 'd', x: 15, y: 4, width: 3, height: 16, rx: 1 }),
      ]
    case 'brain':
      return [
        h('path', {
          key: 'a',
          d: 'M9.5 4a3.5 3.5 0 0 0-3.4 2.7A3.2 3.2 0 0 0 4 9.7a3.3 3.3 0 0 0 1.3 2.6A3.2 3.2 0 0 0 4.5 15a3.5 3.5 0 0 0 3.5 3.5c.6 0 1.2-.2 1.7-.5A2.8 2.8 0 0 0 12 19.5V5.5A2.5 2.5 0 0 0 9.5 4z',
        }),
        h('path', {
          key: 'b',
          d: 'M14.5 4a3.5 3.5 0 0 1 3.4 2.7A3.2 3.2 0 0 1 20 9.7a3.3 3.3 0 0 1-1.3 2.6 3.2 3.2 0 0 1 .8 2.7 3.5 3.5 0 0 1-3.5 3.5c-.6 0-1.2-.2-1.7-.5A2.8 2.8 0 0 1 12 19.5V5.5A2.5 2.5 0 0 1 14.5 4z',
        }),
      ]
    case 'bolt':
      return [h('path', { key: 'a', d: 'M13 2 4.5 13.5H12l-1 8.5 8.5-11.5H12z' })]
    case 'wrench':
      return [
        h('path', {
          key: 'a',
          d: 'M14.7 6.3a4.5 4.5 0 0 0-5.8 5.8l-5 5a1.9 1.9 0 0 0 2.7 2.7l5-5a4.5 4.5 0 0 0 5.8-5.8l-2.3 2.3-2.7-2.7z',
        }),
      ]
    case 'toaster':
      return [
        h('path', {
          key: 'a',
          d: 'M4 11a4 4 0 0 1 4-4h8a4 4 0 0 1 4 4v6.5a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 17.5z',
        }),
        h('path', { key: 'b', d: 'M8 7V5.5a1.5 1.5 0 0 1 1.5-1.5h5A1.5 1.5 0 0 1 16 5.5V7' }),
        h('path', { key: 'c', d: 'M7 19v1.5M17 19v1.5M20 12h1.8' }),
      ]
    case 'sparkle':
      return [
        h('path', { key: 'a', d: 'M12 3l2.1 5.9L20 11l-5.9 2.1L12 19l-2.1-5.9L4 11l5.9-2.1z' }),
        h('path', { key: 'b', d: 'M19 3v3M20.5 4.5h-3' }),
      ]
    case 'bell':
      return [
        h('path', { key: 'a', d: 'M6 10a6 6 0 0 1 12 0c0 4 1.5 5.5 2 6.5H4c.5-1 2-2.5 2-6.5z' }),
        h('path', { key: 'b', d: 'M9.5 19a2.5 2.5 0 0 0 5 0' }),
      ]
    case 'sun':
      return [
        h('circle', { key: 'a', cx: 12, cy: 12, r: 4 }),
        h('path', {
          key: 'b',
          d: 'M12 2.5v2.2M12 19.3v2.2M4.8 4.8l1.6 1.6M17.6 17.6l1.6 1.6M2.5 12h2.2M19.3 12h2.2M4.8 19.2l1.6-1.6M17.6 6.4l1.6-1.6',
        }),
      ]
    case 'radar':
      return [
        h('circle', { key: 'a', cx: 12, cy: 12, r: 2 }),
        h('path', { key: 'b', d: 'M7.8 7.8a6 6 0 0 0 0 8.4M16.2 7.8a6 6 0 0 1 0 8.4' }),
        h('path', { key: 'c', d: 'M4.9 4.9a10 10 0 0 0 0 14.2M19.1 4.9a10 10 0 0 1 0 14.2' }),
      ]
    case 'search':
      return [h('circle', { key: 'a', cx: 11, cy: 11, r: 6.5 }), h('path', { key: 'b', d: 'M16 16l4.5 4.5' })]
    default:
      return [
        h('path', {
          key: 'a',
          d: 'M4 11a4 4 0 0 1 4-4h8a4 4 0 0 1 4 4v6.5a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 17.5z',
        }),
        h('path', { key: 'b', d: 'M8 7V5.5a1.5 1.5 0 0 1 1.5-1.5h5A1.5 1.5 0 0 1 16 5.5V7' }),
      ]
  }
}

/**
 * Render a Toaster card icon as an SF-style linear SVG when matched against the
 * 16 presets (or canonical keys), or cleanly fall back to a centered span for
 * arbitrary user-supplied characters in `toaster.json`.
 */
export function renderToasterGlyph(h, rawIcon, opts = {}) {
  const size = Number(opts && opts.size) > 0 ? Number(opts.size) : 17
  const trimmed = String(rawIcon == null ? '' : rawIcon).trim()
  if (!trimmed) {
    return h('svg', glyphSvgProps(size, opts), ...buildPresetShapes(h, 'toaster'))
  }
  const key = resolveToasterIconKey(trimmed)
  if (key) {
    return h('svg', glyphSvgProps(size, opts), ...buildPresetShapes(h, key))
  }
  const extraCls = opts && opts.className ? ' ' + opts.className : ''
  return h(
    'span',
    {
      className: 'fm-toaster-glyph-fallback' + extraCls,
      'aria-hidden': 'true',
      style: {
        fontSize: Math.max(10, Math.round(size * 0.92)) + 'px',
        lineHeight: 1,
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
      },
    },
    trimmed,
  )
}

function buildChromeShapes(h, name) {
  switch (name) {
    case 'grid':
      return [
        h('rect', { key: 'a', x: 3.5, y: 3.5, width: 7, height: 7, rx: 1.8 }),
        h('rect', { key: 'b', x: 13.5, y: 3.5, width: 7, height: 7, rx: 1.8 }),
        h('rect', { key: 'c', x: 3.5, y: 13.5, width: 7, height: 7, rx: 1.8 }),
        h('rect', { key: 'd', x: 13.5, y: 13.5, width: 7, height: 7, rx: 1.8 }),
      ]
    case 'gear':
      return [
        h('circle', { key: 'a', cx: 12, cy: 12, r: 3.2 }),
        h('path', {
          key: 'b',
          d: 'M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.08A1.65 1.65 0 0 0 10 3.09V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.08a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z',
        }),
      ]
    case 'chevLeft':
      return [h('path', { key: 'a', d: 'M15 6l-6 6 6 6' })]
    case 'chevRight':
      return [h('path', { key: 'a', d: 'M9 6l6 6-6 6' })]
    case 'clock':
      return [h('circle', { key: 'a', cx: 12, cy: 12, r: 9 }), h('path', { key: 'b', d: 'M12 7v5l3.2 2' })]
    case 'sort':
      return [
        h('path', { key: 'a', d: 'M8 4v16M4.5 7.5 8 4l3.5 3.5' }),
        h('path', { key: 'b', d: 'M16 20V4M12.5 16.5 16 20l3.5-3.5' }),
      ]
    case 'pin':
      return [
        h('path', { key: 'a', d: 'M9 4h6l1 6 2.5 2.5V14H5.5v-1.5L8 10z' }),
        h('path', { key: 'b', d: 'M12 14v7' }),
      ]
    case 'check':
      return [h('path', { key: 'a', d: 'M5 12.5l4.5 4.5L19 7.5' })]
    case 'play':
      return [h('path', { key: 'a', d: 'M7 5.5l11 6.5-11 6.5z' })]
    default:
      return [h('circle', { key: 'a', cx: 12, cy: 12, r: 4 })]
  }
}

/** Render a Toaster rail / dock chrome control icon as a monochrome linear SVG. */
export function renderToasterChromeSvg(h, name, opts = {}) {
  const size = Number(opts && opts.size) > 0 ? Number(opts.size) : 12
  return h('svg', glyphSvgProps(size, Object.assign({ strokeWidth: 1.95 }, opts)), ...buildChromeShapes(h, name))
}

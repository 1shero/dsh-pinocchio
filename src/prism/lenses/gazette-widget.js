/**
 * Client-side offline sandboxed interactive HTML micro-widget renderer for Gazette V2.
 *
 * Security model (Review Focus #2):
 * - Host (`gazette-guard.js`) already statically strips/rejects external URLs, network APIs,
 *   storage, parent/top frame access, eval/Function, and dangerous tags.
 * - Client strictly renders inside `<iframe sandbox="allow-scripts" srcDoc={...}>`
 *   (NEVER `allow-same-origin`) with an injected offline CSP (`default-src 'none'`).
 * - Auto-resizes cleanly via nonce-verified `postMessage` clamped to [180, 520]px, and degrades
 *   to a clean static fallback card if the widget throws a runtime error.
 *
 * Zero module-level mutable state.
 */

const MIN_WIDGET_HEIGHT = 180
const MAX_WIDGET_HEIGHT = 520

export const WIDGET_OFFLINE_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:;"

function clampHeight(raw, fallback = 300) {
  const num = Number(raw)
  if (!Number.isFinite(num)) return fallback
  return Math.max(MIN_WIDGET_HEIGHT, Math.min(MAX_WIDGET_HEIGHT, Math.round(num)))
}

function escapeTitle(value) {
  return String(value == null ? '' : value).replace(/[&<>"]/g, (ch) =>
    ch === '&' ? '&amp;' : ch === '<' ? '&lt;' : ch === '>' ? '&gt;' : '&quot;',
  )
}

/**
 * Wrap offline self-contained widget HTML with strict offline CSP, dark / paper-light theme
 * CSS custom properties, nonce-verified ResizeObserver height reporter, and runtime error trap.
 */
export function buildSandboxWidgetSrcDoc({
  html = '',
  title = '交互演示',
  nonce = 'gzw',
  paperLight = false,
  accentColor = '#58c4dd',
} = {}) {
  const bg = paperLight ? '#ffffff' : '#161920'
  const surface = paperLight ? '#F2EFE8' : '#20242E'
  const fg = paperLight ? '#1D1E24' : '#F2F3F7'
  const muted = paperLight ? '#787D8B' : '#8D94A4'
  const border = paperLight ? 'rgba(29,30,36,0.14)' : 'rgba(242,243,247,0.14)'
  const safeAccent = /^#[0-9a-fA-F]{3,8}$/.test(String(accentColor || '')) ? accentColor : '#58c4dd'
  const safeNonce = String(nonce || 'gzw').replace(/[^a-zA-Z0-9_-]/g, '')

  return [
    '<!doctype html>',
    '<html lang="zh-CN">',
    '<head>',
    '<meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${WIDGET_OFFLINE_CSP}">`,
    `<title>${escapeTitle(title)}</title>`,
    '<style>',
    `:root { --gz-bg: ${bg}; --gz-surface: ${surface}; --gz-fg: ${fg}; --gz-muted: ${muted}; --gz-border: ${border}; --gz-accent: ${safeAccent}; }`,
    '* { box-sizing: border-box; }',
    'html, body { margin: 0; padding: 0; background: var(--gz-bg); color: var(--gz-fg); font-family: system-ui, -apple-system, "Segoe UI", sans-serif; font-size: 13px; line-height: 1.5; overflow-x: auto; }',
    'body { padding: 12px 14px; }',
    'button, input, select { font-family: inherit; color: var(--gz-fg); }',
    'input[type="range"] { accent-color: var(--gz-accent); }',
    '</style>',
    '<script>',
    '(function(){',
    `  var NONCE = ${JSON.stringify(safeNonce)};`,
    '  function post(msg){ try { parent.postMessage(Object.assign({ __gzWidget: 1, nonce: NONCE }, msg), "*"); } catch(_) {} }',
    '  window.onerror = function(msg){ post({ type: "error", message: String(msg || "runtime error") }); return true; };',
    '  window.onunhandledrejection = function(ev){ post({ type: "error", message: String((ev && ev.reason) || "promise error") }); };',
    '  function reportHeight(){',
    '    var el = document.getElementById("gz-widget-root");',
    '    var h = Math.ceil(((el ? el.scrollHeight : (document.body ? document.body.scrollHeight : 240))) + 26);',
    '    post({ type: "height", height: h });',
    '  }',
    '  function initObserver(){',
    '    reportHeight();',
    '    if (typeof ResizeObserver !== "undefined" && document.body) {',
    '      try { new ResizeObserver(reportHeight).observe(document.body); } catch(_) {}',
    '    }',
    '    setTimeout(reportHeight, 60);',
    '  }',
    '  window.addEventListener("DOMContentLoaded", initObserver);',
    '  window.addEventListener("load", reportHeight);',
    '})();',
    '</script>',
    '</head>',
    '<body>',
    '<div id="gz-widget-root">',
    String(html || ''),
    '</div>',
    '</body>',
    '</html>',
  ].join('\n')
}

export function createGazetteSandboxWidget(deps = {}) {
  const h = deps.h
  const React = deps.React

  return function GazetteSandboxWidget(props) {
    const title = String(props.title || '交互演示')
    const caption = String(props.caption || '')
    const html = String(props.html || '')
    const paperLight = Boolean(props.paperLight)
    const accentColor = String(props.accentColor || '#58c4dd')
    const initialHeight = clampHeight(props.height, 300)

    const nonceRef = React.useRef('')
    if (!nonceRef.current) {
      nonceRef.current = 'gzw-' + Math.random().toString(36).slice(2, 10)
    }
    const [frameHeight, setFrameHeight] = React.useState(initialHeight)
    const [runtimeError, setRuntimeError] = React.useState('')

    React.useEffect(() => {
      setRuntimeError('')
      setFrameHeight(initialHeight)
    }, [html, initialHeight])

    React.useEffect(() => {
      if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined
      const onMessage = (event) => {
        if (event && event.origin !== undefined && event.origin !== 'null') return
        const data = event && event.data
        if (!data || data.__gzWidget !== 1 || data.nonce !== nonceRef.current) return
        if (data.type === 'height' && Number.isFinite(Number(data.height))) {
          setFrameHeight(clampHeight(data.height, initialHeight))
        } else if (data.type === 'error') {
          setRuntimeError(String(data.message || '组件运行异常'))
        }
      }
      window.addEventListener('message', onMessage)
      return () => {
        window.removeEventListener('message', onMessage)
      }
    }, [initialHeight])

    const srcDoc = React.useMemo(
      () =>
        buildSandboxWidgetSrcDoc({
          html,
          title,
          nonce: nonceRef.current,
          paperLight,
          accentColor,
        }),
      [html, title, paperLight, accentColor],
    )

    return h(
      'figure',
      { className: 'gazette-widget-frame', 'data-gazette-block': 'widget' },
      h(
        'div',
        { className: 'gazette-widget-head' },
        h('span', { className: 'gazette-widget-badge' }, '离线交互演示'),
        h('span', { className: 'gazette-widget-title' }, title),
      ),
      runtimeError
        ? h(
            'div',
            { className: 'gazette-widget-fallback', 'data-gazette-widget-error': '1' },
            h('strong', null, '交互演示已安全降级'),
            h('p', null, `${caption || title}（运行时异常：${runtimeError}）`),
          )
        : h('iframe', {
            className: 'gazette-widget-iframe',
            title,
            sandbox: 'allow-scripts',
            referrerPolicy: 'no-referrer',
            srcDoc,
            style: { height: `${frameHeight}px` },
          }),
      caption ? h('figcaption', { className: 'gazette-figure-caption' }, caption) : null,
    )
  }
}

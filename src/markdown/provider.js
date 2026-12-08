// Markdown/highlight provider port.
//
// The engine in `view.js` is intentionally stateful: it owns the streaming
// parser cache, completed-block cache and syntax highlighter. Consumers must not
// depend on that state or on the engine module directly. They receive this
// provider object and only call `renderMarkdown` / `renderCode`.
//
// A missing or failed engine is a supported state: Markdown falls back to a
// plain <pre> node and code falls back to unhighlighted <pre><code>. This keeps
// the preview and AI transcript usable when the optional renderer is disabled.

function text(value) {
  return value === undefined || value === null ? '' : String(value)
}

export function createMarkdownProvider(deps) {
  const h = deps && deps.h
  const view = deps && deps.view ? deps.view : null
  const trace = deps && typeof deps.trace === 'function' ? deps.trace : () => undefined
  const available = Boolean(view && typeof view.renderMarkdown === 'function')
  const codeAvailable = Boolean(view && typeof view.CodeBlock === 'function')

  function fallbackMarkdown(source) {
    const value = text(source)
    if (!value) return []
    return [h('pre', { className: 'fm-md-fallback', 'data-markdown-fallback': 'true' }, value)]
  }

  function fallbackCode(props) {
    const options = props && typeof props === 'object' ? props : {}
    const className = options.className ? ' ' + options.className : ''
    return h(
      'pre',
      { className: 'fm-code-fallback' + className, 'data-code-fallback': 'true' },
      h('code', null, text(options.code)),
    )
  }

  function renderMarkdown(source, identity) {
    if (!available) return fallbackMarkdown(source)
    try {
      const nodes = view.renderMarkdown(source, identity)
      return nodes === undefined || nodes === null ? fallbackMarkdown(source) : nodes
    } catch (error) {
      trace('markdown-provider-fallback', {
        stage: 'markdown',
        message: String((error && error.message) || error),
      })
      return fallbackMarkdown(source)
    }
  }

  function renderCode(props) {
    if (codeAvailable) {
      try {
        return h(view.CodeBlock, props)
      } catch (error) {
        trace('markdown-provider-fallback', {
          stage: 'code',
          message: String((error && error.message) || error),
        })
      }
    }
    return fallbackCode(props)
  }

  function stats() {
    return available && typeof view.markdownCacheStats === 'function'
      ? view.markdownCacheStats()
      : { streams: 0, blocks: 0, sources: 0, chars: 0, unavailable: !available }
  }

  function reset() {
    if (available && typeof view.resetMarkdownCache === 'function') view.resetMarkdownCache()
  }

  function dispose() {
    if (view && typeof view.dispose === 'function') view.dispose()
  }

  return {
    available,
    codeAvailable,
    renderMarkdown,
    renderCode,
    stats,
    reset,
    dispose,
  }
}

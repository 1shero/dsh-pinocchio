/**
 * Shared React lazy chunk hook and loading/error+retry placeholder UI (Layer 1).
 * Zero module-level mutable state.
 */

export function createLazyChunkShell(deps) {
  const h = deps.h
  const React = deps.React
  const chunkLoader = deps.chunkLoader
  const mountChunkStyle = typeof deps.mountChunkStyle === 'function' ? deps.mountChunkStyle : null

  function useChunk(name, options = {}) {
    const enabled = options.enabled !== false
    const cssKey = options.cssKey || ''
    const initialMod = chunkLoader && typeof chunkLoader.getLoaded === 'function' ? chunkLoader.getLoaded(name) : null
    const [snap, setSnap] = React.useState(() =>
      initialMod ? { status: 'ready', mod: initialMod, error: '' } : { status: 'idle', mod: null, error: '' },
    )
    const [attempt, setAttempt] = React.useState(0)

    React.useEffect(() => {
      if (!enabled || !chunkLoader || typeof chunkLoader.subscribeInvalidation !== 'function') return undefined
      return chunkLoader.subscribeInvalidation((invalidatedName) => {
        if (invalidatedName === name) setAttempt((n) => n + 1)
      })
    }, [name, enabled])

    React.useEffect(() => {
      if (!enabled || !chunkLoader) return undefined
      const already = chunkLoader.getLoaded(name)
      if (already) {
        if (cssKey && mountChunkStyle && typeof already[cssKey] === 'string') {
          mountChunkStyle(name, already[cssKey])
        }
        setSnap((prev) =>
          prev.mod === already && prev.status === 'ready' ? prev : { status: 'ready', mod: already, error: '' },
        )
        return undefined
      }
      let alive = true
      setSnap((prev) =>
        prev && prev.mod ? { status: 'ready', mod: prev.mod, error: '' } : { status: 'loading', mod: null, error: '' },
      )
      chunkLoader
        .loadChunk(name)
        .then((mod) => {
          if (!alive) return
          if (cssKey && mountChunkStyle && mod && typeof mod[cssKey] === 'string') {
            mountChunkStyle(name, mod[cssKey])
          }
          setSnap({ status: 'ready', mod, error: '' })
        })
        .catch((err) => {
          if (!alive) return
          setSnap((prev) =>
            prev && prev.mod
              ? prev
              : { status: 'error', mod: null, error: String((err && err.message) || err || '加载失败') },
          )
        })
      return () => {
        alive = false
      }
    }, [name, enabled, attempt])

    const retry = () => setAttempt((n) => n + 1)
    return { status: snap.status, mod: snap.mod, error: snap.error, retry }
  }

  function LoadingCard(props) {
    const label = (props && props.label) || '正在加载组件…'
    const className = props && props.className ? 'fm-chunk-loading ' + props.className : 'fm-chunk-loading'
    return h(
      'div',
      { className, 'data-fm-chunk-state': 'loading', role: 'status' },
      h('span', { className: 'fm-chunk-spinner', 'aria-hidden': 'true' }),
      h('span', { className: 'fm-chunk-label' }, label),
    )
  }

  function ErrorCard(props) {
    const label = (props && props.label) || '组件加载失败'
    const error = (props && props.error) || ''
    const onRetry = props && typeof props.onRetry === 'function' ? props.onRetry : null
    const onClose = props && typeof props.onClose === 'function' ? props.onClose : null
    const className = props && props.className ? 'fm-chunk-error ' + props.className : 'fm-chunk-error'
    return h(
      'div',
      { className, 'data-fm-chunk-state': 'error', role: 'alert' },
      h('div', { className: 'fm-chunk-error-title' }, label),
      error ? h('div', { className: 'fm-chunk-error-msg' }, error) : null,
      h(
        'div',
        { className: 'fm-chunk-error-actions' },
        onRetry
          ? h(
              'button',
              {
                type: 'button',
                className: 'fm-chunk-retry-btn',
                onClick: (event) => {
                  if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
                  onRetry()
                },
              },
              '重试',
            )
          : null,
        onClose
          ? h(
              'button',
              {
                type: 'button',
                className: 'fm-chunk-close-btn',
                onClick: (event) => {
                  if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
                  onClose()
                },
              },
              '关闭',
            )
          : null,
      ),
    )
  }

  return { useChunk, LoadingCard, ErrorCard }
}

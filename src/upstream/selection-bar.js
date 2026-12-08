/**
 * Ultra-compact selection floating action bar: `[ 🌊 溯流 ] [ 💬 带问题… ]`.
 *
 * Appears near readable text selections (>= 2 chars) in preview, AI messages,
 * Prism canvas, or Upstream boards when `info.upstream === true`.
 *
 * Zero module-level mutable state.
 */

export function createUpstreamSelectionBar(deps = {}) {
  const h = deps.h
  const React = deps.React

  function UpstreamSelectionBar(props) {
    const bar = props && props.bar ? props.bar : null
    const onStartTrace = props && typeof props.onStartTrace === 'function' ? props.onStartTrace : () => {}
    const onClose = props && typeof props.onClose === 'function' ? props.onClose : () => {}
    const [promptOpen, setPromptOpen] = React.useState(Boolean(bar && bar.promptOpen))
    const [question, setQuestion] = React.useState('')

    React.useEffect(() => {
      setPromptOpen(Boolean(bar && bar.promptOpen))
      setQuestion('')
    }, [bar && bar.nonce, bar && bar.promptOpen])

    if (!bar || !bar.anchor) return null

    const stopBubble = (event) => {
      if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
    }

    return h(
      'div',
      {
        className: 'fm-upstream-sel-bar' + (promptOpen ? ' is-prompt' : ''),
        'data-upstream-sel-bar': '1',
        style: { left: `${Math.round(bar.left || 0)}px`, top: `${Math.round(bar.top || 0)}px` },
        onPointerDown: stopBubble,
        onPointerUp: stopBubble,
        onMouseDown: stopBubble,
        onMouseUp: stopBubble,
        onClick: stopBubble,
      },
      !promptOpen
        ? [
            h(
              'button',
              {
                key: 'go',
                type: 'button',
                className: 'fm-upstream-sel-btn is-primary',
                'data-upstream-sel-go': '1',
                title: '零确认直接打开证据墙启动第 1 跳侦察',
                onClick: () => onStartTrace(bar.anchor, ''),
              },
              '🌊 溯流',
            ),
            h('span', { key: 'sep', className: 'fm-upstream-sel-sep', 'aria-hidden': 'true' }),
            h(
              'button',
              {
                key: 'ask',
                type: 'button',
                className: 'fm-upstream-sel-btn',
                'data-upstream-sel-ask': '1',
                title: '先输入一句模糊问题再启动第 1 跳',
                onClick: () => setPromptOpen(true),
              },
              '💬 带问题…',
            ),
          ]
        : h(
            'form',
            {
              className: 'fm-upstream-sel-form',
              onSubmit: (event) => {
                if (event && typeof event.preventDefault === 'function') event.preventDefault()
                onStartTrace(bar.anchor, String(question || '').trim())
              },
            },
            h('input', {
              type: 'text',
              className: 'fm-upstream-sel-input',
              autoFocus: true,
              placeholder: '输入模糊问题（回车启动溯流）…',
              value: question,
              onChange: (e) => setQuestion(e && e.target ? e.target.value : ''),
              onKeyDown: (e) => {
                if (e && e.key === 'Escape') {
                  e.stopPropagation()
                  onClose()
                }
              },
            }),
            h('button', { type: 'submit', className: 'fm-upstream-sel-btn is-primary' }, '🌊'),
            h(
              'button',
              {
                type: 'button',
                className: 'fm-upstream-sel-btn',
                title: '取消',
                onClick: onClose,
              },
              '×',
            ),
          ),
    )
  }

  return { UpstreamSelectionBar }
}

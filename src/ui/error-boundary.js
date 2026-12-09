// React ErrorBoundary factory that intercepts render/lifecycle crashes before
// they collapse the host slot into a blank black screen, records structured
// diagnostics via `compactDiag`, and offers one-click report copy & recovery.
//
// Zero module-level mutable state. Falls back to a transparent passthrough in
// stripped Node React stubs that omit `React.Component`.

export function createDiagnosticErrorBoundary(deps = {}) {
  const React = deps.React
  const h = deps.h
  const onError = typeof deps.onError === 'function' ? deps.onError : null
  const getDump = typeof deps.getDump === 'function' ? deps.getDump : () => '{}'
  const copyText = typeof deps.copyText === 'function' ? deps.copyText : null

  if (!React || typeof React.Component !== 'function' || typeof h !== 'function') {
    function PassthroughBoundary(props) {
      return props ? props.children : null
    }
    return { DiagnosticErrorBoundary: PassthroughBoundary }
  }

  class DiagnosticErrorBoundary extends React.Component {
    constructor(props) {
      super(props)
      this.state = {
        hasError: false,
        error: null,
        componentStack: '',
        copied: false,
      }
      this.handleCopy = this.handleCopy.bind(this)
      this.handleRecover = this.handleRecover.bind(this)
    }

    static getDerivedStateFromError(error) {
      return { hasError: true, error }
    }

    componentDidCatch(error, errorInfo) {
      const componentStack = String((errorInfo && errorInfo.componentStack) || '')
      this.setState({ componentStack })
      if (onError) {
        try {
          onError(error, errorInfo, String((this.props && this.props.scope) || 'panel'))
        } catch {
          /* Diagnostics must never throw inside componentDidCatch. */
        }
      }
    }

    handleCopy() {
      const payload = getDump()
      const done = () => {
        this.setState({ copied: true })
        setTimeout(() => {
          if (this.state && this.state.hasError) this.setState({ copied: false })
        }, 1800)
      }
      if (copyText) {
        Promise.resolve(copyText(payload))
          .then(done)
          .catch(() => {})
        return
      }
      if (
        typeof navigator !== 'undefined' &&
        navigator.clipboard &&
        typeof navigator.clipboard.writeText === 'function'
      ) {
        navigator.clipboard
          .writeText(payload)
          .then(done)
          .catch(() => {})
      }
    }

    handleRecover() {
      this.setState({ hasError: false, error: null, componentStack: '', copied: false })
      if (this.props && typeof this.props.onRecover === 'function') {
        try {
          this.props.onRecover()
        } catch {
          /* ignore */
        }
      }
    }

    render() {
      if (!this.state.hasError) {
        return this.props.children
      }
      const scope = String((this.props && this.props.scope) || 'panel')
      const err = this.state.error
      const errTitle = err ? `${err.name || 'Error'}: ${err.message || String(err)}` : '未知渲染异常'
      const stackText = [
        err && err.stack ? String(err.stack) : '',
        this.state.componentStack ? '\n--- Component Stack ---' + this.state.componentStack : '',
      ]
        .filter(Boolean)
        .join('\n')
        .slice(0, 3200)

      return h(
        'div',
        {
          'data-fm-diag-boundary': scope,
          role: 'alert',
          style: {
            position: 'relative',
            zIndex: 9999,
            display: 'flex',
            flexDirection: 'column',
            gap: '10px',
            margin: '16px',
            padding: '16px 18px',
            borderRadius: '14px',
            border: '1px solid rgba(255,69,58,.42)',
            background: 'rgba(28,30,38,.96)',
            color: '#f5f5f7',
            fontFamily: '-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif',
            fontSize: '12.5px',
            lineHeight: '1.5',
            boxShadow: '0 20px 52px rgba(0,0,0,.55)',
            maxHeight: 'calc(100% - 32px)',
            overflow: 'hidden',
          },
        },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px' } },
          h(
            'strong',
            { style: { fontSize: '13.5px', color: '#ff6961' } },
            `Pinocchio 诊断探针已捕获渲染异常（${scope}）`,
          ),
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: '8px', flex: 'none' } },
            h(
              'button',
              {
                type: 'button',
                onClick: this.handleCopy,
                style: {
                  border: '0',
                  borderRadius: '8px',
                  padding: '5px 11px',
                  background: '#0a84ff',
                  color: '#ffffff',
                  fontSize: '12px',
                  fontWeight: 500,
                  cursor: 'pointer',
                },
              },
              this.state.copied ? '已复制诊断报告 ✓' : '复制完整诊断报告',
            ),
            h(
              'button',
              {
                type: 'button',
                onClick: this.handleRecover,
                style: {
                  border: '1px solid rgba(255,255,255,.2)',
                  borderRadius: '8px',
                  padding: '5px 11px',
                  background: 'rgba(255,255,255,.08)',
                  color: '#f5f5f7',
                  fontSize: '12px',
                  cursor: 'pointer',
                },
              },
              '尝试恢复',
            ),
          ),
        ),
        h(
          'div',
          {
            style: {
              padding: '8px 10px',
              borderRadius: '8px',
              background: 'rgba(255,69,58,.14)',
              color: '#ffd6d4',
              fontFamily: 'ui-monospace,SFMono-Regular,Consolas,monospace',
              fontSize: '12px',
              wordBreak: 'break-word',
            },
          },
          errTitle,
        ),
        h(
          'pre',
          {
            style: {
              margin: 0,
              padding: '10px 12px',
              borderRadius: '8px',
              background: 'rgba(0,0,0,.38)',
              color: '#d1d1d6',
              fontFamily: 'ui-monospace,SFMono-Regular,Consolas,monospace',
              fontSize: '11px',
              lineHeight: '1.45',
              overflow: 'auto',
              maxHeight: '280px',
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-word',
            },
          },
          stackText || '(无堆栈信息；请点击「复制完整诊断报告」或在控制台执行 window.__FM_COMPACT_DIAG__.dump())',
        ),
      )
    }
  }

  return { DiagnosticErrorBoundary }
}

/**
 * Sidechat ("顺便问一句") pure draggable/resizable floating window layer (Wave 2).
 *
 * Pure state helpers live in `./sidechat-float-model.js` and are re-exported
 * here for backwards compatibility.
 *
 * Zero module-level mutable state.
 */
import { SIDECHAT_Z_BASE, defaultFloatBounds } from './sidechat-float-model.js'
export {
  SIDECHAT_MAX_FLOATS,
  SIDECHAT_Z_BASE,
  SIDECHAT_Z_MAX,
  normalizeFloatZIndices,
  openOrFocusFloat,
  focusFloat,
  closeFloatById,
  deriveSidechatBusyFromFrames,
  formatVerbatimQuote,
  bringVerbatimTextToMain,
} from './sidechat-float-model.js'

const MIN_FLOAT_WIDTH = 340
const MIN_FLOAT_HEIGHT = 300

function finiteNum(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

function renderFloatCloseDot(h, onClose, disabled = false) {
  return h(
    'div',
    { className: 'fm-traffic-lights is-single', role: 'group', 'aria-label': '浮窗控制' },
    h(
      'button',
      {
        type: 'button',
        className: 'fm-tl-btn is-close',
        disabled: Boolean(disabled),
        title: disabled ? '正在转正，请稍候…' : '关闭并归档提问浮窗',
        'aria-label': disabled ? '正在转正' : '关闭提问浮窗',
        onClick: (event) => {
          if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
          if (disabled) return
          onClose()
        },
      },
      h(
        'svg',
        {
          className: 'fm-tl-glyph',
          width: 7,
          height: 7,
          viewBox: '0 0 10 10',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.75,
          strokeLinecap: 'round',
          'aria-hidden': 'true',
        },
        h('path', { d: 'M2.3 2.3l5.4 5.4M7.7 2.3l-5.4 5.4' }),
      ),
    ),
  )
}

function renderSendSvg(h) {
  return h(
    'svg',
    {
      width: 13,
      height: 13,
      viewBox: '0 0 16 16',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.65,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': 'true',
    },
    h('path', { d: 'M8 12.5V3.5' }),
    h('path', { d: 'M4.2 7.2L8 3.4l3.8 3.8' }),
  )
}

function renderStopSvg(h) {
  return h(
    'svg',
    {
      width: 12,
      height: 12,
      viewBox: '0 0 16 16',
      fill: 'currentColor',
      'aria-hidden': 'true',
    },
    h('rect', { x: 3.5, y: 3.5, width: 9, height: 9, rx: 1.8 }),
  )
}

function renderPromoteSvg(h) {
  return h(
    'svg',
    {
      width: 12,
      height: 12,
      viewBox: '0 0 16 16',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.55,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': 'true',
    },
    h('path', { d: 'M9.5 2.5h4v4' }),
    h('path', { d: 'M13.5 2.5L7.5 8.5' }),
    h('path', { d: 'M12.5 9.5v3a1.5 1.5 0 0 1-1.5 1.5h-7.5A1.5 1.5 0 0 1 2 12.5V5a1.5 1.5 0 0 1 1.5-1.5h3' }),
  )
}

export function createSidechatFloatLayer(deps) {
  const h = deps.h
  const React = deps.React
  const AiUnitView = deps.AiUnitView
  const ComposerBar = typeof deps.ComposerBar === 'function' ? deps.ComposerBar : null
  const onCloseFloat = typeof deps.onCloseFloat === 'function' ? deps.onCloseFloat : () => {}
  const onPromoteFloat = typeof deps.onPromoteFloat === 'function' ? deps.onPromoteFloat : null
  const onBringToMain = typeof deps.onBringToMain === 'function' ? deps.onBringToMain : () => {}
  const onFocusFloat = typeof deps.onFocusFloat === 'function' ? deps.onFocusFloat : () => {}
  const onFocusParentWindow = typeof deps.onFocusParentWindow === 'function' ? deps.onFocusParentWindow : null
  const onSendMessage = typeof deps.onSendMessage === 'function' ? deps.onSendMessage : () => {}
  const onStopSession = typeof deps.onStopSession === 'function' ? deps.onStopSession : () => {}
  const onUpdateBounds = typeof deps.onUpdateBounds === 'function' ? deps.onUpdateBounds : () => {}

  function SidechatFloatCard(props) {
    const float = props.float
    const isTop = Boolean(props.isTop)
    const isGlass = Boolean(props.isGlass)
    const isLight = Boolean(props.isLight)

    const [draft, setDraft] = React.useState('')
    const [localBounds, setLocalBounds] = React.useState(null)
    const dragCleanupRef = React.useRef(null)
    const composingRef = React.useRef(false)

    React.useEffect(() => {
      return () => {
        if (dragCleanupRef.current) {
          dragCleanupRef.current()
          dragCleanupRef.current = null
        }
      }
    }, [])

    const bounds = localBounds || float.bounds || defaultFloatBounds(0)
    const aiState = float.ai || {}
    const busy = Boolean(float.busy || aiState.busy)
    const hasPending = Boolean(
      float.hasPending ||
      (aiState.nativePending && (Array.isArray(aiState.nativePending) ? aiState.nativePending.length > 0 : true)),
    )

    function startDrag(event) {
      if (!event || event.button !== 0) return
      if (
        event.target &&
        typeof event.target.closest === 'function' &&
        event.target.closest('button, input, textarea, select, a, [contenteditable]')
      ) {
        return
      }
      event.preventDefault()
      event.stopPropagation()
      onFocusFloat(float.sessionId)
      const startX = event.clientX
      const startY = event.clientY
      const origLeft = bounds.left
      const origTop = bounds.top
      const origW = bounds.width
      const origH = bounds.height
      let latest = bounds

      const onMove = (e) => {
        const vw = typeof window !== 'undefined' ? window.innerWidth : 1280
        const vh = typeof window !== 'undefined' ? window.innerHeight : 760
        const nextLeft = Math.max(8, Math.min(vw - 120, origLeft + (e.clientX - startX)))
        const nextTop = Math.max(36, Math.min(vh - 60, origTop + (e.clientY - startY)))
        latest = { left: nextLeft, top: nextTop, width: origW, height: origH }
        setLocalBounds(latest)
      }
      const finish = () => {
        if (typeof window !== 'undefined') {
          window.removeEventListener('pointermove', onMove)
          window.removeEventListener('pointerup', finish)
          window.removeEventListener('pointercancel', finish)
        }
        dragCleanupRef.current = null
        setLocalBounds(null)
        onUpdateBounds(float.sessionId, latest)
      }
      if (dragCleanupRef.current) dragCleanupRef.current()
      dragCleanupRef.current = finish
      if (typeof window !== 'undefined') {
        window.addEventListener('pointermove', onMove)
        window.addEventListener('pointerup', finish)
        window.addEventListener('pointercancel', finish)
      }
    }

    function startResize(event) {
      if (!event || event.button !== 0) return
      event.preventDefault()
      event.stopPropagation()
      onFocusFloat(float.sessionId)
      const startX = event.clientX
      const startY = event.clientY
      const origLeft = bounds.left
      const origTop = bounds.top
      const origW = bounds.width
      const origH = bounds.height
      let latest = bounds

      const onMove = (e) => {
        const vw = typeof window !== 'undefined' ? window.innerWidth : 1280
        const vh = typeof window !== 'undefined' ? window.innerHeight : 760
        const nextW = Math.max(MIN_FLOAT_WIDTH, Math.min(vw - origLeft - 12, origW + (e.clientX - startX)))
        const nextH = Math.max(MIN_FLOAT_HEIGHT, Math.min(vh - origTop - 12, origH + (e.clientY - startY)))
        latest = { left: origLeft, top: origTop, width: nextW, height: nextH }
        setLocalBounds(latest)
      }
      const finish = () => {
        if (typeof window !== 'undefined') {
          window.removeEventListener('pointermove', onMove)
          window.removeEventListener('pointerup', finish)
          window.removeEventListener('pointercancel', finish)
        }
        dragCleanupRef.current = null
        setLocalBounds(null)
        onUpdateBounds(float.sessionId, latest)
      }
      if (dragCleanupRef.current) dragCleanupRef.current()
      dragCleanupRef.current = finish
      if (typeof window !== 'undefined') {
        window.addEventListener('pointermove', onMove)
        window.addEventListener('pointerup', finish)
        window.addEventListener('pointercancel', finish)
      }
    }

    function submitFollowUp() {
      const text = draft.trim()
      if (!text) return
      setDraft('')
      onSendMessage(float.sessionId, text)
    }

    const synthWin = {
      id: 'sidechat:' + float.sessionId,
      kind: 'sidechat',
      path: float.workspacePath || '',
      title: float.title || '顺便问一句',
      input: String(float.input || ''),
      ai: Object.assign(
        {
          sessionId: float.sessionId,
          folderPath: float.workspacePath || '',
          loading: false,
          busy,
          sending: false,
          rows: [],
          conv: null,
          pending: [],
          queue: [],
          queueSessionId: float.sessionId,
          references: [],
          attachments: [],
          mentions: null,
          slash: null,
          slashCatalog: null,
          slashCaret: -1,
          sendMode: 'queue',
          nativePending: null,
          error: null,
        },
        aiState,
      ),
    }

    const cls =
      'fm-sidechat-float' +
      (isGlass ? ' is-glass' : '') +
      (isLight ? ' is-light' : '') +
      (isTop ? ' is-focused' : '') +
      (hasPending ? ' has-pending' : '')

    return h(
      'section',
      {
        className: cls,
        role: 'dialog',
        'aria-label': float.title || '顺便问一句',
        'data-sidechat-session-id': float.sessionId,
        'data-parent-win-id': float.parentWinId || '',
        'data-parent-session-id': float.parentSessionId || '',
        style: {
          left: Math.round(bounds.left) + 'px',
          top: Math.round(bounds.top) + 'px',
          width: Math.round(bounds.width) + 'px',
          height: Math.round(bounds.height) + 'px',
          zIndex: finiteNum(float.zIndex, SIDECHAT_Z_BASE),
          '--fm-sidechat-menu-max-h': Math.max(110, Math.min(240, Math.round(bounds.height) - 110)) + 'px',
        },
        onPointerDown: () => onFocusFloat(float.sessionId),
      },
      h(
        'header',
        {
          className: 'fm-sidechat-head',
          onPointerDown: startDrag,
        },
        renderFloatCloseDot(h, () => onCloseFloat(float), Boolean(float.promoting)),
        hasPending
          ? h('span', {
              className: 'fm-sidechat-pending-dot',
              title: '此提问会话有待处理的审批或提问',
              'aria-label': '待处理',
            })
          : busy
            ? h('span', { className: 'fm-sidechat-busy-dot', title: '生成中…', 'aria-label': '生成中' })
            : null,
        h(
          'div',
          { className: 'fm-sidechat-head-text' },
          h(
            'span',
            { className: 'fm-sidechat-title', title: float.title || '顺便问一句' },
            float.title || '顺便问一句',
          ),
          float.parentTitle
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'fm-sidechat-origin',
                  title:
                    '源自「' +
                    float.parentTitle +
                    '」' +
                    (float.parentSessionId || float.parentWinId ? '（点击定位主会话）' : ''),
                  onClick: (event) => {
                    if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
                    if (onFocusParentWindow && (float.parentSessionId || float.parentWinId)) {
                      onFocusParentWindow(float)
                    }
                  },
                },
                '源自 ' + float.parentTitle,
              )
            : null,
        ),
        onPromoteFloat
          ? h(
              'button',
              {
                type: 'button',
                className: 'fm-sidechat-promote-btn',
                'data-sidechat-promote': '1',
                disabled: Boolean(float.promoting),
                title: float.promoting ? '正在转正…' : '转正为正常会话（保留全部记录并在主窗口打开）',
                'aria-label': float.promoting ? '正在转正' : '转正为正常会话',
                onClick: (event) => {
                  if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
                  onPromoteFloat(float)
                },
              },
              renderPromoteSvg(h),
              h('span', { className: 'fm-sidechat-promote-label' }, float.promoting ? '转正中…' : '转正'),
            )
          : null,
      ),
      h(
        'div',
        { className: 'fm-sidechat-body' },
        AiUnitView
          ? h(AiUnitView, {
              win: synthWin,
              unit: synthWin,
              unitId: synthWin.id,
              multiUnit: false,
              pureFloatMode: true,
              hideWindowChrome: true,
              forkAtSeq: float.forkAtSeq || 0,
              onBringToMain: (rawText) => onBringToMain(float.parentWinId, rawText, float),
            })
          : null,
      ),
      ComposerBar
        ? h(
            'footer',
            { className: 'fm-sidechat-composer-wrap' },
            h(ComposerBar, {
              className: 'fm-sidechat-composer-bar',
              enabled: true,
              targetId: synthWin.id,
              targetUnitId: synthWin.id,
              targetPath: float.workspacePath || '',
              activeSessionId: float.sessionId,
              isArchivedSession: false,
              inputText: String(float.input || ''),
              composerState: synthWin.ai,
              activeAi: synthWin.ai,
              compactComposer: true,
              widthKey: Math.round(bounds.width),
              floatingEntry: null,
            }),
          )
        : h(
            'footer',
            { className: 'fm-sidechat-composer' },
            h('textarea', {
              className: 'fm-sidechat-input',
              rows: 1,
              value: draft,
              placeholder: '继续追问…（Enter 发送，Shift+Enter 换行）',
              onChange: (event) => setDraft(event && event.target ? String(event.target.value || '') : ''),
              onCompositionStart: () => {
                composingRef.current = true
              },
              onCompositionEnd: () => {
                composingRef.current = false
              },
              onKeyDown: (event) => {
                if (!event || composingRef.current || event.isComposing) return
                if (event.key === 'Enter' && !event.shiftKey) {
                  event.preventDefault()
                  submitFollowUp()
                }
              },
            }),
            busy && !draft.trim()
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: 'fm-sidechat-stop-btn',
                    title: '停止生成',
                    'aria-label': '停止生成',
                    onClick: () => onStopSession(float.sessionId),
                  },
                  renderStopSvg(h),
                )
              : h(
                  'button',
                  {
                    type: 'button',
                    className: 'fm-sidechat-send-btn',
                    disabled: !draft.trim(),
                    title: '发送 (Enter)',
                    'aria-label': '发送',
                    onClick: submitFollowUp,
                  },
                  renderSendSvg(h),
                ),
          ),
      h('div', {
        className: 'fm-sidechat-resize',
        title: '拖动调整大小',
        onPointerDown: startResize,
      }),
    )
  }

  function SidechatFloatLayer(props) {
    const floats = Array.isArray(props && props.floats) ? props.floats : []
    if (floats.length === 0) return null
    const isGlass = Boolean(props && props.isGlass)
    const isLight = Boolean(props && props.isLight)
    const hidden = Boolean(props && props.hidden)
    let topZ = -1
    for (const f of floats) {
      const z = finiteNum(f && f.zIndex, SIDECHAT_Z_BASE)
      if (z > topZ) topZ = z
    }
    return h(
      'div',
      {
        className: 'fm-sidechat-layer' + (hidden ? ' is-hidden-by-wm' : ''),
        'aria-hidden': hidden ? 'true' : undefined,
      },
      floats.map((float) =>
        h(SidechatFloatCard, {
          key: float.sessionId,
          float,
          isTop: finiteNum(float.zIndex, SIDECHAT_Z_BASE) === topZ,
          isGlass,
          isLight,
        }),
      ),
    )
  }

  return { SidechatFloatLayer }
}

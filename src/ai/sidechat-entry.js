/**
 * Lightweight inline Sidechat ("顺便问") entry button rendered inside
 * `.fm-cmd-sidechat-float`. Kept tiny in `client.js` while the full
 * Sidechat bubble & history manager lazy-load via `client-ui-overlays.js`.
 *
 * Zero module-level mutable state.
 */

export function renderSidechatIcon(h, size = 13) {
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
    h('path', {
      d: 'M2.5 3.5h11a1 1 0 0 1 1 1v6.2a1 1 0 0 1-1 1H6.8L3.4 14v-2.3h-.9a1 1 0 0 1-1-1V4.5a1 1 0 0 1 1-1Z',
    }),
    h('path', { d: 'M5.5 7.1h5' }),
    h('path', { d: 'M5.5 9.4h3.2' }),
  )
}

export function createSidechatEntryButton(deps) {
  const h = deps.h
  const React = deps.React || null

  function PhaseIncrementalButton(props) {
    const activeSessionId = String((props && props.activeSessionId) || '').trim()
    const phaseClient = props && props.phaseClient
    const enabled = Boolean(props && props.enabled !== false && activeSessionId && phaseClient)
    const [tick, setTick] = React ? React.useState(0) : [0, () => {}]
    if (React && typeof React.useEffect === 'function') {
      React.useEffect(() => {
        if (!enabled || !phaseClient || typeof phaseClient.subscribe !== 'function') return undefined
        return phaseClient.subscribe((sid) => {
          if (!sid || sid === activeSessionId) setTick((n) => n + 1)
        })
      }, [enabled, phaseClient, activeSessionId])
    }
    if (!enabled) return null
    void tick
    const st = typeof phaseClient.getSessionState === 'function' ? phaseClient.getSessionState(activeSessionId) : null
    const job = st && st.organizeJob && st.organizeJob.status === 'running' ? st.organizeJob : null
    const running = Boolean(job)
    const tip = running
      ? `${job.stageLabel || 'Agent 分块中…'}（点击停止）`
      : '增量检测新章节（高精度 Agent，点击对未闭合对话执行一次分块）'
    return h(
      'button',
      {
        type: 'button',
        className: 'fm-sidechat-entry-btn fm-phase-inc-btn' + (running ? ' is-running' : ''),
        'data-phase-inc-entry': '1',
        'data-running': running ? '1' : undefined,
        title: tip,
        'aria-label': tip,
        onClick: (event) => {
          if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
          if (running) {
            phaseClient.cancelOrganize(activeSessionId).catch(() => {})
          } else if (typeof phaseClient.startIncrementalCheck === 'function') {
            const reqOpts = { workspaceId: (props && props.workspaceId) || '' }
            if (Array.isArray(props && props.loadedTurnAnchors)) {
              reqOpts.loadedTurnAnchors = props.loadedTurnAnchors
            }
            phaseClient.startIncrementalCheck(activeSessionId, reqOpts).catch(() => {})
          }
        },
      },
      running
        ? h('span', { className: 'fm-phase-inc-dot', 'aria-hidden': 'true' })
        : h(
            'svg',
            {
              width: 13,
              height: 13,
              viewBox: '0 0 16 16',
              fill: 'none',
              stroke: 'currentColor',
              strokeWidth: 1.5,
              strokeLinecap: 'round',
              strokeLinejoin: 'round',
              'aria-hidden': 'true',
            },
            h('path', { d: 'M2.5 4.5h11M2.5 8h7M2.5 11.5h11M12.5 6.5l1.5 1.5-1.5 1.5' }),
          ),
      h('span', { className: 'fm-sidechat-entry-label' }, running ? '检测中…' : '增量检测'),
    )
  }

  /**
   * Composer-bar entry button for Sidechat ("顺便问"):
   *  - Hidden completely when `!activeSessionId` (new session / cold start outside a workspace).
   *  - Disabled with exact tooltip when `isArchivedSession` (right-click still opens history).
   *  - Left-click opens the blank second-input bubble anchored above the button.
   *  - Right-click opens the "全部提问会话" history manager popover.
   */
  function SidechatEntryButton(props) {
    const activeSessionId = String((props && props.activeSessionId) || '').trim()
    if (!activeSessionId) return null
    const isArchivedSession = Boolean(props && props.isArchivedSession)
    const count = Number((props && props.historyCount) || 0)
    const onOpenBubble = typeof (props && props.onOpenBubble) === 'function' ? props.onOpenBubble : () => {}
    const onOpenHistoryMenu =
      typeof (props && props.onOpenHistoryMenu) === 'function' ? props.onOpenHistoryMenu : () => {}

    const disabled = isArchivedSession
    const tooltip = isArchivedSession ? '已归档会话无法发起顺便提问' : '顺便问一句（左键提问，右键管理全部提问会话）'

    const rectFromEvent = (event) => {
      if (event && event.currentTarget && typeof event.currentTarget.getBoundingClientRect === 'function') {
        return event.currentTarget.getBoundingClientRect()
      }
      return { left: (event && event.clientX) || 200, top: (event && event.clientY) || 400, width: 64, height: 24 }
    }

    return h(
      'span',
      {
        className: 'fm-sidechat-entry-wrap',
        onContextMenu: (event) => {
          if (event && typeof event.preventDefault === 'function') event.preventDefault()
          if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
          onOpenHistoryMenu(rectFromEvent(event), event)
        },
      },
      h(
        'button',
        {
          type: 'button',
          className: 'fm-sidechat-entry-btn' + (disabled ? ' is-disabled' : ''),
          'data-sidechat-entry': '1',
          'aria-disabled': disabled ? 'true' : undefined,
          title: tooltip,
          'aria-label': tooltip,
          onClick: (event) => {
            if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
            if (disabled) return
            onOpenBubble(rectFromEvent(event))
          },
          onContextMenu: (event) => {
            if (event && typeof event.preventDefault === 'function') event.preventDefault()
            if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
            onOpenHistoryMenu(rectFromEvent(event), event)
          },
        },
        renderSidechatIcon(h, 13),
        h('span', { className: 'fm-sidechat-entry-label' }, '顺便问'),
        count > 0 ? h('span', { className: 'fm-sidechat-entry-count' }, String(count)) : null,
      ),
    )
  }

  return { SidechatEntryButton, PhaseIncrementalButton }
}

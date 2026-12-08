// Eager Notification Center chrome (`src/desktop/notification-center-chrome.js`):
// topbar clock/badge trigger, floating live approval/question bubble, and shared state helpers.
// Heavy slide-over drawer body (`NotificationCenterDrawer`) lives in lazy `client-ui-overlays.js`.
// Layer 2 (desktop): zero module-level mutable state.

import { createInteractiveCard, createNativePendingCard } from '../ai/interactive-card.js'

export const NOTIF_CENTER_SEEN_KEY = 'dsh-file-manager.notif-center-seen.v1'

export const PENDING_KIND_LABELS = Object.freeze({
  approval: '权限审批',
  'plan-review': '计划确认',
  question: 'AI 提问',
})

export const DEFAULT_NOTIF_SETTINGS = Object.freeze({
  replyPopupEnabled: true,
  replySummaryEnabled: true,
  storeAiReplies: true,
  storeAiInteractions: true,
  storeToasterNotifications: true,
})

const WEEK_DAYS = Object.freeze(['周日', '周一', '周二', '周三', '周四', '周五', '周六'])

function safeStorage(getStorage) {
  try {
    if (typeof getStorage === 'function') return getStorage()
    if (typeof window !== 'undefined' && window.localStorage) return window.localStorage
  } catch {
    /* ignore storage errors */
  }
  return null
}

/** Compact Chinese relative timestamp for Notification Center cards. */
export function formatRelativeTime(ts, nowMs) {
  const at = Number(ts)
  const ref = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now()
  if (!Number.isFinite(at) || at <= 0) return ''
  const diff = Math.max(0, ref - at)
  if (diff < 60 * 1000) return '刚刚'
  if (diff < 60 * 60 * 1000) return `${Math.floor(diff / 60000)} 分钟前`
  if (diff < 24 * 60 * 60 * 1000) return `${Math.floor(diff / 3600000)} 小时前`
  return `${Math.floor(diff / 86400000)} 天前`
}

/** Count Bread-Toaster notifications created strictly after `seenAt`. */
export function countUnreadToasterNotifications(notifications, seenAt) {
  const list = Array.isArray(notifications) ? notifications : []
  const threshold = Number(seenAt) || 0
  let count = 0
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const ts = Number(item.createdAt) || 0
    if (ts > threshold) count += 1
  }
  return count
}

export function createNotificationCenterChrome(deps = {}) {
  const h = deps.h
  const React = deps.React
  const getState = typeof deps.getState === 'function' ? deps.getState : () => ({})
  const patch = typeof deps.patch === 'function' ? deps.patch : () => {}
  const setTip = typeof deps.setTip === 'function' ? deps.setTip : () => {}
  const aiInteractionHistory = deps.aiInteractionHistory || null
  const aiReplyNotifier = deps.aiReplyNotifier || null
  const onOpenSession = typeof deps.onOpenSession === 'function' ? deps.onOpenSession : () => {}
  const onOpenSubagent = typeof deps.onOpenSubagent === 'function' ? deps.onOpenSubagent : () => {}
  const onNativePendingAnswered =
    typeof deps.onNativePendingAnswered === 'function' ? deps.onNativePendingAnswered : null
  const getStorage = deps.getStorage
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now()

  const InteractiveCard = createInteractiveCard({ h, React, setTip })
  const NativePendingCard = createNativePendingCard({ h, React, InteractiveCard })

  function readSeenAt() {
    const storage = safeStorage(getStorage)
    if (!storage) return 0
    try {
      const raw = storage.getItem(NOTIF_CENTER_SEEN_KEY)
      return Number(raw) || 0
    } catch {
      return 0
    }
  }

  function markSeenNow(ts) {
    const storage = safeStorage(getStorage)
    if (!storage) return
    try {
      storage.setItem(NOTIF_CENTER_SEEN_KEY, String(ts || now()))
    } catch {
      /* ignore */
    }
  }

  function openNotificationCenter() {
    markSeenNow(now())
    patch({
      notifCenterOpen: true,
      menu: null,
      wallpaperPanelOpen: false,
      toasterPopover: null,
    })
  }

  function closeNotificationCenter() {
    if (getState().notifCenterOpen) {
      patch({ notifCenterOpen: false })
    }
  }

  function toggleNotificationCenter() {
    if (getState().notifCenterOpen) closeNotificationCenter()
    else openNotificationCenter()
  }

  function snoozePendingItem(snoozeKey) {
    const key = String(snoozeKey || '')
    if (!key) return
    const st = getState()
    const prev = Array.isArray(st.snoozedPendingKeys) ? st.snoozedPendingKeys : []
    if (prev.includes(key)) return
    patch({ snoozedPendingKeys: prev.concat([key]) })
  }

  function jumpToAiSession(item) {
    if (!item) return
    closeNotificationCenter()
    if (item.sessionId && aiReplyNotifier && typeof aiReplyNotifier.dismissBySessionId === 'function') {
      aiReplyNotifier.dismissBySessionId(item.sessionId)
    }
    if (item.isSubagent || !item.workspacePath) {
      if (item.sessionId) onOpenSubagent(item.sessionId)
      return
    }
    if (item.sessionId) {
      onOpenSession({ id: item.workspaceId, path: item.workspacePath }, item.sessionId)
    }
  }

  function handlePendingAnswered(item, pending, outcome) {
    if (aiInteractionHistory && typeof aiInteractionHistory.recordDecision === 'function') {
      aiInteractionHistory.recordDecision(item, outcome, {
        sessionId: item.sessionId,
        sessionTitle: item.sessionTitle,
        workspaceId: item.workspaceId,
        workspaceTitle: item.workspaceTitle,
        workspacePath: item.workspacePath,
        isSubagent: item.isSubagent,
        parentSessionId: item.parentSessionId,
      })
    }
    if (onNativePendingAnswered) onNativePendingAnswered(pending, outcome)
  }

  function bellSvg() {
    return h(
      'svg',
      {
        className: 'fm-nc-bell-svg',
        viewBox: '0 0 24 24',
        width: '13',
        height: '13',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: '1.9',
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
      },
      h('path', { d: 'M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9' }),
      h('path', { d: 'M13.73 21a2 2 0 0 1-3.46 0' }),
    )
  }

  function gearSvg() {
    return h(
      'svg',
      {
        viewBox: '0 0 24 24',
        width: '12',
        height: '12',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: '1.9',
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
      },
      h('circle', { cx: '12', cy: '12', r: '3' }),
      h('path', {
        d: 'M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z',
      }),
    )
  }

  function formatTopbarClock(date) {
    const d = date instanceof Date ? date : new Date()
    const hh = String(d.getHours()).padStart(2, '0')
    const mm = String(d.getMinutes()).padStart(2, '0')
    return `${d.getMonth() + 1}月${d.getDate()}日 ${WEEK_DAYS[d.getDay()]} ${hh}:${mm}`
  }

  function NotificationCenterButton(props) {
    const open = Boolean(props && props.open)
    const pendingItems = Array.isArray(props && props.pendingItems) ? props.pendingItems : []
    const toasterNotifications = Array.isArray(props && props.toasterNotifications) ? props.toasterNotifications : []
    const aiReplyNotifications = Array.isArray(props && props.aiReplyNotifications) ? props.aiReplyNotifications : []
    const gazetteNotices = Array.isArray(props && props.gazetteNotices) ? props.gazetteNotices : []
    const prismProgress = (props && props.prismProgress) || null
    const onToggle = typeof (props && props.onToggle) === 'function' ? props.onToggle : toggleNotificationCenter

    const hasMinimizedPrism = Boolean(
      prismProgress &&
      prismProgress.open &&
      prismProgress.minimized &&
      prismProgress.status !== 'done' &&
      prismProgress.stage !== 'done',
    )
    const pendingCount = pendingItems.length
    const unreadToaster = open ? 0 : countUnreadToasterNotifications(toasterNotifications, readSeenAt())
    const unreadReplies = aiReplyNotifications.length
    const unreadGazette = gazetteNotices.length
    const unreadCount = unreadToaster + unreadReplies + unreadGazette

    const badgeNode =
      pendingCount > 0
        ? h(
            'span',
            {
              className: 'fm-nc-badge is-pending',
              'data-fm-nc-badge': 'pending',
            },
            pendingCount > 99 ? '99+' : String(pendingCount),
          )
        : unreadCount > 0
          ? h(
              'span',
              {
                className: 'fm-nc-badge is-unread',
                'data-fm-nc-badge': 'unread',
              },
              unreadCount > 99 ? '99+' : String(unreadCount),
            )
          : hasMinimizedPrism
            ? h('span', {
                className: 'fm-nc-badge is-prism-live',
                'data-fm-nc-prism-active': '1',
                'aria-hidden': 'true',
              })
            : null

    const prismPct = hasMinimizedPrism ? Math.max(0, Math.min(100, Math.round(Number(prismProgress.percent) || 0))) : 0

    return h(
      'button',
      {
        type: 'button',
        className:
          'fm-bar-btn fm-nc-topbar-btn fm-clock-pill' +
          (open ? ' fm-on' : '') +
          (hasMinimizedPrism ? ' is-prism-active' : ''),
        'data-fm-nc-toggle': '1',
        'data-fm-nc-has-prism-live': hasMinimizedPrism ? '1' : undefined,
        'aria-expanded': open ? 'true' : 'false',
        title: hasMinimizedPrism
          ? `通知中心 · 专属报道后台采编中（${prismPct}%）`
          : '通知中心（点击日期与时钟展开通知、待审批与后台进度）',
        onClick: (event) => {
          if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
          onToggle()
        },
      },
      hasMinimizedPrism && (pendingCount > 0 || unreadCount > 0)
        ? h('span', {
            className: 'fm-nc-prism-inline-dot',
            'data-fm-nc-prism-active': '1',
            'aria-hidden': 'true',
          })
        : null,
      h(
        'span',
        { className: 'fm-clock-text' },
        props && typeof props.clockText === 'string' && props.clockText
          ? props.clockText
          : formatTopbarClock(new Date()),
      ),
      badgeNode,
    )
  }

  function renderPendingBody(item) {
    if (item.answerable && item.carrier) {
      return h(NativePendingCard, {
        key: item.id,
        pending: item.carrier,
        onAnswered: (pending, outcome) => handlePendingAnswered(item, pending, outcome),
      })
    }
    return h(
      'div',
      { className: 'fm-nc-host-pending' },
      h(
        'div',
        { className: 'fm-nc-host-note' },
        `该会话正在等待${PENDING_KIND_LABELS[item.kind] || '交互'}，请打开对应会话处理。`,
      ),
      h(
        'button',
        {
          type: 'button',
          className: 'fm-nc-pill',
          onClick: () => jumpToAiSession(item),
        },
        '打开会话处理',
      ),
    )
  }

  /** Floating live interactive AI approval/question card shown in `.fm-file-ops`. */
  function FloatingPendingCard(props) {
    const item = props && props.item
    if (!item) return null
    const snoozeKey = String(item.snoozeKey || item.id || '')
    const stop = (event) => {
      if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
    }
    return h(
      'div',
      {
        className: 'fm-file-op-card is-ai-pending',
        'data-fm-floating-pending': item.id,
        'data-pending-kind': item.kind,
        onPointerDown: stop,
        onClick: stop,
      },
      h(
        'div',
        { className: 'fm-nc-pending-head' },
        h('span', { className: 'fm-nc-ai-dot', 'aria-hidden': 'true' }),
        h(
          'button',
          {
            type: 'button',
            className: 'fm-nc-ws-link',
            title: `${item.workspaceTitle} / ${item.sessionTitle}（点击跳转会话）`,
            onClick: () => jumpToAiSession(item),
          },
          item.workspaceTitle,
          item.sessionTitle ? h('span', { className: 'fm-nc-session-sep' }, ' · ' + item.sessionTitle) : null,
        ),
        h(
          'span',
          { className: 'fm-nc-kind-tag is-' + String(item.kind || 'question') },
          PENDING_KIND_LABELS[item.kind] || '交互',
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'fm-file-op-close',
            'data-fm-snooze-pending': snoozeKey,
            title: '暂收至通知中心',
            'aria-label': '暂收至通知中心',
            onPointerDown: stop,
            onClick: (event) => {
              stop(event)
              if (typeof (props && props.onSnooze) === 'function') props.onSnooze(snoozeKey)
              else snoozePendingItem(snoozeKey)
            },
          },
          '×',
        ),
      ),
      renderPendingBody(item),
    )
  }

  return {
    NotificationCenterButton,
    FloatingPendingCard,
    openNotificationCenter,
    closeNotificationCenter,
    toggleNotificationCenter,
    snoozePendingItem,
    readSeenAt,
    markSeenNow,
    renderPendingBody,
    jumpToAiSession,
    handlePendingAnswered,
    bellSvg,
    gearSvg,
  }
}

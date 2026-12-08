// macOS-style right-edge Notification Center (`src/desktop/notification-center-drawer.js`).
//
// Aggregates:
//   1. Live AI permission approvals / questions (pinned at top & mirrored as floating bubbles);
//   2. Unread AI new-reply structured summaries (`state.aiReplyNotifications`, SQLite-backed),
//      grouped per workspace separately from permission history and auto-cleared when opened;
//   3. Resolved AI permission/question history (`state.aiInteractionHistory`, SQLite-backed),
//      grouped per workspace;
//   4. Bread-Toaster notifications (`state.toaster.notifications`), grouped per toaster.
//
// Includes an Apple-style inline Settings popover (`⚙`) controlling unopened-session
// reply popups, structured AI summarization (off = 60-char truncation), and per-source
// archiving switches (turning a source off stops recording new entries while keeping old ones).
//
// Layer 2 (desktop): zero module-level mutable state.

import { useNotifListMotion } from '../ui/notif-motion.js'
import { formatWaitingDuration, mergePendingInboxItems } from '../supervisor/workspace-supervisor-model.js'
import {
  DEFAULT_NOTIF_SETTINGS,
  NOTIF_CENTER_SEEN_KEY,
  PENDING_KIND_LABELS,
  countUnreadToasterNotifications,
  createNotificationCenterChrome,
  formatRelativeTime,
} from './notification-center-chrome.js'

export { NOTIF_CENTER_SEEN_KEY, countUnreadToasterNotifications, formatRelativeTime }

function stripMarkdownPreview(text) {
  return String(text || '')
    .replace(/```[\s\S]*?```/g, '[代码块]')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[#>*_`~]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Group Bread-Toaster notifications (`toaster:<id>`), unread AI new-reply
 * summaries (`ai-reply:<workspaceKey>`), and resolved AI interaction history
 * (`ai:<workspaceKey>`) into chronological macOS-style collapsible stacks.
 */
export function buildNotificationCenterGroups({ toasterNotifications, toasters, aiHistory, aiReplies } = {}) {
  const toasterById = new Map()
  for (const t of Array.isArray(toasters) ? toasters : []) {
    if (t && t.id) toasterById.set(String(t.id), t)
  }

  const groupMap = new Map()

  for (const notif of Array.isArray(toasterNotifications) ? toasterNotifications : []) {
    if (!notif || typeof notif !== 'object' || !notif.id) continue
    const tid = String(notif.toasterId || 'default')
    const groupKey = 'toaster:' + tid
    const toaster = toasterById.get(tid) || null
    const at = Number(notif.createdAt) || 0
    let group = groupMap.get(groupKey)
    if (!group) {
      group = {
        groupKey,
        stream: 'toaster',
        toasterId: tid,
        title: String((toaster && toaster.name) || notif.toasterName || '面包机'),
        icon: String((toaster && toaster.icon) || notif.toasterIcon || '🍞'),
        latestAt: at,
        items: [],
      }
      groupMap.set(groupKey, group)
    }
    group.items.push(notif)
    if (at > group.latestAt) group.latestAt = at
  }

  for (const reply of Array.isArray(aiReplies) ? aiReplies : []) {
    if (!reply || typeof reply !== 'object' || !reply.id) continue
    const wKey = String(reply.workspaceKey || reply.workspaceId || reply.workspaceTitle || 'unknown')
    const groupKey = 'ai-reply:' + wKey
    const at = Number(reply.createdAt) || 0
    let group = groupMap.get(groupKey)
    if (!group) {
      group = {
        groupKey,
        stream: 'ai-reply',
        workspaceKey: wKey,
        title: String(reply.workspaceTitle || 'AI 会话'),
        icon: '✦',
        latestAt: at,
        items: [],
      }
      groupMap.set(groupKey, group)
    }
    group.items.push(reply)
    if (at > group.latestAt) group.latestAt = at
  }

  for (const rec of Array.isArray(aiHistory) ? aiHistory : []) {
    if (!rec || typeof rec !== 'object' || !rec.id) continue
    const wKey = String(rec.workspaceKey || rec.workspaceId || rec.workspaceTitle || 'unknown')
    const groupKey = 'ai:' + wKey
    const at = Number(rec.resolvedAt || rec.createdAt) || 0
    let group = groupMap.get(groupKey)
    if (!group) {
      group = {
        groupKey,
        stream: 'ai',
        workspaceKey: wKey,
        title: String(rec.workspaceTitle || 'AI 会话'),
        icon: '✦',
        latestAt: at,
        items: [],
      }
      groupMap.set(groupKey, group)
    }
    group.items.push(rec)
    if (at > group.latestAt) group.latestAt = at
  }

  const groups = Array.from(groupMap.values())
  for (const group of groups) {
    group.items.sort((a, b) => {
      const ta = Number(a.resolvedAt || a.createdAt) || 0
      const tb = Number(b.resolvedAt || b.createdAt) || 0
      return tb - ta
    })
  }
  groups.sort((a, b) => b.latestAt - a.latestAt)
  return groups
}

function decisionClass(decision) {
  if (decision === 'allowed-once') return ' is-allow'
  if (decision === 'rejected') return ' is-reject'
  if (decision === 'answered') return ' is-answer'
  return ' is-resolved'
}

export function createNotificationCenterDrawer(deps = {}, sharedChrome = null) {
  const h = deps.h
  const React = deps.React
  const getState = typeof deps.getState === 'function' ? deps.getState : () => ({})
  const patch = typeof deps.patch === 'function' ? deps.patch : () => {}
  const rpc = typeof deps.rpc === 'function' ? deps.rpc : null
  const setTip = typeof deps.setTip === 'function' ? deps.setTip : () => {}
  const getMarkdownProvider = typeof deps.getMarkdownProvider === 'function' ? deps.getMarkdownProvider : null
  const onOpenFileLink = typeof deps.onOpenFileLink === 'function' ? deps.onOpenFileLink : null
  const toasterClient = deps.toasterClient || null
  const prismClient = deps.prismClient || null
  const aiInteractionHistory = deps.aiInteractionHistory || null
  const aiReplyNotifier = deps.aiReplyNotifier || null
  const onUpdateSettings = typeof deps.onUpdateSettings === 'function' ? deps.onUpdateSettings : null
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now()
  const chrome = sharedChrome || createNotificationCenterChrome(deps)
  const { closeNotificationCenter, jumpToAiSession, markSeenNow, renderPendingBody, bellSvg, gearSvg } = chrome

  function NotificationCenterDrawer(props) {
    const open = Boolean(props && props.open)
    const snapshot = (props && props.snapshot) || getState()
    const [hostPending, setHostPending] = React.useState([])
    const [expandedKeys, setExpandedKeys] = React.useState(() => [])
    const [settingsOpen, setSettingsOpen] = React.useState(false)
    const [liveClock, setLiveClock] = React.useState(() => now())
    const containerRef = React.useRef(null)
    const scrollRef = React.useRef(null)
    const pendingTransitionRef = React.useRef(null)
    const wasOpenRef = React.useRef(false)

    const prismProgress = snapshot.prismProgress || null
    const showMinimizedPrism = Boolean(
      prismProgress &&
      prismProgress.open &&
      prismProgress.minimized &&
      prismProgress.status !== 'done' &&
      prismProgress.stage !== 'done',
    )

    React.useEffect(() => {
      if (!open || !showMinimizedPrism) return undefined
      setLiveClock(now())
      const timer = setInterval(() => setLiveClock(now()), 1000)
      if (timer && typeof timer.unref === 'function') timer.unref()
      return () => clearInterval(timer)
    }, [open, showMinimizedPrism, prismProgress && prismProgress.startedAt])

    // Refresh Host pendingInbox & mark Bread-Toaster notifications seen when opening
    React.useEffect(() => {
      if (open && !wasOpenRef.current) {
        markSeenNow(now())
        if (rpc) {
          let cancelled = false
          rpc('pendingInbox', { budgetMs: 400 })
            .then((res) => {
              if (!cancelled && res && res.ok && Array.isArray(res.items)) {
                setHostPending(res.items)
              }
            })
            .catch(() => {})
          wasOpenRef.current = true
          return () => {
            cancelled = true
          }
        }
      }
      if (!open && wasOpenRef.current) {
        setSettingsOpen(false)
      }
      wasOpenRef.current = open
    }, [open])

    // Dismiss on Escape or clicking outside `.fm-nc-col` and `.fm-nc-topbar-btn`
    React.useEffect(() => {
      if (!open || typeof document === 'undefined') return
      const onKeyDown = (event) => {
        if (event && event.key === 'Escape') {
          if (settingsOpen) setSettingsOpen(false)
          else closeNotificationCenter()
        }
      }
      const onPointerDown = (event) => {
        const target = event && event.target
        if (!target || typeof target.closest !== 'function') return
        if (
          target.closest('.fm-nc-col') ||
          target.closest('.fm-nc-topbar-btn') ||
          target.closest('.fm-ai-lightbox-backdrop') ||
          target.closest('[role="dialog"]')
        ) {
          return
        }
        closeNotificationCenter()
      }
      document.addEventListener('keydown', onKeyDown)
      document.addEventListener('pointerdown', onPointerDown, true)
      return () => {
        document.removeEventListener('keydown', onKeyDown)
        document.removeEventListener('pointerdown', onPointerDown, true)
      }
    }, [open, settingsOpen])

    const pendingItems = Array.isArray(props && props.pendingItems)
      ? props.pendingItems
      : mergePendingInboxItems({
          nativeEntries: snapshot.globalNativePending || [],
          hostItems: hostPending,
          workspaces: snapshot.workspaces || [],
          sessions: snapshot.sessions || [],
          now: now(),
        })

    const tState = snapshot.toaster || {}
    const toasterNotifs = Array.isArray(tState.notifications) ? tState.notifications : []
    const toasters = Array.isArray(tState.toasters)
      ? tState.toasters
      : Array.isArray(tState.instances)
        ? tState.instances
        : []
    const aiHistory = Array.isArray(snapshot.aiInteractionHistory) ? snapshot.aiInteractionHistory : []
    const aiReplies = Array.isArray(snapshot.aiReplyNotifications) ? snapshot.aiReplyNotifications : []
    const gazetteNotices = Array.isArray(snapshot.gazetteNotices) ? snapshot.gazetteNotices : []
    const notifSettings = Object.assign({}, DEFAULT_NOTIF_SETTINGS, snapshot.notificationSettings || {})

    const groups = buildNotificationCenterGroups({
      toasterNotifications: toasterNotifs,
      toasters,
      aiHistory,
      aiReplies,
    })

    const hasClearableHistory = toasterNotifs.length + aiHistory.length + aiReplies.length + gazetteNotices.length > 0
    const expandedSet = new Set(expandedKeys)
    const mdProvider = getMarkdownProvider ? getMarkdownProvider() : null
    const nowMs = now()

    const stop = (event) => {
      if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
    }

    function updateSetting(key, value) {
      const nextPatch = { [key]: Boolean(value) }
      if (onUpdateSettings) {
        onUpdateSettings(nextPatch)
        return
      }
      const merged = Object.assign({}, notifSettings, nextPatch)
      patch({ notificationSettings: merged })
      if (rpc) rpc('notifSettingsSave', { settings: nextPatch }).catch(() => {})
    }

    function renderSwitchRow(key, label, hint, checked, disabled = false) {
      return h(
        'label',
        {
          key,
          className: 'fm-nc-setting-row' + (disabled ? ' is-disabled' : ''),
          'data-fm-nc-setting': key,
        },
        h(
          'div',
          { className: 'fm-nc-setting-copy' },
          h('span', { className: 'fm-nc-setting-label' }, label),
          hint ? h('span', { className: 'fm-nc-setting-hint' }, hint) : null,
        ),
        h(
          'button',
          {
            type: 'button',
            role: 'switch',
            'aria-checked': checked ? 'true' : 'false',
            'data-fm-nc-toggle-key': key,
            disabled,
            className: 'fm-nc-switch' + (checked ? ' is-on' : ''),
            onClick: (event) => {
              stop(event)
              if (!disabled) updateSetting(key, !checked)
            },
          },
          h('span', { className: 'fm-nc-switch-thumb', 'aria-hidden': 'true' }),
        ),
      )
    }

    function renderSettingsPanel() {
      return h(
        'div',
        {
          className: 'fm-nc-card fm-nc-settings-card',
          'data-fm-nc-settings-panel': '1',
        },
        h(
          'div',
          { className: 'fm-nc-settings-section' },
          renderSwitchRow(
            'replyPopupEnabled',
            '未打开会话新回复弹窗',
            '后台普通会话回复完成时弹出提醒',
            notifSettings.replyPopupEnabled,
          ),
          renderSwitchRow(
            'replySummaryEnabled',
            'AI 智能总结（最多 3 句）',
            '关闭时直接显示回复正文前 60 字；模型沿用总管配置',
            notifSettings.replySummaryEnabled,
            !notifSettings.replyPopupEnabled,
          ),
        ),
        h('div', { className: 'fm-nc-settings-sep' }),
        h(
          'div',
          { className: 'fm-nc-settings-section' },
          h(
            'div',
            { className: 'fm-nc-settings-subhead' },
            '通知中心收录来源',
            h('span', { className: 'fm-nc-settings-subnote' }, '关闭后仅停止收录新消息，旧记录保留'),
          ),
          renderSwitchRow('storeAiReplies', 'AI 新回复摘要', '超时自动收起后保留待回看', notifSettings.storeAiReplies),
          renderSwitchRow(
            'storeAiInteractions',
            'AI 审批 / 提问历史',
            '仅控制历史留存，待处理项始终显示',
            notifSettings.storeAiInteractions,
          ),
          renderSwitchRow(
            'storeToasterNotifications',
            '面包机通知',
            '关闭后仍弹实时浮窗，不写入抽屉',
            notifSettings.storeToasterNotifications,
          ),
        ),
      )
    }

    function expandGroup(groupKey) {
      pendingTransitionRef.current = { type: 'expand', groupKey }
      setExpandedKeys((prev) => (prev.includes(groupKey) ? prev : prev.concat([groupKey])))
    }

    function collapseGroup(groupKey) {
      pendingTransitionRef.current = { type: 'collapse', groupKey }
      setExpandedKeys((prev) => prev.filter((k) => k !== groupKey))
    }

    function dismissToasterNotif(notifId) {
      if (toasterClient && typeof toasterClient.handleOutputs === 'function') {
        toasterClient.handleOutputs({ op: 'deleteNotification', notificationId: notifId })
      }
    }

    function clearToasterGroup(toasterId) {
      if (toasterClient && typeof toasterClient.handleOutputs === 'function') {
        toasterClient.handleOutputs({ op: 'clearNotifications', toasterId })
      }
    }

    function dismissAiHistoryItem(id) {
      if (aiInteractionHistory && typeof aiInteractionHistory.removeItem === 'function') {
        aiInteractionHistory.removeItem(id)
      }
    }

    function clearAiGroup(workspaceKey) {
      if (aiInteractionHistory && typeof aiInteractionHistory.clearGroup === 'function') {
        aiInteractionHistory.clearGroup(workspaceKey)
      }
    }

    function dismissAiReplyItem(id) {
      if (aiReplyNotifier && typeof aiReplyNotifier.dismissReply === 'function') {
        aiReplyNotifier.dismissReply(id)
      } else {
        patch({ aiReplyNotifications: aiReplies.filter((r) => !r || r.id !== id) })
      }
    }

    function clearAiReplyGroup(workspaceKey) {
      if (aiReplyNotifier && typeof aiReplyNotifier.clearWorkspaceReplies === 'function') {
        aiReplyNotifier.clearWorkspaceReplies(workspaceKey)
      } else {
        patch({ aiReplyNotifications: aiReplies.filter((r) => !r || r.workspaceKey !== workspaceKey) })
      }
    }

    function clearGroupAll(group) {
      if (group.stream === 'toaster') clearToasterGroup(group.toasterId)
      else if (group.stream === 'ai-reply') clearAiReplyGroup(group.workspaceKey)
      else clearAiGroup(group.workspaceKey)
      setExpandedKeys((prev) => prev.filter((k) => k !== group.groupKey))
    }

    function dismissGazetteNotice(id) {
      patch({ gazetteNotices: gazetteNotices.filter((n) => !n || n.id !== id) })
    }

    function openGazetteNotice(item) {
      if (!item) return
      dismissGazetteNotice(item.id)
      closeNotificationCenter()
      if (item.path && prismClient && typeof prismClient.openFolderInLens === 'function') {
        prismClient.openFolderInLens(item.path, 'gazette').catch(() => {})
      }
    }

    function handleClearAll() {
      if (toasterNotifs.length > 0 && toasterClient && typeof toasterClient.handleOutputs === 'function') {
        toasterClient.handleOutputs({ op: 'clearNotifications' })
      }
      if (aiHistory.length > 0 && aiInteractionHistory && typeof aiInteractionHistory.clearAll === 'function') {
        aiInteractionHistory.clearAll()
      }
      if (aiReplies.length > 0) {
        if (aiReplyNotifier && typeof aiReplyNotifier.clearAllReplies === 'function') {
          aiReplyNotifier.clearAllReplies()
        } else {
          patch({ aiReplyNotifications: [] })
        }
      }
      if (gazetteNotices.length > 0) {
        patch({ gazetteNotices: [] })
      }
      setExpandedKeys([])
    }

    // Build flat keyed rows for smooth WAAPI enter / exit / symmetrical fold / FLIP
    const rows = []
    const motionKeys = []

    if (showMinimizedPrism) {
      const mKey = 'nc-prism-progress'
      const pct = Math.max(0, Math.min(100, Math.round(Number(prismProgress.percent) || 0)))
      const elapsedSec = prismProgress.startedAt
        ? Math.max(0, Math.floor((liveClock - Number(prismProgress.startedAt)) / 1000))
        : 0
      const stories = Array.isArray(prismProgress.storyStatuses) ? prismProgress.storyStatuses : []
      const doneStories = stories.filter((s) => s && s.status === 'done').length
      const canStop = Boolean(
        prismProgress.lensId === 'gazette' &&
        prismProgress.cancellable !== false &&
        prismClient &&
        typeof prismClient.cancelGazetteGenerate === 'function',
      )
      motionKeys.push(mKey)
      rows.push(
        h(
          'div',
          {
            key: mKey,
            className: 'fm-nc-card is-prism-live',
            'data-fm-motion-key': mKey,
            'data-fm-nc-prism-progress': '1',
          },
          h(
            'div',
            { className: 'fm-nc-prism-head' },
            h('span', { className: 'fm-nc-prism-spin', 'aria-hidden': 'true' }),
            h(
              'span',
              {
                className: 'fm-nc-prism-title',
                title: prismProgress.stageLabel || '正在后台采编专属报道…',
              },
              prismProgress.stageLabel || '正在后台采编专属报道…',
            ),
            h('span', { className: 'fm-nc-prism-pct' }, `${pct}%`),
          ),
          h(
            'div',
            {
              className: 'fm-nc-prism-track',
              role: 'progressbar',
              'aria-valuenow': pct,
              'aria-valuemin': 0,
              'aria-valuemax': 100,
            },
            h('div', { className: 'fm-nc-prism-fill', style: { width: `${pct}%` } }),
          ),
          h(
            'div',
            { className: 'fm-nc-prism-meta' },
            h(
              'span',
              { className: 'fm-nc-prism-action', title: prismProgress.activeAction || '' },
              stories.length > 0
                ? `已成稿 ${doneStories}/${stories.length} 篇 · ${prismProgress.activeAction || '并行采编中…'}`
                : prismProgress.activeAction || '正在后台处理中…',
            ),
            h('span', { className: 'fm-nc-time' }, `${elapsedSec}s`),
          ),
          stories.length > 0
            ? h(
                'div',
                { className: 'fm-nc-prism-stories' },
                stories.map((st, sIdx) => {
                  const stCls =
                    st && st.status === 'done' ? ' is-done' : st && st.status === 'error' ? ' is-err' : ' is-running'
                  const rNum = Number(st && st.round) || 0
                  const maxR = Number(st && st.maxRounds) || 0
                  const rTxt = rNum > 0 && st && st.status !== 'done' ? ` R${rNum}${maxR > 0 ? `/${maxR}` : ''}` : ''
                  const sPct =
                    st && (st.status === 'done' || st.stage === 'done')
                      ? 100
                      : Number.isFinite(Number(st && st.percent))
                        ? Math.max(8, Math.min(100, Math.round(Number(st.percent))))
                        : 25
                  const sTitle = (st && (st.headline || st.title)) || `稿件 ${sIdx + 1}`
                  return h(
                    'div',
                    {
                      key: (st && st.id) || `nc-st-${sIdx}`,
                      className: `fm-nc-prism-story${stCls}`,
                      'data-fm-nc-prism-story': (st && st.id) || String(sIdx),
                    },
                    h(
                      'div',
                      { className: 'fm-nc-prism-story-head' },
                      h('span', { className: 'fm-nc-prism-story-slot' }, (st && st.slotLabel) || `稿件 ${sIdx + 1}`),
                      h('span', { className: 'fm-nc-prism-story-title', title: sTitle }, sTitle),
                      h(
                        'span',
                        { className: `fm-nc-prism-story-role${stCls}` },
                        `${(st && st.roleLabel) || '采编中'}${rTxt}`,
                      ),
                    ),
                    h(
                      'div',
                      { className: 'fm-nc-prism-story-track' },
                      h('div', { className: `fm-nc-prism-story-fill${stCls}`, style: { width: `${sPct}%` } }),
                    ),
                    st && st.detail
                      ? h('div', { className: 'fm-nc-prism-story-detail', title: st.detail }, st.detail)
                      : null,
                  )
                }),
              )
            : null,
          h(
            'div',
            { className: 'fm-nc-prism-actions' },
            h(
              'button',
              {
                type: 'button',
                className: 'fm-nc-pill',
                'data-fm-nc-prism-restore': '1',
                onClick: (event) => {
                  stop(event)
                  if (prismClient && typeof prismClient.restoreProgress === 'function') {
                    prismClient.restoreProgress()
                  }
                  closeNotificationCenter()
                },
              },
              '↗ 悬浮显示',
            ),
            canStop
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: 'fm-nc-pill is-danger',
                    'data-fm-nc-prism-stop': '1',
                    disabled: Boolean(prismProgress.cancelling),
                    onClick: (event) => {
                      stop(event)
                      if (!prismProgress.cancelling && prismClient && prismClient.cancelGazetteGenerate) {
                        prismClient.cancelGazetteGenerate(prismProgress.winId, prismProgress.path)
                      }
                    },
                  },
                  prismProgress.cancelling ? '停止中…' : '⏹ 停止',
                )
              : null,
          ),
        ),
      )
    }

    for (const item of pendingItems) {
      const mKey = 'nc-pending:' + item.id
      motionKeys.push(mKey)
      rows.push(
        h(
          'div',
          {
            key: mKey,
            className: 'fm-nc-card is-ai-pending',
            'data-fm-motion-key': mKey,
            'data-fm-nc-pending': item.id,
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
            h('span', { className: 'fm-nc-wait' }, formatWaitingDuration(item.waitingMs)),
            h(
              'span',
              { className: 'fm-nc-kind-tag is-' + String(item.kind || 'question') },
              PENDING_KIND_LABELS[item.kind] || '交互',
            ),
          ),
          renderPendingBody(item),
        ),
      )
    }

    if ((showMinimizedPrism || pendingItems.length > 0) && (gazetteNotices.length > 0 || groups.length > 0)) {
      motionKeys.push('nc-divider')
      rows.push(
        h('div', {
          key: 'nc-divider',
          className: 'fm-nc-divider',
          'data-fm-motion-key': 'nc-divider',
          'data-fm-nc-divider': '1',
        }),
      )
    }

    for (const notice of gazetteNotices) {
      if (!notice || !notice.id) continue
      const mKey = 'nc-gazette:' + notice.id
      const timeText = formatRelativeTime(notice.createdAt, nowMs)
      motionKeys.push(mKey)
      rows.push(
        h(
          'div',
          {
            key: mKey,
            className: 'fm-nc-card is-gazette-notice is-clickable',
            'data-fm-motion-key': mKey,
            'data-fm-nc-gazette-notice': notice.id,
            onClick: () => openGazetteNotice(notice),
          },
          h(
            'div',
            { className: 'fm-nc-card-head' },
            h('span', { className: 'fm-nc-card-icon', 'aria-hidden': 'true' }, notice.icon || '🗞️'),
            h('span', { className: 'fm-nc-card-title', title: notice.label }, notice.label || '专属报道已发行'),
            h(
              'div',
              { className: 'fm-nc-right-slot' },
              timeText ? h('span', { className: 'fm-nc-time' }, timeText) : null,
              h(
                'button',
                {
                  type: 'button',
                  className: 'fm-nc-close',
                  'data-fm-nc-dismiss-gazette': notice.id,
                  title: '删除此条发行提醒',
                  'aria-label': '删除此条发行提醒',
                  onPointerDown: stop,
                  onClick: (event) => {
                    stop(event)
                    dismissGazetteNotice(notice.id)
                  },
                },
                '×',
              ),
            ),
          ),
          notice.detailText ? h('div', { className: 'fm-nc-gazette-detail' }, notice.detailText) : null,
          h(
            'div',
            { className: 'fm-nc-gazette-foot' },
            h('span', { className: 'fm-nc-gazette-hint' }, `${notice.actionHint || '点击阅读本期'} →`),
          ),
        ),
      )
    }

    function renderToasterCard(group, notif, idx) {
      const mKey = 'nc-card:toaster:' + notif.id
      const timeText = formatRelativeTime(notif.createdAt, nowMs)
      const levelClass = notif.level === 'error' ? ' is-error' : notif.level === 'warn' ? ' is-warn' : ''
      const outputs = Array.isArray(notif.outputs) ? notif.outputs.slice(0, 3) : []
      return {
        mKey,
        node: h(
          'div',
          {
            key: mKey,
            className: 'fm-nc-card is-toaster' + levelClass,
            'data-fm-motion-key': mKey,
            'data-fm-group-key': group.groupKey,
            'data-fm-group-idx': String(idx),
            'data-fm-nc-toaster-notif': notif.id,
          },
          h(
            'div',
            { className: 'fm-nc-card-head' },
            h('span', { className: 'fm-nc-card-icon', 'aria-hidden': 'true' }, group.icon || '🍞'),
            h('span', { className: 'fm-nc-card-title', title: notif.title || group.title }, notif.title || group.title),
            h(
              'div',
              { className: 'fm-nc-right-slot' },
              timeText ? h('span', { className: 'fm-nc-time' }, timeText) : null,
              h(
                'button',
                {
                  type: 'button',
                  className: 'fm-nc-close',
                  'data-fm-nc-dismiss': notif.id,
                  title: '删除此条通知',
                  'aria-label': '删除此条通知',
                  onPointerDown: stop,
                  onClick: (event) => {
                    stop(event)
                    dismissToasterNotif(notif.id)
                  },
                },
                '×',
              ),
            ),
          ),
          notif.body
            ? h(
                'div',
                { className: 'fm-nc-card-body fm-ai-md' },
                mdProvider && typeof mdProvider.renderMarkdown === 'function'
                  ? mdProvider.renderMarkdown(notif.body, {
                      sessionId: 'nc-toaster:' + group.toasterId,
                      messageId: notif.id,
                      blockIndex: 0,
                      cwd: notif.workspacePath || undefined,
                      onOpenFile: onOpenFileLink ? (filePath, line) => onOpenFileLink(filePath, line) : undefined,
                    })
                  : notif.body,
              )
            : null,
          outputs.length > 0
            ? h(
                'div',
                { className: 'fm-nc-outputs' },
                outputs.map((out) =>
                  h(
                    'button',
                    {
                      key: out.id || out.path,
                      type: 'button',
                      className: 'fm-nc-output-chip',
                      onClick: (event) => {
                        stop(event)
                        if (toasterClient && typeof toasterClient.previewOutput === 'function') {
                          toasterClient.previewOutput(out)
                        }
                      },
                    },
                    '📄 ' + (out.name || '产物'),
                  ),
                ),
              )
            : null,
        ),
      }
    }

    function renderAiReplyCard(group, reply, idx) {
      const mKey = 'nc-card:ai-reply:' + reply.id
      const timeText = formatRelativeTime(reply.createdAt, nowMs)
      const details = Array.isArray(reply.details) ? reply.details.filter(Boolean).slice(0, 2) : []
      const statusCls = reply.status === 'error' ? ' is-error' : reply.status === 'needs_input' ? ' is-warn' : ''
      return {
        mKey,
        node: h(
          'div',
          {
            key: mKey,
            className: 'fm-nc-card is-ai-reply is-clickable' + statusCls,
            'data-fm-motion-key': mKey,
            'data-fm-group-key': group.groupKey,
            'data-fm-group-idx': String(idx),
            'data-fm-nc-ai-reply': reply.id,
            onClick: () => jumpToAiSession(reply),
          },
          h(
            'div',
            { className: 'fm-nc-card-head' },
            h('span', { className: 'fm-nc-card-icon is-ai-reply', 'aria-hidden': 'true' }, '✦'),
            h(
              'span',
              { className: 'fm-nc-card-title', title: `${reply.workspaceTitle} · ${reply.sessionTitle}` },
              reply.sessionTitle || reply.workspaceTitle,
            ),
            h(
              'span',
              { className: 'fm-nc-reply-tag' },
              reply.status === 'needs_input' ? '待回复' : reply.status === 'error' ? '异常' : '新回复',
            ),
            h(
              'div',
              { className: 'fm-nc-right-slot' },
              timeText ? h('span', { className: 'fm-nc-time' }, timeText) : null,
              h(
                'button',
                {
                  type: 'button',
                  className: 'fm-nc-close',
                  'data-fm-nc-dismiss': reply.id,
                  title: '删除此条提醒',
                  'aria-label': '删除此条提醒',
                  onPointerDown: stop,
                  onClick: (event) => {
                    stop(event)
                    dismissAiReplyItem(reply.id)
                  },
                },
                '×',
              ),
            ),
          ),
          h(
            'div',
            { className: 'fm-nc-reply-body' },
            reply.headline ? h('div', { className: 'fm-nc-reply-headline' }, reply.headline) : null,
            details.map((line, lineIdx) => h('div', { key: 'l-' + lineIdx, className: 'fm-nc-reply-detail' }, line)),
          ),
          h('div', { className: 'fm-nc-reply-ws' }, reply.workspaceTitle),
        ),
      }
    }

    function renderAiHistoryCard(group, rec, idx) {
      const mKey = 'nc-card:ai:' + rec.id
      const timeText = formatRelativeTime(rec.resolvedAt || rec.createdAt, nowMs)
      return {
        mKey,
        node: h(
          'div',
          {
            key: mKey,
            className: 'fm-nc-card is-ai-history',
            'data-fm-motion-key': mKey,
            'data-fm-group-key': group.groupKey,
            'data-fm-group-idx': String(idx),
            'data-fm-nc-ai-history': rec.id,
          },
          h(
            'div',
            { className: 'fm-nc-card-head' },
            h('span', { className: 'fm-nc-card-icon is-ai', 'aria-hidden': 'true' }, '✦'),
            h(
              'button',
              {
                type: 'button',
                className: 'fm-nc-card-title is-link',
                title: `${rec.workspaceTitle} · ${rec.sessionTitle}（点击打开会话）`,
                onClick: () => jumpToAiSession(rec),
              },
              rec.title || PENDING_KIND_LABELS[rec.kind] || 'AI 交互',
            ),
            h(
              'div',
              { className: 'fm-nc-right-slot' },
              timeText ? h('span', { className: 'fm-nc-time' }, timeText) : null,
              h(
                'button',
                {
                  type: 'button',
                  className: 'fm-nc-close',
                  'data-fm-nc-dismiss': rec.id,
                  title: '删除此条记录',
                  'aria-label': '删除此条记录',
                  onPointerDown: stop,
                  onClick: (event) => {
                    stop(event)
                    dismissAiHistoryItem(rec.id)
                  },
                },
                '×',
              ),
            ),
          ),
          rec.detail ? h('div', { className: 'fm-nc-ai-detail' }, rec.detail) : null,
          h(
            'div',
            { className: 'fm-nc-ai-foot' },
            h('span', { className: 'fm-nc-decision' + decisionClass(rec.decision) }, rec.decisionSummary || '已处理'),
            rec.sessionTitle
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: 'fm-nc-session-chip',
                    title: '跳转到对应会话',
                    onClick: () => jumpToAiSession(rec),
                  },
                  `${rec.workspaceTitle} · ${rec.sessionTitle}`,
                )
              : null,
          ),
        ),
      }
    }

    for (const group of groups) {
      const count = group.items.length
      const isCollapsed = count >= 2 && !expandedSet.has(group.groupKey)

      if (isCollapsed) {
        const front = group.items[0]
        const mKey = 'nc-stack:' + group.groupKey
        const timeText = formatRelativeTime(front.resolvedAt || front.createdAt, nowMs)
        const frontTitle =
          group.stream === 'toaster'
            ? front.title || group.title
            : group.stream === 'ai-reply'
              ? `${group.title} · ${front.sessionTitle || '新回复'}`
              : `${group.title} · ${front.title || 'AI 交互'}`
        const previewText =
          group.stream === 'toaster'
            ? stripMarkdownPreview(front.body || '')
            : group.stream === 'ai-reply'
              ? [front.headline]
                  .concat(Array.isArray(front.details) ? front.details : [])
                  .filter(Boolean)
                  .join(' ')
              : `${front.decisionSummary || '已处理'}${front.detail ? ' · ' + front.detail : ''}`

        motionKeys.push(mKey)
        rows.push(
          h(
            'div',
            {
              key: mKey,
              className: 'fm-nc-stack-wrap' + (count >= 3 ? ' has-peek-2' : ''),
              'data-fm-motion-key': mKey,
              'data-fm-group-key': group.groupKey,
              'data-fm-group-idx': 'stack',
              'data-fm-nc-stack': group.groupKey,
              onClick: () => expandGroup(group.groupKey),
            },
            count >= 3 ? h('div', { className: 'fm-nc-stack-peek-2', 'aria-hidden': 'true' }) : null,
            h('div', { className: 'fm-nc-stack-peek-1', 'aria-hidden': 'true' }),
            h(
              'div',
              { className: 'fm-nc-card is-stack-front' },
              h(
                'div',
                { className: 'fm-nc-card-head' },
                h(
                  'span',
                  {
                    className:
                      'fm-nc-card-icon' +
                      (group.stream === 'ai-reply' ? ' is-ai-reply' : group.stream === 'ai' ? ' is-ai' : ''),
                    'aria-hidden': 'true',
                  },
                  group.icon,
                ),
                h('span', { className: 'fm-nc-card-title', title: frontTitle }, frontTitle),
                h(
                  'span',
                  {
                    className: 'fm-nc-count-pill',
                    'data-fm-nc-stack-count': String(count),
                  },
                  String(count),
                ),
                h(
                  'div',
                  { className: 'fm-nc-right-slot' },
                  timeText ? h('span', { className: 'fm-nc-time' }, timeText) : null,
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'fm-nc-close',
                      'data-fm-nc-clear-group': group.groupKey,
                      title: '清除整组通知',
                      'aria-label': '清除整组通知',
                      onPointerDown: stop,
                      onClick: (event) => {
                        stop(event)
                        clearGroupAll(group)
                      },
                    },
                    '×',
                  ),
                ),
              ),
              previewText ? h('div', { className: 'fm-nc-stack-preview' }, previewText) : null,
            ),
          ),
        )
        continue
      }

      if (count >= 2) {
        const hdrKey = 'nc-hdr:' + group.groupKey
        motionKeys.push(hdrKey)
        rows.push(
          h(
            'div',
            {
              key: hdrKey,
              className: 'fm-nc-group-hdr',
              'data-fm-motion-key': hdrKey,
              'data-fm-group-key': group.groupKey,
              'data-fm-group-idx': 'hdr',
              'data-fm-nc-group-hdr': group.groupKey,
            },
            h(
              'span',
              { className: 'fm-nc-group-title' },
              h('span', { className: 'fm-nc-group-icon', 'aria-hidden': 'true' }, group.icon),
              group.stream === 'ai-reply' ? `${group.title} · 新回复` : group.title,
            ),
            h(
              'div',
              { className: 'fm-nc-group-actions' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'fm-nc-pill',
                  'data-fm-nc-collapse': group.groupKey,
                  onClick: () => collapseGroup(group.groupKey),
                },
                '⌃ 收起',
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'fm-nc-pill is-icon',
                  'data-fm-nc-clear-group': group.groupKey,
                  title: '清除整组通知',
                  'aria-label': '清除整组通知',
                  onClick: () => clearGroupAll(group),
                },
                '×',
              ),
            ),
          ),
        )
      }

      group.items.forEach((item, idx) => {
        const rendered =
          group.stream === 'toaster'
            ? renderToasterCard(group, item, idx)
            : group.stream === 'ai-reply'
              ? renderAiReplyCard(group, item, idx)
              : renderAiHistoryCard(group, item, idx)
        motionKeys.push(rendered.mKey)
        rows.push(rendered.node)
      })
    }

    if (rows.length === 0) {
      motionKeys.push('nc-empty')
      rows.push(
        h(
          'div',
          {
            key: 'nc-empty',
            className: 'fm-nc-empty',
            'data-fm-motion-key': 'nc-empty',
            'data-fm-nc-empty': '1',
          },
          h('div', { className: 'fm-nc-empty-icon', 'aria-hidden': 'true' }, '🔕'),
          h('div', { className: 'fm-nc-empty-title' }, '暂无通知'),
          h(
            'div',
            { className: 'fm-nc-empty-note' },
            '汇总专属报道进度与发行通知、面包机通知、未读 AI 新回复与权限审批 / 提问',
          ),
        ),
      )
    }

    useNotifListMotion({
      React,
      containerRef: scrollRef,
      keys: motionKeys,
      enabled: open,
      getEnterSpec: (key, meta) => {
        const tr = pendingTransitionRef.current
        if (tr && tr.type === 'expand' && meta && meta.groupKey === tr.groupKey) {
          if (meta.groupIdx === 'hdr') return 'fade-in'
          if (meta.groupIdx === '0') return 'none'
          const idx = Number(meta.groupIdx)
          if (Number.isFinite(idx) && idx >= 1) {
            return { mode: 'cascade-down', delayMs: Math.min(idx - 1, 5) * 35 }
          }
        }
        if (tr && tr.type === 'collapse' && meta && meta.groupKey === tr.groupKey) {
          if (meta.groupIdx === 'stack') return 'none'
        }
        if (key === 'nc-divider' || key === 'nc-empty') return 'fade-in'
        return 'slide-left-nc'
      },
      getExitSpec: (key, meta, prevMap) => {
        const tr = pendingTransitionRef.current
        if (tr && tr.type === 'expand' && meta && meta.groupKey === tr.groupKey) {
          if (meta.groupIdx === 'stack') return 'instant'
        }
        if (tr && tr.type === 'collapse' && meta && meta.groupKey === tr.groupKey) {
          if (meta.groupIdx === 'hdr' || meta.groupIdx === '0') return 'instant'
          const idx = Number(meta.groupIdx)
          if (Number.isFinite(idx) && idx >= 1) {
            let anchorTop = null
            if (prevMap) {
              for (const snap of prevMap.values()) {
                if (snap && snap.meta && snap.meta.groupKey === tr.groupKey && snap.meta.groupIdx === '0') {
                  anchorTop = snap.top
                  break
                }
              }
            }
            return { mode: 'fold-up', targetTop: anchorTop, delayMs: Math.min(idx - 1, 5) * 25 }
          }
        }
        if (key === 'nc-divider' || key === 'nc-empty') return 'instant'
        return 'slide-right'
      },
    })

    const useLayout =
      React && typeof React.useLayoutEffect === 'function'
        ? React.useLayoutEffect
        : React && typeof React.useEffect === 'function'
          ? React.useEffect
          : null
    if (useLayout) {
      useLayout(() => {
        pendingTransitionRef.current = null
      })
    }

    return h(
      'aside',
      {
        ref: containerRef,
        className: 'fm-nc-col' + (open ? ' is-open' : ''),
        'data-fm-nc-drawer': '1',
        'data-fm-nc-open': open ? '1' : '0',
        'aria-hidden': open ? 'false' : 'true',
        onPointerDown: stop,
        onClick: stop,
      },
      h(
        'div',
        { className: 'fm-nc-head' },
        h('span', { className: 'fm-nc-title' }, '通知中心'),
        h(
          'div',
          { className: 'fm-nc-head-actions' },
          h(
            'button',
            {
              type: 'button',
              className: 'fm-nc-pill is-icon' + (settingsOpen ? ' is-active' : ''),
              'data-fm-nc-settings-btn': '1',
              'aria-expanded': settingsOpen ? 'true' : 'false',
              title: '通知设置',
              'aria-label': '通知设置',
              onClick: (event) => {
                stop(event)
                setSettingsOpen((prev) => !prev)
              },
            },
            gearSvg(),
          ),
          hasClearableHistory
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'fm-nc-pill fm-nc-clear-all',
                  'data-fm-nc-clear-all': '1',
                  onClick: handleClearAll,
                },
                '清除全部',
              )
            : null,
        ),
      ),
      settingsOpen ? renderSettingsPanel() : null,
      h(
        'div',
        {
          ref: scrollRef,
          className: 'fm-nc-scroll',
          'data-fm-nc-scroll': '1',
        },
        rows,
      ),
    )
  }

  return { NotificationCenterDrawer }
}

export function createNotificationCenterUi(deps = {}) {
  const chrome = createNotificationCenterChrome(deps)
  const { NotificationCenterDrawer } = createNotificationCenterDrawer(deps, chrome)
  return {
    NotificationCenterButton: chrome.NotificationCenterButton,
    FloatingPendingCard: chrome.FloatingPendingCard,
    NotificationCenterDrawer,
    openNotificationCenter: chrome.openNotificationCenter,
    closeNotificationCenter: chrome.closeNotificationCenter,
    toggleNotificationCenter: chrome.toggleNotificationCenter,
    snoozePendingItem: chrome.snoozePendingItem,
    readSeenAt: chrome.readSeenAt,
    markSeenNow: chrome.markSeenNow,
  }
}

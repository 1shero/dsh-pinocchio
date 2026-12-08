// Unified top-right live notification & task progress stack (`src/ui/file-op-toast.js`).
//
// Renders running file/workspace/session/prism tasks, floating AI approval/question
// bubbles, persistent alerts (e.g. balance reminders), structured AI reply summaries,
// settled task outcomes, and unified system/Bread-Toaster toasts inside a single
// `.fm-file-ops` vertical stack with WAAPI enter/exit/FLIP motion.
//
// Layer 1 (ui): zero dependencies on Layer 2/3 and zero module-level mutable state.

import { selectVisibleLiveItems } from './notification-center.js'
import { useNotifListMotion } from './notif-motion.js'

const HOVER_DWELL_MS = 300

/** Human-readable byte formatter for progress details. */
export function formatProgressBytes(bytes) {
  const n = Number(bytes)
  if (!Number.isFinite(n) || n <= 0) return '0 B'
  if (n < 1024) return Math.round(n) + ' B'
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB'
  if (n < 1024 * 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + ' MB'
  return (n / (1024 * 1024 * 1024)).toFixed(2) + ' GB'
}

/** Pure presentation model for one active file-operation or session-transfer job. */
export function fileOpProgressModel(job) {
  const src = job && typeof job === 'object' ? job : {}
  const status = String(src.status || 'running')
  const phase = String(src.phase || 'processing')
  const cancelling = status === 'cancelling' || status === 'rolling-back' || phase === 'rolling-back'
  const terminal =
    status === 'done' ||
    status === 'error' ||
    status === 'blocked' ||
    status === 'cancelled' ||
    status === 'info' ||
    status === 'warn'
  const label = String(src.label || '正在处理文件')
  const title = terminal ? label : label.endsWith('…') ? label : label + '…'

  const totalItems = Math.max(0, Number(src.totalItems) || 0)
  const completedItems = Math.max(0, Number(src.completedItems) || 0)
  const totalFiles = Math.max(0, Number(src.totalFiles) || 0)
  const completedFiles = Math.max(0, Number(src.completedFiles) || 0)
  const totalBytes = Math.max(0, Number(src.totalBytes) || 0)
  const completedBytes = Math.max(0, Number(src.completedBytes) || 0)
  const scanComplete = src.scanComplete !== false
  const repeatCount = Math.max(1, Number(src.repeatCount) || 1)

  let percent = null
  if (status === 'done') {
    percent = 100
  } else if (!cancelling && !terminal && phase !== 'scanning') {
    const itemRatio = totalItems > 0 ? Math.min(1, completedItems / totalItems) : 0
    if (totalBytes > 0 && scanComplete) {
      const byteRatio = Math.min(1, completedBytes / totalBytes)
      percent = Math.round(Math.max(byteRatio, itemRatio) * 100)
    } else if (totalFiles > 0 && scanComplete) {
      const fileRatio = Math.min(1, completedFiles / totalFiles)
      percent = Math.round(Math.max(fileRatio, itemRatio) * 100)
    } else if (totalItems > 1) {
      percent = Math.round(itemRatio * 100)
    } else if (completedItems >= totalItems && totalItems > 0) {
      percent = 100
    }
  }

  let detailText = ''
  if (typeof src.detailText === 'string' && src.detailText.trim()) {
    detailText = src.detailText.trim()
  } else if (cancelling) {
    detailText = '正在中断并撤销已完成的变更…'
  } else if (terminal) {
    detailText = String(
      src.error ||
        (status === 'done' ? '操作已完成' : status === 'cancelled' ? '已取消' : status === 'info' ? '' : '操作失败'),
    )
  } else if (phase === 'scanning') {
    detailText = totalItems > 0 ? '正在统计 ' + totalItems + ' 项…' : '正在统计文件…'
  } else {
    const parts = []
    if (totalFiles > 0 && scanComplete) {
      parts.push(Math.min(completedFiles, totalFiles) + ' / ' + totalFiles + ' 个文件')
    } else if (completedFiles > 0) {
      parts.push('已处理 ' + completedFiles + ' 个文件')
    } else if (totalItems > 0) {
      parts.push(Math.min(completedItems, totalItems) + ' / ' + totalItems + ' 项')
    }
    if (totalBytes > 0 && scanComplete) {
      parts.push(formatProgressBytes(Math.min(completedBytes, totalBytes)) + ' / ' + formatProgressBytes(totalBytes))
    } else if (completedBytes > 0) {
      parts.push('已处理 ' + formatProgressBytes(completedBytes))
    }
    detailText = parts.join(' · ') || '正在处理…'
  }

  const cancellable = src.cancellable === false ? false : !cancelling && !terminal && status === 'running'
  const dismissible = terminal || src.dismissible === true

  return {
    jobId: String(src.jobId || ''),
    title,
    status,
    phase,
    percent,
    detailText,
    currentName: String(src.currentName || ''),
    repeatCount,
    cancelling,
    terminal,
    cancellable,
    dismissible,
  }
}

function isInteractiveTarget(event) {
  const target = event && event.target
  if (!target || typeof target.closest !== 'function') return false
  return Boolean(target.closest('a, button, input, textarea, select'))
}

export function createFileOpOverlay(deps = {}) {
  const h = deps.h
  const React = deps.React || null
  const getMarkdownProvider = typeof deps.getMarkdownProvider === 'function' ? deps.getMarkdownProvider : null
  const onOpenFileLink = typeof deps.onOpenFileLink === 'function' ? deps.onOpenFileLink : null

  function FileOpOverlay(props) {
    const jobs = Array.isArray(props && props.jobs) ? props.jobs : []
    const toasts = Array.isArray(props && props.toasts) ? props.toasts : []
    const notifCenterOpen = Boolean(props && props.notifCenterOpen)
    const floatingPendingItems = Array.isArray(props && props.floatingPendingItems) ? props.floatingPendingItems : []
    const snoozedPendingKeys = Array.isArray(props && props.snoozedPendingKeys) ? props.snoozedPendingKeys : []
    const renderFloatingPending =
      typeof (props && props.renderFloatingPending) === 'function' ? props.renderFloatingPending : null
    const prismProgressNode = props && props.prismProgressNode ? props.prismProgressNode : null
    const onCancel = typeof (props && props.onCancel) === 'function' ? props.onCancel : null
    const onDismiss = typeof (props && props.onDismiss) === 'function' ? props.onDismiss : null
    const onActivate = typeof (props && props.onActivate) === 'function' ? props.onActivate : null
    const onHoverPause = typeof (props && props.onHoverPause) === 'function' ? props.onHoverPause : null
    const keepMounted = Boolean(props && props.keepMounted)

    const view = selectVisibleLiveItems({
      fileOps: jobs,
      toasts,
      pendingItems: floatingPendingItems,
      snoozedPendingKeys,
      notifCenterOpen,
    })

    const hasRunningOrPrism = Boolean(prismProgressNode) || view.runningJobs.length > 0
    const visiblePending = renderFloatingPending ? view.floatingPending : []
    const persistentNotices = Array.isArray(view.persistentNotices) ? view.persistentNotices : []
    const totalVisible =
      (prismProgressNode ? 1 : 0) +
      view.runningJobs.length +
      visiblePending.length +
      persistentNotices.length +
      view.nonRunning.length

    const containerRef = React && typeof React.useRef === 'function' ? React.useRef(null) : null
    const hoverTimersRef = React && typeof React.useRef === 'function' ? React.useRef(null) : null
    const hoverPausedRef = React && typeof React.useRef === 'function' ? React.useRef(null) : null
    const hoverCallbackRef = React && typeof React.useRef === 'function' ? React.useRef(onHoverPause) : null
    if (hoverCallbackRef) hoverCallbackRef.current = onHoverPause
    if (hoverTimersRef && !hoverTimersRef.current) hoverTimersRef.current = new Map()
    if (hoverPausedRef && !hoverPausedRef.current) hoverPausedRef.current = new Set()

    if (React && typeof React.useEffect === 'function') {
      React.useEffect(() => {
        return () => {
          if (hoverTimersRef && hoverTimersRef.current) {
            for (const tid of hoverTimersRef.current.values()) clearTimeout(tid)
            hoverTimersRef.current.clear()
          }
          if (hoverPausedRef && hoverPausedRef.current) {
            const cb = hoverCallbackRef && hoverCallbackRef.current
            if (typeof cb === 'function') {
              for (const uid of hoverPausedRef.current) cb(uid, false)
            }
            hoverPausedRef.current.clear()
          }
        }
      }, [])
    }

    const motionKeys = []
    if (prismProgressNode) motionKeys.push('__prism__')
    for (const job of view.runningJobs) motionKeys.push('job:' + String(job.jobId || ''))
    for (const item of visiblePending) motionKeys.push('ai:' + String(item.snoozeKey || item.id || ''))
    for (const job of persistentNotices) motionKeys.push('job:' + String(job.jobId || ''))
    for (const item of view.nonRunning) {
      motionKeys.push((item.kind === 'toast' ? 'toast:' : 'job:') + item.uid)
    }

    useNotifListMotion({
      React,
      containerRef,
      keys: motionKeys,
      getEnterSpec: () => 'slide-left-live',
      getExitSpec: () => 'slide-right',
      enabled: Boolean(containerRef),
    })

    if (totalVisible === 0 && !keepMounted) return null

    const stop = (event) => {
      if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
    }

    function bindHoverDwell(uid) {
      if (!onHoverPause || !hoverTimersRef || !hoverPausedRef) return {}
      const id = String(uid || '')
      return {
        onPointerEnter: () => {
          const timers = hoverTimersRef.current
          const paused = hoverPausedRef.current
          if (!timers || !paused || !id) return
          const prevTid = timers.get(id)
          if (prevTid) clearTimeout(prevTid)
          const tid = setTimeout(() => {
            timers.delete(id)
            paused.add(id)
            const cb = hoverCallbackRef && hoverCallbackRef.current
            if (typeof cb === 'function') cb(id, true)
          }, HOVER_DWELL_MS)
          if (tid && typeof tid.unref === 'function') tid.unref()
          timers.set(id, tid)
        },
        onPointerLeave: () => {
          const timers = hoverTimersRef.current
          const paused = hoverPausedRef.current
          if (!timers || !paused || !id) return
          const prevTid = timers.get(id)
          if (prevTid) {
            clearTimeout(prevTid)
            timers.delete(id)
          }
          if (paused.delete(id)) {
            const cb = hoverCallbackRef && hoverCallbackRef.current
            if (typeof cb === 'function') cb(id, false)
          }
        },
      }
    }

    function renderJobCard(job, isTimed) {
      const model = fileOpProgressModel(job)
      const hoverHandlers = isTimed ? bindHoverDwell(model.jobId) : {}
      const clickable = Boolean(job.clickable && onActivate)

      // Dedicated structured AI reply summary card (<= 3 sentences)
      if (job.structuredReply && typeof job.structuredReply === 'object') {
        const reply = job.structuredReply
        const replyStatus = String(reply.status || 'done')
        const details = Array.isArray(reply.details) ? reply.details.filter(Boolean).slice(0, 2) : []
        const wsTitle = String(reply.workspaceTitle || 'AI 会话')
        const sessTitle = String(reply.sessionTitle || '')
        const statusTone =
          replyStatus === 'error' ? ' is-error' : replyStatus === 'needs_input' ? ' is-blocked' : ' is-ai-reply'

        return h(
          'div',
          Object.assign(
            {
              key: 'job:' + model.jobId,
              className: 'fm-file-op-card is-ai-reply' + statusTone + (clickable ? ' is-clickable' : ''),
              'data-fm-motion-key': 'job:' + model.jobId,
              'data-fm-file-op-card': model.jobId,
              'data-fm-ai-reply-card': reply.sessionId || model.jobId,
              onClick: clickable
                ? (event) => {
                    if (isInteractiveTarget(event)) return
                    stop(event)
                    onActivate(model.jobId)
                  }
                : undefined,
            },
            hoverHandlers,
          ),
          h(
            'div',
            { className: 'fm-file-op-head' },
            h('span', { className: 'fm-file-op-icon is-ai-reply', 'aria-hidden': 'true' }, '✦'),
            h(
              'span',
              { className: 'fm-file-op-title', title: sessTitle ? `${wsTitle} · ${sessTitle}` : wsTitle },
              wsTitle,
              sessTitle ? h('span', { className: 'fm-nc-session-sep' }, ' · ' + sessTitle) : null,
            ),
            h(
              'span',
              { className: 'fm-file-op-pill' },
              replyStatus === 'needs_input' ? '待回复' : replyStatus === 'error' ? '异常' : '新回复',
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'fm-file-op-close',
                'data-fm-file-op-dismiss': model.jobId,
                title: '关闭并忽略此提示',
                'aria-label': '关闭并忽略此提示',
                onPointerDown: stop,
                onClick: (event) => {
                  stop(event)
                  if (onDismiss) onDismiss(model.jobId)
                },
              },
              '×',
            ),
          ),
          h(
            'div',
            { className: 'fm-file-op-reply-body' },
            reply.headline ? h('div', { className: 'fm-file-op-reply-headline' }, reply.headline) : null,
            details.map((line, idx) => h('div', { key: 'd-' + idx, className: 'fm-file-op-reply-detail' }, line)),
          ),
          clickable ? h('div', { className: 'fm-file-op-hint' }, '点击打开对应会话 →') : null,
        )
      }

      const indeterminate = !model.terminal && model.percent === null
      const statusClass = model.cancelling
        ? ' is-cancelling'
        : model.status === 'done'
          ? ' is-done'
          : model.status === 'error'
            ? ' is-error'
            : model.status === 'blocked' || model.status === 'cancelled' || model.status === 'warn'
              ? ' is-blocked'
              : model.status === 'info'
                ? ' is-info'
                : ''
      const customIcon = typeof job.icon === 'string' && job.icon.trim() ? job.icon.trim() : ''
      const leadIcon = customIcon
        ? h('span', { className: 'fm-file-op-emoji', 'aria-hidden': 'true' }, customIcon)
        : model.status === 'done'
          ? h('span', { className: 'fm-file-op-icon is-done', 'aria-hidden': 'true' }, '✓')
          : model.status === 'error'
            ? h('span', { className: 'fm-file-op-icon is-error', 'aria-hidden': 'true' }, '!')
            : model.status === 'blocked' || model.status === 'cancelled' || model.status === 'warn'
              ? h('span', { className: 'fm-file-op-icon is-blocked', 'aria-hidden': 'true' }, '!')
              : model.status === 'info'
                ? h('span', { className: 'fm-file-op-icon is-info', 'aria-hidden': 'true' }, 'i')
                : h('span', { className: 'fm-file-op-spin', 'aria-hidden': 'true' })

      return h(
        'div',
        Object.assign(
          {
            key: 'job:' + model.jobId,
            className: 'fm-file-op-card' + statusClass + (clickable ? ' is-clickable' : ''),
            'data-fm-motion-key': 'job:' + model.jobId,
            'data-fm-file-op-card': model.jobId,
            'data-fm-file-op-status': model.status,
            'data-fm-notice-kind': job.kind || undefined,
            onClick: clickable
              ? (event) => {
                  if (isInteractiveTarget(event)) return
                  stop(event)
                  onActivate(model.jobId)
                }
              : undefined,
          },
          hoverHandlers,
        ),
        h(
          'div',
          { className: 'fm-file-op-head' },
          leadIcon,
          h('span', { className: 'fm-file-op-title', title: model.title }, model.title),
          model.repeatCount > 1
            ? h(
                'span',
                { className: 'fm-file-op-repeat', 'data-fm-repeat-count': String(model.repeatCount) },
                '×' + model.repeatCount,
              )
            : null,
          !model.terminal && model.percent !== null
            ? h('span', { className: 'fm-file-op-pct' }, model.percent + '%')
            : null,
          model.terminal && model.dismissible
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'fm-file-op-close',
                  'data-fm-file-op-dismiss': model.jobId,
                  title: '关闭提示',
                  'aria-label': '关闭提示',
                  onPointerDown: stop,
                  onClick: (event) => {
                    stop(event)
                    if (onDismiss) onDismiss(model.jobId)
                  },
                },
                '×',
              )
            : !model.terminal && (model.cancellable || model.cancelling)
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: 'fm-file-op-cancel',
                    'data-fm-file-op-cancel': model.jobId,
                    disabled: !model.cancellable,
                    title: model.cancelling ? '正在取消并撤销变更' : '取消操作并撤销已完成的变更',
                    onPointerDown: stop,
                    onClick: (event) => {
                      stop(event)
                      if (model.cancellable && onCancel) onCancel(model.jobId)
                    },
                  },
                  model.cancelling ? '正在撤销…' : '取消',
                )
              : null,
        ),
        !model.terminal
          ? h(
              'div',
              { className: 'fm-file-op-track' },
              h('div', {
                className: 'fm-file-op-fill' + (indeterminate ? ' indeterminate' : ''),
                style: indeterminate ? undefined : { width: Math.max(2, Math.min(100, model.percent)) + '%' },
              }),
            )
          : job.countdownMs > 0
            ? h(
                'div',
                { className: 'fm-file-op-track fm-file-op-countdown', 'data-fm-countdown-ms': String(job.countdownMs) },
                h('div', {
                  className: 'fm-file-op-fill is-countdown',
                  style: { animationDuration: job.countdownMs + 'ms' },
                }),
              )
            : null,
        model.detailText || model.currentName
          ? h(
              'div',
              { className: 'fm-file-op-meta' },
              h('span', { className: 'fm-file-op-detail', title: model.detailText }, model.detailText),
              model.currentName
                ? h('span', { className: 'fm-file-op-name', title: model.currentName }, model.currentName)
                : null,
            )
          : null,
        Array.isArray(job.actions) && job.actions.length > 0
          ? h(
              'div',
              { className: 'fm-file-op-actions is-countdown-actions' },
              job.actions.map((act) =>
                h(
                  'button',
                  {
                    key: 'act:' + String(act.id || act.label),
                    type: 'button',
                    className: 'fm-file-op-action-btn' + (act.tone === 'cancel' ? ' is-cancel' : ''),
                    'data-fm-notice-action': String(act.id || 'action'),
                    onPointerDown: stop,
                    onClick: (event) => {
                      stop(event)
                      if (onDismiss) onDismiss(model.jobId)
                    },
                  },
                  h('span', null, act.label),
                  act.shortcutLabel ? h('span', { className: 'fm-kbd' }, act.shortcutLabel) : null,
                ),
              ),
            )
          : null,
        job.actionHref && job.actionLabel
          ? h(
              'div',
              { className: 'fm-file-op-actions' },
              h(
                'a',
                {
                  className: 'fm-file-op-action-link',
                  href: job.actionHref,
                  target: '_blank',
                  rel: 'noreferrer noopener',
                  'data-fm-notice-action': '1',
                  onPointerDown: stop,
                  onClick: stop,
                },
                job.actionLabel,
              ),
            )
          : null,
        clickable && job.actionHint ? h('div', { className: 'fm-file-op-hint' }, job.actionHint) : null,
      )
    }

    function renderToastCard(toast) {
      const id = String(toast.id || '')
      const level = String(toast.level || 'info')
      const isError = level === 'error'
      const isWarn = level === 'warn' || level === 'blocked'
      const isMd = Boolean(toast.markdown)
      const repeatCount = Math.max(1, Number(toast.repeatCount) || 1)
      const mdProvider = isMd && getMarkdownProvider ? getMarkdownProvider() : null
      const hoverHandlers = bindHoverDwell(id)
      const statusClass = isError ? ' is-error' : isWarn ? ' is-blocked' : isMd ? ' is-md' : ' is-info'
      const titleText = toast.title ? String(toast.title) : isMd ? '通知' : String(toast.text || '')
      const showPlainBody = !isMd && Boolean(toast.title) && Boolean(toast.text)
      const clickable = Boolean(toast.clickable || typeof toast.onClick === 'function')

      const leadIcon = isError
        ? h('span', { className: 'fm-file-op-icon is-error', 'aria-hidden': 'true' }, '!')
        : isWarn
          ? h('span', { className: 'fm-file-op-icon is-blocked', 'aria-hidden': 'true' }, '!')
          : isMd
            ? h('span', { className: 'fm-file-op-icon is-toaster', 'aria-hidden': 'true' }, '✦')
            : h('span', { className: 'fm-file-op-icon is-info', 'aria-hidden': 'true' }, 'i')

      return h(
        'div',
        Object.assign(
          {
            key: 'toast:' + id,
            className: 'fm-file-op-card fm-toast' + statusClass + (clickable ? ' is-clickable' : ''),
            'data-fm-motion-key': 'toast:' + id,
            'data-fm-toast-id': id,
            onClick: clickable
              ? (event) => {
                  if (isInteractiveTarget(event)) return
                  stop(event)
                  if (onActivate) onActivate(id)
                  else if (typeof toast.onClick === 'function') toast.onClick(id)
                }
              : undefined,
          },
          hoverHandlers,
        ),
        h(
          'div',
          { className: 'fm-file-op-head' },
          leadIcon,
          h('span', { className: 'fm-file-op-title', title: titleText }, titleText),
          repeatCount > 1
            ? h(
                'span',
                { className: 'fm-file-op-repeat', 'data-fm-repeat-count': String(repeatCount) },
                '×' + repeatCount,
              )
            : null,
          h(
            'button',
            {
              type: 'button',
              className: 'fm-file-op-close',
              'data-fm-toast-dismiss': id,
              'data-fm-file-op-dismiss': id,
              title: '关闭提示',
              'aria-label': '关闭提示',
              onPointerDown: stop,
              onClick: (event) => {
                stop(event)
                if (onDismiss) onDismiss(id)
              },
            },
            '×',
          ),
        ),
        isMd
          ? h(
              'div',
              { className: 'fm-toast-md fm-ai-md', 'data-fm-toast-md': '1' },
              mdProvider && typeof mdProvider.renderMarkdown === 'function'
                ? mdProvider.renderMarkdown(toast.text || '', {
                    sessionId: 'fm-toast',
                    messageId: id || 't',
                    blockIndex: 0,
                    onOpenFile: onOpenFileLink ? (filePath, line) => onOpenFileLink(filePath, line) : undefined,
                  })
                : String(toast.text || ''),
            )
          : showPlainBody
            ? h(
                'div',
                { className: 'fm-file-op-meta' },
                h(
                  'span',
                  { className: 'fm-file-op-detail', title: String(toast.text || '') },
                  String(toast.text || ''),
                ),
              )
            : null,
        clickable && toast.actionHint ? h('div', { className: 'fm-file-op-hint' }, toast.actionHint) : null,
      )
    }

    const children = []
    if (prismProgressNode) {
      children.push(
        h(
          'div',
          {
            key: '__prism__',
            className: 'fm-file-op-slot',
            'data-fm-motion-key': '__prism__',
          },
          prismProgressNode,
        ),
      )
    }
    for (const job of view.runningJobs) {
      children.push(renderJobCard(job, false))
    }
    for (const item of visiblePending) {
      const snoozeKey = String(item.snoozeKey || item.id || '')
      children.push(
        h(
          'div',
          {
            key: 'ai:' + snoozeKey,
            className: 'fm-file-op-slot',
            'data-fm-motion-key': 'ai:' + snoozeKey,
          },
          renderFloatingPending(item),
        ),
      )
    }
    for (const job of persistentNotices) {
      children.push(renderJobCard(job, false))
    }
    for (const item of view.nonRunning) {
      if (item.kind === 'toast') children.push(renderToastCard(item.toast))
      else children.push(renderJobCard(item.job, true))
    }

    const cls =
      'fm-file-ops' +
      (notifCenterOpen && hasRunningOrPrism ? ' is-shifted' : '') +
      (totalVisible === 0 ? ' is-empty' : '')

    return h(
      'div',
      {
        ref: containerRef || undefined,
        className: cls,
        'data-fm-file-ops': '1',
        role: 'status',
        'aria-live': 'polite',
        'aria-hidden': totalVisible === 0 ? 'true' : undefined,
        onPointerDown: stop,
        onClick: stop,
      },
      children,
    )
  }

  return { FileOpOverlay }
}

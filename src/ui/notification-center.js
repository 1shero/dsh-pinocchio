// Unified live notification & task progress coordinator (`src/ui/notification-center.js`).
//
// Layer 1 (ui): zero dependencies on Layer 2/3 and zero module-level mutable state.
//
// Responsibilities:
// - Single source of truth for `.fm-file-ops` task/notice lifecycle (upsertTask,
//   in-place settleTask, deduplicated/in-place-replaceable showNotice, persistent
//   notices, clickable cards, cancel & expire/manual-dismiss callbacks);
// - Unified timer engine shared by timed terminal `state.fileOps` cards AND `state.toasts`:
//     * Only the topmost visible TIMED floating card counts down; persistent notices
//       (autoDismissMs === 0) stay pinned without blocking timed cards beneath them;
//     * Hovering a timed card (>300ms via UI dwell) pauses its countdown cleanly and
//       grants a gentle 900ms minimum tail on pointer leave;
//     * Lazy 100ms interval auto-stops when zero timed cards remain (and calls `.unref()`).
// - Deterministic selector `selectVisibleLiveItems(...)` enforcing running-top pin,
//   floating AI pending placement, persistent notices, max-3 timed cap, and
//   Notification Center drawer-open avoidance.

const DEFAULT_DONE_MS = 2400
const DEFAULT_ERROR_MS = 4500
const DEFAULT_TOAST_MS = 2600
const DEFAULT_MD_TOAST_MS = 6500
const UNPAUSE_MIN_TAIL_MS = 900

function isTerminalStatus(status) {
  const s = String(status || 'running')
  return s === 'done' || s === 'error' || s === 'blocked' || s === 'cancelled' || s === 'info' || s === 'warn'
}

/**
 * Pure presentation selector for the unified top-right `.fm-file-ops` stack.
 *
 * Ordering:
 *   1. `runningJobs` (uncapped, stays visible even while Notification Center is open);
 *   2. `floatingPending` (AI approval/question bubbles, hidden while drawer is open);
 *   3. `persistentNotices` (persistent alerts e.g. balance `autoClose=false`, hidden while drawer is open);
 *   4. `nonRunning` (timed terminal fileOps + toasts, newest-first, capped at `maxNonRunning`,
 *      hidden while Notification Center is open).
 */
export function selectVisibleLiveItems({
  fileOps,
  toasts,
  pendingItems,
  snoozedPendingKeys,
  notifCenterOpen,
  maxNonRunning = 3,
} = {}) {
  const jobs = Array.isArray(fileOps) ? fileOps.filter((j) => j && j.visible === true) : []
  const toastList = Array.isArray(toasts) ? toasts.filter((t) => t && t.id) : []
  const pendingList = Array.isArray(pendingItems) ? pendingItems.filter(Boolean) : []
  const snoozedSet = new Set(Array.isArray(snoozedPendingKeys) ? snoozedPendingKeys.map(String) : [])
  const open = Boolean(notifCenterOpen)

  const runningJobs = []
  const persistentJobs = []
  const terminalJobs = []
  for (const job of jobs) {
    if (!isTerminalStatus(job.status)) runningJobs.push(job)
    else if (job.persistent === true) persistentJobs.push(job)
    else terminalJobs.push(job)
  }

  const floatingPending = open
    ? []
    : pendingList.filter((item) => {
        const key = String(item.snoozeKey || item.id || '')
        return key && !snoozedSet.has(key)
      })

  const persistentNotices = open ? [] : persistentJobs

  let nonRunning = []
  if (!open) {
    const merged = []
    for (const job of terminalJobs) {
      merged.push({
        uid: String(job.jobId || ''),
        kind: 'job',
        at: Number(job.updatedAt || job.createdAt) || 0,
        orderSeq: Number(job.orderSeq) || 0,
        job,
      })
    }
    for (const toast of toastList) {
      merged.push({
        uid: String(toast.id || ''),
        kind: 'toast',
        at: Number(toast.at) || 0,
        orderSeq: Number(toast.orderSeq) || 0,
        toast,
      })
    }
    merged.sort((a, b) => b.at - a.at || b.orderSeq - a.orderSeq)
    nonRunning = merged.slice(0, Math.max(0, Number(maxNonRunning) || 3))
  }

  return {
    runningJobs,
    floatingPending,
    persistentNotices,
    nonRunning,
    topTimedId: nonRunning.length > 0 ? nonRunning[0].uid : null,
  }
}

export function createNotificationCenter(deps = {}) {
  const getState = typeof deps.getState === 'function' ? deps.getState : () => ({})
  const patch = typeof deps.patch === 'function' ? deps.patch : () => {}
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now()
  const tickMs = Number.isFinite(Number(deps.tickMs)) && Number(deps.tickMs) >= 16 ? Number(deps.tickMs) : 100

  const timersMeta = new Map()
  const hoveredPausedIds = new Set()
  const cancelHandlers = new Map()
  const cardCallbacks = new Map() // uid -> { onClick, onExpire, onManualDismiss }
  let seq = 0
  let tickTimer = 0
  let lastTickAt = 0
  let disposed = false

  function nextSeq() {
    seq += 1
    return seq
  }

  function currentFileOps() {
    const st = getState()
    return st && Array.isArray(st.fileOps) ? st.fileOps : []
  }

  function currentToasts() {
    const st = getState()
    return st && Array.isArray(st.toasts) ? st.toasts : []
  }

  function defaultDurationFor(status, fallback) {
    if (Number.isFinite(Number(fallback)) && Number(fallback) > 0) return Number(fallback)
    const s = String(status || 'done')
    if (s === 'error' || s === 'blocked' || s === 'warn') return DEFAULT_ERROR_MS
    return DEFAULT_DONE_MS
  }

  function stopTickerIfIdle() {
    if (timersMeta.size > 0) return
    if (tickTimer) {
      clearInterval(tickTimer)
      tickTimer = 0
    }
  }

  function ensureTicker() {
    if (disposed || tickTimer || timersMeta.size === 0) return
    lastTickAt = now()
    tickTimer = setInterval(() => {
      tick()
    }, tickMs)
    if (tickTimer && typeof tickTimer.unref === 'function') tickTimer.unref()
  }

  function armTimer(uid, durationMs, kind) {
    const id = String(uid || '')
    if (!id) return
    if (!Number.isFinite(Number(durationMs)) || Number(durationMs) <= 0) {
      timersMeta.delete(id)
      stopTickerIfIdle()
      return
    }
    const ms = Math.floor(Number(durationMs))
    timersMeta.set(id, {
      kind: kind || 'job',
      durationMs: ms,
      remainingMs: ms,
    })
    ensureTicker()
  }

  function registerCancelHandler(jobId, fn) {
    const id = String(jobId || '')
    if (!id) return
    if (typeof fn === 'function') cancelHandlers.set(id, fn)
    else cancelHandlers.delete(id)
  }

  function registerCardCallbacks(uid, cbs) {
    const id = String(uid || '')
    if (!id) return
    const hasAny =
      cbs &&
      (typeof cbs.onClick === 'function' ||
        typeof cbs.onExpire === 'function' ||
        typeof cbs.onManualDismiss === 'function')
    if (hasAny) {
      cardCallbacks.set(id, {
        onClick: typeof cbs.onClick === 'function' ? cbs.onClick : null,
        onExpire: typeof cbs.onExpire === 'function' ? cbs.onExpire : null,
        onManualDismiss: typeof cbs.onManualDismiss === 'function' ? cbs.onManualDismiss : null,
      })
    } else {
      cardCallbacks.delete(id)
    }
  }

  function upsertTask(job, options = {}) {
    if (disposed || !job || !job.jobId) return ''
    const id = String(job.jobId)
    if (options && typeof options.onCancel === 'function') {
      cancelHandlers.set(id, options.onCancel)
    }
    const list = currentFileOps()
    const index = list.findIndex((item) => item && item.jobId === id)
    const ts = now()
    const terminal = isTerminalStatus(job.status)
    if (!terminal) {
      timersMeta.delete(id)
    }
    if (index < 0) {
      const entry = Object.assign(
        {
          createdAt: ts,
          updatedAt: ts,
          orderSeq: nextSeq(),
        },
        job,
        { jobId: id },
      )
      patch({ fileOps: list.concat([entry]) })
      return id
    }
    const existing = list[index]
    const merged = Object.assign({}, existing, job, {
      jobId: id,
      visible: job.visible === false ? false : Boolean(existing.visible || job.visible),
      createdAt: existing.createdAt || ts,
      updatedAt: ts,
      orderSeq: existing.orderSeq || nextSeq(),
    })
    const next = list.slice()
    next[index] = merged
    patch({ fileOps: next })
    return id
  }

  /**
   * Transition an active task card in-place to a terminal status (`done` /
   * `error` / `blocked` / `cancelled`) or insert a single terminal card if the
   * task completed before its progress card was shown.
   */
  function settleTask(jobId, spec = {}) {
    if (disposed) return ''
    const opts = spec && typeof spec === 'object' ? spec : {}
    const id = String(jobId || '') || 'fnt-' + now().toString(36) + '-' + nextSeq()
    cancelHandlers.delete(id)
    const status = String(opts.status || 'done')
    const ts = now()
    const list = currentFileOps()
    const index = list.findIndex((item) => item && item.jobId === id)
    const existing = index >= 0 ? list[index] : null
    const persistent = opts.persistent === true || opts.autoDismissMs === 0
    const merged = Object.assign({}, existing || {}, {
      jobId: id,
      kind: String(opts.kind || (existing && existing.kind) || 'fileOp'),
      label: String(opts.label || opts.title || (existing && existing.label) || '操作完成'),
      status,
      phase: 'done',
      detailText: String(opts.detailText !== undefined ? opts.detailText : opts.detail || ''),
      currentName: String(opts.currentName !== undefined ? opts.currentName : (existing && existing.currentName) || ''),
      error: opts.error || '',
      persistent,
      cancellable: false,
      dismissible: opts.dismissible !== false,
      visible: true,
      createdAt: (existing && existing.createdAt) || ts,
      updatedAt: ts,
      orderSeq: nextSeq(),
    })
    if (index < 0) {
      patch({ fileOps: list.concat([merged]) })
    } else {
      const next = list.slice()
      next[index] = merged
      patch({ fileOps: next })
    }
    const autoMs = persistent ? 0 : defaultDurationFor(status, opts.autoDismissMs)
    if (autoMs > 0) armTimer(id, autoMs, 'job')
    else {
      timersMeta.delete(id)
      stopTickerIfIdle()
    }
    return id
  }

  /**
   * Show a standalone terminal notice in `.fm-file-ops`.
   * - If `replaceKey` matches an active card, updates it in-place (keeping repeatCount=1);
   * - Otherwise deduplicates identical active notices in-place (incrementing `repeatCount`);
   * - Supports `persistent` (`autoDismissMs === 0`), clickable cards (`onClick`),
   *   action links (`actionHref` / `actionLabel`), structured AI replies (`structuredReply`),
   *   and `onExpire` / `onManualDismiss` lifecycle hooks.
   */
  function showNotice(options = {}) {
    if (disposed) return ''
    const opts = options && typeof options === 'object' ? options : {}
    const status = String(opts.status || 'done')
    const label = String(opts.label || opts.title || '通知')
    const detailText = String(opts.detailText !== undefined ? opts.detailText : opts.detail || '')
    const replaceKey = typeof opts.replaceKey === 'string' && opts.replaceKey ? opts.replaceKey : ''
    const dedupeKey = replaceKey || String(opts.dedupeKey || `${status}|${label}|${detailText}`)
    const persistent = opts.persistent === true || opts.autoDismissMs === 0
    const autoMs = persistent ? 0 : defaultDurationFor(status, opts.autoDismissMs)
    const ts = now()
    const list = currentFileOps()

    const existingIndex = replaceKey
      ? list.findIndex((item) => item && item.visible === true && item.replaceKey === replaceKey)
      : list.findIndex(
          (item) =>
            item &&
            item.visible === true &&
            isTerminalStatus(item.status) &&
            !item.replaceKey &&
            String(item.dedupeKey || `${item.status}|${item.label || ''}|${item.detailText || ''}`) === dedupeKey,
        )

    const richFields = {
      icon: typeof opts.icon === 'string' ? opts.icon : '',
      actionHref: typeof opts.actionHref === 'string' ? opts.actionHref : '',
      actionLabel: typeof opts.actionLabel === 'string' ? opts.actionLabel : '',
      actionHint: typeof opts.actionHint === 'string' ? opts.actionHint : '',
      clickable: typeof opts.onClick === 'function',
      structuredReply: opts.structuredReply && typeof opts.structuredReply === 'object' ? opts.structuredReply : null,
      actions: Array.isArray(opts.actions)
        ? opts.actions
            .filter((a) => a && typeof a === 'object' && a.label)
            .map((a) => ({
              id: String(a.id || 'action'),
              label: String(a.label || ''),
              shortcutLabel: typeof a.shortcutLabel === 'string' ? a.shortcutLabel : '',
              tone: typeof a.tone === 'string' ? a.tone : 'default',
            }))
        : [],
      shortcutKey: typeof opts.shortcutKey === 'string' ? opts.shortcutKey : '',
      countdownMs:
        Number.isFinite(Number(opts.countdownMs)) && Number(opts.countdownMs) > 0
          ? Math.floor(Number(opts.countdownMs))
          : 0,
      replaceKey,
      persistent,
    }

    if (existingIndex >= 0) {
      const prev = list[existingIndex]
      const jobId = String(prev.jobId)
      const next = list.slice()
      next[existingIndex] = Object.assign(
        {},
        prev,
        {
          kind: String(opts.kind || prev.kind || 'fileNotice'),
          label,
          status,
          phase: 'done',
          detailText,
          currentName: String(opts.currentName !== undefined ? opts.currentName : prev.currentName || ''),
          dedupeKey,
          repeatCount: replaceKey ? 1 : (Number(prev.repeatCount) || 1) + 1,
          dismissible: true,
          cancellable: false,
          visible: true,
          updatedAt: ts,
          orderSeq: nextSeq(),
        },
        richFields,
      )
      patch({ fileOps: next })
      registerCardCallbacks(jobId, opts)
      if (autoMs > 0) armTimer(jobId, autoMs, 'job')
      else {
        timersMeta.delete(jobId)
        stopTickerIfIdle()
      }
      return jobId
    }

    const prefix = String(opts.idPrefix || 'fnt')
    const jobId = `${prefix}-${ts.toString(36)}-${nextSeq()}`
    const entry = Object.assign(
      {
        jobId,
        kind: String(opts.kind || 'fileNotice'),
        label,
        status,
        phase: isTerminalStatus(status) ? 'done' : String(opts.phase || 'processing'),
        totalItems: Number(opts.totalItems) || 0,
        completedItems: Number(opts.completedItems) || 0,
        detailText,
        currentName: String(opts.currentName || ''),
        dedupeKey,
        repeatCount: 1,
        cancellable: opts.cancellable === true,
        dismissible: isTerminalStatus(status) || opts.dismissible === true,
        visible: true,
        createdAt: ts,
        updatedAt: ts,
        orderSeq: nextSeq(),
      },
      richFields,
    )
    patch({ fileOps: list.concat([entry]) })
    registerCardCallbacks(jobId, opts)
    if (isTerminalStatus(status) && autoMs > 0) armTimer(jobId, autoMs, 'job')
    return jobId
  }

  /** Register a store toast pushed via `setTip`/`pushToast` for unified topmost-only timing. */
  function trackToast(toast) {
    if (disposed || !toast || !toast.id) return
    const id = String(toast.id)
    if (typeof toast.onClick === 'function') {
      registerCardCallbacks(id, { onClick: toast.onClick })
    }
    const durationMs =
      Number.isFinite(Number(toast.durationMs)) && Number(toast.durationMs) >= 1000
        ? Number(toast.durationMs)
        : toast.markdown
          ? DEFAULT_MD_TOAST_MS
          : toast.level === 'error'
            ? DEFAULT_ERROR_MS
            : DEFAULT_TOAST_MS
    armTimer(id, durationMs, 'toast')
  }

  function dismiss(uid, reason = 'manual') {
    const id = String(uid || '')
    if (!id) return
    timersMeta.delete(id)
    hoveredPausedIds.delete(id)
    cancelHandlers.delete(id)
    const cbs = cardCallbacks.get(id) || null
    cardCallbacks.delete(id)

    const jobs = currentFileOps()
    if (jobs.some((item) => item && item.jobId === id)) {
      patch({ fileOps: jobs.filter((item) => !item || item.jobId !== id) })
    }
    const toasts = currentToasts()
    if (toasts.some((item) => item && item.id === id)) {
      patch({ toasts: toasts.filter((item) => !item || item.id !== id) })
    }
    stopTickerIfIdle()

    if (cbs) {
      try {
        if (reason === 'expire' && cbs.onExpire) cbs.onExpire(id)
        else if (reason === 'manual' && cbs.onManualDismiss) cbs.onManualDismiss(id)
      } catch {
        /* callback errors must not break dismissal */
      }
    }
  }

  function dismissByReplaceKey(replaceKey, reason = 'silent') {
    const key = String(replaceKey || '')
    if (!key) return
    const matches = currentFileOps().filter((item) => item && item.replaceKey === key)
    for (const item of matches) dismiss(item.jobId, reason)
  }

  function activate(uid) {
    const id = String(uid || '')
    if (!id) return
    const cbs = cardCallbacks.get(id) || null
    const toast = currentToasts().find((item) => item && item.id === id) || null
    const fn = (cbs && cbs.onClick) || (toast && typeof toast.onClick === 'function' ? toast.onClick : null)
    dismiss(id, 'click')
    if (typeof fn === 'function') {
      try {
        fn(id)
      } catch {
        /* click action errors are best-effort */
      }
    }
  }

  function cancel(jobId) {
    const id = String(jobId || '')
    if (!id) return null
    const handler = cancelHandlers.get(id)
    if (typeof handler === 'function') {
      return handler(id)
    }
    return null
  }

  function setCardHoverPaused(uid, paused) {
    const id = String(uid || '')
    if (!id) return
    if (paused) {
      hoveredPausedIds.add(id)
      return
    }
    const wasPaused = hoveredPausedIds.delete(id)
    if (wasPaused) {
      const meta = timersMeta.get(id)
      if (meta && meta.remainingMs < UNPAUSE_MIN_TAIL_MS) {
        meta.remainingMs = UNPAUSE_MIN_TAIL_MS
      }
    }
  }

  function tick(overrideDtMs) {
    if (disposed) return
    const t = now()
    const dt =
      Number.isFinite(Number(overrideDtMs)) && Number(overrideDtMs) >= 0
        ? Number(overrideDtMs)
        : Math.min(250, Math.max(0, lastTickAt ? t - lastTickAt : tickMs))
    lastTickAt = t

    const st = getState() || {}
    const liveIds = new Set()
    for (const j of currentFileOps()) if (j && j.jobId) liveIds.add(String(j.jobId))
    for (const toast of currentToasts()) if (toast && toast.id) liveIds.add(String(toast.id))
    for (const uid of Array.from(timersMeta.keys())) {
      if (!liveIds.has(uid)) {
        timersMeta.delete(uid)
        hoveredPausedIds.delete(uid)
        cardCallbacks.delete(uid)
      }
    }
    if (timersMeta.size === 0) {
      stopTickerIfIdle()
      return
    }

    const view = selectVisibleLiveItems({
      fileOps: st.fileOps,
      toasts: st.toasts,
      pendingItems: [],
      snoozedPendingKeys: [],
      notifCenterOpen: Boolean(st.notifCenterOpen),
    })

    const topId = view.topTimedId
    if (!topId) return
    if (hoveredPausedIds.has(topId)) return
    const meta = timersMeta.get(topId)
    if (!meta) return
    meta.remainingMs -= dt
    if (meta.remainingMs <= 0) {
      dismiss(topId, 'expire')
    }
  }

  function triggerShortcut(shortcutKey) {
    const key = String(shortcutKey || '')
      .trim()
      .toLowerCase()
    if (!key) return false
    const matches = currentFileOps()
      .filter(
        (item) =>
          item &&
          item.visible === true &&
          String(item.shortcutKey || '')
            .trim()
            .toLowerCase() === key,
      )
      .sort(
        (a, b) =>
          (Number(b.updatedAt || b.createdAt) || 0) - (Number(a.updatedAt || a.createdAt) || 0) ||
          (Number(b.orderSeq) || 0) - (Number(a.orderSeq) || 0),
      )
    if (matches.length === 0) return false
    dismiss(matches[0].jobId, 'manual')
    return true
  }

  function getTimerSnapshot(uid) {
    const meta = timersMeta.get(String(uid || ''))
    if (!meta) return null
    return {
      remainingMs: meta.remainingMs,
      durationMs: meta.durationMs,
      paused: hoveredPausedIds.has(String(uid || '')),
    }
  }

  function dispose() {
    disposed = true
    if (tickTimer) {
      clearInterval(tickTimer)
      tickTimer = 0
    }
    timersMeta.clear()
    hoveredPausedIds.clear()
    cancelHandlers.clear()
    cardCallbacks.clear()
  }

  return {
    upsertTask,
    settleTask,
    showNotice,
    trackToast,
    registerCancelHandler,
    cancel,
    activate,
    dismiss,
    dismissByReplaceKey,
    triggerShortcut,
    setCardHoverPaused,
    tick,
    getTimerSnapshot,
    dispose,
  }
}

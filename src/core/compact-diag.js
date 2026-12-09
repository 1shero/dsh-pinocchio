// Diagnostic probe for AI panel compact/original toggle black-screen investigation.
//
// Zero module-level mutable state: every buffer and listener belongs to the
// factory instance created by app.js and is torn down on `dispose()`.
//
// Persists synchronously to `localStorage` (`dsh-fm.compact-diag.v1`) on every
// compact-toggle milestone, anomaly, or error so breadcrumbs survive React
// crashes, blank viewports, and Electron renderer kills without needing a Host
// restart or debug-mode toggle.

const STORAGE_KEY = 'dsh-fm.compact-diag.v1'
const MAX_EVENTS = 140
const MAX_PERSIST_EVENTS = 70
const RECENT_TOGGLE_WINDOW_MS = 4500

function safeStr(value, maxLen = 240) {
  if (value == null) return ''
  try {
    return String(value).slice(0, maxLen)
  } catch {
    return ''
  }
}

function sanitizeValue(value, depth = 0) {
  if (value == null || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? Math.round(value * 100) / 100 : String(value)
  if (typeof value === 'string') return value.slice(0, 320)
  if (depth >= 3) return '[depth]'
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => sanitizeValue(item, depth + 1))
  }
  if (typeof value === 'object') {
    const out = {}
    const keys = Object.keys(value).slice(0, 28)
    for (let i = 0; i < keys.length; i += 1) {
      const k = keys[i]
      out[k] = sanitizeValue(value[k], depth + 1)
    }
    return out
  }
  return safeStr(value, 120)
}

function rectSummary(el) {
  if (!el || typeof el.getBoundingClientRect !== 'function') return null
  try {
    const r = el.getBoundingClientRect()
    return {
      l: Math.round(r.left),
      t: Math.round(r.top),
      w: Math.round(r.width),
      h: Math.round(r.height),
      b: Math.round(r.bottom),
    }
  } catch {
    return null
  }
}

function styleSummary(el) {
  if (!el || typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') return null
  try {
    const cs = window.getComputedStyle(el)
    return {
      display: cs.display,
      visibility: cs.visibility,
      opacity: cs.opacity,
      clipPath: cs.clipPath && cs.clipPath !== 'none' ? cs.clipPath : '',
      transform: cs.transform && cs.transform !== 'none' ? cs.transform.slice(0, 80) : '',
      bg: cs.backgroundColor || '',
    }
  } catch {
    return null
  }
}

function parseTopClipInsetPx(clipPath) {
  const m = /^inset\(\s*([0-9.]+)px/i.exec(String(clipPath || '').trim())
  return m ? Number(m[1]) || 0 : 0
}

export function createCompactDiagProbe(options = {}) {
  const rpc = typeof options.rpc === 'function' ? options.rpc : null
  const build = safeStr(options.build || '', 40)
  const now = typeof options.now === 'function' ? options.now : () => Date.now()

  const events = []
  let seq = 0
  let toggleSeq = 0
  let activeToggleId = 0
  let activeToggleStart = 0
  let lastError = null
  let lastSnapshot = null
  let lastAnomalies = []
  let listenersAttached = false
  let onWindowError = null
  let onWindowRejection = null
  let exposedApi = null

  function buildPayload(eventLimit = MAX_PERSIST_EVENTS) {
    return {
      version: 1,
      build,
      updatedAt: now(),
      activeToggleId,
      lastError,
      lastAnomalies,
      lastSnapshot,
      events: events.slice(-eventLimit),
    }
  }

  function persist() {
    if (typeof localStorage === 'undefined' || typeof localStorage.setItem !== 'function') return
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(buildPayload(MAX_PERSIST_EVENTS)))
    } catch {
      /* Storage quota or privacy mode must never break UI. */
    }
  }

  function readPersisted() {
    if (typeof localStorage === 'undefined' || typeof localStorage.getItem !== 'function') return null
    try {
      const raw = localStorage.getItem(STORAGE_KEY)
      return raw ? JSON.parse(raw) : null
    } catch {
      return null
    }
  }

  function sendReport(kind, detail) {
    if (!rpc) return
    try {
      Promise.resolve(
        rpc('report', {
          kind,
          urgent: true,
          build,
          t: now(),
          activeToggleId,
          detail: sanitizeValue(detail),
        }),
      ).catch(() => {})
    } catch {
      /* Reporting is best effort. */
    }
  }

  function isRecentToggle() {
    return activeToggleStart > 0 && now() - activeToggleStart <= RECENT_TOGGLE_WINDOW_MS
  }

  function mark(step, detail = null, opts = null) {
    seq += 1
    const ts = now()
    const dt = activeToggleStart > 0 ? ts - activeToggleStart : 0
    const entry = {
      seq,
      t: ts,
      dt,
      toggleId: activeToggleId,
      step: safeStr(step, 64),
      detail: detail != null ? sanitizeValue(detail) : undefined,
    }
    events.push(entry)
    if (events.length > MAX_EVENTS) events.splice(0, events.length - MAX_EVENTS)
    const shouldPersist = Boolean(
      (opts && opts.persist) || activeToggleId > 0 || /(error|anomaly|crash|toggle|boundary)/i.test(entry.step),
    )
    if (shouldPersist) persist()
    try {
      if (/(error|crash|boundary)/i.test(entry.step)) {
        console.error('[FM-COMPACT-DIAG]', entry.step, entry)
      } else if (/anomaly/i.test(entry.step)) {
        console.warn('[FM-COMPACT-DIAG]', entry.step, entry)
      }
    } catch {
      /* Console logging must never break UI. */
    }
    return entry
  }

  function startToggle(meta = {}) {
    toggleSeq += 1
    activeToggleId = toggleSeq
    activeToggleStart = now()
    return mark('toggle-start', meta, { persist: true })
  }

  function captureFlowSnapshot(flowEl, meta = {}) {
    if (typeof document === 'undefined') return null
    const rootEl = typeof document.querySelector === 'function' ? document.querySelector('.fm-root') : null
    const aiPanelEl =
      flowEl && typeof flowEl.closest === 'function'
        ? flowEl.closest('.fm-ai-panel')
        : typeof document.querySelector === 'function'
          ? document.querySelector('.fm-ai-panel')
          : null
    const flow =
      flowEl ||
      (aiPanelEl && typeof aiPanelEl.querySelector === 'function' ? aiPanelEl.querySelector('.fm-ai-flow') : null)
    const rootRect = rectSummary(rootEl)
    const rootStyle = styleSummary(rootEl)
    const panelRect = rectSummary(aiPanelEl)
    const panelStyle = styleSummary(aiPanelEl)
    const flowRect = rectSummary(flow)
    const flowStyle = styleSummary(flow)

    let vitemCount = 0
    let visibleVitemCount = 0
    let inViewportCount = 0
    let nonZeroVitemCount = 0
    if (flow && typeof flow.querySelectorAll === 'function') {
      const items = flow.querySelectorAll('.fm-ai-vitem[data-row-key]')
      vitemCount = items.length
      for (let i = 0; i < items.length; i += 1) {
        const it = items[i]
        if (!it || it.hidden) continue
        visibleVitemCount += 1
        const r = rectSummary(it)
        if (r && r.h > 0) {
          nonZeroVitemCount += 1
          if (flowRect && r.b > flowRect.t + 1 && r.t < flowRect.b - 1) {
            inViewportCount += 1
          }
        }
      }
    }

    let targetInfo = null
    const targetRowKey = safeStr(meta && meta.targetRowKey, 160)
    if (targetRowKey && flow && typeof flow.querySelector === 'function') {
      const escaped = targetRowKey.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
      const tEl = flow.querySelector(`.fm-ai-vitem[data-row-key="${escaped}"]`)
      if (tEl) {
        const tr = rectSummary(tEl)
        const ts = styleSummary(tEl)
        targetInfo = {
          found: true,
          hidden: Boolean(tEl.hidden),
          cls: safeStr(tEl.className || '', 120),
          rect: tr,
          relTop: tr && flowRect ? tr.t - flowRect.t : null,
          relBot: tr && flowRect ? tr.b - flowRect.t : null,
          opacity: ts ? ts.opacity : '',
          transform: ts ? ts.transform : '',
        }
      } else {
        targetInfo = { found: false }
      }
    }

    const shellEl = flow ? flow.parentElement : null
    const veilEl =
      shellEl && typeof shellEl.querySelector === 'function' ? shellEl.querySelector('.fm-phase-veil-layer') : null
    const stickyEl =
      shellEl && typeof shellEl.querySelector === 'function' ? shellEl.querySelector('.fm-phase-sticky-slot') : null
    const selBarPresent = Boolean(
      typeof document.querySelector === 'function' && document.querySelector('.fm-upstream-sel-bar'),
    )

    const flowClipInline = flow && flow.style ? safeStr(flow.style.clipPath || '', 80) : ''
    const flowClipComputed = flowStyle ? flowStyle.clipPath : ''
    const clipTopPx = parseTopClipInsetPx(flowClipInline || flowClipComputed)
    const rowCount = Number(meta && meta.rowCount) || 0
    const mountedStart = Number(meta && meta.mountedStart) || 0
    const mountedEnd = Number(meta && meta.mountedEnd) || 0
    const phase = safeStr(meta && meta.phase, 48)

    const snapshot = {
      t: now(),
      dt: activeToggleStart > 0 ? now() - activeToggleStart : 0,
      toggleId: activeToggleId,
      phase,
      appearance: rootEl && rootEl.getAttribute ? rootEl.getAttribute('data-fm-appearance') || '' : '',
      theme: rootEl && rootEl.getAttribute ? rootEl.getAttribute('data-fm-theme') || '' : '',
      reducedMotion: rootEl && rootEl.getAttribute ? rootEl.getAttribute('data-fm-reduced-motion') || '' : '',
      fmRoot: rootEl ? { connected: Boolean(rootEl.isConnected), rect: rootRect, style: rootStyle } : null,
      aiPanel: aiPanelEl ? { connected: Boolean(aiPanelEl.isConnected), rect: panelRect, style: panelStyle } : null,
      flow: flow
        ? {
            connected: Boolean(flow.isConnected),
            rect: flowRect,
            scrollTop: Math.round(Number(flow.scrollTop) || 0),
            scrollHeight: Math.round(Number(flow.scrollHeight) || 0),
            clientHeight: Math.round(Number(flow.clientHeight) || 0),
            clipInline: flowClipInline,
            clipComputed: flowClipComputed,
            opacity: flowStyle ? flowStyle.opacity : '',
            visibility: flowStyle ? flowStyle.visibility : '',
            display: flowStyle ? flowStyle.display : '',
            childCount: flow.childElementCount || 0,
            vitemCount,
            visibleVitemCount,
            nonZeroVitemCount,
            inViewportCount,
          }
        : null,
      target: targetInfo,
      veil: veilEl
        ? {
            childCount: veilEl.childElementCount || 0,
            firstClass: veilEl.firstElementChild ? safeStr(veilEl.firstElementChild.className || '', 100) : '',
            firstRect: veilEl.firstElementChild ? rectSummary(veilEl.firstElementChild) : null,
          }
        : null,
      sticky: stickyEl
        ? {
            display: stickyEl.style ? stickyEl.style.display || '' : '',
            childCount: stickyEl.childElementCount || 0,
          }
        : null,
      selBarPresent,
      meta: sanitizeValue(meta),
    }

    const anomalies = []
    if (!rootEl || !rootEl.isConnected || !rootRect || rootRect.w < 10 || rootRect.h < 10) {
      anomalies.push('root-missing-or-collapsed')
    }
    if (!aiPanelEl || !aiPanelEl.isConnected || !panelRect || panelRect.h < 10) {
      anomalies.push('ai-panel-missing-or-collapsed')
    }
    if (!flow || !flow.isConnected || !flowRect || flowRect.h < 10) {
      anomalies.push('flow-missing-or-collapsed')
    } else {
      if (snapshot.flow.opacity === '0' || snapshot.flow.visibility === 'hidden' || snapshot.flow.display === 'none') {
        anomalies.push('flow-hidden-or-zero-opacity')
      }
      if (clipTopPx > 0 && flowRect.h > 0 && clipTopPx >= flowRect.h - 12) {
        anomalies.push('flow-clipped-full')
      }
      if (rowCount > 0 && mountedEnd <= mountedStart) {
        anomalies.push('zero-mounted-rows')
      }
      if (rowCount > 0 && inViewportCount === 0) {
        anomalies.push('viewport-blank-in-flow')
      }
      if (snapshot.flow.scrollHeight > 0 && snapshot.flow.scrollTop > snapshot.flow.scrollHeight + 40) {
        anomalies.push('scroll-past-bottom')
      }
    }
    if (!phase.endsWith(':pre-commit') && targetRowKey && targetInfo && (!targetInfo.found || targetInfo.hidden)) {
      anomalies.push('target-missing-or-hidden')
    }
    if (phase.endsWith(':post-420ms') && snapshot.veil && snapshot.veil.childCount > 0) {
      anomalies.push('veil-stuck')
    }

    lastSnapshot = snapshot
    if (anomalies.length > 0) {
      lastAnomalies = anomalies.slice()
      mark('snapshot-anomaly:' + phase, { anomalies, snapshot }, { persist: true })
      sendReport('compact-diag-anomaly', {
        phase,
        anomalies,
        snapshot,
        recentEvents: events.slice(-24),
      })
    } else {
      mark('snapshot:' + phase, {
        scrollTop: snapshot.flow ? snapshot.flow.scrollTop : null,
        scrollH: snapshot.flow ? snapshot.flow.scrollHeight : null,
        clientH: snapshot.flow ? snapshot.flow.clientHeight : null,
        clip: snapshot.flow ? snapshot.flow.clipInline : '',
        vitems: `${inViewportCount}/${visibleVitemCount}/${vitemCount}`,
        mounted: `${mountedStart}..${mountedEnd}/${rowCount}`,
        veil: snapshot.veil ? snapshot.veil.childCount : 0,
        targetRelTop: targetInfo ? targetInfo.relTop : null,
      })
    }
    return { snapshot, anomalies }
  }

  function recordError(source, error, extra = {}) {
    const errObj = error && typeof error === 'object' ? error : null
    const domSnap = captureFlowSnapshot(null, { phase: 'error:' + safeStr(source, 40) })
    const rec = {
      t: now(),
      dt: activeToggleStart > 0 ? now() - activeToggleStart : 0,
      toggleId: activeToggleId,
      source: safeStr(source, 64),
      name: safeStr(errObj && errObj.name ? errObj.name : typeof error, 64),
      message: safeStr(errObj && errObj.message ? errObj.message : error, 600),
      stack: safeStr(errObj && errObj.stack ? errObj.stack : '', 2400),
      componentStack: safeStr(extra && extra.componentStack ? extra.componentStack : '', 2400),
      extra: sanitizeValue(extra),
      snapshot: domSnap ? domSnap.snapshot : null,
      recentEvents: events.slice(-25),
    }
    lastError = rec
    mark('error:' + rec.source, { name: rec.name, message: rec.message }, { persist: true })
    persist()
    sendReport('compact-diag-error', rec)
    return rec
  }

  function attachWindowListeners() {
    if (listenersAttached || typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
      return () => {}
    }
    listenersAttached = true
    onWindowError = (event) => {
      const err = (event && event.error) || new Error(safeStr(event && event.message, 300) || 'window error')
      recordError('window-error', err, {
        filename: safeStr(event && event.filename, 160),
        lineno: Number(event && event.lineno) || 0,
        colno: Number(event && event.colno) || 0,
        duringCompactToggle: isRecentToggle(),
      })
    }
    onWindowRejection = (event) => {
      const reason = event ? event.reason : 'unhandledrejection'
      recordError('unhandled-rejection', reason, {
        duringCompactToggle: isRecentToggle(),
      })
    }
    window.addEventListener('error', onWindowError, true)
    window.addEventListener('unhandledrejection', onWindowRejection)
    return detachWindowListeners
  }

  function detachWindowListeners() {
    if (!listenersAttached || typeof window === 'undefined' || typeof window.removeEventListener !== 'function') return
    listenersAttached = false
    if (onWindowError) window.removeEventListener('error', onWindowError, true)
    if (onWindowRejection) window.removeEventListener('unhandledrejection', onWindowRejection)
    onWindowError = null
    onWindowRejection = null
  }

  function dump() {
    try {
      return JSON.stringify(buildPayload(MAX_EVENTS), null, 2)
    } catch {
      return '{}'
    }
  }

  async function copyDump() {
    const text = dump()
    if (typeof options.copyText === 'function') {
      try {
        await options.copyText(text)
        return true
      } catch {
        /* fallback below */
      }
    }
    if (
      typeof navigator !== 'undefined' &&
      navigator.clipboard &&
      typeof navigator.clipboard.writeText === 'function'
    ) {
      try {
        await navigator.clipboard.writeText(text)
        return true
      } catch {
        return false
      }
    }
    return false
  }

  function clear() {
    events.length = 0
    lastError = null
    lastSnapshot = null
    lastAnomalies = []
    activeToggleId = 0
    activeToggleStart = 0
    if (typeof localStorage !== 'undefined' && typeof localStorage.removeItem === 'function') {
      try {
        localStorage.removeItem(STORAGE_KEY)
      } catch {
        /* ignore */
      }
    }
  }

  function exposeGlobal() {
    if (typeof window === 'undefined') return null
    exposedApi = {
      storageKey: STORAGE_KEY,
      get events() {
        return events.slice()
      },
      get lastError() {
        return lastError
      },
      get lastSnapshot() {
        return lastSnapshot
      },
      get lastAnomalies() {
        return lastAnomalies.slice()
      },
      dump,
      copy: copyDump,
      clear,
      readPersisted,
    }
    try {
      window.__FM_COMPACT_DIAG__ = exposedApi
    } catch {
      /* ignore read-only window */
    }
    return exposedApi
  }

  function dispose() {
    detachWindowListeners()
    if (typeof window !== 'undefined' && exposedApi && window.__FM_COMPACT_DIAG__ === exposedApi) {
      try {
        delete window.__FM_COMPACT_DIAG__
      } catch {
        /* ignore */
      }
    }
    exposedApi = null
  }

  return {
    storageKey: STORAGE_KEY,
    startToggle,
    mark,
    isRecentToggle,
    captureFlowSnapshot,
    recordError,
    attachWindowListeners,
    detachWindowListeners,
    exposeGlobal,
    dump,
    copy: copyDump,
    clear,
    readPersisted,
    dispose,
    getState: () => buildPayload(MAX_EVENTS),
  }
}

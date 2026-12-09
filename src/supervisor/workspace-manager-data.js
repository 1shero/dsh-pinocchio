/**
 * Batch data source for the M9.3 workspace supervisor.
 *
 * One instance per mounted manager. It owns the *manager-level* metrics store
 * described by the plan (§5.4): a Map of workspace metrics + a Map of card
 * payloads, refreshed with ONE `workspaceMetrics` and at most ONE
 * `workspaceCards` RPC per tick - never one RPC per workspace/card.
 *
 * Refresh strategy (plan §5.3): revision polling, because the M9.3 Host has no
 * cross-plugin push. Visible: 2s, hidden tab: 15s. A request always carries
 * `sinceRevision`; an `unchanged` answer keeps the previous lists.
 *
 * `workspaceCards` is scoped to the cards that are actually rendered (plus the
 * caller's overscan), so a 50+ workspace profile does not scan every directory.
 *
 * `workspaceSessions` is lazily fetched only for a workspace the user expanded
 * in List (never for all workspaces), cached per workspace + archive scope, and
 * never polled: session rows are a drill-down, not a second metrics loop.
 *
 * Failure rules: a failed metrics request keeps the last numbers and surfaces
 * an error; it never replaces data with zeros. The same is true for cards
 * (`filesReady:false` stays "pending", not "no files") and for sessions (the
 * expanded row shows an explicit error instead of "没有会话").
 *
 * `fixture` is the controlled `__FM_TEST__` seam: when set, RPCs are not sent
 * and the injected payload is published instead, while the same request log is
 * still recorded so tests can assert the archive/scope intent.
 */
import { MAX_CARDS, mergeCardMap, mergeMetricList } from './workspace-manager-model.js'

/** Visible tab poll interval (revision polling, no Host push in M9.3). */
export const WM_POLL_VISIBLE_MS = 2000
/** Hidden tab poll interval. */
export const WM_POLL_HIDDEN_MS = 15000
/** Files per card (Host default and the M9.3 contract). */
export const WM_CARD_FILE_LIMIT = 2
/** Upper bound of ids sent to one `workspaceCards` batch. */
export const WM_CARDS_SCOPE_LIMIT = 48
/** Do not block the panel while the Host warms session/file projections. */
export const WM_METRICS_BUDGET_MS = 1200

function finiteInt(value, fallback) {
  const number = Number(value)
  return Number.isFinite(number) ? Math.round(number) : fallback
}

function errorText(error) {
  const message = String((error && error.message) || error || '')
  return message.slice(0, 240) || '未知错误'
}

function sameIdList(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right)) return false
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false
  }
  return true
}

function metricPending(metrics) {
  const list = Array.isArray(metrics) ? metrics : []
  return list.some((entry) => {
    if (!entry || !entry.pending || typeof entry.pending !== 'object') return false
    return Object.keys(entry.pending).some((key) => {
      if (key === 'state') return false
      return Boolean(entry.pending[key])
    })
  })
}

/** Empty published state; exported for the smoke suite and the first render. */
export function emptyWorkspaceDataset(overrides) {
  const base = {
    status: 'idle',
    available: true,
    includeArchived: false,
    revision: 0,
    cardsRevision: 0,
    metrics: [],
    cards: {},
    // workspaceId -> { status: 'idle'|'loading'|'ready'|'error', sessions, revision, error }
    sessions: {},
    provider: 'latest-mtime',
    sessionsAvailable: true,
    sessionsError: null,
    error: null,
    cardsError: null,
    pending: false,
    updatedAt: 0,
    requests: 0,
  }
  return Object.assign(base, overrides || {})
}

export function createWorkspaceDatasetSource(deps) {
  const source = deps && typeof deps === 'object' ? deps : {}
  const rpc = typeof source.rpc === 'function' ? source.rpc : null
  const now = typeof source.now === 'function' ? source.now : () => Date.now()
  const onRequest = typeof source.onRequest === 'function' ? source.onRequest : () => {}

  const listeners = new Set()
  let available = source.available !== false
  let active = source.active !== false
  let includeArchived = source.includeArchived === true
  let wantsCards = source.wantsCards === true
  let fixture = source.fixture && typeof source.fixture === 'object' ? source.fixture : null
  let scopeIds = []
  let state = emptyWorkspaceDataset({ available, includeArchived })
  // A fixture injected before the first render must already be visible on it.
  if (fixture) applyFixture()
  let running = false
  let disposed = false
  let timer = 0
  let inflight = null
  let cardsInflight = false
  let visibilityBound = false

  function notify() {
    for (const listener of Array.from(listeners)) {
      try {
        listener(state)
      } catch (error) {
        /* A broken subscriber must not stop the poll loop. */
      }
    }
  }

  function publish(next) {
    state = Object.assign({}, state, next, { requests: state.requests + 1 })
    notify()
  }

  function record(action, payload) {
    try {
      onRequest({ action, payload, at: now() })
    } catch (error) {
      /* Diagnostics only. */
    }
  }

  function isHidden() {
    try {
      return typeof document !== 'undefined' && document.hidden === true
    } catch (error) {
      return false
    }
  }

  function isPaused() {
    return !active || isHidden()
  }

  /** Poll interval for the current tab visibility (`0` when paused). */
  function pollDelay() {
    return isPaused() ? 0 : WM_POLL_VISIBLE_MS
  }

  function cardsFromFixture() {
    const payload = fixture && fixture.cards
    if (!payload || typeof payload !== 'object') return {}
    return mergeCardMap({}, payload, MAX_CARDS)
  }

  /** Normalize one injected/live `workspaceSessions` payload for a workspace. */
  function sessionsEntry(payload, include, fallbackSessions) {
    if (payload && typeof payload === 'object' && payload.error) {
      return {
        status: 'error',
        sessions: [],
        revision: 0,
        includeArchived: include,
        error: String(payload.error),
      }
    }
    const list = Array.isArray(payload)
      ? payload
      : payload && Array.isArray(payload.sessions)
        ? payload.sessions
        : fallbackSessions
    return {
      status: 'ready',
      sessions: Array.isArray(list) ? list : [],
      revision: finiteInt(payload && payload.revision, 0),
      includeArchived: include,
      error: null,
    }
  }

  /** Injected session payloads (`fixture.sessions`, keyed by workspace id). */
  function fixtureSessions() {
    const raw = fixture && fixture.sessions
    if (!raw || typeof raw !== 'object') return null
    const out = {}
    for (const key of Object.keys(raw)) {
      if (!key) continue
      out[key] = sessionsEntry(raw[key], includeArchived, [])
    }
    return out
  }

  /** Publish the injected payload; keeps the request log for the assertions. */
  function applyFixture() {
    if (!fixture) return
    const metricsPayload = fixture.metrics && typeof fixture.metrics === 'object' ? fixture.metrics : {}
    const metrics = Array.isArray(metricsPayload.workspaces) ? metricsPayload.workspaces : []
    const metricsError = fixture.metricsError ? String(fixture.metricsError) : null
    const cardsError = fixture.cardsError ? String(fixture.cardsError) : null
    const cardsPayload = fixture.cards && typeof fixture.cards === 'object' ? fixture.cards : {}
    const injectedSessions = fixtureSessions()
    // Only refresh session entries that were already expanded/loaded: the first
    // expand must still perform the lazy `workspaceSessions` request.
    let sessions = state.sessions
    if (injectedSessions) {
      sessions = Object.assign({}, state.sessions)
      for (const key of Object.keys(injectedSessions)) {
        if (sessions[key]) sessions[key] = injectedSessions[key]
      }
    }
    publish({
      status: metricsError ? 'error' : 'ready',
      includeArchived,
      available: true,
      metrics,
      cards: cardsFromFixture(),
      sessions,
      provider: cardsPayload.provider ? String(cardsPayload.provider) : 'latest-mtime',
      revision: finiteInt(metricsPayload.revision, state.revision),
      cardsRevision: finiteInt(cardsPayload.revision, state.cardsRevision),
      sessionsAvailable: metricsPayload.sessionsAvailable !== false,
      sessionsError: metricsPayload.sessionsError ? String(metricsPayload.sessionsError) : null,
      error: metricsError,
      cardsError,
      pending: metricPending(metrics),
      updatedAt: now(),
    })
  }

  function setSessionsEntry(workspaceId, entry) {
    state = Object.assign({}, state, {
      sessions: Object.assign({}, state.sessions, { [workspaceId]: entry }),
    })
    notify()
  }

  const sessionsReqSeq = new Map()
  let refreshSeq = 0
  let refreshPending = false
  let cardsSeq = 0
  let cardsPending = false

  /**
   * Lazily load one workspace's session rows (List expand). Cached per
   * workspace + archive scope; repeated expands do not re-request. A fixture
   * injection records the same request and publishes `fixture.sessions[id]`.
   */
  async function loadSessions(workspaceId, options) {
    const id = workspaceId === undefined || workspaceId === null ? '' : String(workspaceId)
    if (!id) return null
    const force = Boolean(options && options.force === true)
    const requestedInclude = includeArchived
    const cached = state.sessions[id] || null
    if (!force && cached) {
      if (cached.status === 'loading' && cached.includeArchived === requestedInclude) return cached
      if ((cached.status === 'ready' || cached.status === 'error') && cached.includeArchived === requestedInclude)
        return cached
    }
    record('workspaceSessions', { workspaceId: id, includeArchived: requestedInclude })
    const reqSeq = (sessionsReqSeq.get(id) || 0) + 1
    sessionsReqSeq.set(id, reqSeq)
    if (fixture) {
      const raw = fixture.sessions && typeof fixture.sessions === 'object' ? fixture.sessions[id] : null
      const entry = sessionsEntry(raw, requestedInclude, [])
      setSessionsEntry(id, entry)
      return entry
    }
    if (!rpc || !available) {
      const entry = {
        status: 'error',
        sessions: [],
        revision: 0,
        includeArchived: requestedInclude,
        error: '当前 Host 不支持会话统计',
      }
      setSessionsEntry(id, entry)
      return entry
    }
    const silentRefresh = Boolean(
      force && cached && cached.status === 'ready' && cached.includeArchived === requestedInclude,
    )
    if (!silentRefresh) {
      setSessionsEntry(id, {
        status: 'loading',
        sessions: cached ? cached.sessions : [],
        revision: cached ? cached.revision : 0,
        includeArchived: requestedInclude,
        error: null,
      })
    }
    try {
      const response = await rpc('workspaceSessions', {
        workspaceId: id,
        includeArchived: requestedInclude,
        budgetMs: WM_METRICS_BUDGET_MS,
      })
      if (disposed || fixture) return state.sessions[id] || null
      if (sessionsReqSeq.get(id) !== reqSeq || includeArchived !== requestedInclude) {
        return state.sessions[id] || null
      }
      const entry = sessionsEntry(response, requestedInclude, [])
      setSessionsEntry(id, entry)
      return entry
    } catch (error) {
      if (disposed || fixture) return state.sessions[id] || null
      if (sessionsReqSeq.get(id) !== reqSeq || includeArchived !== requestedInclude) {
        return state.sessions[id] || null
      }
      if (silentRefresh && cached) return cached
      const entry = {
        status: 'error',
        sessions: [],
        revision: 0,
        includeArchived: requestedInclude,
        error: errorText(error),
      }
      setSessionsEntry(id, entry)
      return entry
    }
  }

  let cardsIncludeArchived = includeArchived

  /** One `workspaceCards` batch for the rendered ids. */
  async function loadCards() {
    if (disposed || fixture || !rpc || !available || !wantsCards) return
    if (cardsInflight) {
      cardsPending = true
      return
    }
    const ids = scopeIds.slice(0, WM_CARDS_SCOPE_LIMIT)
    if (ids.length === 0) return
    cardsInflight = true
    const reqSeq = (cardsSeq += 1)
    const requestedInclude = includeArchived
    const cardsMap = state.cards instanceof Map ? state.cards : null
    const missingRequestedCard = !cardsMap || ids.some((id) => !cardsMap.has(id))
    const sinceRevision = missingRequestedCard || requestedInclude !== cardsIncludeArchived ? 0 : state.cardsRevision
    record('workspaceCards', {
      ids,
      includeArchived: requestedInclude,
      limitFiles: WM_CARD_FILE_LIMIT,
      sinceRevision,
    })
    try {
      const response = await rpc('workspaceCards', {
        ids,
        includeArchived: requestedInclude,
        limitFiles: WM_CARD_FILE_LIMIT,
        sinceRevision,
      })
      const payload = response && typeof response === 'object' ? response : {}
      if (disposed || fixture) return
      if (reqSeq !== cardsSeq || includeArchived !== requestedInclude || !wantsCards) return
      cardsIncludeArchived = requestedInclude
      publish({
        cards: mergeCardMap(state.cards, payload, MAX_CARDS),
        cardsRevision: finiteInt(payload.revision, state.cardsRevision),
        provider: payload.provider ? String(payload.provider) : state.provider,
        cardsError: null,
      })
    } catch (error) {
      if (disposed || fixture) return
      if (reqSeq !== cardsSeq || includeArchived !== requestedInclude) return
      // Keep the previous cards: a failed file scan is "pending", not "empty".
      state = Object.assign({}, state, { cardsError: errorText(error) })
      notify()
    } finally {
      cardsInflight = false
      if (cardsPending && !disposed && wantsCards && available && !fixture) {
        cardsPending = false
        loadCards().catch(() => {})
      }
    }
  }

  /** One revision-poll tick: metrics, then the card batch for visible ids. */
  async function refresh() {
    if (disposed) return state
    if (fixture) {
      // Record the same intent the real RPC would carry (archive scope + ids).
      record('workspaceMetrics', {
        includeArchived,
        sinceRevision: state.revision,
      })
      if (wantsCards && scopeIds.length > 0) {
        record('workspaceCards', {
          ids: scopeIds.slice(0, WM_CARDS_SCOPE_LIMIT),
          includeArchived,
          limitFiles: WM_CARD_FILE_LIMIT,
          sinceRevision: state.cardsRevision,
        })
      }
      applyFixture()
      return state
    }
    if (!rpc || !available) {
      if (state.status !== 'unavailable') {
        state = Object.assign({}, state, {
          status: 'unavailable',
          available: false,
          error: null,
        })
        notify()
      }
      return state
    }
    if (inflight) {
      refreshPending = true
      return inflight
    }
    const reqSeq = (refreshSeq += 1)
    const requestedInclude = includeArchived
    record('workspaceMetrics', { includeArchived: requestedInclude, sinceRevision: state.revision })
    let shouldLoadCards = false
    inflight = (async () => {
      try {
        const response = await rpc('workspaceMetrics', {
          includeArchived: requestedInclude,
          sinceRevision: state.revision,
          budgetMs: WM_METRICS_BUDGET_MS,
        })
        const payload = response && typeof response === 'object' ? response : {}
        // A fixture injected while the request was in flight wins.
        if (disposed || fixture) return state
        if (reqSeq !== refreshSeq || includeArchived !== requestedInclude) return state
        const metrics = payload.unchanged === true ? state.metrics : mergeMetricList(state.metrics, payload)
        publish({
          status: 'ready',
          available: true,
          includeArchived: requestedInclude,
          metrics,
          revision: finiteInt(payload.revision, state.revision),
          sessionsAvailable: payload.sessionsAvailable !== false,
          sessionsError: payload.sessionsError ? String(payload.sessionsError) : null,
          error: null,
          pending: metricPending(metrics),
          updatedAt: now(),
        })
        shouldLoadCards = !refreshPending
      } catch (error) {
        if (disposed || fixture) return state
        if (reqSeq !== refreshSeq || includeArchived !== requestedInclude) return state
        // Keep the last known numbers; the banner explains the failure.
        state = Object.assign({}, state, { status: 'error', error: errorText(error) })
        notify()
      }
      return state
    })().finally(() => {
      inflight = null
    })
    await inflight
    // A fixture injected while the request was in flight wins; do not issue a
    // live cards request on top of it.
    if (disposed || fixture) return state
    if (refreshPending && !isPaused()) {
      refreshPending = false
      return refresh()
    }
    if (shouldLoadCards && wantsCards) await loadCards()
    return state
  }

  /* --------------------------------------------------------------- */
  /* timers                                                           */
  /* --------------------------------------------------------------- */

  function clearTimer() {
    if (timer) {
      clearTimeout(timer)
      timer = 0
    }
  }

  function schedule(delay) {
    if (!running || disposed || isPaused()) {
      clearTimer()
      return
    }
    clearTimer()
    timer = setTimeout(tick, Math.max(0, delay))
    if (timer && typeof timer.unref === 'function') timer.unref()
  }

  function tick() {
    timer = 0
    if (!running || disposed || isPaused()) return
    refresh()
      .catch(() => {})
      .finally(() => {
        if (running && !disposed && !isPaused()) schedule(pollDelay())
      })
  }

  function onVisibilityChange() {
    if (!running || disposed) return
    if (isPaused()) {
      clearTimer()
      return
    }
    // Returning to visible while active immediately fetches fresh numbers.
    schedule(0)
  }

  function bindVisibility() {
    if (visibilityBound) return
    try {
      if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        document.addEventListener('visibilitychange', onVisibilityChange)
        visibilityBound = true
      }
    } catch (error) {
      /* Visibility driving is best effort. */
    }
  }

  function unbindVisibility() {
    if (!visibilityBound) return
    visibilityBound = false
    try {
      document.removeEventListener('visibilitychange', onVisibilityChange)
    } catch (error) {
      /* already gone */
    }
  }

  function start() {
    if (running) return
    // A strict-mode/dev remount disposes then mounts again; restart the loop
    // instead of leaving a dead source behind.
    disposed = false
    running = true
    bindVisibility()
    // No DOM means no panel: Node smoke tests drive refresh() by hand instead
    // of leaving a live timer behind.
    if (typeof document === 'undefined') return
    tick()
  }

  function stop() {
    running = false
    if (timer) {
      clearTimeout(timer)
      timer = 0
    }
    unbindVisibility()
  }

  /* --------------------------------------------------------------- */
  /* public API                                                       */
  /* --------------------------------------------------------------- */

  function setFixture(next) {
    const value = next && typeof next === 'object' ? next : null
    if (value === fixture) return
    fixture = value
    if (fixture) applyFixture()
  }

  /**
   * Update the query knobs. `includeArchived` (archive toggle) and `available`
   * (old Host) trigger an immediate re-request instead of waiting for the tick.
   */
  function configure(next) {
    const options = next && typeof next === 'object' ? next : {}
    let changed = false
    if (typeof options.available === 'boolean' && options.available !== available) {
      available = options.available
      refreshSeq += 1
      cardsSeq += 1
      changed = true
    }
    let activeChanged = false
    if (typeof options.active === 'boolean' && options.active !== active) {
      active = options.active
      activeChanged = true
    }
    if (typeof options.includeArchived === 'boolean' && options.includeArchived !== includeArchived) {
      includeArchived = options.includeArchived
      refreshSeq += 1
      cardsSeq += 1
      if (!fixture) state = Object.assign({}, state, { revision: 0, cardsRevision: 0 })
      changed = true
    }
    if (typeof options.wantsCards === 'boolean' && options.wantsCards !== wantsCards) {
      wantsCards = options.wantsCards
      if (!wantsCards) cardsPending = false
    }
    if (activeChanged) {
      if (isPaused()) {
        clearTimer()
      } else if (running && !disposed) {
        schedule(0)
      }
    }
    if (changed && !isPaused()) {
      if (!fixture) state = Object.assign({}, state, { status: 'loading' })
      refresh().catch(() => {})
    }
  }

  /** Rendered/prefetch card ids; crossing a row boundary fetches one batch. */
  function setCardsScope(ids) {
    const next = (Array.isArray(ids) ? ids : [])
      .map((id) => String(id == null ? '' : id))
      .filter(Boolean)
      .filter((id, index, list) => list.indexOf(id) === index)
      .slice(0, WM_CARDS_SCOPE_LIMIT)
    if (sameIdList(next, scopeIds)) return
    scopeIds = next
    if (!wantsCards) return
    if (fixture) {
      // Mirror the real scope request so tests can assert the visible window.
      record('workspaceCards', {
        ids: next,
        includeArchived,
        limitFiles: WM_CARD_FILE_LIMIT,
        sinceRevision: state.cardsRevision,
      })
      applyFixture()
      return
    }
    loadCards().catch(() => {})
  }

  function subscribe(listener) {
    if (typeof listener !== 'function') return () => {}
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  }

  function dispose() {
    disposed = true
    stop()
    listeners.clear()
  }

  return {
    snapshot: () => state,
    subscribe,
    start,
    stop,
    dispose,
    refresh: () => refresh().catch(() => state),
    setFixture,
    configure,
    setCardsScope,
    loadSessions,
    pollDelay,
    isPaused,
  }
}

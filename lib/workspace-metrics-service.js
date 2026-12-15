/**
 * Host-side workspace metrics service (M9.3 backend).
 *
 * Responsibilities:
 * - read the real `sessionController.list` once per request;
 * - fill the summary-excluded projections (`sessionStats`, `turnOutline`) and
 *   the exact user-message edges from bounded `events` pages, caching each
 *   session detail and never re-reading unchanged data;
 * - read passive session state for live sessions only (pending/approval);
 * - keep one passive follow pump warm per running workspace Session and ship
 *   its folded assistant text/process rows as the optional `live` field;
 * - drive the bounded workspace file index and the pluggable card file provider;
 * - aggregate through the pure rules in `workspace-metrics.js`;
 * - advance a monotonic `revision` only when an observable field changed.
 *
 * Work is bounded on every axis: one `list` call, a small per-session warmup
 * batch, a 2–4 workspace file-scan concurrency, and a per-request time budget.
 * Missing data stays `null`; the service never estimates tokens or turn counts.
 */
import crypto from 'node:crypto'
import path from 'node:path'
import { buildSessionAddress } from './host-compat.js'
import {
  DEFAULT_CARD_FILE_LIMIT,
  MAX_CARD_FILE_LIMIT,
  MAX_PREVIEW_FILE_LIMIT,
  applyEventPage,
  applyProjections,
  applySessionState,
  buildSubagentCatalogMap,
  buildWorkspaceCards,
  buildWorkspacePreview,
  buildWorkspaceSessions,
  computeWorkspaceMetricsList,
  expandHiddenWithDescendants,
  groupSessionsByWorkspace,
  isSubagentSession,
  nextRevision,
  normalizeSessionSummary,
  scopeSessionRows,
  workspaceFingerprint,
} from './workspace-metrics.js'
import { createLatestMtimeFileProvider, createSemaphore, createWorkspaceFileIndex } from './workspace-file-index.js'
// Presentation-only live folding. The client's own `session/follow` may open
// after an attempt started and then receive neither the opening baseline nor
// the in-flight reasoning chunks; the Host keeps a shared follow pump warm and
// folds its frames with exactly the same pure helpers the card uses.
import { ASSISTANT_TEXT_MAX, eventAssistantText } from '../src/ai/assistant-text.js'
import {
  applyProcessEvent,
  applyStreamFrame,
  attemptAnswer,
  attemptHasContent,
  attemptProcessRows,
  classifyLiveFrame,
  emptyAttempt,
  parseCompactAttempt,
  replayAttemptRecords,
} from '../src/ai/process-rows.js'

const DEFAULT_SUMMARY_BUDGET_MS = 1200
const DEFAULT_CARDS_BUDGET_MS = 2000
const DEFAULT_PREVIEW_BUDGET_MS = 450
const FAST_PREVIEW_BUDGET_MS = 90
const DEFAULT_SUMMARY_FILE_WAIT_MS = 150
const DEFAULT_CARDS_FILE_WAIT_MS = 1000
const FAST_PREVIEW_FILE_WAIT_MS = 25
const DEFAULT_WARM_LIMIT = 160
const DEFAULT_BACKGROUND_WARM_LIMIT = 8
const DEFAULT_BACKGROUND_LATEST_LIMIT = 6
const DEFAULT_STATE_TTL_MS = 1000
const DEFAULT_LIST_TTL_MS = 300
const DEFAULT_CONCURRENCY = 1
const DEFAULT_INTERACTIVE_CONCURRENCY = 6
const MAX_INTERACTIVE_CONCURRENCY = 12
const PREVIEW_PRIORITY_PARENTS = 6
const PREVIEW_WIDE_SUBAGENTS = 12
const PREVIEW_BACKFILL_SUBAGENTS = 48
const MAX_BUDGET_MS = 10000
const DETAIL_CACHE_LIMIT = 6000
const DEFAULT_INITIAL_WARM_DELAY_MS = 15000
const DEFAULT_BACKGROUND_INTERVAL_MS = 30000

const DEFAULT_LIVE_PREVIEW_INTERVAL_MS = 1000
const LIVE_PREVIEW_MIN_INTERVAL_MS = 300
const DEFAULT_LIVE_PREVIEW_LIMIT = 8
const MAX_LIVE_PREVIEW_LIMIT = 32
const LIVE_PREVIEW_ERROR_MS = 60000
const LIVE_TEXT_MAX = 800
const LIVE_PROCESS_MAX = 3
const LIVE_LABEL_MAX = 120
const LIVE_DETAIL_MAX = 120
/** Carry a previous answer across an empty reconnect snapshot for this long. */
const LIVE_RESTORE_MAX_AGE_MS = 120000

const DETAIL_FIELDS = [
  'tokenUsage',
  'stats',
  'outline',
  'catalog',
  'firstUserAt',
  'latestUserText',
  'latestAssistantLine',
  'latestAssistantText',
  'latestAssistantAt',
  'latestAssistantSeq',
  'latestAssistantChars',
  'lastError',
  'state',
  'stateAt',
  'statsUnavailable',
  'tokenUnavailable',
  'firstUnavailable',
  'firstAttempts',
  'latestPageAsOf',
  'latestPageLoaded',
  'detailAsOfSeq',
  'title',
  'lastPromptAt',
]

function finite(value, fallback = 0) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function clampBudget(value, fallback) {
  const number = Number(value)
  if (!Number.isFinite(number) || number < 0) return fallback
  return Math.min(MAX_BUDGET_MS, Math.floor(number))
}

/** Live preview cadence: at most ~3 drains per second even if misconfigured. */
function clampLiveInterval(value) {
  const number = Number(value)
  if (!Number.isFinite(number) || number <= 0) return DEFAULT_LIVE_PREVIEW_INTERVAL_MS
  return Math.max(LIVE_PREVIEW_MIN_INTERVAL_MS, Math.floor(number))
}

/** Concurrent warm pumps; each one is a real Host follow, so the cap is hard. */
function clampLiveLimit(value) {
  const number = Number(value)
  if (!Number.isFinite(number) || number <= 0) return DEFAULT_LIVE_PREVIEW_LIMIT
  return Math.min(MAX_LIVE_PREVIEW_LIMIT, Math.max(1, Math.floor(number)))
}

function delay(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, Math.max(1, ms))
    if (timer.unref) timer.unref()
  })
}

function pendingFileStats(error = null) {
  return {
    ready: false,
    stale: false,
    fileCount: null,
    files: [],
    lastMtime: null,
    scannedAt: null,
    error,
  }
}

function normalizeFileStats(stats) {
  if (!stats || typeof stats !== 'object') return pendingFileStats()
  if (stats.ready === false) return pendingFileStats(stats.error || null)
  return {
    ready: true,
    stale: stats.stale === true,
    fileCount: Number.isFinite(stats.fileCount) ? stats.fileCount : null,
    files: Array.isArray(stats.files) ? stats.files : [],
    lastMtime: Number.isFinite(stats.lastMtime) ? stats.lastMtime : null,
    scannedAt: Number.isFinite(stats.scannedAt) ? stats.scannedAt : null,
    error: null,
  }
}

function normalizeArchivedIds(value) {
  if (value instanceof Set) return Array.from(value).filter((id) => typeof id === 'string' && id)
  if (Array.isArray(value)) return value.filter((id) => typeof id === 'string' && id)
  return []
}

function normalizeWorkspaceViews(value) {
  const views = []
  const seen = new Set()
  for (const workspace of Array.isArray(value) ? value : []) {
    if (!workspace || typeof workspace !== 'object' || typeof workspace.path !== 'string' || !workspace.path) continue
    const id = String(workspace.id || workspace.workspaceId || workspace.path)
    if (!id || seen.has(id)) continue
    seen.add(id)
    views.push({
      id,
      path: workspace.path,
      title: typeof workspace.title === 'string' ? workspace.title : '',
      updatedAt: workspace.updatedAt,
      sessionIds: Array.isArray(workspace.sessionIds) ? workspace.sessionIds.slice() : [],
    })
  }
  return views
}

/**
 * Mark the registry's direct Session members. A forked Session can carry a
 * parentSessionId while still being a first-class workspace Session; only the
 * registry membership tells the two apart.
 */
function markWorkspaceMembers(views, groups) {
  for (const view of views) {
    const members = new Set(Array.isArray(view.sessionIds) ? view.sessionIds : [])
    if (members.size === 0) continue
    for (const row of groups.get(view.id) || []) {
      if (members.has(row.sessionId)) row.workspaceMember = true
    }
  }
}

function detailFields(row) {
  const fields = {}
  for (const key of DETAIL_FIELDS) {
    if (key in row) fields[key] = row[key]
  }
  return fields
}

/** Cache/dedupe key of one Session's projection read. */
function projectionKey(row) {
  return `projections|${row.sessionId}|${finite(row.updatedAt)}|${row.asOfSeq ?? ''}|${row.detailAsOfSeq ?? ''}`
}

/**
 * Bounded first-user-message read for one row. The first user message is
 * normally among the opening events. A 50-event window is small and fork-safe;
 * a second, wider window defends against a long pre-prompt prefix.
 * `maxMessages` exceeds the window so pagination cannot cut the beginning away.
 * Without a known log end, read event 0 first instead of guessing a
 * `throughSeq` past the cursor.
 */
function firstEventRequest(row) {
  const ceiling = row.detailAsOfSeq ?? row.asOfSeq ?? null
  const attempts = Number.isFinite(row.firstAttempts) ? row.firstAttempts : 0
  const span = attempts === 0 ? 50 : 500
  const throughSeq = ceiling === null ? 0 : Math.min(span, ceiling)
  return {
    ceiling,
    attempts,
    span,
    throughSeq,
    key: `first|${row.sessionId}|${finite(row.updatedAt)}|${throughSeq}`,
  }
}

/** Whether this row still needs the projection-excluded completed figures. */
function needsProjection(row) {
  if (!row || row.blank === true) return false
  if (row.stats && row.tokenUsage) return false
  if (row.statsUnavailable && (row.tokenUsage || row.tokenUnavailable)) return false
  return true
}

/** Newest-first order shared by every warmup batch. */
function byUpdatedAtDesc(rows) {
  return rows.slice().sort((left, right) => finite(right.updatedAt) - finite(left.updatedAt))
}

/** `warmLimit` normalisation; a missing or negative limit means "no cut". */
function warmupLimit(value) {
  const number = Number(value)
  if (!Number.isFinite(number) || number < 0) return Number.POSITIVE_INFINITY
  return Math.floor(number)
}

function pinnedOrderMap(pinnedSessionIds) {
  const map = new Map()
  for (const raw of Array.isArray(pinnedSessionIds) ? pinnedSessionIds : []) {
    const id = typeof raw === 'string' ? raw.trim() : raw === null || raw === undefined ? '' : String(raw).trim()
    if (!id || map.has(id)) continue
    map.set(id, map.size)
  }
  return map
}

/**
 * Dual-lane priority runner: interactive (`high`) tasks always dequeue ahead of
 * background (`low`) tasks and can use up to `interactiveLimit` concurrent
 * slots while `low` tasks stay capped at `backgroundLimit`. Queued tasks owned
 * exclusively by a previous workspace preview can be cancelled without running.
 */
function createPriorityRunner(backgroundLimit, interactiveLimit) {
  const bgLimit = Math.max(1, Math.min(4, Math.floor(Number(backgroundLimit) || DEFAULT_CONCURRENCY)))
  const totalLimit = Math.max(
    bgLimit,
    Math.min(MAX_INTERACTIVE_CONCURRENCY, Math.floor(Number(interactiveLimit) || DEFAULT_INTERACTIVE_CONCURRENCY)),
  )
  let activeTotal = 0
  let activeLow = 0
  const highQueue = []
  const lowQueue = []

  function startJob(job, isLow) {
    job.started = true
    activeTotal += 1
    if (isLow) activeLow += 1
    Promise.resolve()
      .then(job.task)
      .then(job.resolve, job.reject)
      .finally(() => {
        activeTotal -= 1
        if (isLow) activeLow -= 1
        pump()
      })
  }

  function pump() {
    while (activeTotal < totalLimit) {
      if (highQueue.length > 0) {
        const job = highQueue.shift()
        if (job && !job.cancelled) startJob(job, false)
        continue
      }
      if (lowQueue.length > 0 && activeLow < bgLimit) {
        const job = lowQueue.shift()
        if (job && !job.cancelled) startJob(job, true)
        continue
      }
      break
    }
  }

  function enqueue(key, task, options = {}) {
    const priority = options.priority === 'high' ? 'high' : 'low'
    const previewWorkspaceId =
      typeof options.previewWorkspaceId === 'string' && options.previewWorkspaceId ? options.previewWorkspaceId : null
    let resolveFn
    let rejectFn
    const promise = new Promise((resolve, reject) => {
      resolveFn = resolve
      rejectFn = reject
    })
    const job = {
      key,
      task,
      priority,
      previewWorkspaceId,
      resolve: resolveFn,
      reject: rejectFn,
      started: false,
      cancelled: false,
    }
    if (priority === 'high') highQueue.push(job)
    else lowQueue.push(job)
    pump()
    return { promise, job }
  }

  function promote(job, options = {}) {
    if (!job || job.started || job.cancelled) return
    const nextPreviewWs =
      typeof options.previewWorkspaceId === 'string' && options.previewWorkspaceId ? options.previewWorkspaceId : null
    if (!nextPreviewWs) job.previewWorkspaceId = null
    if (options.priority === 'high' && job.priority !== 'high') {
      const idx = lowQueue.indexOf(job)
      if (idx >= 0) lowQueue.splice(idx, 1)
      job.priority = 'high'
      highQueue.push(job)
      pump()
    }
  }

  function cancelQueuedPreviewTasks(keepWorkspaceId, onCancel) {
    const keep = typeof keepWorkspaceId === 'string' ? keepWorkspaceId : ''
    const drainQueue = (queue) => {
      for (let i = queue.length - 1; i >= 0; i -= 1) {
        const job = queue[i]
        if (!job || job.started || job.cancelled) continue
        if (!job.previewWorkspaceId || job.previewWorkspaceId === keep) continue
        queue.splice(i, 1)
        job.cancelled = true
        if (typeof onCancel === 'function') onCancel(job.key)
        job.resolve(null)
      }
    }
    drainQueue(lowQueue)
    drainQueue(highQueue)
  }

  return { enqueue, promote, cancelQueuedPreviewTasks }
}

/**
 * Split one response's Session rows into the three bounded warmup batches.
 *
 * Pure: the only outside input is `isInflight`, the caller's view of the shared
 * task map, so two overlapping responses never duplicate the same Host read.
 * The batch summary warms ordinary Sessions only; the lazy `sessions` preview
 * also warms child Sessions (`includeSubagents: true`) because it groups them
 * under the parent. Live state is wanted for every in-scope Session whatever
 * its kind, and is not cut by `warmLimit`: it is one cheap read per live
 * Session, and those markers should not wait behind the historical backfill.
 *
 * @param {object[]} rows - in-scope session rows in any order.
 * @param {{includeSubagents?:boolean, warmLimit?:number, isInflight?:(key:string)=>boolean}} [options]
 * @returns {{stateRows:object[], projectionRows:object[], firstEventRows:object[]}}
 */
export function planSessionWarmup(rows, options = {}) {
  const settings = options && typeof options === 'object' ? options : {}
  const list = Array.isArray(rows) ? rows.filter(Boolean) : []
  const includeSubagents = settings.includeSubagents === true
  const isInflight = typeof settings.isInflight === 'function' ? settings.isInflight : () => false
  const limit = warmupLimit(settings.warmLimit)
  const stateRows = list.filter((row) => row.running || row.agentAvailable)
  const warmupRows = includeSubagents ? list : list.filter((row) => !isSubagentSession(row))
  const projectionRows = byUpdatedAtDesc(
    warmupRows.filter((row) => needsProjection(row) && !isInflight(projectionKey(row))),
  ).slice(0, limit)
  const firstEventRows = byUpdatedAtDesc(
    warmupRows.filter(
      (row) =>
        row.lastPromptAt !== null &&
        row.lastPromptAt !== undefined &&
        row.firstUserAt === null &&
        !row.firstUnavailable &&
        !isInflight(firstEventRequest(row).key),
    ),
  ).slice(0, limit)
  return { stateRows, projectionRows, firstEventRows }
}

/**
 * Create the workspace metrics service.
 *
 * @param {object} [deps]
 * @param {() => object|null} [deps.sessionController] - returns the live service.
 * @param {() => object[]} [deps.workspaceViews] - current registry/pump views.
 * @param {() => Iterable<string>|string[]} [deps.archivedSessionIds]
 * @param {() => Promise<void>} [deps.ensureWorkspaces] - pump baseline wait.
 * @param {object} [deps.fileIndex]
 * @param {{id:string, getFiles:Function}} [deps.fileProvider]
 * @param {(event:object)=>void} [deps.onError]
 * @param {() => number} [deps.now]
 * @param {(ms:number)=>AbortSignal|undefined} [deps.timeoutSignal]
 * @param {number} [deps.concurrency]
 * @param {number} [deps.summaryBudgetMs]
 * @param {number} [deps.cardsBudgetMs]
 * @param {number} [deps.summaryFileWaitMs]
 * @param {number} [deps.cardsFileWaitMs]
 * @param {number} [deps.warmLimit]
 * @param {number} [deps.stateTtlMs]
 * @param {{start:Function, drain:Function, stop:Function}} [deps.liveFollow] -
 *   Host pump adapter. `start(sessionId)` must resolve to
 *   `{ summary, created: boolean }` (or a truthy legacy summary, treated as
 *   created) and must not activate the Session; `drain(sessionId, cursor)` and
 *   `stop(sessionId)` are best effort. A pump reported as pre-existing
 *   (`created: false`) is drained but never stopped by this service.
 * @param {number} [deps.livePreviewIntervalMs] - drain cadence (default 1000, min 300).
 * @param {number} [deps.livePreviewLimit] - concurrent warm pumps (default 8, 1..32).
 * @returns {object} service API (`summary`, `sessions`, `cards`, `invalidatePaths`, `idle`, `dispose`).
 */
export function createWorkspaceMetricsService(deps = {}) {
  const sessionController = typeof deps.sessionController === 'function' ? deps.sessionController : () => null
  const workspaceViews = typeof deps.workspaceViews === 'function' ? deps.workspaceViews : () => []
  const archivedSessionIds = typeof deps.archivedSessionIds === 'function' ? deps.archivedSessionIds : () => []
  const pinnedSessionIds = typeof deps.pinnedSessionIds === 'function' ? deps.pinnedSessionIds : () => []
  const hiddenSessionIds = typeof deps.hiddenSessionIds === 'function' ? deps.hiddenSessionIds : null
  const ensureWorkspaces = typeof deps.ensureWorkspaces === 'function' ? deps.ensureWorkspaces : async () => {}
  const onError = typeof deps.onError === 'function' ? deps.onError : () => {}
  const now = typeof deps.now === 'function' ? deps.now : Date.now

  const normalizeHiddenPath = (value) => {
    let raw = String(value == null ? '' : value).trim()
    if (!raw) return ''
    if (/^\\\\\?\\UNC\\/i.test(raw)) {
      raw = '//' + raw.slice(8)
    } else {
      raw = raw.replace(/^\\\\\?\\/, '')
    }
    let resolved
    try {
      resolved = path.resolve(raw)
    } catch {
      resolved = raw
    }
    let normalized = resolved.replace(/\\/g, '/')
    const unc = normalized.slice(0, 2) === '//'
    normalized = normalized.replace(/\/+/g, '/')
    if (unc) normalized = '/' + normalized
    while (normalized.length > 1 && normalized.endsWith('/')) {
      if (/^[a-zA-Z]:\/$/.test(normalized)) break
      normalized = normalized.slice(0, -1)
    }
    return normalized.toLowerCase()
  }

  const readHiddenPaths =
    typeof deps.hiddenPaths === 'function'
      ? deps.hiddenPaths
      : () => (Array.isArray(deps.hiddenPaths) ? deps.hiddenPaths : [])

  function isHiddenTarget(targetPath) {
    const rawRoots = readHiddenPaths()
    if (!Array.isArray(rawRoots) || rawRoots.length === 0) return false
    const target = normalizeHiddenPath(targetPath)
    if (!target) return false
    for (const raw of rawRoots) {
      const root = normalizeHiddenPath(raw)
      if (!root) continue
      if (target === root) return true
      const prefix = root.endsWith('/') ? root : root + '/'
      if (target.startsWith(prefix)) return true
    }
    return false
  }
  const report = (event, extra = {}) => {
    try {
      onError(Object.assign({ event }, extra))
    } catch {
      // Logging must never break a metrics response.
    }
  }
  const timeoutSignal = (ms) => {
    if (typeof deps.timeoutSignal === 'function') {
      try {
        return deps.timeoutSignal(ms)
      } catch {
        return undefined
      }
    }
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
      try {
        return AbortSignal.timeout(ms)
      } catch {
        return undefined
      }
    }
    return undefined
  }
  const fileIndex =
    deps.fileIndex ||
    createWorkspaceFileIndex({
      now,
      cachePath: typeof deps.fileCachePath === 'string' ? deps.fileCachePath : undefined,
    })
  const fileProvider = deps.fileProvider || createLatestMtimeFileProvider(fileIndex)
  const cardSummary = deps.cardSummary && typeof deps.cardSummary === 'object' ? deps.cardSummary : null
  const lastMetricsById = new Map()
  const concurrency = Math.max(1, Math.min(4, Math.floor(Number(deps.concurrency) || DEFAULT_CONCURRENCY)))
  const interactiveConcurrency = Math.max(
    concurrency,
    Math.min(
      MAX_INTERACTIVE_CONCURRENCY,
      Math.floor(Number(deps.interactiveConcurrency) || DEFAULT_INTERACTIVE_CONCURRENCY),
    ),
  )
  const listTtlMs = clampBudget(deps.listTtlMs, DEFAULT_LIST_TTL_MS)
  const summaryBudgetMs = clampBudget(deps.summaryBudgetMs, DEFAULT_SUMMARY_BUDGET_MS)
  const cardsBudgetMs = clampBudget(deps.cardsBudgetMs, DEFAULT_CARDS_BUDGET_MS)
  const summaryFileWaitMs = clampBudget(deps.summaryFileWaitMs, DEFAULT_SUMMARY_FILE_WAIT_MS)
  const cardsFileWaitMs = clampBudget(deps.cardsFileWaitMs, DEFAULT_CARDS_FILE_WAIT_MS)
  const warmLimit = Math.max(1, Math.floor(Number(deps.warmLimit) || DEFAULT_WARM_LIMIT))
  const backgroundWarmLimit =
    deps.backgroundWarmLimit !== undefined &&
    Number.isFinite(Number(deps.backgroundWarmLimit)) &&
    Number(deps.backgroundWarmLimit) >= 0
      ? Math.floor(Number(deps.backgroundWarmLimit))
      : DEFAULT_BACKGROUND_WARM_LIMIT
  const initialWarmDelayMs =
    deps.initialWarmDelayMs !== undefined &&
    Number.isFinite(Number(deps.initialWarmDelayMs)) &&
    Number(deps.initialWarmDelayMs) >= 0
      ? Math.floor(Number(deps.initialWarmDelayMs))
      : DEFAULT_INITIAL_WARM_DELAY_MS
  const stateTtlMs = Math.max(0, Math.floor(Number(deps.stateTtlMs) || DEFAULT_STATE_TTL_MS))
  const backgroundIntervalMs = Math.max(
    5000,
    Math.floor(Number(deps.backgroundIntervalMs) || DEFAULT_BACKGROUND_INTERVAL_MS),
  )
  const priorityRunner = createPriorityRunner(concurrency, interactiveConcurrency)

  /* Live preview pump wiring. `start` must leave Session activation alone: the
   * metrics poll is a passive reader and must never make a Session "active". */
  const liveFollow = deps.liveFollow && typeof deps.liveFollow === 'object' ? deps.liveFollow : null
  const liveStart =
    liveFollow && typeof liveFollow.start === 'function' ? (sessionId) => liveFollow.start(sessionId) : null
  const liveDrain =
    liveFollow && typeof liveFollow.drain === 'function'
      ? (sessionId, cursor) => liveFollow.drain(sessionId, cursor)
      : null
  const liveStop =
    liveFollow && typeof liveFollow.stop === 'function' ? (sessionId) => liveFollow.stop(sessionId) : null
  const liveAvailable = Boolean(liveStart && liveDrain)
  const livePreviewIntervalMs = clampLiveInterval(deps.livePreviewIntervalMs)
  const livePreviewLimit = clampLiveLimit(deps.livePreviewLimit)
  // workspaceId -> { sessionId, since } for every busy workspace; `since` is the
  // first time it was seen busy, kept stable while it stays busy.
  const liveTargets = new Map()
  // Subset of `liveTargets` actually followed right now (bounded by the limit).
  const liveSelected = new Set()
  // workspaceId -> { sessionId, cursor, state, updatedAt, started } accumulator.
  const liveEntries = new Map()
  let liveTimer = 0
  let liveTicking = false
  let liveErrorAt = 0

  const details = new Map()
  const inflight = new Map()
  const inflightJobs = new Map()
  const background = new Set()
  let inflightListPromise = null
  let listGeneration = 0
  let lastRawList = null
  let activePreviewWorkspaceId = ''
  let monotonicRevision = 0
  const summaryRevisionState = new Map()
  const cardsRevisionState = new Map()
  // Per-workspace revision for the lazy `sessions` endpoint. It is deliberately
  // separate from the batch summary revision: opening a workspace preview must
  // not make the manager's `workspaceMetrics` poll look changed.
  const sessionsRevisionState = new Map()
  const previewRevisionState = new Map()
  let disposed = false

  function advanceRevisionMap(map, key, fingerprint) {
    const fp = String(fingerprint == null ? '' : fingerprint)
    const prev = map.get(key)
    if (prev && prev.fingerprint === fp) return prev.revision
    monotonicRevision += 1
    map.set(key, { revision: monotonicRevision, fingerprint: fp })
    return monotonicRevision
  }

  function track(promise) {
    const tracked = Promise.resolve(promise).catch(() => null)
    background.add(tracked)
    tracked.finally(() => background.delete(tracked))
    return tracked
  }

  function runTask(key, task, options = {}) {
    if (inflight.has(key)) {
      const existingJob = inflightJobs.get(key)
      if (existingJob) priorityRunner.promote(existingJob, options)
      const shared = inflight.get(key)
      if (options && options.row && options.row.sessionId) {
        const callerRow = options.row
        return shared.then((res) => {
          if (details.has(callerRow.sessionId)) mergeDetail(callerRow)
          return res
        })
      }
      return shared
    }
    const { promise: queuedPromise, job } = priorityRunner.enqueue(key, task, options)
    const promise = queuedPromise
      .catch(() => null)
      .finally(() => {
        if (inflight.get(key) === promise) inflight.delete(key)
        if (inflightJobs.get(key) === job) inflightJobs.delete(key)
      })
    inflight.set(key, promise)
    inflightJobs.set(key, job)
    return promise
  }

  function cancelQueuedPreviewTasks(keepWorkspaceId) {
    priorityRunner.cancelQueuedPreviewTasks(keepWorkspaceId, (key) => {
      inflight.delete(key)
      inflightJobs.delete(key)
    })
  }

  function mergeFieldValues(prevFields, nextFields, sameVersion) {
    const prev = prevFields && typeof prevFields === 'object' ? prevFields : {}
    const out = sameVersion ? Object.assign({}, prev) : {}
    if (!sameVersion && prev.firstUserAt !== undefined && prev.firstUserAt !== null) {
      out.firstUserAt = prev.firstUserAt
    }
    for (const key of DETAIL_FIELDS) {
      const val = nextFields[key]
      if (key === 'catalog') {
        if (Array.isArray(val) && val.length > 0) {
          out.catalog = mergeCatalogEntries(val, sameVersion ? prev.catalog : [])
        } else if (sameVersion && Array.isArray(prev.catalog) && prev.catalog.length > 0) {
          out.catalog = prev.catalog
        } else {
          out.catalog = val
        }
        continue
      }
      if (key === 'detailAsOfSeq' || key === 'latestPageAsOf' || key === 'firstAttempts') {
        const nextNum = val === null || val === undefined ? null : Number(val)
        const prevNum = sameVersion && prev[key] !== null && prev[key] !== undefined ? Number(prev[key]) : null
        if (Number.isFinite(nextNum) && Number.isFinite(prevNum)) {
          out[key] = Math.max(prevNum, nextNum)
        } else if (Number.isFinite(nextNum)) {
          out[key] = nextNum
        } else if (Number.isFinite(prevNum)) {
          out[key] = prevNum
        } else {
          out[key] = val
        }
        continue
      }
      if (
        key === 'latestPageLoaded' ||
        key === 'statsUnavailable' ||
        key === 'tokenUnavailable' ||
        key === 'firstUnavailable'
      ) {
        if (key === 'statsUnavailable' && (out.stats || nextFields.stats)) {
          out.statsUnavailable = false
        } else if (key === 'tokenUnavailable' && (out.tokenUsage || nextFields.tokenUsage)) {
          out.tokenUnavailable = false
        } else if (key === 'firstUnavailable' && Number.isFinite(out.firstUserAt)) {
          out.firstUnavailable = false
        } else {
          out[key] = Boolean(val) || (sameVersion && Boolean(prev[key]))
        }
        continue
      }
      if (key === 'state' || key === 'stateAt') {
        const nextAt = finite(nextFields.stateAt, 0)
        const prevAt = sameVersion ? finite(prev.stateAt, 0) : 0
        if (
          val !== null &&
          val !== undefined &&
          (!sameVersion || nextAt >= prevAt || prev[key] === null || prev[key] === undefined)
        ) {
          out[key] = val
        } else if (sameVersion && prev[key] !== undefined) {
          out[key] = prev[key]
        } else {
          out[key] = val
        }
        continue
      }
      if (val !== null && val !== undefined) {
        out[key] = val
      } else if (sameVersion && prev[key] !== undefined && prev[key] !== null) {
        out[key] = prev[key]
      } else {
        out[key] = val
      }
    }
    return out
  }

  function remember(row) {
    if (!row || !row.sessionId) return
    if (details.size > DETAIL_CACHE_LIMIT) {
      let remove = Math.max(1, Math.floor(DETAIL_CACHE_LIMIT / 8))
      for (const key of details.keys()) {
        details.delete(key)
        remove -= 1
        if (remove <= 0) break
      }
    }
    const nextUpdated = finite(row.updatedAt)
    const rawSeq = row.detailAsOfSeq ?? row.asOfSeq ?? null
    const nextSeq = rawSeq === null || rawSeq === undefined ? null : finite(rawSeq, null)
    const previous = details.get(row.sessionId)
    if (previous) {
      const prevSeq =
        previous.asOfSeq === null || previous.asOfSeq === undefined ? null : finite(previous.asOfSeq, null)
      if (
        nextUpdated < previous.updatedAt ||
        (nextUpdated === previous.updatedAt && nextSeq !== null && prevSeq !== null && nextSeq < prevSeq)
      ) {
        return
      }
      const isNewerVersion =
        nextUpdated > previous.updatedAt ||
        (nextUpdated === previous.updatedAt && nextSeq !== null && prevSeq !== null && nextSeq > prevSeq)
      const mergedAsOfSeq = !isNewerVersion
        ? nextSeq !== null && prevSeq !== null
          ? Math.max(prevSeq, nextSeq)
          : (nextSeq ?? prevSeq)
        : nextSeq
      // Keep a stable insertion order while merging fields cleanly.
      details.delete(row.sessionId)
      details.set(row.sessionId, {
        updatedAt: nextUpdated,
        asOfSeq: mergedAsOfSeq,
        fields: mergeFieldValues(previous.fields, detailFields(row), !isNewerVersion),
      })
      return
    }
    details.set(row.sessionId, {
      updatedAt: nextUpdated,
      asOfSeq: nextSeq,
      fields: detailFields(row),
    })
  }

  function mergeCatalogEntries(primary, secondary) {
    const extraById = new Map()
    for (const entry of Array.isArray(secondary) ? secondary : []) {
      if (entry && typeof entry.id === 'string' && entry.id) extraById.set(entry.id, entry)
    }
    return (Array.isArray(primary) ? primary : []).map((entry) => {
      if (!entry || typeof entry.id !== 'string' || !entry.id) return entry
      const extra = extraById.get(entry.id)
      if (!extra) return entry
      return {
        id: entry.id,
        createdAt: entry.createdAt || extra.createdAt || 0,
        label: entry.label || extra.label || null,
        name: entry.name || extra.name || null,
      }
    })
  }

  function applyDetail(row, cached) {
    if (!cached || !cached.fields) return row
    for (const [key, value] of Object.entries(cached.fields)) {
      if (value === undefined) continue
      // List-summary facts always win when the current list supplied them;
      // the cached copy is only a fallback for a cold row that lacked them.
      if (key === 'title' && row.title) continue
      if (key === 'lastPromptAt' && row.lastPromptAt !== null && row.lastPromptAt !== undefined) continue
      if (key === 'catalog' && Array.isArray(row.catalog) && row.catalog.length > 0) {
        if (Array.isArray(value) && value.length > 0) {
          row.catalog = mergeCatalogEntries(row.catalog, value)
        }
        continue
      }
      row[key] = value
    }
    // Pending/approval state is short-lived by nature; never serve an old
    // orange-dot decision after its TTL.
    if (row.state && row.stateAt && now() - row.stateAt > stateTtlMs) {
      row.state = null
      row.stateAt = 0
    }
    return row
  }

  function mergeDetail(row) {
    const cached = details.get(row.sessionId)
    if (!cached) return row
    const rowSeq = row.asOfSeq === null || row.asOfSeq === undefined ? null : finite(row.asOfSeq, null)
    const cachedSeq = cached.asOfSeq === null || cached.asOfSeq === undefined ? null : finite(cached.asOfSeq, null)
    if (cached.updatedAt !== finite(row.updatedAt) || (rowSeq !== null && cachedSeq !== null && rowSeq > cachedSeq)) {
      // The first user message is immutable even when the Session advanced:
      // keep that edge so a busy Session does not re-read its opening page on
      // every poll. Everything else is re-read for the new version.
      if (cached.fields.firstUserAt !== undefined && cached.fields.firstUserAt !== null) {
        row.firstUserAt = cached.fields.firstUserAt
      }
      return row
    }
    return applyDetail(row, cached)
  }

  async function loadRows(options = {}) {
    const api = sessionController()
    if (!api || typeof api.list !== 'function') {
      return { available: false, rows: [], error: 'sessionController.list 不可用' }
    }
    const allowCached = options && options.allowCached === true
    let items
    if (allowCached && listTtlMs > 0 && lastRawList && now() - lastRawList.at <= listTtlMs) {
      items = lastRawList.items
    } else {
      if (!inflightListPromise) {
        const gen = listGeneration
        const task = (async () => {
          const value = await api.list({}, timeoutSignal(15000))
          const rawItems = value && Array.isArray(value.items) ? value.items : []
          if (gen === listGeneration) {
            lastRawList = { at: now(), items: rawItems }
          }
          return rawItems
        })().finally(() => {
          if (inflightListPromise === task) inflightListPromise = null
        })
        inflightListPromise = task
      }
      try {
        items = await inflightListPromise
      } catch (error) {
        const message = String((error && error.message) || error).slice(0, 240)
        report('workspace-metrics-session-list-error', { message })
        return { available: false, rows: [], error: message }
      }
    }
    const rawNormalized = []
    for (const item of items) {
      const row = normalizeSessionSummary(item)
      if (row) rawNormalized.push(row)
    }
    const baseHidden = hiddenSessionIds ? hiddenSessionIds() || [] : null
    const hiddenSet = baseHidden ? expandHiddenWithDescendants(rawNormalized, baseHidden) : null
    const rows = []
    for (const row of rawNormalized) {
      if (isHiddenTarget(row.cwd)) continue
      if (hiddenSet && hiddenSet.has(row.sessionId)) continue
      mergeDetail(row)
      rows.push(row)
    }
    return { available: true, rows, error: null }
  }

  function viewList() {
    try {
      const hiddenSet = hiddenSessionIds ? new Set(hiddenSessionIds() || []) : null
      return normalizeWorkspaceViews(workspaceViews())
        .filter((view) => !isHiddenTarget(view.path))
        .map((view) =>
          hiddenSet && hiddenSet.size > 0 && Array.isArray(view.sessionIds)
            ? Object.assign({}, view, { sessionIds: view.sessionIds.filter((id) => !hiddenSet.has(id)) })
            : view,
        )
    } catch (error) {
      report('workspace-metrics-views-error', { message: String((error && error.message) || error) })
      return []
    }
  }

  function archivedList() {
    try {
      const hiddenSet = hiddenSessionIds ? new Set(hiddenSessionIds() || []) : null
      const list = normalizeArchivedIds(archivedSessionIds())
      return hiddenSet && hiddenSet.size > 0 ? list.filter((id) => !hiddenSet.has(id)) : list
    } catch (error) {
      report('workspace-metrics-archive-error', { message: String((error && error.message) || error) })
      return []
    }
  }

  function pinnedList() {
    try {
      const hiddenSet = hiddenSessionIds ? new Set(hiddenSessionIds() || []) : null
      const list = normalizeArchivedIds(pinnedSessionIds())
      return hiddenSet && hiddenSet.size > 0 ? list.filter((id) => !hiddenSet.has(id)) : list
    } catch (error) {
      report('workspace-metrics-pinned-error', { message: String((error && error.message) || error) })
      return []
    }
  }

  async function loadFileStats(views, selectedIds, waitMs, options = {}) {
    const peekOnly = options && options.peekOnly === true
    const statsById = new Map()
    await Promise.all(
      views.map(async (view) => {
        try {
          const selected = !peekOnly && (selectedIds === null || selectedIds.has(view.id))
          const stats = selected
            ? await fileIndex.get(view.path, { waitMs })
            : typeof fileIndex.peek === 'function'
              ? fileIndex.peek(view.path)
              : null
          statsById.set(view.id, normalizeFileStats(stats))
        } catch (error) {
          report('workspace-metrics-file-error', {
            workspaceId: view.id,
            message: String((error && error.message) || error).slice(0, 240),
          })
          statsById.set(view.id, pendingFileStats(String((error && error.message) || error).slice(0, 240)))
        }
      }),
    )
    return statsById
  }

  async function loadCardFiles(views, limitFiles, waitMs) {
    const filesById = new Map()
    await Promise.all(
      views.map(async (view) => {
        try {
          const files = await fileProvider.getFiles(view, { limit: limitFiles, waitMs })
          filesById.set(view.id, Array.isArray(files) ? files : [])
        } catch (error) {
          report('workspace-metrics-card-file-error', {
            workspaceId: view.id,
            message: String((error && error.message) || error).slice(0, 240),
          })
          filesById.set(view.id, [])
        }
      }),
    )
    return filesById
  }

  function warmProjections(row, options = {}) {
    if (!row) return Promise.resolve(null)
    if (isSubagentSession(row) && options.includeSubagents !== true) return Promise.resolve(null)
    // A blank Session has no completed turn, token settlement or duration; it
    // contributes exact zeroes instead of a null aggregate. Once it starts a
    // turn, `blank` flips and the next summary reads its projections.
    if (row.blank === true) return Promise.resolve(null)
    if (row.stats && row.tokenUsage) return Promise.resolve(null)
    if (row.statsUnavailable && (row.tokenUsage || row.tokenUnavailable)) return Promise.resolve(null)
    const key = projectionKey(row)
    return runTask(
      key,
      async () => {
        const api = sessionController()
        if (!api || typeof api.projections !== 'function') {
          row.statsUnavailable = !row.stats
          row.tokenUnavailable = !row.tokenUsage
          remember(row)
          return null
        }
        let value
        try {
          value = await api.projections({ sessionId: row.sessionId }, timeoutSignal(8000))
        } catch (error) {
          const message = String((error && error.message) || error).slice(0, 240)
          report('workspace-metrics-projections-error', { sessionId: row.sessionId, message })
          // A deployment without the projection seam will answer the same way
          // forever; mark only that stable unavailable code, not a timeout.
          if (
            (error && error.code === 'session/projections-unavailable') ||
            message.includes('projections-unavailable')
          ) {
            row.statsUnavailable = !row.stats
            row.tokenUnavailable = !row.tokenUsage
            remember(row)
          }
          return null
        }
        const values =
          value && typeof value === 'object' && value.values && typeof value.values === 'object' ? value.values : null
        if (values) {
          applyProjections(row, values, value.asOfSeq ?? null)
        }
        // A successful read that lacks a unit means that unit is not registered
        // (or the Session has no usable projection row). Mark it so a 2s poll
        // does not re-ask every Session forever; a new Session version clears the
        // detail cache and retries.
        row.statsUnavailable = !row.stats
        row.tokenUnavailable = !row.tokenUsage
        remember(row)
        return row
      },
      Object.assign({}, options, { row }),
    )
  }

  async function readEventPage(row, request, key, mode, taskOptions = {}) {
    return runTask(
      key,
      async () => {
        const api = sessionController()
        if (!api || typeof api.events !== 'function') return null
        let value
        try {
          value = await api.events(
            Object.assign(
              {
                address: buildSessionAddress(row),
              },
              request,
            ),
            timeoutSignal(8000),
          )
        } catch (error) {
          report('workspace-metrics-events-error', {
            sessionId: row.sessionId,
            message: String((error && error.message) || error).slice(0, 240),
          })
          return null
        }
        const records = value && Array.isArray(value.records) ? value.records : []
        applyEventPage(row, records, { mode })
        if (mode === 'end' || mode === 'both') {
          const cursor = Number.isFinite(value && value.cursor) ? value.cursor : null
          row.latestPageAsOf = cursor !== null ? cursor : (row.detailAsOfSeq ?? row.asOfSeq ?? null)
          row.latestPageLoaded = true
        }
        remember(row)
        return row
      },
      Object.assign({}, taskOptions, { row }),
    )
  }

  function warmFirstEvents(row, options = {}) {
    if (!row) return Promise.resolve(null)
    if (isSubagentSession(row) && options.includeSubagents !== true) return Promise.resolve(null)
    if (row.firstUserAt !== null || row.firstUnavailable) return Promise.resolve(null)
    if (row.lastPromptAt === null || row.lastPromptAt === undefined) return Promise.resolve(null)
    const request = firstEventRequest(row)
    return readEventPage(
      row,
      { throughSeq: request.throughSeq, maxMessages: request.span + 1 },
      request.key,
      'start',
    ).then((res) => {
      if (!res) return null
      row.firstAttempts = request.attempts + 1
      if (row.firstUserAt === null) {
        if (request.ceiling === null) {
          if (request.attempts >= 2) row.firstUnavailable = true
        } else if (request.throughSeq >= request.ceiling || request.attempts >= 1) {
          row.firstUnavailable = true
        }
      }
      remember(row)
      return row
    })
  }

  function warmLatestEvents(row, options = {}) {
    if (!row) return Promise.resolve(null)
    const cursor = row.detailAsOfSeq ?? row.asOfSeq ?? null
    if (
      row.latestPageLoaded === true &&
      (cursor === null ||
        (row.latestPageAsOf !== null && row.latestPageAsOf !== undefined && row.latestPageAsOf >= cursor))
    ) {
      return Promise.resolve(null)
    }
    if (
      row.latestPageAsOf !== null &&
      row.latestPageAsOf !== undefined &&
      (cursor === null || row.latestPageAsOf >= cursor)
    ) {
      return Promise.resolve(null)
    }
    const key = `latest|${row.sessionId}|${finite(row.updatedAt)}|${cursor ?? ''}|${row.latestPageAsOf ?? ''}`
    return readEventPage(row, { maxMessages: 20 }, key, 'end', options)
  }

  function warmState(row, options = {}) {
    if (!row || (!row.running && !row.agentAvailable)) return Promise.resolve(null)
    if (row.stateAt && now() - row.stateAt <= stateTtlMs) return Promise.resolve(null)
    const key = `state|${row.sessionId}|${finite(row.updatedAt)}|${row.asOfSeq ?? ''}`
    return runTask(
      key,
      async () => {
        const api = sessionController()
        if (!api || typeof api.state !== 'function') return null
        let value = null
        try {
          value = await api.state({ sessionId: row.sessionId }, timeoutSignal(4000))
        } catch (error) {
          report('workspace-metrics-state-error', {
            sessionId: row.sessionId,
            message: String((error && error.message) || error).slice(0, 240),
          })
        }
        applySessionState(row, value, now())
        remember(row)
        return row
      },
      Object.assign({}, options, { row }),
    )
  }

  async function settle(tasks, budgetMs) {
    if (tasks.length === 0) return
    const started = tasks.map((task) => track(task))
    if (budgetMs <= 0) return
    await Promise.race([Promise.all(started), delay(budgetMs)])
  }

  function preliminaryMetrics(views, groups, archived, includeArchived, sessionsAvailable) {
    return computeWorkspaceMetricsList({
      workspaces: views,
      sessionsByWorkspace: groups,
      archivedSessionIds: archived,
      includeArchived,
      fileStatsById: new Map(),
      sessionsAvailable,
    })
  }

  /** Wait once for the workspace pump baseline (best effort). */
  async function ensureBaseline() {
    if (typeof ensureWorkspaces !== 'function') return
    try {
      await ensureWorkspaces()
    } catch (error) {
      report('workspace-metrics-ensure-error', { message: String((error && error.message) || error).slice(0, 240) })
    }
  }

  /* ------------------------------------------------------------------ */
  /* live preview pump                                                   */
  /*                                                                    */
  /* `/api/remote.mux` `session/follow` opening snapshots can carry only  */
  /* `assistantStream: { revision }` while an attempt is already in      */
  /* flight, and a follow opened mid-thinking receives neither baseline   */
  /* nor the reasoning chunks that were emitted before it connected. The  */
  /* Host therefore keeps one passive follow pump warm per running        */
  /* Session (never `activate`) and folds its frames with the same pure   */
  /* helpers the card uses. The client only polls the summary; no    */
  /* second session list is read by this loop.                            */
  /* ------------------------------------------------------------------ */

  /** Log one live-pump failure per minute; a pump must never break metrics. */
  function reportLiveError(error, extra = {}) {
    const at = now()
    if (liveErrorAt > 0 && at - liveErrorAt < LIVE_PREVIEW_ERROR_MS) return
    liveErrorAt = at
    const message = String((error && error.message) || error || '').slice(0, 240)
    report('live-preview-error', Object.assign({ message }, extra))
  }

  /** Stop one warm pump and drop its accumulator. */
  function stopLiveEntry(workspaceId) {
    const entry = liveEntries.get(workspaceId)
    if (!entry) return
    liveEntries.delete(workspaceId)
    // A shared pump created by a client `sessionFollow` is drained but never
    // stopped by the metrics service.
    if (!entry.owned || !liveStop) return
    try {
      const value = liveStop(entry.sessionId)
      if (value && typeof value.catch === 'function') value.catch(() => null)
    } catch (error) {
      reportLiveError(error, { workspaceId, sessionId: entry.sessionId })
    }
  }

  /** Forget a workspace entirely (idle, gone, or its active Session changed). */
  function forgetLiveTarget(workspaceId) {
    liveSelected.delete(workspaceId)
    liveTargets.delete(workspaceId)
    stopLiveEntry(workspaceId)
  }

  /** Drop a preview over the cap but keep it wanted, so it does not churn. */
  function deselectLiveTarget(workspaceId) {
    liveSelected.delete(workspaceId)
    stopLiveEntry(workspaceId)
  }

  function ensureLiveEntry(workspaceId, sessionId) {
    const current = liveEntries.get(workspaceId)
    if (current && current.sessionId === sessionId) return current
    if (current) stopLiveEntry(workspaceId)
    const entry = {
      workspaceId,
      sessionId,
      cursor: 0,
      state: emptyAttempt(),
      updatedAt: 0,
      // `attached`: a pump handle exists (created or borrowed) so the next tick
      // does not call start again. `started`/`owned`: only true when this
      // service created the shared pump and may therefore stop it.
      attached: false,
      started: false,
      owned: false,
    }
    liveEntries.set(workspaceId, entry)
    return entry
  }

  async function startLiveEntry(entry) {
    if (!entry || entry.attached || !liveStart) return
    entry.attached = true
    try {
      const value = await liveStart(entry.sessionId)
      // `created: false` means a client `sessionFollow` already owns this pump
      // in the shared Host map; drain it, but never stop it. Legacy adapters
      // that return a bare summary keep the old behaviour (treated as created).
      const created = !(value && typeof value === 'object' && value.created === false)
      entry.started = created
      entry.owned = created
    } catch (error) {
      entry.attached = false
      entry.started = false
      entry.owned = false
      reportLiveError(error, { sessionId: entry.sessionId })
    }
  }

  async function drainLiveEntry(entry) {
    if (!entry || !liveDrain) return
    let batch
    try {
      batch = await liveDrain(entry.sessionId, entry.cursor)
    } catch (error) {
      reportLiveError(error, { sessionId: entry.sessionId })
      return
    }
    if (!batch || typeof batch !== 'object') return
    if (batch.missing === true) {
      // The shared pump was swept or stopped elsewhere; reset the cursor so a
      // later tick can restart it and fold the new opening snapshot from zero.
      // A missing pump is gone, so this service no longer owns anything.
      entry.cursor = 0
      entry.attached = false
      entry.started = false
      entry.owned = false
      return
    }
    if (batch.reset === true) entry.cursor = 0
    const cursor = Number(batch.cursor)
    if (Number.isFinite(cursor) && cursor >= 0) entry.cursor = cursor
    const frames = Array.isArray(batch.frames) ? batch.frames : []
    for (const frame of frames) foldLiveFrame(entry, frame)
    if (batch.error) reportLiveError(batch.error, { sessionId: entry.sessionId })
    if (batch.finished === true) {
      // A finished follow cannot deliver more frames. The Host can end it on an
      // error while the Session keeps running, so release the attachment and
      // let the next tick restart from cursor 0 (fresh opening snapshot).
      // Stop only a pump this service created; a borrowed client pump is left
      // alone (index.js replaces a finished pump on the next start anyway).
      const owned = entry.owned === true
      entry.cursor = 0
      entry.attached = false
      entry.started = false
      entry.owned = false
      if (owned && liveStop) {
        try {
          const value = liveStop(entry.sessionId)
          if (value && typeof value.catch === 'function') value.catch(() => null)
        } catch (error) {
          reportLiveError(error, { sessionId: entry.sessionId })
        }
      }
    }
  }

  /**
   * Opening baseline of a shared pump. Mirrors `workspace-manager-realtime.js`:
   * prefer the in-flight `activeAttempt.stream`, replay the latest committed
   * step + tool/call records when the model is between attempts, and keep any
   * already streamed text when a later snapshot has nothing.
   */
  function foldLiveSnapshot(entry, frame) {
    const baseline = frame && typeof frame === 'object' ? frame.assistantStream : null
    const active = baseline && typeof baseline === 'object' ? baseline.activeAttempt : null
    if (active && Array.isArray(active.stream)) {
      entry.state = parseCompactAttempt(active.stream)
      entry.updatedAt = now()
      return
    }
    const replayed = replayAttemptRecords(frame && frame.records)
    if (attemptHasContent(replayed)) {
      entry.state = replayed
      entry.updatedAt = now()
      return
    }
    const kept = attemptAnswer(entry.state)
    // A restarted pump can open with an empty snapshot (no active attempt and
    // no replayable records). Carry the previous answer only across a short
    // reconnect: never resurrect a frame that is more than two minutes old.
    const keptFresh = entry.updatedAt > 0 && now() - entry.updatedAt < LIVE_RESTORE_MAX_AGE_MS
    entry.state = emptyAttempt()
    if (kept && keptFresh) {
      // Deliberately do not refresh `updatedAt`: an empty snapshot has no
      // content, so repeated reconnects cannot keep stale text alive forever.
      entry.state.text = kept.slice(0, ASSISTANT_TEXT_MAX)
    }
  }

  /**
   * Fold a classified `assistant-stream` frame. `kind` comes from the shared
   * `classifyLiveFrame` so this side never re-derives the delta vocabulary;
   * only the retention rules below are Host-specific.
   */
  function foldLiveStream(entry, stream, kind) {
    if (kind === 'stream-start' || kind === 'stream-chunk') {
      applyStreamFrame(entry.state, stream)
      entry.updatedAt = now()
      return
    }
    // `stream-end`: keep the answer prefix only; process rows are live-only
    // (M9.3 §7.6).
    const answer = attemptAnswer(entry.state)
    entry.state = emptyAttempt()
    if (answer) entry.state.text = answer.slice(0, ASSISTANT_TEXT_MAX)
    entry.updatedAt = now()
  }

  function foldLiveEvent(entry, event) {
    if (!event || typeof event !== 'object' || !event.type) return
    const outcome = applyProcessEvent(entry.state, event)
    if (outcome.action === 'clear') {
      entry.updatedAt = now()
      return
    }
    if (outcome.action === 'update') {
      // `assistant/message` settles one model step, not the turn: keep the
      // process rows visible and fold the completed step text.
      const settled = eventAssistantText(event)
      if (settled) entry.state.text = settled.slice(0, ASSISTANT_TEXT_MAX)
      entry.updatedAt = now()
      return
    }
    if (outcome.action === 'settle') {
      const answer = eventAssistantText(event) || outcome.text || attemptAnswer(entry.state)
      entry.state = emptyAttempt()
      if (answer) entry.state.text = String(answer).slice(0, ASSISTANT_TEXT_MAX)
      entry.updatedAt = now()
    }
  }

  /**
   * Fold one pump frame. Branch selection is shared with the card via
   * `classifyLiveFrame`; the folds themselves keep the Host's TTL/`updatedAt`
   * and answer-prefix rules and never adopt the card's done/committed rules.
   */
  function foldLiveFrame(entry, frame) {
    const classified = classifyLiveFrame(frame)
    if (classified.kind === 'snapshot') {
      foldLiveSnapshot(entry, frame)
      return
    }
    if (classified.kind === 'stream-start' || classified.kind === 'stream-chunk' || classified.kind === 'stream-end') {
      foldLiveStream(entry, frame.frame, classified.kind)
      return
    }
    if (classified.kind === 'event') foldLiveEvent(entry, classified.event)
  }

  function armLiveTimer(delayMs) {
    if (disposed || !started || !liveAvailable) return
    if (liveSelected.size === 0) return
    if (liveTimer) return
    const wait = Number.isFinite(Number(delayMs)) ? Math.max(0, Math.floor(Number(delayMs))) : livePreviewIntervalMs
    liveTimer = setTimeout(() => {
      liveTimer = 0
      liveTick().catch((error) => reportLiveError(error))
    }, wait)
    if (liveTimer.unref) liveTimer.unref()
  }

  function clearLiveTimer() {
    if (!liveTimer) return
    clearTimeout(liveTimer)
    liveTimer = 0
  }

  /** One bounded drain per selected workspace; never reads the session list. */
  async function liveTick() {
    if (disposed || !started || !liveAvailable || liveTicking) return
    if (liveSelected.size === 0) return
    liveTicking = true
    try {
      for (const workspaceId of Array.from(liveSelected)) {
        const target = liveTargets.get(workspaceId)
        if (!target) {
          liveSelected.delete(workspaceId)
          continue
        }
        const entry = ensureLiveEntry(workspaceId, target.sessionId)
        await startLiveEntry(entry)
        await drainLiveEntry(entry)
      }
    } catch (error) {
      reportLiveError(error)
    } finally {
      liveTicking = false
      armLiveTimer()
    }
  }

  /**
   * Reconcile the warm pumps with the metrics rows just computed. Called from
   * `collect` only: the loop itself never calls `sessionController.list`.
   */
  function reconcileLiveTargets(metrics) {
    if (!liveAvailable) return
    const wanted = new Map()
    for (const metric of Array.isArray(metrics) ? metrics : []) {
      if (!metric || !metric.activeSessionId) continue
      if (!(metric.status && metric.status.busy === true)) continue
      wanted.set(metric.id, metric.activeSessionId)
    }
    // A workspace that stopped running, disappeared or switched its active
    // Session loses its pump and accumulator immediately.
    for (const workspaceId of Array.from(liveTargets.keys())) {
      const target = liveTargets.get(workspaceId)
      if (!target || wanted.get(workspaceId) !== target.sessionId) forgetLiveTarget(workspaceId)
    }
    for (const workspaceId of Array.from(liveEntries.keys())) {
      if (!liveTargets.has(workspaceId)) stopLiveEntry(workspaceId)
    }
    for (const [workspaceId, sessionId] of wanted) {
      const target = liveTargets.get(workspaceId)
      if (target && target.sessionId === sessionId) continue
      if (target) forgetLiveTarget(workspaceId)
      liveTargets.set(workspaceId, { sessionId, since: now() })
    }
    // Hard cap on concurrent Host follows. The oldest preview is stopped
    // first; a de-selected workspace stays `wanted` with its original `since`
    // so the next summary cannot immediately re-add it as "newest" and churn.
    const ranked = []
    for (const [workspaceId, target] of liveTargets) {
      const entry = liveEntries.get(workspaceId)
      const at = entry && entry.sessionId === target.sessionId && entry.updatedAt ? entry.updatedAt : target.since
      ranked.push({ workspaceId, at })
    }
    ranked.sort((left, right) => right.at - left.at)
    const keep = new Set(ranked.slice(0, livePreviewLimit).map((item) => item.workspaceId))
    for (const workspaceId of Array.from(liveSelected)) {
      if (!keep.has(workspaceId)) deselectLiveTarget(workspaceId)
    }
    for (const workspaceId of Array.from(liveTargets.keys())) {
      if (!keep.has(workspaceId)) {
        deselectLiveTarget(workspaceId)
        continue
      }
      liveSelected.add(workspaceId)
    }
    if (liveSelected.size > 0) armLiveTimer(0)
    else clearLiveTimer()
  }

  function clipLive(value, max) {
    const text = String(value == null ? '' : value)
    return text.length <= max ? text : text.slice(0, max)
  }

  /** Compact serializable preview for one followed Session, or null. */
  function livePayload(entry) {
    if (!entry) return null
    let rows = []
    let text = ''
    try {
      rows = attemptProcessRows(entry.state)
      text = attemptAnswer(entry.state)
    } catch (error) {
      reportLiveError(error, { workspaceId: entry.workspaceId, sessionId: entry.sessionId })
      return null
    }
    if (rows.length === 0 && !text) return null
    return {
      sessionId: entry.sessionId,
      text: clipLive(text, LIVE_TEXT_MAX),
      // Oldest-first, like `attemptProcessRows`; keep the newest rows because
      // they describe what the attempt is doing right now.
      process: rows.slice(-LIVE_PROCESS_MAX).map((row) => ({
        kind: row.kind === 'reasoning' ? 'reasoning' : 'tool',
        label: clipLive(row.label, LIVE_LABEL_MAX),
        detail: clipLive(row.detail, LIVE_DETAIL_MAX),
        state: row.state,
      })),
      updatedAt: entry.updatedAt || now(),
    }
  }

  /** Attach `live` to the row of the Session the pump actually follows. */
  function attachLivePayloads(metrics) {
    if (!liveAvailable) return
    for (const metric of Array.isArray(metrics) ? metrics : []) {
      if (!metric || typeof metric !== 'object') continue
      let payload = null
      try {
        if (metric.activeSessionId) {
          const entry = liveEntries.get(metric.id)
          if (entry && entry.sessionId === metric.activeSessionId) payload = livePayload(entry)
        }
      } catch (error) {
        reportLiveError(error, { workspaceId: metric.id })
        payload = null
      }
      metric.live = payload
    }
  }

  async function collect(options = {}) {
    if (disposed) throw new Error('workspace metrics service 已释放')
    const includeArchived = options.includeArchived === true
    const requestedIds = Array.isArray(options.ids) ? new Set(options.ids.map(String)) : null
    const budgetMs = clampBudget(options.budgetMs, options.mode === 'cards' ? cardsBudgetMs : summaryBudgetMs)
    const fileWaitMs = clampBudget(options.fileWaitMs, options.mode === 'cards' ? cardsFileWaitMs : summaryFileWaitMs)
    await ensureBaseline()
    const allViews = viewList()
    const selectedViews = requestedIds === null ? allViews : allViews.filter((view) => requestedIds.has(view.id))
    const archived = archivedList()
    const loaded = await loadRows()
    const rows = loaded.rows
    const groups = groupSessionsByWorkspace(allViews, rows).groups
    markWorkspaceMembers(allViews, groups)
    const rowById = new Map(rows.map((row) => [row.sessionId, row]))

    const selectedScopes = []
    for (const view of selectedViews) {
      const scope = scopeSessionRows(groups.get(view.id) || [], {
        archivedSessionIds: archived,
        includeArchived,
      })
      selectedScopes.push(scope)
    }
    const selectedRows = selectedScopes.flatMap((scope) => scope.inScope)
    const isBackground = options.background === true
    const effectiveWarmLimit = options.warmLimit !== undefined ? warmupLimit(options.warmLimit) : warmLimit
    // The batch summary warms ordinary Sessions only; child Sessions belong to
    // the lazy `sessions` preview.
    const warmup = planSessionWarmup(selectedRows, {
      includeSubagents: false,
      warmLimit: effectiveWarmLimit,
      isInflight: (key) => inflight.has(key),
    })
    const tasks = []

    // Prioritise live state and the latest-session cards before the historical
    // first-message backfill: perceived latency cares about those first.
    for (const row of warmup.stateRows) tasks.push(warmState(row))

    const preliminary = preliminaryMetrics(selectedViews, groups, archived, includeArchived, loaded.available)
    const latestCandidates = preliminary
      .map((entry) => entry.latestSession)
      .filter((item) => item && item.id)
      .sort(
        (a, b) =>
          Math.max(finite(b.lastUserAt), finite(b.updatedAt)) - Math.max(finite(a.lastUserAt), finite(a.updatedAt)),
      )
    const latestIds = new Set(
      (isBackground ? latestCandidates.slice(0, DEFAULT_BACKGROUND_LATEST_LIMIT) : latestCandidates).map(
        (item) => item.id,
      ),
    )
    // A busy workspace may have an active Session that is not yet the
    // `latestSession` projection (the turn has not committed). Warm its tail
    // event page too so the busy card gets its current user instruction on the
    // first metrics revision instead of several seconds later.
    for (const row of selectedRows) {
      if (row.running || row.agentAvailable) latestIds.add(row.sessionId)
    }
    // The latest-event read is summary-only, so it stays out of the plan.
    for (const sessionId of latestIds) {
      const row = rowById.get(sessionId)
      if (row) tasks.push(warmLatestEvents(row))
    }

    for (const row of warmup.projectionRows) tasks.push(warmProjections(row))
    if (!isBackground) {
      for (const row of warmup.firstEventRows) tasks.push(warmFirstEvents(row))
    }

    await settle(tasks, budgetMs)

    const fileStatsById = await loadFileStats(allViews, requestedIds, fileWaitMs, { peekOnly: isBackground })
    const metricsAll = computeWorkspaceMetricsList({
      workspaces: allViews,
      sessionsByWorkspace: groups,
      archivedSessionIds: archived,
      includeArchived,
      fileStatsById,
      sessionsAvailable: loaded.available,
    })
    const metrics = requestedIds === null ? metricsAll : metricsAll.filter((entry) => requestedIds.has(entry.id))
    // Reconcile first so a Session that stopped running clears the preview and
    // releases its pump before that same response is serialized.
    reconcileLiveTargets(metricsAll)
    attachLivePayloads(metrics)
    for (const entry of metricsAll) {
      if (entry && entry.id) lastMetricsById.set(entry.id, entry)
    }
    return {
      allViews,
      selectedViews,
      allMetrics: metricsAll,
      metrics,
      fileStatsById,
      archived,
      sessionsAvailable: loaded.available,
      sessionsError: loaded.error,
    }
  }

  let initialTimer = 0
  let backgroundTimer = 0
  let warmPromise = null
  let started = false

  /**
   * Keep the Host caches warm gently without starving DSH cold startup.
   * Background ticks defer past boot, serialize heavy reads (concurrency=1),
   * cap projections to `backgroundWarmLimit`, skip full-history firstEvents,
   * and peek cached file stats instead of launching workspace disk walks.
   */
  async function warmOnce() {
    if (disposed) return null
    if (warmPromise) return warmPromise
    warmPromise = (async () => {
      try {
        const collected = await collect({
          mode: 'summary',
          includeArchived: false,
          fileWaitMs: 0,
          warmLimit: backgroundWarmLimit,
          background: true,
        })
        return collected
      } catch (error) {
        report('workspace-metrics-background-error', {
          message: String((error && error.message) || error).slice(0, 200),
        })
        return null
      } finally {
        warmPromise = null
      }
    })()
    return warmPromise
  }

  function start() {
    if (started || disposed) return
    started = true
    const tick = () => {
      if (disposed) return
      warmOnce().catch(() => {})
    }
    initialTimer = setTimeout(() => {
      initialTimer = 0
      tick()
    }, initialWarmDelayMs)
    if (initialTimer.unref) initialTimer.unref()
    backgroundTimer = setInterval(tick, backgroundIntervalMs)
    if (backgroundTimer.unref) backgroundTimer.unref()
    // A summary may already have recorded busy workspaces before the panel
    // asked the service to start; warm their pumps immediately.
    if (liveSelected.size > 0) armLiveTimer(0)
  }

  function stop() {
    started = false
    if (initialTimer) {
      clearTimeout(initialTimer)
      initialTimer = 0
    }
    if (backgroundTimer) {
      clearInterval(backgroundTimer)
      backgroundTimer = 0
    }
    clearLiveTimer()
  }

  function fingerprints(collected, overrideFilesById = null) {
    const filesById = new Map()
    for (const view of collected.allViews) {
      if (overrideFilesById && overrideFilesById.has(view.id)) {
        filesById.set(view.id, overrideFilesById.get(view.id) || [])
      } else {
        const stats = collected.fileStatsById.get(view.id)
        filesById.set(view.id, stats && Array.isArray(stats.files) ? stats.files : [])
      }
    }
    return workspaceFingerprint({
      workspaces: collected.allMetrics,
      archivedSessionIds: collected.archived,
      filesById,
      summaryRevision: cardSummary && typeof cardSummary.revision === 'function' ? cardSummary.revision() : 0,
    })
  }

  function warmArchivedCatalogParents(rows, scope, warmupProjectionRows, tasks, taskOptions = {}) {
    const inScopeIds = new Set(scope.inScope.map((r) => r && r.sessionId).filter(Boolean))
    const rowById = new Map(rows.filter((r) => r && r.sessionId).map((r) => [r.sessionId, r]))
    const warmParentIds = new Set(warmupProjectionRows.map((r) => r.sessionId))
    for (const sub of scope.subagents) {
      let cursor = sub && sub.parentSessionId ? sub.parentSessionId : null
      const seen = new Set([sub && sub.sessionId])
      while (cursor && !seen.has(cursor)) {
        seen.add(cursor)
        const parentRow = rowById.get(cursor)
        if (!parentRow) break
        if (
          !inScopeIds.has(parentRow.sessionId) &&
          !warmParentIds.has(parentRow.sessionId) &&
          (!Array.isArray(parentRow.catalog) || parentRow.catalog.length === 0)
        ) {
          warmParentIds.add(parentRow.sessionId)
          tasks.push(warmProjections(parentRow, Object.assign({ includeSubagents: true }, taskOptions)))
        }
        cursor = parentRow.parentSessionId || null
      }
    }
  }

  return {
    /**
     * Batch summary for every workspace (or `ids`).
     * @param {{includeArchived?:boolean, ids?:string[], budgetMs?:number, fileWaitMs?:number}} [options]
     * @returns {Promise<object>}
     */
    async summary(options = {}) {
      const includeArchived = options.includeArchived === true
      const idsKey = Array.isArray(options.ids) ? options.ids.map(String).filter(Boolean).slice().sort().join(',') : '*'
      const summaryKey = `${includeArchived ? 'all' : 'active'}|${idsKey}`
      const collected = await collect({ ...options, mode: 'summary', includeArchived })
      const revision = advanceRevisionMap(summaryRevisionState, summaryKey, fingerprints(collected))
      return {
        revision,
        includeArchived,
        sessionsAvailable: collected.sessionsAvailable,
        sessionsError: collected.sessionsError || null,
        generatedAt: now(),
        workspaces: collected.metrics,
      }
    },

    /**
     * Lazy session-level statistics for ONE workspace: no file data, no
     * counts of the whole profile and no logs. Archived Sessions are excluded
     * unless `includeArchived` is true; the returned `revision` is this
     * workspace's own counter so a preview refresh cannot disturb the batch
     * summary poll.
     * @param {{workspaceId:string, includeArchived?:boolean, budgetMs?:number}} [options]
     * @returns {Promise<{revision:number, workspaceId:string, includeArchived:boolean, sessions:object[]}>}
     */
    async sessions(options = {}) {
      if (disposed) throw new Error('workspace metrics service 已释放')
      const workspaceId = typeof options.workspaceId === 'string' ? options.workspaceId.trim() : ''
      if (!workspaceId) throw new Error('缺少 workspaceId')
      const includeArchived = options.includeArchived === true
      const budgetMs = clampBudget(options.budgetMs, summaryBudgetMs)
      await ensureBaseline()
      const allViews = viewList()
      if (!allViews.some((view) => view.id === workspaceId)) {
        throw new Error(`工作区不存在: ${workspaceId}`)
      }
      const archived = archivedList()
      const loaded = await loadRows()
      if (!loaded.available) {
        throw new Error(`session 列表不可用${loaded.error ? ': ' + loaded.error : ''}`)
      }
      const groups = groupSessionsByWorkspace(allViews, loaded.rows).groups
      markWorkspaceMembers(allViews, groups)
      const rows = groups.get(workspaceId) || []
      const scope = scopeSessionRows(rows, { archivedSessionIds: archived, includeArchived })
      const sorted = byUpdatedAtDesc(scope.inScope)
      // Unlike the batch summary, the session list also needs a child Session's
      // own figures: the preview groups them under the parent.
      const warmup = planSessionWarmup(sorted, {
        includeSubagents: true,
        warmLimit,
        isInflight: (key) => inflight.has(key),
      })
      const tasks = []
      // Live state first: the preview's orange/busy markers should not wait for
      // the historical projection backfill.
      for (const row of warmup.stateRows) tasks.push(warmState(row))
      for (const row of warmup.projectionRows) {
        tasks.push(warmProjections(row, { includeSubagents: true }))
      }
      for (const row of warmup.firstEventRows) {
        tasks.push(warmFirstEvents(row, { includeSubagents: true }))
      }
      warmArchivedCatalogParents(rows, scope, warmup.projectionRows, tasks)
      await settle(tasks, budgetMs)
      const catalogById = buildSubagentCatalogMap(loaded.rows)
      const pinned = pinnedList()
      const sessions = buildWorkspaceSessions({
        sessions: rows,
        archivedSessionIds: archived,
        pinnedSessionIds: pinned,
        includeArchived,
        catalogById,
      })
      const next = nextRevision(sessionsRevisionState.get(workspaceId), JSON.stringify(sessions))
      sessionsRevisionState.set(workspaceId, next)
      return {
        revision: next.revision,
        workspaceId,
        includeArchived,
        sessions,
      }
    },

    /**
     * Card payload for the visible/prefetched workspace ids.
     * @param {{ids?:string[], includeArchived?:boolean, limitFiles?:number, budgetMs?:number, fileWaitMs?:number}} [options]
     * @returns {Promise<object>}
     */
    async cards(options = {}) {
      const includeArchived = options.includeArchived === true
      const limitFiles = Math.min(
        MAX_CARD_FILE_LIMIT,
        Math.max(1, Math.floor(Number(options.limitFiles) || DEFAULT_CARD_FILE_LIMIT)),
      )
      const idsKey = Array.isArray(options.ids) ? options.ids.map(String).filter(Boolean).slice().sort().join(',') : '*'
      const cardsKey = `${includeArchived ? 'all' : 'active'}|${limitFiles}|${idsKey}`
      const collected = await collect({ ...options, mode: 'cards', includeArchived })
      const filesById = await loadCardFiles(
        collected.selectedViews,
        limitFiles,
        Number.isFinite(options.fileWaitMs) ? Math.max(0, Number(options.fileWaitMs)) : cardsFileWaitMs,
      )
      const cards = buildWorkspaceCards({
        workspaces: collected.selectedViews,
        metrics: collected.metrics,
        filesById,
        fileStatsById: collected.fileStatsById,
        providerId: fileProvider.id || 'latest-mtime',
        limitFiles,
        includeArchived,
        summaryForCard:
          cardSummary && typeof cardSummary.getCardSummary === 'function'
            ? (card) => cardSummary.getCardSummary(card)
            : null,
      })
      const cardFilesHash = JSON.stringify(
        cards.map((c) => [
          c.id,
          c.filesReady,
          (Array.isArray(c.files) ? c.files : []).map((f) => [f.path, f.name, f.mtime, f.size]),
          c.summary && c.summary.revision,
        ]),
      )
      const revision = advanceRevisionMap(
        cardsRevisionState,
        cardsKey,
        fingerprints(collected, filesById) + '|' + cardFilesHash,
      )
      return {
        revision,
        includeArchived,
        provider: fileProvider.id || 'latest-mtime',
        sessionsAvailable: collected.sessionsAvailable,
        sessionsError: collected.sessionsError || null,
        generatedAt: now(),
        cards,
      }
    },

    /**
     * Lazy M9.4 workspace preview payload for ONE selected workspace:
     * - up to 32 newest modified files from the bounded file index;
     * - all in-scope parent + multi-level subagent sessions with their latest
     *   messages, error state, optional Host live preview and cached per-session
     *   AI summaries.
     *
     * Two-stage progressive warmup:
     * - `stage: 'fast'` prioritizes live states, Top-6 parent cards, hovered/
     *   focused targets and active subagent states inside a tight budget, and
     *   schedules remaining parents/idle subagents in background;
     * - `stage: 'full'` (default) runs priority items on the interactive lane
     *   and continues backfilling remaining items without `warmFirstEvents` or
     *   unused leaf-subagent `projections`.
     *
     * Uses its own per-workspace revision map so preview refreshes never
     * disturb the batch `workspaceMetrics` revision counter.
     */
    async preview(options = {}) {
      if (disposed) throw new Error('workspace metrics service 已释放')
      const workspaceId = typeof options.workspaceId === 'string' ? options.workspaceId.trim() : ''
      if (!workspaceId) throw new Error('缺少 workspaceId')
      const includeArchived = options.includeArchived === true
      const stage = options.stage === 'fast' ? 'fast' : 'full'
      const focusedSessionId = typeof options.focusedSessionId === 'string' ? options.focusedSessionId.trim() : ''
      const subagentView =
        options.subagentView === 'wide' || options.subagentView === 'dense' ? options.subagentView : 'names'
      const prioritySet = new Set()
      if (focusedSessionId) prioritySet.add(focusedSessionId)
      if (Array.isArray(options.prioritySessionIds)) {
        for (const rawId of options.prioritySessionIds) {
          const sid = typeof rawId === 'string' ? rawId.trim() : ''
          if (!sid) continue
          prioritySet.add(sid)
          if (prioritySet.size >= 16) break
        }
      }
      const limitFiles = Math.min(
        MAX_PREVIEW_FILE_LIMIT,
        Math.max(1, Math.floor(Number(options.limitFiles) || MAX_PREVIEW_FILE_LIMIT)),
      )
      const budgetMs = clampBudget(
        options.budgetMs,
        stage === 'fast' ? FAST_PREVIEW_BUDGET_MS : DEFAULT_PREVIEW_BUDGET_MS,
      )
      const fileWaitMs = clampBudget(
        options.fileWaitMs,
        stage === 'fast' ? FAST_PREVIEW_FILE_WAIT_MS : summaryFileWaitMs,
      )

      if (activePreviewWorkspaceId && activePreviewWorkspaceId !== workspaceId) {
        cancelQueuedPreviewTasks(workspaceId)
      }
      activePreviewWorkspaceId = workspaceId

      await ensureBaseline()
      const allViews = viewList()
      const targetView = allViews.find((view) => view.id === workspaceId)
      if (!targetView) {
        throw new Error(`工作区不存在: ${workspaceId}`)
      }
      const archived = archivedList()
      const loaded = await loadRows({ allowCached: true })
      if (!loaded.available) {
        throw new Error(`session 列表不可用${loaded.error ? ': ' + loaded.error : ''}`)
      }
      const groups = groupSessionsByWorkspace(allViews, loaded.rows).groups
      markWorkspaceMembers(allViews, groups)
      const rows = groups.get(workspaceId) || []
      const scope = scopeSessionRows(rows, { archivedSessionIds: archived, includeArchived })
      const pinned = pinnedList()
      const pinOrder = pinnedOrderMap(pinned)

      const ordinarySorted = scope.ordinary.slice().sort((left, right) => {
        const leftPri = prioritySet.has(left.sessionId) ? 1 : 0
        const rightPri = prioritySet.has(right.sessionId) ? 1 : 0
        if (rightPri !== leftPri) return rightPri - leftPri
        const leftPin = pinOrder.has(left.sessionId) ? pinOrder.get(left.sessionId) : -1
        const rightPin = pinOrder.has(right.sessionId) ? pinOrder.get(right.sessionId) : -1
        if (leftPin >= 0 && rightPin >= 0 && leftPin !== rightPin) return leftPin - rightPin
        if (leftPin >= 0 && rightPin < 0) return -1
        if (leftPin < 0 && rightPin >= 0) return 1
        const leftRun = left.running ? 1 : 0
        const rightRun = right.running ? 1 : 0
        if (rightRun !== leftRun) return rightRun - leftRun
        return finite(right.updatedAt) - finite(left.updatedAt)
      })
      const subagentSorted = scope.subagents.slice().sort((left, right) => {
        const leftPri = prioritySet.has(left.sessionId) ? 1 : 0
        const rightPri = prioritySet.has(right.sessionId) ? 1 : 0
        if (rightPri !== leftPri) return rightPri - leftPri
        const leftRun = left.running ? 1 : 0
        const rightRun = right.running ? 1 : 0
        if (rightRun !== leftRun) return rightRun - leftRun
        return finite(right.updatedAt) - finite(left.updatedAt)
      })

      const parentSubagentIds = new Set()
      for (const sub of scope.subagents) {
        if (sub && sub.parentSessionId) parentSubagentIds.add(sub.parentSessionId)
      }

      const highTaskOpts = { priority: 'high', previewWorkspaceId: workspaceId }
      const lowTaskOpts = { priority: 'low', previewWorkspaceId: workspaceId }
      const highTasks = []
      const deferredFactories = []

      for (const row of scope.inScope) {
        if (row && (row.running || row.agentAvailable)) {
          highTasks.push(warmState(row, highTaskOpts))
        }
      }

      warmArchivedCatalogParents(rows, scope, [], highTasks, highTaskOpts)
      for (const sub of subagentSorted) {
        if (parentSubagentIds.has(sub.sessionId) && (!Array.isArray(sub.catalog) || sub.catalog.length === 0)) {
          highTasks.push(warmProjections(sub, Object.assign({ includeSubagents: true }, highTaskOpts)))
        }
      }

      const activeOrdinary = ordinarySorted
        .filter((row) => row && (row.blank !== true || row.running))
        .slice(0, warmLimit)
      for (let idx = 0; idx < activeOrdinary.length; idx += 1) {
        const row = activeOrdinary[idx]
        const isPriority = idx < PREVIEW_PRIORITY_PARENTS || row.running || prioritySet.has(row.sessionId)
        if (isPriority || stage !== 'fast') {
          highTasks.push(warmLatestEvents(row, highTaskOpts))
          if (row.blank !== true) highTasks.push(warmProjections(row, highTaskOpts))
        } else {
          deferredFactories.push(() => warmLatestEvents(row, lowTaskOpts))
          if (row.blank !== true) deferredFactories.push(() => warmProjections(row, lowTaskOpts))
        }
      }

      const activeSubagents = subagentSorted
        .filter((row) => row && (row.blank !== true || row.running))
        .slice(0, Math.min(warmLimit, PREVIEW_BACKFILL_SUBAGENTS))
      let wideCount = 0
      for (const sub of activeSubagents) {
        const isPriority =
          sub.running === true ||
          sub.agentAvailable === true ||
          prioritySet.has(sub.sessionId) ||
          (subagentView === 'wide' && wideCount < PREVIEW_WIDE_SUBAGENTS)
        if (subagentView === 'wide' && sub.blank !== true) wideCount += 1
        if (isPriority) {
          highTasks.push(warmLatestEvents(sub, highTaskOpts))
        } else {
          deferredFactories.push(() => warmLatestEvents(sub, lowTaskOpts))
        }
      }

      if (stage === 'fast') {
        await settle(highTasks, budgetMs)
        for (const startDeferred of deferredFactories) track(startDeferred())
      } else {
        for (const startDeferred of deferredFactories) highTasks.push(startDeferred())
        await settle(highTasks, budgetMs)
      }

      let fileStats = pendingFileStats()
      try {
        fileStats = normalizeFileStats(await fileIndex.get(targetView.path, { waitMs: fileWaitMs }))
      } catch (error) {
        fileStats = pendingFileStats(String((error && error.message) || error))
      }

      const liveBySessionId = new Map()
      if (liveAvailable) {
        for (const entry of liveEntries.values()) {
          if (!entry || !entry.sessionId) continue
          const payload = livePayload(entry)
          if (payload) liveBySessionId.set(entry.sessionId, payload)
        }
      }

      const unhydratedIds = new Set()
      for (const row of scope.inScope) {
        if (!row || !row.sessionId || row.blank === true) continue
        const hasTail =
          row.latestPageLoaded === true ||
          (row.latestPageAsOf !== null && row.latestPageAsOf !== undefined) ||
          row.latestUserText !== null ||
          row.latestAssistantText !== null ||
          (Array.isArray(row.outline) && row.outline.length > 0)
        if (!hasTail) unhydratedIds.add(row.sessionId)
      }

      const catalogById = buildSubagentCatalogMap(loaded.rows)
      const preview = buildWorkspacePreview({
        workspace: targetView,
        sessions: rows,
        archivedSessionIds: archived,
        pinnedSessionIds: pinned,
        includeArchived,
        catalogById,
        fileStats,
        limitFiles,
        liveBySessionId,
        unhydratedIds,
        summaryForSession:
          cardSummary && typeof cardSummary.getSessionSummary === 'function'
            ? (info) => cardSummary.getSessionSummary(info)
            : null,
      })

      const parentsNeedHydration = activeOrdinary.some(
        (row) => unhydratedIds.has(row.sessionId) || (row.blank !== true && !row.stats && !row.statsUnavailable),
      )
      const subagentsNeedHydration = activeSubagents.some((row) => unhydratedIds.has(row.sessionId))
      const hydrationPending = Boolean(!preview.filesReady || parentsNeedHydration || subagentsNeedHydration)

      const summaryRev = cardSummary && typeof cardSummary.revision === 'function' ? cardSummary.revision() : 0
      const fpDigest = crypto
        .createHash('sha1')
        .update(JSON.stringify({ preview, summaryRev, hydrationPending }))
        .digest('hex')
      const existingPrev = previewRevisionState.get(workspaceId)
      if (existingPrev) previewRevisionState.delete(workspaceId)
      const next = nextRevision(existingPrev, fpDigest)
      previewRevisionState.set(workspaceId, next)
      while (previewRevisionState.size > 64) {
        const oldestKey = previewRevisionState.keys().next().value
        if (oldestKey === undefined) break
        previewRevisionState.delete(oldestKey)
      }
      const since = Number(options.sinceRevision)
      if (Number.isFinite(since) && since === next.revision) {
        return {
          revision: next.revision,
          workspaceId,
          path: preview.path,
          title: preview.title,
          includeArchived,
          unchanged: true,
          hydrationPending,
          filesReady: preview.filesReady,
          files: [],
          sessions: [],
        }
      }
      return Object.assign({ revision: next.revision, unchanged: false, hydrationPending }, preview)
    },

    /** Resolve one specific session's context for M9.4 per-session AI summarization. */
    async sessionContext(workspaceId, sessionId) {
      const wsId = typeof workspaceId === 'string' ? workspaceId.trim() : ''
      const sid = typeof sessionId === 'string' ? sessionId.trim() : ''
      if (!wsId || !sid) return null
      await ensureBaseline()
      const allViews = viewList()
      const loaded = await loadRows()
      if (!loaded.available) return null
      const groups = groupSessionsByWorkspace(allViews, loaded.rows).groups
      markWorkspaceMembers(allViews, groups)
      const rows = groups.get(wsId) || []
      const target = rows.find((row) => row && row.sessionId === sid)
      if (!target) return null
      if (!target.latestAssistantText) {
        await settle([warmLatestEvents(target)], summaryBudgetMs)
      }
      const latestAssistantText = target.latestAssistantText || target.latestAssistantLine || null
      const latestAssistantSeq = Number.isFinite(target.latestAssistantSeq) ? target.latestAssistantSeq : null
      const latestAssistantChars =
        Number.isFinite(target.latestAssistantChars) && target.latestAssistantChars > 0
          ? target.latestAssistantChars
          : latestAssistantText
            ? latestAssistantText.length
            : null
      return {
        workspaceId: wsId,
        sessionId: sid,
        latestSessionId: sid,
        latestAssistantText,
        latestAssistantSeq,
        latestAssistantChars,
        busy: target.running === true,
      }
    },

    /** Resolve one workspace's latest card context for M9.3-sum on-demand summarization. */
    async cardContext(workspaceId) {
      const id = typeof workspaceId === 'string' ? workspaceId.trim() : ''
      if (!id) return null
      let entry = lastMetricsById.get(id) || null
      if (!entry || !entry.latestAssistantText) {
        try {
          const collected = await collect({ ids: [id], mode: 'cards', includeArchived: false, fileWaitMs: 0 })
          entry = collected.metrics.find((item) => item && item.id === id) || entry
        } catch {
          /* Best effort. */
        }
      }
      if (!entry) return null
      return {
        workspaceId: id,
        latestSessionId: entry.latestSession ? entry.latestSession.id : null,
        latestAssistantText: entry.latestAssistantText || null,
        latestAssistantSeq: Number.isFinite(entry.latestAssistantSeq) ? entry.latestAssistantSeq : null,
        latestAssistantChars: Number.isFinite(entry.latestAssistantChars) ? entry.latestAssistantChars : null,
        busy: Boolean(entry.status && entry.status.busy === true),
      }
    },

    /**
     * Resolve parent sessions and enriched subagent rows for one workspace
     * (M9.5-S1 supervisor briefing tab). Read-only with bounded state/catalog
     * warmup.
     */
    async briefingContext(workspaceId, options = {}) {
      if (disposed) return null
      const id = typeof workspaceId === 'string' ? workspaceId.trim() : ''
      if (!id) return null
      const includeArchived = options && options.includeArchived === true
      const requestedSessionId =
        options && typeof options.sessionId === 'string' && options.sessionId.trim() ? options.sessionId.trim() : ''
      const budgetMs = clampBudget(options && options.budgetMs, 600)
      await ensureBaseline()
      const allViews = viewList()
      const targetView = allViews.find((view) => view.id === id)
      if (!targetView) return null
      const archived = archivedList()
      const loaded = await loadRows({ allowCached: true })
      if (!loaded.available) return null
      const groups = groupSessionsByWorkspace(allViews, loaded.rows).groups
      markWorkspaceMembers(allViews, groups)
      const rows = groups.get(id) || []
      const scope = scopeSessionRows(rows, { archivedSessionIds: archived, includeArchived })
      const sorted = byUpdatedAtDesc(scope.inScope)
      const warmup = planSessionWarmup(sorted, {
        includeSubagents: true,
        warmLimit: 25,
        isInflight: (key) => inflight.has(key),
      })
      const tasks = []
      for (const row of warmup.stateRows) tasks.push(warmState(row))
      for (const row of warmup.projectionRows.slice(0, 12)) {
        tasks.push(warmProjections(row, { includeSubagents: true }))
      }
      warmArchivedCatalogParents(rows, scope, warmup.projectionRows, tasks)
      await settle(tasks, budgetMs)

      const catalogById = buildSubagentCatalogMap(loaded.rows)
      const rowById = new Map(rows.filter((r) => r && r.sessionId).map((r) => [r.sessionId, r]))
      const liveBySessionId = new Map()
      if (liveAvailable) {
        for (const entry of liveEntries.values()) {
          if (!entry || !entry.sessionId) continue
          const payload = livePayload(entry)
          if (payload) liveBySessionId.set(entry.sessionId, payload)
        }
      }

      const ordinarySorted = byUpdatedAtDesc(scope.ordinary.filter((row) => row && row.blank !== true))
      let matchedParentId = null
      let parentRows = ordinarySorted.slice(0, 5)
      if (requestedSessionId) {
        const matched = scope.ordinary.find((row) => row && row.sessionId === requestedSessionId)
        if (matched) {
          matchedParentId = matched.sessionId
          parentRows = matched.blank === true ? [] : [matched]
        }
      }
      const parentSessions = parentRows.map((row) => ({
        sessionId: row.sessionId,
        title: row.title || null,
        updatedAt: finite(row.updatedAt),
        asOfSeq: row.detailAsOfSeq ?? row.asOfSeq ?? null,
        running: row.running === true,
      }))

      function resolveSubagentChain(row) {
        let depth = 1
        let rootSessionId = null
        let cursor = row.parentSessionId || null
        const seen = new Set([row.sessionId])
        for (let hop = 0; hop < 6 && cursor; hop += 1) {
          if (seen.has(cursor)) break
          seen.add(cursor)
          const parentRow = rowById.get(cursor)
          if (!parentRow) {
            if (!rootSessionId) rootSessionId = cursor
            break
          }
          if (!isSubagentSession(parentRow)) {
            rootSessionId = parentRow.sessionId
            break
          }
          depth += 1
          cursor = parentRow.parentSessionId || null
        }
        const immParent = row.parentSessionId ? rowById.get(row.parentSessionId) || null : null
        const immCat = row.parentSessionId ? catalogById.get(row.parentSessionId) || null : null
        const parentTitle = (immCat && (immCat.label || immCat.name)) || (immParent && immParent.title) || null
        return { depth, rootSessionId, parentTitle }
      }

      const subagentCandidates = []
      for (const row of scope.subagents) {
        if (!row || !row.sessionId) continue
        const chain = resolveSubagentChain(row)
        if (matchedParentId && chain.rootSessionId !== matchedParentId && row.parentSessionId !== matchedParentId) {
          continue
        }
        const cat = catalogById.get(row.sessionId) || null
        const pendingInput = row.state && Array.isArray(row.state.pendingInput) ? row.state.pendingInput : []
        subagentCandidates.push({
          sessionId: row.sessionId,
          title: row.title || null,
          subagentLabel: (cat && cat.label) || null,
          subagentName: (cat && cat.name) || null,
          parentSessionId: row.parentSessionId || null,
          parentTitle: chain.parentTitle,
          rootSessionId: chain.rootSessionId,
          depth: chain.depth,
          running: row.running === true,
          pending: pendingInput.length > 0 || Boolean(row.state && row.state.pending === true),
          error: row.lastError === true,
          updatedAt: finite(row.updatedAt),
          asOfSeq: row.detailAsOfSeq ?? row.asOfSeq ?? null,
          live: liveBySessionId.get(row.sessionId) || null,
        })
      }
      subagentCandidates.sort((left, right) => {
        const leftActive = left.running ? 2 : left.pending ? 1 : 0
        const rightActive = right.running ? 2 : right.pending ? 1 : 0
        if (rightActive !== leftActive) return rightActive - leftActive
        if (right.updatedAt !== left.updatedAt) return right.updatedAt - left.updatedAt
        return String(left.sessionId).localeCompare(String(right.sessionId))
      })

      return {
        workspace: {
          id: targetView.id,
          path: targetView.path,
          title: targetView.title || '',
        },
        focusedSessionId: matchedParentId,
        parentSessions,
        subagents: subagentCandidates.slice(0, 20),
      }
    },

    /**
     * Collect every session across ALL workspaces that currently reports a
     * non-empty `pendingInput` in Host `sessionController.state()` (M9.5-S1).
     */
    async pendingSessions(options = {}) {
      if (disposed) return { items: [], generatedAt: now() }
      const budgetMs = clampBudget(options && options.budgetMs, 400)
      await ensureBaseline()
      const allViews = viewList()
      const viewById = new Map(allViews.map((view) => [view.id, view]))
      const loaded = await loadRows({ allowCached: true })
      if (!loaded.available) {
        return { items: [], generatedAt: now(), error: loaded.error || null }
      }
      const groups = groupSessionsByWorkspace(allViews, loaded.rows).groups
      markWorkspaceMembers(allViews, groups)
      const tasks = []
      for (const row of loaded.rows) {
        if (row && (row.running || row.agentAvailable)) tasks.push(warmState(row))
      }
      await settle(tasks, budgetMs)
      const catalogById = buildSubagentCatalogMap(loaded.rows)
      const items = []
      for (const [wsId, wsRows] of groups) {
        const view = viewById.get(wsId)
        if (!view) continue
        for (const row of wsRows) {
          if (!row || !row.sessionId) continue
          const pendingInput = row.state && Array.isArray(row.state.pendingInput) ? row.state.pendingInput : []
          if (pendingInput.length === 0) continue
          const cat = catalogById.get(row.sessionId) || null
          const subagent = isSubagentSession(row)
          items.push({
            sessionId: row.sessionId,
            workspaceId: view.id,
            workspaceTitle: view.title || '',
            workspacePath: view.path,
            sessionTitle: (subagent && cat && (cat.label || cat.name)) || row.title || null,
            isSubagent: subagent,
            parentSessionId: row.parentSessionId || null,
            subagentLabel: (cat && cat.label) || null,
            subagentName: (cat && cat.name) || null,
            pendingInput: pendingInput.slice(),
            updatedAt: finite(row.updatedAt),
          })
        }
      }
      return { items, generatedAt: now() }
    },

    /**
     * Collect ordinary session metadata across workspaces (or one workspaceId)
     * for M9.5-S2 stale-session scanning. Never includes subagents or hidden
     * router paths.
     */
    async allOrdinarySessions(options = {}) {
      if (disposed) return []
      await ensureBaseline()
      const allViews = viewList()
      const viewById = new Map(allViews.map((view) => [view.id, view]))
      const archivedSet = new Set(archivedList())
      const pinnedSet = new Set(pinnedList())
      const filterWsId =
        options && typeof options.workspaceId === 'string' && options.workspaceId.trim()
          ? options.workspaceId.trim()
          : null
      const loaded = await loadRows()
      if (!loaded.available) return []
      const groups = groupSessionsByWorkspace(allViews, loaded.rows).groups
      markWorkspaceMembers(allViews, groups)

      const result = []
      const seenIds = new Set()
      for (const [wsId, wsRows] of groups) {
        if (filterWsId && wsId !== filterWsId) continue
        const view = viewById.get(wsId)
        if (!view) continue
        for (const row of wsRows) {
          if (!row || !row.sessionId || seenIds.has(row.sessionId)) continue
          seenIds.add(row.sessionId)
          if (isSubagentSession(row)) continue
          const pendingInput = row.state && Array.isArray(row.state.pendingInput) ? row.state.pendingInput : []
          const turnCount =
            row.stats && Number.isFinite(Number(row.stats.turns))
              ? Number(row.stats.turns)
              : row.stats && Number.isFinite(Number(row.stats.turnCount))
                ? Number(row.stats.turnCount)
                : null
          result.push({
            sessionId: row.sessionId,
            title: row.title || null,
            workspaceId: view.id,
            workspaceTitle: view.title || '',
            workspacePath: view.path,
            updatedAt: finite(row.updatedAt),
            archived: archivedSet.has(row.sessionId),
            pinned: pinnedSet.has(row.sessionId),
            running: row.running === true,
            blank: row.blank === true,
            pending: pendingInput.length > 0 || Boolean(row.state && row.state.pending === true),
            pendingInput: pendingInput.slice(),
            isSubagent: false,
            workspaceMember: row.workspaceMember === true,
            parentSessionId: row.parentSessionId || null,
            turnCount,
          })
        }
      }
      return result
    },

    /** Invalidate file-index entries touched by a plugin file mutation. */
    invalidatePaths(paths) {
      try {
        fileIndex.invalidate(paths)
        for (const [key, entry] of cardsRevisionState) {
          if (entry) cardsRevisionState.set(key, { revision: entry.revision, fingerprint: '' })
        }
      } catch (error) {
        report('workspace-metrics-invalidate-error', { message: String((error && error.message) || error) })
      }
    },

    /** Invalidate every workspace file index (trash restore/empty, bulk edits). */
    invalidateAll() {
      try {
        if (typeof fileIndex.invalidateAll === 'function') fileIndex.invalidateAll()
        for (const [key, entry] of cardsRevisionState) {
          if (entry) cardsRevisionState.set(key, { revision: entry.revision, fingerprint: '' })
        }
      } catch (error) {
        report('workspace-metrics-invalidate-error', { message: String((error && error.message) || error) })
      }
    },

    /** Clear cached session/preview revision fingerprints while preserving monotonic revisions. */
    invalidateSessions() {
      listGeneration += 1
      lastRawList = null
      inflightListPromise = null
      for (const [key, entry] of sessionsRevisionState) {
        if (entry) sessionsRevisionState.set(key, { revision: entry.revision, fingerprint: '' })
      }
      for (const [key, entry] of previewRevisionState) {
        if (entry) previewRevisionState.set(key, { revision: entry.revision, fingerprint: '' })
      }
      for (const [key, entry] of summaryRevisionState) {
        if (entry) summaryRevisionState.set(key, { revision: entry.revision, fingerprint: '' })
      }
      for (const [key, entry] of cardsRevisionState) {
        if (entry) cardsRevisionState.set(key, { revision: entry.revision, fingerprint: '' })
      }
    },

    /** Start the Host-side background warm loop (does not require a panel). */
    start,
    /** Stop the background warm loop. */
    stop,

    /** Wait for every background warmup started by this service (tests). */
    async idle() {
      if (warmPromise) {
        try {
          await warmPromise
        } catch {
          /* reported by warmOnce */
        }
      }
      while (background.size > 0) {
        await Promise.all(Array.from(background))
      }
    },

    /** Release caches, stop the live pumps/timers and abort file scans. */
    dispose() {
      disposed = true
      stop()
      // Stop every warm pump this service created. Borrowed pumps belong to a
      // client `sessionFollow` and are only drained; targets that never reached
      // a tick have no pump of their own.
      const liveSessions = new Set()
      for (const entry of liveEntries.values()) {
        if (entry.started && entry.owned) liveSessions.add(entry.sessionId)
      }
      liveEntries.clear()
      liveTargets.clear()
      liveSelected.clear()
      if (liveStop) {
        for (const sessionId of liveSessions) {
          try {
            const value = liveStop(sessionId)
            if (value && typeof value.catch === 'function') value.catch(() => null)
          } catch (error) {
            reportLiveError(error, { sessionId })
          }
        }
      }
      for (const promise of inflight.values()) {
        // The underlying API call owns its AbortSignal; awaiting is not needed.
        promise.catch?.(() => null)
      }
      inflight.clear()
      inflightJobs.clear()
      lastRawList = null
      details.clear()
      lastMetricsById.clear()
      sessionsRevisionState.clear()
      previewRevisionState.clear()
      try {
        if (typeof fileIndex.dispose === 'function') fileIndex.dispose()
        else if (typeof fileIndex.invalidateAll === 'function') fileIndex.invalidateAll()
      } catch {
        // Best effort.
      }
    },
  }
}

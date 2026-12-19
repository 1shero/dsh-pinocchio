/**
 * Host-side Workspace Schedule aggregation & detail service (`lib/workspace-schedule-service.js`).
 *
 * Responsibilities:
 * - Pre-filter candidate sessions across the combined main-range + mini-month envelope;
 * - Serve unchanged completed sessions directly from SQLite `schedule_turn_index` (0 `events` calls);
 * - Scan stale/running sessions with bounded global concurrency (2) and time budget (default 1500ms),
 *   prioritizing main-range sessions first and returning `partial: true` on budget exhaustion;
 * - Use `aiSidechatStore` unpromoted records (`promoted !== true`) as the sole `isSidechat` truth
 *   source (never `session_forks.is_sidechat === 1`), exempting unpromoted Sidechats from internal
 *   temp hiding when `includeSidechat === true` and attributing them to their recorded workspace;
 * - Retrieve on-demand per-turn detail for the anchored detail popover (`getScheduleDetail`).
 */
import path from 'node:path'
import { extractTurnsFromEventRecords } from './ai-phase-service.js'
import { SCHEDULE_INDEX_SCHEMA_VERSION } from './ai-turn-summary-store.js'
import { classifyInternalWorkspaces } from './internal-workspaces.js'
import { buildSessionAddress, normalizeSessionOrigin } from './host-compat.js'
import {
  expandHiddenWithDescendants,
  isSubagentSession,
  normalizePathKey,
  readProjectionTitle,
} from './workspace-metrics.js'
import {
  analyzeCrossSessionTurnOwnership,
  assignCollisionFreeSwatches,
  buildMonthPips,
  buildSessionScheduleBlocks,
  defaultSwatchForWorkspaceKey,
  filterForkInheritedTurns,
  foldSystemWakeupTurns,
} from './workspace-schedule.js'
import { isWorkspacePermanentlyExcluded, matchesHiddenTitleKeyword, sanitizeScheduleSettings } from './settings.js'

const DEFAULT_BUDGET_MS = 1500
const MAX_BUDGET_MS = 8000
const GLOBAL_MAX_SCAN_CONCURRENCY = 4
const HEAVY_SESSION_SEQ_THRESHOLD = 3000
const INFLIGHT_WAIT_CAP_MS = 800
const LIST_CALL_TIMEOUT_MS = 15000
const EVENT_CALL_TIMEOUT_MS = 25000
const SCAN_ERROR_COOLDOWN_MS = 30000
const PERMANENT_ERROR_COOLDOWN_MS = 10 * 60_000
const PERMANENT_SCAN_ERROR_RE = /corrupt|zstandard|invalid.*log/i
const MAX_FAILED_COOLDOWN_ENTRIES = 1000
const ORPHAN_PRUNE_INTERVAL_MS = 10 * 60_000
const MAX_WARM_CACHE_ENTRIES = 4
const MAX_EVENT_PAGES = 60
const EVENT_PAGE_MAX_MESSAGES = 2000
const DETAIL_USER_MAX_CHARS = 500
const DETAIL_REPLY_MAX_CHARS = 320
const BUDGET_TIMEOUT = Symbol('schedule-budget-timeout')

function makeTimeoutSignal(ms) {
  const timeout = Math.max(500, Math.floor(Number(ms) || EVENT_CALL_TIMEOUT_MS))
  try {
    return AbortSignal.timeout(timeout)
  } catch {
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), timeout)
    if (timer && typeof timer.unref === 'function') timer.unref()
    return ac.signal
  }
}

function resolveDep(dep) {
  return typeof dep === 'function' ? dep() : dep
}

function asNonNegNum(value) {
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? n : null
}

function clampChars(text, maxChars) {
  const clean = String(text == null ? '' : text)
    .replace(/\r\n?/g, '\n')
    .trim()
  if (!clean) return ''
  const chars = Array.from(clean)
  return chars.length <= maxChars ? clean : chars.slice(0, maxChars).join('')
}

function normalizeIdSet(value) {
  const out = new Set()
  if (!value) return out
  if (value instanceof Set) {
    for (const id of value) {
      if (typeof id === 'string' && id) out.add(id)
    }
    return out
  }
  if (Array.isArray(value)) {
    for (const id of value) {
      if (typeof id === 'string' && id) out.add(id)
    }
  }
  return out
}

function extractListRows(raw) {
  if (Array.isArray(raw)) return raw
  if (raw && typeof raw === 'object') {
    if (Array.isArray(raw.sessions)) return raw.sessions
    if (Array.isArray(raw.items)) return raw.items
  }
  return []
}

function basenameSafe(rawPath) {
  const clean = String(rawPath || '').replace(/[\\/]+$/, '')
  if (!clean) return ''
  const winBase = path.win32.basename(clean)
  return winBase || clean
}

function normalizeWorkspaceViewList(raw) {
  const out = []
  const seen = new Set()
  for (const w of Array.isArray(raw) ? raw : []) {
    if (!w || typeof w !== 'object' || typeof w.path !== 'string' || !w.path) continue
    const id = String(w.id || w.workspaceId || w.path)
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push({
      id,
      workspaceId: String(w.workspaceId || '').trim(),
      parentWorkspaceId: String(w.parentWorkspaceId || w.parentId || '').trim(),
      path: w.path,
      pathKey: normalizePathKey(w.path),
      name:
        (typeof w.title === 'string' && w.title.trim()) ||
        (typeof w.name === 'string' && w.name.trim()) ||
        basenameSafe(w.path) ||
        w.path,
      createdAt: asNonNegNum(w.createdAt),
      updatedAt: asNonNegNum(w.updatedAt),
      sessionIds: Array.isArray(w.sessionIds) ? w.sessionIds.filter((s) => typeof s === 'string' && s) : [],
    })
  }
  return out
}

function normalizeSessionRow(item) {
  if (!item || typeof item !== 'object' || typeof item.sessionId !== 'string' || !item.sessionId) return null
  const projections = item.projections && typeof item.projections === 'object' ? item.projections : null
  const values = projections && projections.values && typeof projections.values === 'object' ? projections.values : null
  const metadata =
    values && values.sessionListMetadata && typeof values.sessionListMetadata === 'object'
      ? values.sessionListMetadata
      : null
  const createdAt = asNonNegNum(item.createdAt)
  const updatedAt = asNonNegNum(item.updatedAt) ?? asNonNegNum(metadata && metadata.lastPromptAt) ?? createdAt ?? 0
  return {
    sessionId: item.sessionId,
    cwd: typeof item.cwd === 'string' && item.cwd ? item.cwd : '',
    title: readProjectionTitle(values) || (typeof item.title === 'string' && item.title.trim()) || '',
    running: item.running === true,
    blank: item.blank === true || Boolean(metadata && metadata.blank),
    createdAt,
    updatedAt,
    parentSessionId: typeof item.parentSessionId === 'string' && item.parentSessionId ? item.parentSessionId : null,
    origin: normalizeSessionOrigin(item.origin),
    asOfSeq: asNonNegNum(projections && projections.asOfSeq),
    workspaceMember: false,
    isSidechat: false,
  }
}

async function loadSessionTurnsFromEvents(
  ctrl,
  sessionOrRow,
  timeoutMs = EVENT_CALL_TIMEOUT_MS,
  { stopAtSeq = 0 } = {},
) {
  const address = buildSessionAddress(sessionOrRow)
  const sessionId = address.kind === 'subagent' ? address.childSessionId : address.sessionId
  if (!ctrl || typeof ctrl.events !== 'function' || !sessionId) {
    return { turns: [], maxSeq: 0, complete: true }
  }
  const stopSeq = Math.max(0, Math.floor(Number(stopAtSeq) || 0))
  const collected = []
  const seenSeqs = new Set()
  let beforeSeq = undefined
  let maxSeq = 0
  let complete = true

  for (let page = 0; page < MAX_EVENT_PAGES; page += 1) {
    const req = {
      address,
      maxMessages: EVENT_PAGE_MAX_MESSAGES,
    }
    if (beforeSeq !== undefined) req.beforeSeq = beforeSeq
    const res = await ctrl.events(req, makeTimeoutSignal(timeoutMs))
    const records = Array.isArray(res) ? res : Array.isArray(res && res.records) ? res.records : []
    if (records.length === 0) break
    let minSeq = Infinity
    for (const rec of records) {
      const s = Math.max(0, Math.floor(Number((rec && (rec.seq ?? (rec.event && rec.event.seq))) || 0)))
      if (s > 0 && s < minSeq) minSeq = s
      if (s > maxSeq) maxSeq = s
      if (stopSeq > 0 && s > 0 && s <= stopSeq) continue
      if (s > 0 && seenSeqs.has(s)) continue
      if (s > 0) seenSeqs.add(s)
      collected.push(rec)
    }
    const hasMore = Boolean(res && !Array.isArray(res) && res.hasMore)
    if (stopSeq > 0 && Number.isFinite(minSeq) && minSeq <= stopSeq) {
      break
    }
    if (!hasMore || !Number.isFinite(minSeq) || minSeq <= 1 || (beforeSeq !== undefined && minSeq >= beforeSeq)) {
      break
    }
    if (page === MAX_EVENT_PAGES - 1) {
      complete = false
    }
    beforeSeq = minSeq
  }

  collected.sort((a, b) => {
    const sa = Number((a && (a.seq ?? (a.event && a.event.seq))) || 0)
    const sb = Number((b && (b.seq ?? (b.event && b.event.seq))) || 0)
    return sa - sb
  })
  const turns = extractTurnsFromEventRecords(collected, { includeInFlight: true })
  return { turns, maxSeq, complete }
}

function collectTurnFiles(turn) {
  const seen = new Set()
  const files = []
  for (const f of Array.isArray(turn.createdFiles) ? turn.createdFiles : []) {
    if (f && !seen.has(f)) {
      seen.add(f)
      files.push(String(f))
    }
  }
  for (const f of Array.isArray(turn.modifiedFiles) ? turn.modifiedFiles : []) {
    if (f && !seen.has(f)) {
      seen.add(f)
      files.push(String(f))
    }
  }
  return files
}

function matchWorkspaceForPath(rawPath, viewsByPathKey, viewsList) {
  const key = normalizePathKey(rawPath)
  if (!key) return null
  if (viewsByPathKey.has(key)) return viewsByPathKey.get(key)
  let best = null
  let bestLen = 0
  for (const w of viewsList) {
    if (w.pathKey && key.startsWith(`${w.pathKey}/`) && w.pathKey.length > bestLen) {
      best = w
      bestLen = w.pathKey.length
    }
  }
  return best
}

function clampBudgetMs(raw) {
  if (raw === undefined || raw === null) return DEFAULT_BUDGET_MS
  const n = Number(raw)
  if (!Number.isFinite(n) || n < 0) return DEFAULT_BUDGET_MS
  return Math.min(MAX_BUDGET_MS, Math.floor(n))
}

export function createWorkspaceScheduleService(deps = {}) {
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now()
  const onLog = typeof deps.onLog === 'function' ? deps.onLog : null
  let revisionCounter = 0

  // Service-wide scan coordinator: bounds concurrent Host `ctrl.events()` reads to <= maxConcurrency
  // across all overlapping RPCs, deduplicates in-flight scans per sessionId, cools down failing sessions
  // (10m for corrupt-log errors, 30s transient), and persists slow detached scans in the background.
  const maxScanConcurrency = Math.max(
    1,
    Math.min(8, Math.floor(Number(deps.maxScanConcurrency) || GLOBAL_MAX_SCAN_CONCURRENCY)),
  )
  const inflightSessionScans = new Map()
  const bgPersistBySid = new Map()
  const failedScanCooldown = new Map()
  const warmResultCache = []
  let settingsVersion = 0
  let lastOrphanPruneAt = 0
  let activeScanSlots = 0
  let activeHeavyScans = 0
  const scanSlotQueue = []

  function invalidateWarmCache() {
    warmResultCache.length = 0
  }

  function isHeavyCandidate(cand) {
    return Boolean(cand && cand.row && Number(cand.row.asOfSeq || 0) > HEAVY_SESSION_SEQ_THRESHOLD)
  }

  function acquireScanSlot() {
    if (activeScanSlots < maxScanConcurrency) {
      activeScanSlots += 1
      return Promise.resolve()
    }
    return new Promise((resolve) => {
      scanSlotQueue.push(resolve)
    })
  }

  function releaseScanSlot() {
    const next = scanSlotQueue.shift()
    if (next) {
      next()
    } else if (activeScanSlots > 0) {
      activeScanSlots -= 1
    }
  }

  function sessionVersionKey(row) {
    return `${row.asOfSeq ?? 0}:${row.updatedAt || 0}:${row.running ? 1 : 0}`
  }

  function isSessionInErrorCooldown(row) {
    const rec = failedScanCooldown.get(row.sessionId)
    if (!rec) return false
    if (rec.versionKey !== sessionVersionKey(row) || now() >= rec.untilTs) {
      failedScanCooldown.delete(row.sessionId)
      return false
    }
    return true
  }

  function markSessionErrorCooldown(row, errMsg = '') {
    if (failedScanCooldown.size >= MAX_FAILED_COOLDOWN_ENTRIES) {
      const oldestKey = failedScanCooldown.keys().next().value
      if (oldestKey !== undefined) failedScanCooldown.delete(oldestKey)
    }
    const isPermanent = PERMANENT_SCAN_ERROR_RE.test(String(errMsg || ''))
    failedScanCooldown.set(row.sessionId, {
      versionKey: sessionVersionKey(row),
      untilTs: now() + (isPermanent ? PERMANENT_ERROR_COOLDOWN_MS : SCAN_ERROR_COOLDOWN_MS),
    })
  }

  function persistScanResult(store, entries) {
    const fullEntries = []
    const tailEntries = []
    for (const e of entries) {
      if (!e) continue
      if (e.isTail && typeof store.upsertScheduleSessionsTailBatch === 'function') {
        tailEntries.push(e)
      } else {
        fullEntries.push(e)
      }
    }
    const jobs = []
    if (fullEntries.length > 0) {
      jobs.push(
        typeof store.replaceScheduleSessionsBatch === 'function'
          ? store.replaceScheduleSessionsBatch(fullEntries)
          : Promise.all(fullEntries.map((e) => store.replaceScheduleSessionTurns(e))),
      )
    }
    if (tailEntries.length > 0) {
      jobs.push(store.upsertScheduleSessionsTailBatch(tailEntries))
    }
    return Promise.all(jobs).then(() => {
      invalidateWarmCache()
    })
  }

  function attachBackgroundPersist(store, rec) {
    if (!rec || rec.bgPersistAttached || !store) return
    rec.bgPersistAttached = true
    rec.promise
      .then((res) => {
        if (!res || !res.ok || !res.entry || res.persistPromise) return
        const sid = res.entry.sessionId
        const p = Promise.resolve()
          .then(() => persistScanResult(store, [res.entry]))
          .catch((err) => {
            if (res.persistPromise === p) res.persistPromise = null
            if (onLog) {
              onLog({
                event: 'schedule-bg-persist-error',
                sessionId: sid,
                message: String((err && err.message) || err).slice(0, 200),
              })
            }
          })
          .finally(() => {
            if (bgPersistBySid.get(sid) === p) bgPersistBySid.delete(sid)
          })
        res.persistPromise = p
        bgPersistBySid.set(sid, p)
        return p
      })
      .catch(() => {})
  }

  function scanCandidateShared(ctrl, cand, tailAnchor = null) {
    const sid = cand.row.sessionId
    const existing = inflightSessionScans.get(sid)
    if (existing) return existing

    const heavy = isHeavyCandidate(cand)
    const canTailScan = Boolean(tailAnchor && tailAnchor.startSeq > 1 && tailAnchor.turn >= 1)
    const rec = {
      sessionId: sid,
      isHeavy: heavy,
      settled: false,
      result: null,
      bgPersistAttached: false,
      promise: null,
    }
    const promise = (async () => {
      await acquireScanSlot()
      if (heavy) activeHeavyScans += 1
      try {
        const stopAtSeq = canTailScan ? tailAnchor.startSeq - 1 : 0
        const { turns, maxSeq, complete } = await loadSessionTurnsFromEvents(
          ctrl,
          {
            sessionId: sid,
            origin: cand.row.origin,
            parentSessionId: cand.row.parentSessionId,
            isSubagent: cand.isSubagent,
          },
          EVENT_CALL_TIMEOUT_MS,
          { stopAtSeq },
        )
        const baseTurn = canTailScan ? Math.max(1, tailAnchor.turn) : 1
        const indexTurns = turns.map((t, idx) => {
          const files = collectTurnFiles(t)
          return {
            seq: t.seq,
            startSeq: t.startSeq,
            endSeq: t.endSeq,
            turn: canTailScan ? baseTurn + idx : t.turn,
            startTs: t.ts,
            endTs: t.endTs,
            triggerKind: t.triggerKind || 'human',
            userPreview: t.userText || '',
            replyPreview: t.fullText || '',
            fileCount: files.length,
            files,
            isInFlight: Boolean(cand.row.running && t.isInFlight),
          }
        })
        const effectiveSeq = Math.max(cand.row.asOfSeq || 0, maxSeq || 0)
        failedScanCooldown.delete(sid)
        const entry = complete
          ? {
              sessionId: sid,
              workspaceKey: normalizePathKey(cand.ws.path),
              asOfSeq: effectiveSeq,
              hasInFlight: cand.row.running === true,
              turns: indexTurns,
              isTail: canTailScan,
              floorStartSeq: canTailScan ? tailAnchor.startSeq : 0,
            }
          : null
        const res = {
          ok: true,
          entry,
          persistPromise: null,
        }
        rec.settled = true
        rec.result = res
        return res
      } catch (err) {
        const errMsg = String((err && err.message) || err || '')
        markSessionErrorCooldown(cand.row, errMsg)
        if (onLog) {
          onLog({ event: 'schedule-scan-error', sessionId: sid, message: errMsg })
        }
        const res = { ok: false, entry: null, persistPromise: null }
        rec.settled = true
        rec.result = res
        return res
      } finally {
        if (heavy && activeHeavyScans > 0) activeHeavyScans -= 1
        releaseScanSlot()
      }
    })().finally(() => {
      if (inflightSessionScans.get(sid) === rec) inflightSessionScans.delete(sid)
    })

    rec.promise = promise
    inflightSessionScans.set(sid, rec)
    return rec
  }

  async function readScheduleSettings() {
    if (typeof deps.readSettings === 'function') {
      try {
        const all = await deps.readSettings()
        return sanitizeScheduleSettings(all && all.schedule)
      } catch {
        return sanitizeScheduleSettings(null)
      }
    }
    return sanitizeScheduleSettings(null)
  }

  async function readUnpromotedSidechats() {
    const scStore = resolveDep(deps.sidechatStore)
    const map = new Map()
    if (!scStore || typeof scStore.list !== 'function') return map
    try {
      const list = await scStore.list({ all: true })
      for (const rec of Array.isArray(list) ? list : []) {
        if (!rec || !rec.sessionId) continue
        if (rec.promoted === true) continue
        if (rec.trashedByParent === true) continue
        map.set(String(rec.sessionId), rec)
      }
    } catch {
      /* best-effort sidechat registry read */
    }
    return map
  }

  async function getSchedule(params = {}) {
    const startedAt = now()
    if (typeof deps.ensureWorkspaces === 'function') {
      await deps.ensureWorkspaces().catch(() => {})
    }

    const ctrl = resolveDep(deps.sessionController)
    const store = resolveDep(deps.turnSummaryStore)
    if (!ctrl || typeof ctrl.list !== 'function' || !store) {
      return {
        ok: true,
        available: false,
        partial: false,
        syncedCount: 0,
        scanningCount: 0,
        totalCandidates: 0,
        workspaces: [],
        blocks: [],
        monthPips: {},
        revision: revisionCounter,
      }
    }

    const rangeStartMs = Math.max(0, Math.floor(Number(params.rangeStartMs) || 0))
    const rangeEndMs = Math.max(rangeStartMs, Math.floor(Number(params.rangeEndMs) || Date.now()))
    const monthStartMs =
      params.monthStartMs != null ? Math.max(0, Math.floor(Number(params.monthStartMs) || 0)) : rangeStartMs
    const monthEndMs =
      params.monthEndMs != null
        ? Math.max(monthStartMs, Math.floor(Number(params.monthEndMs) || rangeEndMs))
        : rangeEndMs
    const scanStartMs = Math.min(rangeStartMs, monthStartMs)
    const scanEndMs = Math.max(rangeEndMs, monthEndMs)
    const tzOffsetMin =
      typeof params.tzOffsetMin === 'number' && Number.isFinite(params.tzOffsetMin) ? params.tzOffsetMin : undefined
    const gapMinutes = Number(params.gapMinutes) || 30
    const includeArchived = params.includeArchived !== false
    const hideShortBlocks = params.hideShortBlocks === true
    const includeSidechat = params.includeSidechat === true
    const includeSubagent = params.includeSubagent === true
    const scheduleSettings = await readScheduleSettings()
    const includeInternal =
      typeof params.includeInternal === 'boolean' ? params.includeInternal : !scheduleSettings.hideInternalByDefault
    const budgetMs = clampBudgetMs(params.budgetMs)

    const rawHiddenPaths = resolveDep(deps.hiddenPaths)
    const archivedSet = normalizeIdSet(resolveDep(deps.archivedSessionIds))
    const rawHiddenIds = normalizeIdSet(resolveDep(deps.hiddenSessionIds))
    const unpromotedSidechatById = await readUnpromotedSidechats()

    // Multi-signal internal workspace classifier (registered IDs, marker files, structural segments, parent inheritance).
    // Completely decoupled from Workspace Manager's global `showInternalWorkspaces` toggle.
    const rawViews = normalizeWorkspaceViewList(resolveDep(deps.workspaceViews))
    const defaultSwatchByWsId = assignCollisionFreeSwatches(rawViews)
    const internalCls = classifyInternalWorkspaces(rawViews, {
      knownWorkspaceIds: resolveDep(deps.internalWorkspaceIds),
      extraRoots: rawHiddenPaths,
    })
    const isInternalWorkspace = (w) =>
      Boolean(
        w &&
        (internalCls.internalWorkspaceIds.has(w.id) ||
          (w.workspaceId && internalCls.internalWorkspaceIds.has(w.workspaceId)) ||
          internalCls.isInternalPath(w.path)),
      )
    const isHiddenInternalPath = (rawPath) => (includeInternal ? false : internalCls.isInternalPath(rawPath))

    // Track sessions explicitly attached to hidden internal or permanently excluded workspaces.
    const hiddenInternalMemberSessionIds = new Set()
    const excludedMemberSessionIds = new Set()
    const allViews = []
    for (const w of rawViews) {
      const wsInternal = isInternalWorkspace(w)
      const perm = isWorkspacePermanentlyExcluded({ id: w.id, altId: w.workspaceId, path: w.path }, scheduleSettings)
      if (perm.excluded) {
        for (const sid of w.sessionIds) excludedMemberSessionIds.add(sid)
        continue
      }
      if (!includeInternal && wsInternal) {
        for (const sid of w.sessionIds) hiddenInternalMemberSessionIds.add(sid)
        continue
      }
      allViews.push(
        Object.assign({}, w, {
          isInternal: wsInternal,
          defaultSwatch: defaultSwatchByWsId.get(w.id) || defaultSwatchForWorkspaceKey(w.path || w.id),
        }),
      )
    }
    const hasWorkspaceMembershipCatalog = rawViews.some((w) => w.sessionIds.length > 0)
    const viewsByPathKey = new Map()
    const memberWorkspaceBySession = new Map()
    for (const w of allViews) {
      if (w.pathKey) viewsByPathKey.set(w.pathKey, w)
      for (const sid of w.sessionIds) {
        if (!memberWorkspaceBySession.has(sid)) memberWorkspaceBySession.set(sid, w)
      }
    }

    const rawList = await ctrl.list(
      { includeArchived: true, includeBlank: false },
      makeTimeoutSignal(LIST_CALL_TIMEOUT_MS),
    )
    const allRows = extractListRows(rawList).map(normalizeSessionRow).filter(Boolean)
    const rowById = new Map()
    const liveSessionIdSet = new Set()
    for (const row of allRows) {
      liveSessionIdSet.add(row.sessionId)
      if (memberWorkspaceBySession.has(row.sessionId)) row.workspaceMember = true
      if (unpromotedSidechatById.has(row.sessionId)) row.isSidechat = true
      rowById.set(row.sessionId, row)
    }

    // Build effective hidden set: when includeSidechat=true, remove unpromoted sidechats from hidden IDs
    // so they are not filtered out by expandHiddenWithDescendants.
    const baseHidden = new Set(rawHiddenIds)
    if (includeSidechat) {
      for (const sid of unpromotedSidechatById.keys()) baseHidden.delete(sid)
    }
    const expandedHidden = expandHiddenWithDescendants(allRows, baseHidden)
    if (includeSidechat) {
      for (const sid of unpromotedSidechatById.keys()) expandedHidden.delete(sid)
    }

    // Map every non-hidden session to its workspace and compute workspace createdAt/updatedAt rollups.
    const workspaceStats = new Map()
    for (const w of allViews) {
      workspaceStats.set(w.id, {
        id: w.id,
        path: w.path,
        name: w.name,
        createdAt: w.createdAt,
        updatedAt: w.updatedAt,
        isInternal: Boolean(w.isInternal),
        defaultSwatch: w.defaultSwatch || defaultSwatchForWorkspaceKey(w.path || w.id),
      })
    }

    const resolvedWorkspaceBySession = new Map()
    for (const row of allRows) {
      if (expandedHidden.has(row.sessionId)) continue
      if (excludedMemberSessionIds.has(row.sessionId)) continue
      const sc = unpromotedSidechatById.get(row.sessionId) || null
      const isNativeSide = row.origin === 'side'
      const isSub = !row.isSidechat && !isNativeSide && isSubagentSession(row)
      if (!row.isSidechat && (hiddenInternalMemberSessionIds.has(row.sessionId) || isHiddenInternalPath(row.cwd))) {
        continue
      }
      if (isWorkspacePermanentlyExcluded({ path: row.cwd }, scheduleSettings).excluded) continue

      let targetWs = null
      if (row.isSidechat && sc) {
        if (sc.workspacePath && isWorkspacePermanentlyExcluded({ path: sc.workspacePath }, scheduleSettings).excluded) {
          continue
        }
        if (sc.workspacePath) {
          targetWs = matchWorkspaceForPath(sc.workspacePath, viewsByPathKey, allViews)
        }
        if (!targetWs && sc.parentSessionId) {
          targetWs = memberWorkspaceBySession.get(sc.parentSessionId) || null
          if (!targetWs) {
            const pRow = rowById.get(sc.parentSessionId)
            if (pRow && pRow.cwd) targetWs = matchWorkspaceForPath(pRow.cwd, viewsByPathKey, allViews)
          }
        }
        if (!targetWs && sc.workspacePath && !isHiddenInternalPath(sc.workspacePath)) {
          const synId = normalizePathKey(sc.workspacePath) || sc.workspacePath
          if (!workspaceStats.has(synId)) {
            workspaceStats.set(synId, {
              id: synId,
              path: sc.workspacePath,
              name: basenameSafe(sc.workspacePath) || sc.workspacePath,
              createdAt: row.createdAt,
              updatedAt: row.updatedAt || null,
              isInternal: internalCls.isInternalPath(sc.workspacePath),
              defaultSwatch: defaultSwatchForWorkspaceKey(sc.workspacePath || synId),
            })
          }
          targetWs = workspaceStats.get(synId)
        }
      } else if (isNativeSide || isSub) {
        targetWs = memberWorkspaceBySession.get(row.sessionId) || null
        if (!targetWs && row.parentSessionId) {
          targetWs = memberWorkspaceBySession.get(row.parentSessionId) || null
        }
        if (!targetWs && row.cwd) {
          targetWs = matchWorkspaceForPath(row.cwd, viewsByPathKey, allViews)
        }
      } else {
        targetWs = memberWorkspaceBySession.get(row.sessionId) || null
        // Strictly align normal sessions with sidebar `workspace.sessionIds[]` membership
        // whenever the workspace catalog is populated, preventing orphan background sessions
        // from polluting the calendar.
        if (!targetWs && !hasWorkspaceMembershipCatalog) {
          targetWs = matchWorkspaceForPath(row.cwd, viewsByPathKey, allViews)
          if (!targetWs && row.cwd && !isHiddenInternalPath(row.cwd)) {
            const synId = normalizePathKey(row.cwd) || row.cwd
            if (!workspaceStats.has(synId)) {
              workspaceStats.set(synId, {
                id: synId,
                path: row.cwd,
                name: basenameSafe(row.cwd) || row.cwd,
                createdAt: row.createdAt,
                updatedAt: row.updatedAt || null,
                isInternal: internalCls.isInternalPath(row.cwd),
                defaultSwatch: defaultSwatchForWorkspaceKey(row.cwd || synId),
              })
            }
            targetWs = workspaceStats.get(synId)
          }
        }
      }
      if (!targetWs) continue
      if (isWorkspacePermanentlyExcluded({ id: targetWs.id, path: targetWs.path }, scheduleSettings).excluded) continue
      resolvedWorkspaceBySession.set(row.sessionId, targetWs)

      const stat = workspaceStats.get(targetWs.id)
      if (stat) {
        const tsCreate = row.createdAt ?? (row.updatedAt > 0 ? row.updatedAt : null)
        if (tsCreate !== null && (stat.createdAt === null || tsCreate < stat.createdAt)) {
          stat.createdAt = tsCreate
        }
        if (row.updatedAt > 0 && (stat.updatedAt === null || row.updatedAt > stat.updatedAt)) {
          stat.updatedAt = row.updatedAt
        }
      }
    }

    // Filter candidate sessions in scan envelope [scanStartMs, scanEndMs].
    const candidates = []
    for (const row of allRows) {
      if (row.blank) continue
      if (expandedHidden.has(row.sessionId)) continue
      const ws = resolvedWorkspaceBySession.get(row.sessionId)
      if (!ws) continue
      const sc = unpromotedSidechatById.get(row.sessionId) || null
      if ((row.isSidechat || row.origin === 'side') && !includeSidechat) continue
      const isSub = !row.isSidechat && row.origin !== 'side' && isSubagentSession(row)
      if (isSub && !includeSubagent) continue
      const isArch = archivedSet.has(row.sessionId) || Boolean(sc && sc.archived === true)
      if (!includeArchived && isArch) continue
      if (matchesHiddenTitleKeyword([row.title, sc && sc.title], scheduleSettings)) continue

      const inWindow =
        (row.updatedAt === 0 || row.updatedAt >= scanStartMs) && (row.createdAt === null || row.createdAt <= scanEndMs)
      if (!inWindow) continue

      const inMainRange =
        (row.updatedAt === 0 || row.updatedAt >= rangeStartMs) &&
        (row.createdAt === null || row.createdAt <= rangeEndMs)

      candidates.push({
        row,
        ws,
        sc,
        archived: isArch,
        isSubagent: isSub,
        inMainRange,
      })
    }

    const candidateIds = candidates.map((c) => c.row.sessionId)

    // Drain any recently completed background SQLite persist for candidate sessions before reading metas.
    const activeBgPersists = []
    for (const sid of candidateIds) {
      const p = bgPersistBySid.get(sid)
      if (p) activeBgPersists.push(p)
    }
    if (activeBgPersists.length > 0 && budgetMs > 0) {
      let drainTimer = null
      try {
        await Promise.race([
          Promise.allSettled(activeBgPersists),
          new Promise((resolve) => {
            drainTimer = setTimeout(resolve, Math.min(200, budgetMs))
          }),
        ])
      } finally {
        if (drainTimer) clearTimeout(drainTimer)
      }
    }

    const metas = await store.getScheduleSessionMetas(candidateIds)

    // Exclude sessions whose cached openingPrompt matches configured title keywords before scanning.
    const filteredCandidates = candidates.filter((cand) => {
      const meta = metas.get(cand.row.sessionId)
      if (meta && meta.openingPrompt && matchesHiddenTitleKeyword([meta.openingPrompt], scheduleSettings)) {
        return false
      }
      return true
    })
    const filteredCandidateIds = filteredCandidates.map((c) => c.row.sessionId)

    const stale = []
    const tailAnchorCandidateIds = []
    let cachedHitCount = 0
    for (const cand of filteredCandidates) {
      const meta = metas.get(cand.row.sessionId)
      const rowSeq = cand.row.asOfSeq
      const isFresh =
        Boolean(meta) &&
        meta.schemaVersion === SCHEDULE_INDEX_SCHEMA_VERSION &&
        !meta.hasInFlight &&
        !cand.row.running &&
        (rowSeq !== null && rowSeq > 0 ? meta.asOfSeq >= rowSeq : meta.updatedAt >= cand.row.updatedAt)
      if (isFresh) {
        cachedHitCount += 1
      } else {
        stale.push(cand)
        if (
          meta &&
          meta.schemaVersion === SCHEDULE_INDEX_SCHEMA_VERSION &&
          meta.turnCount > 0 &&
          !meta.hasInFlight &&
          typeof store.getScheduleSessionLastTurns === 'function'
        ) {
          tailAnchorCandidateIds.push(cand.row.sessionId)
        }
      }
    }

    // Warm response cache fast-path when zero candidates are stale and no scans are in flight.
    const warmKey = [
      scanStartMs,
      scanEndMs,
      tzOffsetMin ?? 'local',
      gapMinutes,
      includeArchived ? 1 : 0,
      hideShortBlocks ? 1 : 0,
      includeSidechat ? 1 : 0,
      includeSubagent ? 1 : 0,
      includeInternal ? 1 : 0,
      settingsVersion,
    ].join('|')
    const buildStateSig = () => {
      const storeVer = typeof store.getWriteVersion === 'function' ? store.getWriteVersion() : 0
      const wsSig = Array.from(workspaceStats.values())
        .map((w) => `${w.id}:${w.name}:${w.defaultSwatch}:${w.updatedAt ?? 0}`)
        .join(',')
      const candSig = filteredCandidates
        .map(
          (c) =>
            `${c.row.sessionId}:${c.row.asOfSeq ?? 0}:${c.row.updatedAt || 0}:${c.archived ? 1 : 0}:${c.row.title || ''}:${(c.sc && c.sc.title) || ''}`,
        )
        .join(',')
      return `v=${storeVer}|ws=${wsSig}|c=${candSig}`
    }
    const stateSig = buildStateSig()
    if (stale.length === 0 && activeBgPersists.length === 0) {
      const hitIdx = warmResultCache.findIndex((e) => e.key === warmKey && e.stateSig === stateSig)
      if (hitIdx >= 0) {
        const hit = warmResultCache[hitIdx]
        warmResultCache.splice(hitIdx, 1)
        warmResultCache.unshift(hit)
        return hit.response
      }
    }

    const tailAnchors =
      tailAnchorCandidateIds.length > 0 && typeof store.getScheduleSessionLastTurns === 'function'
        ? await store.getScheduleSessionLastTurns(tailAnchorCandidateIds)
        : new Map()

    // Prioritize main-range stale sessions before remaining month-window stale sessions.
    stale.sort((a, b) => {
      if (a.inMainRange !== b.inMainRange) return a.inMainRange ? -1 : 1
      return (b.row.updatedAt || 0) - (a.row.updatedAt || 0)
    })

    let scannedCount = 0
    let attemptedCount = 0
    let budgetExceeded = false
    const resolvedResults = []
    const resolvedSids = new Set()

    // Filter out sessions currently in error cooldown so corrupt/unsupported sessions never get hammered.
    const actionableStale = stale.filter((cand) => !isSessionInErrorCooldown(cand.row))
    if (actionableStale.length > 0) {
      const alreadyInflightRecs = []
      const unstartedQueue = []
      for (const cand of actionableStale) {
        const existing = inflightSessionScans.get(cand.row.sessionId)
        if (existing) alreadyInflightRecs.push(existing)
        else unstartedQueue.push(cand)
      }

      const hardWaitBudgetMs = budgetMs === 0 ? 0 : Math.max(budgetMs, 50)
      let deadlineTimer = null
      let deadlineHit = hardWaitBudgetMs === 0
      const deadlinePromise = deadlineHit
        ? Promise.resolve(BUDGET_TIMEOUT)
        : new Promise((resolve) => {
            const remaining = Math.max(1, hardWaitBudgetMs - Math.max(0, now() - startedAt))
            deadlineTimer = setTimeout(() => {
              deadlineTimer = null
              deadlineHit = true
              resolve(BUDGET_TIMEOUT)
            }, remaining)
          })

      const recordResolved = (res) => {
        if (res && res.ok && res.entry && !resolvedSids.has(res.entry.sessionId)) {
          resolvedSids.add(res.entry.sessionId)
          scannedCount += 1
          resolvedResults.push(res)
        }
      }

      try {
        if (deadlineHit) {
          budgetExceeded = true
          for (const rec of alreadyInflightRecs) attachBackgroundPersist(store, rec)
        } else {
          if (unstartedQueue.length > 0) {
            const concurrency = budgetMs < 50 ? 1 : Math.min(maxScanConcurrency, unstartedQueue.length)
            const picked = new Uint8Array(unstartedQueue.length)
            let scanCursor = 0

            const takeNextUnstarted = () => {
              while (scanCursor < unstartedQueue.length && picked[scanCursor]) scanCursor += 1
              if (scanCursor >= unstartedQueue.length) return null
              if (concurrency >= 2 && activeHeavyScans >= 1 && isHeavyCandidate(unstartedQueue[scanCursor])) {
                for (let i = scanCursor + 1; i < unstartedQueue.length; i += 1) {
                  if (!picked[i] && !isHeavyCandidate(unstartedQueue[i])) {
                    picked[i] = 1
                    return unstartedQueue[i]
                  }
                }
              }
              picked[scanCursor] = 1
              const cand = unstartedQueue[scanCursor]
              scanCursor += 1
              return cand
            }

            async function worker() {
              while (true) {
                if (deadlineHit || (attemptedCount > 0 && now() - startedAt >= budgetMs)) {
                  budgetExceeded = true
                  return
                }
                const cand = takeNextUnstarted()
                if (!cand) return
                const rec = scanCandidateShared(ctrl, cand, tailAnchors.get(cand.row.sessionId) || null)
                const outcome = await Promise.race([rec.promise, deadlinePromise])
                if (outcome === BUDGET_TIMEOUT) {
                  budgetExceeded = true
                  attachBackgroundPersist(store, rec)
                  return
                }
                attemptedCount += 1
                recordResolved(outcome)
              }
            }

            await Promise.all(Array.from({ length: concurrency }, () => worker()))
          }

          if (alreadyInflightRecs.length > 0) {
            for (const rec of alreadyInflightRecs) attachBackgroundPersist(store, rec)
            if (!budgetExceeded && !deadlineHit) {
              const rem = hardWaitBudgetMs - Math.max(0, now() - startedAt)
              if (rem > 0) {
                const hasHeavy = alreadyInflightRecs.some((r) => r.isHeavy)
                const waitLimit = hasHeavy ? Math.min(rem, INFLIGHT_WAIT_CAP_MS) : rem
                let inflightTimer = null
                try {
                  await Promise.race([
                    Promise.allSettled(alreadyInflightRecs.map((r) => r.promise)),
                    new Promise((resolve) => {
                      inflightTimer = setTimeout(resolve, Math.max(1, waitLimit))
                    }),
                  ])
                } finally {
                  if (inflightTimer) clearTimeout(inflightTimer)
                }
              }
            }
            for (const rec of alreadyInflightRecs) {
              if (rec.settled && rec.result) {
                attemptedCount += 1
                recordResolved(rec.result)
              }
            }
          }
        }
      } finally {
        if (deadlineTimer) clearTimeout(deadlineTimer)
      }
    }

    // Batch-persist newly scanned sessions in one SQLite transaction + one atomicWriteDb.
    if (resolvedResults.length > 0) {
      const toPersist = []
      const pendingPersists = new Set()
      for (const r of resolvedResults) {
        if (r.persistPromise) {
          pendingPersists.add(r.persistPromise)
        } else if (r.entry) {
          toPersist.push(r)
        }
      }
      if (toPersist.length > 0) {
        const entries = toPersist.map((r) => r.entry)
        const batchPromise = Promise.resolve()
          .then(() => persistScanResult(store, entries))
          .catch((err) => {
            for (const r of toPersist) {
              if (r.persistPromise === batchPromise) r.persistPromise = null
            }
            throw err
          })
        for (const r of toPersist) r.persistPromise = batchPromise
        pendingPersists.add(batchPromise)
      }
      if (pendingPersists.size > 0) {
        await Promise.all(Array.from(pendingPersists))
      }
    }

    // Lazy orphan row pruning at most once per 10 minutes.
    if (
      typeof store.pruneOrphanedScheduleSessions === 'function' &&
      liveSessionIdSet.size > 0 &&
      now() - lastOrphanPruneAt >= ORPHAN_PRUNE_INTERVAL_MS
    ) {
      lastOrphanPruneAt = now()
      store.pruneOrphanedScheduleSessions(liveSessionIdSet).catch(() => {})
    }

    let scanningCount = 0
    for (const cand of actionableStale) {
      const sid = cand.row.sessionId
      if (inflightSessionScans.has(sid) || bgPersistBySid.has(sid)) scanningCount += 1
    }
    const syncedCount = Math.min(filteredCandidates.length, cachedHitCount + scannedCount)
    const partial = (budgetExceeded && attemptedCount < actionableStale.length) || scanningCount > 0

    // Zero-cost fork family chapter backfill: materialize existing family chapters onto
    // any native/plugin fork sharing identical turns before building schedule blocks.
    if (typeof store.backfillForkFamilyPhases === 'function' && filteredCandidateIds.length > 0) {
      await store.backfillForkFamilyPhases({ sessionIds: filteredCandidateIds }).catch((err) => {
        if (onLog) {
          onLog({
            event: 'workspace-schedule-backfill-error',
            message: String((err && err.message) || err).slice(0, 200),
          })
        }
      })
    }

    // Assemble blocks from SQLite derived cache using 4 batch queries.
    const [turnsInWindow, phasesMap, summariesMap, forkMap] = await Promise.all([
      store.getScheduleTurnsInWindow({ sessionIds: filteredCandidateIds, startMs: scanStartMs, endMs: scanEndMs }),
      store.getScheduleSessionsPhases(filteredCandidateIds),
      store.getScheduleSessionsSummaries(filteredCandidateIds),
      store.getScheduleForkMap(filteredCandidateIds),
    ])

    const turnsBySession = new Map()
    for (const t of turnsInWindow) {
      if (!turnsBySession.has(t.sessionId)) turnsBySession.set(t.sessionId, [])
      turnsBySession.get(t.sessionId).push(t)
    }

    const freshMetaBySid = new Map()
    for (const r of resolvedResults) {
      if (r && r.ok && r.entry && r.entry.sessionId) {
        freshMetaBySid.set(r.entry.sessionId, {
          asOfSeq: r.entry.asOfSeq,
          turnCount: Array.isArray(r.entry.turns) ? r.entry.turns.length : 0,
        })
      }
    }

    const resolvedForkBySid = new Map()
    const dedupInputs = []
    for (const cand of filteredCandidates) {
      const sid = cand.row.sessionId
      const sessTurns = turnsBySession.get(sid)
      if (!sessTurns || sessTurns.length === 0) continue
      const firstHumanTurn = sessTurns.find((t) => t.userPreview)
      if (firstHumanTurn && matchesHiddenTitleKeyword([firstHumanTurn.userPreview], scheduleSettings)) {
        continue
      }

      const dbFork = forkMap.get(sid) || null
      let forkInfo = null
      if (dbFork && dbFork.parentSessionId) {
        const parentRow = rowById.get(dbFork.parentSessionId)
        forkInfo = {
          parentSessionId: dbFork.parentSessionId,
          parentTitle: (parentRow && parentRow.title) || (cand.sc && cand.sc.parentTitle) || '',
          forkAtSeq: dbFork.forkAtSeq,
        }
      } else if (cand.sc && cand.sc.parentSessionId) {
        const parentRow = rowById.get(cand.sc.parentSessionId)
        forkInfo = {
          parentSessionId: cand.sc.parentSessionId,
          parentTitle: (parentRow && parentRow.title) || cand.sc.parentTitle || '',
          forkAtSeq: cand.sc.forkAtSeq,
        }
      } else if (cand.row.parentSessionId && cand.row.workspaceMember) {
        const parentRow = rowById.get(cand.row.parentSessionId)
        forkInfo = {
          parentSessionId: cand.row.parentSessionId,
          parentTitle: (parentRow && parentRow.title) || '',
          forkAtSeq: null,
        }
      }
      resolvedForkBySid.set(sid, forkInfo)

      const createdAt = cand.row.createdAt || (cand.sc && cand.sc.createdAt) || 0
      const isSidechatOrigin = Boolean(cand.row.isSidechat || (dbFork && dbFork.isSidechat))
      const applyExplicitCutoff = Boolean(forkInfo && forkInfo.parentSessionId && isSidechatOrigin)

      const preFilteredTurns = applyExplicitCutoff
        ? filterForkInheritedTurns(sessTurns, {
            forkAtSeq:
              forkInfo.forkAtSeq !== null && forkInfo.forkAtSeq !== undefined && Number(forkInfo.forkAtSeq) > 0
                ? Math.floor(Number(forkInfo.forkAtSeq))
                : null,
            childCreatedAt: createdAt,
            hasForkLineage: true,
          }).turns
        : sessTurns

      if (preFilteredTurns.length === 0) continue
      const meta = freshMetaBySid.get(sid) || metas.get(sid) || null
      dedupInputs.push({
        sessionId: sid,
        createdAt,
        updatedAt: cand.row.updatedAt || 0,
        asOfSeq: (cand.row.asOfSeq && cand.row.asOfSeq > 0 ? cand.row.asOfSeq : 0) || (meta && meta.asOfSeq) || 0,
        turnCount: (meta && meta.turnCount) || preFilteredTurns.length,
        archived: cand.archived,
        isSidechat: cand.row.isSidechat,
        parentSessionId: forkInfo && forkInfo.parentSessionId ? forkInfo.parentSessionId : null,
        turns: preFilteredTurns,
      })
    }

    // Global cross-session/cross-workspace fingerprint ownership (Active Mainline Priority).
    const { turnsBySid: dedupedTurnsBySid, holdersByFingerprint } = analyzeCrossSessionTurnOwnership(dedupInputs)

    const blocks = []
    for (const cand of filteredCandidates) {
      const sid = cand.row.sessionId
      const ownedTurns = dedupedTurnsBySid.get(sid)
      if (!ownedTurns || ownedTurns.length === 0) continue

      const built = buildSessionScheduleBlocks({
        session: {
          id: sid,
          title: cand.row.title || (cand.sc && cand.sc.title) || '',
          createdAt: cand.row.createdAt || (cand.sc && cand.sc.createdAt) || 0,
          archived: cand.archived,
          running: cand.row.running,
          isSidechat: cand.row.isSidechat,
          isSubagent: cand.isSubagent,
          isInternal: Boolean(cand.ws && cand.ws.isInternal),
        },
        workspace: cand.ws,
        turns: ownedTurns,
        phases: phasesMap.get(sid) || [],
        summariesBySeq: summariesMap.get(sid) || null,
        forkInfo: resolvedForkBySid.get(sid) || null,
        holdersByFingerprint,
        skipInheritedFilter: true,
        gapMinutes,
        tzOffsetMin,
      })
      for (const b of built) {
        if (hideShortBlocks && b.isShort) continue
        blocks.push(b)
      }
    }

    blocks.sort((a, b) => a.startTs - b.startTs || String(a.id).localeCompare(String(b.id)))
    const monthPips = buildMonthPips(blocks)
    revisionCounter += 1

    const response = {
      ok: true,
      available: true,
      partial,
      syncedCount,
      scanningCount,
      totalCandidates: filteredCandidates.length,
      workspaces: Array.from(workspaceStats.values()),
      blocks,
      monthPips,
      hideInternalByDefault: scheduleSettings.hideInternalByDefault,
      revision: revisionCounter,
    }

    if (!partial) {
      warmResultCache.unshift({ key: warmKey, stateSig: buildStateSig(), response })
      if (warmResultCache.length > MAX_WARM_CACHE_ENTRIES) warmResultCache.length = MAX_WARM_CACHE_ENTRIES
    }
    return response
  }

  async function getScheduleDetail(params = {}) {
    const sid = String(params.sessionId || '').trim()
    const ctrl = resolveDep(deps.sessionController)
    const store = resolveDep(deps.turnSummaryStore)
    if (!sid || !ctrl || typeof ctrl.events !== 'function') {
      return { ok: false, error: 'invalid-session' }
    }

    const startSeq = Math.max(0, Math.floor(Number(params.startSeq) || 0))
    const endSeq = Math.max(0, Math.floor(Number(params.endSeq) || 0))
    const phaseId = typeof params.phaseId === 'string' && params.phaseId.trim() ? params.phaseId.trim() : ''

    if (store && typeof store.backfillForkFamilyPhases === 'function') {
      await store.backfillForkFamilyPhases({ sessionIds: [sid] }).catch((err) => {
        if (onLog) {
          onLog({
            event: 'workspace-schedule-detail-backfill-error',
            sessionId: sid,
            message: String((err && err.message) || err).slice(0, 200),
          })
        }
      })
    }

    const [cachedTurns, summariesMap, phasesMap, forkMap, unpromotedSidechatById, sharedForkCount] = await Promise.all([
      store && typeof store.getScheduleSessionTurns === 'function'
        ? store.getScheduleSessionTurns(sid).catch(() => [])
        : Promise.resolve([]),
      store ? store.getScheduleSessionsSummaries([sid]) : Promise.resolve(new Map()),
      store ? store.getScheduleSessionsPhases([sid]) : Promise.resolve(new Map()),
      store ? store.getScheduleForkMap([sid]) : Promise.resolve(new Map()),
      readUnpromotedSidechats(),
      store && typeof store.countSharedForkSessionsForRange === 'function'
        ? store.countSharedForkSessionsForRange({ sessionId: sid, startSeq, endSeq }).catch((err) => {
            if (onLog) {
              onLog({
                event: 'workspace-schedule-shared-count-error',
                sessionId: sid,
                message: String((err && err.message) || err).slice(0, 200),
              })
            }
            return 0
          })
        : Promise.resolve(0),
    ])

    const cachedSlice =
      startSeq > 0 && endSeq >= startSeq
        ? cachedTurns.filter((t) => t.endSeq >= startSeq && t.startSeq <= endSeq)
        : cachedTurns
    const canUseFastCachedTurns =
      cachedSlice.length > 0 &&
      cachedSlice.every(
        (t) =>
          !t.isInFlight &&
          Array.from(String(t.userPreview || '')).length < 195 &&
          Array.from(String(t.replyPreview || '')).length < 275,
      )
    let allTurns = []
    let totalTurnsCount = 0
    if (canUseFastCachedTurns) {
      allTurns = cachedTurns.map((t) => ({
        seq: t.seq,
        startSeq: t.startSeq,
        endSeq: t.endSeq,
        turn: t.turn,
        ts: t.startTs,
        endTs: t.endTs,
        triggerKind: t.triggerKind || 'human',
        userText: t.userPreview,
        fullText: t.replyPreview,
        createdFiles: t.files || [],
        modifiedFiles: [],
        files: t.files || [],
        isInFlight: Boolean(t.isInFlight),
      }))
      totalTurnsCount = cachedTurns.length
    } else {
      // Only slice with stopAtSeq when SQLite holds a clean 1-based prefix preceding anchorStartSeq,
      // preserving exact canonical turn ordinals (`#N` / `定位此轮 ↗`) and `session.totalTurns`.
      const anchorStartSeq =
        startSeq > 1 && cachedSlice.length > 0 ? Math.min(startSeq, cachedSlice[0].startSeq || startSeq) : 0
      const priorCachedTurns =
        anchorStartSeq > 1 && cachedTurns.length > 0 && cachedTurns[0].turn === 1
          ? cachedTurns.filter((t) => t.endSeq > 0 && t.endSeq < anchorStartSeq)
          : []
      const canTailSliceDetail =
        anchorStartSeq > 1 &&
        priorCachedTurns.length > 0 &&
        priorCachedTurns.every((t, i) => (i === 0 ? t.turn === 1 : t.turn > priorCachedTurns[i - 1].turn))
      const loaded = await loadSessionTurnsFromEvents(ctrl, sid, EVENT_CALL_TIMEOUT_MS, {
        stopAtSeq: canTailSliceDetail ? anchorStartSeq - 1 : 0,
      })
      if (canTailSliceDetail) {
        const baseTurn = priorCachedTurns[priorCachedTurns.length - 1].turn || priorCachedTurns.length
        allTurns = loaded.turns.map((t, idx) => ({
          ...t,
          turn: baseTurn + idx + 1,
        }))
        totalTurnsCount = baseTurn + loaded.turns.length
      } else {
        allTurns = loaded.turns
        totalTurnsCount = loaded.turns.length
      }
    }

    // Best-effort session metadata lookup
    let sessionMeta = null
    let parentTitle = ''
    if (typeof ctrl.list === 'function') {
      try {
        const rawList = await ctrl.list(
          { includeArchived: true, includeBlank: false },
          makeTimeoutSignal(LIST_CALL_TIMEOUT_MS),
        )
        const rows = extractListRows(rawList).map(normalizeSessionRow).filter(Boolean)
        sessionMeta = rows.find((r) => r.sessionId === sid) || null
        const dbFork = forkMap.get(sid) || null
        const sc = unpromotedSidechatById.get(sid) || null
        const pId =
          (dbFork && dbFork.parentSessionId) ||
          (sc && sc.parentSessionId) ||
          (sessionMeta && sessionMeta.parentSessionId) ||
          ''
        if (pId) {
          const pRow = rows.find((r) => r.sessionId === pId)
          parentTitle = (pRow && pRow.title) || (sc && sc.parentTitle) || ''
        }
      } catch {
        /* ignore metadata lookup error */
      }
    }

    const archivedSet = normalizeIdSet(resolveDep(deps.archivedSessionIds))
    const views = normalizeWorkspaceViewList(resolveDep(deps.workspaceViews))
    const viewsByPathKey = new Map(views.map((w) => [w.pathKey, w]))
    const sc = unpromotedSidechatById.get(sid) || null
    const isSidechat = Boolean(sc)
    const wsPath = (sc && sc.workspacePath) || (sessionMeta && sessionMeta.cwd) || ''
    const memberWs = views.find((w) => w.sessionIds.includes(sid)) || null
    if (sessionMeta && memberWs) sessionMeta.workspaceMember = true
    const matchedWs = memberWs || matchWorkspaceForPath(wsPath, viewsByPathKey, views) || null

    const dbFork = forkMap.get(sid) || null
    let forkInfo = null
    if (dbFork && dbFork.parentSessionId) {
      forkInfo = {
        parentSessionId: dbFork.parentSessionId,
        parentTitle,
        forkAtSeq: dbFork.forkAtSeq || 0,
      }
    } else if (sc && sc.parentSessionId) {
      forkInfo = {
        parentSessionId: sc.parentSessionId,
        parentTitle: parentTitle || sc.parentTitle || '',
        forkAtSeq: sc.forkAtSeq || 0,
      }
    } else if (sessionMeta && sessionMeta.parentSessionId) {
      forkInfo = {
        parentSessionId: sessionMeta.parentSessionId,
        parentTitle,
        forkAtSeq: 0,
      }
    }

    const sessionPhases = phasesMap.get(sid) || []
    let matchedPhase = null
    if (phaseId) {
      matchedPhase = sessionPhases.find((p) => p.phaseId === phaseId) || null
    }
    if (!matchedPhase && startSeq > 0 && endSeq >= startSeq) {
      matchedPhase = sessionPhases.find((p) => p.startSeq <= endSeq && p.endSeq >= startSeq) || null
    }

    const filteredTurns =
      startSeq > 0 && endSeq >= startSeq
        ? allTurns.filter((t) => {
            const tStart = Math.floor(Number(t.startSeq ?? t.seq) || 0)
            const tEnd = Math.floor(Number(t.endSeq ?? t.seq) || 0)
            return tEnd >= startSeq && tStart <= endSeq
          })
        : allTurns

    const sessSummaries = summariesMap.get(sid) || new Map()
    const fileSet = new Set()
    const enrichedTurns = filteredTurns.map((t) => {
      const files = collectTurnFiles(t)
      for (const f of files) fileSet.add(f)
      const seq = Math.floor(Number(t.seq ?? t.endSeq) || 0)
      const sum = sessSummaries.get(seq) || null
      const hasTurnSummary = Boolean(sum && sum.summary200)
      const replyPreview = hasTurnSummary
        ? sum.summary200
        : clampChars(t.fullText || '', DETAIL_REPLY_MAX_CHARS) || (t.isInFlight ? '正在处理中…' : '')
      return {
        seq,
        startSeq: Math.max(0, Math.floor(Number(t.startSeq ?? seq) || 0)),
        endSeq: Math.max(seq, Math.floor(Number(t.endSeq ?? seq) || 0)),
        turn: Math.max(1, Math.floor(Number(t.turn) || 1)),
        startTs: Math.max(0, Math.floor(Number(t.ts ?? t.startTs) || 0)),
        endTs: Math.max(0, Math.floor(Number(t.endTs ?? t.ts ?? t.startTs) || 0)),
        triggerKind: t.triggerKind || 'human',
        userText: clampChars(t.userText || '', DETAIL_USER_MAX_CHARS),
        replyPreview,
        hasTurnSummary,
        isInFlight: Boolean(t.isInFlight),
        files,
      }
    })
    const foldedSegments = foldSystemWakeupTurns(
      enrichedTurns.map((t) => ({
        ...t,
        userPreview: t.userText,
      })),
      {
        sessionTitle: (sessionMeta && sessionMeta.title) || (sc && sc.title) || '',
        maxUserChars: DETAIL_USER_MAX_CHARS,
        maxReplyChars: DETAIL_REPLY_MAX_CHARS,
      },
    )
    const detailTurns = foldedSegments.map((seg) => {
      const matchedOrig = enrichedTurns.find((t) => t.seq === seg.seq || t.turn === seg.turn) || null
      return {
        index: seg.index,
        seq: seg.seq,
        startSeq: seg.startSeq,
        endSeq: seg.endSeq,
        turn: seg.turn,
        endTurn: seg.endTurn,
        turnSpan: seg.turnSpan,
        startTs: seg.startTs,
        endTs: seg.endTs,
        triggerKind: seg.triggerKind,
        isScheduled: seg.isScheduled,
        isFallback: seg.isFallback,
        foldedCount: seg.foldedCount,
        foldedKinds: seg.foldedKinds,
        userText: seg.userPreview,
        replyPreview: seg.replyPreview,
        hasTurnSummary: Boolean(matchedOrig && matchedOrig.hasTurnSummary),
        isInFlight: Boolean(seg.isInFlight),
        files: seg.files,
      }
    })

    const isSubagent = !isSidechat && Boolean(sessionMeta && isSubagentSession(sessionMeta))
    return {
      ok: true,
      available: true,
      session: {
        id: sid,
        title: (sessionMeta && sessionMeta.title) || (sc && sc.title) || '',
        workspaceId: (matchedWs && matchedWs.id) || '',
        workspacePath: (matchedWs && matchedWs.path) || wsPath,
        archived: archivedSet.has(sid) || Boolean(sc && sc.archived === true),
        isLive: Boolean((sessionMeta && sessionMeta.running) || detailTurns.some((t) => t.isInFlight)),
        isSidechat,
        isSubagent,
        forkInfo,
        sharedForkCount: Math.max(0, Math.floor(Number(sharedForkCount) || 0)),
        totalTurns: totalTurnsCount,
      },
      phase: matchedPhase
        ? {
            id: matchedPhase.phaseId,
            phaseType: matchedPhase.phaseType,
            title18: matchedPhase.title18,
            oneLine36: matchedPhase.oneLine36,
            recap200: matchedPhase.recap200,
          }
        : null,
      turns: detailTurns,
      files: Array.from(fileSet),
    }
  }

  async function buildSettingsPayload(scheduleSettings) {
    const store = resolveDep(deps.turnSummaryStore)
    const rawViews = normalizeWorkspaceViewList(resolveDep(deps.workspaceViews))
    const rawHiddenPaths = resolveDep(deps.hiddenPaths)
    const internalCls = classifyInternalWorkspaces(rawViews, {
      knownWorkspaceIds: resolveDep(deps.internalWorkspaceIds),
      extraRoots: rawHiddenPaths,
    })
    const knownWorkspaces = rawViews.map((w) => {
      const perm = isWorkspacePermanentlyExcluded({ id: w.id, altId: w.workspaceId, path: w.path }, scheduleSettings)
      const isInternal = Boolean(
        internalCls.internalWorkspaceIds.has(w.id) ||
        (w.workspaceId && internalCls.internalWorkspaceIds.has(w.workspaceId)) ||
        internalCls.isInternalPath(w.path),
      )
      return {
        id: w.id,
        name: w.name,
        path: w.path,
        isInternal,
        hiddenById: perm.byId,
        hiddenByPrefix: perm.byPrefix,
      }
    })
    const cacheStats =
      store && typeof store.getScheduleCacheStats === 'function'
        ? await store.getScheduleCacheStats().catch(() => ({
            dbPath: '',
            dbBytes: 0,
            sessionCount: 0,
            turnCount: 0,
            updatedAt: 0,
          }))
        : { dbPath: '', dbBytes: 0, sessionCount: 0, turnCount: 0, updatedAt: 0 }
    return {
      ok: true,
      settings: scheduleSettings,
      knownWorkspaces,
      cacheStats,
    }
  }

  async function getScheduleSettings() {
    if (typeof deps.ensureWorkspaces === 'function') {
      await deps.ensureWorkspaces().catch(() => {})
    }
    const scheduleSettings = await readScheduleSettings()
    return buildSettingsPayload(scheduleSettings)
  }

  async function saveScheduleSettings(patch = {}) {
    const nextPatch = sanitizeScheduleSettings(patch)
    let saved = nextPatch
    if (typeof deps.saveSettings === 'function') {
      const updated = await deps.saveSettings({ schedule: nextPatch })
      saved = sanitizeScheduleSettings(updated && updated.schedule)
    }
    settingsVersion += 1
    invalidateWarmCache()
    return buildSettingsPayload(saved)
  }

  async function resetScheduleCache() {
    const store = resolveDep(deps.turnSummaryStore)
    if (store && typeof store.resetScheduleIndex === 'function') {
      await store.resetScheduleIndex()
    }
    failedScanCooldown.clear()
    invalidateWarmCache()
    const cacheStats =
      store && typeof store.getScheduleCacheStats === 'function'
        ? await store.getScheduleCacheStats().catch(() => ({
            dbPath: '',
            dbBytes: 0,
            sessionCount: 0,
            turnCount: 0,
            updatedAt: 0,
          }))
        : { dbPath: '', dbBytes: 0, sessionCount: 0, turnCount: 0, updatedAt: 0 }
    return { ok: true, cacheStats }
  }

  return {
    getSchedule,
    getScheduleDetail,
    getScheduleSettings,
    saveScheduleSettings,
    resetScheduleCache,
  }
}

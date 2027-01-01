/**
 * Host half of DSH Pinocchio (匹诺曹桌面).
 *
 * The browser half cannot touch the Host filesystem, so it calls this half
 * through one local JSON route. Every filesystem operation is delegated to
 * lib/core.js — this file owns transport, authentication, logging and shape,
 * never `node:fs`. The action vocabulary, op-log summaries and workspace-cache
 * invalidation scope live in lib/action-catalog.js.
 */
import path from 'node:path'
import os from 'node:os'
import { rawFs as fs, rawFsp } from './lib/raw-fs.js'
import {
  roots,
  listDrivesDetailed,
  listTree,
  previewDirectorySummary,
  copyTree,
  renameTree,
  batchRenamePairs,
  diskSpace,
  statMeta,
  thumb,
  index as searchTree,
  validateSingleEntryName,
  archive,
  ensureDirectory,
} from './lib/core.js'
import { createDirWatchService } from './lib/dir-watch.js'
import { createTrash } from './lib/trash.js'
import { createFileOpManager } from './lib/file-ops.js'
import { createFolderStatsManager } from './lib/folder-stats.js'
import { createSessionTrash } from './lib/session-trash.js'
import { createSessionTransferService } from './lib/session-transfer.js'
import { createWorkspaceRelocateService } from './lib/workspace-relocate.js'
import { makeImage, makeThumb, thumbsActive, thumbsError, thumbsReady } from './lib/thumbs.js'
import { classifyPreview, previewActive, readTextLineWindow, textReadLimit } from './lib/preview.js'
import { aiActive } from './lib/ai.js'
import { workspaceManagerActive } from './lib/workspace-manager.js'
import { balanceActive } from './lib/balance.js'
import { onToasterActiveChange, toasterActive } from './lib/toaster.js'
import { prismActive } from './lib/prism.js'
import { upstreamActive } from './lib/upstream.js'
import { pdfError, renderPdfPreview } from './lib/pdf.js'
import { officeError, officeToPdf, renderOfficePreview } from './lib/office.js'
import { clearAllCache, configureCache, getCacheStats } from './lib/cache.js'
import { cachedIcon } from './lib/icon-cache.js'
import { exeIcon } from './lib/exe-icon.js'
import { shellIcon, shellIconError, stopShellIconWorker } from './lib/shell-icon.js'
import { readSettings, saveSettings } from './lib/settings.js'
import { createWallpaperStore } from './lib/wallpapers.js'
import { createWorkspaceMetricsService } from './lib/workspace-metrics-service.js'
import { createWorkspaceScheduleService } from './lib/workspace-schedule-service.js'
import { expandHiddenWithDescendants } from './lib/workspace-metrics.js'
import { createCardSummaryService } from './lib/card-summary.js'
import { createNotificationStore } from './lib/notification-store.js'
import { createReplySummaryService } from './lib/reply-summary.js'
import { createSupervisorBriefingService } from './lib/supervisor-briefing.js'
import { createSupervisorStore, isHiddenSupervisorPath, supervisorRouterDir } from './lib/supervisor-store.js'
import { createSupervisorChatService } from './lib/supervisor-chat.js'
import { createBalanceService } from './lib/balance-service.js'
import { createToasterService } from './lib/toaster-service.js'
import { createPrismService } from './lib/prism-service.js'
import { isDriveRootPath } from './lib/prism-scanner.js'
import { createUpstreamStore } from './lib/upstream-store.js'
import { createUpstreamDiag } from './lib/upstream-diag.js'
import { cancelSessionSafe } from './lib/session-cancel.js'
import { createUpstreamService } from './lib/upstream-service.js'
import { createAiTurnSummaryStore } from './lib/ai-turn-summary-store.js'
import { createAiTurnSummaryService } from './lib/ai-turn-summary-service.js'
import { createAiPhaseService } from './lib/ai-phase-service.js'
import { createAiTurnDiffService } from './lib/ai-turn-diff.js'
import { createAiTurnSearchService } from './lib/ai-turn-search.js'
import { createAiSidechatStore, createAiSidechatService } from './lib/ai-sidechat-store.js'
import { createAiHeldStore } from './lib/ai-held-store.js'
import { createOrphanSessionPatrol, safeRemoveDisposableRunDir } from './lib/orphan-session-patrol.js'
import { allHiddenInternalRoots, createInternalWorkspaceManager, isAnyInternalPath } from './lib/internal-workspaces.js'
import { pickDirectory } from './lib/folder-picker.js'
import { createProtocolAdapter } from './src/ai/protocol-adapter.js'
import { SLASH_COMMAND_LINE, hasAction, mutationScope, summarizeAction } from './lib/action-catalog.js'
import { createHttpRoutes } from './lib/http-routes.js'
import {
  attachSessionExclusive,
  extractEnvironmentMainDir,
  hasHostModelCatalog,
  normalizeSessionOrigin,
  openPathViaHost,
  readHostModelCatalog,
  readWorkspacePath,
  resolveDebugWebUrl,
} from './lib/host-compat.js'
import { createHostLogger } from './lib/host-log.js'
import {
  createSharedSessionList,
  createSharedSessionProxy,
  computeSessionListFingerprint,
} from './lib/shared-session-list.js'

export const inject = ['webServer']

const PKG_NAME = (() => {
  try {
    const pkg = JSON.parse(fs.readFileSync(new URL('./package.json', import.meta.url), 'utf8'))
    if (pkg && typeof pkg.name === 'string' && pkg.name) return pkg.name
  } catch {
    /* Fall back to default package name. */
  }
  return 'dsh-pinocchio'
})()

function dataDirectory() {
  const base = process.env.LOCALAPPDATA || process.env.APPDATA || path.join(os.homedir(), '.local', 'share')
  return path.join(base, 'dsh-pinocchio')
}

const DATA_DIR = dataDirectory()
const LOG_FILE = path.join(DATA_DIR, 'log.jsonl')
let showInternalWorkspaces = false
const isHiddenRouterPath = (targetPath) => (showInternalWorkspaces ? false : isAnyInternalPath(targetPath, DATA_DIR))
const currentHiddenInternalRoots = () => (showInternalWorkspaces ? [] : allHiddenInternalRoots(DATA_DIR))
const trash = createTrash(DATA_DIR)
const wallpaperStore = createWallpaperStore(DATA_DIR)
const dirWatchService = createDirWatchService()
// The Office preview cache lives next to the plugin, but the settings that may
// redirect it live in DATA_DIR.
configureCache(DATA_DIR)

/** Set on activation; the session proxy needs the Host context. */
let hostCtx = null

function sessionService() {
  if (!hostCtx) return null
  try {
    return hostCtx.get('sessionController') || null
  } catch {
    return null
  }
}

function modelControllerService() {
  return hostGet('modelController')
}

function requireSession() {
  const api = sessionService()
  if (!api) throw new Error('session 服务不可用（Host 半未拿到 sessionController）')
  return api
}

const sharedSessionList = createSharedSessionList({
  ttlMs: 800,
  listFn: () => requireSession().list({}, timeoutSignal(15000)),
})
let sessionListRevision = 0
let sessionListFingerprint = ''

function sharedSessionService() {
  return createSharedSessionProxy(sessionService(), sharedSessionList)
}

/**
 * The client only enables queue withdraw/send-now when this is true. It is a
 * real capability check: the RPC forwards to `sessionController.updateQueue`,
 * so an older/uncomposed Host half must keep the UI blocked.
 */
function queueActionAvailable() {
  const api = sessionService()
  return Boolean(api && typeof api.updateQueue === 'function')
}

function hostGet(name) {
  if (!hostCtx || typeof hostCtx.get !== 'function') return null
  try {
    return hostCtx.get(name) || null
  } catch {
    return null
  }
}

/**
 * Real image-attachment capability, probed from the Host services that own the
 * two halves of the flow:
 *
 * - `fileUploads.uploadImageStream` stages base64 image bytes for one Session
 *   and returns the opaque `receiptId` that prompt content cites;
 * - `attachments.imageLimits` is the deployment's real size/type policy;
 * - `sessionController.prompt` is the endpoint that resolves those receipts,
 *   binds them to the requestId and admits them into the user message.
 *
 * When any piece is absent the client must block instead of inventing a path.
 */
function attachmentCapability() {
  const store = hostGet('attachments')
  const uploads = hostGet('fileUploads')
  const controller = sessionService()
  const limits =
    store && store.imageLimits && typeof store.imageLimits === 'object'
      ? {
          maxImageBytes: Number(store.imageLimits.maxImageBytes) || 0,
          maxImagesPerMessage: Number(store.imageLimits.maxImagesPerMessage) || 0,
          maxMessageImageBytes: Number(store.imageLimits.maxMessageImageBytes) || 0,
          maxImagePixels: Number(store.imageLimits.maxImagePixels) || 0,
          maxImageDimension: Number(store.imageLimits.maxImageDimension) || 0,
          mediaTypes: Array.isArray(store.imageLimits.mediaTypes)
            ? store.imageLimits.mediaTypes.map((type) => String(type))
            : [],
        }
      : null
  const upload = Boolean(uploads && typeof uploads.uploadImageStream === 'function')
  const fileUpload = Boolean(uploads && typeof uploads.upload === 'function')
  const fileStream = Boolean(uploads && typeof uploads.uploadStream === 'function')
  const prompt = Boolean(controller && typeof controller.prompt === 'function')
  return {
    available: upload && prompt && Boolean(limits),
    upload,
    fileUpload,
    fileStream,
    files: (fileStream || fileUpload) && prompt,
    prompt,
    limits,
  }
}

/**
 * The real command registry (`commands.list` / `commands.execute`) and the
 * session-addressed skill catalog (`sessionSkillCatalog.list`). Both are
 * optional Host services: the client uses these probes to report `blocked`
 * instead of inventing a palette an older Host cannot serve.
 */
function commandsService() {
  if (!hostCtx) return null
  try {
    return hostCtx.get('commands') || null
  } catch {
    return null
  }
}

function skillsCatalogService() {
  if (!hostCtx) return null
  try {
    return hostCtx.get('sessionSkillCatalog') || null
  } catch {
    return null
  }
}

/** Capability flags merged into the `info` reply. */
export function slashCapabilities() {
  const commands = commandsService()
  const catalog = skillsCatalogService()
  return {
    skillsCatalog: Boolean(catalog && typeof catalog.list === 'function'),
    slashCommands: Boolean(commands && typeof commands.list === 'function' && typeof commands.execute === 'function'),
  }
}

/**
 * Resolve the exact live Agent of one Session for command listing/execution.
 * Scoped commands (`/plan`, `/permission`, …) are registered under the Agent's
 * own scope, so a `{ id }` stub would silently hide them: only the real Agent
 * from `agents.get` / `sessionController.resolveAgent` is acceptable.
 */
async function hostAgentForSession(sessionId) {
  if (!sessionId) return null
  try {
    const agents = hostCtx ? hostCtx.get('agents') : null
    if (agents && typeof agents.get === 'function') {
      const live = agents.get(sessionId)
      if (live) return live
    }
  } catch {
    /* Fall through to the Session controller. */
  }
  const api = sessionService()
  if (!api || typeof api.resolveAgent !== 'function') return null
  try {
    const resolved = await api.resolveAgent(sessionId)
    return resolved && resolved.agent ? resolved.agent : null
  } catch (error) {
    appendLog({ event: 'slash-agent-failed', sessionId, message: errorText(error) })
    return null
  }
}

/**
 * Host protocol bridge. Created lazily so a plugin reload always reads the
 * current Host Context; the adapter owns its own idempotency cache.
 */
let protocolBridge = null

function protocolAdapter() {
  if (protocolBridge) return protocolBridge
  protocolBridge = createProtocolAdapter({
    get(name) {
      const ctx = hostCtx
      if (!ctx) return null
      try {
        return ctx.get(name) || null
      } catch {
        return null
      }
    },
  })
  return protocolBridge
}

function timeoutSignal(ms) {
  try {
    return AbortSignal.timeout(ms)
  } catch {
    const controller = new AbortController()
    setTimeout(() => controller.abort(), ms)
    return controller.signal
  }
}

/* --------------------------------------------------------------------- */
/* follow pumps                                                           */
/*                                                                    */
/* The client cannot reach the guarded `ctx.remote.session` namespace,   */
/* so the Host owns one follow iterator per session and the client reads  */
/* it incrementally through drain calls.                                  */
/* --------------------------------------------------------------------- */

const pumps = new Map()
const PUMP_LIMIT = 3000
const PUMP_IDLE_MS = 15 * 60 * 1000

/* --------------------------------------------------------------------- */
/* workspace snapshot                                                     */
/*                                                                    */
/* Archived and pinned session ids live in the workspace controller; the  */
/* sidebar reads them through `follow`. Mirroring that stream here is     */
/* what keeps our tabs in sync with the sidebar instead of guessing.      */
/* --------------------------------------------------------------------- */

let workspaceSnapshot = { items: [], archivedSessionIds: [], pinnedSessionIds: [] }
let workspaceReady = false
let workspacePump = null
/** M9.3 workspace statistics service; recreated on every Host apply. */
let workspaceMetricsService = null
let workspaceScheduleService = null
let cardSummaryService = null
let notificationStore = null
let replySummaryService = null
let supervisorBriefingService = null
let supervisorStore = null
let supervisorChatService = null
let balanceService = null
let toasterService = null
let prismService = null
let upstreamService = null
let aiTurnSummaryStore = null
let aiTurnSummaryService = null
let aiPhaseService = null
let aiTurnDiffService = null
let aiTurnSearchService = null
let aiSidechatService = null
let orphanSessionPatrol = null

function applyWorkspaceFrame(frame) {
  if (!frame || typeof frame !== 'object' || !frame.type) return
  if (frame.type === 'baseline' || frame.type === 'replace') {
    const value = frame.value || {}
    workspaceSnapshot = {
      items: Array.isArray(value.items) ? value.items : [],
      archivedSessionIds: Array.isArray(value.archivedSessionIds) ? value.archivedSessionIds : [],
      pinnedSessionIds: Array.isArray(value.pinnedSessionIds) ? value.pinnedSessionIds : [],
    }
    workspaceReady = true
    return
  }
  if (frame.type === 'environment') {
    const env = frame.environment
    if (!env || !env.environmentId) return
    const mainDir = extractEnvironmentMainDir(env)
    if (mainDir) {
      workspaceSnapshot.items = workspaceSnapshot.items.map((item) =>
        item && item.defaultEnvironmentId === env.environmentId ? Object.assign({}, item, { path: mainDir }) : item,
      )
    }
    return
  }
  if (frame.type === 'environmentRemoved') {
    return
  }
  if (frame.type === 'archived') {
    workspaceSnapshot.archivedSessionIds = Array.isArray(frame.archivedSessionIds) ? frame.archivedSessionIds : []
    workspaceReady = true
    return
  }
  if (frame.type === 'pinned') {
    workspaceSnapshot.pinnedSessionIds = Array.isArray(frame.pinnedSessionIds) ? frame.pinnedSessionIds : []
    return
  }
  if (frame.type === 'upsert') {
    const view = frame.workspace
    if (!view) return
    workspaceSnapshot.items = workspaceSnapshot.items
      .filter((item) => item.workspaceId !== view.workspaceId)
      .concat([view])
    return
  }
  if (frame.type === 'remove') {
    workspaceSnapshot.items = workspaceSnapshot.items.filter((item) => item.workspaceId !== frame.workspaceId)
    return
  }
  if (frame.type === 'order') {
    const order = Array.isArray(frame.workspaceIds) ? frame.workspaceIds : []
    const byId = new Map(workspaceSnapshot.items.map((item) => [item.workspaceId, item]))
    workspaceSnapshot.items = order.map((id) => byId.get(id)).filter(Boolean)
  }
}

function startWorkspacePump() {
  if (workspacePump || !hostCtx) return
  const controller = (() => {
    try {
      return hostCtx.get('workspaceController')
    } catch {
      return null
    }
  })()
  if (!controller || typeof controller.follow !== 'function') return
  workspacePump = new AbortController()
  const iterable = controller.follow(workspacePump.signal)
  ;(async () => {
    try {
      for await (const frame of iterable) applyWorkspaceFrame(frame)
    } catch (error) {
      appendLog({ event: 'workspace-pump-error', message: String((error && error.message) || error) })
    }
  })()
}

async function waitWorkspaceBaseline(ms) {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (workspaceReady) return true
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  return workspaceReady
}

/**
 * Workspace rows for the metrics service. The live pump mirror is preferred
 * because it carries the current manual session membership; the registry is
 * the cold fallback before the first baseline arrives.
 */
function allWorkspaceViewsForSchedule() {
  const registry = hostGet('workspaceRegistry')
  let registryList = []
  if (registry && typeof registry.list === 'function') {
    try {
      const list = registry.list()
      registryList = (Array.isArray(list) ? list : []).map((ws) => {
        if (!ws || typeof ws !== 'object') return ws
        const wsId = ws.id || ws.workspaceId || null
        return {
          id: wsId,
          workspaceId: wsId,
          defaultEnvironmentId: ws.defaultEnvironmentId || null,
          path: readWorkspacePath(ws, registry) || null,
          title: ws.title || '',
          sessionIds: Array.isArray(ws.sessionIds) ? ws.sessionIds.slice() : [],
        }
      })
    } catch (error) {
      appendLog({ event: 'workspace-metrics-registry-error', message: errorText(error) })
    }
  }
  if (workspaceSnapshot.items.length === 0) {
    return registryList.slice()
  }
  // The pump mirror is fresher for session membership, but the registry can
  // already hold a workspace the pump has not emitted yet. Merge by id.
  const merged = new Map()
  for (const item of workspaceSnapshot.items) {
    const id = String((item && (item.workspaceId || item.id || item.path)) || '')
    if (id) merged.set(id, item)
  }
  for (const item of registryList) {
    const id = String((item && (item.workspaceId || item.id || item.path)) || '')
    if (id && !merged.has(id)) merged.set(id, item)
  }
  return Array.from(merged.values())
}

function workspaceViewsForMetrics() {
  return allWorkspaceViewsForSchedule().filter((item) => !isHiddenRouterPath(item && item.path))
}

/** Log the real ModelSelection shape once, so the client can match it. */
function reportModelSelectionShape() {
  try {
    const defaults = hostCtx ? hostCtx.get('agentDefaultModel') : null
    if (!defaults || typeof defaults.currentSelection !== 'function') {
      appendLog({ event: 'model-selection-shape', missing: true })
      return
    }
    const selection = defaults.currentSelection()
    appendLog({
      event: 'model-selection-shape',
      keys: selection ? Object.keys(selection) : null,
      selection: selection || null,
    })
  } catch (error) {
    appendLog({ event: 'model-selection-shape-error', message: String((error && error.message) || error) })
  }
}
async function liveSession(sessions, sessionId, resume) {
  if (!sessionId) return null
  const existing = sessions.get(sessionId)
  if (existing) return existing
  if (!resume) return null
  try {
    const api = sessionService()
    if (!api || typeof api.resolveAgent !== 'function') return null
    const resolved = await api.resolveAgent(sessionId)
    if (!resolved || !resolved.agent) return null
  } catch (error) {
    appendLog({ event: 'session-resolve-failed', sessionId, message: String((error && error.message) || error) })
    return null
  }
  return sessions.get(sessionId) || null
}

export function compactFrame(frame) {
  if (!frame || typeof frame !== 'object') return null
  if (frame.type === 'snapshot') {
    const records = Array.isArray(frame.records) ? frame.records : []
    const keep = records.length > 200 ? records.slice(records.length - 200) : records
    const compact = {
      type: 'snapshot',
      header: frame.header || null,
      cursor: frame.cursor,
      records: keep,
      hasMore: Boolean(frame.hasMore) || keep.length < records.length,
    }
    // The Host keeps title/model/permission/todo/goal state in snapshot
    // projections. Dropping them here forced the client to guess from extra
    // RPCs, so they ride through untouched (records are still truncated above).
    if (frame.projections !== undefined) compact.projections = frame.projections
    // `assistantStream` is the in-flight attempt baseline (compact stream so
    // far). Dropping it made a follower opened mid-generation wait forever on
    // the next delta; the card and the AI panel need it to seed live text.
    if (frame.assistantStream !== undefined) compact.assistantStream = frame.assistantStream
    return compact
  }
  if (frame.type === 'event') return { type: 'event', event: frame.event }
  if (frame.type === 'assistant-stream') return { type: 'assistant-stream', frame: frame.frame }
  return null
}

function pumpSummary(pump) {
  return {
    sessionId: pump.sessionId,
    startedAt: pump.startedAt,
    finished: pump.finished,
    error: pump.error,
    frames: pump.dropped + pump.frames.length,
  }
}

async function startPump(sessionId, activate, owner = 'client') {
  sweepPumps()
  const ownerKey = String(owner || 'client').trim() || 'client'
  const existing = pumps.get(sessionId)
  // A finished follow cannot deliver more frames (the Host can end the
  // iterator on error while the Session keeps running). Keep the old pump only
  // while it is alive; replace it otherwise so callers can restart the stream.
  // Upgrade passive -> active if a client subsequently follows with activate=true.
  let seededOwners = null
  if (existing && existing.finished !== true) {
    if (!(existing.owners instanceof Set)) existing.owners = new Set()
    existing.owners.add(ownerKey)
    existing.lastDrainedAt = Date.now()
    if (activate === true && !existing.activated) {
      seededOwners = new Set(existing.owners)
      stopPump(sessionId, { force: true })
    } else {
      return pumpSummary(existing)
    }
  } else if (existing) {
    stopPump(sessionId, { force: true })
  }

  const api = requireSession()
  const controller = new AbortController()
  const nowTs = Date.now()
  const owners = seededOwners instanceof Set ? seededOwners : new Set([ownerKey])
  const pump = {
    sessionId,
    controller,
    frames: [],
    dropped: 0,
    startedAt: nowTs,
    lastAt: nowTs,
    lastDrainedAt: nowTs,
    activated: activate === true,
    owners,
    finished: false,
    error: null,
  }
  pumps.set(sessionId, pump)

  let iterable
  try {
    iterable = api.follow(
      {
        address: { kind: 'session', sessionId },
        activate: activate === true,
        assistantStream: true,
      },
      controller.signal,
    )
  } catch (error) {
    // A synchronous follow rejection must not leave a runner-less zombie: the
    // next start would otherwise keep returning this pump forever.
    pumps.delete(sessionId)
    try {
      controller.abort()
    } catch {
      /* Abort is best effort. */
    }
    throw error
  }

  pump.runner = (async () => {
    try {
      for await (const frame of iterable) {
        const compact = compactFrame(frame)
        if (!compact) continue
        pump.frames.push(compact)
        pump.lastAt = Date.now()
        if (pump.frames.length > PUMP_LIMIT) {
          const excess = pump.frames.length - PUMP_LIMIT
          pump.frames.splice(0, excess)
          pump.dropped += excess
        }
      }
    } catch (error) {
      pump.error = String((error && error.message) || error)
      appendLog({ event: 'pump-error', sessionId, message: pump.error })
    } finally {
      pump.finished = true
    }
  })()

  return pumpSummary(pump)
}

function stopPump(sessionId, options = {}) {
  const pump = pumps.get(sessionId)
  if (!pump) return { stopped: false }
  const owner = options && typeof options.owner === 'string' ? options.owner.trim() : ''
  const force = !options || options.force === true || !owner
  if (!force && owner && pump.owners instanceof Set) {
    pump.owners.delete(owner)
    if (pump.owners.size > 0) {
      return { stopped: false, retained: true }
    }
  }
  try {
    pump.controller.abort()
  } catch {
    /* Abort is best effort. */
  }
  pumps.delete(sessionId)
  return { stopped: true }
}

function drainPump(sessionId, cursor) {
  const pump = pumps.get(sessionId)
  if (!pump) return { missing: true, frames: [], cursor: 0, finished: true }
  pump.lastDrainedAt = Date.now()
  const absolute = Number(cursor) > 0 ? Number(cursor) : 0
  const end = pump.dropped + pump.frames.length
  const start = absolute - pump.dropped
  // A cursor past the known end means this reader still points at a pump that
  // was replaced (a finished follow is now restarted under the same id). Treat
  // it as reset so the new pump's opening snapshot is not skipped forever.
  if (start < 0 || absolute > end) {
    return {
      reset: true,
      frames: pump.frames.slice(),
      cursor: end,
      finished: pump.finished,
      error: pump.error,
    }
  }
  const frames = pump.frames.slice(start)
  return {
    frames,
    cursor: end,
    finished: pump.finished,
    error: pump.error,
  }
}

const MAX_FINISHED_PUMPS = 100
const PUMP_LIVE_IDLE_MS = 10 * 60 * 1000
const MAX_LIVE_PUMPS = 64

function sweepPumps() {
  const now = Date.now()
  const finished = []
  const live = []
  for (const [sessionId, pump] of Array.from(pumps.entries())) {
    if (!pump.finished) {
      const idleAnchor = pump.lastDrainedAt || pump.startedAt || 0
      if (now - idleAnchor > PUMP_LIVE_IDLE_MS) {
        stopPump(sessionId, { force: true })
      } else {
        live.push([sessionId, idleAnchor])
      }
      continue
    }
    if (now - pump.lastAt > PUMP_IDLE_MS) {
      stopPump(sessionId, { force: true })
    } else {
      finished.push([sessionId, pump.lastAt || 0])
    }
  }
  if (finished.length > MAX_FINISHED_PUMPS) {
    finished.sort((a, b) => a[1] - b[1])
    const excess = finished.length - MAX_FINISHED_PUMPS
    for (let i = 0; i < excess; i += 1) {
      stopPump(finished[i][0], { force: true })
    }
  }
  if (live.length > MAX_LIVE_PUMPS) {
    live.sort((a, b) => a[1] - b[1])
    const excess = live.length - MAX_LIVE_PUMPS
    for (let i = 0; i < excess; i += 1) {
      stopPump(live[i][0], { force: true })
    }
  }
}

function errorText(error) {
  return String((error && error.message) || error)
}

/** Queue mutations the composer drives: withdraw = remove, send-now = steer, edit = edit. */
export const QUEUE_ACTIONS = Object.freeze(['remove', 'steer', 'edit'])

/**
 * Validate one `sessionUpdateQueue` payload against the Host SDK's
 * `SessionUpdateQueueRequest` (`remove` | `steer` | `edit`).
 *
 * @param {unknown} body RPC payload
 * @returns {{ok: true, request: object} | {ok: false, available: false, blocked: false, code: string, error: string}}
 */
export function normalizeQueueUpdate(body) {
  const source = body && typeof body === 'object' ? body : {}
  const sessionId = typeof source.sessionId === 'string' ? source.sessionId.trim() : ''
  const itemId = typeof source.itemId === 'string' ? source.itemId.trim() : ''
  const actionObj = source.action && typeof source.action === 'object' ? source.action : null
  const kind = actionObj && typeof actionObj.kind === 'string' ? actionObj.kind : ''
  if (!sessionId || !itemId) {
    return {
      ok: false,
      available: false,
      blocked: false,
      code: 'BAD_REQUEST',
      error: 'sessionId 与 itemId 必填',
    }
  }
  if (QUEUE_ACTIONS.indexOf(kind) < 0) {
    return {
      ok: false,
      available: false,
      blocked: false,
      code: 'INVALID_QUEUE_ACTION',
      error: 'QueueAction 只接受 remove（撤回）、steer（插话）或 edit（编辑）',
    }
  }
  if (kind === 'edit') {
    let content = null
    if (Array.isArray(actionObj.content) && actionObj.content.length > 0) {
      const normalized = []
      for (const block of actionObj.content) {
        if (!block || typeof block !== 'object' || block.type !== 'text' || typeof block.text !== 'string') {
          return {
            ok: false,
            available: false,
            blocked: false,
            code: 'INVALID_QUEUE_ACTION',
            error: 'QueueAction edit 只支持纯文本内容块',
          }
        }
        normalized.push({ type: 'text', text: block.text })
      }
      if (!normalized.some((block) => block.text.trim().length > 0)) {
        return {
          ok: false,
          available: false,
          blocked: false,
          code: 'INVALID_QUEUE_ACTION',
          error: 'QueueAction edit 的文本内容不能为空',
        }
      }
      content = normalized
    } else if (typeof actionObj.text === 'string' && actionObj.text.trim().length > 0) {
      content = [{ type: 'text', text: actionObj.text }]
    } else {
      return {
        ok: false,
        available: false,
        blocked: false,
        code: 'INVALID_QUEUE_ACTION',
        error: 'QueueAction edit 需要非空的 content 文本块',
      }
    }
    return { ok: true, request: { sessionId, itemId, action: { kind: 'edit', content } } }
  }
  return { ok: true, request: { sessionId, itemId, action: { kind } } }
}

/**
 * Forward one queue mutation to the real `sessionController.updateQueue`
 * service. Success requires the Host's `{ accepted: true }` acknowledgement;
 * a missing service reports `blocked`, and an unacknowledged or failed call
 * stays an explicit error so the client never fakes a mutation.
 *
 * @param {object|null} api live sessionController service
 * @param {unknown} body RPC payload
 * @returns {Promise<object>} explicit success / blocked / error result
 */
export async function runSessionUpdateQueue(api, body) {
  const normalized = normalizeQueueUpdate(body)
  if (!normalized.ok) return normalized
  if (!api || typeof api.updateQueue !== 'function') {
    return {
      ok: false,
      available: false,
      blocked: true,
      reason: 'host-action-unavailable',
      error: 'Host 未组合 sessionController.updateQueue',
    }
  }
  try {
    const value = await api.updateQueue(normalized.request)
    if (!value || value.accepted !== true) {
      return {
        ok: false,
        available: true,
        blocked: false,
        code: 'QUEUE_NOT_ACKNOWLEDGED',
        error: 'Host 未确认队列操作',
      }
    }
    return {
      ok: true,
      available: true,
      blocked: false,
      accepted: true,
      action: normalized.request.action.kind,
      sessionId: normalized.request.sessionId,
      itemId: normalized.request.itemId,
    }
  } catch (error) {
    return {
      ok: false,
      available: true,
      blocked: false,
      code: (error && error.code) || 'QUEUE_UPDATE_FAILED',
      error: errorText(error),
    }
  }
}

/* --------------------------------------------------------------------- */
/* skills + slash commands                                               */
/*                                                                       */
/* Two real Host capabilities back the composer's `/` palette:            */
/*  - `sessionSkillCatalog.list({sessionId})` lists the user-invocable     */
/*    skills of one Session composition (cold-readable); a skill pick only */
/*    inserts `/name` text — `dsh-tool-skill` injects the body on send.    */
/*  - `commands.list(agent)` / `commands.execute(agent, line, [], signal)` */
/*    list and run the session's commands against the exact Agent.         */
/* Both helpers below stay pure/testable through injected services; the    */
/* dispatch cases wire the live Context into them.                         */
/* --------------------------------------------------------------------- */

/** Catalog reads are bounded; a command execution itself is not timed out. */
const SLASH_CATALOG_TIMEOUT_MS = 15000
/** Host command grammar (`dsh-commands` parseCommand), without the slash. */
const SLASH_COMMAND_NAME = /^[a-z][a-z0-9_-]*$/u

/** Normalize the skill entries of `sessionSkillCatalog.list`. */
export function normalizeSlashSkills(value) {
  const list = Array.isArray(value) ? value : []
  const seen = new Set()
  const out = []
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue
    const name = String(raw.name === undefined || raw.name === null ? '' : raw.name).trim()
    if (!name || /\s|\//u.test(name) || seen.has(name)) continue
    seen.add(name)
    const entry = { name, description: String(raw.description || '') }
    if (raw.whenToUse) entry.whenToUse = String(raw.whenToUse)
    if (raw.path) entry.path = String(raw.path)
    entry.modelInvocable = raw.modelInvocable !== false
    out.push(entry)
  }
  out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  return out
}

/** Normalize the command descriptors of `commands.list`. */
export function normalizeSlashCommands(value) {
  const list = Array.isArray(value) ? value : []
  const seen = new Set()
  const out = []
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue
    const name = String(raw.name === undefined || raw.name === null ? '' : raw.name).trim()
    if (!SLASH_COMMAND_NAME.test(name) || seen.has(name)) continue
    seen.add(name)
    const entry = { name, description: String(raw.description || '') }
    if (raw.definitionId) entry.definitionId = String(raw.definitionId)
    if (raw.input && typeof raw.input === 'object' && typeof raw.input.hint === 'string' && raw.input.hint) {
      entry.input = { hint: String(raw.input.hint) }
      if (raw.input.attachments === true) entry.input.attachments = true
    }
    out.push(entry)
  }
  out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  return out
}

/**
 * Read the `/` palette catalog for one Session from the real Host services.
 *
 * Skills and commands are independent: one may be unavailable or fail while
 * the other still serves. `ok` requires at least one usable source; the reply
 * carries the same per-source blocked/error detail so the client can label the
 * partial result honestly.
 *
 * @param {{sessionId?: unknown, skillsCatalog?: object|null, commands?: object|null,
 *   resolveAgent?: ((sessionId: string) => Promise<object|null>)|null,
 *   signal?: AbortSignal}} input
 * @returns {Promise<object>} explicit catalog / blocked / error result
 */
export async function collectSlashCatalog(input) {
  const source = input && typeof input === 'object' ? input : {}
  const sessionId = String(source.sessionId === undefined || source.sessionId === null ? '' : source.sessionId).trim()
  if (!sessionId) {
    return {
      ok: false,
      blocked: false,
      reason: 'bad-request',
      error: '缺少会话 id',
      sessionId: '',
      skills: [],
      commands: [],
      skillsBlocked: false,
      commandsBlocked: false,
      errors: [],
    }
  }
  const skillsCatalog = source.skillsCatalog || null
  const commands = source.commands || null
  const resolveAgent = typeof source.resolveAgent === 'function' ? source.resolveAgent : null
  const signal = source.signal || timeoutSignal(SLASH_CATALOG_TIMEOUT_MS)
  const result = {
    ok: true,
    sessionId,
    skills: [],
    commands: [],
    skillsBlocked: false,
    commandsBlocked: false,
    blocked: false,
    reason: '',
    error: '',
    errors: [],
  }

  if (skillsCatalog && typeof skillsCatalog.list === 'function') {
    try {
      const value = await skillsCatalog.list({ sessionId }, signal)
      result.skills = normalizeSlashSkills(value && value.skills)
    } catch (error) {
      result.errors.push({ source: 'skills', message: errorText(error) })
    }
  } else {
    result.skillsBlocked = true
  }

  if (commands && typeof commands.list === 'function' && resolveAgent) {
    const agent = await resolveAgent(sessionId)
    if (!agent) {
      result.commandsBlocked = true
      result.errors.push({ source: 'commands', message: '会话不可用，无法读取命令目录' })
    } else {
      try {
        result.commands = normalizeSlashCommands(await commands.list(agent))
      } catch (error) {
        result.errors.push({ source: 'commands', message: errorText(error) })
      }
    }
  } else {
    result.commandsBlocked = true
  }

  if (result.skillsBlocked && result.commandsBlocked) {
    return {
      ok: false,
      blocked: true,
      reason: 'host-action-unavailable',
      error: 'Host 没有组合 skills（sessionSkillCatalog）或 commands 服务',
      sessionId,
      skills: [],
      commands: [],
      skillsBlocked: true,
      commandsBlocked: true,
      errors: result.errors,
    }
  }
  return result
}

/**
 * Run one slash-command line through the real `commands.execute`.
 *
 * `ok` means the Host admitted and settled the command; `result.kind` carries
 * the handler's own success/error outcome. An unknown line, a missing service,
 * an unavailable Agent and a thrown handler stay explicit failures. No prompt
 * is ever sent and no composer text is changed here.
 *
 * @param {{sessionId?: unknown, line?: unknown, commands?: object|null,
 *   resolveAgent?: ((sessionId: string) => Promise<object|null>)|null,
 *   signal?: AbortSignal}} input
 * @returns {Promise<object>} explicit execution result
 */
export async function executeSlashCommand(input) {
  const source = input && typeof input === 'object' ? input : {}
  const sessionId = String(source.sessionId === undefined || source.sessionId === null ? '' : source.sessionId).trim()
  const line = String(source.line === undefined || source.line === null ? '' : source.line).trim()
  if (!sessionId) {
    return { ok: false, blocked: false, accepted: false, reason: 'bad-request', error: '缺少会话 id' }
  }
  const parsed = SLASH_COMMAND_LINE.exec(line)
  if (!parsed) {
    return { ok: false, blocked: false, accepted: false, reason: 'bad-request', error: '不是合法的斜杠命令' }
  }
  const commands = source.commands || null
  if (!commands || typeof commands.execute !== 'function') {
    return {
      ok: false,
      blocked: true,
      accepted: false,
      reason: 'host-action-unavailable',
      error: 'Host 没有组合 commands 服务',
    }
  }
  const resolveAgent = typeof source.resolveAgent === 'function' ? source.resolveAgent : null
  if (!resolveAgent) {
    return {
      ok: false,
      blocked: true,
      accepted: false,
      reason: 'host-action-unavailable',
      error: 'Host 没有组合 agents 服务',
    }
  }
  const agent = await resolveAgent(sessionId)
  if (!agent) {
    return {
      ok: false,
      blocked: false,
      accepted: false,
      reason: 'no-agent',
      error: '会话不可用，无法执行命令',
    }
  }
  // No timeout: a command handler may legitimately take a while. The caller
  // owns cancellation; an aborted call stays an explicit failure.
  const signal = source.signal || new AbortController().signal
  try {
    const execution = await commands.execute(agent, line, [], signal)
    if (!execution || typeof execution !== 'object') {
      return {
        ok: false,
        blocked: false,
        accepted: false,
        reason: 'unresolved-command',
        error: '命令不存在或语法不完整',
      }
    }
    const value = execution.result && typeof execution.result === 'object' ? execution.result : null
    if (!value) {
      return { ok: false, blocked: false, accepted: false, reason: 'bad-result', error: 'Host 返回了空命令结果' }
    }
    return {
      ok: true,
      blocked: false,
      accepted: true,
      sessionId,
      name: parsed[1],
      commandId: execution.commandId ? String(execution.commandId) : null,
      result: {
        kind: value.kind === 'success' ? 'success' : 'error',
        text: value.text === undefined || value.text === null ? '' : String(value.text),
      },
    }
  } catch (error) {
    appendLog({ event: 'slash-execute-failed', sessionId, name: parsed[1], message: errorText(error) })
    return {
      ok: false,
      blocked: false,
      accepted: false,
      reason: 'execute-failed',
      error: errorText(error),
    }
  }
}

function prepareToasterFileMutation(paths) {
  if (dirWatchService && typeof dirWatchService.releasePaths === 'function') {
    try {
      dirWatchService.releasePaths(paths)
    } catch {
      /* best effort */
    }
  }
  if (toasterService && typeof toasterService.prepareFileMutation === 'function') {
    try {
      toasterService.prepareFileMutation(paths)
    } catch {
      /* best effort */
    }
  }
  if (prismService && typeof prismService.prepareFileMutation === 'function') {
    try {
      prismService.prepareFileMutation(paths)
    } catch {
      /* best effort */
    }
  }
}

function beginToasterInAppWrite(dirs) {
  if (toasterService && typeof toasterService.beginInAppWrite === 'function') {
    try {
      toasterService.beginInAppWrite(dirs)
    } catch {
      /* best effort */
    }
  }
}

function endToasterInAppWrite(dirs) {
  if (toasterService && typeof toasterService.endInAppWrite === 'function') {
    try {
      toasterService.endInAppWrite(dirs)
    } catch {
      /* best effort */
    }
  }
}

async function notifyToasterFileMutation(detail) {
  if (toasterService && typeof toasterService.onFilesMutated === 'function') {
    try {
      await toasterService.onFilesMutated(detail || {})
    } catch (error) {
      appendLog({ event: 'toaster-file-sync-error', message: errorText(error) })
    }
  }
  if (prismService && typeof prismService.onFilesMutated === 'function') {
    try {
      await prismService.onFilesMutated(detail || {})
    } catch (error) {
      appendLog({ event: 'prism-file-sync-error', message: errorText(error) })
    }
  }
}

function historyStepPreparePaths(steps, forward) {
  const out = []
  for (const step of Array.isArray(steps) ? steps : []) {
    if (!step) continue
    if (step.kind === 'rename' || step.kind === 'move') {
      const p = forward ? step.from : step.to
      if (p) out.push(p)
    } else if (step.kind === 'copy') {
      if (!forward && step.to) out.push(step.to)
    } else if (step.kind === 'trash') {
      if (forward && step.path) out.push(step.path)
    } else if (step.kind === 'mkdir' || step.kind === 'created') {
      if (!forward && step.path) out.push(step.path)
    } else if (step.kind === 'batchRename' && Array.isArray(step.pairs)) {
      for (const pair of step.pairs) {
        const p = forward ? pair.from : pair.to
        if (p) out.push(p)
      }
    }
  }
  return out
}

function recordHistoryStepSync(step, forward, pathOut, detail) {
  if (!step || !detail) return
  if (!Array.isArray(detail.added)) detail.added = []
  if (step.kind === 'rename' || step.kind === 'move') {
    const from = forward ? step.from : step.to
    const to = pathOut || (forward ? step.to : step.from)
    if (from && to) detail.moved.push({ from, to })
  } else if (step.kind === 'batchRename' && Array.isArray(step.pairs)) {
    for (const pair of step.pairs) {
      const from = forward ? pair.from : pair.to
      const to = forward ? pair.to : pair.from
      if (from && to) detail.moved.push({ from, to })
    }
  } else if (step.kind === 'copy') {
    if (!forward && (pathOut || step.to)) detail.deleted.push(pathOut || step.to)
    else if (forward && (pathOut || step.to)) detail.added.push(pathOut || step.to)
  } else if (step.kind === 'created') {
    if (!forward && (pathOut || step.path)) detail.deleted.push(pathOut || step.path)
    else if (forward && (pathOut || step.path)) detail.added.push(pathOut || step.path)
  } else if (step.kind === 'trash') {
    if (forward && step.path) detail.deleted.push(step.path)
    else if (!forward && (pathOut || step.path)) detail.added.push(pathOut || step.path)
  } else if (step.kind === 'mkdir') {
    if (!forward && step.path) detail.deleted.push(step.path)
  }
}

async function pasteInto(body) {
  const sources = Array.isArray(body.sources) ? body.sources : body.source ? [body.source] : []
  // Accept the clipboard's own word for it too, so a caller that forwards
  // "cut" verbatim still moves instead of silently copying.
  const mode = body.mode === 'move' || body.mode === 'cut' ? 'move' : 'copy'
  if (mode === 'move' && sources.length > 0) prepareToasterFileMutation(sources)
  const done = []
  const failed = []
  const writeDirs = body.destination ? [body.destination] : []
  if (writeDirs.length > 0) beginToasterInAppWrite(writeDirs)
  try {
    for (const source of sources) {
      try {
        done.push(await copyTree(source, body.destination, { mode, conflict: body.conflict }))
      } catch (error) {
        failed.push({ path: source, error: errorText(error) })
      }
    }
  } finally {
    if (writeDirs.length > 0) endToasterInAppWrite(writeDirs)
  }
  // Record one history step per moved/copied file so undo can reverse each.
  const steps = done
    .filter((item) => item && item.destination && item.source && !item.skipped)
    .map((item) => ({ kind: item.moved ? 'move' : 'copy', from: item.source, to: item.destination }))
  if (steps.length > 0) pushHistory(historyEntry('paste', steps, mode === 'move' ? '移动' : '复制'))
  const moved = steps.filter((s) => s.kind === 'move').map((s) => ({ from: s.from, to: s.to }))
  const added = steps.map((s) => s.to).filter(Boolean)
  if (moved.length > 0 || added.length > 0 || (mode === 'move' && sources.length > 0)) {
    await notifyToasterFileMutation({ moved, deleted: [], added })
  }
  return { mode, destination: body.destination, done, failed }
}

async function trashPaths(body) {
  const paths = Array.isArray(body.paths) ? body.paths : body.path ? [body.path] : []
  if (paths.length > 0) prepareToasterFileMutation(paths)
  const done = []
  const failed = []
  for (const target of paths) {
    try {
      done.push(await trash.trash(target))
    } catch (error) {
      failed.push({ path: target, error: errorText(error) })
    }
  }
  const steps = done
    .filter((item) => item && item.id)
    .map((item) => ({ kind: 'trash', id: item.id, path: item.originalPath || item.path }))
  if (steps.length > 0) pushHistory(historyEntry('trash', steps, '删除'))
  await notifyToasterFileMutation({ moved: [], deleted: steps.map((s) => s.path).filter(Boolean) })
  return { done, failed }
}

// Undo/redo: in-memory only. External changes can invalidate the file system
// state, so a persistent stack would be misleading.
const HISTORY = { undo: [], redo: [] }
const MAX_HISTORY = 50

function pushHistory(entry) {
  HISTORY.undo.push(Object.assign({ at: Date.now() }, entry))
  if (HISTORY.undo.length > MAX_HISTORY) HISTORY.undo.shift()
  HISTORY.redo.length = 0
}

/** Execute one recorded step forwards (redo) or backwards (undo). */
async function applyStep(step, forward, options = {}) {
  const { dirname, basename } = await import('node:path')
  const signal = options && options.signal ? options.signal : null
  const onProgress = options && typeof options.onProgress === 'function' ? options.onProgress : null
  if (step.kind === 'rename') {
    const source = forward ? step.from : step.to
    const name = forward ? basename(step.to) : basename(step.from)
    await renameTree(source, name)
    return forward ? step.to : step.from
  }
  if (step.kind === 'move') {
    const source = forward ? step.from : step.to
    const target = forward ? step.to : step.from
    const writeDirs = Array.from(new Set([dirname(source), dirname(target)].filter(Boolean)))
    await ensureDirectory(dirname(target))
    if (writeDirs.length > 0) beginToasterInAppWrite(writeDirs)
    try {
      const result = await copyTree(source, target, {
        mode: 'move',
        conflict: 'rename',
        exactTarget: true,
        signal,
        onProgress,
      })
      return result.destination
    } finally {
      if (writeDirs.length > 0) endToasterInAppWrite(writeDirs)
    }
  }
  if (step.kind === 'copy') {
    if (forward) {
      if (step._undoTrashId) {
        const trashId = step._undoTrashId
        const restored = await trash.restore(trashId, { signal, onProgress })
        delete step._undoTrashId
        return restored.destination
      }
      const result = await copyTree(step.from, dirname(step.to), {
        mode: 'copy',
        conflict: 'rename',
        signal,
        onProgress,
      })
      return result.destination
    }
    // Undoing a copy means removing what it created: the trash keeps it recoverable.
    const original = step.from
    const fallback = path.join(path.dirname(step.to), path.basename(original))
    const rec = await trash.trash(fs.existsSync(step.to) ? step.to : fallback, { signal, onProgress })
    if (rec && rec.id) step._undoTrashId = rec.id
    return step.to
  }
  if (step.kind === 'trash') {
    if (forward) {
      const targetPath = options && options.overridePath ? options.overridePath : step.path
      const rec = await trash.trash(targetPath, { signal, onProgress })
      if (rec && rec.id) step.id = rec.id
      return targetPath
    }
    const restored = await trash.restore(step.id, { signal, onProgress })
    return restored.destination
  }
  if (step.kind === 'batchRename' && Array.isArray(step.pairs)) {
    const pairs = forward
      ? step.pairs.map((p) => ({ from: p.from, to: p.to }))
      : step.pairs.map((p) => ({ from: p.to, to: p.from }))
    await batchRenamePairs(pairs)
    return pairs.length > 0 ? pairs[0].to : ''
  }
  if (step.kind === 'created') {
    if (forward) {
      if (step._undoTrashId) {
        const trashId = step._undoTrashId
        const restored = await trash.restore(trashId, { signal, onProgress })
        delete step._undoTrashId
        return restored.destination
      }
      return step.path
    }
    if (step.path && fs.existsSync(step.path)) {
      const rec = await trash.trash(step.path, { signal, onProgress })
      if (rec && rec.id) step._undoTrashId = rec.id
    }
    return step.path
  }
  if (step.kind === 'mkdir') {
    if (forward) {
      await ensureDirectory(step.path)
      return step.path
    }
    try {
      await rawFsp.rmdir(step.path)
    } catch (error) {
      if (!error || (error.code !== 'ENOENT' && error.code !== 'ENOTEMPTY' && error.code !== 'EEXIST')) throw error
    }
    return step.path
  }
  throw new Error('未知的操作类型')
}

const folderStats = createFolderStatsManager()

const fileOps = createFileOpManager({
  trash,
  history: HISTORY,
  pushHistory,
  historyEntry,
  applyStep,
  beforeMutate: (paths) => prepareToasterFileMutation(paths),
  beginWrite: (dirs) => beginToasterInAppWrite(dirs),
  endWrite: (dirs) => endToasterInAppWrite(dirs),
  onMutated: async (touched, scope, detail) => {
    if (workspaceMetricsService) {
      if (scope === 'all') {
        workspaceMetricsService.invalidateAll()
      } else if (Array.isArray(touched) && touched.length > 0) {
        workspaceMetricsService.invalidatePaths(touched)
      }
    }
    if (detail) {
      await notifyToasterFileMutation(detail)
    }
  },
})

function invalidateWorkspaceSessions() {
  sharedSessionList.invalidate()
  if (workspaceMetricsService && typeof workspaceMetricsService.invalidateSessions === 'function') {
    workspaceMetricsService.invalidateSessions()
  }
}

let sessionTransferService = null

const aiSidechatStore = createAiSidechatStore({
  dataDir: DATA_DIR,
  onLog: (event) => appendLog(event),
})

const aiHeldStore = createAiHeldStore({
  dataDir: DATA_DIR,
  getImageLimits: () => {
    const cap = attachmentCapability()
    return cap && cap.limits ? cap.limits : null
  },
  onLog: (event) => appendLog(event),
})

const upstreamStore = createUpstreamStore({
  dataDir: DATA_DIR,
  onLog: (event) => appendLog(event),
})

const upstreamDiag = createUpstreamDiag({
  dataDir: DATA_DIR,
})

async function purgeSessionPluginArtifacts(sessionIds) {
  const ids = Array.from(
    new Set(
      (Array.isArray(sessionIds) ? sessionIds : sessionIds ? [sessionIds] : [])
        .map((id) => String(id || '').trim())
        .filter(Boolean),
    ),
  )
  if (ids.length === 0) return
  if (aiTurnSummaryStore && typeof aiTurnSummaryStore.purgeSessionsData === 'function') {
    await aiTurnSummaryStore.purgeSessionsData(ids).catch(() => {})
  }
  if (cardSummaryService && typeof cardSummaryService.purgeSessions === 'function') {
    await cardSummaryService.purgeSessions(ids).catch(() => {})
  }
  if (supervisorBriefingService && typeof supervisorBriefingService.purgeSessions === 'function') {
    await supervisorBriefingService.purgeSessions(ids).catch(() => {})
  }
}

async function attachPromotedSidechatToWorkspace({ sessionId, parentSessionId, workspacePath } = {}) {
  const sid = String(sessionId || '').trim()
  if (!sid) return { workspaceId: null, workspacePath: '' }
  const registry = hostGet('workspaceRegistry')
  let wsEntity = null
  let resolvedPath = typeof workspacePath === 'string' ? workspacePath : ''
  const norm = (p) =>
    String(p || '')
      .replace(/[\\/]+/g, '/')
      .replace(/\/+$/, '')
      .toLowerCase()

  if (registry && typeof registry.list === 'function') {
    try {
      const list = registry.list() || []
      if (parentSessionId) {
        wsEntity = list.find((w) => w && Array.isArray(w.sessionIds) && w.sessionIds.includes(parentSessionId)) || null
      }
      if (!wsEntity && resolvedPath) {
        const want = norm(resolvedPath)
        wsEntity =
          list.find((w) => {
            const p = readWorkspacePath(w, registry)
            return Boolean(p && norm(p) === want)
          }) || null
      }
    } catch {
      /* fall through */
    }
  }
  if (!wsEntity && resolvedPath && registry && typeof registry.resolveByPath === 'function') {
    try {
      wsEntity = await registry.resolveByPath(resolvedPath)
    } catch {
      /* fall through */
    }
  }
  if (!wsEntity && resolvedPath && registry && typeof registry.create === 'function') {
    try {
      wsEntity = await registry.create(resolvedPath)
    } catch {
      /* fall through */
    }
  }
  let workspaceId = wsEntity ? String(wsEntity.id || wsEntity.workspaceId || '') : ''
  const wsEntityPath = readWorkspacePath(wsEntity, registry)
  if (wsEntityPath) {
    resolvedPath = wsEntityPath
  }
  if (wsEntity && typeof wsEntity.attachSession === 'function') {
    await attachSessionExclusive(wsEntity, sid, registry)
  }

  // Immediately update local workspaceSnapshot so the very next `workspaceSessions` sees the promoted session.
  const snapWs =
    workspaceSnapshot.items.find((item) => item && workspaceId && item.workspaceId === workspaceId) ||
    workspaceSnapshot.items.find(
      (item) => item && parentSessionId && Array.isArray(item.sessionIds) && item.sessionIds.includes(parentSessionId),
    ) ||
    workspaceSnapshot.items.find((item) => item && resolvedPath && norm(item.path) === norm(resolvedPath))
  if (snapWs) {
    if (!workspaceId && snapWs.workspaceId) workspaceId = String(snapWs.workspaceId)
    if (!resolvedPath && snapWs.path) resolvedPath = String(snapWs.path)
    if (!Array.isArray(snapWs.sessionIds)) snapWs.sessionIds = []
    if (!snapWs.sessionIds.includes(sid)) snapWs.sessionIds = snapWs.sessionIds.concat([sid])
  }
  return { workspaceId: workspaceId || null, workspacePath: resolvedPath || '' }
}

async function syncPromotedSessionWorkspace({ sessionId, sourceSessionId, parentSessionId, workspacePath } = {}) {
  const sid = String(sessionId || '').trim()
  if (!sid) return { workspaceId: null, workspacePath: typeof workspacePath === 'string' ? workspacePath : '' }
  const registry = hostGet('workspaceRegistry')
  let wsEntity = null
  let resolvedPath = typeof workspacePath === 'string' ? workspacePath : ''
  const norm = (p) =>
    String(p || '')
      .replace(/[\\/]+/g, '/')
      .replace(/\/+$/, '')
      .toLowerCase()

  if (registry && typeof registry.resolveBySession === 'function') {
    try {
      wsEntity =
        registry.resolveBySession(sid) ||
        (sourceSessionId ? registry.resolveBySession(sourceSessionId) : null) ||
        (parentSessionId ? registry.resolveBySession(parentSessionId) : null) ||
        null
    } catch {
      /* ignore */
    }
  }
  if (!wsEntity && resolvedPath && registry && typeof registry.resolveByPath === 'function') {
    try {
      wsEntity = await registry.resolveByPath(resolvedPath)
    } catch {
      /* ignore */
    }
  }
  let workspaceId = wsEntity ? String(wsEntity.id || wsEntity.workspaceId || '') : ''
  const wsEntityPath = readWorkspacePath(wsEntity, registry)
  if (wsEntityPath) resolvedPath = wsEntityPath

  const snapWs =
    workspaceSnapshot.items.find((item) => item && workspaceId && item.workspaceId === workspaceId) ||
    workspaceSnapshot.items.find(
      (item) =>
        item &&
        Array.isArray(item.sessionIds) &&
        ((sourceSessionId && item.sessionIds.includes(sourceSessionId)) ||
          (parentSessionId && item.sessionIds.includes(parentSessionId))),
    ) ||
    workspaceSnapshot.items.find((item) => item && resolvedPath && norm(item.path) === norm(resolvedPath))
  if (snapWs) {
    if (!workspaceId && snapWs.workspaceId) workspaceId = String(snapWs.workspaceId)
    if (!resolvedPath && snapWs.path) resolvedPath = String(snapWs.path)
    if (!Array.isArray(snapWs.sessionIds)) snapWs.sessionIds = []
    if (!snapWs.sessionIds.includes(sid)) snapWs.sessionIds = snapWs.sessionIds.concat([sid])
  }
  return { workspaceId: workspaceId || null, workspacePath: resolvedPath || '' }
}

const sessionTrash = createSessionTrash({
  dataDir: DATA_DIR,
  workspaceRegistry: () => hostGet('workspaceRegistry'),
  workspaceController: () => hostGet('workspaceController'),
  sessionPersistence: () => hostGet('sessionPersistence'),
  archivedSessionIds: () => workspaceSnapshot.archivedSessionIds,
  pinnedSessionIds: () => workspaceSnapshot.pinnedSessionIds,
  isSessionBusy: async (sid) =>
    sessionTransferService && typeof sessionTransferService.isSessionBusy === 'function'
      ? sessionTransferService.isSessionBusy(sid)
      : false,
  discoverDescendants: async (sid) =>
    sessionTransferService && typeof sessionTransferService.discoverDescendantIds === 'function'
      ? sessionTransferService.discoverDescendantIds(sid)
      : [],
  discoverSidechats: async (treeIds) =>
    aiSidechatStore.listUnpromotedByParents(treeIds, { includeTrashed: true }).map((rec) => rec.sessionId),
  onTrashSidechats: async (sidechatIds, { workspacePath = '' } = {}) => {
    const ids = Array.isArray(sidechatIds) ? sidechatIds : []
    const scApi = sessionService()
    for (const scid of ids) {
      await cancelSessionSafe(scApi, scid)
      try {
        stopPump(scid)
      } catch {
        /* ignore */
      }
      const scRec = aiSidechatStore.get(scid)
      if (scRec && scRec.nativeOrigin === 'side') {
        await archiveSessionById(scid, { stopActivity: true }).catch(() => {})
      } else {
        await internalWorkspaces
          .isolateSessionToInternal(scid, 'temp', {
            archive: true,
            workspacePath,
            reason: 'parent-session-trashed',
          })
          .catch(() => archiveSessionById(scid, { stopActivity: true }).catch(() => {}))
      }
    }
    await aiSidechatStore.setTrashedByParent(ids, true)
  },
  onRestoreSidechats: async (sidechatIds) => {
    await aiSidechatStore.setTrashedByParent(sidechatIds, false)
  },
  onTrashOrphanEntry: async (entry) => {
    if (!entry || !entry.sessionId) return
    const sid = entry.sessionId
    const scApi = sessionService()
    await cancelSessionSafe(scApi, sid)
    try {
      stopPump(sid)
    } catch {
      /* ignore */
    }
    const scRec = entry.orphanKind === 'orphan-sidechat' ? aiSidechatStore.get(sid) : null
    if (scRec && scRec.nativeOrigin === 'side') {
      await archiveSessionById(sid, { stopActivity: true }).catch(() => {})
    } else {
      await internalWorkspaces
        .isolateSessionToInternal(sid, 'temp', {
          archive: true,
          workspacePath: entry.workspacePath || '',
          reason: 'orphan-patrol-trash',
        })
        .catch(() => archiveSessionById(sid, { stopActivity: true }).catch(() => {}))
    }
    if (entry.orphanKind === 'orphan-sidechat') {
      await aiSidechatStore.setTrashedByParent([sid], true).catch(() => {})
    }
  },
  onRestoreOrphanEntry: async (entry) => {
    if (!entry || !entry.sessionId) return
    const sid = entry.sessionId
    if (entry.orphanKind === 'orphan-sidechat') {
      await aiSidechatStore.setTrashedByParent([sid], false).catch(() => {})
      const scRec = aiSidechatStore.get(sid)
      if (!scRec || scRec.nativeOrigin !== 'side') {
        await internalWorkspaces
          .isolateSessionToInternal(sid, 'temp', { archive: false, reason: 'orphan-sidechat-restore' })
          .catch(() => {})
      }
      return
    }
    if (entry.orphanKind === 'orphan-subagent') {
      // Subagents belong to their parent session tree, never as standalone user workspace sessions.
      await internalWorkspaces.detachSessionFromKind('temp', sid).catch(() => {})
      return
    }
    if (entry.internalKind === 'toaster' || entry.internalKind === 'prism' || entry.internalKind === 'temp') {
      if (entry.internalKind !== 'temp') {
        await internalWorkspaces.detachSessionFromKind('temp', sid).catch(() => {})
      }
      await internalWorkspaces.attachSessionTo(entry.internalKind, sid).catch(() => {})
      return
    }
    if (entry.workspacePath) {
      await internalWorkspaces.detachSessionFromKind('temp', sid).catch(() => {})
      const registry = hostGet('workspaceRegistry')
      if (registry && typeof registry.resolveByPath === 'function') {
        const ws = await registry.resolveByPath(entry.workspacePath).catch(() => null)
        if (ws && typeof ws.attachSession === 'function') {
          await attachSessionExclusive(ws, sid, registry).catch(() => {})
        }
      }
    }
  },
  onPurgeSessions: async ({ sidechatIds = [], allIds = [], entries = [] } = {}) => {
    const purgedAll = new Set(Array.isArray(allIds) ? allIds.filter(Boolean) : [])
    const runDirsToDelete = new Set()
    const disposeIds = new Set(Array.isArray(sidechatIds) ? sidechatIds.filter(Boolean) : [])
    const workspacePathById = new Map()
    for (const ent of Array.isArray(entries) ? entries : []) {
      if (!ent) continue
      const entPath = typeof ent.workspacePath === 'string' ? ent.workspacePath.trim() : ''
      if (ent.sessionId && entPath) workspacePathById.set(ent.sessionId, entPath)
      const sidechatIds = Array.isArray(ent.sidechatSessionIds)
        ? ent.sidechatSessionIds
        : Array.isArray(ent.sidechatIds)
          ? ent.sidechatIds
          : []
      if (sidechatIds.length > 0 && entPath) {
        for (const scId of sidechatIds) {
          if (scId && !workspacePathById.has(scId)) workspacePathById.set(scId, entPath)
        }
      }
      if (ent.orphanKind && ent.sessionId) disposeIds.add(ent.sessionId)
      if (Array.isArray(ent.runDirs)) {
        for (const dir of ent.runDirs) {
          if (typeof dir === 'string' && dir.trim()) runDirsToDelete.add(dir.trim())
        }
      }
    }
    for (const dsid of disposeIds) {
      const res = await internalWorkspaces
        .disposeDisposableSession(dsid, {
          reason: 'session-trash-purged',
          cancel: true,
          detachAllUserWorkspaces: true,
          workspacePath: workspacePathById.get(dsid) || '',
          attachFallbackKind: 'temp',
        })
        .catch(() => null)
      if (res && Array.isArray(res.cleanedIds)) {
        for (const cid of res.cleanedIds) {
          if (cid) purgedAll.add(String(cid))
        }
      }
    }
    for (const dir of runDirsToDelete) {
      await safeRemoveDisposableRunDir(dir, DATA_DIR).catch(() => {})
    }
    const finalIds = Array.from(purgedAll)
    if (finalIds.length > 0) {
      await aiSidechatStore.remove(finalIds).catch(() => {})
      await purgeSessionPluginArtifacts(finalIds)
    }
  },
  stopPump: (sid) => stopPump(sid),
  onWorkspaceStateChanged: (next) => {
    if (next && Array.isArray(next.archivedSessionIds)) {
      workspaceSnapshot.archivedSessionIds = next.archivedSessionIds.slice()
    }
    if (next && Array.isArray(next.pinnedSessionIds)) {
      workspaceSnapshot.pinnedSessionIds = next.pinnedSessionIds.slice()
    }
  },
  onMutated: ({ kind, sessionIds } = {}) => {
    if (kind === 'trash' || kind === 'purge') {
      const removedSet = new Set(Array.isArray(sessionIds) ? sessionIds : [])
      if (removedSet.size > 0) {
        for (const item of workspaceSnapshot.items) {
          if (item && Array.isArray(item.sessionIds)) {
            item.sessionIds = item.sessionIds.filter((id) => !removedSet.has(id))
          }
        }
      }
    }
    invalidateWorkspaceSessions()
  },
  onLog: (event) => appendLog(event),
})

function isHiddenSessionId(sessionId) {
  return (
    sessionTrash.isHidden(sessionId) || aiSidechatStore.isHidden(sessionId) || upstreamStore.isHiddenSession(sessionId)
  )
}

function allHiddenSessionIds() {
  return Array.from(
    new Set([
      ...sessionTrash.hiddenIds(),
      ...aiSidechatStore.getHiddenSessionIds(),
      ...upstreamStore.getHiddenSessionIds(),
    ]),
  )
}

const internalWorkspaces = createInternalWorkspaceManager({
  dataDir: DATA_DIR,
  workspaceRegistry: () => hostGet('workspaceRegistry'),
  workspaceViews: () => workspaceSnapshot.items,
  workspaceController: () => hostGet('workspaceController'),
  sessionPersistence: () => hostGet('sessionPersistence'),
  sessionController: sessionService,
  stopPump: (sid) => stopPump(sid),
  markPurged: (ids) => sessionTrash.markPurged(ids),
  isPurged: (sid) => sessionTrash.isPurged(sid),
  isTrashed: (sid) => sessionTrash.isHidden(sid) && !sessionTrash.isPurged(sid),
  isProtectedSession: (sid) => aiSidechatStore.isHidden(sid),
  discoverDescendants: async (sid) =>
    sessionTransferService && typeof sessionTransferService.discoverDescendantIds === 'function'
      ? sessionTransferService.discoverDescendantIds(sid)
      : [],
  onWorkspaceStateChanged: (next) => {
    if (next && Array.isArray(next.archivedSessionIds)) {
      workspaceSnapshot.archivedSessionIds = next.archivedSessionIds.slice()
    }
    if (next && Array.isArray(next.pinnedSessionIds)) {
      workspaceSnapshot.pinnedSessionIds = next.pinnedSessionIds.slice()
    }
  },
  onLog: (event) => appendLog(event),
})

sessionTransferService = createSessionTransferService({
  sessionController: sessionService,
  sessionPersistence: () => hostGet('sessionPersistence'),
  sessionProjectionCache: () => hostGet('sessionProjectionCache'),
  workspaceRegistry: () => hostGet('workspaceRegistry'),
  workspaceController: () => hostGet('workspaceController'),
  sessionTrash,
  archivedSessionIds: () => workspaceSnapshot.archivedSessionIds,
  pinnedSessionIds: () => workspaceSnapshot.pinnedSessionIds,
  onWorkspaceStateChanged: (next) => {
    if (next && Array.isArray(next.archivedSessionIds)) {
      workspaceSnapshot.archivedSessionIds = next.archivedSessionIds.slice()
    }
    if (next && Array.isArray(next.pinnedSessionIds)) {
      workspaceSnapshot.pinnedSessionIds = next.pinnedSessionIds.slice()
    }
  },
  isSidechatSessionId: (sid) => Boolean(aiSidechatStore.get(sid)),
  discoverSidechats: async (treeIds) => aiSidechatStore.listUnpromotedByParents(treeIds),
  isolateClonedSidechat: async (sid, opts = {}) => internalWorkspaces.isolateSessionToInternal(sid, 'temp', opts),
  onSidechatsMigrated: async ({ moved = [], sidechatRemaps = [], targetWorkspacePath = '' } = {}) => {
    const rootSessionMap = new Map()
    for (const m of Array.isArray(moved) ? moved : []) {
      if (!m) continue
      const oldRoot = String(m.originalSessionId || m.sourceSessionId || '').trim()
      const newRoot = String(m.targetSessionId || '').trim()
      if (oldRoot && newRoot && oldRoot !== newRoot) rootSessionMap.set(oldRoot, newRoot)
      const srcChildren = Array.isArray(m.sourceChildSessionIds) ? m.sourceChildSessionIds : []
      const dstChildren = Array.isArray(m.childSessionIds) ? m.childSessionIds : []
      const pairCount = Math.min(srcChildren.length, dstChildren.length)
      for (let i = 0; i < pairCount; i += 1) {
        const oldChild = String(srcChildren[i] || '').trim()
        const newChild = String(dstChildren[i] || '').trim()
        if (oldChild && newChild && oldChild !== newChild) rootSessionMap.set(oldChild, newChild)
      }
    }
    const remapsList = Array.isArray(sidechatRemaps) ? sidechatRemaps : []
    const clonedRemaps = remapsList.filter(
      (r) => r && r.cloned === true && r.oldSessionId && r.newSessionId && r.oldSessionId !== r.newSessionId,
    )
    const fallbackRemaps = remapsList.filter((r) => r && (!r.cloned || r.oldSessionId === r.newSessionId))

    let effectiveRemaps = []
    if (clonedRemaps.length > 0) {
      let migRes = null
      try {
        migRes = await aiSidechatStore.replaceMigrated(clonedRemaps)
      } catch (error) {
        appendLog({ event: 'sidechat-replace-migrated-error', message: errorText(error) })
        return
      }
      const migratedOldIds = new Set(
        (migRes && Array.isArray(migRes.migrated) ? migRes.migrated : [])
          .map((item) => String((item && item.oldSessionId) || '').trim())
          .filter(Boolean),
      )
      effectiveRemaps = clonedRemaps.filter((r) => migratedOldIds.has(String((r && r.oldSessionId) || '').trim()))
    }

    // Build complete old->new session map BEFORE remapping fallback Sidechats so any nested
    // fallback Sidechat whose parent was a cloned Sidechat (or its subagent) re-anchors accurately.
    const fullSessionMap = new Map(rootSessionMap)
    const forkRemaps = []
    for (const r of effectiveRemaps) {
      fullSessionMap.set(r.oldSessionId, r.newSessionId)
      const srcKids = Array.isArray(r.sourceChildSessionIds) ? r.sourceChildSessionIds : []
      const dstKids = Array.isArray(r.childSessionIds) ? r.childSessionIds : []
      const scPairCount = Math.min(srcKids.length, dstKids.length)
      for (let i = 0; i < scPairCount; i += 1) {
        const oldKid = String(srcKids[i] || '').trim()
        const newKid = String(dstKids[i] || '').trim()
        if (oldKid && newKid && oldKid !== newKid) fullSessionMap.set(oldKid, newKid)
      }
      forkRemaps.push({
        oldChildId: r.oldSessionId,
        newChildId: r.newSessionId,
        newParentId: r.newParentSessionId,
        forkAtSeq: r.forkAtSeq !== undefined ? r.forkAtSeq : r.record ? r.record.forkAtSeq : null,
        isSidechat: true,
      })
    }

    if (fallbackRemaps.length > 0 || (effectiveRemaps.length === 0 && fullSessionMap.size > 0)) {
      await aiSidechatStore
        .remapParents({ sessionMap: fullSessionMap, toWorkspacePath: targetWorkspacePath || '' })
        .catch(() => {})
    }

    if (
      aiTurnSummaryStore &&
      typeof aiTurnSummaryStore.migrateSessionsData === 'function' &&
      (fullSessionMap.size > 0 || forkRemaps.length > 0)
    ) {
      await aiTurnSummaryStore.migrateSessionsData({ sessionMap: fullSessionMap, forkRemaps }).catch(() => {})
    }

    // Retire old cloned sidechat copies from the source workspace cleanly.
    const retiredIds = []
    for (const r of effectiveRemaps) {
      const res = await internalWorkspaces
        .disposeDisposableSession(r.oldSessionId, {
          reason: 'sidechat-move-retired',
          cancel: true,
          detachAllUserWorkspaces: true,
          workspacePath: (r.record && r.record.workspacePath) || '',
          attachFallbackKind: 'temp',
        })
        .catch(() => null)
      retiredIds.push(r.oldSessionId)
      if (res && Array.isArray(res.cleanedIds)) {
        for (const cid of res.cleanedIds) {
          if (cid && !retiredIds.includes(cid)) retiredIds.push(cid)
        }
      }
    }
    if (retiredIds.length > 0) {
      await purgeSessionPluginArtifacts(retiredIds).catch(() => {})
    }
  },
  onRollbackSidechats: async ({ createdSidechatIds = [], originalRecords = [] } = {}) => {
    for (const sid of Array.isArray(createdSidechatIds) ? createdSidechatIds : []) {
      await internalWorkspaces
        .disposeDisposableSession(sid, {
          reason: 'sidechat-move-rollback',
          cancel: true,
          detachAllUserWorkspaces: true,
          attachFallbackKind: 'temp',
        })
        .catch(() => {})
    }
    if (createdSidechatIds.length > 0 || originalRecords.length > 0) {
      await aiSidechatStore.restoreMigrated({ createdIds: createdSidechatIds, originalRecords }).catch(() => {})
    }
  },
  onMutated: ({ kind, moved, targetWorkspaceId, targetWorkspacePath } = {}) => {
    if (Array.isArray(moved) && moved.length > 0) {
      const targetWs =
        workspaceSnapshot.items.find((item) => item && targetWorkspaceId && item.workspaceId === targetWorkspaceId) ||
        workspaceSnapshot.items.find(
          (item) =>
            item &&
            targetWorkspacePath &&
            String(item.path || '').toLowerCase() === String(targetWorkspacePath).toLowerCase(),
        )
      if (targetWs) {
        if (!Array.isArray(targetWs.sessionIds)) targetWs.sessionIds = []
        for (const m of moved) {
          if (m && m.attached !== false && m.targetSessionId && !targetWs.sessionIds.includes(m.targetSessionId)) {
            targetWs.sessionIds = targetWs.sessionIds.concat([m.targetSessionId])
          }
        }
      }
    }
    invalidateWorkspaceSessions()
  },
  onLog: (event) => appendLog(event),
})

const workspaceRelocateService = createWorkspaceRelocateService({
  dataDir: DATA_DIR,
  workspaceViews: () => workspaceViewsForMetrics(),
  workspaceRegistry: () => hostGet('workspaceRegistry'),
  workspaceController: () => hostGet('workspaceController'),
  sessionController: sessionService,
  sessionPersistence: () => hostGet('sessionPersistence'),
  sessionTransfer: () => sessionTransferService,
  discoverSidechats: async (treeIds) => aiSidechatStore.listUnpromotedByParents(treeIds),
  sessionTrash,
  supervisorStore: () => supervisorStore,
  archivedSessionIds: () => workspaceSnapshot.archivedSessionIds,
  pinnedSessionIds: () => workspaceSnapshot.pinnedSessionIds,
  isHiddenPath: (targetPath) => isHiddenRouterPath(targetPath),
  isHiddenSession: isHiddenSessionId,
  onWorkspaceStateChanged: (next = {}) => {
    if (next && Array.isArray(next.archivedSessionIds)) {
      workspaceSnapshot.archivedSessionIds = next.archivedSessionIds.slice()
    }
    if (next && Array.isArray(next.pinnedSessionIds)) {
      workspaceSnapshot.pinnedSessionIds = next.pinnedSessionIds.slice()
    }
    invalidateWorkspaceSessions()
  },
  onWorkspaceRelocated: (detail = {}) => {
    if (detail && detail.rollback) {
      const dropIds = new Set(Array.isArray(detail.revertedTargetIds) ? detail.revertedTargetIds : [])
      if (dropIds.size > 0) {
        workspaceSnapshot.items = workspaceSnapshot.items.filter((item) => !item || !dropIds.has(item.workspaceId))
      }
      for (const restored of Array.isArray(detail.restoredWorkspaces) ? detail.restoredWorkspaces : []) {
        if (!restored || !restored.workspaceId) continue
        const existingIdx = workspaceSnapshot.items.findIndex(
          (item) => item && item.workspaceId === restored.workspaceId,
        )
        if (existingIdx >= 0) {
          workspaceSnapshot.items = workspaceSnapshot.items.map((item, i) => (i === existingIdx ? restored : item))
        } else {
          workspaceSnapshot.items = workspaceSnapshot.items.concat([restored])
        }
      }
    }
    if (detail && detail.oldWorkspaceId && detail.deletedOldWorkspace) {
      workspaceSnapshot.items = workspaceSnapshot.items.filter(
        (item) => !item || item.workspaceId !== detail.oldWorkspaceId,
      )
    }
    if (detail && detail.newWorkspaceId && detail.toPath) {
      const existing = workspaceSnapshot.items.find((item) => item && item.workspaceId === detail.newWorkspaceId)
      const addedSids = Array.isArray(detail.sessionIds) ? detail.sessionIds : []
      if (existing) {
        existing.path = detail.toPath
        if (detail.title) existing.title = detail.title
        const merged = Array.isArray(existing.sessionIds) ? existing.sessionIds.slice() : []
        for (const sid of addedSids) {
          if (sid && !merged.includes(sid)) merged.push(sid)
        }
        existing.sessionIds = merged
      } else {
        workspaceSnapshot.items = workspaceSnapshot.items.concat([
          {
            workspaceId: detail.newWorkspaceId,
            path: detail.toPath,
            title: detail.title || '',
            sessionIds: addedSids,
          },
        ])
      }
    }
    invalidateWorkspaceSessions()
    if (workspaceMetricsService && typeof workspaceMetricsService.invalidateAll === 'function') {
      workspaceMetricsService.invalidateAll()
    }
    const srcPath = detail && (detail.oldPath || detail.fromPath) ? detail.oldPath || detail.fromPath : ''
    if (detail && detail.rollback) {
      const rolledBackList =
        Array.isArray(detail.rolledBackRecords) && detail.rolledBackRecords.length > 0
          ? detail.rolledBackRecords
          : srcPath && detail.toPath
            ? [{ fromPath: srcPath, toPath: detail.toPath, restoredSessionMap: detail.restoredSessionMap }]
            : []
      for (const rec of rolledBackList) {
        if (!rec || !rec.fromPath || !rec.toPath) continue
        if (prismService && typeof prismService.relocatePaths === 'function') {
          prismService.relocatePaths([{ from: rec.toPath, to: rec.fromPath }]).catch(() => {})
        }
        const restoredMap =
          rec.restoredSessionMap && typeof rec.restoredSessionMap === 'object' ? rec.restoredSessionMap : null
        aiSidechatStore
          .remapParents({
            ...(restoredMap ? { sessionMap: restoredMap } : {}),
            fromWorkspacePath: rec.toPath,
            toWorkspacePath: rec.fromPath,
          })
          .catch(() => {})
        if (
          restoredMap &&
          Object.keys(restoredMap).length > 0 &&
          aiTurnSummaryStore &&
          typeof aiTurnSummaryStore.migrateSessionsData === 'function'
        ) {
          aiTurnSummaryStore.migrateSessionsData({ sessionMap: restoredMap }).catch(() => {})
        }
      }
      return
    }
    if (prismService && typeof prismService.relocatePaths === 'function' && srcPath && detail && detail.toPath) {
      prismService.relocatePaths([{ from: srcPath, to: detail.toPath }]).catch(() => {})
    }
    if (srcPath && detail && detail.toPath) {
      const restoredMap =
        detail.restoredSessionMap && typeof detail.restoredSessionMap === 'object' ? detail.restoredSessionMap : null
      aiSidechatStore
        .remapParents({
          ...(restoredMap ? { sessionMap: restoredMap } : {}),
          fromWorkspacePath: srcPath,
          toWorkspacePath: detail.toPath,
        })
        .catch(() => {})
      if (restoredMap && aiTurnSummaryStore && typeof aiTurnSummaryStore.migrateSessionsData === 'function') {
        aiTurnSummaryStore.migrateSessionsData({ sessionMap: restoredMap }).catch(() => {})
      }
    }
  },
  onLog: (event) => appendLog(event),
})

async function archiveSessionById(sessionId, options = {}) {
  if (!hostCtx) throw new Error('Host 上下文不可用')
  const controller = hostCtx.get('workspaceController')
  if (!controller || typeof controller.archiveSession !== 'function') throw new Error('workspace 服务不可用')
  const req = options && options.stopActivity === true ? { sessionId, stopActivity: true } : { sessionId }
  const value = await controller.archiveSession(req)
  if (value && Array.isArray(value.archivedSessionIds)) {
    workspaceSnapshot.archivedSessionIds = value.archivedSessionIds.slice()
  }
  invalidateWorkspaceSessions()
  return value
}

async function unarchiveSessionById(sessionId) {
  if (!hostCtx) throw new Error('Host 上下文不可用')
  const controller = hostCtx.get('workspaceController')
  if (!controller || typeof controller.unarchiveSession !== 'function') throw new Error('workspace 服务不可用')
  const value = await controller.unarchiveSession({ sessionId })
  if (value && Array.isArray(value.archivedSessionIds)) {
    workspaceSnapshot.archivedSessionIds = value.archivedSessionIds.slice()
  }
  invalidateWorkspaceSessions()
  return value
}

function historyEntry(kind, steps, label) {
  return { kind, steps, label }
}

// One rotated backup keeps the diagnostic log bounded. Normal runs only persist
// `host-apply` and error/rejection/failure records; set `DSH_FM_DEBUG_LOG=1` or
// create `<DATA_DIR>/debug-log` to capture routine ops and diagnostic telemetry.
const LOG_LIMIT_BYTES = 16 * 1024 * 1024
let debugLogMarkerPresent = false
try {
  debugLogMarkerPresent = fs.existsSync(path.join(DATA_DIR, 'debug-log'))
} catch {
  debugLogMarkerPresent = false
}
const hostLogger = createHostLogger({
  dataDir: DATA_DIR,
  logFile: LOG_FILE,
  limitBytes: LOG_LIMIT_BYTES,
  isDebugEnabled: () => process.env.DSH_FM_DEBUG_LOG === '1' || debugLogMarkerPresent,
  fsp: rawFsp,
})

function appendLog(record) {
  hostLogger.appendLog(record)
}

// Host-side operation log: every RPC action is recorded with a small summary so the
// UI tests (and a human reading log.jsonl) can cross-check what the front end
// claimed happened. The ring is bounded; payloads are reduced to key fields.
const OP_LOG = []
const OP_LOG_LIMIT = 400
let opSeq = 0

// Input trace from the client: pointer press/release with coordinates, keyboard
// shortcuts, and the text committed in the panel's own dialogs. Pointer movement is
// never recorded; file contents are never recorded.
const UI_LOG = []
const UI_LOG_LIMIT = 800

function summarizeClientEvent(raw) {
  const source = raw && typeof raw === 'object' ? raw : {}
  const event = {
    t: Number(source.t) || Date.now(),
    k: String(source.k || '').slice(0, 16),
    target: String(source.target || '').slice(0, 220),
  }
  if (source.btn !== undefined) event.btn = Number(source.btn) || 0
  if (source.x !== undefined) event.x = Math.round(Number(source.x) || 0)
  if (source.y !== undefined) event.y = Math.round(Number(source.y) || 0)
  if (source.key !== undefined) event.key = String(source.key).slice(0, 24)
  for (const flag of ['ctrl', 'alt', 'meta', 'shift']) {
    if (source[flag]) event[flag] = true
  }
  if (source.value !== undefined) event.value = String(source.value).slice(0, 200)
  if (source.label !== undefined) event.label = String(source.label).slice(0, 24)
  return event
}

function recordOp(action, summary, outcome) {
  opSeq += 1
  const event = Object.assign({ id: opSeq, t: Date.now(), action }, summary || {}, outcome)
  OP_LOG.push(event)
  if (OP_LOG.length > OP_LOG_LIMIT) OP_LOG.splice(0, OP_LOG.length - OP_LOG_LIMIT)
  appendLog(Object.assign({ event: 'op' }, event))
}

function collectMutationPaths(body, result) {
  const paths = []
  const add = (value) => {
    if (typeof value === 'string' && value) paths.push(value)
  }
  const addFrom = (source) => {
    if (!source || typeof source !== 'object') return
    add(source.path)
    add(source.source)
    add(source.target)
    add(source.directory)
    add(source.destination)
    add(source.dir)
    add(source.originalPath)
    for (const key of ['paths', 'sources']) {
      if (Array.isArray(source[key])) source[key].forEach(add)
    }
    if (Array.isArray(source.done)) {
      for (const item of source.done) addFrom(item)
    }
  }
  addFrom(body)
  addFrom(result)
  return Array.from(new Set(paths))
}

/** Invalidate workspace file caches after a successful file mutation. */
function noteFileMutation(action, body, result) {
  if (!workspaceMetricsService) return
  try {
    const scope = mutationScope(action)
    if (scope === 'all') {
      workspaceMetricsService.invalidateAll()
      return
    }
    if (scope !== 'paths') return
    const paths = collectMutationPaths(body, result)
    if (paths.length === 0) workspaceMetricsService.invalidateAll()
    else workspaceMetricsService.invalidatePaths(paths)
  } catch (error) {
    appendLog({ event: 'workspace-metrics-invalidate-error', message: errorText(error) })
  }
}

async function handle(action, payload) {
  const started = Date.now()
  let result
  try {
    result = await dispatch(action, payload)
    noteFileMutation(action, payload, result)
  } catch (error) {
    recordOp(action, summarizeAction(action, payload), {
      ms: Date.now() - started,
      ok: false,
      error: String((error && error.message) || error).slice(0, 160),
    })
    throw error
  }
  const failed = result && typeof result === 'object' && (result.ok === false || result.available === false)
  recordOp(action, summarizeAction(action, payload), { ms: Date.now() - started, ok: !failed })
  return result
}

async function dispatch(action, payload) {
  // The catalog is the single vocabulary: reject an action that has no case
  // before entering the switch, with the same message the default used to give.
  if (!hasAction(action)) throw new Error(`unknown action: ${action}`)
  const body = payload && typeof payload === 'object' ? payload : {}
  switch (action) {
    case 'opLog': {
      // Cross-check channel for UI tests: the host's own record of actions plus the
      // input trace the client forwarded.
      const since = Number(body.since) || 0
      const limit = Math.min(400, Math.max(1, Number(body.limit) || 200))
      return {
        now: Date.now(),
        events: OP_LOG.filter((event) => event.t > since).slice(-limit),
        ui: UI_LOG.filter((event) => event.t > since).slice(-limit),
      }
    }
    case 'clientEvents': {
      const list = Array.isArray(body.events) ? body.events.slice(0, 200) : []
      for (const raw of list) {
        const event = summarizeClientEvent(raw)
        UI_LOG.push(event)
        appendLog(Object.assign({ event: 'ui' }, event))
      }
      if (UI_LOG.length > UI_LOG_LIMIT) UI_LOG.splice(0, UI_LOG.length - UI_LOG_LIMIT)
      return { ok: true, stored: UI_LOG.length }
    }
    case 'undo': {
      const entry = HISTORY.undo.pop()
      if (!entry) return { ok: false, reason: 'empty' }
      const ordered = entry.steps.slice().reverse()
      const preparePaths = historyStepPreparePaths(ordered, false)
      if (preparePaths.length > 0) prepareToasterFileMutation(preparePaths)
      const touched = []
      const syncDetail = { moved: [], deleted: [], added: [] }
      try {
        // Steps were recorded in execution order; undo runs backwards.
        for (const step of ordered) {
          const outPath = await applyStep(step, false)
          touched.push(outPath)
          recordHistoryStepSync(step, false, outPath, syncDetail)
        }
      } catch (error) {
        await notifyToasterFileMutation(syncDetail)
        throw error
      }
      HISTORY.redo.push(entry)
      await notifyToasterFileMutation(syncDetail)
      return { ok: true, label: entry.label, paths: touched, moved: syncDetail.moved }
    }
    case 'redo': {
      const entry = HISTORY.redo.pop()
      if (!entry) return { ok: false, reason: 'empty' }
      const ordered = entry.steps.slice()
      const preparePaths = historyStepPreparePaths(ordered, true)
      if (preparePaths.length > 0) prepareToasterFileMutation(preparePaths)
      const touched = []
      const syncDetail = { moved: [], deleted: [], added: [] }
      try {
        for (const step of ordered) {
          const outPath = await applyStep(step, true)
          touched.push(outPath)
          recordHistoryStepSync(step, true, outPath, syncDetail)
        }
      } catch (error) {
        await notifyToasterFileMutation(syncDetail)
        throw error
      }
      HISTORY.undo.push(entry)
      await notifyToasterFileMutation(syncDetail)
      return { ok: true, label: entry.label, paths: touched, moved: syncDetail.moved }
    }
    case 'info': {
      const env = roots()
      let drives = env.drives
      try {
        const detailed = await listDrivesDetailed()
        if (Array.isArray(detailed) && detailed.length > 0) drives = detailed
      } catch {
        /* Fallback to sync drive list. */
      }
      let trashHasItems = false
      try {
        const fileTrash = await trash.list()
        if (Array.isArray(fileTrash) && fileTrash.length > 0) trashHasItems = true
      } catch {
        /* Trash presence probe is best effort. */
      }
      if (!trashHasItems && sessionTrash && typeof sessionTrash.list === 'function') {
        try {
          const sessTrash = await sessionTrash.list()
          if (Array.isArray(sessTrash) && sessTrash.length > 0) trashHasItems = true
        } catch {
          /* Session trash presence probe is best effort. */
        }
      }
      return {
        ...env,
        drives,
        node: process.version,
        dataDirectory: DATA_DIR,
        trashHasItems,
        thumbs: thumbsActive(),
        shellIcons: thumbsActive(),
        preview: previewActive(),
        ai: aiActive(),
        workspaceManager: workspaceManagerActive(),
        balance: balanceActive(),
        toaster: toasterActive(),
        prism: prismActive(),
        upstream: upstreamActive(),
        workspaceMetrics: Boolean(workspaceMetricsService),
        workspaceSessions: Boolean(workspaceMetricsService),
        workspacePreview: Boolean(workspaceMetricsService),
        cardSummary: Boolean(cardSummaryService),
        supervisorBriefing: Boolean(supervisorBriefingService),
        supervisorChat: Boolean(supervisorChatService),
        fileOps: true,
        sessionTransfer: true,
        sessionTrash: true,
        sidechatSessionIds: aiSidechatStore.getHiddenSessionIds(),
        upstreamSessionIds: upstreamStore.getHiddenSessionIds(),
        queueAction: queueActionAvailable(),
        attachments: attachmentCapability(),
        ...slashCapabilities(),
      }
    }
    case 'officeToPdf': {
      // Convert the whole document so the viewer can show every page.
      const target = String(body.path || '')
      if (!target) return { ok: false, reason: '路径为空' }
      return officeToPdf(target)
    }
    case 'pdfBytes': {
      // Hand the raw PDF to the renderer so the browser's own viewer can open it.
      // Capped: this is base64 over the RPC channel, not a stream.
      const target = String(body.path || '')
      if (!target) return { available: false, reason: '路径为空' }
      const cap = 32 * 1024 * 1024
      let stat = null
      try {
        stat = await rawFsp.stat(target)
      } catch (error) {
        return { available: false, reason: errorText(error) }
      }
      if (!stat.isFile()) return { available: false, reason: '不是文件' }
      if (stat.size > cap) return { available: false, reason: 'PDF 超过 32MB，无法内嵌查看' }
      try {
        const buffer = await rawFsp.readFile(target)
        return { available: true, mime: 'application/pdf', bytes: buffer.toString('base64'), size: stat.size }
      } catch (error) {
        return { available: false, reason: errorText(error) }
      }
    }
    case 'clipboardWrite': {
      // Browser clipboard writes can be rejected by the embedded page (focus
      // or permission policy). Write through the host process as a fallback so
      // the message copy buttons always reach the system clipboard.
      if (process.platform !== 'win32') return { ok: false, reason: '仅支持 Windows' }
      const text = String(body.text || '')
      if (!text) return { ok: false, reason: '文本为空' }
      const { execFile } = await import('node:child_process')
      const ok = await new Promise((resolve) => {
        try {
          const child = execFile(
            'powershell',
            [
              '-NoProfile',
              '-NonInteractive',
              '-STA',
              '-Command',
              '[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false); Set-Clipboard -Value ([Console]::In.ReadToEnd())',
            ],
            { windowsHide: true, timeout: 5000, maxBuffer: 1024 * 1024 },
            (error) => resolve(!error),
          )
          if (child.stdin) child.stdin.end(text, 'utf8')
          else resolve(false)
        } catch (error) {
          resolve(false)
        }
      })
      return ok ? { ok: true } : { ok: false, reason: '系统剪贴板写入失败' }
    }
    case 'clipboardRead': {
      // Browser paste is blocked by the page sandbox; read the clipboard from the
      // host process instead (Windows PowerShell).
      if (process.platform !== 'win32') return { text: '' }
      const { execFile } = await import('node:child_process')
      const script =
        '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); try { Get-Clipboard -Raw -Format Text -ErrorAction Stop } catch { Get-Clipboard -Raw }'
      const text = await new Promise((resolve) => {
        try {
          execFile(
            'powershell',
            ['-NoProfile', '-NonInteractive', '-STA', '-Command', script],
            { windowsHide: true, timeout: 4000, maxBuffer: 8 * 1024 * 1024 },
            (error, stdout) => resolve(error ? '' : String(stdout || '')),
          )
        } catch (error) {
          resolve('')
        }
      })
      return { text }
    }
    case 'historyState':
      return { undo: HISTORY.undo.length, redo: HISTORY.redo.length }
    case 'newFolder': {
      const directory = String(body.dir || '').trim()
      if (!directory) throw new Error('缺少目录')
      const name = validateSingleEntryName(body.name || '新建文件夹', 'newFolder')
      const resolvedDir = path.resolve(directory)
      const target = path.join(resolvedDir, name)
      beginToasterInAppWrite([resolvedDir])
      try {
        await rawFsp.mkdir(target, { recursive: false })
      } finally {
        endToasterInAppWrite([resolvedDir])
      }
      await notifyToasterFileMutation({ moved: [], deleted: [], added: [target] })
      return { path: target }
    }
    case 'newFile': {
      const directory = String(body.dir || '').trim()
      if (!directory) throw new Error('缺少目录')
      const name = validateSingleEntryName(body.name || '新建文本文档.txt', 'newFile')
      const resolvedDir = path.resolve(directory)
      const target = path.join(resolvedDir, name)
      beginToasterInAppWrite([resolvedDir])
      try {
        // 'wx' fails instead of overwriting an existing file.
        await rawFsp.writeFile(target, '', { encoding: 'utf8', flag: 'wx' })
      } finally {
        endToasterInAppWrite([resolvedDir])
      }
      await notifyToasterFileMutation({ moved: [], deleted: [], added: [target] })
      return { path: target }
    }
    case 'openTerminal': {
      const directory = path.resolve(String(body.path || roots().home || '.'))
      const { execFile } = await import('node:child_process')
      const run = (command, args) =>
        new Promise((resolve) => {
          try {
            execFile(command, args, { windowsHide: true, timeout: 5000 }, (error) => resolve(!error))
          } catch (error) {
            resolve(false)
          }
        })
      if (process.platform === 'win32') {
        // Prefer PowerShell 7, fall back to Windows PowerShell.
        const opened = await run('cmd', ['/c', 'start', '', 'pwsh', '-NoExit', '-WorkingDirectory', directory])
        if (opened) return { ok: true, shell: 'pwsh' }
        const quoted = directory.replace(/'/g, "''")
        const fallback = await run('cmd', [
          '/c',
          'start',
          '',
          'powershell',
          '-NoExit',
          '-Command',
          `Set-Location -LiteralPath '${quoted}'`,
        ])
        return { ok: fallback, shell: 'powershell' }
      }
      const opened = await run('sh', [
        '-c',
        `cd ${JSON.stringify(directory)} && (x-terminal-emulator || gnome-terminal || xterm) &`,
      ])
      return { ok: opened, shell: 'sh' }
    }
    case 'settings':
      // User settings live in <data dir>/settings.json next to the log.
      return readSettings(DATA_DIR)
    case 'saveSettings': {
      // Partial update: only the sections present in the patch are written, so
      // a theme-only save cannot reset preview/cache/ai (and vice versa).
      const saved = await saveSettings(DATA_DIR, body.settings)
      const nextShowInternal = Boolean(saved && saved.ai && saved.ai.showInternalWorkspaces === true)
      if (nextShowInternal !== showInternalWorkspaces) {
        showInternalWorkspaces = nextShowInternal
        invalidateWorkspaceSessions()
        if (workspaceMetricsService && typeof workspaceMetricsService.invalidateAll === 'function') {
          workspaceMetricsService.invalidateAll()
        }
      }
      if (cardSummaryService) cardSummaryService.syncSettings(saved)
      return saved
    }
    case 'list':
      return listTree(body.path)
    case 'rename': {
      const parentDir = body.path ? path.dirname(path.resolve(String(body.path))) : ''
      prepareToasterFileMutation([body.path])
      if (parentDir) beginToasterInAppWrite([parentDir])
      let renamed = null
      try {
        renamed = await renameTree(body.path, body.name, { conflict: body.conflict })
      } catch (error) {
        if (parentDir) endToasterInAppWrite([parentDir])
        await notifyToasterFileMutation({})
        throw error
      }
      if (parentDir) endToasterInAppWrite([parentDir])
      pushHistory(historyEntry('rename', [{ kind: 'rename', from: body.path, to: renamed.destination }], '重命名'))
      await notifyToasterFileMutation({ moved: [{ from: body.path, to: renamed.destination }], deleted: [] })
      return renamed
    }
    case 'paste':
      return pasteInto(body)
    case 'trash':
      return trashPaths(body)
    case 'trashList':
      return trash.list()
    case 'trashRestore': {
      const restored = await trash.restore(body.id)
      if (restored && restored.destination) {
        await notifyToasterFileMutation({ moved: [], deleted: [], added: [restored.destination] })
      }
      return restored
    }
    case 'trashDelete':
      return trash.remove(Array.isArray(body.ids) ? body.ids : body.id ? [body.id] : [])
    case 'trashEmpty':
      return trash.empty()
    case 'fileOpStart':
      return fileOps.start(body)
    case 'fileOpStatus':
      return fileOps.status(body.jobId)
    case 'fileOpCancel':
      return fileOps.cancel(body.jobId)
    case 'copy': {
      const mode = body.mode === 'move' ? 'move' : 'copy'
      if (mode === 'move') prepareToasterFileMutation([body.source])
      const writeDirs = body.destination ? [body.destination] : []
      if (writeDirs.length > 0) beginToasterInAppWrite(writeDirs)
      let result = null
      try {
        result = await copyTree(body.source, body.destination, {
          mode,
          conflict: body.conflict,
        })
      } catch (error) {
        if (writeDirs.length > 0) endToasterInAppWrite(writeDirs)
        if (mode === 'move') await notifyToasterFileMutation({})
        throw error
      }
      if (writeDirs.length > 0) endToasterInAppWrite(writeDirs)
      const moved =
        mode === 'move' && result && result.moved && result.destination
          ? [{ from: result.source || body.source, to: result.destination }]
          : []
      const added = result && result.destination && !result.skipped ? [result.destination] : []
      if (moved.length > 0 || added.length > 0 || mode === 'move') {
        await notifyToasterFileMutation({ moved, deleted: [], added })
      }
      return result
    }
    case 'preview': {
      // Optional component: without it the panel hides the button and this refuses.
      if (!previewActive()) return { kind: 'unsupported', reason: '预览组件未启用' }
      const target = String(body.path || '')
      if (!target) return { kind: 'unsupported', reason: '路径为空' }
      let stat = null
      try {
        stat = await rawFsp.lstat(target)
      } catch (error) {
        if (error && error.code === 'ENOENT') {
          return { kind: 'unsupported', code: 'ENOENT', reason: '文件或目录不存在' }
        }
        return { kind: 'unsupported', reason: errorText(error) }
      }
      const name = target.split(/[\\/]/).pop() || target
      const verdict = classifyPreview({ name, size: stat.size, dir: stat.isDirectory() })
      if (verdict.kind === 'dir') {
        try {
          return await previewDirectorySummary(target, { childLimit: 8 })
        } catch (error) {
          if (error && error.code === 'ENOENT') {
            return { kind: 'unsupported', code: 'ENOENT', reason: '文件或目录不存在' }
          }
          return { kind: 'unsupported', reason: errorText(error) }
        }
      }
      if (verdict.kind === 'text') {
        const limit = textReadLimit(stat.size)
        const targetLineStart =
          body.targetLineStart != null && Number.isFinite(Number(body.targetLineStart))
            ? Math.max(1, Math.round(Number(body.targetLineStart)))
            : 0
        const targetLineEnd =
          body.targetLineEnd != null && Number.isFinite(Number(body.targetLineEnd))
            ? Math.max(targetLineStart || 1, Math.round(Number(body.targetLineEnd)))
            : targetLineStart
        let text = ''
        try {
          const handle = await rawFsp.open(target, 'r')
          try {
            const buffer = Buffer.alloc(limit)
            const read = await handle.read(buffer, 0, limit, 0)
            text = buffer.subarray(0, read.bytesRead).toString('utf8')
          } finally {
            await handle.close()
          }
        } catch (error) {
          if (error && error.code === 'ENOENT') {
            return { kind: 'unsupported', code: 'ENOENT', reason: '文件或目录不存在' }
          }
          return { kind: 'unsupported', reason: errorText(error) }
        }
        if (stat.size > limit && targetLineStart > 0) {
          const prefixLineCount = text.split(/\r?\n/).length
          if (targetLineStart >= prefixLineCount) {
            try {
              const win = await readTextLineWindow(target, targetLineStart, targetLineEnd, { radius: 200 })
              return {
                kind: 'text',
                name,
                size: stat.size,
                text: win.text,
                truncated: true,
                windowed: true,
                lineOffset: win.lineOffset,
                lineEnd: win.lineEnd,
                totalLines: win.totalLines,
                targetLine: win.targetLine,
                reason: `已定位至第 ${win.targetLine} 行附近片段（第 ${win.lineOffset}–${win.lineEnd} 行 / 共 ${win.totalLines} 行）`,
              }
            } catch {
              /* fallback to prefix preview */
            }
          }
        }
        return {
          kind: 'text',
          name,
          size: stat.size,
          text,
          truncated: stat.size > limit,
          reason: verdict.reason || '',
        }
      }
      if (verdict.kind === 'image') {
        const image = await makeImage(target, 1280, 80)
        if (!image) return { kind: 'unsupported', reason: '无法解码此图片' }
        return { kind: 'image', name, size: stat.size, mime: image.mime, bytes: image.bytes }
      }
      if (verdict.kind === 'office') {
        // LibreOfficeKit (shipped with the DSH runtime) paints the first page.
        const rendered = await renderOfficePreview(target)
        if (!rendered) {
          return { kind: 'unsupported', name, size: stat.size, reason: officeError() || 'Office 渲染失败' }
        }
        // RTF content (often named .doc) has no engine support: it is flattened to
        // text instead, which still tells the user what the file contains.
        if (rendered.kind === 'text') {
          return { kind: 'text', name, size: stat.size, text: rendered.text, truncated: false }
        }
        return {
          kind: 'image',
          name,
          size: stat.size,
          mime: rendered.mime,
          bytes: rendered.bytes,
          pages: rendered.pages,
          page: rendered.page,
          // Tells the pane this came from an Office file, not a PDF.
          office: true,
        }
      }
      if (verdict.kind === 'pdf') {
        // Oversized PDFs skip the thumbnail: the streaming route shows them in the
        // browser viewer instead, so the pane still offers a way in. The verdict
        // already carries the limit decision; recomputing it here would fork the
        // size policy away from lib/preview.js.
        if (verdict.oversized) {
          return { kind: 'pdf', name, size: stat.size, reason: verdict.reason || '文件较大，未生成缩略图' }
        }
        // PDFium (WASM) renders the first page to PNG; the same envelope as images.
        const rendered = await renderPdfPreview(target, { page: 1, maxWidth: 1000 })
        if (!rendered) {
          return { kind: 'unsupported', name, size: stat.size, reason: pdfError() || 'PDF 渲染失败' }
        }
        return {
          kind: 'image',
          name,
          size: stat.size,
          mime: rendered.mime,
          bytes: rendered.bytes,
          pages: rendered.pages,
          page: rendered.page,
        }
      }
      if (verdict.kind === 'archive') {
        try {
          const listed = await archive(target, { op: 'list', maxEntries: 200 })
          return {
            kind: 'archive',
            name,
            size: stat.size,
            entries: listed.entries,
            totalEntries: listed.totalEntries,
            truncated: listed.truncated,
          }
        } catch (error) {
          return {
            kind: 'archive',
            name,
            size: stat.size,
            entries: [],
            totalEntries: 0,
            truncated: false,
            error: errorText(error),
          }
        }
      }
      return { kind: verdict.kind, name, size: stat.size, reason: verdict.reason || '' }
    }
    case 'dirWatchPoll':
      return dirWatchService.poll(body.paths, body.revisions)
    case 'thumb':
      return thumb(body.path, { maxBytes: body.maxBytes })
    case 'search':
      return searchTree(body.path, {
        query: body.query,
        maxDepth: body.maxDepth,
        maxEntries: body.maxEntries,
      })
    case 'archive':
      return archive(body.path, body)
    case 'report':
      appendLog({ event: 'client-report', payload: body })
      return { logged: true }
    case 'sessionList': {
      requireSession()
      const value = await sharedSessionList.list()
      sweepPumps()
      const memberIds = new Set()
      for (const ws of workspaceViewsForMetrics()) {
        for (const sid of Array.isArray(ws && ws.sessionIds) ? ws.sessionIds : []) {
          if (typeof sid === 'string' && sid) memberIds.add(sid)
        }
      }
      const rawList = Array.isArray(value.items) ? value.items : []
      const hiddenWithDescendants = expandHiddenWithDescendants(rawList, allHiddenSessionIds())
      const items = rawList.filter(
        (item) =>
          !isHiddenRouterPath(item && item.cwd) &&
          !isHiddenSessionId(item && item.sessionId) &&
          !hiddenWithDescendants.has(item && item.sessionId),
      )
      const projected = items.map((item, index) => {
        const values = item.projections && item.projections.values ? item.projections.values : null
        let title = null
        if (values) {
          for (const key of ['title', 'sessionTitle', 'session/title']) {
            const candidate = values[key]
            if (typeof candidate === 'string' && candidate.trim()) {
              title = candidate.trim()
              break
            }
            if (
              candidate &&
              typeof candidate === 'object' &&
              typeof candidate.title === 'string' &&
              candidate.title.trim()
            ) {
              title = candidate.title.trim()
              break
            }
          }
        }
        return {
          sessionId: item.sessionId,
          cwd: item.cwd || null,
          running: Boolean(item.running),
          blank: Boolean(item.blank),
          updatedAt: item.updatedAt || 0,
          title,
          origin: normalizeSessionOrigin(item.origin),
          parentSessionId:
            typeof item.parentSessionId === 'string' && item.parentSessionId ? item.parentSessionId : null,
          workspaceMember: memberIds.has(item.sessionId),
          // Diagnostics for the first few so the projection keys are visible
          // without dumping every session's payload.
          projectionKeys: index < 3 && values ? Object.keys(values).slice(0, 12) : undefined,
        }
      })
      const sidechatSessionIds = aiSidechatStore.getHiddenSessionIds().sort()
      const upstreamSessionIds = upstreamStore.getHiddenSessionIds().sort()
      const fp =
        computeSessionListFingerprint(projected) +
        '|sc:' +
        sidechatSessionIds.join(',') +
        '|up:' +
        upstreamSessionIds.join(',')
      if (fp !== sessionListFingerprint || sessionListRevision === 0) {
        sessionListFingerprint = fp
        sessionListRevision += 1
      }
      const sinceRevision = Number(body && body.sinceRevision)
      if (Number.isFinite(sinceRevision) && sinceRevision > 0 && sinceRevision === sessionListRevision) {
        return { unchanged: true, revision: sessionListRevision }
      }
      return {
        revision: sessionListRevision,
        items: projected,
        sidechatSessionIds,
        upstreamSessionIds,
      }
    }
    case 'workspaceList': {
      if (!hostCtx) throw new Error('Host 上下文不可用')
      const registry = hostCtx.get('workspaceRegistry')
      if (!registry || typeof registry.list !== 'function') throw new Error('workspace 服务不可用')
      const list = registry.list() || []
      return {
        items: list
          .map((workspace) => ({
            id: (workspace && (workspace.id || workspace.workspaceId)) || null,
            path: readWorkspacePath(workspace, registry) || null,
            title: (workspace && workspace.title) || null,
          }))
          .filter((workspace) => workspace.id && workspace.path && !isHiddenRouterPath(workspace.path)),
      }
    }
    case 'sessionCreate': {
      const api = requireSession()
      if (!body.workspaceId && body.cwd && isDriveRootPath(body.cwd)) {
        throw new Error('暂不支持在盘符根目录直接创建会话，请先进入具体文件夹')
      }
      const created = await api.create({
        cwd: body.cwd || undefined,
        workspaceId: body.workspaceId || undefined,
        agentPreset: body.agentPreset || undefined,
      })
      invalidateWorkspaceSessions()
      return created
    }
    case 'sessionPrompt': {
      const api = requireSession()
      const res = await api.prompt(
        {
          sessionId: body.sessionId,
          requestId: body.requestId,
          mode: body.mode === 'steer' ? 'steer' : 'queue',
          content: body.content,
          clientTimeZone: body.clientTimeZone,
        },
        timeoutSignal(20000),
      )
      if (body.sessionId && aiSidechatStore.isHidden(body.sessionId)) {
        aiSidechatStore.touch(body.sessionId).catch(() => {})
      }
      invalidateWorkspaceSessions()
      return res
    }
    case 'sessionCancel': {
      const api = requireSession()
      const res = await api.cancel({ sessionId: body.sessionId })
      invalidateWorkspaceSessions()
      return res
    }
    case 'sessionUpdateQueue': {
      // Withdraw = QueueAction remove, send-now = steer. Only the real Host
      // service can confirm the mutation; unavailable/errors stay explicit.
      return runSessionUpdateQueue(sessionService(), body)
    }
    case 'aiSlashCatalog': {
      // `/` palette catalog for one Session: real skill catalog + real command
      // registry. A missing half reports `*Blocked: true` explicitly.
      return collectSlashCatalog({
        sessionId: body.sessionId,
        skillsCatalog: skillsCatalogService(),
        commands: commandsService(),
        resolveAgent: hostAgentForSession,
        signal: timeoutSignal(SLASH_CATALOG_TIMEOUT_MS),
      })
    }
    case 'aiSlashExecute': {
      // One complete slash-command line through `commands.execute`. The
      // client consumes the composer text only after an acknowledged success.
      return executeSlashCommand({
        sessionId: body.sessionId,
        line: body.line,
        commands: commandsService(),
        resolveAgent: hostAgentForSession,
      })
    }
    case 'sessionState': {
      const api = requireSession()
      return api.state({ sessionId: body.sessionId }, timeoutSignal(10000))
    }
    case 'sessionEvents': {
      const api = requireSession()
      return api.events(
        {
          address: body.address || { kind: 'session', sessionId: body.sessionId },
          throughSeq: body.throughSeq,
          beforeSeq: body.beforeSeq,
          maxMessages: body.maxMessages,
          turnWindow: body.turnWindow,
        },
        timeoutSignal(20000),
      )
    }
    case 'sessionFollow':
      return startPump(body.sessionId, body.activate === true, 'client')
    case 'sessionDrain':
      return drainPump(body.sessionId, body.cursor)
    case 'sessionStop':
      return stopPump(body.sessionId, { owner: 'client' })
    case 'sessionRename': {
      const api = requireSession()
      const value = await api.rename({ sessionId: body.sessionId, title: String(body.title || '') })
      invalidateWorkspaceSessions()
      return value
    }
    case 'sessionFork': {
      const api = requireSession()
      let resolvedForkAtSeq =
        body.atSeq !== undefined && body.atSeq !== null && Number.isFinite(Number(body.atSeq)) && Number(body.atSeq) > 0
          ? Math.floor(Number(body.atSeq))
          : null
      if (resolvedForkAtSeq === null && body.sessionId) {
        try {
          if (typeof api.events === 'function') {
            const latestPage = await api.events(
              { address: { kind: 'session', sessionId: body.sessionId }, maxMessages: 1 },
              timeoutSignal(5000),
            )
            const records = Array.isArray(latestPage)
              ? latestPage
              : Array.isArray(latestPage && latestPage.records)
                ? latestPage.records
                : []
            let maxSeq = 0
            for (const rec of records) {
              const s = Math.floor(Number((rec && (rec.seq ?? (rec.event && rec.event.seq))) || 0))
              if (s > maxSeq) maxSeq = s
            }
            if (maxSeq > 0) resolvedForkAtSeq = maxSeq
          }
          if (resolvedForkAtSeq === null && typeof api.state === 'function') {
            const st = await api.state({ sessionId: body.sessionId }, timeoutSignal(5000))
            const s = Math.floor(Number((st && (st.asOfSeq ?? st.latestSeq)) || 0))
            if (s > 0) resolvedForkAtSeq = s
          }
        } catch {
          /* Best-effort cutoff seq resolution; never block sessionFork. */
        }
      }
      const value = await api.fork({ sessionId: body.sessionId, atSeq: body.atSeq })
      // Optimistically record the forked session as a workspace member so an
      // immediate workspaceSessions/workspacePreview read classifies it as an
      // ordinary session even before the async workspace pump emits.
      if (value && value.sessionId) {
        for (const item of workspaceSnapshot.items) {
          if (item && Array.isArray(item.sessionIds) && item.sessionIds.includes(body.sessionId)) {
            if (!item.sessionIds.includes(value.sessionId)) item.sessionIds = item.sessionIds.concat([value.sessionId])
            break
          }
        }
        if (aiTurnSummaryStore && typeof aiTurnSummaryStore.recordFork === 'function') {
          aiTurnSummaryStore
            .recordFork({
              childSessionId: value.sessionId,
              parentSessionId: body.sessionId,
              forkAtSeq: resolvedForkAtSeq,
              isSidechat: false,
            })
            .catch(() => {})
        }
      }
      invalidateWorkspaceSessions()
      return value
    }
    case 'sessionArchive': {
      const res = await archiveSessionById(body.sessionId)
      invalidateWorkspaceSessions()
      return res
    }
    case 'sessionUnarchive': {
      const res = await unarchiveSessionById(body.sessionId)
      invalidateWorkspaceSessions()
      return res
    }
    case 'sessionPin': {
      if (!hostCtx) throw new Error('Host 上下文不可用')
      const controller = hostCtx.get('workspaceController')
      if (!controller || typeof controller.pinSession !== 'function') throw new Error('workspace 服务不可用')
      const value = await controller.pinSession({ sessionId: body.sessionId })
      if (value && Array.isArray(value.pinnedSessionIds)) {
        workspaceSnapshot.pinnedSessionIds = value.pinnedSessionIds.slice()
      }
      invalidateWorkspaceSessions()
      return value
    }
    case 'sessionUnpin': {
      if (!hostCtx) throw new Error('Host 上下文不可用')
      const controller = hostCtx.get('workspaceController')
      if (!controller || typeof controller.unpinSession !== 'function') throw new Error('workspace 服务不可用')
      const value = await controller.unpinSession({ sessionId: body.sessionId })
      if (value && Array.isArray(value.pinnedSessionIds)) {
        workspaceSnapshot.pinnedSessionIds = value.pinnedSessionIds.slice()
      }
      invalidateWorkspaceSessions()
      return value
    }
    case 'sessionMoveStart': {
      const mode = body.mode === 'copy' ? 'copy' : body.mode === 'promote' ? 'promote' : 'move'
      if (
        mode === 'promote' &&
        toasterActive() &&
        toasterService &&
        typeof toasterService.resolvePromoteMeta === 'function'
      ) {
        const meta = await toasterService.resolvePromoteMeta(body)
        if (!meta || !meta.ok) {
          return { ok: false, error: (meta && meta.error) || '会话转正参数无效' }
        }
        if (meta.alreadyPromoted && meta.promoted) {
          return { ok: true, alreadyPromoted: true, promoted: meta.promoted }
        }
        return sessionTransferService.start({
          mode: 'promote',
          items: [
            {
              sessionId: meta.originalSessionId,
              title: meta.title,
              overrideTitle: meta.title,
            },
          ],
          targetWorkspaceId: body.targetWorkspaceId || body.workspaceId || '',
          targetWorkspacePath: meta.workspacePath,
          targetWorkspaceTitle: body.targetWorkspaceTitle || '',
          onComplete: async (moved) => {
            const first = Array.isArray(moved) ? moved[0] : null
            if (!first || !first.targetSessionId) return
            await toasterService.recordPromotedSession({
              originalSessionId: meta.originalSessionId,
              targetSessionId: first.targetSessionId,
              workspacePath: first.workspacePath || meta.workspacePath,
              workspaceKey: meta.workspaceKey,
              toasterId: meta.toasterId,
              title: meta.title,
              mode: first.mode || 'native-clone',
              eventCount: first.eventCount || 0,
            })
          },
          onRollback: async () => {
            await toasterService.unrecordPromotedSession(meta.originalSessionId)
          },
        })
      }
      return sessionTransferService.start({
        mode,
        items: body.items,
        sessionIds: body.sessionIds,
        sessionId: body.sessionId,
        targetWorkspaceId: body.targetWorkspaceId || body.workspaceId || '',
        targetWorkspacePath: body.targetWorkspacePath || body.workspacePath || '',
        targetWorkspaceTitle: body.targetWorkspaceTitle || '',
      })
    }
    case 'sessionMoveStatus':
      return sessionTransferService.status(body.jobId)
    case 'sessionMoveCancel':
      return sessionTransferService.cancel(body.jobId)
    case 'sessionTrash': {
      // Strictly allowlist client-supplied session trash fields; never accept untrusted
      // `runDirs`, `orphanKind`, `orphanReason`, or `internalKind` over the HTTP RPC boundary.
      const rawItems = Array.isArray(body.items)
        ? body.items
        : Array.isArray(body.sessionIds)
          ? body.sessionIds
          : body.sessionId
            ? [body]
            : []
      const safeItems = rawItems
        .map((item) => {
          if (typeof item === 'string') return item
          if (!item || typeof item !== 'object') return null
          return {
            sessionId: item.sessionId || item.id || '',
            title: item.title,
            workspaceId: item.workspaceId,
            workspacePath: item.workspacePath,
            wasArchived: item.wasArchived,
            wasPinned: item.wasPinned,
          }
        })
        .filter(Boolean)
      return sessionTrash.trashSessions(safeItems, { reason: 'user' })
    }
    case 'sessionTrashList':
      return sessionTrash.list()
    case 'sessionTrashRestore':
      return sessionTrash.restoreSessions(
        Array.isArray(body.sessionIds)
          ? body.sessionIds
          : Array.isArray(body.ids)
            ? body.ids
            : body.sessionId || body.id
              ? [body.sessionId || body.id]
              : [],
      )
    case 'sessionTrashPurge':
      return sessionTrash.purgeSessions(
        Array.isArray(body.sessionIds)
          ? body.sessionIds
          : Array.isArray(body.ids)
            ? body.ids
            : body.sessionId || body.id
              ? [body.sessionId || body.id]
              : [],
      )
    case 'sessionTrashEmpty':
      return sessionTrash.empty()
    case 'workspaceState': {
      startWorkspacePump()
      await waitWorkspaceBaseline(1200)
      return {
        items: workspaceViewsForMetrics()
          .map((item) => ({
            id: (item && (item.workspaceId || item.id)) || null,
            path: (item && item.path) || null,
            title: (item && item.title) || '',
            sessionIds: Array.isArray(item && item.sessionIds)
              ? item.sessionIds.filter((sid) => !isHiddenSessionId(sid))
              : [],
          }))
          .filter((item) => item.id && item.path),
        archivedSessionIds: workspaceSnapshot.archivedSessionIds.filter((sid) => !isHiddenSessionId(sid)),
        pinnedSessionIds: workspaceSnapshot.pinnedSessionIds.filter((sid) => !isHiddenSessionId(sid)),
      }
    }
    case 'workspaceMetrics': {
      // M9.3 batch statistics. One call returns every workspace (or `ids`);
      // `sinceRevision` makes the steady-state poll cheap without a Host push.
      if (!workspaceManagerActive()) {
        return {
          ok: true,
          available: false,
          disabled: true,
          revision: 0,
          generatedAt: Date.now(),
          workspaces: [],
          unchanged: false,
        }
      }
      if (!workspaceMetricsService) throw new Error('workspace metrics 服务不可用')
      const ids = Array.isArray(body.ids) ? body.ids.filter((id) => typeof id === 'string' && id) : undefined
      const value = await workspaceMetricsService.summary({
        includeArchived: body.includeArchived === true,
        ids,
        budgetMs: body.budgetMs,
        fileWaitMs: body.fileWaitMs,
      })
      const since = Number(body.sinceRevision)
      if (Number.isFinite(since) && since === value.revision) {
        return { ...value, unchanged: true, workspaces: [] }
      }
      return { ...value, unchanged: false }
    }
    case 'workspaceCards': {
      // Only the visible/prefetched cards, plus the pluggable file provider's
      // bounded `limitFiles` result. Never a full directory dump.
      if (!workspaceManagerActive()) {
        return {
          ok: true,
          available: false,
          disabled: true,
          revision: 0,
          generatedAt: Date.now(),
          cards: [],
          unchanged: false,
        }
      }
      if (!workspaceMetricsService) throw new Error('workspace metrics 服务不可用')
      const ids = Array.isArray(body.ids) ? body.ids.filter((id) => typeof id === 'string' && id) : undefined
      const value = await workspaceMetricsService.cards({
        includeArchived: body.includeArchived === true,
        ids,
        limitFiles: body.limitFiles,
        budgetMs: body.budgetMs,
        fileWaitMs: body.fileWaitMs,
      })
      const since = Number(body.sinceRevision)
      if (Number.isFinite(since) && since === value.revision) {
        return { ...value, unchanged: true, cards: [] }
      }
      return { ...value, unchanged: false }
    }
    case 'workspaceSessions': {
      // M9.3 lazy per-workspace session statistics. One workspace per call:
      // no file data, no whole-profile batch and no event log contents.
      if (!workspaceManagerActive()) {
        return { ok: true, available: false, disabled: true, sessions: [] }
      }
      if (!workspaceMetricsService) throw new Error('workspace metrics 服务不可用')
      return workspaceMetricsService.sessions({
        workspaceId: typeof body.workspaceId === 'string' ? body.workspaceId : '',
        includeArchived: body.includeArchived === true,
        budgetMs: body.budgetMs,
      })
    }
    case 'workspacePreview': {
      // M9.4 lazy preview for ONE selected workspace: top 32 recent files plus
      // enriched parent/subagent session rows and cached per-session summaries.
      if (!workspaceManagerActive()) {
        return { ok: true, available: false, disabled: true, files: [], sessions: [], revision: 0 }
      }
      if (!workspaceMetricsService) throw new Error('workspace metrics 服务不可用')
      return workspaceMetricsService.preview({
        workspaceId: typeof body.workspaceId === 'string' ? body.workspaceId : '',
        includeArchived: body.includeArchived === true,
        stage: body.stage === 'fast' ? 'fast' : 'full',
        focusedSessionId: typeof body.focusedSessionId === 'string' ? body.focusedSessionId : '',
        prioritySessionIds: Array.isArray(body.prioritySessionIds) ? body.prioritySessionIds : undefined,
        subagentView: typeof body.subagentView === 'string' ? body.subagentView : undefined,
        limitFiles: body.limitFiles,
        sinceRevision: body.sinceRevision,
        budgetMs: body.budgetMs,
        fileWaitMs: body.fileWaitMs,
      })
    }
    case 'workspaceSchedule': {
      if (!workspaceManagerActive()) {
        return {
          ok: true,
          available: false,
          disabled: true,
          partial: false,
          syncedCount: 0,
          totalCandidates: 0,
          workspaces: [],
          blocks: [],
          monthPips: {},
          revision: 0,
        }
      }
      if (!workspaceScheduleService) throw new Error('workspace schedule 服务不可用')
      return workspaceScheduleService.getSchedule({
        rangeStartMs: body.rangeStartMs,
        rangeEndMs: body.rangeEndMs,
        monthStartMs: body.monthStartMs,
        monthEndMs: body.monthEndMs,
        tzOffsetMin: body.tzOffsetMin,
        gapMinutes: body.gapMinutes,
        includeArchived: body.includeArchived !== false,
        hideShortBlocks: body.hideShortBlocks === true,
        includeSidechat: body.includeSidechat === true,
        includeSubagent: body.includeSubagent === true,
        includeInternal: typeof body.includeInternal === 'boolean' ? body.includeInternal : null,
        budgetMs: body.budgetMs,
      })
    }
    case 'workspaceScheduleDetail': {
      if (!workspaceManagerActive()) {
        return { ok: true, available: false, disabled: true, session: null, phase: null, turns: [], files: [] }
      }
      if (!workspaceScheduleService) throw new Error('workspace schedule 服务不可用')
      return workspaceScheduleService.getScheduleDetail({
        sessionId: body.sessionId,
        startSeq: body.startSeq,
        endSeq: body.endSeq,
        phaseId: body.phaseId,
      })
    }
    case 'workspaceScheduleSettings': {
      if (!workspaceManagerActive()) {
        return { ok: false, disabled: true, error: 'workspace schedule 服务不可用' }
      }
      if (!workspaceScheduleService) throw new Error('workspace schedule 服务不可用')
      return workspaceScheduleService.getScheduleSettings()
    }
    case 'workspaceScheduleSettingsSave': {
      if (!workspaceManagerActive()) {
        return { ok: false, disabled: true, error: 'workspace schedule 服务不可用' }
      }
      if (!workspaceScheduleService) throw new Error('workspace schedule 服务不可用')
      return workspaceScheduleService.saveScheduleSettings({
        hiddenWorkspaceIds: body.hiddenWorkspaceIds,
        hiddenPathPrefixes: body.hiddenPathPrefixes,
        hiddenTitleKeywords: body.hiddenTitleKeywords,
        hideInternalByDefault: body.hideInternalByDefault,
      })
    }
    case 'workspaceScheduleCacheReset': {
      if (!workspaceManagerActive()) {
        return { ok: false, disabled: true, error: 'workspace schedule 服务不可用' }
      }
      if (!workspaceScheduleService) throw new Error('workspace schedule 服务不可用')
      return workspaceScheduleService.resetScheduleCache()
    }
    case 'cardSummaryRequest': {
      // M9.3-sum / M9.4 on-demand AI summary trigger (workspace card or one
      // specific preview session). Host resolves the session and full reply text.
      if (!workspaceManagerActive()) {
        return { status: 'disabled', summary: { status: 'disabled', text: null, fingerprint: null } }
      }
      if (!cardSummaryService) throw new Error('card summary 服务不可用')
      return cardSummaryService.requestSummary({
        workspaceId: typeof body.workspaceId === 'string' ? body.workspaceId : '',
        sessionId: typeof body.sessionId === 'string' ? body.sessionId : '',
        mode: body.mode === 'manual' ? 'manual' : 'auto',
      })
    }
    case 'workspaceBriefingState': {
      // M9.5-S1 read-only briefing + subagent progress cache projection.
      if (!workspaceManagerActive()) return { ok: true, disabled: true, briefing: null, subagents: {} }
      if (!supervisorBriefingService) throw new Error('supervisor briefing 服务不可用')
      return supervisorBriefingService.getState({
        workspaceId: typeof body.workspaceId === 'string' ? body.workspaceId : '',
        sessionId: typeof body.sessionId === 'string' ? body.sessionId : '',
        includeArchived: body.includeArchived === true,
      })
    }
    case 'workspaceBriefingRequest': {
      // M9.5-S1 on-demand briefing or subagent 3-line progress diagnosis.
      if (!workspaceManagerActive()) return { ok: false, disabled: true, status: 'disabled' }
      if (!supervisorBriefingService) throw new Error('supervisor briefing 服务不可用')
      return supervisorBriefingService.requestBriefing({
        kind: body.kind === 'subagent' ? 'subagent' : 'workspace',
        workspaceId: typeof body.workspaceId === 'string' ? body.workspaceId : '',
        sessionId: typeof body.sessionId === 'string' ? body.sessionId : '',
        subagentId: typeof body.subagentId === 'string' ? body.subagentId : '',
        includeArchived: body.includeArchived === true,
        mode: body.mode === 'manual' ? 'manual' : 'auto',
        force: body.force === true,
      })
    }
    case 'pendingInbox': {
      // M9.5-S1 cross-workspace pendingInput scan from Host session state,
      // enriched with any pending background M9.7 toaster sessions (explicit approval only).
      if (!workspaceMetricsService) throw new Error('workspace metrics 服务不可用')
      const result = await workspaceMetricsService.pendingSessions({
        budgetMs: body.budgetMs,
      })
      const toasterItems =
        toasterActive() && toasterService && typeof toasterService.pendingInboxItems === 'function'
          ? toasterService.pendingInboxItems()
          : []
      if (toasterItems.length > 0 && result && Array.isArray(result.items)) {
        const seen = new Set(result.items.map((item) => item && item.sessionId).filter(Boolean))
        const extra = toasterItems.filter((item) => item && item.sessionId && !seen.has(item.sessionId))
        return Object.assign({}, result, { items: result.items.concat(extra) })
      }
      return result
    }
    case 'supervisorChatState': {
      // M9.5-S2 router chat state, turn checkpoints, memory meta & audit counts.
      if (!workspaceManagerActive()) return { ok: false, disabled: true, error: '工作区总管组件未启用' }
      if (!supervisorChatService) throw new Error('supervisor chat 服务不可用')
      return supervisorChatService.getChatState({
        workspaceId: typeof body.workspaceId === 'string' ? body.workspaceId : '',
      })
    }
    case 'supervisorChatSend': {
      // M9.5-S2 Chat mode prompt dispatch + checkpoint + immutable log (Task deferred).
      if (!workspaceManagerActive()) return { ok: false, disabled: true, error: '工作区总管组件未启用' }
      if (!supervisorChatService) throw new Error('supervisor chat 服务不可用')
      return supervisorChatService.sendMessage({
        text: typeof body.text === 'string' ? body.text : '',
        refs: Array.isArray(body.refs) ? body.refs : [],
        attachments: Array.isArray(body.attachments) ? body.attachments : [],
        sessionId: typeof body.sessionId === 'string' ? body.sessionId : '',
        workspaceId: typeof body.workspaceId === 'string' ? body.workspaceId : '',
        mode: body.mode === 'task' ? 'task' : 'chat',
      })
    }
    case 'supervisorChatReset': {
      // M9.5-S2 reset one-shot Chat session without deleting audit logs/memories.
      if (!workspaceManagerActive()) return { ok: false, disabled: true, error: '工作区总管组件未启用' }
      if (!supervisorChatService) throw new Error('supervisor chat 服务不可用')
      return supervisorChatService.resetChat({
        reason: typeof body.reason === 'string' ? body.reason : 'user-reset',
      })
    }
    case 'supervisorChatWithdraw': {
      // M9.5-S2 withdraw turn (preview or execute atomic rollback + sessionFork).
      if (!workspaceManagerActive()) return { ok: false, disabled: true, error: '工作区总管组件未启用' }
      if (!supervisorChatService) throw new Error('supervisor chat 服务不可用')
      return supervisorChatService.withdrawTurn({
        turnId: typeof body.turnId === 'string' ? body.turnId : '',
        preview: body.preview !== false,
      })
    }
    case 'supervisorChatLogReply': {
      // M9.5-S2 deduped append of completed assistant reply to immutable ledger.
      if (!workspaceManagerActive()) return { ok: false, disabled: true, error: '工作区总管组件未启用' }
      if (!supervisorChatService) throw new Error('supervisor chat 服务不可用')
      return supervisorChatService.logAssistantReply({
        sessionId: typeof body.sessionId === 'string' ? body.sessionId : '',
        seq: body.seq,
        text: typeof body.text === 'string' ? body.text : '',
        turnId: typeof body.turnId === 'string' ? body.turnId : null,
      })
    }
    case 'supervisorChatSessions': {
      // M9.5-S2 list, ensure, switch, create, archive or unarchive supervisor router Chat sessions.
      if (!workspaceManagerActive()) return { ok: false, disabled: true, error: '工作区总管组件未启用' }
      if (!supervisorChatService) throw new Error('supervisor chat 服务不可用')
      const op = typeof body.op === 'string' ? body.op : 'list'
      if (op === 'ensure') return supervisorChatService.ensureChatSession()
      if (op === 'switch') {
        return supervisorChatService.switchChatSession({
          sessionId: typeof body.sessionId === 'string' ? body.sessionId : '',
        })
      }
      if (op === 'new') {
        return supervisorChatService.resetChat({
          reason: typeof body.reason === 'string' ? body.reason : 'user-new-session',
        })
      }
      if (op === 'archive') {
        return supervisorChatService.archiveChatSession({
          sessionId: typeof body.sessionId === 'string' ? body.sessionId : '',
        })
      }
      if (op === 'unarchive') {
        return supervisorChatService.unarchiveChatSession({
          sessionId: typeof body.sessionId === 'string' ? body.sessionId : '',
        })
      }
      return supervisorChatService.listChatSessions({
        includeArchived: body.includeArchived !== false,
      })
    }
    case 'supervisorMemory': {
      // M9.5-S2 read or save layered global/workspace long-term memory + logs.
      if (!workspaceManagerActive()) return { ok: false, disabled: true, error: '工作区总管组件未启用' }
      if (!supervisorChatService) throw new Error('supervisor chat 服务不可用')
      if (body.op === 'save') {
        return supervisorChatService.saveMemory({
          scope: body.scope === 'workspace' ? 'workspace' : 'global',
          workspaceId: typeof body.workspaceId === 'string' ? body.workspaceId : '',
          workspaceTitle: typeof body.workspaceTitle === 'string' ? body.workspaceTitle : '',
          content: typeof body.content === 'string' ? body.content : '',
        })
      }
      return supervisorChatService.readMemoryAndLogs({
        workspaceId: typeof body.workspaceId === 'string' ? body.workspaceId : '',
        limit: body.limit,
      })
    }
    case 'supervisorStaleSessions': {
      // M9.5-S2 scan or confirm-archive inactive ordinary sessions.
      if (!workspaceManagerActive()) return { ok: false, disabled: true, error: '工作区总管组件未启用' }
      if (!supervisorChatService) throw new Error('supervisor chat 服务不可用')
      if (body.op === 'archive') {
        return supervisorChatService.archiveStaleSessions({
          sessionIds: Array.isArray(body.sessionIds) ? body.sessionIds : [],
          workspaceId: typeof body.workspaceId === 'string' ? body.workspaceId : '',
          turnId: typeof body.turnId === 'string' ? body.turnId : null,
        })
      }
      return supervisorChatService.scanStaleSessions({
        workspaceId: typeof body.workspaceId === 'string' ? body.workspaceId : '',
        staleDays: body.staleDays,
      })
    }
    case 'supervisorOrganizeFiles': {
      // M9.5-S2 preview or execute core.js root file organization with Undo + checkpoint.
      if (!workspaceManagerActive()) return { ok: false, disabled: true, error: '工作区总管组件未启用' }
      if (!supervisorChatService) throw new Error('supervisor chat 服务不可用')
      if (body.op === 'execute') {
        return supervisorChatService.executeFileOrganize({
          workspaceId: typeof body.workspaceId === 'string' ? body.workspaceId : '',
          operations: Array.isArray(body.operations) ? body.operations : [],
          turnId: typeof body.turnId === 'string' ? body.turnId : null,
        })
      }
      return supervisorChatService.previewFileOrganize({
        workspaceId: typeof body.workspaceId === 'string' ? body.workspaceId : '',
      })
    }
    case 'sessionUploadImage': {
      // Stage one prompt image through the real Host upload service. The
      // returned receiptId is the only thing prompt content cites; this handler
      // never invents a receipt and never writes a filesystem path into the
      // prompt. bytes -> saveImages happens inside `fileUploads` so the same
      // size/type/decoding policy as a native browser prompt applies.
      const uploads = hostGet('fileUploads')
      if (!uploads || typeof uploads.uploadImageStream !== 'function') {
        throw new Error('宿主没有可用的图片上传服务（fileUploads.uploadImageStream）')
      }
      const sessionId = String(body.sessionId || '')
      if (!sessionId) throw new Error('缺少 sessionId')
      const encoded = String(body.data || '')
      if (!encoded) throw new Error('图片数据为空')
      // Canonical base64 is part of the attachment wire contract; reject any
      // other spelling instead of accepting bytes that differ from the client.
      const bytes = Buffer.from(encoded, 'base64')
      if (bytes.length === 0) throw new Error('图片数据为空')
      if (bytes.toString('base64') !== encoded) throw new Error('图片数据不是规范的 base64')
      const mediaType = String(body.mediaType || '')
        .trim()
        .toLowerCase()
      const value = await uploads.uploadImageStream({
        sessionId,
        data: (async function* chunks() {
          yield new Uint8Array(bytes)
        })(),
        mediaType,
        ...(body.name ? { name: String(body.name) } : {}),
      })
      if (!value || !value.receiptId) throw new Error('Host 没有返回图片上传收据')
      return { receiptId: String(value.receiptId), image: value.image || null }
    }
    case 'sessionUploadFile': {
      // Stage one arbitrary file through the real Host upload service. The
      // receipt is later cited as `{type:'file',receiptId}` in prompt content.
      const uploads = hostGet('fileUploads')
      if (!uploads || typeof uploads.upload !== 'function') {
        throw new Error('宿主没有可用的文件上传服务（fileUploads.upload）')
      }
      const sessionId = String(body.sessionId || '')
      if (!sessionId) throw new Error('缺少 sessionId')
      const encoded = String(body.data || '')
      const bytes = Buffer.from(encoded, 'base64')
      if (bytes.toString('base64') !== encoded) throw new Error('文件数据不是规范的 base64')
      const agent = await hostAgentForSession(sessionId)
      if (!agent) throw new Error('会话没有可用的 live agent')
      const value = await uploads.upload(
        agent,
        {
          data: encoded,
          ...(body.name ? { name: String(body.name) } : {}),
        },
        new AbortController().signal,
      )
      if (!value || !value.receiptId) throw new Error('Host 没有返回文件上传收据')
      return { receiptId: String(value.receiptId), file: value.file || null }
    }
    case 'sessionAttachment': {
      const api = requireSession()
      return api.attachment({ sessionId: body.sessionId, attachment: body.attachment })
    }
    case 'protocolStatus': {
      // Discovery only: reports which real Host services/transports exist.
      return protocolAdapter().status()
    }
    case 'questionAnswer': {
      // Continued questions use the real userQuestions.answer service method.
      // Approvals/open questions are answered by the native pending card
      // through the uiSession carrier; the Host has no approval-respond or
      // question-reject RPC, so this adapter never fabricates one.
      return protocolAdapter().questionAnswer(body)
    }
    case 'openFile': {
      // Prefer the host's own opener so associations match the OS; fall back to
      // the platform shell when the remote is unavailable.
      const rawTarget = String(body.path || '')
      if (!rawTarget) throw new Error('路径为空')
      const action = body.action === 'reveal' ? 'reveal' : 'open'
      const target = body.cwd && !path.isAbsolute(rawTarget) ? path.resolve(String(body.cwd), rawTarget) : rawTarget
      const hostOpened = await openPathViaHost({
        desktopFiles: () => hostGet('desktopFiles'),
        target,
        action,
        appendLog,
      })
      if (hostOpened.handled) return hostOpened.value
      if (action === 'reveal') {
        const { revealPath } = await import('./lib/core.js')
        await revealPath(target)
        appendLog({ event: 'reveal-file', path: target, via: 'shell' })
        return { opened: true, revealed: true }
      }
      const { openPath } = await import('./lib/core.js')
      await openPath(target)
      appendLog({ event: 'open-file', path: target, via: 'shell' })
      return { opened: true }
    }
    case 'changesSummary': {
      // The host already records per-turn workspace changes (git snapshot +
      // captured tool writes); never re-derive them from tool arguments.
      if (!hostCtx) throw new Error('Host 上下文不可用')
      const changes = hostCtx.get('workspaceChanges')
      if (!changes || typeof changes.summary !== 'function') return { available: false }
      const summary = await changes.summary(body.sessionId, Number(body.seq) || 0)
      return summary ? Object.assign({ available: true }, summary) : { available: false }
    }
    case 'thumbSmall': {
      const value = await makeThumb(body.path)
      return value || { available: false }
    }
    case 'thumbsProbe': {
      return {
        active: thumbsActive(),
        sharp: await thumbsReady(),
        error: thumbsError(),
      }
    }
    case 'iconBatch': {
      const exeIconFor = async (candidate) => {
        let stamp = ''
        try {
          const stat = await (await import('node:fs/promises')).stat(candidate)
          stamp = String(stat.size) + '|' + String(Math.round(stat.mtimeMs))
        } catch (error) {
          return null
        }
        return cachedIcon('exe|' + candidate + '|' + stamp, async () => {
          const bytes = await exeIcon(candidate)
          return bytes ? { mime: 'image/png', bytes: bytes.toString('base64') } : null
        })
      }
      if (!thumbsActive()) return { icons: {} }
      const paths = (Array.isArray(body.paths) ? body.paths.slice(0, 120) : []).filter(Boolean)
      const icons = {}
      const exePaths = []
      const shellPaths = []
      for (const candidate of paths) {
        if (/\.exe$/i.test(String(candidate))) exePaths.push(candidate)
        else shellPaths.push(candidate)
      }
      // PE parsing is per-file work: run them together, then serialise shell calls.
      const exeIcons = await Promise.all(exePaths.map(async (candidate) => [candidate, await exeIconFor(candidate)]))
      for (const [candidate, icon] of exeIcons) {
        if (icon) icons[candidate] = icon
      }
      for (const candidate of shellPaths) {
        const icon = await cachedIcon('shell|' + candidate, () => shellIcon(candidate))
        if (icon) icons[candidate] = icon
      }
      return { icons }
    }
    case 'icon': {
      if (!thumbsActive()) return { available: false }
      if (/\.exe$/i.test(String(body.path || ''))) {
        // Pure JS: reads the PE resource directory, no process at all.
        let stamp = ''
        try {
          const stat = await (await import('node:fs/promises')).stat(body.path)
          stamp = String(stat.size) + '|' + String(Math.round(stat.mtimeMs))
        } catch (error) {
          return { available: false }
        }
        const icon = await cachedIcon('exe|' + body.path + '|' + stamp, async () => {
          const bytes = await exeIcon(body.path)
          return bytes ? { mime: 'image/png', bytes: bytes.toString('base64') } : null
        })
        return icon || { available: false }
      }
      // Everything else comes from the shell worker (one process, 6ms/file).
      const icon = await cachedIcon('shell|' + body.path, () => shellIcon(body.path))
      return icon || { available: false, error: shellIconError() }
    }
    case 'modelCatalog': {
      if (!hasHostModelCatalog({ modelController: modelControllerService })) {
        throw new Error('宿主模型目录服务不可用')
      }
      return readHostModelCatalog({ modelController: modelControllerService })
    }
    case 'sessionSelectModel': {
      const api = requireSession()
      const request = {
        sessionId: body.sessionId,
        provider: body.provider,
        model: body.model,
      }
      if (body.reasoningEffort) request.reasoningEffort = body.reasoningEffort
      const value = await api.selectModel(request)
      const pump = body.sessionId ? pumps.get(body.sessionId) : null
      if (pump && Array.isArray(pump.frames)) {
        const snap = pump.frames.find((fr) => fr && fr.type === 'snapshot')
        if (snap) {
          const sel = (value && value.selected && typeof value.selected === 'object' ? value.selected : null) || {
            provider: request.provider,
            model: request.model,
            ...(request.reasoningEffort ? { reasoningEffort: request.reasoningEffort } : {}),
          }
          const prevProj = snap.projections && typeof snap.projections === 'object' ? snap.projections : {}
          const prevValues = prevProj.values && typeof prevProj.values === 'object' ? prevProj.values : {}
          const prevMs =
            prevValues.modelSelection && typeof prevValues.modelSelection === 'object' ? prevValues.modelSelection : {}
          snap.projections = Object.assign({}, prevProj, {
            values: Object.assign({}, prevValues, {
              modelSelection: Object.assign({}, prevMs, { next: sel }),
            }),
          })
        }
      }
      appendLog({
        event: 'model-select',
        request,
        selectedKeys: value && value.selected ? Object.keys(value.selected) : null,
        selected: (value && value.selected) || null,
      })
      return value
    }
    case 'permissionCatalog': {
      if (!hostCtx) throw new Error('Host 上下文不可用')
      const presets = hostCtx.get('permissionPresets')
      if (!presets || typeof presets.catalog !== 'function') throw new Error('权限服务不可用')
      const catalog = presets.catalog()
      // Resolve each preset so the client can label by sandbox mode instead of
      // guessing what a deployment-chosen preset name means.
      const options = (catalog.options || []).map((option) => {
        let spec = null
        try {
          spec = presets.resolve(option.value)
        } catch (error) {
          spec = null
        }
        return {
          value: option.value,
          name: option.name,
          description: option.description || null,
          sandbox: spec ? spec.sandbox : null,
          approval: spec ? spec.approval : null,
        }
      })
      return { options, defaultPreset: catalog.defaultPreset || null }
    }
    case 'permissionState': {
      if (!hostCtx) throw new Error('Host 上下文不可用')
      const presets = hostCtx.get('permissionPresets')
      const sessions = hostCtx.get('sessions')
      if (!presets || !sessions) throw new Error('权限服务不可用')
      const session = await liveSession(sessions, body.sessionId)
      if (!session) return { current: null }
      return { current: presets.current(session) }
    }
    case 'permissionSet': {
      if (!hostCtx) throw new Error('Host 上下文不可用')
      const presets = hostCtx.get('permissionPresets')
      const sessions = hostCtx.get('sessions')
      if (!presets || !sessions) throw new Error('权限服务不可用')
      // An open-but-cold session is not in the in-memory store yet; resume it
      // first, otherwise the preset would only ever apply to fresh sessions.
      const session = await liveSession(sessions, body.sessionId, true)
      if (!session) throw new Error('会话不存在，无法设置权限')
      presets.set(session, String(body.name || ''))
      const nextCurrent = presets.current(session)
      const pump = body.sessionId ? pumps.get(body.sessionId) : null
      if (pump && Array.isArray(pump.frames) && nextCurrent) {
        const snap = pump.frames.find((fr) => fr && fr.type === 'snapshot')
        if (snap) {
          const prevProj = snap.projections && typeof snap.projections === 'object' ? snap.projections : {}
          const prevValues = prevProj.values && typeof prevProj.values === 'object' ? prevProj.values : {}
          const prevPerm =
            prevValues.permissions && typeof prevValues.permissions === 'object' ? prevValues.permissions : {}
          snap.projections = Object.assign({}, prevProj, {
            values: Object.assign({}, prevValues, {
              permissions: Object.assign({}, prevPerm, { currentValue: nextCurrent }),
            }),
          })
        }
      }
      return { current: nextCurrent }
    }
    case 'workspaceRename': {
      if (!hostCtx) throw new Error('Host 上下文不可用')
      const controller = hostCtx.get('workspaceController')
      if (!controller || typeof controller.rename !== 'function') throw new Error('workspace 服务不可用')
      const nextTitle = String(body.title || '')
      const value = await controller.rename({ workspaceId: body.workspaceId, title: nextTitle })
      workspaceSnapshot.items = workspaceSnapshot.items.map((item) =>
        item && item.workspaceId === body.workspaceId ? Object.assign({}, item, { title: nextTitle }) : item,
      )
      invalidateWorkspaceSessions()
      return value
    }
    case 'workspaceDelete': {
      if (!hostCtx) throw new Error('Host 上下文不可用')
      const registry = hostCtx.get('workspaceRegistry')
      if (!registry || typeof registry.delete !== 'function') throw new Error('workspace 服务不可用')
      const removed = await registry.delete(body.workspaceId)
      if (removed) {
        workspaceSnapshot.items = workspaceSnapshot.items.filter(
          (item) => !item || item.workspaceId !== body.workspaceId,
        )
        invalidateWorkspaceSessions()
      }
      return { removed: Boolean(removed) }
    }
    case 'workspaceCreate': {
      if (!hostCtx) throw new Error('Host 上下文不可用')
      const registry = hostCtx.get('workspaceRegistry')
      if (!registry || typeof registry.create !== 'function') throw new Error('workspace 服务不可用')
      const wanted = String(body.path || '')
      if (isDriveRootPath(wanted)) {
        throw new Error('暂不支持将盘符根目录设为工作区，请选择具体文件夹')
      }
      // Reuse an existing workspace for the same directory instead of
      // stacking duplicates every time the AI column is opened there.
      if (typeof registry.resolveByPath === 'function') {
        try {
          const existing = await registry.resolveByPath(wanted)
          const existingId = existing && (existing.id || existing.workspaceId)
          if (existingId) {
            const existingPath = readWorkspacePath(existing, registry) || wanted
            const existingTitle = existing.title || null
            if (!workspaceSnapshot.items.some((item) => item && item.workspaceId === existingId)) {
              workspaceSnapshot.items = workspaceSnapshot.items.concat([
                { workspaceId: existingId, path: existingPath, title: existingTitle || '', sessionIds: [] },
              ])
            }
            return { id: existingId, path: existingPath, title: existingTitle, reused: true }
          }
        } catch (error) {
          appendLog({ event: 'workspace-resolve-failed', message: String((error && error.message) || error) })
        }
      }
      const workspace = await registry.create(wanted, body.title || undefined)
      const id = (workspace && (workspace.id || workspace.workspaceId)) || null
      if (!id) throw new Error('workspace 创建结果缺少 id')
      const createdPath = readWorkspacePath(workspace, registry) || wanted
      const createdTitle = (workspace && workspace.title) || null
      if (!workspaceSnapshot.items.some((item) => item && item.workspaceId === id)) {
        workspaceSnapshot.items = workspaceSnapshot.items.concat([
          { workspaceId: id, path: createdPath, title: createdTitle || '', sessionIds: [] },
        ])
      }
      invalidateWorkspaceSessions()
      return {
        id,
        path: createdPath,
        title: createdTitle,
      }
    }
    case 'workspaceRelocateInspect':
      if (!workspaceManagerActive()) return { ok: false, disabled: true, error: '工作区总管组件未启用' }
      return workspaceRelocateService.inspect({
        moves: body.moves,
        paths: body.paths,
        busyOnly: body.busyOnly === true,
      })
    case 'workspaceRelocateStart':
      if (!workspaceManagerActive()) return { ok: false, disabled: true, error: '工作区总管组件未启用' }
      return workspaceRelocateService.start({
        moves: body.moves,
      })
    case 'workspaceRelocateStatus':
      if (!workspaceManagerActive()) return { ok: false, disabled: true, error: '工作区总管组件未启用' }
      return workspaceRelocateService.status(body.jobId)
    case 'workspaceRelocateCancel':
      if (!workspaceManagerActive()) return { ok: false, disabled: true, error: '工作区总管组件未启用' }
      return workspaceRelocateService.cancel(body.jobId)
    case 'balanceGet': {
      if (!balanceActive() || !balanceService) return { ok: false, disabled: true, error: '余额组件未启用' }
      return balanceService.getBalance({ force: Boolean(body.force) })
    }
    case 'balanceRecords': {
      if (!balanceActive() || !balanceService) return { ok: false, disabled: true, error: '余额组件未启用' }
      return balanceService.getRecords()
    }
    case 'balanceSettingsGet': {
      if (!balanceActive() || !balanceService) return { ok: false, disabled: true, error: '余额组件未启用' }
      return balanceService.getSettings()
    }
    case 'balanceSettingsSave': {
      if (!balanceActive() || !balanceService) return { ok: false, disabled: true, error: '余额组件未启用' }
      return balanceService.saveSettings(body)
    }
    case 'balanceAdjustmentsGet': {
      if (!balanceActive() || !balanceService) return { ok: false, disabled: true, error: '余额组件未启用' }
      return balanceService.getAdjustments()
    }
    case 'balanceAdjustmentsSave': {
      if (!balanceActive() || !balanceService) return { ok: false, disabled: true, error: '余额组件未启用' }
      return balanceService.saveAdjustment(body)
    }
    case 'balanceKeySave': {
      if (!balanceActive() || !balanceService) return { ok: false, disabled: true, error: '余额组件未启用' }
      return balanceService.saveKey(body)
    }
    case 'wallpaperList':
      return wallpaperStore.list()
    case 'wallpaperImport':
      return wallpaperStore.importWallpaper(body)
    case 'wallpaperDelete': {
      const deleted = await wallpaperStore.remove(body.id)
      // If the deleted custom wallpaper was currently active, fall back cleanly to preset 0.
      const currentSettings = await readSettings(DATA_DIR)
      if (
        currentSettings.wallpaper &&
        currentSettings.wallpaper.kind === 'custom' &&
        currentSettings.wallpaper.customId === deleted.id
      ) {
        const saved = await saveSettings(DATA_DIR, {
          wallpaper: { kind: 'preset', preset: 0, customId: '' },
        })
        return Object.assign({}, deleted, { wallpaper: saved.wallpaper })
      }
      return deleted
    }
    case 'toasterState': {
      if (!toasterActive() || !toasterService) return { ok: false, disabled: true, error: '面包机组件未启用' }
      return toasterService.getState(body)
    }
    case 'toasterSave': {
      if (!toasterActive() || !toasterService) return { ok: false, disabled: true, error: '面包机组件未启用' }
      return toasterService.saveToaster(body)
    }
    case 'toasterPlace': {
      if (!toasterActive() || !toasterService) return { ok: false, disabled: true, error: '面包机组件未启用' }
      return toasterService.updatePlacement(body)
    }
    case 'toasterWatch': {
      if (!toasterActive() || !toasterService) return { ok: false, disabled: true, error: '面包机组件未启用' }
      return toasterService.handleWatch(body)
    }
    case 'toasterInspectDrop': {
      if (!toasterActive() || !toasterService) return { ok: false, disabled: true, error: '面包机组件未启用' }
      return toasterService.inspectDrop(body)
    }
    case 'toasterEnqueue': {
      if (!toasterActive() || !toasterService) return { ok: false, disabled: true, error: '面包机组件未启用' }
      return toasterService.enqueue(body)
    }
    case 'toasterControl': {
      if (!toasterActive() || !toasterService) return { ok: false, disabled: true, error: '面包机组件未启用' }
      return toasterService.control(body)
    }
    case 'toasterOutputs': {
      if (!toasterActive() || !toasterService) return { ok: false, disabled: true, error: '面包机组件未启用' }
      return toasterService.handleOutputs(body)
    }
    case 'toasterDock': {
      if (!toasterActive() || !toasterService) return { ok: false, disabled: true, error: '面包机组件未启用' }
      return toasterService.handleDock(body)
    }
    case 'prismState': {
      if (!prismActive() || !prismService) return { ok: false, disabled: true, error: '棱镜组件未启用' }
      return prismService.getState(body)
    }
    case 'prismPreflight': {
      if (!prismActive() || !prismService) return { ok: false, disabled: true, error: '棱镜组件未启用' }
      return prismService.preflight(body)
    }
    case 'prismGenerate': {
      if (!prismActive() || !prismService) return { ok: false, disabled: true, error: '棱镜组件未启用' }
      return prismService.generate(body)
    }
    case 'prismConfig': {
      if (!prismActive() || !prismService) return { ok: false, disabled: true, error: '棱镜组件未启用' }
      return prismService.updateConfig(body)
    }
    case 'prismGitDiff': {
      if (!prismActive() || !prismService) return { ok: false, disabled: true, error: '棱镜组件未启用' }
      return prismService.getGitDiff(body)
    }
    case 'pickDirectory': {
      return pickDirectory({
        title: body.title,
        initialPath: body.initialPath,
      })
    }
    case 'notifState': {
      if (!notificationStore) return { ok: false, error: '通知存储未就绪' }
      return notificationStore.getSnapshot()
    }
    case 'notifSettingsSave': {
      if (!notificationStore) return { ok: false, error: '通知存储未就绪' }
      const saved = await notificationStore.saveSettings(body.settings || body || {})
      return { ok: true, settings: saved }
    }
    case 'notifReplySummarize': {
      if (!replySummaryService) return { ok: false, reason: 'unavailable' }
      return replySummaryService.summarizeSessionReply({
        sessionId: typeof body.sessionId === 'string' ? body.sessionId : '',
        workspaceId: body.workspaceId ? String(body.workspaceId) : null,
        workspacePath: typeof body.workspacePath === 'string' ? body.workspacePath : '',
        workspaceTitle: typeof body.workspaceTitle === 'string' ? body.workspaceTitle : '',
        sessionTitle: typeof body.sessionTitle === 'string' ? body.sessionTitle : '',
        commit: body.commit === true,
      })
    }
    case 'notifReplyCommit': {
      if (!notificationStore) return { ok: false, stored: false }
      const cfg = await notificationStore.getSettings()
      if (!cfg.storeAiReplies) return { ok: true, stored: false }
      const saved = await notificationStore.saveAiReply(body.record || body)
      return { ok: true, stored: Boolean(saved), record: saved }
    }
    case 'notifReplyDismiss': {
      if (!notificationStore) return { ok: true, removed: 0 }
      const res = await notificationStore.dismissAiReplies({
        id: typeof body.id === 'string' ? body.id : '',
        sessionId: typeof body.sessionId === 'string' ? body.sessionId : '',
        sessionIds: Array.isArray(body.sessionIds) ? body.sessionIds : null,
        workspaceKey: typeof body.workspaceKey === 'string' ? body.workspaceKey : '',
        all: body.all === true,
      })
      return { ok: true, removed: res.removed || 0 }
    }
    case 'notifInteractionSave': {
      if (!notificationStore) return { ok: false, saved: 0 }
      const migrate = body.migrate === true
      if (!migrate) {
        const cfg = await notificationStore.getSettings()
        if (!cfg.storeAiInteractions) return { ok: true, saved: 0, skipped: true }
      }
      const list = Array.isArray(body.items) ? body.items : body.item ? [body.item] : []
      const res = await notificationStore.saveAiInteractions(list)
      return { ok: true, saved: res.saved || 0 }
    }
    case 'notifInteractionDelete': {
      if (!notificationStore) return { ok: true }
      return notificationStore.deleteAiInteractions({
        id: typeof body.id === 'string' ? body.id : '',
        workspaceKey: typeof body.workspaceKey === 'string' ? body.workspaceKey : '',
        all: body.all === true,
      })
    }
    case 'cacheStats':
      return getCacheStats()
    case 'cacheClear': {
      if (aiTurnSummaryStore && typeof aiTurnSummaryStore.reset === 'function') {
        await aiTurnSummaryStore.reset().catch(() => {})
      }
      if (cardSummaryService && typeof cardSummaryService.clear === 'function') {
        cardSummaryService.clear()
      }
      if (supervisorBriefingService && typeof supervisorBriefingService.clear === 'function') {
        supervisorBriefingService.clear()
      }
      if (replySummaryService && typeof replySummaryService.clear === 'function') {
        replySummaryService.clear()
      }
      if (aiTurnSearchService && typeof aiTurnSearchService.clear === 'function') {
        aiTurnSearchService.clear()
      }
      return clearAllCache()
    }
    case 'batchRename': {
      const items = Array.isArray(body.items) ? body.items : Array.isArray(body.pairs) ? body.pairs : []
      const sources = items.map((item) => item && item.from).filter(Boolean)
      const dirs = Array.from(new Set(sources.map((p) => path.dirname(path.resolve(String(p))))))
      if (sources.length > 0) prepareToasterFileMutation(sources)
      if (dirs.length > 0) beginToasterInAppWrite(dirs)
      let res = null
      try {
        res = await batchRenamePairs(items)
      } catch (error) {
        if (dirs.length > 0) endToasterInAppWrite(dirs)
        await notifyToasterFileMutation({})
        throw error
      }
      if (dirs.length > 0) endToasterInAppWrite(dirs)
      const renamed = Array.isArray(res && res.renamed) ? res.renamed : []
      if (renamed.length > 0) {
        pushHistory(historyEntry('batchRename', [{ kind: 'batchRename', pairs: renamed }], '批量重命名'))
        await notifyToasterFileMutation({ moved: renamed, deleted: [], added: [] })
      } else if (sources.length > 0) {
        await notifyToasterFileMutation({})
      }
      return { renamed }
    }
    case 'archiveList':
      return archive(body.path, { op: 'list', maxEntries: body.maxEntries })
    case 'archiveInspect':
      return archive(body.path, { op: 'inspect', destDir: body.destDir })
    case 'diskSpace':
      return diskSpace(body.path)
    case 'statMeta':
      return statMeta(Array.isArray(body.paths) ? body.paths : body.path ? [body.path] : [])
    case 'folderStatsStart':
      return folderStats.start(Array.isArray(body.paths) ? body.paths : body.path ? [body.path] : [])
    case 'folderStatsStatus':
      return folderStats.status(body.jobId)
    case 'folderStatsCancel':
      return folderStats.cancel(body.jobId)
    case 'aiTurnSummaryGet': {
      if (!aiActive() || !aiTurnSummaryService)
        return { ok: true, promptHash: '', summaries: {}, hitCount: 0, missCount: 0 }
      return aiTurnSummaryService.getSummaries({
        sessionId: body.sessionId,
        items: Array.isArray(body.items) ? body.items : [],
      })
    }
    case 'aiTurnSummaryRequest': {
      if (!aiActive() || !aiTurnSummaryService) return { ok: false, status: 'error', code: 'service-unavailable' }
      return aiTurnSummaryService.requestSummary({
        sessionId: body.sessionId,
        seq: body.seq,
        turn: body.turn,
        text: body.text,
        force: body.force === true,
        workspaceId: body.workspaceId,
        singleAssistantBlock: body.singleAssistantBlock === true,
        role: body.role === 'user' ? 'user' : 'assistant',
      })
    }
    case 'aiTurnSummaryBatch': {
      if (!aiActive() || !aiTurnSummaryService) return { ok: false, error: '摘要服务不可用' }
      if (body.statusOnly === true) {
        return (
          aiTurnSummaryService.getBatchStatus(body.sessionId) || {
            ok: true,
            running: false,
            status: 'idle',
            total: 0,
            done: 0,
            failed: 0,
          }
        )
      }
      return aiTurnSummaryService.startBatch({
        sessionId: body.sessionId,
        items: Array.isArray(body.items) ? body.items : [],
      })
    }
    case 'aiTurnSummaryCancel': {
      if (!aiActive() || !aiTurnSummaryService) return { ok: true, cancelled: false }
      return aiTurnSummaryService.cancelBatch(body.sessionId)
    }
    case 'aiTurnDiff': {
      if (!aiActive() || !aiTurnDiffService) {
        return { ok: true, available: false, source: 'none', fallbackToFile: true, reason: 'Diff 服务不可用' }
      }
      return aiTurnDiffService.getTurnDiff({
        sessionId: body.sessionId,
        seq: body.seq,
        turn: body.turn,
        startSeq: body.startSeq,
        endSeq: body.endSeq,
        turns: Array.isArray(body.turns) ? body.turns : undefined,
        filePath: body.filePath,
        cwd: body.cwd,
        commit: body.commit,
        fromCommit: body.fromCommit,
        toCommit: body.toCommit,
        mode: body.mode,
        pathScope: body.pathScope,
      })
    }
    case 'aiTurnSearch': {
      if (!aiActive() || !aiTurnSearchService)
        return { ok: false, mode: 'error', matches: [], code: 'service-unavailable', ms: 0 }
      return aiTurnSearchService.search({
        sessionId: body.sessionId,
        query: body.query,
        localCandidateTurns: Array.isArray(body.localCandidateTurns) ? body.localCandidateTurns : [],
        turnsDigest: Array.isArray(body.turnsDigest) ? body.turnsDigest : [],
        skipCache: body.skipCache === true,
      })
    }
    case 'aiTurnSearchHistory': {
      if (!aiActive() || !aiTurnSummaryStore) return { ok: true, items: [] }
      const op = String(body.op || 'list').trim()
      if (op === 'clear') {
        await aiTurnSummaryStore.clearSearchHistory(body.sessionId)
        return { ok: true, items: [] }
      }
      if (op === 'add') {
        const items = await aiTurnSummaryStore.recordSearchHistory({
          sessionId: body.sessionId,
          kind: body.kind === 'ai' ? 'ai' : 'keyword',
          query: body.query,
        })
        return { ok: true, items }
      }
      const items = await aiTurnSummaryStore.listSearchHistory(body.sessionId, body.limit)
      return { ok: true, items }
    }
    case 'aiUsageLogs': {
      if ((!aiActive() && !workspaceManagerActive()) || !aiTurnSummaryStore) {
        return {
          ok: true,
          rows: [],
          totals: {
            count: 0,
            okCount: 0,
            errorCount: 0,
            retriedCount: 0,
            uncachedInputTokens: 0,
            cacheReadTokens: 0,
            outputTokens: 0,
            totalTokens: 0,
            avgDurationMs: 0,
            byKind: {},
          },
        }
      }
      const op = String(body.op || 'list').trim()
      if (op === 'clear') {
        await aiTurnSummaryStore.clearUsageLogs({ kind: body.kind })
        const remaining = await aiTurnSummaryStore.listUsageLogs({
          limit: body.limit,
        })
        return Object.assign({ ok: true, clearedKind: String(body.kind || 'all') }, remaining)
      }
      const res = await aiTurnSummaryStore.listUsageLogs({
        kind: body.kind,
        status: body.status,
        query: body.query,
        sessionId: body.sessionId,
        limit: body.limit,
      })
      return Object.assign({ ok: true }, res)
    }
    case 'aiSidechatList': {
      if (!aiActive()) return { ok: true, sessions: [], disabled: true }
      if (!aiSidechatService)
        return {
          ok: true,
          sessions: aiSidechatStore.list({ parentSessionId: body.parentSessionId, all: body.all === true }),
        }
      return aiSidechatService.list({
        parentSessionId: body.parentSessionId,
        all: body.all === true,
      })
    }
    case 'aiSidechatForkAndSend': {
      if (!aiActive()) return { ok: false, disabled: true, error: 'AI 面板组件未启用' }
      if (!aiSidechatService) throw new Error('Sidechat 服务未就绪')
      return aiSidechatService.forkAndSend({
        parentSessionId: body.parentSessionId,
        parentTitle: body.parentTitle,
        atSeq: body.atSeq,
        prompt: body.prompt,
        provider: body.provider,
        model: body.model,
        reasoningEffort: body.reasoningEffort,
        permissionPreset: body.permissionPreset,
        workspacePath: body.workspacePath,
      })
    }
    case 'aiSidechatClose': {
      if (!aiActive() || !aiSidechatService)
        return { ok: false, archived: false, cancelled: false, error: 'Sidechat 服务未就绪' }
      return aiSidechatService.close({
        sessionId: body.sessionId,
        cancelIfBusy: body.cancelIfBusy !== false,
      })
    }
    case 'aiSidechatResume': {
      if (!aiActive() || !aiSidechatService) return { ok: false, error: 'Sidechat 服务未就绪' }
      return aiSidechatService.resume({
        sessionId: body.sessionId,
      })
    }
    case 'aiSidechatPromote': {
      if (!aiActive() || !aiSidechatService) return { ok: false, error: 'Sidechat 服务未就绪' }
      return aiSidechatService.promote({
        sessionId: body.sessionId,
      })
    }
    case 'aiSidechatDelete': {
      if (!aiActive() || !aiSidechatService) return { ok: true, deletedCount: 0, deletedIds: [] }
      return aiSidechatService.remove({
        sessionIds: Array.isArray(body.sessionIds) ? body.sessionIds : undefined,
        parentSessionId: body.parentSessionId,
        all: body.all === true,
      })
    }
    case 'aiHeldList': {
      if (!aiActive()) return { ok: true, revision: 0, items: [], disabled: true }
      return aiHeldStore.list(body)
    }
    case 'aiHeldCreate': {
      if (!aiActive()) return { ok: false, disabled: true, error: 'AI 面板组件未启用' }
      return aiHeldStore.create({
        text: body.text,
        references: body.references,
        blobRefs: body.blobRefs,
        attachments: body.attachments,
        sessionId: body.sessionId,
        sessionTitle: body.sessionTitle,
        workspacePath: body.workspacePath,
        workspaceTitle: body.workspaceTitle,
        pinned: body.pinned === true,
      })
    }
    case 'aiHeldUpdate': {
      if (!aiActive()) return { ok: false, disabled: true, error: 'AI 面板组件未启用' }
      return aiHeldStore.update({
        id: body.id,
        text: body.text,
        references: body.references,
        keepAttachmentIds: body.keepAttachmentIds,
        addBlobRefs: body.addBlobRefs,
        addAttachments: body.addAttachments,
        pinned: body.pinned,
        sessionId: body.sessionId,
        sessionTitle: body.sessionTitle,
        workspacePath: body.workspacePath,
        workspaceTitle: body.workspaceTitle,
      })
    }
    case 'aiHeldDelete': {
      if (!aiActive()) return { ok: false, disabled: true, error: 'AI 面板组件未启用' }
      return aiHeldStore.remove({
        id: body.id,
        soft: body.soft !== false,
      })
    }
    case 'aiHeldRestore': {
      if (!aiActive()) return { ok: false, disabled: true, error: 'AI 面板组件未启用' }
      return aiHeldStore.restore({
        id: body.id,
        undoToken: body.undoToken,
      })
    }
    case 'aiHeldStageForSession': {
      if (!aiActive()) return { ok: false, disabled: true, error: 'AI 面板组件未启用' }
      const itemId = String(body.id || '').trim()
      const sessionId = String(body.sessionId || '').trim()
      if (!itemId || !sessionId) throw new Error('缺少待发条目 id 或 sessionId')
      const item = aiHeldStore.get(itemId)
      if (!item) throw new Error('待发消息不存在或已被移除')
      const attachments = Array.isArray(item.attachments) ? item.attachments : []
      if (attachments.length === 0) return { ok: true, id: itemId, receipts: [] }
      const receipts = []
      for (const att of attachments) {
        const resolved = await aiHeldStore.resolveBlobFile(att.blobId)
        const staged = await stageStreamToHostSession({
          sessionId,
          stream: fs.createReadStream(resolved.file),
          readBuffer: () => rawFsp.readFile(resolved.file),
          name: resolved.name,
          mediaType: resolved.mime,
          kind: att.kind === 'image' ? 'image' : 'file',
        })
        receipts.push({
          blobId: att.blobId,
          kind: staged.kind,
          receiptId: staged.receiptId,
          name: resolved.name,
          size: resolved.size,
          ...(staged.kind === 'image' ? { image: staged.image } : { file: staged.file }),
        })
      }
      return { ok: true, id: itemId, receipts }
    }
    case 'aiHeldCheckRefs': {
      if (!aiActive()) return { ok: true, exists: {}, disabled: true }
      return aiHeldStore.checkRefPaths(body.paths)
    }
    case 'orphanSessionPatrolScan': {
      if (!workspaceManagerActive()) return { ok: false, disabled: true, error: '工作区总管组件未启用' }
      if (!orphanSessionPatrol) throw new Error('孤儿会话巡查服务未就绪')
      startWorkspacePump()
      const baselineReady = await waitWorkspaceBaseline(1200)
      if (!baselineReady) {
        return { ok: false, baselineReady: false, candidates: [], error: '工作区会话基线尚未就绪，请稍后重试' }
      }
      return orphanSessionPatrol.scan()
    }
    case 'orphanSessionPatrolTrash': {
      if (!workspaceManagerActive()) return { ok: false, disabled: true, error: '工作区总管组件未启用' }
      if (!orphanSessionPatrol) throw new Error('孤儿会话巡查服务未就绪')
      return orphanSessionPatrol.trashSelected(Array.isArray(body.items) ? body.items : [])
    }
    case 'aiPhaseGet': {
      if ((!aiActive() && !workspaceManagerActive()) || !aiPhaseService)
        return { ok: true, phases: [], rejections: [], inherited: false }
      return aiPhaseService.getPhases({
        sessionId: body.sessionId,
        loadedTurnAnchors: body.loadedTurnAnchors || null,
      })
    }
    case 'aiPhaseOrganizeHistory': {
      if ((!aiActive() && !workspaceManagerActive()) || !aiPhaseService)
        return { ok: false, error: '阶段整理服务不可用' }
      const sid = String(body.sessionId || '')
      const isArchived =
        Boolean(sid) &&
        Array.isArray(workspaceSnapshot.archivedSessionIds) &&
        workspaceSnapshot.archivedSessionIds.includes(sid)
      return aiPhaseService.startOrganizeHistory({
        sessionId: body.sessionId,
        workspaceId: body.workspaceId,
        scope: body.scope,
        recentCount: body.recentCount,
        fromTurn: body.fromTurn,
        preserveManualLocks: body.preserveManualLocks !== false,
        includePhases: body.includePhases !== false,
        allowTailCap: body.allowTailCap === true && isArchived,
      })
    }
    case 'aiPhaseOrganizeStatus': {
      if ((!aiActive() && !workspaceManagerActive()) || !aiPhaseService) return { ok: true, job: null }
      return { ok: true, job: aiPhaseService.getOrganizeStatus(body.sessionId) }
    }
    case 'aiPhaseOrganizeCancel': {
      if ((!aiActive() && !workspaceManagerActive()) || !aiPhaseService) return { ok: true, cancelled: false }
      return aiPhaseService.cancelOrganize(body.sessionId)
    }
    case 'aiPhaseDetectBoundary': {
      if ((!aiActive() && !workspaceManagerActive()) || !aiPhaseService)
        return { ok: true, ended: false, cutAfterTurn: null, cutAfterSeq: 0 }
      return aiPhaseService.detectBoundary({
        sessionId: body.sessionId,
        workspaceId: body.workspaceId,
        turns: Array.isArray(body.turns) ? body.turns : [],
        lastCutTurn: body.lastCutTurn,
      })
    }
    case 'aiPhaseSummarizeSpan': {
      if ((!aiActive() && !workspaceManagerActive()) || !aiPhaseService)
        return { ok: false, error: '阶段总结服务不可用', phases: [] }
      return aiPhaseService.summarizeSpans({
        sessionId: body.sessionId,
        workspaceId: body.workspaceId,
        spans: Array.isArray(body.spans) ? body.spans : [],
        turns: Array.isArray(body.turns) ? body.turns : [],
      })
    }
    case 'aiPhaseSaveManual': {
      if ((!aiActive() && !workspaceManagerActive()) || !aiPhaseService)
        return { ok: false, error: '阶段存储服务不可用', phases: [] }
      return aiPhaseService.saveManual({
        sessionId: body.sessionId,
        phases: Array.isArray(body.phases) ? body.phases : [],
        preserveUnloadedBeforeSeq: body.preserveUnloadedBeforeSeq,
      })
    }
    case 'aiPhaseRejectCut': {
      if ((!aiActive() && !workspaceManagerActive()) || !aiPhaseService) return { ok: true, recorded: false }
      return aiPhaseService.rejectCut({
        sessionId: body.sessionId,
        cutAfterSeq: body.cutAfterSeq,
      })
    }
    case 'upstreamBoardList': {
      if (!upstreamActive() || !upstreamService) return { ok: false, disabled: true, error: '溯流组件未启用' }
      return upstreamService.listBoards(body)
    }
    case 'upstreamBoardGet': {
      if (!upstreamActive() || !upstreamService) return { ok: false, disabled: true, error: '溯流组件未启用' }
      return upstreamService.getBoard(body)
    }
    case 'upstreamBoardStart': {
      if (!upstreamActive() || !upstreamService) return { ok: false, disabled: true, error: '溯流组件未启用' }
      return upstreamService.startBoard(body)
    }
    case 'upstreamBoardExpand': {
      if (!upstreamActive() || !upstreamService) return { ok: false, disabled: true, error: '溯流组件未启用' }
      return upstreamService.expandNode(body)
    }
    case 'upstreamBoardSynthesize': {
      if (!upstreamActive() || !upstreamService) return { ok: false, disabled: true, error: '溯流组件未启用' }
      return upstreamService.synthesizeBoard(body)
    }
    case 'upstreamBoardAudit': {
      if (!upstreamActive() || !upstreamService) return { ok: false, disabled: true, error: '溯流组件未启用' }
      return upstreamService.auditBoard(body)
    }
    case 'upstreamBoardUpdate': {
      if (!upstreamActive() || !upstreamService) return { ok: false, disabled: true, error: '溯流组件未启用' }
      return upstreamService.updateBoard(body)
    }
    case 'upstreamBoardStatus': {
      if (!upstreamActive() || !upstreamService) return { ok: false, disabled: true, error: '溯流组件未启用' }
      return upstreamService.getStatus(body)
    }
    case 'upstreamBoardCancel': {
      if (!upstreamActive() || !upstreamService) return { ok: false, disabled: true, error: '溯流组件未启用' }
      return upstreamService.cancelRun(body)
    }
    case 'upstreamBoardClose': {
      if (!upstreamActive() || !upstreamService) return { ok: false, disabled: true, error: '溯流组件未启用' }
      return upstreamService.closeBoard(body)
    }
    case 'upstreamBoardDelete': {
      if (!upstreamActive() || !upstreamService) return { ok: false, disabled: true, error: '溯流组件未启用' }
      return upstreamService.deleteBoard(body)
    }
    case 'upstreamDiagGet': {
      if (!upstreamActive() || !upstreamService) return { ok: false, disabled: true, error: '溯流组件未启用' }
      return upstreamService.getDiagnostics(body)
    }
    case 'upstreamDiagProbe': {
      if (!upstreamActive() || !upstreamService) return { ok: false, disabled: true, error: '溯流组件未启用' }
      return upstreamService.probeDiagnostics(body)
    }
    case 'upstreamResetAll': {
      if (!upstreamActive() || !upstreamService) return { ok: false, disabled: true, error: '溯流组件未启用' }
      return upstreamService.resetAll()
    }
    default:
      throw new Error(`unknown action: ${action}`)
  }
}

function reportClientGraph(ctx) {
  try {
    const clientModules = ctx.get('clientModules')
    if (!clientModules) {
      appendLog({ event: 'client-graph', missing: true })
      return
    }
    let own = null
    try {
      own = clientModules.clientPath(PKG_NAME) || null
    } catch (error) {
      own = 'error: ' + String((error && error.message) || error)
    }
    let raw = ''
    try {
      raw = JSON.stringify(clientModules.graph())
    } catch (error) {
      raw = 'error: ' + String((error && error.message) || error)
    }
    appendLog({ event: 'client-graph', own, size: raw.length, head: raw.slice(0, 4000) })
  } catch (error) {
    appendLog({ event: 'client-graph-error', message: String((error && error.message) || error) })
  }
}

export function apply(ctx) {
  hostCtx = ctx
  // A reload must not reuse idempotency results or session-list caches from the previous context.
  protocolBridge = null
  sharedSessionList.invalidate()
  sessionListRevision = 0
  sessionListFingerprint = ''
  try {
    if (supervisorBriefingService && typeof supervisorBriefingService.dispose === 'function') {
      supervisorBriefingService.dispose()
    }
  } catch {
    // A previous service is best-effort on reload.
  }
  try {
    if (cardSummaryService && typeof cardSummaryService.dispose === 'function') {
      cardSummaryService.dispose()
    }
  } catch {
    // A previous service is best-effort on reload.
  }
  try {
    if (replySummaryService && typeof replySummaryService.dispose === 'function') {
      replySummaryService.dispose()
    }
  } catch {
    // A previous service is best-effort on reload.
  }
  try {
    if (notificationStore && typeof notificationStore.dispose === 'function') {
      notificationStore.dispose()
    }
  } catch {
    // A previous service is best-effort on reload.
  }
  try {
    if (workspaceMetricsService && typeof workspaceMetricsService.dispose === 'function') {
      workspaceMetricsService.dispose()
    }
  } catch {
    // A previous service is best-effort on reload.
  }
  try {
    if (balanceService && typeof balanceService.dispose === 'function') {
      balanceService.dispose()
    }
  } catch {
    // A previous service is best-effort on reload.
  }
  try {
    if (toasterService && typeof toasterService.dispose === 'function') {
      toasterService.dispose()
    }
  } catch {
    // A previous service is best-effort on reload.
  }
  try {
    if (prismService && typeof prismService.dispose === 'function') {
      prismService.dispose()
    }
  } catch {
    // A previous service is best-effort on reload.
  }
  try {
    if (upstreamService && typeof upstreamService.dispose === 'function') {
      upstreamService.dispose()
    }
  } catch {
    // A previous service is best-effort on reload.
  }
  try {
    if (aiPhaseService && typeof aiPhaseService.dispose === 'function') {
      aiPhaseService.dispose()
    }
  } catch {
    // A previous service is best-effort on reload.
  }
  try {
    if (aiTurnSummaryService && typeof aiTurnSummaryService.dispose === 'function') {
      aiTurnSummaryService.dispose()
    }
  } catch {
    // A previous service is best-effort on reload.
  }
  try {
    if (aiTurnSummaryStore && typeof aiTurnSummaryStore.close === 'function') {
      aiTurnSummaryStore.close().catch(() => {})
    }
  } catch {
    // A previous store is best-effort on reload.
  }
  notificationStore = createNotificationStore({
    dataDir: DATA_DIR,
    onLog: (event) => appendLog(event),
  })
  notificationStore.getSettings().catch(() => {})
  aiTurnSummaryStore = createAiTurnSummaryStore({
    dataDir: DATA_DIR,
    onLog: (event) => appendLog(event),
  })
  const recordAiUsage = (entry) => {
    if (!aiTurnSummaryStore || typeof aiTurnSummaryStore.appendUsageLog !== 'function') return
    aiTurnSummaryStore.appendUsageLog(entry).catch(() => {})
  }
  replySummaryService = createReplySummaryService({
    llm: () => hostGet('llm'),
    modelController: modelControllerService,
    sessionController: sessionService,
    readSettings: () => readSettings(DATA_DIR),
    notificationStore,
    onUsage: recordAiUsage,
    onLog: (event) => appendLog(event),
  })
  cardSummaryService = createCardSummaryService({
    llm: () => hostGet('llm'),
    modelController: modelControllerService,
    sessionController: sessionService,
    readSettings: () => readSettings(DATA_DIR),
    resolveWorkspace: (workspaceId) =>
      workspaceMetricsService && typeof workspaceMetricsService.cardContext === 'function'
        ? workspaceMetricsService.cardContext(workspaceId)
        : null,
    resolveSession: (workspaceId, sessionId) =>
      workspaceMetricsService && typeof workspaceMetricsService.sessionContext === 'function'
        ? workspaceMetricsService.sessionContext(workspaceId, sessionId)
        : null,
    onUsage: recordAiUsage,
    onLog: (event) => appendLog(event),
  })
  workspaceMetricsService = createWorkspaceMetricsService({
    sessionController: sharedSessionService,
    workspaceViews: workspaceViewsForMetrics,
    archivedSessionIds: () => workspaceSnapshot.archivedSessionIds,
    pinnedSessionIds: () => workspaceSnapshot.pinnedSessionIds,
    hiddenSessionIds: allHiddenSessionIds,
    hiddenPaths: currentHiddenInternalRoots,
    cardSummary: cardSummaryService,
    ensureWorkspaces: async () => {
      startWorkspacePump()
      await waitWorkspaceBaseline(1200)
    },
    onError: (event) => appendLog(event),
    fileCachePath: path.join(DATA_DIR, 'workspace-file-index.json'),
    // Passive Host pump for the running Session of each workspace. `activate`
    // stays false: metrics polling must never change Session activation. The
    // pump still receives `assistant-stream` frames; only the background
    // promotion of a prepared observation is gated by `activate`.
    liveFollow: {
      start: async (sessionId) => {
        const summary = await startPump(sessionId, false, 'metrics')
        return { summary, created: true }
      },
      drain: (sessionId, cursor) => drainPump(sessionId, cursor),
      stop: (sessionId) => stopPump(sessionId, { owner: 'metrics' }),
    },
  })
  try {
    workspaceMetricsService.start()
  } catch (error) {
    appendLog({ event: 'workspace-metrics-start-error', message: String((error && error.message) || error) })
  }
  workspaceScheduleService = createWorkspaceScheduleService({
    sessionController: sharedSessionService,
    workspaceViews: allWorkspaceViewsForSchedule,
    archivedSessionIds: () => workspaceSnapshot.archivedSessionIds,
    hiddenSessionIds: allHiddenSessionIds,
    hiddenPaths: () => allHiddenInternalRoots(DATA_DIR),
    internalWorkspaceIds: () => internalWorkspaces.getKnownWorkspaceIds(),
    turnSummaryStore: () => aiTurnSummaryStore,
    sidechatStore: () => aiSidechatStore,
    readSettings: () => readSettings(DATA_DIR),
    saveSettings: (patch) => saveSettings(DATA_DIR, patch),
    ensureWorkspaces: async () => {
      startWorkspacePump()
      await waitWorkspaceBaseline(1200)
    },
    onLog: (event) => appendLog(event),
  })
  supervisorBriefingService = createSupervisorBriefingService({
    llm: () => hostGet('llm'),
    modelController: modelControllerService,
    sessionController: sessionService,
    readSettings: () => readSettings(DATA_DIR),
    resolveBriefingContext: (workspaceId, options) =>
      workspaceMetricsService && typeof workspaceMetricsService.briefingContext === 'function'
        ? workspaceMetricsService.briefingContext(workspaceId, options)
        : null,
    onUsage: recordAiUsage,
    onLog: (event) => appendLog(event),
  })
  supervisorStore = createSupervisorStore({ dataDir: DATA_DIR })
  supervisorChatService = createSupervisorChatService({
    dataDir: DATA_DIR,
    store: supervisorStore,
    internalWorkspaces,
    llm: () => hostGet('llm'),
    readSettings: () => readSettings(DATA_DIR),
    modelController: modelControllerService,
    sessionController: sessionService,
    timeoutSignal,
    archiveSession: ({ sessionId }) => archiveSessionById(sessionId),
    unarchiveSession: ({ sessionId }) => unarchiveSessionById(sessionId),
    listWorkspaces: workspaceViewsForMetrics,
    metricsService: () => workspaceMetricsService,
    trash,
    pushHistory: (entry) => pushHistory(entry),
    invalidateFiles: (paths) => {
      if (!workspaceMetricsService) return
      if (Array.isArray(paths) && paths.length > 0) workspaceMetricsService.invalidatePaths(paths)
      else workspaceMetricsService.invalidateAll()
    },
    onSessionMutated: () => invalidateWorkspaceSessions(),
    beginWrite: (dirs) => beginToasterInAppWrite(dirs),
    endWrite: (dirs) => endToasterInAppWrite(dirs),
    onFilesMutated: (detail) => notifyToasterFileMutation(detail),
    onUsage: recordAiUsage,
    onLog: (event) => appendLog(event),
  })
  cardSummaryService.start().catch((error) => {
    appendLog({ event: 'card-summary-start-error', message: String((error && error.message) || error) })
  })
  supervisorBriefingService.start().catch((error) => {
    appendLog({ event: 'supervisor-briefing-start-error', message: String((error && error.message) || error) })
  })
  balanceService = createBalanceService({
    dataDir: DATA_DIR,
    getHostService: hostGet,
    onHostEvent: (eventName, listener) =>
      ctx && typeof ctx.on === 'function' ? ctx.on(eventName, listener) : () => {},
    isActive: balanceActive,
    onLog: (event) => appendLog(event),
  })
  try {
    balanceService.start()
  } catch (error) {
    appendLog({ event: 'balance-start-error', message: String((error && error.message) || error) })
  }
  toasterService = createToasterService({
    dataDir: DATA_DIR,
    internalWorkspaces,
    modelController: modelControllerService,
    sessionController: sessionService,
    sessionPersistence: () => hostGet('sessionPersistence'),
    sessionProjectionCache: () => hostGet('sessionProjectionCache'),
    workspaceRegistry: () => hostGet('workspaceRegistry'),
    llm: () => hostGet('llm'),
    agents: () => hostGet('agents'),
    permissionPresets: () => hostGet('permissionPresets'),
    sessions: () => hostGet('sessions'),
    trash,
    copyTree,
    ensureDirectory,
    invalidateFiles: (paths) => {
      if (!workspaceMetricsService) return
      if (Array.isArray(paths) && paths.length > 0) workspaceMetricsService.invalidatePaths(paths)
      else workspaceMetricsService.invalidateAll()
    },
    onSessionPromoted: () => invalidateWorkspaceSessions(),
    isSessionHidden: isHiddenSessionId,
    isActive: toasterActive,
    shouldStoreNotification: () =>
      notificationStore ? notificationStore.getCachedSettingsSync().storeToasterNotifications !== false : true,
    onLog: (event) => appendLog(event),
  })
  readSettings(DATA_DIR)
    .then((loaded) => {
      const nextShow = Boolean(loaded && loaded.ai && loaded.ai.showInternalWorkspaces === true)
      if (nextShow !== showInternalWorkspaces) {
        showInternalWorkspaces = nextShow
        invalidateWorkspaceSessions()
        if (workspaceMetricsService && typeof workspaceMetricsService.invalidateAll === 'function') {
          workspaceMetricsService.invalidateAll()
        }
      }
    })
    .catch(() => {})
  toasterService.start().catch((error) => {
    appendLog({ event: 'toaster-start-error', message: String((error && error.message) || error) })
  })
  prismService = createPrismService({
    dataDir: DATA_DIR,
    internalWorkspaces,
    llm: () => hostGet('llm'),
    readSettings: () => readSettings(DATA_DIR),
    modelController: modelControllerService,
    sessionController: sessionService,
    sessionPersistence: () => hostGet('sessionPersistence'),
    sessionProjectionCache: () => hostGet('sessionProjectionCache'),
    agents: () => hostGet('agents'),
    permissionPresets: () => hostGet('permissionPresets'),
    sessions: () => hostGet('sessions'),
    officeToPdf,
    renderPdfPreview,
    readImageThumb: thumb,
    isActive: prismActive,
    onLog: (event) => appendLog(event),
  })
  upstreamService = createUpstreamService({
    dataDir: DATA_DIR,
    store: upstreamStore,
    diag: upstreamDiag,
    sessionController: sessionService,
    llm: () => hostGet('llm'),
    agents: () => hostGet('agents'),
    permissionPresets: () => hostGet('permissionPresets'),
    sessions: () => hostGet('sessions'),
    archiveSessionById,
    unarchiveSessionById,
    disposeDisposableSession: (sid, opts) => internalWorkspaces.disposeDisposableSession(sid, opts),
    markPurged: (ids) => sessionTrash.markPurged(ids),
    isActive: upstreamActive,
    orphanPatrolRegistered: () => Boolean(orphanSessionPatrol),
    onSessionListChanged: invalidateWorkspaceSessions,
    onLog: (event) => appendLog(event),
  })
  aiTurnSummaryService = createAiTurnSummaryService({
    store: aiTurnSummaryStore,
    llm: () => hostGet('llm'),
    modelController: modelControllerService,
    sessionController: sessionService,
    readSettings: () => readSettings(DATA_DIR),
    requireReadonlySandbox: true,
    onUsage: recordAiUsage,
    onLog: (event) => appendLog(event),
  })
  aiPhaseService = createAiPhaseService({
    store: aiTurnSummaryStore,
    dataDir: DATA_DIR,
    internalWorkspaces,
    turnSummaryService: () => aiTurnSummaryService,
    llm: () => hostGet('llm'),
    modelController: modelControllerService,
    sessionController: sessionService,
    sessionPersistence: () => hostGet('sessionPersistence'),
    sessionProjectionCache: () => hostGet('sessionProjectionCache'),
    agents: () => hostGet('agents'),
    permissionPresets: () => hostGet('permissionPresets'),
    sessions: () => hostGet('sessions'),
    readSettings: () => readSettings(DATA_DIR),
    requireReadonlySandbox: true,
    onUsage: recordAiUsage,
    onLog: (event) => appendLog(event),
  })
  aiTurnDiffService = createAiTurnDiffService({
    workspaceChanges: () => hostGet('workspaceChanges'),
    sessionController: sessionService,
  })
  aiTurnSearchService = createAiTurnSearchService({
    store: aiTurnSummaryStore,
    llm: () => hostGet('llm'),
    modelController: modelControllerService,
    sessionController: sessionService,
    readSettings: () => readSettings(DATA_DIR),
    onUsage: recordAiUsage,
  })
  aiSidechatStore.load().catch(() => {})
  aiSidechatService = createAiSidechatService({
    store: aiSidechatStore,
    sessionController: sessionService,
    sidechat: () => hostGet('sidechat'),
    sessionQuery: () => hostGet('sessionQuery'),
    sessionProjections: () => hostGet('sessionProjections'),
    llm: () => hostGet('llm'),
    agents: () => hostGet('agents'),
    turnSummaryStore: () => aiTurnSummaryStore,
    archiveSessionById,
    unarchiveSessionById,
    attachSessionToWorkspace: attachPromotedSidechatToWorkspace,
    syncPromotedSessionWorkspace,
    isolateSessionToInternal: (sid, kind, opts) => internalWorkspaces.isolateSessionToInternal(sid, kind, opts),
    detachFromInternalTemp: (sid) => internalWorkspaces.detachSessionFromKind('temp', sid),
    detachFromUserWorkspaces: (sid, opts) => internalWorkspaces.detachSessionFromAllUserWorkspaces(sid, opts),
    disposeDisposableSession: (sid, opts) => internalWorkspaces.disposeDisposableSession(sid, opts),
    markPurged: (ids) => sessionTrash.markPurged(ids),
    isSessionTrashedOrPurged: (sid) => sessionTrash.isHidden(sid),
    purgeSessionArtifacts: purgeSessionPluginArtifacts,
    stopPump: (sid) => stopPump(sid),
    setPermissionPreset: async (sid, presetName) => {
      const presets = hostGet('permissionPresets')
      const sessions = hostGet('sessions')
      if (!presets || !sessions || !presetName) return
      const session = await liveSession(sessions, sid, true)
      if (session) presets.set(session, String(presetName))
    },
    invalidateWorkspaceSessions,
    timeoutSignal,
    onLog: (event) => appendLog(event),
  })
  orphanSessionPatrol = createOrphanSessionPatrol({
    dataDir: DATA_DIR,
    sessionController: sessionService,
    workspaceRegistry: () => hostGet('workspaceRegistry'),
    workspaceViews: () => workspaceSnapshot.items,
    sessionTrash,
    aiSidechatStore,
    archivedSessionIds: () => workspaceSnapshot.archivedSessionIds,
    getActiveToasterSessionIds: () =>
      toasterService && typeof toasterService.getActiveSessionIds === 'function'
        ? toasterService.getActiveSessionIds()
        : [],
    getPromotedToasterSessionIds: () =>
      toasterService && typeof toasterService.getPromotedTargetSessionIds === 'function'
        ? toasterService.getPromotedTargetSessionIds()
        : [],
    getActivePrismSessionIds: () =>
      prismService && typeof prismService.getActiveAgentSessionIds === 'function'
        ? prismService.getActiveAgentSessionIds()
        : [],
    isUpstreamSessionId: (sid) => Boolean(upstreamStore.getBySessionId(sid)),
    isSessionBusy: async (sid) =>
      sessionTransferService && typeof sessionTransferService.isSessionBusy === 'function'
        ? sessionTransferService.isSessionBusy(sid)
        : false,
    timeoutSignal,
    onLog: (event) => appendLog(event),
  })
  const metricsForActivation = workspaceMetricsService
  const summaryForActivation = cardSummaryService
  const briefingForActivation = supervisorBriefingService
  const chatForActivation = supervisorChatService
  const balanceForActivation = balanceService
  const toasterForActivation = toasterService
  let unsubscribeToasterActive = onToasterActiveChange((active) => {
    if (
      toasterService === toasterForActivation &&
      toasterForActivation &&
      typeof toasterForActivation.syncActiveState === 'function'
    ) {
      toasterForActivation.syncActiveState(active)
    }
  })
  const prismForActivation = prismService
  const upstreamForActivation = upstreamService
  const turnSummaryServiceForActivation = aiTurnSummaryService
  const phaseServiceForActivation = aiPhaseService
  const turnSummaryStoreForActivation = aiTurnSummaryStore
  const sidechatServiceForActivation = aiSidechatService
  const orphanPatrolForActivation = orphanSessionPatrol
  const replySummaryForActivation = replySummaryService
  const notificationStoreForActivation = notificationStore
  appendLog({ event: 'host-apply', pid: process.pid, node: process.version, platform: process.platform })
  try {
    activate(
      ctx,
      metricsForActivation,
      summaryForActivation,
      briefingForActivation,
      chatForActivation,
      balanceForActivation,
      toasterForActivation,
      prismForActivation,
      upstreamForActivation,
      turnSummaryServiceForActivation,
      turnSummaryStoreForActivation,
      sidechatServiceForActivation,
      orphanPatrolForActivation,
      phaseServiceForActivation,
      unsubscribeToasterActive,
      replySummaryForActivation,
      notificationStoreForActivation,
    )
  } catch (error) {
    appendLog({ event: 'host-apply-error', message: String((error && error.message) || error) })
  }
}

/** Log the real approval/question service availability once per activation. */
function reportProtocolStatus() {
  try {
    const status = protocolAdapter().status()
    appendLog({
      event: 'protocol-status',
      services: status.services,
      hasLiveClient: status.hasLiveClient,
      pendingForwardedEvents: Array.isArray(status.pendingForwardedEvents)
        ? status.pendingForwardedEvents.length
        : null,
      actions: {
        questionAnswer: status.actions.questionAnswer.code,
      },
    })
  } catch (error) {
    appendLog({ event: 'protocol-status-error', message: errorText(error) })
  }
}

function activate(
  ctx,
  metricsForActivation,
  summaryForActivation,
  briefingForActivation,
  chatForActivation,
  balanceForActivation,
  toasterForActivation,
  prismForActivation,
  upstreamForActivation,
  turnSummaryServiceForActivation,
  turnSummaryStoreForActivation,
  sidechatServiceForActivation,
  orphanPatrolForActivation,
  phaseServiceForActivation,
  unsubscribeToasterActive,
  replySummaryForActivation,
  notificationStoreForActivation,
) {
  // Development hook: writing the authenticated GUI URL to DATA_DIR lets an
  // external browser (Playwright MCP) reach the page without a manual login.
  // Gated by a marker file so ordinary runs never persist the token. Deferred
  // until the connection service exists: at apply time it may not be loaded yet,
  // and a missing service silently yields a token-less URL.
  try {
    const marker = path.join(DATA_DIR, 'debug-web-url')
    if (fs.existsSync(marker)) {
      ctx.inject(['connection', 'webServer'], (serviceCtx) => {
        let disposed = false
        serviceCtx.effect(() => () => {
          disposed = true
        })
        const writeEntryUrl = (phase) => {
          try {
            const resolved = resolveDebugWebUrl(serviceCtx)
            if (!resolved.url) return resolved
            fs.writeFileSync(path.join(DATA_DIR, 'web-url.txt'), String(resolved.url), 'utf8')
            appendLog({
              event: 'web-url-written',
              phase,
              source: resolved.source,
              hasMethod: resolved.source !== 'origin',
              hasToken: resolved.hasToken,
              length: String(resolved.url).length,
            })
            return resolved
          } catch (error) {
            appendLog({ event: 'web-url-error', message: String((error && error.message) || error).slice(0, 160) })
            return null
          }
        }
        const initial = writeEntryUrl('inject')
        // On DSH 0.3.0+, Token / remoteConnection may finish mounting after
        // connection + webServer; refresh once Loader settles if still tokenless.
        if (!initial || !initial.hasToken) {
          const loader = (() => {
            try {
              return serviceCtx.get('loader')
            } catch {
              return null
            }
          })()
          const settled = loader && typeof loader.await === 'function' ? loader.await() : null
          if (settled && typeof settled.then === 'function') {
            settled
              .then(() => {
                if (!disposed) writeEntryUrl('settled')
              })
              .catch(() => {})
          }
        }
      })
    }
  } catch (error) {
    appendLog({ event: 'web-url-error', message: String((error && error.message) || error).slice(0, 160) })
  }

  reportClientGraph(ctx)
  startWorkspacePump()
  reportModelSelectionShape()
  reportProtocolStatus()
  aiHeldStore.sweepOrphanBlobs().catch(() => {})
  const pumpSweepTimer = setInterval(() => sweepPumps(), 60_000)
  if (typeof pumpSweepTimer.unref === 'function') pumpSweepTimer.unref()

  ctx.effect(() => () => {
    clearInterval(pumpSweepTimer)
    fileOps.dispose()
    folderStats.dispose()
    workspaceRelocateService.dispose()
    sessionTransferService.dispose()
    stopShellIconWorker()
    for (const sessionId of Array.from(pumps.keys())) stopPump(sessionId, { force: true })
    if (workspacePump) {
      try {
        workspacePump.abort()
      } catch {
        /* Abort is best effort. */
      }
      workspacePump = null
    }
    if (briefingForActivation) {
      try {
        briefingForActivation.dispose()
      } catch {
        /* Best effort. */
      }
      if (supervisorBriefingService === briefingForActivation) supervisorBriefingService = null
    }
    if (chatForActivation) {
      if (supervisorChatService === chatForActivation) supervisorChatService = null
    }
    if (summaryForActivation) {
      try {
        summaryForActivation.dispose()
      } catch {
        /* Best effort. */
      }
      if (cardSummaryService === summaryForActivation) cardSummaryService = null
    }
    if (metricsForActivation) {
      try {
        metricsForActivation.dispose()
      } catch {
        /* Best effort. */
      }
      // Only clear the module slot if a newer apply has not replaced it.
      if (workspaceMetricsService === metricsForActivation) {
        workspaceMetricsService = null
        workspaceScheduleService = null
      }
    }
    if (balanceForActivation) {
      try {
        balanceForActivation.dispose()
      } catch {
        /* Best effort. */
      }
      if (balanceService === balanceForActivation) balanceService = null
    }
    if (toasterForActivation) {
      if (unsubscribeToasterActive) {
        try {
          unsubscribeToasterActive()
        } catch {
          /* Best effort. */
        }
        unsubscribeToasterActive = null
      }
      try {
        toasterForActivation.dispose()
      } catch {
        /* Best effort. */
      }
      if (toasterService === toasterForActivation) toasterService = null
    }
    if (prismForActivation) {
      try {
        prismForActivation.dispose()
      } catch {
        /* Best effort. */
      }
      if (prismService === prismForActivation) prismService = null
    }
    if (upstreamForActivation) {
      try {
        upstreamForActivation.dispose()
      } catch {
        /* Best effort. */
      }
      if (upstreamService === upstreamForActivation) upstreamService = null
    }
    if (phaseServiceForActivation) {
      try {
        phaseServiceForActivation.dispose()
      } catch {
        /* Best effort. */
      }
      if (aiPhaseService === phaseServiceForActivation) aiPhaseService = null
    }
    if (turnSummaryServiceForActivation) {
      try {
        turnSummaryServiceForActivation.dispose()
      } catch {
        /* Best effort. */
      }
      if (aiTurnSummaryService === turnSummaryServiceForActivation) aiTurnSummaryService = null
    }
    if (sidechatServiceForActivation) {
      if (aiSidechatService === sidechatServiceForActivation) aiSidechatService = null
    }
    if (orphanPatrolForActivation) {
      if (orphanSessionPatrol === orphanPatrolForActivation) orphanSessionPatrol = null
    }
    if (turnSummaryStoreForActivation) {
      try {
        turnSummaryStoreForActivation.close().catch(() => {})
      } catch {
        /* Best effort. */
      }
      if (aiTurnSummaryStore === turnSummaryStoreForActivation) aiTurnSummaryStore = null
    }
    if (replySummaryForActivation) {
      try {
        replySummaryForActivation.dispose()
      } catch {
        /* Best effort. */
      }
      if (replySummaryService === replySummaryForActivation) replySummaryService = null
    }
    if (notificationStoreForActivation) {
      try {
        notificationStoreForActivation.dispose()
      } catch {
        /* Best effort. */
      }
      if (notificationStore === notificationStoreForActivation) notificationStore = null
    }
    try {
      aiHeldStore.dispose()
    } catch {
      /* Best effort. */
    }
    try {
      dirWatchService.dispose()
    } catch {
      /* Best effort. */
    }
  })

  async function stageStreamToHostSession({ sessionId, stream, readBuffer, name, mediaType, kind }) {
    const uploads = hostGet('fileUploads')
    const cleanMedia = String(mediaType || '')
      .trim()
      .toLowerCase()
    const isImage = kind === 'image' || cleanMedia.startsWith('image/')
    if (isImage) {
      if (!uploads || typeof uploads.uploadImageStream !== 'function') {
        throw new Error('宿主没有可用的图片上传服务（fileUploads.uploadImageStream）')
      }
      const value = await uploads.uploadImageStream({
        sessionId,
        data: stream,
        mediaType: cleanMedia === 'image/jpg' ? 'image/jpeg' : cleanMedia,
        ...(name ? { name: String(name) } : {}),
      })
      if (!value || !value.receiptId) throw new Error('Host 没有返回图片上传收据')
      return { kind: 'image', receiptId: String(value.receiptId), image: value.image || null }
    }
    if (!uploads || (typeof uploads.uploadStream !== 'function' && typeof uploads.upload !== 'function')) {
      throw new Error('宿主没有可用的文件上传服务（fileUploads.uploadStream / upload）')
    }
    if (typeof uploads.uploadStream === 'function') {
      const value = await uploads.uploadStream({
        sessionId,
        data: stream,
        ...(name ? { name: String(name) } : {}),
      })
      if (!value || !value.receiptId) throw new Error('Host 没有返回文件上传收据')
      return { kind: 'file', receiptId: String(value.receiptId), file: value.file || null }
    }
    const agent = await hostAgentForSession(sessionId)
    if (!agent) throw new Error('会话没有可用的 live agent')
    let rawBytes
    if (typeof readBuffer === 'function') {
      rawBytes = await readBuffer()
    } else {
      const chunks = []
      for await (const chunk of stream) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
      }
      rawBytes = Buffer.concat(chunks)
    }
    const value = await uploads.upload(
      agent,
      {
        data: rawBytes.toString('base64'),
        ...(name ? { name: String(name) } : {}),
      },
      new AbortController().signal,
    )
    if (!value || !value.receiptId) throw new Error('Host 没有返回文件上传收据')
    return { kind: 'file', receiptId: String(value.receiptId), file: value.file || null }
  }

  // Browser-facing routes (PDF stream, custom wallpaper stream, upload stream and RPC) live in lib/http-routes.js.
  ctx.effect(() =>
    createHttpRoutes({
      appendLog,
      handle,
      resolveWallpaper: (id) => wallpaperStore.resolveFile(id),
      saveHeldBlob: (opts) => {
        if (!aiActive()) throw Object.assign(new Error('AI 面板组件未启用'), { code: 'EBADREQ' })
        return aiHeldStore.saveBlobStream(opts)
      },
      resolveHeldBlob: (id) => aiHeldStore.resolveBlobFile(id),
      uploadSessionStream: async ({ sessionId, name, mediaType, kind, stream }) => {
        const staged = await stageStreamToHostSession({ sessionId, stream, name, mediaType, kind })
        return staged.kind === 'image'
          ? { receiptId: staged.receiptId, image: staged.image }
          : { receiptId: staged.receiptId, file: staged.file }
      },
      beforeOverwrite: (paths) => prepareToasterFileMutation(paths),
      beginWrite: (dirs) => beginToasterInAppWrite(dirs),
      endWrite: (dirs) => endToasterInAppWrite(dirs),
      onUploaded: async ({ path: filePath, dir }) => {
        if (filePath) {
          pushHistory(historyEntry('upload', [{ kind: 'created', path: filePath }], '拖入导入'))
          await notifyToasterFileMutation({ moved: [], deleted: [], added: [filePath] })
          if (workspaceMetricsService && typeof workspaceMetricsService.invalidatePaths === 'function') {
            workspaceMetricsService.invalidatePaths([filePath, dir].filter(Boolean))
          }
        }
      },
    }).register(ctx),
  )
}
